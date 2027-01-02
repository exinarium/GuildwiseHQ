import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckEvidence } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';
import { afterInstallHint, starterAddAnswer, starterProjectName } from '../src/toolchain/starter-add.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const ID_WEB = 'capacitor-web-game';

type Cache = Map<string, { evidence: CheckEvidence; log: string }>;
const filled = (): Cache =>
  new Map([['k', { evidence: { name: 'lint' } as unknown as CheckEvidence, log: '/l' }]]);

function shift(
  over: { roleKey?: string; mode?: string; tools?: string[]; worktree?: boolean; kind?: string } = {},
) {
  return {
    msg: {
      shiftId: 's-a',
      kind: over.kind ?? 'card',
      agent: {
        agentId: 'a',
        isDevops: false,
        roleKey: over.roleKey ?? 'builder',
        permissions: { allowedTools: over.tools ?? ['edit'] },
      },
      worktree: { remoteUrlNormalized: 'github.com/o/farm-game', mode: over.mode ?? 'write' },
    },
    ...(over.worktree === false ? {} : { worktree: { path: '/w/a' } }),
    identity: { name: 'Pat', email: 'pat@example.com', source: 'test' },
    checkCache: filled(),
  };
}

function setup(
  answer: unknown = { ok: true, result: { status: 'added', exitCode: 0, message: 'm', note: 'n' } },
) {
  const paths = runnerPaths(tmp());
  mkdirSync(paths.logs, { recursive: true });
  const addStarter = vi.fn(async () => answer);
  const sup = new ShiftSupervisor({ paths, adapters: new Map(), ipc: new IpcServer(), addStarter } as never);
  const submit = vi.fn(async () => undefined);
  (sup as unknown as { submit: unknown }).submit = submit;
  const active = (sup as unknown as { active: Map<string, unknown> }).active;
  const call = (s: unknown, params: Record<string, unknown>) => {
    active.set('s-a', s);
    return (
      sup as unknown as {
        starterAddRpc(s: unknown, p: Record<string, unknown>): Promise<Record<string, unknown>>;
      }
    ).starterAddRpc(s, params);
  };
  return { addStarter, submit, call };
}

