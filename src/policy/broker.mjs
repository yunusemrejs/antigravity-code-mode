import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_TOOL_CALLS,
  MAX_POLICY_AUDIT_ENTRIES,
  MAX_TOOL_CALLS_CAP,
  SANDBOX_MODES,
  SELF_SERVER_NAMES,
  clampBudget,
} from "../shared/constants.mjs";
import { redactSecrets } from "../shared/redact.mjs";
import { PathJailError, isInsideRoot, resolveJailedPath } from "./path-jail.mjs";
import { SensitivePathError, assertNotSensitive, isSensitivePath } from "./sensitive-paths.mjs";

const DANGEROUS_OR_WRAPPER_BINARIES = new Set([
  "sudo",
  "su",
  "doas",
  "chmod",
  "chown",
  "mount",
  "umount",
  "mkfs",
  "dd",
  "killall",
  "pkill",
  "shutdown",
  "reboot",
  "launchctl",
  "ssh",
  "scp",
  "sftp",
  "nc",
  "ncat",
  "socat",
  "telnet",
  "curl",
  "wget",
  "ftp",
  "env",
  "nice",
  "nohup",
  "time",
  "timeout",
  "xargs",
  "stdbuf",
  "exec",
  "eval",
  "command",
  "builtin",
  "watch",
  "strace",
  "ltrace",
  "lldb",
  "gdb",
  "osascript",
  "open",
  "caffeinate",
  "ionice",
  "taskset",
  "chroot",
  "setsid",
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "sed",
  "gsed",
  "sqlite3",
  "sqlite",
  "psql",
  "mysql",
  "mariadb",
  "duckdb",
  "mongosh",
  "mongo",
  "redis-cli",
  "ed",
  "ex",
  "vi",
  "vim",
  "nvim",
  "make",
  "gmake",
  "bmake",
  "patch",
  "ln",
  "rsync",
  "npx",
  "bunx",
  "pnpx",
  "pipx",
  "uvx",
  "script",
]);

const SHELL_INTERPRETER_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
]);

const SCRIPT_INTERPRETER_BINARIES = new Set([
  "node",
  "nodejs",
  "deno",
  "bun",
  "python",
  "python3",
  "python2",
  "perl",
  "ruby",
  "php",
  "lua",
  "tclsh",
  "wish",
  "expect",
  "rscript",
  "julia",
  "swift",
]);

const VERSIONABLE_INTERPRETER_PREFIXES = new Set([
  "node",
  "python",
  "perl",
  "ruby",
  "php",
  "lua",
  "tclsh",
  "wish",
]);

const INLINE_EVAL_LONG_FLAGS = new Set([
  "--eval",
  "--print",
  "--command",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--run",
]);

const INLINE_EVAL_SHORT_CHARS = new Set(["e", "p", "c", "r", "m"]);

const INTERPRETER_EXTRA_INLINE_SHORT_CHARS = {
  perl: new Set(["E", "M"]),
  php: new Set(["E", "R", "B", "F"]),
  ruby: new Set(["M"]),
  julia: new Set(["E"]),
};

const FIND_BLOCKED_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
  "-delete",
  "-l",
  "-follow",
]);

const GIT_BLOCKED_LONG_FLAGS = new Set([
  "--config-env",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--exec",
  "--upload-archive",
  "--ext-diff",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--list-cmds",
  "--attr-source",
]);

const GIT_BLOCKED_SUBCOMMANDS = new Set([
  "config",
  "alias",
  "difftool",
  "mergetool",
  "filter-branch",
  "hook",
  "daemon",
  "instaweb",
  "citool",
  "gui",
  "gitk",
  "send-email",
  "shell",
  "upload-pack",
  "receive-pack",
  "upload-archive",
  "credential",
  "credential-store",
  "credential-cache",
  "credential-osxkeychain",
  "http-backend",
]);

