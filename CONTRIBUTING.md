# Contributing to Antigravity Code Mode

Thank you for helping improve `antigravity-code-mode`! This repository is an unofficial, Antigravity-exclusive (Antigravity Desktop App/IDE + Antigravity CLI) open-source plugin.

## Scope Boundaries

- **Target platform:** Antigravity Desktop App/IDE and Antigravity CLI (`~/.gemini/config/plugins/antigravity-code-mode`).
- **Out of scope:** Third-party harnesses (Cursor, Claude Code, Codex, Windsurf, OpenCode, Gemini CLI) and `.claude-plugin/marketplace.json` are intentionally excluded to keep the runtime lean and Antigravity-native.
- **Zero runtime dependencies:** `"dependencies"` in `package.json` MUST remain `{}`. All runtime libraries are kept in `devDependencies` and prebundled into `dist/` and `ui/inspector.html` by `npm run build`.

## Development Setup

Requirements: **Node.js >= 20.0.0** and `npm`.

```bash
git clone https://github.com/yunusemrejs/antigravity-code-mode.git
cd antigravity-code-mode
npm install
npm run build
```

## Verification Checklist Before Opening a PR

Run every gate locally and confirm exit code `0`:

```bash
npm run build                    # Rebuilds dist/ and ui/inspector.html
npm test                         # Unit + adversarial sandbox & policy tests
npm run test:sandbox             # Focused QuickJS-NG WASM escape & path-jail tests
npm run validate                 # plugin.json allowlist, version parity, SKILL.md <=200 lines, AGENTS.md <=3KB
npm run pack:check               # Verifies npm tarball excludes src/, test/, e2e/, site/, *.map
node bench/run-bench.mjs --json  # Confirms reproducible benchmark execution
```

## Version Parity Rule

Whenever bumping the release version, update all three files identically (enforced by CI and `scripts/validate-plugin.mjs`):
1. `package.json` (`"version"`)
2. `plugin.json` (`"version"`)
3. `CITATION.cff` (`version:`)

## Security Disclosures

Please do not open public GitHub issues for sandbox escapes, path-jail bypasses, or secret leakage vulnerabilities. Follow the private reporting instructions in [SECURITY.md](docs/SECURITY.md).
