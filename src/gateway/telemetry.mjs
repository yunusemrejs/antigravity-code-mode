/**
 * Telemetry & Audit Ring Buffer for Code Mode executions:
 * tracks per-run call DAGs, policy allow/deny decisions, raw vs returned bytes,
 * and estimated token savings surfaced to `cm_inspect` and `cm_inspector_snapshot`.
 */

import { redactSecrets } from "../shared/redact.mjs";

const DEFAULT_MAX_RUNS = 100;

export class TelemetryStore {
  /**
   * @param {{ maxRuns?: number }} [options]
   */
  constructor(options = {}) {
    this.maxRuns =
      typeof options.maxRuns === "number" && options.maxRuns >= 1
        ? Math.floor(options.maxRuns)
        : DEFAULT_MAX_RUNS;

    this._runs = [];
    this._runsById = new Map();

    this.discoveryMs = 0;
    this.indexedTools = 0;
    this.indexedMcpTools = 0;
    this.totalRawSchemaBytes = 0;
    this.lastSearchDtsBytes = 0;
    this.searchCount = 0;

    this.totalRuns = 0;
    this.successfulRuns = 0;
    this.failedRuns = 0;
    this.totalToolCalls = 0;
    this.totalRawIntermediateBytes = 0;
    this.totalReturnedBytes = 0;
    this.totalEstimatedTokensSaved = 0;
  }

  setIndexStats({ discoveryMs = 0, indexedTools = 0, indexedMcpTools = 0, totalRawSchemaBytes = 0 }) {
    this.discoveryMs = discoveryMs;
    this.indexedTools = indexedTools;
    this.indexedMcpTools = indexedMcpTools;
    this.totalRawSchemaBytes = totalRawSchemaBytes;
  }

  recordSearch({ dtsBytes = 0 }) {
    this.searchCount += 1;
    this.lastSearchDtsBytes = Math.max(0, Number(dtsBytes) || 0);
  }

  /**
   * Record a completed `cm_execute` run into the ring buffer.
   * @param {{
   *   runId: string,
   *   mode: string,
   *   ok: boolean,
   *   spilled: boolean,
   *   handleId?: string,
   *   durationMs: number,
   *   memoryUsedBytes?: number,
   *   toolCalls?: Array<{ ns: string, server?: string, tool: string, ok: boolean, durationMs: number, decision: string, reason?: string }>,
   *   rawIntermediateBytes?: number,
   *   returnedBytes?: number,
   *   error?: unknown,
   * }} entry
   */
  recordRun(entry) {
    const toolCalls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
    const rawIntermediateBytes = Math.max(0, Number(entry.rawIntermediateBytes) || 0);
    const returnedBytes = Math.max(0, Number(entry.returnedBytes) || 0);

    // Estimate tokens saved (~4 bytes per token):
    // 1. Intermediate data filtered/spilled off-context (rawIntermediateBytes - returnedBytes)
    // 2. Raw MCP schemas kept out of prompt context when using Code Mode
    const intermediateBytesSaved = Math.max(0, rawIntermediateBytes - returnedBytes);
    const schemaBytesSaved =
      this.totalRawSchemaBytes > 0
        ? Math.max(0, this.totalRawSchemaBytes - Math.min(this.totalRawSchemaBytes, this.lastSearchDtsBytes))
        : 0;
    const usedMcpOrTools = toolCalls.length > 0;
    const effectiveSchemaSavings = usedMcpOrTools ? schemaBytesSaved : 0;
    const totalBytesSaved = intermediateBytesSaved + effectiveSchemaSavings;
    const estimatedTokensSaved = Math.max(0, Math.round(totalBytesSaved / 4));

    const callDag = toolCalls.map((tc, idx) => ({
      index: idx,
      id: `${entry.runId}:${idx}`,
      ns: tc.ns,
      ...(tc.server ? { server: tc.server } : {}),
      tool: tc.tool,
      target: tc.server ? `${tc.ns}.${tc.server}.${tc.tool}` : `${tc.ns}.${tc.tool}`,
      ok: Boolean(tc.ok),
      decision: tc.decision || "allow",
      ...(tc.reason ? { reason: String(redactSecrets(tc.reason)) } : {}),
      durationMs: Math.max(0, Number(tc.durationMs) || 0),
    }));

    const policyLogs = callDag.map((node) => ({
      ts: Date.now(),
      runId: entry.runId,
      mode: entry.mode || "readonly",
      namespace: node.ns,
      ...(node.server ? { server: node.server } : {}),
      tool: node.tool,
      decision: node.decision,
      ...(node.reason ? { reason: node.reason } : {}),
    }));

    const record = {
      runId: entry.runId,
      ts: Date.now(),
      mode: entry.mode || "readonly",
      ok: Boolean(entry.ok),
      spilled: Boolean(entry.spilled),
      ...(entry.handleId ? { handleId: entry.handleId } : {}),
      durationMs: Math.max(0, Number(entry.durationMs) || 0),
      memoryUsedBytes: Math.max(0, Number(entry.memoryUsedBytes) || 0),
      toolCallCount: callDag.length,
      rawIntermediateBytes,
      returnedBytes,
      schemaBytesSaved: effectiveSchemaSavings,
      estimatedTokensSaved,
      callDag,
      policyLogs,
      ...(entry.error ? { error: redactSecrets(entry.error) } : {}),
    };

    this.totalRuns += 1;
    if (record.ok) this.successfulRuns += 1;
    else this.failedRuns += 1;
    this.totalToolCalls += record.toolCallCount;
    this.totalRawIntermediateBytes += rawIntermediateBytes;
    this.totalReturnedBytes += returnedBytes;
    this.totalEstimatedTokensSaved += estimatedTokensSaved;

    this._runs.push(record);
    this._runsById.set(record.runId, record);

    while (this._runs.length > this.maxRuns) {
      const evicted = this._runs.shift();
      if (evicted) {
        this._runsById.delete(evicted.runId);
      }
    }

    return record;
  }

