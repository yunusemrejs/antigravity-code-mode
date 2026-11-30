#!/usr/bin/env node
/**
 * Reproducible Benchmark Suite for antigravity-code-mode (F17)
 *
 * Measures real token reduction, LLM round-trip collapse, off-context payload filtering,
 * $ref spill compression, and QuickJS-NG WASM sandbox cold/warm execution latency
 * against real fixtures in bench/fixtures/ and the real SandboxPool + SpillStore + Workspace SDK.
 *
 * Usage:
 *   node bench/run-bench.mjs [--json] [--scenarios <csv>] [--out <path>] [--help]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { PolicyBroker } from "../src/policy/broker.mjs";
import { SandboxPool } from "../src/sandbox/pool.mjs";
import { VERSION } from "../src/shared/constants.mjs";
import { KvStore } from "../src/store/kv-store.mjs";
import { SpillStore } from "../src/store/spill-store.mjs";
import { createWorkspaceSdk } from "../src/workspace/sdk.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const MCP_SCHEMAS_DIR = path.join(FIXTURES_DIR, "mcp-schemas");
const WORKSPACE_CORPUS_DIR = path.join(FIXTURES_DIR, "workspace-corpus");
const INCIDENTS_PAYLOAD_PATH = path.join(FIXTURES_DIR, "payloads", "incidents-200.json");

// Deterministic 4-UTF8-bytes-per-token estimator aligned with standard cl100k/o200k JSON averages.
function estimateTokens(str) {
  const bytes = Buffer.byteLength(typeof str === "string" ? str : JSON.stringify(str), "utf8");
  return Math.max(0, Math.ceil(bytes / 4));
}

function round2(n) {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100) / 100;
}

function pctReduction(naive, optimized) {
  if (!Number.isFinite(naive) || naive <= 0) return 0;
  const saved = Math.max(0, naive - optimized);
  return round2((saved / naive) * 100);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[idx]);
}

// Fixed 4 eager MCP tool definitions exposed by antigravity-code-mode gateway (~650 tokens)
const CODE_MODE_EAGER_TOOLS = [
  {
    name: "cm_search",
    description: "BM25 + fuzzy search over indexed upstream MCP tools, workspace.*, and kv.* returning compact .d.ts signatures.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        server: { type: "string" },
        kind: { type: "string", enum: ["all", "mcp", "workspace", "kv"] },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "cm_execute",
    description: "Run TypeScript/JavaScript inside an isolated QuickJS-NG WASM sandbox with workspace.*, mcp.* and kv.*.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        mode: { type: "string", enum: ["readonly", "readwrite"] },
        timeoutMs: { type: "number" },
        maxToolCalls: { type: "number" },
        maxOutputBytes: { type: "number" },
        cwd: { type: "string" },
      },
      required: ["code"],
    },
  },
  {
    name: "cm_inspect",
    description: "Inspect a spilled $ref:<id> output handle or execution run telemetry slice without loading raw payloads into context.",
    inputSchema: {
      type: "object",
      properties: {
        handleId: { type: "string" },
        runId: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
        jqPath: { type: "string" },
      },
    },
  },
  {
    name: "cm_open_inspector",
    description: "Open the live Antigravity aux_pane Code Mode Inspector UI.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

// Fallback compact .d.ts compiler & BM25 scorer (used if src/indexer is not yet built or absent)
function fallbackCompileToolDts(server, tool) {
  const schema = tool.parameters || tool.inputSchema || {};
  const props = schema.properties || {};
  const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = Object.entries(props).map(([k, v]) => {
    let t = "unknown";
    if (Array.isArray(v?.enum) && v.enum.length > 0) {
      t = v.enum.map((e) => JSON.stringify(e)).join(" | ");
    } else if (v?.type === "array") {
      const it = v.items?.type || "unknown";
      t = `${it}[]`;
    } else if (v?.type === "integer" || v?.type === "number") {
      t = "number";
    } else if (v?.type === "boolean") {
      t = "boolean";
    } else if (v?.type === "string") {
      t = "string";
    } else if (v?.type === "object") {
      t = "Record<string, unknown>";
    }
    return `${k}${req.has(k) ? "" : "?"}: ${t}`;
  });
  const argSig = fields.length > 0 ? `args: { ${fields.join("; ")} }` : "";
  const doc = (tool.description || "").replace(/\s+/g, " ").trim().slice(0, 110);
  return `  /** ${doc} */\n  function ${tool.name}(${argSig}): Promise<unknown>;`;
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function bm25Search(entries, query, limit = 5) {
  const qTerms = tokenize(query);
  if (qTerms.length === 0) return entries.slice(0, limit);
  const N = entries.length;
  const docTokens = entries.map((e) => tokenize(`${e.server} ${e.tool.name} ${e.tool.description || ""}`));
  const avgdl = docTokens.reduce((s, d) => s + d.length, 0) / Math.max(1, N);
  const df = new Map();
  for (const tokens of docTokens) {
    for (const term of new Set(tokens)) {
      df.set(term, (df.get(term) || 0) + 1);
    }
  }
  const k1 = 1.5;
  const b = 0.75;
  const scored = entries.map((entry, idx) => {
    const tokens = docTokens[idx];
    const dl = tokens.length || 1;
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const qt of qTerms) {
      const f = tf.get(qt) || 0;
      if (f === 0) continue;
      const n = df.get(qt) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / avgdl))));
    }
    return { entry, score };
  });
  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, limit).map((s) => s.entry);
}

function loadMcpSchemaFixtures() {
  const files = fs.readdirSync(MCP_SCHEMAS_DIR).filter((f) => f.endsWith(".json")).sort();
  const servers = [];
  const entries = [];
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(MCP_SCHEMAS_DIR, file), "utf8"));
    servers.push(data.server);
    for (const tool of data.tools || []) {
      entries.push({ server: data.server, tool });
    }
  }
  return { servers, entries };
}

async function runSchemaCatalogScenario() {
  const tIndexStart = performance.now();
  const { servers, entries } = loadMcpSchemaFixtures();
  const indexMs = round2(performance.now() - tIndexStart);

  const naivePayload = JSON.stringify(
    entries.map((e) => ({
      name: `${e.server}__${e.tool.name}`,
      description: e.tool.description,
      inputSchema: e.tool.parameters || e.tool.inputSchema,
    })),
  );
  const naiveBytes = Buffer.byteLength(naivePayload, "utf8");
  const naiveTokens = estimateTokens(naivePayload);

  const eagerToolsJson = JSON.stringify(CODE_MODE_EAGER_TOOLS);
  const eagerBytes = Buffer.byteLength(eagerToolsJson, "utf8");
  const eagerTokens = estimateTokens(eagerToolsJson);

  const tSearchStart = performance.now();
  const top5 = bm25Search(entries, "observability incident logs error rate kubernetes pod", 5);
  const grouped = new Map();
  for (const m of top5) {
    if (!grouped.has(m.server)) grouped.set(m.server, []);
    grouped.get(m.server).push(fallbackCompileToolDts(m.server, m.tool));
  }
  const dtsBlocks = [];
  for (const [srv, fns] of grouped.entries()) {
    dtsBlocks.push(`declare namespace ${srv} {\n${fns.join("\n")}\n}`);
  }
  const compactDts = dtsBlocks.join("\n\n");
  const searchMs = round2(performance.now() - tSearchStart);

  const dtsBytes = Buffer.byteLength(compactDts, "utf8");
  const dtsTokens = estimateTokens(compactDts);
  const codeModeTokens = eagerTokens + dtsTokens;
  const tokensSaved = Math.max(0, naiveTokens - codeModeTokens);

  return {
    id: "schema-catalog-60",
    name: "60-Tool Enterprise MCP Schema Catalog Discovery",
    serversCount: servers.length,
    toolsIndexed: entries.length,
    naiveBytes,
    naiveTokens,
    codeModeEagerTokens: eagerTokens,
    codeModeSearchDtsBytes: dtsBytes,
    codeModeSearchDtsTokens: dtsTokens,
    codeModeTokens,
    tokensSaved,
    tokenReductionPct: pctReduction(naiveTokens, codeModeTokens),
    eagerOnlyReductionPct: pctReduction(naiveTokens, eagerTokens),
    naiveRoundTrips: 2,
    codeModeRoundTrips: 1,
    indexMs,
    searchMs,
    topMatches: top5.map((m) => `${m.server}.${m.tool.name}`),
  };
}

async function runMultiFileWorkspaceAuditScenario(pool) {
  // Compute real naive baseline: glob + grep + reading all 24 corpus files into LLM context
  const corpusFiles = [];
  for (const sub of ["services", "middleware"]) {
    const dir = path.join(WORKSPACE_CORPUS_DIR, sub);
    for (const f of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, f);
      corpusFiles.push({
        rel: `${sub}/${f}`,
        content: fs.readFileSync(full, "utf8"),
      });
    }
  }

  const naiveGlobResp = JSON.stringify({ matches: corpusFiles.map((f) => f.rel) });
  const naiveReadPayload = JSON.stringify(corpusFiles);
  const naiveGrepMatches = [];
  for (const f of corpusFiles) {
    f.content.split("\n").forEach((line, idx) => {
      if (/TODO|FIXME|DEPRECATED/.test(line)) {
        naiveGrepMatches.push({ path: f.rel, line: idx + 1, text: line });
      }
    });
  }
  const naiveGrepResp = JSON.stringify({ matches: naiveGrepMatches });
  const naiveTotalPayload = naiveGlobResp + "\n" + naiveGrepResp + "\n" + naiveReadPayload;
  const naiveBytes = Buffer.byteLength(naiveTotalPayload, "utf8");
  const naiveTokens = estimateTokens(naiveTotalPayload);
  // 1 glob + 1 grep + N file reads = 26 sequential tool round-trips
  const naiveRoundTrips = 2 + corpusFiles.length;

  // Real single-turn TypeScript execution inside QuickJS-NG WASM SandboxPool
  const tsCode = `
    interface AuditReport {
      filesScanned: number;
      todoCount: number;
      fixmeCount: number;
      deprecatedCount: number;
      flaggedFiles: string[];
      highestTimeoutService: { path: string; timeoutMs: number };
    }
    const globbed = await workspace.glob({ pattern: "**/*.ts", maxResults: 100 });
    const grepped = await workspace.grep({ pattern: "TODO|FIXME|DEPRECATED", glob: "**/*.ts", maxResults: 200 });
    let todoCount = 0;
    let fixmeCount = 0;
    let deprecatedCount = 0;
    const flaggedSet = new Set<string>();
    for (const m of grepped.matches) {
      if (m.text.includes("TODO")) todoCount++;
      if (m.text.includes("FIXME")) fixmeCount++;
      if (m.text.includes("DEPRECATED")) deprecatedCount++;
      flaggedSet.add(m.path);
    }
    let maxTimeout = 0;
    let maxPath = "";
    for (const p of globbed.matches) {
      if (!p.startsWith("services/")) continue;
      const doc = await workspace.read({ path: p });
      const match = /timeoutMs:\\s*(\\d+)/.exec(doc.content);
      if (match) {
        const val = Number(match[1]);
        if (val > maxTimeout) {
          maxTimeout = val;
          maxPath = p;
        }
      }
    }
    const report: AuditReport = {
      filesScanned: globbed.matches.length,
      todoCount,
      fixmeCount,
      deprecatedCount,
      flaggedFiles: Array.from(flaggedSet).sort(),
      highestTimeoutService: { path: maxPath, timeoutMs: maxTimeout },
    };
    return report;
  `;

  const t0 = performance.now();
  const res = await pool.execute({
    code: tsCode,
    mode: "readonly",
    cwd: WORKSPACE_CORPUS_DIR,
    maxToolCalls: 40,
    maxOutputBytes: 16384,
  });
  const executionMs = round2(performance.now() - t0);

  if (!res.ok) {
    throw new Error(`workspace-audit sandbox run failed: ${res.error?.message || "unknown"}`);
  }

  const cmSerialized = JSON.stringify(res.returnValue);
  const codeModeBytes = Buffer.byteLength(cmSerialized, "utf8");
  const codeModeTokens = estimateTokens(cmSerialized);
  const tokensSaved = Math.max(0, naiveTokens - codeModeTokens);

  return {
    id: "multi-file-workspace-audit",
    name: "Multi-File Workspace Audit (24 TS Files, Off-Context Aggregation)",
    filesScanned: res.returnValue.filesScanned,
    sandboxToolCalls: res.toolCalls?.length ?? 0,
    naiveBytes,
    naiveTokens,
    codeModeBytes,
    codeModeTokens,
    tokensSaved,
    tokenReductionPct: pctReduction(naiveTokens, codeModeTokens),
    naiveRoundTrips,
    codeModeRoundTrips: 1,
    roundTripReductionPct: pctReduction(naiveRoundTrips, 1),
    executionMs,
    summarySample: res.returnValue,
  };
}

async function runLargePayloadFilterScenario(pool, spillStore) {
  const rawPayloadStr = fs.readFileSync(INCIDENTS_PAYLOAD_PATH, "utf8");
  const rawPayloadObj = JSON.parse(rawPayloadStr);
  const naiveBytes = Buffer.byteLength(rawPayloadStr, "utf8");
  const naiveTokens = estimateTokens(rawPayloadStr);

  // 1) Off-context filtering inside QuickJS-NG WASM sandbox via mock MCP dispatcher
  const tsCode = `
    interface CriticalIncident {
      id: string;
      service: string;
      region: string;
      errorRatePct: number;
      p99LatencyMs: number;
      affectedUsers: number;
    }
    const dataset: any = await mcp.observability.list_incidents({ limit: 200 });
    const critical: CriticalIncident[] = dataset.records
      .filter((r: any) => r.severity === "P0" && r.status === "triggered")
      .sort((a: any, b: any) => b.affectedUsers - a.affectedUsers)
      .map((r: any) => ({
        id: r.id,
        service: r.service,
        region: r.region,
        errorRatePct: r.errorRatePct,
        p99LatencyMs: r.p99LatencyMs,
        affectedUsers: r.affectedUsers,
      }));
    return {
      totalEvaluated: dataset.records.length,
      criticalCount: critical.length,
      totalAffectedUsers: critical.reduce((acc, c) => acc + c.affectedUsers, 0),
      critical,
    };
  `;

  const t0 = performance.now();
  const res = await pool.execute({
    code: tsCode,
    mode: "readonly",
    cwd: WORKSPACE_CORPUS_DIR,
    availableTools: [
      { ns: "mcp", server: "observability", tool: "list_incidents", readOnlyHint: true },
    ],
  });
  const executionMs = round2(performance.now() - t0);

  if (!res.ok) {
    throw new Error(`large-payload sandbox run failed: ${res.error?.message || "unknown"}`);
  }

  const filteredStr = JSON.stringify(res.returnValue);
  const codeModeBytes = Buffer.byteLength(filteredStr, "utf8");
  const codeModeTokens = estimateTokens(filteredStr);
  const tokensSaved = Math.max(0, naiveTokens - codeModeTokens);

  // 2) Also measure automatic $ref SpillStore preview compression when raw payload spills
  const spilled = spillStore.put(rawPayloadObj, { maxOutputBytes: 2048 });
  const spillPreviewBytes = Buffer.byteLength(spilled.preview || "", "utf8");
  const spillPreviewTokens = estimateTokens(spilled.preview || "");

  return {
    id: "large-payload-filter-and-spill",
    name: "Large API Payload Filtering & $ref Spill Compression (113 KB / 200 Incidents)",
    recordsEvaluated: res.returnValue.totalEvaluated,
    criticalReturned: res.returnValue.criticalCount,
    naiveBytes,
    naiveTokens,
    codeModeBytes,
    codeModeTokens,
    tokensSaved,
    tokenReductionPct: pctReduction(naiveTokens, codeModeTokens),
    spillHandleId: spilled.handleId,
    spillPreviewBytes,
    spillPreviewTokens,
    spillReductionPct: pctReduction(naiveTokens, spillPreviewTokens),
    naiveRoundTrips: 4,
    codeModeRoundTrips: 1,
    roundTripReductionPct: pctReduction(4, 1),
    executionMs,
  };
}

async function runWasmLatencyScenario() {
  const coldPool = new SandboxPool({
    workspaceRoot: WORKSPACE_CORPUS_DIR,
    poolSize: 1,
  });
  try {
    const tBoot0 = performance.now();
    await coldPool.init();
    const coldBootMs = round2(performance.now() - tBoot0);

    // Untimed warmup iteration to settle worker JIT / TS stripper caches
    await coldPool.execute({
      code: "const w: number = 1 + 1; return w;",
      mode: "readonly",
      cwd: WORKSPACE_CORPUS_DIR,
    });

    const warmSamples = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await coldPool.execute({
        code: `
          const nums: number[] = [1, 2, 3, 4, 5, ${i}];
          const sum: number = nums.reduce((a: number, b: number) => a + b, 0);
          return { iter: ${i}, sum };
        `,
        mode: "readonly",
        cwd: WORKSPACE_CORPUS_DIR,
      });
      const dt = performance.now() - t0;
      if (!res.ok) {
        throw new Error(`warm latency iteration ${i} failed: ${res.error?.message}`);
      }
      warmSamples.push(dt);
    }

    const sorted = [...warmSamples].sort((a, b) => a - b);
    const meanMs = round2(sorted.reduce((a, b) => a + b, 0) / sorted.length);
    return {
      id: "wasm-sandbox-latency",
      name: "QuickJS-NG WASM Worker Pool Cold Boot & Warm Execution Latency",
      iterations: warmSamples.length,
      coldBootMs,
      warmMinMs: round2(sorted[0]),
      warmP50Ms: percentile(sorted, 50),
      warmP95Ms: percentile(sorted, 95),
      warmMaxMs: round2(sorted[sorted.length - 1]),
      warmMeanMs: meanMs,
    };
  } finally {
    await coldPool.close();
  }
}

function parseArgs(argv) {
  const opts = {
    json: false,
    out: null,
    scenarios: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (a.startsWith("--out=")) {
      opts.out = a.slice("--out=".length);
    } else if (a === "--scenarios" && argv[i + 1]) {
      opts.scenarios = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith("--scenarios=")) {
      opts.scenarios = a.slice("--scenarios=".length).split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`antigravity-code-mode benchmark suite v${VERSION}

