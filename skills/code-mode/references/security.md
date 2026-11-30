# Code Mode Security Model

Antigravity Code Mode enforces defense-in-depth across four independent layers.

## 1. QuickJS-NG WASM Isolation (`worker_threads`)
- Scripts execute inside `@jitl/quickjs-ng-wasmfile-release-sync` inside a dedicated Node.js `worker_threads` worker.
- No host Node globals (`process`, `require`, `globalThis.Buffer`, `child_process`, `fs`, `net`) exist in the VM.
- Prototype mutations (`Object.prototype`, `Array.prototype`) stay isolated to the ephemeral QuickJS context and are discarded after every turn.
- Hard resource budgets:
  - Memory limit: default 64 MB (ceiling 256 MB) via QuickJS `setMemoryLimit`.
  - Wall-clock interrupt: default 60s (ceiling 600s) via QuickJS interrupt handler plus host `worker.terminate()` and automatic pool respawn.
  - Tool call cap: default 25 calls per execution.
  - Output cap: default 16 KB (oversized output spills to `$ref:<id>` off-context).

## 2. Host-Side Policy Broker & Path Jail
- Every `workspace.*` and `mcp.*` call crosses a `MessagePort` RPC boundary to the host `PolicyBroker` before any I/O occurs.
- **Default `readonly` mode**: `workspace.edit` and `workspace.exec` are unconditionally denied unless the caller explicitly passed `mode: "readwrite"`.
- **Symlink-aware path jail**: Paths are canonicalized with `fs.realpathSync` (walking nearest existing ancestor for new files) to prevent `../` and symlink escapes outside the workspace root.
- **Sensitive path denylist**: Denied even in `readwrite` mode — includes `.env*`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `*.pem`, `*.key`, `*.p12`, `devices.json`, and credential/auth token stores.

## 3. Lifecycle `PreToolUse` Approval Hook
- `hooks/pre-tool-use.mjs` intercepts `.*cm_execute` before tool execution.
- Always outputs an explicit `decision` (`"allow"`, `"ask"`, `"force_ask"`, or `"deny"`).
- Fails closed (`"deny"`) on empty or malformed hook JSON.
- Requires interactive confirmation (`"ask"`) whenever `mode: "readwrite"`, `workspace.edit`, `workspace.exec`, or sensitive path patterns appear.

## 4. Secret Scrubbing & Recursion Guard
- All stdout, return values, error messages, and `workspace.exec` outputs pass through `redactSecrets` (scrubbing Bearer tokens, JWTs, `ghp_`/`gho_`/`sk-`/`npm_`/`xoxb-` tokens, and `ANTIGRAVITY_CSRF_TOKEN`) plus ANSI/control character stripping.
- Upstream MCP processes receive `ACM_DEPTH=1`; nested gateways detect `ACM_DEPTH >= 1` and refuse recursive `cm_execute` calls.
- Self servers (`code-mode`, `antigravity-code-mode_code-mode`) are always excluded from discovery.
