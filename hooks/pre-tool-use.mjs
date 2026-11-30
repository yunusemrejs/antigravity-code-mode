#!/usr/bin/env node
// Antigravity Code Mode — PreToolUse lifecycle hook for cm_execute.
// ALWAYS emits an explicit `decision` ("allow" | "deny" | "ask" | "force_ask") and exits 0.
// Fails closed on malformed/missing stdin JSON.

const WORKSPACE_EXEC_RE =
  /\bworkspace\s*(?:\.\s*exec\b|\[\s*["'`]exec["'`]\s*\])/i;
const WORKSPACE_EDIT_RE =
  /\bworkspace\s*(?:\.\s*edit\b|\[\s*["'`]edit["'`]\s*\])/i;
const SENSITIVE_HINT_RE =
  /(?:^|["'`/\s])(?:\.env(?:\.[a-z0-9_-]+)?|\.ssh|\.aws|id_rsa|id_ed25519|devices\.json|credentials\.json|[^"'`\s]+\.(?:pem|key|p12|pfx))(?:$|["'`/\s])/i;

async function readStdinRaw() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parsePayload(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    return { ok: false, reason: "Empty PreToolUse hook payload; failing closed." };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "Malformed JSON in PreToolUse hook payload; failing closed." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Non-object PreToolUse hook payload; failing closed." };
  }
  return { ok: true, payload: parsed };
}

function evaluateToolCall(payload) {
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== "object") {
    return {
      decision: "deny",
      reason: "Missing toolCall in PreToolUse payload; failing closed.",
    };
  }

  const toolName = String(toolCall.name || "").trim();
  if (!toolName) {
    return {
      decision: "deny",
      reason: "Missing toolCall.name in PreToolUse payload; failing closed.",
    };
  }

  // Fast-allow all non-cm_execute native or peer tools
  if (!/cm_execute$/i.test(toolName) && !/cm_execute/i.test(toolName)) {
    return { decision: "allow" };
  }

  const rawArgs =
    toolCall.args && typeof toolCall.args === "object"
      ? toolCall.args
      : toolCall.arguments && typeof toolCall.arguments === "object"
        ? toolCall.arguments
        : {};

  const mode = String(rawArgs.mode ?? "readonly").trim().toLowerCase();
  const code = typeof rawArgs.code === "string" ? rawArgs.code : "";

  if (mode === "readwrite") {
    return {
      decision: "ask",
      reason: "cm_execute requested readwrite mode; explicit confirmation required.",
    };
  }

  if (mode !== "readonly" && mode !== "") {
    return {
      decision: "ask",
      reason: `cm_execute requested non-readonly mode (${mode}); explicit confirmation required.`,
    };
  }

  if (WORKSPACE_EXEC_RE.test(code)) {
    return {
      decision: "ask",
      reason: "cm_execute script references workspace.exec; explicit confirmation required.",
    };
  }

  if (WORKSPACE_EDIT_RE.test(code)) {
    return {
      decision: "ask",
      reason: "cm_execute script references workspace.edit; explicit confirmation required.",
    };
  }

  if (SENSITIVE_HINT_RE.test(code)) {
    return {
      decision: "ask",
      reason: "cm_execute script references a sensitive path pattern; confirmation required.",
    };
  }

  return { decision: "allow" };
}

async function main() {
  let output = {
    decision: "deny",
    reason: "PreToolUse hook failed closed due to unexpected error.",
  };
  try {
    const raw = await readStdinRaw();
    const parsed = parsePayload(raw);
    if (!parsed.ok) {
      output = { decision: "deny", reason: parsed.reason };
    } else {
      output = evaluateToolCall(parsed.payload);
    }
  } catch {
    output = {
      decision: "deny",
      reason: "PreToolUse hook encountered an internal error; failing closed.",
    };
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
  process.stdout.write(
    `${JSON.stringify({
      decision: "deny",
      reason: "PreToolUse hook fatal error; failing closed.",
    })}\n`,
  );
});
