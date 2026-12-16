import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** `aom ceo act hire-crew`: the terminal's one-step crew hire, through the same command as the Team screen. */
let w: World;
let r: FakeRunner;
let shiftId: string;
let signalId: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await w.hire('Ben', 'ba', 'senior');
  await appoint(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
  signalId = randomUUID();
  await q(
    `INSERT INTO ba_signals (id, org_id, project_id, kind, fingerprint, urgency, subject, count, status, first_seen_at, last_seen_at)
     VALUES ($1,$2,$3,'unclaimed','fp-1','normal','{"title":"Builder queue is long"}',3,'open',now(),now())`,
    [signalId, w.owner.id, w.projectId],
  );
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

// biome-ignore lint/suspicious/noExplicitAny: response bodies
const result = (resp: any) => {
  expect(resp.ok, JSON.stringify(resp)).toBe(true);
  return resp.result;
};
const crew = (params: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  act(
    r,
    shiftId,
    'hire-crew',
    { crew: 'solo', projects: 'TOY', ...params },
    {
      evidence: [`signal:${signalId}`],
      ...extra,
    },
  );
const setLimits = async (limits: Record<string, number>) => {
  const pol = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie }))).policy;
  Object.assign(pol.limits, limits);
  await ok(w.t.req('PUT', '/api/ceo/policy', { cookie: w.owner.cookie, body: { policy: pol } }));
};

describe('hire-crew', () => {
  it('refuses two projects, an unknown project and an unknown computer', async () => {
    expect(result(await crew({ projects: 'TOY,OTHER' })).message).toContain('exactly one project');
    expect(result(await crew({ projects: 'NOPE' })).message).toContain('unknown project');
    expect(result(await crew({ workstation: 'Nowhere' })).message).toContain('no workstation named Nowhere');
    expect(await q(`SELECT 1 FROM agents WHERE name IN ('Margaret','Linus','Edsger')`)).toHaveLength(0);
  });

  it('refuses without evidence, as a single hire does', async () => {
    const res = result(
      await act(r, shiftId, 'hire-crew', { crew: 'solo', projects: 'TOY' }, { key: 'no-ev' }),
    );
    expect(res.status).toBe('refused');
    expect(res.message).toContain('evidence');
  });

  it('holds the crew back when its total passes the day limit, and hires nobody', async () => {
    await setLimits({ maxHiresPerDay: 2 });
    const res = result(await crew({ crew: 'solo' }, { key: 'over-day' }));
    expect(res.status).toBe('recommended');
    expect(res.message).toContain('limit reached');
    expect(await q(`SELECT 1 FROM agents WHERE name IN ('Margaret','Linus','Edsger')`)).toHaveLength(0);
  });

  it('hires the whole crew through the same command', async () => {
    await setLimits({ maxHiresPerDay: 20, maxCeoHiredActive: 20, maxAgentsPerRolePerProject: 5 });
    const res = result(await crew({ crew: 'solo', workstation: 'Desk' }, { key: 'ok' }));
    expect(res, JSON.stringify(res)).toMatchObject({ status: 'executed' });
    expect(res.message).toContain('Solo builder is hired:');
    expect(res.message).toContain('Linus (Builder)');
    const names = (
      await q(`SELECT name FROM agents WHERE org_id=$1 AND NOT is_builtin ORDER BY name`, [w.owner.id])
    ).map((x: any) => x.name);
    expect(names).toEqual(expect.arrayContaining(['Margaret', 'Linus', 'Edsger']));
    const ev = await q(`SELECT 1 FROM events WHERE type='AgentHired' AND payload->>'name'='Linus'`);
    expect(ev).toHaveLength(1);
  });
});
