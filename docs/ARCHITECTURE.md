# Architecture

`antigravity-code-mode` brings programmatic multi-tool orchestration and off-context data processing to **Antigravity** (Desktop App/IDE and CLI) via a zero-dependency, two-plane MCP gateway.

## High-Level Topology

```mermaid
flowchart LR
    LLM["Antigravity Agent<br/>(Desktop IDE / CLI)"] -->|"4 Eager MCP Tools (~316 tok)"| GW["Code Mode MCP Gateway<br/>(dist/mcp-server.mjs)"]

    subgraph CTRL["Control & Index Plane (Host Node.js >=20)"]
        IDX["0ms BM25 + Fuzzy Indexer<br/>& Compact .d.ts Compiler"]
        POL["Runtime Host Policy Broker<br/>(Mode / Path Jail / Budgets / Secret Scrub)"]
        STR["Off-Context SpillStore ($ref)<br/>& TTL KV Store"]
        TEL["Telemetry Ring Buffer<br/>& aux_pane MCP App UI"]
    end

    subgraph EXEC["Isolated Execution Plane"]
        WASM["Warm worker_threads Pool<br/>(QuickJS-NG WASM • Linear Memory)"]
    end

    GW --> IDX
    GW --> POL
    GW --> TEL
    POL <-->|"Async MessagePort RPC"| WASM
    POL <--> STR

    POL -->|"Realpath Jail"| WS["Workspace SDK<br/>(read / glob / grep / edit / exec)"]
    POL -->|"Lazy Connect + Circuit Breaker"| MUX["Upstream MCP Multiplexer<br/>(Stdio & Streamable HTTP)"]
    IDX -.->|"0ms Cold Read"| CACHE["~/.gemini/antigravity/mcp/<br/>*/*.json + mcp_config.json"]
```

## Plane 1: Control & Index Plane (`dist/mcp-server.mjs`)

### Minimal 4-Tool Surface
Rather than injecting dozens of raw JSON Schema definitions into every prompt turn, the gateway exposes exactly **4 LLM-visible tools** (~316 tokens total):

| Tool | Purpose |
| :--- | :--- |
| `cm_search` | BM25 + fuzzy discovery over upstream MCP tools, `workspace.*`, and `kv.*`, returning compact TypeScript `.d.ts` declarations instead of verbose JSON Schema. |
| `cm_execute` | Executes TypeScript or JavaScript inside a fresh QuickJS-NG WASM context with `workspace.*`, `mcp.<server>.<tool>()`, and `kv.*` async bindings. |
| `cm_inspect` | Paginates or queries (`jqPath`) a spilled `$ref:<id>` handle or inspects a past execution run's telemetry without pulling raw megabytes into context. |
| `cm_open_inspector` | Opens the live Antigravity `aux_pane` Inspector (`ui://code-mode/inspector.html`) via `@modelcontextprotocol/ext-apps`. |

Two additional **app-only** tools (`cm_inspector_snapshot`, `cm_inspector_action` with `_meta.ui.visibility: ["app"]`) serve the `aux_pane` UI without cluttering the LLM tool list.

### 0 ms Cold Schema Indexing (`src/indexer/`)
Antigravity persists lazy MCP tool schemas to `~/.gemini/antigravity/mcp/<serverName>/<toolName>.json`. At gateway startup:
1. `config-discovery.mjs` reads `~/.gemini/config/mcp_config.json`, active plugin configs under `~/.gemini/config/plugins/*/mcp_config.json`, and workspace plugin configs `<workspace>/.agents/plugins/*/mcp_config.json` (respecting `disabled: true`).
2. Self-entries (`code-mode`, `antigravity-code-mode`, `antigravity-code-mode_code-mode`) are excluded automatically, and `ACM_DEPTH` blocks indirect recursion.
3. Pre-cached JSON schemas (`parameters ?? inputSchema`) are indexed immediately into an in-memory zero-dependency BM25 + fuzzy index (`bm25-index.mjs`) and compiled on demand by `dts-compiler.mjs` into single-line TypeScript signatures. **Zero upstream MCP server processes are spawned during startup or `cm_search`.**

