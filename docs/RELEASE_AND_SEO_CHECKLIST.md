# Release, Supply-Chain & SEO/GEO Launch Checklist

Operational checklist for cutting a verified `antigravity-code-mode` release on npm, GitHub Releases, and GitHub Pages.

## 1. Pre-Release Technical & Supply-Chain Gate

Run every command locally on a clean working tree and confirm exit code `0`:

- [ ] **Version Parity Check:** Verify identical semantic version across `package.json`, `plugin.json`, `CITATION.cff`, and `CHANGELOG.md`.
- [ ] **Rebuild Runtime Bundles:** `npm run build` (`dist/mcp-server.mjs`, `dist/sandbox-worker.mjs`, `dist/quickjs.wasm`, `ui/inspector.html`).
- [ ] **Unit & Adversarial Sandbox Tests:** `npm test` and `npm run test:sandbox` (infinite loop, OOM, prototype pollution, symlink escape, `.env`/secret redaction).
- [ ] **Plugin Allowlist & Scope Gate:** `npm run validate` (`scripts/validate-plugin.mjs` verifies 10-key `plugin.json`, `SKILL.md <= 200` lines, `rules/AGENTS.md <= 3 KB`, Antigravity-only scope, version parity).
- [ ] **Zero-Dep Tarball Audit:** `npm run pack:check` (`npm pack --dry-run --json` confirms `"dependencies": {}`, includes `dist/`, `ui/`, `bin/`, `llms*.txt`, and excludes `src/`, `test/`, `e2e/`, `site/`, `*.map`, `.DS_Store`).
- [ ] **Benchmark Freshness:** `node bench/run-bench.mjs --json` — update [BENCHMARKS.md](BENCHMARKS.md) and [README.md](../README.md) if numbers shift materially.
- [ ] **Live Local Install Smoke Test:** `npx . install --scope global --force && acm doctor` confirms all checks `PASS` and live `RefreshMcpServers` succeeds if Antigravity is running.

## 2. Tagging & Automated npm OIDC Provenance Publish

1. Commit release changes and tag with `vX.Y.Z`:
   ```bash
   git tag -a v1.0.0 -m "v1.0.0"
   git push origin main --tags
   ```
2. `.github/workflows/release.yml` automatically:
   - Fails closed if `tag !== package.json.version !== plugin.json.version !== CITATION.cff version`.
   - Builds, tests, validates plugin manifests, and runs `npm publish --provenance --access public` using GitHub Actions OIDC (`id-token: write`).
   - Publishes the GitHub Release notes.
3. Verify the **Provenance** badge appears on `https://www.npmjs.com/package/antigravity-code-mode`.

## 3. GitHub Repository & Social Metadata

- [ ] **Description (<160 chars):** `Unofficial Claude Code Mode for Antigravity — WASM QuickJS-NG sandbox + BM25 MCP gateway + workspace SDK cutting multi-tool context tokens by up to 98%.`
- [ ] **Homepage URL:** `https://yunusemrejs.github.io/antigravity-code-mode/`
- [ ] **GitHub Topics (20 max):** `antigravity`, `antigravity-plugin`, `code-mode`, `claude-code`, `mcp`, `model-context-protocol`, `mcp-server`, `mcp-app`, `codemode`, `quickjs`, `wasm`, `sandbox`, `ai-agents`, `context-engineering`, `token-optimization`, `programmatic-tool-calling`, `agent-skills`, `typescript`, `nodejs`, `cli`
- [ ] **Social Preview Image:** Upload `docs/assets/social-preview.png` (`1280×640`) in **Settings → General → Social preview**.

## 4. GitHub Pages, Technical SEO & GEO Verification

- [ ] Enable **Settings → Pages → Source: GitHub Actions** and confirm `.github/workflows/pages.yml` succeeds.
- [ ] Verify HTTP `200 OK` on every canonical & AI discovery URL:
  - `https://yunusemrejs.github.io/antigravity-code-mode/`
  - `https://yunusemrejs.github.io/antigravity-code-mode/robots.txt`
  - `https://yunusemrejs.github.io/antigravity-code-mode/sitemap.xml`
  - `https://yunusemrejs.github.io/antigravity-code-mode/llms.txt`
  - `https://yunusemrejs.github.io/antigravity-code-mode/assets/social-preview.png`
  - `https://raw.githubusercontent.com/yunusemrejs/antigravity-code-mode/main/llms.txt`
  - `https://raw.githubusercontent.com/yunusemrejs/antigravity-code-mode/main/llms-full.txt`
- [ ] Validate structured data (`SoftwareApplication`, `SoftwareSourceCode`, `FAQPage`, `HowTo`, `Person`) in Google Rich Results Test and OpenGraph preview in social card debuggers.
- [ ] Submit `https://yunusemrejs.github.io/antigravity-code-mode/sitemap.xml` to Google Search Console and Bing Webmaster Tools.

## 5. Community Distribution

- [ ] Open PRs to curated MCP directories (`awesome-mcp-servers`, `modelcontextprotocol/servers` community index) referencing the verified npm package and QuickJS-NG WASM sandbox architecture.
- [ ] Publish technical launch breakdown highlighting the QuickJS-NG WASM + Runtime Host Policy Broker + 0 ms BM25 `.d.ts` indexing benchmark results.
