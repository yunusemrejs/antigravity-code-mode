/**
 * 0 ms cold discovery of Antigravity MCP server configurations and pre-cached
 * tool schemas (`~/.gemini/antigravity/mcp/<server>/<tool>.json`).
 *
 * NEVER spawns upstream MCP servers during discovery.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLUGIN_ID, SELF_SERVER_NAMES } from "../shared/constants.mjs";

export const BUILTIN_WORKSPACE_TOOLS = Object.freeze([
  {
    id: "workspace.read",
    kind: "workspace",
    server: "workspace",
    tool: "read",
    description: "Read a UTF-8 file inside the workspace jail with optional line slicing and byte limit.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative or jailed file path" },
        startLine: { type: "number", description: "1-based inclusive start line" },
        endLine: { type: "number", description: "1-based inclusive end line" },
        maxBytes: { type: "number", description: "Maximum UTF-8 bytes to return" },
      },
      required: ["path"],
    },
    signature:
      "function read(args: { path: string; startLine?: number; endLine?: number; maxBytes?: number }): Promise<{ path: string; content: string; totalLines: number; truncated: boolean }>;",
    annotations: { readOnlyHint: true, destructiveHint: false },
    rawSchemaBytes: 0,
  },
  {
    id: "workspace.glob",
    kind: "workspace",
    server: "workspace",
    tool: "glob",
    description: "Find workspace files matching a glob pattern inside the workspace jail.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern (supports **, *, ?, {a,b})" },
        cwd: { type: "string", description: "Optional subdirectory inside workspace" },
        maxResults: { type: "number", description: "Maximum matching paths to return" },
      },
      required: ["pattern"],
    },
    signature:
      "function glob(args: { pattern: string; cwd?: string; maxResults?: number }): Promise<{ matches: string[]; truncated: boolean }>;",
    annotations: { readOnlyHint: true, destructiveHint: false },
    rawSchemaBytes: 0,
  },
  {
    id: "workspace.grep",
    kind: "workspace",
    server: "workspace",
    tool: "grep",
    description: "Search workspace file contents with a safe regex pattern and optional glob filter.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression pattern to search" },
        path: { type: "string", description: "Optional subdirectory or file path" },
        glob: { type: "string", description: "Optional glob filter for files" },
        maxResults: { type: "number", description: "Maximum match lines to return" },
        ignoreCase: { type: "boolean", description: "Case-insensitive search" },
      },
      required: ["pattern"],
    },
    signature:
      "function grep(args: { pattern: string; path?: string; glob?: string; maxResults?: number; ignoreCase?: boolean }): Promise<{ matches: { path: string; line: number; text: string }[]; truncated: boolean }>;",
    annotations: { readOnlyHint: true, destructiveHint: false },
    rawSchemaBytes: 0,
  },
  {
    id: "workspace.edit",
    kind: "workspace",
    server: "workspace",
    tool: "edit",
    description: "Edit or create a file inside the workspace jail (requires mode: 'readwrite').",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path inside workspace" },
        target: { type: "string", description: "Exact substring to replace" },
        replacement: { type: "string", description: "Replacement text for target" },
        content: { type: "string", description: "Full file content when creating or replacing entire file" },
        create: { type: "boolean", description: "Allow creating a new file and parent directories" },
      },
      required: ["path"],
    },
    signature:
      "function edit(args: { path: string; target?: string; replacement?: string; content?: string; create?: boolean }): Promise<{ path: string; changed: boolean; bytesWritten: number }>;",
    annotations: { readOnlyHint: false, destructiveHint: true },
    rawSchemaBytes: 0,
  },
  {
    id: "workspace.exec",
    kind: "workspace",
    server: "workspace",
    tool: "exec",
    description: "Execute a policy-checked command without shell inside the workspace (requires mode: 'readwrite').",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Executable binary name or workspace-jailed path" },
        args: { type: "array", items: { type: "string" }, description: "Command arguments" },
        cwd: { type: "string", description: "Working directory inside workspace" },
        timeoutMs: { type: "number", description: "Command execution timeout in ms" },
      },
      required: ["command"],
    },
    signature:
      "function exec(args: { command: string; args?: string[]; cwd?: string; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;",
    annotations: { readOnlyHint: false, destructiveHint: true },
    rawSchemaBytes: 0,
  },
]);

export const BUILTIN_KV_TOOLS = Object.freeze([
  {
    id: "kv.get",
    kind: "kv",
    server: "kv",
    tool: "get",
    description: "Retrieve a cross-turn JSON value by key from the TTL key-value store.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name" },
      },
      required: ["key"],
    },
    signature: "function get(key: string): Promise<unknown>;",
    annotations: { readOnlyHint: true, destructiveHint: false },
    rawSchemaBytes: 0,
  },
  {
    id: "kv.set",
    kind: "kv",
    server: "kv",
    tool: "set",
    description: "Store a cross-turn JSON value under key with optional TTL in seconds.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name" },
        value: { description: "JSON-serializable value" },
        ttlSec: { type: "number", description: "Optional TTL in seconds" },
      },
      required: ["key", "value"],
    },
    signature: "function set(key: string, value: unknown, ttlSec?: number): Promise<{ ok: true }>;",
    annotations: { readOnlyHint: false, destructiveHint: false },
    rawSchemaBytes: 0,
  },
  {
    id: "kv.del",
    kind: "kv",
    server: "kv",
    tool: "del",
    description: "Delete a key from the cross-turn key-value store.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name to delete" },
      },
      required: ["key"],
    },
    signature: "function del(key: string): Promise<{ deleted: boolean }>;",
    annotations: { readOnlyHint: false, destructiveHint: false },
    rawSchemaBytes: 0,
  },
  {
    id: "kv.list",
    kind: "kv",
    server: "kv",
    tool: "list",
    description: "List all active (unexpired) keys in the cross-turn key-value store.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    signature: "function list(): Promise<string[]>;",
    annotations: { readOnlyHint: true, destructiveHint: false },
    rawSchemaBytes: 0,
  },
]);

function safeReadJson(filePath, warnings) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") {
      warnings.push(`Failed to read ${filePath}: ${err?.message || String(err)}`);
    }
    return null;
  }
  try {
    return { parsed: JSON.parse(raw), rawBytes: Buffer.byteLength(raw, "utf8") };
  } catch (err) {
    warnings.push(`Malformed JSON in ${filePath}: ${err?.message || String(err)}`);
    return null;
  }
}

export function isSelfServerName(name) {
  if (typeof name !== "string") return false;
  if (SELF_SERVER_NAMES.has(name)) return true;
  if (name === PLUGIN_ID) return true;
  if (name.startsWith(`${PLUGIN_ID}_`)) return true;
  return false;
}

/**
 * Expand Antigravity plugin template variables in strings (`${PLUGIN_ROOT}`, `${PLUGIN_DATA}`, etc.).
 * @param {string} str
 * @param {Record<string, string>} vars
 * @returns {string}
 */
