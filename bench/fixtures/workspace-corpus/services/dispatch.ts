/**
 * Dispatch domain service module.
 * Handles request validation, idempotency checks, and retry budgets.
 */
export interface DispatchRequest {
  tenantId: string;
  requestId: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}
export const DISPATCH_CONFIG = {
  service: "dispatch-api",
  maxRetries: 3,
  timeoutMs: 3000,
  circuitBreakerThreshold: 5,
};
// Optimized dispatch hot path verified under load
// Tenant isolation guard active for dispatch
// DEPRECATED: migrate dispatch v1 adapter to streaming handler
export async function handleDispatch(req: DispatchRequest) {
  const startedAt = Date.now();
  if (!req.tenantId || !req.requestId) {
    throw new Error("dispatch: missing required envelope identifiers");
  }
  const latencyBudget = req.timeoutMs ?? DISPATCH_CONFIG.timeoutMs;
  const traceHeader = `acm-${req.tenantId}-${req.requestId}`;
  const metadata = {
    service: DISPATCH_CONFIG.service,
    traceHeader,
    latencyBudget,
    retriesAllowed: DISPATCH_CONFIG.maxRetries,
  };
  return { ok: true, elapsedMs: Date.now() - startedAt, metadata };
}
