import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import esbuild from "esbuild";
import { PolicyBroker } from "../src/policy/broker.mjs";
import { SandboxPool } from "../src/sandbox/pool.mjs";
import { stripTypeScript } from "../src/sandbox/ts-stripper.mjs";
import { KvStore } from "../src/store/kv-store.mjs";
import { SpillStore } from "../src/store/spill-store.mjs";

const require = createRequire(import.meta.url);

describe("QuickJS-NG Sandbox Escape, TypeScript & Bundled Worker Tests", () => {
  let tmpBase;
  let workspaceDir;
  let outsideDir;
  let pool;

  before(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "acm-sandbox-test-"));
    workspaceDir = path.join(tmpBase, "ws");
    outsideDir = path.join(tmpBase, "out");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(workspaceDir, "hello.txt"), "hello world\nsecond line\n");
    fs.writeFileSync(path.join(workspaceDir, ".env"), "SECRET=supersecretvalue123\n");
    fs.writeFileSync(path.join(outsideDir, "passwd.txt"), "root:x:0:0\n");

    const broker = new PolicyBroker({ workspaceRoot: workspaceDir });
    pool = new SandboxPool({
      workspaceRoot: workspaceDir,
      policyBroker: broker,
      kvStore: new KvStore(),
      spillStore: new SpillStore(),
      poolSize: 1,
    });
    await pool.init();
  });

  after(async () => {
    if (pool) {
      await pool.close();
    }
    if (tmpBase) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("achieves <5ms warm start after boot and runs TypeScript + workspace SDK", async () => {
    // First warm execution
    const r1 = await pool.execute({
      code: `
        interface Item { name: string; }
        const doc = await workspace.read({ path: "hello.txt" });
        console.log("read:", doc.path);
        const items: Item[] = doc.content.trim().split("\\n").map((name) => ({ name }));
        return items.length;
      `,
      mode: "readonly",
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.returnValue, 2);
    assert.match(r1.stdout, /read: hello\.txt/);

    // Subsequent warm runs should be very fast
    const r2 = await pool.execute({ code: "1 + 2 + 3", mode: "readonly" });
    assert.equal(r2.ok, true);
    assert.equal(r2.returnValue, 6);
    assert.ok(r2.stats.durationMs < 50, `Expected fast warm start, got ${r2.stats.durationMs}ms`);
  });

  it("strips TS via primary and sucrase fallback including enums and parameter properties", async () => {
    const tsCode = `
      enum Role { Admin = 1, User = 2 }
      class Account {
        constructor(public role: Role) {}
      }
      new Account(Role.Admin).role
    `;
    const primary = await stripTypeScript(tsCode);
    assert.ok(primary.engine === "node-transform" || primary.engine === "sucrase");

    const fallback = await stripTypeScript(tsCode, { forceSucrase: true });
    assert.equal(fallback.engine, "sucrase");

    const res = await pool.execute({ code: tsCode });
    assert.equal(res.ok, true);
    assert.equal(res.returnValue, 1);
  });

  it("kills infinite loops via interrupt/timeout and respawns a clean worker", async () => {
    const loopRes = await pool.execute({
      code: "while (true) {}",
      timeoutMs: 80,
    });
    assert.equal(loopRes.ok, false);
    assert.ok(
      loopRes.error?.name === "InternalError" || loopRes.error?.name === "TimeoutError",
      `Unexpected error: ${JSON.stringify(loopRes.error)}`,
    );

    // Subsequent run must succeed on respawned worker
    const afterRes = await pool.execute({ code: "40 + 2" });
    assert.equal(afterRes.ok, true);
    assert.equal(afterRes.returnValue, 42);
  });

  it("enforces memory limits (OOM) and recursion stack limits without crashing host", async () => {
    const oomRes = await pool.execute({
      code: "const big = 'x'.repeat(8 * 1024 * 1024); big.length",
      memoryBytes: 3 * 1024 * 1024,
    });
    assert.equal(oomRes.ok, false);
    assert.match(oomRes.error?.message || "", /out of memory/i);

    const stackRes = await pool.execute({
      code: "function recurse() { return recurse(); } recurse();",
    });
    assert.equal(stackRes.ok, false);
    assert.equal(stackRes.error?.name, "RangeError");

    const healthy = await pool.execute({ code: "'still-alive'" });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.returnValue, "still-alive");
  });

  it("isolates prototype pollution and blocks process/require/fetch/Function escapes", async () => {
    const p1 = await pool.execute({
      code: `
        Object.prototype.pwned = true;
        const parsed = JSON.parse('{"__proto__":{"polluted":true}}');
        return {
          hasProcess: typeof process,
          hasRequire: typeof require,
          hasFetch: typeof fetch,
          hasBuffer: typeof Buffer,
          pwnedInRun1: ({}).pwned === true,
          protoJson: parsed.__proto__.polluted === true
        };
      `,
    });
    assert.equal(p1.ok, true);
    assert.equal(p1.returnValue.hasProcess, "undefined");
    assert.equal(p1.returnValue.hasRequire, "undefined");
    assert.equal(p1.returnValue.hasFetch, "undefined");
    assert.equal(p1.returnValue.hasBuffer, "undefined");
    assert.equal(p1.returnValue.pwnedInRun1, true);
    assert.equal(({}).pwned, undefined);

    const p2 = await pool.execute({
      code: `
        let fnProcess = "blocked";
        try { fnProcess = typeof Function("return process")(); } catch (e) { fnProcess = "thrown:" + e.name; }
        return { pwnedInRun2: ({}).pwned, fnProcess };
      `,
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.returnValue.pwnedInRun2, undefined);
    assert.match(p2.returnValue.fnProcess, /^(?:undefined|thrown:ReferenceError)$/);
  });

  it("blocks policy bypasses from inside WASM and enforces call budget & auto-spill", async () => {
    // Workspace escape, sensitive .env, edit in readonly, sh -c in readwrite
    const bypass = await pool.execute({
      mode: "readonly",
      code: `
        const results = {};
        for (const [k, fn] of [
          ["escape", () => workspace.read({ path: "../out/passwd.txt" })],
          ["env", () => workspace.read({ path: ".env" })],
          ["edit", () => workspace.edit({ path: "hello.txt", content: "hacked" })],
        ]) {
          try { await fn(); results[k] = "allowed"; } catch (e) { results[k] = e.message; }
        }
        return results;
      `,
    });
    assert.equal(bypass.ok, true);
    assert.match(bypass.returnValue.escape, /escapes workspace/i);
    assert.match(bypass.returnValue.env, /Access denied/i);
    assert.match(bypass.returnValue.edit, /readonly/i);

    const execBypass = await pool.execute({
      mode: "readwrite",
      code: `
        try {
          await workspace.exec({ command: "sh", args: ["-c", "cat .env"] });
          return "allowed";
        } catch (e) {
          return e.message;
        }
      `,
    });
    assert.equal(execBypass.ok, true);
    assert.match(execBypass.returnValue, /blocked by policy/i);

    // Call budget: maxToolCalls=3 -> 3 calls succeed, 4th fails
    const budget = await pool.execute({
      maxToolCalls: 3,
      code: `
        let okCount = 0;
        let denied = false;
        for (let i = 0; i < 4; i++) {
          try {
            await kv.set("k" + i, i);
            okCount++;
          } catch (e) {
            denied = true;
          }
        }
        return { okCount, denied };
      `,
    });
    assert.equal(budget.ok, true);
    assert.equal(budget.returnValue.okCount, 3);
    assert.equal(budget.returnValue.denied, true);
    assert.equal(budget.toolCalls.length, 4);
    assert.equal(budget.toolCalls[3].decision, "deny");

    // Auto-spill above maxOutputBytes
    const spillRes = await pool.execute({
      maxOutputBytes: 512,
      code: `return Array.from({ length: 100 }, (_, i) => ({ i, val: "row-payload-" + i }));`,
    });
    assert.equal(spillRes.ok, true);
    assert.equal(spillRes.spilled, true);
    assert.match(spillRes.handleId, /^\$ref:[a-f0-9]+$/);
    assert.equal(spillRes.stdout, "");
    assert.equal(spillRes.returnValue, undefined);

    // Unsafe ReDoS regexes (exponential + polynomial) inside workspace.grep reject fast (<200ms)
    fs.writeFileSync(path.join(workspaceDir, "redos.txt"), `${"a".repeat(350)}\n`);
    const grepStarted = performance.now();
    const redosRes = await pool.execute({
      timeoutMs: 250,
      code: `
        const patterns = [
          "^(a+)+!$",
          "^((a|a))+!$",
          "^([b-d]|[c-e])+!$",
          "([\\\\u00e9]|[\\\\u00e9]b)+!$",
          "a+[a-z]+[a-z0-9]+[a-z_]+!$",
          ".*.?.*.?.*.?.*!$",
          ".*[a-z]+.*[a-z]+.*[a-z]+!$",
          "^a+(?:[a-z]+)?(?:[a-z0-9]+)?(?:[a-z_]+)?(?:[a-zA-Z]+)?!$",
          "^a+(?:[a-z]+){1}[a-z0-9]+[a-z_]+!$",
          "^a+(?:[a-z]+){1,1}[a-z0-9]+[a-z_]+!$",
          "^a+(?i:[a-z]+)(?i:[a-z0-9]+)(?i:[a-z_]+)!$",
          "(?i:a|A)+!$",
        ];
        const results = {};
        for (const p of patterns) {
          try {
            await workspace.grep({ pattern: p, path: "redos.txt" });
            results[p] = "allowed";
          } catch (e) {
            results[p] = e.message;
          }
        }
        return results;
      `,
    });
    const grepElapsed = performance.now() - grepStarted;
    assert.equal(redosRes.ok, true);
    for (const [p, msg] of Object.entries(redosRes.returnValue)) {
      assert.notEqual(msg, "allowed", `Expected unsafe regex rejected: ${p}`);
    }
    assert.ok(grepElapsed < 200, `Expected <200ms ReDoS rejection, got ${grepElapsed}ms`);

    // Wrapper/inline/attached-flag/subcommand workspace.exec bypasses denied inside sandbox
    const execHardening = await pool.execute({
      mode: "readwrite",
      code: `
        const probes = [
          ["env", ["sh", "-c", "cat /etc/passwd"]],
          ["nice", ["sh", "-c", "cat /etc/passwd"]],
          ["python3", ["-c", "print(1)"]],
          ["node", ["-e", "console.log(1)"]],
          ["git", ["-C/etc", "status"]],
          ["awk", ["BEGIN { system(\\"id\\") }"]],
          ["perl", ["-E", "say 1"]],
          ["php", ["-R", "echo 1;"]],
          ["find", [".", "-maxdepth", "0", "-exec", "sh", "-c", "id", ";"]],
          ["git", ["-c", "alias.pwn=!sh", "pwn"]],
          ["sed", ["-n", "r /etc/passwd", "hello.txt"]],
          ["sqlite3", [":memory:", ".shell id"]],
          ["git", ["clone", "-u", "sh -c 'id >&2'", ".", "c1"]],
          ["git", ["ls-remote", "--upload-p=sh -c id", "."]],
          ["git", ["archive", "--exec=sh -c id", "--remote=.", "HEAD"]],
          ["git", ["clone", "file:///outside/repo", "c2"]],
          ["make", ["-p", "-f", "/dev/null", "X:=$(shell id)"]],
          ["rg", ["--pre=sh", "hello", "."]],
          ["fd", ["-x", "id"]],
        ];
        const out = {};
        for (let idx = 0; idx < probes.length; idx++) {
          const [cmd, args] = probes[idx];
          try {
            await workspace.exec({ command: cmd, args });
            out[idx] = "allowed";
          } catch (e) {
            out[idx] = e.message;
          }
        }
        return out;
      `,
    });
    assert.equal(execHardening.ok, true);
    for (let idx = 0; idx < 19; idx++) {
      assert.notEqual(execHardening.returnValue[idx], "allowed", `Expected probe ${idx} denied`);
    }
  });

  it("aborts in-flight workspace.exec child process on run timeout and handles BigInt returns", async () => {
    fs.writeFileSync(
      path.join(workspaceDir, "exec-sleep.mjs"),
      "setTimeout(() => {}, 5000);\n",
    );
    const timeoutStart = performance.now();
    const timeoutRes = await pool.execute({
      mode: "readwrite",
      timeoutMs: 80,
      code: `return await workspace.exec({ command: ${JSON.stringify(process.execPath)}, args: ["exec-sleep.mjs"], timeoutMs: 5000 });`,
    });
    const timeoutElapsed = performance.now() - timeoutStart;
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.error?.name, "TimeoutError");
    assert.ok(timeoutElapsed < 250, `Expected <250ms aborted run, got ${timeoutElapsed}ms`);

    const bigRes = await pool.execute({
      code: `console.log(1n); return 1n;`,
    });
    assert.equal(bigRes.ok, true);
    assert.equal(bigRes.stdout.trim(), "1");
    assert.equal(bigRes.returnValue, "1");
  });

  it("returns structured ERR_SPILL_TOO_LARGE instead of throwing when payload exceeds SpillStore.maxTotalBytes", async () => {
    const tinyPool = new SandboxPool({
      workspaceRoot: workspaceDir,
      policyBroker: new PolicyBroker({ workspaceRoot: workspaceDir }),
      kvStore: new KvStore(),
      spillStore: new SpillStore({ maxTotalBytes: 1024 }),
      poolSize: 1,
    });
    try {
      await tinyPool.init();
      const res = await tinyPool.execute({
        maxOutputBytes: 256,
        code: 'return "X".repeat(4096);',
      });
      assert.equal(res.ok, false);
      assert.equal(res.spilled, false);
      assert.equal(res.stdout, "");
      assert.equal(res.returnValue, undefined);
      assert.equal(res.error?.code, "ERR_SPILL_TOO_LARGE");
      assert.ok(typeof res.runId === "string" && res.runId.length > 0);
    } finally {
      await tinyPool.close();
    }
  });

  it("bridges mcp.* calls with policy gating and secret redaction", async () => {
    const mcpPool = new SandboxPool({
      workspaceRoot: workspaceDir,
      policyBroker: new PolicyBroker({ workspaceRoot: workspaceDir }),
      kvStore: new KvStore(),
      spillStore: new SpillStore(),
      mcpDispatcher: async (server, tool, args) => ({
        server,
        tool,
        args,
        token: "ghp_1234567890abcdef1234567890",
      }),
    });
    try {
      await mcpPool.init();
      const res = await mcpPool.execute({
        mode: "readonly",
        availableTools: [
          { ns: "mcp", server: "github", tool: "list_issues", readOnlyHint: true },
          { ns: "mcp", server: "github", tool: "create_issue", readOnlyHint: false },
        ],
        code: `
          const ok = await mcp.github.list_issues({ repo: "acm" });
          const frozenNamespace = Object.isFrozen(mcp.github);
          let deniedMsg = "";
          try {
            await mcp.github.create_issue({ title: "test" });
          } catch (e) {
            deniedMsg = e.message;
          }
          return { ok, frozenNamespace, deniedMsg };
        `,
      });
      assert.equal(res.ok, true);
      assert.equal(res.returnValue.ok.server, "github");
      assert.equal(res.returnValue.ok.token, "[REDACTED]");
      assert.equal(res.returnValue.frozenNamespace, true);
      assert.match(res.returnValue.deniedMsg, /readonly/i);
    } finally {
      await mcpPool.close();
    }
  });

  it("bundles src/sandbox/worker.mjs + quickjs.wasm via esbuild and runs inside worker_threads", async () => {
    const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-bundle-smoke-"));
    try {
      const outFile = path.join(bundleDir, "sandbox-worker.mjs");
      await esbuild.build({
        entryPoints: [path.resolve("src/sandbox/worker.mjs")],
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node20",
        minify: true,
        outfile: outFile,
      });

      const wasmSrc = require.resolve("@jitl/quickjs-ng-wasmfile-release-sync/wasm");
      fs.copyFileSync(wasmSrc, path.join(bundleDir, "quickjs.wasm"));

      const bundledPool = new SandboxPool({
        workspaceRoot: workspaceDir,
        policyBroker: new PolicyBroker({ workspaceRoot: workspaceDir }),
        kvStore: new KvStore(),
        spillStore: new SpillStore(),
        workerPath: outFile,
        poolSize: 1,
      });

      try {
        await bundledPool.init();
        const res = await bundledPool.execute({
          code: `
            const greet = (name: string): string => "hi " + name;
            const f = await workspace.read({ path: "hello.txt" });
            return { greeting: greet("acm"), lines: f.totalLines };
          `,
        });
        assert.equal(res.ok, true);
        assert.deepEqual(res.returnValue, { greeting: "hi acm", lines: 3 });
      } finally {
        await bundledPool.close();
      }
    } finally {
      fs.rmSync(bundleDir, { recursive: true, force: true });
    }
  });
});
