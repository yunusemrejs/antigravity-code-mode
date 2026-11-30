#!/usr/bin/env node
/**
 * Standalone opaque-box mock Stdio MCP server (JSON-RPC 2.0, newline-delimited).
 * Uses ONLY Node.js >=20 built-ins.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

function parseArgs(argv) {
  const opts = {
    name: "mock-stdio-mcp",
    mode: "normal",
    toolsCount: 0,
    secretToken: "sk-mock-default-1234567890abcdef",
    failCount: 3,
    delayMs: 3000,
    payloadBytes: 40000,
    markerFile: null,
    stateFile: null,
    failLog: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eqIdx = arg.indexOf("=");
    const key = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;
    const nextVal = () => (inlineVal !== null ? inlineVal : argv[++i]);

    switch (key) {
      case "--name":
        opts.name = String(nextVal() ?? opts.name);
        break;
      case "--mode":
        opts.mode = String(nextVal() ?? opts.mode);
        break;
      case "--tools-count":
        opts.toolsCount = Math.max(0, Number.parseInt(nextVal(), 10) || 0);
        break;
      case "--secret-token":
        opts.secretToken = String(nextVal() ?? opts.secretToken);
        break;
      case "--fail-count": {
        const parsed = Number.parseInt(nextVal(), 10);
        opts.failCount = Number.isNaN(parsed) ? opts.failCount : Math.max(0, parsed);
        break;
      }
      case "--delay-ms":
        opts.delayMs = Math.max(0, Number.parseInt(nextVal(), 10) || 0);
        break;
      case "--payload-bytes":
        opts.payloadBytes = Math.max(64, Number.parseInt(nextVal(), 10) || 40000);
        break;
      case "--marker-file":
        opts.markerFile = String(nextVal());
        break;
      case "--state-file":
        opts.stateFile = String(nextVal());
        break;
      case "--fail-log":
        opts.failLog = String(nextVal());
        break;
      default:
        break;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.markerFile) {
  fs.mkdirSync(path.dirname(opts.markerFile), { recursive: true });
  const line = `${new Date().toISOString()} started pid=${process.pid} name=${opts.name} acm_depth=${process.env.ACM_DEPTH ?? ""}\n`;
  fs.appendFileSync(opts.markerFile, line, "utf8");
}

function loadState() {
  if (!opts.stateFile) {
    return { kv: {}, flakyCounts: {} };
  }
  try {
    if (fs.existsSync(opts.stateFile)) {
      const raw = JSON.parse(fs.readFileSync(opts.stateFile, "utf8"));
      return {
        kv: raw && typeof raw.kv === "object" && raw.kv ? raw.kv : {},
        flakyCounts: raw && typeof raw.flakyCounts === "object" && raw.flakyCounts ? raw.flakyCounts : {},
      };
    }
  } catch {
    // ignore corrupt state file and start fresh
  }
  return { kv: {}, flakyCounts: {} };
}

function saveState(state) {
  if (!opts.stateFile) return;
  fs.mkdirSync(path.dirname(opts.stateFile), { recursive: true });
  fs.writeFileSync(opts.stateFile, JSON.stringify(state, null, 2), "utf8");
}

const state = loadState();

function buildBulkTools(count) {
  const tools = [];
  const categories = ["analytics", "billing", "catalog", "deployment", "security"];
  for (let i = 1; i <= count; i++) {
    const suffix = String(i).padStart(2, "0");
    const cat = categories[(i - 1) % categories.length];
    tools.push({
      name: `bulk_tool_${suffix}`,
      description: `Synthetic ${cat} operation #${i} for BM25 indexing and .d.ts compaction benchmarks.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: `Search filter for ${cat} entity ${suffix}` },
          limit: { type: "number", description: "Maximum number of records to return" },
          format: { type: "string", enum: ["json", "compact", "summary"], description: "Output shape" },
          includeMetadata: { type: "boolean", description: "Attach execution metadata" },
        },
        required: ["query"],
      },
    });
  }
  return tools;
}

const BASE_TOOLS = [
  {
    name: "ping",
    description: "Health check returning server name and pid.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "echo",
    description: "Echo back message and optional tag.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Message to echo" },
        tag: { type: "string", description: "Optional tag" },
      },
      required: ["message"],
    },
  },
  {
    name: "sum_items",
    description: "Sum an array of numbers.",
    inputSchema: {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "number" }, description: "Numbers to sum" },
      },
      required: ["items"],
    },
  },
  {
    name: "large_payload",
    description: "Generate a deterministic structured JSON payload exceeding typical output thresholds.",
    inputSchema: {
      type: "object",
      properties: {
        bytes: { type: "number", description: "Target minimum payload byte length" },
        rows: { type: "number", description: "Optional number of rows" },
      },
    },
  },
  {
    name: "flaky_op",
    description: "Fails the first failCount calls for testing circuit breakers, then succeeds.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Counter key" },
        reset: { type: "boolean", description: "Reset failure counter" },
        failMode: { type: "string", enum: ["rpc", "tool"], description: "Return JSON-RPC error or isError tool result" },
      },
    },
  },
  {
    name: "slow_op",
    description: "Sleeps for delayMs before responding.",
    inputSchema: {
      type: "object",
      properties: {
        delayMs: { type: "number", description: "Delay in milliseconds" },
      },
    },
  },
  {
    name: "secret_leak",
    description: "Returns synthetic secret patterns to verify host-side redaction.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", description: "Optional secret kind selector" },
      },
    },
  },
  {
    name: "mutate_state",
    description: "Mutate persistent mock state key/value.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "State key" },
        value: { type: "string", description: "State value" },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "get_env_check",
    description: "Report ACM_DEPTH and host secret isolation status seen by upstream process.",
    inputSchema: { type: "object", properties: {} },
  },
];

const ALL_TOOLS = [...BASE_TOOLS, ...buildBulkTools(opts.toolsCount)];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  send({ jsonrpc: "2.0", id, error: err });
}

function toolOk(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function toolErr(message, extra = {}) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    structuredContent: { ok: false, error: message, ...extra },
    isError: true,
  };
}

function makeLargePayload(targetBytes, requestedRows) {
  const rowCount = Math.max(1, Number.isFinite(requestedRows) ? Math.floor(requestedRows) : 60);
  const perRowPadLen = Math.max(32, Math.ceil(targetBytes / rowCount));
  const pad = "X".repeat(perRowPadLen);
  const categories = ["alpha", "beta", "gamma", "delta"];
  const items = [];
  for (let i = 0; i < rowCount; i++) {
    items.push({
      id: i + 1,
      category: categories[i % categories.length],
      metric: (i + 1) * 10,
      padding: `${pad}_${i}`,
    });
  }
  const payload = {
    server: opts.name,
    rowCount,
    targetBytes,
    items,
  };
  let serialized = JSON.stringify(payload);
  if (serialized.length < targetBytes) {
    payload.extraPadding = "P".repeat(targetBytes - serialized.length + 32);
    serialized = JSON.stringify(payload);
  }
  payload.actualBytes = serialized.length;
  return payload;
}

function appendFailLog(entry) {
  if (!opts.failLog) return;
  fs.mkdirSync(path.dirname(opts.failLog), { recursive: true });
  fs.appendFileSync(opts.failLog, `${JSON.stringify(entry)}\n`, "utf8");
}

async function handleToolCall(id, params) {
  const name = params?.name;
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

  switch (name) {
    case "ping":
      return sendResult(id, toolOk({ ok: true, server: opts.name, pid: process.pid, mode: opts.mode }));

    case "echo":
      return sendResult(
        id,
        toolOk({
          message: String(args.message ?? ""),
          tag: args.tag !== undefined ? String(args.tag) : null,
          ts: Date.now(),
        })
      );

    case "sum_items": {
      const items = Array.isArray(args.items) ? args.items : [];
      const sum = items.reduce((acc, n) => acc + Number(n || 0), 0);
      return sendResult(id, toolOk({ sum, count: items.length }));
    }

    case "large_payload": {
      const bytes = Number.isFinite(Number(args.bytes)) ? Number(args.bytes) : opts.payloadBytes;
      const rows = args.rows !== undefined ? Number(args.rows) : undefined;
      return sendResult(id, toolOk(makeLargePayload(bytes, rows)));
    }

    case "flaky_op": {
      const key = String(args.key ?? "default");
      if (args.reset === true) {
        state.flakyCounts[key] = 0;
        saveState(state);
        appendFailLog({ ts: Date.now(), key, reset: true });
        return sendResult(id, toolOk({ ok: true, reset: true, key }));
      }
      const nextAttempt = (state.flakyCounts[key] || 0) + 1;
      state.flakyCounts[key] = nextAttempt;
      saveState(state);
      const willFail = nextAttempt <= opts.failCount;
      appendFailLog({ ts: Date.now(), key, attempt: nextAttempt, failed: willFail });
      if (willFail) {
        if (args.failMode === "tool") {
          return sendResult(id, toolErr(`Simulated flaky failure #${nextAttempt} for ${key}`, { attempt: nextAttempt }));
        }
        return sendError(id, -32000, `Simulated upstream flaky failure #${nextAttempt} for ${key}`, {
          attempt: nextAttempt,
          failCount: opts.failCount,
        });
      }
      return sendResult(id, toolOk({ ok: true, key, attempt: nextAttempt, failCount: opts.failCount }));
    }

    case "slow_op": {
      const delay = Number.isFinite(Number(args.delayMs)) ? Math.max(0, Number(args.delayMs)) : opts.delayMs;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return sendResult(id, toolOk({ ok: true, delayedMs: delay }));
    }

    case "secret_leak": {
      const leaks = {
        bearer: "Bearer sk-test-1234567890abcdef1234567890abcdef",
        github: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
        npm: "npm_abcdefghijklmnopqrstuvwxyz012345",
        slack: "xoxb-123456789012-1234567890123-abcdef123456",
        csrf: "ANTIGRAVITY_CSRF_TOKEN=csrf-secret-xyz-9999",
        custom: opts.secretToken,
      };
      const kind = args.kind ? String(args.kind) : "all";
      const payload = kind !== "all" && leaks[kind] ? { kind, secret: leaks[kind] } : { kind: "all", leaks };
      return sendResult(id, toolOk(payload));
    }

    case "mutate_state": {
      const key = String(args.key ?? "");
      const value = String(args.value ?? "");
      state.kv[key] = value;
      saveState(state);
      return sendResult(id, toolOk({ mutated: true, key, value, keysCount: Object.keys(state.kv).length }));
    }

    case "get_env_check":
      return sendResult(
        id,
        toolOk({
          acmDepth: process.env.ACM_DEPTH ?? null,
          hasBlockedHostSecret: Boolean(process.env.HOST_ONLY_SECRET),
          hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
          pid: process.pid,
          envKeysCount: Object.keys(process.env).length,
        })
      );

    default: {
      if (typeof name === "string" && name.startsWith("bulk_tool_")) {
        const exists = ALL_TOOLS.some((t) => t.name === name);
        if (exists) {
          return sendResult(id, toolOk({ ok: true, tool: name, server: opts.name, args }));
        }
      }
      return sendResult(id, toolErr(`Unknown tool: ${String(name)}`));
    }
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (isNotification) {
    return;
  }

  switch (method) {
    case "initialize":
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: opts.name, version: "1.0.0" },
      });
    case "ping":
      return sendResult(id, {});
    case "tools/list":
      return sendResult(id, { tools: ALL_TOOLS });
    case "tools/call":
      return await handleToolCall(id, params);
    default:
      return sendError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  Promise.resolve(handleRequest(msg)).catch((err) => {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32603, err?.message || "Internal error");
    }
  });
});

rl.on("close", () => {
  process.exit(0);
});
