import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { githubAccessRefusal } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accessFacts,
  applyAccessChange,
  memoryAccessStore,
  recordDisconnect,
  recordSignIn,
  widensLimit,
} from '../src/forge/github-access.ts';
import { githubDoctorLine, privateGhPaths } from '../src/forge/private-gh.ts';
import { boundCommitAs } from '../src/forge/repo-limit.ts';
import { resolveCommitIdentity, setGitHubIdentity } from '../src/git/identity.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };

function bareRepo(): string {
  const d = tmp('gh-id-');
  execFileSync('git', ['init', '-q', d]);
  return d;
}

beforeEach(() => {
  const g = join(tmp('gh-id-global-'), 'gitconfig');
  writeFileSync(g, '');
  process.env.GIT_CONFIG_GLOBAL = g;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});
afterEach(() => {
  setGitHubIdentity(null);
  if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved.global;
  if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
});

const PROFILE = { name: 'Sam Lee', email: '42+samlee@users.noreply.github.com' };

describe('Commit as from the GitHub profile (lowest level)', () => {
  it('is used only when nothing else is set', async () => {
    const d = bareRepo();
    expect(await resolveCommitIdentity(d)).toBeNull();
    setGitHubIdentity(() => PROFILE);
    expect(await resolveCommitIdentity(d)).toEqual({ ...PROFILE, source: 'github' });
  });

  it('never overrides the repository identity', async () => {
    const d = bareRepo();
    execFileSync('git', ['-C', d, 'config', 'user.name', 'Repo Person']);
    execFileSync('git', ['-C', d, 'config', 'user.email', 'repo@example.test']);
    setGitHubIdentity(() => PROFILE);
    expect(await resolveCommitIdentity(d)).toEqual({
      name: 'Repo Person',
      email: 'repo@example.test',
      source: 'repo',
    });
  });

  it('never overrides the project setting', async () => {
    setGitHubIdentity(() => PROFILE);
    expect(await resolveCommitIdentity(bareRepo(), { name: 'Proj', email: 'proj@example.test' })).toEqual({
      name: 'Proj',
      email: 'proj@example.test',
      source: 'project',
    });
  });

  it('ignores a provider that throws or gives a half identity', async () => {
    const d = bareRepo();
    setGitHubIdentity(() => {
      throw new Error('unreadable');
    });
    expect(await resolveCommitIdentity(d)).toBeNull();
    setGitHubIdentity(() => ({ name: 'x', email: '' }));
    expect(await resolveCommitIdentity(d)).toBeNull();
  });

  it('boundCommitAs gives the profile only while connected; a user value survives disconnect', () => {
    const store = memoryAccessStore();
    expect(boundCommitAs('github.com', store.read())).toBeNull();
    recordSignIn(store, 'github.com', { login: 'samlee', id: 42 }, ['samlee'], PROFILE);
    expect(boundCommitAs('github.com', store.read())).toEqual(PROFILE);
    recordDisconnect(store, 'github.com');
    expect(boundCommitAs('github.com', store.read())).toBeNull();
  });
});

describe('doctor GitHub line', () => {
  const ok = async () => ({ exitCode: 0, output: 'Logged in to github.com' });
  const out = async () => ({ exitCode: 1, output: 'You are not logged into any GitHub hosts.' });
  const expired = async () => ({ exitCode: 1, output: 'The token in /x/hosts.yml is invalid.' });

  function withGh(): string {
    const d = tmp('gh-doc-');
    const p = privateGhPaths(d);
    mkdirSync(join(p.bin, '..'), { recursive: true });
    writeFileSync(p.bin, '');
    return d;
  }

  it('is red "not installed" when the private gh is missing', async () => {
    const r = await githubDoctorLine(tmp('gh-doc-'), ok, { mode: 'private', connected: true });
    expect(r).toEqual({ ok: false, text: expect.stringContaining('not installed') });
  });

  it('is red "not signed in" before sign-in and after disconnect', async () => {
    const d = withGh();
    expect((await githubDoctorLine(d, ok, { mode: 'private', connected: false })).text).toContain(
      'not signed in',
    );
    expect((await githubDoctorLine(d, out, { mode: 'private', connected: true })).text).toContain(
      'not signed in',
    );
  });

  it('is red "sign-in expired" for an invalid token', async () => {
    const r = await githubDoctorLine(withGh(), expired, { mode: 'private', connected: true });
    expect(r).toEqual({ ok: false, text: 'GitHub: sign-in expired' });
  });

  it('is green with the login after sign-in, and checks only the private config', async () => {
    const d = withGh();
    const seen: Record<string, string>[] = [];
    const r = await githubDoctorLine(
      d,
      async (_b, _a, env) => {
        seen.push(env);
        return { exitCode: 0, output: '' };
      },
      { mode: 'private', connected: true, login: 'samlee' },
    );
    expect(r).toEqual({ ok: true, text: 'GitHub · samlee' });
    expect(seen[0]?.GH_CONFIG_DIR).toBe(privateGhPaths(d).configDir);
    expect(seen[0]?.GH_TOKEN).toBeUndefined();
  });

  it('reports the old way in legacy mode', async () => {
    expect((await githubDoctorLine(tmp('gh-doc-'), ok, { mode: 'legacy', connected: false })).ok).toBe(true);
  });
});

