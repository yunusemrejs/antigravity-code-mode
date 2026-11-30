/**
 * Zero-dependency BM25 + fuzzy search index over MCP tools, `workspace.*`, and `kv.*`.
 */

import { compileNamespaceDts, compileToolSignature } from "./dts-compiler.mjs";

const DEFAULT_K1 = 1.5;
const DEFAULT_B = 0.75;

/**
 * Split identifiers (camelCase, snake_case, kebab-case, punctuation) into clean lowercase tokens.
 * Never compiles user input as a RegExp.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const matches = expanded.toLowerCase().match(/[a-z0-9]+/g);
  return matches || [];
}

/**
 * Compute Levenshtein edit distance between two strings (bounded for speed).
 * @param {string} a
 * @param {string} b
 * @param {number} [maxDist]
 * @returns {number}
 */
export function levenshteinDistance(a, b, maxDist = 4) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;

  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb];
}

function collectSchemaTokens(schema, out, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 4) return;
  if (typeof schema.description === "string") {
    for (const tok of tokenize(schema.description)) out.push(tok);
  }
  if (schema.properties && typeof schema.properties === "object") {
    for (const [k, v] of Object.entries(schema.properties)) {
      for (const tok of tokenize(k)) out.push(tok);
      collectSchemaTokens(v, out, depth + 1);
    }
  }
  if (schema.items && typeof schema.items === "object") {
    collectSchemaTokens(schema.items, out, depth + 1);
  }
}

function buildDocRecord(entry) {
  const kind = entry.kind || (entry.server === "workspace" ? "workspace" : entry.server === "kv" ? "kv" : "mcp");
  const id = entry.id || (kind === "mcp" ? `mcp.${entry.server}.${entry.tool}` : `${entry.server}.${entry.tool}`);

  const toolTokens = tokenize(entry.tool);
  const serverTokens = tokenize(entry.server);
  const descTokens = tokenize(entry.description || "");
  const schemaTokens = [];
  collectSchemaTokens(entry.inputSchema, schemaTokens);

  // Weighted term frequencies for BM25
  const tf = new Map();
  const addWeighted = (tokens, weight) => {
    for (const t of tokens) {
      tf.set(t, (tf.get(t) || 0) + weight);
    }
  };
  addWeighted(toolTokens, 3.0);
  addWeighted(serverTokens, 2.0);
  addWeighted(descTokens, 1.5);
  addWeighted(schemaTokens, 1.0);

  let length = 0;
  for (const w of tf.values()) length += w;

  const uniqueNameTokens = Array.from(new Set([...toolTokens, ...serverTokens]));
  const normalizedFullTool = String(entry.tool || "").toLowerCase();
  const normalizedFullId = `${String(entry.server || "").toLowerCase()}_${normalizedFullTool}`;

  return {
    id,
    kind,
    server: entry.server,
    tool: entry.tool,
    description: entry.description || "",
    inputSchema: entry.inputSchema || {},
    signature: entry.signature,
    annotations: entry.annotations || {},
    rawSchemaBytes: entry.rawSchemaBytes || 0,
    tf,
    length: Math.max(1, length),
    uniqueNameTokens,
    allUniqueTokens: Array.from(tf.keys()),
    normalizedFullTool,
    normalizedFullId,
    dtsSignature: compileToolSignature(entry),
  };
}

function fuzzyTokenSimilarity(qTok, targetTok) {
  if (qTok === targetTok) return 1.0;
  if (qTok.length >= 3 && targetTok.startsWith(qTok)) {
    return 0.85 * (qTok.length / targetTok.length) + 0.1;
  }
  const maxLen = Math.max(qTok.length, targetTok.length);
  if (qTok.length < 3 || targetTok.length < 3) return 0;
  const maxAllowedDist = maxLen <= 6 ? 1 : maxLen <= 10 ? 2 : 3;
  const dist = levenshteinDistance(qTok, targetTok, maxAllowedDist);
  if (dist > maxAllowedDist) return 0;
  const sim = 1 - dist / maxLen;
  return sim >= 0.72 ? sim : 0;
}

export class Bm25ToolIndex {
  /**
   * @param {Array<object>} [initialTools]
   */
  constructor(initialTools = []) {
    this._docs = new Map();
    this._df = new Map();
    this._avgDocLen = 1;
    if (Array.isArray(initialTools) && initialTools.length > 0) {
      this.upsertTools(initialTools);
    }
  }

  get size() {
    return this._docs.size;
  }

  /**
   * Add or replace tools and recompute corpus document frequencies.
   * @param {Array<object>} tools
   */
  upsertTools(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return;
    for (const entry of tools) {
      if (!entry || !entry.server || !entry.tool) continue;
      const doc = buildDocRecord(entry);
      this._docs.set(doc.id, doc);
    }
    this._rebuildStats();
  }

  clear() {
    this._docs.clear();
    this._df.clear();
    this._avgDocLen = 1;
  }

  getAllTools() {
    return Array.from(this._docs.values());
  }

  getTool(server, tool) {
    return (
      this._docs.get(`mcp.${server}.${tool}`) ||
      this._docs.get(`${server}.${tool}`) ||
      null
    );
  }

