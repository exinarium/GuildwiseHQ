import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LoginKeeper, MIN_RENEW_AHEAD_MS, RETRY_MS } from '../src/adapters/claude-login-keeper.ts';
import { serverToolsFor } from '../src/adapters/claude-policy.ts';
import { loginHeaders, loginToken, modelProxyPlan } from '../src/box/launch.ts';

const WINDOW = 10 * 60_000;

/** A fake clock with timers that fire when it is moved past them. */
function fakeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (ms: number, fn: () => void) => {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    pending: () => timers.size,
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        for (const [id, t] of due) {
          timers.delete(id);
          t.fn();
        }
        // let the renewals settle
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
  };
}

function keeperWith(
  expiry: Map<string, number>,
  clock: ReturnType<typeof fakeClock>,
  lifetime = 60 * 60_000,
) {
  const renewals: string[] = [];
  const keeper = new LoginKeeper({
    now: clock.now,
    expiresAt: (k) => expiry.get(k) ?? 0,
    renew: async (k) => {
      renewals.push(k);
      expiry.set(k, clock.now() + lifetime);
      return 'ok';
    },
    setTimer: clock.setTimer,
    windowMs: WINDOW,
  });
  return { keeper, renewals };
}

describe('LoginKeeper', () => {
  it('renews a held login REFRESH_WINDOW before expiry and re-arms from the new expiry', async () => {
    const clock = fakeClock();
    const expiry = new Map([['main', clock.now() + 30 * 60_000]]);
    const { keeper, renewals } = keeperWith(expiry, clock);
    const release = keeper.hold('main');
    await clock.advance(20 * 60_000 - 1);
    expect(renewals).toEqual([]);
    await clock.advance(1);
    expect(renewals).toEqual(['main']);
    // the next renewal is armed from the new expiry (an hour from now, minus the window)
    await clock.advance(50 * 60_000);
    expect(renewals).toEqual(['main', 'main']);
    release();
    expect(clock.pending()).toBe(0);
  });

  it('is ref-counted per account: the last release stops the timer, a second release is a no-op', async () => {
    const clock = fakeClock();
    const expiry = new Map([
      ['main', clock.now() + 30 * 60_000],
      ['named', clock.now() + 30 * 60_000],
    ]);
    const { keeper, renewals } = keeperWith(expiry, clock);
    const a = keeper.hold('main');
    const b = keeper.hold('main');
    const n = keeper.hold('named');
    expect(clock.pending()).toBe(2);
    a();
    a();
    expect(keeper.heldAccounts().sort()).toEqual(['main', 'named']);
    b();
    expect(keeper.heldAccounts()).toEqual(['named']);
    await clock.advance(25 * 60_000);
    // a named account is renewed on its own key; the released main account is not
    expect(renewals).toEqual(['named']);
    n();
    expect(clock.pending()).toBe(0);
  });

  it('renewNow is single flight per account: concurrent callers share one renewal', async () => {
    let calls = 0;
    let finish: () => void = () => {};
    const keeper = new LoginKeeper({
      now: () => 0,
      expiresAt: () => 0,
      renew: () => {
        calls++;
        if (calls > 1) return Promise.resolve('ok' as const);
        return new Promise((r) => {
          finish = () => r('ok');
        });
      },
      setTimer: () => () => {},
      windowMs: WINDOW,
    });
    const p1 = keeper.renewNow('main');
    const p2 = keeper.renewNow('main');
    expect(p1).toBe(p2);
    finish();
    await p1;
    expect(calls).toBe(1);
    await Promise.all([keeper.renewNow('main'), keeper.renewNow('other')]);
    expect(calls).toBe(3);
  });

  it('a renewal that throws never rejects and the keeper looks again later', async () => {
    const clock = fakeClock();
    let calls = 0;
    const keeper = new LoginKeeper({
      now: clock.now,
      expiresAt: () => clock.now() + MIN_RENEW_AHEAD_MS,
      renew: async () => {
        calls++;
        throw new Error('offline');
      },
      setTimer: clock.setTimer,
      windowMs: 0,
    });
    await expect(keeper.renewNow('main')).resolves.toBeUndefined();
    const release = keeper.hold('main');
    await clock.advance(0);
    const after = calls;
    expect(after).toBeGreaterThanOrEqual(2);
    await clock.advance(RETRY_MS);
    expect(calls).toBeGreaterThan(after);
    release();
  });

  it('an unknown expiry is looked at again after a minute', async () => {
    const clock = fakeClock();
    const expiry = new Map<string, number>();
    const { keeper, renewals } = keeperWith(expiry, clock);
    const release = keeper.hold('main');
    await clock.advance(RETRY_MS);
    expect(renewals).toEqual(['main']);
    release();
  });
});

