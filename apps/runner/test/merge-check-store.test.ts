import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeCheckJob, MergeCheckResult } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CgroupFs,
  CgroupTree,
  cpuMax,
  defaultTotals,
  jobMinutesFor,
  resolveLimits,
} from '../src/merge-check/limits.ts';
import { MergeCheckService } from '../src/merge-check/service.ts';
import { JobStore, MERGE_CHECK_MAX_ATTEMPTS } from '../src/merge-check/store.ts';

const SHA = 'a'.repeat(40);
const id = (n: number) => `018f0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const job = (n: number): MergeCheckJob => ({
  jobId: id(n),
  purpose: 'merge',
  projectId: id(900),
  projectKey: 'GWP',
  repo: { id: id(901), name: 'r', remoteUrlNormalized: 'github.com/o/r' },
  base: { branch: 'development', commit: SHA },
  merges: [],
  tests: [
    {
      suite: {
        name: 'unit',
        repoId: id(901),
        cwd: '.',
        cmd: ['true'],
        kind: 'unit',
        timeoutMin: 20,
        destructive: false,
        confirmed: true,
      },
    },
  ],
  testServices: [],
});
const done = (jobId: string): MergeCheckResult => ({
  jobId,
  status: 'done',
  reason: null,
  reasonKind: null,
  tested: null,
  conflict: null,
  suites: [],
  attempts: 1,
  startedAt: Date.now(),
  finishedAt: Date.now(),
  durationMs: 1,
});

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mc-store-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('JobStore', () => {
  it('resumes queued jobs in order after a restart', () => {
    const root = tmp();
    const a = new JobStore(root);
    a.submit(job(1));
    a.submit(job(2));
    a.submit(job(3));
    const b = new JobStore(root);
    b.load();
    expect(b.queued().map((j) => j.jobId)).toEqual([id(1), id(2), id(3)]);
    expect(b.view(id(2))?.position).toBe(1);
  });

  it('starts merge and baseline jobs before an earlier request job, in order inside a class, also after a restart', () => {
    const root = tmp();
    const a = new JobStore(root);
    a.submit({ ...job(1), purpose: 'request' });
    a.submit(job(2));
    a.submit({ ...job(3), purpose: 'request' });
    a.submit({ ...job(4), purpose: 'baseline' });
    const order = [id(2), id(4), id(1), id(3)];
    expect(a.queued().map((j) => j.jobId)).toEqual(order);
    expect(a.view(id(1))?.position).toBe(2);
    expect(a.view(id(2))?.position).toBe(0);
    const b = new JobStore(root);
    b.load();
    expect(b.queued().map((j) => j.jobId)).toEqual(order);
  });

  it('queues a job that was running again with one more attempt and no result', () => {
    const root = tmp();
    const a = new JobStore(root);
    a.submit(job(1));
    expect(a.start(id(1))).toBe(1);
    const b = new JobStore(root);
    const r = b.load();
    expect(r.requeued).toEqual([id(1)]);
    expect(b.view(id(1))).toMatchObject({ state: 'queued', attempts: 1, result: null });
    expect(existsSync(join(root, 'jobs', id(1), 'result.json'))).toBe(false);
    expect(b.start(id(1))).toBe(2);
  });

  it('never writes a result before the end: a half run is never green', () => {
    const root = tmp();
    const a = new JobStore(root);
    a.submit(job(1));
    a.start(id(1));
    expect(existsSync(join(root, 'jobs', id(1), 'result.json'))).toBe(false);
    a.finish(id(1), done(id(1)));
    expect(JSON.parse(readFileSync(join(root, 'jobs', id(1), 'result.json'), 'utf8')).status).toBe('done');
  });

  it('treats an unreadable result as missing and runs the job again', () => {
    const root = tmp();
    const a = new JobStore(root);
    a.submit(job(1));
    a.start(id(1));
    writeFileSync(join(root, 'jobs', id(1), 'result.json'), '{"status":"done"');
    const b = new JobStore(root);
    expect(b.load().requeued).toEqual([id(1)]);
  });

  it(`gives up after ${MERGE_CHECK_MAX_ATTEMPTS} cut attempts with not_run / interrupted`, () => {
    const root = tmp();
    let s = new JobStore(root);
    s.submit(job(1));
    for (let i = 0; i < MERGE_CHECK_MAX_ATTEMPTS; i++) {
      s.start(id(1));
      s = new JobStore(root);
      s.load();
    }
    const v = s.view(id(1));
    expect(v?.state).toBe('done');
    expect(v?.result).toMatchObject({ status: 'not_run', reasonKind: 'interrupted' });
  });

  it('is idempotent by job id and refuses another body under the same id', () => {
    const s = new JobStore(tmp());
    expect('view' in s.submit(job(1))).toBe(true);
    expect('view' in s.submit(job(1))).toBe(true);
    expect(s.submit({ ...job(1), projectKey: 'X' })).toEqual({ conflict: true });
  });

  it('cancels a queued job with a cancelled result', () => {
    const s = new JobStore(tmp());
    s.submit(job(1));
    expect(s.cancelQueued(id(1))).toBe(true);
    expect(s.view(id(1))?.result?.status).toBe('cancelled');
  });

  it('prunes done jobs beyond the keep count', () => {
    const s = new JobStore(tmp());
    for (const n of [1, 2, 3]) {
      s.submit(job(n));
      s.finish(id(n), done(id(n)));
    }
    expect(s.prune(14, 1).sort()).toEqual([id(1), id(2)]);
  });
});

describe('limits', () => {
  it('defaults the totals to half of the cores and a quarter of the memory (at least 4 GB)', () => {
    expect(defaultTotals(16, 64 * 1024 ** 3)).toEqual({ cpus: 8, memoryMb: 16384 });
    expect(defaultTotals(1, 2 * 1024 ** 3)).toEqual({ cpus: 1, memoryMb: 4096 });
  });

  it('gives a job all of the totals and 120 minutes by default, clamps to the totals', () => {
    const t = { cpus: 8, memoryMb: 15000 };
    expect(resolveLimits(undefined, t)).toMatchObject({
      cpus: 8,
      memoryMb: 15000,
      jobMinutes: 120,
      concurrency: 1,
    });
    expect(resolveLimits({ cpus: 64, memoryMb: 99999, concurrency: 9 }, t)).toMatchObject({
      cpus: 8,
      memoryMb: 15000,
      concurrency: 2,
    });
    expect(resolveLimits({ cpus: 2, jobMinutes: 30, pids: -1 }, t)).toMatchObject({
      cpus: 2,
      jobMinutes: 30,
      pids: 4096,
    });
  });

  it('lets a job ask for less time, never more', () => {
    const l = resolveLimits({ jobMinutes: 60 }, { cpus: 2, memoryMb: 4096 });
    expect(jobMinutesFor(l, 10)).toBe(10);
    expect(jobMinutesFor(l, 600)).toBe(60);
    expect(jobMinutesFor(l, undefined)).toBe(60);
  });

  it('writes the job cgroup limits and kills it with cgroup.kill', () => {
    const files = new Map<string, string>();
    const made = new Set<string>();
    const f: CgroupFs = {
      readFileSync: (p) => files.get(p) ?? '',
      writeFileSync: (p, d) => void files.set(p, d),
      mkdirSync: (p) => void made.add(p),
      rmdirSync: (p) => void made.delete(p),
      existsSync: (p) => made.has(p),
    };
    const tree = new CgroupTree('/sys/fs/cgroup/system.slice/x-merge-check.service', f);
    tree.setup(42);
    expect(files.get('/sys/fs/cgroup/system.slice/x-merge-check.service/service/cgroup.procs')).toBe('42');
    expect(files.get('/sys/fs/cgroup/system.slice/x-merge-check.service/cgroup.subtree_control')).toBe(
      '+cpu +memory +pids',
    );
    const g = tree.job(id(1), { cpus: 2, memoryMb: 4096, pids: 100 });
    expect(files.get(`${g.dir}/cpu.max`)).toBe(cpuMax(2));
    expect(files.get(`${g.dir}/memory.max`)).toBe(String(4096 * 1024 * 1024));
    expect(files.get(`${g.dir}/memory.swap.max`)).toBe('0');
    expect(files.get(`${g.dir}/pids.max`)).toBe('100');
    g.remove();
    expect(files.get(`${g.dir}/cgroup.kill`)).toBe('1');
    expect(made.has(g.dir)).toBe(false);
    expect(g.wrap(['bwrap', 'x']).slice(-3)).toEqual([g.dir, 'bwrap', 'x']);
  });
});

describe('MergeCheckService', () => {
  const svc = (root: string, over: Partial<ConstructorParameters<typeof MergeCheckService>[0]> = {}) =>
    new MergeCheckService({
      dataDir: root,
      logsDir: join(root, 'logs'),
      version: '1.0.0',
      packageDir: root,
      run: async (j, o) => ({ ...done(j.jobId), attempts: o.attempts }),
      cleanupLeft: async () => undefined,
      unavailable: () => null,
      health: () => ({ limits: {}, capabilities: {} }),
      ...over,
    });
  const settle = async (s: MergeCheckService, jobId: string) => {
    for (let i = 0; i < 100 && s.store.view(jobId)?.state !== 'done'; i++)
      await new Promise((r) => setTimeout(r, 5));
  };

  it('runs a submitted job and answers its view', async () => {
    const s = svc(tmp());
    const r = await s.handle('POST', '/v1/jobs', job(1));
    expect(r.status).toBe(202);
    await settle(s, id(1));
    const v = await s.handle('GET', `/v1/jobs/${id(1)}`, undefined);
    expect(v.body).toMatchObject({ state: 'done', result: { status: 'done' } });
  });

  it('answers every job not_run / unavailable without limits and never runs it', async () => {
    let ran = false;
    const s = svc(tmp(), {
      unavailable: () => 'no delegated cgroup',
      run: async (j) => {
        ran = true;
        return done(j.jobId);
      },
    });
    await s.handle('POST', '/v1/jobs', job(1));
    await settle(s, id(1));
    expect(ran).toBe(false);
    expect(s.store.view(id(1))?.result).toMatchObject({ status: 'not_run', reasonKind: 'unavailable' });
  });

  it('runs a job cut by a stop again from the start after a restart, cleaning up after it', async () => {
    const root = tmp();
    const first = new JobStore(join(root, 'merge-check'));
    first.submit(job(1));
    first.start(id(1));
    const cleaned: string[] = [];
    const s = svc(root, { cleanupLeft: async (jid) => void cleaned.push(jid) });
    await s.recover();
    await settle(s, id(1));
    expect(cleaned).toEqual([id(1)]);
    expect(s.store.view(id(1))?.result).toMatchObject({ status: 'done', attempts: 2 });
  });

  it('puts the running job back in the queue on stop (an update), never a result', async () => {
    const root = tmp();
    let release: () => void = () => undefined;
    const s = svc(root, {
      run: (j, o) =>
        new Promise((r) => {
          release = () => r({ ...done(j.jobId), suites: [] });
          o.signal.addEventListener('abort', () => release());
        }),
    });
    await s.handle('POST', '/v1/jobs', job(1));
    await new Promise((r) => setTimeout(r, 10));
    await s.stop();
    expect(existsSync(join(root, 'merge-check', 'jobs', id(1), 'result.json'))).toBe(false);
    expect(s.store.view(id(1))?.state).toBe('queued');
  });

  it('refuses an invalid job and an unknown log name', async () => {
    const s = svc(tmp());
    expect((await s.handle('POST', '/v1/jobs', { jobId: 'x' })).status).toBe(400);
    await s.handle('POST', '/v1/jobs', job(1));
    expect((await s.handle('GET', `/v1/jobs/${id(1)}/logs/..%2Fsecret`, undefined)).status).toBe(404);
  });
});
