import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const STANDALONE_PREVIEW_SNAPSHOT = {
  summary: {
    estimatedTokensSaved: 18420,
    rawTokens: 20150,
    returnedTokens: 1730,
    reductionPct: 91.4,
    roundTripsCollapsed: 14,
    totalRuns: 3,
    totalToolCalls: 17,
    avgLatencyMs: 2.4,
    indexedTools: 58,
    serverCount: 3,
    spillCount: 1,
    kvCount: 2,
    policyDenyCount: 1,
  },
  runs: [
    {
      runId: "run_preview_01",
      ok: true,
      mode: "readonly",
      durationMs: 3.1,
      spilled: false,
      estimatedTokensSaved: 9850,
      toolCalls: [
        { ns: "workspace", tool: "glob", ok: true, durationMs: 0.9, decision: "allow" },
        { ns: "workspace", tool: "grep", ok: true, durationMs: 1.4, decision: "allow" },
        { ns: "workspace", tool: "read", ok: true, durationMs: 0.5, decision: "allow" },
      ],
    },
    {
      runId: "run_preview_02",
      ok: true,
      mode: "readonly",
      durationMs: 4.8,
      spilled: true,
      handleId: "$ref:preview8f2a",
      estimatedTokensSaved: 8570,
      toolCalls: [
        { ns: "mcp", server: "catalog_api", tool: "list_items", ok: true, durationMs: 3.9, decision: "allow" },
        { ns: "kv", tool: "set", ok: true, durationMs: 0.3, decision: "allow" },
      ],
    },
    {
      runId: "run_preview_03",
      ok: false,
      mode: "readonly",
      durationMs: 0.8,
      spilled: false,
      estimatedTokensSaved: 0,
      toolCalls: [
        { ns: "workspace", tool: "read", ok: false, durationMs: 0.2, decision: "deny", reason: "Sensitive path denied (.env)" },
      ],
    },
  ],
  policyLogs: [
    { ts: Date.now() - 18000, namespace: "workspace", tool: "glob", mode: "readonly", decision: "allow", reason: "Within workspace jail" },
    { ts: Date.now() - 14000, namespace: "mcp", server: "catalog_api", tool: "list_items", mode: "readonly", decision: "allow", reason: "Allowed MCP call" },
    { ts: Date.now() - 5000, namespace: "workspace", tool: "read", mode: "readonly", decision: "deny", reason: "Sensitive path denied: .env" },
  ],
};

const STANDALONE_PREVIEW_SEARCH = {
  query: "workspace",
  totalIndexed: 58,
  matches: [
    { id: "workspace.glob", server: "workspace", tool: "glob", score: 4.82 },
    { id: "workspace.grep", server: "workspace", tool: "grep", score: 4.45 },
    { id: "workspace.read", server: "workspace", tool: "read", score: 4.10 },
    { id: "kv.get", server: "kv", tool: "get", score: 2.30 },
  ],
  dts: [
    "declare namespace workspace {",
    "  function glob(args: { pattern: string; cwd?: string; maxResults?: number }): Promise<{ matches: string[]; truncated: boolean }>;",
    "  function grep(args: { pattern: string; path?: string; glob?: string; maxResults?: number }): Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }>;",
    "  function read(args: { path: string; startLine?: number; endLine?: number }): Promise<{ path: string; content: string; totalLines: number; truncated: boolean }>;",
    "}",
  ].join("\n"),
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  return Math.round(num).toLocaleString("en-US");
}

function fmtMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num)) return "0 ms";
  return num < 10 ? `${num.toFixed(1)} ms` : `${Math.round(num)} ms`;
}

function fmtTime(ts) {
  if (!ts) return "--:--:--";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toTimeString().slice(0, 8);
}

function unwrapToolResult(res) {
  if (!res || typeof res !== "object") return null;
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent;
  }
  if (Array.isArray(res.content)) {
    const textPart = res.content.find((c) => c && c.type === "text" && typeof c.text === "string");
    if (textPart) {
      try {
        return JSON.parse(textPart.text);
      } catch {
        return { text: textPart.text };
      }
    }
  }
  return res;
}

