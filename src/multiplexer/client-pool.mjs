/**
 * Lazy-connecting upstream MCP Multiplexer supporting Stdio (JSON-RPC 2.0)
 * and Streamable HTTP (+ SSE) transports with per-server circuit breakers,
 * host secret env isolation, and ACM_DEPTH recursion propagation.
 */

import { spawn } from "node:child_process";
import { ACM_DEPTH_ENV, SERVER_NAME, VERSION } from "../shared/constants.mjs";
import { redactSecrets } from "../shared/redact.mjs";
import { CircuitBreaker, CircuitOpenError } from "./circuit-breaker.mjs";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const PROTOCOL_VERSION = "2025-03-26";

const SAFE_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SHELL",
  "USER",
  "LOGNAME",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "NO_COLOR",
];

/**
 * Build an isolated environment for a spawned upstream stdio MCP server.
 * Host-only secrets (including ANTIGRAVITY_CSRF_TOKEN and arbitrary tokens) are
 * never inherited; ONLY the upstream server's own configured env is merged in.
 * Always increments ACM_DEPTH to enforce the recursion guard.
 * @param {NodeJS.ProcessEnv} hostEnv
 * @param {Record<string, string>} [serverEnv]
 * @param {number} [currentDepth]
 * @returns {Record<string, string>}
 */
