import type { AppChecks, AppStatus, PreflightCheck } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import { parsePasskeyLine, passkeyCommand } from '../src/core/passkey-setup.ts';
import { passkeyWords } from '../src/core/words.ts';

const rec = (id: string, state: PreflightCheck['state'], fixId?: string): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} says ${state}`,
  state,
  ...(fixId ? { fixId } : {}),
});
const STATUS: AppStatus = {
  version: '1.12.0',
  instance: null,
  runnerUser: 'guildwise-runner',
  paired: true,
  computerName: 'desk',
  organizations: [{ name: 'Acme', connected: true }],
};
const checks = (passkey: 'ok' | 'needs_you'): AppChecks => ({
  report: {
    version: 1,
    checks: [
      rec('sandbox', 'ok'),
      rec('approval-passkey', passkey, passkey === 'ok' ? undefined : 'create-approval-passkey'),
    ],
  },
  fixes: {},
});
const URL = 'http://localhost:4455/#passkey-new=abcdefghijkl';
const line = (o: object) => JSON.stringify(o);

function setup(
  run: (onLine: (l: string) => void) => Promise<number | null>,
  os: 'win32' | 'linux' = 'win32',
) {
  let current = checks('needs_you');
  const openUrl = vi.fn();
  const runPasskey = vi.fn(async (_c: unknown, onLine: (l: string) => void) => run(onLine));
  const deps: ControllerDeps = {
    os,
    adminTool: 'x',
    elevate: vi.fn(),
    readService: vi.fn(async () => ({ state: 'running' as const })),
    api: () => ({
      status: async () => STATUS,
      checks: async () => current,
      fix: async () => [],
      pair: async () => ({ ok: true, detail: '' }),
    }),
    prepareInstall: vi.fn(),
    readProgress: vi.fn(),
    runPasskey,
    openUrl,
  };
  const c = new Controller(deps);
  const step = () => c.get().view.steps.find((s) => s.step === 'passkey');
  return { c, openUrl, runPasskey, step, runnerSaysOk: () => (current = checks('ok')) };
}

describe('approval passkey row', () => {
  it('empty: the drawn sentence and the Create button; nothing runs yet', async () => {
    const t = setup(async () => 0);
    await t.c.refresh();
    expect(t.step()).toMatchObject({
      state: 'needs_you',
      detail: 'Windows Hello signs your approvals. Replaces pairing codes and fingerprints.',
      button: 'create-passkey',
    });
    expect(passkeyWords.create('win32')).toBe('Create with Windows Hello');
    expect(passkeyWords.create('darwin')).toBe('Create with Touch ID');
    expect(t.runPasskey).not.toHaveBeenCalled();
  });

  it('waiting: opens the link once in the browser and shows the waiting words, then opened', async () => {
    let release: (n: number) => void = () => {};
    const t = setup(
      (onLine) =>
        new Promise((r) => {
          release = r;
          onLine(line({ state: 'waiting', url: URL, expiresAt: 'x' }));
        }),
    );
    await t.c.refresh();
    const p = t.c.createPasskey();
    expect(t.openUrl).toHaveBeenCalledWith(URL);
    expect(t.step()).toMatchObject({ state: 'running', detail: passkeyWords.waiting });
    expect(t.step()?.button).toBeUndefined();
    expect(t.runPasskey.mock.calls[0]?.[0]).toMatchObject({
      file: 'wsl.exe',
      args: expect.arrayContaining(['approvals', 'passkey', 'add', '--json', '--name', 'desk']),
    });
    await t.c.createPasskey(); // a second press while waiting does nothing
    expect(t.runPasskey).toHaveBeenCalledTimes(1);
    release(0);
    await p;
  });

  it('done: the line is ok with the passkey name', async () => {
    const t = setup(async (onLine) => {
      onLine(line({ state: 'waiting', url: URL }));
      onLine(line({ state: 'opened' }));
      onLine(line({ state: 'done', credentialId: 'abc', name: 'desk' }));
      return 0;
    });
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.step()).toMatchObject({ state: 'ok', detail: passkeyWords.done('desk') });
    expect(t.c.get().passkey.state).toBe('done');
  });

  it.each([
    ['cancelled', 'The passkey was cancelled. Nothing was saved.'],
    ['expired', 'The passkey took too long. Nothing was saved.'],
    ['timed_out', 'The passkey took too long. Nothing was saved.'],
    ['no_authenticator', 'This computer has no passkey to use. Nothing was saved.'],
    ['refused', 'The passkey was refused. Nothing was saved.'],
  ])('failed (%s): shows the words and Try again; a retry runs the command again', async (reason, words) => {
    let n = 0;
    const t = setup(async (onLine) => {
      n++;
      onLine(line({ state: 'waiting', url: URL }));
      if (n === 1) {
        onLine(line({ state: 'failed', reason }));
        return 2;
      }
      onLine(line({ state: 'done', name: 'desk' }));
      return 0;
    });
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.step()).toMatchObject({ state: 'failed', button: 'try-again', callout: { title: words } });
    await t.c.createPasskey();
    expect(t.runPasskey).toHaveBeenCalledTimes(2);
    expect(t.step()?.state).toBe('ok');
  });

  it('a command that cannot run, or ends silently, fails; nothing is marked done', async () => {
    const t = setup(async () => null);
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.step()).toMatchObject({ state: 'failed', button: 'try-again' });
    expect(t.c.get().passkey).toEqual({ state: 'failed', reason: 'unavailable' });
  });

  it('never opens a link that is not the runner page on localhost', async () => {
    const t = setup(async (onLine) => {
      onLine(line({ state: 'waiting', url: 'https://evil.example/#passkey-new=abcdefghijkl' }));
      return 2;
    });
    await t.c.refresh();
    await t.c.createPasskey();
    expect(t.openUrl).not.toHaveBeenCalled();
  });

  it('the runner reporting ok (a passkey on file) keeps the row ok with no button', async () => {
    const t = setup(async () => 0);
    t.runnerSaysOk();
    await t.c.refresh();
    expect(t.step()).toMatchObject({ state: 'ok' });
    expect(t.step()?.button).toBeUndefined();
  });
});

describe('passkey helpers', () => {
  it('parses the runner state lines and skips others', () => {
    expect(parsePasskeyLine(line({ state: 'opened' }))).toEqual({ state: 'opened' });
    expect(parsePasskeyLine(line({ state: 'failed', reason: 'cancelled' }))).toEqual({
      state: 'failed',
      reason: 'cancelled',
    });
    expect(parsePasskeyLine('not json')).toBeNull();
    expect(parsePasskeyLine(line({ state: 'other' }))).toBeNull();
  });
  it('runs the runner CLI as the runner account, not the person', () => {
    const args = ['approvals', 'passkey', 'add', '--json', '--name', 'desk'];
    const bin = '/home/guildwise-runner/.local/bin/guildwise-runner';
    expect(passkeyCommand('linux', 'desk')).toEqual({
      file: 'pkexec',
      args: ['--user', 'guildwise-runner', bin, ...args],
    });
    expect(passkeyCommand('darwin', 'desk')).toEqual({
      file: '/usr/bin/sudo',
      args: ['-u', 'guildwise-runner', '-H', '/Users/guildwise-runner/.local/bin/guildwise-runner', ...args],
    });
    expect(passkeyCommand('win32', 'desk')).toEqual({
      file: 'wsl.exe',
      args: ['-d', 'guildwise-runner', '-u', 'guildwise-runner', '--', bin, ...args],
    });
  });
});