export function expandTemplateVars(str, vars) {
  if (typeof str !== "string") return str;
  return str.replace(/\$\{([A-Za-z0-9_]+)\}/g, (match, key) => {
    if (Object.hasOwn(vars, key) && typeof vars[key] === "string") {
      return vars[key];
    }
    return match;
  });
}

function expandRecordValues(obj, vars) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? expandTemplateVars(v, vars) : String(v);
  }
  return out;
}

function normalizeServerEntry(name, rawEntry, source, vars) {
  if (!rawEntry || typeof rawEntry !== "object") return null;

  const urlRaw = rawEntry.serverUrl || rawEntry.url;
  const commandRaw = rawEntry.command;

  if (typeof urlRaw === "string" && urlRaw.trim().length > 0) {
    return {
      name,
      transport: "http",
      serverUrl: expandTemplateVars(urlRaw.trim(), vars),
      headers: expandRecordValues(rawEntry.headers, vars) || {},
      source,
    };
  }

  if (typeof commandRaw === "string" && commandRaw.trim().length > 0) {
    const args = Array.isArray(rawEntry.args)
      ? rawEntry.args.map((a) => expandTemplateVars(String(a), vars))
      : [];
    const cwd =
      typeof rawEntry.cwd === "string" && rawEntry.cwd.trim().length > 0
        ? expandTemplateVars(rawEntry.cwd.trim(), vars)
        : undefined;
    return {
      name,
      transport: "stdio",
      command: expandTemplateVars(commandRaw.trim(), vars),
      args,
      env: expandRecordValues(rawEntry.env, vars) || {},
      ...(cwd ? { cwd } : {}),
      source,
    };
  }

  return null;
}

function readDisabledPluginsFromGlobalConfig(geminiConfigDir, warnings) {
  const disabledPlugins = new Set();
  const res = safeReadJson(path.join(geminiConfigDir, "config.json"), warnings);
  if (!res || !res.parsed || typeof res.parsed !== "object") {
    return disabledPlugins;
  }
  const cfg = res.parsed;

  if (cfg.plugins && typeof cfg.plugins === "object") {
    for (const [pluginKey, entry] of Object.entries(cfg.plugins)) {
      if (entry === false) {
        disabledPlugins.add(pluginKey);
      } else if (entry && typeof entry === "object") {
        if (entry.enabled === false || entry.disabled === true) {
          disabledPlugins.add(pluginKey);
        }
      }
    }
  }

  if (Array.isArray(cfg.disabledPlugins)) {
    for (const key of cfg.disabledPlugins) {
      if (typeof key === "string" && key.trim()) {
        disabledPlugins.add(key.trim());
      }
    }
  }

  return disabledPlugins;
}

