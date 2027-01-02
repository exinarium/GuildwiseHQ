import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, markOnline, pairWorkstation, until, type World } from './helpers/world.ts';

/**
 * GWP-568: a computer that reported its write limit (path-limited edit) not working takes no architect and no writer, on every
 * placement path; every other role is placed as before, and an older runner's report (no field) is unknown and never blocks.
 */
let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld();
  r = await w.connectRunner();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const REASON = 'path-limited edit cannot be enforced on this workstation: the Seatbelt profile was rejected';
const claude = (extra: Record<string, unknown> = {}) => [
  { id: 'claude-code', version: '1', available: true, capabilities: ['shell', 'edit', 'web'], ...extra },
];
const station = async () =>
  (await w.t.req('GET', '/api/workstations', { cookie: w.owner.cookie })).body.workstations[0];
const report = async (runtimes: unknown, check: (rt: any) => boolean) => {
  r.send('runtimes.report', { runtimes });
  await until(async () => check((await station()).runtimes[0]), 3000, 'report applied');
};
const hire = (name: string, roleKey: string) =>
  w.t.req('POST', '/api/agents', {
    cookie: w.owner.cookie,
    body: {
      name,
      roleKey,
      seniority: 'senior',
      workstationId: w.workstationId,
      runtime: 'claude-code',
      model: 'claude-sonnet-4-5',
    },
  });

describe('write limit placement', () => {
  it('stores the reported state and reason with the runtime', async () => {
    await report(
      claude({ writeLimit: 'not_working', writeLimitReason: REASON }),
      (x) => x.writeLimit === 'not_working',
    );
    expect((await station()).runtimes[0]).toMatchObject({
      writeLimit: 'not_working',
      writeLimitReason: REASON,
    });
  });

  it.each(['architect', 'writer'])(
    'refuses a %s on a computer whose write limit is not working',
    async (role) => {
      const res = await hire(`Neo-${role}`, role);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('write_limit_not_working');
      // the computer, the runtime and the reason
      expect(res.body.error.message).toContain('Claude Code');
      expect(res.body.error.message).toContain(REASON);
    },
  );

  it('places the other roles as before', async () => {
    for (const role of ['builder', 'reviewer']) expect((await hire(`Ok-${role}`, role)).status).toBe(201);
  });

  it('refuses turning a placed agent into an architect on that computer (a role change)', async () => {
    const id = (await w.t.req('GET', '/api/agents', { cookie: w.owner.cookie })).body.agents.find(
      (a: any) => a.name === 'Ok-builder',
    ).id;
    const res = await w.t.req('PATCH', `/api/agents/${id}`, {
      cookie: w.owner.cookie,
      body: { roleKey: 'architect' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('write_limit_not_working');
  });

  it('a proven write limit places an architect', async () => {
    await report(claude({ writeLimit: 'proven' }), (x) => x.writeLimit === 'proven');
    expect((await hire('Neo-proven', 'architect')).status).toBe(201);
  });

  it('an older runner (no field) is unknown and never blocks', async () => {
    await report(claude(), (x) => x.writeLimit === undefined);
    expect((await hire('Neo-old', 'writer')).status).toBe(201);
  });
});

describe('moving an agent', () => {
  it('refuses moving an architect onto a computer whose write limit is not working (rehome)', async () => {
    await report(claude({ writeLimit: 'proven' }), (x) => x.writeLimit === 'proven');
    const a = await hire('Mover-architect', 'architect');
    expect(a.status).toBe(201);
    await report(
      claude({ writeLimit: 'not_working', writeLimitReason: REASON }),
      (x) => x.writeLimit === 'not_working',
    );
    const second = (await pairWorkstation(w.t, w.owner, 'second')).workstationId;
    await markOnline(w.t, second);
    await q(`UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1`, [
      second,
      JSON.stringify(claude({ writeLimit: 'not_working', writeLimitReason: REASON })),
    ]);
    const res = await w.t.req('POST', `/api/agents/${a.body.id}/rehome`, {
      cookie: w.owner.cookie,
      body: { workstationId: second, runtime: 'claude-code', model: 'claude-sonnet-4-5' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('write_limit_not_working');
  });
});
