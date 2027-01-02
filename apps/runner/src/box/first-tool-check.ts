import type { ReadProgress } from './tree-hash.ts';

export type { ReadProgress } from './tree-hash.ts';

/**
 * How long session starts wait for the first tool-folder check after a start (fixed, not configurable). For work shifts
 * (`waitWhileReading`) it is the idle limit: how long the check may read nothing before they start without it.
 */
export const FIRST_TOOL_CHECK_LIMIT_MS = 60_000;

/** How often `waitWhileReading` tells its waiter how far the check got (default). */
export const FIRST_TOOL_CHECK_PROGRESS_EVERY_MS = 30_000;

export type FirstToolCheckOutcome =
  | { kind: 'done' } // the check reached a verdict (ok, changed, unpinned, refused, absent)
  | { kind: 'timeout' } // still running at the limit (wait), or read nothing for the limit (waitWhileReading)
  | { kind: 'failed'; reason: string } // threw, or reached no verdict
  | { kind: 'cancelled' }; // only from waitWhileReading: the waiter's signal was aborted

export interface WaitWhileReadingOptions {
  /** Ends the wait at once with `cancelled` (the shift was stopped). */
  signal?: AbortSignal;
  /** Called once, and only when the caller really has to wait. */
  onWaiting?: () => void;
  /** Called at most every `progressEveryMs` while it waits, with how far the check got. */
  onProgress?: (p: ReadProgress) => void;
  progressEveryMs?: number;
}

/**
 * The one check of the tool folder after a process start. Sessions wait for it (`wait()`, or `waitWhileReading()` for
 * work shifts) before they take their toolchains. It only delays the read of the verdict: it never trusts a folder and
 * never turns anything on.
 */
export class FirstToolCheck {
  private outcome: FirstToolCheckOutcome | null = null;
  private offReason: string | null = null;
  private readonly settled: Promise<FirstToolCheckOutcome>;
  /** The check's own end (independent of the fixed limit). */
  private readonly finished: Promise<FirstToolCheckOutcome>;
  private finishedWith: FirstToolCheckOutcome | null = null;
  private readonly limitMs: number;
  private lastSeen: ReadProgress;
  private lastChangeAt: number;
  private idleLogged = false;
  private settleFixed: (out: FirstToolCheckOutcome) => void = () => {};

