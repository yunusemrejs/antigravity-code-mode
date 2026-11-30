import crypto from "node:crypto";
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MEMORY_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_MEMORY_BYTES,
  MAX_OUTPUT_BYTES_CAP,
  MAX_TIMEOUT_MS,
  MAX_TOOL_CALLS_CAP,
  MIN_MEMORY_BYTES,
  MIN_TIMEOUT_MS,
  clampBudget,
} from "../shared/constants.mjs";
import { redactSecrets, stripAnsiAndControl } from "../shared/redact.mjs";
import { PolicyBroker } from "../policy/broker.mjs";
import { KvStore } from "../store/kv-store.mjs";
import { createWorkspaceSdk } from "../workspace/sdk.mjs";

function resolveDefaultWorkerPath() {
  const bundledUrl = new URL("./sandbox-worker.mjs", import.meta.url);
  if (fs.existsSync(bundledUrl)) {
    return bundledUrl;
  }
  return new URL("./worker.mjs", import.meta.url);
}

export class SandboxPool {
  /**
   * @param {{
   *   policyBroker?: PolicyBroker,
   *   workspaceSdk?: ReturnType<typeof createWorkspaceSdk>,
   *   kvStore?: KvStore,
   *   spillStore?: import("../store/spill-store.mjs").SpillStore,
   *   mcpDispatcher?: (server: string, tool: string, args: unknown) => Promise<unknown>,
   *   poolSize?: number,
   *   workerPath?: string | URL,
   *   workspaceRoot?: string,
   * }} [options]
   */
  constructor(options = {}) {
    this.workspaceRoot = options.workspaceRoot || process.cwd();
    this.policyBroker =
      options.policyBroker || new PolicyBroker({ workspaceRoot: this.workspaceRoot });
    this.workspaceSdk = options.workspaceSdk || null;
    this.kvStore = options.kvStore || new KvStore();
    this.spillStore = options.spillStore || null;
    this.mcpDispatcher = options.mcpDispatcher || null;
    this.poolSize = Math.max(1, options.poolSize ?? 1);
    this.workerPath = options.workerPath || resolveDefaultWorkerPath();

    this._slots = [];
    this._waiters = [];
    this._terminatingWorkers = new Set();
    this._closed = false;
    this._initPromise = null;
  }

  _trackTerminate(worker) {
    let p;
    p = worker
      .terminate()
      .catch(() => {})
      .finally(() => {
        this._terminatingWorkers.delete(p);
      });
    this._terminatingWorkers.add(p);
    return p;
  }