describe('the login route renews through the runner', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const file = () => {
    const d = mkdtempSync(join(tmpdir(), 'aom-keeper-'));
    dirs.push(d);
    return join(d, '.credentials.json');
  };
  const write = (f: string, token: string, expiresAt: number) =>
    writeFileSync(f, JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } }));

  it('loginToken reads the token with its expiry; expired or missing is null', () => {
    const f = file();
    write(f, 'at-1', 5_000);
    expect(loginToken(f, 1_000)).toEqual({ token: 'at-1', expiresAt: 5_000 });
    expect(loginToken(f, 6_000)).toBeNull();
    expect(loginToken(join(f, 'missing'))).toBeNull();
  });

  it('a fresh token is sent as it is, without a renewal', () => {
    const f = file();
    write(f, 'at-1', 10 * 60_000);
    let renewed = 0;
    const h = loginHeaders(
      {
        kind: 'login',
        credentialsFile: f,
        renew: async () => {
          renewed++;
        },
      },
      () => 0,
    );
    expect(h()).toEqual({ authorization: 'Bearer at-1' });
    expect(renewed).toBe(0);
  });

  it('an expired or nearly expired token awaits one renewal and sends the new token', async () => {
    const f = file();
    let now = 0;
    write(f, 'at-1', 30_000);
    let renewed = 0;
    const h = loginHeaders(
      {
        kind: 'login',
        credentialsFile: f,
        renew: async () => {
          renewed++;
          write(f, `at-${renewed + 1}`, now + 3_600_000);
        },
      },
      () => now,
    );
    // within a minute of the expiry: renewed first
    expect(await h()).toEqual({ authorization: 'Bearer at-2' });
    // a session that lives past the expiry goes on: the next request renews again
    now = 3_700_000;
    expect(await h()).toEqual({ authorization: 'Bearer at-3' });
    expect(renewed).toBe(2);
  });

  it('a renewal that fails or finds nothing leaves null (the route answers 503)', async () => {
    const f = file();
    write(f, 'old', 1);
    const failing = loginHeaders(
      {
        kind: 'login',
        credentialsFile: f,
        renew: async () => {
          throw new Error('offline');
        },
      },
      () => 10,
    );
    expect(await failing()).toBeNull();
    const none = loginHeaders({ kind: 'login', credentialsFile: f }, () => 10);
    expect(none()).toBeNull();
  });

  it('an upstream 401 starts one renewal, at most once a minute, and the session observer still sees it', () => {
    const f = file();
    write(f, 'at-1', Date.now() + 3_600_000);
    let renewed = 0;
    const seen: number[] = [];
    const plan = modelProxyPlan(
      {
        kind: 'login',
        credentialsFile: f,
        renew: async () => {
          renewed++;
        },
      },
      undefined,
      {
        observe: {
          response: (status) => {
            seen.push(status);
            return undefined;
          },
        },
      },
    );
    plan.route.observe?.response?.(200, {});
    plan.route.observe?.response?.(401, {});
    plan.route.observe?.response?.(401, {});
    expect(renewed).toBe(1);
    expect(seen).toEqual([200, 401, 401]);
  });

  it('without a renewal the login route keeps the session observer as it is', () => {
    const f = file();
    const observe = { response: () => undefined };
    const plan = modelProxyPlan({ kind: 'login', credentialsFile: f }, undefined, { observe });
    expect(plan.route.observe).toBe(observe);
  });
});

describe('serverToolsFor', () => {
  const s = (allow: string[], deny: string[] = []) => ({
    permissions: { allow, deny, defaultMode: 'dontAsk' as const, additionalDirectories: [] },
  });
  it('web_search only where the settings allow WebSearch and do not deny it', () => {
    expect(serverToolsFor(s(['Read', 'WebSearch']))).toBe('web_search');
    expect(serverToolsFor(s(['Read']))).toBe('none');
    expect(serverToolsFor(s(['WebSearch'], ['WebSearch']))).toBe('none');
    expect(serverToolsFor(s([], ['WebSearch']))).toBe('none');
  });
});
