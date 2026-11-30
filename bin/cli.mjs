#!/usr/bin/env node
// Antigravity Code Mode CLI (`antigravity-code-mode` / `acm`).
// Targets Antigravity Desktop App/IDE and Antigravity CLI exclusively.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");
const PLUGIN_NAME = "antigravity-code-mode";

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

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "package.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "CITATION.cff",
  "README.md",
  "llms.txt",
  "llms-full.txt",
];

const RUNTIME_DIRS = [
  "bin",
  "dist",
  "hooks",
  "rules",
  "skills",
  "agents",
  "ui",
  "assets",
];

const SELF_SERVERS = new Set([
  "code-mode",
  "antigravity-code-mode",
  "antigravity-code-mode_code-mode",
]);

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function getPackageVersion() {
  return readJsonSafe(path.join(PACKAGE_ROOT, "package.json"))?.version || "1.0.0";
}

function getHomeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function getPluginDestination(scope) {
  if (scope === "global") {
    return path.join(getHomeDir(), ".gemini", "config", "plugins", PLUGIN_NAME);
  }
  if (scope === "workspace") {
    return path.join(process.cwd(), ".agents", "plugins", PLUGIN_NAME);
  }
  return null;
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {
    dryRun: false,
    force: false,
    json: false,
    scope: "global",
    mode: "copy",
    help: false,
    version: false,
    extra: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      flags.dryRun = true;
    } else if (arg === "--force" || arg === "-f") {
      flags.force = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--version" || arg === "-v") {
      flags.version = true;
    } else if (arg === "--scope") {
      flags.scope = argv[++i] ?? "";
    } else if (arg.startsWith("--scope=")) {
      flags.scope = arg.slice("--scope=".length);
    } else if (arg === "--mode") {
      flags.mode = argv[++i] ?? "";
    } else if (arg.startsWith("--mode=")) {
      flags.mode = arg.slice("--mode=".length);
    } else if (arg.startsWith("-")) {
      flags.extra.push(arg);
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0] || "", rest: positionals.slice(1), flags };
}

function pathExistsAny(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function removePathSafe(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || stat.isFile()) {
    fs.unlinkSync(targetPath);
  } else {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
  return true;
}

function copyRuntimeDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.name === ".DS_Store" ||
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name.endsWith(".map")
    ) {
      continue;
    }
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      count += copyRuntimeDir(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
      count += 1;
    }
  }
  return count;
}

function normalizeLsBaseUrl() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
  if (addr) {
    return /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, "") : `http://${addr}`;
  }
  const port = process.env.ANTIGRAVITY_LS_PORT || "";
  if (port && /^\d+$/.test(port)) {
    return `http://127.0.0.1:${port}`;
  }
  return null;
}

