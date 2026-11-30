import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_GLOB_MAX_RESULTS,
  DEFAULT_GREP_MAX_RESULTS,
  DEFAULT_GREP_TIMEOUT_MS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_READ_MAX_BYTES,
  MAX_EXEC_BUFFER_BYTES,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_TIMEOUT_MS,
  MAX_GLOB_RESULTS,
  MAX_GREP_FILE_BYTES,
  MAX_GREP_LINE_CHARS,
  MAX_GREP_RESULTS,
  MAX_GREP_TIMEOUT_MS,
  MAX_READ_MAX_BYTES,
  clampBudget,
} from "../shared/constants.mjs";
import { redactSecrets } from "../shared/redact.mjs";
import { PolicyBroker } from "../policy/broker.mjs";
import { canonicalizeWorkspaceRoot, resolveJailedPath } from "../policy/path-jail.mjs";
import { assertNotSensitive } from "../policy/sensitive-paths.mjs";

const SAFE_EXEC_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM", "NODE_ENV"];

export class WorkspaceSdkError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "WorkspaceSdkError";
    this.code = code;
  }
}

/**
 * Build a minimal, secret-free environment for workspace.exec child processes.
 * @param {NodeJS.ProcessEnv} [sourceEnv]
 * @returns {Record<string, string>}
 */
export function buildSanitizedExecEnv(sourceEnv = process.env) {
  const env = {};
  for (const key of SAFE_EXEC_ENV_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Zero-dependency glob-to-RegExp compiler supporting **, *, ?, {a,b}, and [...].
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
  const norm = String(pattern).replace(/\\/g, "/").replace(/^\.\//, "");
  let regexStr = "^";
  let i = 0;

  function compileSegment(str) {
    let out = "";
    let idx = 0;
    while (idx < str.length) {
      const ch = str[idx];
      if (ch === "*") {
        if (str[idx + 1] === "*") {
          if (str[idx + 2] === "/") {
            out += "(?:.+/)?";
            idx += 3;
          } else {
            out += ".*";
            idx += 2;
          }
        } else {
          out += "[^/]*";
          idx += 1;
        }
      } else if (ch === "?") {
        out += "[^/]";
        idx += 1;
      } else if (ch === "[") {
        const close = str.indexOf("]", idx + 1);
        if (close === -1) {
          out += "\\[";
          idx += 1;
        } else {
          let cls = str.slice(idx + 1, close);
          if (cls.startsWith("!")) {
            cls = "^" + cls.slice(1);
          }
          out += `[${cls}]`;
          idx = close + 1;
        }
      } else if (ch === "{") {
        // Find matching closing brace (handle simple non-nested or 1-level)
        let depth = 1;
        let end = idx + 1;
        while (end < str.length && depth > 0) {
          if (str[end] === "{") depth += 1;
          else if (str[end] === "}") depth -= 1;
          end += 1;
        }
        if (depth !== 0) {
          out += "\\{";
          idx += 1;
        } else {
          const inner = str.slice(idx + 1, end - 1);
          const parts = [];
          let partStart = 0;
          let nested = 0;
          for (let k = 0; k < inner.length; k += 1) {
            if (inner[k] === "{") nested += 1;
            else if (inner[k] === "}") nested -= 1;
            else if (inner[k] === "," && nested === 0) {
              parts.push(inner.slice(partStart, k));
              partStart = k + 1;
            }
          }
          parts.push(inner.slice(partStart));
          out += `(?:${parts.map((p) => compileSegment(p)).join("|")})`;
          idx = end;
        }
      } else if (".+()^$|\\".includes(ch)) {
        out += `\\${ch}`;
        idx += 1;
      } else {
        out += ch;
        idx += 1;
      }
    }
    return out;
  }

  regexStr += compileSegment(norm);
  regexStr += "$";
  return new RegExp(regexStr);
}

function readQuantifier(pattern, pos) {
  const ch = pattern[pos];
  if (ch === "*") {
    const nextPos = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
    return { min: 0, max: Infinity, isRepeating: true, isAny: true, nextPos };
  }
  if (ch === "+") {
    const nextPos = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
    return { min: 1, max: Infinity, isRepeating: true, isAny: true, nextPos };
  }
  if (ch === "?") {
    const nextPos = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
    return { min: 0, max: 1, isRepeating: false, isAny: true, nextPos };
  }
  if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (m) {
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
      let nextPos = pos + m[0].length;
      if (pattern[nextPos] === "?") nextPos += 1;
      const isRepeating = max > 1;
      const isNontrivial = max > 1 || min !== max;
      return { min, max, isRepeating, isAny: isNontrivial, nextPos };
    }
  }
  return null;
}

function atomMatchesChar(atom, ch, ignoreCase) {
  if (!atom) return true;
  const effIgnoreCase = atom.ignoreCase ?? ignoreCase;
  if (atom.kind === "any" || atom.kind === "unknown") return true;
  if (atom.kind === "anyOf") {
    return atom.atoms.some((sub) => atomMatchesChar(sub, ch, effIgnoreCase));
  }
  if (atom.kind === "literal") {
    return effIgnoreCase ? atom.ch.toLowerCase() === ch.toLowerCase() : atom.ch === ch;
  }
  if (atom.kind === "escapeClass") {
    try {
      return new RegExp(`^\\${atom.code}`, effIgnoreCase ? "i" : "").test(ch);
    } catch {
      return true;
    }
  }
  if (atom.kind === "charClass") {
    try {
      return new RegExp(`^${atom.raw}`, effIgnoreCase ? "i" : "").test(ch);
    } catch {
      return true;
    }
  }
  return true;
}

const PRINTABLE_ASCII_TEST_CHARS = (() => {
  const chars = ["\t"];
  for (let code = 0x20; code <= 0x7e; code += 1) {
    chars.push(String.fromCharCode(code));
  }
  return chars;
})();

function buildPatternTestChars(pattern) {
  const extraSet = new Set();
  for (const ch of pattern) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp > 0x7e) {
      extraSet.add(ch);
    }
  }
  for (const m of pattern.matchAll(/\\x([0-9a-fA-F]{2})/g)) {
    const c = String.fromCharCode(parseInt(m[1], 16));
    if (c.charCodeAt(0) > 0x7e) extraSet.add(c);
  }
  for (const m of pattern.matchAll(/\\u([0-9a-fA-F]{4})/g)) {
    const c = String.fromCharCode(parseInt(m[1], 16));
    if (c.charCodeAt(0) > 0x7e) extraSet.add(c);
  }
  for (const m of pattern.matchAll(/\\u\{([0-9a-fA-F]+)\}/g)) {
    const cp = parseInt(m[1], 16);
    if (cp > 0x7e && cp <= 0x10ffff) {
      extraSet.add(String.fromCodePoint(cp));
    }
  }
  if (extraSet.size === 0) {
    return PRINTABLE_ASCII_TEST_CHARS;
  }
  return [...PRINTABLE_ASCII_TEST_CHARS, ...extraSet];
}

