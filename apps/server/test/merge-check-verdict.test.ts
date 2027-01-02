import { randomUUID } from 'node:crypto';
import {
  type IntegrationSuite,
  IntegrationSuiteSchema,
  type KnownEnvFailure,
  type MergeCheckResult,
  type MergeCheckSuiteResult,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  type BaseFailing,
  baseFailingOf,
  conflictEntry,
  FLAKY_NOTE,
  failingTests,
  judgeBatch,
  LANDED_WITHOUT_SERVICE_NOTE,
  LANDED_WITHOUT_SUITES_NOTE,
  type LaneStep,
  landingRoute,
  laneCap,
  laneStep,
  nextBatch,
  notRunReason,
  type QueuedEntry,
  type SuiteFailing,
  splitCaps,
} from '../src/commands/merge-check-verdict.ts';

const REPO = randomUUID();
const sha = (c: string): string => c.repeat(40).slice(0, 40);
const MIN = 60_000;

function suite(name: string, over: Partial<MergeCheckSuiteResult> = {}): MergeCheckSuiteResult {
  return {
    name,
    outcome: 'passed',
    reason: null,
    passed: 10,
    failed: 0,
    skipped: 0,
    durationMs: 1000,
    failing: [],
    outputTail: null,
    log: null,
    ...over,
  };
}
const failed = (name: string, tests: Array<[string, string]>): MergeCheckSuiteResult =>
  suite(name, {
    outcome: 'failed',
    failed: tests.length,
    failing: tests.map(([file, n]) => ({ file, name: n })),
  });

function result(suites: MergeCheckSuiteResult[], over: Partial<MergeCheckResult> = {}): MergeCheckResult {
  return {
    jobId: randomUUID(),
    status: 'done',
    reason: null,
    reasonKind: null,
    tested: { base: sha('a'), merges: [], commit: sha('b'), tree: sha('c') },
    conflict: null,
    suites,
    attempts: 1,
    startedAt: 0,
    finishedAt: 1,
    durationMs: 1,
    ...over,
  };
}
const noBase: BaseFailing = new Map();

describe('landingRoute', () => {
  const on = { action: 'merge', enabled: true, suiteCount: 2, workstationCapable: true, laneArmed: true };
  it('queues a merge when the check is on, there are suites, the computer has the service and the lane is armed', () => {
    expect(landingRoute(on)).toEqual({ mode: 'queue' });
  });
  it('lands pull requests and projects with the check off as today, without a note', () => {
    expect(landingRoute({ ...on, action: 'pr' })).toEqual({ mode: 'direct', note: null, notifyOwner: false });
    expect(landingRoute({ ...on, enabled: false })).toEqual({
      mode: 'direct',
      note: null,
      notifyOwner: false,
    });
  });
  it('lands as today with a note when there is no confirmed unit suite', () => {
    expect(landingRoute({ ...on, suiteCount: 0 })).toEqual({
      mode: 'direct',
      note: LANDED_WITHOUT_SUITES_NOTE,
      notifyOwner: false,
    });
  });
  it('owner change 1: a computer without the service lands as today, says so and asks to tell the owner', () => {
    expect(landingRoute({ ...on, workstationCapable: false })).toEqual({
      mode: 'direct',
      note: 'landed without a merge check: not available on this computer',
      notifyOwner: true,
    });
    expect(LANDED_WITHOUT_SERVICE_NOTE).toContain('not available on this computer');
  });
  it('owner change 1: holds nothing before the first green run on the working branch alone', () => {
    expect(landingRoute({ ...on, laneArmed: false })).toEqual({
      mode: 'direct',
      note: null,
      notifyOwner: false,
    });
  });
});

