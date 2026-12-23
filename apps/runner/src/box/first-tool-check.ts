/** How long session starts wait for the first tool-folder check after a start (fixed, not configurable). */
export const FIRST_TOOL_CHECK_LIMIT_MS = 60_000;

export type FirstToolCheckOutcome =
  | { kind: 'done' } // the check reached a verdict (ok, changed, unpinned, refused, absent)
  | { kind: 'timeout' } // still running at the limit
  | { kind: 'failed'; reason: string }; // threw, or reached no verdict

/**
 * The one check of the tool folder after a process start. Sessions wait for it (`wait()`) before they take their
 * toolchains. It only delays the read of the verdict: it never trusts a folder and never turns anything on.
 */
export class FirstToolCheck {
  private outcome: FirstToolCheckOutcome | null = null;
  private offReason: string | null = null;
  private readonly settled: Promise<FirstToolCheckOutcome>;

  constructor(
    check: () => Promise<void>,
    private readonly o: { log: (m: string) => void; limitMs?: number },
  ) {
    const limitMs = o.limitMs ?? FIRST_TOOL_CHECK_LIMIT_MS;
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
      timer = setTimeout(() => {
        const secs = Math.round(limitMs / 1000);
        this.offReason = `first tool-folder check timed out after ${secs} s`;
        this.o.log(`${this.offReason}: sessions start with toolchains off while it runs`);
        settle({ kind: 'timeout' });
      }, limitMs);
      timer.unref?.();
      let p: Promise<void>;
      try {
        p = Promise.resolve(check());
      } catch (err) {
        p = Promise.reject(err);
      }
      p.then(
        () => {
          if (finished)
            this.offReason = null; // late: later sessions follow today's rules
          else settle({ kind: 'done' });
        },
        (err) => {
          if (finished) return;
          const reason = String(err instanceof Error ? err.message : err).slice(0, 200);
          this.offReason = `first tool-folder check failed: ${reason}`;
          this.o.log(`${this.offReason}: sessions start with toolchains off`);
          settle({ kind: 'failed', reason });
        },
      );
    });
  }

  /** Resolves when the first check has an outcome or the limit passed; at once afterwards. Never rejects. */
  wait(): Promise<FirstToolCheckOutcome> {
    return this.settled;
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
