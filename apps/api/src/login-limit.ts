// Decision 96 (assumed, 9 Dec 2026): password sign-in is limited per account and per client address, in this process's
// memory. v1 runs one api process (compose), so one count is the whole count; a restart clears it. Moving to more than
// one api process needs a shared store first (non-negotiable 14: no cache server without a decision).
export type LoginLimitOptions = { now?: () => number; accountLimit?: number; addressLimit?: number; windowMs?: number; maxKeys?: number };
export type LoginLimitCheck = { allowed: true } | { allowed: false; retryAfterMs: number };

export class LoginLimiter {
  private readonly now: () => number;
  private readonly accountLimit: number;
  private readonly addressLimit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  // Failure times per key, oldest first. Keys never hold a password; an account key is the workspace and lower-case email.
  private readonly failures = new Map<string, number[]>();

  constructor(options: LoginLimitOptions = {}) {
    this.now = options.now ?? Date.now;
    this.accountLimit = options.accountLimit ?? 5;
    this.addressLimit = options.addressLimit ?? 20;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.maxKeys = options.maxKeys ?? 100_000;
  }

  /** Whether a sign-in may be tried now, and if not, for how long it is refused. */
  check(account: string, address: string): LoginLimitCheck {
    const waits = [this.wait(`account\0${account}`, this.accountLimit), this.wait(`address\0${address}`, this.addressLimit)];
    const retryAfterMs = Math.max(...waits);
    return retryAfterMs > 0 ? { allowed: false, retryAfterMs } : { allowed: true };
  }

  recordFailure(account: string, address: string): void {
    for (const key of [`account\0${account}`, `address\0${address}`]) {
      const times = this.recent(key); times.push(this.now());
      this.failures.delete(key); this.failures.set(key, times);
    }
    // Bounded memory: the keys touched longest ago go first.
    while (this.failures.size > this.maxKeys) this.failures.delete(this.failures.keys().next().value!);
  }

  /** A successful sign-in clears its account's count; its address keeps its count. */
  recordSuccess(account: string): void { this.failures.delete(`account\0${account}`); }

  private recent(key: string): number[] {
    const since = this.now() - this.windowMs;
    const times = (this.failures.get(key) ?? []).filter((time) => time > since);
    if (times.length) this.failures.set(key, times); else this.failures.delete(key);
    return times;
  }

  private wait(key: string, limit: number): number {
    const times = this.recent(key);
    if (times.length < limit) return 0;
    // Refused until the failure that brought the count to the limit leaves the window.
    return times[times.length - limit]! + this.windowMs - this.now();
  }
}