const TAR_BLOCKED_LONG_FLAGS = new Set([
  "--to-command",
  "--use-compress-program",
  "--checkpoint-action",
  "--rsh-command",
  "--rmt-command",
  "--dereference",
  "--hard-dereference",
]);

const MUTATING_MCP_PREFIX_RE =
  /^(?:(?:[Cc]reate|[Uu]pdate|[Dd]elete|[Rr]emove|[Ww]rite|[Ee]dit|[Pp]ut|[Pp]ost|[Pp]atch|[Pp]ush|[Mm]erge|[Ff]ork|[Aa]dd|[Ss]et|[Aa]ssign|[Rr]evoke|[Ss]end|[Cc]ancel|[Rr]un|[Ee]xec|[Ee]xecute|[Dd]eploy|[Pp]ublish|[Ss]ubmit|[Rr]estore|[Ss]etup|[Mm]anage|[Dd]rop|[Dd]estroy|[Kk]ill|[Ii]nstall|[Uu]ninstall)(?=_|-|[A-Z]|$)|(?:CREATE|UPDATE|DELETE|REMOVE|WRITE|EDIT|PUT|POST|PATCH|PUSH|MERGE|FORK|ADD|SET|ASSIGN|REVOKE|SEND|CANCEL|RUN|EXEC|EXECUTE|DEPLOY|PUBLISH|SUBMIT|RESTORE|SETUP|MANAGE|DROP|DESTROY|KILL|INSTALL|UNINSTALL)(?=_|-|$))/;

const MUTATING_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const KV_ALLOWED_TOOLS = new Set(["get", "set", "del", "list"]);

function truncateArgsPreview(args, maxLen = 240) {
  const redacted = redactSecrets(args);
  try {
    const str = JSON.stringify(redacted);
    if (typeof str === "string" && str.length > maxLen) {
      return `${str.slice(0, maxLen)}...[truncated]`;
    }
    return redacted;
  } catch {
    return "[Unserializable]";
  }
}

function isPathLikeArg(arg) {
  if (typeof arg !== "string" || arg.length === 0) return false;
  if (arg === "~" || arg.startsWith("~/") || arg.startsWith("~\\")) return true;
  if (arg === "..") return true;
  if (arg.startsWith("/") || arg.startsWith("./") || arg.startsWith("../")) return true;
  if (arg.includes("/..") || arg.includes("\\..")) return true;
  if (/^[A-Za-z]:[/\\]/.test(arg) || arg.startsWith("\\\\")) return true;
  if (
    !arg.startsWith("-") &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//i.test(arg) &&
    (arg.includes("/") || arg.includes("\\"))
  ) {
    return true;
  }
  return false;
}

function parseFileUriCandidate(candidate) {
  if (typeof candidate !== "string" || !/^file:/i.test(candidate)) {
    return { isFileUri: false, valid: false, fsPath: "" };
  }
  try {
    const fsPath = fileURLToPath(new URL(candidate));
    return { isFileUri: true, valid: true, fsPath };
  } catch {
    return { isFileUri: true, valid: false, fsPath: "" };
  }
}

function normalizeBaseBin(cmdPath) {
  return path
    .basename(cmdPath)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
}

function isScriptInterpreterBinary(baseBin) {
  if (SCRIPT_INTERPRETER_BINARIES.has(baseBin)) return true;
  const withoutVersion = baseBin.replace(/\d+(?:\.\d+)*$/, "");
  return VERSIONABLE_INTERPRETER_PREFIXES.has(withoutVersion);
}

