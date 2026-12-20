import type { SuiteTestResult } from './suite-job.ts';
import { SUITE_JOB_MESSAGE_MAX } from './suite-job.ts';

/** Pure batch planning and report classification for the regression suite job (runner side, unit-testable). */

export interface SuiteListingProject {
  name: string;
  dependencies?: string[];
  teardown?: string;
  /** The project's own `metadata.regression` (what part of the estate it belongs to), as written by the listing. */
  regression?: unknown;
}
export interface SuiteListingTest {
  project: string;
  file: string;
  title: string;
}
export interface SuiteListing {
  projects: SuiteListingProject[];
  tests: SuiteListingTest[];
}

export interface PlannedBatch {
  seq: number;
  /** The projects whose tests this batch is responsible for (each project is a target exactly once). */
  targets: string[];
  /** Targets plus their dependency closure (what Playwright is asked to run), in listing order. */
  runProjects: string[];
  runsIn: 'sandbox' | 'docker';
  estMs: number;
  overBudget: boolean;
}

export interface SuitePlan {
  batches: PlannedBatch[];
  /** Notes for the summary (a cycle or an unknown dependency made the suite one batch). */
  notes: string[];
}

export interface PlanOptions {
  batchTargetMin: number;
  /** Projects that need the Docker daemon. */
  dockerProjects?: readonly string[];
  /** Restricts the targets; absent or null: every project. */
  projects?: readonly string[] | null;
  /** Measured milliseconds per test, per project. */
  msPerTest?: Readonly<Record<string, number>>;
  defaultMsPerTest?: number;
  setupMs?: number;
}

export const SUITE_DEFAULT_MS_PER_TEST = 6000;
export const SUITE_SETUP_MS = 120_000;

/** Splits a listing into batches: a project and its whole dependency closure always run in one invocation. */
export function planSuiteBatches(listing: SuiteListing, opts: PlanOptions): SuitePlan {
  const names = listing.projects.map((p) => p.name);
  const byName = new Map(listing.projects.map((p) => [p.name, p]));
  const order = new Map(names.map((n, i) => [n, i]));
  const notes: string[] = [];
  const counts = new Map<string, number>();
  for (const t of listing.tests) counts.set(t.project, (counts.get(t.project) ?? 0) + 1);
  const docker = new Set(opts.dockerProjects ?? []);
  const wanted = opts.projects ? new Set(opts.projects) : null;
  const targetsAll = names.filter((n) => !wanted || wanted.has(n));
  const teardowns = new Set(
    listing.projects.map((p) => p.teardown).filter((t): t is string => typeof t === 'string'),
  );
  // a teardown project is part of the closure of the project naming it and is never a target of its own
  const targetNames = targetsAll.filter((n) => !teardowns.has(n));
  const sortByConfig = (xs: Iterable<string>) =>
    [...xs].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

  const single = (why: string): SuitePlan => {
    notes.push(why);
    const all = targetNames.length ? targetNames : [];
    return {
      batches: all.length
        ? [
            {
              seq: 0,
              targets: all,
              runProjects: sortByConfig(names),
              runsIn: names.some((n) => docker.has(n)) ? 'docker' : 'sandbox',
              estMs: 0,
              overBudget: true,
            },
          ]
        : [],
      notes,
    };
  };

  const closures = new Map<string, Set<string>>();
  let broken: string | null = null;
  const visiting = new Set<string>();
  const closure = (n: string): Set<string> => {
    const have = closures.get(n);
    if (have) return have;
    if (visiting.has(n)) {
      broken = `a dependency cycle at ${n}`;
      return new Set([n]);
    }
    visiting.add(n);
    const out = new Set<string>([n]);
    const p = byName.get(n);
    for (const d of p?.dependencies ?? []) {
      if (!byName.has(d)) {
        broken = `${n} depends on an unknown project ${d}`;
        continue;
      }
      for (const x of closure(d)) out.add(x);
    }
    if (p?.teardown && byName.has(p.teardown)) for (const x of closure(p.teardown)) out.add(x);
    visiting.delete(n);
    closures.set(n, out);
    return out;
  };
  for (const n of targetNames) closure(n);
  if (broken) return single(`the suite runs as one batch: ${broken}`);

  const defMs = opts.defaultMsPerTest ?? SUITE_DEFAULT_MS_PER_TEST;
  const est = (n: string) => (counts.get(n) ?? 0) * (opts.msPerTest?.[n] ?? defMs);
  const setup = opts.setupMs ?? SUITE_SETUP_MS;
  const limit = Math.max(1, opts.batchTargetMin) * 60_000;
  const cost = (set: Set<string>) => {
    let s = setup;
    for (const n of set) s += est(n);
    return s;
  };
  const needsDocker = (n: string) => [...closure(n)].some((x) => docker.has(x));

  // stable order: depth-first along the dependency forest, siblings in config order
  const seen = new Set<string>();
  const walk: string[] = [];
  const visit = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const d of sortByConfig(byName.get(n)?.dependencies ?? [])) if (targetNames.includes(d)) visit(d);
    walk.push(n);
  };
  for (const n of targetNames) visit(n);

  interface Open {
    targets: string[];
    run: Set<string>;
    runsIn: 'sandbox' | 'docker';
    over: boolean;
  }
  const open: Record<'sandbox' | 'docker', Open | null> = { sandbox: null, docker: null };
  const done: Open[] = [];
  for (const n of walk) {
    const runsIn = needsDocker(n) ? 'docker' : 'sandbox';
    const cl = closure(n);
    const cur = open[runsIn];
    if (cur) {
      const union = new Set([...cur.run, ...cl]);
      if (cost(union) <= limit) {
        cur.targets.push(n);
        cur.run = union;
        continue;
      }
      done.push(cur);
    }
    open[runsIn] = { targets: [n], run: new Set(cl), runsIn, over: cost(cl) > limit };
  }
  for (const k of ['sandbox', 'docker'] as const) if (open[k]) done.push(open[k] as Open);
  // sandbox batches first, then Docker ones, each in walk order (done is in creation order, which is stable)
  const ordered = [
    ...done.filter((b) => b.runsIn === 'sandbox'),
    ...done.filter((b) => b.runsIn === 'docker'),
  ];
  return {
    notes,
    batches: ordered.map((b, seq) => ({
      seq,
      targets: sortByConfig(b.targets),
      runProjects: sortByConfig(b.run),
      runsIn: b.runsIn,
      estMs: cost(b.run),
      overBudget: b.over,
    })),
  };
}

