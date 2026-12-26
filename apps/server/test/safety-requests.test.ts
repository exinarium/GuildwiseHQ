import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NOT_DELIVERED } from '../src/commands/safety.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, until, type World } from './helpers/world.ts';

/** A6: the server only proposes a change of the safety settings; it never applies it and never sees a passkey. */
let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const url = () => `/api/workstations/${w.workstationId}/safety-requests`;
const count = async () =>
  Number((await q(`SELECT count(*)::int AS n FROM runner_commands WHERE type='safety.request'`))[0]?.n);

describe('proposing a change of the safety settings', () => {
  it('is refused while the computer is offline, with nothing queued', async () => {
    const before = await count();
    const r = await w.t.req('POST', url(), {
      cookie: w.owner.cookie,
      body: { kind: 'preset', preset: 'strict' },
    });
    expect(r.status).toBe(409);
    expect(await count()).toBe(before);
  });

  it('accepts only a preset or the listed settings', async () => {
    for (const body of [
      {},
      { kind: 'preset', preset: 'standard' },
      { kind: 'settings', set: {} },
      { kind: 'settings', set: { docker: 'host' } },
    ]) {
      const r = await w.t.req('POST', url(), { cookie: w.owner.cookie, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('queues one command for an online computer; there is no route that applies it', async () => {
    const runner = await w.connectRunner();
    await until(async () => ctx().services.runners.isOnline(w.workstationId), 3000, 'online');
    const before = await count();
    const r = await w.t.req('POST', url(), {
      cookie: w.owner.cookie,
      body: { kind: 'preset', preset: 'balanced' },
    });
    expect(r.status).toBe(202);
    expect(await count()).toBe(before + 1);
    const apply = await w.t.req('POST', `${url()}/apply`, { cookie: w.owner.cookie, body: {} });
    expect(apply.status).toBe(404);
    runner.close();
  });
});

const ctx = () => w.t.app.ctx;

const STATE = {
  preset: 'strict',
  choiceOpen: false,
  canChange: 'passkey',
  settings: [
    { id: 'profile', value: 'Strict' },
    { id: 'helpers', value: 'Yes for 0 of 1', items: [{ key: 'org', name: 'Acme', on: false }] },
  ],
  switches: {
    devopsRequests: 'ask',
    deploy: 'ask',
    devopsInstall: false,
    toolInstall: false,
    hygiene: 'run',
    ceilingDocker: true,
    containerEgress: false,
  },
};

describe('the safety settings a computer reports', () => {
  it('shows nothing until the runner reports, then what it reported; a request ends with the runner answer', async () => {
    const before = await w.t.req('GET', `/api/workstations/${w.workstationId}/safety`, {
      cookie: w.owner.cookie,
    });
    expect(before.status).toBe(200);
    const runner = await w.connectRunner();
    await until(async () => ctx().services.runners.isOnline(w.workstationId), 3000, 'online');
    runner.send('safety.state', STATE);
    await until(
      async () => {
        const r = await w.t.req('GET', `/api/workstations/${w.workstationId}/safety`, {
          cookie: w.owner.cookie,
        });
        return (r.body as { state: unknown }).state !== null;
      },
      3000,
      'state stored',
    );
    const got = await w.t.req('GET', `/api/workstations/${w.workstationId}/safety`, {
      cookie: w.owner.cookie,
    });
    const body = got.body as { state: typeof STATE; request: { status: string; id: string } | null };
    expect(body.state.preset).toBe('strict');
    expect(body.state.settings[1]?.items?.[0]?.name).toBe('Acme');

    // the last request of the test above is still open: a second one waits for it
    const open = (
      await q(
        `SELECT command_id FROM workstation_safety_requests WHERE workstation_id=$1 AND status='sent'
        ORDER BY created_at DESC LIMIT 1`,
        [w.workstationId],
      )
    )[0] as { command_id: string } | undefined;
    expect(open, 'the request of the test above is still waiting').toBeDefined();
    if (!open) return;
    const again = await w.t.req('POST', url(), {
      cookie: w.owner.cookie,
      body: { kind: 'preset', preset: 'strict' },
    });
    expect(again.status).toBe(409);
    // the runner refuses it (the passkey was not touched): the request ends as refused and nothing else is claimed
    runner.send('command.result', {
      commandId: open.command_id,
      ok: false,
      error: 'denied on this computer',
    });
    await until(
      async () => {
        const r = await w.t.req('GET', `/api/workstations/${w.workstationId}/safety`, {
          cookie: w.owner.cookie,
        });
        return (r.body as typeof body).request?.status === 'refused';
      },
      3000,
      'refused',
    );
    runner.close();
  });

  it('a request whose command expired before the runner got it no longer blocks a new one', async () => {
    const runner = await w.connectRunner();
    await until(async () => ctx().services.runners.isOnline(w.workstationId), 3000, 'online');
    const first = await w.t.req('POST', url(), {
      cookie: w.owner.cookie,
      body: { kind: 'preset', preset: 'strict' },
    });
    expect(first.status).toBe(202);
    const { commandId } = first.body as { commandId: string };
    const blocked = await w.t.req('POST', url(), {
      cookie: w.owner.cookie,
      body: { kind: 'preset', preset: 'balanced' },
    });
    expect(blocked.status).toBe(409);
    // the runner dropped before it got the command, and the command expired undelivered
    await q(`UPDATE runner_commands SET status='pending', sent_at=NULL, expires_at=$2 WHERE id=$1`, [
      commandId,
      new Date(ctx().clock.now().getTime() - 60_000),
    ]);
    const got = await w.t.req('GET', `/api/workstations/${w.workstationId}/safety`, {
      cookie: w.owner.cookie,
    });
    expect((got.body as { request: { status: string; reason: string | null } }).request).toMatchObject({
      status: 'expired',
      reason: NOT_DELIVERED,
    });
    const again = await w.t.req('POST', url(), {
      cookie: w.owner.cookie,
      body: { kind: 'preset', preset: 'balanced' },
    });
    expect(again.status).toBe(202);
    runner.close();
  });

  it('an unknown computer is not found', async () => {
    const r = await w.t.req('GET', '/api/workstations/00000000-0000-4000-8000-000000000000/safety', {
      cookie: w.owner.cookie,
    });
    expect(r.status).toBe(404);
  });
});