function findInlineEvalFlag(baseBin, execArgs) {
  const withoutVersion = baseBin.replace(/\d+(?:\.\d+)*$/, "");
  const extraShortChars = INTERPRETER_EXTRA_INLINE_SHORT_CHARS[withoutVersion] || null;
  const isBlockedShort = (ch) =>
    INLINE_EVAL_SHORT_CHARS.has(ch) || Boolean(extraShortChars?.has(ch));

  let seenNonFlag = false;
  for (const rawArg of execArgs) {
    if (typeof rawArg !== "string") continue;
    if (rawArg === "--") break;
    if (rawArg.startsWith("--")) {
      const eqIdx = rawArg.indexOf("=");
      const flagName = (eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg).toLowerCase();
      if (INLINE_EVAL_LONG_FLAGS.has(flagName)) {
        return flagName;
      }
      continue;
    }
    if (rawArg.startsWith("-") && rawArg.length >= 2) {
      if (isBlockedShort(rawArg[1])) {
        return `-${rawArg[1]}`;
      }
      if (/^-[A-Za-z]+$/.test(rawArg)) {
        for (const ch of rawArg.slice(1)) {
          if (isBlockedShort(ch)) {
            return `-${ch}`;
          }
        }
      } else {
        const flagMatch = /^-([A-Za-z]+)/.exec(rawArg);
        if (flagMatch) {
          for (const ch of flagMatch[1]) {
            if (isBlockedShort(ch)) {
              return `-${ch}`;
            }
          }
        }
      }
      continue;
    }
    if (!seenNonFlag) {
      seenNonFlag = true;
      if ((baseBin === "deno" || baseBin === "bun") && rawArg === "eval") {
        return "eval";
      }
    }
  }
  return null;
}

