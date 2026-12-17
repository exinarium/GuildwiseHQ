import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
