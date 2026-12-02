import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinalizeExecutePayload } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AppTokenBroker } from '../src/apps/broker.ts';
import type { AppProviderFactory } from '../src/apps/types.ts';
import { appRepos } from '../src/forge/app-repos.ts';
import { executeCompletion } from '../src/git/completion.ts';
import { AppIdentityError } from '../src/git/identity.ts';
import { ingest, type PushCredentials, pushFrom, withMergeRepo } from '../src/git/merge-repo.ts';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => appRepos.clear());

const INSTANCE = '4242:777';
const INTEGRATION = '0b9f3c0e-1d2a-4c1b-9a51-6f0e2a7d8c11';
const APP = { label: 'Guild Bot', integrationId: INTEGRATION };

/** A real broker over a fake provider that mints a numbered token per call (slowly, so concurrent callers overlap). */
function brokerOf(opts: { delayMs?: number } = {}) {
  let mints = 0;
  const clock = { t: Date.parse('2026-12-02T06:00:00Z') };
  const factory: AppProviderFactory = {
    provider: 'github-app',
    create: () => ({
      provider: 'github-app',
      describe: () => ({}) as never,
      status: async () => ({ suspended: false }),
      verify: async () => ({}) as never,
      mint: async () => {
        const n = ++mints;
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        return { token: `ghs_push${n}_${'z'.repeat(30)}`, expiresAt: clock.t + 3_600_000 };
      },
    }),
    installations: async () => [],
  };
  const stored = {
    provider: 'github-app',
    host: 'github.com',
    appRef: '4242',
    appId: '4242',
    installationId: '777',
    privateKey: '',
    identity: {},
    refs: [{ orgId: 'o', integrationId: INTEGRATION }],
  };
  const broker = new AppTokenBroker({
    store: { get: (i: string) => (i === INSTANCE ? stored : undefined) } as never,
    fetch: globalThis.fetch,
    now: () => clock.t,
    providers: { 'github-app': factory },
    unregisterDelayMs: 0,
  });
  const scope = { repositories: ['toy'] };
  const creds = (): PushCredentials & { renews: string[]; auths: () => number } => {
    let auths = 0;
    const renews: string[] = [];
    return {
      renews,
      auths: () => auths,
      auth: async () => {
        auths++;
        const t = await broker.getAccessToken(INSTANCE, scope);
        return { args: [], env: { AOM_GIT_APP: INTEGRATION, AOM_GIT_TOKEN: t.token } };
      },
      renew: async (_url, rejected) => {
        renews.push(rejected);
        await broker.renew(INSTANCE, scope, rejected);
      },
    };
  };
  return { broker, mints: () => mints, creds };
}

/** A pre-receive hook on the bare origin: logs what each push carried and refuses the tokens listed in `refuse`. */
function hookOrigin(origin: string) {
  const log = join(origin, 'push.log');
  const refuse = join(origin, 'refuse');
  writeFileSync(refuse, '');
  const hook = join(origin, 'hooks', 'pre-receive');
  writeFileSync(
    hook,
    `#!/bin/sh
echo "$AOM_GIT_APP $AOM_GIT_TOKEN" >> '${log}'
if [ -n "$AOM_GIT_TOKEN" ] && grep -qx "$AOM_GIT_TOKEN" '${refuse}'; then
  echo "fatal: Authentication failed for 'https://github.com/acme/toy.git/'" >&2
  exit 1
fi
if [ -f '${refuse}.all' ]; then
  echo "fatal: Authentication failed for 'https://github.com/acme/toy.git/'" >&2
  exit 1
fi
`,
  );
  chmodSync(hook, 0o755);
  return {
    pushes: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => {
              const [app, token] = l.split(' ');
              return { app: app ?? '', token: token ?? '' };
            })
        : [],
    refuse: (t: string) => writeFileSync(refuse, `${t}\n`, { flag: 'a' }),
    refuseAll: () => writeFileSync(`${refuse}.all`, ''),
  };
}

const registerApp = (repo: { root: string; remoteNormalized: string }) =>
  appRepos.forRoot(repo.root).set(repo.remoteNormalized, { integrationId: INTEGRATION, label: 'Guild Bot' });