function findBlockedCommandFlag(baseBin, execArgs) {
  if (baseBin === "find") {
    for (const rawArg of execArgs) {
      if (typeof rawArg !== "string") continue;
      const eqIdx = rawArg.indexOf("=");
      const flagName = (eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg).toLowerCase();
      if (FIND_BLOCKED_FLAGS.has(flagName)) {
        return flagName;
      }
    }
    return null;
  }

  if (baseBin === "rg") {
    for (const rawArg of execArgs) {
      if (typeof rawArg !== "string") continue;
      if (rawArg === "--") break;
      if (rawArg.startsWith("--")) {
        const eqIdx = rawArg.indexOf("=");
        const flagName = (eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg).toLowerCase();
        if (flagName === "--pre" || flagName === "--follow") {
          return flagName;
        }
        continue;
      }
      if (/^-[A-Za-z]*L/.test(rawArg)) {
        return "-L";
      }
    }
    return null;
  }

  if (baseBin === "fd" || baseBin === "fdfind") {
    for (const rawArg of execArgs) {
      if (typeof rawArg !== "string") continue;
      if (rawArg === "--") break;
      if (rawArg.startsWith("--")) {
        const eqIdx = rawArg.indexOf("=");
        const flagName = (eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg).toLowerCase();
        if (flagName === "--exec" || flagName === "--exec-batch" || flagName === "--follow") {
          return flagName;
        }
        continue;
      }
      if (/^-[A-Za-z]*[xX]/.test(rawArg)) {
        return rawArg.includes("X") ? "-X" : "-x";
      }
      if (/^-[A-Za-z]*L/.test(rawArg)) {
        return "-L";
      }
    }
    return null;
  }

  if (baseBin === "git") {
    let subcommand = null;
    let subcommandAction = null;
    let skipNextValue = false;
    let afterDoubleDash = false;
    for (const rawArg of execArgs) {
      if (typeof rawArg !== "string") continue;
      const eqPos = rawArg.indexOf("=");
      const valAfterEq = eqPos !== -1 ? rawArg.slice(eqPos + 1) : "";
      if (/^(?:ext|fd)::/i.test(rawArg) || (valAfterEq && /^(?:ext|fd)::/i.test(valAfterEq))) {
        return "ext::/fd::";
      }
      if (skipNextValue) {
        skipNextValue = false;
        continue;
      }
      if (rawArg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash) {
        continue;
      }
      if (rawArg.startsWith("--")) {
        const eqIdx = rawArg.indexOf("=");
        const flagName = (eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg).toLowerCase();
        if (
          GIT_BLOCKED_LONG_FLAGS.has(flagName) ||
          flagName === "--config" ||
          flagName.startsWith("--config-") ||
          flagName === "--e" ||
          flagName === "--ex" ||
          flagName === "--exe" ||
          flagName === "--exec" ||
          flagName.startsWith("--exec-") ||
          flagName.startsWith("--upload-p") ||
          flagName.startsWith("--upload-a") ||
          flagName.startsWith("--receive-p") ||
          flagName.startsWith("--ext-d") ||
          ((subcommand === "clone" ||
            subcommand === "fetch-pack" ||
            subcommand === "ls-remote") &&
            flagName.length >= 3 &&
            "--upload-pack".startsWith(flagName)) ||
          ((subcommand === "fetch" || subcommand === "pull") &&
            flagName.length >= 4 &&
            "--upload-pack".startsWith(flagName)) ||
          ((subcommand === "push" ||
            subcommand === "send-pack" ||
            subcommand === "receive-pack") &&
            flagName.length >= 4 &&
            "--receive-pack".startsWith(flagName))
        ) {
          return flagName;
        }
        if (eqIdx === -1 && GIT_GLOBAL_VALUE_FLAGS.has(flagName)) {
          skipNextValue = true;
        }
        continue;
      }
      if (rawArg.startsWith("-") && rawArg.length >= 2) {
        if (rawArg === "-c" || rawArg.startsWith("-c")) {
          return "-c";
        }
        if (rawArg === "-C") {
          skipNextValue = true;
        }
        if (
          (subcommand === "clone" || subcommand === "fetch-pack" || subcommand === "ls-remote") &&
          rawArg.slice(1).includes("u")
        ) {
          return "-u";
        }
        if (subcommand === "rebase" && rawArg.slice(1).includes("x")) {
          return "-x";
        }
        continue;
      }
      if (subcommand === null) {
        subcommand = rawArg.toLowerCase();
        if (GIT_BLOCKED_SUBCOMMANDS.has(subcommand)) {
          return subcommand;
        }
      } else if (subcommandAction === null) {
        subcommandAction = rawArg.toLowerCase();
        if (
          (subcommand === "submodule" && subcommandAction === "foreach") ||
          (subcommand === "bisect" && subcommandAction === "run")
        ) {
          return `${subcommand} ${subcommandAction}`;
        }
      }
    }
    return null;
  }

  if (baseBin === "tar") {
    if (
      typeof execArgs[0] === "string" &&
      !execArgs[0].startsWith("-") &&
      /^[A-Za-z]+$/.test(execArgs[0])
    ) {
      if (execArgs[0].includes("I")) return "-I";
      if (execArgs[0].includes("h")) return "-h";
      if (execArgs[0].includes("L")) return "-L";
    }
    for (const rawArg of execArgs) {
      if (typeof rawArg !== "string") continue;
      if (rawArg === "--") break;
      if (rawArg.startsWith("--")) {
        const eqIdx = rawArg.indexOf("=");
        const flagName = (eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg).toLowerCase();
        if (TAR_BLOCKED_LONG_FLAGS.has(flagName)) {
          return flagName;
        }
        continue;
      }
      if (rawArg.startsWith("-") && rawArg.length >= 2) {
        const flags = rawArg.slice(1);
        if (flags.includes("I")) return "-I";
        if (flags.includes("h")) return "-h";
        if (flags.includes("L")) return "-L";
      }
    }
    return null;
  }

  return null;
}

function extractArgPathCandidates(arg) {
  const candidates = [arg];
  const eqIdx = arg.indexOf("=");
  if (eqIdx > 0 && eqIdx < arg.length - 1) {
    candidates.push(arg.slice(eqIdx + 1));
  }
  if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
    if (arg[2] !== "=") {
      candidates.push(arg.slice(2));
    }
    const afterLetters = arg.replace(/^-[A-Za-z]+/, "");
    if (
      afterLetters &&
      afterLetters !== arg.slice(2) &&
      (isPathLikeArg(afterLetters) ||
        isSensitivePath(afterLetters).sensitive ||
        /^file:/i.test(afterLetters))
    ) {
      candidates.push(afterLetters);
    }
  }
  const fileUriMatches = arg.match(/file:[^\s]+/gi);
  if (fileUriMatches) {
    for (const m of fileUriMatches) {
      if (!candidates.includes(m)) {
        candidates.push(m);
      }
    }
  }
  return candidates;
}

