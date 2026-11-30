# Third-Party Notices

`antigravity-code-mode` distributes prebundled runtime artifacts under `dist/` and `ui/inspector.html` with zero runtime `node_modules` dependencies (`"dependencies": {}`). The following third-party open-source packages are bundled into the release artifacts or used during the build pipeline.

## Bundled Runtime Components

### QuickJS-NG & `quickjs-emscripten`
- **Packages:** `@jitl/quickjs-ng-wasmfile-release-sync`, `quickjs-emscripten-core`
- **Upstream Projects:** QuickJS-NG (`quickjs-ng/quickjs`), `justjake/quickjs-emscripten`
- **License:** MIT License
- **Copyright:** Fabrice Bellard, Charlie Gordon, QuickJS-NG Contributors, Jake Teton-Landis
- **Usage:** WebAssembly JS runtime (`dist/quickjs.wasm`) and TypeScript/JS host bindings providing linear-memory sandbox isolation inside `dist/sandbox-worker.mjs`.

### Model Context Protocol TypeScript SDK
- **Package:** `@modelcontextprotocol/sdk`
- **Upstream Project:** `modelcontextprotocol/typescript-sdk`
- **License:** MIT License
- **Copyright:** Anthropic, PBC & Model Context Protocol Contributors
- **Usage:** Stdio JSON-RPC 2.0 server transport, upstream MCP client transports (Stdio and Streamable HTTP), and protocol schema types bundled into `dist/mcp-server.mjs`.

### Model Context Protocol Apps SDK
- **Package:** `@modelcontextprotocol/ext-apps`
- **Upstream Project:** `modelcontextprotocol/ext-apps`
- **License:** MIT License
- **Copyright:** Model Context Protocol Contributors
- **Usage:** MCP App UI handshake (`ui/notifications/initialized`, `onhostcontextchanged`, `ontoolresult`, `callServerTool`) bundled into `ui/inspector.html`.

### Sucrase
- **Package:** `sucrase`
- **Upstream Project:** `alangpierce/sucrase`
- **License:** MIT License
- **Copyright:** Alan Pierce
- **Usage:** Lightweight TypeScript type-stripping fallback for Node.js `20.0`–`22.5` runtimes where `node:module.stripTypeScriptTypes` is not available.

## Build-Time Tooling (Not Distributed in Runtime Tarball)

### esbuild
- **Package:** `esbuild`
- **Upstream Project:** `evanw/esbuild`
- **License:** MIT License
- **Copyright:** Evan Wallace
- **Usage:** Bundling `src/` into standalone ESM runtime outputs (`dist/mcp-server.mjs`, `dist/sandbox-worker.mjs`, `ui/inspector.html`).

---

## Trademark & Non-Affiliation Notice

`antigravity-code-mode` is an independent, unofficial open-source project. It is not affiliated with, endorsed by, or sponsored by Google LLC or Anthropic, PBC. All product names, logos, and brands are property of their respective owners.
