// Middleware: trace-context
// TODO(observability): emit structured histogram metric for trace-context
export function traceContextMiddleware(ctx: { headers: Record<string, string>; tenantId?: string }) {
  const headerCount = Object.keys(ctx.headers || {}).length;
  if (headerCount > 64) {
    throw new Error("trace-context: excessive header count");
  }
  return { middleware: "trace-context", passed: true, headerCount, tenantId: ctx.tenantId ?? "anonymous" };
}
