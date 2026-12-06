import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CiDefinition, type CiRunPayload, ciFileHash, serializeCiDefinition } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { CI_NO_SANDBOX, CiExecutor, type CiExecutorDeps } from '../src/ci/executor.ts';

const def: CiDefinition = {
  version: 1,
  repo: 'acme/web',
  jobs: [
    { name: 'ok', services: [], secrets: [], steps: [{ name: 'Echo', run: 'echo fine' }] },
    { name: 'bad', services: [], secrets: [], steps: [{ name: 'Fail', run: 'exit 2' }] },
  ],
};
const text = serializeCiDefinition(def);
const SHA = ciFileHash(text);
let n = 0;
const uuid = () => `0b6c9c3e-6e2b-4a8f-9a6e-${String(++n).padStart(12, '0')}`;

function setup(over: Partial<CiExecutorDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-exec-'));
  const vault = join(root, 'vault');
  mkdirSync(join(vault, 'projects', 'acme', 'delivery', 'ci'), { recursive: true });
  writeFileSync(join(vault, 'projects', 'acme', 'delivery', 'ci', 'acme__web.yml'), text);
  const checkoutDir = join(root, 'co');
  mkdirSync(checkoutDir);
  const cleanup = vi.fn(async () => {});
  const checkout = vi.fn(async () => ({ path: checkoutDir, commit: 'a'.repeat(40), cleanup }));
  const spawned: string[][] = [];
  const deps: CiExecutorDeps = {
    root,
    logsDir: join(root, 'logs'),
    vaults: { exclusive: async (_id, fn) => fn(vault), syncNow: async () => undefined },
    findRepo: async () => ({ localPath: root }),
    launcher: { sandboxAvailable: async () => true },
    checkLaunch: async (o) => {
      spawned.push(o.argv);
      expect(o.requireSandbox).toBe(true);
      expect(o.minimalHostEnv).toBe(true);
      expect(o.network).toBe('none');
      return { cmd: o.argv[0] as string, args: o.argv.slice(1), env: { PATH: process.env.PATH ?? '' } };
    },
    secretsFor: () => ({ env: {}, report: [] }),
    servicesUp: async () => ({ env: {}, forwards: [], report: [], down: async () => {} }),
    maxConcurrent: 2,
    checkout: checkout as unknown as CiExecutorDeps['checkout'],
    ...over,
  };
  return { deps, root, checkout, cleanup, spawned };
}

const payload = (over: Partial<CiRunPayload> = {}): CiRunPayload => ({
  runId: uuid(),
  projectId: '11111111-1111-4111-8111-111111111111',
  projectKey: 'ACME',
  repo: {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'acme/web',
    remoteUrlNormalized: 'github.com/acme/web',
    workingBranch: 'development',
  },
  commit: 'a'.repeat(40),
  vault: { vaultId: 'v1', storage: 'local', folder: 'projects/acme' },
  vaultCommit: null,
  path: 'ci/acme__web.yml',
  sha256: SHA,
  grants: [],
  ...over,
});