export function buildUpstreamStdioEnv(hostEnv = process.env, serverEnv = {}, currentDepth = 0) {
  const out = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = hostEnv?.[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  if (serverEnv && typeof serverEnv === "object") {
    for (const [k, v] of Object.entries(serverEnv)) {
      if (v === undefined || v === null) continue;
      out[k] = String(v);
    }
  }
  out[ACM_DEPTH_ENV] = String(Math.max(0, Math.floor(currentDepth)) + 1);
  return out;
}

/**
 * Extract the payload value from an MCP `tools/call` result, throwing on `isError: true`.
 * @param {unknown} rawResult
 * @returns {{ value: unknown, rawBytes: number }}
 */
export function unwrapMcpToolResult(rawResult) {
  let rawBytes = 0;
  try {
    rawBytes = Buffer.byteLength(JSON.stringify(rawResult ?? null), "utf8");
  } catch {
    rawBytes = 0;
  }

  if (rawResult && typeof rawResult === "object" && rawResult.isError === true) {
    let msg = "Upstream MCP tool returned an error";
    if (typeof rawResult.structuredContent?.error === "string") {
      msg = rawResult.structuredContent.error;
    } else if (Array.isArray(rawResult.content)) {
      const texts = rawResult.content
        .filter((c) => c?.type === "text" && typeof c.text === "string")
        .map((c) => c.text);
      if (texts.length > 0) {
        msg = texts.join("\n");
      }
    }
    const err = new Error(String(redactSecrets(msg)));
    err.code = "ERR_UPSTREAM_TOOL_ERROR";
    err.rawBytes = rawBytes;
    throw err;
  }

  if (rawResult && typeof rawResult === "object") {
    if (rawResult.structuredContent !== undefined) {
      return { value: rawResult.structuredContent, rawBytes };
    }
    if (Array.isArray(rawResult.content)) {
      const textItems = rawResult.content.filter((c) => c?.type === "text" && typeof c.text === "string");
      if (textItems.length === rawResult.content.length && textItems.length > 0) {
        const joined = textItems.map((c) => c.text).join("\n");
        const trimmed = joined.trim();
        if (
          textItems.length === 1 &&
          (trimmed.startsWith("{") ||
            trimmed.startsWith("[") ||
            trimmed === "true" ||
            trimmed === "false" ||
            trimmed === "null" ||
            /^-?\d+(\.\d+)?$/.test(trimmed))
        ) {
          try {
            return { value: JSON.parse(trimmed), rawBytes };
          } catch {
            // Fall through to plain text
          }
        }
        return { value: joined, rawBytes };
      }
    }
  }

  return { value: rawResult, rawBytes };
}

class StdioUpstreamClient {
  constructor(serverName, config, { hostEnv, currentDepth, defaultCwd }) {
    this.serverName = serverName;
    this.config = config;
    this.hostEnv = hostEnv;
    this.currentDepth = currentDepth;
    this.defaultCwd = defaultCwd;

    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrTail = "";
    this.closed = false;
    this.initialized = false;
    this.onCloseCallback = null;
  }

  async connect(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (this.initialized && this.proc && !this.closed) {
      return;
    }

    const env = buildUpstreamStdioEnv(this.hostEnv, this.config.env, this.currentDepth);
    const proc = spawn(this.config.command, this.config.args || [], {
      cwd: this.config.cwd || this.defaultCwd || process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc = proc;
    this.closed = false;

    const failAllPending = (reason) => {
      const err = new Error(String(redactSecrets(reason)));
      err.code = "ERR_UPSTREAM_DISCONNECTED";
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        if (entry.onAbort) entry.onAbort();
        entry.reject(err);
      }
      this.pending.clear();
    };

    proc.on("error", (err) => {
      this.closed = true;
      this.initialized = false;
      failAllPending(`Upstream stdio server '${this.serverName}' spawn error: ${err.message}`);
      if (this.onCloseCallback) this.onCloseCallback();
    });

    proc.on("exit", (code, signal) => {
      this.closed = true;
      this.initialized = false;
      failAllPending(
        `Upstream stdio server '${this.serverName}' exited (code=${code}, signal=${signal})${
          this.stderrTail ? `: ${this.stderrTail.slice(-300)}` : ""
        }`,
      );
      if (this.onCloseCallback) this.onCloseCallback();
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let nlIdx;
      while ((nlIdx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nlIdx).trim();
        this.buffer = this.buffer.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg && msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (entry.onAbort) entry.onAbort();
          if (msg.error) {
            const rpcErr = new Error(
              String(redactSecrets(msg.error.message || "Upstream JSON-RPC error")),
            );
            rpcErr.code = msg.error.code ?? "ERR_UPSTREAM_RPC";
            entry.reject(rpcErr);
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });

    await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: SERVER_NAME, version: VERSION },
      },
      { timeoutMs },
    );

    this.notify("notifications/initialized", {});
    this.initialized = true;
  }

  notify(method, params = {}) {
    if (this.closed || !this.proc?.stdin?.writable) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // ignore broken pipe on notification
    }
  }

  request(method, params = {}, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal } = {}) {
    if (this.closed || !this.proc?.stdin?.writable) {
      return Promise.reject(
        new Error(`Upstream stdio server '${this.serverName}' is not connected`),
      );
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal && abortHandler) {
          signal.removeEventListener("abort", abortHandler);
        }
      };

      const rejectOnce = (err) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        cleanup();
        reject(err);
      };

      const resolveOnce = (val) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        cleanup();
        resolve(val);
      };

      const timer = setTimeout(() => {
        const err = new Error(
          `Upstream stdio server '${this.serverName}' timed out after ${timeoutMs}ms on ${method}`,
        );
        err.code = "ERR_UPSTREAM_TIMEOUT";
        rejectOnce(err);
      }, timeoutMs);

      let abortHandler = null;
      if (signal) {
        if (signal.aborted) {
          const err = new Error(`Upstream call to '${this.serverName}' aborted`);
          err.code = "ERR_ABORTED";
          rejectOnce(err);
          return;
        }
        abortHandler = () => {
          const err = new Error(`Upstream call to '${this.serverName}' aborted`);
          err.code = "ERR_ABORTED";
          rejectOnce(err);
        };
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      this.pending.set(id, {
        resolve: resolveOnce,
        reject: rejectOnce,
        timer,
        onAbort: abortHandler && signal ? () => signal.removeEventListener("abort", abortHandler) : null,
      });

      try {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        rejectOnce(err);
      }
    });
  }

  async callTool(toolName, args, opts) {
    return this.request("tools/call", { name: toolName, arguments: args || {} }, opts);
  }

  async listTools(opts) {
    return this.request("tools/list", {}, opts);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      if (proc.exitCode !== null || proc.killed) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 600);
      killTimer.unref?.();
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }
}

function parseSseJsonRpcResponse(sseText, expectedId) {
  const blocks = sseText.split(/\r?\n\r?\n/);
  let fallback = null;
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payloadStr = dataLines.join("\n").trim();
    if (!payloadStr || payloadStr === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payloadStr);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (expectedId !== undefined && item?.id === expectedId) return item;
          if (item && (item.result !== undefined || item.error !== undefined)) fallback = item;
        }
      } else if (parsed && typeof parsed === "object") {
        if (expectedId !== undefined && parsed.id === expectedId) return parsed;
        if (parsed.result !== undefined || parsed.error !== undefined) fallback = parsed;
      }
    } catch {
      // skip non-JSON SSE event
    }
  }
  return fallback;
}

class HttpUpstreamClient {
  constructor(serverName, config) {
    this.serverName = serverName;
    this.config = config;
    this.url = config.serverUrl;
    this.headers = config.headers || {};
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
    this.closed = false;
  }

  _buildHeaders() {
    const out = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    for (const [k, v] of Object.entries(this.headers)) {
      out[k] = v;
    }
    if (this.sessionId) {
      out["mcp-session-id"] = this.sessionId;
    }
    return out;
  }

  async _postRpc(payload, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal, isNotification = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);

