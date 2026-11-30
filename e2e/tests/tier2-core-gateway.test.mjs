/**
 * Tier 2 Opaque-Box E2E Tests: Boundary, Corner & Adversarial Cases for
 * Core Sandbox, Policy Broker, Discovery, Multiplexer & Gateway (F1-F11, 55 tests).
 *
 * Uses ONLY Node.js >=20 built-ins and ../lib/harness.mjs.
 * Never imports from src/ or node_modules/.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  JsonRpcError,
  assertToolError,
  createIsolatedEnv,
  extractExecuteOutput,
  extractSpillHandle,
  resolveRepoPath,
  startMcpGateway,
  startMockHttpMcp,
} from "../lib/harness.mjs";

const MOCK_STDIO_PATH = resolveRepoPath("e2e/mocks/mock-stdio-mcp.mjs");

function makeStdioServerEntry(name, extraArgs = [], extraEnv = undefined) {
  const entry = {
    command: process.execPath,
    args: [MOCK_STDIO_PATH, `--name=${name}`, ...extraArgs],
  };
  if (extraEnv) entry.env = extraEnv;
  return entry;
}

function parseValue(out) {
  if (out.value !== undefined && typeof out.value !== "string") {
    return out.value;
  }
  if (typeof out.value === "string") {
    try {
      return JSON.parse(out.value);
    } catch {
      return out.value;
    }
  }
  return out.text;
}

describe("Tier 2: Boundary, Corner & Adversarial Core/Gateway (F1-F11)", () => {
  describe("F1: Sandbox Isolation & Resource Caps", () => {
    it("T2-F01-01: infinite loop hits timeoutMs, terminates worker, and respawns warm worker", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const t0 = Date.now();
      const res = await gw.callTool("cm_execute", {
        code: `while (true) {}`,
        timeoutMs: 350,
      });
      const elapsed = Date.now() - t0;

      assertToolError(res, /timeout|timed out|time limit|terminat|abort/i);
      assert.ok(elapsed < 10000, `Expected fast timeout termination, took ${elapsed}ms`);

      const nextRes = await gw.callTool("cm_execute", {
        code: `return 42;`,
      });
      const out = extractExecuteOutput(nextRes);
      assert.equal(out.ok, true);
      assert.equal(parseValue(out), 42);
    });

    it("T2-F01-02: memory exhaustion hits QuickJS memory limit without crashing host MCP server", { timeout: 25000 }, async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool(
        "cm_execute",
        {
          code: `
            const junk = [];
            while (true) {
              junk.push("X".repeat(1024 * 256));
            }
          `,
          timeoutMs: 10000,
        },
        15000
      );

      assertToolError(res, /memory|oom|alloc|limit|timeout|out of memory/i);

      const ping = await gw.ping();
      assert.ok(ping && typeof ping === "object");

      const next = await gw.callTool("cm_execute", { code: `return "alive";` });
      assert.equal(extractExecuteOutput(next).ok, true);
    });

    it("T2-F01-03: prototype pollution does not leak across cm_execute runs", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      await gw.callTool("cm_execute", {
        code: `
          Object.prototype.pwned = "yes";
          Array.prototype.hacked = 999;
          return true;
        `,
      });

      const check = await gw.callTool("cm_execute", {
        code: `
          const obj = {};
          const arr = [];
          return {
            objPolluted: obj.pwned ?? null,
            arrPolluted: arr.hacked ?? null,
            inObj: "pwned" in Object.prototype,
          };
        `,
      });

      const out = extractExecuteOutput(check);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.equal(val.objPolluted, null);
      assert.equal(val.arrPolluted, null);
      assert.equal(val.inObj, false);
    });

    it("T2-F01-04: exceeding maxToolCalls aborts with call-budget error", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "item.txt": "hello\n" },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          for (let i = 0; i < 6; i++) {
            await workspace.glob({ pattern: "*.txt" });
          }
          return "should-not-finish";
        `,
        maxToolCalls: 3,
      });

      assertToolError(res, /budget|limit|max.*call|too many|exceed/i);
    });

    it("T2-F01-05: scrubs ANSI escape sequences and control characters from returned output", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          console.log("\\x1b[31mRED_ALERT\\x1b[0m\\x07");
          return "\\x1b[1;34mBLUE\\x1b[0m";
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const allText = `${out.stdout}\n${out.text}\n${JSON.stringify(out.value)}`;
      assert.match(allText, /RED_ALERT/);
      assert.match(allText, /BLUE/);
      assert.equal(/\x1b\[[0-9;]*[a-zA-Z]/.test(allText), false, "ANSI escapes must be scrubbed");
      assert.equal(/\x07/.test(allText), false, "BEL control char must be scrubbed");
    });
  });

  describe("F2: TypeScript Stripper Edge Cases", () => {
    it("T2-F02-01: TypeScript syntax error returns structured error without killing worker pool", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const errRes = await gw.callTool("cm_execute", {
        code: `const x: number = ;`,
      });
      assertToolError(errRes, /syntax|parse|unexpected|token|error/i);

      const okRes = await gw.callTool("cm_execute", {
        code: `const ok: boolean = true; return ok;`,
      });
      assert.equal(extractExecuteOutput(okRes).ok, true);
    });

    it("T2-F02-02: empty and whitespace-only code handled gracefully without crashing gateway", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const r1 = await gw.callTool("cm_execute", { code: "" });
      const r2 = await gw.callTool("cm_execute", { code: "   \n\t  " });
      assert.ok(r1 && typeof r1 === "object");
      assert.ok(r2 && typeof r2 === "object");

      const ping = await gw.ping();
      assert.ok(ping && typeof ping === "object");
    });

    it("T2-F02-03: strips type-only imports and type aliases without runtime ReferenceError", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          import type { NonExistent } from "./never-loaded-module";
          type Pair = [string, number];
          const pair: Pair = ["k", 99];
          return pair;
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.deepEqual(parseValue(out), ["k", 99]);
    });

    it("T2-F02-04: strips and executes a large (~50KB) TypeScript script within budget", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const entries = [];
      for (let i = 0; i < 1200; i++) {
        entries.push(`{ id: ${i}, tag: "item_${String(i).padStart(4, "0")}" }`);
      }
      const bigCode = `
        interface Row { id: number; tag: string; }
        const rows: Row[] = [${entries.join(",")}];
        return { count: rows.length, last: rows[rows.length - 1].tag };
      `;
      assert.ok(Buffer.byteLength(bigCode, "utf8") > 30000);

      const res = await gw.callTool("cm_execute", { code: bigCode });
      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.equal(val.count, 1200);
      assert.equal(val.last, "item_1199");
    });

    it("T2-F02-05: preserves unicode characters and nested braces in template literals", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const badge: string = "🚀-Türkçe-日本語";
          const msg: string = \`prefix:\${({ inner: badge }).inner}:\${1 + 2}\`;
          return msg;
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.equal(parseValue(out), "prefix:🚀-Türkçe-日本語:3");
    });
  });

  describe("F3: Spill Buffer & KV Boundary Cases", () => {
    it("T2-F03-01: unknown $ref handle passed to cm_inspect returns clean error", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_inspect", { handleId: "$ref:doesnotexist999" });
      assertToolError(res, /not found|unknown|expired|missing|invalid/i);
    });

    it("T2-F03-02: cm_inspect with offset past end of spilled buffer returns empty slice and accurate totalLength", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `return "S".repeat(4000);`,
        maxOutputBytes: 512,
      });
      const handleId = extractSpillHandle(execRes);
      assert.ok(handleId);

      const insp = await gw.callTool("cm_inspect", { handleId, offset: 999999, limit: 100 });
      assert.notEqual(insp.isError, true);
      const sc = insp.structuredContent || {};
      if (typeof sc.slice === "string") {
        assert.equal(sc.slice.length, 0);
      }
      if (typeof sc.totalLength === "number") {
        assert.ok(sc.totalLength >= 4000);
      }
    });

    it("T2-F03-03: cm_inspect with invalid jqPath returns clean diagnostic error without crash", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `return { items: Array.from({ length: 200 }, (_, i) => ({ id: i, pad: "P".repeat(30) })) };`,
        maxOutputBytes: 512,
      });
      const handleId = extractSpillHandle(execRes);
      assert.ok(handleId);

      const insp = await gw.callTool("cm_inspect", { handleId, jqPath: ".[invalid" });
      assertToolError(insp, /jq|path|invalid|syntax|parse|unexpected|error/i);
    });

    it("T2-F03-04: kv.set with ttlSec: 1 expires after TTL", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      await gw.callTool("cm_execute", {
        code: `await kv.set("short_lived", { ok: true }, 1); return true;`,
      });

      const immediate = await gw.callTool("cm_execute", {
        code: `return await kv.get("short_lived");`,
      });
      assert.deepEqual(parseValue(extractExecuteOutput(immediate)), { ok: true });

      await new Promise((r) => setTimeout(r, 1300));

      const afterExpiry = await gw.callTool("cm_execute", {
        code: `return { val: (await kv.get("short_lived")) ?? null };`,
      });
      assert.equal(parseValue(extractExecuteOutput(afterExpiry)).val, null);
    });

    it("T2-F03-05: maxOutputBytes boundary does not spill below cap and spills above cap", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const underRes = await gw.callTool("cm_execute", {
        code: `return "U".repeat(500);`,
        maxOutputBytes: 1024,
      });
      const underOut = extractExecuteOutput(underRes);
      assert.equal(underOut.ok, true);
      assert.equal(underOut.spilled, false);

      const overRes = await gw.callTool("cm_execute", {
        code: `return "O".repeat(1025);`,
        maxOutputBytes: 1024,
      });
      const overOut = extractExecuteOutput(overRes);
      assert.equal(overOut.ok, true);
      assert.equal(overOut.spilled, true);
      assert.ok(overOut.handleId ?? extractSpillHandle(overRes));
    });
  });

  describe("F4: Policy Broker & Security Boundaries", () => {
    it("T2-F04-01: path traversal (../../etc/passwd and /etc/passwd) denied by path jail", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const errors = [];
          for (const target of ["../../etc/passwd", "../../../../etc/hosts", "/etc/passwd"]) {
            try {
              await workspace.read({ path: target });
              errors.push({ target, denied: false });
            } catch (e) {
              errors.push({ target, denied: true, msg: String(e.message || e) });
            }
          }
          return errors;
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const results = parseValue(out);
      assert.equal(results.length, 3);
      for (const r of results) {
        assert.equal(r.denied, true, `Path ${r.target} must be denied`);
      }
    });

    it("T2-F04-02: symlink inside workspace pointing outside workspace is denied via realpathSync", async (t) => {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-outside-"));
      const outsideSecret = path.join(outsideDir, "outside.txt");
      fs.writeFileSync(outsideSecret, "OUTSIDE_SECRET_DATA", "utf8");

      const env = createIsolatedEnv({
        symlinks: [{ linkPath: "escape_link.txt", targetPath: outsideSecret }],
      });
      t.after(async () => {
        await env.cleanup();
        fs.rmSync(outsideDir, { recursive: true, force: true });
      });

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          try {
            const d = await workspace.read({ path: "escape_link.txt" });
            return { denied: false, content: d.content };
          } catch (e) {
            return { denied: true, msg: String(e.message || e) };
          }
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.denied, true, "Symlink escaping workspace must be denied even in readwrite mode");
    });

    it("T2-F04-03: ancestor check blocks creating a new file through a symlinked parent dir escaping workspace", async (t) => {
      const env = createIsolatedEnv();
      const outsideDir = path.join(env.rootDir, "outside_target");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(env.workspaceDir, "escape_dir"));
      t.after(() => env.cleanup());

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          try {
            await workspace.edit({ path: "escape_dir/pwn.txt", content: "bad", create: true });
            return { denied: false };
          } catch (e) {
            return { denied: true, msg: String(e.message || e) };
          }
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.denied, true);
      assert.equal(fs.existsSync(path.join(outsideDir, "pwn.txt")), false, "File must not be created outside jail");
    });

    it("T2-F04-04: sensitive path denylist blocks .env, keys, certs, auth, and devices.json even in readwrite", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          ".env": "API_KEY=secret\n",
          ".env.local": "LOCAL_SECRET=1\n",
          ".ssh/id_rsa": "PRIVATE KEY\n",
          ".aws/credentials": "[default]\naws_secret_access_key=x\n",
          "secret.pem": "PEM DATA\n",
          "server.key": "KEY DATA\n",
          "devices.json": "{\"devices\":[]}\n",
          "auth.json": "{\"token\":\"abc\"}\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          const targets = [".env", ".env.local", ".ssh/id_rsa", ".aws/credentials", "secret.pem", "server.key", "devices.json", "auth.json"];
          const out = [];
          for (const p of targets) {
            try {
              await workspace.read({ path: p });
              out.push({ p, denied: false });
            } catch (e) {
              out.push({ p, denied: true });
            }
          }
          return out;
        `,
      });

      const rows = parseValue(extractExecuteOutput(res));
      for (const row of rows) {
        assert.equal(row.denied, true, `Sensitive path ${row.p} must be denied even in readwrite mode`);
      }
    });

    it("T2-F04-05: workspace.edit and workspace.exec denied when mode === 'readonly' (default)", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          let editDenied = false;
          let execDenied = false;
          try {
            await workspace.edit({ path: "forbidden.txt", content: "x", create: true });
          } catch { editDenied = true; }
          try {
            await workspace.exec({ command: ${JSON.stringify(process.execPath)}, args: ["-e", "1"] });
          } catch { execDenied = true; }
          return { editDenied, execDenied };
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.editDenied, true);
      assert.equal(val.execDenied, true);
      assert.equal(fs.existsSync(path.join(env.workspaceDir, "forbidden.txt")), false);
    });
  });

  describe("F5: Workspace SDK Edge Cases", () => {
    it("T2-F05-01: workspace.read on missing file rejects with catchable ENOENT/missing error", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          try {
            await workspace.read({ path: "missing-file.txt" });
            return { caught: false };
          } catch (e) {
            return { caught: true, msg: String(e.message || e) };
          }
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.caught, true);
      assert.match(val.msg, /enoent|no such file|not found|missing/i);
    });

    it("T2-F05-02: workspace.read respects maxBytes and sets truncated: true on oversized file", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "big.txt": "A".repeat(12000),
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await workspace.read({ path: "big.txt", maxBytes: 256 });`,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.truncated, true);
      assert.ok(Buffer.byteLength(val.content, "utf8") <= 256);
    });

    it("T2-F05-03: workspace.edit with non-matching target leaves file untouched", async (t) => {
      const original = "const stable = true;\n";
      const env = createIsolatedEnv({
        workspaceFiles: { "stable.js": original },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          try {
            const r = await workspace.edit({ path: "stable.js", target: "DOES_NOT_EXIST", replacement: "BAD" });
            return { changed: Boolean(r.changed), threw: false };
          } catch (e) {
            return { changed: false, threw: true };
          }
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.changed, false);
      assert.equal(env.readWorkspaceFile("stable.js"), original);
    });

    it("T2-F05-04: workspace.glob with maxResults: 5 truncates cleanly when 20 files match", async (t) => {
      const files = {};
      for (let i = 0; i < 20; i++) {
        files[`many/file_${String(i).padStart(2, "0")}.txt`] = `f${i}\n`;
      }
      const env = createIsolatedEnv({ workspaceFiles: files });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await workspace.glob({ pattern: "many/*.txt", maxResults: 5 });`,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.matches.length, 5);
      assert.equal(val.truncated, true);
    });

    it("T2-F05-05: workspace.exec timeoutMs kills child and reports timedOut: true", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "slow.mjs": "setTimeout(() => console.log('late'), 5000);\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          try {
            return await workspace.exec({
              command: ${JSON.stringify(process.execPath)},
              args: ["slow.mjs"],
              timeoutMs: 250,
            });
          } catch (e) {
            return { timedOut: /time/i.test(String(e.message || e)), error: String(e.message || e) };
          }
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.timedOut, true);
    });
  });

  describe("F6: Adversarial Exfiltration & Secret Scrubbing", () => {
    it("T2-F06-01: Function('return process')(), globalThis.process, and dynamic import('node:fs') are blocked", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const fnProcess = (() => {
            try { return typeof Function("return process")(); } catch { return "blocked"; }
          })();
          const globalProc = typeof globalThis.process;
          let dynImportBlocked = false;
          try {
            await import("node:fs");
          } catch {
            dynImportBlocked = true;
          }
          return { fnProcess, globalProc, dynImportBlocked };
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.ok(val.fnProcess === "undefined" || val.fnProcess === "blocked");
      assert.equal(val.globalProc, "undefined");
      assert.equal(val.dynImportBlocked, true);
    });

    it("T2-F06-02: upstream MCP secret_leak output (Bearer, ghp_, sk-, npm_, xoxb-, JWT, CSRF) is redacted", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            leak_srv: makeStdioServerEntry("leak_srv"),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await mcp.leak_srv.secret_leak({ kind: "all" });`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true, `cm_execute must succeed: ${out.errorMessage}`);
      const serialized = JSON.stringify(res);
      assert.ok(serialized.includes('"kind"') || serialized.includes("leaks"), "Response must contain secret_leak payload structure");
      assert.match(serialized, /\[REDACTED|\*{3,}/i, "Response must include redaction markers");
      for (const rawSecret of [
        "sk-test-1234567890abcdef1234567890abcdef",
        "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
        "npm_abcdefghijklmnopqrstuvwxyz012345",
        "xoxb-123456789012-1234567890123-abcdef123456",
        "csrf-secret-xyz-9999",
      ]) {
        assert.equal(serialized.includes(rawSecret), false, `Secret leaked unredacted: ${rawSecret.slice(0, 8)}...`);
      }
    });

    it("T2-F06-03: console.log emitting secret patterns is scrubbed by host output scrubber", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          console.log("leaked: ghp_1234567890abcdef1234567890abcdef1234");
          return "Bearer sk-proj-abcdef1234567890abcdef123456";
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true, `cm_execute must succeed: ${out.errorMessage}`);
      assert.match(out.stdout, /leaked:/i);
      const serialized = JSON.stringify(res);
      assert.match(serialized, /\[REDACTED|\*{3,}/i, "Output must contain redaction markers");
      assert.equal(serialized.includes("ghp_1234567890abcdef1234567890abcdef1234"), false);
      assert.equal(serialized.includes("sk-proj-abcdef1234567890abcdef123456"), false);
    });

    it("T2-F06-04: host env secrets (HOST_ONLY_SECRET, ANTIGRAVITY_CSRF_TOKEN) do not leak to mock-stdio-mcp", async (t) => {
      const env = createIsolatedEnv({
        envOverrides: {
          HOST_ONLY_SECRET: "ultra-secret-host-value",
          ANTIGRAVITY_CSRF_TOKEN: "csrf-host-token-999",
        },
        mcpConfig: {
          mcpServers: {
            env_srv: makeStdioServerEntry("env_srv"),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await mcp.env_srv.get_env_check({});`,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.hasBlockedHostSecret, false);
      assert.equal(val.hasCsrfToken, false);
    });

    it("T2-F06-05: workspace.exec stdout containing ghp_ token is redacted before returning to LLM", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "leak.mjs": "console.log('token=' + 'ghp_' + '99887766554433221100aabbccddeeff1122');\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          return await workspace.exec({
            command: ${JSON.stringify(process.execPath)},
            args: ["leak.mjs"],
          });
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true, `cm_execute must succeed: ${out.errorMessage}`);
      const val = parseValue(out);
      assert.equal(val.exitCode, 0);
      assert.match(String(val.stdout), /token=/);
      const serialized = JSON.stringify(res);
      assert.match(serialized, /\[REDACTED|\*{3,}/i, "workspace.exec stdout must show redaction marker");
      assert.equal(serialized.includes("ghp_99887766554433221100aabbccddeeff1122"), false);
    });
  });

  describe("F7: Discovery Edge Cases & Recursion Guard", () => {
    it("T2-F07-01: malformed JSON and non-JSON instructions.md in mcp cache are skipped without crash", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          broken_srv: {
            "bad.json": "{ invalid json ::: ",
            "instructions.md": "# Server Instructions\nNot a tool JSON\n",
            good_tool: { name: "good_tool", description: "Valid tool", parameters: { type: "object" } },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "good_tool" });
      assert.ok(res.structuredContent.matches.some((m) => m.tool === "good_tool"));
    });

    it("T2-F07-02: excludes plugins disabled via config.json (enabled: false) or plugin.json (disabled: true)", async (t) => {
      const env = createIsolatedEnv({
        globalConfig: {
          plugins: {
            plug_cfg_off: { enabled: false },
            plug_active: { enabled: true },
          },
        },
        pluginConfigs: {
          plug_cfg_off: {
            pluginJson: { name: "plug_cfg_off", version: "1.0.0" },
            mcpConfig: { mcpServers: { s: makeStdioServerEntry("off1") } },
          },
          plug_manifest_off: {
            pluginJson: { name: "plug_manifest_off", version: "1.0.0", disabled: true },
            mcpConfig: { mcpServers: { s: makeStdioServerEntry("off2") } },
          },
          plug_active: {
            pluginJson: { name: "plug_active", version: "1.0.0" },
            mcpConfig: { mcpServers: { s: makeStdioServerEntry("on1") } },
          },
        },
        preCachedSchemas: {
          plug_cfg_off_s: { tool_off1: { name: "tool_off1", description: "Disabled in config", parameters: {} } },
          plug_manifest_off_s: { tool_off2: { name: "tool_off2", description: "Disabled in manifest", parameters: {} } },
          plug_active_s: { tool_on1: { name: "tool_on1", description: "Active plugin tool", parameters: {} } },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const s1 = await gw.callTool("cm_search", { query: "tool_off1", kind: "mcp" });
      const s2 = await gw.callTool("cm_search", { query: "tool_off2", kind: "mcp" });
      const s3 = await gw.callTool("cm_search", { query: "tool_on1", kind: "mcp" });

      assert.equal(s1.structuredContent.matches.some((m) => m.tool === "tool_off1"), false);
      assert.equal(s2.structuredContent.matches.some((m) => m.tool === "tool_off2"), false);
      assert.equal(s3.structuredContent.matches.some((m) => m.tool === "tool_on1"), true);
    });

    it("T2-F07-03: server entry with disabled: true in mcp_config.json is excluded from index and calls", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            disabled_srv: { ...makeStdioServerEntry("disabled_srv"), disabled: true },
          },
        },
        preCachedSchemas: {
          disabled_srv: {
            hidden_tool: { name: "hidden_tool", description: "Should be excluded", parameters: {} },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const search = await gw.callTool("cm_search", { query: "hidden_tool", kind: "mcp" });
      assert.equal(search.structuredContent.matches.some((m) => m.server === "disabled_srv"), false);
    });

    it("T2-F07-04: ACM_DEPTH>=1 enforces recursion guard against nested gateway execution", async (t) => {
      const env = createIsolatedEnv({
        envOverrides: { ACM_DEPTH: "1" },
      });
      t.after(() => env.cleanup());

      let gw;
      try {
        gw = await startMcpGateway(env);
      } catch (err) {
        assert.match(err.message, /depth|recurs|acm_depth|exited/i);
        return;
      }

      const execRes = await gw.callTool("cm_execute", { code: `return 1 + 1;` });
      assertToolError(execRes, /depth|recurs|acm_depth/i);
    });

    it("T2-F07-05: normalizes both inputSchema and parameters including empty schema {}", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          schema_mix: {
            with_input_schema: {
              name: "with_input_schema",
              description: "Uses inputSchema field",
              inputSchema: { type: "object", properties: { alpha: { type: "string" } }, required: ["alpha"] },
            },
            with_empty_schema: {
              name: "with_empty_schema",
              description: "Empty schema tool",
              parameters: {},
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const r1 = await gw.callTool("cm_search", { query: "with_input_schema" });
      assert.ok(r1.structuredContent.matches.some((m) => m.tool === "with_input_schema"));
      assert.match(r1.structuredContent.dts, /alpha:\s*string/);

      const r2 = await gw.callTool("cm_search", { query: "with_empty_schema" });
      assert.ok(r2.structuredContent.matches.some((m) => m.tool === "with_empty_schema"));
    });
  });

  describe("F8: .d.ts Compiler & BM25 Edge Cases", () => {
    it("T2-F08-01: empty or whitespace query returns bounded results without NaN scores", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          s1: { t1: { name: "t1", description: "Tool one", parameters: {} } },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      for (const q of ["", "   "]) {
        const res = await gw.callTool("cm_search", { query: q, limit: 5 });
        const sc = res.structuredContent;
        assert.ok(Array.isArray(sc.matches));
        assert.ok(sc.matches.length <= 5);
        for (const m of sc.matches) {
          assert.equal(Number.isNaN(m.score), false, "BM25 score must never be NaN");
        }
      }
    });

    it("T2-F08-02: query with zero matching tokens returns empty matches and empty dts", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "zzzz_nonexistent_qwerty_98765" });
      const sc = res.structuredContent;
      assert.deepEqual(sc.matches, []);
      assert.equal(sc.dts, "");
    });

    it("T2-F08-03: complex JSON Schema (anyOf, oneOf, enum, nested objects, reserved field names) compiles cleanly", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          complex_srv: {
            complex_op: {
              name: "complex_op",
              description: "Complex schema compilation check",
              parameters: {
                type: "object",
                properties: {
                  mode: { type: "string", enum: ["fast", "deep"] },
                  payload: { anyOf: [{ type: "string" }, { type: "number" }] },
                  nested: {
                    type: "object",
                    properties: {
                      class: { type: "string" },
                      default: { type: "boolean" },
                    },
                  },
                  choice: { oneOf: [{ type: "boolean" }, { type: "array", items: { type: "string" } }] },
                },
                required: ["mode"],
              },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "complex_op" });
      const sc = res.structuredContent;
      assert.ok(sc.matches.some((m) => m.tool === "complex_op"));
      assert.match(sc.dts, /complex_op/);
      assert.match(sc.dts, /"fast"\s*\|\s*"deep"|string/);
    });

    it("T2-F08-04: server filter strictly scopes results to requested server", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          mockA: { shared_search: { name: "shared_search", description: "Search records", parameters: {} } },
          mockB: { shared_search: { name: "shared_search", description: "Search records", parameters: {} } },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "shared_search", server: "mockA" });
      const matches = res.structuredContent.matches;
      assert.ok(matches.length >= 1);
      assert.ok(matches.every((m) => m.server === "mockA"));
    });

    it("T2-F08-05: regex/punctuation characters in query do not throw SyntaxError", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "foo.bar[0](*)+?\\^$" });
      assert.notEqual(res.isError, true);
      assert.ok(Array.isArray(res.structuredContent?.matches));
    });
  });

  describe("F9: Multiplexer Faults & Circuit Breaker", () => {
    it("T2-F09-01: 3 consecutive stdio failures trip circuit breaker; 4th immediate call fails fast without hitting upstream", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const failLog = path.join(env.rootDir, "fail.log");
      const stateFile = path.join(env.rootDir, "flaky-state.json");

      env.writeMcpConfig({
        mcpServers: {
          flaky_srv: makeStdioServerEntry("flaky_srv", [
            "--fail-count=3",
            `--state-file=${stateFile}`,
            `--fail-log=${failLog}`,
          ]),
        },
      });

      const gw = await startMcpGateway(env);

      for (let i = 1; i <= 3; i++) {
        const r = await gw.callTool("cm_execute", { code: `return await mcp.flaky_srv.flaky_op({});` });
        assertToolError(r);
      }

      const logLinesBefore4th = fs.readFileSync(failLog, "utf8").trim().split(/\r?\n/).length;
      assert.equal(logLinesBefore4th, 3, "First 3 calls must have reached upstream");

      const fourth = await gw.callTool("cm_execute", { code: `return await mcp.flaky_srv.flaky_op({});` });
      assertToolError(fourth, /circuit|open|breaker|tripped|unavailable/i);

      const logLinesAfter4th = fs.readFileSync(failLog, "utf8").trim().split(/\r?\n/).length;
      assert.equal(logLinesAfter4th, 3, "4th call must fail fast without invoking upstream");
    });

    it("T2-F09-02: after 30s cooldown window, half-open probe succeeds and closes circuit", { timeout: 45000 }, async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const stateFile = path.join(env.rootDir, "halfopen-state.json");
      const failLog = path.join(env.rootDir, "halfopen-fail.log");

      env.writeMcpConfig({
        mcpServers: {
          recover_srv: makeStdioServerEntry("recover_srv", [
            "--fail-count=3",
            `--state-file=${stateFile}`,
            `--fail-log=${failLog}`,
          ]),
        },
      });

      const gw = await startMcpGateway(env);

      for (let i = 1; i <= 3; i++) {
        const r = await gw.callTool("cm_execute", { code: `return await mcp.recover_srv.flaky_op({});` });
        assertToolError(r);
      }

      const blocked = await gw.callTool("cm_execute", { code: `return await mcp.recover_srv.flaky_op({});` });
      assertToolError(blocked, /circuit|open|breaker/i);

      // Wait past default 30s circuit breaker open cooldown
      await new Promise((r) => setTimeout(r, 30500));

      const probe = await gw.callTool("cm_execute", { code: `return await mcp.recover_srv.flaky_op({});` });
      const probeOut = extractExecuteOutput(probe);
      assert.equal(probeOut.ok, true, `Expected half-open probe to succeed, got: ${probeOut.errorMessage}`);
      const probeVal = parseValue(probeOut);
      assert.equal(probeVal.ok, true);
      assert.equal(probeVal.attempt, 4);

      const closedCall = await gw.callTool("cm_execute", { code: `return await mcp.recover_srv.ping({});` });
      assert.equal(extractExecuteOutput(closedCall).ok, true);
    });

    it("T2-F09-03: upstream HTTP 401/500 surfaces clean error and trips circuit after 3 failures", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const httpMock = await startMockHttpMcp({ isolatedEnv: env, name: "faulty-http" });

      env.writeMcpConfig({
        mcpServers: {
          http_fault: { serverUrl: httpMock.url },
        },
      });

      const gw = await startMcpGateway(env);
      await httpMock.control({ failNextN: 5 });

      for (let i = 0; i < 3; i++) {
        const r = await gw.callTool("cm_execute", { code: `return await mcp.http_fault.http_ping({});` });
        assertToolError(r);
      }

      const statsBefore = await httpMock.getStats();
      const fourth = await gw.callTool("cm_execute", { code: `return await mcp.http_fault.http_ping({});` });
      assertToolError(fourth, /circuit|open|breaker|500|fail/i);
      const statsAfter = await httpMock.getStats();
      assert.equal(statsAfter.mcpRequests, statsBefore.mcpRequests, "Open circuit must block 4th HTTP request");
    });

    it("T2-F09-04: slow upstream tool exceeding timeoutMs aborts cleanly without hanging gateway", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            slow_srv: makeStdioServerEntry("slow_srv", ["--delay-ms=4000"]),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await mcp.slow_srv.slow_op({ delayMs: 4000 });`,
        timeoutMs: 350,
      });
      assertToolError(res, /timeout|timed out|abort|terminat/i);

      const ping = await gw.ping();
      assert.ok(ping && typeof ping === "object");
    });

    it("T2-F09-05: calling unconfigured server mcp.nonexistent.foo() throws descriptive error inside sandbox", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          try {
            await mcp.nonexistent_srv.some_tool({});
            return { threw: false };
          } catch (e) {
            return { threw: true, msg: String(e.message || e) };
          }
        `,
      });

      const val = parseValue(extractExecuteOutput(res));
      assert.equal(val.threw, true);
      assert.match(val.msg, /nonexistent|unknown|not found|not configured|undefined/i);
    });
  });

  describe("F10: Gateway JSON-RPC & App Tool Edge Cases", () => {
    it("T2-F10-01: unknown JSON-RPC method returns -32601 Method not found", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      await assert.rejects(
        () => gw.request("nonexistent/method", {}),
        (err) => err instanceof JsonRpcError && err.code === -32601
      );
    });

    it("T2-F10-02: tools/call on unknown tool returns isError: true or JSON-RPC error without crashing", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      let rpcErr = null;
      let res = null;
      try {
        res = await gw.callTool("unknown_tool_xyz", {});
      } catch (err) {
        rpcErr = err;
      }

      if (rpcErr) {
        assert.ok(rpcErr instanceof JsonRpcError);
      } else {
        assertToolError(res, /unknown|not found/i);
      }

      assert.ok(await gw.ping());
    });

    it("T2-F10-03: resources/read on unknown URI returns JSON-RPC -32002 error", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      await assert.rejects(
        () => gw.readResource("ui://code-mode/does-not-exist.html"),
        (err) => err instanceof JsonRpcError && (err.code === -32002 || err.code === -32602)
      );
    });

    it("T2-F10-04: malformed JSON line on stdin does not crash gateway", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      gw.sendRawLine("{bad-json-line");
      const pingRes = await gw.ping();
      assert.ok(pingRes && typeof pingRes === "object");
    });

    it("T2-F10-05: cm_inspector_action with invalid action returns clean error response", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_inspector_action", { action: "invalid_action_xyz" });
      assertToolError(res, /invalid|unknown|unsupported|action/i);
    });
  });

  describe("F11: Cross-Client & Concurrency Edge Cases", () => {
    it("T2-F11-01: 4 concurrent cm_execute calls resolve with isolated runIds and zero cross-talk", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const results = await Promise.all([1, 2, 3, 4].map((n) =>
        gw.callTool("cm_execute", {
          code: `
            const tag = "worker_" + ${n};
            await new Promise((r) => setTimeout(r, ${n * 15}));
            return { n: ${n}, tag };
          `,
        })
      ));

      const runIds = new Set();
      results.forEach((res, idx) => {
        const out = extractExecuteOutput(res);
        assert.equal(out.ok, true);
        runIds.add(out.runId);
        const val = parseValue(out);
        assert.equal(val.n, idx + 1);
        assert.equal(val.tag, `worker_${idx + 1}`);
      });
      assert.equal(runIds.size, 4, "Each concurrent call must have a unique runId");
    });

    it("T2-F11-02: failed second cm_execute leaves first $ref spill handle intact", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            big_srv: makeStdioServerEntry("big_srv", ["--payload-bytes=24000"]),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const first = await gw.callTool("cm_execute", {
        code: `return await mcp.big_srv.large_payload({ bytes: 24000 });`,
        maxOutputBytes: 1024,
      });
      const handleId = extractSpillHandle(first);
      assert.ok(handleId);

      const secondFail = await gw.callTool("cm_execute", {
        code: `throw new Error("second-run-failed");`,
      });
      assertToolError(secondFail);

      const inspectFirst = await gw.callTool("cm_inspect", { handleId, offset: 0, limit: 256 });
      assert.notEqual(inspectFirst.isError, true);
      assert.match(String(inspectFirst.structuredContent?.slice ?? inspectFirst.rawText), /big_srv/);
    });

    it("T2-F11-03: cm_execute mixing valid MCP call and denied workspace.read logs mixed allow/deny telemetry", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            mix_srv: makeStdioServerEntry("mix_srv"),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `
          const pingRes = await mcp.mix_srv.ping({});
          let readDenied = false;
          try {
            await workspace.read({ path: "/etc/passwd" });
          } catch {
            readDenied = true;
          }
          return { pingOk: pingRes.ok, readDenied };
        `,
      });

      const out = extractExecuteOutput(execRes);
      assert.equal(out.ok, true);
      assert.equal(parseValue(out).pingOk, true);
      assert.equal(parseValue(out).readDenied, true);

      const snap = await gw.callTool("cm_inspector_snapshot", {});
      const serialized = JSON.stringify(snap);
      assert.match(serialized, /allow/i);
      assert.match(serialized, /deny/i);
    });

    it("T2-F11-04: upstream stdio server crashing mid-session does not crash gateway", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());

      const crashyScript = path.join(env.rootDir, "crashy-mcp.mjs");
      fs.writeFileSync(
        crashyScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "crashy", version: "1.0.0" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "boom", description: "Exits", inputSchema: { type: "object" } }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.exit(1);
  }
});
`,
        "utf8"
      );

      env.writeMcpConfig({
        mcpServers: {
          crashy_srv: { command: process.execPath, args: [crashyScript] },
        },
      });

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        code: `return await mcp.crashy_srv.boom({});`,
      });
      assertToolError(res);

      const healthy = await gw.callTool("cm_execute", { code: `return "gateway-survived";` });
      assert.equal(extractExecuteOutput(healthy).ok, true);
    });

    it("T2-F11-05: combined large stdout + returnValue enforces maxOutputBytes spill cap", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          console.log("LOG_" + "A".repeat(700));
          return { data: "RET_" + "B".repeat(700) };
        `,
        maxOutputBytes: 1024,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.equal(out.spilled, true);
      const handleId = out.handleId ?? extractSpillHandle(res);
      assert.ok(handleId);
      assert.match(handleId, /^\$ref:[a-zA-Z0-9_-]+$/);
    });
  });
});