// ---------------------------------------------------------------- report classification

export interface PlaywrightReportTest {
  project: string;
  file: string;
  title: string;
  /** The final result: Playwright's `status` of the last attempt. */
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  durationMs: number;
  message?: string;
  logTail?: string[];
}

export interface ClassifyInput {
  suite: string;
  commit: string;
  batch: number;
  targets: readonly string[];
  /** Tests the listing says belong to the target projects. */
  listed: readonly SuiteListingTest[];
  /** What the report holds (null: no readable report). */
  report: readonly PlaywrightReportTest[] | null;
  batchTimedOut: boolean;
  /** Reason for tests with no result when there is no report at all (the batch crashed, no Docker, ...). */
  noReportReason: string;
  /** Applied to every message and log line before it is kept. */
  mask: (s: string) => string;
  /** Projects of the closure of each target (to tell "a dependency failed" from "did not run"). */
  closureOf?: (project: string) => Iterable<string>;
}

const key = (p: string, f: string, t: string) => `${p}\u0000${f}\u0000${t}`;

/** One result row per listed test of the batch's target projects (plus unlisted ones the report holds). */
export function classifyPlaywrightReport(i: ClassifyInput): SuiteTestResult[] {
  const targets = new Set(i.targets);
  const rep = new Map<string, PlaywrightReportTest>();
  for (const r of i.report ?? []) if (targets.has(r.project)) rep.set(key(r.project, r.file, r.title), r);
  const failedProjects = new Set(
    (i.report ?? []).filter((r) => r.status === 'failed' || r.status === 'timedOut').map((r) => r.project),
  );
  const rows: SuiteTestResult[] = [];
  const base = (p: string, f: string, t: string) => ({
    suite: i.suite,
    project: p,
    file: f.slice(0, 300),
    title: t.slice(0, 300),
    batch: i.batch,
    commit: i.commit,
  });
  const seen = new Set<string>();
  const add = (p: string, f: string, t: string) => {
    const k = key(p, f, t);
    seen.add(k);
    const r = rep.get(k);
    if (!r) {
      let reason = i.noReportReason;
      if (i.report) {
        const dep = [...(i.closureOf?.(p) ?? [])].find((d) => d !== p && failedProjects.has(d));
        reason = i.batchTimedOut
          ? 'the batch timed out before this test ran'
          : dep
            ? `a dependency failed (${dep})`
            : 'did not run';
      }
      rows.push({
        ...base(p, f, t),
        status: i.batchTimedOut && i.report ? 'timed_out' : 'not_run',
        durationMs: 0,
        notRunReason: i.mask(reason).slice(0, 200),
      });
      return;
    }
    const status =
      r.status === 'passed'
        ? 'passed'
        : r.status === 'skipped'
          ? 'skipped'
          : r.status === 'failed'
            ? 'failed'
            : r.status === 'timedOut'
              ? 'timed_out'
              : i.batchTimedOut
                ? 'timed_out'
                : 'not_run';
    const row: SuiteTestResult = {
      ...base(p, f, t),
      status,
      durationMs: Math.max(0, Math.round(r.durationMs)),
    };
    if (status === 'not_run') row.notRunReason = 'interrupted';
    if (r.message && (status === 'failed' || status === 'timed_out'))
      row.message = i.mask(r.message).slice(0, SUITE_JOB_MESSAGE_MAX);
    if (r.logTail?.length && (status === 'failed' || status === 'timed_out'))
      row.logTail = r.logTail.slice(-40).map((l) => i.mask(l).slice(0, 400));
    rows.push(row);
  };
  for (const t of i.listed) if (targets.has(t.project)) add(t.project, t.file, t.title);
  for (const r of rep.values())
    if (!seen.has(key(r.project, r.file, r.title))) add(r.project, r.file, r.title);
  return rows;
}
