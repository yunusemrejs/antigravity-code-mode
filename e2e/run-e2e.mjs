#!/usr/bin/env node
/**
 * Opaque-box E2E test runner for antigravity-code-mode (acm).
 * Uses ONLY Node.js >=20 built-ins. Never imports from src/ or node_modules/.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  McpStdioClient,
  REPO_ROOT,
  REQUIRED_ARTIFACTS,
  checkRequiredArtifacts,
  createIsolatedEnv,
  resolveRepoPath,
  startMockHttpMcp,
  startMockLsServer,
} from "./lib/harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TIER_FILES = {
  1: ["e2e/tests/tier1-core-gateway.test.mjs", "e2e/tests/tier1-plugin-site.test.mjs"],
  2: ["e2e/tests/tier2-core-gateway.test.mjs", "e2e/tests/tier2-plugin-site.test.mjs"],
  3: ["e2e/tests/tier3-combinations.test.mjs"],
  4: ["e2e/tests/tier4-scenarios.test.mjs"],
};

function printHelp() {
  const help = `Usage: node e2e/run-e2e.mjs [options]

Options:
  --tier <1|2|3|4|all>   Run opaque-box E2E test tier(s) (default: all)
  --self-check           Verify E2E harness, mock MCP servers, and syntax (no dist/ required)
  --filter <pattern>     Pass --test-name-pattern=<pattern> to node --test
  --json                 Emit single machine-readable JSON summary to stdout
  --help, -h             Show this help message

Exit codes:
  0  All selected tests or self-checks passed
  1  One or more test assertions or self-checks failed
  2  Invalid CLI arguments or required built artifacts are missing
`;
  process.stdout.write(help);
}

function parseCliArgs(argv) {
  const opts = {
    tier: null,
    selfCheck: false,
    json: false,
    filter: null,
    help: false,
    error: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (arg === "--self-check") {
      opts.selfCheck = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--tier" || arg.startsWith("--tier=")) {
      let val;
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && argv[i + 1] !== "-h") {
        val = argv[++i];
      }
      if (!val || !["1", "2", "3", "4", "all"].includes(val)) {
        if (!opts.error) {
          opts.error = `Invalid --tier value "${val ?? ""}". Expected one of: 1, 2, 3, 4, all.`;
        }
        continue;
      }
      opts.tier = val;
      continue;
    }
    if (arg === "--filter" || arg.startsWith("--filter=")) {
      let val;
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && argv[i + 1] !== "-h") {
        val = argv[++i];
      }
      if (!val) {
        if (!opts.error) {
          opts.error = "Missing value for --filter.";
        }
        continue;
      }
      opts.filter = val;
      continue;
    }
    if (!opts.error) {
      opts.error = `Unknown argument: ${arg}`;
    }
  }

  if (!opts.selfCheck && opts.tier === null) {
    opts.tier = "all";
  }
  return opts;
}

function findMjsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      results.push(full);
    }
  }
  return results.sort();
}

async function runSelfCheck(opts) {
  const startedAt = Date.now();
  const checks = [];

  async function runCheck(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      checks.push({ name, ok: true, durationMs: Date.now() - t0, detail: detail ?? null });
    } catch (err) {
      checks.push({
        name,
        ok: false,
        durationMs: Date.now() - t0,
        error: err?.message || String(err),
      });
    }
  }

  await runCheck("node_version_gte_20", async () => {
    const major = Number.parseInt(process.versions.node.split(".")[0], 10);
    assert.ok(major >= 20, `Node >=20 required, found ${process.versions.node}`);
    return { nodeVersion: process.versions.node };
  });

  await runCheck("syntax_check_e2e_mjs", async () => {
    const e2eDir = path.resolve(__dirname);
    const files = findMjsFiles(e2eDir);
    assert.ok(files.length >= 4, `Expected >=4 .mjs files under e2e/, found ${files.length}`);
    for (const f of files) {
      execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
    }
    return { checkedCount: files.length, files: files.map((f) => path.relative(REPO_ROOT, f)) };
  });

  let tempRootToVerify = null;

  await runCheck("isolated_env_and_mocks", async () => {
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevDepth = process.env.ACM_DEPTH;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "leaked-host-csrf";
    process.env.ACM_DEPTH = "99";

    const iso = createIsolatedEnv({
      workspaceFiles: { "hello.txt": "world\n" },
      preCachedSchemas: {
        demo_srv: {
          demo_tool: {
            name: "demo_tool",
            description: "Demo cached schema",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        },
      },
    });
    tempRootToVerify = iso.rootDir;

    try {
      const childEnv = iso.env();
      assert.equal(childEnv.HOME, iso.homeDir);
      assert.equal(childEnv.ANTIGRAVITY_APP_DATA_DIR, iso.appDataDir);
      assert.equal(childEnv.ACM_DATA_DIR, iso.dataDir);
      assert.equal(childEnv.ACM_PLUGIN_DATA, iso.dataDir);
      assert.equal(childEnv.ACM_PLUGIN_ROOT, REPO_ROOT);
      assert.equal(childEnv.ANTIGRAVITY_CSRF_TOKEN, undefined, "Should strip leaked ANTIGRAVITY_CSRF_TOKEN");
      assert.equal(childEnv.ACM_DEPTH, undefined, "Should strip leaked ACM_DEPTH");
      assert.equal(iso.readWorkspaceFile("hello.txt"), "world\n");
      assert.ok(fs.existsSync(path.join(iso.mcpCacheDir, "demo_srv", "demo_tool.json")));

      // Exercise MockStdioMcp
      const markerFile = path.join(iso.rootDir, "stdio.marker");
      assert.equal(fs.existsSync(markerFile), false);

      const stdioClient = new McpStdioClient({
        command: process.execPath,
        args: [
          path.resolve(__dirname, "mocks/mock-stdio-mcp.mjs"),
          "--name=selfcheck-stdio",
          "--tools-count=5",
          `--marker-file=${markerFile}`,
        ],
        cwd: iso.workspaceDir,
        env: iso.env({ ACM_DEPTH: "1" }),
      });
      iso.registerCleanup(() => stdioClient.close());

      const initRes = await stdioClient.initialize();
      assert.equal(initRes.serverInfo?.name, "selfcheck-stdio");
      assert.ok(fs.existsSync(markerFile), "Marker file should be written when stdio mock starts");

      const listRes = await stdioClient.listTools();
      assert.ok(Array.isArray(listRes.tools) && listRes.tools.length >= 14);

      const pingRes = await stdioClient.callTool("ping", {});
      assert.equal(pingRes.structuredContent?.ok, true);

      const largeRes = await stdioClient.callTool("large_payload", { bytes: 36000 });
      assert.ok((largeRes.structuredContent?.actualBytes ?? 0) >= 36000);

      const envRes = await stdioClient.callTool("get_env_check", {});
      assert.equal(envRes.structuredContent?.acmDepth, "1");
      assert.equal(envRes.structuredContent?.hasBlockedHostSecret, false);

      await stdioClient.close();

      // Exercise MockHttpMcp
      const httpMock = await startMockHttpMcp({
        isolatedEnv: iso,
        name: "selfcheck-http",
        expectedAuth: "Bearer selfcheck-secret",
      });

      const unauthResp = await fetch(httpMock.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(unauthResp.status, 401);

      const authHeaders = {
        "content-type": "application/json",
        authorization: "Bearer selfcheck-secret",
      };

      const httpInit = await fetch(httpMock.url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "selfcheck", version: "1.0.0" } },
        }),
      });
      assert.equal(httpInit.status, 200);
      const httpInitJson = await httpInit.json();
      assert.equal(httpInitJson.result?.serverInfo?.name, "selfcheck-http");

      const httpList = await fetch(httpMock.url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(httpList.status, 200);
      const httpListJson = await httpList.json();
      assert.ok(httpListJson.result?.tools?.some((t) => t.name === "http_ping"));

      const httpCall = await fetch(httpMock.url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "http_ping", arguments: {} },
        }),
      });
      assert.equal(httpCall.status, 200);
      const httpCallJson = await httpCall.json();
      assert.equal(httpCallJson.result?.structuredContent?.ok, true);

      await httpMock.control({ failNextN: 1 });
      const faultResp = await fetch(httpMock.url, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
      });
      assert.equal(faultResp.status, 500);

      await httpMock.control({ reset: true });
      const stats = await httpMock.getStats();
      assert.ok(stats.unauthorizedCount >= 1);
      assert.ok(stats.toolCalls >= 1);
      await httpMock.stop();

      // Exercise MockLsServer
      const ls = await startMockLsServer({ expectedToken: "ls-csrf-secret", isolatedEnv: iso });
      const lsBad = await fetch(`${ls.url}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ serverName: "code-mode" }),
      });
      assert.equal(lsBad.status, 401);

      const lsGood = await fetch(`${ls.url}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-codeium-csrf-token": "ls-csrf-secret" },
        body: JSON.stringify({ serverName: "code-mode" }),
      });
      assert.equal(lsGood.status, 200);
      assert.equal(ls.requests.length, 2);
      assert.equal(ls.requests[1].authorized, true);
      await ls.close();

      return {
        stdioToolsCount: listRes.tools.length,
        httpPort: httpMock.port,
        lsPort: ls.port,
      };
    } finally {
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      if (prevDepth === undefined) delete process.env.ACM_DEPTH;
      else process.env.ACM_DEPTH = prevDepth;
      await iso.cleanup();
    }
  });

  await runCheck("isolated_env_cleanup_verified", async () => {
    assert.ok(tempRootToVerify, "Temp root should have been recorded");
    assert.equal(fs.existsSync(tempRootToVerify), false, `Temp root ${tempRootToVerify} was not cleaned up`);
    return { removed: true };
  });

  const buildReadiness = checkRequiredArtifacts(REQUIRED_ARTIFACTS);
  const allOk = checks.every((c) => c.ok);
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;

  const report = {
    ok: allOk,
    mode: "self-check",
    exitCode: allOk ? 0 : 1,
    durationMs: Date.now() - startedAt,
    checks,
    summary: { total: checks.length, passed, failed, skipped: 0 },
    buildReadiness: {
      readyForTiers: buildReadiness.ok,
      presentArtifacts: buildReadiness.present,
      missingArtifacts: buildReadiness.missing,
    },
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write("antigravity-code-mode E2E Self-Check\n");
    for (const c of checks) {
      const tag = c.ok ? "PASS" : "FAIL";
      process.stdout.write(`  [${tag}] ${c.name} (${c.durationMs}ms)${c.error ? ` — ${c.error}` : ""}\n`);
    }
    process.stdout.write(
      `\nBuild readiness (informational): ${buildReadiness.present.length}/${REQUIRED_ARTIFACTS.length} artifacts present` +
        (buildReadiness.missing.length > 0 ? ` (missing: ${buildReadiness.missing.join(", ")})` : "") +
        "\n"
    );
    process.stdout.write(
      `Self-check summary: ${passed}/${checks.length} passed, ${failed} failed (${report.durationMs}ms)\n`
    );
  }

  return report.exitCode;
}

function parseTapOutput(tapText) {
  const tests = [];
  let rawTests = 0;
  let rawPass = 0;
  let rawFail = 0;
  let rawSkipped = 0;

  const lines = tapText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mPass = line.match(/^(\s*)(ok|not ok) \d+ - (.+?)(?:\s+#\s+(SKIP|TODO).*)?$/);
    if (mPass) {
      const indent = mPass[1];
      const statusRaw = mPass[2];
      const name = mPass[3].trim();
      const directive = mPass[4] || null;
      // Inspect YAML block right below if present to exclude suites
      let isSuite = false;
      let durationMs = null;
      if (i + 1 < lines.length && lines[i + 1].trim() === "---") {
        for (let j = i + 2; j < lines.length; j++) {
          const yLine = lines[j].trim();
          if (yLine === "...") break;
          if (yLine.startsWith("type:") && yLine.includes("suite")) isSuite = true;
          const durMatch = yLine.match(/^duration_ms:\s*([0-9.]+)/);
          if (durMatch) durationMs = Number(durMatch[1]);
        }
      }
      const isEmptyFilteredFile =
        indent === "" && statusRaw === "ok" && /\.test\.mjs$/.test(name);
      if (!isSuite && !isEmptyFilteredFile) {
        tests.push({
          name,
          status: directive === "SKIP" ? "skipped" : statusRaw === "ok" ? "passed" : "failed",
          durationMs,
        });
      }
    }

    const mTests = line.match(/^# tests (\d+)/);
    if (mTests) rawTests = Number.parseInt(mTests[1], 10);
    const mPassCount = line.match(/^# pass (\d+)/);
    if (mPassCount) rawPass = Number.parseInt(mPassCount[1], 10);
    const mFailCount = line.match(/^# fail (\d+)/);
    if (mFailCount) rawFail = Number.parseInt(mFailCount[1], 10);
    const mSkipCount = line.match(/^# skipped (\d+)/);
    if (mSkipCount) rawSkipped = Number.parseInt(mSkipCount[1], 10);
  }

  const counts =
    tests.length === 0 && rawFail > 0
      ? { total: rawTests, passed: rawPass, failed: rawFail, skipped: rawSkipped }
      : {
          total: tests.length,
          passed: tests.filter((t) => t.status === "passed").length,
          failed: tests.filter((t) => t.status === "failed").length,
          skipped: tests.filter((t) => t.status === "skipped").length,
        };

  return { counts, tests };
}

function runNodeTestFile(absFiles, opts) {
  return new Promise((resolve) => {
    const args = ["--test"];
    if (opts.json) {
      args.push("--test-reporter=tap");
    } else {
      args.push("--test-reporter=spec");
    }
    if (opts.filter) {
      args.push(`--test-name-pattern=${opts.filter}`);
    }
    args.push(...absFiles);

    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ACM_REPO_ROOT: REPO_ROOT },
      stdio: opts.json ? ["ignore", "pipe", "pipe"] : "inherit",
    });

    const onSignal = (sig) => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    let stdout = "";
    let stderr = "";
    if (opts.json) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        stdout += d;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => {
        stderr += d;
      });
    }

    child.on("close", (code) => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function runTiers(opts) {
  const startedAt = Date.now();
  const artifactCheck = checkRequiredArtifacts(REQUIRED_ARTIFACTS);

  if (!artifactCheck.ok) {
    const payload = {
      ok: false,
      mode: "tier",
      tier: opts.tier,
      exitCode: 2,
      reason: "artifacts_not_built",
      durationMs: Date.now() - startedAt,
      missingArtifacts: artifactCheck.missing,
      presentArtifacts: artifactCheck.present,
      summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
      tiers: {},
      tests: [],
    };

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(
        `Missing required build/plugin artifacts (${artifactCheck.missing.length}):\n` +
          artifactCheck.missing.map((m) => `  - ${m}`).join("\n") +
          `\n\nTargets not built yet. Run 'npm run build' in ${REPO_ROOT} before running E2E tiers (or use '--self-check' to verify harness & mocks).\n`
      );
    }
    return 2;
  }

  const tierKeys = opts.tier === "all" ? ["1", "2", "3", "4"] : [opts.tier];
  const relFiles = [];
  const missingTestFiles = [];
  for (const k of tierKeys) {
    for (const rel of TIER_FILES[k]) {
      relFiles.push(rel);
      if (!fs.existsSync(resolveRepoPath(rel))) {
        missingTestFiles.push(rel);
      }
    }
  }

  if (missingTestFiles.length > 0) {
    const payload = {
      ok: false,
      mode: "tier",
      tier: opts.tier,
      exitCode: 2,
      reason: "missing_test_files",
      durationMs: Date.now() - startedAt,
      missingArtifacts: missingTestFiles,
      summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
      tiers: {},
      tests: [],
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(
        `Missing E2E test file(s):\n${missingTestFiles.map((f) => `  - ${f}`).join("\n")}\n`
      );
    }
    return 2;
  }

  const tiersReport = {};
  const allTests = [];
  const totals = { total: 0, passed: 0, failed: 0, skipped: 0 };
  let overallOk = true;

  for (const k of tierKeys) {
    const absTierFiles = TIER_FILES[k].map((rel) => resolveRepoPath(rel));
    if (!opts.json) {
      process.stdout.write(`\n=== Running E2E Tier ${k} (${TIER_FILES[k].join(", ")}) ===\n`);
    }
    const t0 = Date.now();
    const res = await runNodeTestFile(absTierFiles, opts);
    const dur = Date.now() - t0;
    const tierOk = res.exitCode === 0;
    if (!tierOk) overallOk = false;

    if (opts.json) {
      const parsed = parseTapOutput(res.stdout);
      tiersReport[`tier${k}`] = {
        ok: tierOk,
        files: TIER_FILES[k],
        durationMs: dur,
        ...parsed.counts,
        stderr: res.stderr.trim() || undefined,
      };
      totals.total += parsed.counts.total;
      totals.passed += parsed.counts.passed;
      totals.failed += parsed.counts.failed;
      totals.skipped += parsed.counts.skipped;
      for (const t of parsed.tests) {
        allTests.push({ tier: Number(k), ...t });
      }
    } else {
      tiersReport[`tier${k}`] = { ok: tierOk, files: TIER_FILES[k], durationMs: dur };
    }
  }

  const exitCode = overallOk ? 0 : 1;
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: overallOk,
          mode: "tier",
          tier: opts.tier,
          exitCode,
          durationMs: Date.now() - startedAt,
          missingArtifacts: [],
          summary: totals,
          tiers: tiersReport,
          tests: allTests,
        },
        null,
        2
      )}\n`
    );
  }

  return exitCode;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.error) {
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, exitCode: 2, reason: "invalid_arguments", error: opts.error }, null, 2)}\n`
      );
    } else {
      process.stderr.write(`Error: ${opts.error}\n\n`);
      printHelp();
    }
    process.exit(2);
  }

  if (opts.selfCheck) {
    const code = await runSelfCheck(opts);
    process.exit(code);
  }

  const code = await runTiers(opts);
  process.exit(code);
}

main().catch((err) => {
  process.stderr.write(`Fatal runner error: ${err?.stack || err}\n`);
  process.exit(1);
});
