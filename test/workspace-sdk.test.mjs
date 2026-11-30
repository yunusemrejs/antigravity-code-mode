import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createWorkspaceSdk } from "../src/workspace/sdk.mjs";

describe("Workspace SDK (read, glob, grep, edit, exec)", () => {
  let tmpBase;
  let workspaceDir;
  let outsideDir;

  before(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "acm-sdk-test-"));
    workspaceDir = path.join(tmpBase, "ws");
    outsideDir = path.join(tmpBase, "out");
    fs.mkdirSync(path.join(workspaceDir, "src", "nested"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(
      path.join(workspaceDir, "src", "app.ts"),
      "line1\nline2 secret=ghp_1234567890abcdef1234567890\nline3\nline4\n",
    );
    fs.writeFileSync(path.join(workspaceDir, "src", "nested", "util.js"), "export const ok = 1;\n");
    fs.writeFileSync(path.join(workspaceDir, ".env"), "API_KEY=sk-proj-1234567890abcdef123456\n");
    fs.writeFileSync(path.join(workspaceDir, ".env.example"), "APP_PORT=3000\nAPI_KEY=example\n");
    fs.writeFileSync(path.join(workspaceDir, "bin.dat"), Buffer.from([0x41, 0x00, 0x42, 0x43]));
    fs.writeFileSync(path.join(outsideDir, "outside.txt"), "secret-outside\n");
    fs.symlinkSync(
      path.join(outsideDir, "outside.txt"),
      path.join(workspaceDir, "src", "escape.js"),
    );
  });

  after(() => {
    if (tmpBase) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("read slices lines, enforces maxBytes, rejects binary, and redacts secrets", async () => {
    const sdk = createWorkspaceSdk({ workspaceRoot: workspaceDir, mode: "readonly" });

    const full = await sdk.read({ path: "src/app.ts" });
    assert.equal(full.path, "src/app.ts");
    assert.equal(full.truncated, false);
    assert.ok(!full.content.includes("ghp_1234567890"));
    assert.ok(full.content.includes("[REDACTED:GITHUB_TOKEN]"));

    const sliced = await sdk.read({ path: "src/app.ts", startLine: 2, endLine: 3 });
    assert.equal(sliced.truncated, false);
    assert.equal(sliced.content.split("\n").length, 2);

    const capped = await sdk.read({ path: "src/app.ts", maxBytes: 10 });
    assert.equal(capped.truncated, true);
    assert.ok(capped.content.length <= 10);

    await assert.rejects(() => sdk.read({ path: "bin.dat" }), { code: "ERR_BINARY_FILE" });
    await assert.rejects(() => sdk.read({ path: ".env" }), { code: "POLICY_DENIED" });
    const ex = await sdk.read({ path: ".env.example" });
    assert.ok(ex.content.includes("APP_PORT=3000"));
    assert.ok(ex.content.includes("API_KEY=[REDACTED]"));
  });

  it("glob matches files with **, excludes .env and escaping symlinks, and respects maxResults", async () => {
    const sdk = createWorkspaceSdk({ workspaceRoot: workspaceDir, mode: "readonly" });

    const all = await sdk.glob({ pattern: "**/*" });
    assert.ok(all.matches.includes("src/app.ts"));
    assert.ok(all.matches.includes("src/nested/util.js"));
    assert.ok(all.matches.includes(".env.example"));
    assert.equal(all.matches.includes(".env"), false);
    assert.equal(all.matches.includes("src/escape.js"), false);

    const limited = await sdk.glob({ pattern: "**/*", maxResults: 2 });
    assert.equal(limited.matches.length, 2);
    assert.equal(limited.truncated, true);

    await assert.rejects(
      () => sdk.glob({ pattern: "[z-a]" }),
      { code: "ERR_INVALID_GLOB" },
    );
  });

  it("grep searches lines, skips binary/sensitive files, and redacts secrets", async () => {
    const sdk = createWorkspaceSdk({
      workspaceRoot: workspaceDir,
      mode: "readonly",
      maxToolCalls: 100,
    });

    const res = await sdk.grep({ pattern: "SECRET|const", ignoreCase: true });
    assert.ok(res.matches.some((m) => m.path === "src/app.ts" && m.line === 2));
    assert.ok(res.matches.some((m) => m.path === "src/nested/util.js" && m.line === 1));
    assert.equal(
      res.matches.some((m) => m.path === ".env"),
      false,
    );
    for (const m of res.matches) {
      assert.ok(!m.text.includes("ghp_1234567890"));
    }

    // Reject exponential & polynomial ReDoS patterns statically in <50ms without hanging host
    fs.writeFileSync(path.join(workspaceDir, "redos.txt"), `${"a".repeat(30)}\n`);
    for (const unsafePattern of [
      "^(a+)+!$",
      "(a*)*$",
      "(a|a)+$",
      "(.*)+!$",
      "([a-z]+)+$",
      "(a)\\1+",
      "^((a|a))+!$",
      "(?:(a|a))+!$",
      "^([b-d]|[c-e])+!$",
      "([\\u00e9]|[\\u00e9]b)+!$",
      "a+[a-z]+[a-z0-9]+[a-z_]+!$",
      ".*.?.*.?.*.?.*!$",
      ".*[a-z]+.*[a-z]+.*[a-z]+!$",
      "^a+(?:[a-z]+)?(?:[a-z0-9]+)?(?:[a-z_]+)?(?:[a-zA-Z]+)?!$",
      "^a+(?:[a-z]+){0,1}[a-z0-9]+!$",
      "^a+(?:[a-z]+){1}[a-z0-9]+[a-z_]+!$",
      "^a+(?:[a-z]+){1,1}[a-z0-9]+[a-z_]+!$",
      "^a+(?:[a-z]+|x)?[a-z0-9]+!$",
      "^a+(?:[a-z]+|x){1}[a-z0-9]+!$",
      "^a+(?:a+){1}!$",
      "^a+(?i:[a-z]+)(?i:[a-z0-9]+)(?i:[a-z_]+)!$",
      "^a+(?i:[A-Z]+)(?i:[A-Z0-9]+)(?i:[A-Z_]+)!$",
      "(?i:a|A)+!$",
    ]) {
      const started = performance.now();
      await assert.rejects(
        () => sdk.grep({ pattern: unsafePattern, path: "redos.txt" }),
        { code: "ERR_UNSAFE_REGEX" },
      );
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 50, `Unsafe regex ${unsafePattern} took ${elapsed}ms`);
    }

    // Worker-isolated multi-quantifier regex timeout does not freeze host event loop
    fs.writeFileSync(path.join(workspaceDir, "quad-redos.txt"), `${"a".repeat(50000)}\n`);
    let workerTicks = 0;
    const workerTimer = setInterval(() => {
      workerTicks += 1;
    }, 10);
    const quadStarted = performance.now();
    await assert.rejects(
      () => sdk.grep({ pattern: "^a+[a-z]+!$", path: "quad-redos.txt", timeoutMs: 80 }),
      { code: "ERR_GREP_TIMEOUT" },
    );
    clearInterval(workerTimer);
    const quadElapsed = performance.now() - quadStarted;
    assert.ok(quadElapsed < 250, `Worker grep timeout took too long: ${quadElapsed}ms`);
    assert.ok(workerTicks >= 2, `Expected non-blocking host event loop ticks >= 2, got ${workerTicks}`);

    // Safe regexes with character classes / disjoint alternations / code patterns remain allowed
    const safeAlt = await sdk.grep({ pattern: "(?:line1|line3)", path: "src/app.ts" });
    assert.equal(safeAlt.matches.length, 2);
    const safeCharClass = await sdk.grep({ pattern: "[*+()]+", path: "src/nested/util.js" });
    assert.equal(safeCharClass.matches.length, 0);
    fs.writeFileSync(path.join(workspaceDir, "fn.js"), "function hello(x) { return x; }\n");
    const safeFn = await sdk.grep({ pattern: "function\\s+.*\\(", path: "fn.js" });
    assert.equal(safeFn.matches.length, 1);
    fs.writeFileSync(
      path.join(workspaceDir, "imports.js"),
      'import { x } from "pkg";\nfoo 1 bar 2 baz\n',
    );
    const safeImp = await sdk.grep({ pattern: "import\\s+.*from\\s+.*['\"]", path: "imports.js" });
    assert.equal(safeImp.matches.length, 1);
    const safeLit = await sdk.grep({ pattern: "foo.*bar.*baz", path: "imports.js" });
    assert.equal(safeLit.matches.length, 1);
    const safeBounded = await sdk.grep({ pattern: "(?:foo|bar){1,2}\\s+.*\\(", path: "fn.js" });
    assert.equal(safeBounded.matches.length, 0);

    // Per-grep wall-clock deadline (ERR_GREP_TIMEOUT) on large corpus with event-loop yield
    const bigDir = path.join(workspaceDir, "big-grep");
    fs.mkdirSync(bigDir, { recursive: true });
    const chunk = `${"hello world line content with searchable text\n".repeat(4000)}`;
    for (let k = 0; k < 160; k += 1) {
      fs.writeFileSync(path.join(bigDir, `f-${k}.txt`), chunk);
    }
    await assert.rejects(
      () => sdk.grep({ pattern: "never-matches-xyz", path: "big-grep", timeoutMs: 20 }),
      { code: "ERR_GREP_TIMEOUT" },
    );
  });

  it("edit enforces readonly denial, supports atomic create/target-replacement, and no-ops", async () => {
    const roSdk = createWorkspaceSdk({ workspaceRoot: workspaceDir, mode: "readonly" });
    await assert.rejects(
      () => roSdk.edit({ path: "new.txt", content: "hi", create: true }),
      { code: "POLICY_DENIED" },
    );

    const rwSdk = createWorkspaceSdk({ workspaceRoot: workspaceDir, mode: "readwrite" });
    const created = await rwSdk.edit({
      path: "created/sub/file.txt",
      content: "alpha\nbeta\n",
      create: true,
    });
    assert.equal(created.changed, true);
    assert.ok(created.bytesWritten > 0);

    const noop = await rwSdk.edit({
      path: "created/sub/file.txt",
      content: "alpha\nbeta\n",
    });
    assert.equal(noop.changed, false);
    assert.equal(noop.bytesWritten, 0);

    const replaced = await rwSdk.edit({
      path: "created/sub/file.txt",
      target: "beta",
      replacement: "gamma",
    });
    assert.equal(replaced.changed, true);
    assert.equal(
      fs.readFileSync(path.join(workspaceDir, "created/sub/file.txt"), "utf8"),
      "alpha\ngamma\n",
    );

    await assert.rejects(
      () => rwSdk.edit({ path: "created/sub/file.txt", target: "missing", replacement: "x" }),
      { code: "ERR_TARGET_NOT_FOUND" },
    );
  });

  it("exec enforces readonly denial, sanitized env (no CSRF/secrets), timeout, and redaction", async () => {
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "csrf_secret_child_test_value";
    try {
      fs.writeFileSync(
        path.join(workspaceDir, "exec-env.mjs"),
        "console.log(JSON.stringify({ csrf: process.env.ANTIGRAVITY_CSRF_TOKEN || null, token: 'ghp_1234567890abcdef1234567890' }));\n",
      );
      fs.writeFileSync(
        path.join(workspaceDir, "exec-sleep.mjs"),
        "setTimeout(() => {}, 5000);\n",
      );

      const roSdk = createWorkspaceSdk({ workspaceRoot: workspaceDir, mode: "readonly" });
      await assert.rejects(
        () => roSdk.exec({ command: process.execPath, args: ["exec-env.mjs"] }),
        { code: "POLICY_DENIED" },
      );

      const rwSdk = createWorkspaceSdk({ workspaceRoot: workspaceDir, mode: "readwrite" });
      const envRes = await rwSdk.exec({
        command: process.execPath,
        args: ["exec-env.mjs"],
      });
      assert.equal(envRes.exitCode, 0);
      assert.equal(envRes.timedOut, false);
      assert.ok(envRes.stdout.includes('"csrf":null'));
      assert.ok(!envRes.stdout.includes("ghp_1234567890"));

      const timeoutRes = await rwSdk.exec({
        command: process.execPath,
        args: ["exec-sleep.mjs"],
        timeoutMs: 80,
      });
      assert.equal(timeoutRes.timedOut, true);

      // AbortSignal & remainingTimeoutMs termination on child process
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const abortStart = performance.now();
      const abortRes = await rwSdk.exec(
        { command: process.execPath, args: ["exec-sleep.mjs"], timeoutMs: 5000 },
        { signal: ac.signal, remainingTimeoutMs: 4000 },
      );
      const abortElapsed = performance.now() - abortStart;
      assert.equal(abortRes.timedOut, true);
      assert.ok(abortElapsed < 400, `Aborted exec took ${abortElapsed}ms`);
    } finally {
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    }
  });
});
