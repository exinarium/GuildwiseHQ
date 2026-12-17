import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitHostCheck } from '../src/doctor/checks/git-host.ts';
import type { AccessRead } from '../src/forge/github-access.ts';
import { type GhRun, privateGhPaths, privateGitHubDoctorState } from '../src/forge/private-gh.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const conn = (over: Record<string, unknown>) =>
  ({ provider: 'github', host: 'github.com', checkedAt: '2026-12-01T00:00:00.000Z', ...over }) as never;
const ssh = async () => 'ok' as const;

const access = (connected: boolean, login?: string): AccessRead =>
  ({
    kind: 'ok',
    access: {
      version: 1,
      hosts: {
        'github.com': {
          connected,
          ...(login ? { account: { login } } : {}),
          limit: { mode: 'created', repos: [] },
          created: [],
        },
      },
    },
  }) as never;

/** A data dir whose runner gh exists (a placeholder file). */
function withGh(): string {
  const d = tmp('doc-gh-');
  const bin = privateGhPaths(d).bin;
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, '');
  return d;
}

const statusOk: GhRun = async () => ({ exitCode: 0, output: 'Logged in to github.com account sam' });
const statusOut: GhRun = async () => ({ exitCode: 1, output: 'You are not logged into any GitHub hosts.' });
const statusExpired: GhRun = async () => ({
  exitCode: 1,
  output: 'X Failed to log in to github.com: The token in GH_CONFIG_DIR/hosts.yml is invalid.',
});

describe('doctor: github.com through the runner gh', () => {
  it('no access record: null, so the old way decides unchanged', async () => {
    const runs: string[][] = [];
    const run: GhRun = async (_b, a) => {
      runs.push(a);
      return { exitCode: 0, output: '' };
    };
    expect(await privateGitHubDoctorState(tmp('doc-gh-'), run, { kind: 'none' })).toBeNull();
    expect(
      await privateGitHubDoctorState(tmp('doc-gh-'), run, {
        kind: 'ok',
        access: { version: 1, hosts: {} },
      } as never),
    ).toBeNull();
    expect(runs).toEqual([]);
  });

  it('signed in: ok, and the code hosting check is green', async () => {
    const st = await privateGitHubDoctorState(withGh(), statusOk, access(true, 'sam'));
    expect(st).toEqual({ ok: true, detail: 'GitHub connected as sam.' });
    const r = await gitHostCheck({
      connections: [conn({ state: 'not_connected' })],
      remotes: [],
      liveSsh: ssh,
      github: async () => st,
    });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'GitHub connected as sam.' });
  });

  it.each([
    ['gh missing', () => tmp('doc-gh-'), statusOk, true, 'not installed'],
    ['before sign-in or after disconnect', withGh, statusOk, false, 'not signed in'],
    ['signed out under the record', withGh, statusOut, true, 'not signed in'],
    ['sign-in expired', withGh, statusExpired, true, 'sign-in expired'],
  ] as const)('%s: red with the reason', async (_n, dir, run, connected, reason) => {
    const st = await privateGitHubDoctorState(dir(), run, access(connected, 'sam'));
    expect(st?.ok).toBe(false);
    expect(st?.detail).toContain(reason);
    const r = await gitHostCheck({
      connections: [conn({ state: 'connected', account: 'sam' })],
      remotes: [],
      liveSsh: ssh,
      github: async () => st,
    });
    expect(r.record).toMatchObject({ state: 'failed', fixId: 'connect-code-hosting' });
    expect(r.record.detail).toContain(reason);
    expect(r.lines[0]?.ok).toBe(false);
  });

  it('an unreadable record fails closed', async () => {
    const st = await privateGitHubDoctorState(withGh(), statusOk, { kind: 'unreadable', error: 'bad json' });
    expect(st).toMatchObject({ ok: false });
    expect(st?.detail).toContain('not signed in');
  });

  it('a probe that throws is red, not ok', async () => {
    const r = await gitHostCheck({
      connections: [conn({ state: 'connected', account: 'sam' })],
      remotes: [],
      liveSsh: ssh,
      github: async () => {
        throw new Error('boom');
      },
    });
    expect(r.record.state).toBe('failed');
  });

  it('null leaves the existing check as it was', async () => {
    const r = await gitHostCheck({
      connections: [conn({ state: 'connected', account: 'octo' })],
      remotes: [],
      liveSsh: ssh,
      github: async () => null,
    });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'GitHub connected as octo.' });
  });
});
