import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class SensitivePathError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = "ERR_SENSITIVE_PATH") {
    super(message);
    this.name = "SensitivePathError";
    this.code = code;
  }
}

const ENV_ALLOWLIST_BASENAME_RE = /^\.env\.(?:example|sample|template)$/i;
const ENV_DENY_BASENAME_RE = /^\.env(?:\..+)?$/i;
const SENSITIVE_BASENAME_RE =
  /^(?:id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|devices\.json|auth(?:\.[^/]+)?\.json|.*credentials.*\.json|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.my\.cnf|\.htpasswd|\.git-credentials|\.envrc)$/i;
const SENSITIVE_EXT_RE =
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|mobileprovision)$/i;
const SENSITIVE_SECRETS_FILE_RE =
  /^secrets?\.(?:json|ya?ml|toml|env|txt)$/i;

const SENSITIVE_DIR_SUBPATH_RES = [
  { re: /(?:^|\/)\.(?:ssh|aws|gnupg|kube)(?:\/|$)/i, reason: "Sensitive credential directory" },
  { re: /(?:^|\/)\.docker\/config\.json$/i, reason: "Docker credentials file" },
  {
    re: /(?:^|\/)\.gemini\/antigravity\/(?:auth[^/]*|mcp_config[^/]*|plugin_data(?:\/|$)|antigravity_state\.pbtxt|user_settings\.pb)/i,
    reason: "Antigravity auth/config state",
  },
  {
    re: /(?:^|\/)\.gemini\/config\/(?:bin(?:\/|$)|mcp_config\.json$|config\.json$|figma_oauth_metadata\.json$)/i,
    reason: "Antigravity config/credential file",
  },
  { re: /(?:^|\/)\.antigravity-mobile(?:\/|$)/i, reason: "Antigravity Mobile state/credentials" },
];

const GIT_CONFIG_PATH_RE = /(?:^|\/)\.git\/config$/i;
const GIT_CONFIG_TOKEN_RE =
  /(?:https?:\/\/[^:\s/@]+:[^@\s/]+@|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9_-]{12,}|extraheader|Authorization\s*:|password\s*=)/i;

function normalizePathForCheck(targetPath) {
  if (typeof targetPath !== "string") return "";
  let p = targetPath.trim();
  if (p === "~") {
    p = os.homedir();
  } else if (p.startsWith("~/") || p.startsWith("~\\")) {
    p = path.join(os.homedir(), p.slice(2));
  }
  return p.replace(/\\/g, "/");
}

/**
 * Determine whether a path string matches sensitive path rules (filename/extension/subpath).
 * Note: `.git/config` token inspection requires file access and is performed in `assertNotSensitive`.
 * @param {string} targetPath
 * @returns {{ sensitive: boolean, reason?: string }}
 */
export function isSensitivePath(targetPath) {
  const norm = normalizePathForCheck(targetPath);
  if (!norm) return { sensitive: false };

  const trimmed = norm.replace(/\/+$/, "");
  const base = path.posix.basename(trimmed);

  if (base && !ENV_ALLOWLIST_BASENAME_RE.test(base)) {
    if (ENV_DENY_BASENAME_RE.test(base)) {
      return { sensitive: true, reason: "Sensitive .env file" };
    }
    if (SENSITIVE_BASENAME_RE.test(base)) {
      return { sensitive: true, reason: `Sensitive credential filename: ${base}` };
    }
    if (SENSITIVE_EXT_RE.test(base)) {
      return { sensitive: true, reason: `Sensitive key/certificate extension: ${base}` };
    }
    if (SENSITIVE_SECRETS_FILE_RE.test(base)) {
      return { sensitive: true, reason: `Sensitive secrets file: ${base}` };
    }
  }

  for (const rule of SENSITIVE_DIR_SUBPATH_RES) {
    if (rule.re.test(norm)) {
      return { sensitive: true, reason: rule.reason };
    }
  }

  return { sensitive: false };
}

/**
 * Inspect up to 64 KB of a `.git/config` file for embedded credentials or tokens.
 * @param {string} filePath
 * @returns {boolean}
 */
export function hasSensitiveGitConfigTokens(filePath) {
  if (typeof filePath !== "string" || !filePath) return false;
  let fd;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fd = fs.openSync(filePath, "r");
    const maxBytes = Math.min(st.size, 64 * 1024);
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    return GIT_CONFIG_TOKEN_RE.test(text);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Assert that neither the raw requested path nor the canonical resolved path is sensitive.
 * Throws SensitivePathError if sensitive.
 * @param {string} rawPath
 * @param {string} [resolvedPath]
 * @param {{ checkFileContent?: boolean }} [options]
 */
export function assertNotSensitive(rawPath, resolvedPath, options = {}) {
  const rawCheck = isSensitivePath(rawPath);
  if (rawCheck.sensitive) {
    throw new SensitivePathError(`Access denied (${rawCheck.reason}): ${rawPath}`);
  }
  if (resolvedPath) {
    const resolvedCheck = isSensitivePath(resolvedPath);
    if (resolvedCheck.sensitive) {
      throw new SensitivePathError(
        `Access denied (${resolvedCheck.reason}): ${rawPath}`,
      );
    }
  }

  if (options.checkFileContent !== false) {
    const rawNorm = normalizePathForCheck(rawPath);
    const resNorm = resolvedPath ? normalizePathForCheck(resolvedPath) : "";
    if (GIT_CONFIG_PATH_RE.test(rawNorm) || GIT_CONFIG_PATH_RE.test(resNorm)) {
      const targetToInspect = resolvedPath || rawPath;
      if (hasSensitiveGitConfigTokens(targetToInspect)) {
        throw new SensitivePathError(
          `Access denied (token-bearing .git/config): ${rawPath}`,
        );
      }
    }
  }
}
