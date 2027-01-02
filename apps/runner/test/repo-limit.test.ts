import { describe, expect, it } from 'vitest';
import {
  type AccessRead,
  accessFacts,
  type GitHubAccess,
  type HostAccess,
  memoryAccessStore,
  parseAccess,
  profileCommitAs,
  recordCreated,
  recordDisconnect,
  recordSignIn,
} from '../src/forge/github-access.ts';
import { checkGitHubRepo, type LimitMode, type RepoOp, resolveTarget } from '../src/forge/repo-limit.ts';

function host(mode: LimitMode, over: Partial<HostAccess> = {}): HostAccess {
  return {
    connected: true,
    account: { login: 'sam', id: 7 },
    limit: { mode, repos: mode === 'chosen' ? [{ fullName: 'Acme/Picked' }] : [] },
    created: [{ fullName: 'sam/made-here', id: 11 }],
    owners: ['sam', 'acme'],
    defaultOwner: 'sam',
    updatedAt: '2026-12-16T00:00:00Z',
    ...over,
  };
}

const ok = (access: GitHubAccess): AccessRead => ({ kind: 'ok', access });
const rec = (h: HostAccess): AccessRead => ok({ version: 1, hosts: { 'github.com': h } });

const OPS: RepoOp[] = ['clone', 'fetch', 'push', 'api'];

describe('checkGitHubRepo', () => {
  it('allows everything in legacy mode (no record, or no entry for the host)', () => {
    expect(checkGitHubRepo({ kind: 'none' }, 'push', 'https://github.com/x/y.git')).toEqual({
      ok: true,
      legacy: true,
    });
    expect(checkGitHubRepo(rec(host('created')), 'push', 'https://gitlab.com/x/y.git')).toEqual({
      ok: true,
      legacy: true,
    });
  });

  it('refuses everything when the record cannot be read', () => {
    const v = checkGitHubRepo(parseAccess('{not json'), 'clone', 'https://github.com/sam/made-here.git');
    expect(v).toMatchObject({ ok: false, code: 'unreadable' });
  });

  for (const op of OPS) {
    describe(`${op}`, () => {
      it('limit created: a repository Guildwise created is allowed, any other refused', () => {
        const r = rec(host('created'));
        expect(checkGitHubRepo(r, op, 'https://github.com/sam/made-here.git').ok).toBe(true);
        expect(checkGitHubRepo(r, op, 'git@github.com:Sam/Made-Here.git').ok).toBe(true);
        const v = checkGitHubRepo(r, op, 'https://github.com/acme/secret.git');
        expect(v).toEqual({
          ok: false,
          code: 'outside_limit',
          message:
            'acme/secret is outside where the team may work on GitHub: Only repositories Guildwise creates. Change it in Settings > Code hosting > Guildwise keeps to.',
        });
      });

      it('limit chosen: chosen and created repositories are allowed, others refused', () => {
        const r = rec(host('chosen'));
        expect(checkGitHubRepo(r, op, 'https://github.com/acme/picked').ok).toBe(true);
        expect(checkGitHubRepo(r, op, 'https://github.com/sam/made-here').ok).toBe(true);
        const v = checkGitHubRepo(r, op, 'ssh://git@github.com/acme/other.git');
        expect(v.ok).toBe(false);
        if (!v.ok)
          expect(v.message).toContain(
            'acme/other is outside where the team may work on GitHub: Repositories I choose',
          );
      });

      it('limit all: any repository on the host is allowed', () => {
        expect(checkGitHubRepo(rec(host('all')), op, 'https://github.com/anyone/anything.git').ok).toBe(true);
      });

      it('refuses with the not-connected message after disconnect', () => {
        const v = checkGitHubRepo(
          rec(host('all', { connected: false })),
          op,
          'https://github.com/sam/made-here',
          {
            computer: "Sam's PC",
          },
        );
        expect(v).toEqual({
          ok: false,
          code: 'not_connected',
          message: "GitHub is not connected on Sam's PC. Connect it in Settings > Code hosting.",
        });
      });
    });
  }

  describe('create', () => {
    it('limit created and chosen: only under the default owner', () => {
      for (const mode of ['created', 'chosen'] as const) {
        const r = rec(host(mode));
        expect(checkGitHubRepo(r, 'create', { host: 'github.com', fullName: 'sam/new' }).ok).toBe(true);
        const v = checkGitHubRepo(r, 'create', { host: 'github.com', fullName: 'acme/new' });
        expect(v.ok).toBe(false);
        if (!v.ok) expect(v.message).toContain('acme/new cannot be created: acme is outside');
      }
    });

    it('limit all: any owner gh reports, no other', () => {
      const r = rec(host('all'));
      expect(checkGitHubRepo(r, 'create', { host: 'github.com', fullName: 'acme/new' }).ok).toBe(true);
      expect(checkGitHubRepo(r, 'create', { host: 'github.com', fullName: 'stranger/new' }).ok).toBe(false);
    });
  });

  it('refuses a repository it cannot name (fail closed)', () => {
    const r = rec(host('all'));
    expect(checkGitHubRepo(r, 'push', 'https://github.com/only-owner')).toMatchObject({
      ok: false,
      code: 'unknown_repo',
    });
    expect(checkGitHubRepo(r, 'push', 'not a url', { defaultHost: 'github.com' })).toMatchObject({
      ok: false,
      code: 'unknown_repo',
    });
  });

  it('resolves urls and names', () => {
    expect(resolveTarget('https://github.com/Acme/Web.git')).toEqual({
      host: 'github.com',
      fullName: 'acme/web',
    });
    expect(resolveTarget({ host: 'GitHub.com', fullName: 'Acme/Web' })).toEqual({
      host: 'github.com',
      fullName: 'Acme/Web',
    });
    expect(resolveTarget({ host: 'github.com', fullName: 'web' })).toBeNull();
  });
});

