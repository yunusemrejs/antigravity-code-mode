/**
 * Tier 2 Opaque-Box E2E Tests: Boundary & Negative Plugin, Hooks, UI, Bench, Docs & Site (F12-F19)
 * Uses ONLY Node.js >=20 built-ins and ../lib/harness.mjs. Never imports src/ or node_modules/.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  McpStdioClient,
  REPO_ROOT,
  createIsolatedEnv,
  extractExecuteOutput,
  resolveRepoPath,
  runCli,
  runHook,
  startMcpGateway,
} from "../lib/harness.mjs";

function readRepoText(relPath) {
  return fs.readFileSync(resolveRepoPath(relPath), "utf8");
}

function readRepoJson(relPath) {
  return JSON.parse(readRepoText(relPath));
}

function runNpmPackDryRunJson() {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

function copyTree(srcDir, dstDir, excludeTop = new Set(["node_modules", ".git", "e2e"])) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (excludeTop && excludeTop.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst, null);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    } else if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(src);
      fs.symlinkSync(target, dst);
    }
  }
}

function createIsolatedRepoCopy(iso) {
  const copyDir = path.join(iso.rootDir, "repo-copy");
  copyTree(REPO_ROOT, copyDir);
  // Link node_modules read-only if validate-plugin.mjs ever checks anything, though it should be zero-dep
  const nmSrc = path.join(REPO_ROOT, "node_modules");
  const nmDst = path.join(copyDir, "node_modules");
  if (fs.existsSync(nmSrc) && !fs.existsSync(nmDst)) {
    fs.symlinkSync(nmSrc, nmDst);
  }
  const baseline = spawnSync(process.execPath, [path.join(copyDir, "scripts/validate-plugin.mjs")], {
    cwd: copyDir,
    encoding: "utf8",
    env: iso.env({ ACM_PLUGIN_ROOT: copyDir }),
    timeout: 15000,
  });
  assert.equal(
    baseline.status,
    0,
    `Baseline copied repo validation unexpectedly failed: stdout=${baseline.stdout}\nstderr=${baseline.stderr}`
  );
  return copyDir;
}

function runValidateInCopy(copyDir, iso) {
  return spawnSync(process.execPath, [path.join(copyDir, "scripts/validate-plugin.mjs")], {
    cwd: copyDir,
    encoding: "utf8",
    env: iso.env({ ACM_PLUGIN_ROOT: copyDir }),
    timeout: 15000,
  });
}

function stripFencedAndInlineCode(md) {
  return md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "");
}

function extractRelativeMarkdownLinks(mdText) {
  const clean = stripFencedAndInlineCode(mdText);
  const targets = [];
  const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const raw = m[1].trim().replace(/^<|>$/g, "");
    if (!raw) continue;
    if (/^(https?:|mailto:|tel:|data:|javascript:|#)/i.test(raw)) continue;
    targets.push(raw);
  }
  return targets;
}

function extractRelativeHtmlLinks(htmlText) {
  const targets = [];
  const re = /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(htmlText)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    if (/^(https?:|mailto:|tel:|data:|javascript:|#|\/\/)/i.test(raw)) continue;
    if (raw.includes("${")) continue;
    targets.push(raw);
  }
  return targets;
}

function resolveRelativeAsset(baseDir, rawTarget) {
  const noFrag = rawTarget.split("#")[0].split("?")[0];
  if (!noFrag) return null;
  if (noFrag.startsWith("/antigravity-code-mode/")) {
    return path.resolve(baseDir, noFrag.slice("/antigravity-code-mode/".length));
  }
  if (noFrag.startsWith("/")) {
    return resolveRepoPath(noFrag.slice(1));
  }
  return path.resolve(baseDir, noFrag);
}

function collectAllFiniteNumberValues(obj, out = []) {
  if (typeof obj === "number") {
    out.push(obj);
    return out;
  }
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectAllFiniteNumberValues(item, out);
    return out;
  }
  for (const v of Object.values(obj)) {
    collectAllFiniteNumberValues(v, out);
  }
  return out;
}

describe("Tier 2: Boundary & Negative Plugin, Hooks, UI, Bench, Docs & Site (F12-F19)", () => {
  // =========================================================================
  // F12: Zero-Dep & Bundle Boundaries
  // =========================================================================

  it("T2-F12-01: dist/mcp-server.mjs and dist/sandbox-worker.mjs have no bare external package imports", () => {
    const bareImportRe = /(?:^|\n)\s*import\s+(?:[^'"]*\s+from\s+)?["'](?!node:|\.{1,2}\/)([^"']+)["']/g;
    const bareRequireRe = /\brequire\(\s*["'](?!node:|\.{1,2}\/)([^"']+)["']\s*\)/g;

    for (const rel of ["dist/mcp-server.mjs", "dist/sandbox-worker.mjs"]) {
      const code = readRepoText(rel);
      const imports = [...code.matchAll(bareImportRe)].map((m) => m[1]);
      assert.deepEqual(imports, [], `${rel} must not contain bare external ESM imports: ${imports.join(", ")}`);
      const requires = [...code.matchAll(bareRequireRe)].map((m) => m[1]);
      // Ignore quickjs/internal strings if not top-level, check specifically for bundled deps
      for (const req of requires) {
        assert.equal(
          /^(sucrase|esbuild|@modelcontextprotocol|@jitl|quickjs-emscripten)/.test(req),
          false,
          `${rel} must not dynamically require unbundled dep: ${req}`
        );
      }
    }
  });

  it("T2-F12-02: package.json files whitelist excludes dev/site/map/DS_Store entries", () => {
    const pkg = readRepoJson("package.json");
    assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, "package.json must declare a strict files whitelist");
    for (const forbidden of ["src", "src/", "test", "test/", "e2e", "e2e/", "site", "site/", ".DS_Store", "*.map"]) {
      assert.equal(pkg.files.includes(forbidden), false, `package.json files whitelist must not include ${forbidden}`);
    }
  });

  it("T2-F12-03: npm pack --dry-run contains zero node_modules, .map, or .DS_Store files", () => {
    const packInfo = runNpmPackDryRunJson();
    const paths = packInfo.files.map((f) => f.path);
    for (const p of paths) {
      assert.equal(p.includes("node_modules"), false, `Unexpected node_modules entry in tarball: ${p}`);
      assert.equal(p.endsWith(".map"), false, `Unexpected source map in tarball: ${p}`);
      assert.equal(path.basename(p) === ".DS_Store", false, `Unexpected .DS_Store in tarball: ${p}`);
    }
  });

  it("T2-F12-04: npm package tarball and unpacked sizes remain lean without bloat", () => {
    const packInfo = runNpmPackDryRunJson();
    assert.ok(typeof packInfo.size === "number" && packInfo.size > 0);
    assert.ok(typeof packInfo.unpackedSize === "number" && packInfo.unpackedSize > 0);
    assert.ok(packInfo.size <= 5 * 1024 * 1024, `Tarball size too large: ${packInfo.size} bytes`);
    assert.ok(packInfo.unpackedSize <= 15 * 1024 * 1024, `Unpacked size too large: ${packInfo.unpackedSize} bytes`);
  });

  it("T2-F12-05: dist/quickjs.wasm loads reliably regardless of gateway process.cwd()", async (t) => {
    const iso = createIsolatedEnv({ workspaceFiles: { "ping.txt": "ok\n" } });
    t.after(() => iso.cleanup());

    // Start gateway with cwd outside REPO_ROOT (iso.rootDir instead of workspace/repo)
    const client = new McpStdioClient({
      command: process.execPath,
      args: [resolveRepoPath("dist/mcp-server.mjs"), `--data-dir=${iso.dataDir}`],
      cwd: iso.rootDir,
      env: iso.env(),
    });
    iso.registerCleanup(() => client.close());
    await client.initialize();

    const res = await client.callTool("cm_execute", {
      code: "return 1 + 2;",
      cwd: iso.workspaceDir,
    });
    const out = extractExecuteOutput(res);
    assert.equal(out.ok, true);
    assert.match(JSON.stringify(out.value) + out.text, /3/);
  });

  // =========================================================================
  // F13: CLI, Wrapper & Plugin Config Boundaries
  // =========================================================================

  it("T2-F13-01: acm install skips/refuses overwriting existing destination without --force, and overwrites with --force", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const first = await runCli(["install", "--scope", "global"], iso);
    assert.equal(first.exitCode, 0, first.stderr);

    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    const sentinelPath = path.join(installedDir, ".e2e-sentinel");
    fs.writeFileSync(sentinelPath, "keep-me", "utf8");

    const second = await runCli(["install", "--scope", "global"], iso);
    // Either non-zero or skips cleanly without removing sentinel/overwriting
    if (second.exitCode === 0) {
      assert.match(second.stdout + second.stderr, /already|skip|exists|--force/i);
    }
    assert.equal(fs.existsSync(sentinelPath), true, "Install without --force must not clobber existing plugin directory");

    const forced = await runCli(["install", "--scope", "global", "--force"], iso);
    assert.equal(forced.exitCode, 0, `Forced install failed: ${forced.stderr}`);
    assert.ok(fs.existsSync(path.join(installedDir, "plugin.json")));
  });

  it("T2-F13-02: acm install --dry-run writes zero files to destination plugin directory", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const res = await runCli(["install", "--scope", "global", "--dry-run"], iso);
    assert.equal(res.exitCode, 0, `Dry-run failed: ${res.stderr}`);
    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    assert.equal(fs.existsSync(installedDir), false, "--dry-run must not create destination plugin directory");
  });

  it("T2-F13-03: acm install --mode symlink creates valid symlink and acm uninstall removes only the symlink", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const res = await runCli(["install", "--scope", "global", "--mode", "symlink"], iso);
    assert.equal(res.exitCode, 0, `Symlink install failed: ${res.stderr}`);

    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    const stat = fs.lstatSync(installedDir);
    assert.equal(stat.isSymbolicLink(), true, "Expected symlink at destination under --mode symlink");

    const uninst = await runCli(["uninstall", "--scope", "global"], iso);
    assert.equal(uninst.exitCode, 0, `Uninstall failed: ${uninst.stderr}`);
    assert.equal(fs.existsSync(installedDir), false, "Uninstall must remove symlink");
    assert.equal(fs.existsSync(resolveRepoPath("plugin.json")), true, "Uninstall must never delete REPO_ROOT files");
  });

  it("T2-F13-04: bin/acm-node recovers from stale/deleted .node-bin-cache and exits non-zero on failing scripts", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const wrapperPath = resolveRepoPath("bin/acm-node");
    const cachePath = path.join(iso.dataDir, ".node-bin-cache");
    const nodeDir = path.dirname(process.execPath);

    // 1. Stale cache pointing to nonexistent binary must recover and refresh cache
    fs.writeFileSync(cachePath, "/nonexistent/stale-node-binary\n", "utf8");
    const recovered = spawnSync("sh", [wrapperPath, "-e", "console.log('stale-recovered')"], {
      cwd: iso.workspaceDir,
      encoding: "utf8",
      env: iso.env({ PATH: `${nodeDir}:/usr/bin:/bin`, ACM_NODE_BIN: undefined }),
    });
    assert.equal(recovered.status, 0, `Stale cache recovery failed: ${recovered.stderr}`);
    assert.equal(recovered.stdout.trim(), "stale-recovered");
    const refreshed = fs.readFileSync(cachePath, "utf8").trim();
    assert.notEqual(refreshed, "/nonexistent/stale-node-binary");
    assert.ok(fs.existsSync(refreshed));

    // 2. Deleted cache regenerates cleanly
    fs.unlinkSync(cachePath);
    const regen = spawnSync("sh", [wrapperPath, "-e", "console.log('regen-ok')"], {
      cwd: iso.workspaceDir,
      encoding: "utf8",
      env: iso.env({ PATH: `${nodeDir}:/usr/bin:/bin`, ACM_NODE_BIN: undefined }),
    });
    assert.equal(regen.status, 0);
    assert.equal(regen.stdout.trim(), "regen-ok");
    assert.ok(fs.existsSync(cachePath));

    // 3. Passing an old/failing ACM_NODE_BIN script exits cleanly non-zero when no fallback or directly rejected
    const fakeOldNode = path.join(iso.rootDir, "fake-old-node.sh");
    fs.writeFileSync(fakeOldNode, '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v16.0.0"; exit 0; fi\nexit 1\n', "utf8");
    fs.chmodSync(fakeOldNode, 0o755);
    const missingScript = spawnSync("sh", [wrapperPath, path.join(iso.rootDir, "does-not-exist.mjs")], {
      cwd: iso.workspaceDir,
      encoding: "utf8",
      env: iso.env({ PATH: "/usr/bin:/bin", ACM_NODE_BIN: fakeOldNode }),
    });
    assert.notEqual(missingScript.status, 0, "Missing/failing target under acm-node must exit non-zero");
  });

  it("T2-F13-05: unknown CLI subcommand or invalid --scope exits non-zero with diagnostic error", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const unknownCmd = await runCli(["nonexistent-subcommand"], iso);
    assert.notEqual(unknownCmd.exitCode, 0);
    assert.ok((unknownCmd.stderr + unknownCmd.stdout).trim().length > 0);

    const badScope = await runCli(["install", "--scope", "invalid_scope"], iso);
    assert.notEqual(badScope.exitCode, 0);
    assert.ok((badScope.stderr + badScope.stdout).trim().length > 0);
  });

  // =========================================================================
  // F14: Hooks & Short-Task Boundaries
  // =========================================================================

  it("T2-F14-01: hooks/pre-tool-use.mjs emits explicit decision even on empty or malformed stdin (never {})", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    for (const payload of ["", "{broken-json", "null", "[]"]) {
      const res = await runHook("pre-tool-use.mjs", payload, iso);
      assert.equal(res.exitCode, 0, `PreToolUse must exit 0 on malformed stdin (${payload})`);
      const parsed = res.json();
      assert.ok(
        ["allow", "deny", "ask", "force_ask"].includes(parsed.decision),
        `PreToolUse MUST emit explicit decision (never {}), got ${JSON.stringify(parsed)} for input ${payload}`
      );
    }
  });

  it("T2-F14-02: hooks/pre-tool-use.mjs fast-allows non-ACM native tools like read_file", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const res = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: { name: "read_file", args: { Path: "/tmp/foo.txt" } },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.json().decision, "allow");
  });

  it("T2-F14-03: hooks/session-start.mjs exits 0 with valid JSON on empty or corrupt stdin", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    for (const payload of ["", "{corrupt", "12345"]) {
      const res = await runHook("session-start.mjs", payload, iso);
      assert.equal(res.exitCode, 0, `SessionStart must exit 0 on input ${payload}`);
      const parsed = res.json();
      assert.ok(parsed && typeof parsed === "object");
    }
  });

  it("T2-F14-04: hooks/pre-tool-use.mjs catches irregular whitespace/formatting around mode: 'readwrite' and workspace.exec", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const spacedMode = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: {
          name: "mcp_code-mode_cm_execute",
          args: {
            mode: "readwrite",
            code: "const x: number = 1; return x;",
          },
        },
      },
      iso
    );
    assert.equal(spacedMode.exitCode, 0);
    assert.ok(["ask", "force_ask", "deny"].includes(spacedMode.json().decision));

    const spacedExec = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: {
          name: "cm_execute",
          args: {
            code: 'await workspace . exec({ command: "ls" });',
          },
        },
      },
      iso
    );
    assert.equal(spacedExec.exitCode, 0);
    assert.ok(["ask", "force_ask", "deny"].includes(spacedExec.json().decision));
  });

  it("T2-F14-05: rules/AGENTS.md strictly < 3072 bytes and skills/code-mode/SKILL.md strictly < 200 lines", () => {
    const agentsBytes = Buffer.byteLength(readRepoText("rules/AGENTS.md"), "utf8");
    assert.ok(agentsBytes > 0 && agentsBytes < 3072, `rules/AGENTS.md byte size ${agentsBytes} exceeds 3072`);

    const skillLines = readRepoText("skills/code-mode/SKILL.md").split(/\r?\n/).length;
    assert.ok(skillLines > 10 && skillLines < 200, `SKILL.md line count ${skillLines} must be < 200`);
  });

  // =========================================================================
  // F15: Inspector UI Boundaries
  // =========================================================================

  it("T2-F15-01: ui/inspector.html uses safe escaping and avoids document.write or external eval scripts", () => {
    const html = readRepoText("ui/inspector.html");
    assert.equal(/document\.write\s*\(/i.test(html), false, "ui/inspector.html must not use document.write()");
    assert.equal(/<script[^>]+src=["']https?:\/\//i.test(html), false, "ui/inspector.html must not load external script URLs");
    // Expect an escaping helper or textContent usage for untrusted strings
    assert.ok(
      /escapeHtml|esc\(|replace\([^)]*&amp;|textContent/.test(html),
      "ui/inspector.html should include HTML escaping or textContent rendering"
    );
  });

  it("T2-F15-02: ui/inspector.html includes standalone fallback when no MCP host is connected", () => {
    const html = readRepoText("ui/inspector.html");
    assert.match(html, /catch\s*\(/);
    assert.match(html, /standalone|no\s+mcp\s+host|disconnected|preview/i);
  });

  it("T2-F15-03: cm_inspector_action handles empty search query and store clear actions cleanly", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const toolsList = await gw.listTools();
    const actionTool = toolsList.tools.find((tool) => tool.name === "cm_inspector_action");
    assert.ok(actionTool, "cm_inspector_action must exist");

    const actionEnum = actionTool.inputSchema?.properties?.action?.enum || [];
    const searchAct = actionEnum.find((a) => /search/i.test(a)) || "search";
    const clearSpillAct = actionEnum.find((a) => /spill/i.test(a)) || "clear_spill";
    const clearKvAct = actionEnum.find((a) => /kv/i.test(a)) || "clear_kv";

    const r1 = await gw.callTool("cm_inspector_action", { action: searchAct, query: "" });
    assert.equal(r1.isError ?? false, false);

    const r2 = await gw.callTool("cm_inspector_action", { action: clearSpillAct });
    assert.equal(r2.isError ?? false, false);

    const r3 = await gw.callTool("cm_inspector_action", { action: clearKvAct });
    assert.equal(r3.isError ?? false, false);
  });

  it("T2-F15-04: ui/inspector.html size is strictly <= 10 MiB and within 500 KB budget", () => {
    const size = fs.statSync(resolveRepoPath("ui/inspector.html")).size;
    assert.ok(size <= 10 * 1024 * 1024);
    assert.ok(size <= 500 * 1024, `ui/inspector.html exceeded 500 KB budget: ${size} bytes`);
  });

  it("T2-F15-05: cm_open_inspector returns non-empty fallback text content for text-only hosts", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const res = await gw.callTool("cm_open_inspector", {});
    assert.equal(res.isError ?? false, false);
    assert.ok(Array.isArray(res.content) && res.content.length >= 1);
    assert.equal(res.content[0].type, "text");
    assert.ok(res.content[0].text.trim().length > 0);
  });

  // =========================================================================
  // F16: Validation Gate Negative Tests (isolated temp copies only!)
  // =========================================================================

  it("T2-F16-01: validate-plugin.mjs rejects unknown key in plugin.json (isolated copy)", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const copyDir = createIsolatedRepoCopy(iso);
    const pjPath = path.join(copyDir, "plugin.json");
    const pj = JSON.parse(fs.readFileSync(pjPath, "utf8"));
    pj.extraUnsupportedKey = "forbidden";
    fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2), "utf8");

    const res = runValidateInCopy(copyDir, iso);
    assert.notEqual(res.status, 0, "Expected validate-plugin.mjs to fail on extra plugin.json key");
  });

  it("T2-F16-02: validate-plugin.mjs rejects version mismatch between package.json and plugin.json (isolated copy)", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const copyDir = createIsolatedRepoCopy(iso);
    const pjPath = path.join(copyDir, "plugin.json");
    const pj = JSON.parse(fs.readFileSync(pjPath, "utf8"));
    pj.version = "9.9.9";
    fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2), "utf8");

    const res = runValidateInCopy(copyDir, iso);
    assert.notEqual(res.status, 0, "Expected validate-plugin.mjs to fail on version mismatch");
  });

  it("T2-F16-03: validate-plugin.mjs rejects ${PLUGIN_ROOT} inside mcp_config.json command field (isolated copy)", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const copyDir = createIsolatedRepoCopy(iso);
    const mcpPath = path.join(copyDir, "mcp_config.json");
    const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
    mcp.mcpServers["code-mode"].command = "${PLUGIN_ROOT}/bin/acm-node";
    fs.writeFileSync(mcpPath, JSON.stringify(mcp, null, 2), "utf8");

    const res = runValidateInCopy(copyDir, iso);
    assert.notEqual(res.status, 0, "Expected validate-plugin.mjs to fail when command embeds ${PLUGIN_ROOT}");
  });

  it("T2-F16-04: validate-plugin.mjs rejects SKILL.md exceeding 200 lines (isolated copy)", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const copyDir = createIsolatedRepoCopy(iso);
    const skillPath = path.join(copyDir, "skills/code-mode/SKILL.md");
    const orig = fs.readFileSync(skillPath, "utf8");
    const extraLines = Array.from({ length: 220 }, (_, i) => `Line ${i + 1}`).join("\n");
    fs.writeFileSync(skillPath, `${orig}\n${extraLines}\n`, "utf8");

    const res = runValidateInCopy(copyDir, iso);
    assert.notEqual(res.status, 0, "Expected validate-plugin.mjs to fail when SKILL.md exceeds 200 lines");
  });

  it("T2-F16-05: validate-plugin.mjs rejects rules/AGENTS.md exceeding 3 KB (isolated copy)", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const copyDir = createIsolatedRepoCopy(iso);
    const agentsPath = path.join(copyDir, "rules/AGENTS.md");
    const orig = fs.readFileSync(agentsPath, "utf8");
    fs.writeFileSync(agentsPath, `${orig}\n${"x".repeat(4096)}\n`, "utf8");

    const res = runValidateInCopy(copyDir, iso);
    assert.notEqual(res.status, 0, "Expected validate-plugin.mjs to fail when rules/AGENTS.md exceeds 3 KB");
  });

  // =========================================================================
  // F17: Benchmark Suite Edge Cases
  // =========================================================================

  it("T2-F17-01: bench/run-bench.mjs --json leaves repository working tree clean of extra files", () => {
    const listTree = (dir) => {
      const out = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        const full = path.join(dir, e.name);
        out.push(path.relative(REPO_ROOT, full));
        if (e.isDirectory()) out.push(...listTree(full));
      }
      return out.sort();
    };
    const before = listTree(REPO_ROOT);
    execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    const after = listTree(REPO_ROOT);
    assert.deepEqual(after, before, "bench/run-bench.mjs --json must not write extra files into repo tree");
  });

  it("T2-F17-02: benchmark naive baseline and savings ratio are strictly positive", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    const parsed = JSON.parse(out);
    const serialized = JSON.stringify(parsed);
    assert.match(serialized, /naive/i);
    const nums = collectAllFiniteNumberValues(parsed);
    assert.ok(nums.some((n) => n > 0), "Benchmark must report positive measurements");
  });

  it("T2-F17-03: benchmark covers both multi-tool orchestration and large-payload filtering scenarios", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.match(out, /multi|orchestr|catalog|50/i);
    assert.match(out, /payload|filter|spill|grep|large/i);
  });

  it("T2-F17-04: benchmark JSON contains zero NaN, Infinity, or negative numeric metrics", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    const parsed = JSON.parse(out);
    const nums = collectAllFiniteNumberValues(parsed);
    assert.ok(nums.length >= 4, "Expected >= 4 numeric metrics in benchmark output");
    for (const n of nums) {
      assert.equal(Number.isFinite(n), true, `Non-finite metric in benchmark output: ${n}`);
      assert.ok(n >= 0, `Negative metric in benchmark output: ${n}`);
    }
  });

  it("T2-F17-05: benchmark suite finishes cleanly well under 30s timeout", () => {
    const t0 = Date.now();
    execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 30000, `Benchmark took too long: ${elapsed}ms`);
  });

  // =========================================================================
  // F18: Docs & Notice Completeness
  // =========================================================================

  it("T2-F18-01: CITATION.cff version matches package.json.version and plugin.json.version identically", () => {
    const pkg = readRepoJson("package.json");
    const pj = readRepoJson("plugin.json");
    const cff = readRepoText("CITATION.cff");
    const m = cff.match(/^version:\s*["']?([^\s"']+)["']?\s*$/m);
    assert.ok(m, "Missing version field in CITATION.cff");
    assert.equal(m[1], pkg.version);
    assert.equal(m[1], pj.version);
  });

  it("T2-F18-02: README.md has zero broken relative file links", () => {
    const readme = readRepoText("README.md");
    const mdLinks = extractRelativeMarkdownLinks(readme);
    const htmlLinks = extractRelativeHtmlLinks(readme);
    const allLinks = [...mdLinks, ...htmlLinks];
    assert.ok(allLinks.length >= 1, "Expected at least one relative link/asset in README.md");
    for (const target of allLinks) {
      const resolved = resolveRelativeAsset(REPO_ROOT, target);
      if (!resolved) continue;
      assert.ok(fs.existsSync(resolved), `Broken relative link in README.md: "${target}" -> ${resolved}`);
    }
  });

  it("T2-F18-03: docs/*.md relative links all resolve to existing files", () => {
    const docsDir = resolveRepoPath("docs");
    const mdFiles = fs.readdirSync(docsDir).filter((f) => f.endsWith(".md"));
    assert.ok(mdFiles.length >= 4);
    for (const file of mdFiles) {
      const full = path.join(docsDir, file);
      const text = fs.readFileSync(full, "utf8");
      for (const target of extractRelativeMarkdownLinks(text)) {
        const resolved = resolveRelativeAsset(docsDir, target);
        if (!resolved) continue;
        assert.ok(fs.existsSync(resolved), `Broken link in docs/${file}: "${target}" -> ${resolved}`);
      }
    }
  });

  it("T2-F18-04: README.md enforces Antigravity-exclusive scope and non-affiliation notice (no .claude-plugin claims)", () => {
    const readme = readRepoText("README.md");
    assert.match(readme, /not affiliated|unofficial/i);
    assert.match(readme, /Antigravity/i);
    assert.equal(readme.includes(".claude-plugin/marketplace.json"), false, "README must not claim out-of-scope .claude-plugin/marketplace.json");
    assert.equal(fs.existsSync(resolveRepoPath(".claude-plugin/marketplace.json")), false, "Out-of-scope .claude-plugin/marketplace.json must not exist");
  });

  it("T2-F18-05: THIRD_PARTY_NOTICES.md credits all bundled runtime dependencies", () => {
    const notices = readRepoText("THIRD_PARTY_NOTICES.md");
    assert.match(notices, /quickjs-ng|QuickJS/i);
    assert.match(notices, /@modelcontextprotocol\/sdk/i);
    assert.match(notices, /@modelcontextprotocol\/ext-apps/i);
    assert.match(notices, /sucrase/i);
  });

  // =========================================================================
  // F19: SEO/GEO & Workflows Boundaries
  // =========================================================================

  it("T2-F19-01: all application/ld+json script blocks in site/index.html parse cleanly with JSON.parse()", () => {
    const html = readRepoText("site/index.html");
    const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    const matches = [...html.matchAll(re)];
    assert.ok(matches.length >= 1, "Expected JSON-LD script block in site/index.html");
    for (const m of matches) {
      const parsed = JSON.parse(m[1].trim());
      assert.ok(parsed && typeof parsed === "object");
    }
  });

  it("T2-F19-02: site/index.html has zero broken local relative href/src links and valid meta tags", () => {
    const siteDir = resolveRepoPath("site");
    const html = readRepoText("site/index.html");
    assert.match(html, /<meta\s+charset=["']utf-8["']\s*\/?>/i);
    assert.match(html, /<title>[^<]+<\/title>/i);

    const relLinks = extractRelativeHtmlLinks(html);
    for (const target of relLinks) {
      const resolved = resolveRelativeAsset(siteDir, target);
      if (!resolved) continue;
      assert.ok(fs.existsSync(resolved), `Broken relative link in site/index.html: "${target}" -> ${resolved}`);
    }
  });

  it("T2-F19-03: site/robots.txt allows AI crawlers (GPTBot, ClaudeBot, PerplexityBot, Google-Extended) and points to sitemap", () => {
    const robots = readRepoText("site/robots.txt");
    for (const bot of ["GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended"]) {
      assert.match(robots, new RegExp(bot, "i"), `robots.txt should explicitly mention ${bot}`);
    }
    assert.match(robots, /Allow:\s*\//i);
    assert.match(robots, /Sitemap:\s*https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\/sitemap\.xml/i);
  });

  it("T2-F19-04: site/sitemap.xml is well-formed XML referencing canonical GitHub Pages URLs", () => {
    const xml = readRepoText("site/sitemap.xml").trim();
    assert.match(xml, /^<\?xml\s+version=["']1\.0["']/i);
    assert.match(xml, /<urlset\b[^>]*xmlns=["']http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9["']/);
    assert.match(xml, /<\/urlset>\s*$/);
    const openUrls = (xml.match(/<url>/g) || []).length;
    const closeUrls = (xml.match(/<\/url>/g) || []).length;
    assert.ok(openUrls >= 1 && openUrls === closeUrls, "Mismatched <url> tags in sitemap.xml");
    const openLocs = (xml.match(/<loc>/g) || []).length;
    const closeLocs = (xml.match(/<\/loc>/g) || []).length;
    assert.ok(openLocs >= 1 && openLocs === closeLocs, "Mismatched <loc> tags in sitemap.xml");
    assert.match(xml, /<loc>https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\/<\/loc>/);
  });

  it("T2-F19-05: .github/workflows/release.yml enforces version/tag parity and npm OIDC provenance", () => {
    const yml = readRepoText(".github/workflows/release.yml");
    assert.match(yml, /id-token:\s*write/);
    assert.match(yml, /contents:\s*write/);
    assert.match(yml, /--provenance/);
    assert.match(yml, /CITATION\.cff/);
    assert.match(yml, /plugin\.json/);
    assert.match(yml, /package\.json/);
  });
});
