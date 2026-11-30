# Antigravity Code Mode (Plugin Rules)

Use Code Mode (`cm_search`, `cm_execute`, `cm_inspect`, `cm_open_inspector`) selectively to cut context bloat and collapse multi-step tool chains without adding overhead to trivial turns.

## Short-Task Discipline
- **Keep 1–2 simple calls native**: For a single file read, a quick edit, or 1–2 direct tool calls with small outputs, call native Antigravity tools directly. Do not wrap trivial lookups in `cm_execute`.
- **Use Code Mode for 3+ steps or high payloads**: Reach for `cm_search` + `cm_execute` when orchestrating 3+ dependent calls, sweeping many files (`workspace.glob` / `workspace.grep` / `workspace.read`), joining multiple MCP servers (`mcp.<server>.<tool>`), or filtering large payloads off-context.

## Execution Workflow
1. Call `cm_search({ query, server?, kind?, limit? })` to discover exact `.d.ts` signatures for `workspace.*`, `kv.*`, and indexed MCP tools without loading full JSON schemas into context.
2. Run a concise TypeScript or JavaScript snippet via `cm_execute({ code, mode: "readonly" })` and return only the distilled result.
3. If an output exceeds `maxOutputBytes` and spills to `$ref:<id>`, drill into slices with `cm_inspect({ handleId, offset, limit, jqPath })` instead of re-fetching raw payloads.
4. Open live telemetry (token savings, call DAG, BM25 explorer, policy audit log) with `cm_open_inspector({})`.

## Security Invariants
- Default to `mode: "readonly"`. Only pass `mode: "readwrite"` when intentional file edits (`workspace.edit`) or subprocess commands (`workspace.exec`) are required and approved.
- Never attempt to read or exfiltrate sensitive files (`.env`, `~/.ssh`, `~/.aws`, `*.pem`, `*.key`, `devices.json`) or bypass the workspace path jail.
- For setup, sandbox, or MCP discovery diagnostics, delegate to the read-only `code-mode-doctor` subagent.