function normalizeSnapshot(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const runs = Array.isArray(src.runs)
    ? src.runs
    : Array.isArray(src.recentRuns)
      ? src.recentRuns
      : Array.isArray(src.executions)
        ? src.executions
        : [];

  let policyLogs = Array.isArray(src.policyLogs)
    ? src.policyLogs
    : Array.isArray(src.policyEvents)
      ? src.policyEvents
      : Array.isArray(src.auditLog)
        ? src.auditLog
        : Array.isArray(src.policy?.logs)
          ? src.policy.logs
          : [];

  if (policyLogs.length === 0 && runs.length > 0) {
    policyLogs = [];
    for (const run of runs) {
      const calls = Array.isArray(run.callDag)
        ? run.callDag
        : Array.isArray(run.toolCalls)
          ? run.toolCalls
          : Array.isArray(run.calls)
            ? run.calls
            : [];
      for (const c of calls) {
        policyLogs.push({
          ts: c.ts || run.ts || run.startedAt || Date.now(),
          namespace: c.ns || c.namespace || (c.server ? "mcp" : "workspace"),
          server: c.server,
          tool: c.tool || "call",
          mode: run.mode || "readonly",
          decision: c.decision || (c.ok === false ? "deny" : "allow"),
          reason: c.reason || (c.ok === false ? "Denied or failed" : "Allowed"),
        });
      }
    }
  }

  const s = src.summary || src.tokenSavings || src.totals || src.telemetry || src;
  const totalToolCalls =
    Number(s.totalToolCalls ?? s.toolCallCount) ||
    runs.reduce(
      (acc, r) =>
        acc +
        (Array.isArray(r.callDag || r.toolCalls || r.calls)
          ? (r.callDag || r.toolCalls || r.calls).length
          : Number(r.toolCallCount || 0)),
      0,
    );
  const totalRuns = Number(s.totalRuns ?? s.runCount) || runs.length;
  const estimatedTokensSaved =
    Number(s.totalEstimatedTokensSaved ?? s.estimatedTokensSaved ?? s.tokensSaved ?? s.savedTokens) ||
    runs.reduce((acc, r) => acc + Number(r.estimatedTokensSaved || 0), 0);
  const returnedTokens =
    Number(s.returnedTokens ?? s.outputTokens) ||
    Math.round(Number(s.totalReturnedBytes || 0) / 4);
  const rawTokens =
    Number(s.rawTokens ?? s.baselineTokens) ||
    Math.max(estimatedTokensSaved + returnedTokens, Math.round(Number(s.totalRawIntermediateBytes || 0) / 4));
  const reductionPct =
    Number.isFinite(Number(s.reductionPct ?? s.savingsPct))
      ? Number(s.reductionPct ?? s.savingsPct)
      : rawTokens > 0
        ? (estimatedTokensSaved / rawTokens) * 100
        : 0;
  const roundTripsCollapsed =
    Number(s.roundTripsCollapsed) || Math.max(0, totalToolCalls - totalRuns);
  const avgLatencyMs =
    Number(s.avgLatencyMs ?? s.warmLatencyMs) ||
    (runs.length > 0
      ? runs.reduce((acc, r) => acc + Number(r.durationMs || 0), 0) / runs.length
      : 0);
  const indexedTools = Number(s.indexedTools ?? s.totalIndexed ?? src.index?.totalTools ?? 0);
  const serverCount =
    Number(s.serverCount ?? src.index?.serverCount) ||
    (Array.isArray(src.servers) ? src.servers.length : 0);
  const spillCount =
    Number(s.spillCount ?? src.stores?.spillCount ?? src.spillCount) ||
    (Array.isArray(src.spill?.entries) ? src.spill.entries.length : 0);
  const kvCount =
    Number(s.kvCount ?? src.stores?.kvCount ?? src.kvCount) ||
    (Array.isArray(src.kv?.keys) ? src.kv.keys.length : 0);
  const policyDenyCount =
    Number(s.policyDenyCount ?? s.deniedCount) ||
    policyLogs.filter((p) => String(p.decision || "").toLowerCase() === "deny").length;

  return {
    summary: {
      estimatedTokensSaved,
      rawTokens,
      returnedTokens,
      reductionPct: Math.max(0, Math.min(100, reductionPct)),
      roundTripsCollapsed,
      totalRuns,
      totalToolCalls,
      avgLatencyMs,
      indexedTools,
      serverCount,
      spillCount,
      kvCount,
      policyDenyCount,
    },
    runs,
    policyLogs,
  };
}