  _rebuildStats() {
    this._df.clear();
    let totalLen = 0;
    for (const doc of this._docs.values()) {
      totalLen += doc.length;
      for (const term of doc.tf.keys()) {
        this._df.set(term, (this._df.get(term) || 0) + 1);
      }
    }
    this._avgDocLen = this._docs.size > 0 ? Math.max(1, totalLen / this._docs.size) : 1;
  }

  /**
   * Search indexed tools using BM25 + fuzzy edit-distance fallback.
   * @param {{
   *   query?: string,
   *   server?: string,
   *   kind?: "all" | "mcp" | "workspace" | "kv",
   *   limit?: number,
   * }} [params]
   */
  search(params = {}) {
    const query = typeof params.query === "string" ? params.query : "";
    const serverFilter =
      typeof params.server === "string" && params.server.trim().length > 0
        ? params.server.trim()
        : null;
    const kindFilter =
      params.kind === "mcp" || params.kind === "workspace" || params.kind === "kv"
        ? params.kind
        : "all";
    const rawLimit = typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.floor(params.limit) : 10;
    const limit = Math.max(1, Math.min(50, rawLimit));

    const candidates = [];
    for (const doc of this._docs.values()) {
      if (kindFilter !== "all" && doc.kind !== kindFilter) continue;
      if (serverFilter !== null && doc.server !== serverFilter) continue;
      candidates.push(doc);
    }

    const totalIndexed = this._docs.size;
    const trimmed = query.trim();

    // Empty / whitespace query: return bounded slice with clean 0 score (never NaN)
    if (trimmed.length === 0) {
      const sliced = candidates.slice(0, limit);
      const matches = sliced.map((doc) => ({
        id: doc.id,
        server: doc.server,
        tool: doc.tool,
        kind: doc.kind,
        description: doc.description,
        score: 0,
        dts: doc.dtsSignature,
      }));
      return {
        query,
        totalIndexed,
        matches,
        dts: compileNamespaceDts(sliced),
      };
    }

    const queryTokens = tokenize(trimmed);
    const normalizedQuery = trimmed.toLowerCase();

    if (queryTokens.length === 0) {
      return {
        query,
        totalIndexed,
        matches: [],
        dts: "",
      };
    }

    const N = Math.max(1, this._docs.size);
    const scored = [];

    for (const doc of candidates) {
      let score = 0;

      // Exact identifier boost
      if (doc.normalizedFullTool === normalizedQuery || doc.id.toLowerCase() === normalizedQuery) {
        score += 12;
      } else if (doc.normalizedFullTool.includes(normalizedQuery) && normalizedQuery.length >= 3) {
        score += 6;
      } else if (doc.server.toLowerCase() === normalizedQuery) {
        score += 5;
      }

      // BM25 over exact token hits + fuzzy fallback for typos
      for (const qTok of queryTokens) {
        const tfVal = doc.tf.get(qTok) || 0;
        if (tfVal > 0) {
          const dfVal = this._df.get(qTok) || 1;
          const idf = Math.log(1 + (N - dfVal + 0.5) / (dfVal + 0.5));
          const numer = tfVal * (DEFAULT_K1 + 1);
          const denom = tfVal + DEFAULT_K1 * (1 - DEFAULT_B + DEFAULT_B * (doc.length / this._avgDocLen));
          score += idf * (numer / denom);
          continue;
        }

        // Fuzzy token match against tool/server name tokens first, then all doc tokens
        let bestSim = 0;
        let isNameHit = false;
        for (const nameTok of doc.uniqueNameTokens) {
          const sim = fuzzyTokenSimilarity(qTok, nameTok);
          if (sim > bestSim) {
            bestSim = sim;
            isNameHit = true;
          }
        }
        if (bestSim < 0.75) {
          for (const anyTok of doc.allUniqueTokens) {
            const sim = fuzzyTokenSimilarity(qTok, anyTok);
            if (sim > bestSim) {
              bestSim = sim;
              isNameHit = false;
            }
          }
        }
        if (bestSim >= 0.65) {
          score += bestSim * (isNameHit ? 2.5 : 1.0);
        }
      }

      // Full-name edit distance fuzzy bonus (handles typos like "serch_cde" -> "search_code")
      if (score === 0 && normalizedQuery.length >= 4 && doc.normalizedFullTool.length >= 4) {
        const maxLen = Math.max(normalizedQuery.length, doc.normalizedFullTool.length);
        const maxDist = Math.min(3, Math.floor(maxLen * 0.35));
        const dist = levenshteinDistance(normalizedQuery, doc.normalizedFullTool, maxDist);
        if (dist <= maxDist) {
          score += (1 - dist / maxLen) * 3.0;
        }
      }

      if (Number.isFinite(score) && score > 0) {
        scored.push({ doc, score: Math.round(score * 1000) / 1000 });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.doc.id.localeCompare(b.doc.id);
    });

    const top = scored.slice(0, limit);
    const matches = top.map(({ doc, score }) => ({
      id: doc.id,
      server: doc.server,
      tool: doc.tool,
      kind: doc.kind,
      description: doc.description,
      score,
      dts: doc.dtsSignature,
    }));

    return {
      query,
      totalIndexed,
      matches,
      dts: compileNamespaceDts(top.map((item) => item.doc)),
    };
  }
}
