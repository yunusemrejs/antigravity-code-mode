import crypto from "node:crypto";
import {
  DEFAULT_INSPECT_LIMIT,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_SPILL_TTL_MS,
  MAX_INSPECT_LIMIT,
  MAX_SPILL_ENTRIES,
  MAX_SPILL_TOTAL_BYTES,
  SPILL_HANDLE_PREFIX,
  clampBudget,
} from "../shared/constants.mjs";
import { redactSecrets } from "../shared/redact.mjs";

const FORBIDDEN_JQ_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function summarizeShape(value, text, totalBytes) {
  const totalLines = text.length === 0 ? 0 : text.split("\n").length;
  if (Array.isArray(value)) {
    return {
      kind: "array",
      totalBytes,
      totalLines,
      length: value.length,
    };
  }
  if (value !== null && typeof value === "object") {
    return {
      kind: "object",
      totalBytes,
      totalLines,
      keys: Object.keys(value).slice(0, 20),
    };
  }
  return {
    kind: value === null ? "null" : typeof value,
    totalBytes,
    totalLines,
  };
}

function buildHeadTailSlice(text, maxPreviewChars, handleId) {
  const budget = Math.max(256, maxPreviewChars);
  if (text.length <= budget) {
    return text;
  }
  const marker = `\n... [${text.length} chars total; use cm_inspect({ handleId: "${handleId}" })] ...\n`;
  const remaining = Math.max(128, budget - marker.length);
  const headLen = Math.ceil(remaining * 0.6);
  const tailLen = Math.max(0, remaining - headLen);
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(text.length - tailLen) : ""}`;
}

/**
 * Parse a safe jq-like property/index path without eval or Function.
 * Supports: $, .prop, ["prop"], ['prop'], [index], [start..end], [start:end], [*]
 * @param {string} expr
 */
function parseSafeJqPath(expr) {
  if (typeof expr !== "string") {
    throw new Error("jqPath must be a string");
  }
  let s = expr.trim();
  if (s === "" || s === "$" || s === ".") {
    return [];
  }
  if (s.startsWith("$")) {
    s = s.slice(1);
  }

  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ".") {
      i += 1;
      if (i >= s.length) {
        throw new Error(`Trailing '.' in jqPath: ${expr}`);
      }
      if (s[i] === "[") {
        continue;
      }
      const start = i;
      while (i < s.length && s[i] !== "." && s[i] !== "[") {
        i += 1;
      }
      const prop = s.slice(start, i);
      if (!prop || FORBIDDEN_JQ_KEYS.has(prop)) {
        throw new Error(`Invalid property in jqPath: ${prop}`);
      }
      tokens.push({ type: "prop", key: prop });
      continue;
    }

    if (ch === "[") {
      const closeIdx = s.indexOf("]", i + 1);
      if (closeIdx === -1) {
        throw new Error(`Unclosed '[' in jqPath: ${expr}`);
      }
      const inner = s.slice(i + 1, closeIdx).trim();
      i = closeIdx + 1;

      if (inner === "*") {
        tokens.push({ type: "wildcard" });
      } else if (
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
      ) {
        const key = inner.slice(1, -1);
        if (FORBIDDEN_JQ_KEYS.has(key)) {
          throw new Error(`Forbidden property in jqPath: ${key}`);
        }
        tokens.push({ type: "prop", key });
      } else if (inner.includes("..") || inner.includes(":")) {
        const sep = inner.includes("..") ? ".." : ":";
        const [aRaw, bRaw] = inner.split(sep);
        const start = aRaw.trim() === "" ? 0 : Number(aRaw.trim());
        const end = bRaw.trim() === "" ? undefined : Number(bRaw.trim());
        if (!Number.isInteger(start) || (end !== undefined && !Number.isInteger(end))) {
          throw new Error(`Invalid slice bounds in jqPath: [${inner}]`);
        }
        tokens.push({ type: "slice", start, end });
      } else if (/^-?\d+$/.test(inner)) {
        tokens.push({ type: "index", index: Number(inner) });
      } else {
        throw new Error(`Unsupported bracket selector in jqPath: [${inner}]`);
      }
      continue;
    }

    // Bare leading property without leading dot
    const start = i;
    while (i < s.length && s[i] !== "." && s[i] !== "[") {
      i += 1;
    }
    const prop = s.slice(start, i);
    if (!prop || FORBIDDEN_JQ_KEYS.has(prop)) {
      throw new Error(`Invalid property in jqPath: ${prop}`);
    }
    tokens.push({ type: "prop", key: prop });
  }

  return tokens;
}

function evaluateJqTokens(root, tokens) {
  let current = root;
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (current === null || current === undefined) {
      return undefined;
    }
    if (tok.type === "prop") {
      if (typeof current !== "object" || Array.isArray(current)) {
        return undefined;
      }
      current = Object.hasOwn(current, tok.key) ? current[tok.key] : undefined;
    } else if (tok.type === "index") {
      if (!Array.isArray(current)) {
        return undefined;
      }
      const idx = tok.index < 0 ? current.length + tok.index : tok.index;
      current = current[idx];
    } else if (tok.type === "slice") {
      if (!Array.isArray(current) && typeof current !== "string") {
        return undefined;
      }
      current = current.slice(tok.start, tok.end);
    } else if (tok.type === "wildcard") {
      if (!Array.isArray(current)) {
        return undefined;
      }
      const rest = tokens.slice(t + 1);
      if (rest.length === 0) {
        return current;
      }
      return current.map((item) => evaluateJqTokens(item, rest));
    }
  }
  return current;
}

export class SpillStore {
  /**
   * @param {{ ttlMs?: number, maxEntries?: number, maxTotalBytes?: number }} [options]
   */
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SPILL_TTL_MS;
    this.maxEntries = options.maxEntries ?? MAX_SPILL_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_SPILL_TOTAL_BYTES;
    this.entries = new Map();
    this.totalBytes = 0;
  }

  _pruneExpired(now = Date.now()) {
    for (const [id, rec] of this.entries.entries()) {
      if (rec.expiresAt <= now) {
        this.entries.delete(id);
        this.totalBytes = Math.max(0, this.totalBytes - rec.totalBytes);
      }
    }
  }

  _evictFor(neededBytes) {
    while (
      (this.entries.size >= this.maxEntries ||
        this.totalBytes + neededBytes > this.maxTotalBytes) &&
      this.entries.size > 0
    ) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - oldest.totalBytes);
      }
    }
  }

  /**
   * Store an oversized payload off-context and return a `$ref:<hex>` summary.
   * @param {unknown} payload
   * @param {{ maxOutputBytes?: number, ttlMs?: number, [key: string]: unknown }} [meta]
   */
  put(payload, meta = {}) {
    const now = Date.now();
    this._pruneExpired(now);

    const safePayload = redactSecrets(payload);
    const text =
      typeof safePayload === "string"
        ? safePayload
        : JSON.stringify(safePayload, null, 2) ?? "null";
    const totalBytes = Buffer.byteLength(text, "utf8");

    if (totalBytes > this.maxTotalBytes) {
      const err = new Error(
        `Spill payload (${totalBytes} B) exceeds maxTotalBytes (${this.maxTotalBytes} B)`,
      );
      err.code = "ERR_SPILL_TOO_LARGE";
      throw err;
    }

    this._evictFor(totalBytes);

    const handleId = `${SPILL_HANDLE_PREFIX}${crypto.randomBytes(6).toString("hex")}`;
    const ttl = typeof meta.ttlMs === "number" && meta.ttlMs > 0 ? meta.ttlMs : this.ttlMs;
    const expiresAt = now + ttl;
    const shapeSummary = summarizeShape(safePayload, text, totalBytes);
    const previewBudget = Math.min(
      typeof meta.maxOutputBytes === "number" ? meta.maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES,
      4096,
    );
    const preview = buildHeadTailSlice(text, previewBudget, handleId);

    this.entries.set(handleId, {
      handleId,
      text,
      rawValue: safePayload,
      totalBytes,
      shapeSummary,
      preview,
      createdAt: now,
      expiresAt,
      meta: { ...meta },
    });
    this.totalBytes += totalBytes;

    return {
      handleId,
      totalBytes,
      totalLength: text.length,
      shapeSummary,
      preview,
      expiresAt,
    };
  }

  /**
   * Retrieve a spill record if unexpired.
   * @param {string} handleId
   */
  get(handleId) {
    if (typeof handleId !== "string") return null;
    const rec = this.entries.get(handleId);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) {
      this.entries.delete(handleId);
      this.totalBytes = Math.max(0, this.totalBytes - rec.totalBytes);
      return null;
    }
    return rec;
  }

  /**
   * Paginate or query a stored spill record safely.
   * @param {{ handleId: string, offset?: number, limit?: number, jqPath?: string }} args
   */
  inspect({ handleId, offset = 0, limit = DEFAULT_INSPECT_LIMIT, jqPath }) {
    const rec = this.get(handleId);
    if (!rec) {
      const err = new Error(`Spill handle not found or expired: ${String(handleId)}`);
      err.code = "ERR_SPILL_NOT_FOUND";
      throw err;
    }

    const safeOffset =
      typeof offset === "number" && Number.isFinite(offset) && offset >= 0
        ? Math.floor(offset)
        : 0;
    const safeLimit = clampBudget(limit, DEFAULT_INSPECT_LIMIT, 1, MAX_INSPECT_LIMIT);

    let targetText = rec.text;
    if (typeof jqPath === "string" && jqPath.trim().length > 0) {
      const tokens = parseSafeJqPath(jqPath);
      let root = rec.rawValue;
      if (typeof root === "string") {
        try {
          root = JSON.parse(root);
        } catch {
          const err = new Error("Cannot apply jqPath to non-JSON string spill payload");
          err.code = "ERR_INVALID_JQ_PATH";
          throw err;
        }
      }
      const extracted = evaluateJqTokens(root, tokens);
      targetText =
        typeof extracted === "string"
          ? extracted
          : JSON.stringify(extracted, null, 2) ?? "undefined";
    }

    const slice = targetText.slice(safeOffset, safeOffset + safeLimit);
    return {
      handleId: rec.handleId,
      offset: safeOffset,
      limit: safeLimit,
      totalLength: targetText.length,
      slice,
      truncated: safeOffset + safeLimit < targetText.length,
      shapeSummary: rec.shapeSummary,
      expiresAt: rec.expiresAt,
    };
  }

  list() {
    this._pruneExpired();
    return Array.from(this.entries.values()).map((rec) => ({
      handleId: rec.handleId,
      totalBytes: rec.totalBytes,
      shapeSummary: rec.shapeSummary,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
    }));
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats() {
    this._pruneExpired();
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxTotalBytes: this.maxTotalBytes,
    };
  }
}
