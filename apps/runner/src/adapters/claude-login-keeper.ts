/**
 * Keeps a shared Claude login fresh while boxed sessions use it. A boxed CLI holds only a stand-in token and cannot renew the
 * login itself; the runner does, for every account a running session holds, a little before the access token runs out.
 */

export interface LoginKeeperDeps {
  now: () => number;
  /** The access token's expiry from the account's sign-in file (0: unknown or no file). */
  expiresAt: (accountKey: string) => number;
  /** Under the account's lock, re-checked inside: probes only when still within the window. */
  renew: (accountKey: string) => Promise<'ok' | 'expired' | 'unknown'>;
  /** Arms a timer; the returned function cancels it. */
  setTimer: (ms: number, fn: () => void) => () => void;
  /** How long before expiry a held login is renewed. */
  windowMs: number;
}

/** A held login is renewed at least this long before it runs out, whatever the window. */
export const MIN_RENEW_AHEAD_MS = 30_000;
/** When the expiry is unknown or a renewal did not move it: look again after this long. */
export const RETRY_MS = 60_000;

interface Held {
  count: number;
  cancel?: () => void;
}

export class LoginKeeper {
  private readonly held = new Map<string, Held>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly deps: LoginKeeperDeps) {}

  /** While held, the account's login is renewed before it expires. Ref-counted; the last release stops the timer. */
  hold(accountKey: string): () => void {
    let h = this.held.get(accountKey);
    if (!h) {
      h = { count: 0 };
      this.held.set(accountKey, h);
    }
    h.count++;
    if (h.count === 1) this.arm(accountKey);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.held.get(accountKey);
      if (!cur) return;
      cur.count--;
      if (cur.count > 0) return;
      cur.cancel?.();
      this.held.delete(accountKey);
    };
  }

  /** Accounts held right now (for tests and status). */
  heldAccounts(): string[] {
    return [...this.held.keys()];
  }

  /** One renewal per account at a time: concurrent callers share it. Never throws. */
  renewNow(accountKey: string): Promise<void> {
    const running = this.inFlight.get(accountKey);
    if (running) return running;
    const p = this.deps
      .renew(accountKey)
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.inFlight.delete(accountKey);
      });
    this.inFlight.set(accountKey, p);
    return p;
  }

  private arm(accountKey: string): void {
    const h = this.held.get(accountKey);
    if (!h) return;
    h.cancel?.();
    const exp = this.deps.expiresAt(accountKey);
    const ahead = Math.max(this.deps.windowMs, MIN_RENEW_AHEAD_MS);
    const delay = exp > 0 ? Math.max(0, exp - ahead - this.deps.now()) : RETRY_MS;
    h.cancel = this.deps.setTimer(delay, () => {
      void this.fire(accountKey, exp);
    });
  }

  private async fire(accountKey: string, before: number): Promise<void> {
    if (!this.held.has(accountKey)) return;
    await this.renewNow(accountKey);
    const h = this.held.get(accountKey);
    if (!h) return;
    const after = this.deps.expiresAt(accountKey);
    if (
      after > 0 &&
      after !== before &&
      after - this.deps.now() > Math.max(this.deps.windowMs, MIN_RENEW_AHEAD_MS)
    ) {
      this.arm(accountKey);
      return;
    }
    // unchanged or unknown: look again a little later instead of spinning
    h.cancel?.();
    h.cancel = this.deps.setTimer(RETRY_MS, () => {
      void this.fire(accountKey, after);
    });
  }
}

/** The real timer: unref'd so a held login never keeps the runner alive. */
export function realTimer(ms: number, fn: () => void): () => void {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
}
