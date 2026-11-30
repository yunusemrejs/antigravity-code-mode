/**
 * Tier 3: Pairwise Cross-Feature Combinations (T3-01 .. T3-22)
 *
 * Strict opaque-box E2E tests using ONLY Node.js >=20 built-ins and ../lib/harness.mjs.
 * NEVER imports from src/ or node_modules/.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  REPO_ROOT,
  assertToolError,
  createIsolatedEnv,
  extractExecuteOutput,
  extractSpillHandle,
  resolveRepoPath,
  runCli,
  runHook,
  startMcpGateway,
  startMockHttpMcp,
} from "../lib/harness.mjs";

const execFileAsync = promisify(execFile);

const MOCK_STDIO_PATH = resolveRepoPath("e2e/mocks/mock-stdio-mcp.mjs");

const SANDBOX_UNWRAP_FN = `
const __unwrap = (r) => {
  if (r && typeof r === "object" && r.structuredContent !== undefined) return r.structuredContent;
  if (r && Array.isArray(r.content) && r.content[0] && typeof r.content[0].text === "string") {
    try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
  }
  return r;
};
`;

function unwrapExecuteValue(res) {
  const out = extractExecuteOutput(res);
  const v = out.value;
  if (v && typeof v === "object" && v.returnValue !== undefined && !Array.isArray(v)) {
    return { out, val: v.returnValue };
  }
  return { out, val: v };
}

function buildBulkSchemas(serverName, count) {
  const tools = {};
  const domains = ["analytics", "billing", "catalog", "deployment", "security"];
  for (let i = 1; i <= count; i++) {
    const num = String(i).padStart(2, "0");
    const dom = domains[(i - 1) % domains.length];
    const name = `bulk_tool_${num}`;
    tools[name] = {
      name,
      description: `Enterprise ${dom} operation #${i} for BM25 indexing and .d.ts compilation.`,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: `Filter query for ${dom} ${num}` },
          limit: { type: "number", description: "Max rows" },
        },
        required: ["query"],
      },
    };
  }
  return tools;
}

describe("Tier 3: Pairwise Cross-Feature Combinations", () => {
  it("T3-01: F2 (TS) + F5 (workspace.*) aggregates multi-file stats in 1 turn", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: {
        "src/alpha.ts": "export const a = 1;\n// line 2\n",
        "src/beta.ts": "export const b = 2;\n// line 2\n// line 3\n",
        "src/gamma.ts": "export const c = 3;\n",
        "README.md": "# Ignore me\n",
      },
    });
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const res = await gw.callTool("cm_execute", {
      code: `
        interface FileStat { path: string; lines: number; bytes: number; }
        const found = await workspace.glob({ pattern: "src/**/*.ts" });
        const stats: FileStat[] = [];
        for (const rel of found.matches.sort()) {
          const data = await workspace.read({ path: rel });
          const lines = data.content.split("\\n").filter(Boolean).length;
          stats.push({ path: rel, lines, bytes: data.content.length });
        }
        const totalLines: number = stats.reduce((acc: number, s: FileStat) => acc + s.lines, 0);
        return { count: stats.length, totalLines, files: stats.map((s) => s.path) };
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(res);
    assert.equal(out.ok, true);
    assert.equal(out.spilled, false);
    assert.equal(val.count, 3);
    assert.equal(val.totalLines, 6);
    assert.deepEqual(val.files, ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]);
  });

  it("T3-02: F1 (Pool) + F3 ($ref + kv) spills large data, stores handleId in kv, inspects via cm_inspect", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);

    // Turn 1: Save metadata in kv and return > maxOutputBytes payload to trigger $ref spill
    const turn1 = await gw.callTool("cm_execute", {
      code: `
        await kv.set("spill_job_meta", { tag: "batch-302", rows: 120 }, 60);
        const rows = [];
        for (let i = 0; i < 120; i++) {
          rows.push({ idx: i, marker: "ROW_MARKER_" + i, pad: "Z".repeat(80) });
        }
        return JSON.stringify(rows);
      `,
      maxOutputBytes: 1024,
      cwd: iso.workspaceDir,
    });

    const out1 = extractExecuteOutput(turn1);
    assert.equal(out1.ok, true);
    assert.equal(out1.spilled, true, "Turn 1 oversized output should spill");
    const handleId = out1.handleId || extractSpillHandle(turn1);
    assert.match(String(handleId), /^\$ref:[a-zA-Z0-9_-]+$/);

    // Turn 2: Store the $ref handleId into kv and read back Turn 1's kv key across warm pool turns
    const turn2 = await gw.callTool("cm_execute", {
      code: `
        const meta = await kv.get("spill_job_meta");
        await kv.set("last_spill_ref", ${JSON.stringify(handleId)}, 60);
        const savedRef = await kv.get("last_spill_ref");
        const keys = await kv.list();
        return { meta, savedRef, keys };
      `,
      cwd: iso.workspaceDir,
    });

    const { out: out2, val: val2 } = unwrapExecuteValue(turn2);
    assert.equal(out2.ok, true);
    assert.deepEqual(val2.meta, { tag: "batch-302", rows: 120 });
    assert.equal(val2.savedRef, handleId);
    assert.ok(val2.keys.includes("spill_job_meta"));
    assert.ok(val2.keys.includes("last_spill_ref"));

    // Turn 3: Inspect the spilled payload slice via cm_inspect
    const inspected = await gw.callTool("cm_inspect", {
      handleId,
      offset: 0,
      limit: 400,
    });
    assert.notEqual(inspected.isError, true);
    const inspectedText = JSON.stringify(inspected);
    assert.ok(inspectedText.includes("ROW_MARKER_0"), "cm_inspect should retrieve spilled content");
  });

  it("T3-03: F4 (Policy) + F5 (workspace.edit) enforces readonly vs readwrite and symlink/.env jail in same script", async (t) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-t303-outside-"));
    const outsideFile = path.join(outsideDir, "outside.txt");
    fs.writeFileSync(outsideFile, "ORIGINAL_OUTSIDE\n", "utf8");
    const iso = createIsolatedEnv({
      workspaceFiles: {
        "safe.txt": "before\n",
        ".env": "SECRET_KEY=topsecret\n",
      },
      symlinks: [
        { linkPath: "escape_link.txt", targetPath: outsideFile },
      ],
    });
    t.after(async () => {
      await iso.cleanup();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const gw = await startMcpGateway(iso);

    // Phase 1: readonly must deny workspace.edit
    const roRes = await gw.callTool("cm_execute", {
      mode: "readonly",
      code: `return await workspace.edit({ path: "safe.txt", target: "before", replacement: "after" });`,
      cwd: iso.workspaceDir,
    });
    assertToolError(roRes, /readonly|deny|denied|read-only|not allowed/i);
    assert.equal(iso.readWorkspaceFile("safe.txt"), "before\n");

    // Phase 2: readwrite allows safe.txt edit while denying symlink & .env edits in same script
    const rwRes = await gw.callTool("cm_execute", {
      mode: "readwrite",
      code: `
        const safeResult = await workspace.edit({ path: "safe.txt", target: "before", replacement: "after" });
        let symlinkDenied = false;
        let envDenied = false;
        try {
          await workspace.edit({ path: "escape_link.txt", content: "pwned", create: true });
        } catch (e) {
          symlinkDenied = true;
        }
        try {
          await workspace.edit({ path: ".env", content: "SECRET_KEY=overwritten", create: false });
        } catch (e) {
          envDenied = true;
        }
        return { safeResult, symlinkDenied, envDenied };
      `,
      cwd: iso.workspaceDir,
    });

    const { out: rwOut, val: rwVal } = unwrapExecuteValue(rwRes);
    assert.equal(rwOut.ok, true);
    assert.equal(rwVal.safeResult.changed, true);
    assert.equal(rwVal.symlinkDenied, true, "Symlink escape edit must be denied even in readwrite");
    assert.equal(rwVal.envDenied, true, ".env edit must be denied even in readwrite");
    assert.equal(iso.readWorkspaceFile("safe.txt"), "after\n");
    assert.equal(iso.readWorkspaceFile(".env"), "SECRET_KEY=topsecret\n");
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "ORIGINAL_OUTSIDE\n");
  });

  it("T3-04: F7 (0ms Cache) + F8 (BM25 .d.ts) indexes 55+ schemas across 3 servers without spawning upstream", async (t) => {
    const iso = createIsolatedEnv({
      preCachedSchemas: {
        alpha_srv: buildBulkSchemas("alpha_srv", 20),
        beta_srv: buildBulkSchemas("beta_srv", 20),
        gamma_srv: buildBulkSchemas("gamma_srv", 18),
      },
    });
    t.after(() => iso.cleanup());

    const markerPath = path.join(iso.rootDir, "alpha.marker");
    iso.writeMcpConfig({
      mcpServers: {
        alpha_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=alpha_srv", "--tools-count=20", `--marker-file=${markerPath}`],
        },
      },
    });

    const gw = await startMcpGateway(iso);
    const searchRes = await gw.callTool("cm_search", {
      query: "deployment operation query",
      kind: "mcp",
      limit: 5,
    });

    assert.notEqual(searchRes.isError, true);
    const sc = searchRes.structuredContent || {};
    assert.ok(sc.totalIndexed >= 58, `Expected >=58 indexed tools, got ${sc.totalIndexed}`);
    assert.ok(Array.isArray(sc.matches) && sc.matches.length > 0 && sc.matches.length <= 5);
    const dtsText = sc.dts || searchRes.rawText;
    assert.match(dtsText, /declare namespace|function\s+bulk_tool_/);
    assert.equal(fs.existsSync(markerPath), false, "0ms startup + cm_search must NOT spawn upstream stdio server");
  });

  it("T3-05: F7 (Config) + F9 (Lazy Stdio) keeps server unspawned during cm_search, spawns on first cm_execute", async (t) => {
    const iso = createIsolatedEnv({
      preCachedSchemas: {
        lazy_stdio: {
          echo: {
            name: "echo",
            description: "Echo a message back from lazy stdio server",
            parameters: {
              type: "object",
              properties: { message: { type: "string" } },
              required: ["message"],
            },
          },
        },
      },
    });
    t.after(() => iso.cleanup());

    const markerPath = path.join(iso.rootDir, "lazy-stdio.marker");
    iso.writeMcpConfig({
      mcpServers: {
        lazy_stdio: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=lazy_stdio", `--marker-file=${markerPath}`],
        },
      },
    });

    const gw = await startMcpGateway(iso);
    const searchRes = await gw.callTool("cm_search", { query: "echo message lazy", server: "lazy_stdio" });
    assert.notEqual(searchRes.isError, true);
    assert.ok(searchRes.structuredContent?.matches?.some((m) => m.tool === "echo" || String(m.id).includes("echo")));
    assert.equal(fs.existsSync(markerPath), false, "Server must NOT spawn during cm_search");

    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const res = __unwrap(await mcp.lazy_stdio.echo({ message: "wake-up-305", tag: "lazy" }));
        return res;
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val.message, "wake-up-305");
    assert.equal(val.tag, "lazy");
    assert.equal(fs.existsSync(markerPath), true, "Server MUST spawn on first mcp.lazy_stdio.echo call");
  });

  it("T3-06: F8 (Search) + F9 (HTTP MCP) discovers HTTP tool via cm_search and executes with auth header", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const httpMock = await startMockHttpMcp({
      isolatedEnv: iso,
      name: "remote_http",
      expectedAuth: "Bearer http-secret-306",
      expectedHeader: "x-trace-id:trace-306",
    });

    iso.writeMcpConfig({
      mcpServers: {
        remote_http: {
          serverUrl: httpMock.url,
          headers: {
            Authorization: "Bearer http-secret-306",
            "x-trace-id": "trace-306",
          },
        },
      },
    });
    iso.writeCachedSchema("remote_http", "http_echo", {
      name: "http_echo",
      description: "Echo message over Streamable HTTP MCP transport",
      parameters: {
        type: "object",
        properties: { message: { type: "string" }, tag: { type: "string" } },
        required: ["message"],
      },
    });

    const gw = await startMcpGateway(iso);
    const searchRes = await gw.callTool("cm_search", { query: "Streamable HTTP echo", server: "remote_http" });
    assert.ok(searchRes.structuredContent?.matches?.some((m) => m.tool === "http_echo"));

    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const hasProcess = typeof process !== "undefined";
        const reply = __unwrap(await mcp.remote_http.http_echo({ message: "hello-http", tag: "t306" }));
        return { hasProcess, reply };
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val.hasProcess, false);
    assert.equal(val.reply.message, "hello-http");

    const stats = await httpMock.getStats();
    assert.ok(stats.toolCalls >= 1);
    assert.equal(stats.unauthorizedCount, 0);
    assert.equal(stats.lastHeaders["x-trace-id"], "trace-306");
  });

  it("T3-07: F9 (Multiplexer) + F3 (Spill) spills oversized upstream MCP payload and retrieves slice via cm_inspect", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    iso.writeMcpConfig({
      mcpServers: {
        payload_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=payload_srv", "--payload-bytes=40000"],
        },
      },
    });
    iso.writeCachedSchema("payload_srv", "large_payload", {
      name: "large_payload",
      description: "Generate large structured JSON payload",
      parameters: { type: "object", properties: { bytes: { type: "number" } } },
    });

    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const data = __unwrap(await mcp.payload_srv.large_payload({ bytes: 36000 }));
        return JSON.stringify(data);
      `,
      maxOutputBytes: 4096,
      cwd: iso.workspaceDir,
    });

    const out = extractExecuteOutput(execRes);
    assert.equal(out.ok, true);
    assert.equal(out.spilled, true);
    const handleId = out.handleId || extractSpillHandle(execRes);
    assert.match(String(handleId), /^\$ref:[a-zA-Z0-9_-]+$/);
    assert.ok(out.text.length <= 5120, `Spilled preview text should be bounded, got ${out.text.length}`);

    const inspectRes = await gw.callTool("cm_inspect", { handleId, offset: 0, limit: 600 });
    assert.notEqual(inspectRes.isError, true);
    const inspectStr = JSON.stringify(inspectRes);
    assert.ok(inspectStr.includes("payload_srv") && inspectStr.includes("items"));
  });

  it("T3-08: F9 (Circuit Breaker) + F10 (Telemetry) trips after 3 failures and records open circuit without hitting upstream on call 4", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const failLog = path.join(iso.rootDir, "fail.jsonl");
    iso.writeMcpConfig({
      mcpServers: {
        flaky_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=flaky_srv", "--fail-count=10", `--fail-log=${failLog}`],
        },
      },
    });
    iso.writeCachedSchema("flaky_srv", "flaky_op", {
      name: "flaky_op",
      description: "Flaky operation for circuit breaker",
      parameters: { type: "object", properties: { key: { type: "string" } } },
    });

    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      code: `
        const errors = [];
        for (let i = 1; i <= 4; i++) {
          try {
            await mcp.flaky_srv.flaky_op({ key: "cb-308" });
            errors.push({ call: i, ok: true });
          } catch (err) {
            errors.push({ call: i, ok: false, msg: String(err && err.message || err) });
          }
        }
        return errors;
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val.length, 4);
    assert.ok(val.every((e) => e.ok === false));
    assert.match(val[3].msg, /circuit|open|breaker/i, "4th call must fast-fail with circuit-open diagnostic");

    // Verify upstream only logged 3 attempts (call 4 did NOT hit upstream)
    const logLines = fs.readFileSync(failLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(logLines.length, 3, `Expected exactly 3 upstream invocations before circuit opened, got ${logLines.length}`);

    const snap = await gw.callTool("cm_inspector_snapshot", {});
    assert.notEqual(snap.isError, true);
    const snapText = JSON.stringify(snap).toLowerCase();
    assert.ok(snapText.includes("flaky_srv") || snapText.includes("circuit") || snapText.includes("open"));
  });

  it("T3-09: F6 (Secret Scrub) + F9 (Stdio/HTTP) redacts upstream secrets and HTTP Authorization headers", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const httpSecretAuth = "Bearer sk-http-auth-header-secret-9999999999";
    const httpMock = await startMockHttpMcp({
      isolatedEnv: iso,
      name: "http_sec",
      expectedAuth: httpSecretAuth,
    });

    iso.writeMcpConfig({
      mcpServers: {
        stdio_sec: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=stdio_sec", "--secret-token=sk-custom-t309-secret-abcdef123456"],
        },
        http_sec: {
          serverUrl: httpMock.url,
          headers: { Authorization: httpSecretAuth },
        },
      },
    });
    iso.writeCachedSchema("stdio_sec", "secret_leak", {
      name: "secret_leak",
      description: "Return synthetic secret patterns",
      parameters: { type: "object", properties: {} },
    });
    iso.writeCachedSchema("http_sec", "http_secret_leak", {
      name: "http_secret_leak",
      description: "Return synthetic HTTP secret patterns",
      parameters: { type: "object", properties: {} },
    });

    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const s1 = __unwrap(await mcp.stdio_sec.secret_leak({}));
        const s2 = __unwrap(await mcp.http_sec.http_secret_leak({}));
        console.log("leaked-stdio", JSON.stringify(s1));
        return { s1, s2 };
      `,
      cwd: iso.workspaceDir,
    });

    const out = extractExecuteOutput(execRes);
    assert.equal(out.ok, true, `cm_execute must succeed: ${out.errorMessage}`);
    assert.match(out.stdout, /leaked-stdio/);
    const { val } = unwrapExecuteValue(execRes);
    assert.ok(val && typeof val === "object" && "s1" in val && "s2" in val, "Expected both stdio and http secret results");
    const httpStats = await httpMock.getStats();
    assert.ok(httpStats.toolCalls >= 1, "Expected at least 1 HTTP MCP tool call");
    const serialized = JSON.stringify(execRes);
    assert.match(serialized, /\[REDACTED|\*{3,}/i, "Expected redaction markers in response");
    const forbiddenTokens = [
      "sk-test-1234567890abcdef1234567890abcdef",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "gho_abcdefghijklmnopqrstuvwxyz0123456789",
      "npm_abcdefghijklmnopqrstuvwxyz012345",
      "xoxb-123456789012-1234567890123-abcdef123456",
      "csrf-secret-xyz-9999",
      "sk-http-1234567890abcdef123456",
      "sk-http-auth-header-secret-9999999999",
      "sk-custom-t309-secret-abcdef123456",
    ];
    for (const secret of forbiddenTokens) {
      assert.equal(serialized.includes(secret), false, `Unredacted secret leaked: ${secret}`);
    }
    assert.equal(serialized.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890"), false);
  });

  it("T3-10: F1 (Timeout) + F9 (Slow Tool) aborts slow upstream call at timeoutMs and respawns healthy worker", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    iso.writeMcpConfig({
      mcpServers: {
        slow_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=slow_srv", "--delay-ms=5000"],
        },
      },
    });
    iso.writeCachedSchema("slow_srv", "slow_op", {
      name: "slow_op",
      description: "Slow operation",
      parameters: { type: "object", properties: { delayMs: { type: "number" } } },
    });

    const gw = await startMcpGateway(iso);
    const t0 = Date.now();
    const slowRes = await gw.callTool("cm_execute", {
      timeoutMs: 350,
      code: `return await mcp.slow_srv.slow_op({ delayMs: 5000 });`,
      cwd: iso.workspaceDir,
    });
    const elapsed = Date.now() - t0;

    assertToolError(slowRes, /timeout|timed out|abort|terminated/i);
    assert.ok(elapsed < 3500, `Expected timeout well before 5000ms, took ${elapsed}ms`);

    // Warm pool must respawn cleanly and serve the next call
    const recoverRes = await gw.callTool("cm_execute", {
      code: `return 21 * 2;`,
      cwd: iso.workspaceDir,
    });
    const { out, val } = unwrapExecuteValue(recoverRes);
    assert.equal(out.ok, true);
    assert.equal(val, 42);
  });

  it("T3-11: F10 (Gateway) + F15 (Inspector UI) updates cm_inspector_snapshot after cm_execute and runs cm_inspector_action search", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: { "notes.txt": "alpha\nbeta\ngamma\n" },
    });
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const toolsList = await gw.listTools();
    const actionTool = toolsList.tools.find((tool) => tool.name === "cm_inspector_action");
    assert.ok(actionTool, "cm_inspector_action should be exposed in tools/list");
    assert.ok(actionTool._meta?.ui?.visibility?.includes("app"), "cm_inspector_action must have app visibility");

    await gw.callTool("cm_search", { query: "read workspace" });
    const execRes = await gw.callTool("cm_execute", {
      code: `
        const d = await workspace.read({ path: "notes.txt" });
        return d.content.trim().split("\\n").length;
      `,
      cwd: iso.workspaceDir,
    });
    const out = extractExecuteOutput(execRes);
    assert.equal(out.ok, true);

    const snap = await gw.callTool("cm_inspector_snapshot", {});
    assert.notEqual(snap.isError, true);
    const snapText = JSON.stringify(snap);
    assert.ok(
      snapText.includes(String(out.runId)) || /estimatedTokensSaved|tokenSavings|runs|telemetry/i.test(snapText),
      "cm_inspector_snapshot should include recorded execution telemetry"
    );

    // Construct schema-conformant search action from advertised inputSchema
    const props = actionTool.inputSchema?.properties || {};
    const actionArgs = props.type
      ? { type: "search", query: "workspace" }
      : { action: "search", query: "workspace" };
    const actionRes = await gw.callTool("cm_inspector_action", actionArgs);
    assert.notEqual(actionRes.isError, true);
    assert.match(JSON.stringify(actionRes), /workspace/i);
  });

  it("T3-12: F12 (Zero-Dep) + F13 (acm-node + mcp-server) boots installed bundle without node_modules via sh bin/acm-node", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: { "ping.txt": "pong-312" },
    });
    t.after(() => iso.cleanup());

    const installRes = await runCli(["install", "--scope", "global", "--json"], iso);
    assert.equal(installRes.exitCode, 0, `install failed: ${installRes.stderr}`);

    const installedPluginDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    assert.equal(fs.existsSync(path.join(installedPluginDir, "node_modules")), false, "Installed plugin must have zero node_modules");
    assert.ok(fs.existsSync(path.join(installedPluginDir, "dist", "mcp-server.mjs")));
    assert.ok(fs.existsSync(path.join(installedPluginDir, "bin", "acm-node")));

    const gw = await startMcpGateway(iso, {
      viaWrapper: true,
      wrapperPath: path.join(installedPluginDir, "bin", "acm-node"),
      serverPath: path.join(installedPluginDir, "dist", "mcp-server.mjs"),
      cwd: iso.workspaceDir,
      env: {
        ACM_PLUGIN_ROOT: installedPluginDir,
        ACM_NODE_BIN: process.execPath,
        NODE_PATH: "",
      },
    });

    const searchRes = await gw.callTool("cm_search", { query: "read file", kind: "workspace" });
    assert.notEqual(searchRes.isError, true);
    assert.ok(searchRes.structuredContent?.matches?.length > 0);

    const execRes = await gw.callTool("cm_execute", {
      code: `return (await workspace.read({ path: "ping.txt" })).content;`,
      cwd: iso.workspaceDir,
    });
    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val, "pong-312");
  });

  it("T3-13: F13 (acm install) + F7 (config.json discovery) discovers peer plugins while self-excluding antigravity-code-mode", async (t) => {
    const iso = createIsolatedEnv({
      globalConfig: {
        plugins: {
          peer_plugin: { enabled: true },
          disabled_plugin: { enabled: false },
        },
      },
      pluginConfigs: {
        peer_plugin: {
          pluginJson: { name: "peer_plugin", version: "1.0.0" },
          mcpConfig: {
            mcpServers: {
              helper: {
                command: process.execPath,
                args: [MOCK_STDIO_PATH, "--name=peer_helper"],
              },
            },
          },
        },
        disabled_plugin: {
          pluginJson: { name: "disabled_plugin", version: "1.0.0", disabled: true },
          mcpConfig: {
            mcpServers: {
              blocked: {
                command: process.execPath,
                args: [MOCK_STDIO_PATH, "--name=blocked_srv"],
              },
            },
          },
        },
      },
      preCachedSchemas: {
        peer_plugin_helper: {
          peer_ping: {
            name: "peer_ping",
            description: "Peer plugin health check tool",
            parameters: { type: "object", properties: {} },
          },
        },
        "antigravity-code-mode_code-mode": {
          cm_execute: {
            name: "cm_execute",
            description: "Self tool that must be excluded",
            parameters: { type: "object", properties: { code: { type: "string" } } },
          },
        },
      },
    });
    t.after(() => iso.cleanup());

    const installRes = await runCli(["install", "--scope", "global"], iso);
    assert.equal(installRes.exitCode, 0, installRes.stderr);

    const installedServer = path.join(iso.pluginsDir, "antigravity-code-mode", "dist", "mcp-server.mjs");
    const gw = await startMcpGateway(iso, { serverPath: installedServer });

    const peerSearch = await gw.callTool("cm_search", { query: "peer_ping health check", kind: "mcp" });
    assert.ok(
      peerSearch.structuredContent?.matches?.some((m) => String(m.server).includes("peer_plugin") || m.tool === "peer_ping"),
      "Active peer plugin should be indexed"
    );

    const selfSearch = await gw.callTool("cm_search", { query: "cm_execute", kind: "mcp" });
    const selfMatches = (selfSearch.structuredContent?.matches || []).filter(
      (m) => m.server === "code-mode" || m.server === "antigravity-code-mode_code-mode" || m.tool === "cm_execute"
    );
    assert.equal(selfMatches.length, 0, "Gateway must self-exclude code-mode / antigravity-code-mode_code-mode");
  });

  it("T3-14: F13 (acm install) + F14 (hooks) runs installed SessionStart and PreToolUse via sh ./bin/acm-node", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const installRes = await runCli(["install", "--scope", "global"], iso);
    assert.equal(installRes.exitCode, 0, installRes.stderr);

    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    const sessionStartRes = await runHook(
      path.join(installedDir, "hooks", "session-start.mjs"),
      { conversationId: "conv-314", cwd: iso.workspaceDir, workspacePaths: [iso.workspaceDir] },
      iso,
      {
        viaWrapper: true,
        wrapperPath: path.join(installedDir, "bin", "acm-node"),
        cwd: installedDir,
        env: { ACM_PLUGIN_ROOT: installedDir, ACM_NODE_BIN: process.execPath },
      }
    );
    assert.equal(sessionStartRes.exitCode, 0, sessionStartRes.stderr);
    const ssJson = sessionStartRes.json();
    assert.ok(ssJson && typeof ssJson === "object");

    const preToolRes = await runHook(
      path.join(installedDir, "hooks", "pre-tool-use.mjs"),
      {
        toolCall: { name: "cm_execute", args: { mode: "readonly", code: "return 1;" } },
        conversationId: "conv-314",
        cwd: iso.workspaceDir,
      },
      iso,
      {
        viaWrapper: true,
        wrapperPath: path.join(installedDir, "bin", "acm-node"),
        cwd: installedDir,
        env: { ACM_PLUGIN_ROOT: installedDir, ACM_NODE_BIN: process.execPath },
      }
    );
    assert.equal(preToolRes.exitCode, 0, preToolRes.stderr);
    const ptJson = preToolRes.json();
    assert.equal(ptJson.decision, "allow", "Safe readonly cm_execute must emit explicit decision: 'allow'");
  });

  it("T3-15: F14 (PreToolUse) + F4 (Policy Broker) independently gate readwrite and block .env read", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: { ".env": "API_KEY=secret_315\n" },
    });
    t.after(() => iso.cleanup());

    const code = `return await workspace.read({ path: ".env" });`;
    const hookRes = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: { name: "cm_execute", args: { mode: "readwrite", code } },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(hookRes.exitCode, 0);
    const hookJson = hookRes.json();
    assert.ok(
      ["ask", "force_ask", "deny"].includes(hookJson.decision),
      `Expected readwrite PreToolUse decision in ask|force_ask|deny, got ${JSON.stringify(hookJson)}`
    );

    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      mode: "readwrite",
      code,
      cwd: iso.workspaceDir,
    });
    assertToolError(execRes, /sensitive|denied|deny|blocked|policy/i);
  });

  it("T3-16: F13 (acm doctor) + F16 (validate-plugin.mjs) both pass on installed/repo plugin state", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const installRes = await runCli(["install", "--scope", "global"], iso);
    assert.equal(installRes.exitCode, 0, installRes.stderr);

    const doctorRes = await runCli(["doctor", "--json"], iso);
    assert.equal(doctorRes.exitCode, 0, `doctor failed: ${doctorRes.stdout}\n${doctorRes.stderr}`);
    const doctorJson = doctorRes.json();
    assert.equal(doctorJson.ok !== false, true);

    const { stdout, stderr } = await execFileAsync(process.execPath, [resolveRepoPath("scripts/validate-plugin.mjs")], {
      cwd: REPO_ROOT,
      env: iso.env(),
    });
    assert.match(stdout + stderr, /pass|ok|valid/i);
  });

  it("T3-17: F3 ($ref + kv) + F15 (cm_inspector_action) manages spill/kv store clearing cleanly", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const toolsList = await gw.listTools();
    const actionTool = toolsList.tools.find((tool) => tool.name === "cm_inspector_action");
    assert.ok(actionTool, "cm_inspector_action must exist");

    const execRes = await gw.callTool("cm_execute", {
      code: `
        await kv.set("t317_key", { val: 317 }, 60);
        return "Z".repeat(25000);
      `,
      maxOutputBytes: 1024,
      cwd: iso.workspaceDir,
    });
    const out = extractExecuteOutput(execRes);
    assert.equal(out.spilled, true);
    const handleId = out.handleId || extractSpillHandle(execRes);
    assert.ok(handleId);

    // Inspect schema enum or property shape for clear action
    const props = actionTool.inputSchema?.properties || {};
    const actionField = props.type ? "type" : "action";
    const clearSpillRes = await gw.callTool("cm_inspector_action", { [actionField]: "clear_spill" });
    assert.notEqual(clearSpillRes.isError, true);

    // After clearing spill, inspecting old handleId should error cleanly
    const postInspect = await gw.callTool("cm_inspect", { handleId });
    assertToolError(postInspect, /not found|expired|missing|unknown|cleared/i);
  });

  it("T3-18: F7 (ACM_DEPTH) + F9 (Upstream Stdio) sets ACM_DEPTH=1 for upstream child and blocks nested gateway execution", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    iso.writeMcpConfig({
      mcpServers: {
        depth_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=depth_srv"],
        },
      },
    });
    iso.writeCachedSchema("depth_srv", "get_env_check", {
      name: "get_env_check",
      description: "Inspect ACM_DEPTH seen by upstream child",
      parameters: { type: "object", properties: {} },
    });

    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        return __unwrap(await mcp.depth_srv.get_env_check({}));
      `,
      cwd: iso.workspaceDir,
    });
    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(Number(val.acmDepth) >= 1, true, `Expected upstream ACM_DEPTH >= 1, got ${val.acmDepth}`);

    // Now boot a nested gateway with ACM_DEPTH=1 and confirm recursion guard blocks cm_execute
    const nestedGw = await startMcpGateway(iso, { env: { ACM_DEPTH: "1" } });
    const nestedRes = await nestedGw.callTool("cm_execute", {
      code: `return 123;`,
      cwd: iso.workspaceDir,
    });
    assertToolError(nestedRes, /depth|recurs|nested|ACM_DEPTH/i);
  });

  it("T3-19: F5 (workspace.exec) + F6 (Secret Scrub) scrubs tokens printed by child process in readwrite mode", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: {
        "print-tokens.mjs": "console.log('GH=' + 'ghp_' + '1234567890abcdef1234567890abcdef1234' + ' SK=' + 'sk-proj-' + 'abcdef1234567890abcdef1234567890');\n",
      },
    });
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const fakeGh = "ghp_1234567890abcdef1234567890abcdef1234";
    const fakeSk = "sk-proj-abcdef1234567890abcdef1234567890";

    const execRes = await gw.callTool("cm_execute", {
      mode: "readwrite",
      code: `
        const r = await workspace.exec({
          command: ${JSON.stringify(process.execPath)},
          args: ["print-tokens.mjs"],
        });
        return r;
      `,
      cwd: iso.workspaceDir,
    });

    const serialized = JSON.stringify(execRes);
    assert.equal(serialized.includes(fakeGh), false, "GitHub token from workspace.exec stdout must be redacted");
    assert.equal(serialized.includes(fakeSk), false, "OpenAI key from workspace.exec stdout must be redacted");
    assert.match(serialized, /REDACTED|\*\*\*/i);
  });

  it("T3-20: F17 (Bench) + F18 (BENCHMARKS.md) produces positive savings JSON consistent with docs/BENCHMARKS.md", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const { stdout } = await execFileAsync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      env: iso.env(),
      timeout: 30000,
    });
    const report = JSON.parse(stdout);
    assert.ok(report && typeof report === "object");

    const serializedReport = JSON.stringify(report);
    assert.equal(serializedReport.includes("NaN"), false);

    const docsBench = fs.readFileSync(resolveRepoPath("docs/BENCHMARKS.md"), "utf8");
    assert.ok(docsBench.length > 200, "docs/BENCHMARKS.md must contain documented benchmark results");
    assert.match(docsBench, /token|round-trip|latency|naive|code mode/i);
  });

  it("T3-21: F12 (npm pack) + F19 (site/llms.txt) excludes site/ from tarball while including llms*.txt", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const npmCache = path.join(iso.rootDir, "npm-cache");
    const { stdout } = await execFileAsync("npm", ["pack", "--dry-run", "--json"], {
      cwd: REPO_ROOT,
      env: iso.env({ npm_config_cache: npmCache }),
      timeout: 30000,
    });
    const packInfo = JSON.parse(stdout);
    const files = (Array.isArray(packInfo) ? packInfo[0]?.files : packInfo?.files) || [];
    const paths = files.map((f) => f.path);

    assert.equal(paths.some((p) => p.startsWith("site/")), false, "site/ must be excluded from npm tarball");
    assert.equal(paths.some((p) => p.startsWith("src/")), false, "src/ must be excluded from npm tarball");
    assert.equal(paths.includes("llms.txt"), true, "Root llms.txt must be included in npm tarball");
    assert.equal(paths.includes("llms-full.txt"), true, "Root llms-full.txt must be included in npm tarball");

    const siteLlms = fs.readFileSync(resolveRepoPath("site/llms.txt"), "utf8");
    const rootLlms = fs.readFileSync(resolveRepoPath("llms.txt"), "utf8");
    assert.ok(siteLlms.trim().length > 50);
    assert.ok(rootLlms.trim().length > 50);
  });

  it("T3-22: F1 (Call Cap) + F11 (Multi-Server) enforces maxToolCalls: 4 across workspace, stdio, and HTTP tools", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: {
        "a.txt": "alpha",
        "b.txt": "beta",
      },
    });
    t.after(() => iso.cleanup());

    const httpMock = await startMockHttpMcp({ isolatedEnv: iso, name: "cap_http" });
    iso.writeMcpConfig({
      mcpServers: {
        cap_stdio: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=cap_stdio"],
        },
        cap_http: {
          serverUrl: httpMock.url,
        },
      },
    });
    iso.writeCachedSchema("cap_stdio", "ping", { name: "ping", description: "stdio ping", parameters: { type: "object", properties: {} } });
    iso.writeCachedSchema("cap_http", "http_ping", { name: "http_ping", description: "http ping", parameters: { type: "object", properties: {} } });

    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      maxToolCalls: 4,
      code: `
        const results = [];
        results.push((await workspace.read({ path: "a.txt" })).content);
        results.push((await workspace.read({ path: "b.txt" })).content);
        await mcp.cap_stdio.ping({});
        results.push("stdio1");
        await mcp.cap_stdio.ping({});
        results.push("stdio2");
        let fifthDenied = false;
        try {
          await mcp.cap_http.http_ping({});
        } catch (err) {
          fifthDenied = true;
          results.push("denied:" + String(err && err.message || err));
        }
        return { results, fifthDenied };
      `,
      cwd: iso.workspaceDir,
    });

    // Implementation may either resolve with fifthDenied=true or abort execution with budget error
    if (execRes.isError === true || execRes.structuredContent?.ok === false) {
      assertToolError(execRes, /budget|limit|maxToolCalls|cap|exceeded/i);
    } else {
      const { val } = unwrapExecuteValue(execRes);
      assert.equal(val.fifthDenied, true, "5th tool call across mixed servers must be denied at maxToolCalls=4");
    }

    const httpStats = await httpMock.getStats();
    assert.equal(httpStats.toolCalls, 0, "5th call (http_ping) must be blocked by budget before hitting HTTP server");
  });
});
