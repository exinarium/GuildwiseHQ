import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * The crew the owner approved on the plan (projects.approved_crew): hires that only complete it stay outside Ada's daily
 * and total hire limits; later extra hires count, and the 3rd in a day and the 7th active are held back (defaults).
 */
let w: World;
let r: FakeRunner;
let shiftId: string;
let signalId: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await w.hire('Ben', 'ba', 'senior');
  await w.hire('Bea', 'builder', 'junior');
  await w.hire('Rex', 'reviewer', 'senior');
  await appoint(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
  signalId = randomUUID();
  await q(
    `INSERT INTO ba_signals (id, org_id, project_id, kind, fingerprint, urgency, subject, count, status, first_seen_at, last_seen_at)
     VALUES ($1,$2,$3,'unclaimed','fp-1','normal','{"title":"Builder queue is long"}',3,'open',now(),now())`,
    [signalId, w.owner.id, w.projectId],
  );
  // The owner approved 3 builders and 2 reviewers; the project has 1 of each. The shape the setup records: only the
  // roles it staffs, so the tester and writer the owner set to 0 are missing.
  await q(`UPDATE projects SET approved_crew=$2::jsonb WHERE id=$1`, [
    w.projectId,
    JSON.stringify({
      roles: [
        { roleKey: 'ba', count: 1 },
        { roleKey: 'builder', count: 3 },
        { roleKey: 'reviewer', count: 2 },
      ],
      reusedAgentIds: [],
      hiredAgentIds: [],
    }),
  ]);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
// biome-ignore lint/suspicious/noExplicitAny: response bodies
const result = (resp: any) => {
  expect(resp.ok, JSON.stringify(resp)).toBe(true);
  return resp.result;
};
const hire = (role: string, name: string, evidence: string[], key = name) =>
  act(
    r,
    shiftId,
    'hire',
    {
      role,
      seniority: role === 'reviewer' ? 'senior' : 'junior',
      workstation: 'Desk',
      projects: 'TOY',
      name,
    },
    { evidence, key },
  );
const setLimits = async (limits: Record<string, number>) => {
  const pol = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy;
  Object.assign(pol.limits, limits);
  await ok(owner('PUT', '/api/ceo/policy', { policy: pol }));
};

describe('the approved crew', () => {
  it('a role the owner set to 0 is no gap', async () => {
    expect(result(await hire('tester', 'Tia', ['gap:tester'])).status).toBe('refused');
  });

  it('a writer is no gap when the approved crew has none (docs off)', async () => {
    expect(result(await hire('writer', 'Wes', ['gap:writer'])).status).toBe('refused');
  });

  it('hires that complete the approved crew do not count; later extra hires do (3rd in a day held back)', async () => {
    await setLimits({ maxHiresPerDay: 2, maxCeoHiredActive: 6, maxAgentsPerRolePerProject: 3 });
    // builders 1 of 3, reviewers 1 of 2: three hires complete the crew, none counts
    for (const [role, name] of [
      ['builder', 'Cal'],
      ['builder', 'Dot'],
      ['reviewer', 'Rae'],
    ] as const) {
      const got = result(await hire(role, name, [`gap:${role}`]));
      expect(got.status, JSON.stringify(got)).toBe('executed');
      const row = (await q(`SELECT result FROM ceo_actions WHERE id=$1`, [got.actionId]))[0]!;
      expect(row.result).toMatchObject({ planCrew: true });
    }
    // the crew is complete now: gap evidence no longer holds
    expect(result(await hire('builder', 'Eli', ['gap:builder'], 'eli-gap')).status).toBe('refused');
    // extra hires count: two fit the day limit, the third is held back
    expect(result(await hire('reviewer', 'Ed', [`signal:${signalId}`])).status).toBe('executed');
    const flo = result(await hire('tester', 'Flo', [`signal:${signalId}`]));
    expect(flo.status, JSON.stringify(flo)).toBe('executed');
    const third = result(await hire('tester', 'Gus', [`signal:${signalId}`]));
    expect(third.status).toBe('recommended');
    expect(third.message).toContain('limit reached');
  });

  it('the total of active Ada hires counts only the extra hires (7th held back at the default 6)', async () => {
    await setLimits({
      maxHiresPerDay: 10,
      maxCeoHiredActive: 6,
      maxAgentsPerRolePerProject: 10,
      maxActionsPerSubjectPerDay: 10,
    });
    // Ed and Flo are the 2 extra hires so far: 4 more fit, the 7th is held back
    for (const name of ['Hal', 'Ivy', 'Jo', 'Kai']) {
      const got = result(await hire('builder', name, [`signal:${signalId}`]));
      expect(got.status, JSON.stringify(got)).toBe('executed');
    }
    const seventh = result(await hire('builder', 'Lu', [`signal:${signalId}`]));
    expect(seventh.status).toBe('recommended');
    expect(seventh.message).toContain('limit reached');
  });
});
