/**
 * Opaque-box E2E test harness for antigravity-code-mode (acm).
 * Uses ONLY Node.js >=20 built-ins. Never imports from src/ or node_modules/.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = process.env.ACM_REPO_ROOT
  ? path.resolve(process.env.ACM_REPO_ROOT)
  : path.resolve(__dirname, "../..");

export function resolveRepoPath(...segments) {
  return path.resolve(REPO_ROOT, ...segments);
}

export const REQUIRED_ARTIFACTS = [
  "dist/mcp-server.mjs",
  "dist/sandbox-worker.mjs",
  "dist/quickjs.wasm",
  "bin/cli.mjs",
  "bin/acm-node",
  "hooks/session-start.mjs",
  "hooks/pre-tool-use.mjs",
  "ui/inspector.html",
  "package.json",
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
];

export function checkRequiredArtifacts(artifacts = REQUIRED_ARTIFACTS) {
  const present = [];
  const missing = [];
  for (const rel of artifacts) {
    const abs = resolveRepoPath(rel);
    if (fs.existsSync(abs)) {
      present.push(rel);
    } else {
      missing.push(rel);
    }
  }
  return {
    ok: missing.length === 0,
    present,
    missing,
  };
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function writeRawOrJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    fs.writeFileSync(filePath, value);
  } else {
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  }
}

export function createIsolatedEnv(options = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-e2e-"));
  const homeDir = path.join(rootDir, "home");
  const geminiDir = path.join(homeDir, ".gemini");
  const geminiConfigDir = path.join(geminiDir, "config");
  const pluginsDir = path.join(geminiConfigDir, "plugins");
  const appDataDir = path.join(geminiDir, "antigravity");
  const mcpCacheDir = path.join(appDataDir, "mcp");
  const pluginDataRoot = path.join(appDataDir, "plugin_data");
  const dataDir = path.join(rootDir, "data");
  const workspaceDir = path.join(rootDir, "workspace");

  for (const dir of [
    homeDir,
    geminiConfigDir,
    pluginsDir,
    appDataDir,
    mcpCacheDir,
    pluginDataRoot,
    dataDir,
    workspaceDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const cleanups = [];
  const registerCleanup = (fn) => {
    if (typeof fn === "function") cleanups.push(fn);
  };

  const writeMcpConfig = (cfg) => {
    const target = path.join(geminiConfigDir, "mcp_config.json");
    writeJsonFile(target, cfg);
    return target;
  };

  const writeGlobalConfig = (cfg) => {
    const target = path.join(geminiConfigDir, "config.json");
    writeJsonFile(target, cfg);
    return target;
  };

  const writeCachedSchema = (serverName, toolFileOrName, schemaOrRaw) => {
    const hasKnownExt = /\.(json|md|txt)$/i.test(toolFileOrName);
    const fileName = hasKnownExt ? toolFileOrName : `${toolFileOrName}.json`;
    const target = path.join(mcpCacheDir, serverName, fileName);
    writeRawOrJson(target, schemaOrRaw);
    return target;
  };

  const writeWorkspaceFile = (relPath, content) => {
    const target = path.resolve(workspaceDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };

  const readWorkspaceFile = (relPath) => {
    const target = path.resolve(workspaceDir, relPath);
    return fs.readFileSync(target, "utf8");
  };

  if (options.mcpConfig) {
    writeMcpConfig(options.mcpConfig);
  }
  if (options.globalConfig) {
    writeGlobalConfig(options.globalConfig);
  }

  if (options.pluginConfigs && typeof options.pluginConfigs === "object") {
    for (const [pluginName, cfg] of Object.entries(options.pluginConfigs)) {
      const pDir = path.join(pluginsDir, pluginName);
      fs.mkdirSync(pDir, { recursive: true });
      if (cfg.pluginJson) writeJsonFile(path.join(pDir, "plugin.json"), cfg.pluginJson);
      if (cfg.mcpConfig) writeJsonFile(path.join(pDir, "mcp_config.json"), cfg.mcpConfig);
      if (cfg.extraFiles && typeof cfg.extraFiles === "object") {
        for (const [rel, val] of Object.entries(cfg.extraFiles)) {
          writeRawOrJson(path.join(pDir, rel), val);
        }
      }
    }
  }

  if (options.workspacePlugins && typeof options.workspacePlugins === "object") {
    for (const [pluginName, cfg] of Object.entries(options.workspacePlugins)) {
      const pDir = path.join(workspaceDir, ".agents", "plugins", pluginName);
      fs.mkdirSync(pDir, { recursive: true });
      if (cfg.pluginJson) writeJsonFile(path.join(pDir, "plugin.json"), cfg.pluginJson);
      if (cfg.mcpConfig) writeJsonFile(path.join(pDir, "mcp_config.json"), cfg.mcpConfig);
    }
  }

  if (options.preCachedSchemas && typeof options.preCachedSchemas === "object") {
    for (const [serverName, tools] of Object.entries(options.preCachedSchemas)) {
      if (!tools || typeof tools !== "object") continue;
      for (const [toolName, schemaObj] of Object.entries(tools)) {
        writeCachedSchema(serverName, toolName, schemaObj);
      }
    }
  }

  if (options.workspaceFiles && typeof options.workspaceFiles === "object") {
    for (const [relPath, content] of Object.entries(options.workspaceFiles)) {
      writeWorkspaceFile(relPath, content);
    }
  }

  if (Array.isArray(options.symlinks)) {
    for (const entry of options.symlinks) {
      const linkAbs = path.isAbsolute(entry.linkPath)
        ? entry.linkPath
        : path.resolve(workspaceDir, entry.linkPath);
      fs.mkdirSync(path.dirname(linkAbs), { recursive: true });
      fs.symlinkSync(entry.targetPath, linkAbs);
    }
  }

  const env = (extra = {}) => {
    const merged = { ...process.env };
    delete merged.ANTIGRAVITY_CSRF_TOKEN;
    delete merged.ACM_DEPTH;
    delete merged.ANTIGRAVITY_LS_ADDRESS;
    delete merged.ACM_NODE_BIN;

    merged.HOME = homeDir;
    merged.USERPROFILE = homeDir;
    merged.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
    merged.ACM_DATA_DIR = dataDir;
    merged.ACM_PLUGIN_DATA = dataDir;
    merged.ACM_PLUGIN_ROOT = REPO_ROOT;
    merged.NO_COLOR = "1";

    const applyOverrides = (obj) => {
      if (!obj || typeof obj !== "object") return;
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined || v === null) {
          delete merged[k];
        } else {
          merged[k] = String(v);
        }
      }
    };

    applyOverrides(options.envOverrides);
    applyOverrides(extra);
    return merged;
  };

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const errors = [];
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        await cleanups[i]();
      } catch (err) {
        errors.push(err);
      }
    }
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
    if (errors.length > 0 && options.throwOnCleanupError) {
      throw errors[0];
    }
  };

  return {
    rootDir,
    homeDir,
    geminiDir,
    geminiConfigDir,
    pluginsDir,
    appDataDir,
    mcpCacheDir,
    pluginDataRoot,
    dataDir,
    workspaceDir,
    writeWorkspaceFile,
    readWorkspaceFile,
    writeCachedSchema,
    writeMcpConfig,
    writeGlobalConfig,
    env,
    registerCleanup,
    cleanup,
  };
}

export class JsonRpcError extends Error {
  constructor(rpcError) {
    super(rpcError?.message || "JSON-RPC Error");
    this.name = "JsonRpcError";
    this.code = rpcError?.code;
    this.data = rpcError?.data;
    this.rpcError = rpcError;
  }
}

export class McpStdioClient {
  constructor({ command = process.execPath, args = [], cwd = REPO_ROOT, env = process.env } = {}) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.parseErrors = [];
    this.stderrLog = [];
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    this._buffer = "";

    this.proc = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.exitPromise = new Promise((resolve) => {
      this.proc.on("exit", (code, signal) => {
        this.exited = true;
        this.exitCode = code;
        this.exitSignal = signal;
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(
            new Error(`MCP process exited (code=${code}, signal=${signal}) before response to id=${id}`)
          );
        }
        this.pending.clear();
        resolve({ code, signal });
      });
    });

    this.proc.on("error", (err) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP spawn error before id=${id}: ${err.message}`));
      }
      this.pending.clear();
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this._buffer += chunk;
      let idx;
      while ((idx = this._buffer.indexOf("\n")) !== -1) {
        const line = this._buffer.slice(0, idx).trim();
        this._buffer = this._buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          this.parseErrors.push({ line, error: err.message });
          continue;
        }
        if (msg && msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new JsonRpcError(msg.error));
          } else {
            entry.resolve(msg.result);
          }
        } else {
          this.notifications.push(msg);
        }
      }
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderrLog.push(chunk);
    });
  }

  get pid() {
    return this.proc.pid;
  }

  get stderrText() {
    return this.stderrLog.join("");
  }

  sendRawLine(line) {
    if (this.exited || !this.proc.stdin.writable) {
      throw new Error("Cannot write to closed MCP stdio process");
    }
    this.proc.stdin.write(`${line}\n`);
  }

  notify(method, params = {}) {
    this.sendRawLine(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  request(method, params = {}, timeoutMs = 15000) {
    if (this.exited) {
      return Promise.reject(new Error(`MCP process already exited (code=${this.exitCode})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `JSON-RPC timeout after ${timeoutMs}ms waiting for ${method} (id=${id}). stderr=${this.stderrText.slice(-500)}`
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRawLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async initialize(clientInfo = { name: "acm-e2e", version: "1.0.0" }, timeoutMs = 15000) {
    const res = await this.request(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo,
      },
      timeoutMs
    );
    this.notify("notifications/initialized", {});
    return res;
  }

  async ping(timeoutMs = 10000) {
    return this.request("ping", {}, timeoutMs);
  }

  async listTools(timeoutMs = 15000) {
    return this.request("tools/list", {}, timeoutMs);
  }

  async callTool(name, args = {}, timeoutMs = 30000) {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    const rawText = Array.isArray(res?.content)
      ? res.content.map((c) => (c?.type === "text" ? String(c.text ?? "") : "")).join("\n")
      : "";
    return { ...res, rawText };
  }

  async listResources(timeoutMs = 15000) {
    return this.request("resources/list", {}, timeoutMs);
  }

  async readResource(uri, timeoutMs = 15000) {
    return this.request("resources/read", { uri }, timeoutMs);
  }

  async close(graceMs = 2000) {
    if (this.exited) return { code: this.exitCode, signal: this.exitSignal };
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    const waitExit = async (ms) =>
      Promise.race([
        this.exitPromise.then(() => true),
        new Promise((r) => setTimeout(() => r(false), ms)),
      ]);

    if (await waitExit(graceMs)) {
      return { code: this.exitCode, signal: this.exitSignal };
    }
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (await waitExit(800)) {
      return { code: this.exitCode, signal: this.exitSignal };
    }
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await waitExit(500);
    return { code: this.exitCode, signal: this.exitSignal };
  }
}

export async function startMcpGateway(isolatedEnv, options = {}) {
  const serverPath = options.serverPath || resolveRepoPath("dist/mcp-server.mjs");
  const baseArgs = [`--data-dir=${isolatedEnv.dataDir}`, ...(options.args || [])];
  const command = options.viaWrapper ? "sh" : process.execPath;
  const wrapperPath = options.wrapperPath || resolveRepoPath("bin/acm-node");
  const args = options.viaWrapper ? [wrapperPath, serverPath, ...baseArgs] : [serverPath, ...baseArgs];

  const client = new McpStdioClient({
    command,
    args,
    cwd: options.cwd || isolatedEnv.workspaceDir,
    env: isolatedEnv.env(options.env),
  });

  isolatedEnv.registerCleanup(() => client.close());

  if (options.autoInitialize !== false) {
    client.initializeResult = await client.initialize(options.clientInfo, options.initTimeoutMs || 15000);
  }

  return client;
}

function runSubprocess({ command, args, cwd, env, stdin, timeoutMs = 15000 }) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      stderr += d;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - start;
      if (timedOut) {
        reject(new Error(`Subprocess ${command} ${args.join(" ")} timed out after ${timeoutMs}ms. stderr=${stderr}`));
        return;
      }
      resolve({
        exitCode,
        signal,
        stdout,
        stderr,
        durationMs,
        json() {
          return JSON.parse(stdout);
        },
      });
    });

    if (stdin !== undefined && stdin !== null) {
      child.stdin.write(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
    }
    child.stdin.end();
  });
}

export async function runCli(args = [], isolatedEnv, options = {}) {
  const cliPath = options.cliPath || resolveRepoPath("bin/cli.mjs");
  const command = options.viaWrapper ? "sh" : process.execPath;
  const wrapperPath = options.wrapperPath || resolveRepoPath("bin/acm-node");
  const fullArgs = options.viaWrapper ? [wrapperPath, cliPath, ...args] : [cliPath, ...args];

  return runSubprocess({
    command,
    args: fullArgs,
    cwd: options.cwd || isolatedEnv.workspaceDir,
    env: isolatedEnv.env(options.env),
    stdin: options.stdin,
    timeoutMs: options.timeoutMs || 15000,
  });
}

export async function runHook(hookName, payload, isolatedEnv, options = {}) {
  const hookPath = path.isAbsolute(hookName)
    ? hookName
    : resolveRepoPath(hookName.startsWith("hooks/") ? hookName : path.join("hooks", hookName));
  const command = options.viaWrapper ? "sh" : process.execPath;
  const wrapperPath = options.wrapperPath || resolveRepoPath("bin/acm-node");
  const fullArgs = options.viaWrapper ? [wrapperPath, hookPath] : [hookPath];
  const stdinText =
    payload === undefined || payload === null
      ? ""
      : typeof payload === "string"
        ? payload
        : JSON.stringify(payload);

  return runSubprocess({
    command,
    args: fullArgs,
    cwd: options.cwd || isolatedEnv.workspaceDir,
    env: isolatedEnv.env(options.env),
    stdin: stdinText,
    timeoutMs: options.timeoutMs || 5000,
  });
}

export async function startMockLsServer(options = {}) {
  const requests = [];
  const expectedToken = options.expectedToken ?? null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody = rawBody;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        // leave raw
      }

      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (
        req.method === "POST" &&
        req.url === "/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
      ) {
        const token = req.headers["x-codeium-csrf-token"];
        const authorized = expectedToken === null || token === expectedToken;
        requests.push({
          method: req.method,
          url: req.url,
          headers: { ...req.headers },
          body: parsedBody,
          authorized,
          ts: Date.now(),
        });
        if (!authorized) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized CSRF token" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : options.port;
  const close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });

  if (options.isolatedEnv) {
    options.isolatedEnv.registerCleanup(close);
  }

  return {
    port,
    address: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    requests,
    close,
  };
}

export async function startMockHttpMcp(options = {}) {
  const scriptPath = path.resolve(__dirname, "../mocks/mock-http-mcp.mjs");
  const args = [scriptPath, `--port=${options.port ?? 0}`];
  if (options.name) args.push(`--name=${options.name}`);
  if (options.expectedAuth) args.push(`--expected-auth=${options.expectedAuth}`);
  if (options.expectedHeader) args.push(`--expected-header=${options.expectedHeader}`);
  if (Array.isArray(options.expectedHeaders)) {
    for (const h of options.expectedHeaders) args.push(`--expected-header=${h}`);
  }
  if (options.sse) args.push("--sse");
  if (options.failCount !== undefined) args.push(`--fail-count=${options.failCount}`);
  if (options.delayMs !== undefined) args.push(`--delay-ms=${options.delayMs}`);
  if (options.payloadBytes !== undefined) args.push(`--payload-bytes=${options.payloadBytes}`);

  const proc = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (d) => {
    stderr += d;
  });

  const readyInfo = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Mock HTTP MCP server timed out starting. stderr=${stderr}`));
    }, options.startupTimeoutMs || 10000);

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Mock HTTP MCP exited prematurely with code=${code}. stderr=${stderr}`));
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.ready) {
            clearTimeout(timer);
            resolve(parsed);
            return;
          }
        } catch {
          // ignore non-JSON line
        }
      }
    });
  });

  const stop = async () => {
    if (proc.exitCode !== null || proc.killed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  };

  if (options.isolatedEnv) {
    options.isolatedEnv.registerCleanup(stop);
  }

  const getStats = async () => {
    const res = await fetch(`${readyInfo.controlUrl}/__stats`);
    if (!res.ok) throw new Error(`GET /__stats failed: ${res.status}`);
    return res.json();
  };

  const control = async (payload) => {
    const res = await fetch(`${readyInfo.controlUrl}/__control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`POST /__control failed: ${res.status}`);
    return res.json();
  };

  return {
    port: readyInfo.port,
    url: readyInfo.url,
    controlUrl: readyInfo.controlUrl,
    pid: proc.pid,
    getStats,
    control,
    stop,
  };
}

export function extractExecuteOutput(res) {
  const sc = res?.structuredContent && typeof res.structuredContent === "object" ? res.structuredContent : {};
  const text = Array.isArray(res?.content)
    ? res.content.map((c) => (c?.type === "text" ? String(c.text ?? "") : "")).join("\n")
    : typeof res?.rawText === "string"
      ? res.rawText
      : "";

  let parsedText;
  const trimmed = text.trim();
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('"') ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(\.\d+)?$/.test(trimmed)
  ) {
    try {
      parsedText = JSON.parse(trimmed);
    } catch {
      parsedText = undefined;
    }
  }

  let value;
  if (sc.returnValue !== undefined) value = sc.returnValue;
  else if (sc.result !== undefined) value = sc.result;
  else if (sc.value !== undefined) value = sc.value;
  else if (sc.output !== undefined) value = sc.output;
  else if (parsedText !== undefined) value = parsedText;
  else if (sc.stdout !== undefined) value = sc.stdout;
  else value = text;

  const stdout =
    typeof sc.stdout === "string"
      ? sc.stdout
      : typeof parsedText?.stdout === "string"
        ? parsedText.stdout
        : text;

  const isError = Boolean(res?.isError);
  const ok = isError ? false : typeof sc.ok === "boolean" ? sc.ok : true;
  const errorMessage =
    typeof sc.error === "string"
      ? sc.error
      : typeof sc.error?.message === "string"
        ? sc.error.message
        : ok
          ? ""
          : text;

  return {
    ok,
    isError,
    runId: sc.runId ?? null,
    spilled: Boolean(sc.spilled),
    handleId: sc.handleId ?? extractSpillHandle(res),
    shapeSummary: sc.shapeSummary ?? null,
    durationMs: sc.durationMs ?? null,
    toolCallCount: sc.toolCallCount ?? null,
    estimatedTokensSaved: sc.estimatedTokensSaved ?? null,
    telemetry: sc.telemetry ?? null,
    text,
    stdout,
    value,
    structuredContent: sc,
    errorMessage,
  };
}

export function extractSpillHandle(res) {
  const direct = res?.structuredContent?.handleId;
  if (typeof direct === "string" && /^\$ref:[a-zA-Z0-9_-]+$/.test(direct)) {
    return direct;
  }
  const text = Array.isArray(res?.content)
    ? res.content.map((c) => (c?.type === "text" ? String(c.text ?? "") : "")).join("\n")
    : "";
  const match = text.match(/(\$ref:[a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const serialized = JSON.stringify(res || {});
  const fallback = serialized.match(/(\$ref:[a-zA-Z0-9_-]+)/);
  return fallback ? fallback[1] : null;
}

export function assertToolError(res, pattern) {
  assert.ok(res && typeof res === "object", "Expected MCP tool response object");
  const isFailure = res.isError === true || res.structuredContent?.ok === false;
  assert.equal(
    isFailure,
    true,
    `Expected tool error (isError: true or structuredContent.ok === false), got: ${JSON.stringify(res)}`
  );

  if (pattern !== undefined) {
    const parts = [];
    if (Array.isArray(res.content)) {
      for (const c of res.content) {
        if (c?.type === "text" && c.text) parts.push(String(c.text));
      }
    }
    if (res.structuredContent) {
      if (typeof res.structuredContent.error === "string") parts.push(res.structuredContent.error);
      else if (res.structuredContent.error?.message) parts.push(String(res.structuredContent.error.message));
      if (res.structuredContent.reason) parts.push(String(res.structuredContent.reason));
      parts.push(JSON.stringify(res.structuredContent));
    }
    const combined = parts.join("\n");
    if (pattern instanceof RegExp) {
      assert.match(combined, pattern);
    } else {
      assert.ok(
        combined.toLowerCase().includes(String(pattern).toLowerCase()),
        `Expected error text "${combined}" to include "${pattern}"`
      );
    }
  }
}

export function readPngDimensions(filePathOrBuffer) {
  const buf = Buffer.isBuffer(filePathOrBuffer)
    ? filePathOrBuffer
    : fs.readFileSync(filePathOrBuffer);
  assert.ok(buf.length >= 24, `PNG buffer too small (${buf.length} bytes)`);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(sig), "Invalid PNG magic signature");
  const ihdr = buf.subarray(12, 16).toString("ascii");
  assert.equal(ihdr, "IHDR", `Expected IHDR chunk at offset 12, got ${ihdr}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}