describe('CiExecutor', () => {
  it('runs the approved jobs on the commit and records each one', async () => {
    const { deps, cleanup } = setup();
    const r = await new CiExecutor(deps).run(payload());
    expect(r.outcome).toBe('failed');
    expect(r.error).toBeNull();
    expect(r.jobs.map((j) => [j.name, j.status])).toEqual([
      ['ok', 'passed'],
      ['bad', 'failed'],
    ]);
    expect(r.jobs[1]?.failingStep?.name).toBe('Fail');
    expect(cleanup).toHaveBeenCalled();
  });

  it('without the sandbox: a run error, nothing checked out or spawned', async () => {
    const { deps, checkout, spawned } = setup({ launcher: { sandboxAvailable: async () => false } });
    const r = await new CiExecutor(deps).run(payload());
    expect(r.outcome).toBe('error');
    expect(r.error).toBe(CI_NO_SANDBOX);
    expect(checkout).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });

  it('a hash that is not the approved one: a run error, nothing runs', async () => {
    const { deps, spawned } = setup();
    const r = await new CiExecutor(deps).run(payload({ sha256: 'f'.repeat(64) }));
    expect(r.outcome).toBe('error');
    expect(r.error).toContain('not the approved version');
    expect(spawned).toHaveLength(0);
  });

  it('a commit missing after the fetch: a run error that names it', async () => {
    const { deps } = setup({
      checkout: (async () => ({ refused: 'commit_unavailable' })) as unknown as CiExecutorDeps['checkout'],
    });
    const r = await new CiExecutor(deps).run(payload());
    expect(r.outcome).toBe('error');
    expect(r.error).toBe('commit aaaaaaa is not in acme/web');
  });

  it('replays result.json for a redelivered run id, and answers interrupted after a restart', async () => {
    const { deps, spawned } = setup();
    const p = payload();
    const first = await new CiExecutor(deps).run(p);
    const count = spawned.length;
    const again = await new CiExecutor(deps).run(p);
    expect(again).toEqual(first);
    expect(spawned).toHaveLength(count);

    const q = payload();
    mkdirSync(join(deps.root, 'ci', q.runId), { recursive: true });
    writeFileSync(join(deps.root, 'ci', q.runId, 'started.json'), '{}');
    const r = await new CiExecutor(deps).run(q);
    expect(r.outcome).toBe('error');
    expect(r.error).toContain('interrupted');
  });

  it('runs two at once and the third waits for a free slot', async () => {
    const releases: Array<() => void> = [];
    let peak = 0;
    let now = 0;
    const exec = new CiExecutor({
      ...setup().deps,
      launcher: {
        sandboxAvailable: () =>
          new Promise<boolean>((r) => {
            now++;
            peak = Math.max(peak, now);
            releases.push(() => {
              now--;
              r(false);
            });
          }),
      },
      maxConcurrent: 2,
    });
    const runs = [exec.run(payload()), exec.run(payload()), exec.run(payload())];
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(exec.active()).toBe(2);
    expect(exec.inFlight()).toBe(3);
    releases[0]?.();
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[1]?.();
    releases[2]?.();
    await Promise.all(runs);
    expect(peak).toBe(2);
    expect(exec.inFlight()).toBe(0);
  });

  it('sweeps once before the first run, even with two runs at once', async () => {
    const order: string[] = [];
    let finish: (n: number) => void = () => {};
    const sweep = vi.fn(
      () =>
        new Promise<number>((r) => {
          order.push('sweep');
          finish = (n) => {
            order.push('swept');
            r(n);
          };
        }),
    );
    const info = vi.fn();
    const { deps, checkout } = setup({
      sweep,
      launcher: {
        sandboxAvailable: async () => {
          order.push('run');
          return true;
        },
      },
      log: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as CiExecutorDeps['log'],
    });
    const exec = new CiExecutor(deps);
    const runs = [exec.run(payload()), exec.run(payload())];
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['sweep']);
    expect(checkout).not.toHaveBeenCalled();
    finish(3);
    await Promise.all(runs);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['sweep', 'swept', 'run', 'run']);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('removed 3 container(s)'));
    await exec.run(payload());
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('a failed sweep is logged and the run still goes on', async () => {
    const warn = vi.fn();
    const { deps } = setup({
      sweep: async () => {
        throw new Error('daemon gone');
      },
      log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as unknown as CiExecutorDeps['log'],
    });
    const exec = new CiExecutor(deps);
    await expect(exec.prepare()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('CI sweep failed: daemon gone');
    const r = await exec.run(payload());
    expect(r.jobs.map((j) => j.status)).toEqual(['passed', 'failed']);
  });

  it('a sweep that hangs is cut off and the run still goes on', async () => {
    const warn = vi.fn();
    const { deps } = setup({
      sweep: () => new Promise<number>(() => {}),
      sweepTimeoutMs: 10,
      log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as unknown as CiExecutorDeps['log'],
    });
    const r = await new CiExecutor(deps).run(payload());
    expect(r.outcome).toBe('failed');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('CI sweep failed: timed out'));
  });

  it('reports the start when a run leaves the CI queue, and again on a redelivery while it runs', async () => {
    const releases: Array<() => void> = [];
    const sent: Array<{ runId: string; phase: string }> = [];
    const exec = new CiExecutor({
      ...setup().deps,
      launcher: {
        sandboxAvailable: () => new Promise<boolean>((r) => releases.push(() => r(false))),
      },
      maxConcurrent: 1,
      send: (type, p) => {
        expect(type).toBe('ci.progress');
        sent.push(p);
      },
    });
    const a = payload();
    const b = payload();
    const runs = [exec.run(a), exec.run(b)];
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    // b waits in the queue: only a started
    expect(sent).toEqual([{ runId: a.runId, phase: 'started' }]);
    // a redelivery of a (a reconnect) repeats its start; one of b, still queued, does not
    void exec.run(a);
    void exec.run(b);
    expect(sent).toEqual([
      { runId: a.runId, phase: 'started' },
      { runId: a.runId, phase: 'started' },
    ]);
    releases[0]?.();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(sent.at(-1)).toEqual({ runId: b.runId, phase: 'started' });
    releases[1]?.();
    await Promise.all(runs);
    expect(sent).toHaveLength(3);
  });
});