function isSameUnboundedAtom(a, b, ignoreCase) {
  if (!a || !b) return false;
  const icA = a.ignoreCase ?? ignoreCase;
  const icB = b.ignoreCase ?? ignoreCase;
  if (a.kind === "any" && b.kind === "any") return true;
  if (a.kind === "literal" && b.kind === "literal") {
    return icA || icB ? a.ch.toLowerCase() === b.ch.toLowerCase() : a.ch === b.ch;
  }
  if (a.kind === "escapeClass" && b.kind === "escapeClass") {
    return a.code === b.code;
  }
  if (a.kind === "charClass" && b.kind === "charClass") {
    return a.raw === b.raw;
  }
  return false;
}

function atomsOverlap(a, b, ignoreCase, testChars = PRINTABLE_ASCII_TEST_CHARS) {
  if (!a || !b) return false;
  const icA = a.ignoreCase ?? ignoreCase;
  const icB = b.ignoreCase ?? ignoreCase;
  if (a.kind === "any" || b.kind === "any" || a.kind === "unknown" || b.kind === "unknown") {
    return true;
  }
  if (a.kind === "anyOf") {
    return a.atoms.some((sub) => atomsOverlap(sub, b, ignoreCase, testChars));
  }
  if (b.kind === "anyOf") {
    return b.atoms.some((sub) => atomsOverlap(a, sub, ignoreCase, testChars));
  }
  if (a.kind === "literal" && b.kind === "literal") {
    return icA || icB ? a.ch.toLowerCase() === b.ch.toLowerCase() : a.ch === b.ch;
  }
  if (a.kind === "literal") {
    return (
      atomMatchesChar(b, a.ch, icB) ||
      (icA && atomMatchesChar(b, a.ch.toLowerCase(), icB)) ||
      (icA && atomMatchesChar(b, a.ch.toUpperCase(), icB))
    );
  }
  if (b.kind === "literal") {
    return (
      atomMatchesChar(a, b.ch, icA) ||
      (icB && atomMatchesChar(a, b.ch.toLowerCase(), icA)) ||
      (icB && atomMatchesChar(a, b.ch.toUpperCase(), icA))
    );
  }
  if (a.kind === "escapeClass" && b.kind === "escapeClass" && a.code === b.code) {
    return true;
  }
  for (const ch of testChars) {
    if (atomMatchesChar(a, ch, icA) && atomMatchesChar(b, ch, icB)) {
      return true;
    }
  }
  return false;
}

function pushLeadingAtom(list, atom) {
  if (!atom || list.length >= 32) return;
  list.push(atom);
}

/**
 * Reject regex patterns prone to catastrophic backtracking (nested quantifiers,
 * overlapping quantified alternations, adjacent unbounded overlapping quantifiers,
 * polynomial quantifier chains across optional/overlapping atoms, and backreferences).
 * @param {string} pattern
 * @param {{ ignoreCase?: boolean }} [options]
 * @returns {{ quantifierCount: number, hasGroupQuantifier: boolean }}
 */