describe('laneCap', () => {
  it('uses the estimate when nothing was measured yet', () => {
    expect(laneCap([], 10 * MIN)).toBe(4);
    expect(laneCap([], 30 * MIN)).toBe(6);
    expect(laneCap([], 60 * MIN)).toBe(8);
  });
  it('follows the median of the last five measured jobs', () => {
    expect(laneCap([14 * MIN], 99 * MIN)).toBe(4);
    expect(laneCap([15 * MIN], 0)).toBe(6);
    expect(laneCap([45 * MIN], 0)).toBe(6);
    expect(laneCap([46 * MIN], 0)).toBe(8);
    // an old long job drops out of the last five; one outlier does not move the median
    expect(laneCap([90 * MIN, 5 * MIN, 5 * MIN, 5 * MIN, 90 * MIN, 5 * MIN], 0)).toBe(4);
    expect(laneCap([10 * MIN, 20 * MIN], 0)).toBe(6);
  });
});

describe('nextBatch', () => {
  const e = (
    id: string,
    position: number,
    workstationId = 'w1',
    batchCap: number | null = null,
  ): QueuedEntry => ({
    id,
    position,
    workstationId,
    batchCap,
  });
  it('takes consecutive entries in queue order up to the cap', () => {
    const q = [e('c', 3), e('a', 1), e('b', 2), e('d', 4), e('e', 5)];
    expect(nextBatch(q, 4).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('ends the batch at an entry of another workstation, so the order never changes', () => {
    const q = [e('a', 1), e('b', 2, 'w2'), e('c', 3)];
    expect(nextBatch(q, 4).map((x) => x.id)).toEqual(['a']);
  });
  it('honours the bisection cap of the first entry and never exceeds the service maximum', () => {
    const q = [e('a', 1, 'w1', 2), e('b', 2), e('c', 3)];
    expect(nextBatch(q, 4).map((x) => x.id)).toEqual(['a', 'b']);
    const many = Array.from({ length: 12 }, (_, i) => e(`x${i}`, i));
    expect(nextBatch(many, 20)).toHaveLength(8);
  });
  it('is empty for an empty lane', () => {
    expect(nextBatch([], 4)).toEqual([]);
  });
});

describe('splitCaps', () => {
  it('caps the front half and the rest', () => {
    expect(splitCaps(['a', 'b', 'c', 'd'])).toEqual([
      { entryId: 'a', batchCap: 2 },
      { entryId: 'b', batchCap: 2 },
      { entryId: 'c', batchCap: 2 },
      { entryId: 'd', batchCap: 2 },
    ]);
    expect(splitCaps(['a', 'b', 'c']).map((x) => x.batchCap)).toEqual([2, 2, 1]);
    expect(splitCaps(['a', 'b']).map((x) => x.batchCap)).toEqual([1, 1]);
  });
});

describe('judgeBatch', () => {
  it('is green only when every suite passed', () => {
    expect(judgeBatch(result([suite('server'), suite('web')]), [], noBase, REPO).verdict).toBe('green');
  });
  it('is a conflict for a conflict', () => {
    const r = result([], { status: 'conflict', tested: null, conflict: { ref: 'GWP-2', files: ['a.ts'] } });
    expect(judgeBatch(r, [], noBase, REPO).verdict).toBe('conflict');
  });
  it('never blames the cards for a limit or a timeout', () => {
    expect(judgeBatch(result([], { status: 'timed_out', tested: null }), [], noBase, REPO).verdict).toBe(
      'limit',
    );
    expect(
      judgeBatch(result([], { status: 'not_run', reasonKind: 'limit', tested: null }), [], noBase, REPO)
        .verdict,
    ).toBe('limit');
    expect(
      judgeBatch(
        result([failed('server', [['a.ts', 'x']]), suite('web', { outcome: 'timed_out' })]),
        [],
        noBase,
        REPO,
      ).verdict,
    ).toBe('limit');
  });
  it('did not run when the service did not run it, or a suite could not run with nothing failing', () => {
    expect(
      judgeBatch(result([], { status: 'not_run', reasonKind: 'unavailable', tested: null }), [], noBase, REPO)
        .verdict,
    ).toBe('not_run');
    expect(judgeBatch(result([], { status: 'cancelled', tested: null }), [], noBase, REPO).verdict).toBe(
      'not_run',
    );
    expect(judgeBatch(result([suite('a', { outcome: 'could_not_run' })]), [], noBase, REPO).verdict).toBe(
      'not_run',
    );
  });
  it('is red for a failure that is not on the base', () => {
    const j = judgeBatch(result([failed('server', [['a.test.ts', 'adds']])]), [], noBase, REPO);
    expect(j.verdict).toBe('red');
    expect(j.cardFailing).toEqual([{ suite: 'server', failing: [{ file: 'a.test.ts', name: 'adds' }] }]);
  });
  it('asks for the base first when the base tree is not known', () => {
    const j = judgeBatch(result([failed('server', [['a.test.ts', 'adds']])]), [], null, REPO);
    expect(j.verdict).toBe('unknown_base');
  });
  it('is green with a base failure when the failing test also fails on the base tree', () => {
    const base: BaseFailing = new Map([['server', [{ file: './a.test.ts', name: 'adds' }]]]);
    const j = judgeBatch(result([failed('Server', [['a.test.ts', 'adds']])]), [], base, REPO);
    expect(j.verdict).toBe('green');
    expect(j.baseFailing).toEqual([{ suite: 'Server', failing: [{ file: 'a.test.ts', name: 'adds' }] }]);
    expect(j.cardFailing).toEqual([]);
  });
  it('drops known environment-only failures', () => {
    const known: KnownEnvFailure = {
      id: randomUUID(),
      repoId: null,
      suite: 'server',
      file: 'install.test.ts',
      test: '',
      environment: 'systemd',
      reason: 'needs systemd',
    };
    const j = judgeBatch(result([failed('server', [['install.test.ts', 'unit']])]), [known], null, REPO);
    expect(j.verdict).toBe('green');
    expect(j.knownFailing).toHaveLength(1);
  });
  it('treats a failed suite that names no test as a whole-suite failure', () => {
    const r = result([suite('server', { outcome: 'failed', failed: 1 })]);
    expect(judgeBatch(r, [], noBase, REPO).verdict).toBe('red');
    const base = baseFailingOf(r);
    expect(judgeBatch(r, [], base, REPO).verdict).toBe('green');
  });
  it('did not run when another suite could not run, even with a failure of the cards', () => {
    const r = result([failed('server', [['a.ts', 'x']]), suite('web', { outcome: 'could_not_run' })]);
    const j = judgeBatch(r, [], noBase, REPO);
    expect(j.verdict).toBe('not_run');
    // the failure of the suite that ran is kept for the record only
    expect(j.cardFailing).toEqual([{ suite: 'server', failing: [{ file: 'a.ts', name: 'x' }] }]);
  });
  it('does not ask for the base when another suite could not run', () => {
    const r = result([failed('server', [['a.ts', 'x']]), suite('web', { outcome: 'could_not_run' })]);
    expect(judgeBatch(r, [], null, REPO).verdict).toBe('not_run');
  });
  it('is still a limit when one suite timed out and another could not run', () => {
    const r = result([
      failed('server', [['a.ts', 'x']]),
      suite('web', { outcome: 'could_not_run' }),
      suite('e2e', { outcome: 'timed_out' }),
    ]);
    expect(judgeBatch(r, [], noBase, REPO).verdict).toBe('limit');
  });
  it('keeps every verdict of a job where all suites ran', () => {
    const r = result([failed('server', [['a.ts', 'x']]), suite('web')]);
    expect(judgeBatch(r, [], noBase, REPO).verdict).toBe('red');
    expect(judgeBatch(r, [], null, REPO).verdict).toBe('unknown_base');
    expect(judgeBatch(r, [], baseFailingOf(r), REPO).verdict).toBe('green');
  });
});

describe('notRunReason', () => {
  it("prefers the job's own reason", () => {
    const r = result([suite('web', { outcome: 'could_not_run', reason: 'tool missing' })], {
      reason: 'runner restarted',
    });
    expect(notRunReason(r)).toBe('runner restarted');
  });
  it('names each suite that could not run, with its reason when it has one', () => {
    const r = result([
      failed('server', [['a.ts', 'x']]),
      suite('web', { outcome: 'could_not_run', reason: 'tool missing' }),
      suite('docs', { outcome: 'could_not_run' }),
    ]);
    expect(notRunReason(r)).toBe('suite web could not run: tool missing; suite docs could not run');
  });
  it('says so when there is no reason at all', () => {
    expect(notRunReason(result([], { status: 'not_run', tested: null }))).toBe('no reason given');
  });
});

describe('baseFailingOf', () => {
  it('maps the failing tests of a baseline job per suite', () => {
    const m = baseFailingOf(result([failed('Server', [['a.ts', 'x']]), suite('web')]));
    expect(m?.get('server')).toEqual([{ file: 'a.ts', name: 'x' }]);
    expect(m?.has('web')).toBe(false);
  });
  it('knows nothing from a job that did not run or a suite that could not run', () => {
    expect(baseFailingOf(result([], { status: 'not_run', tested: null }))).toBeNull();
    expect(baseFailingOf(result([suite('web', { outcome: 'could_not_run' })]))).toBeNull();
  });
});

describe('failingTests', () => {
  const unit = (name: string): IntegrationSuite =>
    IntegrationSuiteSchema.parse({ name, repoId: REPO, cmd: ['pnpm', 'test'], kind: 'unit' });
  const suites: Record<string, IntegrationSuite> = { server: unit('server'), web: unit('web') };
  it('names only the failing files, or the whole suite when a failure names no file', () => {
    const f: SuiteFailing[] = [
      {
        suite: 'server',
        failing: [
          { file: 'a.ts', name: 'x' },
          { file: 'a.ts', name: 'y' },
          { file: 'b.ts', name: 'z' },
        ],
      },
      { suite: 'web', failing: [{ file: '', name: '' }] },
      { suite: 'gone', failing: [{ file: 'c.ts', name: 'q' }] },
    ];
    expect(failingTests(f, (n) => suites[n])).toEqual([
      { suite: suites.server, files: ['a.ts', 'b.ts'] },
      { suite: suites.web },
    ]);
  });
});

describe('laneStep', () => {
  const one = { entryIds: ['e1'], refs: ['GWP-1'], confirm: false, attempts: 0 };
  const red = judgeBatch(result([failed('server', [['a.ts', 'x']])]), [], noBase, REPO);
  const green = judgeBatch(result([suite('server')]), [], noBase, REPO);
  it('owner change 2: a red batch of one is first run again on the same candidate', () => {
    expect(laneStep(one, red)).toEqual({ kind: 'confirm', failing: red.cardFailing });
  });
  it('owner change 2: a confirm run that fails again sends the card back', () => {
    expect(laneStep({ ...one, confirm: true }, red)).toEqual({
      kind: 'fail',
      entryId: 'e1',
      failing: red.cardFailing,
      baseFailing: [],
    });
  });
  it('owner change 2: a confirm run that passes lands the card and reports the flaky test', () => {
    const step = laneStep({ ...one, confirm: true }, green, red.cardFailing);
    expect(step).toEqual({ kind: 'land', baseFailing: [], flaky: red.cardFailing });
    expect(FLAKY_NOTE).toBe('failed once, passed on a second run');
  });
  it('splits a red batch of more than one', () => {
    expect(laneStep({ ...one, entryIds: ['a', 'b', 'c'], refs: ['A', 'B', 'C'] }, red)).toEqual({
      kind: 'split',
      caps: splitCaps(['a', 'b', 'c']),
    });
  });
  it('pauses after three jobs that did not run, and at once on a limit', () => {
    const notRun = judgeBatch(result([], { status: 'not_run', tested: null }), [], noBase, REPO);
    expect(laneStep(one, notRun)).toEqual({ kind: 'requeue', reason: 'not_run', pause: false });
    expect(laneStep({ ...one, attempts: 2 }, notRun)).toEqual({
      kind: 'requeue',
      reason: 'not_run',
      pause: true,
    });
    const limit = judgeBatch(result([], { status: 'timed_out', tested: null }), [], noBase, REPO);
    expect(laneStep(one, limit)).toEqual({ kind: 'requeue', reason: 'limit', pause: true });
  });
  it('a red suite next to a suite that could not run is requeued, never confirmed or split', () => {
    const part = judgeBatch(
      result([failed('server', [['a.ts', 'x']]), suite('web', { outcome: 'could_not_run' })]),
      [],
      noBase,
      REPO,
    );
    expect(laneStep(one, part)).toEqual({ kind: 'requeue', reason: 'not_run', pause: false });
    expect(laneStep({ ...one, entryIds: ['a', 'b', 'c'], refs: ['A', 'B', 'C'] }, part)).toEqual({
      kind: 'requeue',
      reason: 'not_run',
      pause: false,
    });
    expect(laneStep({ ...one, attempts: 2 }, part)).toEqual({
      kind: 'requeue',
      reason: 'not_run',
      pause: true,
    });
  });
  it('maps a conflict to the entry by ref', () => {
    const b = { ...one, entryIds: ['a', 'b'], refs: ['GWP-1', 'GWP-2'] };
    expect(conflictEntry(b, 'GWP-2')).toBe('b');
    expect(conflictEntry(b, 'GWP-9')).toBeNull();
    expect(conflictEntry(b, null)).toBeNull();
  });
});

/**
 * A lane driven only by these decisions against a fake service: `fails(cards, base)` names the failing tests of a set
 * of cards on the landed cards; `flaky` fails the first run of a test only; `cannotRun(job)` makes the suite `web` not
 * run on that job (never on a confirm job: it holds only the failing suite, as the real one does). Landing moves the base.
 */
function simulate(
  cards: string[],
  fails: (onTop: readonly string[], landed: readonly string[]) => Array<[string, string]>,
  opts: { cap?: number; flaky?: Set<string>; cannotRun?: (job: number) => boolean } = {},
) {
  const queue: QueuedEntry[] = cards.map((id, i) => ({
    id,
    position: i,
    workstationId: 'w1',
    batchCap: null,
  }));
  const landed: string[] = [];
  const back: string[] = [];
  const flakyReported: string[] = [];
  const seenFlaky = new Set<string>();
  const attempts = new Map<string, number>();
  let jobs = 0;
  let notRun = 0;
  let confirms = 0;
  let paused = false;
  let confirmOf: { batch: QueuedEntry[]; first: SuiteFailing[] } | null = null;
  for (let guard = 0; guard < 100 && queue.length > 0 && !paused; guard++) {
    const batch: QueuedEntry[] = confirmOf ? confirmOf.batch : nextBatch(queue, opts.cap ?? 4);
    const ids = batch.map((b) => b.id);
    jobs++;
    let failing = fails(ids, landed).filter(([f]) => {
      if (!opts.flaky?.has(f)) return true;
      if (seenFlaky.has(f)) return false;
      seenFlaky.add(f);
      return true;
    });
    if (confirmOf) {
      const files = new Set(confirmOf.first.flatMap((s) => s.failing.map((t) => t.file)));
      failing = failing.filter(([f]) => files.has(f));
    }
    const suites = [failing.length > 0 ? failed('server', failing) : suite('server')];
    if (!confirmOf) suites.push(suite('web', opts.cannotRun?.(jobs) ? { outcome: 'could_not_run' } : {}));
    const judged = judgeBatch(result(suites), [], noBase, REPO);
    const step: LaneStep = laneStep(
      {
        entryIds: ids,
        refs: ids,
        confirm: confirmOf !== null,
        attempts: Math.max(0, ...ids.map((id) => attempts.get(id) ?? 0)),
      },
      judged,
      confirmOf?.first ?? null,
    );
    const firstOf = confirmOf;
    confirmOf = null;
    const remove = (id: string) =>
      queue.splice(
        queue.findIndex((q) => q.id === id),
        1,
      );
    switch (step.kind) {
      case 'land':
        for (const id of ids) {
          landed.push(id);
          remove(id);
        }
        flakyReported.push(...step.flaky.flatMap((s) => s.failing.map((t) => t.file)));
        // the lane cap of the remaining entries is back to the lane's own after a green
        for (const q of queue) q.batchCap = null;
        break;
      case 'confirm':
        confirms++;
        confirmOf = { batch, first: step.failing };
        break;
      case 'requeue':
        notRun++;
        for (const id of ids) attempts.set(id, (attempts.get(id) ?? 0) + 1);
        if (step.pause) paused = true;
        break;
      case 'fail':
        back.push(step.entryId);
        remove(step.entryId);
        break;
      case 'split':
        for (const c of step.caps) {
          const q = queue.find((x) => x.id === c.entryId);
          if (q) q.batchCap = c.batchCap;
        }
        break;
      default:
        throw new Error(`unexpected step ${step.kind} after ${JSON.stringify(firstOf)}`);
    }
  }
  return { landed, back, jobs, flakyReported, notRun, confirms, paused };
}

describe('a lane driven by these decisions', () => {
  it('(c) two cards green alone and red together: the later one goes back', () => {
    const together = (on: readonly string[], landed: readonly string[]): Array<[string, string]> => {
      const all = new Set([...on, ...landed]);
      return all.has('A') && all.has('B') ? [['ab.test.ts', 'together']] : [];
    };
    expect(simulate(['A', 'B'], together)).toMatchObject({ landed: ['A'], back: ['B'] });
    expect(simulate(['B', 'A'], together)).toMatchObject({ landed: ['B'], back: ['A'] });
  });
  it('(d) one red card in a batch of four: the other three land, order kept', () => {
    const r = simulate(['A', 'B', 'C', 'D'], (on) => (on.includes('C') ? [['c.test.ts', 'breaks']] : []));
    expect(r.landed).toEqual(['A', 'B', 'D']);
    expect(r.back).toEqual(['C']);
    // [ABCD] red, [AB] green, [CD] red, [C] red, [C] confirm red, [D] green
    expect(r.jobs).toBe(6);
  });
  it('owner change 2: a test that fails once does not send a good card back', () => {
    const r = simulate(['A'], () => [['busy.test.ts', 'times out when busy']], {
      flaky: new Set(['busy.test.ts']),
    });
    expect(r).toMatchObject({ landed: ['A'], back: [], flakyReported: ['busy.test.ts'] });
  });
  it('a suite that could not run next to a failing one: the card of a batch of one waits for a full run', () => {
    // job 1: server fails once while web could not run -> requeued, no confirm; job 2: all run and pass -> lands
    const r = simulate(['A'], () => [['x.test.ts', 'fails once']], {
      flaky: new Set(['x.test.ts']),
      cannotRun: (job) => job === 1,
    });
    // the failure of the part run is never confirmed: the card lands only after the full job 2
    expect(r).toMatchObject({ landed: ['A'], back: [], jobs: 2, notRun: 1, confirms: 0, flakyReported: [] });
    // while web keeps not running, the card does not land at all
    const never = simulate(['A'], () => [['x.test.ts', 'fails once']], {
      flaky: new Set(['x.test.ts']),
      cannotRun: () => true,
    });
    expect(never).toMatchObject({ landed: [], back: [], confirms: 0, paused: true });
  });
  it('a suite that could not run: a real failure still sends the card back once every suite ran', () => {
    // job 1 server fails + web not run -> requeue; job 2 all run, server fails -> confirm; job 3 fails -> back
    const r = simulate(['A'], () => [['x.test.ts', 'broken']], { cannotRun: (job) => job === 1 });
    expect(r).toMatchObject({ landed: [], back: ['A'], jobs: 3, notRun: 1, confirms: 1 });
  });
  it('a suite that could not run in a batch of three: all wait, no split, then the normal rules', () => {
    const r = simulate(['A', 'B', 'C'], (on) => (on.includes('C') ? [['c.test.ts', 'breaks']] : []), {
      cannotRun: (job) => job === 1,
    });
    expect(r.landed).toEqual(['A', 'B']);
    expect(r.back).toEqual(['C']);
    expect(r.notRun).toBe(1);
    // [ABC] not run, [ABC] red, [AB] green, [C] red, [C] confirm red
    expect(r.jobs).toBe(5);
  });
  it('a suite that never runs pauses the lane after the not-run limit; nothing lands or goes back', () => {
    const r = simulate(['A', 'B', 'C'], () => [['x.test.ts', 'broken']], { cannotRun: () => true });
    expect(r).toMatchObject({ landed: [], back: [], jobs: 3, notRun: 3, confirms: 0, paused: true });
  });
});
