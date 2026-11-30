/**
 * Antigravity Code Mode MCP Gateway Server (stdio JSON-RPC 2.0).
 *
 * Exposes:
 *  - 4 LLM tools: `cm_search`, `cm_execute`, `cm_inspect`, `cm_open_inspector`
 *  - 2 App-only UI tools (`_meta.ui.visibility: ["app"]`):
 *    `cm_inspector_snapshot`, `cm_inspector_action`
 *  - MCP App resource: `ui://code-mode/inspector.html` (`text/html;profile=mcp-app`)
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  ACM_DEPTH_ENV,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_TIMEOUT_MS,
  MAX_ACM_DEPTH,
  MAX_OUTPUT_BYTES_CAP,
  MAX_TIMEOUT_MS,
  MAX_TOOL_CALLS_CAP,
  MIN_TIMEOUT_MS,
  SERVER_NAME,
  VERSION,
  clampBudget,
  resolveDataDir,
} from "../shared/constants.mjs";
import { redactSecrets } from "../shared/redact.mjs";
import { PolicyBroker } from "../policy/broker.mjs";
import { PathJailError, resolveJailedPath } from "../policy/path-jail.mjs";
import { KvStore } from "../store/kv-store.mjs";
import { SpillStore } from "../store/spill-store.mjs";
import { SandboxPool } from "../sandbox/pool.mjs";
import {
  BUILTIN_KV_TOOLS,
  BUILTIN_WORKSPACE_TOOLS,
  discoverAntigravityMcp,
} from "../indexer/config-discovery.mjs";
import { Bm25ToolIndex } from "../indexer/bm25-index.mjs";
import { UpstreamClientPool } from "../multiplexer/client-pool.mjs";
import { TelemetryStore } from "./telemetry.mjs";

export const INSPECTOR_URI = "ui://code-mode/inspector.html";
export const INSPECTOR_MIME_TYPE = "text/html;profile=mcp-app";
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const FALLBACK_INSPECTOR_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Code Mode Inspector</title>
</head>
<body>
  <main id="app">
    <h1>Antigravity Code Mode Inspector</h1>
    <p>Inspector bundle has not been compiled yet. Run <code>npm run build</code>.</p>
  </main>
</body>
</html>
`;

/**
 * Resolve `ui/inspector.html` cleanly across both `src/gateway/mcp-server.mjs`
 * and bundled `dist/mcp-server.mjs` layouts.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function loadInspectorHtml(env = process.env) {
  const candidates = [];
  if (typeof env.ACM_PLUGIN_ROOT === "string" && env.ACM_PLUGIN_ROOT.trim()) {
    candidates.push(path.resolve(env.ACM_PLUGIN_ROOT.trim(), "ui", "inspector.html"));
  }
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  // Bundled dist/mcp-server.mjs -> ../ui/inspector.html
  candidates.push(path.resolve(thisDir, "..", "ui", "inspector.html"));
  // Source src/gateway/mcp-server.mjs -> ../../ui/inspector.html
  candidates.push(path.resolve(thisDir, "..", "..", "ui", "inspector.html"));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, "utf8");
      }
    } catch {
      // try next candidate
    }
  }
  return FALLBACK_INSPECTOR_HTML;
}

/**
 * Statically detect `mcp.<server>.<tool>` and bracket accesses in user sandbox code
 * so configured lazy servers without pre-cached schemas are still bound into `mcp.*`.
 * Only emits entries for servers present in `configuredServers`.
 * @param {string} code
 * @param {Set<string>} configuredServers
 * @returns {Array<{ ns: "mcp", server: string, tool: string }>}
 */