    let onExternalAbort = null;
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        const err = new Error(`Upstream HTTP call to '${this.serverName}' aborted`);
        err.code = "ERR_ABORTED";
        throw err;
      }
      onExternalAbort = () => controller.abort(new Error("aborted"));
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: this._buildHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const sid = res.headers.get("mcp-session-id");
      if (sid) {
        this.sessionId = sid;
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        const err = new Error(
          String(
            redactSecrets(
              `Upstream HTTP server '${this.serverName}' returned HTTP ${res.status}${
                bodyText ? `: ${bodyText.slice(0, 200)}` : ""
              }`,
            ),
          ),
        );
        err.code = `ERR_HTTP_${res.status}`;
        err.httpStatus = res.status;
        throw err;
      }

      if (isNotification || res.status === 202 || res.status === 204) {
        return null;
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      let rpcMsg;
      if (contentType.includes("text/event-stream")) {
        const sseText = await res.text();
        rpcMsg = parseSseJsonRpcResponse(sseText, payload.id);
        if (!rpcMsg) {
          throw new Error(`Upstream HTTP server '${this.serverName}' returned empty SSE response`);
        }
      } else {
        const rawText = await res.text();
        if (!rawText.trim()) return null;
        rpcMsg = JSON.parse(rawText);
      }

      if (rpcMsg?.error) {
        const rpcErr = new Error(
          String(redactSecrets(rpcMsg.error.message || "Upstream HTTP JSON-RPC error")),
        );
        rpcErr.code = rpcMsg.error.code ?? "ERR_UPSTREAM_RPC";
        throw rpcErr;
      }
      return rpcMsg?.result;
    } catch (err) {
      if (err?.name === "AbortError" || controller.signal.aborted) {
        const timeoutErr = new Error(
          `Upstream HTTP server '${this.serverName}' timed out or aborted after ${timeoutMs}ms`,
        );
        timeoutErr.code = "ERR_UPSTREAM_TIMEOUT";
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal && onExternalAbort) {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async connect(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (this.initialized && !this.closed) return;
    this.closed = false;
    await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: SERVER_NAME, version: VERSION },
      },
      { timeoutMs },
    );
    await this._postRpc(
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      { timeoutMs: Math.min(timeoutMs, 5000), isNotification: true },
    ).catch(() => {});
    this.initialized = true;
  }

  async request(method, params = {}, opts = {}) {
    const id = this.nextId++;
    return this._postRpc({ jsonrpc: "2.0", id, method, params }, opts);
  }

  async callTool(toolName, args, opts) {
    return this.request("tools/call", { name: toolName, arguments: args || {} }, opts);
  }

  async listTools(opts) {
    return this.request("tools/list", {}, opts);
  }

  async close() {
    this.closed = true;
    this.initialized = false;
    if (!this.sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    timer.unref?.();
    try {
      await fetch(this.url, {
        method: "DELETE",
        headers: this._buildHeaders(),
        signal: controller.signal,
      });
    } catch {
      // best effort session cleanup
    } finally {
      clearTimeout(timer);
      this.sessionId = null;
    }
  }
}

export class UpstreamClientPool {
  /**
   * @param {{
   *   servers?: Map<string, object>,
   *   hostEnv?: NodeJS.ProcessEnv,
   *   currentDepth?: number,
   *   defaultCwd?: string,
   *   failureThreshold?: number,
   *   cooldownMs?: number,
   *   now?: () => number,
   * }} [options]
   */
  constructor(options = {}) {
    this._configs = new Map();
    this._clients = new Map();
    this._connecting = new Map();
    this._breakers = new Map();

    this.hostEnv = options.hostEnv || process.env;
    this.currentDepth =
      typeof options.currentDepth === "number"
        ? options.currentDepth
        : Number.parseInt(this.hostEnv?.[ACM_DEPTH_ENV] || "0", 10) || 0;
    this.defaultCwd = options.defaultCwd || process.cwd();
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this._now = typeof options.now === "function" ? options.now : () => Date.now();

    if (options.servers instanceof Map) {
      this.registerServers(options.servers);
    }
  }

  /**
   * Register discovered server configs without opening any connections (lazy).
   * @param {Map<string, object>} serversMap
   */
  registerServers(serversMap) {
    for (const [name, cfg] of serversMap.entries()) {
      this._configs.set(name, cfg);
      if (!this._breakers.has(name)) {
        this._breakers.set(
          name,
          new CircuitBreaker({
            serverName: name,
            failureThreshold: this.failureThreshold,
            cooldownMs: this.cooldownMs,
            now: this._now,
          }),
        );
      }
    }
  }

  hasServer(serverName) {
    return this._configs.has(serverName);
  }

