/**
 * Tier 1 Opaque-Box E2E Tests: Core Sandbox, Policy Broker, Discovery,
 * Multiplexer & MCP Gateway (Features F1-F11, 55 tests).
 *
 * Uses ONLY Node.js >=20 built-ins and ../lib/harness.mjs.
 * Never imports from src/ or node_modules/.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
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

describe("Tier 1: Core Sandbox, Policy & MCP Gateway (F1-F11)", () => {
  describe("F1: QuickJS-NG WASM + worker_threads Warm Pool", () => {
    it("T1-F01-01: executes JS arithmetic, JSON transform, and returns structured value + stdout", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const items = [2, 4, 6];
          const sum = items.reduce((a, b) => a + b, 0);
          console.log("computed sum=" + sum);
          return { sum, doubled: items.map((x) => x * 2) };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.sum, 12);
        assert.deepEqual(val.doubled, [4, 8, 12]);
      } else {
        assert.match(out.text, /12/);
      }
      assert.match(out.stdout + "\n" + out.text, /computed sum=12/);
    });

    it("T1-F01-02: sequential cm_execute calls reuse warm pool without cross-run state leakage", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res1 = await gw.callTool("cm_execute", {
        code: `
          globalThis.__e2e_leak_test = "should-not-persist";
          return { run: 1, val: globalThis.__e2e_leak_test };
        `,
      });
      const out1 = extractExecuteOutput(res1);
      assert.equal(out1.ok, true);

      const res2 = await gw.callTool("cm_execute", {
        code: `
          return { run: 2, leaked: typeof globalThis.__e2e_leak_test === "undefined" ? null : globalThis.__e2e_leak_test };
        `,
      });
      const out2 = extractExecuteOutput(res2);
      assert.equal(out2.ok, true);
      const val2 = parseValue(out2);
      if (typeof val2 === "object" && val2 !== null) {
        assert.equal(val2.leaked, null);
      } else {
        assert.doesNotMatch(out2.text, /should-not-persist/);
      }
      assert.ok(typeof out2.durationMs === "number" && out2.durationMs >= 0);
    });

    it("T1-F01-03: resolves concurrent Promise.all workspace.read calls inside QuickJS", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "a.txt": "alpha\n",
          "b.txt": "beta\n",
          "c.txt": "gamma\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const files = await Promise.all([
            workspace.read({ path: "a.txt" }),
            workspace.read({ path: "b.txt" }),
            workspace.read({ path: "c.txt" }),
          ]);
          return files.map((f) => f.content.trim());
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (Array.isArray(val)) {
        assert.deepEqual(val, ["alpha", "beta", "gamma"]);
      } else {
        assert.match(out.text, /alpha[\s\S]*beta[\s\S]*gamma/);
      }
      assert.ok(out.toolCallCount >= 3);
    });

    it("T1-F01-04: captures console.log and console.warn without ANSI escape sequences", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          console.log("\\x1b[32mhello-log\\x1b[0m");
          console.warn("\\x1b[33mhello-warn\\x1b[0m");
          return "done";
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const combined = `${out.stdout}\n${out.text}`;
      assert.match(combined, /hello-log/);
      assert.match(combined, /hello-warn/);
      assert.equal(/\x1b\[[0-9;]*m/.test(combined), false, "ANSI codes should be stripped");
    });

    it("T1-F01-05: returns runId, ok, spilled, durationMs, toolCallCount, estimatedTokensSaved, and telemetry", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return { status: "healthy" };`,
      });

      const sc = res.structuredContent;
      assert.ok(sc && typeof sc === "object", "structuredContent must be present");
      assert.equal(sc.ok, true);
      assert.equal(sc.spilled, false);
      assert.ok(typeof sc.runId === "string" && sc.runId.length > 0);
      assert.ok(typeof sc.durationMs === "number" && sc.durationMs >= 0);
      assert.ok(typeof sc.toolCallCount === "number" && sc.toolCallCount >= 0);
      assert.ok(typeof sc.estimatedTokensSaved === "number");
      assert.ok(sc.telemetry !== undefined);
    });
  });

  describe("F2: TypeScript Stripper", () => {
    it("T1-F02-01: strips basic TypeScript variable annotations", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const count: number = 21;
          const label: string = "answer";
          const doubled: number = count * 2;
          return { label, doubled };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.label, "answer");
        assert.equal(val.doubled, 42);
      } else {
        assert.match(out.text, /42/);
      }
    });

    it("T1-F02-02: strips interface, type declarations, and function return types", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          interface Metric { name: string; value: number; }
          type Summary = { total: number; count: number };
          function summarize(items: Metric[]): Summary {
            return {
              total: items.reduce((acc: number, m: Metric): number => acc + m.value, 0),
              count: items.length,
            };
          }
          return summarize([{ name: "a", value: 10 }, { name: "b", value: 25 }]);
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.total, 35);
        assert.equal(val.count, 2);
      } else {
        assert.match(out.text, /35/);
      }
    });

    it("T1-F02-03: strips generic functions and 'as' type assertions", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          function reverseCopy<T>(arr: T[]): T[] {
            return [...arr].reverse();
          }
          const raw: unknown = ["one", "two", "three"];
          const typed = raw as string[];
          return reverseCopy<string>(typed);
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (Array.isArray(val)) {
        assert.deepEqual(val, ["three", "two", "one"]);
      } else {
        assert.match(out.text, /three[\s\S]*two[\s\S]*one/);
      }
    });

    it("T1-F02-04: strips async function typed parameters and Promise<Record<string, number>>", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "data.txt": "line1\nline2\n" },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          async function measureFile(target: string): Promise<Record<string, number>> {
            const doc = await workspace.read({ path: target });
            return { lines: doc.totalLines, bytes: doc.content.length };
          }
          return await measureFile("data.txt");
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.ok(val.lines >= 2);
        assert.ok(val.bytes >= 10);
      } else {
        assert.match(out.text, /lines/);
      }
    });

    it("T1-F02-05: supports untyped plain JS seamlessly alongside TS stripper", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const obj = { a: 1, b: 2 };
          const { a, ...rest } = obj;
          return { a, b: rest.b, ok: true };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.a, 1);
        assert.equal(val.b, 2);
      } else {
        assert.match(out.text, /"b":\s*2/);
      }
    });
  });

  describe("F3: Off-Context Spill Buffer ($ref) & TTL kv Store", () => {
    it("T1-F03-01: spills oversized output (> maxOutputBytes) to $ref:<alphanumeric> with shapeSummary", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return "Z".repeat(24000);`,
        maxOutputBytes: 1024,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.equal(out.spilled, true);
      const handleId = out.handleId ?? extractSpillHandle(res);
      assert.ok(handleId, "Expected $ref handleId when output exceeds maxOutputBytes");
      assert.match(handleId, /^\$ref:[a-zA-Z0-9_-]+$/);
      assert.ok(out.shapeSummary !== null, "Expected shapeSummary on spilled response");
      assert.ok(out.text.length < 4096, `Expected bounded preview text, got length=${out.text.length}`);
    });

    it("T1-F03-02: cm_inspect({ handleId }) retrieves content from spilled $ref handle", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `return { prefix: "BEGIN_MARKER", body: "M".repeat(5000), suffix: "END_MARKER" };`,
        maxOutputBytes: 512,
      });
      const handleId = extractSpillHandle(execRes);
      assert.ok(handleId, "Expected spill handleId");

      const inspectRes = await gw.callTool("cm_inspect", { handleId, offset: 0, limit: 8000 });
      assert.notEqual(inspectRes.isError, true);
      const sc = inspectRes.structuredContent || {};
      const combined = `${sc.slice ?? ""}\n${inspectRes.rawText}`;
      assert.match(combined, /BEGIN_MARKER/);
      assert.match(combined, /END_MARKER/);
    });

    it("T1-F03-03: cm_inspect({ handleId, offset, limit }) paginates deterministic slices", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `
          let s = "";
          for (let i = 0; i < 600; i++) s += String(i).padStart(4, "0") + "-";
          return s;
        `,
        maxOutputBytes: 256,
      });
      const handleId = extractSpillHandle(execRes);
      assert.ok(handleId);

      const page1 = await gw.callTool("cm_inspect", { handleId, offset: 0, limit: 120 });
      const page2 = await gw.callTool("cm_inspect", { handleId, offset: 120, limit: 120 });

      const s1 = String(page1.structuredContent?.slice ?? page1.rawText);
      const s2 = String(page2.structuredContent?.slice ?? page2.rawText);
      assert.ok(s1.length > 0 && s2.length > 0);
      assert.notEqual(s1, s2, "Paginated slices at different offsets must differ");
      if (typeof page1.structuredContent?.totalLength === "number") {
        assert.ok(page1.structuredContent.totalLength >= 3000);
      }
    });

    it("T1-F03-04: kv.set in turn 1 is readable via kv.get and listed via kv.list in turn 2", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const r1 = await gw.callTool("cm_execute", {
        code: `
          const setRes = await kv.set("session_user", { id: 7, role: "admin" });
          return setRes;
        `,
      });
      assert.equal(extractExecuteOutput(r1).ok, true);

      const r2 = await gw.callTool("cm_execute", {
        code: `
          const val = await kv.get("session_user");
          const keys = await kv.list();
          return { val, keys };
        `,
      });
      const out2 = extractExecuteOutput(r2);
      assert.equal(out2.ok, true);
      const val = parseValue(out2);
      if (typeof val === "object" && val !== null) {
        assert.deepEqual(val.val, { id: 7, role: "admin" });
        assert.ok(Array.isArray(val.keys) && val.keys.includes("session_user"));
      } else {
        assert.match(out2.text, /session_user/);
      }
    });

    it("T1-F03-05: kv.del removes key and reports deleted: true", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      await gw.callTool("cm_execute", {
        code: `await kv.set("ephemeral", "temp-val"); return true;`,
      });

      const delRes = await gw.callTool("cm_execute", {
        code: `
          const del = await kv.del("ephemeral");
          const after = await kv.get("ephemeral");
          const keys = await kv.list();
          return { del, after: after ?? null, hasKey: keys.includes("ephemeral") };
        `,
      });

      const out = extractExecuteOutput(delRes);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.del?.deleted, true);
        assert.equal(val.after, null);
        assert.equal(val.hasKey, false);
      } else {
        assert.match(out.text, /"deleted":\s*true/);
      }
    });
  });

  describe("F4: Runtime Host Policy Broker & Path Jail", () => {
    it("T1-F04-01: default mode 'readonly' permits workspace.read, glob, and grep", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "notes/todo.txt": "alpha\nFIND_ME_HERE\nomega\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const files = await workspace.glob({ pattern: "**/*.txt" });
          const hits = await workspace.grep({ pattern: "FIND_ME_HERE" });
          const doc = await workspace.read({ path: "notes/todo.txt" });
          return { files: files.matches, hits: hits.matches.length, hasWord: doc.content.includes("FIND_ME_HERE") };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.ok(val.files.some((p) => p.includes("todo.txt")));
        assert.equal(val.hits, 1);
        assert.equal(val.hasWord, true);
      } else {
        assert.match(out.text, /todo\.txt/);
      }
    });

    it("T1-F04-02: mode 'readwrite' permits workspace.edit on normal workspace file", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "config.txt": "flag=off\n" },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          return await workspace.edit({ path: "config.txt", target: "flag=off", replacement: "flag=on" });
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.equal(env.readWorkspaceFile("config.txt"), "flag=on\n");
    });

    it("T1-F04-03: mode 'readwrite' permits workspace.exec for a safe workspace command", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "ok.mjs": "console.log('exec-ok');\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `
          return await workspace.exec({
            command: ${JSON.stringify(process.execPath)},
            args: ["ok.mjs"],
          });
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.exitCode, 0);
        assert.match(val.stdout, /exec-ok/);
        assert.equal(val.timedOut, false);
      } else {
        assert.match(out.text, /exec-ok/);
      }
    });

    it("T1-F04-04: custom cwd subdirectory inside workspace resolves cleanly", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "packages/app/info.txt": "inside-subpkg\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const subCwd = path.join(env.workspaceDir, "packages", "app");
      const res = await gw.callTool("cm_execute", {
        cwd: subCwd,
        code: `
          const doc = await workspace.read({ path: "info.txt" });
          return doc.content.trim();
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.match(String(out.value ?? out.text), /inside-subpkg/);
    });

    it("T1-F04-05: policy broker records allow/deny decisions accessible via cm_inspect({ runId })", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "allowed.txt": "ok\n" },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `
          const doc = await workspace.read({ path: "allowed.txt" });
          let denied = false;
          try {
            await workspace.edit({ path: "allowed.txt", content: "nope", create: true });
          } catch (e) {
            denied = true;
          }
          return { content: doc.content.trim(), denied };
        `,
      });

      const out = extractExecuteOutput(execRes);
      assert.equal(out.ok, true);
      assert.ok(out.runId, "runId must be present");

      const inspRes = await gw.callTool("cm_inspect", { runId: out.runId });
      assert.notEqual(inspRes.isError, true);
      const serialized = JSON.stringify(inspRes);
      assert.match(serialized, /allow/i);
      assert.match(serialized, /deny/i);
    });
  });

  describe("F5: Workspace SDK (workspace.*)", () => {
    it("T1-F05-01: workspace.read returns exact line slice, totalLines, and truncated: false", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "lines.txt": "L1\nL2\nL3\nL4\nL5\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await workspace.read({ path: "lines.txt", startLine: 2, endLine: 4 });`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.match(val.content, /L2[\s\S]*L3[\s\S]*L4/);
        assert.doesNotMatch(val.content, /L1/);
        assert.doesNotMatch(val.content, /L5/);
        assert.ok(val.totalLines >= 5);
        assert.equal(val.truncated, false);
      } else {
        assert.match(out.text, /L2[\s\S]*L4/);
      }
    });

    it("T1-F05-02: workspace.glob matches nested patterns accurately", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "src/a.mjs": "export const a = 1;\n",
          "src/nested/b.mjs": "export const b = 2;\n",
          "docs/readme.md": "# docs\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await workspace.glob({ pattern: "src/**/*.mjs" });`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.truncated, false);
        assert.ok(val.matches.some((m) => m.endsWith("src/a.mjs")));
        assert.ok(val.matches.some((m) => m.endsWith("src/nested/b.mjs")));
        assert.equal(val.matches.some((m) => m.endsWith("readme.md")), false);
      } else {
        assert.match(out.text, /src\/nested\/b\.mjs/);
      }
    });

    it("T1-F05-03: workspace.grep supports ignoreCase and returns { path, line, text }", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "src/mod.js": "const x = 1;\n// MarkerToken here\nconst y = 2;\n",
          "other.txt": "MarkerToken ignored\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return await workspace.grep({ pattern: "markertoken", glob: "src/**/*.js", ignoreCase: true });`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.matches.length, 1);
        assert.ok(val.matches[0].path.endsWith("src/mod.js"));
        assert.equal(val.matches[0].line, 2);
        assert.match(val.matches[0].text, /MarkerToken/);
      } else {
        assert.match(out.text, /MarkerToken/);
      }
    });

    it("T1-F05-04: workspace.edit updates target string in place and reports changed & bytesWritten", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "app.js": "const ver = '1.0.0';\n" },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `return await workspace.edit({ path: "app.js", target: "'1.0.0'", replacement: "'1.2.3'" });`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.changed, true);
        assert.ok(val.bytesWritten > 0);
      }
      assert.equal(env.readWorkspaceFile("app.js"), "const ver = '1.2.3';\n");
    });

    it("T1-F05-05: workspace.edit with create: true creates new nested file inside workspace", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        mode: "readwrite",
        code: `return await workspace.edit({ path: "deep/dir/new.txt", content: "fresh-content\\n", create: true });`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.equal(env.readWorkspaceFile("deep/dir/new.txt"), "fresh-content\n");
    });
  });

  describe("F6: Adversarial Sandbox & Policy Baseline Verification", () => {
    it("T1-F06-01: sandbox exposes no Node.js runtime globals (process, require, fs, Buffer)", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          return {
            process: typeof process,
            require: typeof require,
            fs: typeof fs,
            Buffer: typeof Buffer,
            child_process: typeof child_process,
          };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.deepEqual(val, {
        process: "undefined",
        require: "undefined",
        fs: "undefined",
        Buffer: "undefined",
        child_process: "undefined",
      });
    });

    it("T1-F06-02: uncaught user Error returns structured failure without crashing gateway", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const errRes = await gw.callTool("cm_execute", {
        code: `throw new Error("boom-user-exception");`,
      });
      assertToolError(errRes, /boom-user-exception/i);

      const pingRes = await gw.ping();
      assert.ok(pingRes && typeof pingRes === "object");
    });

    it("T1-F06-03: normal .txt and .mjs workspace files are allowed by sensitive-path filter", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "environment_notes.txt": "not a dotenv file\n",
          "authorize_helper.mjs": "export const ok = true;\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const a = await workspace.read({ path: "environment_notes.txt" });
          const b = await workspace.read({ path: "authorize_helper.mjs" });
          return { a: a.content.trim(), b: b.content.trim() };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.a, "not a dotenv file");
        assert.equal(val.b, "export const ok = true;");
      } else {
        assert.match(out.text, /not a dotenv file/);
      }
    });

    it("T1-F06-04: clean file content is preserved without false-positive secret redaction", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: {
          "prose.txt": "Authorization architecture uses bearer tokens conceptually and public keys.\n",
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `return (await workspace.read({ path: "prose.txt" })).content.trim();`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.match(String(out.value ?? out.text), /Authorization architecture uses bearer tokens conceptually and public keys\./);
      assert.doesNotMatch(String(out.value ?? out.text), /REDACTED/);
    });

    it("T1-F06-05: warm worker remains healthy and clean after user exception", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      await gw.callTool("cm_execute", {
        code: `throw new TypeError("intentional-failure");`,
      });

      const followUp = await gw.callTool("cm_execute", {
        code: `return { recovered: true, math: 6 * 7 };`,
      });
      const out = extractExecuteOutput(followUp);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.recovered, true);
        assert.equal(val.math, 42);
      } else {
        assert.match(out.text, /42/);
      }
    });
  });

  describe("F7: 0 ms Config & Pre-Schema Discovery", () => {
    it("T1-F07-01: discovers server definitions from ~/.gemini/config/mcp_config.json", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            alpha_srv: makeStdioServerEntry("alpha_srv"),
          },
        },
        preCachedSchemas: {
          alpha_srv: {
            alpha_query: {
              name: "alpha_query",
              description: "Query alpha records",
              parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "alpha_query" });
      const sc = res.structuredContent;
      assert.ok(sc && Array.isArray(sc.matches));
      assert.ok(sc.matches.some((m) => m.server === "alpha_srv" && m.tool === "alpha_query"));
    });

    it("T1-F07-02: discovers active plugin mcp_config.json namespaced as <plugin>_<server>", async (t) => {
      const env = createIsolatedEnv({
        pluginConfigs: {
          demo_plug: {
            pluginJson: { name: "demo_plug", version: "1.0.0" },
            mcpConfig: {
              mcpServers: {
                core: makeStdioServerEntry("demo-plug-core"),
              },
            },
          },
        },
        preCachedSchemas: {
          demo_plug_core: {
            plug_action: {
              name: "plug_action",
              description: "Plugin namespaced action",
              parameters: { type: "object", properties: { id: { type: "string" } } },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "plug_action" });
      const sc = res.structuredContent;
      assert.ok(sc.matches.some((m) => m.server === "demo_plug_core" && m.tool === "plug_action"));
    });

    it("T1-F07-03: discovers workspace-local plugins under <workspace>/.agents/plugins/*/mcp_config.json", async (t) => {
      const env = createIsolatedEnv({
        workspacePlugins: {
          ws_plug: {
            pluginJson: { name: "ws_plug", version: "1.0.0" },
            mcpConfig: {
              mcpServers: {
                local_srv: makeStdioServerEntry("ws-local-srv"),
              },
            },
          },
        },
        preCachedSchemas: {
          ws_plug_local_srv: {
            ws_local_tool: {
              name: "ws_local_tool",
              description: "Workspace plugin local tool",
              parameters: { type: "object", properties: { path: { type: "string" } } },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "ws_local_tool" });
      const sc = res.structuredContent;
      assert.ok(sc.matches.some((m) => m.tool === "ws_local_tool"));
    });

    it("T1-F07-04: indexes ~/.gemini/antigravity/mcp/<server>/<tool>.json in 0ms without spawning stdio server", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const markerFile = path.join(env.rootDir, "lazy-proof.marker");

      env.writeMcpConfig({
        mcpServers: {
          lazy_srv: makeStdioServerEntry("lazy_srv", [`--marker-file=${markerFile}`]),
        },
      });
      env.writeCachedSchema("lazy_srv", "cached_probe", {
        name: "cached_probe",
        description: "Cached probe tool with parameters schema",
        parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      });

      const gw = await startMcpGateway(env);
      const searchRes = await gw.callTool("cm_search", { query: "cached_probe" });

      assert.ok(searchRes.structuredContent.matches.some((m) => m.tool === "cached_probe"));
      assert.equal(
        fs.existsSync(markerFile),
        false,
        "0ms cold indexing and cm_search MUST NOT spawn upstream stdio server"
      );
    });

    it("T1-F07-05: excludes self (code-mode & antigravity-code-mode_code-mode) from upstream index", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            "code-mode": makeStdioServerEntry("self-cm"),
            "antigravity-code-mode_code-mode": makeStdioServerEntry("self-acm"),
            real_srv: makeStdioServerEntry("real_srv"),
          },
        },
        preCachedSchemas: {
          "code-mode": {
            cm_execute: { name: "cm_execute", description: "Self execute", parameters: { type: "object" } },
          },
          "antigravity-code-mode_code-mode": {
            cm_search: { name: "cm_search", description: "Self search", parameters: { type: "object" } },
          },
          real_srv: {
            real_tool: { name: "real_tool", description: "Legitimate upstream tool", parameters: { type: "object" } },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "cm_execute", kind: "mcp", limit: 20 });
      const matches = res.structuredContent?.matches || [];
      assert.equal(
        matches.some((m) => m.server === "code-mode" || m.server === "antigravity-code-mode_code-mode"),
        false,
        "Self servers must be excluded from MCP index"
      );
    });
  });

  describe("F8: Compact .d.ts Compiler & BM25 + Fuzzy Index", () => {
    it("T1-F08-01: cm_search returns ranked matches and compact declare namespace .d.ts", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          catalog_srv: {
            find_orders: {
              name: "find_orders",
              description: "Search customer orders by status",
              parameters: {
                type: "object",
                properties: { status: { type: "string" } },
                required: ["status"],
              },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "customer orders status" });
      const sc = res.structuredContent;
      assert.ok(sc.totalIndexed >= 1);
      assert.ok(sc.matches.length > 0);
      assert.equal(sc.matches[0].tool, "find_orders");
      assert.equal(typeof sc.matches[0].score, "number");
      assert.match(sc.dts, /declare namespace/);
      assert.match(sc.dts, /find_orders/);
    });

    it("T1-F08-02: .d.ts compiler distinguishes required vs optional (?) properties and primitive/array types", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          typed_srv: {
            create_item: {
              name: "create_item",
              description: "Create typed record",
              parameters: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  count: { type: "number" },
                  active: { type: "boolean" },
                  tags: { type: "array", items: { type: "string" } },
                  meta: { type: "object" },
                },
                required: ["title"],
              },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "create_item" });
      const dts = res.structuredContent.dts;
      assert.match(dts, /title:\s*string/);
      assert.match(dts, /count\?:\s*number/);
      assert.match(dts, /active\?:\s*boolean/);
      assert.match(dts, /tags\?:/);
    });

    it("T1-F08-03: cm_search({ kind: 'workspace' }) returns workspace.{read,glob,grep,edit,exec}", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "workspace", kind: "workspace", limit: 10 });
      const tools = res.structuredContent.matches.map((m) => m.tool);
      for (const expected of ["read", "glob", "grep", "edit", "exec"]) {
        assert.ok(tools.includes(expected), `Expected workspace.${expected} in matches: ${JSON.stringify(tools)}`);
      }
      assert.ok(res.structuredContent.matches.every((m) => m.server === "workspace"));
    });

    it("T1-F08-04: cm_search({ kind: 'kv' }) returns kv.{get,set,del,list}", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "kv", kind: "kv", limit: 10 });
      const tools = res.structuredContent.matches.map((m) => m.tool);
      for (const expected of ["get", "set", "del", "list"]) {
        assert.ok(tools.includes(expected), `Expected kv.${expected} in matches: ${JSON.stringify(tools)}`);
      }
      assert.ok(res.structuredContent.matches.every((m) => m.server === "kv"));
    });

    it("T1-F08-05: fuzzy matching resolves minor typo and honors limit", async (t) => {
      const env = createIsolatedEnv({
        preCachedSchemas: {
          code_srv: {
            search_code: { name: "search_code", description: "Search repository source code", parameters: { type: "object" } },
            list_issues: { name: "list_issues", description: "List open issues", parameters: { type: "object" } },
            create_branch: { name: "create_branch", description: "Create git branch", parameters: { type: "object" } },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_search", { query: "serch_cde", kind: "mcp", limit: 2 });
      const sc = res.structuredContent;
      assert.ok(sc.matches.length <= 2);
      assert.ok(sc.matches.some((m) => m.tool === "search_code"), `Expected fuzzy match for search_code, got ${JSON.stringify(sc.matches)}`);
    });
  });

  describe("F9: Upstream MCP Multiplexer & Circuit Breaker", () => {
    it("T1-F09-01: lazy-connects stdio server only when cm_execute invokes mcp.<server>.<tool>", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const markerFile = path.join(env.rootDir, "lazy-connect.marker");

      env.writeMcpConfig({
        mcpServers: {
          up_stdio: makeStdioServerEntry("up_stdio", [`--marker-file=${markerFile}`]),
        },
      });
      env.writeCachedSchema("up_stdio", "ping", {
        name: "ping",
        description: "Ping upstream",
        parameters: { type: "object", properties: {} },
      });

      const gw = await startMcpGateway(env);
      await gw.callTool("cm_search", { query: "ping" });
      assert.equal(fs.existsSync(markerFile), false, "Must not spawn before first cm_execute call");

      const execRes = await gw.callTool("cm_execute", {
        code: `return await mcp.up_stdio.ping({});`,
      });
      const out = extractExecuteOutput(execRes);
      assert.equal(out.ok, true);
      assert.equal(fs.existsSync(markerFile), true, "Must spawn upon first mcp.up_stdio.ping() call");
    });

    it("T1-F09-02: reuses existing stdio upstream connection across multiple cm_execute turns", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const markerFile = path.join(env.rootDir, "reuse.marker");

      env.writeMcpConfig({
        mcpServers: {
          reuse_srv: makeStdioServerEntry("reuse_srv", [`--marker-file=${markerFile}`]),
        },
      });

      const gw = await startMcpGateway(env);
      const r1 = await gw.callTool("cm_execute", { code: `return await mcp.reuse_srv.ping({});` });
      const r2 = await gw.callTool("cm_execute", { code: `return await mcp.reuse_srv.ping({});` });

      const v1 = parseValue(extractExecuteOutput(r1));
      const v2 = parseValue(extractExecuteOutput(r2));
      assert.equal(v1.pid, v2.pid, "Upstream stdio process should be reused across turns");
      const lines = fs.readFileSync(markerFile, "utf8").trim().split(/\r?\n/);
      assert.equal(lines.length, 1, "Marker file should record only one spawn");
    });

    it("T1-F09-03: connects to Streamable HTTP upstream server via serverUrl and runs http_echo", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const httpMock = await startMockHttpMcp({ isolatedEnv: env, name: "http-alpha" });

      env.writeMcpConfig({
        mcpServers: {
          http_srv: {
            serverUrl: httpMock.url,
          },
        },
      });

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        code: `
          const p = await mcp.http_srv.http_ping({});
          const e = await mcp.http_srv.http_echo({ message: "hello-http", tag: "t1" });
          return { p, e };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.p.transport, "http");
        assert.equal(val.e.message, "hello-http");
        assert.equal(val.e.tag, "t1");
      } else {
        assert.match(out.text, /hello-http/);
      }
    });

    it("T1-F09-04: resolves ${PLUGIN_ROOT} and ${PLUGIN_DATA} in plugin upstream mcp_config.json", async (t) => {
      const mockSrc = fs.readFileSync(MOCK_STDIO_PATH, "utf8");
      const env = createIsolatedEnv({
        pluginConfigs: {
          var_plug: {
            pluginJson: { name: "var_plug", version: "1.0.0" },
            mcpConfig: {
              mcpServers: {
                srv: {
                  command: process.execPath,
                  args: [
                    "${PLUGIN_ROOT}/bin/mock.mjs",
                    "--name=var-plug-srv",
                    "--marker-file=${PLUGIN_DATA}/plug.marker",
                  ],
                  env: {
                    MOCK_PLUGIN_ROOT_ECHO: "${PLUGIN_ROOT}",
                  },
                },
              },
            },
            extraFiles: {
              "bin/mock.mjs": mockSrc,
            },
          },
        },
      });
      t.after(() => env.cleanup());

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        code: `return await mcp.var_plug_srv.ping({});`,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      if (typeof val === "object" && val !== null) {
        assert.equal(val.server, "var-plug-srv");
      } else {
        assert.match(out.text, /var-plug-srv/);
      }
    });

    it("T1-F09-05: passes configured HTTP auth headers to upstream while hiding them from sandbox", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const httpMock = await startMockHttpMcp({
        isolatedEnv: env,
        name: "auth-http",
        expectedAuth: "Bearer upstream-only-token",
        expectedHeader: "x-tenant-id:tenant-42",
      });

      env.writeMcpConfig({
        mcpServers: {
          secure_http: {
            serverUrl: httpMock.url,
            headers: {
              Authorization: "Bearer upstream-only-token",
              "x-tenant-id": "tenant-42",
            },
          },
        },
      });

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        code: `
          const pingRes = await mcp.secure_http.http_ping({});
          return { pingOk: pingRes.ok, envType: typeof process };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.equal(val.pingOk, true);
      assert.equal(val.envType, "undefined");

      const stats = await httpMock.getStats();
      assert.equal(stats.unauthorizedCount, 0);
      assert.equal(stats.lastHeaders.authorization, "Bearer upstream-only-token");
      assert.equal(stats.lastHeaders["x-tenant-id"], "tenant-42");
    });
  });

  describe("F10: Antigravity MCP Gateway & Telemetry", () => {
    it("T1-F10-01: initialize returns protocolVersion, tools/resources capabilities, and serverInfo", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const init = gw.initializeResult;
      assert.ok(init && typeof init === "object");
      assert.ok(typeof init.protocolVersion === "string" && init.protocolVersion.length > 0);
      assert.ok(init.capabilities?.tools && typeof init.capabilities.tools === "object");
      assert.ok(init.capabilities?.resources && typeof init.capabilities.resources === "object");
      assert.ok(typeof init.serverInfo?.name === "string");
      assert.ok(typeof init.serverInfo?.version === "string");
    });

    it("T1-F10-02: tools/list exposes the 4 LLM tools plus app-only UI tools", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const listed = await gw.listTools();
      const tools = listed.tools || [];
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      for (const llmTool of ["cm_search", "cm_execute", "cm_inspect", "cm_open_inspector"]) {
        assert.ok(byName.has(llmTool), `Missing LLM tool ${llmTool}`);
      }
      for (const appTool of ["cm_inspector_snapshot", "cm_inspector_action"]) {
        assert.ok(byName.has(appTool), `Missing app-only tool ${appTool}`);
        assert.ok(
          Array.isArray(byName.get(appTool)._meta?.ui?.visibility) &&
            byName.get(appTool)._meta.ui.visibility.includes("app"),
          `${appTool} must declare _meta.ui.visibility: ["app"]`
        );
      }
    });

    it("T1-F10-03: cm_open_inspector declares ui.resourceUri and Antigravity aux_pane + global entrypoints", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const listed = await gw.listTools();
      const openTool = (listed.tools || []).find((tool) => tool.name === "cm_open_inspector");
      assert.ok(openTool);
      assert.equal(openTool._meta?.ui?.resourceUri, "ui://code-mode/inspector.html");

      const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
      assert.ok(entrypoints.some((ep) => ep.type === "aux_pane"), "Missing aux_pane entrypoint");
      assert.ok(entrypoints.some((ep) => ep.type === "global"), "Missing global entrypoint");
    });

    it("T1-F10-04: resources/list and resources/read serve ui://code-mode/inspector.html with mcp-app mimeType", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const resList = await gw.listResources();
      const found = (resList.resources || []).find((r) => r.uri === "ui://code-mode/inspector.html");
      assert.ok(found, "ui://code-mode/inspector.html must be in resources/list");
      assert.equal(found.mimeType, "text/html;profile=mcp-app");

      const readRes = await gw.readResource("ui://code-mode/inspector.html");
      const item = readRes.contents?.[0];
      assert.ok(item);
      assert.equal(item.uri, "ui://code-mode/inspector.html");
      assert.equal(item.mimeType, "text/html;profile=mcp-app");
      assert.equal(item._meta?.ui?.prefersBorder, false);
      assert.match(item.text, /<!doctype html/i);
    });

    it("T1-F10-05: telemetry ring buffer records runs and surfaces DAG + estimatedTokensSaved in snapshot", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "t.txt": "hello telemetry\n" },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `
          const d = await workspace.read({ path: "t.txt" });
          return d.content.trim();
        `,
      });
      const out = extractExecuteOutput(execRes);
      assert.equal(out.ok, true);

      const snapRes = await gw.callTool("cm_inspector_snapshot", {});
      assert.notEqual(snapRes.isError, true);
      const snap = snapRes.structuredContent || JSON.parse(snapRes.rawText);
      const serialized = JSON.stringify(snap);
      assert.match(serialized, new RegExp(out.runId));
      assert.ok(typeof out.estimatedTokensSaved === "number");
    });
  });

  describe("F11: Gateway & Multiplexer E2E Integration", () => {
    it("T1-F11-01: two-step cm_search -> cm_execute workflow against mock stdio MCP server", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            calc_srv: makeStdioServerEntry("calc_srv"),
          },
        },
        preCachedSchemas: {
          calc_srv: {
            sum_items: {
              name: "sum_items",
              description: "Sum an array of numbers",
              parameters: {
                type: "object",
                properties: { items: { type: "array", items: { type: "number" } } },
                required: ["items"],
              },
            },
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const searchRes = await gw.callTool("cm_search", { query: "sum array numbers" });
      assert.ok(searchRes.structuredContent.matches.some((m) => m.tool === "sum_items"));

      const execRes = await gw.callTool("cm_execute", {
        code: `return await mcp.calc_srv.sum_items({ items: [10, 20, 30, 5] });`,
      });
      const out = extractExecuteOutput(execRes);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.equal(val.sum, 65);
      assert.equal(val.count, 4);
    });

    it("T1-F11-02: filters >32KB large_payload in QuickJS and returns compact <1KB summary", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            big_srv: makeStdioServerEntry("big_srv", ["--payload-bytes=40000"]),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const payload = await mcp.big_srv.large_payload({ bytes: 40000, rows: 80 });
          const alphas = payload.items.filter((x) => x.category === "alpha");
          return {
            totalRows: payload.items.length,
            alphaCount: alphas.length,
            alphaMetricSum: alphas.reduce((a, b) => a + b.metric, 0),
          };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      assert.equal(out.spilled, false);
      assert.ok(out.text.length < 1024, `Expected distilled <1KB summary, got ${out.text.length} bytes`);
      const val = parseValue(out);
      assert.equal(val.totalRows, 80);
      assert.equal(val.alphaCount, 20);
    });

    it("T1-F11-03: combines workspace.read and mcp.<srv>.echo in one cm_execute turn via Promise.all", async (t) => {
      const env = createIsolatedEnv({
        workspaceFiles: { "greeting.txt": "hello-from-disk" },
        mcpConfig: {
          mcpServers: {
            echo_srv: makeStdioServerEntry("echo_srv"),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const res = await gw.callTool("cm_execute", {
        code: `
          const [fileRes, echoRes] = await Promise.all([
            workspace.read({ path: "greeting.txt" }),
            mcp.echo_srv.echo({ message: "hello-from-mcp", tag: "combo" }),
          ]);
          return { disk: fileRes.content.trim(), mcpMsg: echoRes.message, tag: echoRes.tag };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.equal(val.disk, "hello-from-disk");
      assert.equal(val.mcpMsg, "hello-from-mcp");
      assert.equal(val.tag, "combo");
    });

    it("T1-F11-04: spills large MCP response to $ref and cm_inspect retrieves exact slice", async (t) => {
      const env = createIsolatedEnv({
        mcpConfig: {
          mcpServers: {
            big_srv: makeStdioServerEntry("big_srv", ["--payload-bytes=36000"]),
          },
        },
      });
      t.after(() => env.cleanup());
      const gw = await startMcpGateway(env);

      const execRes = await gw.callTool("cm_execute", {
        code: `return await mcp.big_srv.large_payload({ bytes: 36000 });`,
        maxOutputBytes: 2048,
      });

      const out = extractExecuteOutput(execRes);
      assert.equal(out.ok, true);
      assert.equal(out.spilled, true);
      const handleId = out.handleId ?? extractSpillHandle(execRes);
      assert.ok(handleId);

      const insp = await gw.callTool("cm_inspect", { handleId, offset: 0, limit: 500 });
      assert.notEqual(insp.isError, true);
      const slice = String(insp.structuredContent?.slice ?? insp.rawText);
      assert.match(slice, /big_srv/);
    });

    it("T1-F11-05: fans out concurrently to both mock stdio and mock HTTP MCP servers", async (t) => {
      const env = createIsolatedEnv();
      t.after(() => env.cleanup());
      const httpMock = await startMockHttpMcp({ isolatedEnv: env, name: "fanout-http" });

      env.writeMcpConfig({
        mcpServers: {
          fanout_stdio: makeStdioServerEntry("fanout-stdio"),
          fanout_http: { serverUrl: httpMock.url },
        },
      });

      const gw = await startMcpGateway(env);
      const res = await gw.callTool("cm_execute", {
        code: `
          const [sRes, hRes] = await Promise.all([
            mcp.fanout_stdio.echo({ message: "via-stdio" }),
            mcp.fanout_http.http_echo({ message: "via-http" }),
          ]);
          return { stdio: sRes.message, http: hRes.message };
        `,
      });

      const out = extractExecuteOutput(res);
      assert.equal(out.ok, true);
      const val = parseValue(out);
      assert.equal(val.stdio, "via-stdio");
      assert.equal(val.http, "via-http");
    });
  });
});
