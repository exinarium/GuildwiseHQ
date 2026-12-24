import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CheckEvidence, IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { IpcServer } from '../src/ipc/server.ts';
import { type CheckLaunch, forgetCheckResultsIn, runHandoffChecks } from '../src/checks/run.ts';
import { runnerPaths } from '../src/paths.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/** A package install in a worktree drops the cached handoff check results of the shifts there, and only theirs. */

cleanupTmp();

type Cache = Map<string, { evidence: CheckEvidence; log: string }>;
const entry = { evidence: { name: 'lint' } as unknown as CheckEvidence, log: '/l' };
const filled = (): Cache => new Map([['k', entry]]);

describe('forgetCheckResultsIn', () => {
  it('gives every shift in the worktree a new empty map; another worktree keeps its own', () => {
    const a1 = { worktree: { path: '/w/a' }, checkCache: filled() };
    const a2 = { worktree: { path: '/w/a/' }, checkCache: filled() };
    const b = { worktree: { path: '/w/b' }, checkCache: filled() };
    const none = { worktree: undefined, checkCache: filled() };
    const [oldA1, oldA2, oldB] = [a1.checkCache, a2.checkCache, b.checkCache];
    expect(forgetCheckResultsIn([a1, a2, b, none], '/w/a')).toBe(2);
    expect(a1.checkCache).not.toBe(oldA1);
    expect(a1.checkCache.size).toBe(0);
    expect(a2.checkCache).not.toBe(oldA2);
    expect(a2.checkCache.size).toBe(0);
    expect(b.checkCache).toBe(oldB);
    expect(b.checkCache.get('k')).toBe(entry);
    expect(none.checkCache.size).toBe(1);
    // the old map is replaced, not cleared: a run in flight writing into it does not reach the new one
    expect(oldA1.size).toBe(1);
  });
});

describe('the next handoff after an install runs the checks again', () => {
  it('a cached result is reused at the same head until the cache is dropped', async () => {
    const worktree = tmp('aom-cache-wt-');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, 'src', 'a.ts'), 'x\n');
    const counter = join(tmp('aom-cache-count-'), 'n');
    writeFileSync(counter, '');
    const suite = IntegrationSuiteSchema.parse({
      name: 'lint',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      kind: 'check',
      cmd: ['sh', '-c', `echo x >> '${counter}'; exit 0`],
    });
    const launch = async (argv: string[]): Promise<CheckLaunch> => ({
      cmd: argv[0] as string,
      args: argv.slice(1),
      env: { PATH: process.env.PATH ?? '' },
    });
    const shift = { worktree: { path: worktree }, checkCache: new Map() as Cache };
    const run = () =>
      runHandoffChecks({
        suites: [suite],
        worktree,
        logDir: join(tmp('aom-cache-log-'), 'checks'),
        changedPaths: ['src/a.ts'],
        headSha: 'abcdef1234567890',
        launch,
        cache: shift.checkCache,
      });
    const runs = () => readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;

    expect((await run()).evidence[0]?.status).toBe('passed');
    expect(runs()).toBe(1);
    await run();
    expect(runs()).toBe(1);
    forgetCheckResultsIn([shift], worktree);
    expect((await run()).evidence[0]?.status).toBe('passed');
    expect(runs()).toBe(2);
  });
});

describe('ShiftSupervisor devopsInstall', () => {
  const shift = (id: string, path: string) => ({
    msg: {
      shiftId: id,
      kind: 'build',
      agent: { agentId: id, isDevops: false, roleKey: 'builder', permissions: { allowedTools: ['edit'] } },
      worktree: { remoteUrlNormalized: 'github.com/o/r' },
    },
    worktree: { path },
    checkCache: filled(),
  });
  const setup = (install: () => Promise<unknown>) => {
    const paths = runnerPaths(tmp());
    mkdirSync(paths.logs, { recursive: true });
    const sup = new ShiftSupervisor({
      paths,
      adapters: new Map(),
      ipc: new IpcServer(),
      devopsInstall: install,
    } as never);
    const a = shift('s-a', '/w/a');
    const b = shift('s-b', '/w/b');
    const active = (sup as unknown as { active: Map<string, unknown> }).active;
    active.set('s-a', a);
    active.set('s-b', b);
    const call = (s: unknown) =>
      (sup as unknown as { devopsInstall(s: unknown, p: Record<string, unknown>): Promise<unknown> }).devopsInstall(
        s,
        { tool: 'pnpm', action: 'install' },
      );
    return { a, b, call };
  };

  it('a finished install drops the cache of the shifts in its worktree, not of the others', async () => {
    const { a, b, call } = setup(async () => ({ ok: true, result: {} }));
    const [oldA, oldB] = [a.checkCache, b.checkCache];
    expect(await call(a)).toMatchObject({ ok: true });
    expect(a.checkCache).not.toBe(oldA);
    expect(a.checkCache.size).toBe(0);
    expect(b.checkCache).toBe(oldB);
    expect(b.checkCache.size).toBe(1);
  });

  it('a failed install drops it too (it may have changed the packages half-way)', async () => {
    const { a, b, call } = setup(async () => {
      throw new Error('install broke');
    });
    const oldB = b.checkCache;
    await expect(call(a)).rejects.toThrow('install broke');
    expect(a.checkCache.size).toBe(0);
    expect(b.checkCache).toBe(oldB);
  });
});