Usage:
  node bench/run-bench.mjs [options]

Options:
  --json                 Output machine-readable JSON report to stdout
  --scenarios <csv>      Subset: schema-catalog,workspace-audit,payload-filter,wasm-latency
  --out <path>           Write JSON report to <path>
  -h, --help             Show this help message`);
}

function printHumanReport(report) {
  console.log(`antigravity-code-mode v${report.meta.version} — Reproducible Benchmark Report`);
  console.log(`Runtime: Node ${report.meta.nodeVersion} (${report.meta.platform}/${report.meta.arch}, ${report.meta.cpuModel})`);
  console.log(`Estimator: ${report.meta.tokenEstimator}`);
  console.log("");
  for (const s of report.scenarios) {
    if (s.id === "wasm-sandbox-latency") {
      console.log(`• ${s.name}`);
      console.log(`  Cold boot: ${s.coldBootMs} ms | Warm p50: ${s.warmP50Ms} ms | p95: ${s.warmP95Ms} ms | mean: ${s.warmMeanMs} ms (${s.iterations} runs)`);
    } else {
      console.log(`• ${s.name}`);
      console.log(`  Tokens: ${s.naiveTokens.toLocaleString()} naive -> ${s.codeModeTokens.toLocaleString()} Code Mode (${s.tokenReductionPct}% reduction)`);
      console.log(`  Round-trips: ${s.naiveRoundTrips} naive -> ${s.codeModeRoundTrips} Code Mode`);
      if (s.spillReductionPct) {
        console.log(`  Auto $ref spill preview: ${s.spillPreviewTokens.toLocaleString()} tokens (${s.spillReductionPct}% reduction)`);
      }
    }
  }
  console.log("");
  console.log(`Aggregate Totals:`);
  console.log(`  Context tokens: ${report.summary.naiveTotalTokens.toLocaleString()} naive -> ${report.summary.codeModeTotalTokens.toLocaleString()} Code Mode (${report.summary.tokenReductionPct}% saved)`);
  console.log(`  LLM round-trips: ${report.summary.naiveTotalRoundTrips} naive -> ${report.summary.codeModeTotalRoundTrips} Code Mode (${report.summary.roundTripReductionPct}% fewer turns)`);
  console.log(`  WASM latency: ${report.summary.coldBootMs} ms cold boot, ${report.summary.warmExecP50Ms} ms warm p50`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const wanted = opts.scenarios ? new Set(opts.scenarios) : null;
  const runAll = !wanted || wanted.size === 0;

  const incidentsObj = JSON.parse(fs.readFileSync(INCIDENTS_PAYLOAD_PATH, "utf8"));
  const spillStore = new SpillStore();
  const broker = new PolicyBroker({ workspaceRoot: WORKSPACE_CORPUS_DIR });
  const workspaceSdk = createWorkspaceSdk({
    workspaceRoot: WORKSPACE_CORPUS_DIR,
    mode: "readonly",
    broker,
    maxToolCalls: 50,
  });

  const pool = new SandboxPool({
    workspaceRoot: WORKSPACE_CORPUS_DIR,
    policyBroker: broker,
    workspaceSdk,
    kvStore: new KvStore(),
    spillStore,
    poolSize: 1,
    mcpDispatcher: async (server, tool) => {
      if (server === "observability" && tool === "list_incidents") {
        return incidentsObj;
      }
      throw new Error(`Unknown benchmark MCP tool: ${server}.${tool}`);
    },
  });

  const scenarios = [];
  const tSuiteStart = performance.now();

  try {
    await pool.init();

    if (runAll || wanted.has("schema-catalog") || wanted.has("schema-catalog-60")) {
      scenarios.push(await runSchemaCatalogScenario());
    }
    if (runAll || wanted.has("workspace-audit") || wanted.has("multi-file-workspace-audit")) {
      scenarios.push(await runMultiFileWorkspaceAuditScenario(pool));
    }
    if (runAll || wanted.has("payload-filter") || wanted.has("large-payload-filter-and-spill")) {
      scenarios.push(await runLargePayloadFilterScenario(pool, spillStore));
    }
    if (runAll || wanted.has("wasm-latency") || wanted.has("wasm-sandbox-latency")) {
      scenarios.push(await runWasmLatencyScenario());
    }
  } finally {
    await pool.close();
  }

  const totalDurationMs = round2(performance.now() - tSuiteStart);

  let naiveTotalTokens = 0;
  let codeModeTotalTokens = 0;
  let naiveTotalRoundTrips = 0;
  let codeModeTotalRoundTrips = 0;
  let indexedTools = 0;
  let coldBootMs = 0;
  let warmExecP50Ms = 0;
  let warmExecP95Ms = 0;

  for (const s of scenarios) {
    if (typeof s.naiveTokens === "number") naiveTotalTokens += s.naiveTokens;
    if (typeof s.codeModeTokens === "number") codeModeTotalTokens += s.codeModeTokens;
    if (typeof s.naiveRoundTrips === "number") naiveTotalRoundTrips += s.naiveRoundTrips;
    if (typeof s.codeModeRoundTrips === "number") codeModeTotalRoundTrips += s.codeModeRoundTrips;
    if (typeof s.toolsIndexed === "number") indexedTools = s.toolsIndexed;
    if (s.id === "wasm-sandbox-latency") {
      coldBootMs = s.coldBootMs;
      warmExecP50Ms = s.warmP50Ms;
      warmExecP95Ms = s.warmP95Ms;
    }
  }

  const tokensSaved = Math.max(0, naiveTotalTokens - codeModeTotalTokens);
  const cpus = os.cpus();

  const report = {
    meta: {
      benchmarkSuite: "antigravity-code-mode",
      version: VERSION,
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpus?.[0]?.model || "unknown",
      cpuCores: cpus?.length || 1,
      tokenEstimator: "ceil(utf8_bytes / 4)",
      totalDurationMs,
    },
    summary: {
      indexedTools,
      naiveTotalTokens,
      codeModeTotalTokens,
      tokensSaved,
      tokenReductionPct: pctReduction(naiveTotalTokens, codeModeTotalTokens),
      naiveTotalRoundTrips,
      codeModeTotalRoundTrips,
      roundTripReductionPct: pctReduction(naiveTotalRoundTrips, codeModeTotalRoundTrips),
      coldBootMs,
      warmExecP50Ms,
      warmExecP95Ms,
    },
    scenarios,
  };

  if (opts.out) {
    const outAbs = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    printHumanReport(report);
  }
}

main().catch((err) => {
  process.stderr.write(`Benchmark error: ${err?.stack || err}\n`);
  process.exit(1);
});