async function triggerLsRefresh() {
  const baseUrl = normalizeLsBaseUrl();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  if (!baseUrl || !csrfToken) {
    return { attempted: false, ok: false, reason: "LS address or CSRF token not set" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(
      `${baseUrl}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-codeium-csrf-token": csrfToken,
        },
        body: "{}",
        signal: controller.signal,
      },
    );
    return { attempted: true, ok: res.ok, status: res.status };
  } catch (err) {
    return { attempted: true, ok: false, reason: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function collectAntigravityEnvironment() {
  const homeDir = getHomeDir();
  const geminiConfigDir = path.join(homeDir, ".gemini", "config");
  const globalPluginsDir = path.join(geminiConfigDir, "plugins");
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(homeDir, ".gemini", "antigravity");
  const mcpCacheDir = path.join(appDataDir, "mcp");
  const workspacePluginsDir = path.join(process.cwd(), ".agents", "plugins");

  const globalInstalledDir = path.join(globalPluginsDir, PLUGIN_NAME);
  const workspaceInstalledDir = path.join(workspacePluginsDir, PLUGIN_NAME);

  const servers = new Set();
  let cachedSchemas = 0;

  const globalMcp = readJsonSafe(path.join(geminiConfigDir, "mcp_config.json"));
  if (globalMcp?.mcpServers && typeof globalMcp.mcpServers === "object") {
    for (const k of Object.keys(globalMcp.mcpServers)) {
      if (!SELF_SERVERS.has(k)) servers.add(k);
    }
  }

  if (fs.existsSync(mcpCacheDir)) {
    try {
      for (const entry of fs.readdirSync(mcpCacheDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || SELF_SERVERS.has(entry.name)) continue;
        const files = fs
          .readdirSync(path.join(mcpCacheDir, entry.name), { withFileTypes: true })
          .filter((f) => f.isFile() && f.name.endsWith(".json"));
        if (files.length > 0) {
          servers.add(entry.name);
          cachedSchemas += files.length;
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    nodeVersion: process.versions.node,
    homeDir,
    geminiConfigDir,
    geminiConfigExists: fs.existsSync(geminiConfigDir),
    globalPluginsDir,
    appDataDir,
    mcpCacheDir,
    globalInstalled: pathExistsAny(globalInstalledDir),
    globalInstalledDir,
    workspaceInstalled: pathExistsAny(workspaceInstalledDir),
    workspaceInstalledDir,
    discoveredServers: [...servers].sort(),
    cachedSchemaCount: cachedSchemas,
    lsConfigured: Boolean(normalizeLsBaseUrl() && process.env.ANTIGRAVITY_CSRF_TOKEN),
  };
}

function printOutput(data, humanText, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${humanText}\n`);
  }
}

function printHelp() {
  const version = getPackageVersion();
  process.stdout.write(
    [
      `antigravity-code-mode (acm) v${version}`,
      `Antigravity-exclusive Code Mode MCP gateway, QuickJS-NG WASM sandbox & aux_pane Inspector.`,
      "",
      "Usage:",
      "  acm <command> [options]",
      "",
      "Commands:",
      "  install      Install runtime-only plugin into Antigravity (global or workspace)",
      "  uninstall    Remove installed plugin from Antigravity",
      "  detect       Inspect Antigravity config, plugins, MCP cache, and LS environment",
      "  doctor       Verify Node >= 20, prebundled WASM/UI artifacts, manifests, and hooks",
      "  status       Show installation state, version, and discovered MCP index stats",
      "  bench        Run the local reproducible benchmark suite",
      "",
      "Options:",
      "  --scope <global|workspace>   Target ~/.gemini/config/plugins or ./.agents/plugins (default: global)",
      "  --mode <copy|symlink>        Copy runtime files or symlink package root (default: copy)",
      "  --force, -f                  Overwrite an existing installation",
      "  --dry-run                    Preview changes without writing files",
      "  --json                       Emit machine-readable JSON output",
      "  --version, -v                Show CLI version",
      "  --help, -h                   Show this help message",
    ].join("\n") + "\n",
  );
}

async function cmdInstall(flags) {
  if (flags.scope !== "global" && flags.scope !== "workspace") {
    const msg = `Invalid --scope "${flags.scope}". Expected "global" or "workspace".`;
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }
  if (flags.mode !== "copy" && flags.mode !== "symlink") {
    const msg = `Invalid --mode "${flags.mode}". Expected "copy" or "symlink".`;
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }

  const destination = getPluginDestination(flags.scope);
  const exists = pathExistsAny(destination);

  if (exists && !flags.force) {
    const payload = {
      ok: true,
      installed: false,
      skipped: true,
      scope: flags.scope,
      mode: flags.mode,
      destination,
      reason: "Plugin already exists at destination; pass --force to overwrite.",
    };
    printOutput(
      payload,
      `Skipped: ${PLUGIN_NAME} already exists at ${destination}. Pass --force to overwrite.`,
      flags.json,
    );
    return 0;
  }

  if (flags.dryRun) {
    const plannedFiles = RUNTIME_FILES.filter((f) => fs.existsSync(path.join(PACKAGE_ROOT, f)));
    const plannedDirs = RUNTIME_DIRS.filter((d) => fs.existsSync(path.join(PACKAGE_ROOT, d)));
    const payload = {
      ok: true,
      dryRun: true,
      scope: flags.scope,
      mode: flags.mode,
      destination,
      wouldOverwrite: exists,
      files: plannedFiles,
      dirs: plannedDirs,
    };
    printOutput(
      payload,
      `[dry-run] Would install ${PLUGIN_NAME} (${flags.mode}) to ${destination}`,
      flags.json,
    );
    return 0;
  }

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (exists) {
    removePathSafe(destination);
  }

  let copiedFiles = 0;
  if (flags.mode === "symlink") {
    fs.symlinkSync(PACKAGE_ROOT, destination, "dir");
  } else {
    fs.mkdirSync(destination, { recursive: true });
    for (const relFile of RUNTIME_FILES) {
      const src = path.join(PACKAGE_ROOT, relFile);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(destination, relFile));
        copiedFiles += 1;
      }
    }
    for (const relDir of RUNTIME_DIRS) {
      const src = path.join(PACKAGE_ROOT, relDir);
      if (fs.existsSync(src)) {
        copiedFiles += copyRuntimeDir(src, path.join(destination, relDir));
      }
    }
    for (const execRel of ["bin/acm-node", "bin/cli.mjs"]) {
      const target = path.join(destination, execRel);
      if (fs.existsSync(target)) {
        fs.chmodSync(target, 0o755);
      }
    }
  }

  const lsRefresh = await triggerLsRefresh();
  const payload = {
    ok: true,
    installed: true,
    scope: flags.scope,
    mode: flags.mode,
    destination,
    copiedFiles,
    lsRefresh,
  };
  const refreshNote = lsRefresh.attempted
    ? lsRefresh.ok
      ? " (Refreshed Antigravity Language Server MCP registry)"
      : ` (LS refresh skipped/failed: ${lsRefresh.status || lsRefresh.reason})`
    : "";
  printOutput(
    payload,
    `Installed ${PLUGIN_NAME} (${flags.mode}) -> ${destination}${refreshNote}`,
    flags.json,
  );
  return 0;
}

