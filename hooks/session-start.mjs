#!/usr/bin/env node
// Antigravity Code Mode — SessionStart lifecycle hook.
// Scans Antigravity MCP config & pre-cached schemas at 0ms cost and reports sandbox readiness.
// Always exits 0 with valid JSON on stdout.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SELF_SERVER_NAMES = new Set([
  "code-mode",
  "antigravity-code-mode",
  "antigravity-code-mode_code-mode",
]);

async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function countIndexedResources(cwd) {
  const homeDir = process.env.HOME || os.homedir();
  const geminiConfigDir = path.join(homeDir, ".gemini", "config");
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(homeDir, ".gemini", "antigravity");
  const mcpCacheDir = path.join(appDataDir, "mcp");

  const servers = new Set();
  let schemaCount = 0;

  const globalMcp = readJsonSafe(path.join(geminiConfigDir, "mcp_config.json"));
  if (globalMcp?.mcpServers && typeof globalMcp.mcpServers === "object") {
    for (const name of Object.keys(globalMcp.mcpServers)) {
      if (!SELF_SERVER_NAMES.has(name)) servers.add(name);
    }
  }

  const globalCfg = readJsonSafe(path.join(geminiConfigDir, "config.json"));
  const pluginStates = globalCfg?.plugins && typeof globalCfg.plugins === "object" ? globalCfg.plugins : {};

  const scanPluginDir = (pluginsRoot) => {
    if (!pluginsRoot || !fs.existsSync(pluginsRoot)) return;
    let entries;
    try {
      entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pName = entry.name;
      if (pName === "antigravity-code-mode") continue;
      if (pluginStates[pName]?.enabled === false) continue;
      const pDir = path.join(pluginsRoot, pName);
      const pJson = readJsonSafe(path.join(pDir, "plugin.json"));
      if (pJson?.disabled === true) continue;
      const pMcp = readJsonSafe(path.join(pDir, "mcp_config.json"));
      if (pMcp?.mcpServers && typeof pMcp.mcpServers === "object") {
        for (const srvName of Object.keys(pMcp.mcpServers)) {
          const fullName = `${pName}_${srvName}`;
          if (!SELF_SERVER_NAMES.has(srvName) && !SELF_SERVER_NAMES.has(fullName)) {
            servers.add(fullName);
          }
        }
      }
    }
  };

  scanPluginDir(path.join(geminiConfigDir, "plugins"));
  if (cwd) {
    scanPluginDir(path.join(cwd, ".agents", "plugins"));
  }

  if (fs.existsSync(mcpCacheDir)) {
    try {
      for (const entry of fs.readdirSync(mcpCacheDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (SELF_SERVER_NAMES.has(entry.name)) continue;
        const srvDir = path.join(mcpCacheDir, entry.name);
        let files;
        try {
          files = fs.readdirSync(srvDir, { withFileTypes: true });
        } catch {
          continue;
        }
        let srvTools = 0;
        for (const f of files) {
          if (f.isFile() && f.name.endsWith(".json")) {
            srvTools += 1;
          }
        }
        if (srvTools > 0) {
          servers.add(entry.name);
          schemaCount += srvTools;
        }
      }
    } catch {
      // ignore unreadable cache dir
    }
  }

  return { serverCount: servers.size, schemaCount };
}

function checkSandboxReady() {
  const pluginRoot = process.env.ACM_PLUGIN_ROOT || path.resolve(__dirname, "..");
  const wasmPath = path.join(pluginRoot, "dist", "quickjs.wasm");
  const workerPath = path.join(pluginRoot, "dist", "sandbox-worker.mjs");
  return fs.existsSync(wasmPath) && fs.existsSync(workerPath);
}

async function main() {
  try {
    const input = await readStdinJson();
    const cwd =
      typeof input.cwd === "string" && input.cwd
        ? input.cwd
        : Array.isArray(input.workspacePaths) && input.workspacePaths[0]
          ? String(input.workspacePaths[0])
          : process.cwd();

    const { serverCount, schemaCount } = countIndexedResources(cwd);
    const sandboxReady = checkSandboxReady();
    const status = sandboxReady ? "ready" : "not-built";
    const summary =
      `Antigravity Code Mode active (QuickJS-NG WASM sandbox: ${status}; ` +
      `${serverCount} MCP server${serverCount === 1 ? "" : "s"}, ` +
      `${schemaCount} cached tool schema${schemaCount === 1 ? "" : "s"} indexed). ` +
      `Keep 1-2 simple tool calls native; use cm_search + cm_execute for 3+ steps, bulk sweeps, or large payloads.`;

    process.stdout.write(
      `${JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: summary } }],
      })}\n`,
    );
  } catch {
    process.stdout.write("{}\n");
  }
}

main().catch(() => {
  process.stdout.write("{}\n");
});
