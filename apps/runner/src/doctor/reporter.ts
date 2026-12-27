import { PREFLIGHT_STATES_FEATURE, type PreflightReport, v1Report } from '@aom/shared';

/**
 * The report as this server can read it: the full states for a server that announced `PREFLIGHT_STATES_FEATURE`, the
 * v1 states for any other (an older server rejects the whole report on a state it does not know).
 */
export function reportForServer<R extends PreflightReport>(report: R, features: ReadonlySet<string>): R {
  return features.has(PREFLIGHT_STATES_FEATURE) ? report : v1Report(report);
}

/** The first report goes out this long after `welcome`, not during start-up. */
export const PREFLIGHT_FIRST_DELAY_MS = 60_000;
/** Then every six hours: some checks are heavy (the PDF renderer starts a browser, the SSH check opens a connection). */
export const PREFLIGHT_INTERVAL_MS = 6 * 60 * 60_000;

export interface PreflightReporterDeps {
  /** Runs the doctor checks once and returns the redacted report (`buildReport(await evaluateDoctor(probes))`). */
  evaluate: () => Promise<PreflightReport>;
  /** Sends `preflight.report` on this pairing's connection; false when it is not connected. */
  send: (report: PreflightReport & { checkedAt: string }) => void;
  now?: () => Date;
  log?: { warn: (m: string) => void };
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

  constructor(private readonly deps: PreflightReporterDeps) {}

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

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    this.first = undefined;
    this.every = undefined;
  }

  private evaluateOnce(): Promise<PreflightReport> {
    if (!this.running)
      this.running = serialized(this.deps.evaluate).finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** Runs the checks (joining a run in progress) and sends the report; never throws. */
  async runOnce(): Promise<boolean> {
    try {
      const report = await this.evaluateOnce();
      this.deps.send({ ...report, checkedAt: (this.deps.now?.() ?? new Date()).toISOString() });
      return true;
    } catch (err) {
      this.deps.log?.warn(`preflight report failed: ${String(err)}`);
      return false;
    }
  }
}