export function assertSafeRegexPattern(pattern, options = {}) {
  const testChars = buildPatternTestChars(pattern);
  let quantifierCount = 0;
  let hasGroupQuantifier = false;

  const newBranch = () => ({
    hasQuantifier: false,
    hasAmbiguousChoice: false,
    canBeEmpty: true,
    leadingAtoms: [],
    unboundedChain: [],
    prevImmediateUnbounded: null,
    hadChainBreaker: false,
  });
  const rootFrame = {
    branches: [newBranch()],
    isLookaround: false,
    ignoreCase: Boolean(options.ignoreCase),
  };
  const stack = [rootFrame];

  const currentFrame = () => stack[stack.length - 1];
  const currentBranch = () => {
    const f = currentFrame();
    return f.branches[f.branches.length - 1];
  };

  function mergeBranchesIntoParent(branches, parentBr, frameIgnoreCase) {
    for (const b of branches) {
      for (const u of b.unboundedChain) {
        const overlapCount = parentBr.unboundedChain.filter((prev) =>
          atomsOverlap(prev, u, frameIgnoreCase, testChars),
        ).length;
        if (overlapCount >= 2) {
          throw new WorkspaceSdkError(
            "ERR_UNSAFE_REGEX",
            "Polynomial ReDoS quantifier chain is disallowed in workspace.grep",
          );
        }
        parentBr.unboundedChain.push(u);
      }
    }
  }

  function applySimpleAtom(br, atom, q, frameIgnoreCase) {
    if (br.canBeEmpty) {
      pushLeadingAtom(br.leadingAtoms, atom);
    }
    if (q) {
      if (q.isAny) {
        br.hasQuantifier = true;
        quantifierCount += 1;
      }
      if (q.min > 0) br.canBeEmpty = false;
      if (q.max === Infinity) {
        if (
          br.prevImmediateUnbounded &&
          isSameUnboundedAtom(br.prevImmediateUnbounded, atom, frameIgnoreCase)
        ) {
          throw new WorkspaceSdkError(
            "ERR_UNSAFE_REGEX",
            "Adjacent overlapping unbounded quantifiers are disallowed in workspace.grep",
          );
        }
        const overlapCount = br.unboundedChain.filter((prev) =>
          atomsOverlap(prev, atom, frameIgnoreCase, testChars),
        ).length;
        if (overlapCount >= 2) {
          throw new WorkspaceSdkError(
            "ERR_UNSAFE_REGEX",
            "Polynomial ReDoS quantifier chain is disallowed in workspace.grep",
          );
        }
        if (q.min === 0) {
          br.unboundedChain.push(atom);
        } else {
          br.unboundedChain = br.unboundedChain.filter((prev) =>
            atomsOverlap(prev, atom, frameIgnoreCase, testChars),
          );
          br.unboundedChain.push(atom);
        }
        br.prevImmediateUnbounded = atom;
      } else {
        br.prevImmediateUnbounded = null;
        if (q.min > 0) {
          br.unboundedChain = [];
          br.hadChainBreaker = true;
        }
      }
    } else {
      br.canBeEmpty = false;
      br.prevImmediateUnbounded = null;
      br.unboundedChain = [];
      br.hadChainBreaker = true;
    }
  }

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];

    // Character class [...]
    if (ch === "[") {
      const start = i;
      i += 1;
      if (pattern[i] === "^") i += 1;
      if (pattern[i] === "]") i += 1;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") {
          i += 2;
        } else {
          i += 1;
        }
      }
      if (i < pattern.length && pattern[i] === "]") i += 1;
      const rawClass = pattern.slice(start, i);
      const frameIc = currentFrame().ignoreCase;
      const atom = { kind: "charClass", raw: rawClass, ignoreCase: frameIc };
      const q = readQuantifier(pattern, i);
      applySimpleAtom(currentBranch(), atom, q, frameIc);
      if (q) i = q.nextPos;
      continue;
    }

    // Escaped sequence
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        i += 1;
        continue;
      }
      if (next >= "1" && next <= "9") {
        throw new WorkspaceSdkError(
          "ERR_UNSAFE_REGEX",
          `Regex backreference \\${next} is disallowed in workspace.grep`,
        );
      }
      if (next === "k" && pattern[i + 2] === "<") {
        throw new WorkspaceSdkError(
          "ERR_UNSAFE_REGEX",
          "Named regex backreference is disallowed in workspace.grep",
        );
      }

      const frameIc = currentFrame().ignoreCase;
      let step = 2;
      let atom = { kind: "literal", ch: next, ignoreCase: frameIc };
      let isAssertion = false;
      if (next === "d" || next === "D" || next === "w" || next === "W" || next === "s" || next === "S") {
        atom = { kind: "escapeClass", code: next, ignoreCase: frameIc };
      } else if (next === "b" || next === "B") {
        isAssertion = true;
      } else if (next === "n") {
        atom = { kind: "literal", ch: "\n", ignoreCase: frameIc };
      } else if (next === "r") {
        atom = { kind: "literal", ch: "\r", ignoreCase: frameIc };
      } else if (next === "t") {
        atom = { kind: "literal", ch: "\t", ignoreCase: frameIc };
      } else if (next === "x" && /^[0-9a-fA-F]{2}/.test(pattern.slice(i + 2, i + 4))) {
        step = 4;
        atom = {
          kind: "literal",
          ch: String.fromCharCode(parseInt(pattern.slice(i + 2, i + 4), 16)),
          ignoreCase: frameIc,
        };
      } else if (next === "u") {
        if (pattern[i + 2] === "{") {
          const closeBrace = pattern.indexOf("}", i + 3);
          if (closeBrace !== -1) {
            step = closeBrace - i + 1;
            const cp = parseInt(pattern.slice(i + 3, closeBrace), 16);
            atom =
              Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
                ? { kind: "literal", ch: String.fromCodePoint(cp), ignoreCase: frameIc }
                : { kind: "unknown" };
          }
        } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(i + 2, i + 6))) {
          step = 6;
          atom = {
            kind: "literal",
            ch: String.fromCharCode(parseInt(pattern.slice(i + 2, i + 6), 16)),
            ignoreCase: frameIc,
          };
        }
      } else if (next === "p" || next === "P") {
        if (pattern[i + 2] === "{") {
          const closeBrace = pattern.indexOf("}", i + 3);
          if (closeBrace !== -1) {
            step = closeBrace - i + 1;
            atom = { kind: "unknown" };
          }
        }
      }
      i += step;
      if (isAssertion) continue;

      const q = readQuantifier(pattern, i);
      applySimpleAtom(currentBranch(), atom, q, frameIc);
      if (q) i = q.nextPos;
      continue;
    }

    // Group open
    if (ch === "(") {
      let headerLen = 1;
      let isLookaround = false;
      let nextIgnoreCase = currentFrame().ignoreCase;
      if (pattern[i + 1] === "?") {
        if (pattern.startsWith("?:", i + 1)) headerLen = 3;
        else if (pattern.startsWith("?=", i + 1) || pattern.startsWith("?!", i + 1)) {
          headerLen = 3;
          isLookaround = true;
        } else if (pattern.startsWith("?<=", i + 1) || pattern.startsWith("?<!", i + 1)) {
          headerLen = 4;
          isLookaround = true;
        } else if (pattern.startsWith("?<", i + 1)) {
          const endName = pattern.indexOf(">", i + 3);
          if (endName !== -1) headerLen = endName - i + 1;
        } else {
          const modMatch = /^\?([ims]*)(?:-([ims]+))?:/.exec(pattern.slice(i + 1));
          if (modMatch) {
            headerLen = 1 + modMatch[0].length;
            if (modMatch[1].includes("i")) {
              nextIgnoreCase = true;
            } else if (modMatch[2]?.includes("i")) {
              nextIgnoreCase = false;
            }
          }
        }
      }
      stack.push({ branches: [newBranch()], isLookaround, ignoreCase: nextIgnoreCase });
      i += headerLen;
      continue;
    }

    // Alternation
    if (ch === "|") {
      currentFrame().branches.push(newBranch());
      i += 1;
      continue;
    }

    // Group close
    if (ch === ")") {
      i += 1;
      if (stack.length === 1) continue;
      const frame = stack.pop();
      const frameIc = frame.ignoreCase;
      const q = readQuantifier(pattern, i);
      const groupHasInnerQuantifier = frame.branches.some((b) => b.hasQuantifier);
      const groupHasInnerAmbiguity = frame.branches.some((b) => b.hasAmbiguousChoice);
      const groupCanBeEmpty = frame.branches.some((b) => b.canBeEmpty);

      let groupIsAmbiguousAlternation = false;
      if (!frame.isLookaround && frame.branches.length > 1) {
        if (groupCanBeEmpty) {
          groupIsAmbiguousAlternation = true;
        } else {
          outerOverlap: for (let a = 0; a < frame.branches.length; a += 1) {
            for (let b = a + 1; b < frame.branches.length; b += 1) {
              const leadsA = frame.branches[a].leadingAtoms;
              const leadsB = frame.branches[b].leadingAtoms;
              for (const atomA of leadsA) {
                for (const atomB of leadsB) {
                  if (atomsOverlap(atomA, atomB, frameIc, testChars)) {
                    groupIsAmbiguousAlternation = true;
                    break outerOverlap;
                  }
                }
              }
            }
          }
        }
      }

      if (q && q.isRepeating) {
        hasGroupQuantifier = true;
        if (groupHasInnerQuantifier) {
          throw new WorkspaceSdkError(
            "ERR_UNSAFE_REGEX",
            "Nested quantifiers are disallowed in workspace.grep",
          );
        }
        if (groupIsAmbiguousAlternation || groupHasInnerAmbiguity) {
          throw new WorkspaceSdkError(
            "ERR_UNSAFE_REGEX",
            "Overlapping or ambiguous quantified alternation is disallowed in workspace.grep",
          );
        }
      }

      const parentBr = currentBranch();
      if (!frame.isLookaround) {
        const groupLeading = [];
        for (const b of frame.branches) {
          for (const la of b.leadingAtoms) {
            pushLeadingAtom(groupLeading, la);
          }
        }
        const groupAtom =
          groupLeading.length === 1
            ? groupLeading[0]
            : groupLeading.length > 1
              ? { kind: "anyOf", atoms: groupLeading }
              : { kind: "unknown" };

        if (parentBr.canBeEmpty) {
          for (const la of groupLeading) {
            pushLeadingAtom(parentBr.leadingAtoms, la);
          }
        }
        if (groupHasInnerQuantifier || (q && q.isAny)) {
          parentBr.hasQuantifier = true;
        }
        if (q && q.isAny) {
          quantifierCount += 1;
        }
        if (groupIsAmbiguousAlternation || groupHasInnerAmbiguity) {
          parentBr.hasAmbiguousChoice = true;
        }
        if (!groupCanBeEmpty && (!q || q.min > 0)) {
          parentBr.canBeEmpty = false;
        }

        if (q && q.max === Infinity) {
          if (
            parentBr.prevImmediateUnbounded &&
            isSameUnboundedAtom(parentBr.prevImmediateUnbounded, groupAtom, frameIc)
          ) {
            throw new WorkspaceSdkError(
              "ERR_UNSAFE_REGEX",
              "Adjacent overlapping unbounded quantifiers are disallowed in workspace.grep",
            );
          }
          const overlapCount = parentBr.unboundedChain.filter((prev) =>
            atomsOverlap(prev, groupAtom, frameIc, testChars),
          ).length;
          if (overlapCount >= 2) {
            throw new WorkspaceSdkError(
              "ERR_UNSAFE_REGEX",
              "Polynomial ReDoS quantifier chain is disallowed in workspace.grep",
            );
          }
          if (q.min === 0) {
            parentBr.unboundedChain.push(groupAtom);
          } else {
            parentBr.unboundedChain = parentBr.unboundedChain.filter((prev) =>
              atomsOverlap(prev, groupAtom, frameIc, testChars),
            );
            parentBr.unboundedChain.push(groupAtom);
          }
          parentBr.prevImmediateUnbounded = groupAtom;
        } else if (q && q.max === 0) {
          parentBr.prevImmediateUnbounded = null;
        } else if (q && q.max < Infinity && !(q.min === 1 && q.max === 1)) {
          parentBr.prevImmediateUnbounded = null;
          if (q.min === 0) {
            mergeBranchesIntoParent(frame.branches, parentBr, frameIc);
          } else {
            parentBr.unboundedChain = [];
            parentBr.hadChainBreaker = true;
          }
        } else if (frame.branches.length === 1) {
          const inner = frame.branches[0];
          if (!inner.hadChainBreaker) {
            if (
              inner.unboundedChain.length > 0 &&
              parentBr.prevImmediateUnbounded &&
              isSameUnboundedAtom(
                parentBr.prevImmediateUnbounded,
                inner.unboundedChain[0],
                frameIc,
              )
            ) {
              throw new WorkspaceSdkError(
                "ERR_UNSAFE_REGEX",
                "Adjacent overlapping unbounded quantifiers are disallowed in workspace.grep",
              );
            }
            mergeBranchesIntoParent([inner], parentBr, frameIc);
            parentBr.prevImmediateUnbounded = inner.prevImmediateUnbounded;
          } else {
            parentBr.unboundedChain = [...inner.unboundedChain];
            parentBr.prevImmediateUnbounded = inner.prevImmediateUnbounded;
            parentBr.hadChainBreaker = true;
          }
        } else {
          // Unquantified (or {1}/{1,1}) multi-branch group
          const allBroken = !groupCanBeEmpty && frame.branches.every((b) => b.hadChainBreaker);
          if (allBroken) {
            const merged = [];
            for (const b of frame.branches) {
              for (const u of b.unboundedChain) {
                merged.push(u);
              }
            }
            parentBr.unboundedChain = merged;
            parentBr.prevImmediateUnbounded = null;
            parentBr.hadChainBreaker = true;
          } else {
            mergeBranchesIntoParent(frame.branches, parentBr, frameIc);
            parentBr.prevImmediateUnbounded = null;
          }
        }
      }
      if (q) i = q.nextPos;
      continue;
    }

    // Anchors
    if (ch === "^" || ch === "$") {
      i += 1;
      continue;
    }

    // Bare quantifier without preceding handled atom (e.g. invalid or after anchor)
    if (ch === "*" || ch === "+" || ch === "?") {
      const q = readQuantifier(pattern, i);
      if (q) {
        currentBranch().hasQuantifier = true;
        quantifierCount += 1;
        i = q.nextPos;
      } else {
        i += 1;
      }
      continue;
    }

    // Literal character or '.'
    const frameIc = currentFrame().ignoreCase;
    const atom = ch === "." ? { kind: "any" } : { kind: "literal", ch, ignoreCase: frameIc };
    i += 1;
    const q = readQuantifier(pattern, i);
    applySimpleAtom(currentBranch(), atom, q, frameIc);
    if (q) i = q.nextPos;
  }

  return { quantifierCount, hasGroupQuantifier };
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