function discoverPluginDirectory({
  pluginsRoot,
  sourceKind,
  disabledPlugins,
  disabledServers,
  servers,
  pluginDataRoot,
  workspaceRoot,
  homeDir,
  warnings,
}) {
  let entries;
  try {
    entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      warnings.push(`Failed to read plugins dir ${pluginsRoot}: ${err?.message || String(err)}`);
    }
    return;
  }

  for (const dirent of entries) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
    const dirName = dirent.name;
    const pluginDir = path.join(pluginsRoot, dirName);

    const pluginJsonRes = safeReadJson(path.join(pluginDir, "plugin.json"), warnings);
    const pluginJson = pluginJsonRes?.parsed && typeof pluginJsonRes.parsed === "object" ? pluginJsonRes.parsed : null;
    const pluginName =
      typeof pluginJson?.name === "string" && pluginJson.name.trim().length > 0
        ? pluginJson.name.trim()
        : dirName;

    // Exclude self plugin completely
    if (dirName === PLUGIN_ID || pluginName === PLUGIN_ID) {
      disabledPlugins.add(dirName);
      disabledPlugins.add(pluginName);
      continue;
    }

    const isDisabled =
      pluginJson?.disabled === true ||
      disabledPlugins.has(dirName) ||
      disabledPlugins.has(pluginName);

    const mcpConfigRes = safeReadJson(path.join(pluginDir, "mcp_config.json"), warnings);
    const mcpServers = mcpConfigRes?.parsed?.mcpServers;

    if (isDisabled) {
      disabledPlugins.add(dirName);
      disabledPlugins.add(pluginName);
      if (mcpServers && typeof mcpServers === "object") {
        for (const srvKey of Object.keys(mcpServers)) {
          disabledServers.add(`${pluginName}_${srvKey}`);
          disabledServers.add(`${dirName}_${srvKey}`);
        }
      }
      continue;
    }

    if (!mcpServers || typeof mcpServers !== "object") continue;

    const pluginDataDir = path.join(pluginDataRoot, pluginName);
    const vars = {
      PLUGIN_ROOT: pluginDir,
      PLUGIN_DATA: pluginDataDir,
      WORKSPACE_ROOT: workspaceRoot,
      HOME: homeDir,
    };

    for (const [srvKey, rawEntry] of Object.entries(mcpServers)) {
      const namespacedName = `${pluginName}_${srvKey}`;
      if (isSelfServerName(srvKey) || isSelfServerName(namespacedName)) {
        continue;
      }
      if (rawEntry?.disabled === true) {
        disabledServers.add(namespacedName);
        continue;
      }
      const normalized = normalizeServerEntry(
        namespacedName,
        rawEntry,
        `${sourceKind}:${pluginName}`,
        vars,
      );
      if (normalized) {
        servers.set(namespacedName, normalized);
      }
    }
  }
}

function isServerExcludedByDisabledPlugin(serverName, disabledPlugins) {
  for (const plug of disabledPlugins) {
    if (serverName === plug || serverName.startsWith(`${plug}_`)) {
      return true;
    }
  }
  return false;
}

/**
 * Perform 0 ms cold discovery of Antigravity MCP server configs and pre-cached schemas.
 * @param {{
 *   homeDir?: string,
 *   appDataDir?: string,
 *   mcpCacheDir?: string,
 *   workspaceRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 * }} [options]
 */
