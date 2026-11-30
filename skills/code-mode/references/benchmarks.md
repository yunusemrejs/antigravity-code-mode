# Code Mode Benchmarks Reference

Run the reproducible local benchmark suite at any time:

```bash
acm bench
acm bench --json
```

## What Is Measured

1. **50+ Tool Catalog Discovery (0 ms Cold Index vs. Naive Full Schema Load)**
   - **Naive baseline**: Injecting 50+ full JSON Schema tool definitions upfront consumes tens of thousands of prompt tokens on every conversation turn.
   - **Code Mode**: Exposes 4 gateway tools plus on-demand `cm_search` returning compact `.d.ts` signatures for only the top-K relevant tools — eliminating >85–95% of schema token overhead with 0 ms cold startup (zero upstream spawns during search).

2. **Multi-File Codebase Audit (1 Turn vs. N Sequential Turns)**
   - **Naive baseline**: Listing 30+ files and reading/grepping them across sequential LLM turns sends raw file contents into context and incurs N+1 LLM round-trips.
   - **Code Mode**: One `cm_execute` script runs `workspace.glob`, `workspace.grep`, and targeted `workspace.read` inside QuickJS-NG WASM and returns only the distilled JSON summary (<500 bytes).

3. **High-Payload API Filtering & `$ref` Spill**
   - **Naive baseline**: Returning a 40 KB+ JSON response from an upstream MCP server dumps ~10,000+ raw tokens directly into the model context.
   - **Code Mode**: Filters and aggregates inside the sandbox, or automatically spills oversized payloads to `$ref:<id>` for targeted `cm_inspect` slicing.

4. **Warm Sandbox Latency**
   - Warm `worker_threads` pool executes TypeScript/JavaScript inside QuickJS-NG WASM in low single-digit milliseconds without cold-booting Node or external containers.

See `docs/BENCHMARKS.md` in the repository for raw JSON benchmark runs and environment details.
