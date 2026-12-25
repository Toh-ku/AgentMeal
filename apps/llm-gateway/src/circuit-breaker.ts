export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerConfig {
  /** Number of failures within windowMs that trips CLOSED -> OPEN (default 3) */
  failureThreshold: number;
  /** Sliding window size in ms (default 30_000) */
  windowMs: number;
  /** Time in ms a circuit stays OPEN before moving to HALF_OPEN (default 15_000) */
  openDurationMs: number;
  /** Number of consecutive successes in HALF_OPEN needed to close (default 1) */
  halfOpenSuccessThreshold: number;
  /** Max concurrent probes allowed in HALF_OPEN (default 1) */
  halfOpenMaxInFlight: number;
}

export interface ProviderCircuitStatus {
  providerId: string;
  state: CircuitState;
  recentFailures: number;
  openedAtMs: number | null;
  nextRetryAtMs: number | null;
  lastError: string | null;
}

interface ProviderCircuitEntry {
  state: CircuitState;
  failureTimestamps: number[];
  openedAtMs: number | null;
  halfOpenSuccesses: number;
  halfOpenInFlight: number;
  lastError: string | null;
}

const DEFAULT_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,
  windowMs: 30_000,
  openDurationMs: 15_000,
  halfOpenSuccessThreshold: 1,
  halfOpenMaxInFlight: 1,
};

export class SlidingWindowCircuitBreaker {
  private readonly config: CircuitBreakerConfig;
  private readonly entries = new Map<string, ProviderCircuitEntry>();

  constructor(config: Partial<CircuitBreakerConfig> = {}) {
    this.config = {
      failureThreshold: Math.max(
        1,
        config.failureThreshold ?? DEFAULT_CONFIG.failureThreshold,
      ),
      windowMs: Math.max(100, config.windowMs ?? DEFAULT_CONFIG.windowMs),
      openDurationMs: Math.max(
        50,
        config.openDurationMs ?? DEFAULT_CONFIG.openDurationMs,
      ),
      halfOpenSuccessThreshold: Math.max(
        1,
        config.halfOpenSuccessThreshold ??
          DEFAULT_CONFIG.halfOpenSuccessThreshold,
      ),
      halfOpenMaxInFlight: Math.max(
        1,
        config.halfOpenMaxInFlight ?? DEFAULT_CONFIG.halfOpenMaxInFlight,
      ),
    };
  }

  private getOrCreate(providerId: string): ProviderCircuitEntry {
    let entry = this.entries.get(providerId);
    if (!entry) {
      entry = {
        state: "CLOSED",
        failureTimestamps: [],
        openedAtMs: null,
        halfOpenSuccesses: 0,
        halfOpenInFlight: 0,
        lastError: null,
      };
      this.entries.set(providerId, entry);
    }
    return entry;
  }

  private pruneWindow(entry: ProviderCircuitEntry, nowMs: number): void {
    const cutoff = nowMs - this.config.windowMs;
    while (
      entry.failureTimestamps.length > 0 &&
      entry.failureTimestamps[0]! < cutoff
    ) {
      entry.failureTimestamps.shift();
    }
  }

  private refreshTransition(entry: ProviderCircuitEntry, nowMs: number): void {
    if (
      entry.state === "OPEN" &&
      entry.openedAtMs !== null &&
      nowMs >= entry.openedAtMs + this.config.openDurationMs
    ) {
      entry.state = "HALF_OPEN";
      entry.halfOpenSuccesses = 0;
      entry.halfOpenInFlight = 0;
    }
  }

  tryAcquire(providerId: string, nowMs: number = Date.now()): {
    allowed: boolean;
    isHalfOpenProbe: boolean;
  } {
    const entry = this.getOrCreate(providerId);
    this.refreshTransition(entry, nowMs);

    if (entry.state === "CLOSED") {
      return { allowed: true, isHalfOpenProbe: false };
    }

    if (entry.state === "OPEN") {
      return { allowed: false, isHalfOpenProbe: false };
    }

    if (entry.halfOpenInFlight < this.config.halfOpenMaxInFlight) {
      entry.halfOpenInFlight += 1;
      return { allowed: true, isHalfOpenProbe: true };
    }

    return { allowed: false, isHalfOpenProbe: false };
  }

  recordSuccess(
    providerId: string,
    isHalfOpenProbe: boolean = false,
    nowMs: number = Date.now(),
  ): void {
    const entry = this.getOrCreate(providerId);
    if (isHalfOpenProbe && entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }

    if (entry.state === "HALF_OPEN") {
      entry.halfOpenSuccesses += 1;
      if (entry.halfOpenSuccesses >= this.config.halfOpenSuccessThreshold) {
        entry.state = "CLOSED";
        entry.failureTimestamps = [];
        entry.openedAtMs = null;
        entry.halfOpenSuccesses = 0;
        entry.halfOpenInFlight = 0;
        entry.lastError = null;
      }
      return;
    }

    this.pruneWindow(entry, nowMs);
  }

  recordFailure(
    providerId: string,
    errorMessage: string,
    isHalfOpenProbe: boolean = false,
    nowMs: number = Date.now(),
  ): void {
    const entry = this.getOrCreate(providerId);
    if (isHalfOpenProbe && entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }
    entry.lastError = errorMessage;

    if (entry.state === "HALF_OPEN") {
      entry.state = "OPEN";
      entry.openedAtMs = nowMs;
      entry.halfOpenSuccesses = 0;
      entry.halfOpenInFlight = 0;
      return;
    }

    this.pruneWindow(entry, nowMs);
    entry.failureTimestamps.push(nowMs);

    if (entry.failureTimestamps.length >= this.config.failureThreshold) {
      entry.state = "OPEN";
      entry.openedAtMs = nowMs;
      entry.halfOpenSuccesses = 0;
      entry.halfOpenInFlight = 0;
    }
  }

  releaseProbe(providerId: string, isHalfOpenProbe: boolean): void {
    if (!isHalfOpenProbe) return;
    const entry = this.entries.get(providerId);
    if (entry && entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }
  }

  getStatus(
    providerId: string,
    nowMs: number = Date.now(),
  ): ProviderCircuitStatus {
    const entry = this.getOrCreate(providerId);
    this.refreshTransition(entry, nowMs);
    this.pruneWindow(entry, nowMs);

    return {
      providerId,
      state: entry.state,
      recentFailures: entry.failureTimestamps.length,
      openedAtMs: entry.openedAtMs,
      nextRetryAtMs:
        entry.state === "OPEN" && entry.openedAtMs !== null
          ? entry.openedAtMs + this.config.openDurationMs
          : null,
      lastError: entry.lastError,
    };
  }

  getAllStatuses(nowMs: number = Date.now()): ProviderCircuitStatus[] {
    return [...this.entries.keys()].map((id) => this.getStatus(id, nowMs));
  }

  reset(providerId?: string): void {
    if (providerId) {
      this.entries.delete(providerId);
    } else {
      this.entries.clear();
    }
  }
}