const state = {
  connected: false,
  standalone: false,
  snapshot: normalizeSnapshot(STANDALONE_PREVIEW_SNAPSHOT),
  policyFilter: "all",
  activeTab: "dag",
};

const app = new App({ name: "antigravity-code-mode-inspector", version: "1.0.0" }, {});

function $(id) {
  return document.getElementById(id);
}

function setBanner(msg) {
  const el = $("status-banner");
  if (!el) return;
  if (!msg) {
    el.classList.remove("visible");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.add("visible");
}

function setConnectionStatus(connected, label) {
  state.connected = connected;
  state.standalone = !connected;
  const pill = $("conn-pill");
  const text = $("conn-text");
  if (pill) {
    pill.classList.toggle("live", connected);
    pill.classList.toggle("preview", !connected);
  }
  if (text) text.textContent = label;
}

function applyTheme(theme) {
  const normalized = String(theme || "").toLowerCase() === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", normalized);
  try {
    applyDocumentTheme(normalized);
  } catch {
    // ignore outside MCP host
  }
}

function renderKpis(summary) {
  $("kpi-saved").textContent = fmtNum(summary.estimatedTokensSaved);
  $("kpi-pct").textContent = `${summary.reductionPct.toFixed(1)}%`;
  $("kpi-meter").style.width = `${Math.min(100, Math.max(0, summary.reductionPct))}%`;
  $("kpi-raw-vs-ret").textContent = `${fmtNum(summary.returnedTokens)} returned vs ${fmtNum(summary.rawTokens)} raw`;
  $("kpi-roundtrips").textContent = fmtNum(summary.roundTripsCollapsed);
  $("kpi-runs-count").textContent = `${fmtNum(summary.totalRuns)} runs`;
  $("kpi-calls-sub").textContent = `${fmtNum(summary.totalToolCalls)} tool calls executed`;
  $("kpi-latency").textContent = fmtMs(summary.avgLatencyMs);
  $("kpi-store-sub").textContent = `${fmtNum(summary.spillCount)} $ref spills · ${fmtNum(summary.kvCount)} kv keys`;
  $("kpi-indexed").textContent = fmtNum(summary.indexedTools);
  $("kpi-policy-denies").textContent = `${fmtNum(summary.policyDenyCount)} denies`;
  $("kpi-servers-sub").textContent = `${fmtNum(summary.serverCount)} upstream MCP servers`;
}

function renderRuns(runs) {
  const container = $("dag-container");
  if (!container) return;
  if (!Array.isArray(runs) || runs.length === 0) {
    container.innerHTML = `<div class="empty-state">No sandbox runs recorded yet. Invoke <code>cm_execute</code> to populate live Call DAGs.</div>`;
    return;
  }

  const html = runs
    .slice(0, 20)
    .map((run) => {
      const calls = Array.isArray(run.callDag)
        ? run.callDag
        : Array.isArray(run.toolCalls)
          ? run.toolCalls
          : Array.isArray(run.calls)
            ? run.calls
            : [];
      const maxDur = Math.max(1, ...calls.map((c) => Number(c.durationMs || 0)));
      const statusTag = run.ok !== false ? `<span class="tag ok">OK</span>` : `<span class="tag err">ERR</span>`;
      const modeTag = `<span class="tag ${run.mode === "readwrite" ? "warn" : ""}">${escapeHtml(run.mode || "readonly")}</span>`;
      const spillTag = run.spilled
        ? `<span class="tag warn">${escapeHtml(run.handleId || "$ref:spilled")}</span>`
        : "";
      const savedTag =
        Number(run.estimatedTokensSaved || 0) > 0
          ? `<span class="tag ok">-${fmtNum(run.estimatedTokensSaved)} tok</span>`
          : "";

      const nodesHtml =
        calls.length > 0
          ? `<div class="dag-list">${calls
              .map((c) => {
                const label = c.server ? `mcp.${c.server}.${c.tool}` : `${c.ns || "workspace"}.${c.tool || "call"}`;
                const pct = Math.max(6, Math.round((Number(c.durationMs || 0.2) / maxDur) * 100));
                const denied = String(c.decision || "").toLowerCase() === "deny" || c.ok === false;
                return `
                  <div class="dag-node">
                    <span class="mono">${escapeHtml(label)}</span>
                    <div class="dag-bar-wrap"><div class="dag-bar ${denied ? "deny" : ""}" style="width:${pct}%"></div></div>
                    <span class="mono">${escapeHtml(fmtMs(c.durationMs || 0))}</span>
                    <span class="tag ${denied ? "deny" : "ok"}">${escapeHtml(denied ? "DENY" : "ALLOW")}</span>
                  </div>`;
              })
              .join("")}</div>`
          : `<div class="brand-sub">Pure compute run (0 external host calls)</div>`;

      return `
        <div class="run-card">
          <div class="run-header">
            <span class="mono">${escapeHtml(run.runId || "run")}</span>
            <div class="topbar-actions">
              ${statusTag}
              ${modeTag}
              ${spillTag}
              ${savedTag}
              <span class="tag">${escapeHtml(fmtMs(run.durationMs || 0))}</span>
            </div>
          </div>
          ${nodesHtml}
        </div>`;
    })
    .join("");

  container.innerHTML = html;
}

function renderPolicyLogs(logs) {
  const tbody = $("policy-tbody");
  if (!tbody) return;
  const filtered = (Array.isArray(logs) ? logs : []).filter((entry) => {
    if (state.policyFilter === "all") return true;
    return String(entry.decision || "").toLowerCase() === state.policyFilter;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state">No policy events match the current filter.</div></td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .slice(0, 60)
    .map((entry) => {
      const target = entry.server
        ? `mcp.${entry.server}.${entry.tool || ""}`
        : `${entry.namespace || entry.ns || "workspace"}.${entry.tool || ""}`;
      const decision = String(entry.decision || "allow").toLowerCase();
      return `
        <tr>
          <td class="mono">${escapeHtml(fmtTime(entry.ts))}</td>
          <td class="mono">${escapeHtml(target)}</td>
          <td><span class="tag ${entry.mode === "readwrite" ? "warn" : ""}">${escapeHtml(entry.mode || "readonly")}</span></td>
          <td><span class="tag ${decision === "deny" ? "deny" : "ok"}">${escapeHtml(decision.toUpperCase())}</span></td>
          <td>${escapeHtml(entry.reason || "-")}</td>
        </tr>`;
    })
    .join("");
}

function renderSearchResults(data) {
  const matchesEl = $("schema-matches");
  const dtsEl = $("schema-dts");
  const metaEl = $("schema-meta");
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  if (metaEl) {
    metaEl.textContent = `${matches.length} matches / ${fmtNum(data?.totalIndexed ?? state.snapshot.summary.indexedTools)} indexed`;
  }
  if (matchesEl) {
    if (matches.length === 0) {
      matchesEl.innerHTML = `<div class="empty-state">No matching tools found for "${escapeHtml(data?.query || "")}".</div>`;
    } else {
      matchesEl.innerHTML = matches
        .slice(0, 12)
        .map(
          (m) => `
          <div class="match-item">
            <span class="mono">${escapeHtml(m.id || `${m.server || "tool"}.${m.tool || ""}`)}</span>
            <span class="tag">${escapeHtml(m.server || "sdk")} · ${Number(m.score || 0).toFixed(2)}</span>
          </div>`,
        )
        .join("");
    }
  }
  if (dtsEl) {
    dtsEl.textContent =
      typeof data?.dts === "string" && data.dts.trim()
        ? data.dts
        : "// No .d.ts signatures returned for this query.";
  }
}

function renderAll() {
  renderKpis(state.snapshot.summary);
  renderRuns(state.snapshot.runs);
  renderPolicyLogs(state.snapshot.policyLogs);
}

async function refreshSnapshot() {
  if (!state.connected) {
    renderAll();
    return;
  }
  try {
    const res = await app.callServerTool({
      name: "cm_inspector_snapshot",
      arguments: {},
    });
    const payload = unwrapToolResult(res);
    if (payload) {
      state.snapshot = normalizeSnapshot(payload);
      renderAll();
      setBanner("");
    }
  } catch (err) {
    setBanner(`Snapshot refresh failed: ${err?.message || String(err)}`);
  }
}

async function runInspectorAction(action, extra = {}) {
  if (!state.connected) {
    if (action === "search") {
      const q = String(extra.query || "").toLowerCase();
      const filtered = STANDALONE_PREVIEW_SEARCH.matches.filter(
        (m) => !q || m.id.toLowerCase().includes(q) || m.server.toLowerCase().includes(q),
      );
      renderSearchResults({
        ...STANDALONE_PREVIEW_SEARCH,
        query: extra.query || "",
        matches: filtered,
      });
      return;
    }
    setBanner(`Standalone preview mode: "${action}" requires a connected Antigravity MCP host.`);
    return;
  }

  try {
    const res = await app.callServerTool({
      name: "cm_inspector_action",
      arguments: { action, ...extra },
    });
    const payload = unwrapToolResult(res);
    if (action === "search") {
      renderSearchResults(payload || { query: extra.query || "", matches: [], dts: "" });
    } else {
      setBanner(`Action "${action}" completed.`);
      await refreshSnapshot();
    }
  } catch (err) {
    setBanner(`Action "${action}" failed: ${err?.message || String(err)}`);
  }
}

function bindUiEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-tab") || "dag";
      state.activeTab = tab;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        const active = b.getAttribute("data-tab") === tab;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.querySelectorAll(".panel").forEach((p) => {
        p.classList.toggle("active", p.id === `panel-${tab}`);
      });
    });
  });

  $("btn-refresh")?.addEventListener("click", () => refreshSnapshot());
  $("btn-clear-spill")?.addEventListener("click", () => runInspectorAction("clear_spill"));
  $("btn-clear-kv")?.addEventListener("click", () => runInspectorAction("clear_kv"));
  $("btn-theme")?.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") || "dark";
    applyTheme(current === "light" ? "dark" : "light");
  });

  $("policy-filter")?.addEventListener("change", (ev) => {
    state.policyFilter = ev.target.value || "all";
    renderPolicyLogs(state.snapshot.policyLogs);
  });

  $("search-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const query = $("search-query")?.value?.trim() || "";
    const kind = $("search-kind")?.value || "all";
    runInspectorAction("search", { query, kind });
  });
}

