#!/usr/bin/env node
/**
 * Standalone opaque-box mock Streamable HTTP MCP server.
 * Uses ONLY Node.js >=20 built-ins (`node:http`, `node:crypto`).
 */

import http from "node:http";
import crypto from "node:crypto";

function parseArgs(argv) {
  const opts = {
    port: 0,
    host: "127.0.0.1",
    name: "mock-http-mcp",
    expectedAuth: null,
    expectedHeaders: [],
    sse: false,
    failCount: 3,
    delayMs: 3000,
    payloadBytes: 40000,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eqIdx = arg.indexOf("=");
    const key = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;
    const nextVal = () => (inlineVal !== null ? inlineVal : argv[++i]);

    switch (key) {
      case "--port":
        opts.port = Math.max(0, Number.parseInt(nextVal(), 10) || 0);
        break;
      case "--host":
        opts.host = String(nextVal() ?? opts.host);
        break;
      case "--name":
        opts.name = String(nextVal() ?? opts.name);
        break;
      case "--expected-auth":
        opts.expectedAuth = String(nextVal());
        break;
      case "--expected-header": {
        const raw = String(nextVal() ?? "");
        const colon = raw.indexOf(":");
        if (colon > 0) {
          opts.expectedHeaders.push({
            name: raw.slice(0, colon).trim().toLowerCase(),
            value: raw.slice(colon + 1).trim(),
          });
        }
        break;
      }
      case "--sse":
        opts.sse = true;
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
      default:
        break;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const sessionId = crypto.randomUUID();

const control = {
  failNextN: 0,
  forceStatus: null,
};

const stats = {
  startedAt: new Date().toISOString(),
  requests: 0,
  mcpRequests: 0,
  unauthorizedCount: 0,
  toolCalls: 0,
  flakyCounts: {},
  lastHeaders: {},
  headerHistory: [],
};

const HTTP_TOOLS = [
  {
    name: "http_ping",
    description: "HTTP MCP health check returning server name and pid.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "http_echo",
    description: "Echo message and optional tag over Streamable HTTP.",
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
    name: "http_large_payload",
    description: "Generate deterministic large JSON payload over HTTP (>32KB default).",
    inputSchema: {
      type: "object",
      properties: {
        bytes: { type: "number", description: "Minimum target byte length" },
        rows: { type: "number", description: "Optional row count" },
      },
    },
  },
  {
    name: "http_flaky_op",
    description: "Fails first failCount calls for HTTP circuit breaker testing, then succeeds.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Counter key" },
        reset: { type: "boolean", description: "Reset failure counter" },
      },
    },
  },
  {
    name: "http_slow_op",
    description: "Delays response by delayMs milliseconds.",
    inputSchema: {
      type: "object",
      properties: {
        delayMs: { type: "number", description: "Delay in ms" },
      },
    },
  },
  {
    name: "http_secret_leak",
    description: "Returns synthetic secret tokens to verify host-side redaction.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", description: "Optional secret type" },
      },
    },
  },
];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendMcpResponse(req, res, rpcPayload) {
  const accept = String(req.headers.accept || "");
  const useSse = opts.sse || (opts.sse && accept.includes("text/event-stream"));
  if (useSse) {
    const sseBody = `event: message\ndata: ${JSON.stringify(rpcPayload)}\n\n`;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "mcp-session-id": sessionId,
    });
    res.end(sseBody);
    return;
  }
  sendJson(res, 200, rpcPayload, { "mcp-session-id": sessionId });
}

function checkAuth(req) {
  if (opts.expectedAuth !== null) {
    const auth = req.headers.authorization;
    if (auth !== opts.expectedAuth) {
      return { ok: false, reason: "Authorization header mismatch" };
    }
  }
  for (const h of opts.expectedHeaders) {
    if (req.headers[h.name] !== h.value) {
      return { ok: false, reason: `Missing or mismatched header: ${h.name}` };
    }
  }
  return { ok: true };
}

function toolOk(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function toolErr(message) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    structuredContent: { ok: false, error: message },
    isError: true,
  };
}