  getServerNames() {
    return Array.from(this._configs.keys());
  }

  getBreaker(serverName) {
    let breaker = this._breakers.get(serverName);
    if (!breaker) {
      breaker = new CircuitBreaker({
        serverName,
        failureThreshold: this.failureThreshold,
        cooldownMs: this.cooldownMs,
        now: this._now,
      });
      this._breakers.set(serverName, breaker);
    }
    return breaker;
  }

  resetCircuit(serverName) {
    if (serverName) {
      const b = this._breakers.get(serverName);
      if (b) {
        b.reset();
        return true;
      }
      return false;
    }
    for (const b of this._breakers.values()) {
      b.reset();
    }
    return true;
  }

  async _getOrConnectClient(serverName, timeoutMs) {
    const existing = this._clients.get(serverName);
    if (existing && existing.initialized && !existing.closed) {
      return existing;
    }

    if (this._connecting.has(serverName)) {
      return this._connecting.get(serverName);
    }

    const cfg = this._configs.get(serverName);
    if (!cfg) {
      const err = new Error(`Unknown or unconfigured MCP server: ${serverName}`);
      err.code = "ERR_UNKNOWN_SERVER";
      throw err;
    }

    const connectPromise = (async () => {
      let client;
      if (cfg.transport === "http") {
        client = new HttpUpstreamClient(serverName, cfg);
      } else if (cfg.transport === "stdio") {
        client = new StdioUpstreamClient(serverName, cfg, {
          hostEnv: this.hostEnv,
          currentDepth: this.currentDepth,
          defaultCwd: this.defaultCwd,
        });
        client.onCloseCallback = () => {
          if (this._clients.get(serverName) === client) {
            this._clients.delete(serverName);
          }
        };
      } else {
        throw new Error(`Unsupported transport for MCP server '${serverName}': ${cfg.transport}`);
      }

      try {
        await client.connect(timeoutMs);
        this._clients.set(serverName, client);
        return client;
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      } finally {
        this._connecting.delete(serverName);
      }
    })();

    this._connecting.set(serverName, connectPromise);
    return connectPromise;
  }

  /**
   * Call an upstream MCP tool lazily, enforcing the per-server circuit breaker.
   * @param {string} serverName
   * @param {string} toolName
   * @param {Record<string, unknown>} [args]
   * @param {{ timeoutMs?: number, signal?: AbortSignal, onRawBytes?: (bytes: number) => void }} [opts]
   */
  async callTool(serverName, toolName, args = {}, opts = {}) {
    if (!this._configs.has(serverName)) {
      const err = new Error(`Unknown or unconfigured MCP server: ${serverName}`);
      err.code = "ERR_UNKNOWN_SERVER";
      throw err;
    }

    const breaker = this.getBreaker(serverName);
    breaker.assertAllowed();

    const timeoutMs =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;

    try {
      const client = await this._getOrConnectClient(serverName, timeoutMs);
      const rawResult = await client.callTool(toolName, args, {
        timeoutMs,
        signal: opts.signal,
      });
      const { value, rawBytes } = unwrapMcpToolResult(rawResult);
      if (typeof opts.onRawBytes === "function") {
        opts.onRawBytes(rawBytes);
      }
      breaker.recordSuccess();
      return value;
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        throw err;
      }
      if (typeof opts.onRawBytes === "function" && typeof err?.rawBytes === "number") {
        opts.onRawBytes(err.rawBytes);
      }
      breaker.recordFailure(err);
      throw err;
    }
  }

  /**
   * Lazily fetch live tool schemas from an upstream server (only when explicitly requested).
   * @param {string} serverName
   * @param {{ timeoutMs?: number }} [opts]
   */
  async listTools(serverName, opts = {}) {
    const breaker = this.getBreaker(serverName);
    breaker.assertAllowed();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    try {
      const client = await this._getOrConnectClient(serverName, timeoutMs);
      const res = await client.listTools({ timeoutMs });
      breaker.recordSuccess();
      return Array.isArray(res?.tools) ? res.tools : [];
    } catch (err) {
      if (!(err instanceof CircuitOpenError)) {
        breaker.recordFailure(err);
      }
      throw err;
    }
  }

  getStatus() {
    const out = [];
    for (const [name, cfg] of this._configs.entries()) {
      const client = this._clients.get(name);
      const breaker = this.getBreaker(name).getSnapshot();
      out.push({
        name,
        transport: cfg.transport,
        source: cfg.source || "global",
        connected: Boolean(client && client.initialized && !client.closed),
        circuit: breaker,
      });
    }
    return out;
  }

  async closeAll() {
    const clients = Array.from(this._clients.values());
    this._clients.clear();
    this._connecting.clear();
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