describe('github.access changes (limit and default owner)', () => {
  const signedIn = () => {
    const store = memoryAccessStore();
    recordSignIn(store, 'github.com', { login: 'samlee', id: 42 }, ['samlee', 'pawsome'], PROFILE);
    return store;
  };

  it('sets the limit and an owner the sign-in can see, and reports the facts', () => {
    const store = signedIn();
    const r = applyAccessChange(store, 'github.com', {
      limit: { mode: 'chosen', repos: ['samlee/app'] },
      defaultOwner: 'pawsome',
    });
    expect(r).toMatchObject({ ok: true, widened: true });
    expect(accessFacts(store.read())).toEqual({
      limit: { mode: 'chosen', repos: ['samlee/app'] },
      createdCount: 0,
      defaultOwner: 'pawsome',
      owners: ['samlee', 'pawsome'],
      commitAs: { ...PROFILE, source: 'profile' },
      connectedVia: 'private',
      confirmed: true,
    });
    expect(JSON.stringify(accessFacts(store.read()))).not.toMatch(/token/i);
  });

  it('refuses an owner outside the sign-in and any change while not connected', () => {
    const store = signedIn();
    expect(applyAccessChange(store, 'github.com', { defaultOwner: 'someone-else' })).toMatchObject({
      ok: false,
    });
    recordDisconnect(store, 'github.com');
    expect(applyAccessChange(store, 'github.com', { limit: { mode: 'all', repos: [] } })).toEqual({
      ok: false,
      error: 'GitHub is not connected on this computer.',
    });
    expect(
      applyAccessChange(memoryAccessStore(), 'github.com', { limit: { mode: 'all', repos: [] } }).ok,
    ).toBe(false);
  });

  it('each refusal sentence maps to a reason the page can show in plain words, and widening is not refused', () => {
    const store = signedIn();
    const owner = applyAccessChange(store, 'github.com', { defaultOwner: 'someone-else' });
    expect(owner.ok ? null : githubAccessRefusal(owner.error)).toBe('unknown_owner');
    const widened = applyAccessChange(store, 'github.com', { limit: { mode: 'all', repos: [] } });
    expect(widened.ok).toBe(true);
    recordDisconnect(store, 'github.com');
    const off = applyAccessChange(store, 'github.com', { limit: { mode: 'all', repos: [] } });
    expect(off.ok ? null : githubAccessRefusal(off.error)).toBe('not_connected');
  });

  it('narrowing is not widening', () => {
    expect(widensLimit({ mode: 'all', repos: [] }, { mode: 'created', repos: [] })).toBe(false);
    expect(
      widensLimit(
        { mode: 'chosen', repos: [{ fullName: 'a/b' }] },
        { mode: 'chosen', repos: [{ fullName: 'A/B' }] },
      ),
    ).toBe(false);
    expect(widensLimit({ mode: 'chosen', repos: [] }, { mode: 'chosen', repos: [{ fullName: 'a/c' }] })).toBe(
      true,
    );
  });

  it('no record means no facts (legacy mode)', () => {
    expect(accessFacts({ kind: 'none' })).toBeUndefined();
  });

  it('confirms only when the change carries both the limit and the default owner, and says so in the facts', () => {
    const store = signedIn();
    expect(accessFacts(store.read())?.confirmed).toBe(false);
    applyAccessChange(store, 'github.com', { limit: { mode: 'all', repos: [] } });
    expect(accessFacts(store.read())?.confirmed).toBe(false);
    applyAccessChange(store, 'github.com', { defaultOwner: 'pawsome' });
    expect(accessFacts(store.read())?.confirmed).toBe(false);
    applyAccessChange(store, 'github.com', {
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'pawsome',
    });
    expect(accessFacts(store.read())?.confirmed).toBe(true);
  });

  it('saving the same answers again keeps it confirmed', () => {
    const store = signedIn();
    const change = { limit: { mode: 'chosen' as const, repos: ['samlee/app'] }, defaultOwner: 'samlee' };
    applyAccessChange(store, 'github.com', change);
    applyAccessChange(store, 'github.com', change);
    expect(accessFacts(store.read())?.confirmed).toBe(true);
  });

  it('a refused change does not confirm', () => {
    const store = signedIn();
    expect(
      applyAccessChange(store, 'github.com', {
        limit: { mode: 'all', repos: [] },
        defaultOwner: 'someone-else',
      }),
    ).toMatchObject({ ok: false });
    expect(accessFacts(store.read())?.confirmed).toBe(false);
  });

  it('a single-answer change on a confirmed choice does not un-confirm it', () => {
    const store = signedIn();
    applyAccessChange(store, 'github.com', { limit: { mode: 'all', repos: [] }, defaultOwner: 'pawsome' });
    applyAccessChange(store, 'github.com', { limit: { mode: 'created', repos: [] } });
    expect(accessFacts(store.read())).toMatchObject({
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'pawsome',
      confirmed: true,
    });
  });

  it('a re-sign-in keeps the confirmed choice, its limit and its default owner', () => {
    const store = signedIn();
    applyAccessChange(store, 'github.com', {
      limit: { mode: 'chosen', repos: ['samlee/app'] },
      defaultOwner: 'pawsome',
    });
    recordSignIn(store, 'github.com', { login: 'samlee', id: 42 }, ['samlee', 'pawsome'], PROFILE);
    expect(accessFacts(store.read())).toMatchObject({
      limit: { mode: 'chosen', repos: ['samlee/app'] },
      defaultOwner: 'pawsome',
      confirmed: true,
    });
  });

  it('a re-sign-in for another account, or when the default owner is no longer visible, is not confirmed', () => {
    const other = signedIn();
    applyAccessChange(other, 'github.com', { limit: { mode: 'all', repos: [] }, defaultOwner: 'pawsome' });
    recordSignIn(other, 'github.com', { login: 'someone', id: 99 }, ['someone'], PROFILE);
    expect(accessFacts(other.read())).toMatchObject({
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'someone',
      confirmed: false,
    });

    const lost = signedIn();
    applyAccessChange(lost, 'github.com', { limit: { mode: 'all', repos: [] }, defaultOwner: 'pawsome' });
    recordSignIn(lost, 'github.com', { login: 'samlee', id: 42 }, ['samlee'], PROFILE);
    expect(accessFacts(lost.read())).toMatchObject({
      limit: { mode: 'all', repos: [] },
      defaultOwner: 'samlee',
      confirmed: false,
    });
  });

  it('a sign-in that skips the questions stays not confirmed', () => {
    const store = signedIn();
    recordSignIn(store, 'github.com', { login: 'samlee', id: 42 }, ['samlee', 'pawsome'], PROFILE);
    expect(accessFacts(store.read())).toMatchObject({
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'samlee',
      confirmed: false,
    });
  });

  it('disconnect clears the confirmed choice, so the next sign-in asks again', () => {
    const store = signedIn();
    applyAccessChange(store, 'github.com', { limit: { mode: 'all', repos: [] }, defaultOwner: 'pawsome' });
    expect(recordDisconnect(store, 'github.com')).toMatchObject({ connected: false, confirmed: false });
    recordSignIn(store, 'github.com', { login: 'samlee', id: 42 }, ['samlee', 'pawsome'], PROFILE);
    expect(accessFacts(store.read())?.confirmed).toBe(false);
  });
});