  _respawnReplacementIfNeeded() {
    if (!this._closed && this._slots.length < this.poolSize) {
      this._spawnSlot().catch((err) => {
        if (this._slots.length === 0 && this._waiters.length > 0) {
          const waiters = this._waiters.splice(0, this._waiters.length);
          for (const w of waiters) {
            w.reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });
    }
  }

  async init() {
    if (this._closed) {
      throw new Error("SandboxPool is closed");
    }
    if (this._initPromise) {
      return this._initPromise;
    }
    this._initPromise = Promise.all(
      Array.from({ length: this.poolSize }, () => this._spawnSlot()),
    ).then(() => undefined);
    return this._initPromise;
  }

  _spawnSlot() {
    if (this._closed) return Promise.resolve(null);

    const worker = new Worker(this.workerPath);
    const slot = {
      worker,
      ready: false,
      busy: false,
      activeHandlers: null,
    };
    this._slots.push(slot);

    return new Promise((resolve, reject) => {
      const onBootMessage = (msg) => {
        if (msg?.type === "ready") {
          worker.off("message", onBootMessage);
          worker.off("error", onBootError);
          worker.off("exit", onBootExit);
          slot.ready = true;
          this._attachRuntimeListeners(slot);
          this._dispatchWaiter(slot);
          resolve(slot);
        } else if (msg?.type === "boot_error") {
          cleanupBoot();
          reject(new Error(msg.error?.message || "Worker boot error"));
        }
      };
      const onBootError = (err) => {
        cleanupBoot();
        reject(err);
      };
      const onBootExit = (code) => {
        cleanupBoot();
        reject(new Error(`Sandbox worker exited during boot with code ${code}`));
      };
      const cleanupBoot = () => {
        worker.off("message", onBootMessage);
        worker.off("error", onBootError);
        worker.off("exit", onBootExit);
        this._removeSlot(slot);
      };

      worker.on("message", onBootMessage);
      worker.on("error", onBootError);
      worker.on("exit", onBootExit);
    });
  }

  _attachRuntimeListeners(slot) {
    slot.worker.on("message", (msg) => {
      if (slot.activeHandlers?.onMessage) {
        slot.activeHandlers.onMessage(msg);
      }
    });
    slot.worker.on("error", (err) => {
      if (slot.activeHandlers?.onError) {
        slot.activeHandlers.onError(err);
      }
    });
    slot.worker.on("exit", (code) => {
      const handlers = slot.activeHandlers;
      this._removeSlot(slot);
      if (handlers?.onExit) {
        handlers.onExit(code);
      }
      if (!this._closed && this._slots.length < this.poolSize) {
        this._respawnReplacementIfNeeded();
      }
    });
  }

  _removeSlot(slot) {
    const idx = this._slots.indexOf(slot);
    if (idx !== -1) {
      this._slots.splice(idx, 1);
    }
  }

  _dispatchWaiter(slot) {
    if (!slot || !slot.ready || slot.busy || this._closed) return;
    if (this._waiters.length > 0) {
      const next = this._waiters.shift();
      slot.busy = true;
      next.resolve(slot);
    }
  }

  async _acquireSlot() {
    if (this._closed) {
      throw new Error("SandboxPool is closed");
    }
    if (!this._initPromise) {
      await this.init();
    } else {
      await this._initPromise;
    }

    for (const slot of this._slots) {
      if (slot.ready && !slot.busy) {
        slot.busy = true;
        return slot;
      }
    }

    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject });
    });
  }

  _releaseSlot(slot) {
    slot.activeHandlers = null;
    slot.busy = false;
    if (!this._closed && this._slots.includes(slot)) {
      this._dispatchWaiter(slot);
    }
  }

  /**
   * Execute JS or TS code inside an isolated QuickJS-NG WASM worker context.
   * @param {{
   *   code: string,
   *   mode?: "readonly" | "readwrite",
   *   timeoutMs?: number,
   *   memoryBytes?: number,
   *   maxToolCalls?: number,
   *   maxOutputBytes?: number,
   *   cwd?: string,
   *   availableTools?: Array<{ ns: "workspace" | "mcp" | "kv", server?: string, tool: string, readOnlyHint?: boolean, destructiveHint?: boolean }>,
   * }} request
   */
  async execute(request) {
    const {
      code,
      mode = "readonly",
      timeoutMs,
      memoryBytes,
      maxToolCalls,
      maxOutputBytes,
      cwd,
      availableTools = [],
    } = request || {};

    if (typeof code !== "string") {
      throw new TypeError("SandboxPool.execute requires code string");
    }

    const effectiveMemoryBytes = clampBudget(
      memoryBytes,
      DEFAULT_MEMORY_BYTES,
      MIN_MEMORY_BYTES,
      MAX_MEMORY_BYTES,
    );
    const effectiveTimeoutMs = clampBudget(
      timeoutMs,
      DEFAULT_TIMEOUT_MS,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    );
    const effectiveMaxToolCalls = clampBudget(
      maxToolCalls,
      DEFAULT_MAX_TOOL_CALLS,
      1,
      MAX_TOOL_CALLS_CAP,
    );
    const effectiveMaxOutputBytes = clampBudget(
      maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES,
      256,
      MAX_OUTPUT_BYTES_CAP,
    );

    const effectiveCwd = cwd || this.workspaceRoot;
    const runWorkspaceSdk =
      this.workspaceSdk && !cwd
        ? this.workspaceSdk
        : createWorkspaceSdk({
            workspaceRoot: effectiveCwd,
            mode,
            broker: this.policyBroker,
            maxToolCalls: effectiveMaxToolCalls,
          });

    const slot = await this._acquireSlot();
    const runId = crypto.randomBytes(6).toString("hex");
    const startedAt = Date.now();
    let callCount = 0;
    const toolCalls = [];

    const rawResult = await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const runAbortController = new AbortController();

      const finish = (payload, terminateWorker = false) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        runAbortController.abort();

        if (terminateWorker) {
          slot.activeHandlers = null;
          this._removeSlot(slot);
          this._trackTerminate(slot.worker);
          this._respawnReplacementIfNeeded();
        } else {
          this._releaseSlot(slot);
        }
        resolve(payload);
      };

      timer = setTimeout(() => {
        finish(
          {
            id: runId,
            ok: false,
            stdout: "",
            error: {
              name: "TimeoutError",
              message: `Sandbox execution timed out after ${effectiveTimeoutMs}ms`,
            },
            stats: {
              durationMs: Date.now() - startedAt,
              memoryUsedBytes: 0,
            },
          },
          true,
        );
      }, effectiveTimeoutMs);

      slot.activeHandlers = {
        onMessage: async (msg) => {
          if (settled || !msg || typeof msg !== "object") return;

          if (msg.type === "done" && msg.id === runId) {
            finish(msg, false);
            return;
          }

          if (msg.type === "call") {
            const { callId, ns, server, tool, args } = msg;
            const callStartedAt = Date.now();
            const toolMeta =
              ns === "mcp"
                ? availableTools.find(
                    (t) => t.ns === "mcp" && t.server === server && t.tool === tool,
                  )
                : undefined;

            const decision = this.policyBroker.authorizeCall({
              mode,
              namespace: ns,
              server,
              tool,
              args,
              workspaceRoot: effectiveCwd,
              callCount,
              maxToolCalls: effectiveMaxToolCalls,
              toolMeta,
            });
            callCount += 1;

            if (!decision.allowed) {
              const durationMs = Date.now() - callStartedAt;
              toolCalls.push({
                ns,
                ...(server ? { server } : {}),
                tool,
                ok: false,
                durationMs,
                decision: "deny",
                reason: decision.reason,
              });
              if (!settled) {
                slot.worker.postMessage({
                  type: "call_result",
                  callId,
                  ok: false,
                  error: {
                    code: "POLICY_DENIED",
                    message: decision.reason || "Policy denied",
                  },
                  durationMs,
                });
              }
              return;
            }

            try {
              let result;
              if (ns === "workspace") {
                const fn = runWorkspaceSdk?.[tool];
                if (typeof fn !== "function") {
                  throw new Error(`Unsupported workspace tool: ${tool}`);
                }
                result = await fn(args || {}, {
                  preAuthorized: decision,
                  remainingTimeoutMs: Math.max(20, effectiveTimeoutMs - (Date.now() - startedAt)),
                  signal: runAbortController.signal,
                });
              } else if (ns === "kv") {
                if (tool === "get") result = this.kvStore.get(args?.key);
                else if (tool === "set")
                  result = this.kvStore.set(args?.key, args?.value, args?.ttlSec);
                else if (tool === "del") result = this.kvStore.del(args?.key);
                else if (tool === "list") result = this.kvStore.list();
                else throw new Error(`Unsupported kv tool: ${tool}`);
              } else if (ns === "mcp") {
                if (typeof this.mcpDispatcher !== "function") {
                  throw new Error(`No MCP dispatcher configured for ${server}.${tool}`);
                }
                result = await this.mcpDispatcher(server, tool, args || {});
              } else {
                throw new Error(`Unsupported namespace: ${ns}`);
              }

              const durationMs = Date.now() - callStartedAt;
              const safeResult = redactSecrets(result);
              if (!settled) {
                toolCalls.push({
                  ns,
                  ...(server ? { server } : {}),
                  tool,
                  ok: true,
                  durationMs,
                  decision: "allow",
                });
                slot.worker.postMessage({
                  type: "call_result",
                  callId,
                  ok: true,
                  result: safeResult,
                  durationMs,
                });
              }
            } catch (err) {
              const durationMs = Date.now() - callStartedAt;
              const safeMsg = String(redactSecrets(err?.message || String(err)));
              if (!settled) {
                toolCalls.push({
                  ns,
                  ...(server ? { server } : {}),
                  tool,
                  ok: false,
                  durationMs,
                  decision: "allow",
                });
                slot.worker.postMessage({
                  type: "call_result",
                  callId,
                  ok: false,
                  error: {
                    code: err?.code || "TOOL_ERROR",
                    message: safeMsg,
                  },
                  durationMs,
                });
              }
            }
          }
        },
        onError: (err) => {
          finish(
            {
              id: runId,
              ok: false,
              stdout: "",
              error: {
                name: err?.name || "WorkerError",
                message: err?.message || String(err),
              },
              stats: {
                durationMs: Date.now() - startedAt,
                memoryUsedBytes: 0,
              },
            },
            true,
          );
        },
        onExit: (exitCode) => {
          finish(
            {
              id: runId,
              ok: false,
              stdout: "",
              error: {
                name: "WorkerExitError",
                message: `Sandbox worker exited unexpectedly with code ${exitCode}`,
              },
              stats: {
                durationMs: Date.now() - startedAt,
                memoryUsedBytes: 0,
              },
            },
            false,
          );
        },
      };

      slot.worker.postMessage({
        type: "run",
        id: runId,
        code,
        budgets: {
          memoryBytes: effectiveMemoryBytes,
          timeoutMs: effectiveTimeoutMs,
          maxToolCalls: effectiveMaxToolCalls,
        },
        availableTools,
      });
    });

    const cleanStdout = String(redactSecrets(stripAnsiAndControl(rawResult.stdout || "")));
    const cleanReturnValue =
      rawResult.returnValue !== undefined ? redactSecrets(rawResult.returnValue) : undefined;
    const cleanError = rawResult.error ? redactSecrets(rawResult.error) : undefined;
    const stats = {
      durationMs: rawResult.stats?.durationMs ?? Date.now() - startedAt,
      memoryUsedBytes: rawResult.stats?.memoryUsedBytes ?? 0,
    };

    const payloadObj = {
      stdout: cleanStdout,
      ...(cleanReturnValue !== undefined ? { returnValue: cleanReturnValue } : {}),
    };
    let serialized;
    try {
      serialized = JSON.stringify(payloadObj, (_, v) =>
        typeof v === "bigint" ? v.toString() : v,
      );
    } catch {
      serialized = String(payloadObj);
    }
    const totalBytes = Buffer.byteLength(serialized, "utf8");

    if (this.spillStore && totalBytes > effectiveMaxOutputBytes) {
      const spillPayload =
        cleanStdout.length > 0 && cleanReturnValue !== undefined
          ? payloadObj
          : cleanReturnValue !== undefined
            ? cleanReturnValue
            : cleanStdout;
      try {
        const spilled = this.spillStore.put(spillPayload, {
          maxOutputBytes: effectiveMaxOutputBytes,
          mode,
          cwd: effectiveCwd,
        });
        return {
          runId,
          ok: Boolean(rawResult.ok),
          spilled: true,
          handleId: spilled.handleId,
          shapeSummary: spilled.shapeSummary,
          preview: spilled.preview,
          totalBytes: spilled.totalBytes,
          stdout: "",
          returnValue: undefined,
          ...(cleanError ? { error: cleanError } : {}),
          toolCalls,
          stats,
        };
      } catch (err) {
        return {
          runId,
          ok: false,
          spilled: false,
          stdout: "",
          returnValue: undefined,
          error: {
            name: err?.name || "SpillError",
            code: err?.code || "ERR_SPILL_TOO_LARGE",
            message: String(redactSecrets(err?.message || String(err))),
          },
          toolCalls,
          stats,
        };
      }
    }

    return {
      runId,
      ok: Boolean(rawResult.ok),
      spilled: false,
      stdout: cleanStdout,
      returnValue: cleanReturnValue,
      ...(cleanError ? { error: cleanError } : {}),
      toolCalls,
      stats,
    };
  }

  async close() {
    this._closed = true;
    for (const waiter of this._waiters) {
      waiter.reject(new Error("SandboxPool closed"));
    }
    this._waiters.length = 0;
    const slots = this._slots.splice(0, this._slots.length);
    const pendingTerms = [...this._terminatingWorkers];
    await Promise.allSettled([
      ...pendingTerms,
      ...slots.map(async (slot) => {
        slot.activeHandlers = null;
        try {
          await slot.worker.terminate();
        } catch {
          // ignore
        }
      }),
    ]);
  }
}
