---
name: code-mode
description: Programmatic tool calling for Antigravity via the Code Mode MCP gateway (cm_search, cm_execute, cm_inspect, cm_open_inspector). Use for 3+ chained tool calls, multi-file codebase sweeps, cross-server MCP pipelines, or large payload filtering off-context; keep 1-2 simple calls native.
---

# Antigravity Code Mode

Code Mode collapses multi-step tool orchestration and high-payload filtering into a single sandboxed QuickJS-NG WASM turn inside Antigravity.

## When to Use vs. Stay Native
- **Stay native (1–2 simple calls)**: Reading one file, editing one hunk, or invoking a single small-output MCP tool is faster natively. Skip `cm_execute` for trivial operations.
- **Use Code Mode (3+ steps / large payloads)**:
  - Auditing or summarizing 5–100+ files with `workspace.glob`, `workspace.grep`, and `workspace.read`.
  - Chaining or parallelizing (`Promise.all`) multiple upstream MCP servers (`mcp.<server>.<tool>`).
  - Filtering, sorting, or aggregating large JSON responses off-context before returning a compact summary.
  - Persisting compact state across turns with `kv.{get,set,del,list}`.

## Core 4-Tool Loop

1. **Discover signatures (`cm_search`)**
   ```json
   { "query": "glob grep workspace", "kind": "workspace", "limit": 6 }
   ```
   Returns BM25-ranked matches and compact TypeScript `.d.ts` declarations without spawning upstream MCP servers.

2. **Execute off-context (`cm_execute`)**
   ```ts
   interface Summary { files: number; todos: number; sample: string[]; }
   const { matches } = await workspace.glob({ pattern: "src/**/*.mjs" });
   const hits = await workspace.grep({ pattern: "TODO|FIXME", glob: "src/**/*.mjs" });
   const out: Summary = {
     files: matches.length,
     todos: hits.matches.length,
     sample: hits.matches.slice(0, 5).map((m) => `${m.path}:${m.line}`),
   };
   return out;
   ```
   - `mode` defaults to `"readonly"`. Pass `mode: "readwrite"` only when `workspace.edit` or `workspace.exec` is needed (gated by `PreToolUse` approval + host Policy Broker).
   - TypeScript type annotations are stripped automatically before execution in QuickJS-NG WASM.

3. **Drill into spilled payloads (`cm_inspect`)**
   When a return value exceeds `maxOutputBytes` (default 16 KB), the gateway stores it off-context and returns a `$ref:<id>` handle plus a shape summary. Read exact slices or JSON paths with:
   ```json
   { "handleId": "$ref:abc123", "offset": 0, "limit": 2000, "jqPath": "items[0]" }
   ```

4. **Inspect live telemetry (`cm_open_inspector`)**
   Opens the `aux_pane` Code Mode Inspector showing live token savings, call DAGs, interactive BM25 `.d.ts` search, and the Policy Broker allow/deny audit log.

## Best Practices
- Aggregate and filter inside `cm_execute` so only compact structured data enters the conversation context.
- Unwrap MCP tool envelopes safely inside scripts (`r.structuredContent ?? JSON.parse(r.content[0].text)`).
- Stay within per-run budgets (default 25 tool calls, 64 MB memory, 60s timeout) and handle per-server circuit-breaker errors gracefully with fallbacks.

## References
- Full sandbox SDK & tool contracts: `references/sdk.md`
- Sandbox isolation, path jail, sensitive denylist & redaction: `references/security.md`
- Benchmark methodology & measured token/latency savings: `references/benchmarks.md`
