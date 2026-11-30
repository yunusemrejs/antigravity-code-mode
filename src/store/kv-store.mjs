import {
  DEFAULT_KV_TTL_MS,
  MAX_KV_ENTRIES,
  MAX_KV_TOTAL_BYTES,
  MAX_KV_VALUE_BYTES,
} from "../shared/constants.mjs";

export class KvStore {
  /**
   * @param {{ ttlMs?: number, maxEntries?: number, maxValueBytes?: number, maxTotalBytes?: number }} [options]
   */
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_KV_TTL_MS;
    this.maxEntries = options.maxEntries ?? MAX_KV_ENTRIES;
    this.maxValueBytes = options.maxValueBytes ?? MAX_KV_VALUE_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_KV_TOTAL_BYTES;
    this.entries = new Map();
    this.totalBytes = 0;
  }

  _validateKey(key) {
    if (typeof key !== "string" || key.length === 0 || key.length > 256) {
      const err = new Error("KV key must be a string between 1 and 256 characters");
      err.code = "ERR_INVALID_KV_KEY";
      throw err;
    }
  }

  _pruneExpired(now = Date.now()) {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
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
        this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
      }
    }
  }

  /**
   * Store a JSON-serializable value under key with optional TTL (in seconds).
   * @param {string} key
   * @param {unknown} value
   * @param {number} [ttlSec]
   * @returns {{ ok: true }}
   */
  set(key, value, ttlSec) {
    this._validateKey(key);
    if (typeof value === "function" || typeof value === "symbol" || value === undefined) {
      const err = new TypeError("KV value must be JSON-serializable");
      err.code = "ERR_INVALID_KV_VALUE";
      throw err;
    }
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch (e) {
      const err = new TypeError(`KV value is not JSON-serializable: ${e?.message || String(e)}`);
      err.code = "ERR_INVALID_KV_VALUE";
      throw err;
    }
    if (serialized === undefined) {
      const err = new TypeError("KV value must be JSON-serializable");
      err.code = "ERR_INVALID_KV_VALUE";
      throw err;
    }

    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > this.maxValueBytes) {
      const err = new Error(
        `KV value (${bytes} B) exceeds maxValueBytes (${this.maxValueBytes} B)`,
      );
      err.code = "ERR_KV_VALUE_TOO_LARGE";
      throw err;
    }

    const now = Date.now();
    this._pruneExpired(now);

    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    }

    this._evictFor(bytes);

    const ttlMs =
      typeof ttlSec === "number" && Number.isFinite(ttlSec) && ttlSec > 0
        ? ttlSec * 1000
        : this.ttlMs;

    this.entries.set(key, {
      serialized,
      bytes,
      expiresAt: now + ttlMs,
    });
    this.totalBytes += bytes;
    return { ok: true };
  }

  /**
   * Retrieve a stored value or null if missing/expired.
   * @param {string} key
   * @returns {unknown}
   */
  get(key) {
    this._validateKey(key);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      return null;
    }
    return JSON.parse(entry.serialized);
  }

  /**
   * Delete a key from the store.
   * @param {string} key
   * @returns {{ deleted: boolean }}
   */
  del(key) {
    this._validateKey(key);
    this._pruneExpired();
    const entry = this.entries.get(key);
    if (!entry) {
      return { deleted: false };
    }
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    return { deleted: true };
  }

  /**
   * List all unexpired keys.
   * @returns {string[]}
   */
  list() {
    this._pruneExpired();
    return Array.from(this.entries.keys());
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
