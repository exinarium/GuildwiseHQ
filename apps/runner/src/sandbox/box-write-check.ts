import { RUNNER_VERSION } from '../version.ts';
import { leakMessage, probeKey, WriteProbeCache, type WriteProbeResult } from './write-probe.ts';

/**
 * The write check of a box other than Claude Code's agent box (`write-probe.ts`): the boxes of Codex, the Gemini CLI, opencode
 * and the DevOps jobs. It runs in the background, one check at a time, after the runner's first status report; a stored
 * result (per runtime, CLI version and runner version) applies at once without a box.
 */

type LeakedResult = Extract<WriteProbeResult, { state: 'leaked' }>;

/** One check at a time, never in parallel; nothing runs before `open()`. */
export class WriteCheckQueue {
  private opened = false;
  private waiting: Array<() => void> = [];
  private tail: Promise<unknown> = Promise.resolve();
  private listeners: Array<() => void> = [];

  /** Lets the queued checks run (the runner calls it once the first status report is built). */
  open(): void {
    if (this.opened) return;
    this.opened = true;
    const w = this.waiting;
    this.waiting = [];
    for (const go of w) go();
  }

  isOpen(): boolean {
    return this.opened;
  }

  /** Runs `fn` after every earlier check (and after `open()`). */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const gate = this.opened
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          this.waiting.push(resolve);
        });
    const p = Promise.all([gate, this.tail.catch(() => {})]).then(() => fn());
    this.tail = p.catch(() => {});
    return p;
  }

  /** Called after a check whose result changed a status; returns the unsubscribe. */
  onChange(fn: () => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  changed(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // a listener never stops the queue
      }
    }
  }

  /** Test hook: closed and empty again. */
  reset(): void {
    this.opened = false;
    this.waiting = [];
    this.tail = Promise.resolve();
    this.listeners = [];
  }
}

/** The runner's one queue: every box's check goes through it. */
export const writeCheckQueue = new WriteCheckQueue();

/** How long a check that could not run waits before it is tried again. */
export const WRITE_CHECK_RETRY_MS = 10 * 60_000;

export interface BoxWriteCheckOptions {
  /** The id in the stored key: 'codex', 'gemini', 'opencode', 'devops-box'. */
  runtime: string;
  /** The name in messages: 'Codex', 'Gemini CLI', 'opencode', 'DevOps jobs'. */
  label: string;
  /** The runner's data folder (without it nothing is checked). */
  root: string | undefined;
  /** One check of the box for this version. */
  probe: (version: string) => Promise<WriteProbeResult>;
  /** The key's mode (default 'agent-box'). */
  mode?: string;
  /** The message of a finding (default: `leakMessage`). */
  message?: (r: LeakedResult) => string;
  queue?: WriteCheckQueue;
  now?: () => number;
  log?: (line: string) => void;
  setTimer?: (ms: number, fn: () => void) => () => void;
}

const unrefTimer = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

/** The write check state of one box: the version checked, its result, a pending run and a retry of a failed run. */
export class BoxWriteCheck {
  private readonly o: BoxWriteCheckOptions;
  private result: WriteProbeResult | undefined;
  private version: string | undefined;
  private retryAt = 0;
  private pending: Promise<void> | undefined;
  private cancelRetry: (() => void) | undefined;

  constructor(o: BoxWriteCheckOptions) {
    this.o = o;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private log(line: string): void {
    (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
  }

  private key(version: string): string {
    return probeKey({
      runtime: this.o.runtime,
      cliVersion: version,
      runnerVersion: RUNNER_VERSION,
      mode: this.o.mode ?? 'agent-box',
    });
  }

  /**
   * The version just read (from `capabilities()` or a rescan): a stored result applies now; otherwise one check is queued.
   * Never awaited by the caller.
   */
  note(version: string, retry = false): void {
    const root = this.o.root;
    if (!root) return;
    if (this.pending && this.version === version) return;
    if (!retry && this.version === version && (this.result?.state !== 'failed' || this.now() < this.retryAt))
      return;
    const cache = new WriteProbeCache(root);
    const key = this.key(version);
    const hit = cache.get(key);
    if (hit) {
      this.record(version, hit);
      return;
    }
    this.version = version;
    this.retryAt = this.now() + WRITE_CHECK_RETRY_MS;
    const queue = this.o.queue ?? writeCheckQueue;
    const run = queue
      .run(() =>
        cache.ensure(key, () =>
          this.o.probe(version).catch(
            (err): WriteProbeResult => ({
              state: 'failed',
              reason: err instanceof Error ? err.message : String(err),
              checkedAt: new Date(this.now()).toISOString(),
            }),
          ),
        ),
      )
      .catch(
        (err): WriteProbeResult => ({
          state: 'failed',
          reason: err instanceof Error ? err.message : String(err),
          checkedAt: new Date(this.now()).toISOString(),
        }),
      )
      .then((r) => {
        // a newer version noted meanwhile owns the state
        if (this.version === version) this.record(version, r);
      })
      .finally(() => {
        if (this.pending === run) this.pending = undefined;
      });
    this.pending = run;
  }

  private record(version: string, r: WriteProbeResult): void {
    const before = this.problem();
    this.version = version;
    if (r.state === 'failed') {
      this.log(`WARN private space: the write check of ${this.o.label} could not run: ${r.reason}`);
      this.retryAt = this.now() + WRITE_CHECK_RETRY_MS;
      this.cancelRetry?.();
      this.cancelRetry = (this.o.setTimer ?? unrefTimer)(WRITE_CHECK_RETRY_MS, () => {
        this.cancelRetry = undefined;
        if (this.version === version && this.result?.state === 'failed') this.note(version, true);
      });
      // a run that could not finish changes no status: a finding held for this version stays
      if (!(this.result?.state === 'leaked' && this.result.version === version)) this.result = r;
    } else {
      if (r.state === 'leaked') this.log(`WARN private space: ${this.messageOf(r)}`);
      this.result = r;
    }
    if (this.problem() !== before) (this.o.queue ?? writeCheckQueue).changed();
  }

  private messageOf(r: LeakedResult): string {
    return (this.o.message ?? leakMessage)(r);
  }

  /** The plain-language problem while a finding stands for the version held, else null. */
  problem(): string | null {
    const r = this.result;
    return r?.state === 'leaked' && r.version === this.version ? this.messageOf(r) : null;
  }

  /** The last result (test and report aid). */
  last(): WriteProbeResult | undefined {
    return this.result;
  }

  /** Resolves when no check of this box is queued or running, or after `ms`. */
  async idle(ms = 180_000): Promise<void> {
    const p = this.pending;
    // before the queue opens nothing runs: there is nothing to wait for
    if (!p || !(this.o.queue ?? writeCheckQueue).isOpen()) return;
    let cancel: (() => void) | undefined;
    await Promise.race([
      p,
      new Promise<void>((resolve) => {
        cancel = unrefTimer(ms, resolve);
      }),
    ]);
    cancel?.();
  }
}
