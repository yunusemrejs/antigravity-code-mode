import fs from "node:fs";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import RELEASE_SYNC from "@jitl/quickjs-ng-wasmfile-release-sync";
import {
  EvalFlags,
  newQuickJSWASMModuleFromVariant,
  newVariant,
  shouldInterruptAfterDeadline,
} from "quickjs-emscripten-core";
import {
  DEFAULT_MAX_STACK_SIZE_BYTES,
  DEFAULT_MEMORY_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_MEMORY_BYTES,
  MAX_TIMEOUT_MS,
  MAX_WORKER_STDOUT_BYTES,
  MIN_MEMORY_BYTES,
  MIN_TIMEOUT_MS,
  clampBudget,
} from "../shared/constants.mjs";
import { stripTypeScript } from "./ts-stripper.mjs";

const require = createRequire(import.meta.url);

function loadWasmBinary() {
  const localWasmUrl = new URL("./quickjs.wasm", import.meta.url);
  try {
    return fs.readFileSync(localWasmUrl);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
  const pkgWasmPath = require.resolve("@jitl/quickjs-ng-wasmfile-release-sync/wasm");
  return fs.readFileSync(pkgWasmPath);
}

function safeFormatArg(val) {
  if (typeof val === "string") return val;
  if (
    val === null ||
    val === undefined ||
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  ) {
    return String(val);
  }
  try {
    return JSON.stringify(val);
  } catch {
    return "[Unserializable Object]";
  }
}

function jsonToHandle(ctx, value) {
  if (value === undefined) {
    return ctx.undefined;
  }
  let jsonStr;
  try {
    jsonStr = JSON.stringify(value);
  } catch {
    return ctx.newString(String(value));
  }
  if (jsonStr === undefined) {
    return ctx.undefined;
  }
  const res = ctx.evalCode(`JSON.parse(${JSON.stringify(jsonStr)})`, "bridge.js", {
    type: "global",
  });
  if ("error" in res) {
    res.error.dispose();
    return ctx.newString(jsonStr);
  }
  return res.value;
}

function dumpErrorObject(ctx, errHandle) {
  try {
    const dumped = ctx.dump(errHandle);
    if (dumped && typeof dumped === "object") {
      return {
        name: typeof dumped.name === "string" ? dumped.name : "Error",
        message: typeof dumped.message === "string" ? dumped.message : safeFormatArg(dumped),
        ...(typeof dumped.stack === "string" ? { stack: dumped.stack } : {}),
      };
    }
    return {
      name: "Error",
      message: String(dumped),
    };
  } catch {
    return {
      name: "Error",
      message: "Unknown QuickJS error",
    };
  }
}

function canCompileGlobal(ctx, src) {
  const flags = EvalFlags.JS_EVAL_TYPE_GLOBAL | EvalFlags.JS_EVAL_FLAG_COMPILE_ONLY;
  const res = ctx.evalCode(src, "compile_check.js", flags);
  if ("error" in res) {
    res.error.dispose();
    return false;
  }
  res.value.dispose();
  return true;
}

function pumpJobs(rt) {
  while (rt.hasPendingJob()) {
    const res = rt.executePendingJobs();
    if ("error" in res) {
      res.error.dispose();
    }
  }
}

let wasmModPromise = null;
function getWasmModule() {
  if (!wasmModPromise) {
    const wasmBinary = loadWasmBinary();
    const variant = newVariant(RELEASE_SYNC, { wasmBinary });
    wasmModPromise = newQuickJSWASMModuleFromVariant(variant);
  }
  return wasmModPromise;
}

let activeRun = null;

async function runScript(msg) {
  const { id, code, budgets = {}, availableTools = [] } = msg;
  const startedAt = Date.now();

  let js;
  let alreadyWrapped = false;
  try {
    const stripped = await stripTypeScript(code);
    js = stripped.code;
    alreadyWrapped = Boolean(stripped.alreadyWrapped);
  } catch (err) {
    parentPort.postMessage({
      type: "done",
      id,
      ok: false,
      stdout: "",
      error: {
        name: err?.name || "SyntaxError",
        message: err?.message || String(err),
      },
      toolCalls: [],
      stats: {
        durationMs: Date.now() - startedAt,
        memoryUsedBytes: 0,
      },
    });
    return;
  }

  const wasmMod = await getWasmModule();
  const rt = wasmMod.newRuntime();
  rt.setMemoryLimit(
    clampBudget(budgets.memoryBytes, DEFAULT_MEMORY_BYTES, MIN_MEMORY_BYTES, MAX_MEMORY_BYTES),
  );
  rt.setMaxStackSize(DEFAULT_MAX_STACK_SIZE_BYTES);
  const timeoutMs = clampBudget(
    budgets.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  );
  rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));

  const ctx = rt.newContext();
  const pendingCalls = new Map();
  const activeTimers = new Map();
  let timerSeq = 0;
  let callSeq = 0;
  const stdoutChunks = [];
  let stdoutBytes = 0;
  let stdoutTruncated = false;

  activeRun = {
    id,
    rt,
    ctx,
    pendingCalls,
  };

  function appendStdout(line) {
    if (stdoutTruncated) return;
    const text = `${line}\n`;
    const bytes = Buffer.byteLength(text, "utf8");
    if (stdoutBytes + bytes > MAX_WORKER_STDOUT_BYTES) {
      const remaining = Math.max(0, MAX_WORKER_STDOUT_BYTES - stdoutBytes);
      if (remaining > 0) {
        stdoutChunks.push(Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8"));
      }
      stdoutChunks.push("\n[stdout truncated]\n");
      stdoutBytes = MAX_WORKER_STDOUT_BYTES;
      stdoutTruncated = true;
      return;
    }
    stdoutChunks.push(text);
    stdoutBytes += bytes;
  }

  function makeHostBridgeCall(ns, server, tool, argsPayload) {
    const deferred = ctx.newPromise();
    const callId = `${id}:${++callSeq}`;
    pendingCalls.set(callId, deferred);
    parentPort.postMessage({
      type: "call",
      callId,
      ns,
      ...(server ? { server } : {}),
      tool,
      args: argsPayload,
    });
    return deferred.handle;
  }

  function installGlobals() {
    // 1. console
    const consoleObj = ctx.newObject();
    for (const method of ["log", "info", "warn", "error", "debug"]) {
      const fn = ctx.newFunction(method, (...argHandles) => {
        const formatted = argHandles.map((h) => safeFormatArg(ctx.dump(h))).join(" ");
        appendStdout(method === "error" ? `[stderr] ${formatted}` : formatted);
      });
      ctx.setProp(consoleObj, method, fn);
      fn.dispose();
    }
    ctx.setProp(ctx.global, "console", consoleObj);
    consoleObj.dispose();

    // 1b. Safe run-scoped setTimeout / clearTimeout
    const setTimeoutFn = ctx.newFunction("setTimeout", (cbHandle, msHandle) => {
      if (!cbHandle || ctx.typeof(cbHandle) !== "function") {
        return ctx.newNumber(0);
      }
      const rawDelay = msHandle ? Number(ctx.dump(msHandle)) : 0;
      const delay = Number.isFinite(rawDelay) ? Math.max(0, Math.min(rawDelay, timeoutMs)) : 0;
      const tid = ++timerSeq;
      const dupCb = cbHandle.dup();
      const handle = setTimeout(() => {
        const entry = activeTimers.get(tid);
        if (!entry) return;
        activeTimers.delete(tid);
        if (!activeRun || activeRun.id !== id || !ctx.alive) {
          try {
            if (entry.cb.alive) entry.cb.dispose();
          } catch {}
          return;
        }
        try {
          const res = ctx.callFunction(entry.cb, ctx.undefined);
          if ("error" in res) {
            res.error.dispose();
          } else {
            res.value.dispose();
          }
          pumpJobs(rt);
        } finally {
          try {
            if (entry.cb.alive) entry.cb.dispose();
          } catch {}
        }
      }, delay);
      activeTimers.set(tid, { handle, cb: dupCb });
      return ctx.newNumber(tid);
    });
    ctx.setProp(ctx.global, "setTimeout", setTimeoutFn);
    setTimeoutFn.dispose();

    const clearTimeoutFn = ctx.newFunction("clearTimeout", (idHandle) => {
      const tid = idHandle ? Number(ctx.dump(idHandle)) : 0;
      const entry = activeTimers.get(tid);
      if (entry) {
        clearTimeout(entry.handle);
        activeTimers.delete(tid);
        try {
          if (entry.cb.alive) entry.cb.dispose();
        } catch {}
      }
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, "clearTimeout", clearTimeoutFn);
    clearTimeoutFn.dispose();

    // 2. workspace.*
    const workspaceObj = ctx.newObject();
    for (const tool of ["read", "glob", "grep", "edit", "exec"]) {
      const fn = ctx.newFunction(tool, (arg0) => {
        const argsPayload = arg0 ? ctx.dump(arg0) : {};
        return makeHostBridgeCall("workspace", undefined, tool, argsPayload);
      });
      ctx.setProp(workspaceObj, tool, fn);
      fn.dispose();
    }
    ctx.setProp(ctx.global, "workspace", workspaceObj);
    workspaceObj.dispose();

    // 3. kv.*
    const kvObj = ctx.newObject();
    for (const tool of ["get", "set", "del", "list"]) {
      const fn = ctx.newFunction(tool, (...argHandles) => {
        let argsPayload = {};
        if (tool === "get" || tool === "del") {
          const first = argHandles[0] ? ctx.dump(argHandles[0]) : undefined;
          argsPayload =
            first && typeof first === "object" && "key" in first ? first : { key: first };
        } else if (tool === "set") {
          const key = argHandles[0] ? ctx.dump(argHandles[0]) : undefined;
          const value = argHandles[1] ? ctx.dump(argHandles[1]) : undefined;
          const ttlSec = argHandles[2] ? ctx.dump(argHandles[2]) : undefined;
          argsPayload = { key, value, ttlSec };
        }
        return makeHostBridgeCall("kv", undefined, tool, argsPayload);
      });
      ctx.setProp(kvObj, tool, fn);
      fn.dispose();
    }
    ctx.setProp(ctx.global, "kv", kvObj);
    kvObj.dispose();

    // 4. mcp[server][tool]
    const mcpObj = ctx.newObject();
    const servers = new Map();
    for (const item of availableTools) {
      if (item?.ns === "mcp" && item.server && item.tool) {
        if (!servers.has(item.server)) {
          servers.set(item.server, new Set());
        }
        servers.get(item.server).add(item.tool);
      }
    }
    for (const [srv, tools] of servers.entries()) {
      const srvObj = ctx.newObject();
      for (const tool of tools) {
        const fn = ctx.newFunction(tool, (arg0) => {
          const argsPayload = arg0 ? ctx.dump(arg0) : {};
          return makeHostBridgeCall("mcp", srv, tool, argsPayload);
        });
        ctx.setProp(srvObj, tool, fn);
        fn.dispose();
      }
      ctx.setProp(mcpObj, srv, srvObj);
      srvObj.dispose();
    }
    ctx.setProp(ctx.global, "mcp", mcpObj);
    mcpObj.dispose();

    // Freeze SDK namespaces inside guest
    const freezeRes = ctx.evalCode(
      "Object.freeze(workspace); Object.freeze(kv); Object.freeze(mcp); for (const k of Object.keys(mcp)) { Object.freeze(mcp[k]); }",
      "freeze.js",
      { type: "global" },
    );
    if ("error" in freezeRes) {
      freezeRes.error.dispose();
    } else {
      freezeRes.value.dispose();
    }
  }

  let ok = false;
  let returnValue;
  let error;
  let memoryUsedBytes = 0;

  try {
    installGlobals();

    let wrapped;
    if (alreadyWrapped) {
      wrapped = js;
    } else {
      const exprAsync = `(async () => { return (\n${js}\n); })()`;
      const blockAsync = `(async () => {\n${js}\n})()`;
      if (canCompileGlobal(ctx, js)) {
        wrapped = js;
      } else if (canCompileGlobal(ctx, exprAsync)) {
        wrapped = exprAsync;
      } else {
        wrapped = blockAsync;
      }
    }

    const evalRes = ctx.evalCode(wrapped, "cm_execute.js", { type: "global" });
    if ("error" in evalRes) {
      error = dumpErrorObject(ctx, evalRes.error);
      evalRes.error.dispose();
    } else {
      const valH = evalRes.value;
      // CRITICAL: attach resolvePromise BEFORE pumping pending jobs
      const resolveP = ctx.resolvePromise(valH);
      valH.dispose();
      pumpJobs(rt);
      const resolved = await resolveP;
      if ("error" in resolved) {
        error = dumpErrorObject(ctx, resolved.error);
        resolved.error.dispose();
      } else {
        ok = true;
        returnValue = ctx.dump(resolved.value);
        resolved.value.dispose();
      }
    }

    try {
      const memH = rt.computeMemoryUsage();
      const memInfo = ctx.dump(memH);
      memH.dispose();
      if (memInfo && typeof memInfo.memory_used_size === "number") {
        memoryUsedBytes = memInfo.memory_used_size;
      } else if (memInfo && typeof memInfo.malloc_size === "number") {
        memoryUsedBytes = memInfo.malloc_size;
      }
    } catch {
      // ignore memory stat failure after OOM
    }
  } catch (err) {
    ok = false;
    error = {
      name: err?.name || "Error",
      message: err?.message || String(err),
    };
  } finally {
    activeRun = null;
    for (const entry of activeTimers.values()) {
      clearTimeout(entry.handle);
      try {
        if (entry.cb.alive) entry.cb.dispose();
      } catch {
        // ignore
      }
    }
    activeTimers.clear();
    for (const deferred of pendingCalls.values()) {
      try {
        if (deferred.alive) deferred.dispose();
      } catch {
        // ignore
      }
    }
    pendingCalls.clear();

    let fatalDisposeError = false;
    try {
      if (ctx.alive) ctx.dispose();
      if (rt.alive) rt.dispose();
    } catch (disposeErr) {
      fatalDisposeError = true;
      if (!error) {
        ok = false;
        error = {
          name: disposeErr?.name || "RuntimeError",
          message: disposeErr?.message || String(disposeErr),
        };
      }
    }

    parentPort.postMessage({
      type: "done",
      id,
      ok,
      stdout: stdoutChunks.join(""),
      ...(returnValue !== undefined ? { returnValue } : {}),
      ...(error ? { error } : {}),
      toolCalls: [],
      stats: {
        durationMs: Date.now() - startedAt,
        memoryUsedBytes,
      },
    });

    if (fatalDisposeError) {
      process.exit(1);
    }
  }
}

if (parentPort) {
  parentPort.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "run") {
      runScript(msg).catch((err) => {
        parentPort.postMessage({
          type: "done",
          id: msg.id,
          ok: false,
          stdout: "",
          error: {
            name: err?.name || "WorkerError",
            message: err?.message || String(err),
          },
          toolCalls: [],
          stats: { durationMs: 0, memoryUsedBytes: 0 },
        });
      });
      return;
    }

    if (msg.type === "call_result") {
      if (!activeRun) return;
      const deferred = activeRun.pendingCalls.get(msg.callId);
      if (!deferred) return;
      activeRun.pendingCalls.delete(msg.callId);

      if (!activeRun.ctx.alive) {
        if (deferred.alive) deferred.dispose();
        return;
      }

      if (msg.ok) {
        const valH = jsonToHandle(activeRun.ctx, msg.result);
        deferred.resolve(valH);
        if (valH !== activeRun.ctx.undefined && valH.alive) {
          valH.dispose();
        }
      } else {
        const errH = activeRun.ctx.newError({
          name: msg.error?.code || "ToolError",
          message: msg.error?.message || "Tool call failed",
        });
        deferred.reject(errH);
        if (errH.alive) {
          errH.dispose();
        }
      }

      if (deferred.alive) {
        deferred.dispose();
      }
      pumpJobs(activeRun.rt);
    }
  });

  getWasmModule()
    .then(() => {
      parentPort.postMessage({ type: "ready" });
    })
    .catch((err) => {
      parentPort.postMessage({
        type: "boot_error",
        error: { name: err?.name || "BootError", message: err?.message || String(err) },
      });
      process.exit(1);
    });
}
