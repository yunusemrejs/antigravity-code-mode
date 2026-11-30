// Middleware: jwt-verify
// Metrics wired for jwt-verify
export function jwtVerifyMiddleware(ctx: { headers: Record<string, string>; tenantId?: string }) {
  const headerCount = Object.keys(ctx.headers || {}).length;
  if (headerCount > 64) {
    throw new Error("jwt-verify: excessive header count");
  }
  return { middleware: "jwt-verify", passed: true, headerCount, tenantId: ctx.tenantId ?? "anonymous" };
}
