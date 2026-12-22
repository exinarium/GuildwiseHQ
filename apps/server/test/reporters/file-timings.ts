// Per-file timing report: where the time of a server run goes (import, setup, tests), per file and for the whole run.
// Only used when asked for: --reporter=default --reporter=./test/reporters/file-timings.ts, writing JSON to the path in
// AOM_TEST_TIMINGS (default: test-timings.json in the working directory). The report is rewritten after every file, so a
// run that is killed part way still leaves the files it finished.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Reporter, TestModule, TestSpecification } from 'vitest/node';

type FileTiming = {
  file: string;
  project: string;
  state: string;
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  /** ms: setting up the test harness in the worker */
  prepare: number;
  /** ms: importing the environment */
  environment: number;
  /** ms: importing the test file (and so the module graph it pulls in) */
  collect: number;
  /** ms: importing the setup files */
  setup: number;
  /** ms: all tests and hooks */
  duration: number;
  total: number;
};

const round = (n: number): number => Math.round(n);

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : round(((s[mid - 1] as number) + (s[mid] as number)) / 2);
}

export function fileTiming(m: TestModule): FileTiming {
  const d = m.diagnostic();
  let tests = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const t of m.children.allTests()) {
    tests++;
    const state = t.result().state;
    if (state === 'passed') passed++;
    else if (state === 'failed') failed++;
    else if (state === 'skipped') skipped++;
  }
  const parts = [
    d.prepareDuration,
    d.environmentSetupDuration,
    d.collectDuration,
    d.setupDuration,
    d.duration,
  ];
  return {
    file: m.relativeModuleId,
    project: m.project.name,
    state: m.state(),
    tests,
    passed,
    failed,
    skipped,
    prepare: round(d.prepareDuration),
    environment: round(d.environmentSetupDuration),
    collect: round(d.collectDuration),
    setup: round(d.setupDuration),
    duration: round(d.duration),
    total: round(parts.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)),
  };
}

export function summarize(
  files: FileTiming[],
  o: { wallMs: number; workers: number | string; done: boolean },
) {
  const count = (pick: (f: FileTiming) => boolean) => files.filter(pick).length;
  const sum = (pick: (f: FileTiming) => number) => files.reduce((a, f) => a + pick(f), 0);
  return {
    done: o.done,
    wallMs: round(o.wallMs),
    workers: o.workers,
    files: {
      total: files.length,
      passed: count((f) => f.state === 'passed'),
      failed: count((f) => f.state === 'failed'),
      skipped: count((f) => f.state === 'skipped'),
    },
    tests: {
      total: sum((f) => f.tests),
      passed: sum((f) => f.passed),
      failed: sum((f) => f.failed),
      skipped: sum((f) => f.skipped),
    },
    sumOfFileMs: sum((f) => f.total),
    medianMs: {
      prepare: median(files.map((f) => f.prepare)),
      collect: median(files.map((f) => f.collect)),
      setup: median(files.map((f) => f.setup)),
      duration: median(files.map((f) => f.duration)),
      total: median(files.map((f) => f.total)),
    },
    failedFiles: files.filter((f) => f.state === 'failed').map((f) => f.file),
    slowest: [...files].sort((a, b) => b.total - a.total).slice(0, 40),
  };
}

export default class FileTimingsReporter implements Reporter {
  private started = Date.now();
  private files: FileTiming[] = [];
  private workers: number | string = 'unknown';
  private readonly out = resolve(process.env.AOM_TEST_TIMINGS || 'test-timings.json');

  onInit(vitest: { config: { maxWorkers?: number | string } }): void {
    this.workers = vitest.config.maxWorkers ?? 'unknown';
  }

  onTestRunStart(_specifications: ReadonlyArray<TestSpecification>): void {
    this.started = Date.now();
    this.files = [];
  }

  onTestModuleEnd(m: TestModule): void {
    this.files.push(fileTiming(m));
    this.write(false);
  }

  onTestRunEnd(): void {
    this.write(true);
    process.stdout.write(`file timings written to ${this.out}\n`);
  }

  private write(done: boolean): void {
    const report = {
      ...summarize(this.files, { wallMs: Date.now() - this.started, workers: this.workers, done }),
      perFile: this.files,
    };
    try {
      writeFileSync(this.out, `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      /* a report that cannot be written must not fail the run */
    }
  }
}
