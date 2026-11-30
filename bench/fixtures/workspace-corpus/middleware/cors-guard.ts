// Middleware: cors-guard
// Metrics wired for cors-guard
export function corsGuardMiddleware(ctx: { headers: Record<string, string>; tenantId?: string }) {
  const headerCount = Object.keys(ctx.headers || {}).length;
  if (headerCount > 64) {
    throw new Error("cors-guard: excessive header count");
  }
  return { middleware: "cors-guard", passed: true, headerCount, tenantId: ctx.tenantId ?? "anonymous" };
}
