# Code Mode Sandbox SDK Reference

Inside `cm_execute`, scripts run in a fresh QuickJS-NG WASM context with zero Node.js globals (`process`, `require`, `fs`, `fetch` are absent). Only three host-brokered async namespaces are exposed: `workspace`, `mcp`, and `kv`.

## `workspace.*`

All paths are resolved relative to the workspace root and verified via `fs.realpathSync` containment.

```ts
declare namespace workspace {
  function read(args: {
    path: string;
    startLine?: number;
    endLine?: number;
    maxBytes?: number;
  }): Promise<{ path: string; content: string; totalLines: number; truncated: boolean }>;

  function glob(args: {
    pattern: string;
    cwd?: string;
    maxResults?: number;
  }): Promise<{ matches: string[]; truncated: boolean }>;

  function grep(args: {
    pattern: string;
    path?: string;
    glob?: string;
    maxResults?: number;
    ignoreCase?: boolean;
  }): Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }>;

  // Requires mode: "readwrite"
  function edit(args: {
    path: string;
    target?: string;
    replacement?: string;
    content?: string;
    create?: boolean;
  }): Promise<{ path: string; changed: boolean; bytesWritten: number }>;

  // Requires mode: "readwrite"
  function exec(args: {
    command: string;
    args?: string[];
    cwd?: string;
    timeoutMs?: number;
  }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
}
```

## `kv.*`

Host-side TTL key-value store for persisting compact intermediate results across turns.

```ts
declare namespace kv {
  function get(key: string): Promise<unknown>;
  function set(key: string, value: unknown, ttlSec?: number): Promise<{ ok: true }>;
  function del(key: string): Promise<{ deleted: boolean }>;
  function list(): Promise<string[]>;
}
```

## `mcp.<server>.<tool>(args)`

Every discovered upstream MCP server (from `~/.gemini/config/mcp_config.json`, active plugins, `<workspace>/.agents/plugins`, and `~/.gemini/antigravity/mcp/`) is callable lazily under `mcp.<server>.<tool>(args)`.

- Call `cm_search({ query, server?, kind: "mcp" })` first to retrieve compact `.d.ts` parameter types.
- Upstream servers connect lazily on first invocation; `cm_search` never spawns child processes.
- Upstream stdio and Streamable HTTP transports are protected by a per-server circuit breaker (3 consecutive failures open the circuit for 30 seconds before half-open retry).

## Gateway Tools

| Tool | Purpose |
| --- | --- |
| `cm_search` | 0 ms BM25 + fuzzy search returning compact `.d.ts` declarations |
| `cm_execute` | Run TS/JS inside QuickJS-NG WASM with Policy Broker + `$ref` spill |
| `cm_inspect` | Read slices or `jqPath` extracts from `$ref:<id>` spill handles or run telemetry |
| `cm_open_inspector` | Open the `aux_pane` Code Mode Inspector MCP App |