export function extractReferencedMcpTools(code, configuredServers) {
  if (typeof code !== "string" || !configuredServers || configuredServers.size === 0) {
    return [];
  }

  const found = new Map();
  const addRef = (server, tool) => {
    if (!server || !tool || !configuredServers.has(server)) return;
    const key = `${server}\0${tool}`;
    if (!found.has(key)) {
      found.set(key, { ns: "mcp", server, tool });
    }
  };

  // mcp.server.tool
  const dotDotRe = /\bmcp\s*\.\s*([A-Za-z_$][\w$-]*)\s*\.\s*([A-Za-z_$][\w$-]*)/g;
  for (const m of code.matchAll(dotDotRe)) {
    addRef(m[1], m[2]);
  }

  // mcp["server"]["tool"] or mcp['server']['tool']
  const bracketBracketRe =
    /\bmcp\s*\[\s*["']([^"']+)["']\s*\]\s*\[\s*["']([^"']+)["']\s*\]/g;
  for (const m of code.matchAll(bracketBracketRe)) {
    addRef(m[1], m[2]);
  }

  // mcp["server"].tool
  const bracketDotRe = /\bmcp\s*\[\s*["']([^"']+)["']\s*\]\s*\.\s*([A-Za-z_$][\w$-]*)/g;
  for (const m of code.matchAll(bracketDotRe)) {
    addRef(m[1], m[2]);
  }

  // mcp.server["tool"]
  const dotBracketRe = /\bmcp\s*\.\s*([A-Za-z_$][\w$-]*)\s*\[\s*["']([^"']+)["']\s*\]/g;
  for (const m of code.matchAll(dotBracketRe)) {
    addRef(m[1], m[2]);
  }

  // const alias = mcp.server; ... alias.tool
  const aliasMap = new Map();
  const aliasRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*mcp(?:\s*\.\s*([A-Za-z_$][\w$-]*)|\s*\[\s*["']([^"']+)["']\s*\])/g;
  for (const m of code.matchAll(aliasRe)) {
    const alias = m[1];
    const srv = m[2] || m[3];
    if (srv && configuredServers.has(srv)) {
      aliasMap.set(alias, srv);
    }
  }
  for (const [alias, srv] of aliasMap.entries()) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const callRe = new RegExp(`\\b${escaped}\\s*\\.\\s*([A-Za-z_$][\\w$-]*)`, "g");
    for (const m of code.matchAll(callRe)) {
      addRef(srv, m[1]);
    }
  }

  return Array.from(found.values());
}

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "cm_search",
    description:
      "Search indexed MCP servers, workspace.* SDK, and kv.* tools using 0ms BM25 + fuzzy search and return compact TypeScript .d.ts signatures.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query keywords or tool name (supports typos via fuzzy matching).",
        },
        server: {
          type: "string",
          description: "Optional server/namespace name filter (e.g. 'github', 'workspace', 'kv').",
        },
        kind: {
          type: "string",
          enum: ["all", "mcp", "workspace", "kv"],
          description: "Filter by tool kind (default: 'all').",
        },
        limit: {
          type: "number",
          description: "Maximum number of matched tools to return (1-50, default: 10).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "cm_execute",
    description:
      "Execute TypeScript/JavaScript inside an isolated QuickJS-NG WASM sandbox with policy-brokered workspace.*, kv.*, and lazy mcp.<server>.<tool>() access. Keeps large intermediate payloads off-context and spills oversized outputs to $ref handles.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "TypeScript or JavaScript snippet to run inside the isolated QuickJS-NG sandbox.",
        },
        mode: {
          type: "string",
          enum: ["readonly", "readwrite"],
          description: "Policy mode (default: 'readonly'). 'readwrite' is required for workspace.edit/exec and mutating MCP tools.",
        },
        timeoutMs: {
          type: "number",
          description: "Execution timeout in milliseconds (default: 60000, max: 600000).",
        },
        maxToolCalls: {
          type: "number",
          description: "Maximum tool calls permitted in this run (default: 25, max: 200).",
        },
        maxOutputBytes: {
          type: "number",
          description: "Maximum inline UTF-8 output bytes before spilling to $ref handle (default: 16384).",
        },
        cwd: {
          type: "string",
          description: "Optional working directory inside the workspace root.",
        },
      },
      required: ["code"],
    },
  },
  {
    name: "cm_inspect",
    description:
      "Inspect a spilled $ref:<id> output handle (with pagination offset/limit or safe jqPath query) or retrieve execution telemetry & policy audit logs by runId.",
    inputSchema: {
      type: "object",
      properties: {
        handleId: {
          type: "string",
          description: "Spill buffer handle returned by cm_execute (e.g. '$ref:a1b2c3d4e5f6').",
        },
        runId: {
          type: "string",
          description: "Execution runId to inspect telemetry, call DAG, and policy decisions.",
        },
        offset: {
          type: "number",
          description: "Character offset for paginating a spill handle (default: 0).",
        },
        limit: {
          type: "number",
          description: "Maximum characters to return from a spill handle (default: 4096).",
        },
        jqPath: {
          type: "string",
          description: "Safe jq-like selector path for JSON spill payloads (e.g. '.items[0..5]').",
        },
      },
    },
  },
  {
    name: "cm_open_inspector",
    description:
      "Open the live Antigravity Code Mode Inspector panel (token savings, call DAG, BM25 schema explorer, circuit breakers, and policy audit logs).",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: {
      ui: {
        resourceUri: INSPECTOR_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Code Mode Inspector" },
          { type: "global", title: "Code Mode Inspector" },
        ],
      },
    },
  },
  {
    name: "cm_inspector_snapshot",
    description:
      "App-only UI tool returning live Code Mode telemetry, runs, call DAGs, policy audit logs, upstream server circuit states, and spill/kv stats.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "cm_inspector_action",
    description:
      "App-only UI action handler for the Code Mode Inspector (search BM25, clear spill/kv, inspect run/spill, reset circuit breaker, refresh index).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "search",
            "clear_spill",
            "clear_kv",
            "inspect_run",
            "inspect_spill",
            "reset_circuit",
            "refresh_index",
          ],
          description: "Action name to execute.",
        },
        query: { type: "string", description: "Search query when action is 'search'." },
        server: { type: "string", description: "Optional server filter or circuit breaker target." },
        kind: { type: "string", enum: ["all", "mcp", "workspace", "kv"] },
        limit: { type: "number" },
        runId: { type: "string" },
        handleId: { type: "string" },
        offset: { type: "number" },
        jqPath: { type: "string" },
      },
      required: ["action"],
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
]);

