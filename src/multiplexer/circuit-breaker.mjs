/**
 * Per-server Circuit Breaker for upstream MCP servers.
 *
 * Defaults: 3 consecutive failures -> OPEN for 30,000 ms -> HALF_OPEN single probe
 * -> probe success closes circuit; probe failure re-opens circuit.
 */

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_MS = 30_000;

export class CircuitOpenError extends Error {
  /**
   * @param {string} serverName
   * @param {number} retryAfterMs
   * @param {string} [lastError]
   */
  constructor(serverName, retryAfterMs, lastError) {
    const detail = lastError ? ` (last error: ${lastError})` : "";
    super(
      `Circuit breaker OPEN for upstream MCP server '${serverName}'; retry after ${Math.max(0, Math.ceil(retryAfterMs))}ms${detail}`,
    );
    this.name = "CircuitOpenError";
    this.code = "ERR_CIRCUIT_OPEN";
    this.serverName = serverName;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitBreaker {
  /**
   * @param {{
   *   serverName: string,
   *   failureThreshold?: number,
   *   cooldownMs?: number,
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.serverName = options?.serverName || "unknown";
    this.failureThreshold =
      typeof options?.failureThreshold === "number" && options.failureThreshold >= 1
        ? Math.floor(options.failureThreshold)
        : DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs =
      typeof options?.cooldownMs === "number" && options.cooldownMs >= 1
        ? Math.floor(options.cooldownMs)
        : DEFAULT_COOLDOWN_MS;
    this._now = typeof options?.now === "function" ? options.now : () => Date.now();

    this.state = "closed";
    this.failureCount = 0;
    this.tripCount = 0;
    this.openedAt = null;
    this.lastFailureAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this._halfOpenInFlight = false;
  }

  /**
   * Check whether an upstream attempt is permitted right now.
   * Transitions OPEN -> HALF_OPEN once cooldown elapses.
   * @returns {{ allowed: boolean, state: "closed" | "open" | "half_open", retryAfterMs?: number }}
   */
  canAttempt() {
    const now = this._now();

    if (this.state === "closed") {
      return { allowed: true, state: "closed" };
    }

    if (this.state === "open") {
      const elapsed = now - (this.openedAt ?? 0);
      if (elapsed >= this.cooldownMs) {
        this.state = "half_open";
        this._halfOpenInFlight = true;
        return { allowed: true, state: "half_open" };
      }
      return {
        allowed: false,
        state: "open",
        retryAfterMs: Math.max(0, this.cooldownMs - elapsed),
      };
    }

    // half_open: allow only a single probe in flight at once
    if (this._halfOpenInFlight) {
      return {
        allowed: false,
        state: "half_open",
        retryAfterMs: 1000,
      };
    }
    this._halfOpenInFlight = true;
    return { allowed: true, state: "half_open" };
  }

  /**
   * Assert that an attempt is allowed or throw CircuitOpenError.
   */
  assertAllowed() {
    const check = this.canAttempt();
    if (!check.allowed) {
      throw new CircuitOpenError(this.serverName, check.retryAfterMs ?? this.cooldownMs, this.lastError);
    }
    return check;
  }

  /**
   * Record a successful upstream call; resets failure count and closes the circuit.
   */
  recordSuccess() {
    this.state = "closed";
    this.failureCount = 0;
    this.openedAt = null;
    this._halfOpenInFlight = false;
    this.lastSuccessAt = this._now();
    this.lastError = null;
  }

  /**
   * Record a failed upstream call; opens circuit once threshold is met (or immediately from half_open).
   * @param {unknown} [err]
   */
  recordFailure(err) {
    const now = this._now();
    this.failureCount += 1;
    this.lastFailureAt = now;
    this.lastError = err instanceof Error ? err.message : err ? String(err) : "Upstream call failed";

    if (this.state === "half_open" || this.failureCount >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = now;
      this._halfOpenInFlight = false;
      this.tripCount += 1;
    }
  }

  reset() {
    this.state = "closed";
    this.failureCount = 0;
    this.openedAt = null;
    this._halfOpenInFlight = false;
    this.lastError = null;
  }

  getSnapshot() {
    const now = this._now();
    let effectiveState = this.state;
    let retryAfterMs = 0;
    if (this.state === "open" && this.openedAt !== null) {
      const elapsed = now - this.openedAt;
      if (elapsed >= this.cooldownMs) {
        effectiveState = "half_open";
      } else {
        retryAfterMs = Math.max(0, this.cooldownMs - elapsed);
      }
    }
    return {
      server: this.serverName,
      state: effectiveState,
      failureCount: this.failureCount,
      failureThreshold: this.failureThreshold,
      tripCount: this.tripCount,
      cooldownMs: this.cooldownMs,
      retryAfterMs,
      openedAt: this.openedAt,
      lastFailureAt: this.lastFailureAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
    };
  }
}