describe('ShiftSupervisor starter.add', () => {
  it('runs for the builder with the worktree as target and the shift identity, posts the note and drops the checks', async () => {
    const { addStarter, submit, call } = setup();
    const s = shift();
    const old = s.checkCache;
    expect(await call(s, { starter: 'capacitor-web-game' })).toMatchObject({ ok: true });
    expect(addStarter).toHaveBeenCalledWith({
      shiftId: 's-a',
      dir: '/w/a',
      repo: 'github.com/o/farm-game',
      starterId: 'capacitor-web-game',
      identity: { name: 'Pat', email: 'pat@example.com' },
    });
    expect(submit).toHaveBeenCalledWith(s, { kind: 'comment', note: 'n' });
    expect(s.checkCache).not.toBe(old);
    expect(s.checkCache.size).toBe(0);
  });

  it.each([
    ['a reviewer', { roleKey: 'reviewer' }],
    ['a read-only checkout', { mode: 'readonly' }],
    ['a role without edit', { tools: ['read'] }],
    ['a shift without a worktree', { worktree: false }],
    ['a chat shift', { kind: 'ceo' }],
  ])('is refused for %s', async (_l, over) => {
    const { addStarter, call } = setup();
    expect(await call(shift(over), { starter: 'capacitor-web-game' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('for the builder of a card'),
    });
    expect(addStarter).not.toHaveBeenCalled();
  });

  it.each([
    [{ starter: 'capacitor-web-game', path: '/etc' }],
    [{ starter: 'capacitor-web-game', dir: '/tmp' }],
    [{}],
    [{ starter: 3 }],
  ])('refuses parameters other than the one starter name: %j', async (params) => {
    const { addStarter, call } = setup();
    expect(await call(shift(), params)).toMatchObject({
      ok: false,
      error: 'aom starter add takes only the starter name',
    });
    expect(addStarter).not.toHaveBeenCalled();
  });

  it('refuses a name with a path in it, and a starter the catalogue does not allow, before the runner is asked', async () => {
    const { addStarter, call } = setup();
    expect(await call(shift(), { starter: '../x' })).toMatchObject({ ok: false });
    expect(await call(shift(), { starter: 'nextjs' })).toMatchObject({
      ok: false,
      error: expect.stringContaining("'nextjs' cannot be added to an existing repository"),
    });
    expect(addStarter).not.toHaveBeenCalled();
  });

  it('refuses a shift with no commit identity in plain words, before the starter is added', async () => {
    const { addStarter, call } = setup();
    const { identity: _none, ...s } = shift();
    const res = await call(s, { starter: 'capacitor-web-game' });
    expect(res).toMatchObject({
      ok: false,
      error: expect.stringContaining('no commit identity is set for this shift'),
    });
    expect(String(res.error)).toContain('cannot commit the starter');
    expect(String(res.error)).not.toMatch(/\brunner\b/i);
    expect(addStarter).not.toHaveBeenCalled();
  });
});

describe('starter add helpers', () => {
  it('names the project after the repository, else app', () => {
    expect(starterProjectName('github.com/o/farm-game')).toBe('farm-game');
    expect(starterProjectName('github.com/o/Farm-Game.git')).toBe('farm-game');
    expect(starterProjectName('github.com/o/farm_game')).toBe('app');
    expect(starterProjectName(null)).toBe('app');
  });

  it('answers exit 0 for added and present, 1 otherwise, with a card note for added, present and conflict', () => {
    const added = starterAddAnswer('x', {
      status: 'added',
      sha: 'a'.repeat(40),
      added: ['p'],
      kept: [],
      identical: [],
    });
    expect(added.result).toMatchObject({ exitCode: 0, note: expect.stringContaining('a'.repeat(40)) });
    expect(starterAddAnswer('x', { status: 'present', sha: null }).result.exitCode).toBe(0);
    const c = starterAddAnswer('x', { status: 'conflict', paths: ['a'], message: 'm' }).result;
    expect(c).toMatchObject({ exitCode: 1, message: 'm', note: expect.stringContaining('a') });
    expect(starterAddAnswer('x', { status: 'failed', message: 'f' }).result).toEqual({
      status: 'failed',
      exitCode: 1,
      message: 'f',
    });
    expect(
      starterAddAnswer(
        'x',
        { status: 'added', sha: 'b', added: [], kept: [], identical: [] },
        'run aom devops install pnpm',
      ).result.message,
    ).toContain('aom devops install pnpm');
  });

  it('tells the builder to add the store notice when the upload README.md was kept', () => {
    const kept = starterAddAnswer(ID_WEB, {
      status: 'added',
      sha: 'c'.repeat(40),
      added: ['store-check/rules.json', 'package.json'],
      kept: ['README.md'],
      identical: [],
    }).result.message;
    expect(kept).toContain('Kept as they were: README.md.');
    expect(kept).toContain('store notice from store-check/rules.json (report.notice) to README.md');
    const none = starterAddAnswer(ID_WEB, {
      status: 'added',
      sha: 'c'.repeat(40),
      added: ['store-check/rules.json', 'README.md'],
      kept: [],
      identical: [],
    }).result.message;
    expect(none).not.toContain('report.notice');
  });
});

describe('the hint after the install that follows an added starter', () => {
  const repo = () => {
    const dir = tmp('starter-install-');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir });
    git('init', '-q');
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(dir, 'package.json'), '{}\n');
    git('add', '-A');
    git('commit', '-qm', 'start');
    return dir;
  };

  it('says nothing when the install worked and wrote only ignored folders', async () => {
    const dir = repo();
    mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'x', 'i.js'), '1');
    expect(await afterInstallHint(dir, true)).toBeUndefined();
  });

  it('names the files an install changed, and the install command when it failed', async () => {
    const dir = repo();
    writeFileSync(join(dir, 'package.json'), '{"x":1}\n');
    writeFileSync(join(dir, 'new.txt'), 'n');
    const hint = (await afterInstallHint(dir, false)) ?? '';
    expect(hint).toContain('aom devops install pnpm');
    expect(hint).toContain('The install changed 2 files');
    expect(hint).toContain('package.json');
    expect(hint).toContain('new.txt');
  });
});