function makeToolError(message, extraStructured = {}) {
  const safeMsg = String(redactSecrets(message));
  return {
    isError: true,
    content: [{ type: "text", text: safeMsg }],
    structuredContent: {
      ok: false,
      error: safeMsg,
      ...extraStructured,
    },
  };
}

function formatExecuteText(result, maxOutputBytes) {
  if (!result.ok) {
    const errName = result.error?.name ? `${result.error.name}: ` : "";
    const errMsg = result.error?.message || "Execution failed";
    return result.stdout ? `${result.stdout.trimEnd()}\nError: ${errName}${errMsg}` : `Error: ${errName}${errMsg}`;
  }

  if (result.spilled) {
    const shapeJson = JSON.stringify(result.shapeSummary || {});
    const header = `Output spilled to ${result.handleId} (${result.totalBytes} bytes). Shape: ${shapeJson}\nUse cm_inspect({ handleId: "${result.handleId}", offset: 0, limit: 4096 }) to read slices.\n\n`;
    const maxTotalChars = Math.min(3800, Math.max(512, maxOutputBytes + 512));
    const remainingForPreview = Math.max(128, maxTotalChars - header.length);
    const rawPreview = String(result.preview || "");
    const boundedPreview =
      rawPreview.length > remainingForPreview
        ? `${rawPreview.slice(0, remainingForPreview - 20)}\n...[preview capped]`
        : rawPreview;
    return `${header}${boundedPreview}`;
  }

  const hasStdout = typeof result.stdout === "string" && result.stdout.length > 0;
  const hasReturn = result.returnValue !== undefined;

  if (hasReturn) {
    let retText;
    if (typeof result.returnValue === "string") {
      retText = result.returnValue;
    } else {
      try {
        retText = JSON.stringify(result.returnValue, null, 2);
      } catch {
        retText = String(result.returnValue);
      }
    }
    return hasStdout ? `${result.stdout.trimEnd()}\n${retText}` : retText;
  }

  if (hasStdout) {
    return result.stdout;
  }

  return "undefined";
}

/**
 * Create a testable, in-process or stdio Antigravity Code Mode MCP Gateway instance.
 * @param {{
 *   argv?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   workspaceRoot?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   mcpCacheDir?: string,
 *   dataDir?: string,
 *   poolSize?: number,
 *   circuitFailureThreshold?: number,
 *   circuitCooldownMs?: number,
 * }} [options]
 */