async function cmdUninstall(flags) {
  if (flags.scope !== "global" && flags.scope !== "workspace") {
    const msg = `Invalid --scope "${flags.scope}". Expected "global" or "workspace".`;
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }

  const destination = getPluginDestination(flags.scope);
  const exists = pathExistsAny(destination);

  if (!exists) {
    const payload = {
      ok: true,
      removed: false,
      scope: flags.scope,
      destination,
      reason: "Plugin is not installed at destination.",
    };
    printOutput(payload, `${PLUGIN_NAME} is not installed at ${destination}.`, flags.json);
    return 0;
  }

  if (flags.dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      removed: false,
      scope: flags.scope,
      destination,
    };
    printOutput(payload, `[dry-run] Would remove ${destination}`, flags.json);
    return 0;
  }

  removePathSafe(destination);
  const lsRefresh = await triggerLsRefresh();
  const payload = {
    ok: true,
    removed: true,
    scope: flags.scope,
    destination,
    lsRefresh,
  };
  printOutput(payload, `Removed ${PLUGIN_NAME} from ${destination}.`, flags.json);
  return 0;
}

function cmdDetect(flags) {
  const envInfo = collectAntigravityEnvironment();
  const payload = { ok: true, version: getPackageVersion(), ...envInfo };
  const lines = [
    `Antigravity Code Mode v${payload.version} — Environment Detection`,
    `  Node.js:          v${envInfo.nodeVersion}`,
    `  Antigravity dir:  ${envInfo.geminiConfigDir} (${envInfo.geminiConfigExists ? "found" : "not found"})`,
    `  Global install:   ${envInfo.globalInstalled ? envInfo.globalInstalledDir : "not installed"}`,
    `  Workspace install:${envInfo.workspaceInstalled ? ` ${envInfo.workspaceInstalledDir}` : " not installed"}`,
    `  MCP servers:      ${envInfo.discoveredServers.length} (${envInfo.cachedSchemaCount} cached schemas)`,
    `  LS refresh env:   ${envInfo.lsConfigured ? "configured" : "not set"}`,
  ];
  printOutput(payload, lines.join("\n"), flags.json);
  return 0;
}

