// Middleware: audit-log
// Metrics wired for audit-log
export function auditLogMiddleware(ctx: { headers: Record<string, string>; tenantId?: string }) {
  const headerCount = Object.keys(ctx.headers || {}).length;
  if (headerCount > 64) {
    throw new Error("audit-log: excessive header count");
  }
  return { middleware: "audit-log", passed: true, headerCount, tenantId: ctx.tenantId ?? "anonymous" };
}