export function createGatewayServer(options = {}) {
  const env = options.env || process.env;
  const argv = options.argv || process.argv;
  const workspaceRoot = options.workspaceRoot || process.cwd();
  const dataDir = options.dataDir || resolveDataDir(argv, env);
  const currentDepth = Number.parseInt(env[ACM_DEPTH_ENV] || "0", 10) || 0;

  const policyBroker = new PolicyBroker({ workspaceRoot });
  const spillStore = new SpillStore();
  const kvStore = new KvStore();
  const telemetry = new TelemetryStore();
  const index = new Bm25ToolIndex();
  const clientPool = new UpstreamClientPool({
    hostEnv: env,
    currentDepth,
    defaultCwd: workspaceRoot,
    failureThreshold: options.circuitFailureThreshold ?? 3,
    cooldownMs: options.circuitCooldownMs ?? 30_000,
  });

  let discovery = null;
  let configuredServerSet = new Set();

  function refreshIndex() {
    discovery = discoverAntigravityMcp({
      homeDir: options.homeDir,
      appDataDir: options.appDataDir,
      mcpCacheDir: options.mcpCacheDir,
      workspaceRoot,
      env,
    });
    index.clear();
    index.upsertTools([...BUILTIN_WORKSPACE_TOOLS, ...BUILTIN_KV_TOOLS, ...discovery.tools]);
    clientPool.registerServers(discovery.servers);
    configuredServerSet = new Set(discovery.servers.keys());
    telemetry.setIndexStats({
      discoveryMs: discovery.discoveryMs,
      indexedTools: index.size,
      indexedMcpTools: discovery.tools.length,
      totalRawSchemaBytes: discovery.totalRawSchemaBytes,
    });
    return discovery;
  }

  // Perform 0 ms cold discovery immediately on creation (never spawns upstream servers)
  refreshIndex();

  // Track intermediate raw bytes per active execution (keyed weakly via async context or run counter)
  let activeByteAccumulators = new Set();

  const sandboxPool = new SandboxPool({
    workspaceRoot,
    policyBroker,
    kvStore,
    spillStore,
    poolSize: options.poolSize ?? 2,
    mcpDispatcher: async (server, tool, args) => {
      return clientPool.callTool(server, tool, args, {
        onRawBytes: (bytes) => {
          for (const acc of activeByteAccumulators) {
            acc.bytes += bytes;
          }
        },
      });
    },
  });

  function buildAvailableToolsForCode(code) {
    const toolMap = new Map();
    for (const doc of index.getAllTools()) {
      if (doc.kind === "mcp") {
        const key = `${doc.server}\0${doc.tool}`;
        toolMap.set(key, {
          ns: "mcp",
          server: doc.server,
          tool: doc.tool,
          ...(typeof doc.annotations?.readOnlyHint === "boolean"
            ? { readOnlyHint: doc.annotations.readOnlyHint }
            : {}),
          ...(typeof doc.annotations?.destructiveHint === "boolean"
            ? { destructiveHint: doc.annotations.destructiveHint }
            : {}),
        });
      }
    }

    // Add statically referenced mcp.<configuredServer>.<tool> entries for lazy uncached servers
    const referenced = extractReferencedMcpTools(code, configuredServerSet);
    for (const ref of referenced) {
      const key = `${ref.server}\0${ref.tool}`;
      if (!toolMap.has(key)) {
        toolMap.set(key, ref);
      }
    }

    return Array.from(toolMap.values());
  }

  function handleSearch(args = {}) {
    const query = typeof args.query === "string" ? args.query : "";
    const server = typeof args.server === "string" ? args.server : undefined;
    const kind = typeof args.kind === "string" ? args.kind : "all";
    const limit = typeof args.limit === "number" ? args.limit : 10;

    const searchResult = index.search({ query, server, kind, limit });
    telemetry.recordSearch({ dtsBytes: Buffer.byteLength(searchResult.dts, "utf8") });

    const text =
      searchResult.matches.length === 0
        ? `No tools matched "${query}" (${searchResult.totalIndexed} indexed).`
        : `${searchResult.matches.length} matches (${searchResult.totalIndexed} indexed):\n\n${searchResult.dts}`;

    return {
      content: [{ type: "text", text }],
      structuredContent: searchResult,
    };
  }

  async function handleExecute(args = {}) {
    if (currentDepth >= MAX_ACM_DEPTH) {
      return makeToolError(
        `Recursion guard blocked nested cm_execute: ACM_DEPTH=${currentDepth} exceeds max allowed depth (${MAX_ACM_DEPTH}).`,
        {
          code: "ERR_RECURSION_DEPTH",
          acmDepth: currentDepth,
          maxDepth: MAX_ACM_DEPTH,
        },
      );
    }

    const code = typeof args.code === "string" ? args.code : "";
    const mode = args.mode === "readwrite" ? "readwrite" : "readonly";
    const timeoutMs = clampBudget(args.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const maxToolCalls = clampBudget(args.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 1, MAX_TOOL_CALLS_CAP);
    const maxOutputBytes = clampBudget(
      args.maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES,
      256,
      MAX_OUTPUT_BYTES_CAP,
    );

    let effectiveCwd = workspaceRoot;
    if (typeof args.cwd === "string" && args.cwd.trim().length > 0) {
      try {
        const jailed = resolveJailedPath(workspaceRoot, args.cwd.trim(), { allowNonExistent: false });
        effectiveCwd = jailed.resolvedPath;
      } catch (err) {
        const msg =
          err instanceof PathJailError
            ? err.message
            : `Invalid cwd '${args.cwd}': ${err?.message || String(err)}`;
        return makeToolError(msg, { code: "ERR_INVALID_CWD" });
      }
    }

    const availableTools = buildAvailableToolsForCode(code);
    const byteAcc = { bytes: 0 };
    activeByteAccumulators.add(byteAcc);

    let execResult;
    try {
      execResult = await sandboxPool.execute({
        code,
        mode,
        timeoutMs,
        maxToolCalls,
        maxOutputBytes,
        cwd: effectiveCwd,
        availableTools,
      });
    } catch (err) {
      return makeToolError(`Sandbox execution failure: ${err?.message || String(err)}`);
    } finally {
      activeByteAccumulators.delete(byteAcc);
    }

    const text = formatExecuteText(execResult, maxOutputBytes);
    const returnedBytes = Buffer.byteLength(text, "utf8");
    const rawIntermediateBytes = Math.max(
      byteAcc.bytes,
      execResult.spilled ? Number(execResult.totalBytes) || 0 : returnedBytes,
    );

    const runTelemetry = telemetry.recordRun({
      runId: execResult.runId,
      mode,
      ok: execResult.ok,
      spilled: execResult.spilled,
      handleId: execResult.handleId,
      durationMs: execResult.stats?.durationMs ?? 0,
      memoryUsedBytes: execResult.stats?.memoryUsedBytes ?? 0,
      toolCalls: execResult.toolCalls || [],
      rawIntermediateBytes,
      returnedBytes,
      error: execResult.error,
    });

    const structuredContent = {
      runId: execResult.runId,
      ok: execResult.ok,
      spilled: execResult.spilled,
      ...(execResult.spilled
        ? {
            handleId: execResult.handleId,
            shapeSummary: execResult.shapeSummary,
            totalBytes: execResult.totalBytes,
          }
        : {}),
      stdout: execResult.stdout ?? "",
      ...(execResult.returnValue !== undefined && !execResult.spilled
        ? { returnValue: execResult.returnValue }
        : {}),
      ...(execResult.error ? { error: execResult.error } : {}),
      durationMs: runTelemetry.durationMs,
      toolCallCount: runTelemetry.toolCallCount,
      estimatedTokensSaved: runTelemetry.estimatedTokensSaved,
      telemetry: runTelemetry,
    };

    return {
      ...(execResult.ok ? {} : { isError: true }),
      content: [{ type: "text", text }],
      structuredContent,
    };
  }

  function handleInspect(args = {}) {
    if (typeof args.handleId === "string" && args.handleId.trim().length > 0) {
      try {
        const res = spillStore.inspect({
          handleId: args.handleId.trim(),
          offset: args.offset,
          limit: args.limit,
          jqPath: args.jqPath,
        });
        return {
          content: [{ type: "text", text: res.slice }],
          structuredContent: {
            handleId: res.handleId,
            offset: res.offset,
            limit: res.limit,
            slice: res.slice,
            totalLength: res.totalLength,
            truncated: res.truncated,
            shapeSummary: res.shapeSummary,
          },
        };
      } catch (err) {
        return makeToolError(err?.message || String(err), {
          code: err?.code || "ERR_INSPECT_FAILED",
          handleId: args.handleId,
        });
      }
    }

    if (typeof args.runId === "string" && args.runId.trim().length > 0) {
      const run = telemetry.getRun(args.runId.trim());
      if (!run) {
        return makeToolError(`Run telemetry not found for runId: ${args.runId}`, {
          code: "ERR_RUN_NOT_FOUND",
          runId: args.runId,
        });
      }
      return {
        content: [{ type: "text", text: JSON.stringify(run, null, 2) }],
        structuredContent: {
          runId: run.runId,
          telemetry: run,
        },
      };
    }

    return makeToolError("cm_inspect requires either 'handleId' or 'runId'.", {
      code: "ERR_INVALID_ARGS",
    });
  }

  function handleOpenInspector() {
    const snap = telemetry.getSnapshot({ policyBroker, clientPool, spillStore, kvStore });
    return {
      content: [
        {
          type: "text",
          text: `Code Mode Inspector ready (${snap.summary.indexedTools} indexed tools, ${snap.summary.totalRuns} runs, ~${snap.summary.totalEstimatedTokensSaved} tokens saved).`,
        },
      ],
      structuredContent: {
        resourceUri: INSPECTOR_URI,
        summary: snap.summary,
      },
    };
  }

  function handleInspectorSnapshot() {
    const snap = telemetry.getSnapshot({ policyBroker, clientPool, spillStore, kvStore });
    return {
      content: [{ type: "text", text: JSON.stringify(snap) }],
      structuredContent: snap,
    };
  }

  function handleInspectorAction(args = {}) {
    const action = typeof args.action === "string" ? args.action : typeof args.type === "string" ? args.type : "";

    switch (action) {
      case "search":
        return handleSearch({
          query: typeof args.query === "string" ? args.query : "",
          server: args.server,
          kind: args.kind,
          limit: args.limit,
        });

      case "clear_spill":
        spillStore.clear();
        return {
          content: [{ type: "text", text: "Spill buffer cleared." }],
          structuredContent: { ok: true, action: "clear_spill", spill: spillStore.stats() },
        };

      case "clear_kv":
        kvStore.clear();
        return {
          content: [{ type: "text", text: "KV store cleared." }],
          structuredContent: { ok: true, action: "clear_kv", kv: kvStore.stats() },
        };

      case "inspect_run":
        return handleInspect({ runId: args.runId });

      case "inspect_spill":
        return handleInspect({
          handleId: args.handleId,
          offset: args.offset,
          limit: args.limit,
          jqPath: args.jqPath,
        });

      case "reset_circuit": {
        const resetOk = clientPool.resetCircuit(args.server);
        return {
          content: [
            {
              type: "text",
              text: args.server
                ? `Circuit breaker reset for ${args.server}: ${resetOk}`
                : "All circuit breakers reset.",
            },
          ],
          structuredContent: {
            ok: true,
            action: "reset_circuit",
            server: args.server || null,
            servers: clientPool.getStatus(),
          },
        };
      }

      case "refresh_index": {
        const d = refreshIndex();
        return {
          content: [
            {
              type: "text",
              text: `Refreshed index: ${index.size} tools across ${d.servers.size} configured servers in ${d.discoveryMs}ms.`,
            },
          ],
          structuredContent: {
            ok: true,
            action: "refresh_index",
            totalIndexed: index.size,
            configuredServers: d.servers.size,
            discoveryMs: d.discoveryMs,
          },
        };
      }

      default:
        return makeToolError(`Invalid or unsupported cm_inspector_action: '${action}'`, {
          code: "ERR_INVALID_ACTION",
          action,
        });
    }
  }

  /**
   * Handle a single JSON-RPC 2.0 request object and return a response object (or null for notifications).
   * @param {any} msg
   */
  async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }
    if (isNotification) {
      return null;
    }

    try {
      switch (method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion:
                typeof params?.protocolVersion === "string" && params.protocolVersion
                  ? params.protocolVersion
                  : DEFAULT_PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false },
              },
              serverInfo: {
                name: SERVER_NAME,
                version: VERSION,
              },
            },
          };

        case "ping":
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: TOOL_DEFINITIONS,
            },
          };

        case "tools/call": {
          const toolName = params?.name;
          const toolArgs =
            params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

          let result;
          switch (toolName) {
            case "cm_search":
              result = handleSearch(toolArgs);
              break;
            case "cm_execute":
              result = await handleExecute(toolArgs);
              break;
            case "cm_inspect":
              result = handleInspect(toolArgs);
              break;
            case "cm_open_inspector":
              result = handleOpenInspector();
              break;
            case "cm_inspector_snapshot":
              result = handleInspectorSnapshot();
              break;
            case "cm_inspector_action":
              result = handleInspectorAction(toolArgs);
              break;
            default:
              result = makeToolError(`Unknown tool: ${String(toolName)}`, {
                code: "ERR_UNKNOWN_TOOL",
              });
              break;
          }
          return { jsonrpc: "2.0", id, result };
        }

        case "resources/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              resources: [
                {
                  uri: INSPECTOR_URI,
                  name: "Code Mode Inspector",
                  description:
                    "Interactive Antigravity Code Mode Inspector panel showing token savings, call DAGs, BM25 schema explorer, and policy audit logs.",
                  mimeType: INSPECTOR_MIME_TYPE,
                },
              ],
            },
          };

        case "resources/read": {
          const uri = params?.uri;
          if (uri !== INSPECTOR_URI) {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32002,
                message: `Resource not found: ${String(uri)}`,
              },
            };
          }
          const html = loadInspectorHtml(env);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: INSPECTOR_URI,
                  mimeType: INSPECTOR_MIME_TYPE,
                  text: html,
                  _meta: {
                    ui: {
                      prefersBorder: false,
                    },
                  },
                },
              ],
            },
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Method not found: ${method}`,
            },
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: String(redactSecrets(err?.message || "Internal error")),
        },
      };
    }
  }

  async function close() {
    await Promise.allSettled([clientPool.closeAll(), sandboxPool.close()]);
  }

  return {
    dataDir,
    workspaceRoot,
    index,
    clientPool,
    policyBroker,
    spillStore,
    kvStore,
    telemetry,
    sandboxPool,
    refreshIndex,
    handleJsonRpcMessage,
    close,
  };
}

/**
 * Start the gateway server attached to newline-delimited stdio streams.
 * @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, [key: string]: unknown }} [options]
 */
export function startStdioGateway(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const gateway = createGatewayServer(options);

  const writeResponse = (msg) => {
    if (!msg) return;
    try {
      output.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // ignore closed stdout
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let closing = false;

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    rl.close();
    await gateway.close();
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      });
      return;
    }

    Promise.resolve(gateway.handleJsonRpcMessage(parsed))
      .then((res) => {
        if (res) writeResponse(res);
      })
      .catch((err) => {
        if (parsed && parsed.id !== undefined && parsed.id !== null) {
          writeResponse({
            jsonrpc: "2.0",
            id: parsed.id,
            error: {
              code: -32603,
              message: String(redactSecrets(err?.message || "Internal server error")),
            },
          });
        }
      });
  });

  rl.on("close", () => {
    shutdown().finally(() => {
      if (input === process.stdin) {
        process.exit(0);
      }
    });
  });

  if (input === process.stdin) {
    process.on("SIGINT", () => {
      shutdown().finally(() => process.exit(0));
    });
    process.on("SIGTERM", () => {
      shutdown().finally(() => process.exit(0));
    });
  }

  return { gateway, shutdown };
}

function isMainEntrypoint() {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const selfPath = fileURLToPath(import.meta.url);
    try {
      return fs.realpathSync(entry) === fs.realpathSync(selfPath);
    } catch {
      return path.resolve(entry) === path.resolve(selfPath);
    }
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  startStdioGateway();
}
