# Changelog

All notable changes to `antigravity-code-mode` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-11-30

### Added
- **QuickJS-NG WASM Sandbox Pool (`dist/sandbox-worker.mjs` + `dist/quickjs.wasm`)**: Warm `worker_threads` pool executing isolated TypeScript/JavaScript with linear WASM memory caps (`64 MB` default, `256 MB` max), hard wall-clock timeouts (`60s` default, `600s` max) with `worker.terminate()` respawn, per-run tool call caps (`25` default, `200` max), and automatic TypeScript stripping (`node:module.stripTypeScriptTypes` primary + `sucrase` fallback).
- **Runtime Host Policy Broker & Workspace SDK**: Runtime-resolved authorization for `workspace.{read,glob,grep,edit,exec}`, `mcp.<server>.<tool>()`, and `kv.{get,set,del,list}` with `readonly` default vs `readwrite` mode, `fs.realpathSync` symlink containment, sensitive path denylist (`.env`, `~/.ssh`, `~/.aws`, `auth*`, `*.pem/*.key`, `devices.json`), command/argument safety enforcement, and secret/ANSI output scrubbing.
- **0 ms Cold BM25 + Compact `.d.ts` Indexer & Upstream MCP Multiplexer**: Startup indexing of Antigravity `mcp_config.json`, active plugin configs, and `~/.gemini/antigravity/mcp/<server>/<tool>.json` pre-cached schemas without spawning upstream servers; lazy Stdio and Streamable HTTP connections with per-server circuit breakers and `ACM_DEPTH` recursion guard.
- **Off-Context `$ref` Spill Buffer & TTL `kv` Store**: Automatic spill of outputs exceeding `maxOutputBytes` (`16 KB` default) to host-side `$ref:<id>` handles with shape summaries, head/tail slices, and safe `jqPath` inspection via `cm_inspect`.
- **Antigravity Plugin Bundle, CLI & Hooks**: Strict 10-key `plugin.json`, POSIX cached `bin/acm-node` Node `>=20` resolver, `antigravity-code-mode` / `acm` CLI (`install`, `uninstall`, `detect`, `doctor`, `bench`, `status` with live `RefreshMcpServers`), `SessionStart` and `PreToolUse` lifecycle hooks, short-task discipline `rules/AGENTS.md`, `skills/code-mode/`, and read-only `agents/code-mode-doctor.md`.
- **Live `aux_pane` MCP App Inspector (`ui/inspector.html`)**: Single-file `@modelcontextprotocol/ext-apps` inspector surfacing live token savings, call DAG traces, BM25 schema explorer, and policy audit logs with Antigravity host theme support.
- **Reproducible Benchmark Suite (`bench/run-bench.mjs`)**: 60 synthetic enterprise MCP tool schemas, 24-file TypeScript workspace corpus, 113 KB incident dataset, and WASM latency suite (`97.79%` aggregate token reduction, `90.63%` round-trip reduction, `1.61 ms` warm p50).
- **Documentation, SEO/GEO Site & CI/CD**: Full architecture/security/benchmark docs, `llms.txt` + `llms-full.txt`, static GitHub Pages site with interactive calculator and `@graph` JSON-LD, and OIDC provenance release pipeline.
