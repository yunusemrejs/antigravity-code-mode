# Benchmarks

Every metric in this document is measured directly against the repository's real QuickJS-NG WASM `SandboxPool`, `WorkspaceSdk`, `SpillStore`, and synthetic fixtures (`bench/fixtures/`) with zero synthetic or interpolated numbers.

## Reproduce Locally

```bash
# Human-readable summary
npm run bench

# Machine-readable JSON output (zero side effects on repo tree)
node bench/run-bench.mjs --json

# Via installed CLI
acm bench --json

# Write a JSON artifact to disk
node bench/run-bench.mjs --json --out /tmp/acm-bench.json
```

## Reference Environment

| Field | Value |
| :--- | :--- |
| **Package Version** | `1.0.0` |
| **Runtime** | Node.js `v24.13.0` |
| **Hardware** | Apple M1 Pro (`darwin` / `arm64`, 10 cores) |
| **Token Estimator** | `Math.ceil(utf8_bytes / 4)` (deterministic JSON/code BPE proxy; exact UTF-8 byte counts reported alongside) |
| **Fixture Corpus** | `60` enterprise MCP tool schemas (`5` servers), `24` TypeScript service/middleware files, `113,290 B` (`200`-record) incident payload |
| **Total Suite Wall Time** | `~0.44 s` |

## Measured Results

### Aggregate Summary (3 Multi-Tool & High-Payload Workloads)

| Metric | Naive MCP / Multi-Turn Baseline | Antigravity Code Mode (WASM) | Reduction |
| :--- | :---: | :---: | :---: |
| **Total Context Tokens** | `40,894` | `904` | **97.79%** (`39,990` tokens saved) |
| **Total LLM Round-Trips** | `32` turns | `3` turns | **90.63%** fewer turns |
| **WASM Sandbox Warm Execution** | — | `1.61 ms` p50 / `2.17 ms` p95 (`1.64 ms` mean) | `<2 ms` overhead |
| **WASM Worker Cold Boot** | — | `27.37 ms` (one-time per pool slot) | Amortized across session |

### Per-Scenario Breakdown

#### 1. 60-Tool Enterprise MCP Schema Catalog Discovery (`schema-catalog-60`)
Compares injecting all 60 raw JSON Schema tool definitions across 5 enterprise servers (`github`, `postgres`, `kubernetes`, `observability`, `slack`) into every LLM prompt turn vs. exposing Code Mode's fixed 4-tool surface plus an on-demand `cm_search` returning top-5 compact `.d.ts` declarations.

| Measurement | Naive Full Schema Injection | Antigravity Code Mode | Delta |
| :--- | :---: | :---: | :---: |
| **Serialized Payload Size** | `23,778 B` | `1,264 B` eager + `1,137 B` `.d.ts` | `-89.9%` bytes |
| **Context Tokens** | `5,945` | `601` (`316` eager + `285` `.d.ts`) | **89.89%** reduction (`94.68%` eager-only) |
| **Cold Index + BM25 Search Time** | Requires spawning upstream servers | `0.53 ms` index + `0.78 ms` search | `0` upstream servers spawned |
| **LLM Round-Trips** | `2` | `1` | `50.00%` |

#### 2. Multi-File Workspace Audit (`multi-file-workspace-audit`)
Runs a single TypeScript `cm_execute` program inside QuickJS-NG WASM scanning `24` TypeScript files (`bench/fixtures/workspace-corpus/`) using `workspace.glob`, `workspace.grep`, and `workspace.read` (20 policy-brokered sandbox tool calls) to count `TODO`/`FIXME`/`DEPRECATED` markers and identify the highest-timeout service, returning a `488 B` summary. Naive baseline issues `glob` + `grep` + `24` sequential file reads into context.

| Measurement | Naive Multi-Turn Tools | Antigravity Code Mode | Delta |
| :--- | :---: | :---: | :---: |
| **Context Payload Size** | `26,502 B` | `488 B` | `-98.16%` bytes |
| **Context Tokens** | `6,626` | `122` | **98.16%** reduction (`6,504` saved) |
| **LLM Round-Trips** | `26` turns | `1` turn | **96.15%** collapse |
| **WASM Sandbox Wall Time** | — | `81.30 ms` (incl. TS strip + 20 FS calls) | Sub-100 ms |

#### 3. Large API Payload Filtering & `$ref` Spill Compression (`large-payload-filter-and-spill`)
Calls an upstream `mcp.observability.list_incidents` tool returning `200` structured incident records (`113,290 B` / `28,323` tokens). Inside QuickJS-NG WASM, the agent filters off-context to the `5` active `P0` triggered incidents (`721 B`). Also benchmarks automatic `SpillStore` `$ref:<id>` preview compression when raw output spills unaggregated (`maxOutputBytes: 2048`).

| Measurement | Naive Raw Payload | Code Mode (Off-Context Filter) | Code Mode (Auto `$ref` Spill) |
| :--- | :---: | :---: | :---: |
| **Context Payload Size** | `113,290 B` | `721 B` | `2,048 B` preview + `$ref:<id>` |
| **Context Tokens** | `28,323` | `181` | `512` |
| **Token Reduction** | — | **99.36%** (`28,142` saved) | **98.19%** |
| **LLM Round-Trips** | `4` turns | `1` turn (**75.00%** collapse) | `1`–`2` turns (with `cm_inspect`) |
| **WASM Sandbox Wall Time** | — | `143.05 ms` | — |

#### 4. QuickJS-NG WASM Sandbox Latency (`wasm-sandbox-latency`)
Measures one-time cold `worker_threads` + `quickjs.wasm` initialization followed by 10 consecutive TypeScript executions in fresh isolated QuickJS contexts (after 1 untimed warmup run).

| Metric | Measured Latency |
| :--- | :---: |
| **Cold Worker + WASM Boot** | `27.37 ms` |
| **Warm Execution Min** | `1.26 ms` |
| **Warm Execution p50 (Median)** | `1.61 ms` |
| **Warm Execution p95** | `2.17 ms` |
| **Warm Execution Mean** | `1.64 ms` |

## Honest Ceiling: When NOT to Use Code Mode

Code Mode is **not** a win for trivial 1–2 step tasks:
- Reading a single known file (`read_file`) or running one short shell command (`run_command`) natively in Antigravity avoids generating wrapper TypeScript and invoking `cm_execute`.
- For that reason, `rules/AGENTS.md` instructs Antigravity agents to keep simple 1–2 call actions native and switch to `cm_search` + `cm_execute` specifically for **3+ multi-step tool chains, multi-file scans, fan-out `Promise.all` MCP queries, and large-payload filtering**.

See also: [ARCHITECTURE.md](ARCHITECTURE.md) · [SECURITY.md](SECURITY.md)
