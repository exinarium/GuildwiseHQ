import type {
  MergeCheckJobInput,
  MergeCheckJobView,
  MergeCheckProgressPayload,
  MergeCheckResult,
  MergeCheckRunPayload,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { cloneTreeOf, MergeCheckCommands, type MergeCheckService } from '../src/merge-check/command.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

const JOB = '019e3f6a-7b1c-7a2d-8c3e-0123456789d1';
const BASE = 'a'.repeat(40);
const TIP = 'b'.repeat(40);

const payload = (commit?: string): MergeCheckRunPayload => ({
  job: {
    jobId: JOB,
    purpose: 'merge',
    projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789e1',
    projectKey: 'TOY',
    repo: { id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', name: 'toy', remoteUrlNormalized: 'example.org/toy' },
    base: { branch: 'main', ...(commit ? { commit } : {}) },
    merges: [{ ref: 'TOY-1', branch: 'aom/toy-1', commit: 'c'.repeat(40) }],
    tests: [{ suite: { name: 'unit', cmd: 'npm test' } as never }],
    testServices: [],
  },
});

const result = (over: Partial<MergeCheckResult> = {}): MergeCheckResult => ({
  jobId: JOB,
  status: 'done',
  reason: null,
  reasonKind: null,
  tested: {
    base: TIP,
    merges: [{ ref: 'TOY-1', commit: 'c'.repeat(40) }],
    commit: 'd'.repeat(40),
    tree: 'e'.repeat(40),
  },
  conflict: null,
  suites: [],
  attempts: 1,
  startedAt: 1,
  finishedAt: 2,
  durationMs: 1,
  ...over,
});

/** A service whose job moves queued -> running -> done, one step per poll. */
class FakeService implements MergeCheckService {
  submitted: MergeCheckJobInput[] = [];
  cancelled: string[] = [];
  views: MergeCheckJobView[] = [];
  known = false;
  down = false;
  logTexts: Record<string, string> = {};
  constructor(private readonly final: MergeCheckResult) {}
  private view(state: MergeCheckJobView['state']): MergeCheckJobView {
    return {
      jobId: JOB,
      state,
      position: state === 'queued' ? 0 : null,
      acceptedAt: 1,
      startedAt: state === 'queued' ? null : 1,
      attempts: 1,
      result: state === 'done' ? this.final : null,
    };
  }
  async get(): Promise<MergeCheckJobView | null> {
    if (this.down) throw new Error('connect ENOENT');
    if (!this.known) return null;
    return this.views.shift() ?? this.view('done');
  }
  async submit(job: MergeCheckJobInput): Promise<MergeCheckJobView> {
    if (this.down) throw new Error('connect ENOENT');
    this.submitted.push(job);
    this.known = true;
    this.views = [this.view('running')];
    return this.view('queued');
  }
  async cancel(id: string) {
    this.cancelled.push(id);
    return true;
  }
  async logs(_id: string, name: string) {
    return this.logTexts[name] ?? null;
  }
}

const commands = (service: MergeCheckService, progress: MergeCheckProgressPayload[] = []) =>
  new MergeCheckCommands({
    service,
    originTip: async () => ({ sha: TIP }),
    treeOf: async (_r, c) => (c === TIP ? 'f'.repeat(40) : null),
    progress: (p) => progress.push(p),
    waitMs: 1,
    sleep: async () => {},
  });

describe('mergecheck.run', () => {
  it("submits the job on origin's tip, reports the start once and answers with the base tree", async () => {
    const s = new FakeService(result());
    const progress: MergeCheckProgressPayload[] = [];
    const r = await commands(s, progress).run(payload());
    expect(s.submitted).toHaveLength(1);
    expect(s.submitted[0]?.base).toEqual({ branch: 'main', commit: TIP });
    expect(progress).toEqual([{ jobId: JOB, phase: 'started' }]);
    expect(r).toMatchObject({ status: 'done', baseTree: 'f'.repeat(40), logs: [] });
  });

  it('keeps a given base commit (baseline and confirm jobs)', async () => {
    const s = new FakeService(result());
    await commands(s).run(payload(BASE));
    expect(s.submitted[0]?.base.commit).toBe(BASE);
  });

  it('a redelivered command finds the job and never submits it again', async () => {
    const s = new FakeService(result());
    s.known = true;
    const r = await commands(s).run(payload());
    expect(s.submitted).toHaveLength(0);
    expect(r.status).toBe('done');
  });

  it('adds the logs of failed suites, keeping the tail', async () => {
    const failed = {
      name: 'unit',
      outcome: 'failed' as const,
      reason: null,
      passed: 1,
      failed: 1,
      log: 'unit.log',
    };
    const s = new FakeService(
      result({
        suites: [failed, { ...failed, name: 'web', outcome: 'passed', failed: 0, log: 'web.log' }] as never,
      }),
    );
    s.logTexts = { 'unit.log': 'x'.repeat(10) + 'END', 'web.log': 'passing' };
    const r = await commands(s).run(payload());
    expect(r.logs).toEqual([{ suite: 'unit', text: 'xxxxxxxxxxEND' }]);
  });

  it('a service that is not there is an answer: not_run, unavailable', async () => {
    const s = new FakeService(result());
    s.down = true;
    const r = await commands(s).run(payload());
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'unavailable', tested: null, baseTree: null });
  });

  it("origin's tip that cannot be read is not_run, checkout; nothing is submitted", async () => {
    const s = new FakeService(result());
    const c = new MergeCheckCommands({
      service: s,
      originTip: async () => ({ why: 'offline' }),
      treeOf: async () => null,
      progress: () => {},
    });
    const r = await c.run(payload());
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'checkout' });
    expect(s.submitted).toHaveLength(0);
  });

  it('a service that stops answering while polling gives up after the retries', async () => {
    const s = new FakeService(result());
    let polls = 0;
    const flaky: MergeCheckService = {
      ...s,
      submit: (j) => s.submit(j),
      cancel: (id) => s.cancel(id),
      logs: (id, n) => s.logs(id, n),
      get: async () => {
        polls++;
        if (polls === 1) return null;
        throw new Error('socket closed');
      },
    };
    const r = await commands(flaky).run(payload());
    expect(r).toMatchObject({ status: 'not_run', reasonKind: 'unavailable' });
  });

  it('mergecheck.cancel withdraws the job', async () => {
    const s = new FakeService(result());
    expect(await commands(s).cancel(JOB)).toEqual({ cancelled: true });
    expect(s.cancelled).toEqual([JOB]);
  });
});

