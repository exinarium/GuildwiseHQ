import { afterEach, describe, expect, it } from 'vitest';
import { AppTokenBroker } from '../src/apps/broker.ts';
import { type AppProviderFactory, AppTokenError } from '../src/apps/types.ts';
import { actorScope } from '../src/forge/app-actor.ts';
import { MemoryTokenStore } from '../src/forge/index.ts';
import { AppIdentityError, mintFailureText } from '../src/git/identity.ts';
import { redact } from '../src/secrets/redact.ts';

const MIN = 60_000;
const INSTANCE = '4242:777';
const INTEGRATION = '0b9f3c0e-1d2a-4c1b-9a51-6f0e2a7d8c11';

type Step = 'ok' | 'fail' | { empty: true } | { expired: true };

function setup(opts: { unregisterDelayMs?: number; slow?: boolean; script?: Step[] } = {}) {
  const clock = { t: Date.parse('2026-12-02T06:00:00Z') };
  let mints = 0;
  const gates: Array<() => void> = [];
  const factory: AppProviderFactory = {
    provider: 'github-app',
    create: () => ({
      provider: 'github-app',
      describe: () => ({}) as never,
      status: async () => ({ suspended: false }),
      verify: async () => ({}) as never,
      mint: async () => {
        const n = ++mints;
        if (opts.slow) await new Promise<void>((r) => gates.push(r));
        const step = opts.script?.[n - 1] ?? 'ok';
        if (step === 'fail') throw new AppTokenError('unexpected', 'GitHub answered 503.', { status: 503 });
        if (typeof step === 'object' && 'empty' in step) return { token: '', expiresAt: clock.t + 60 * MIN };
        if (typeof step === 'object' && 'expired' in step)
          return { token: `ghs_exp${n}_${'x'.repeat(30)}`, expiresAt: clock.t - 1 };
        return { token: `ghs_tok${n}_${'y'.repeat(30)}`, expiresAt: clock.t + 60 * MIN };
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
    unregisterDelayMs: opts.unregisterDelayMs ?? 0,
  });
  const release = () => {
    while (gates.length) gates.shift()?.();
  };
  return { broker, clock, mints: () => mints, release };
}

const scope = { repositories: ['web'] };
const tick = () => new Promise((r) => setTimeout(r, 5));

afterEach(() => undefined);

describe('app token broker: concurrent callers', () => {
  it('5 parallel requests share one mint and all get the same non-empty token', async () => {
    const { broker, mints, release } = setup({ slow: true });
    const all = Array.from({ length: 5 }, () => broker.getAccessToken(INSTANCE, scope));
    await tick();
    release();
    const got = await Promise.all(all);
    expect(mints()).toBe(1);
    for (const t of got) {
      expect(t.token).toMatch(/^ghs_tok1_/);
      expect(t.expiresAt).toBeGreaterThan(0);
    }
  });

  it('renew racing 3 parallel requests: exactly one more mint, everybody gets the new token', async () => {
    const { broker, mints, release } = setup({ slow: true });
    const first = broker.getAccessToken(INSTANCE, scope);
    await tick();
    release();
    const t1 = await first;
    const renewed = broker.renew(INSTANCE, scope, t1.token);
    const others = [1, 2, 3].map(() => broker.getAccessToken(INSTANCE, scope));
    await tick();
    release();
    const got = await Promise.all([renewed, ...others]);
    expect(mints()).toBe(2);
    for (const t of got) expect(t.token).toMatch(/^ghs_tok2_/);
  });

  it('renew of a token that is no longer the cached one does not drop the newer token', async () => {
    const { broker, mints } = setup();
    const t1 = await broker.getAccessToken(INSTANCE, scope);
    const a = await broker.renew(INSTANCE, scope, t1.token);
    const b = await broker.renew(INSTANCE, scope, t1.token); // a second caller refused with the same old token
    expect(mints()).toBe(2);
    expect(b.token).toBe(a.token);
  });

  it('a failed mint falls back to a cached token with more than 5 minutes left, and throws below that', async () => {
    const { broker, clock, mints } = setup({ script: ['ok', 'fail', 'fail'] });
    const t1 = await broker.getAccessToken(INSTANCE, scope);
    clock.t += 52 * MIN; // 8 minutes left: refresh due (margin 10), still usable
    const again = await broker.getAccessToken(INSTANCE, scope);
    expect(again.token).toBe(t1.token);
    expect(mints()).toBe(2);
    clock.t += 4 * MIN; // 4 minutes left: no longer usable
    await expect(broker.getAccessToken(INSTANCE, scope)).rejects.toThrow('GitHub answered 503.');
  });

  it('a renew that fails does not hand back the refused token', async () => {
    const { broker } = setup({ script: ['ok', 'fail'] });
    const t1 = await broker.getAccessToken(INSTANCE, scope);
    await expect(broker.renew(INSTANCE, scope, t1.token)).rejects.toThrow('GitHub answered 503.');
  });

  it('refuses an empty or already expired mint result', async () => {
    for (const bad of [{ empty: true }, { expired: true }] as const) {
      const { broker } = setup({ script: [bad] });
      await expect(broker.getAccessToken(INSTANCE, scope)).rejects.toThrow('did not return a usable');
    }
  });

  it('invalidate during an in-flight mint does not cache its result', async () => {
    const { broker, mints, release } = setup({ slow: true });
    const p = broker.getAccessToken(INSTANCE, scope);
    await tick();
    broker.invalidate(INSTANCE);
    release();
    await p;
    const next = broker.getAccessToken(INSTANCE, scope);
    await tick();
    release();
    expect((await next).token).toMatch(/^ghs_tok2_/);
    expect(mints()).toBe(2);
  });

  it('a replaced token stays masked until it expires', async () => {
    const { broker, clock } = setup({ unregisterDelayMs: 1000 });
    const t1 = await broker.getAccessToken(INSTANCE, scope);
    clock.t += 1;
    await broker.renew(INSTANCE, scope, t1.token);
    expect(redact(`x ${t1.token} y`)).not.toContain(t1.token);
  });
});

describe('mint failure text', () => {
  it('keeps GitHub reason and status, and the wire message of the identity error is unchanged', async () => {
    const { broker } = setup({ script: ['fail'] });
    const sc = actorScope(
      { exec: {} as never, fetch: globalThis.fetch, tokens: new MemoryTokenStore() },
      broker,
      {
        repos: [
          {
            repoId: '0b9f3c0e-1d2a-4c1b-9a51-6f0e2a7d8c12',
            remoteUrlNormalized: 'github.com/acme/web',
            source: 'app',
            app: {
              integrationId: INTEGRATION,
              provider: 'github-app',
              label: 'Guild Bot',
              botName: 'b[bot]',
              botEmail: 'b@x',
              instance: INSTANCE,
              host: 'github.com',
            },
          },
        ],
      },
    );
    const err = await sc.auth('https://github.com/acme/web.git').catch((e) => e);
    expect(err).toBeInstanceOf(AppIdentityError);
    expect(mintFailureText(err)).toBe('minting the app token failed: GitHub answered 503.');
    expect(err.message).not.toContain('503');
  });
});
