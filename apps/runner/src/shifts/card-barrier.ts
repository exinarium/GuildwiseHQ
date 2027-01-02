/**
 * A per-card barrier between shifts. A shift that may rewrite the card branch after its report (the end-of-shift
 * sign-off and the Rule D record) holds it from its start until its end path is done; a new shift of the same card
 * waits for the other holders before it prepares the worktree and reads its start sha, so the runner never rewrites
 * the branch under a shift that has just started. The wait is bounded: on a timeout the caller goes on (the guard's
 * recorded-move chain is the safety net). Held only in memory: after a runner restart no earlier shift is still ending.
 */

/** How long a new shift waits for the previous shift of its card to finish ending. */
export const SIGN_OFF_WAIT_MS = 120_000;

interface Hold {
  shiftId: string;
  done: Promise<void>;
  release: () => void;
}

export class CardBarrier {
  private readonly holds = new Map<string, Hold[]>();

  /** Registers `shiftId` as possibly rewriting the card branch of `key`; returns its release (idempotent). */
  hold(key: string, shiftId: string): () => void {
    let resolve: () => void = () => {};
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    let released = false;
    const hold: Hold = {
      shiftId,
      done,
      release: () => {
        if (released) return;
        released = true;
        const list = (this.holds.get(key) ?? []).filter((h) => h !== hold);
        if (list.length) this.holds.set(key, list);
        else this.holds.delete(key);
        resolve();
      },
    };
    this.holds.set(key, [...(this.holds.get(key) ?? []), hold]);
    return hold.release;
  }

  /** Releases every hold of `shiftId` (a stopped shift's leaked hold); how many there were. */
  drop(shiftId: string): number {
    let n = 0;
    for (const list of [...this.holds.values()])
      for (const h of list)
        if (h.shiftId === shiftId) {
          h.release();
          n++;
        }
    return n;
  }

  /** The shifts other than `shiftId` that hold `key`. */
  holders(key: string, shiftId?: string): string[] {
    return (this.holds.get(key) ?? []).filter((h) => h.shiftId !== shiftId).map((h) => h.shiftId);
  }

  /** Resolves when no holder of `key` other than `shiftId` remains, or after `timeoutMs`. */
  async waitOthers(key: string, shiftId: string, timeoutMs: number): Promise<'clear' | 'timeout'> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const others = (this.holds.get(key) ?? []).filter((h) => h.shiftId !== shiftId);
      if (others.length === 0) return 'clear';
      const left = deadline - Date.now();
      if (left <= 0) return 'timeout';
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        Promise.all(others.map((h) => h.done)).then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), left);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut) return 'timeout';
    }
  }
}
