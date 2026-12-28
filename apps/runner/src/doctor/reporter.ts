import {
  PREFLIGHT_FIRST_DELAY_MS,
  PREFLIGHT_INTERVAL_MS,
  PREFLIGHT_STATES_FEATURE,
  type PreflightCheck,
  type PreflightReport,
  v1Report,
} from '@aom/shared';
import { PART_RECORD_ID, type RecheckPart } from './run.ts';

/**
 * The report as this server can read it: the full states for a server that announced `PREFLIGHT_STATES_FEATURE`, the
 * v1 states for any other (an older server rejects the whole report on a state it does not know).
 */
export function reportForServer<R extends PreflightReport>(report: R, features: ReadonlySet<string>): R {
  return features.has(PREFLIGHT_STATES_FEATURE) ? report : v1Report(report);
}

/** The first report goes out a minute after `welcome`, then every six hours (shared with the server's health page). */
export { PREFLIGHT_FIRST_DELAY_MS, PREFLIGHT_INTERVAL_MS };

/** What goes out as `preflight.report`. */
export type SentPreflightReport = PreflightReport & {
  checkedAt: string;
  /** The "Check again" request this full report answers. */
  requestId?: string;
  /** The checks a partial report ran afresh; absent on a full report. */
  rechecked?: (typeof PART_RECORD_ID)[RecheckPart][];
};

export interface PreflightReporterDeps {
  /** Runs the doctor checks once and returns the redacted report (`buildReport(await evaluateDoctor(probes))`). */
  evaluate: () => Promise<PreflightReport>;
  /** Runs one check alone and returns its redacted record; absent: a re-check runs every check. */
  evaluatePart?: (part: RecheckPart) => Promise<PreflightCheck>;
  /** Sends `preflight.report` on this pairing's connection; false when it is not connected. */
  send: (report: SentPreflightReport) => void;
  now?: () => Date;
  log?: { warn: (m: string) => void };
}

/** Sign-in or access changes this close together make one re-check. */
export const RECHECK_SETTLE_MS = 1_500;

/** `report` with the record of the same id replaced (kept in its place), or appended when it had none. */
export function replaceRecord(report: PreflightReport, record: PreflightCheck): PreflightReport {
  const at = report.checks.findIndex((c) => c.id === record.id);
  const checks =
    at < 0 ? [...report.checks, record] : report.checks.map((c, i) => (i === at ? record : c));
  return { ...report, checks };
}

interface PartState {
  /** The settle window of a re-check that has not started yet. */
  timer: NodeJS.Timeout | undefined;
  running: Promise<void> | undefined;
  /** A change arrived while the part ran: run it once more after. */
  again: boolean;
}

/**
 * Process-wide queue: the pairings of one runner never run their (heavy) checks at the same time. Each pairing still
 * runs its own evaluation, because its paths, server and passkey differ from the other pairings'.
 */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Sends the preflight check records (the `doctor --json` list) to the server for Settings "Is everything working?": a
 * minute after `welcome`, every six hours, and when the server asks (`preflight.check`).
 */
export class PreflightReporter {
  private first: NodeJS.Timeout | undefined;
  private every: NodeJS.Timeout | undefined;
  /** This pairing's run in progress: a second ask on the same pairing joins it. */
  private running: Promise<PreflightReport> | undefined;
  /** The last report sent (a full run, or one with a part merged in): a partial re-check merges into it. */
  private last: PreflightReport | undefined;
  /** The "Check again" request the next full report answers. */
  private pendingRequestId: string | undefined;
  private readonly parts: Record<RecheckPart, PartState> = {
    'ai-sign-in': { timer: undefined, running: undefined, again: false },
    'git-host': { timer: undefined, running: undefined, again: false },
  };

  constructor(private readonly deps: PreflightReporterDeps) {}

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /** Called on every `welcome`: (re)starts the schedule. */
  schedule(): void {
    this.stop();
    this.first = setTimeout(() => {
      void this.runOnce();
      this.every = setInterval(() => void this.runOnce(), PREFLIGHT_INTERVAL_MS);
      this.every.unref?.();
    }, PREFLIGHT_FIRST_DELAY_MS);
    this.first.unref?.();
  }

  /** Stops the schedule and the re-checks that wait for their settle window. */
  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    this.first = undefined;
    this.every = undefined;
    for (const s of Object.values(this.parts)) {
      if (s.timer) clearTimeout(s.timer);
      s.timer = undefined;
      s.again = false;
    }
  }

  /**
   * A sign-in or access change: runs that check again soon and sends the full report with its new record. Changes
   * within `RECHECK_SETTLE_MS` make one run; a change during a run makes exactly one more run after it. The schedule is
   * not touched.
   */
  recheck(part: RecheckPart): void {
    const s = this.parts[part];
    if (s.running) {
      s.again = true;
      return;
    }
    if (s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = undefined;
      s.running = this.runPart(part).finally(() => {
        s.running = undefined;
        if (s.again) {
          s.again = false;
          this.recheck(part);
        }
      });
    }, RECHECK_SETTLE_MS);
    s.timer.unref?.();
  }

  private async runPart(part: RecheckPart): Promise<void> {
    const evaluatePart = this.deps.evaluatePart;
    if (!evaluatePart || !this.last) {
      // Nothing to merge into yet (a new process): run every check.
      await this.runOnce();
      return;
    }
    try {
      // The same process-wide queue as the full runs: never two evaluations at once.
      const record = await serialized(() => evaluatePart(part));
      if (record.id !== PART_RECORD_ID[part]) throw new Error(`unexpected record ${record.id}`);
      // Read after the await: a full run that finished meanwhile is the base, this newer record wins.
      const base = this.last ?? { version: 1 as const, checks: [] };
      this.last = replaceRecord(base, record);
      this.deps.send({ ...this.last, checkedAt: this.now(), rechecked: [PART_RECORD_ID[part]] });
    } catch (err) {
      this.deps.log?.warn(`preflight re-check of ${part} failed: ${String(err)}`);
    }
  }

  private evaluateOnce(): Promise<PreflightReport> {
    if (!this.running)
      this.running = serialized(this.deps.evaluate).finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /**
   * Runs the checks (joining a run in progress) and sends the report; never throws. `requestId` (a "Check again") is
   * answered by the next full report sent, also one whose run was already in progress.
   */
  async runOnce(requestId?: string): Promise<boolean> {
    if (requestId) this.pendingRequestId = requestId;
    try {
      const report = await this.evaluateOnce();
      this.last = report;
      const answers = this.pendingRequestId;
      this.pendingRequestId = undefined;
      this.deps.send({ ...report, checkedAt: this.now(), ...(answers ? { requestId: answers } : {}) });
      return true;
    } catch (err) {
      this.deps.log?.warn(`preflight report failed: ${String(err)}`);
      return false;
    }
  }
}
