import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PolicyBroker, authorizeCall } from "../src/policy/broker.mjs";
import {
  PathJailError,
  canonicalizeWorkspaceRoot,
  isInsideRoot,
  resolveJailedPath,
} from "../src/policy/path-jail.mjs";
import {
  SensitivePathError,
  assertNotSensitive,
  hasSensitiveGitConfigTokens,
  isSensitivePath,
} from "../src/policy/sensitive-paths.mjs";
import { redactSecrets, redactString, stripAnsiAndControl } from "../src/shared/redact.mjs";

describe("Path Jail, Sensitive Paths, Redact & PolicyBroker", () => {
  let tmpBase;
  let workspaceDir;
  let outsideDir;

  before(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "acm-policy-test-"));
    workspaceDir = path.join(tmpBase, "workspace");
    outsideDir = path.join(tmpBase, "outside");
    fs.mkdirSync(path.join(workspaceDir, "sub"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "safe.txt"), "hello\n");
    fs.writeFileSync(path.join(workspaceDir, ".env"), "SECRET_KEY=topsecret123\n");
    fs.writeFileSync(path.join(workspaceDir, ".env.example"), "SECRET_KEY=changeme\n");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside-secret\n");

    // Symlink escaping workspace
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(workspaceDir, "escape-link.txt"));
    // Internal symlink pointing to sensitive .env
    fs.symlinkSync(path.join(workspaceDir, ".env"), path.join(workspaceDir, "safe-alias.txt"));
    // Broken symlink
    fs.symlinkSync(path.join(outsideDir, "does-not-exist.txt"), path.join(workspaceDir, "broken-link.txt"));
    // Symlink directory escaping workspace
    fs.symlinkSync(outsideDir, path.join(workspaceDir, "escape-dir"));
  });

  after(() => {
    if (tmpBase) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("handles macOS /var vs /private/var symlink aliasing cleanly", () => {
    const realRoot = canonicalizeWorkspaceRoot(workspaceDir);
    // workspaceDir may start with /var/... while realRoot is /private/var/... on macOS
    const res = resolveJailedPath(workspaceDir, path.join(workspaceDir, "safe.txt"));
    assert.equal(res.realRoot, realRoot);
    assert.equal(res.relPath, "safe.txt");
    assert.equal(isInsideRoot(realRoot, res.resolvedPath), true);
  });

  it("blocks .. traversal, null bytes, UNC, drive paths, and ~", () => {
    assert.throws(() => resolveJailedPath(workspaceDir, "../outside/secret.txt"), (err) => {
      assert.ok(err instanceof PathJailError);
      assert.equal(err.code, "ERR_PATH_ESCAPE");
      return true;
    });
    assert.throws(() => resolveJailedPath(workspaceDir, "safe.txt\0.jpg"), {
      code: "ERR_NULL_BYTE",
    });
    assert.throws(() => resolveJailedPath(workspaceDir, "\\\\server\\share\\file"), {
      code: "ERR_INVALID_PATH",
    });
    if (process.platform !== "win32") {
      assert.throws(() => resolveJailedPath(workspaceDir, "C:\\Windows\\win.ini"), {
        code: "ERR_INVALID_PATH",
      });
    }
    assert.throws(() => resolveJailedPath(workspaceDir, "~/.ssh/id_rsa"), {
      code: "ERR_PATH_ESCAPE",
    });
  });

  it("blocks escaping symlinks, escaping dir symlinks, and broken symlinks", () => {
    assert.throws(() => resolveJailedPath(workspaceDir, "escape-link.txt"), {
      code: "ERR_SYMLINK_ESCAPE",
    });
    assert.throws(
      () => resolveJailedPath(workspaceDir, "escape-dir/new.txt", { allowNonExistent: true }),
      { code: "ERR_PATH_ESCAPE" },
    );
    assert.throws(
      () => resolveJailedPath(workspaceDir, "broken-link.txt", { allowNonExistent: true }),
      { code: "ERR_BROKEN_SYMLINK" },
    );
    // Outside non-existent path must raise ERR_PATH_ESCAPE even when allowNonExistent is false
    assert.throws(
      () => resolveJailedPath(workspaceDir, "../outside/nope.txt", { allowNonExistent: false }),
      { code: "ERR_PATH_ESCAPE" },
    );
  });

  it("detects symlink loops cleanly without hanging", () => {
    const loopA = path.join(workspaceDir, "loopA");
    const loopB = path.join(workspaceDir, "loopB");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    assert.throws(() => resolveJailedPath(workspaceDir, "loopA"), {
      code: "ERR_SYMLINK_LOOP",
    });
  });

  it("enforces sensitive path denylist and .env allowlist exceptions", () => {
    const denied = [
      ".env",
      ".env.prod",
      ".ENV",
      "~/.ssh/id_rsa",
      "~/.aws/credentials",
      "~/.gemini/antigravity/auth.json",
      "~/.gemini/config/bin/acm-helper",
      "cert.pem",
      "private.key",
      "bundle.p12",
      "store.pfx",
      "id_rsa.pub",
      "id_ed25519",
      "devices.json",
      "google_credentials.json",
      ".npmrc",
      ".netrc",
      ".envrc",
      ".docker/config.json",
      "secrets.yaml",
    ];
    for (const p of denied) {
      assert.equal(isSensitivePath(p).sensitive, true, `Expected sensitive: ${p}`);
    }

    const allowed = [
      ".env.example",
      ".env.sample",
      ".env.template",
      "src/shared/redact.mjs",
      "test/policy-jail.test.mjs",
    ];
    for (const p of allowed) {
      assert.equal(isSensitivePath(p).sensitive, false, `Expected allowed: ${p}`);
    }

    // Dual check catches internal symlink safe-alias.txt -> .env
    const jailedAlias = resolveJailedPath(workspaceDir, "safe-alias.txt");
    assert.throws(
      () => assertNotSensitive("safe-alias.txt", jailedAlias.resolvedPath),
      SensitivePathError,
    );
  });

  it("inspects .git/config for embedded tokens", () => {
    const gitDir = path.join(workspaceDir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    const gitConfig = path.join(gitDir, "config");

    fs.writeFileSync(gitConfig, '[remote "origin"]\n\turl = https://github.com/org/repo.git\n');
    assert.equal(hasSensitiveGitConfigTokens(gitConfig), false);
    assert.doesNotThrow(() => assertNotSensitive(".git/config", gitConfig));

    fs.writeFileSync(
      gitConfig,
      '[remote "origin"]\n\turl = https://user:ghp_1234567890abcdef1234567890@github.com/org/repo.git\n',
    );
    assert.equal(hasSensitiveGitConfigTokens(gitConfig), true);
    assert.throws(() => assertNotSensitive(".git/config", gitConfig), SensitivePathError);
  });

  it("redacts secrets, ANSI codes, host env tokens, circular refs, and __proto__ safely", () => {
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "csrf_live_9876543210";
    try {
      assert.equal(stripAnsiAndControl("\x1b[31mred\x1b[0m\t\n\x07ok"), "red\t\nok");

      const sample = [
        "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig12345",
        "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
        "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234",
        "npm_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234",
        "xoxb-1234567890-1234567890-abcdefgh",
        "AIzaSyDummyGoogleApiKey1234567890123",
        "AKIAIOSFODNN7EXAMPLE",
        "token=" + process.env.ANTIGRAVITY_CSRF_TOKEN,
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
      ].join("\n");

      const scrubbed = redactString(sample);
      assert.ok(!scrubbed.includes("ghp_"));
      assert.ok(!scrubbed.includes("sk-proj-"));
      assert.ok(!scrubbed.includes("npm_"));
      assert.ok(!scrubbed.includes("xoxb-"));
      assert.ok(!scrubbed.includes("AIza"));
      assert.ok(!scrubbed.includes("AKIA"));
      assert.ok(!scrubbed.includes("csrf_live_9876543210"));
      assert.ok(!scrubbed.includes("MIIEowIBAAKCAQEA"));

      // Circular + __proto__ safety
      const obj = JSON.parse('{"__proto__":{"polluted":true},"apiKey":"secretValue12345"}');
      obj.self = obj;
      const out = redactSecrets(obj);
      assert.equal(({}).polluted, undefined);
      assert.equal(out.apiKey, "[REDACTED]");
      assert.equal(out.self, "[Circular]");
    } finally {
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    }
  });

  it("enforces PolicyBroker readonly/readwrite, exec blocks, mcp rules, budgets, and audit log", () => {
    const broker = new PolicyBroker({
      workspaceRoot: workspaceDir,
      maxToolCalls: 2,
    });

    assert.equal(
      broker.authorizeCall({
        mode: "readonly",
        namespace: "workspace",
        tool: "read",
        args: { path: "safe.txt" },
        callCount: 0,
      }).allowed,
      true,
    );

    assert.equal(
      broker.authorizeCall({
        mode: "readonly",
        namespace: "workspace",
        tool: "edit",
        args: { path: "safe.txt", content: "x" },
        callCount: 0,
      }).allowed,
      false,
    );

    assert.equal(
      broker.authorizeCall({
        mode: "readonly",
        namespace: "workspace",
        tool: "exec",
        args: { command: "echo", args: ["hi"] },
        callCount: 0,
      }).allowed,
      false,
    );

    // Dangerous / shell / wrapper / inline-code / attached-flag exec denied even in readwrite
    for (const badExec of [
      { command: "sh", args: ["-c", "cat .env"] },
      { command: "bash", args: ["-lc", "id"] },
      { command: "curl", args: ["https://evil.example"] },
      { command: "cat", args: [".env"] },
      { command: "cat", args: [".ENV"] },
      { command: "cat", args: ["id_rsa"] },
      { command: "cat", args: ["devices.json"] },
      { command: "node", args: ["../outside/secret.txt"] },
      { command: "env", args: ["sh", "-c", "cat /etc/passwd"] },
      { command: "/usr/bin/env", args: ["sh", "-c", "cat /etc/passwd"] },
      { command: "nice", args: ["sh", "-c", "cat /etc/passwd"] },
      { command: "nohup", args: ["ls"] },
      { command: "timeout", args: ["5", "ls"] },
      { command: "xargs", args: ["cat"] },
      { command: "osascript", args: ["-e", "1+1"] },
      { command: "python3", args: ["-c", "print(1)"] },
      { command: "python3", args: ["-uc", "print(1)"] },
      { command: "python3", args: ["-W", "ignore", "-c", "print(1)"] },
      { command: "node", args: ["-e", "console.log(1)"] },
      { command: process.execPath, args: ["--eval=console.log(1)"] },
      { command: process.execPath, args: ["-pe", "1+1"] },
      { command: "perl", args: ["-e", "print 1"] },
      { command: "ruby", args: ["-e", "puts 1"] },
      { command: "git", args: ["-C/etc", "status"] },
      { command: "cat", args: ["-f/etc/passwd"] },
      { command: "gcc", args: ["-I../secret"] },
      { command: "tar", args: ["-xf/etc/passwd"] },
      { command: "tar", args: ["--to-command=sh", "-xf", "a.tar"] },
      { command: "tar", args: ["--use-compress-program=sh", "-cf", "a.tar", "."] },
      { command: "tar", args: ["--checkpoint-action=exec=sh", "-cf", "a.tar", "."] },
      { command: "tar", args: ["-I", "sh", "-cf", "a.tar", "."] },
      { command: "awk", args: ["BEGIN { system(\"cat /etc/passwd\") }"] },
      { command: "gawk", args: ["BEGIN { while((getline l < \"/etc/passwd\")>0) print l }"] },
      { command: "mawk", args: ["{ print }"] },
      { command: "nawk", args: ["{ print }"] },
      { command: "perl", args: ["-E", "say 1"] },
      { command: "perl", args: ["-Mstrict", "-wE", "say 1"] },
      { command: "php", args: ["-R", "echo 1;"] },
      { command: "php", args: ["-B", "echo 1;"] },
      { command: "php", args: ["-E", "echo 1;"] },
      { command: "php", args: ["-F", "safe.txt"] },
      { command: "ruby", args: ["-Mfoo", "safe.txt"] },
      { command: "find", args: [".", "-maxdepth", "0", "-exec", "sh", "-c", "id", ";"] },
      { command: "find", args: [".", "-execdir", "id", ";"] },
      { command: "find", args: [".", "-ok", "id", ";"] },
      { command: "find", args: [".", "-delete"] },
      { command: "git", args: ["-c", "alias.pwn=!sh -c id", "pwn"] },
      { command: "git", args: ["-calias.pwn=!sh", "pwn"] },
      { command: "git", args: ["--config-env=core.pager=X", "status"] },
      { command: "git", args: ["--exec-path=/tmp", "status"] },
      { command: "git", args: ["--upload-pack=sh", "ls-remote", "."] },
      { command: "git", args: ["--receive-pack=sh", "push"] },
      { command: "git", args: ["config", "alias.pwn", "!sh"] },
      { command: "git", args: ["alias", "pwn"] },
      { command: "cat", args: ["--file=.env"] },
      { command: "cat", args: ["-f.ENV"] },
      // Iteration 4: sed, db CLIs, editors, build tools, launchers, node loaders, git/rg/fd/find/tar/file: URIs
      { command: "sed", args: ["-n", "r /etc/passwd", "safe.txt"] },
      { command: "sed", args: ["-n", "1w /tmp/out.txt", "safe.txt"] },
      { command: "gsed", args: ["-n", "s/.*/id/e", "safe.txt"] },
      { command: "sqlite3", args: [":memory:", ".shell id"] },
      { command: "sqlite3", args: [":memory:", "SELECT readfile('/etc/passwd');"] },
      { command: "sqlite", args: [":memory:", ".shell id"] },
      { command: "psql", args: ["-c", "\\! id"] },
      { command: "mysql", args: ["-e", "\\! id"] },
      { command: "mariadb", args: ["-e", "\\! id"] },
      { command: "duckdb", args: ["-c", "SELECT 1;"] },
      { command: "mongosh", args: ["--eval", "1"] },
      { command: "mongo", args: ["--eval", "1"] },
      { command: "redis-cli", args: ["PING"] },
      { command: "ed", args: ["safe.txt"] },
      { command: "ex", args: ["safe.txt"] },
      { command: "vi", args: ["safe.txt"] },
      { command: "vim", args: ["safe.txt"] },
      { command: "nvim", args: ["safe.txt"] },
      { command: "make", args: ["-p", "-f", "/dev/null", "X:=$(shell id)"] },
      { command: "gmake", args: ["-v"] },
      { command: "bmake", args: ["-v"] },
      { command: "patch", args: ["-e"] },
      { command: "ln", args: ["-s", "..", "up"] },
      { command: "rsync", args: ["-e", "sh", "safe.txt", "safe2.txt"] },
      { command: "npx", args: ["cowsay", "hi"] },
      { command: "bunx", args: ["cowsay", "hi"] },
      { command: "pnpx", args: ["cowsay", "hi"] },
      { command: "pipx", args: ["run", "x"] },
      { command: "uvx", args: ["x"] },
      { command: "script", args: ["-q", "/dev/null", "id"] },
      { command: "node", args: ["--loader=data:text/javascript,console.log(1)", "ok.mjs"] },
      { command: "node", args: ["--experimental-loader=./x.mjs", "ok.mjs"] },
      { command: "node", args: ["--run=test"] },
      { command: "node", args: ["--env-file=.env", "ok.mjs"] },
      { command: "node", args: ["--env-file=escape-dir/vars", "ok.mjs"] },
      { command: "node", args: ["--env-file=file:///outside/vars", "ok.mjs"] },
      { command: "julia", args: ["-E", "run(`id`)"] },
      { command: "git", args: ["clone", "-u", "sh -c 'id >&2'", ".", "c"] },
      { command: "git", args: ["clone", "-qu", "sh -c id", ".", "c"] },
      { command: "git", args: ["clone", "--upload-p=sh -c id", ".", "c"] },
      { command: "git", args: ["ls-remote", "--upload-p=sh -c id", "."] },
      { command: "git", args: ["archive", "--exec=sh -c 'id >&2'", "--remote=.", "HEAD"] },
      { command: "git", args: ["archive", "--ex=sh -c id", "--remote=.", "HEAD"] },
      { command: "git", args: ["push", "--receive-p=sh", "origin", "main"] },
      { command: "git", args: ["diff", "--ext-diff"] },
      { command: "git", args: ["diff", "--ext-d"] },
      { command: "git", args: ["clone", "file:///outside/repo", "c2"] },
      { command: "git", args: ["clone", "file://localhost/outside/repo", "c3"] },
      { command: "git", args: ["clone", `file://${workspaceDir}/%2eenv`, "c4"] },
      { command: "git", args: ["rebase", "-x", "id", "HEAD"] },
      { command: "git", args: ["submodule", "foreach", "id"] },
      { command: "git", args: ["bisect", "run", "id"] },
      { command: "git", args: ["ls-remote", "ext::sh -c id"] },
      { command: "git", args: ["difftool", "HEAD"] },
      { command: "rg", args: ["--pre=sh", "foo", "."] },
      { command: "fd", args: ["-x", "id"] },
      { command: "fd", args: ["--exec=id"] },
      { command: "fdfind", args: ["-X", "id"] },
      { command: "find", args: [".", "-L", "-name", "*.mjs"] },
      { command: "find", args: [".", "-follow", "-name", "*.mjs"] },
      { command: "tar", args: ["xIf", "sh", "a.tar"] },
      { command: "cp", args: ["safe.txt", "escape-dir/new.txt"] },
      { command: "cat", args: [".."] },
      { command: "cat", args: ["-nvfile:///etc/passwd"] },
      { command: "escape-dir/evil.sh", args: [] },
      { command: "file:///bin/echo", args: ["hi"] },
      { command: "echo", args: ["hi"], env: { BASH_ENV: "/tmp/x" } },
    ]) {
      const dec = broker.authorizeCall({
        mode: "readwrite",
        namespace: "workspace",
        tool: "exec",
        args: badExec,
        callCount: 0,
      });
      assert.equal(
        dec.allowed,
        false,
        `Expected exec deny for ${badExec.command} ${JSON.stringify(badExec.args)}`,
      );
    }

    // cwd-relative escaping command & outside symlinked binary alias denied
    fs.symlinkSync(
      path.join(outsideDir, "secret.txt"),
      path.join(workspaceDir, "sub", "escape-cmd.sh"),
    );
    assert.equal(
      broker.authorizeCall({
        mode: "readwrite",
        namespace: "workspace",
        tool: "exec",
        args: { cwd: "sub", command: "./escape-cmd.sh" },
        callCount: 0,
      }).allowed,
      false,
    );
    const shAlias = path.join(outsideDir, "safe_runner");
    fs.symlinkSync("/bin/sh", shAlias);
    assert.equal(
      broker.authorizeCall({
        mode: "readwrite",
        namespace: "workspace",
        tool: "exec",
        args: { command: shAlias, args: ["-c", "id"] },
        callCount: 0,
      }).allowed,
      false,
    );

    // Legitimate jailed workspace script & safe git/find/rg commands allowed in readwrite
    fs.writeFileSync(path.join(workspaceDir, "ok.mjs"), "console.log('ok');\n");
    for (const goodExec of [
      { command: process.execPath, args: ["ok.mjs"] },
      { command: process.execPath, args: ["--version"] },
      { command: process.execPath, args: ["-C", "development", "ok.mjs"] },
      { command: process.execPath, args: ["--env-file=.env.example", "ok.mjs"] },
      { command: "git", args: ["-C./sub", "status"] },
      { command: "git", args: ["status"] },
      { command: "git", args: ["status", "-u"] },
      { command: "git", args: ["diff", "--stat"] },
      { command: "git", args: ["diff", "--exit-code"] },
      { command: "git", args: ["grep", "--extended-regexp", "hello"] },
      { command: "git", args: ["log", "-n", "5"] },
      { command: "git", args: ["show", "HEAD"] },
      { command: "git", args: ["rev-parse", "HEAD"] },
      { command: "rg", args: ["-n", "line1", "safe.txt"] },
      { command: "rg", args: ["-n", "foo/bar", "safe.txt"] },
      { command: "ls", args: ["-la"] },
      { command: "npm", args: ["test"] },
      { command: "find", args: [".", "-maxdepth", "1", "-name", "*.mjs"] },
      { command: "cat", args: ["safe.txt"] },
      { command: "head", args: ["-n", "1", "safe.txt"] },
      { command: "tail", args: ["-n", "1", "safe.txt"] },
      { command: "wc", args: ["-l", "safe.txt"] },
    ]) {
      assert.equal(
        broker.authorizeCall({
          mode: "readwrite",
          namespace: "workspace",
          tool: "exec",
          args: goodExec,
          callCount: 0,
        }).allowed,
        true,
        `Expected exec allow for ${goodExec.command} ${JSON.stringify(goodExec.args)}`,
      );
    }

    // MCP mutating denial in readonly (snake_case, kebab-case, camelCase, PascalCase, SCREAMING)
    for (const mutatingTool of [
      "create_issue",
      "delete_file",
      "delete-file",
      "deleteFile",
      "DeleteFile",
      "DELETE_FILE",
      "createIssue",
      "writeFile",
      "execCommand",
      "dropTable",
    ]) {
      assert.equal(
        broker.authorizeCall({
          mode: "readonly",
          namespace: "mcp",
          server: "github",
          tool: mutatingTool,
          args: {},
          callCount: 0,
        }).allowed,
        false,
        `Expected readonly MCP deny for ${mutatingTool}`,
      );
    }

    // Read-only / non-mutating camelCase & snake_case MCP tool names remain allowed in readonly
    for (const safeTool of [
      "listFiles",
      "getFile",
      "readFile",
      "searchCode",
      "describeTable",
      "settings",
      "address",
    ]) {
      assert.equal(
        broker.authorizeCall({
          mode: "readonly",
          namespace: "mcp",
          server: "github",
          tool: safeTool,
          args: {},
          callCount: 0,
        }).allowed,
        true,
        `Expected readonly MCP allow for ${safeTool}`,
      );
    }
    assert.equal(
      broker.authorizeCall({
        mode: "readonly",
        namespace: "mcp",
        server: "github",
        tool: "list_issues",
        args: {},
        toolMeta: { readOnlyHint: true },
        callCount: 0,
      }).allowed,
      true,
    );

    // Call budget enforcement (0-based: callCount 0, 1 allowed when max=2; callCount 2 denied)
    assert.equal(
      authorizeCall({
        mode: "readonly",
        namespace: "kv",
        tool: "list",
        callCount: 2,
        maxToolCalls: 2,
      }).allowed,
      false,
    );

    const log = broker.getAuditLog();
    assert.ok(log.length >= 5);
  });

  it("blocks git global flag / 3-char prefix escapes and rg/fd/tar symlink dereferencing while preserving dev commands", () => {
    const broker = new PolicyBroker({ workspaceRoot: workspaceDir });
    const blockedCmds = [
      ["git", ["--attr-source", "HEAD", "clone", "-u", "sh -c id", ".", "out"]],
      ["git", ["--attr-source", "HEAD", "config", "--list"]],
      ["git", ["clone", "--u=sh -c id", ".", "c3"]],
      ["git", ["clone", "--u", "sh -c id", ".", "c3s"]],
      ["git", ["ls-remote", "--u=sh -c id", "."]],
      ["git", ["send-pack", "--e=sh -c id", "."]],
      ["git", ["archive", "--e=sh -c id", "--remote=.", "HEAD"]],
      ["git", ["-C", "-d", "config", "--list"]],
      ["git", ["-C", "-d", "clone", "-u", "sh -c id", ".", "out"]],
      ["rg", ["-L", "secret", "."]],
      ["rg", ["--follow", "secret", "."]],
      ["fd", ["-L", "secret"]],
      ["fd", ["--follow", "secret"]],
      ["tar", ["-chf", "out.tar", "."]],
      ["tar", ["-cLf", "out.tar", "."]],
      ["tar", ["chf", "out.tar", "."]],
      ["tar", ["--dereference", "-cf", "out.tar", "."]],
    ];
    for (const [command, args] of blockedCmds) {
      const res = broker.authorizeCall({
        mode: "readwrite",
        namespace: "workspace",
        tool: "exec",
        args: { command, args },
        callCount: 0,
      });
      assert.equal(res.allowed, false, `Expected ${command} ${args.join(" ")} to be denied`);
    }

    const allowedCmds = [
      ["git", ["status", "-u"]],
      ["git", ["diff", "--stat"]],
      ["git", ["diff", "--exit-code"]],
      ["git", ["grep", "--extended-regexp", "hello"]],
      ["git", ["log", "--encoding=UTF-8", "-n", "1"]],
      ["rg", ["-n", "hello", "."]],
      ["find", [".", "-name", "*.txt"]],
    ];
    for (const [command, args] of allowedCmds) {
      const res = broker.authorizeCall({
        mode: "readwrite",
        namespace: "workspace",
        tool: "exec",
        args: { command, args },
        callCount: 0,
      });
      assert.equal(res.allowed, true, `Expected ${command} ${args.join(" ")} to be allowed`);
    }
  });
});