describe("the runner's treeOf, on a real clone", () => {
  it('reads the tree of a commit, not the commit itself', async () => {
    const repo = makeRepo();
    const head = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const tree = sh(repo.clone, 'git', ['rev-parse', 'HEAD^{tree}']);
    const treeOf = cloneTreeOf(async (n) =>
      n === repo.remoteNormalized ? { localPath: repo.clone } : undefined,
    );
    expect(tree).not.toBe(head);
    expect(await treeOf(repo.remoteNormalized, head)).toBe(tree);
  });

  it('is null for a commit the clone does not have, or a repository without a clone', async () => {
    const repo = makeRepo();
    const head = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const treeOf = cloneTreeOf(async (n) =>
      n === repo.remoteNormalized ? { localPath: repo.clone } : undefined,
    );
    expect(await treeOf(repo.remoteNormalized, '0'.repeat(40))).toBeNull();
    expect(await treeOf('example.org/elsewhere', head)).toBeNull();
  });

  it('answers mergecheck.run with the real tree of the tested base', async () => {
    const repo = makeRepo();
    const head = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const tree = sh(repo.clone, 'git', ['rev-parse', 'HEAD^{tree}']);
    const done = result();
    const s = new FakeService({ ...done, tested: done.tested ? { ...done.tested, base: head } : null });
    const c = new MergeCheckCommands({
      service: s,
      originTip: async () => ({ sha: head }),
      treeOf: cloneTreeOf(async () => ({ localPath: repo.clone })),
      progress: () => {},
      waitMs: 1,
      sleep: async () => {},
    });
    const r = await c.run(payload());
    expect(r).toMatchObject({ status: 'done', baseTree: tree });
  });
});
