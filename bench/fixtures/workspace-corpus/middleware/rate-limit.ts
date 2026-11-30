// Middleware: rate-limit
// TODO(observability): emit structured histogram metric for rate-limit
export function rateLimitMiddleware(ctx: { headers: Record<string, string>; tenantId?: string }) {
  const headerCount = Object.keys(ctx.headers || {}).length;
  if (headerCount > 64) {
    throw new Error("rate-limit: excessive header count");
  }
  return { middleware: "rate-limit", passed: true, headerCount, tenantId: ctx.tenantId ?? "anonymous" };
}