async function withTip<T>(repo: { clone: string }, fn: (mr: never, tip: string) => Promise<T>): Promise<T> {
  const tip = sh(repo.clone, 'git', ['rev-parse', 'main']);
  return withMergeRepo(repo.clone, async (mr) => {
    await ingest(mr, tip, { what: 'main' });
    return fn(mr as never, tip);
  });
}

describe('pushFrom: the credential of an app push', () => {
  it('a push the host refuses as unauthenticated: one fresh mint, one retry, success', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    const b = brokerOf();
    const creds = b.creds();
    const first = (await b.broker.getAccessToken(INSTANCE, { repositories: ['toy'] })).token;
    h.refuse(first); // the cached token is the one that expired
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds));
    expect(r.exitCode).toBe(0);
    expect(b.mints()).toBe(2);
    expect(creds.renews).toEqual([first]);
    const pushes = h.pushes();
    expect(pushes).toHaveLength(2);
    expect(pushes[0]?.token).toBe(first);
    expect(pushes[1]?.token).toMatch(/^ghs_push2_/);
    expect(pushes.every((p) => p.app === INTEGRATION)).toBe(true);
    expect(sh(repo.origin, 'git', ['rev-parse', 'refs/heads/other'])).toMatch(/^[0-9a-f]{40}$/);
  });

  it('refused twice: exactly two pushes, no third, and the message names the missing credential without a token', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    h.refuseAll();
    const b = brokerOf();
    const creds = b.creds();
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds));
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.startsWith('the app token was not attached to the push')).toBe(true);
    expect(h.pushes()).toHaveLength(2);
    expect(b.mints()).toBe(2);
    expect(creds.auths()).toBe(2);
    for (const t of h.pushes()) expect(JSON.stringify(r)).not.toContain(t.token);
  });

  it('a permission refusal is not retried and keeps its original text', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const hook = join(repo.origin, 'hooks', 'pre-receive');
    writeFileSync(
      hook,
      '#!/bin/sh\necho "remote: error: GH006: Protected branch update failed" >&2\nexit 1\n',
    );
    chmodSync(hook, 0o755);
    const b = brokerOf();
    const creds = b.creds();
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds));
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain('Protected branch update failed');
    expect(b.mints()).toBe(1);
    expect(creds.renews).toEqual([]);
  });

  it('no marker on the first answer: asks once more and pushes with the second', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    const b = brokerOf();
    const inner = b.creds();
    let n = 0;
    const creds: PushCredentials = {
      ...inner,
      auth: async (u) => (++n === 1 ? { args: [], env: {} } : inner.auth!(u)),
    };
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds));
    expect(r.exitCode).toBe(0);
    expect(n).toBe(2);
    expect(h.pushes()).toHaveLength(1);
  });

  it('never pushes an app repository without the marker: not attached, tripwire text kept, refs unchanged', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    const before = sh(repo.origin, 'git', ['for-each-ref']);
    let n = 0;
    const creds: PushCredentials = {
      auth: async () => {
        n++;
        return { args: [], env: {} };
      },
      plan: { repos: [] },
    };
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds));
    expect(r.exitCode).toBe(128);
    expect(r.stderr).toContain('the app token was not attached to the push');
    expect(r.stderr).toContain('plan does not put');
    expect(r.stderr).toContain("posts as the app 'Guild Bot'");
    expect(n).toBe(2);
    expect(h.pushes()).toHaveLength(0);
    expect(sh(repo.origin, 'git', ['for-each-ref'])).toBe(before);
    // without any credential source at all: the same refusal
    const bare = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other'));
    expect(bare.exitCode).toBe(128);
    expect(bare.stderr).toContain("posts as the app 'Guild Bot'");
  });

  it('a mint that fails twice: the error says minting failed with the reason, and nothing is pushed', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    let n = 0;
    const creds: PushCredentials = {
      auth: async () => {
        n++;
        throw new AppIdentityError(APP, 'GitHub is unavailable.', undefined, {
          code: 'unexpected',
          status: 503,
          message: 'GitHub answered 503.',
        });
      },
    };
    const err = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds)).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(AppIdentityError);
    expect(err.message).toContain('minting the app token failed: GitHub answered 503.');
    expect(n).toBe(2);
    expect(h.pushes()).toHaveLength(0);
  });

  it('a rejected push whose renewal cannot mint: one push, no retry, the error carries the mint reason', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    const b = brokerOf();
    const inner = b.creds();
    const first = (await b.broker.getAccessToken(INSTANCE, { repositories: ['toy'] })).token;
    h.refuse(first);
    let renews = 0;
    const creds: PushCredentials = {
      ...inner,
      renew: async () => {
        renews++;
        throw new AppIdentityError(APP, 'The app could not be used.', undefined, {
          code: 'unexpected',
          status: 503,
          message: 'GitHub answered 503.',
        });
      },
    };
    const err = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds)).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(AppIdentityError);
    expect(err.message).toContain('minting the app token failed: GitHub answered 503.');
    expect(err.message).not.toContain(first);
    expect(renews).toBe(1);
    expect(h.pushes()).toHaveLength(1);
  });

  it('a mint that fails once is asked again before the push', async () => {
    const repo = makeRepo();
    registerApp(repo);
    hookOrigin(repo.origin);
    const b = brokerOf();
    const inner = b.creds();
    let n = 0;
    const creds: PushCredentials = {
      ...inner,
      auth: async (u) => {
        if (++n === 1) throw new AppIdentityError(APP, 'GitHub is unavailable.');
        return inner.auth!(u);
      },
    };
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other', creds));
    expect(r.exitCode).toBe(0);
    expect(n).toBe(2);
  });

  it('a repository that does not post as an app pushes without any credential, as before', async () => {
    const repo = makeRepo();
    const r = await withTip(repo, (mr, tip) => pushFrom(mr, tip, 'refs/heads/other'));
    expect(r.exitCode).toBe(0);
  });
});

