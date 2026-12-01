import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

function runNodeAsync(scriptPath, args, opts) {
  return new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, ...args], opts, (error, stdout, stderr) => {
      resolve({
        status: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      });
    });
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acm-m3-test-"));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(home, ".gemini", "config", "plugins"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity", "mcp"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return {
    root,
    home,
    dataDir,
    workspace,
    env(extra = {}) {
      return {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ANTIGRAVITY_APP_DATA_DIR: path.join(home, ".gemini", "antigravity"),
        ACM_DATA_DIR: dataDir,
        ACM_PLUGIN_DATA: dataDir,
        ACM_PLUGIN_ROOT: REPO_ROOT,
        NO_COLOR: "1",
        ...extra,
      };
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("M3: Build, Plugin Manifests, CLI, Hooks & Inspector UI", () => {
  it("validate-plugin.mjs passes on repo and supports --json", () => {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/validate-plugin.mjs"), "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `validate-plugin failed: ${res.stdout}\n${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 10);
  });

  it("bin/acm-node passes sh -n, resolves Node >=20, writes .node-bin-cache, and runs fast-path", { skip: process.platform === "win32" }, (t) => {
    const tmp = makeTmpHome();
    t.after(() => tmp.cleanup());

    const wrapper = path.join(REPO_ROOT, "bin/acm-node");
    execFileSync("sh", ["-n", wrapper], { stdio: "pipe" });

    const nodeDir = path.dirname(process.execPath);
    const out1 = execFileSync("sh", [wrapper, "-e", "console.log('ok1')"], {
      encoding: "utf8",
      env: tmp.env({ PATH: `${nodeDir}:/usr/bin:/bin`, ACM_NODE_BIN: "" }),
    });
    assert.equal(out1.trim(), "ok1");

    const cachePath = path.join(tmp.dataDir, ".node-bin-cache");
    assert.ok(fs.existsSync(cachePath));

    const out2 = execFileSync("sh", [wrapper, "-e", "console.log('ok2')"], {
      encoding: "utf8",
      env: tmp.env({ PATH: "/usr/bin:/bin", ACM_NODE_BIN: "" }),
    });
    assert.equal(out2.trim(), "ok2");
  });

  it("hooks/pre-tool-use.mjs always emits explicit decision and fails closed on malformed JSON", (t) => {
    const tmp = makeTmpHome();
    t.after(() => tmp.cleanup());

    const hookPath = path.join(REPO_ROOT, "hooks/pre-tool-use.mjs");
    const runHook = (stdin) =>
      spawnSync(process.execPath, [hookPath], {
        input: typeof stdin === "string" ? stdin : JSON.stringify(stdin),
        encoding: "utf8",
        env: tmp.env(),
      });

    // Malformed payloads -> fail closed with explicit decision
    for (const bad of ["", "{broken", "null", "[]"]) {
      const r = runHook(bad);
      assert.equal(r.status, 0);
      const out = JSON.parse(r.stdout);
      assert.equal(out.decision, "deny");
    }

    // Native tool -> fast allow
    const nativeRes = runHook({ toolCall: { name: "read_file", args: { Path: "/tmp/a" } } });
    assert.equal(nativeRes.status, 0);
    assert.equal(JSON.parse(nativeRes.stdout).decision, "allow");

    // Readonly cm_execute -> allow
    const roRes = runHook({
      toolCall: { name: "cm_execute", args: { mode: "readonly", code: "return await workspace.glob({ pattern: '*.mjs' });" } },
    });
    assert.equal(roRes.status, 0);
    assert.equal(JSON.parse(roRes.stdout).decision, "allow");

    // Readwrite cm_execute -> ask
    const rwRes = runHook({
      toolCall: { name: "mcp_code-mode_cm_execute", args: { mode: "readwrite", code: "return 1;" } },
    });
    assert.equal(rwRes.status, 0);
    assert.equal(JSON.parse(rwRes.stdout).decision, "ask");

    // Irregular spacing around workspace.exec -> ask
    const execRes = runHook({
      toolCall: { name: "cm_execute", args: { code: 'await workspace . exec({ command: "ls" });' } },
    });
    assert.equal(execRes.status, 0);
    assert.equal(JSON.parse(execRes.stdout).decision, "ask");
  });

  it("hooks/session-start.mjs emits valid SessionStart JSON and counts cached schemas", (t) => {
    const tmp = makeTmpHome();
    t.after(() => tmp.cleanup());

    const srvDir = path.join(tmp.home, ".gemini", "antigravity", "mcp", "demo_srv");
    fs.mkdirSync(srvDir, { recursive: true });
    fs.writeFileSync(path.join(srvDir, "ping.json"), JSON.stringify({ name: "ping" }), "utf8");

    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "hooks/session-start.mjs")], {
      input: JSON.stringify({ cwd: tmp.workspace, workspacePaths: [tmp.workspace] }),
      encoding: "utf8",
      env: tmp.env(),
    });
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1);
    assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /1 MCP server/);
    assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /1 cached tool schema/);

    // Corrupt stdin still exits 0 with valid JSON
    const rBad = spawnSync(process.execPath, [path.join(REPO_ROOT, "hooks/session-start.mjs")], {
      input: "{corrupt",
      encoding: "utf8",
      env: tmp.env(),
    });
    assert.equal(rBad.status, 0);
    assert.ok(JSON.parse(rBad.stdout));
  });

  it("bin/cli.mjs install, RefreshMcpServers, doctor, status, symlink, dry-run, and uninstall", async (t) => {
    const tmp = makeTmpHome();
    t.after(() => tmp.cleanup());

    const lsRequests = [];
    const csrf = "unit-csrf-secret";
    const server = http.createServer((req, res) => {
      lsRequests.push({
        method: req.method,
        url: req.url,
        token: req.headers["x-codeium-csrf-token"],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(() => resolve())));
    const port = server.address().port;

    const cli = path.join(REPO_ROOT, "bin/cli.mjs");
    const run = (args, extraEnv = {}) =>
      runNodeAsync(cli, args, {
        cwd: tmp.workspace,
        encoding: "utf8",
        env: tmp.env(extraEnv),
      });

    // Dry-run writes nothing
    const dry = await run(["install", "--scope", "global", "--dry-run", "--json"]);
    assert.equal(dry.status, 0, dry.stderr);
    const dest = path.join(tmp.home, ".gemini", "config", "plugins", "antigravity-code-mode");
    assert.equal(fs.existsSync(dest), false);

    // Real install + LS refresh
    const inst = await run(["install", "--scope", "global", "--json"], {
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: csrf,
    });
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(JSON.parse(inst.stdout).ok, true);
    assert.ok(fs.existsSync(path.join(dest, "plugin.json")));
    assert.ok(fs.existsSync(path.join(dest, "dist/quickjs.wasm")));
    assert.ok(fs.existsSync(path.join(dest, "ui/inspector.html")));
    assert.equal(fs.existsSync(path.join(dest, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(dest, "src")), false);
    assert.equal(lsRequests.length, 1);
    assert.equal(lsRequests[0].url, "/exa.language_server_pb.LanguageServerService/RefreshMcpServers");
    assert.equal(lsRequests[0].token, csrf);

    // Second install without --force skips without clobbering
    const sentinel = path.join(dest, ".keep");
    fs.writeFileSync(sentinel, "1", "utf8");
    const second = await run(["install", "--scope", "global", "--json"]);
    assert.equal(second.status, 0);
    assert.equal(JSON.parse(second.stdout).skipped, true);
    assert.equal(fs.existsSync(sentinel), true);

    // Doctor passes
    const doc = await run(["doctor", "--json"]);
    assert.equal(doc.status, 0, `${doc.stdout}\n${doc.stderr}`);
    assert.equal(JSON.parse(doc.stdout).ok, true);

    // Status & detect pass
    assert.equal((await run(["status", "--json"])).status, 0);
    assert.equal((await run(["detect", "--json"])).status, 0);

    // Uninstall removes dest
    const uninst = await run(["uninstall", "--scope", "global", "--json"]);
    assert.equal(uninst.status, 0);
    assert.equal(fs.existsSync(dest), false);

    // Symlink mode + uninstall preserves repo
    const sym = await run(["install", "--scope", "workspace", "--mode", "symlink", "--json"]);
    assert.equal(sym.status, 0, sym.stderr);
    const wsDest = path.join(tmp.workspace, ".agents", "plugins", "antigravity-code-mode");
    assert.equal(fs.lstatSync(wsDest).isSymbolicLink(), true);
    assert.equal((await run(["uninstall", "--scope", "workspace", "--json"])).status, 0);
    assert.equal(fs.existsSync(wsDest), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, "plugin.json")), true);

    // Invalid subcommand & scope fail non-zero
    assert.notEqual((await run(["unknown-cmd"])).status, 0);
    assert.notEqual((await run(["install", "--scope", "bad"])).status, 0);
  });

  it("ui/inspector.html contains MCP App handshake, host theme vars, and standalone fallback", () => {
    const htmlPath = path.join(REPO_ROOT, "ui/inspector.html");
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.ok(html.length > 1024 && html.length <= 500 * 1024);
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /ui\/notifications\/initialized/);
    assert.match(html, /onhostcontextchanged/);
    assert.match(html, /ontoolresult/);
    assert.match(html, /callServerTool/);
    assert.match(html, /cm_inspector_snapshot/);
    assert.match(html, /cm_inspector_action/);
    assert.ok(html.includes("--color-background-primary"));
    assert.match(html, /data-theme\s*=\s*["']?light/i);
    assert.equal(/document\.write\s*\(/i.test(html), false);
    assert.equal(/<script[^>]+src=["']https?:\/\//i.test(html), false);
  });
});