function makeLargePayload(targetBytes, requestedRows) {
  const rowCount = Math.max(1, Number.isFinite(requestedRows) ? Math.floor(requestedRows) : 60);
  const perRowPadLen = Math.max(32, Math.ceil(targetBytes / rowCount));
  const pad = "H".repeat(perRowPadLen);
  const items = [];
  for (let i = 0; i < rowCount; i++) {
    items.push({ id: i + 1, channel: "http", score: (i + 1) * 7, padding: `${pad}_${i}` });
  }
  const payload = { server: opts.name, rowCount, targetBytes, items };
  let serialized = JSON.stringify(payload);
  if (serialized.length < targetBytes) {
    payload.extraPadding = "Q".repeat(targetBytes - serialized.length + 32);
    serialized = JSON.stringify(payload);
  }
  payload.actualBytes = serialized.length;
  return payload;
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || id === undefined || id === null) {
    return null;
  }

  switch (method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: opts.name, version: "1.0.0" },
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: HTTP_TOOLS } };
    case "tools/call": {
      stats.toolCalls += 1;
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      switch (name) {
        case "http_ping":
          return { jsonrpc: "2.0", id, result: toolOk({ ok: true, server: opts.name, pid: process.pid, transport: "http" }) };
        case "http_echo":
          return {
            jsonrpc: "2.0",
            id,
            result: toolOk({
              message: String(args.message ?? ""),
              tag: args.tag !== undefined ? String(args.tag) : null,
              ts: Date.now(),
            }),
          };
        case "http_large_payload": {
          const bytes = Number.isFinite(Number(args.bytes)) ? Number(args.bytes) : opts.payloadBytes;
          const rows = args.rows !== undefined ? Number(args.rows) : undefined;
          return { jsonrpc: "2.0", id, result: toolOk(makeLargePayload(bytes, rows)) };
        }
        case "http_flaky_op": {
          const key = String(args.key ?? "default");
          if (args.reset === true) {
            stats.flakyCounts[key] = 0;
            return { jsonrpc: "2.0", id, result: toolOk({ ok: true, reset: true, key }) };
          }
          const nextAttempt = (stats.flakyCounts[key] || 0) + 1;
          stats.flakyCounts[key] = nextAttempt;
          if (nextAttempt <= opts.failCount) {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32000,
                message: `Simulated HTTP flaky failure #${nextAttempt} for ${key}`,
              },
            };
          }
          return { jsonrpc: "2.0", id, result: toolOk({ ok: true, key, attempt: nextAttempt }) };
        }
        case "http_slow_op": {
          const delay = Number.isFinite(Number(args.delayMs)) ? Math.max(0, Number(args.delayMs)) : opts.delayMs;
          await new Promise((resolve) => setTimeout(resolve, delay));
          return { jsonrpc: "2.0", id, result: toolOk({ ok: true, delayedMs: delay }) };
        }
        case "http_secret_leak":
          return {
            jsonrpc: "2.0",
            id,
            result: toolOk({
              bearer: "Bearer sk-http-1234567890abcdef123456",
              github: "gho_abcdefghijklmnopqrstuvwxyz0123456789",
              jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJodHRwIjp0cnVlfQ.sig987654321",
            }),
          };
        default:
          return { jsonrpc: "2.0", id, result: toolErr(`Unknown tool: ${String(name)}`) };
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

const activeSseStreams = new Set();

const server = http.createServer(async (req, res) => {
  stats.requests += 1;
  const reqUrl = new URL(req.url || "/", `http://${opts.host}`);

  if (req.method === "GET" && reqUrl.pathname === "/__stats") {
    return sendJson(res, 200, {
      ...stats,
      failNextN: control.failNextN,
      forceStatus: control.forceStatus,
    });
  }

  if (req.method === "POST" && reqUrl.pathname === "/__control") {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      if (body.reset === true) {
        control.failNextN = 0;
        control.forceStatus = null;
        stats.flakyCounts = {};
      }
      if (typeof body.failNextN === "number") {
        control.failNextN = Math.max(0, body.failNextN);
      }
      if (body.forceStatus === null || typeof body.forceStatus === "number") {
        control.forceStatus = body.forceStatus;
      }
      return sendJson(res, 200, { ok: true, failNextN: control.failNextN, forceStatus: control.forceStatus });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (reqUrl.pathname !== "/mcp") {
    return sendJson(res, 404, { error: "Not found" });
  }

  stats.mcpRequests += 1;
  stats.lastHeaders = { ...req.headers };
  stats.headerHistory.push({ ...req.headers });
  if (stats.headerHistory.length > 50) stats.headerHistory.shift();

  const authCheck = checkAuth(req);
  if (!authCheck.ok) {
    stats.unauthorizedCount += 1;
    return sendJson(res, 401, { error: "Unauthorized", detail: authCheck.reason });
  }

  if (control.forceStatus !== null) {
    return sendJson(res, control.forceStatus, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: `Injected HTTP status ${control.forceStatus}` },
    });
  }

  if (control.failNextN > 0) {
    control.failNextN -= 1;
    return sendJson(res, 500, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Injected transient HTTP 500 fault" },
    });
  }

  if (req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "mcp-session-id": sessionId,
    });
    res.write(": connected\n\n");
    activeSseStreams.add(res);
    req.on("close", () => activeSseStreams.delete(res));
    return;
  }

  if (req.method === "DELETE") {
    return sendJson(res, 200, { ok: true, closed: true, sessionId });
  }

  if (req.method === "POST") {
    let raw = "";
    try {
      raw = await readBody(req);
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const results = [];
        for (const item of parsed) {
          const out = await handleRpc(item);
          if (out !== null) results.push(out);
        }
        return sendMcpResponse(req, res, results);
      }
      const out = await handleRpc(parsed);
      if (out === null) {
        res.writeHead(202, { "mcp-session-id": sessionId });
        return res.end();
      }
      return sendMcpResponse(req, res, out);
    } catch (err) {
      return sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      });
    }
  }

  return sendJson(res, 405, { error: "Method Not Allowed" });
});

server.listen(opts.port, opts.host, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : opts.port;
  const info = {
    ready: true,
    port: actualPort,
    url: `http://${opts.host}:${actualPort}/mcp`,
    controlUrl: `http://${opts.host}:${actualPort}`,
  };
  process.stdout.write(`${JSON.stringify(info)}\n`);
});

function shutdown() {
  for (const stream of activeSseStreams) {
    try {
      stream.end();
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
