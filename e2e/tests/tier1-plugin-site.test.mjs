/**
 * Tier 1 Opaque-Box E2E Tests: Build, Plugin, CLI, Hooks, UI, Bench, Docs & Site (F12-F19)
 * Uses ONLY Node.js >=20 built-ins and ../lib/harness.mjs. Never imports src/ or node_modules/.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  McpStdioClient,
  REPO_ROOT,
  createIsolatedEnv,
  extractExecuteOutput,
  readPngDimensions,
  resolveRepoPath,
  runCli,
  runHook,
  startMcpGateway,
  startMockLsServer,
} from "../lib/harness.mjs";

function readRepoText(relPath) {
  return fs.readFileSync(resolveRepoPath(relPath), "utf8");
}

function readRepoJson(relPath) {
  return JSON.parse(readRepoText(relPath));
}

function parseJsonLdBlocks(html) {
  const blocks = [];
  const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    blocks.push(JSON.parse(m[1].trim()));
  }
  return blocks;
}

function collectJsonLdTypes(blocks) {
  const types = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node["@type"] === "string") {
      types.add(node["@type"]);
    } else if (Array.isArray(node["@type"])) {
      for (const t of node["@type"]) types.add(String(t));
    }
    if (Array.isArray(node["@graph"])) {
      for (const g of node["@graph"]) visit(g);
    }
  };
  for (const b of blocks) visit(b);
  return types;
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

function findNumbersByKeyPattern(obj, keyRe) {
  const matches = [];
  const visit = (node, trail = "") => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((v, i) => visit(v, `${trail}[${i}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const p = trail ? `${trail}.${k}` : k;
      if (typeof v === "number" && Number.isFinite(v) && keyRe.test(k)) {
        matches.push({ path: p, key: k, value: v });
      } else if (v && typeof v === "object") {
        visit(v, p);
      }
    }
  };
  visit(obj);
  return matches;
}

function countFixtureToolSchemas(fixturesDir) {
  let count = 0;
  if (!fs.existsSync(fixturesDir)) return 0;

  const inspectJson = (data) => {
    if (!data || typeof data !== "object") return;
    if (Array.isArray(data)) {
      for (const item of data) {
        if (item && typeof item === "object" && (item.name || item.tool) && (item.parameters || item.inputSchema)) {
          count += 1;
        } else {
          inspectJson(item);
        }
      }
      return;
    }
    if (Array.isArray(data.tools)) {
      count += data.tools.length;
      return;
    }
    if (data.servers && typeof data.servers === "object") {
      for (const srv of Object.values(data.servers)) {
        if (Array.isArray(srv?.tools)) count += srv.tools.length;
        else if (srv && typeof srv === "object") inspectJson(srv);
      }
      return;
    }
    if ((data.name || data.tool) && (data.parameters || data.inputSchema)) {
      count += 1;
      return;
    }
    for (const v of Object.values(data)) {
      if (v && typeof v === "object") inspectJson(v);
    }
  };

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        try {
          inspectJson(JSON.parse(fs.readFileSync(full, "utf8")));
        } catch {
          // ignore non-schema json
        }
      }
    }
  };
  walk(fixturesDir);
  return count;
}

describe("Tier 1: Build, Plugin, CLI, Hooks, UI, Bench, Docs & Site (F12-F19)", () => {
  // =========================================================================
  // F12: Prebundled esbuild Pipeline & "dependencies": {}
  // =========================================================================

  it("T1-F12-01: package.json declares zero runtime dependencies, ESM module type, and Node >=20 engine", () => {
    const pkg = readRepoJson("package.json");
    assert.equal(pkg.name, "antigravity-code-mode");
    assert.equal(pkg.type, "module");
    assert.deepEqual(pkg.dependencies ?? {}, {});
    assert.ok(pkg.engines?.node && pkg.engines.node.includes("20"), `Expected Node >=20 engine, got ${pkg.engines?.node}`);
    assert.equal(pkg.publishConfig?.access, "public");
    assert.equal(pkg.publishConfig?.provenance, true);
  });

  it("T1-F12-02: prebundled runtime artifacts exist, are non-empty, and quickjs.wasm has valid WASM header", () => {
    const required = [
      "dist/mcp-server.mjs",
      "dist/sandbox-worker.mjs",
      "dist/quickjs.wasm",
      "ui/inspector.html",
    ];
    for (const rel of required) {
      const abs = resolveRepoPath(rel);
      assert.ok(fs.existsSync(abs), `Missing built artifact: ${rel}`);
      const stat = fs.statSync(abs);
      assert.ok(stat.size > 0, `Built artifact ${rel} must be non-empty`);
    }
    const wasmHeader = fs.readFileSync(resolveRepoPath("dist/quickjs.wasm")).subarray(0, 4);
    assert.deepEqual([...wasmHeader], [0x00, 0x61, 0x73, 0x6d], "dist/quickjs.wasm must start with \\0asm magic bytes");
  });

  it("T1-F12-03: dist/mcp-server.mjs boots and executes code from an isolated directory with no node_modules", async (t) => {
    const iso = createIsolatedEnv({ workspaceFiles: { "sample.txt": "isolated-ok\n" } });
    t.after(() => iso.cleanup());

    const bundleDir = path.join(iso.rootDir, "standalone-bundle");
    fs.mkdirSync(path.join(bundleDir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "ui"), { recursive: true });
    fs.writeFileSync(
      path.join(bundleDir, "package.json"),
      JSON.stringify({ name: "antigravity-code-mode", version: "1.0.0", type: "module" }),
      "utf8"
    );
    fs.copyFileSync(resolveRepoPath("dist/mcp-server.mjs"), path.join(bundleDir, "dist/mcp-server.mjs"));
    fs.copyFileSync(resolveRepoPath("dist/sandbox-worker.mjs"), path.join(bundleDir, "dist/sandbox-worker.mjs"));
    fs.copyFileSync(resolveRepoPath("dist/quickjs.wasm"), path.join(bundleDir, "dist/quickjs.wasm"));
    fs.copyFileSync(resolveRepoPath("ui/inspector.html"), path.join(bundleDir, "ui/inspector.html"));
    assert.equal(fs.existsSync(path.join(bundleDir, "node_modules")), false);

    const client = new McpStdioClient({
      command: process.execPath,
      args: [path.join(bundleDir, "dist/mcp-server.mjs"), `--data-dir=${iso.dataDir}`],
      cwd: iso.workspaceDir,
      env: iso.env({ ACM_PLUGIN_ROOT: bundleDir }),
    });
    iso.registerCleanup(() => client.close());

    const init = await client.initialize();
    assert.ok(init?.serverInfo?.name, "Expected serverInfo from standalone bundle");
    await client.ping();

    const execRes = await client.callTool("cm_execute", {
      code: 'const f = await workspace.read({ path: "sample.txt" }); return { n: 6 * 7, content: f.content.trim() };',
    });
    const out = extractExecuteOutput(execRes);
    assert.equal(out.ok, true);
    assert.match(JSON.stringify(out.value) + out.text, /42/);
    assert.match(JSON.stringify(out.value) + out.text, /isolated-ok/);
  });

  it("T1-F12-04: npm pack --dry-run --json includes runtime bundle and excludes src/, test/, e2e/, site/, and *.map", () => {
    const packInfo = runNpmPackDryRunJson();
    assert.ok(Array.isArray(packInfo?.files), "Expected files array in npm pack --dry-run --json");
    const paths = packInfo.files.map((f) => f.path);

    for (const expected of [
      "dist/mcp-server.mjs",
      "dist/sandbox-worker.mjs",
      "dist/quickjs.wasm",
      "ui/inspector.html",
      "bin/cli.mjs",
      "bin/acm-node",
      "plugin.json",
      "mcp_config.json",
      "hooks.json",
      "package.json",
    ]) {
      assert.ok(paths.includes(expected), `npm pack output missing required runtime file: ${expected}`);
    }

    for (const p of paths) {
      assert.equal(p.startsWith("src/"), false, `npm pack must exclude src/: ${p}`);
      assert.equal(p.startsWith("test/"), false, `npm pack must exclude test/: ${p}`);
      assert.equal(p.startsWith("e2e/"), false, `npm pack must exclude e2e/: ${p}`);
      assert.equal(p.startsWith("site/"), false, `npm pack must exclude site/: ${p}`);
      assert.equal(p.endsWith(".map"), false, `npm pack must exclude source maps: ${p}`);
    }
  });

  it("T1-F12-05: package.json bin maps both antigravity-code-mode and acm to executable bin/cli.mjs", () => {
    const pkg = readRepoJson("package.json");
    assert.equal(pkg.bin?.["antigravity-code-mode"], "bin/cli.mjs");
    assert.equal(pkg.bin?.acm, "bin/cli.mjs");

    const cliAbs = resolveRepoPath("bin/cli.mjs");
    const stat = fs.statSync(cliAbs);
    assert.ok((stat.mode & 0o111) !== 0, "bin/cli.mjs must have executable permission bits");
    const firstLine = fs.readFileSync(cliAbs, "utf8").split(/\r?\n/)[0];
    assert.equal(firstLine, "#!/usr/bin/env node");
  });

  // =========================================================================
  // F13: Antigravity Plugin Manifests, Wrapper & CLI
  // =========================================================================

  it("T1-F13-01: plugin.json adheres strictly to the 10-key Antigravity allowlist and suggestedPrompts <= 3", () => {
    const pj = readRepoJson("plugin.json");
    const allowlist = new Set([
      "name",
      "displayName",
      "version",
      "description",
      "author",
      "homepage",
      "repository",
      "logo",
      "suggestedPrompts",
      "disabled",
    ]);
    for (const k of Object.keys(pj)) {
      assert.ok(allowlist.has(k), `plugin.json contains disallowed key: ${k}`);
    }
    assert.equal(pj.name, "antigravity-code-mode");
    assert.ok(typeof pj.displayName === "string" && pj.displayName.length > 0);
    assert.ok(typeof pj.version === "string" && /^\d+\.\d+\.\d+/.test(pj.version));
    assert.ok(typeof pj.description === "string" && pj.description.length > 0);
    assert.ok(Array.isArray(pj.suggestedPrompts) && pj.suggestedPrompts.length <= 3 && pj.suggestedPrompts.length >= 1);
  });

  it("T1-F13-02: mcp_config.json defines code-mode with command 'sh' and PLUGIN_ROOT/PLUGIN_DATA placeholders", () => {
    const cfg = readRepoJson("mcp_config.json");
    const srv = cfg?.mcpServers?.["code-mode"];
    assert.ok(srv && typeof srv === "object", "mcp_config.json must define mcpServers['code-mode']");
    assert.equal(srv.command, "sh");
    assert.ok(Array.isArray(srv.args) && srv.args.length >= 2);
    const argsJoined = srv.args.join(" ");
    assert.ok(argsJoined.includes("${PLUGIN_ROOT}/bin/acm-node"), "args must invoke ${PLUGIN_ROOT}/bin/acm-node");
    assert.ok(argsJoined.includes("${PLUGIN_ROOT}/dist/mcp-server.mjs"), "args must invoke ${PLUGIN_ROOT}/dist/mcp-server.mjs");
    assert.ok(argsJoined.includes("${PLUGIN_DATA}"), "args must pass ${PLUGIN_DATA}");
    assert.equal(srv.env?.ACM_PLUGIN_ROOT, "${PLUGIN_ROOT}");
    assert.equal(srv.env?.ACM_PLUGIN_DATA, "${PLUGIN_DATA}");
    assert.equal(srv.env?.ACM_DATA_DIR, "${PLUGIN_DATA}");
  });

  it("T1-F13-03: bin/acm-node resolves Node >=20, writes .node-bin-cache, and runs scripts cleanly", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const wrapperPath = resolveRepoPath("bin/acm-node");
    const stat = fs.statSync(wrapperPath);
    assert.ok((stat.mode & 0o111) !== 0, "bin/acm-node must be executable");
    execFileSync("sh", ["-n", wrapperPath], { stdio: "pipe" });

    // First run without ACM_NODE_BIN so find_node locates Node and populates .node-bin-cache
    const nodeDir = path.dirname(process.execPath);
    const out1 = execFileSync(
      "sh",
      [wrapperPath, "-e", "console.log('ver:' + process.versions.node)"],
      {
        cwd: iso.workspaceDir,
        encoding: "utf8",
        env: iso.env({ PATH: `${nodeDir}:/usr/bin:/bin`, ACM_NODE_BIN: undefined }),
      }
    );
    assert.match(out1, /ver:\d+\.\d+\.\d+/);

    const cacheFile = path.join(iso.dataDir, ".node-bin-cache");
    assert.ok(fs.existsSync(cacheFile), "bin/acm-node should write .node-bin-cache in dataDir");
    const cachedPath = fs.readFileSync(cacheFile, "utf8").trim();
    assert.ok(fs.existsSync(cachedPath), `Cached Node path must exist: ${cachedPath}`);

    // Second run with stripped PATH=/usr/bin:/bin should use .node-bin-cache fast path
    const out2 = execFileSync(
      "sh",
      [wrapperPath, "-e", "console.log('cached-ok')"],
      {
        cwd: iso.workspaceDir,
        encoding: "utf8",
        env: iso.env({ PATH: "/usr/bin:/bin", ACM_NODE_BIN: undefined }),
      }
    );
    assert.equal(out2.trim(), "cached-ok");

    // Explicit ACM_NODE_BIN override
    const out3 = execFileSync(
      "sh",
      [wrapperPath, "-e", "console.log('override-ok')"],
      {
        cwd: iso.workspaceDir,
        encoding: "utf8",
        env: iso.env({ PATH: "/usr/bin:/bin", ACM_NODE_BIN: process.execPath }),
      }
    );
    assert.equal(out3.trim(), "override-ok");
  });

  it("T1-F13-04: acm install --scope global installs allowlisted runtime files to isolated HOME and triggers LS RefreshMcpServers", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const csrfToken = "e2e-csrf-token-123";
    const ls = await startMockLsServer({ expectedToken: csrfToken, isolatedEnv: iso });

    const res = await runCli(["install", "--scope", "global", "--json"], iso, {
      env: {
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
    });
    assert.equal(res.exitCode, 0, `acm install failed: ${res.stderr}\n${res.stdout}`);
    const parsed = res.json();
    assert.equal(parsed.ok, true);

    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    assert.ok(fs.existsSync(path.join(installedDir, "plugin.json")));
    assert.ok(fs.existsSync(path.join(installedDir, "mcp_config.json")));
    assert.ok(fs.existsSync(path.join(installedDir, "dist/mcp-server.mjs")));
    assert.ok(fs.existsSync(path.join(installedDir, "dist/quickjs.wasm")));
    assert.ok(fs.existsSync(path.join(installedDir, "ui/inspector.html")));
    assert.ok(fs.existsSync(path.join(installedDir, "bin/acm-node")));

    // Non-runtime dev directories must NOT be copied into plugin dir
    for (const excluded of ["node_modules", "src", "test", "e2e", "site"]) {
      assert.equal(fs.existsSync(path.join(installedDir, excluded)), false, `Installed plugin must not contain ${excluded}`);
    }

    assert.ok(ls.requests.length >= 1, "Expected RefreshMcpServers POST to mock Antigravity LS");
    assert.equal(ls.requests[0].authorized, true);
  });

  it("T1-F13-05: acm detect, acm doctor, acm status, and acm uninstall succeed cleanly in isolated HOME", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const detectRes = await runCli(["detect", "--json"], iso);
    assert.equal(detectRes.exitCode, 0, `detect failed: ${detectRes.stderr}`);
    const detectJson = detectRes.json();
    assert.ok(detectJson && typeof detectJson === "object");

    const installRes = await runCli(["install", "--scope", "global", "--json"], iso);
    assert.equal(installRes.exitCode, 0, `install failed: ${installRes.stderr}`);

    const doctorRes = await runCli(["doctor", "--json"], iso);
    assert.equal(doctorRes.exitCode, 0, `doctor failed: ${doctorRes.stderr}\n${doctorRes.stdout}`);
    const doctorJson = doctorRes.json();
    assert.equal(doctorJson.ok, true);

    const statusRes = await runCli(["status", "--json"], iso);
    assert.equal(statusRes.exitCode, 0, `status failed: ${statusRes.stderr}`);
    const statusJson = statusRes.json();
    assert.ok(statusJson && typeof statusJson === "object");

    const uninstallRes = await runCli(["uninstall", "--scope", "global", "--json"], iso);
    assert.equal(uninstallRes.exitCode, 0, `uninstall failed: ${uninstallRes.stderr}`);
    const installedDir = path.join(iso.pluginsDir, "antigravity-code-mode");
    assert.equal(fs.existsSync(installedDir), false, "uninstall must remove installed plugin directory");
  });

  // =========================================================================
  // F14: Lifecycle Hooks & Short-Task Discipline
  // =========================================================================

  it("T1-F14-01: hooks.json defines antigravity-code-mode-lifecycle with SessionStart and PreToolUse (.*cm_execute)", () => {
    const hooks = readRepoJson("hooks.json");
    const lifecycle = hooks["antigravity-code-mode-lifecycle"];
    assert.ok(lifecycle && typeof lifecycle === "object", "hooks.json must contain antigravity-code-mode-lifecycle");
    assert.ok(Array.isArray(lifecycle.SessionStart) && lifecycle.SessionStart.length >= 1);
    assert.ok(Array.isArray(lifecycle.PreToolUse) && lifecycle.PreToolUse.length >= 1);
    const pre = lifecycle.PreToolUse[0];
    assert.equal(pre.matcher, ".*cm_execute");
    assert.ok(Array.isArray(pre.hooks) && pre.hooks.length >= 1);
    assert.match(lifecycle.SessionStart[0].command, /acm-node.*session-start\.mjs/);
    assert.match(pre.hooks[0].command, /acm-node.*pre-tool-use\.mjs/);
  });

  it("T1-F14-02: hooks/session-start.mjs emits valid Antigravity SessionStart JSON and exits 0", async (t) => {
    const iso = createIsolatedEnv({
      preCachedSchemas: {
        demo: {
          ping: { name: "ping", description: "Ping", parameters: { type: "object", properties: {} } },
        },
      },
    });
    t.after(() => iso.cleanup());

    const res = await runHook(
      "session-start.mjs",
      {
        conversationId: "conv-e2e-1",
        cwd: iso.workspaceDir,
        workspacePaths: [iso.workspaceDir],
      },
      iso,
      { viaWrapper: true }
    );
    assert.equal(res.exitCode, 0, `session-start stderr: ${res.stderr}`);
    const parsed = res.json();
    assert.ok(parsed && typeof parsed === "object");
    if (parsed.injectSteps !== undefined) {
      assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length >= 1);
      assert.ok(typeof parsed.injectSteps[0]?.systemMessage?.systemMessage === "string");
    } else {
      assert.deepEqual(parsed, {});
    }
  });

  it("T1-F14-03: hooks/pre-tool-use.mjs emits explicit decision 'allow' for readonly cm_execute", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const res = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: {
          name: "cm_execute",
          args: {
            mode: "readonly",
            code: 'const files = await workspace.glob({ pattern: "*.md" }); return files;',
          },
        },
        conversationId: "conv-e2e-2",
        cwd: iso.workspaceDir,
        workspacePaths: [iso.workspaceDir],
      },
      iso,
      { viaWrapper: true }
    );
    assert.equal(res.exitCode, 0, `pre-tool-use stderr: ${res.stderr}`);
    const parsed = res.json();
    assert.equal(parsed.decision, "allow");
  });

  it("T1-F14-04: hooks/pre-tool-use.mjs emits explicit 'ask' or 'force_ask' for readwrite or workspace.exec", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const rwRes = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: {
          name: "cm_execute",
          args: {
            mode: "readwrite",
            code: 'await workspace.edit({ path: "a.txt", content: "hi", create: true });',
          },
        },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(rwRes.exitCode, 0);
    const rwParsed = rwRes.json();
    assert.ok(["ask", "force_ask", "deny"].includes(rwParsed.decision), `Expected ask/force_ask/deny, got ${JSON.stringify(rwParsed)}`);

    const execRes = await runHook(
      "pre-tool-use.mjs",
      {
        toolCall: {
          name: "cm_execute",
          args: {
            code: 'await workspace.exec({ command: "npm", args: ["test"] });',
          },
        },
        cwd: iso.workspaceDir,
      },
      iso
    );
    assert.equal(execRes.exitCode, 0);
    const execParsed = execRes.json();
    assert.ok(["ask", "force_ask", "deny"].includes(execParsed.decision), `Expected ask/force_ask/deny for workspace.exec, got ${JSON.stringify(execParsed)}`);
  });

  it("T1-F14-05: rules/AGENTS.md, skills/code-mode/SKILL.md, references, and agents/code-mode-doctor.md meet structure & short-task discipline", () => {
    const agentsMd = readRepoText("rules/AGENTS.md");
    assert.ok(Buffer.byteLength(agentsMd, "utf8") < 3072, "rules/AGENTS.md must be < 3 KB");
    assert.match(agentsMd, /1[–-]2|simple|native/i, "rules/AGENTS.md should instruct keeping 1-2 simple calls native");
    assert.match(agentsMd, /cm_search/i);
    assert.match(agentsMd, /cm_execute/i);

    const skillMd = readRepoText("skills/code-mode/SKILL.md");
    assert.match(skillMd, /^---\r?\n[\s\S]*?\r?\n---/, "SKILL.md must have YAML frontmatter");
    const lineCount = skillMd.split(/\r?\n/).length;
    assert.ok(lineCount < 180, `SKILL.md must be < 180 lines (found ${lineCount})`);
    assert.match(skillMd, /1[–-]2|simple|native/i, "SKILL.md should preserve short-task exemption");

    for (const refFile of [
      "skills/code-mode/references/sdk.md",
      "skills/code-mode/references/security.md",
      "skills/code-mode/references/benchmarks.md",
    ]) {
      assert.ok(fs.existsSync(resolveRepoPath(refFile)), `Missing reference doc: ${refFile}`);
      assert.ok(fs.statSync(resolveRepoPath(refFile)).size > 0, `Empty reference doc: ${refFile}`);
    }

    const doctorAgent = readRepoText("agents/code-mode-doctor.md");
    assert.match(doctorAgent, /^---\r?\n[\s\S]*?\r?\n---/, "agents/code-mode-doctor.md must have YAML frontmatter");
    assert.match(doctorAgent, /read[- ]?only|doctor|diagnos/i);
  });

  // =========================================================================
  // F15: Live aux_pane MCP App Inspector (ui/inspector.html)
  // =========================================================================

  it("T1-F15-01: ui/inspector.html is a self-contained HTML bundle under size budget with zero external CDN script/link tags", () => {
    const htmlPath = resolveRepoPath("ui/inspector.html");
    const size = fs.statSync(htmlPath).size;
    assert.ok(size > 1024 && size <= 10 * 1024 * 1024, `Unexpected ui/inspector.html size: ${size}`);
    assert.ok(size <= 500 * 1024, `Expected lean single-file ui/inspector.html <= 500 KB, got ${size}`);

    const html = fs.readFileSync(htmlPath, "utf8");
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /<style[\s>]/i);
    assert.match(html, /<script[\s>]/i);
    assert.equal(/<script[^>]+src=["']https?:\/\//i.test(html), false, "ui/inspector.html must not load external CDN scripts");
    assert.equal(/<link[^>]+href=["']https?:\/\//i.test(html), false, "ui/inspector.html must not load external CDN stylesheets");
  });

  it("T1-F15-02: ui/inspector.html bundles @modelcontextprotocol/ext-apps handshake and lifecycle handlers", () => {
    const html = readRepoText("ui/inspector.html");
    assert.match(html, /ui\/notifications\/initialized/);
    assert.match(html, /onhostcontextchanged/);
    assert.match(html, /ontoolresult/);
    assert.match(html, /callServerTool/);
  });

  it("T1-F15-03: ui/inspector.html includes UI sections/bindings for token savings, call DAG, BM25 schema explorer, and policy logs", () => {
    const html = readRepoText("ui/inspector.html");
    assert.match(html, /token/i);
    assert.match(html, /dag|trace|call/i);
    assert.match(html, /bm25|schema|search/i);
    assert.match(html, /policy/i);
    assert.match(html, /cm_inspector_snapshot/);
    assert.match(html, /cm_inspector_action/);
  });

  it("T1-F15-04: ui/inspector.html supports Antigravity host theme CSS variables and light theme", () => {
    const html = readRepoText("ui/inspector.html");
    assert.ok(html.includes("--color-background-primary"), "Missing --color-background-primary host theme CSS var");
    assert.match(html, /data-theme\s*=\s*["']?light/i, "Missing light theme selector");
  });

  it("T1-F15-05: cm_inspector_snapshot and cm_inspector_action return structured telemetry and perform BM25/store actions", async (t) => {
    const iso = createIsolatedEnv({
      preCachedSchemas: {
        demo_srv: {
          find_widgets: {
            name: "find_widgets",
            description: "Search widget catalog",
            parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          },
        },
      },
    });
    t.after(() => iso.cleanup());

    const gw = await startMcpGateway(iso);
    const toolsList = await gw.listTools();
    const actionTool = toolsList.tools.find((tool) => tool.name === "cm_inspector_action");
    assert.ok(actionTool, "cm_inspector_action must exist in tools/list");

    const execRes = await gw.callTool("cm_execute", { code: 'await kv.set("k_ui", 123); return "A".repeat(2000);', maxOutputBytes: 256 });
    const execOut = extractExecuteOutput(execRes);
    assert.equal(execOut.ok, true);

    const snap = await gw.callTool("cm_inspector_snapshot", {});
    assert.equal(snap.isError ?? false, false);
    assert.ok(snap.structuredContent && typeof snap.structuredContent === "object", "cm_inspector_snapshot must return structuredContent");

    // Inspect enum from schema if declared so test respects exact contract
    const actionEnum = actionTool.inputSchema?.properties?.action?.enum;
    const searchAction = Array.isArray(actionEnum)
      ? actionEnum.find((a) => /search/i.test(a)) || actionEnum[0]
      : "search";

    const actRes = await gw.callTool("cm_inspector_action", { action: searchAction, query: "find_widgets" });
    assert.equal(actRes.isError ?? false, false);
    assert.ok(actRes.structuredContent || actRes.rawText);
  });

  // =========================================================================
  // F16: Plugin Validation & UI/Hook Smoke Checks
  // =========================================================================

  it("T1-F16-01: node scripts/validate-plugin.mjs exits 0 on valid repository state", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("scripts/validate-plugin.mjs")], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    assert.ok(out.length > 0);
  });

  it("T1-F16-02: package.json, plugin.json, and CITATION.cff share exact version parity", () => {
    const pkg = readRepoJson("package.json");
    const pj = readRepoJson("plugin.json");
    const cff = readRepoText("CITATION.cff");
    const m = cff.match(/^version:\s*["']?([^\s"']+)["']?\s*$/m);
    assert.ok(m, "CITATION.cff must declare version:");
    assert.equal(pj.version, pkg.version);
    assert.equal(m[1], pkg.version);
  });

  it("T1-F16-03: acm doctor passes all checks and reports PASS lines", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const installRes = await runCli(["install", "--scope", "global"], iso);
    assert.equal(installRes.exitCode, 0, installRes.stderr);

    const docRes = await runCli(["doctor"], iso);
    assert.equal(docRes.exitCode, 0, `doctor failed:\n${docRes.stdout}\n${docRes.stderr}`);
    assert.match(docRes.stdout, /PASS/);
  });

  it("T1-F16-04: assets/logo.svg referenced by plugin.json.logo exists and is valid SVG", () => {
    const pj = readRepoJson("plugin.json");
    assert.ok(pj.logo, "plugin.json must specify logo");
    const logoAbs = resolveRepoPath(pj.logo);
    assert.ok(fs.existsSync(logoAbs), `Missing logo file: ${pj.logo}`);
    const svg = fs.readFileSync(logoAbs, "utf8");
    assert.match(svg, /<svg\b[^>]*>/i);
    assert.match(svg, /<\/svg>/i);
  });

  it("T1-F16-05: scripts/install.sh passes sh -n POSIX syntax check and targets Antigravity", () => {
    const installSh = resolveRepoPath("scripts/install.sh");
    assert.ok(fs.existsSync(installSh), "Missing scripts/install.sh");
    execFileSync("sh", ["-n", installSh], { stdio: "pipe" });
    const content = fs.readFileSync(installSh, "utf8");
    assert.match(content, /antigravity-code-mode/);
  });

  // =========================================================================
  // F17: Reproducible Benchmark Suite & Raw Metrics
  // =========================================================================

  it("T1-F17-01: node bench/run-bench.mjs --json executes cleanly and outputs structured JSON", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, NO_COLOR: "1" },
    });
    const parsed = JSON.parse(out);
    assert.ok(parsed && typeof parsed === "object");
  });

  it("T1-F17-02: bench/fixtures/ contains >= 50 synthetic MCP tool schemas", () => {
    const count = countFixtureToolSchemas(resolveRepoPath("bench/fixtures"));
    assert.ok(count >= 50, `Expected >= 50 synthetic MCP tool schemas in bench/fixtures/, found ${count}`);
  });

  it("T1-F17-03: benchmark reports concrete positive naive-vs-code-mode context token reduction", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    const parsed = JSON.parse(out);
    const reductionNums = findNumbersByKeyPattern(parsed, /(reduction|savings|saved).*?(pct|percent|ratio|tokens)?|tokenReduction/i);
    const naiveNums = findNumbersByKeyPattern(parsed, /naive.*token/i);
    const cmNums = findNumbersByKeyPattern(parsed, /(codeMode|code_mode|acm).*token/i);

    assert.ok(reductionNums.some((x) => x.value > 0), `Expected positive token reduction metric in benchmark JSON: ${out.slice(0, 500)}`);
    if (naiveNums.length > 0 && cmNums.length > 0) {
      assert.ok(naiveNums[0].value > cmNums[0].value, "Naive tokens must exceed Code Mode tokens");
    }
  });

  it("T1-F17-04: benchmark measures LLM round-trip reduction on multi-tool workflows", () => {
    const out = execFileSync(process.execPath, [resolveRepoPath("bench/run-bench.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
    });
    const parsed = JSON.parse(out);
    const roundTrips = findNumbersByKeyPattern(parsed, /round.?trip|turns/i);
    assert.ok(roundTrips.length > 0, "Benchmark JSON must report round-trip / turn counts");
    const naiveRt = findNumbersByKeyPattern(parsed, /naive.*(round|turn)/i);
    const cmRt = findNumbersByKeyPattern(parsed, /(codeMode|code_mode|acm).*(round|turn)/i);
    if (naiveRt.length > 0 && cmRt.length > 0) {
      assert.ok(cmRt[0].value < naiveRt[0].value, "Code Mode round-trips must be fewer than naive round-trips");
    }
  });

  it("T1-F17-05: acm bench --json delegates cleanly to the benchmark suite", async (t) => {
    const iso = createIsolatedEnv();
    t.after(() => iso.cleanup());

    const res = await runCli(["bench", "--json"], iso, { timeoutMs: 30000 });
    assert.equal(res.exitCode, 0, `acm bench failed: ${res.stderr}`);
    const parsed = res.json();
    assert.ok(parsed && typeof parsed === "object");
  });

  // =========================================================================
  // F18: Docs, Citations & Notices
  // =========================================================================

  it("T1-F18-01: LICENSE, THIRD_PARTY_NOTICES.md, CHANGELOG.md, and CONTRIBUTING.md exist and are non-empty", () => {
    const license = readRepoText("LICENSE");
    assert.match(license, /MIT License/i);

    const notices = readRepoText("THIRD_PARTY_NOTICES.md");
    assert.match(notices, /QuickJS/i);
    assert.match(notices, /modelcontextprotocol\/sdk/i);
    assert.match(notices, /ext-apps/i);
    assert.match(notices, /sucrase/i);

    assert.ok(readRepoText("CHANGELOG.md").trim().length > 20);
    assert.ok(readRepoText("CONTRIBUTING.md").trim().length > 20);
  });

  it("T1-F18-02: CITATION.cff is valid CFF 1.2.0 matching package.json version", () => {
    const pkg = readRepoJson("package.json");
    const cff = readRepoText("CITATION.cff");
    assert.match(cff, /^cff-version:\s*1\.2\.0\s*$/m);
    assert.match(cff, /^title:\s*.+/m);
    assert.match(cff, new RegExp(`^version:\\s*["']?${pkg.version.replaceAll(".", "\\.")}["']?\\s*$`, "m"));
  });

  it("T1-F18-03: README.md contains non-affiliation note, mermaid diagram, comparison table, bench command, and BibTeX", () => {
    const readme = readRepoText("README.md");
    assert.match(readme, /not affiliated|unofficial/i);
    assert.match(readme, /```mermaid/i);
    assert.match(readme, /\|.*\|.*\|/);
    assert.match(readme, /bench/i);
    assert.match(readme, /@(software|misc|article)\{/i);
  });

  it("T1-F18-04: docs/ARCHITECTURE.md, SECURITY.md, BENCHMARKS.md, and RELEASE_AND_SEO_CHECKLIST.md exist and are substantial", () => {
    for (const rel of [
      "docs/ARCHITECTURE.md",
      "docs/SECURITY.md",
      "docs/BENCHMARKS.md",
      "docs/RELEASE_AND_SEO_CHECKLIST.md",
    ]) {
      const text = readRepoText(rel);
      assert.ok(text.trim().length > 200, `Doc ${rel} appears incomplete`);
    }
  });

  it("T1-F18-05: docs/BENCHMARKS.md and README.md include reproducible benchmark commands and measured numbers", () => {
    const benchDoc = readRepoText("docs/BENCHMARKS.md");
    const readme = readRepoText("README.md");
    assert.match(benchDoc, /run-bench\.mjs|acm bench|npm run bench/);
    assert.match(benchDoc, /\d+(\.\d+)?%/);
    assert.match(readme, /run-bench\.mjs|acm bench|npm run bench/);
    assert.match(readme, /\d+(\.\d+)?%/);
  });

  // =========================================================================
  // F19: GitHub Pages SEO/GEO Site, llms.txt & Social Assets
  // =========================================================================

  it("T1-F19-01: site/index.html contains canonical URL, llms.txt alternate link, OG/Twitter tags, and interactive calculator", () => {
    const html = readRepoText("site/index.html");
    assert.match(html, /<link[^>]+rel=["']canonical["'][^>]+href=["']https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\/["']/i);
    assert.match(html, /<link[^>]+rel=["']alternate["'][^>]+type=["']text\/markdown["'][^>]+llms\.txt/i);
    assert.match(html, /property=["']og:title["']/i);
    assert.match(html, /property=["']og:description["']/i);
    assert.match(html, /property=["']og:image["']/i);
    assert.match(html, /property=["']og:type["']/i);
    assert.match(html, /name=["']twitter:card["']/i);
    assert.match(html, /<input[^>]+type=["']range["']|calculator/i);
  });

  it("T1-F19-02: site/index.html embeds valid @graph JSON-LD with SoftwareApplication, SoftwareSourceCode, FAQPage, and Person", () => {
    const html = readRepoText("site/index.html");
    const blocks = parseJsonLdBlocks(html);
    assert.ok(blocks.length >= 1, "Expected at least one application/ld+json script in site/index.html");
    const types = collectJsonLdTypes(blocks);
    for (const reqType of ["SoftwareApplication", "SoftwareSourceCode", "FAQPage", "Person"]) {
      assert.ok(types.has(reqType), `JSON-LD @graph missing required type: ${reqType}`);
    }
  });

  it("T1-F19-03: site/robots.txt, site/sitemap.xml, site/llms.txt, llms.txt, and llms-full.txt exist and are well-formed", () => {
    const robots = readRepoText("site/robots.txt");
    assert.match(robots, /Sitemap:\s*https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\/sitemap\.xml/i);

    const sitemap = readRepoText("site/sitemap.xml");
    assert.match(sitemap, /<urlset/i);
    assert.match(sitemap, /https:\/\/yunusemrejs\.github\.io\/antigravity-code-mode\//);

    const siteLlms = readRepoText("site/llms.txt");
    const rootLlms = readRepoText("llms.txt");
    const rootLlmsFull = readRepoText("llms-full.txt");
    assert.ok(siteLlms.length > 100);
    assert.ok(rootLlms.length > 100);
    assert.ok(rootLlmsFull.length > rootLlms.length);
  });

  it("T1-F19-04: docs/assets/social-preview.svg and social-preview.png exist and PNG has valid header and dimensions", () => {
    const svg = readRepoText("docs/assets/social-preview.svg");
    assert.match(svg, /<svg\b[^>]*>/i);
    assert.match(svg, /<\/svg>/i);

    const dims = readPngDimensions(resolveRepoPath("docs/assets/social-preview.png"));
    assert.ok(dims.width >= 1200 && dims.height >= 630, `Unexpected social-preview.png dimensions: ${dims.width}x${dims.height}`);
  });

  it("T1-F19-05: .github workflows (ci, release, pages) and issue templates exist and reference valid targets", () => {
    const ci = readRepoText(".github/workflows/ci.yml");
    assert.match(ci, /validate-plugin\.mjs|npm run validate/);
    assert.match(ci, /npm pack --dry-run|pack:check/);

    const release = readRepoText(".github/workflows/release.yml");
    assert.match(release, /id-token:\s*write/);
    assert.match(release, /--provenance/);

    const pages = readRepoText(".github/workflows/pages.yml");
    assert.match(pages, /site/);

    assert.ok(readRepoText(".github/ISSUE_TEMPLATE/bug_report.md").length > 20);
    assert.ok(readRepoText(".github/ISSUE_TEMPLATE/feature_request.md").length > 20);
  });
});
