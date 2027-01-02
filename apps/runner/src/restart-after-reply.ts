/**
 * `aom runner restart` from inside a turn (docs/design/ceo-front-door.md section 5.6): a restart kills every child process
 * group, including the turn that asked for it, so the restart waits until the turn's reply (`chat.done`) was acknowledged
 * by the server and the runner is idle (at most `maxWaitMs`, then it restarts anyway; running shifts are persisted for
 * resume), and only then calls `restart`.
 */
export interface RestartDeps {
  /**
   * The reply frame of the turn that asked is no longer in the outbox (the server acknowledged it). 'unknown' when it
   * cannot be checked (the outbox folder cannot be read): treated as not acknowledged.
   */
  replyAcked: (frameId: string | undefined) => boolean | 'unknown';
  isIdle: () => boolean;
  /** Schedules the restart (scheduleRestart plus ending the process). */
  restart: () => void;
  now?: () => number;
  /** Test seam: replaces setTimeout. */
  later?: (fn: () => void, ms: number) => void;
  pollMs?: number;
  maxWaitMs?: number;
  log?: { info(m: string): void; warn(m: string): void };
}

export class RestartAfterReply {
  private pending: { by: string; reason: string | undefined } | null = null;
  private armed = false;
  private done = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;
  private readonly later: (fn: () => void, ms: number) => void;

  constructor(private readonly deps: RestartDeps) {
    this.now = deps.now ?? Date.now;
    this.later =
      deps.later ??
      ((fn, ms) => {
        this.timer = setTimeout(fn, ms);
        this.timer.unref();
      });
  }

  /** `aom runner restart`: remember it; nothing happens before the turn's reply is out. */
  request(by: string, reason?: string): void {
    if (this.stopped) return;
    this.pending ??= { by, reason };
  }

  /** The runner stops: no further poll runs and no restart is asked for. Idempotent. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  get requested(): { by: string; reason: string | undefined } | null {
    return this.pending;
  }

  /** The turn `chatId` finished and its `chat.done` (frame `frameId`) was queued: if it asked for the restart, start waiting for the ack. */
  turnFinished(chatId: string, frameId?: string): void {
    if (this.stopped || !this.pending || this.pending.by !== chatId || this.armed) return;
    this.armed = true;
    const since = this.now();
    // One warning per wait, however many polls run.
    const warned = { unreadable: false, failed: false };
    const tick = (): void => {
      // A tick queued through the `later` seam cannot be cancelled: it must do nothing after stop().
      if (this.done || this.stopped) return;
      try {
        let ready = false;
        try {
          const acked = this.deps.replyAcked(frameId);
          if (acked === 'unknown' && !warned.unreadable) {
            warned.unreadable = true;
            this.deps.log?.warn(
              'cannot read the outbox folder to check that the reply was acknowledged: waiting (at most 10 minutes)',
            );
          }
          const idle = this.deps.isIdle();
          ready = acked === true && idle;
        } catch (err) {
          if (!warned.failed) {
            warned.failed = true;
            this.deps.log?.warn(`restart-after-reply check failed: ${errorMessage(err)}`);
          }
        }
        const waited = this.now() - since;
        const forced = waited >= (this.deps.maxWaitMs ?? 600_000);
        if (ready || forced) {
          if (!ready)
            this.deps.log?.warn(
              'waited 10 minutes for the acknowledgement or an idle runner: restarting anyway (the outbox is durable)',
            );
          this.done = true;
          this.deps.log?.info(
            `restarting as asked by ${this.pending?.by} (${this.pending?.reason ?? 'no reason'})`,
          );
          this.deps.restart();
          return;
        }
      } catch (err) {
        // Nothing may escape the timer callback: an uncaught exception would end the runner process.
        try {
          this.deps.log?.warn(`restart-after-reply: ${errorMessage(err)}`);
        } catch {
          // ignore
        }
        if (this.done) return;
      }
      if (!this.stopped) this.later(tick, this.deps.pollMs ?? 1000);
    };
    this.later(tick, 0);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
