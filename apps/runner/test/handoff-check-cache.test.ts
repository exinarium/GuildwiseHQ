import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CheckEvidence, IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type CheckLaunch, forgetCheckResultsIn, runHandoffChecks } from '../src/checks/run.ts';
import { IpcServer } from '../src/ipc/server.ts';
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

describe('GWP-879: a refused check runs again without an empty commit', () => {
  const launch = async (argv: string[]): Promise<CheckLaunch> => ({
    cmd: argv[0] as string,
    args: argv.slice(1),
    env: { PATH: process.env.PATH ?? '' },
  });
  const setup = (script: (counter: string) => string) => {
    const worktree = tmp('aom-cache-wt-');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, 'src', 'a.ts'), 'x\n');
    const counter = join(tmp('aom-cache-count-'), 'n');
    writeFileSync(counter, '');
    const suite = IntegrationSuiteSchema.parse({
      name: 'typecheck 2',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      kind: 'check',
      cmd: ['sh', '-c', script(counter)],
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
    return { worktree, shift, run, runs };
  };

  it('a check that failed without naming a file (error) is not cached: the next handoff runs it again', async () => {
    const { shift, run, runs } = setup(
      (counter) => `echo x >> '${counter}'; echo 'an install was made inside core/'; exit 1`,
    );
    const first = await run();
    expect(first.evidence[0]?.status).toBe('error');
    expect(runs()).toBe(1);
    expect(shift.checkCache.size).toBe(0);
    const second = await run();
    expect(second.evidence[0]?.status).toBe('error');
    expect(runs()).toBe(2);
    // a result from this run, not from the cache: no rerun hint
    expect(second.refusal).not.toContain('aom checks rerun');
  });

  it('a cached refusal says so and names `aom checks rerun`; dropping the cache gives a fresh result at the same head', async () => {
    const { worktree, shift, run, runs } = setup(
      (counter) =>
        `echo x >> '${counter}'; if [ -d ignored/x ]; then echo 'src/a.ts(1,1): error TS2322: duplicate React'; exit 1; fi; exit 0`,
    );
    mkdirSync(join(worktree, 'ignored', 'x'), { recursive: true });
    const first = await run();
    expect(first.evidence[0]?.status).toBe('failed');
    expect(first.refusal).not.toContain('aom checks rerun');
    // the stray ignored folder is removed by hand: no commit, the head is the same
    rmSync(join(worktree, 'ignored'), { recursive: true, force: true });
    const second = await run();
    expect(runs()).toBe(1);
    expect(second.evidence[0]?.status).toBe('failed');
    expect(second.refusal).toContain(
      '"typecheck 2" refused with a result from an earlier run at this commit',
    );
    expect(second.refusal).toContain('`aom checks rerun`');
    expect(second.refusal).toContain('Never make an empty commit');
    // the key that decides whether the card gets the refusal reads like the fresh refusal, without the cache note
    expect(first.refusalKey).toBe(first.refusal);
    expect(second.refusalKey).toBe(first.refusal);
    expect(second.refusalKey).not.toBe(second.refusal);
    // what `aom checks rerun` does
    forgetCheckResultsIn([shift], worktree);
    const third = await run();
    expect(runs()).toBe(2);
    expect(third.evidence[0]?.status).toBe('passed');
    expect(third.blocking).toHaveLength(0);
  });
});

describe('ShiftSupervisor checksRerun (aom checks rerun)', () => {
  const setup = () => {
    const paths = runnerPaths(tmp());
    mkdirSync(paths.logs, { recursive: true });
    const sup = new ShiftSupervisor({ paths, adapters: new Map(), ipc: new IpcServer() } as never);
    const a = { msg: { shiftId: 's-a' }, worktree: { path: '/w/a' }, checkCache: filled() } as Record<
      string,
      unknown
    > & { checkCache: Cache };
    const b = { msg: { shiftId: 's-b' }, worktree: { path: '/w/b' }, checkCache: filled() };
    const active = (sup as unknown as { active: Map<string, unknown> }).active;
    active.set('s-a', a);
    active.set('s-b', b);
    const call = (s: unknown) =>
      (sup as unknown as { checksRerun(s: unknown): { ok: boolean; error?: string } }).checksRerun(s);
    return { a, b, call };
  };

  it('drops the cache of the shift worktree and keeps the other worktree', () => {
    const { a, b, call } = setup();
    const [oldA, oldB] = [a.checkCache, b.checkCache];
    expect(call(a)).toMatchObject({
      ok: true,
      result: { message: expect.stringContaining('runs every check again') },
    });
    expect(a.checkCache).not.toBe(oldA);
    expect(a.checkCache.size).toBe(0);
    expect(b.checkCache).toBe(oldB);
    expect(b.checkCache.size).toBe(1);
  });

  it('is refused while the checks are running, and keeps the cache', () => {
    const { a, call } = setup();
    a.checksRunning = true;
    const old = a.checkCache;
    expect(call(a)).toMatchObject({ ok: false, error: expect.stringContaining('running now') });
    expect(a.checkCache).toBe(old);
    a.checksRunning = false;
    a.checksInFlight = { headSha: 'x' };
    expect(call(a)).toMatchObject({ ok: false });
    expect(a.checkCache).toBe(old);
  });

  it('a shift without a worktree has no handoff checks', () => {
    const { call } = setup();
    expect(call({ msg: { shiftId: 's-c' } })).toMatchObject({
      ok: false,
      error: expect.stringContaining('no card worktree'),
    });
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
      (
        sup as unknown as { devopsInstall(s: unknown, p: Record<string, unknown>): Promise<unknown> }
      ).devopsInstall(s, { tool: 'pnpm', action: 'install' });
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
