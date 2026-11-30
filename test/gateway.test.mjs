import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  compileNamespaceDts,
  compileToolSignature,
  jsonSchemaToTs,
} from "../src/indexer/dts-compiler.mjs";
import {
  BUILTIN_KV_TOOLS,
  BUILTIN_WORKSPACE_TOOLS,
  discoverAntigravityMcp,
  expandTemplateVars,
} from "../src/indexer/config-discovery.mjs";
import { Bm25ToolIndex, levenshteinDistance, tokenize } from "../src/indexer/bm25-index.mjs";
import { CircuitBreaker, CircuitOpenError } from "../src/multiplexer/circuit-breaker.mjs";
import {
  UpstreamClientPool,
  buildUpstreamStdioEnv,
  unwrapMcpToolResult,
} from "../src/multiplexer/client-pool.mjs";
import { TelemetryStore } from "../src/gateway/telemetry.mjs";
import {
  INSPECTOR_MIME_TYPE,
  INSPECTOR_URI,
  createGatewayServer,
  extractReferencedMcpTools,
} from "../src/gateway/mcp-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_STDIO_PATH = path.resolve(REPO_ROOT, "e2e/mocks/mock-stdio-mcp.mjs");

function makeTmpEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-m2-test-"));
  const homeDir = path.join(rootDir, "home");
  const geminiConfigDir = path.join(homeDir, ".gemini", "config");
  const pluginsDir = path.join(geminiConfigDir, "plugins");
  const appDataDir = path.join(homeDir, ".gemini", "antigravity");
  const mcpCacheDir = path.join(appDataDir, "mcp");
  const workspaceDir = path.join(rootDir, "workspace");
  const dataDir = path.join(rootDir, "data");

  for (const d of [homeDir, geminiConfigDir, pluginsDir, appDataDir, mcpCacheDir, workspaceDir, dataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  return {
    rootDir,
    homeDir,
    geminiConfigDir,
    pluginsDir,
    appDataDir,
    mcpCacheDir,
    workspaceDir,
    dataDir,
    writeJson(filePath, obj) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
    },
    writeFile(filePath, text) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, text, "utf8");
    },
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

