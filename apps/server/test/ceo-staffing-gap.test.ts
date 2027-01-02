import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * A staffing gap is evidence for a hire. Without a crew approved on a plan the gap hire is Ada's own hire: it counts
 * against her daily and total limits (only hires that complete the approved crew do not, see ceo-approved-crew).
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

describe('gap evidence', () => {
  it('a role a workflow step needs and nobody has is evidence enough, and the hire records it', async () => {
    const none = result(await hire('tester', 'Tia', [], 'no-evidence'));
    expect(none.status).toBe('refused');
    expect(none.message).toContain('evidence');

    const got = result(await hire('tester', 'Tia', ['gap:tester']));
    expect(got.status, JSON.stringify(got)).toBe('executed');
    expect(got.message).toContain('needs a tester the project did not have');
    const row = (await q(`SELECT evidence, result FROM ceo_actions WHERE id=$1`, [got.actionId]))[0]!;
    expect(JSON.stringify(row.evidence)).toContain('gap:tester');
    expect(row.result).toMatchObject({ evidence: 'gap:tester' });
    // TOY has no crew approved on a plan: the gap hire is Ada's own hire and counts
    expect(row.result.planCrew).toBeUndefined();
  });

  it('is refused for a role the project already has, and a second gap hire of the same role', async () => {
    expect(result(await hire('builder', 'Bob', ['gap:builder'])).status).toBe('refused');
    expect(result(await hire('tester', 'Tom', ['gap:tester'])).status).toBe('refused');
  });

  it('is refused for a role no step of the workflow needs', async () => {
    expect(result(await hire('scout', 'Sid', ['gap:scout'])).status).toBe('refused');
  });
});

describe('the limits', () => {
  it('a gap hire without an approved crew counts, and a gap past the day limit is held back', async () => {
    await setLimits({ maxHiresPerDay: 3, maxCeoHiredActive: 10, maxAgentsPerRolePerProject: 3 });
    // Tia (the tester gap hire) already counts today: two more fit the day limit of 3
    const gap = result(await hire('reviewer', 'Rae', ['gap:reviewer']));
    expect(gap.status, JSON.stringify(gap)).toBe('executed');
    expect(result(await hire('builder', 'Ed', [`signal:${signalId}`])).status).toBe('executed');
    const third = result(await hire('builder', 'Flo', [`signal:${signalId}`]));
    expect(third.status).toBe('recommended');
    expect(third.message).toContain('limit reached');
    // a plain gap is no way around the day limit
    const pre = result(await hire('pre_reviewer', 'Pia', ['gap:pre_reviewer']));
    expect(pre.status, JSON.stringify(pre)).toBe('recommended');
    expect(pre.message).toContain('limit reached');
  });

  it('the total of active Ada hires counts the gap hires too', async () => {
    await setLimits({ maxHiresPerDay: 10, maxCeoHiredActive: 4 });
    // Tia, Rae and Ed are active Ada hires: one more fits, the next is held back, a gap hire too
    expect(result(await hire('builder', 'Flo', [`signal:${signalId}`], 'flo-2')).status).toBe('executed');
    const over = result(await hire('reviewer', 'Ivy', [`signal:${signalId}`]));
    expect(over.status).toBe('recommended');
    expect(over.message).toContain('limit reached');
    const gapOver = result(await hire('pre_reviewer', 'Pia', ['gap:pre_reviewer'], 'pia-2'));
    expect(gapOver.status).toBe('recommended');
    expect(gapOver.message).toContain('limit reached');
  });

  it('the per-role limit still holds a gap-free hire back exactly as before', async () => {
    await setLimits({ maxHiresPerDay: 10, maxCeoHiredActive: 10, maxAgentsPerRolePerProject: 3 });
    // builders on TOY: Bea, Ed, Flo
    const capped = result(await hire('builder', 'Jo', [`signal:${signalId}`]));
    expect(capped.status).toBe('recommended');
    expect(capped.message).toMatch(/"Agents per role per project" is 3/);
  });
});