function cmdStatus(flags) {
  const envInfo = collectAntigravityEnvironment();
  const root = envInfo.globalInstalled
    ? envInfo.globalInstalledDir
    : envInfo.workspaceInstalled
      ? envInfo.workspaceInstalledDir
      : PACKAGE_ROOT;
  const runtimeReady =
    fs.existsSync(path.join(root, "dist", "mcp-server.mjs")) &&
    fs.existsSync(path.join(root, "dist", "sandbox-worker.mjs")) &&
    fs.existsSync(path.join(root, "dist", "quickjs.wasm")) &&
    fs.existsSync(path.join(root, "ui", "inspector.html"));

  const payload = {
    ok: true,
    version: getPackageVersion(),
    installed: envInfo.globalInstalled || envInfo.workspaceInstalled,
    globalInstalled: envInfo.globalInstalled,
    workspaceInstalled: envInfo.workspaceInstalled,
    activeRoot: root,
    runtimeReady,
    discoveredServers: envInfo.discoveredServers.length,
    cachedSchemas: envInfo.cachedSchemaCount,
    lsConfigured: envInfo.lsConfigured,
  };
  const lines = [
    `antigravity-code-mode v${payload.version}`,
    `  Installed:      ${payload.installed ? "yes" : "no"} (${payload.activeRoot})`,
    `  Runtime ready:  ${runtimeReady ? "yes" : "no"}`,
    `  MCP index:      ${payload.discoveredServers} servers, ${payload.cachedSchemas} cached schemas`,
  ];
  printOutput(payload, lines.join("\n"), flags.json);
  return 0;
}

function cmdDoctor(flags) {
  const envInfo = collectAntigravityEnvironment();
  const targetRoot = envInfo.globalInstalled
    ? envInfo.globalInstalledDir
    : envInfo.workspaceInstalled
      ? envInfo.workspaceInstalledDir
      : PACKAGE_ROOT;

  const checks = [];
  const add = (id, pass, detail) => checks.push({ id, ok: Boolean(pass), status: pass ? "PASS" : "FAIL", detail });

  const major = Number(process.versions.node.split(".")[0]);
  add("node_version", major >= 20, `Node.js v${process.versions.node} (>= 20 required)`);

  const pj = readJsonSafe(path.join(targetRoot, "plugin.json"));
  const pjKeysOk = pj && Object.keys(pj).every((k) => PLUGIN_ALLOWLIST.has(k));
  add(
    "plugin_manifest",
    Boolean(pj && pjKeysOk && pj.name === PLUGIN_NAME && Array.isArray(pj.suggestedPrompts) && pj.suggestedPrompts.length <= 3),
    pj ? `${path.join(targetRoot, "plugin.json")} (v${pj.version})` : "Missing or invalid plugin.json",
  );

  const mcp = readJsonSafe(path.join(targetRoot, "mcp_config.json"));
  const srv = mcp?.mcpServers?.["code-mode"];
  add(
    "mcp_config",
    Boolean(
      srv &&
        srv.command === "sh" &&
        Array.isArray(srv.args) &&
        srv.args.join(" ").includes("${PLUGIN_ROOT}/bin/acm-node"),
    ),
    srv ? "code-mode configured via sh ${PLUGIN_ROOT}/bin/acm-node" : "Invalid mcp_config.json",
  );

  const hooks = readJsonSafe(path.join(targetRoot, "hooks.json"));
  const lc = hooks?.["antigravity-code-mode-lifecycle"];
  add(
    "hooks_config",
    Boolean(lc && Array.isArray(lc.SessionStart) && Array.isArray(lc.PreToolUse) && lc.PreToolUse[0]?.matcher === ".*cm_execute"),
    lc ? "SessionStart + PreToolUse (.*cm_execute) configured" : "Invalid hooks.json",
  );

  const wrapperPath = path.join(targetRoot, "bin", "acm-node");
  let wrapperOk = false;
  if (fs.existsSync(wrapperPath)) {
    const mode = fs.statSync(wrapperPath).mode;
    if ((mode & 0o111) !== 0) {
      try {
        execFileSync("sh", ["-n", wrapperPath], { stdio: "pipe" });
        wrapperOk = true;
      } catch {
        wrapperOk = false;
      }
    }
  }
  add("node_wrapper", wrapperOk, wrapperOk ? `${wrapperPath} executable & POSIX-valid` : "bin/acm-node missing or invalid");

  const wasmPath = path.join(targetRoot, "dist", "quickjs.wasm");
  let wasmValid = false;
  if (fs.existsSync(wasmPath)) {
    const hdr = fs.readFileSync(wasmPath).subarray(0, 4);
    wasmValid = hdr[0] === 0x00 && hdr[1] === 0x61 && hdr[2] === 0x73 && hdr[3] === 0x6d;
  }
  const serverExists = fs.existsSync(path.join(targetRoot, "dist", "mcp-server.mjs"));
  const workerExists = fs.existsSync(path.join(targetRoot, "dist", "sandbox-worker.mjs"));
  const uiPath = path.join(targetRoot, "ui", "inspector.html");
  const uiValid = fs.existsSync(uiPath) && fs.statSync(uiPath).size > 1024 && fs.statSync(uiPath).size <= 10 * 1024 * 1024;
  add(
    "runtime_artifacts",
    wasmValid && serverExists && workerExists && uiValid,
    `mcp-server=${serverExists}, worker=${workerExists}, wasm=${wasmValid}, ui=${uiValid}`,
  );

  const agentsPath = path.join(targetRoot, "rules", "AGENTS.md");
  const agentsBytes = fs.existsSync(agentsPath) ? fs.statSync(agentsPath).size : 0;
  const skillPath = path.join(targetRoot, "skills", "code-mode", "SKILL.md");
  const skillLines = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8").split(/\r?\n/).length : 0;
  add(
    "short_task_guardrails",
    agentsBytes > 0 && agentsBytes < 3072 && skillLines > 0 && skillLines < 200,
    `AGENTS.md=${agentsBytes}B (<3072B), SKILL.md=${skillLines} lines (<200)`,
  );

  if (envInfo.globalInstalled || envInfo.workspaceInstalled) {
    const hasNm = fs.existsSync(path.join(targetRoot, "node_modules"));
    const isLink = fs.lstatSync(targetRoot).isSymbolicLink();
    add(
      "zero_dep_install",
      isLink || !hasNm,
      isLink ? "Installed via symlink" : hasNm ? "Unexpected node_modules inside installed plugin" : "Zero node_modules verified",
    );
  }

  const ok = checks.every((c) => c.ok);
  const payload = { ok, version: getPackageVersion(), root: targetRoot, checks };
  const humanLines = [
    `Antigravity Code Mode Doctor (v${payload.version}) — ${targetRoot}`,
    ...checks.map((c) => `  [${c.status}] ${c.id}: ${c.detail}`),
    ok ? "Result: PASS (all checks healthy)" : "Result: FAIL (see failed checks above)",
  ];
  printOutput(payload, humanLines.join("\n"), flags.json);
  return ok ? 0 : 1;
}