export class PolicyBroker {
  /**
   * @param {{
   *   workspaceRoot?: string,
   *   mode?: "readonly" | "readwrite",
   *   maxToolCalls?: number,
   *   mcpPolicy?: { allowTools?: Set<string> | string[], denyTools?: Set<string> | string[] },
   *   allowShellScripts?: boolean,
   *   maxAuditEntries?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.workspaceRoot = options.workspaceRoot;
    this.mode = options.mode || "readonly";
    this.maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    this.allowShellScripts = Boolean(options.allowShellScripts);
    this.maxAuditEntries = options.maxAuditEntries ?? MAX_POLICY_AUDIT_ENTRIES;

    const mcpPolicy = options.mcpPolicy || {};
    this.mcpAllowTools = mcpPolicy.allowTools
      ? new Set(mcpPolicy.allowTools)
      : null;
    this.mcpDenyTools = mcpPolicy.denyTools
      ? new Set(mcpPolicy.denyTools)
      : null;

    this._auditLog = [];
  }

  _recordAudit(entry) {
    if (this._auditLog.length >= this.maxAuditEntries) {
      this._auditLog.shift();
    }
    this._auditLog.push({
      timestamp: new Date().toISOString(),
      ...entry,
    });
  }

  getAuditLog() {
    return this._auditLog.map((e) => ({ ...e }));
  }

  clearAuditLog() {
    this._auditLog.length = 0;
  }

  /**
   * Authorize a single tool call against runtime mode, budgets, path jail, sensitive paths, and command rules.
   * @param {{
   *   mode?: "readonly" | "readwrite",
   *   namespace: "workspace" | "mcp" | "kv",
   *   server?: string,
   *   tool: string,
   *   args?: Record<string, unknown>,
   *   workspaceRoot?: string,
   *   callCount?: number,
   *   maxToolCalls?: number,
   *   toolMeta?: { readOnlyHint?: boolean, destructiveHint?: boolean },
   * }} input
   * @returns {{ allowed: boolean, decision: "allow" | "deny", reason?: string, resolvedPath?: string, realRoot?: string }}
   */
  authorizeCall(input) {
    const mode = input?.mode ?? this.mode ?? "readonly";
    const namespace = input?.namespace;
    const server = input?.server;
    const tool = input?.tool;
    const args = input?.args && typeof input.args === "object" ? input.args : {};
    const workspaceRoot = input?.workspaceRoot ?? this.workspaceRoot;
    const callCount = typeof input?.callCount === "number" ? input.callCount : 0;
    const maxToolCalls = input?.maxToolCalls ?? this.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    const toolMeta = input?.toolMeta;

    const finalize = (result) => {
      this._recordAudit({
        callCount,
        mode,
        namespace,
        ...(server ? { server } : {}),
        tool,
        decision: result.decision,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.resolvedPath ? { resolvedPath: result.resolvedPath } : {}),
        argsPreview: truncateArgsPreview(args),
      });
      return result;
    };

    const deny = (reason) => finalize({ allowed: false, decision: "deny", reason });
    const allow = (extra = {}) =>
      finalize({ allowed: true, decision: "allow", ...extra });

    if (!SANDBOX_MODES.includes(mode)) {
      return deny(`Invalid sandbox mode: ${String(mode)}`);
    }

    const effectiveMax = clampBudget(
      maxToolCalls,
      DEFAULT_MAX_TOOL_CALLS,
      1,
      MAX_TOOL_CALLS_CAP,
    );
    if (callCount >= effectiveMax) {
      return deny(`Tool call budget exceeded (${callCount} >= ${effectiveMax})`);
    }

    if (typeof tool !== "string" || tool.length === 0) {
      return deny("Tool name must be a non-empty string");
    }