const GREP_WORKER_CODE = `
import { parentPort } from "node:worker_threads";

let compiled = null;

parentPort.on("message", (msg) => {
  if (msg.type === "init") {
    compiled = new RegExp(msg.pattern, msg.ignoreCase ? "i" : "");
    parentPort.postMessage({ type: "ready" });
    return;
  }
  if (msg.type === "scan") {
    const lines = msg.lines;
    const maxHits = msg.maxHits;
    const maxLineChars = msg.maxLineChars;
    const hits = [];
    let truncated = false;
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      if (compiled.test(rawLine)) {
        if (hits.length >= maxHits) {
          truncated = true;
          break;
        }
        const clipped =
          rawLine.length > maxLineChars
            ? rawLine.slice(0, maxLineChars) + "..."
            : rawLine;
        hits.push({ line: i + 1, clipped });
      }
    }
    parentPort.postMessage({ type: "result", id: msg.id, hits, truncated });
  }
});
`;

const GREP_WORKER_URL = new URL(
  `data:text/javascript,${encodeURIComponent(GREP_WORKER_CODE)}`,
);

function createGrepWorkerSession(pattern, ignoreCase, deadline, effectiveTimeoutMs) {
  const worker = new Worker(GREP_WORKER_URL);
  let nextId = 1;
  let closed = false;
  let pending = null;
  let terminatePromise = null;

  const terminateWorker = () => {
    if (!terminatePromise) {
      terminatePromise = worker.terminate().catch(() => {});
    }
    return terminatePromise;
  };

  const rejectPending = (err) => {
    if (!pending) return;
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  };

  worker.on("message", (msg) => {
    if (!pending) return;
    if (msg.type === "ready" && pending.id === 0) {
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.resolve(msg);
      return;
    }
    if (msg.type === "result" && msg.id === pending.id) {
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.resolve(msg);
    }
  });

  worker.on("error", (err) => {
    rejectPending(new WorkspaceSdkError("ERR_GREP_FAILED", err?.message || String(err)));
  });

  worker.on("exit", (code) => {
    if (!closed && pending) {
      rejectPending(
        new WorkspaceSdkError("ERR_GREP_FAILED", `Grep worker exited unexpectedly (${code})`),
      );
    }
  });

  function sendAndWait(id, payload) {
    if (closed) {
      return Promise.reject(
        new WorkspaceSdkError(
          "ERR_GREP_TIMEOUT",
          `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
        ),
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      closed = true;
      void terminateWorker();
      return Promise.reject(
        new WorkspaceSdkError(
          "ERR_GREP_TIMEOUT",
          `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        closed = true;
        pending = null;
        void terminateWorker();
        reject(
          new WorkspaceSdkError(
            "ERR_GREP_TIMEOUT",
            `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
          ),
        );
      }, remaining);
      pending = { id, resolve, reject, timer };
      worker.postMessage(payload);
    });
  }

  const readyPromise = sendAndWait(0, { type: "init", pattern, ignoreCase });
  readyPromise.catch(() => {});

  return {
    async scanLines(lines, maxHits) {
      await readyPromise;
      const id = nextId;
      nextId += 1;
      return sendAndWait(id, {
        type: "scan",
        id,
        lines,
        maxHits,
        maxLineChars: MAX_GREP_LINE_CHARS,
      });
    },
    async close(reasonErr) {
      closed = true;
      if (pending) {
        rejectPending(
          reasonErr || new WorkspaceSdkError("ERR_GREP_FAILED", "Grep worker closed"),
        );
      }
      await terminateWorker();
    },
  };
}

function isBinaryBuffer(buf, length) {
  const checkLen = Math.min(length, 8192);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const buf = Buffer.from(str, "utf8").subarray(0, maxBytes);
  return `${buf.toString("utf8")}\n[output truncated]`;
}

function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  const tmpName = `.acm-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8" });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function walkJailedFiles(
  workspaceRoot,
  startRealDir,
  { includeGit = false, maxWalk = 10000, deadline } = {},
) {
  const results = [];
  const visitedDirs = new Set();
  const stack = [startRealDir];

  while (stack.length > 0 && results.length < maxWalk) {
    if (deadline && Date.now() >= deadline) break;
    const dir = stack.pop();
    let dirStat;
    try {
      dirStat = fs.statSync(dir);
    } catch {
      continue;
    }
    const dirKey = `${dirStat.dev}:${dirStat.ino}`;
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= maxWalk) break;
      if (deadline && Date.now() >= deadline) break;
      if (entry.name === ".git" && !includeGit) continue;

      const fullCandidate = path.join(dir, entry.name);
      let jailed;
      try {
        jailed = resolveJailedPath(workspaceRoot, fullCandidate, { allowNonExistent: false });
        assertNotSensitive(jailed.relPath, jailed.resolvedPath);
      } catch {
        continue;
      }

      let st;
      try {
        st = fs.statSync(jailed.resolvedPath);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        const subKey = `${st.dev}:${st.ino}`;
        if (!visitedDirs.has(subKey)) {
          stack.push(jailed.resolvedPath);
        }
      } else if (st.isFile()) {
        results.push({
          relPath: jailed.relPath,
          resolvedPath: jailed.resolvedPath,
          size: st.size,
        });
      }
    }
  }

  return results;
}

/**
 * Create a policy-gated Workspace SDK bound to a workspace root and sandbox mode.
 * @param {{
 *   workspaceRoot: string,
 *   mode?: "readonly" | "readwrite",
 *   broker?: PolicyBroker,
 *   maxToolCalls?: number,
 *   getCallCount?: () => number,
 *   onToolCall?: (record: unknown) => void,
 * }} options
 */
export function createWorkspaceSdk(options) {
  const {
    workspaceRoot,
    mode = "readonly",
    maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
    getCallCount,
    onToolCall,
  } = options || {};

  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    throw new WorkspaceSdkError("ERR_INVALID_ROOT", "workspaceRoot is required");
  }

  const broker =
    options.broker ||
    new PolicyBroker({
      workspaceRoot,
      mode,
      maxToolCalls,
    });

  let localCallCount = 0;

  function authorize(tool, args, callOpts) {
    if (callOpts?.preAuthorized?.allowed === true) {
      return callOpts.preAuthorized;
    }
    const currentCount = typeof getCallCount === "function" ? getCallCount() : localCallCount;
    const decision = broker.authorizeCall({
      mode,
      namespace: "workspace",
      tool,
      args,
      workspaceRoot,
      callCount: currentCount,
      maxToolCalls,
    });
    localCallCount += 1;
    if (!decision.allowed) {
      const err = new WorkspaceSdkError("POLICY_DENIED", decision.reason || "Policy denied");
      if (typeof onToolCall === "function") {
        onToolCall({ ns: "workspace", tool, ok: false, decision: "deny", reason: decision.reason });
      }
      throw err;
    }
    return decision;
  }

  return {
    async read(args = {}, callOpts) {
      const decision = authorize("read", args, callOpts);
      const resolvedPath = decision.resolvedPath;
      const realRoot = decision.realRoot || canonicalizeWorkspaceRoot(workspaceRoot);
      const relPath = path.relative(realRoot, resolvedPath).split(path.sep).join("/") || ".";

      let st;
      try {
        st = fs.statSync(resolvedPath);
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw new WorkspaceSdkError("ERR_NOT_FOUND", `File not found: ${args.path}`);
        }
        throw new WorkspaceSdkError("ERR_READ_FAILED", err?.message || String(err));
      }
      if (!st.isFile()) {
        throw new WorkspaceSdkError("ERR_NOT_A_FILE", `Path is not a regular file: ${args.path}`);
      }

      const effectiveMaxBytes = clampBudget(
        args.maxBytes,
        DEFAULT_READ_MAX_BYTES,
        1,
        MAX_READ_MAX_BYTES,
      );

      let fd;
      let buf;
      let bytesRead = 0;
      try {
        fd = fs.openSync(resolvedPath, "r");
        const toRead = effectiveMaxBytes + 1;
        buf = Buffer.allocUnsafe(toRead);
        while (bytesRead < toRead) {
          const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
          if (n === 0) break;
          bytesRead += n;
        }
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore
          }
        }
      }

      if (isBinaryBuffer(buf, bytesRead)) {
        throw new WorkspaceSdkError("ERR_BINARY_FILE", `Cannot read binary file: ${args.path}`);
      }

      const byteTruncated = bytesRead > effectiveMaxBytes;
      const sliceLen = Math.min(bytesRead, effectiveMaxBytes);
      let text = buf.subarray(0, sliceLen).toString("utf8");
      const allLines = text.length === 0 ? [] : text.split(/\r?\n/);
      const totalLines = allLines.length;

      let startIdx = 0;
      let endIdx = allLines.length;
      let lineTruncated = false;

      if (typeof args.startLine === "number" && Number.isFinite(args.startLine)) {
        const s = Math.max(1, Math.floor(args.startLine));
        if (s > 1) lineTruncated = true;
        startIdx = s - 1;
      }
      if (typeof args.endLine === "number" && Number.isFinite(args.endLine)) {
        const e = Math.max(1, Math.floor(args.endLine));
        if (e < allLines.length) lineTruncated = true;
        endIdx = Math.min(allLines.length, e);
      }

      if (startIdx > 0 || endIdx < allLines.length) {
        text = allLines.slice(startIdx, Math.max(startIdx, endIdx)).join("\n");
      }

      const safeContent = String(redactSecrets(text));
      return {
        path: relPath,
        content: safeContent,
        totalLines,
        truncated: byteTruncated,
      };
    },

    async glob(args = {}, callOpts) {
      const decision = authorize("glob", args, callOpts);
      const cwdResolved = decision.resolvedPath;
      const realRoot = decision.realRoot || canonicalizeWorkspaceRoot(workspaceRoot);

      let st;
      try {
        st = fs.statSync(cwdResolved);
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw new WorkspaceSdkError("ERR_NOT_FOUND", `Directory not found: ${args.cwd ?? "."}`);
        }
        throw new WorkspaceSdkError("ERR_GLOB_FAILED", err?.message || String(err));
      }
      if (!st.isDirectory()) {
        throw new WorkspaceSdkError("ERR_NOT_A_DIR", `glob cwd is not a directory: ${args.cwd ?? "."}`);
      }

      const effectiveMax = clampBudget(
        args.maxResults,
        DEFAULT_GLOB_MAX_RESULTS,
        1,
        MAX_GLOB_RESULTS,
      );
      let re;
      try {
        re = globToRegExp(args.pattern);
      } catch (err) {
        throw new WorkspaceSdkError(
          "ERR_INVALID_GLOB",
          `Invalid glob pattern: ${err?.message || String(err)}`,
        );
      }
      const includeGit = args.pattern.includes(".git");
      const files = walkJailedFiles(realRoot, cwdResolved, { includeGit });

      const matched = [];
      for (const f of files) {
        const relToCwd = path.relative(cwdResolved, f.resolvedPath).split(path.sep).join("/");
        if (re.test(relToCwd)) {
          matched.push(f.relPath);
        }
      }

      matched.sort();
      const truncated = matched.length > effectiveMax;
      return {
        matches: truncated ? matched.slice(0, effectiveMax) : matched,
        truncated,
      };
    },

    async grep(args = {}, callOpts) {
      const decision = authorize("grep", args, callOpts);
      const targetResolved = decision.resolvedPath;
      const realRoot = decision.realRoot || canonicalizeWorkspaceRoot(workspaceRoot);

      const ignoreCase = Boolean(args.ignoreCase);
      let regex;
      try {
        regex = new RegExp(args.pattern, ignoreCase ? "i" : "");
      } catch (err) {
        throw new WorkspaceSdkError("ERR_INVALID_REGEX", `Invalid regex pattern: ${err?.message || String(err)}`);
      }
      const patternStats = assertSafeRegexPattern(args.pattern, { ignoreCase });

      let st;
      try {
        st = fs.statSync(targetResolved);
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw new WorkspaceSdkError("ERR_NOT_FOUND", `Path not found: ${args.path ?? "."}`);
        }
        throw new WorkspaceSdkError("ERR_GREP_FAILED", err?.message || String(err));
      }

      const effectiveMax = clampBudget(
        args.maxResults,
        DEFAULT_GREP_MAX_RESULTS,
        1,
        MAX_GREP_RESULTS,
      );
      const requestedTimeout = clampBudget(
        args.timeoutMs,
        DEFAULT_GREP_TIMEOUT_MS,
        20,
        MAX_GREP_TIMEOUT_MS,
      );
      const effectiveTimeoutMs =
        typeof callOpts?.remainingTimeoutMs === "number"
          ? Math.min(requestedTimeout, Math.max(20, callOpts.remainingTimeoutMs))
          : requestedTimeout;
      const deadline = Date.now() + effectiveTimeoutMs;

      const signal = callOpts?.signal;
      if (signal?.aborted) {
        throw new WorkspaceSdkError(
          "ERR_GREP_TIMEOUT",
          `workspace.grep aborted (${effectiveTimeoutMs}ms)`,
        );
      }

      let files = [];
      if (st.isFile()) {
        const relPath = path.relative(realRoot, targetResolved).split(path.sep).join("/") || ".";
        files = [{ relPath, resolvedPath: targetResolved, size: st.size }];
      } else if (st.isDirectory()) {
        const includeGit = typeof args.glob === "string" && args.glob.includes(".git");
        files = walkJailedFiles(realRoot, targetResolved, { includeGit, deadline });
        if (Date.now() >= deadline) {
          throw new WorkspaceSdkError(
            "ERR_GREP_TIMEOUT",
            `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
          );
        }
        if (typeof args.glob === "string" && args.glob.trim().length > 0) {
          let globRe;
          try {
            globRe = globToRegExp(args.glob);
          } catch (err) {
            throw new WorkspaceSdkError(
              "ERR_INVALID_GLOB",
              `Invalid glob pattern: ${err?.message || String(err)}`,
            );
          }
          files = files.filter((f) => {
            const relToBase = path.relative(targetResolved, f.resolvedPath).split(path.sep).join("/");
            return globRe.test(relToBase) || globRe.test(f.relPath);
          });
        }
        files.sort((a, b) => a.relPath.localeCompare(b.relPath));
      }

      const matches = [];
      let truncated = false;
      let filesProcessed = 0;
      const alwaysUseWorker =
        patternStats.quantifierCount >= 2 || patternStats.hasGroupQuantifier;
      let workerSession = null;
      let aborted = false;
      let onAbort = null;
      if (signal) {
        onAbort = () => {
          aborted = true;
          if (workerSession) {
            void workerSession.close(
              new WorkspaceSdkError(
                "ERR_GREP_TIMEOUT",
                `workspace.grep aborted (${effectiveTimeoutMs}ms)`,
              ),
            );
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        if (alwaysUseWorker && files.length > 0) {
          workerSession = createGrepWorkerSession(
            args.pattern,
            ignoreCase,
            deadline,
            effectiveTimeoutMs,
          );
        }

        for (const f of files) {
          if (aborted || Date.now() >= deadline) {
            throw new WorkspaceSdkError(
              "ERR_GREP_TIMEOUT",
              `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
            );
          }
          if (filesProcessed > 0 && filesProcessed % 16 === 0) {
            await yieldEventLoop();
            if (aborted || Date.now() >= deadline) {
              throw new WorkspaceSdkError(
                "ERR_GREP_TIMEOUT",
                `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
              );
            }
          }
          filesProcessed += 1;

          if (f.size > MAX_GREP_FILE_BYTES) continue;
          let buf;
          try {
            buf = fs.readFileSync(f.resolvedPath);
          } catch {
            continue;
          }
          if (isBinaryBuffer(buf, buf.length)) continue;

          const lines = buf.toString("utf8").split(/\r?\n/);
          const needsWorkerForFile =
            alwaysUseWorker ||
            (patternStats.quantifierCount >= 1 && lines.some((l) => l.length > 4096));

          if (needsWorkerForFile) {
            if (!workerSession) {
              workerSession = createGrepWorkerSession(
                args.pattern,
                ignoreCase,
                deadline,
                effectiveTimeoutMs,
              );
            }
            const remainingMax = effectiveMax - matches.length;
            const res = await workerSession.scanLines(lines, remainingMax);
            for (const hit of res.hits) {
              matches.push({
                path: f.relPath,
                line: hit.line,
                text: String(redactSecrets(hit.clipped)),
              });
            }
            if (res.truncated) {
              truncated = true;
              break;
            }
            continue;
          }

          for (let i = 0; i < lines.length; i += 1) {
            if (i > 0 && i % 2000 === 0) {
              if (aborted || Date.now() >= deadline) {
                throw new WorkspaceSdkError(
                  "ERR_GREP_TIMEOUT",
                  `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
                );
              }
              await yieldEventLoop();
              if (aborted || Date.now() >= deadline) {
                throw new WorkspaceSdkError(
                  "ERR_GREP_TIMEOUT",
                  `workspace.grep exceeded deadline (${effectiveTimeoutMs}ms)`,
                );
              }
            }
            const rawLine = lines[i];
            if (regex.test(rawLine)) {
              if (matches.length >= effectiveMax) {
                truncated = true;
                break;
              }
              const clipped =
                rawLine.length > MAX_GREP_LINE_CHARS
                  ? `${rawLine.slice(0, MAX_GREP_LINE_CHARS)}...`
                  : rawLine;
              matches.push({
                path: f.relPath,
                line: i + 1,
                text: String(redactSecrets(clipped)),
              });
            }
          }
          if (truncated) break;
        }
      } finally {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        if (workerSession) {
          await workerSession.close();
        }
      }

      return { matches, truncated };
    },

    async edit(args = {}, callOpts) {
      const decision = authorize("edit", args, callOpts);
      const resolvedPath = decision.resolvedPath;
      const realRoot = decision.realRoot || canonicalizeWorkspaceRoot(workspaceRoot);
      const relPath = path.relative(realRoot, resolvedPath).split(path.sep).join("/") || ".";

      if (typeof args.content === "string") {
        let existed = false;
        try {
          const st = fs.statSync(resolvedPath);
          if (!st.isFile()) {
            throw new WorkspaceSdkError("ERR_NOT_A_FILE", `Target is not a regular file: ${args.path}`);
          }
          existed = true;
        } catch (err) {
          if (err instanceof WorkspaceSdkError) throw err;
          if (err?.code !== "ENOENT") {
            throw new WorkspaceSdkError("ERR_EDIT_FAILED", err?.message || String(err));
          }
        }

        if (!existed && !args.create) {
          throw new WorkspaceSdkError(
            "ERR_NOT_FOUND",
            `File does not exist and create is false: ${args.path}`,
          );
        }

        if (existed) {
          const current = fs.readFileSync(resolvedPath, "utf8");
          if (current === args.content) {
            return { path: relPath, changed: false, bytesWritten: 0 };
          }
        } else {
          fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
          // Re-verify parent directory remains inside realRoot after creation
          resolveJailedPath(realRoot, path.dirname(resolvedPath), { allowNonExistent: false });
        }

        atomicWriteFileSync(resolvedPath, args.content);
        return {
          path: relPath,
          changed: true,
          bytesWritten: Buffer.byteLength(args.content, "utf8"),
        };
      }

      if (typeof args.target === "string" && typeof args.replacement === "string") {
        let st;
        try {
          st = fs.statSync(resolvedPath);
        } catch (err) {
          if (err?.code === "ENOENT") {
            throw new WorkspaceSdkError("ERR_NOT_FOUND", `File not found: ${args.path}`);
          }
          throw new WorkspaceSdkError("ERR_EDIT_FAILED", err?.message || String(err));
        }
        if (!st.isFile()) {
          throw new WorkspaceSdkError("ERR_NOT_A_FILE", `Target is not a regular file: ${args.path}`);
        }

        const existing = fs.readFileSync(resolvedPath, "utf8");
        const idx = existing.indexOf(args.target);
        if (idx === -1) {
          throw new WorkspaceSdkError(
            "ERR_TARGET_NOT_FOUND",
            `Target text not found in ${args.path}`,
          );
        }
        if (args.target === args.replacement) {
          return { path: relPath, changed: false, bytesWritten: 0 };
        }

        const nextContent =
          existing.slice(0, idx) + args.replacement + existing.slice(idx + args.target.length);
        atomicWriteFileSync(resolvedPath, nextContent);
        return {
          path: relPath,
          changed: true,
          bytesWritten: Buffer.byteLength(nextContent, "utf8"),
        };
      }

      throw new WorkspaceSdkError(
        "ERR_INVALID_EDIT_ARGS",
        "workspace.edit requires either { content } or { target, replacement }",
      );
    },

    async exec(args = {}, callOpts) {
      const decision = authorize("exec", args, callOpts);
      const cwdResolved = decision.resolvedPath;
      const requestedTimeout = clampBudget(
        args.timeoutMs,
        DEFAULT_EXEC_TIMEOUT_MS,
        50,
        MAX_EXEC_TIMEOUT_MS,
      );
      const effectiveTimeout =
        typeof callOpts?.remainingTimeoutMs === "number"
          ? Math.min(requestedTimeout, Math.max(20, callOpts.remainingTimeoutMs))
          : requestedTimeout;

      if (callOpts?.signal?.aborted) {
        return {
          exitCode: -1,
          stdout: "",
          stderr: "",
          timedOut: true,
        };
      }

      return new Promise((resolve) => {
        execFile(
          args.command,
          args.args ?? [],
          {
            cwd: cwdResolved,
            timeout: effectiveTimeout,
            maxBuffer: MAX_EXEC_BUFFER_BYTES,
            shell: false,
            env: buildSanitizedExecEnv(),
            ...(callOpts?.signal ? { signal: callOpts.signal } : {}),
          },
          (err, stdout, stderr) => {
            const rawOut = typeof stdout === "string" ? stdout : String(stdout || "");
            const rawErr = typeof stderr === "string" ? stderr : String(stderr || "");

            let exitCode = 0;
            let timedOut = false;
            let extraErr = "";

            if (err) {
              if (
                err.killed ||
                err.signal === "SIGTERM" ||
                err.name === "AbortError" ||
                err.code === "ABORT_ERR"
              ) {
                timedOut = true;
                exitCode = typeof err.code === "number" ? err.code : -1;
              } else if (typeof err.code === "number") {
                exitCode = err.code;
              } else {
                exitCode = 127;
                extraErr = err.message ? `${err.message}\n` : "";
              }
            }

            const scrubbedOut = truncateUtf8(
              String(redactSecrets(rawOut)),
              MAX_EXEC_OUTPUT_BYTES,
            );
            const scrubbedErr = truncateUtf8(
              String(redactSecrets(extraErr + rawErr)),
              MAX_EXEC_OUTPUT_BYTES,
            );

            resolve({
              exitCode,
              stdout: scrubbedOut,
              stderr: scrubbedErr,
              timedOut,
            });
          },
        );
      });
    },
  };
}
