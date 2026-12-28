import { PREFLIGHT_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkStateOf } from '../src/queries/org-health.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** Settings "Is everything working?": GET /api/org/health, POST /api/org/health/check and the preflight.report message. */
let w: World;
let r: FakeRunner | undefined;
const health = async (cookie = w.owner.cookie) => ok<any>(w.t.req('GET', '/api/org/health', { cookie }));
const mine = async () => (await health()).computers.find((c: any) => c.id === w.workstationId);

beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

async function reset() {
  await q(`DELETE FROM runner_commands`);
  await q(`UPDATE workstations SET preflight=NULL, preflight_checked_at=NULL, preflight_requested_at=NULL`);
}

describe('check state', () => {
  const t0 = new Date('2026-12-16T10:00:00Z');
  it('is idle, checking, then timed out', () => {
    expect(checkStateOf(null, null, t0)).toBe('idle');
    expect(checkStateOf(t0, null, new Date(t0.getTime() + 30_000))).toBe('checking');
    expect(checkStateOf(t0, null, new Date(t0.getTime() + 3 * 60_000))).toBe('timed_out');
    expect(checkStateOf(t0, new Date(t0.getTime() + 5_000), new Date(t0.getTime() + 10_000))).toBe('idle');
  });
});

describe('organization health', () => {
  it('lists the computer of the organization with no report yet', async () => {
    await reset();
    const res = await health();
    expect(res.devices).toEqual({ phones: 0, watches: 0 });
    const c = await mine();
    expect(c).toMatchObject({ mine: true, canManage: true, preflight: null, check: { state: 'idle' } });
  });

  it('stores a report from the runner', async () => {
    await reset();
    r = await w.connectRunner({ capabilities: [PREFLIGHT_CAPABILITY] });
    r.send('preflight.report', {
      version: 1,
      checkedAt: w.t.clock.now().toISOString(),
      checks: [
        { id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' },
        {
          id: 'git-host-sign-in',
          title: 'Code hosting',
          detail: 'Not connected.',
          state: 'needs_you',
          fixId: 'connect-code-hosting',
        },
      ],
    });
    await until(async () => (await mine())?.preflight !== null, 3000, 'report stored');
    const c = await mine();
    expect(c.preflightSupport).toBe('yes');
    expect(c.connected).toBe(true);
    expect(c.waiting).toBeNull();
    expect(c.preflight.checks.map((x: any) => x.id)).toEqual(['sandbox', 'git-host-sign-in']);
  });

  it('serves a stored report with the optional, warning and an unknown state (never a 500)', async () => {
    await reset();
    const checks = [
      { id: 'docker-daemon', title: 'Docker', detail: 'Off.', state: 'optional' },
      { id: 'pinned-fetch', title: 'Pinned downloads', detail: 'gpg is missing.', state: 'warning' },
      { id: 'claude-cli', title: 'AI sign-in', detail: 'Sign in.', state: 'needs_you', fixId: 'sign-in-ai' },
      { id: 'repos', title: 'Repositories', detail: 'Later.', state: 'some-newer-state' },
    ];
    await q(`UPDATE workstations SET preflight=$1::jsonb, preflight_checked_at=now() WHERE id=$2`, [
      JSON.stringify(checks),
      w.workstationId,
    ]);
    const c = await mine();
    expect(c.preflight.checks.map((x: any) => [x.id, x.state])).toEqual([
      ['docker-daemon', 'optional'],
      ['pinned-fetch', 'warning'],
      ['claude-cli', 'needs_you'],
      ['repos', 'optional'],
    ]);
  });

  it('asks connected capable computers once a minute on Check again', async () => {
    await q(`DELETE FROM runner_commands`);
    await q(`UPDATE workstations SET preflight_requested_at=NULL`);
    const first = await ok<any>(w.t.req('POST', '/api/org/health/check', { cookie: w.owner.cookie }), 202);
    expect(first).toEqual({ requested: 1, skipped: 0 });
    await r!.waitFor('command', (f) => f.command === 'preflight.check');
    expect((await mine()).check.state).toBe('checking');
    const second = await ok<any>(w.t.req('POST', '/api/org/health/check', { cookie: w.owner.cookie }), 202);
    expect(second).toEqual({ requested: 0, skipped: 1 });
    expect(await q(`SELECT 1 FROM runner_commands WHERE type='preflight.check'`)).toHaveLength(1);
  });

  it('counts an answer from a runner whose clock is behind (stores the time the server received it)', async () => {
    expect((await mine()).check.state).toBe('checking');
    const behind = new Date(w.t.clock.now().getTime() - 60 * 60_000);
    r!.send('preflight.report', {
      version: 1,
      checkedAt: behind.toISOString(),
      checks: [{ id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' }],
    });
    await until(async () => (await mine())?.preflight?.checks.length === 1, 3000, 'answer stored');
    const c = await mine();
    expect(c.check.state).toBe('idle');
    expect(new Date(c.preflight.checkedAt).getTime()).toBeGreaterThan(behind.getTime());
  });

  it('shows what waits for an offline computer', async () => {
    r?.close();
    r = undefined;
    await until(async () => (await mine())?.connected === false, 3000, 'offline');
    await q(`UPDATE workstations SET last_seen_at=$2 WHERE id=$1`, [
      w.workstationId,
      new Date(w.t.clock.now().getTime() - 2 * 86_400_000),
    ]);
    const c = await mine();
    expect(c.waiting).toMatchObject({
      agents: expect.any(Array),
      cards: expect.any(Array),
      places: expect.any(Array),
    });
    // the last report stays readable while the computer is away
    expect(c.preflight.checks).toHaveLength(1);
  });

  it('never shows another organization the computer', async () => {
    const other = await w.t.userSession(uniqueEmail('stranger'));
    await ok(
      w.t.req('POST', '/api/projects', { cookie: other.cookie, body: { key: 'OTH', name: 'Other' } }),
      201,
    );
    const res = await health(other.cookie);
    expect(res.computers.find((c: any) => c.id === w.workstationId)).toBeUndefined();
  });

  it('needs a signed-in user', async () => {
    expect((await w.t.req('GET', '/api/org/health', {})).status).toBe(401);
  });
});