  constructor(
    check: () => Promise<void>,
    private readonly o: {
      log: (m: string) => void;
      /** The fixed limit of `wait()` and the idle limit of `waitWhileReading()`. */
      limitMs?: number;
      /** How far the check's reading got. Absent: never any progress (the idle limit counts from construction). */
      progress?: () => ReadProgress;
      /** How often `waitWhileReading` looks at the progress (default min(1 s, limit / 4)). */
      tickMs?: number;
    },
  ) {
    const limitMs = o.limitMs ?? FIRST_TOOL_CHECK_LIMIT_MS;
    this.limitMs = limitMs;
    this.lastSeen = this.readProgress();
    this.lastChangeAt = Date.now();
    let p: Promise<void>;
    try {
      p = Promise.resolve(check());
    } catch (err) {
      p = Promise.reject(err);
    }
    this.finished = p.then(
      (): FirstToolCheckOutcome => ({ kind: 'done' }),
      (err): FirstToolCheckOutcome => ({
        kind: 'failed',
        reason: String(err instanceof Error ? err.message : err).slice(0, 200),
      }),
    );
    this.settled = new Promise<FirstToolCheckOutcome>((done) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (out: FirstToolCheckOutcome): void => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        this.outcome = out;
        done(out);
      };
      this.settleFixed = settle;
      timer = setTimeout(() => {
        this.offReason = this.timeoutReason();
        this.o.log(`${this.offReason}: sessions start with toolchains off while it runs`);
        settle({ kind: 'timeout' });
      }, limitMs);
      timer.unref?.();
      void this.finished.then((out) => {
        this.finishedWith = out;
        if (out.kind === 'done') {
          if (finished)
            this.offReason = null; // late: later sessions follow today's rules
          else settle(out);
        } else if (out.kind === 'failed') {
          this.offReason = `first tool-folder check failed: ${out.reason}`;
          this.o.log(`${this.offReason}: sessions start with toolchains off`);
          settle(out);
        }
      });
    });
  }

  private timeoutReason(): string {
    return `first tool-folder check timed out after ${Math.round(this.limitMs / 1000)} s`;
  }

  private readProgress(): ReadProgress {
    const p = this.o.progress?.();
    return p ? { entries: p.entries, bytes: p.bytes } : { entries: 0, bytes: 0 };
  }

  /** Looks at the progress; returns how long the check has read nothing (ms). */
  private idleFor(now: number): number {
    const p = this.readProgress();
    if (p.entries !== this.lastSeen.entries || p.bytes !== this.lastSeen.bytes) {
      this.lastSeen = p;
      this.lastChangeAt = now;
    }
    return now - this.lastChangeAt;
  }

  /** Resolves when the first check has an outcome or the limit passed; at once afterwards. Never rejects. */
  wait(): Promise<FirstToolCheckOutcome> {
    return this.settled;
  }

  /**
   * Card, tester and DevOps work: waits as long as the check keeps reading. Resolves with the check's outcome, with
   * `timeout` once it read nothing for the limit (the same reason as `wait()`'s timeout), or with `cancelled` when
   * `signal` aborts. Never rejects.
   */
  waitWhileReading(w: WaitWhileReadingOptions = {}): Promise<FirstToolCheckOutcome> {
    if (this.finishedWith) return Promise.resolve(this.finishedWith);
    if (w.signal?.aborted) return Promise.resolve({ kind: 'cancelled' });
    if (this.idleFor(Date.now()) >= this.limitMs) return Promise.resolve(this.idleTimeout());
    return new Promise<FirstToolCheckOutcome>((resolve) => {
      let done = false;
      const tickMs = this.o.tickMs ?? Math.max(1, Math.min(1000, Math.floor(this.limitMs / 4)));
      const everyMs = w.progressEveryMs ?? FIRST_TOOL_CHECK_PROGRESS_EVERY_MS;
      let toldAt = Date.now();
      const end = (out: FirstToolCheckOutcome): void => {
        if (done) return;
        done = true;
        clearInterval(tick);
        w.signal?.removeEventListener('abort', onAbort);
        resolve(out);
      };
      const onAbort = (): void => end({ kind: 'cancelled' });
      const tick = setInterval(() => {
        const now = Date.now();
        if (this.idleFor(now) >= this.limitMs) {
          end(this.idleTimeout());
          return;
        }
        if (w.onProgress && now - toldAt >= everyMs) {
          toldAt = now;
          w.onProgress(this.readProgress());
        }
      }, tickMs);
      tick.unref?.();
      w.signal?.addEventListener('abort', onAbort, { once: true });
      void this.finished.then(end);
      w.onWaiting?.();
    });
  }

  /** The check read nothing for the limit: the same reason and fallback as `wait()`'s timeout (logged once). */
  private idleTimeout(): FirstToolCheckOutcome {
    if (this.finishedWith) return this.finishedWith;
    this.offReason = this.timeoutReason();
    if (!this.idleLogged) {
      this.idleLogged = true;
      this.o.log(
        `first tool-folder check made no progress for ${Math.round(this.limitMs / 1000)} s: sessions start with toolchains off while it runs`,
      );
    }
    this.settleFixed({ kind: 'timeout' }); // past the limit anyway: wait() ends too
    return { kind: 'timeout' };
  }

  /** Why toolchains are off because of the first check (null when it passed, or no longer applies). */
  reason(): string | null {
    return this.offReason;
  }

  /** The tool folder reached a non-pending verdict after the gate settled: the first-check reason no longer applies. */
  noteVerdict(): void {
    if (this.outcome) this.offReason = null;
  }
}
