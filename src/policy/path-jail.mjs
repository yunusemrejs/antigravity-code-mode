import fs from "node:fs";
import path from "node:path";

export class PathJailError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "PathJailError";
    this.code = code;
  }
}

function normalizeForComparison(p) {
  const normalized = path.resolve(p);
  if (process.platform === "darwin" || process.platform === "win32") {
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Canonicalize and validate a workspace root directory.
 * @param {string} workspaceRoot
 * @returns {string}
 */
export function canonicalizeWorkspaceRoot(workspaceRoot) {
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim().length === 0) {
    throw new PathJailError("ERR_INVALID_ROOT", "Workspace root must be a non-empty string");
  }
  if (workspaceRoot.includes("\0")) {
    throw new PathJailError("ERR_INVALID_ROOT", "Workspace root contains null byte");
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  } catch (err) {
    throw new PathJailError(
      "ERR_INVALID_ROOT",
      `Failed to resolve workspace root: ${err?.message || String(err)}`,
    );
  }
  let st;
  try {
    st = fs.statSync(realRoot);
  } catch (err) {
    throw new PathJailError(
      "ERR_INVALID_ROOT",
      `Workspace root is inaccessible: ${err?.message || String(err)}`,
    );
  }
  if (!st.isDirectory()) {
    throw new PathJailError("ERR_INVALID_ROOT", "Workspace root is not a directory");
  }
  return realRoot;
}

/**
 * Check whether candidatePath lies strictly inside or equals realRoot.
 * Case-folds on macOS/Windows to match APFS/NTFS semantics safely.
 * @param {string} realRoot
 * @param {string} candidatePath
 * @returns {boolean}
 */
export function isInsideRoot(realRoot, candidatePath) {
  const rootCmp = normalizeForComparison(realRoot);
  const candCmp = normalizeForComparison(candidatePath);
  if (candCmp === rootCmp) return true;
  const fsRoot = normalizeForComparison(path.parse(rootCmp).root);
  if (rootCmp === fsRoot) {
    return candCmp.startsWith(rootCmp);
  }
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return candCmp.startsWith(prefix);
}

/**
 * Resolve targetPath inside workspaceRoot, defeating symlink escapes, broken symlinks,
 * symlink loops, null bytes, UNC/Windows drive prefixes, and macOS /var -> /private/var aliasing.
 * @param {string} workspaceRoot
 * @param {string} targetPath
 * @param {{ allowNonExistent?: boolean }} [options]
 * @returns {{ realRoot: string, rawResolved: string, resolvedPath: string, relPath: string, existed: boolean, isSymlink: boolean }}
 */
export function resolveJailedPath(workspaceRoot, targetPath, options = {}) {
  const { allowNonExistent = false } = options;

  if (typeof targetPath !== "string" || targetPath.length === 0) {
    throw new PathJailError("ERR_INVALID_PATH", "Target path must be a non-empty string");
  }
  if (targetPath.includes("\0")) {
    throw new PathJailError("ERR_NULL_BYTE", "Path contains null byte");
  }
  if (targetPath.startsWith("\\\\")) {
    throw new PathJailError("ERR_INVALID_PATH", "UNC paths are not allowed");
  }
  if (process.platform !== "win32" && /^[A-Za-z]:[/\\]/.test(targetPath)) {
    throw new PathJailError("ERR_INVALID_PATH", "Windows drive paths are not allowed on POSIX");
  }
  if (targetPath === "~" || targetPath.startsWith("~/") || targetPath.startsWith("~\\")) {
    throw new PathJailError("ERR_PATH_ESCAPE", "Unexpanded home paths are outside workspace");
  }

  const realRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath);

  let st;
  try {
    st = fs.lstatSync(candidate);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return resolveNonExistent(realRoot, candidate, allowNonExistent);
    }
    if (err?.code === "ELOOP") {
      throw new PathJailError("ERR_SYMLINK_LOOP", `Symlink loop detected at ${targetPath}`);
    }
    throw new PathJailError(
      "ERR_INVALID_PATH",
      `Unable to inspect path ${targetPath}: ${err?.message || String(err)}`,
    );
  }

  const isSymlink = st.isSymbolicLink();
  let realTarget;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new PathJailError(
        "ERR_BROKEN_SYMLINK",
        `Broken symlink rejected at ${targetPath}`,
      );
    }
    if (err?.code === "ELOOP") {
      throw new PathJailError("ERR_SYMLINK_LOOP", `Symlink loop detected at ${targetPath}`);
    }
    throw new PathJailError(
      "ERR_INVALID_PATH",
      `Failed to canonicalize path ${targetPath}: ${err?.message || String(err)}`,
    );
  }

  if (!isInsideRoot(realRoot, realTarget)) {
    throw new PathJailError(
      isSymlink ? "ERR_SYMLINK_ESCAPE" : "ERR_PATH_ESCAPE",
      `Path escapes workspace root: ${targetPath}`,
    );
  }

  const relPath = path.relative(realRoot, realTarget).split(path.sep).join("/") || ".";
  return {
    realRoot,
    rawResolved: candidate,
    resolvedPath: realTarget,
    relPath,
    existed: true,
    isSymlink,
  };
}

function resolveNonExistent(realRoot, candidate, allowNonExistent) {
  let cur = path.dirname(candidate);
  while (true) {
    try {
      fs.lstatSync(cur);
      break;
    } catch (err) {
      if (err?.code === "ENOENT") {
        const parent = path.dirname(cur);
        if (parent === cur) {
          throw new PathJailError("ERR_PATH_ESCAPE", "Path has no existing ancestor inside root");
        }
        cur = parent;
        continue;
      }
      if (err?.code === "ELOOP") {
        throw new PathJailError("ERR_SYMLINK_LOOP", "Symlink loop in ancestor directory");
      }
      throw new PathJailError(
        "ERR_INVALID_PATH",
        `Invalid ancestor directory: ${err?.message || String(err)}`,
      );
    }
  }

  let realAnc;
  try {
    realAnc = fs.realpathSync(cur);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new PathJailError("ERR_BROKEN_SYMLINK", "Broken symlink in ancestor directory");
    }
    if (err?.code === "ELOOP") {
      throw new PathJailError("ERR_SYMLINK_LOOP", "Symlink loop in ancestor directory");
    }
    throw new PathJailError(
      "ERR_INVALID_PATH",
      `Failed to canonicalize ancestor: ${err?.message || String(err)}`,
    );
  }

  if (!isInsideRoot(realRoot, realAnc)) {
    throw new PathJailError("ERR_PATH_ESCAPE", "Non-existent target escapes workspace root");
  }

  const tail = path.relative(cur, candidate);
  const resolvedPath = path.join(realAnc, tail);
  if (!isInsideRoot(realRoot, resolvedPath)) {
    throw new PathJailError("ERR_PATH_ESCAPE", "Resolved target escapes workspace root");
  }

  if (!allowNonExistent) {
    throw new PathJailError("ERR_NOT_FOUND", `Path does not exist: ${candidate}`);
  }

  const relPath = path.relative(realRoot, resolvedPath).split(path.sep).join("/") || ".";
  return {
    realRoot,
    rawResolved: candidate,
    resolvedPath,
    relPath,
    existed: false,
    isSymlink: false,
  };
}
