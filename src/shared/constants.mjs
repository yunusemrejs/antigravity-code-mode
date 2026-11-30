import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "antigravity-code-mode";
export const SERVER_NAME = "code-mode";
export const VERSION = "1.0.0";

// Sandbox Budgets
export const DEFAULT_MEMORY_BYTES = 64 * 1024 * 1024;
export const MAX_MEMORY_BYTES = 256 * 1024 * 1024;
export const MIN_MEMORY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_STACK_SIZE_BYTES = 256 * 1024;

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MIN_TIMEOUT_MS = 50;

export const DEFAULT_MAX_TOOL_CALLS = 25;
export const MAX_TOOL_CALLS_CAP = 200;
export const HARD_MAX_TOOL_CALLS = MAX_TOOL_CALLS_CAP;

export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;
export const MAX_OUTPUT_BYTES_CAP = 256 * 1024;
export const MAX_WORKER_STDOUT_BYTES = 256 * 1024;

// Spill & KV Budgets
export const SPILL_HANDLE_PREFIX = "$ref:";
export const DEFAULT_SPILL_TTL_MS = 30 * 60 * 1000;
export const MAX_SPILL_ENTRIES = 256;
export const MAX_SPILL_TOTAL_BYTES = 64 * 1024 * 1024;
export const DEFAULT_INSPECT_LIMIT = 4096;
export const MAX_INSPECT_LIMIT = 32 * 1024;

export const DEFAULT_KV_TTL_MS = 60 * 60 * 1000;
export const MAX_KV_ENTRIES = 512;
export const MAX_KV_VALUE_BYTES = 1024 * 1024;
export const MAX_KV_TOTAL_BYTES = 32 * 1024 * 1024;

// Workspace SDK Budgets
export const DEFAULT_READ_MAX_BYTES = 512 * 1024;
export const MAX_READ_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_GLOB_MAX_RESULTS = 200;
export const MAX_GLOB_RESULTS = 2000;
export const DEFAULT_GREP_MAX_RESULTS = 200;
export const MAX_GREP_RESULTS = 1000;
export const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_GREP_LINE_CHARS = 500;
export const DEFAULT_GREP_TIMEOUT_MS = 5_000;
export const MAX_GREP_TIMEOUT_MS = 30_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
export const MAX_EXEC_TIMEOUT_MS = 60_000;
export const MAX_EXEC_OUTPUT_BYTES = 64 * 1024;
export const MAX_EXEC_BUFFER_BYTES = 256 * 1024;

// Policy Audit Log
export const MAX_POLICY_AUDIT_ENTRIES = 500;

// Modes & Recursion
export const SANDBOX_MODES = Object.freeze(["readonly", "readwrite"]);
export const SELF_SERVER_NAMES = new Set([
  "code-mode",
  "antigravity-code-mode",
  "antigravity-code-mode_code-mode",
]);
export const ACM_DEPTH_ENV = "ACM_DEPTH";
export const MAX_ACM_DEPTH = 1;

// Paths / Data Dir Helpers
export const ANTIGRAVITY_HOME = path.join(os.homedir(), ".gemini");
export const ANTIGRAVITY_MCP_CACHE_DIR = path.join(
  ANTIGRAVITY_HOME,
  "antigravity",
  "mcp",
);

/**
 * Resolve plugin data directory from CLI args, environment variables, or Antigravity default.
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDataDir(argv = process.argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg === "string" && arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val) return path.resolve(val);
    }
    if (arg === "--data-dir" && typeof argv[i + 1] === "string" && argv[i + 1].trim()) {
      return path.resolve(argv[i + 1].trim());
    }
  }
  const fromEnv = env.ACM_DATA_DIR || env.ACM_PLUGIN_DATA || env.PLUGIN_DATA;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return path.resolve(fromEnv.trim());
  }
  return path.join(ANTIGRAVITY_HOME, "antigravity", "plugin_data", PLUGIN_ID);
}

/**
 * Clamp a numeric budget into [min, max], returning fallback if non-finite.
 * @param {unknown} val
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clampBudget(val, fallback, min, max) {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    return fallback;
  }
  const n = Math.floor(val);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}