  getRun(runId) {
    if (typeof runId !== "string") return null;
    return this._runsById.get(runId) || null;
  }

  getRecentRuns(limit = 50) {
    const n = Math.max(1, Math.min(this.maxRuns, Math.floor(limit)));
    return this._runs.slice(-n).reverse();
  }

  /**
   * Build the full live snapshot returned by `cm_inspector_snapshot`.
   * @param {{
   *   policyBroker?: { getAuditLog?: (limit?: number) => unknown[] },
   *   clientPool?: { getStatus?: () => unknown[] },
   *   spillStore?: { stats?: () => unknown, list?: () => unknown[] },
   *   kvStore?: { stats?: () => unknown, list?: () => string[] },
   * }} [deps]
   */
  getSnapshot(deps = {}) {
    const brokerAudit =
      typeof deps.policyBroker?.getAuditLog === "function"
        ? deps.policyBroker.getAuditLog(200)
        : [];
    const recentRuns = this.getRecentRuns(50);

    // Fallback to run-recorded policy logs if broker audit is empty
    const policyLogs =
      brokerAudit.length > 0
        ? brokerAudit
        : recentRuns.flatMap((r) => r.policyLogs).slice(0, 200);

    return {
      ts: Date.now(),
      summary: {
        totalRuns: this.totalRuns,
        successfulRuns: this.successfulRuns,
        failedRuns: this.failedRuns,
        totalToolCalls: this.totalToolCalls,
        totalEstimatedTokensSaved: this.totalEstimatedTokensSaved,
        totalRawIntermediateBytes: this.totalRawIntermediateBytes,
        totalReturnedBytes: this.totalReturnedBytes,
        indexedTools: this.indexedTools,
        indexedMcpTools: this.indexedMcpTools,
        totalRawSchemaBytes: this.totalRawSchemaBytes,
        discoveryMs: this.discoveryMs,
        searchCount: this.searchCount,
      },
      runs: recentRuns,
      policyLogs,
      servers: typeof deps.clientPool?.getStatus === "function" ? deps.clientPool.getStatus() : [],
      spill: {
        stats: typeof deps.spillStore?.stats === "function" ? deps.spillStore.stats() : null,
        entries: typeof deps.spillStore?.list === "function" ? deps.spillStore.list() : [],
      },
      kv: {
        stats: typeof deps.kvStore?.stats === "function" ? deps.kvStore.stats() : null,
        keys: typeof deps.kvStore?.list === "function" ? deps.kvStore.list() : [],
      },
    };
  }
}