async function startInlineHttpMcp({ expectedAuth = null, useSse = false, failNextN = 0 } = {}) {
  let remainingFails = failNextN;
  let mcpHits = 0;
  let lastHeaders = {};

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url !== "/mcp") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      mcpHits += 1;
      lastHeaders = { ...req.headers };

      if (expectedAuth && req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (remainingFails > 0) {
        remainingFails -= 1;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "injected 500" } }));
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ closed: true }));
        return;
      }

      const msg = JSON.parse(raw);
      if (msg.method === "notifications/initialized" || msg.id === undefined) {
        res.writeHead(202, { "mcp-session-id": "sess-1" });
        res.end();
        return;
      }

      let rpcResp;
      if (msg.method === "initialize") {
        rpcResp = {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "inline-http", version: "1.0.0" },
          },
        };
      } else if (msg.method === "tools/call" && msg.params?.name === "http_echo") {
        const payload = { echoed: msg.params.arguments?.message ?? "", transport: useSse ? "sse" : "json" };
        rpcResp = {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        };
      } else {
        rpcResp = {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unknown method/tool: ${msg.method}` },
        };
      }

      if (useSse) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "mcp-session-id": "sess-1",
        });
        res.end(`event: message\ndata: ${JSON.stringify(rpcResp)}\n\n`);
      } else {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "sess-1",
        });
        res.end(JSON.stringify(rpcResp));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    getStats: () => ({ mcpHits, lastHeaders }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("M2 Indexer: .d.ts Compiler", () => {
  it("compiles primitives, arrays, required vs optional, enums, anyOf/oneOf, and reserved keys", () => {
    const ts = jsonSchemaToTs({
      type: "object",
      properties: {
        title: { type: "string" },
        count: { type: "integer" },
        active: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["fast", "deep"] },
        payload: { anyOf: [{ type: "string" }, { type: "number" }] },
        choice: { oneOf: [{ type: "boolean" }, { type: "array", items: { type: "string" } }] },
        nested: {
          type: "object",
          properties: {
            class: { type: "string" },
            "x-header": { type: "string" },
          },
        },
      },
      required: ["title", "mode"],
    });

    assert.match(ts, /title:\s*string/);
    assert.match(ts, /count\?:\s*number/);
    assert.match(ts, /active\?:\s*boolean/);
    assert.match(ts, /tags\?:\s*string\[\]/);
    assert.match(ts, /mode:\s*"fast"\s*\|\s*"deep"/);
    assert.match(ts, /payload\?:\s*string\s*\|\s*number/);
    assert.match(ts, /"x-header"\?:\s*string/);
  });

  it("emits empty string for empty list and declare namespace blocks for mixed tools", () => {
    assert.equal(compileNamespaceDts([]), "");
    const dts = compileNamespaceDts([
      BUILTIN_WORKSPACE_TOOLS[0],
      BUILTIN_KV_TOOLS[0],
      {
        kind: "mcp",
        server: "catalog_srv",
        tool: "find_orders",
        description: "Find customer orders",
        inputSchema: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
      },
    ]);
    assert.match(dts, /declare namespace workspace/);
    assert.match(dts, /declare namespace kv/);
    assert.match(dts, /declare namespace mcp/);
    assert.match(dts, /namespace catalog_srv/);
    assert.match(dts, /function find_orders\(args: \{ status: string \}\): Promise<any>;/);
    assert.match(compileToolSignature({ server: "s", tool: "empty_op", inputSchema: {} }), /args\?: Record<string, unknown>/);
  });
});

describe("M2 Indexer: 0ms Config & Pre-Schema Discovery", () => {
  it("discovers global, active plugin, workspace plugin configs, pre-cached schemas, and excludes self/disabled", (t) => {
    const tmp = makeTmpEnv();
    t.after(() => tmp.cleanup());

    // Global config disabling one plugin
    tmp.writeJson(path.join(tmp.geminiConfigDir, "config.json"), {
      plugins: {
        plug_off: { enabled: false },
        plug_on: { enabled: true },
      },
    });

    // Global mcp_config with self, disabled, and valid server
    tmp.writeJson(path.join(tmp.geminiConfigDir, "mcp_config.json"), {
      mcpServers: {
        "code-mode": { command: "node", args: ["self.mjs"] },
        "antigravity-code-mode_code-mode": { command: "node", args: ["self2.mjs"] },
        disabled_srv: { command: "node", args: ["disabled.mjs"], disabled: true },
        real_srv: { command: "node", args: ["real.mjs"] },
      },
    });

    // Active global plugin with ${PLUGIN_ROOT} and ${PLUGIN_DATA}
    tmp.writeJson(path.join(tmp.pluginsDir, "plug_on", "plugin.json"), { name: "plug_on", version: "1.0.0" });
    tmp.writeJson(path.join(tmp.pluginsDir, "plug_on", "mcp_config.json"), {
      mcpServers: {
        core: {
          command: "node",
          args: ["${PLUGIN_ROOT}/srv.mjs", "--data=${PLUGIN_DATA}"],
          env: { PLUG_ROOT: "${PLUGIN_ROOT}" },
        },
      },
    });

    // Disabled global plugin (via config.json)
    tmp.writeJson(path.join(tmp.pluginsDir, "plug_off", "plugin.json"), { name: "plug_off", version: "1.0.0" });
    tmp.writeJson(path.join(tmp.pluginsDir, "plug_off", "mcp_config.json"), {
      mcpServers: { s: { command: "node", args: ["off.mjs"] } },
    });

    // Disabled global plugin (via plugin.json)
    tmp.writeJson(path.join(tmp.pluginsDir, "plug_manifest_off", "plugin.json"), {
      name: "plug_manifest_off",
      version: "1.0.0",
      disabled: true,
    });
    tmp.writeJson(path.join(tmp.pluginsDir, "plug_manifest_off", "mcp_config.json"), {
      mcpServers: { s: { command: "node", args: ["off2.mjs"] } },
    });

    // Workspace-local plugin
    const wsPlugDir = path.join(tmp.workspaceDir, ".agents", "plugins", "ws_plug");
    tmp.writeJson(path.join(wsPlugDir, "plugin.json"), { name: "ws_plug", version: "1.0.0" });
    tmp.writeJson(path.join(wsPlugDir, "mcp_config.json"), {
      mcpServers: { local: { command: "node", args: ["local.mjs"] } },
    });

    // Pre-cached schemas (parameters, inputSchema, empty {}, malformed JSON, instructions.md, self, disabled)
    tmp.writeJson(path.join(tmp.mcpCacheDir, "real_srv", "tool_params.json"), {
      name: "tool_params",
      description: "Uses parameters field",
      parameters: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
    });
    tmp.writeJson(path.join(tmp.mcpCacheDir, "real_srv", "tool_input.json"), {
      name: "tool_input",
      description: "Uses inputSchema field",
      inputSchema: { type: "object", properties: { b: { type: "number" } } },
    });
    tmp.writeFile(path.join(tmp.mcpCacheDir, "real_srv", "broken.json"), "{ invalid json");
    tmp.writeFile(path.join(tmp.mcpCacheDir, "real_srv", "instructions.md"), "# docs\n");
    tmp.writeJson(path.join(tmp.mcpCacheDir, "code-mode", "cm_execute.json"), {
      name: "cm_execute",
      parameters: {},
    });
    tmp.writeJson(path.join(tmp.mcpCacheDir, "disabled_srv", "hidden.json"), {
      name: "hidden",
      parameters: {},
    });
    tmp.writeJson(path.join(tmp.mcpCacheDir, "plug_off_s", "off_tool.json"), {
      name: "off_tool",
      parameters: {},
    });
    tmp.writeJson(path.join(tmp.mcpCacheDir, "plug_manifest_off_s", "off_tool2.json"), {
      name: "off_tool2",
      parameters: {},
    });
    tmp.writeJson(path.join(tmp.mcpCacheDir, "plug_on_core", "on_tool.json"), {
      name: "on_tool",
      description: "Active plugin tool",
      parameters: {},
    });

    const result = discoverAntigravityMcp({
      homeDir: tmp.homeDir,
      appDataDir: tmp.appDataDir,
      workspaceRoot: tmp.workspaceDir,
    });

    assert.equal(result.servers.has("code-mode"), false);
    assert.equal(result.servers.has("antigravity-code-mode_code-mode"), false);
    assert.equal(result.servers.has("disabled_srv"), false);
    assert.equal(result.servers.has("plug_off_s"), false);
    assert.equal(result.servers.has("plug_manifest_off_s"), false);

    assert.equal(result.servers.has("real_srv"), true);
    assert.equal(result.servers.has("plug_on_core"), true);
    assert.equal(result.servers.has("ws_plug_local"), true);

    const plugOnCfg = result.servers.get("plug_on_core");
    assert.equal(plugOnCfg.args[0], path.join(tmp.pluginsDir, "plug_on", "srv.mjs"));
    assert.equal(plugOnCfg.args[1], `--data=${path.join(tmp.appDataDir, "plugin_data", "plug_on")}`);
    assert.equal(plugOnCfg.env.PLUG_ROOT, path.join(tmp.pluginsDir, "plug_on"));

    const toolNames = result.tools.map((x) => `${x.server}.${x.tool}`);
    assert.ok(toolNames.includes("real_srv.tool_params"));
    assert.ok(toolNames.includes("real_srv.tool_input"));
    assert.ok(toolNames.includes("plug_on_core.on_tool"));
    assert.equal(toolNames.includes("code-mode.cm_execute"), false);
    assert.equal(toolNames.includes("disabled_srv.hidden"), false);
    assert.equal(toolNames.includes("plug_off_s.off_tool"), false);
    assert.equal(toolNames.includes("plug_manifest_off_s.off_tool2"), false);
    assert.ok(result.totalRawSchemaBytes > 0);
    assert.equal(expandTemplateVars("${A}/${B}", { A: "x", B: "y" }), "x/y");
  });
});

describe("M2 Indexer: BM25 + Fuzzy Search", () => {
  it("ranks exact matches, resolves typos via fuzzy match, filters kind/server, and handles edge queries", () => {
    const idx = new Bm25ToolIndex([
      ...BUILTIN_WORKSPACE_TOOLS,
      ...BUILTIN_KV_TOOLS,
      {
        kind: "mcp",
        server: "code_srv",
        tool: "search_code",
        description: "Search repository source code",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
      {
        kind: "mcp",
        server: "other_srv",
        tool: "search_code",
        description: "Another search code tool",
        inputSchema: { type: "object" },
      },
      {
        kind: "mcp",
        server: "code_srv",
        tool: "list_issues",
        description: "List open issues",
        inputSchema: { type: "object" },
      },
    ]);

    assert.deepEqual(tokenize("camelCase_snake-kebab.foo[0]"), ["camel", "case", "snake", "kebab", "foo", "0"]);
    assert.equal(levenshteinDistance("serch", "search"), 1);

    // Fuzzy typo match
    const fuzzy = idx.search({ query: "serch_cde", kind: "mcp", limit: 2 });
    assert.ok(fuzzy.matches.length <= 2);
    assert.ok(fuzzy.matches.some((m) => m.tool === "search_code"));

    // Server filter
    const scoped = idx.search({ query: "search_code", server: "code_srv" });
    assert.ok(scoped.matches.length >= 1);
    assert.ok(scoped.matches.every((m) => m.server === "code_srv"));

    // Kind filters
    const ws = idx.search({ query: "workspace", kind: "workspace", limit: 10 });
    assert.equal(ws.matches.length, 5);
    assert.ok(ws.matches.every((m) => m.server === "workspace"));

    const kv = idx.search({ query: "kv", kind: "kv", limit: 10 });
    assert.equal(kv.matches.length, 4);
    assert.ok(kv.matches.every((m) => m.server === "kv"));

    // Empty query produces bounded non-NaN results
    const empty = idx.search({ query: "   ", limit: 3 });
    assert.equal(empty.matches.length, 3);
    assert.ok(empty.matches.every((m) => Number.isFinite(m.score) && !Number.isNaN(m.score)));

    // Unmatched gibberish returns empty matches + empty dts
    const miss = idx.search({ query: "zzzz_nonexistent_qwerty_98765" });
    assert.deepEqual(miss.matches, []);
    assert.equal(miss.dts, "");

    // Regex special characters never throw
    const punct = idx.search({ query: "foo.bar[0](*)+?\\^$" });
    assert.ok(Array.isArray(punct.matches));
  });
});

describe("M2 Multiplexer: Circuit Breaker & Client Pool", () => {
  it("transitions CLOSED -> OPEN (after 3 failures) -> HALF_OPEN (after cooldown) -> CLOSED on probe success", () => {
    let now = 1000;
    const cb = new CircuitBreaker({
      serverName: "flaky",
      failureThreshold: 3,
      cooldownMs: 30_000,
      now: () => now,
    });

    assert.equal(cb.canAttempt().allowed, true);
    cb.recordFailure(new Error("fail 1"));
    cb.recordFailure(new Error("fail 2"));
    assert.equal(cb.state, "closed");
    cb.recordFailure(new Error("fail 3"));
    assert.equal(cb.state, "open");
    assert.equal(cb.tripCount, 1);

    assert.throws(() => cb.assertAllowed(), CircuitOpenError);

    // Advance past cooldown -> HALF_OPEN allows 1 probe
    now += 30_001;
    const probe = cb.canAttempt();
    assert.equal(probe.allowed, true);
    assert.equal(probe.state, "half_open");
    // Second concurrent probe blocked while first in flight
    assert.equal(cb.canAttempt().allowed, false);

    // Probe succeeds -> CLOSED
    cb.recordSuccess();
    assert.equal(cb.state, "closed");
    assert.equal(cb.failureCount, 0);

    // Re-open and fail probe -> immediately OPEN again
    cb.recordFailure("e1");
    cb.recordFailure("e2");
    cb.recordFailure("e3");
    now += 30_001;
    assert.equal(cb.canAttempt().state, "half_open");
    cb.recordFailure("probe failed");
    assert.equal(cb.state, "open");
    assert.equal(cb.tripCount, 3);
  });

  it("isolates host secrets in stdio env and increments ACM_DEPTH", () => {
    const env = buildUpstreamStdioEnv(
      {
        PATH: "/usr/bin",
        HOME: "/tmp/home",
        ANTIGRAVITY_CSRF_TOKEN: "secret-csrf",
        HOST_ONLY_SECRET: "secret-host",
        GITHUB_TOKEN: "ghp_secret",
      },
      { UPSTREAM_CUSTOM: "allowed-val" },
      0,
    );
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.UPSTREAM_CUSTOM, "allowed-val");
    assert.equal(env.ACM_DEPTH, "1");
    assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(env.HOST_ONLY_SECRET, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);

    // unwrapMcpToolResult handles structuredContent, JSON text, and isError
    assert.deepEqual(unwrapMcpToolResult({ structuredContent: { a: 1 } }).value, { a: 1 });
    assert.deepEqual(
      unwrapMcpToolResult({ content: [{ type: "text", text: '{"b":2}' }] }).value,
      { b: 2 },
    );
    assert.throws(
      () => unwrapMcpToolResult({ isError: true, content: [{ type: "text", text: "boom" }] }),
      /boom/,
    );
  });

  it("connects lazily over stdio, reuses process, and trips circuit breaker on HTTP 500 + supports SSE", async (t) => {
    const tmp = makeTmpEnv();
    t.after(() => tmp.cleanup());

    const markerFile = path.join(tmp.rootDir, "lazy.marker");
    const httpJson = await startInlineHttpMcp({ expectedAuth: "Bearer tok-json", useSse: false });
    const httpSse = await startInlineHttpMcp({ expectedAuth: "Bearer tok-sse", useSse: true });
    const httpFault = await startInlineHttpMcp({ failNextN: 5 });

    t.after(async () => {
      await httpJson.close();
      await httpSse.close();
      await httpFault.close();
    });

    const servers = new Map([
      [
        "stdio_srv",
        {
          name: "stdio_srv",
          transport: "stdio",
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=stdio_srv", `--marker-file=${markerFile}`],
          env: {},
        },
      ],
      [
        "http_json",
        {
          name: "http_json",
          transport: "http",
          serverUrl: httpJson.url,
          headers: { Authorization: "Bearer tok-json" },
        },
      ],
      [
        "http_sse",
        {
          name: "http_sse",
          transport: "http",
          serverUrl: httpSse.url,
          headers: { Authorization: "Bearer tok-sse" },
        },
      ],
      [
        "http_fault",
        {
          name: "http_fault",
          transport: "http",
          serverUrl: httpFault.url,
          headers: {},
        },
      ],
    ]);

    const pool = new UpstreamClientPool({
      servers,
      hostEnv: { ...process.env, HOST_ONLY_SECRET: "must-not-leak", ANTIGRAVITY_CSRF_TOKEN: "csrf-no" },
      currentDepth: 0,
    });
    t.after(() => pool.closeAll());

    // Lazy proof: marker does not exist before first call
    assert.equal(fs.existsSync(markerFile), false);

    const p1 = await pool.callTool("stdio_srv", "ping", {});
    const p2 = await pool.callTool("stdio_srv", "ping", {});
    assert.equal(fs.existsSync(markerFile), true);
    assert.equal(p1.pid, p2.pid);

    const envCheck = await pool.callTool("stdio_srv", "get_env_check", {});
    assert.equal(envCheck.acmDepth, "1");
    assert.equal(envCheck.hasBlockedHostSecret, false);
    assert.equal(envCheck.hasCsrfToken, false);

    // HTTP JSON + SSE
    const rJson = await pool.callTool("http_json", "http_echo", { message: "hi-json" });
    assert.deepEqual(rJson, { echoed: "hi-json", transport: "json" });
    const rSse = await pool.callTool("http_sse", "http_echo", { message: "hi-sse" });
    assert.deepEqual(rSse, { echoed: "hi-sse", transport: "sse" });

    // HTTP circuit breaker trips after 3 failures; 4th does NOT hit server
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(() => pool.callTool("http_fault", "http_echo", { message: "x" }), /500/);
    }
    const hitsBefore4th = httpFault.getStats().mcpHits;
    await assert.rejects(() => pool.callTool("http_fault", "http_echo", { message: "x" }), CircuitOpenError);
    assert.equal(httpFault.getStats().mcpHits, hitsBefore4th);
  });
});

describe("M2 Gateway: End-to-End MCP Protocol, Tools, Spill, Telemetry & Recursion Guard", () => {
  it("extracts statically referenced mcp.<server>.<tool> calls for configured servers only", () => {
    const refs = extractReferencedMcpTools(
      `
        const a = await mcp.srv_a.ping({});
        const b = await mcp["srv_b"]["echo"]({});
        const c = mcp.srv_a;
        await c.other({});
        await mcp.unconfigured.nope({});
      `,
      new Set(["srv_a", "srv_b"]),
    );
    const ids = refs.map((r) => `${r.server}.${r.tool}`).sort();
    assert.deepEqual(ids, ["srv_a.other", "srv_a.ping", "srv_b.echo"]);
  });

  it("handles initialize, tools/list, resources, cm_search, cm_execute, $ref cm_inspect, telemetry, and inspector actions", async (t) => {
    const tmp = makeTmpEnv();
    t.after(() => tmp.cleanup());

    tmp.writeFile(path.join(tmp.workspaceDir, "hello.txt"), "line1\nline2\n");
    const markerFile = path.join(tmp.rootDir, "gw-lazy.marker");

    tmp.writeJson(path.join(tmp.geminiConfigDir, "mcp_config.json"), {
      mcpServers: {
        mock_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=mock_srv", "--payload-bytes=24000", `--marker-file=${markerFile}`],
        },
      },
    });
    tmp.writeJson(path.join(tmp.mcpCacheDir, "mock_srv", "sum_items.json"), {
      name: "sum_items",
      description: "Sum array of numbers",
      parameters: {
        type: "object",
        properties: { items: { type: "array", items: { type: "number" } } },
        required: ["items"],
      },
    });

    const gw = createGatewayServer({
      homeDir: tmp.homeDir,
      appDataDir: tmp.appDataDir,
      workspaceRoot: tmp.workspaceDir,
      dataDir: tmp.dataDir,
      env: { ...process.env, HOME: tmp.homeDir, ANTIGRAVITY_APP_DATA_DIR: tmp.appDataDir, ACM_DEPTH: "0" },
    });
    t.after(() => gw.close());

    // 1. initialize + ping + unknown method
    const initRes = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(initRes.result.protocolVersion, "2025-03-26");
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);

    const unknownMethod = await gw.handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "nope/method" });
    assert.equal(unknownMethod.error.code, -32601);

    // 2. tools/list & _meta verification
    const listRes = await gw.handleJsonRpcMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = listRes.result.tools;
    const byName = new Map(tools.map((x) => [x.name, x]));
    assert.equal(byName.get("cm_open_inspector")._meta.ui.resourceUri, INSPECTOR_URI);
    assert.ok(byName.get("cm_open_inspector")._meta["com.google.antigravity/ui"].entrypoints.some((e) => e.type === "aux_pane"));
    assert.deepEqual(byName.get("cm_inspector_snapshot")._meta.ui.visibility, ["app"]);
    assert.deepEqual(byName.get("cm_inspector_action")._meta.ui.visibility, ["app"]);

    // 3. resources/list & resources/read
    const resList = await gw.handleJsonRpcMessage({ jsonrpc: "2.0", id: 4, method: "resources/list" });
    assert.equal(resList.result.resources[0].uri, INSPECTOR_URI);
    assert.equal(resList.result.resources[0].mimeType, INSPECTOR_MIME_TYPE);

    const resRead = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "resources/read",
      params: { uri: INSPECTOR_URI },
    });
    assert.equal(resRead.result.contents[0]._meta.ui.prefersBorder, false);
    assert.match(resRead.result.contents[0].text, /<!doctype html/i);

    const resMissing = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "resources/read",
      params: { uri: "ui://code-mode/missing.html" },
    });
    assert.equal(resMissing.error.code, -32002);

    // 4. cm_search does NOT spawn upstream stdio server
    const searchRes = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "cm_search", arguments: { query: "sum numbers" } },
    });
    assert.ok(searchRes.result.structuredContent.matches.some((m) => m.tool === "sum_items"));
    assert.equal(fs.existsSync(markerFile), false);

    // 5. cm_execute invokes lazy stdio MCP + workspace.read in 1 turn and computes token savings
    const execRes = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "cm_execute",
        arguments: {
          code: `
            const [file, summed, big] = await Promise.all([
              workspace.read({ path: "hello.txt" }),
              mcp.mock_srv.sum_items({ items: [10, 20, 12] }),
              mcp.mock_srv.large_payload({ bytes: 24000, rows: 40 }),
            ]);
            return { lines: file.totalLines, sum: summed.sum, rows: big.items.length };
          `,
        },
      },
    });
    const sc = execRes.result.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.spilled, false);
    assert.deepEqual(sc.returnValue, { lines: 3, sum: 42, rows: 40 });
    assert.equal(sc.toolCallCount, 3);
    assert.ok(sc.estimatedTokensSaved > 1000, `Expected significant tokens saved, got ${sc.estimatedTokensSaved}`);
    assert.equal(fs.existsSync(markerFile), true);

    // 6. cm_execute spill + cm_inspect handleId & runId
    const spillExec = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "cm_execute",
        arguments: {
          code: `return { head: "ALPHA", pad: "Z".repeat(6000), tail: "OMEGA" };`,
          maxOutputBytes: 512,
        },
      },
    });
    assert.equal(spillExec.result.structuredContent.spilled, true);
    const handleId = spillExec.result.structuredContent.handleId;
    assert.match(handleId, /^\$ref:[a-zA-Z0-9_-]+$/);

    const inspHandle = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "cm_inspect", arguments: { handleId, jqPath: ".tail" } },
    });
    assert.equal(inspHandle.result.structuredContent.slice, "OMEGA");

    const inspRun = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "cm_inspect", arguments: { runId: sc.runId } },
    });
    assert.equal(inspRun.result.structuredContent.runId, sc.runId);
    assert.equal(inspRun.result.structuredContent.telemetry.callDag.length, 3);

    // 7. cm_inspector_snapshot & cm_inspector_action
    const snap = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "cm_inspector_snapshot", arguments: {} },
    });
    assert.ok(snap.result.structuredContent.runs.some((r) => r.runId === sc.runId));

    const actSearch = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "cm_inspector_action", arguments: { action: "search", query: "workspace" } },
    });
    assert.ok(actSearch.result.structuredContent.matches.length > 0);

    const actClear = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "cm_inspector_action", arguments: { action: "clear_spill" } },
    });
    assert.equal(actClear.result.structuredContent.ok, true);

    const postClearInspect = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "cm_inspect", arguments: { handleId } },
    });
    assert.equal(postClearInspect.result.isError, true);

    const actInvalid = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "cm_inspector_action", arguments: { action: "nope_xyz" } },
    });
    assert.equal(actInvalid.result.isError, true);
  });

  it("enforces ACM_DEPTH recursion guard on cm_execute", async (t) => {
    const tmp = makeTmpEnv();
    t.after(() => tmp.cleanup());

    const gw = createGatewayServer({
      homeDir: tmp.homeDir,
      appDataDir: tmp.appDataDir,
      workspaceRoot: tmp.workspaceDir,
      dataDir: tmp.dataDir,
      env: { ...process.env, HOME: tmp.homeDir, ACM_DEPTH: "1" },
    });
    t.after(() => gw.close());

    const res = await gw.handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cm_execute", arguments: { code: "return 1 + 1;" } },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /ACM_DEPTH|recursion/i);
  });

  it("TelemetryStore evicts oldest runs beyond ring buffer capacity", () => {
    const store = new TelemetryStore({ maxRuns: 3 });
    for (let i = 1; i <= 5; i += 1) {
      store.recordRun({
        runId: `r${i}`,
        mode: "readonly",
        ok: true,
        spilled: false,
        durationMs: 10,
        toolCalls: [],
        rawIntermediateBytes: 1000,
        returnedBytes: 200,
      });
    }
    assert.equal(store.getRun("r1"), null);
    assert.equal(store.getRun("r2"), null);
    assert.ok(store.getRun("r3"));
    assert.ok(store.getRun("r5"));
    assert.equal(store.getRecentRuns(10).length, 3);
  });
});
