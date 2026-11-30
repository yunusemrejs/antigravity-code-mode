// Middleware: body-cap
// TODO(observability): emit structured histogram metric for body-cap
export function bodyCapMiddleware(ctx: { headers: Record<string, string>; tenantId?: string }) {
  const headerCount = Object.keys(ctx.headers || {}).length;
  if (headerCount > 64) {
    throw new Error("body-cap: excessive header count");
  }
  return { middleware: "body-cap", passed: true, headerCount, tenantId: ctx.tenantId ?? "anonymous" };
}
