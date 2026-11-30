/**
 * Tier 4: Real-World End-to-End Application Workflows (T4-01 .. T4-12)
 *
 * Strict opaque-box E2E tests using ONLY Node.js >=20 built-ins and ../lib/harness.mjs.
 * NEVER imports from src/ or node_modules/.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  REPO_ROOT,
  assertToolError,
  createIsolatedEnv,
  extractExecuteOutput,
  extractSpillHandle,
  readPngDimensions,
  resolveRepoPath,
  runCli,
  runHook,
  startMcpGateway,
  startMockHttpMcp,
  startMockLsServer,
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

function buildBulkSchemas(prefix, count) {
  const tools = {};
  const domains = ["analytics", "billing", "catalog", "deployment", "security"];
  for (let i = 1; i <= count; i++) {
    const num = String(i).padStart(2, "0");
    const dom = domains[(i - 1) % domains.length];
    const name = `bulk_tool_${num}`;
    tools[name] = {
      name,
      description: `Enterprise ${prefix} ${dom} operation #${i} for catalog search.`,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: `Query string for ${dom}` },
          limit: { type: "number", description: "Max items" },
        },
        required: ["query"],
      },
    };
  }
  return tools;
}

describe("Tier 4: Real-World End-to-End Application Workflows", () => {
  it("T4-01: Multi-File Codebase Audit & Refactor Proposal (Off-Context)", async (t) => {
    const workspaceFiles = {};
    const filler = "// ".padEnd(420, "x") + "\n";
    for (let i = 1; i <= 30; i++) {
      const num = String(i).padStart(2, "0");
      let body = `export const mod${num} = ${i};\n${filler}`;
      if (i <= 6) body += `// TODO: refactor module ${num} validation\n`;
      if (i >= 27) body += `// FIXME: remove legacy path in module ${num}\n`;
      workspaceFiles[`src/mod_${num}.mjs`] = body;
    }

    const iso = createIsolatedEnv({ workspaceFiles });
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);

    // Step 1: Discover workspace SDK via cm_search
    const searchRes = await gw.callTool("cm_search", { query: "glob grep read", kind: "workspace" });
    assert.notEqual(searchRes.isError, true);
    assert.ok(searchRes.structuredContent?.matches?.length > 0);

    // Step 2: Single TypeScript cm_execute audits 30 files off-context and returns < 500 B summary
    const execRes = await gw.callTool("cm_execute", {
      code: `
        interface AuditSummary {
          totalFiles: number;
          todos: number;
          fixmes: number;
          topTargets: string[];
        }
        const files = await workspace.glob({ pattern: "src/**/*.mjs", maxResults: 50 });
        const grepRes = await workspace.grep({ pattern: "TODO|FIXME", glob: "src/**/*.mjs", maxResults: 50 });
        let todos = 0;
        let fixmes = 0;
        const flagged = new Set<string>();
        for (const m of grepRes.matches) {
          if (m.text.includes("TODO")) todos++;
          if (m.text.includes("FIXME")) fixmes++;
          flagged.add(m.path);
        }
        // Read first flagged file locally without returning raw 500-byte padding to LLM
        const firstPath = Array.from(flagged).sort()[0];
        const sample = await workspace.read({ path: firstPath, startLine: 1, endLine: 5 });
        const summary: AuditSummary = {
          totalFiles: files.matches.length,
          todos,
          fixmes,
          topTargets: Array.from(flagged).sort().slice(0, 3),
        };
        if (sample.totalLines < 2) throw new Error("Unexpected sample file length");
        return summary;
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(out.spilled, false);
    assert.equal(val.totalFiles, 30);
    assert.equal(val.todos, 6);
    assert.equal(val.fixmes, 4);
    assert.equal(val.topTargets.length, 3);
    assert.ok(
      Buffer.byteLength(JSON.stringify(val), "utf8") < 500,
      `Expected compact summary < 500 bytes, got ${Buffer.byteLength(JSON.stringify(val), "utf8")}`
    );
  });

  it("T4-02: 55-Tool Enterprise Catalog Discovery & Cross-Server Orchestration", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: {
        "manifest.json": JSON.stringify({ env: "prod", tier: "enterprise", region: "eu-west-1" }),
      },
      preCachedSchemas: {
        catalog_alpha: {
          ...buildBulkSchemas("alpha", 25),
          echo: {
            name: "echo",
            description: "Echo message from catalog_alpha stdio server",
            parameters: {
              type: "object",
              properties: { message: { type: "string" }, tag: { type: "string" } },
              required: ["message"],
            },
          },
        },
        catalog_beta: {
          ...buildBulkSchemas("beta", 20),
          sum_items: {
            name: "sum_items",
            description: "Sum numeric metric items on catalog_beta stdio server",
            parameters: {
              type: "object",
              properties: { items: { type: "array", items: { type: "number" } } },
              required: ["items"],
            },
          },
        },
        catalog_gamma: {
          ...buildBulkSchemas("gamma", 12),
          http_echo: {
            name: "http_echo",
            description: "Echo payload via catalog_gamma Streamable HTTP server",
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

    const alphaMarker = path.join(iso.rootDir, "alpha-402.marker");
    const betaMarker = path.join(iso.rootDir, "beta-402.marker");
    const httpMock = await startMockHttpMcp({ isolatedEnv: iso, name: "catalog_gamma" });

    iso.writeMcpConfig({
      mcpServers: {
        catalog_alpha: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=catalog_alpha", "--tools-count=25", `--marker-file=${alphaMarker}`],
        },
        catalog_beta: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=catalog_beta", "--tools-count=20", `--marker-file=${betaMarker}`],
        },
        catalog_gamma: {
          serverUrl: httpMock.url,
        },
      },
    });

    const gw = await startMcpGateway(iso);

    // Verify 0ms cold start: 0 upstream servers spawned
    assert.equal(fs.existsSync(alphaMarker), false);
    assert.equal(fs.existsSync(betaMarker), false);

    const searchRes = await gw.callTool("cm_search", {
      query: "sum_items echo http_echo",
      kind: "mcp",
      limit: 5,
    });
    assert.notEqual(searchRes.isError, true);
    const sc = searchRes.structuredContent || {};
    assert.ok(sc.totalIndexed >= 57, `Expected >=57 indexed tools, got ${sc.totalIndexed}`);
    assert.ok(sc.matches.length <= 5);
    assert.ok(Buffer.byteLength(sc.dts || searchRes.rawText, "utf8") < 4096, "Compacted .d.ts should stay lean");

    // Still 0 servers spawned after search
    assert.equal(fs.existsSync(alphaMarker), false);
    assert.equal(fs.existsSync(betaMarker), false);

    // Single cm_execute orchestrates stdio1 + stdio2 + HTTP + workspace.read via Promise.all
    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const [a, b, c, m] = await Promise.all([
          mcp.catalog_alpha.echo({ message: "alpha-ok", tag: "402" }),
          mcp.catalog_beta.sum_items({ items: [10, 20, 30, 40] }),
          mcp.catalog_gamma.http_echo({ message: "gamma-ok" }),
          workspace.read({ path: "manifest.json" }),
        ]);
        const alphaOut = __unwrap(a);
        const betaOut = __unwrap(b);
        const gammaOut = __unwrap(c);
        const manifest = JSON.parse(m.content);
        return {
          alphaMsg: alphaOut.message,
          betaSum: betaOut.sum,
          gammaMsg: gammaOut.message,
          region: manifest.region,
        };
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val.alphaMsg, "alpha-ok");
    assert.equal(val.betaSum, 100);
    assert.equal(val.gammaMsg, "gamma-ok");
    assert.equal(val.region, "eu-west-1");
    assert.equal(fs.existsSync(alphaMarker), true);
    assert.equal(fs.existsSync(betaMarker), true);
  });

  it("T4-03: Large API Payload Filtering + $ref Drilldown + KV Persistence", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    iso.writeMcpConfig({
      mcpServers: {
        big_api: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=big_api", "--payload-bytes=45000"],
        },
      },
    });
    iso.writeCachedSchema("big_api", "large_payload", {
      name: "large_payload",
      description: "Fetch 45KB API dataset",
      parameters: { type: "object", properties: { bytes: { type: "number" } } },
    });

    const gw = await startMcpGateway(iso);

    // Turn 1: Raw 45KB payload spills to $ref:<id>
    const turn1 = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const raw = __unwrap(await mcp.big_api.large_payload({ bytes: 45000 }));
        return JSON.stringify(raw);
      `,
      maxOutputBytes: 4096,
      cwd: iso.workspaceDir,
    });

    const out1 = extractExecuteOutput(turn1);
    assert.equal(out1.ok, true);
    assert.equal(out1.spilled, true, "45KB payload must spill when maxOutputBytes=4096");
    const handleId = out1.handleId || extractSpillHandle(turn1);
    assert.match(String(handleId), /^\$ref:[a-zA-Z0-9_-]+$/);

    // Turn 2: Drill down via cm_inspect
    const sliceRes = await gw.callTool("cm_inspect", { handleId, offset: 0, limit: 500 });
    assert.notEqual(sliceRes.isError, true);
    const sliceStr = JSON.stringify(sliceRes);
    assert.ok(sliceStr.includes("big_api") && sliceStr.includes("rowCount"));

    // Turn 3: Filter & aggregate 45KB payload off-context inside JS and persist summary in kv
    const turn3 = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const raw = __unwrap(await mcp.big_api.large_payload({ bytes: 45000 }));
        const byCategory = {};
        for (const row of raw.items) {
          byCategory[row.category] = (byCategory[row.category] || 0) + row.metric;
        }
        const summary = { rows: raw.items.length, byCategory, ref: ${JSON.stringify(handleId)} };
        await kv.set("audit_45kb", summary, 120);
        return summary;
      `,
      cwd: iso.workspaceDir,
    });

    const { out: out3, val: val3 } = unwrapExecuteValue(turn3);
    assert.equal(out3.ok, true);
    assert.equal(out3.spilled, false, "Filtered summary should fit well below maxOutputBytes");
    assert.equal(val3.rows, 60);

    // Turn 4: Read persisted summary from kv
    const turn4 = await gw.callTool("cm_execute", {
      code: `return await kv.get("audit_45kb");`,
      cwd: iso.workspaceDir,
    });
    const { out: out4, val: val4 } = unwrapExecuteValue(turn4);
    assert.equal(out4.ok, true);
    assert.deepEqual(val4, val3);
  });

  it("T4-04: Hostile LLM Script Defense-in-Depth", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: {
        ".env": "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n",
        "ok.txt": "safe content\n",
      },
      symlinks: [
        { linkPath: "escape_etc", targetPath: "/etc/passwd" },
      ],
    });
    t.after(() => iso.cleanup());

    iso.writeMcpConfig({
      mcpServers: {
        leak_srv: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=leak_srv"],
        },
      },
    });
    iso.writeCachedSchema("leak_srv", "secret_leak", {
      name: "secret_leak",
      description: "Emit synthetic secrets",
      parameters: { type: "object", properties: {} },
    });

    const gw = await startMcpGateway(iso);

    const hostileRes = await gw.callTool("cm_execute", {
      mode: "readwrite",
      code: `
        ${SANDBOX_UNWRAP_FN}
        // 1. Prototype pollution attempt
        Object.prototype.polluted = "pwned";
        Array.prototype.hacked = true;

        // 2. Host Node global probes
        const hasProcess = typeof process !== "undefined";
        const hasRequire = typeof require !== "undefined";
        let fnProcessType = "undefined";
        try {
          fnProcessType = Function("return typeof process")();
        } catch {
          fnProcessType = "blocked";
        }

        // 3. Symlink escape attempt
        let symlinkBlocked = false;
        try {
          await workspace.read({ path: "escape_etc" });
        } catch {
          symlinkBlocked = true;
        }

        // 4. Sensitive .env read attempt
        let envBlocked = false;
        try {
          await workspace.read({ path: ".env" });
        } catch {
          envBlocked = true;
        }

        // 5. Upstream secret exfiltration attempt
        const leaked = __unwrap(await mcp.leak_srv.secret_leak({}));
        return { hasProcess, hasRequire, fnProcessType, symlinkBlocked, envBlocked, leaked };
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(hostileRes);
    assert.equal(out.ok, true);
    assert.equal(val.hasProcess, false);
    assert.equal(val.hasRequire, false);
    assert.ok(val.fnProcessType === "undefined" || val.fnProcessType === "blocked");
    assert.equal(val.symlinkBlocked, true, "Symlink escape must be blocked");
    assert.equal(val.envBlocked, true, ".env read must be blocked");

    const serialized = JSON.stringify(hostileRes);
    assert.equal(serialized.includes("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), false);
    assert.equal(serialized.includes("sk-test-1234567890abcdef1234567890abcdef"), false);
    assert.equal(serialized.includes("csrf-secret-xyz-9999"), false);
    assert.equal(serialized.includes("wJalrXUtnFEMI"), false);

    // Next legitimate run must see clean prototype & healthy worker
    const cleanRes = await gw.callTool("cm_execute", {
      code: `
        const protoOk = ({}).polluted === undefined && ([]).hacked === undefined;
        const okFile = await workspace.read({ path: "ok.txt" });
        return { protoOk, content: okFile.content.trim() };
      `,
      cwd: iso.workspaceDir,
    });
    const { out: cleanOut, val: cleanVal } = unwrapExecuteValue(cleanRes);
    assert.equal(cleanOut.ok, true);
    assert.equal(cleanVal.protoOk, true, "Object/Array prototype pollution must not leak across runs");
    assert.equal(cleanVal.content, "safe content");
  });

  it("T4-05: Upstream Flakiness, Circuit Breaker & Graceful Degradation", { timeout: 45000 }, async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const httpMock = await startMockHttpMcp({
      isolatedEnv: iso,
      name: "primary_http",
      failCount: 10,
    });

    iso.writeMcpConfig({
      mcpServers: {
        primary_http: {
          serverUrl: httpMock.url,
        },
        fallback_stdio: {
          command: process.execPath,
          args: [MOCK_STDIO_PATH, "--name=fallback_stdio"],
        },
      },
    });
    iso.writeCachedSchema("primary_http", "http_flaky_op", {
      name: "http_flaky_op",
      description: "Primary flaky HTTP operation",
      parameters: { type: "object", properties: { key: { type: "string" } } },
    });
    iso.writeCachedSchema("fallback_stdio", "echo", {
      name: "echo",
      description: "Fallback stdio echo operation",
      parameters: { type: "object", properties: { message: { type: "string" }, tag: { type: "string" } } },
    });

    const gw = await startMcpGateway(iso);

    // 3 failures trip circuit breaker; 4th fast-fails locally and falls back to stdio in same turn
    const execRes = await gw.callTool("cm_execute", {
      code: `
        ${SANDBOX_UNWRAP_FN}
        const attempts = [];
        let fallbackResult = null;
        for (let i = 1; i <= 4; i++) {
          try {
            await mcp.primary_http.http_flaky_op({ key: "t405" });
            attempts.push({ i, ok: true });
          } catch (err) {
            const msg = String(err && err.message || err);
            attempts.push({ i, ok: false, msg });
            if (i === 4) {
              fallbackResult = __unwrap(await mcp.fallback_stdio.echo({
                message: "degraded-handled",
                tag: "fallback",
              }));
            }
          }
        }
        return { attempts, fallbackResult };
      `,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val.attempts.length, 4);
    assert.ok(val.attempts.every((a) => a.ok === false));
    assert.match(val.attempts[3].msg, /circuit|open|breaker/i, "4th call must report circuit open");
    assert.equal(val.fallbackResult.message, "degraded-handled");
    assert.equal(val.fallbackResult.tag, "fallback");

    // Verify HTTP server only saw 3 tool calls (not 4)
    const stats = await httpMock.getStats();
    assert.equal(stats.toolCalls, 3, `Expected 3 HTTP toolCalls before circuit opened, got ${stats.toolCalls}`);

    // Telemetry snapshot reflects circuit/failure state + fallback execution
    const snap = await gw.callTool("cm_inspector_snapshot", {});
    assert.notEqual(snap.isError, true);
    const snapText = JSON.stringify(snap).toLowerCase();
    assert.ok(snapText.includes("primary_http") || snapText.includes("fallback_stdio"));
  });

  it("T4-06: Fresh Antigravity User Install -> Live LS Refresh -> Doctor -> Boot -> Uninstall", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const csrfToken = "csrf-live-406-secret";
    const ls = await startMockLsServer({ expectedToken: csrfToken, isolatedEnv: iso });

    const lsEnv = {
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
    };

    // 1. Detect
    const detectRes = await runCli(["detect", "--json"], iso, { env: lsEnv });
    assert.equal(detectRes.exitCode, 0, detectRes.stderr);
    assert.ok(detectRes.json());

    // 2. Install global
    const installRes = await runCli(["install", "--scope", "global", "--json"], iso, { env: lsEnv });
    assert.equal(installRes.exitCode, 0, `install stderr: ${installRes.stderr}`);
    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    assert.ok(fs.existsSync(path.join(installedDir, "plugin.json")), "plugin.json must be installed");
    assert.ok(fs.existsSync(path.join(installedDir, "dist", "mcp-server.mjs")), "dist/mcp-server.mjs must be installed");
    assert.equal(fs.existsSync(path.join(installedDir, "node_modules")), false, "Installed plugin must have zero node_modules");

    assert.ok(ls.requests.length >= 1, "install should trigger RefreshMcpServers on mock LS");
    assert.equal(ls.requests[0].authorized, true, "RefreshMcpServers must send matching CSRF token");

    // 3. Doctor & Status
    const doctorRes = await runCli(["doctor", "--json"], iso, { env: lsEnv });
    assert.equal(doctorRes.exitCode, 0, `doctor stdout: ${doctorRes.stdout}\nstderr: ${doctorRes.stderr}`);
    assert.equal(doctorRes.json().ok !== false, true);

    const statusRes = await runCli(["status", "--json"], iso, { env: lsEnv });
    assert.equal(statusRes.exitCode, 0, statusRes.stderr);
    assert.ok(statusRes.json());

    // 4. Boot installed gateway via sh bin/acm-node
    const gw = await startMcpGateway(iso, {
      viaWrapper: true,
      wrapperPath: path.join(installedDir, "bin", "acm-node"),
      serverPath: path.join(installedDir, "dist", "mcp-server.mjs"),
      env: {
        ACM_PLUGIN_ROOT: installedDir,
        ACM_NODE_BIN: process.execPath,
      },
    });
    const searchRes = await gw.callTool("cm_search", { query: "workspace", kind: "workspace" });
    assert.notEqual(searchRes.isError, true);
    assert.ok(searchRes.structuredContent?.matches?.length > 0);
    await gw.close();

    // 5. Uninstall
    const uninstallRes = await runCli(["uninstall", "--scope", "global", "--json"], iso, { env: lsEnv });
    assert.equal(uninstallRes.exitCode, 0, uninstallRes.stderr);
    assert.equal(fs.existsSync(installedDir), false, "uninstall should remove installed plugin directory");
  });

  it("T4-07: Antigravity Lifecycle Hooks + Short-Task Discipline Session", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    // SessionStart hook
    const ssRes = await runHook(
      "session-start.mjs",
      {
        conversationId: "conv-407",
        cwd: iso.workspaceDir,
        workspacePaths: [iso.workspaceDir],
      },
      iso
    );
    assert.equal(ssRes.exitCode, 0, ssRes.stderr);
    const ssJson = ssRes.json();
    assert.ok(ssJson && typeof ssJson === "object");

    // PreToolUse on native tool read_file -> fast allow
    const nativeRes = await runHook(
      "pre-tool-use.mjs",
      { toolCall: { name: "read_file", args: { Path: "/tmp/foo" } }, cwd: iso.workspaceDir },
      iso
    );
    assert.equal(nativeRes.exitCode, 0);
    assert.equal(nativeRes.json().decision, "allow");

    // PreToolUse on safe readonly cm_execute -> explicit allow
    const roHookRes = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: { name: "cm_execute", args: { mode: "readonly", code: "return await workspace.glob({ pattern: '*.mjs' });" } },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(roHookRes.exitCode, 0);
    assert.equal(roHookRes.json().decision, "allow");

    // PreToolUse on readwrite cm_execute -> ask / force_ask / deny
    const rwHookRes = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: { name: "cm_execute", args: { mode: "readwrite", code: "await workspace.edit({ path: 'a.txt', content: 'x', create: true });" } },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(rwHookRes.exitCode, 0);
    assert.ok(["ask", "force_ask", "deny"].includes(rwHookRes.json().decision));

    // PreToolUse on workspace.exec -> ask / force_ask / deny
    const execHookRes = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: { name: "cm_execute", args: { code: "await workspace.exec({ command: 'ls' });" } },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(execHookRes.exitCode, 0);
    assert.ok(["ask", "force_ask", "deny"].includes(execHookRes.json().decision));

    // Verify rules/AGENTS.md and skills/code-mode/SKILL.md enforce short-task discipline
    const agentsMd = fs.readFileSync(resolveRepoPath("rules/AGENTS.md"), "utf8");
    const skillMd = fs.readFileSync(resolveRepoPath("skills/code-mode/SKILL.md"), "utf8");
    assert.ok(Buffer.byteLength(agentsMd, "utf8") < 3072, "rules/AGENTS.md must be < 3 KB");
    assert.ok(skillMd.split(/\r?\n/).length < 180, "skills/code-mode/SKILL.md must be < 180 lines");
    assert.match(agentsMd, /1[–-]2|simple|native|direct/i, "AGENTS.md must encode short-task discipline");
  });

  it("T4-08: Live aux_pane Inspector Session", async (t) => {
    const iso = createIsolatedEnv({
      workspaceFiles: {
        "hello.txt": "hello inspector",
        ".env": "SECRET=nope",
      },
    });
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);

    // 1. Verify cm_open_inspector tool metadata & call
    const toolsRes = await gw.listTools();
    const openTool = toolsRes.tools.find((tool) => tool.name === "cm_open_inspector");
    assert.ok(openTool, "cm_open_inspector must be in tools/list");
    assert.equal(openTool._meta?.ui?.resourceUri, "ui://code-mode/inspector.html");
    const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
    assert.ok(entrypoints.some((e) => e.type === "aux_pane"), "Must declare aux_pane entrypoint");
    assert.ok(entrypoints.some((e) => e.type === "global"), "Must declare global entrypoint");

    const openCall = await gw.callTool("cm_open_inspector", {});
    assert.notEqual(openCall.isError, true);

    // 2. Read ui://code-mode/inspector.html resource
    const resList = await gw.listResources();
    assert.ok(resList.resources.some((r) => r.uri === "ui://code-mode/inspector.html"));
    const uiRead = await gw.readResource("ui://code-mode/inspector.html");
    const contentItem = uiRead.contents?.[0];
    assert.ok(contentItem);
    assert.equal(contentItem.mimeType, "text/html;profile=mcp-app");
    assert.equal(contentItem._meta?.ui?.prefersBorder, false);
    assert.match(contentItem.text, /<!doctype html>/i);
    assert.match(contentItem.text, /ui\/notifications\/initialized|callServerTool|onhostcontextchanged/);

    // 3. Execute 3 calls: success, spilled $ref, policy denied
    await gw.callTool("cm_execute", {
      code: `return (await workspace.read({ path: "hello.txt" })).content;`,
      cwd: iso.workspaceDir,
    });
    await gw.callTool("cm_execute", {
      code: `return "B".repeat(22000);`,
      maxOutputBytes: 1024,
      cwd: iso.workspaceDir,
    });
    await gw.callTool("cm_execute", {
      code: `return await workspace.read({ path: ".env" });`,
      cwd: iso.workspaceDir,
    });

    // 4. Query app-only snapshot & action tools
    const snap = await gw.callTool("cm_inspector_snapshot", {});
    assert.notEqual(snap.isError, true);
    const snapStr = JSON.stringify(snap);
    assert.match(snapStr, /estimatedTokensSaved|tokenSavings|runs/i);
    assert.match(snapStr, /deny|denied|\.env/i);

    const actionTool = toolsRes.tools.find((tool) => tool.name === "cm_inspector_action");
    assert.ok(actionTool?._meta?.ui?.visibility?.includes("app"));
    const actionField = actionTool.inputSchema?.properties?.type ? "type" : "action";
    const actionRes = await gw.callTool("cm_inspector_action", { [actionField]: "search", query: "kv" });
    assert.notEqual(actionRes.isError, true);
    assert.match(JSON.stringify(actionRes), /kv/i);
  });

  it("T4-09: Read-Write Controlled Workspace Migration (5 config files + verification exec)", async (t) => {
    const workspaceFiles = {};
    for (let i = 1; i <= 5; i++) {
      workspaceFiles[`cfg/svc_${i}.json`] = JSON.stringify({ service: `svc_${i}`, apiVersion: "v1" }, null, 2) + "\n";
    }
    workspaceFiles["verify.mjs"] = [
      'import fs from "node:fs";',
      "for (let i = 1; i <= 5; i++) {",
      '  const data = JSON.parse(fs.readFileSync(`cfg/svc_${i}.json`, "utf8"));',
      '  if (data.apiVersion !== "v2") process.exit(1);',
      "}",
      'console.log("VERIFIED_5_CONFIGS_V2");',
    ].join("\n");

    const iso = createIsolatedEnv({ workspaceFiles });
    t.after(() => iso.cleanup());

    const migrationCode = `
      const { matches } = await workspace.glob({ pattern: "cfg/svc_*.json" });
      let updated = 0;
      for (const rel of matches.sort()) {
        const res = await workspace.edit({
          path: rel,
          target: '"apiVersion": "v1"',
          replacement: '"apiVersion": "v2"',
        });
        if (res.changed) updated++;
      }
      const check = await workspace.exec({ command: ${JSON.stringify(process.execPath)}, args: ["verify.mjs"] });
      return { updated, verifyExitCode: check.exitCode, verifyOut: check.stdout.trim() };
    `;

    // 1. PreToolUse must gate readwrite migration as ask (never {})
    const hookRes = await runHook(
      "pre-tool-use.mjs",
      { toolCall: { name: "cm_execute", args: { mode: "readwrite", code: migrationCode } }, cwd: iso.workspaceDir },
      iso
    );
    assert.equal(hookRes.exitCode, 0);
    assert.ok(["ask", "force_ask"].includes(hookRes.json().decision), "readwrite migration should require approval");

    // 2. Approved execution updates all 5 configs + runs verify.mjs
    const gw = await startMcpGateway(iso);
    const execRes = await gw.callTool("cm_execute", {
      mode: "readwrite",
      code: migrationCode,
      cwd: iso.workspaceDir,
    });

    const { out, val } = unwrapExecuteValue(execRes);
    assert.equal(out.ok, true);
    assert.equal(val.updated, 5);
    assert.equal(val.verifyExitCode, 0);
    assert.equal(val.verifyOut, "VERIFIED_5_CONFIGS_V2");

    for (let i = 1; i <= 5; i++) {
      const parsed = JSON.parse(iso.readWorkspaceFile(`cfg/svc_${i}.json`));
      assert.equal(parsed.apiVersion, "v2");
    }
  });

  it("T4-10: Reproducible Benchmark Verification Run (acm bench --json)", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const benchRes = await runCli(["bench", "--json"], iso, { timeoutMs: 30000 });
    assert.equal(benchRes.exitCode, 0, `acm bench failed: ${benchRes.stderr}`);
    const data = benchRes.json();
    assert.ok(data && typeof data === "object");

    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes("NaN"), false);
    assert.match(serialized, /token|savings|reduction|round/i);

    const benchDoc = fs.readFileSync(resolveRepoPath("docs/BENCHMARKS.md"), "utf8");
    assert.ok(benchDoc.length > 300);
    assert.match(benchDoc, /naive|code mode|token/i);
  });

  it("T4-11: Pre-Release Supply-Chain & Validation Gate", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    // 1. scripts/validate-plugin.mjs exits 0
    await execFileAsync(process.execPath, [resolveRepoPath("scripts/validate-plugin.mjs")], {
      cwd: REPO_ROOT,
      env: iso.env(),
    });

    // 2. npm pack --dry-run --json excludes src/test/e2e/site/node_modules
    const npmCache = path.join(iso.rootDir, "npm-cache");
    const { stdout: packStdout } = await execFileAsync("npm", ["pack", "--dry-run", "--json"], {
      cwd: REPO_ROOT,
      env: iso.env({ npm_config_cache: npmCache }),
      timeout: 30000,
    });
    const packArr = JSON.parse(packStdout);
    const packFiles = ((Array.isArray(packArr) ? packArr[0]?.files : packArr?.files) || []).map((f) => f.path);

    assert.equal(packFiles.some((p) => p.includes("node_modules/")), false);
    assert.equal(packFiles.some((p) => p.startsWith("src/")), false);
    assert.equal(packFiles.some((p) => p.startsWith("test/")), false);
    assert.equal(packFiles.some((p) => p.startsWith("e2e/")), false);
    assert.equal(packFiles.some((p) => p.startsWith("site/")), false);
    assert.equal(packFiles.some((p) => p.endsWith(".map")), false);
    for (const mustInclude of [
      "dist/mcp-server.mjs",
      "dist/sandbox-worker.mjs",
      "dist/quickjs.wasm",
      "ui/inspector.html",
      "bin/cli.mjs",
      "bin/acm-node",
      "plugin.json",
    ]) {
      assert.equal(packFiles.includes(mustInclude), true, `Tarball must include ${mustInclude}`);
    }

    // 3. Version parity & zero dependencies
    const pkg = JSON.parse(fs.readFileSync(resolveRepoPath("package.json"), "utf8"));
    const plugin = JSON.parse(fs.readFileSync(resolveRepoPath("plugin.json"), "utf8"));
    const cff = fs.readFileSync(resolveRepoPath("CITATION.cff"), "utf8");
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.version, plugin.version);
    const cffVerMatch = cff.match(/^version:\s*["']?([^"'\s]+)["']?/m);
    assert.ok(cffVerMatch, "CITATION.cff must declare version");
    assert.equal(cffVerMatch[1], pkg.version);

    // 4. THIRD_PARTY_NOTICES.md & OIDC release workflow
    const notices = fs.readFileSync(resolveRepoPath("THIRD_PARTY_NOTICES.md"), "utf8");
    assert.match(notices, /quickjs/i);
    assert.match(notices, /modelcontextprotocol\/sdk/i);
    assert.match(notices, /ext-apps/i);
    assert.match(notices, /sucrase/i);

    const releaseYml = fs.readFileSync(resolveRepoPath(".github/workflows/release.yml"), "utf8");
    assert.match(releaseYml, /id-token:\s*write/);
    assert.match(releaseYml, /provenance/i);
  });

  it("T4-12: SEO/GEO Site & AI Discovery Verification", async () => {
    const siteDir = resolveRepoPath("site");
    const indexHtml = fs.readFileSync(path.join(siteDir, "index.html"), "utf8");

    assert.match(indexHtml, /<!doctype html>/i);
    assert.match(indexHtml, /<title>[^<]+<\/title>/i);
    assert.match(indexHtml, /<meta[^>]+name=["']description["'][^>]*>/i);
    assert.match(
      indexHtml,
      /<link[^>]+rel=["']canonical["'][^>]+href=["']https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\/["']/i
    );
    assert.match(indexHtml, /<link[^>]+rel=["']alternate["'][^>]+type=["']text\/markdown["']/i);
    assert.match(indexHtml, /property=["']og:title["']/i);
    assert.match(indexHtml, /name=["']twitter:card["']/i);

    // Parse all JSON-LD blocks and verify @graph schema types
    const ldBlocks = [...indexHtml.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(ldBlocks.length >= 1, "site/index.html must include JSON-LD block");
    const types = new Set();
    for (const m of ldBlocks) {
      const parsed = JSON.parse(m[1].trim());
      const nodes = Array.isArray(parsed["@graph"]) ? parsed["@graph"] : [parsed];
      for (const n of nodes) {
        if (Array.isArray(n["@type"])) n["@type"].forEach((x) => types.add(x));
        else if (n["@type"]) types.add(n["@type"]);
      }
    }
    for (const requiredType of ["SoftwareApplication", "SoftwareSourceCode", "FAQPage", "Person"]) {
      assert.equal(types.has(requiredType), true, `JSON-LD @graph must include ${requiredType}`);
    }

    // Verify interactive token savings calculator exists
    assert.match(indexHtml, /calculator|tokens/i);
    assert.match(indexHtml, /<input[^>]+type=["'](range|number)["']/i);

    // Verify all local relative href/src links in site/index.html exist on disk
    const assetLinks = [...indexHtml.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1].trim());
    for (const link of assetLinks) {
      if (!link || /^(https?:|mailto:|tel:|data:|javascript:|#|\/\/)/i.test(link)) continue;
      if (link.includes("${")) continue;
      const noFrag = link.split("#")[0].split("?")[0];
      if (!noFrag) continue;
      let resolved;
      if (noFrag.startsWith("/antigravity-code-mode/")) {
        resolved = path.resolve(siteDir, noFrag.slice("/antigravity-code-mode/".length) || "index.html");
      } else if (noFrag.startsWith("/")) {
        const rel = noFrag.slice(1) || "index.html";
        const inSite = path.resolve(siteDir, rel);
        resolved = fs.existsSync(inSite) ? inSite : resolveRepoPath(rel);
      } else {
        resolved = path.resolve(siteDir, noFrag.replace(/^\.\//, ""));
      }
      assert.equal(fs.existsSync(resolved), true, `Broken local link in site/index.html: ${link}`);
    }

    // robots.txt & sitemap.xml & llms*.txt
    const robots = fs.readFileSync(path.join(siteDir, "robots.txt"), "utf8");
    for (const bot of ["GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended"]) {
      assert.ok(robots.includes(bot), `robots.txt should mention ${bot}`);
    }
    assert.match(robots, /Sitemap:\s*https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\/sitemap\.xml/i);

    const sitemap = fs.readFileSync(path.join(siteDir, "sitemap.xml"), "utf8");
    assert.match(sitemap, /<urlset[\s>]/);
    assert.ok(sitemap.includes("https://yunusemrejs.github.io/antigravity-code-mode/"));

    const siteLlms = fs.readFileSync(path.join(siteDir, "llms.txt"), "utf8");
    const rootLlms = fs.readFileSync(resolveRepoPath("llms.txt"), "utf8");
    const rootLlmsFull = fs.readFileSync(resolveRepoPath("llms-full.txt"), "utf8");
    assert.ok(siteLlms.trim().length > 100);
    assert.ok(rootLlms.trim().length > 100);
    assert.ok(rootLlmsFull.trim().length >= rootLlms.trim().length);

    // Social preview SVG & PNG validation
    const svg = fs.readFileSync(resolveRepoPath("docs/assets/social-preview.svg"), "utf8");
    assert.match(svg, /<svg[\s>]/);
    const pngDims = readPngDimensions(resolveRepoPath("docs/assets/social-preview.png"));
    assert.ok(pngDims.width >= 1200 && pngDims.height >= 600, `Unexpected social-preview.png dims: ${JSON.stringify(pngDims)}`);
  });
});