function cmdBench(flags, rawArgv) {
  const benchScript = path.join(PACKAGE_ROOT, "bench", "run-bench.mjs");
  if (!fs.existsSync(benchScript)) {
    const msg = `Benchmark script not found at ${benchScript}`;
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }
  const passArgs = rawArgv.slice(1);
  const res = spawnSync(process.execPath, [benchScript, ...passArgs], {
    cwd: PACKAGE_ROOT,
    stdio: "inherit",
    env: process.env,
  });
  return res.status ?? 1;
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const { command, flags } = parseArgs(rawArgv);

  if (flags.version || command === "version") {
    const version = getPackageVersion();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ version })}\n`);
    } else {
      process.stdout.write(`${version}\n`);
    }
    return 0;
  }

  if (flags.help || !command || command === "help") {
    printHelp();
    return 0;
  }

  switch (command) {
    case "install":
      return cmdInstall(flags);
    case "uninstall":
      return cmdUninstall(flags);
    case "detect":
      return cmdDetect(flags);
    case "doctor":
      return cmdDoctor(flags);
    case "status":
      return cmdStatus(flags);
    case "bench":
      return cmdBench(flags, rawArgv);
    default: {
      const msg = `Unknown command "${command}". Run "acm --help" for valid commands.`;
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        process.stderr.write(`Error: ${msg}\n`);
      }
      return 1;
    }
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    process.stderr.write(`Fatal error: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