    if (namespace === "kv") {
      if (!KV_ALLOWED_TOOLS.has(tool)) {
        return deny(`Unknown kv tool: ${tool}`);
      }
      return allow();
    }

    if (namespace === "workspace") {
      if (!workspaceRoot) {
        return deny("Workspace root is required for workspace calls");
      }
      return this._authorizeWorkspace({
        mode,
        tool,
        args,
        workspaceRoot,
        allow,
        deny,
      });
    }

    if (namespace === "mcp") {
      return this._authorizeMcp({
        mode,
        server,
        tool,
        args,
        toolMeta,
        allow,
        deny,
      });
    }

    return deny(`Unsupported namespace: ${String(namespace)}`);
  }

  _authorizeWorkspace({ mode, tool, args, workspaceRoot, allow, deny }) {
    try {
      if (tool === "read") {
        const target = args.path;
        const jailed = resolveJailedPath(workspaceRoot, target, { allowNonExistent: true });
        assertNotSensitive(target, jailed.resolvedPath);
        return allow({ resolvedPath: jailed.resolvedPath, realRoot: jailed.realRoot });
      }

      if (tool === "glob") {
        if (typeof args.pattern !== "string" || args.pattern.length === 0) {
          return deny("workspace.glob requires a non-empty pattern");
        }
        if (args.pattern.includes("\0")) {
          return deny("workspace.glob pattern contains null byte");
        }
        const cwdArg = args.cwd ?? ".";
        const jailed = resolveJailedPath(workspaceRoot, cwdArg, { allowNonExistent: true });
        assertNotSensitive(cwdArg, jailed.resolvedPath);
        return allow({ resolvedPath: jailed.resolvedPath, realRoot: jailed.realRoot });
      }

      if (tool === "grep") {
        if (
          typeof args.pattern !== "string" ||
          args.pattern.length === 0 ||
          args.pattern.length > 1000
        ) {
          return deny("workspace.grep pattern must be 1..1000 characters");
        }
        if (args.pattern.includes("\0")) {
          return deny("workspace.grep pattern contains null byte");
        }
        const pathArg = args.path ?? ".";
        const jailed = resolveJailedPath(workspaceRoot, pathArg, { allowNonExistent: true });
        assertNotSensitive(pathArg, jailed.resolvedPath);
        return allow({ resolvedPath: jailed.resolvedPath, realRoot: jailed.realRoot });
      }

      if (tool === "edit") {
        if (mode !== "readwrite") {
          return deny("workspace.edit is denied in readonly mode");
        }
        const target = args.path;
        const jailed = resolveJailedPath(workspaceRoot, target, { allowNonExistent: true });
        assertNotSensitive(target, jailed.resolvedPath);
        return allow({ resolvedPath: jailed.resolvedPath, realRoot: jailed.realRoot });
      }

      if (tool === "exec") {
        if (mode !== "readwrite") {
          return deny("workspace.exec is denied in readonly mode");
        }
        if (args.env !== undefined) {
          return deny("workspace.exec does not permit custom environment variables");
        }
        if (
          typeof args.command !== "string" ||
          args.command.trim().length === 0 ||
          args.command.includes("\0")
        ) {
          return deny("workspace.exec requires a valid command string");
        }
        if (
          args.args !== undefined &&
          (!Array.isArray(args.args) ||
            !args.args.every((a) => typeof a === "string" && !a.includes("\0")))
        ) {
          return deny("workspace.exec args must be an array of clean strings");
        }

        const cwdArg = args.cwd ?? ".";
        const jailedCwd = resolveJailedPath(workspaceRoot, cwdArg, { allowNonExistent: true });
        assertNotSensitive(cwdArg, jailedCwd.resolvedPath);

        const cmdTrimmed = args.command.trim();
        if (/^file:/i.test(cmdTrimmed)) {
          return deny("workspace.exec does not permit file: URI commands");
        }

        const execArgs = args.args ?? [];
        const checkBinaryPolicy = (binName) => {
          if (
            DANGEROUS_OR_WRAPPER_BINARIES.has(binName) ||
            /^(?:g|m|n)?awk(?:\d+(?:\.\d+)*)?$/.test(binName)
          ) {
            return `Command binary is blocked by policy: ${binName}`;
          }
          if (!this.allowShellScripts && SHELL_INTERPRETER_BINARIES.has(binName)) {
            return `Shell interpreter is blocked by policy: ${binName}`;
          }
          if (isScriptInterpreterBinary(binName)) {
            const blockedFlag = findInlineEvalFlag(binName, execArgs);
            if (blockedFlag) {
              return `Inline code/eval flag '${blockedFlag}' is blocked on interpreter: ${binName}`;
            }
          }
          const blockedCmdFlag = findBlockedCommandFlag(binName, execArgs);
          if (blockedCmdFlag) {
            return `Command flag/subcommand '${blockedCmdFlag}' is blocked on ${binName}`;
          }
          return null;
        };

        const baseBin = normalizeBaseBin(cmdTrimmed);
        const binDenial = checkBinaryPolicy(baseBin);
        if (binDenial) {
          return deny(binDenial);
        }

        // Reject sensitive command paths; jail relative/traversal/in-root command paths to workspaceRoot
        const cmdSens = isSensitivePath(cmdTrimmed);
        if (cmdSens.sensitive) {
          return deny(`Command path is sensitive: ${cmdSens.reason}`);
        }
        const isCmdTilde =
          cmdTrimmed === "~" || cmdTrimmed.startsWith("~/") || cmdTrimmed.startsWith("~\\");
        const hasPathSep = cmdTrimmed.includes("/") || cmdTrimmed.includes("\\");
        if (isCmdTilde) {
          const cmdJailed = resolveJailedPath(workspaceRoot, cmdTrimmed, {
            allowNonExistent: true,
          });
          assertNotSensitive(cmdTrimmed, cmdJailed.resolvedPath);
        } else if (!path.isAbsolute(cmdTrimmed) && (hasPathSep || cmdTrimmed === "..")) {
          const targetCmdPath = path.resolve(jailedCwd.resolvedPath, cmdTrimmed);
          const cmdJailed = resolveJailedPath(workspaceRoot, targetCmdPath, {
            allowNonExistent: true,
          });
          assertNotSensitive(cmdTrimmed, cmdJailed.resolvedPath);
        } else if (path.isAbsolute(cmdTrimmed) && isInsideRoot(jailedCwd.realRoot, cmdTrimmed)) {
          const cmdJailed = resolveJailedPath(workspaceRoot, cmdTrimmed, {
            allowNonExistent: true,
          });
          assertNotSensitive(cmdTrimmed, cmdJailed.resolvedPath);
        }

        if (hasPathSep) {
          const rawCmdTarget = path.isAbsolute(cmdTrimmed)
            ? cmdTrimmed
            : path.resolve(jailedCwd.resolvedPath, cmdTrimmed);
          let realCmdPath = null;
          try {
            realCmdPath = fs.realpathSync(rawCmdTarget);
          } catch {
            realCmdPath = null;
          }
          if (realCmdPath) {
            const realBaseBin = normalizeBaseBin(realCmdPath);
            if (realBaseBin !== baseBin) {
              const realBinDenial = checkBinaryPolicy(realBaseBin);
              if (realBinDenial) {
                return deny(realBinDenial);
              }
            }
          }
        }

        for (const arg of execArgs) {
          const candidates = extractArgPathCandidates(arg);
          for (const candidate of candidates) {
            const uriCheck = parseFileUriCandidate(candidate);
            if (uriCheck.isFileUri) {
              if (!uriCheck.valid) {
                return deny(`Argument references invalid file URI: ${arg}`);
              }
              const uriSens = isSensitivePath(uriCheck.fsPath);
              if (uriSens.sensitive) {
                return deny(`Argument references sensitive path (${uriSens.reason}): ${arg}`);
              }
              const uriJailed = resolveJailedPath(workspaceRoot, uriCheck.fsPath, {
                allowNonExistent: true,
              });
              assertNotSensitive(uriCheck.fsPath, uriJailed.resolvedPath);
              continue;
            }
            const argSens = isSensitivePath(candidate);
            if (argSens.sensitive) {
              return deny(`Argument references sensitive path (${argSens.reason}): ${arg}`);
            }
            if (isPathLikeArg(candidate)) {
              const isTilde =
                candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\");
              const targetToResolve =
                isTilde || path.isAbsolute(candidate)
                  ? candidate
                  : path.resolve(jailedCwd.resolvedPath, candidate);
              const argJailed = resolveJailedPath(workspaceRoot, targetToResolve, {
                allowNonExistent: true,
              });
              assertNotSensitive(candidate, argJailed.resolvedPath);
            } else if (!candidate.startsWith("-")) {
              const localCandidate = path.resolve(jailedCwd.resolvedPath, candidate);
              let existsLocally = false;
              try {
                fs.lstatSync(localCandidate);
                existsLocally = true;
              } catch {
                existsLocally = false;
              }
              if (existsLocally) {
                const argJailed = resolveJailedPath(workspaceRoot, localCandidate, {
                  allowNonExistent: true,
                });
                assertNotSensitive(candidate, argJailed.resolvedPath);
              }
            }
          }
        }

        return allow({ resolvedPath: jailedCwd.resolvedPath, realRoot: jailedCwd.realRoot });
      }

      return deny(`Unknown workspace tool: ${tool}`);
    } catch (err) {
      if (err instanceof PathJailError || err instanceof SensitivePathError) {
        return deny(err.message);
      }
      return deny(err?.message || String(err));
    }
  }

  _authorizeMcp({ mode, server, tool, args, toolMeta, allow, deny }) {
    if (typeof server !== "string" || server.length === 0) {
      return deny("MCP call requires a non-empty server name");
    }
    if (SELF_SERVER_NAMES.has(server)) {
      return deny(`Self-recursion to server '${server}' is forbidden`);
    }

    const qualified = `${server}.${tool}`;
    const wildcard = `${server}.*`;

    if (this.mcpDenyTools && (this.mcpDenyTools.has(qualified) || this.mcpDenyTools.has(wildcard))) {
      return deny(`MCP tool denied by policy: ${qualified}`);
    }
    if (
      this.mcpAllowTools &&
      !this.mcpAllowTools.has(qualified) &&
      !this.mcpAllowTools.has(wildcard)
    ) {
      return deny(`MCP tool not in allowlist: ${qualified}`);
    }

    if (mode === "readonly") {
      if (toolMeta?.destructiveHint === true) {
        return deny(`MCP tool '${qualified}' is destructive and denied in readonly mode`);
      }
      if (toolMeta?.readOnlyHint === false) {
        return deny(`MCP tool '${qualified}' is non-readonly and denied in readonly mode`);
      }
      if (toolMeta?.readOnlyHint === true) {
        return allow();
      }
      if (MUTATING_MCP_PREFIX_RE.test(tool)) {
        return deny(`Mutating MCP tool '${qualified}' is denied in readonly mode`);
      }
      if (
        typeof args?.method === "string" &&
        MUTATING_HTTP_METHODS.has(args.method.toUpperCase())
      ) {
        return deny(`Mutating HTTP method '${args.method}' is denied in readonly mode`);
      }
    }

    return allow();
  }
}

/**
 * Stateless convenience wrapper matching PROJECT.md §2 Interface Contracts.
 * @param {Parameters<PolicyBroker["authorizeCall"]>[0]} params
 */
export function authorizeCall(params) {
  const broker = new PolicyBroker({
    workspaceRoot: params?.workspaceRoot,
    mode: params?.mode,
    maxToolCalls: params?.maxToolCalls,
  });
  return broker.authorizeCall(params);
}