app.onhostcontextchanged = (ctx) => {
  if (!ctx || typeof ctx !== "object") return;
  if (ctx.theme) applyTheme(ctx.theme);
  if (ctx.styles?.variables) {
    try {
      applyHostStyleVariables(ctx.styles.variables);
    } catch {
      // ignore invalid vars
    }
  }
  if (ctx.styles?.css?.fonts) {
    try {
      applyHostFonts(ctx.styles.css.fonts);
    } catch {
      // ignore invalid font css
    }
  }
};

app.ontoolresult = (params) => {
  const payload = unwrapToolResult(params);
  if (payload && (payload.runs || payload.summary || payload.tokenSavings || payload.policyLogs)) {
    state.snapshot = normalizeSnapshot(payload);
    renderAll();
  } else {
    refreshSnapshot();
  }
};

async function boot() {
  bindUiEvents();
  renderAll();
  renderSearchResults(STANDALONE_PREVIEW_SEARCH);

  try {
    const connectPromise = app.connect();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("No MCP host handshake within timeout")), 1500),
    );
    await Promise.race([connectPromise, timeoutPromise]);
    const hostCtx = app.getHostContext?.();
    if (hostCtx) {
      app.onhostcontextchanged(hostCtx);
    }
    setConnectionStatus(true, "Connected");
    await refreshSnapshot();
  } catch (err) {
    setConnectionStatus(false, "Standalone preview");
    setBanner(
      `Standalone preview mode (no MCP host detected: ${err?.message || "disconnected"}). Showing sample Code Mode telemetry.`,
    );
  }
}

boot();