export function discoverAntigravityMcp(options = {}) {
  const startedAt = Date.now();
  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const geminiDir = path.join(homeDir, ".gemini");
  const geminiConfigDir = path.join(geminiDir, "config");
  const appDataDir = options.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || path.join(geminiDir, "antigravity");
  const mcpCacheDir = options.mcpCacheDir || path.join(appDataDir, "mcp");
  const pluginDataRoot = path.join(appDataDir, "plugin_data");
  const workspaceRoot = options.workspaceRoot || process.cwd();

  const warnings = [];
  const servers = new Map();
  const disabledServers = new Set();
  const disabledPlugins = readDisabledPluginsFromGlobalConfig(geminiConfigDir, warnings);

  // 1. Global ~/.gemini/config/mcp_config.json
  const globalMcpRes = safeReadJson(path.join(geminiConfigDir, "mcp_config.json"), warnings);
  if (globalMcpRes?.parsed?.mcpServers && typeof globalMcpRes.parsed.mcpServers === "object") {
    const vars = {
      WORKSPACE_ROOT: workspaceRoot,
      HOME: homeDir,
    };
    for (const [srvName, rawEntry] of Object.entries(globalMcpRes.parsed.mcpServers)) {
      if (isSelfServerName(srvName)) {
        continue;
      }
      if (rawEntry?.disabled === true) {
        disabledServers.add(srvName);
        continue;
      }
      const normalized = normalizeServerEntry(srvName, rawEntry, "global", vars);
      if (normalized) {
        servers.set(srvName, normalized);
      }
    }
  }

  // 2. Global plugins ~/.gemini/config/plugins/*/mcp_config.json
  discoverPluginDirectory({
    pluginsRoot: path.join(geminiConfigDir, "plugins"),
    sourceKind: "plugin",
    disabledPlugins,
    disabledServers,
    servers,
    pluginDataRoot,
    workspaceRoot,
    homeDir,
    warnings,
  });

  // 3. Workspace-local plugins <workspace>/.agents/plugins/*/mcp_config.json
  discoverPluginDirectory({
    pluginsRoot: path.join(workspaceRoot, ".agents", "plugins"),
    sourceKind: "workspace-plugin",
    disabledPlugins,
    disabledServers,
    servers,
    pluginDataRoot,
    workspaceRoot,
    homeDir,
    warnings,
  });

  // 4. Pre-cached tool schemas ~/.gemini/antigravity/mcp/<server>/<tool>.json
  const tools = [];
  let totalRawSchemaBytes = 0;

  let serverDirs = [];
  try {
    serverDirs = fs.readdirSync(mcpCacheDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      warnings.push(`Failed to scan MCP cache dir ${mcpCacheDir}: ${err?.message || String(err)}`);
    }
  }

  for (const dirent of serverDirs) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
    const serverName = dirent.name;
    if (
      isSelfServerName(serverName) ||
      disabledServers.has(serverName) ||
      isServerExcludedByDisabledPlugin(serverName, disabledPlugins)
    ) {
      continue;
    }

    const serverDirPath = path.join(mcpCacheDir, serverName);
    let files;
    try {
      files = fs.readdirSync(serverDirPath, { withFileTypes: true });
    } catch (err) {
      warnings.push(`Failed to read cache dir ${serverDirPath}: ${err?.message || String(err)}`);
      continue;
    }

    for (const fileEnt of files) {
      if (!fileEnt.isFile() && !fileEnt.isSymbolicLink()) continue;
      if (!fileEnt.name.endsWith(".json")) continue;

      const filePath = path.join(serverDirPath, fileEnt.name);
      const loaded = safeReadJson(filePath, warnings);
      if (!loaded || !loaded.parsed || typeof loaded.parsed !== "object" || Array.isArray(loaded.parsed)) {
        continue;
      }

      const raw = loaded.parsed;
      const toolName =
        typeof raw.name === "string" && raw.name.trim().length > 0
          ? raw.name.trim()
          : path.basename(fileEnt.name, ".json");

      // Normalize parameters ?? inputSchema (Antigravity cache uses parameters, MCP uses inputSchema)
      const normalizedSchema =
        raw.parameters && typeof raw.parameters === "object"
          ? raw.parameters
          : raw.inputSchema && typeof raw.inputSchema === "object"
            ? raw.inputSchema
            : {};

      const annotations =
        raw.annotations && typeof raw.annotations === "object"
          ? {
              ...(typeof raw.annotations.readOnlyHint === "boolean"
                ? { readOnlyHint: raw.annotations.readOnlyHint }
                : {}),
              ...(typeof raw.annotations.destructiveHint === "boolean"
                ? { destructiveHint: raw.annotations.destructiveHint }
                : {}),
            }
          : {};

      totalRawSchemaBytes += loaded.rawBytes;
      tools.push({
        id: `mcp.${serverName}.${toolName}`,
        kind: "mcp",
        server: serverName,
        tool: toolName,
        description: typeof raw.description === "string" ? raw.description : "",
        inputSchema: normalizedSchema,
        annotations,
        rawSchemaBytes: loaded.rawBytes,
        source: "cache",
      });
    }
  }

  return {
    servers,
    tools,
    disabledServers,
    disabledPlugins,
    totalRawSchemaBytes,
    discoveryMs: Date.now() - startedAt,
    warnings,
    paths: {
      homeDir,
      geminiConfigDir,
      appDataDir,
      mcpCacheDir,
      workspaceRoot,
    },
  };
}
