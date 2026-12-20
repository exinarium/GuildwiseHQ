import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SuiteJobPayload } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type SuiteExecInput, type SuiteExecResult, SuiteJobs } from '../src/checks/suite-jobs.ts';

const JOB = '11111111-1111-4111-8111-111111111111';
const ids = {
  cardId: '22222222-2222-4222-8222-222222222222',
  projectId: '33333333-3333-4333-8333-333333333333',
  repoId: '44444444-4444-4444-8444-444444444444',
};
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

const payload = (over: Partial<SuiteJobPayload> = {}): SuiteJobPayload => ({
  jobId: JOB,
  cardId: ids.cardId,
  projectId: ids.projectId,
  projectKey: 'GWP',
  repo: { id: ids.repoId, name: 'repo', remoteUrlNormalized: 'github.com/o/r' },
  branch: 'development',
  commit: 'abc123',
  resume: false,
  attempt: 1,
  jobTimeoutMin: 240,
  batchTargetMin: 5,
  allowDocker: true,
  testServices: [],
  suites: [{ name: 'e2e', cwd: 'e2e', kind: 'playwright', playwrightConfig: 'playwright.config.ts' }],
  excluded: [],
  ...over,
});

const LISTING = {
  metadata: { dockerProjects: ['dock'] },
  projects: [{ name: 'one' }, { name: 'two' }, { name: 'dock' }],
  tests: [
    { project: 'one', file: 'one.spec.ts', title: 'a' },
    { project: 'one', file: 'one.spec.ts', title: 'b' },
    { project: 'two', file: 'two.spec.ts', title: 'c' },
    { project: 'dock', file: 'dock.spec.ts', title: 'd' },
  ],
};
const report = (rows: Array<[string, string, string, string, string?]>) => ({
  suites: rows.map(([project, file, title, status, msg]) => ({
    title: file,
    file,
    specs: [
      {
        title,
        file,
        tests: [
          {
            projectName: project,
            results: [{ status, duration: 5, ...(msg ? { error: { message: msg } } : {}) }],
          },
        ],
      },
    ],
  })),
});

