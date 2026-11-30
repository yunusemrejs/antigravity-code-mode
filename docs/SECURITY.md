# Security Architecture & Threat Model

`antigravity-code-mode` executes LLM-generated TypeScript/JavaScript locally inside an Antigravity workspace. Unlike approaches that rely solely on static AST/regex pre-classifiers (which cannot inspect dynamically constructed paths, URLs, or shell arguments), `antigravity-code-mode` enforces **two independent defense layers**:

1. **QuickJS-NG WebAssembly Sandbox Isolation** (untrusted code cannot access host memory, globals, filesystem, or network directly).
2. **Runtime Host Policy Broker** (every host capability call is authorized at runtime *after* dynamic arguments are resolved).

## Threat Model & Mitigations

| Threat Class | Attack Vector | Defense Layer & Enforcement |
| :--- | :--- | :--- |
| **Host Escape / RCE** | Prototype pollution, `process.binding`, `require("child_process")`, `Function("return process")()` | QuickJS-NG WASM linear memory in isolated `worker_threads`; zero Node.js globals exposed; fresh QuickJS context per execution. |
| **CPU DoS / Infinite Loop** | `while (true) {}`, pathological regex backtracking | Wall-clock `timeoutMs` (`60s` default, `600s` max) terminates the worker thread via `worker.terminate()` and respawns a clean replacement. `workspace.grep` also enforces per-call timeouts and ReDoS guards. |
| **Memory Exhaustion (OOM)** | Allocating gigabyte strings/typed arrays in sandbox | QuickJS `setMemoryLimit` (`64 MB` default, `256 MB` max) + `maxStackSize` (`256 KB`); OOM aborts only the isolated context/worker. |
| **API / Tool Call Amplification** | Loop calling expensive upstream MCP tools indefinitely | Hard host-side `maxToolCalls` cap (`25` default, `200` ceiling) enforced by `PolicyBroker` across `workspace.*` and `mcp.*`. |
| **Workspace Escape / Symlink Traversal** | `../../etc/passwd`, symlinks pointing outside workspace, creating files through symlinked parents | `path-jail.mjs` resolves canonical paths via `fs.realpathSync` (and nearest existing ancestor `realpathSync` for new files), denying any target outside the canonical workspace root. |
| **Credential & Secret Exfiltration** | Reading `.env`, `~/.ssh/id_rsa`, `~/.aws/credentials`, `*.pem`, `devices.json`, or echoing upstream tokens | 1) `sensitive-paths.mjs` blocks sensitive filenames/directories even in `readwrite` mode. 2) `process.env` and upstream MCP auth headers never enter WASM. 3) `redactSecrets()` masks Bearer tokens, JWTs, `ghp_`/`gho_`/`sk-`/`npm_`/`xoxb-` keys, and `ANTIGRAVITY_CSRF_TOKEN` in all outputs, logs, and `$ref` spills. |
| **Unauthorized Mutations** | Accidental file edits, shell commands, or mutating MCP calls during exploration | `cm_execute` defaults to `mode: "readonly"`, denying `workspace.edit`, `workspace.exec`, and mutating MCP calls. `PreToolUse` hook gates `readwrite` and `workspace.exec` with an explicit user confirmation decision. |
| **Shell / Wrapper Bypass in `workspace.exec`** | `sh -c`, `sudo`, `curl`, `node -e`, `git -c`, `find -exec` | `workspace.exec` runs `execFile` (`shell: false`), blocks shell/script/dangerous wrapper binaries and dangerous flags (`git config`/`-c`, `find -exec`), and strips child environment to a minimal safe allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TERM`, `NODE_ENV`). |
| **Prompt Injection / Terminal Spoofing** | Upstream MCP payload returning ANSI escape sequences or giant payloads | Output scrubber strips ANSI/control characters; outputs over `maxOutputBytes` (`16 KB` default) spill to `$ref:<id>` with sanitized head/tail slices. |
| **Gateway Recursion Loop** | Upstream config re-invoking `antigravity-code-mode` | Self-server exclusion (`code-mode`, `antigravity-code-mode`, `antigravity-code-mode_code-mode`) plus `ACM_DEPTH` environment recursion guard (`MAX_ACM_DEPTH = 1`). |

## Hard Resource Ceilings

All caller-supplied budgets are clamped fail-closed in `src/shared/constants.mjs`:

| Budget | Default | Hard Ceiling |
| :--- | :---: | :---: |
| QuickJS WASM Memory (`memoryBytes`) | `64 MB` | `256 MB` |
| QuickJS Call Stack | `256 KB` | `256 KB` |
| Wall-Clock Timeout (`timeoutMs`) | `60 s` | `600 s` |
| Tool Calls per Execution (`maxToolCalls`) | `25` | `200` |
| Inline Return Output (`maxOutputBytes`) | `16 KB` | `256 KB` |
| SpillStore Retention | `30 min` / `256` entries | `64 MB` total |
| KV Store Retention | `60 min` / `512` entries | `32 MB` total |
| `workspace.exec` Timeout | `15 s` | `60 s` |

## Sensitive Path Denylist

Denied unconditionally in both `readonly` and `readwrite` modes:
- Environment files: `.env`, `.env.*` (`.env.local`, `.env.production`, etc.)
- SSH & cloud credentials: `~/.ssh/**`, `~/.aws/**`, `~/.gnupg/**`, `~/.kube/**`, `~/.docker/config.json`, `~/.npmrc`, `~/.netrc`
- Private keys & certificates: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`
- Antigravity & plugin auth stores: `~/.gemini/antigravity/auth*`, `devices.json`, token/credential stores

## Security Verification

Adversarial security regressions are tested automatically on every CI run via `npm run test:sandbox` (`test/sandbox-escape.test.mjs`, `test/policy-jail.test.mjs`), covering infinite loops, OOM allocation bombs, prototype pollution, `process.env` probing, symlink traversal, sensitive file reads/writes, secret redaction, and `workspace.exec` shell bypass attempts.

## Reporting a Vulnerability

If you discover a sandbox escape, path-jail bypass, policy broker flaw, or secret leak:
1. **Do not** open a public GitHub issue or pull request with exploit details.
2. Report privately via [GitHub Security Advisories](https://github.com/yunusemrejs/antigravity-code-mode/security/advisories/new).
3. Include a minimal reproduction script, Node.js version, OS, and expected vs. observed behavior.

See also: [ARCHITECTURE.md](ARCHITECTURE.md) · [BENCHMARKS.md](BENCHMARKS.md)
