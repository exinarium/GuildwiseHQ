import type { PreflightReport } from '@aom/shared';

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

/** One evaluation at a time for the whole process: a pairing that asks while one runs gets the same result. */
let running: Promise<PreflightReport> | undefined;
function evaluateOnce(evaluate: () => Promise<PreflightReport>): Promise<PreflightReport> {
  if (!running)
    running = evaluate().finally(() => {
      running = undefined;
    });
  return running;
}

/**
 * Sends the preflight check records (the `doctor --json` list) to the server for Settings "Is everything working?": a
 * minute after `welcome`, every six hours, and when the server asks (`preflight.check`).
 */
export class PreflightReporter {
  private first: NodeJS.Timeout | undefined;
  private every: NodeJS.Timeout | undefined;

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

  /** Runs the checks (joining a run in progress) and sends the report; never throws. */
  async runOnce(): Promise<boolean> {
    try {
      const report = await evaluateOnce(this.deps.evaluate);
      this.deps.send({ ...report, checkedAt: (this.deps.now?.() ?? new Date()).toISOString() });
      return true;
    } catch (err) {
      this.deps.log?.warn(`preflight report failed: ${String(err)}`);
      return false;
    }
  }
}