describe('SuiteJobs', () => {
  let root: string;
  let calls: SuiteExecInput[];
  let cleaned: number;
  let sent: Array<Record<string, unknown>>;
  let clock: number;
  let batchBehaviour: (project: string, o: SuiteExecInput) => SuiteExecResult | undefined;
  const exec = async (o: SuiteExecInput): Promise<SuiteExecResult> => {
    calls.push(o);
    const ok: SuiteExecResult = { output: '', exitCode: 0, timedOut: false, aborted: false };
    if (o.argv.includes('--list')) {
      writeFileSync(o.env.SUITE_LIST_OUT as string, JSON.stringify(LISTING));
      return ok;
    }
    if (o.argv.includes('playwright')) {
      const projects = o.argv.filter((a) => a.startsWith('--project=')).map((a) => a.slice(10));
      const custom = batchBehaviour(projects.join(','), o);
      if (custom) return custom;
      const rows = LISTING.tests
        .filter((t) => projects.includes(t.project))
        .map((t) => [t.project, t.file, t.title, 'passed'] as [string, string, string, string]);
      writeFileSync(o.env.PLAYWRIGHT_JSON_OUTPUT_FILE as string, JSON.stringify(report(rows)));
    }
    return ok;
  };
  const make = (over: Partial<ConstructorParameters<typeof SuiteJobs>[0]> = {}) =>
    new SuiteJobs({
      root,
      logsDir: join(root, 'logs'),
      findRepo: async () => ({ localPath: '/x' }),
      exec,
      prepare: async () => ({ ok: true }),
      busy: () => false,
      dockerOff: () => [],
      send: (_t, p) => sent.push(p as unknown as Record<string, unknown>),
      now: () => clock,
      sleep: async () => undefined,
      checkout: async (o) => {
        mkdirSync(o.dest, { recursive: true });
        return { path: o.dest, commit: 'abc123', cleanup: async () => void cleaned++ } as never;
      },
      ...over,
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'suite-jobs-'));
    calls = [];
    cleaned = 0;
    sent = [];
    clock = 1_000_000;
    batchBehaviour = () => undefined;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('runs every batch, accounts for every test and passes only when all passed', async () => {
    const r = await make().run(
      payload({ suites: [{ name: 'e2e', cwd: 'e2e', kind: 'playwright', dockerProjects: ['dock'] }] }),
    );
    expect(r.status).toBe('done');
    expect(r.summary?.counts).toMatchObject({ passed: 4, total: 4, failed: 0, notRun: 0 });
    expect(r.summary?.verdict).toBe('passed');
    expect(r.summary?.batches.map((b) => b.runsIn)).toEqual(['sandbox', 'docker']);
    expect(r.resultsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(root, 'suite-jobs', JOB, 'tests.json'))).toBe(true);
    expect(existsSync(join(root, 'suite-jobs', JOB, 'summary.json'))).toBe(true);
    expect(cleaned).toBe(1);
    expect(sent.map((s) => s.phase)).toContain('batch_started');
  });

  it('a crashed batch does not stop the later ones', async () => {
    batchBehaviour = (project) =>
      project.includes('one') ? { output: 'boom', exitCode: 1, timedOut: false, aborted: false } : undefined;
    const r = await make().run(payload({ batchTargetMin: 1 }));
    const b = r.summary?.batches ?? [];
    expect(b.length).toBeGreaterThan(1);
    expect(b.find((x) => x.targets.includes('one'))?.status).toBe('failed');
    expect(b.find((x) => x.targets.includes('one'))?.reason).toMatch(/crashed: exit 1/);
    expect(b.find((x) => x.targets.includes('two'))?.status).toBe('passed');
    expect(r.summary?.verdict).toBe('failed');
    expect(r.summary?.counts.notRun).toBe(2);
  });

  it('lists Docker projects as not run without Docker and runs the rest', async () => {
    const r = await make({ dockerOff: () => ['ceiling'] }).run(
      payload({ suites: [{ name: 'e2e', cwd: 'e2e', kind: 'playwright', dockerProjects: ['dock'] }] }),
    );
    expect(r.summary?.counts).toMatchObject({ passed: 3, notRun: 1 });
    expect(r.summary?.notRun[0]).toMatchObject({ what: 'dock' });
    expect(r.summary?.notRun[0]?.reason).toMatch(/not run: no Docker/);
    expect(r.summary?.docker.available).toBe(false);
    expect(r.summary?.verdict).toBe('incomplete');
    expect(calls.some((c) => c.runsIn === 'docker')).toBe(false);
  });

  it('uses the docker launch path only when Docker is allowed', async () => {
    await make().run(
      payload({ suites: [{ name: 'e2e', cwd: 'e2e', kind: 'playwright', dockerProjects: ['dock'] }] }),
    );
    expect(calls.some((c) => c.runsIn === 'docker')).toBe(true);
    calls = [];
    rmSync(join(root, 'suite-jobs'), { recursive: true, force: true });
    await make().run(
      payload({
        allowDocker: false,
        suites: [{ name: 'e2e', cwd: 'e2e', kind: 'playwright', dockerProjects: ['dock'] }],
      }),
    );
    expect(calls.some((c) => c.runsIn === 'docker')).toBe(false);
  });

  it('ends timed out with the partial results kept, never passed', async () => {
    let first = true;
    batchBehaviour = (project, o) => {
      if (!first) return undefined;
      first = false;
      const rows = LISTING.tests
        .filter((t) => project.split(',').includes(t.project))
        .map((t) => [t.project, t.file, t.title, 'passed'] as [string, string, string, string]);
      writeFileSync(o.env.PLAYWRIGHT_JSON_OUTPUT_FILE as string, JSON.stringify(report(rows)));
      clock += 3 * 60_000 * 60; // three hours pass in the first batch
      return { output: '', exitCode: 0, timedOut: false, aborted: false };
    };
    const r = await make().run(payload({ jobTimeoutMin: 30, batchTargetMin: 1 }));
    expect(r.status).toBe('timed_out');
    expect(r.summary?.verdict).toBe('incomplete');
    expect(r.summary?.counts.passed).toBeGreaterThan(0);
    expect(r.summary?.counts.notRun).toBeGreaterThan(0);
    expect(r.summary?.notRun.some((n) => /timed out/.test(n.reason))).toBe(true);
  });

  it('masks a secret in a failure message, a log tail and the log file', async () => {
    batchBehaviour = (project, o) => {
      if (!project.includes('one')) return undefined;
      const rep = report([['one', 'one.spec.ts', 'a', 'failed', `token ${SECRET} leaked`]]);
      writeFileSync(o.env.PLAYWRIGHT_JSON_OUTPUT_FILE as string, JSON.stringify(rep));
      return { output: `log ${SECRET}\n`, exitCode: 1, timedOut: false, aborted: false };
    };
    const r = await make().run(payload());
    const all = JSON.stringify(r) + readFileSync(join(root, 'suite-jobs', JOB, 'tests.json'), 'utf8');
    expect(all).not.toContain(SECRET);
    expect(r.tests.find((t) => t.status === 'failed')?.message).toBeTruthy();
    const log = readFileSync(join(root, 'logs', 'suite-jobs', JOB, 'batch-0.log'), 'utf8');
    expect(log).not.toContain(SECRET);
  });

  it('answers a redelivery from the stored result and a cut job as interrupted', async () => {
    const jobs = make();
    const first = await jobs.run(payload());
    const again = await make().run(payload());
    expect(again).toEqual(first);
    const other = '55555555-5555-4555-8555-555555555555';
    mkdirSync(join(root, 'suite-jobs', other), { recursive: true });
    writeFileSync(join(root, 'suite-jobs', other, 'started.json'), '{}');
    const cut = await make().run(payload({ jobId: other }));
    expect(cut).toMatchObject({ status: 'not_run', reasonKind: 'interrupted' });
  });

  it('resumes by skipping the batches already finished', async () => {
    const jobs = make();
    await jobs.run(payload({ batchTargetMin: 1 }));
    rmSync(join(root, 'suite-jobs', JOB, 'result.json'));
    calls = [];
    const r = await make().run(payload({ batchTargetMin: 1, resume: true, attempt: 2 }));
    expect(calls.filter((c) => c.argv.some((a) => a.startsWith('--project=')))).toHaveLength(0);
    expect(r.summary?.counts.total).toBe(4);
    expect(r.summary?.verdict).toBe('passed');
  });

  it('never reports passed when the build fails', async () => {
    const jobs = make({
      exec: async (o) =>
        o.argv.includes('build') ? { output: 'no', exitCode: 2, timedOut: false, aborted: false } : exec(o),
    });
    writeFileSync(join(root, 'package.json'), '{}');
    const r = await jobs.run(
      payload({
        suites: [{ name: 'e2e', cwd: 'e2e', kind: 'playwright', prepareCmd: ['pnpm', 'run', 'build'] }],
      }),
    );
    expect(r.summary?.verdict).toBe('incomplete');
    expect(r.summary?.prepare.some((s) => s.status === 'failed')).toBe(true);
    expect(r.summary?.counts.passed).toBe(0);
  });

  it('answers no_suite when the repository has no end-to-end suite', async () => {
    const r = await make().run(payload({ suites: [] }));
    expect(r.summary?.verdict).toBe('no_suite');
  });

  it('answers not_run when the commit cannot be checked out', async () => {
    const r = await make({ checkout: async () => ({ refused: 'commit_unavailable' }) as never }).run(
      payload(),
    );
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'checkout' });
  });
});
