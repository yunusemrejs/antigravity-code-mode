#!/usr/bin/env node
// Validates Antigravity Code Mode plugin structure, manifest allowlist, version parity,
// short-task guardrails, zero runtime dependencies, hooks, wrapper, and UI bundle.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const AS_JSON = process.argv.includes("--json");

const PLUGIN_ALLOWLIST = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "logo",
  "suggestedPrompts",
  "disabled",
]);

const checks = [];
function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), status: ok ? "PASS" : "FAIL", detail });
}

function readText(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function readJson(rel) {
  return JSON.parse(readText(rel));
}

function run() {
  // 1. package.json
  let pkg = null;
  try {
    pkg = readJson("package.json");
    const depsEmpty =
      pkg.dependencies === undefined ||
      (typeof pkg.dependencies === "object" &&
        pkg.dependencies !== null &&
        Object.keys(pkg.dependencies).length === 0);
    check(
      "package_zero_deps",
      pkg.name === "antigravity-code-mode" &&
        pkg.type === "module" &&
        depsEmpty &&
        String(pkg.engines?.node || "").includes("20"),
      `name=${pkg.name}, type=${pkg.type}, deps=${Object.keys(pkg.dependencies || {}).length}, node=${pkg.engines?.node}`,
    );
  } catch (err) {
    check("package_zero_deps", false, `Failed reading package.json: ${err.message}`);
  }

  // 2. plugin.json strict 10-key allowlist
  let pj = null;
  try {
    pj = readJson("plugin.json");
    const extraKeys = Object.keys(pj).filter((k) => !PLUGIN_ALLOWLIST.has(k));
    check(
      "plugin_allowlist",
      extraKeys.length === 0 && pj.name === "antigravity-code-mode",
      extraKeys.length === 0
        ? `Strict 10-key allowlist verified (${Object.keys(pj).length} keys)`
        : `Disallowed plugin.json keys: ${extraKeys.join(", ")}`,
    );

    const promptsOk =
      Array.isArray(pj.suggestedPrompts) &&
      pj.suggestedPrompts.length >= 1 &&
      pj.suggestedPrompts.length <= 3;
    check(
      "plugin_suggested_prompts",
      promptsOk,
      `suggestedPrompts count=${Array.isArray(pj.suggestedPrompts) ? pj.suggestedPrompts.length : "invalid"} (must be 1..3)`,
    );

    const logoRel = pj.logo;
    const logoAbs = logoRel ? path.join(REPO_ROOT, logoRel) : "";
    let logoOk = false;
    if (logoAbs && fs.existsSync(logoAbs)) {
      const svg = fs.readFileSync(logoAbs, "utf8");
      logoOk = /<svg\b[^>]*>/i.test(svg) && /<\/svg>/i.test(svg);
    }
    check("plugin_logo", logoOk, logoOk ? `${logoRel} valid SVG` : `Invalid or missing logo: ${logoRel}`);
  } catch (err) {
    check("plugin_allowlist", false, `Failed reading plugin.json: ${err.message}`);
  }

  // 3. Version parity (package.json, plugin.json, and CITATION.cff if present)
  if (pkg && pj) {
    let parityOk = pj.version === pkg.version;
    let detail = `package.json=${pkg.version}, plugin.json=${pj.version}`;
    const cffPath = path.join(REPO_ROOT, "CITATION.cff");
    if (fs.existsSync(cffPath)) {
      const cffText = fs.readFileSync(cffPath, "utf8");
      const m = cffText.match(/^version:\s*["']?([^\s"']+)["']?\s*$/m);
      const cffVer = m ? m[1] : null;
      parityOk = parityOk && cffVer === pkg.version;
      detail += `, CITATION.cff=${cffVer}`;
    }
    check("version_parity", parityOk, detail);
  }

  // 4. mcp_config.json
  try {
    const mcp = readJson("mcp_config.json");
    const srv = mcp?.mcpServers?.["code-mode"];
    const cmdOk = srv?.command === "sh" && !String(srv?.command || "").includes("${PLUGIN_ROOT}");
    const argsStr = Array.isArray(srv?.args) ? srv.args.join(" ") : "";
    const argsOk =
      argsStr.includes("${PLUGIN_ROOT}/bin/acm-node") &&
      argsStr.includes("${PLUGIN_ROOT}/dist/mcp-server.mjs") &&
      argsStr.includes("${PLUGIN_DATA}");
    const envOk =
      srv?.env?.ACM_PLUGIN_ROOT === "${PLUGIN_ROOT}" &&
      srv?.env?.ACM_PLUGIN_DATA === "${PLUGIN_DATA}" &&
      srv?.env?.ACM_DATA_DIR === "${PLUGIN_DATA}";
    check(
      "mcp_config",
      Boolean(srv && cmdOk && argsOk && envOk),
      `command=${srv?.command}, argsOk=${argsOk}, envOk=${envOk}`,
    );
  } catch (err) {
    check("mcp_config", false, `Failed reading mcp_config.json: ${err.message}`);
  }

  // 5. hooks.json
  try {
    const hooks = readJson("hooks.json");
    const lc = hooks?.["antigravity-code-mode-lifecycle"];
    const ssOk =
      Array.isArray(lc?.SessionStart) &&
      lc.SessionStart.length >= 1 &&
      /acm-node.*session-start\.mjs/.test(String(lc.SessionStart[0]?.command || ""));
    const pre = lc?.PreToolUse?.[0];
    const preOk =
      pre?.matcher === ".*cm_execute" &&
      Array.isArray(pre?.hooks) &&
      pre.hooks.length >= 1 &&
      /acm-node.*pre-tool-use\.mjs/.test(String(pre.hooks[0]?.command || ""));
    check(
      "hooks_config",
      ssOk && preOk,
      `SessionStart=${ssOk}, PreToolUse(${pre?.matcher})=${preOk}`,
    );
  } catch (err) {
    check("hooks_config", false, `Failed reading hooks.json: ${err.message}`);
  }

  // 6. rules/AGENTS.md (< 3072 bytes target, < 24000 hard cap)
  try {
    const agentsText = readText("rules/AGENTS.md");
    const bytes = Buffer.byteLength(agentsText, "utf8");
    check(
      "rules_agents_size",
      bytes > 0 && bytes < 3072 && bytes < 24000,
      `rules/AGENTS.md = ${bytes} bytes (must be < 3072 bytes)`,
    );
  } catch (err) {
    check("rules_agents_size", false, `Missing rules/AGENTS.md: ${err.message}`);
  }

  // 7. skills/code-mode/SKILL.md (< 200 lines) & references
  try {
    const skillText = readText("skills/code-mode/SKILL.md");
    const lines = skillText.split(/\r?\n/).length;
    const hasFrontmatter = /^---\r?\n[\s\S]*?\bname:\s*\S+[\s\S]*?\bdescription:\s*\S+[\s\S]*?\r?\n---/.test(
      skillText,
    );
    const refs = [
      "skills/code-mode/references/sdk.md",
      "skills/code-mode/references/security.md",
      "skills/code-mode/references/benchmarks.md",
    ];
    const refsOk = refs.every((r) => {
      const abs = path.join(REPO_ROOT, r);
      return fs.existsSync(abs) && fs.statSync(abs).size > 0;
    });
    check(
      "skill_structure",
      hasFrontmatter && lines < 200 && refsOk,
      `SKILL.md=${lines} lines (<200), frontmatter=${hasFrontmatter}, refsOk=${refsOk}`,
    );
  } catch (err) {
    check("skill_structure", false, `Missing skills/code-mode/SKILL.md: ${err.message}`);
  }

  // 8. agents/code-mode-doctor.md
  try {
    const docAgent = readText("agents/code-mode-doctor.md");
    const ok = /^---\r?\n[\s\S]*?\r?\n---/.test(docAgent);
    check("doctor_agent", ok, ok ? "agents/code-mode-doctor.md valid frontmatter" : "Missing frontmatter");
  } catch (err) {
    check("doctor_agent", false, `Missing agents/code-mode-doctor.md: ${err.message}`);
  }

  // 9. bin/acm-node and bin/cli.mjs
  try {
    const wrapperAbs = path.join(REPO_ROOT, "bin/acm-node");
    const cliAbs = path.join(REPO_ROOT, "bin/cli.mjs");
    const wrapperExec = (fs.statSync(wrapperAbs).mode & 0o111) !== 0;
    const cliExec = (fs.statSync(cliAbs).mode & 0o111) !== 0;
    const cliShebang = fs.readFileSync(cliAbs, "utf8").split(/\r?\n/)[0] === "#!/usr/bin/env node";
    execFileSync("sh", ["-n", wrapperAbs], { stdio: "pipe" });
    check(
      "bin_executables",
      wrapperExec && cliExec && cliShebang,
      `acm-node(exec=${wrapperExec}, sh -n ok), cli.mjs(exec=${cliExec}, shebang=${cliShebang})`,
    );
  } catch (err) {
    check("bin_executables", false, `Binary check failed: ${err.message}`);
  }

  // 10. ui/inspector.html
  try {
    const uiAbs = path.join(REPO_ROOT, "ui/inspector.html");
    const size = fs.statSync(uiAbs).size;
    const html = fs.readFileSync(uiAbs, "utf8");
    const noCdn =
      !/<script[^>]+src=["']https?:\/\//i.test(html) &&
      !/<link[^>]+href=["']https?:\/\//i.test(html);
    const ok = size > 1024 && size <= 10 * 1024 * 1024 && size <= 500 * 1024 && noCdn;
    check(
      "ui_inspector",
      ok,
      `ui/inspector.html=${(size / 1024).toFixed(1)} KB (<=500 KB), zeroExternalCdn=${noCdn}`,
    );
  } catch (err) {
    check("ui_inspector", false, `Missing ui/inspector.html: ${err.message}`);
  }

  // 11. dist/ runtime artifacts
  try {
    const workerAbs = path.join(REPO_ROOT, "dist/sandbox-worker.mjs");
    const wasmAbs = path.join(REPO_ROOT, "dist/quickjs.wasm");
    const serverAbs = path.join(REPO_ROOT, "dist/mcp-server.mjs");
    const serverSrcExists = fs.existsSync(path.join(REPO_ROOT, "src/gateway/mcp-server.mjs"));
    const workerOk = fs.existsSync(workerAbs) && fs.statSync(workerAbs).size > 0;
    const wasmMagic = fs.existsSync(wasmAbs) ? fs.readFileSync(wasmAbs).subarray(0, 4) : Buffer.alloc(0);
    const wasmOk =
      wasmMagic.length === 4 &&
      wasmMagic[0] === 0x00 &&
      wasmMagic[1] === 0x61 &&
      wasmMagic[2] === 0x73 &&
      wasmMagic[3] === 0x6d;
    const serverOk = !serverSrcExists || (fs.existsSync(serverAbs) && fs.statSync(serverAbs).size > 0);
    check(
      "dist_artifacts",
      workerOk && wasmOk && serverOk,
      `worker=${workerOk}, wasm=${wasmOk}, mcp-server=${serverOk}`,
    );
  } catch (err) {
    check("dist_artifacts", false, `Dist check failed: ${err.message}`);
  }

  const allPassed = checks.every((c) => c.ok);
  if (AS_JSON) {
    process.stdout.write(`${JSON.stringify({ ok: allPassed, checks }, null, 2)}\n`);
  } else {
    for (const c of checks) {
      process.stdout.write(`[${c.status}] ${c.id}: ${c.detail}\n`);
    }
    process.stdout.write(allPassed ? "Validation PASS: plugin is valid.\n" : "Validation FAIL.\n");
  }
  process.exit(allPassed ? 0 : 1);
}

run();