describe('three finalizes of one app repository at the same moment', () => {
  it('all push, each with a valid app token from the same broker', async () => {
    const repo = makeRepo();
    registerApp(repo);
    const h = hookOrigin(repo.origin);
    const b = brokerOf({ delayMs: 30 });
    const creds = b.creds();
    const cards = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const branch = `aom/toy-${n}-thing`;
        const path = join(tmp(), 'wt');
        await ensureWorktree({
          repoPath: repo.clone,
          roots: ['/'],
          spec: {
            mode: 'create',
            repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
            remoteUrlNormalized: repo.remoteNormalized,
            baseBranch: 'main',
            branchName: branch,
          },
          defaultPath: path,
        });
        writeFileSync(join(path, `thing${n}.txt`), `thing ${n}\n`);
        sh(path, 'git', ['add', '-A']);
        sh(path, 'git', ['commit', '-m', `add thing ${n}`]);
        return { n, branch, path };
      }),
    );
    const payloadOf = (c: { n: number; branch: string; path: string }): FinalizeExecutePayload => ({
      cardId: `019e3f6a-7b1c-7a2d-8c3e-0123456789c${c.n}`,
      ref: `TOY-${c.n}`,
      title: `Add thing ${c.n}`,
      projectKey: 'TOY',
      action: 'merge',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: repo.remoteNormalized,
      baseBranch: 'main',
      branchName: c.branch,
      worktreePath: c.path,
    });
    const results = await Promise.all(
      cards.map((c) =>
        executeCompletion({
          payload: payloadOf(c),
          repoPath: repo.clone,
          worktreePath: c.path,
          worktreesDir: '/',
          integrationDir: join(tmp(), 'integration'),
          pr: { create: async () => ({}) } as never,
          auth: creds.auth as never,
          renew: creds.renew as never,
        }),
      ),
    );
    for (const r of results) expect(r).toMatchObject({ ok: true });
    const log = sh(repo.origin, 'git', ['log', '--format=%s', 'main']);
    for (const n of [1, 2, 3]) expect(log).toContain(`Merge Add thing ${n}`);
    const pushes = h.pushes();
    expect(pushes.length).toBeGreaterThanOrEqual(3);
    for (const p of pushes) {
      expect(p.app).toBe(INTEGRATION);
      expect(p.token).toMatch(/^ghs_push\d+_/);
    }
    // one shared token, minted once
    expect(b.mints()).toBe(1);
  });
});