### Upstream MCP Multiplexer (`src/multiplexer/`)
- **Lazy Connection:** Upstream Stdio or Streamable HTTP MCP servers connect only on the first `mcp.<server>.<tool>()` invocation inside `cm_execute`.
- **Circuit Breaker:** Each upstream server maintains an independent circuit breaker (3 consecutive crashes/timeouts trip open for 30s, then transition to half-open) so one unhealthy server never stalls the gateway.
- **Credential Isolation:** Upstream server env vars and HTTP auth headers stay strictly on the host side; they are never serialized into the WASM sandbox.

## Plane 2: Isolated Execution Plane (`dist/sandbox-worker.mjs` + `dist/quickjs.wasm`)

### Why QuickJS-NG WASM + `worker_threads`?
- **Stronger boundary than `node:vm`:** Untrusted LLM-generated code runs inside WebAssembly linear memory with zero Node.js globals (`process`, `require`, `fs`, `fetch`, `Buffer`), enforcing `setMemoryLimit` (`64 MB` default, `256 MB` ceiling) and `maxStackSize` (`256 KB`).
- **Deterministic hard preemption:** Infinite loops or CPU bombs cannot starve the MCP gateway event loop; when `timeoutMs` expires, the host calls `worker.terminate()` and transparently respawns a fresh warm worker slot.
- **No `-asyncify` penalty:** Host calls (`workspace.*`, `mcp.*`, `kv.*`) bridge asynchronously over `MessagePort` using `ctx.newPromise()` + QuickJS pending job pumping, avoiding `-asyncify`'s ~2x binary bloat and ~40% throughput slowdown.
- **Sub-2ms warm execution:** A warm worker keeps `quickjs.wasm` instantiated and allocates a clean QuickJS context per run (`1.61 ms` median warm execution on Apple M1 Pro / Node v24.13.0).

### TypeScript Stripping (`src/sandbox/ts-stripper.mjs`)
- **Primary (Node >= 22.6):** Built-in `node:module.stripTypeScriptTypes`.
- **Fallback (Node 20.0–22.5):** Prebundled `sucrase` (`transforms: ["typescript"]`).

## Off-Context State: SpillStore (`$ref`) & TTL `kv`

- **`SpillStore` (`src/store/spill-store.mjs`):** Any `cm_execute` return payload exceeding `maxOutputBytes` (`16 KB` default, `256 KB` max) is scrubbed for secrets, persisted in an in-memory TTL store (`30m` default, `256` entries / `64 MB` cap), and replaced with a `$ref:<hex>` handle + structural shape summary + head/tail preview. The agent can drill into specific slices via `cm_inspect({ handleId, jqPath, offset, limit })` using a safe non-`eval` path evaluator.
- **`KvStore` (`src/store/kv-store.mjs`):** Enables multi-turn workflows to pass intermediate structured datasets across `cm_execute` turns via `kv.set/get/del/list` (`1h` default TTL, `512` keys / `32 MB` cap) without round-tripping raw JSON through the LLM context window.

## Antigravity Plugin Integration & Zero-Dependency Packaging

- **Zero Runtime Dependencies (`"dependencies": {}`):** `scripts/build.mjs` bundles all runtime code into `dist/mcp-server.mjs`, `dist/sandbox-worker.mjs`, `dist/quickjs.wasm`, and `ui/inspector.html`. `npx antigravity-code-mode install` requires zero `node_modules` installation and zero `node-gyp` compilation.
- **Zero-Fork Node Wrapper (`bin/acm-node`):** POSIX `sh` launcher resolving Node `>=20` across GUI-stripped `PATH` environments (Homebrew, nvm, fnm, volta, mise, asdf) with a cached path under `${PLUGIN_DATA}/.node-bin-cache`.
- **Lifecycle Hooks (`hooks.json`):** `SessionStart` injects concise indexing readiness context; `PreToolUse` (`matcher: ".*cm_execute"`) always returns an explicit `decision` (`allow` for read-only, `ask` for `readwrite` or `workspace.exec`).
- **Live Inspector (`ui/inspector.html`):** Single-file `@modelcontextprotocol/ext-apps` UI bound to `ui://code-mode/inspector.html` with Antigravity CSS theme tokens (`--color-background-primary`, dark/light modes).

See also: [SECURITY.md](SECURITY.md) · [BENCHMARKS.md](BENCHMARKS.md) · [RELEASE_AND_SEO_CHECKLIST.md](RELEASE_AND_SEO_CHECKLIST.md)