describe('the access record', () => {
  it('sign-in sets connected, the default limit and owner, and the profile identity only when empty', () => {
    const s = memoryAccessStore();
    const h = recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam', 'acme'], {
      name: 'Sam',
      email: 's@x',
    });
    expect(h).toMatchObject({ connected: true, limit: { mode: 'created' }, defaultOwner: 'sam' });
    expect(h.commitAs).toEqual({ name: 'Sam', email: 's@x', source: 'profile' });
    const again = recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam'], {
      name: 'Other',
      email: 'o@x',
    });
    expect(again.commitAs?.name).toBe('Sam');
  });

  it('a sign-in by another account goes back to the safe limit; the same account keeps its limit', () => {
    const s = memoryAccessStore();
    recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam']);
    const rec = s.read();
    if (rec.kind !== 'ok') throw new Error('no record');
    const h = rec.access.hosts['github.com'] as HostAccess;
    h.limit = { mode: 'all', repos: [] };
    h.confirmed = true;
    expect(recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam'])).toMatchObject({
      limit: { mode: 'all' },
      confirmed: true,
    });
    const b = recordSignIn(s, 'github.com', { login: 'kim', id: 8 }, ['kim']);
    expect(b).toMatchObject({ limit: { mode: 'created', repos: [] }, defaultOwner: 'kim', confirmed: false });
  });

  it('records created repositories and keeps them across disconnect', () => {
    const s = memoryAccessStore();
    recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam']);
    recordCreated(s, 'github.com', { fullName: 'sam/new', id: 3 });
    const d = recordDisconnect(s, 'github.com');
    expect(d).toMatchObject({
      connected: false,
      limit: { mode: 'created', repos: [] },
      created: [{ fullName: 'sam/new' }],
    });
    expect(d?.defaultOwner).toBeUndefined();
    expect(d?.commitAs).toBeUndefined();
  });

  it('keeps an identity the user set across disconnect', () => {
    const s = memoryAccessStore(
      rec(host('all', { commitAs: { name: 'Me', email: 'me@x', source: 'user' } })),
    );
    expect(recordDisconnect(s, 'github.com')?.commitAs).toEqual({
      name: 'Me',
      email: 'me@x',
      source: 'user',
    });
  });

  it('does nothing in legacy mode', () => {
    const s = memoryAccessStore();
    recordCreated(s, 'github.com', { fullName: 'sam/new' });
    expect(s.current).toEqual({ kind: 'none' });
    expect(recordDisconnect(s, 'github.com')).toBeNull();
  });

  it('a sign-in that skips the questions keeps the safe default and is not confirmed', () => {
    const s = memoryAccessStore();
    const h = recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam', 'acme']);
    expect(h).toMatchObject({
      connected: true,
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'sam',
      confirmed: false,
    });
    expect(accessFacts(s.current)).toMatchObject({
      limit: { mode: 'created', repos: [] },
      defaultOwner: 'sam',
      confirmed: false,
    });
  });

  it('a record written before the confirmed field loads as not confirmed, with its scope and owner unchanged', () => {
    const legacy = JSON.stringify({
      version: 1,
      hosts: {
        'github.com': {
          connected: true,
          account: { login: 'sam', id: 7 },
          limit: { mode: 'chosen', repos: [{ fullName: 'acme/app', id: 5 }] },
          created: [{ fullName: 'sam/made-here', id: 11 }],
          owners: ['sam', 'acme'],
          defaultOwner: 'acme',
          updatedAt: '2026-12-01T00:00:00Z',
        },
      },
    });
    const read = parseAccess(legacy);
    expect(read.kind).toBe('ok');
    if (read.kind !== 'ok') return;
    expect(read.access.hosts['github.com']).toMatchObject({
      limit: { mode: 'chosen', repos: [{ fullName: 'acme/app', id: 5 }] },
      defaultOwner: 'acme',
    });
    expect(accessFacts(read)).toMatchObject({
      limit: { mode: 'chosen', repos: ['acme/app'] },
      defaultOwner: 'acme',
      confirmed: false,
    });
    const s = memoryAccessStore(read);
    recordSignIn(s, 'github.com', { login: 'sam', id: 7 }, ['sam', 'acme']);
    expect(accessFacts(s.current)).toMatchObject({
      limit: { mode: 'chosen', repos: ['acme/app'] },
      defaultOwner: 'acme',
      confirmed: false,
    });
  });

  it('fills Commit as from the profile with the noreply address when the email is private', () => {
    expect(profileCommitAs({ login: 'sam', id: 7, name: null, email: null })).toEqual({
      name: 'sam',
      email: '7+sam@users.noreply.github.com',
    });
    expect(profileCommitAs({ login: 'sam', id: 7, name: 'Sam S', email: 'sam@x.io' })).toEqual({
      name: 'Sam S',
      email: 'sam@x.io',
    });
  });
});
