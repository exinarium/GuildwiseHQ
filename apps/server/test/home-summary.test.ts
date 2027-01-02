import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { earliestReset, homeWindows } from '../src/queries/home-summary.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let orgId: string;
let member: { id: string; cookie: string };
beforeAll(async () => {
  w = await createWorld();
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
  member = await w.t.userSession(uniqueEmail('member'));
  await w.t.addOrgMember(orgId, member.id, 'member');
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const home = (cookie = w.owner.cookie) =>
  ok<any>(w.t.req('GET', '/api/home', { cookie, headers: { 'x-aom-org': orgId } }));

const runShift = (agentId: string, cardId: string | null, kind = 'card', startedAt = 'now()') =>
  q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, runtime, model, started_at)
     SELECT $1, w.user_id, $2, w.id, $3, $4, 'build', 'running', 'mock', 'mock', ${startedAt}
       FROM workstations w WHERE w.id=$5`,
    [randomUUID(), agentId, cardId, kind, w.workstationId],
  );

describe('GET /api/home', () => {
  it('counts agents working, computers, cards done this week and last week, and lists Live now', async () => {
    await freshState();
    // the computer connected before and is offline now (a never-connected one is being set up, see below)
    await q(`UPDATE workstations SET last_seen_at = now() - interval '1 day' WHERE id=$1`, [w.workstationId]);
    const grace = await w.hire('Grace', 'builder', 'senior');
    const edsger = await w.hire('Edsger', 'reviewer', 'senior');
    await w.hire('Ida', 'tester', 'junior');
    const c1 = await w.card({ title: 'Checkout page' });
    const c2 = await w.card();
    const c3 = await w.card();
    await runShift(edsger.id, c1.id, 'card', "now() - interval '5 minutes'");
    await runShift(grace.id, c1.id);
    await q(`UPDATE cards SET status='done', finalized_at=now() WHERE id=$1`, [c2.id]);
    await q(`UPDATE cards SET status='done', finalized_at=now() - interval '8 days' WHERE id=$1`, [c3.id]);

    const h = await home();
    expect(h.agents).toEqual({ working: 2, total: 3, workingNames: ['Edsger', 'Grace'] });
    expect(h.computers).toMatchObject({ total: 1, online: 0, onlyName: 'Desk', offlineNames: ['Desk'] });
    expect(h.cardsDone.thisWeek + h.cardsDone.lastWeek).toBeGreaterThanOrEqual(1);
    expect(h.cardsDone.firstOpenStage).toBeNull();
    expect(h.live).toHaveLength(2);
    expect(h.live[0]).toMatchObject({ agentName: 'Grace', kind: 'card', stage: 'build' });
    expect(h.live[0].card).toMatchObject({ id: c1.id, title: 'Checkout page', projectKey: 'TOY' });
    expect(h.projects).toEqual([
      { projectId: w.projectId, phase: null, cardsDone: 2, cardsTotal: 3, noneDone: false },
    ]);
  });

  it('counts a linked computer that never connected as being set up, not as offline', async () => {
    await freshState();
    await w.hire('Grace', 'builder', 'senior');
    await q('UPDATE workstations SET connected=false, last_seen_at=NULL WHERE id=$1', [w.workstationId]);
    expect((await home()).computers).toMatchObject({
      total: 1,
      online: 0,
      onlyName: 'Desk',
      offlineNames: [],
      settingUp: 1,
      settingUpNames: ['Desk'],
    });
    // connected before, now offline: offline as today
    await q(`UPDATE workstations SET last_seen_at = now() - interval '1 day' WHERE id=$1`, [w.workstationId]);
    expect((await home()).computers).toMatchObject({
      offlineNames: ['Desk'],
      settingUp: 0,
      settingUpNames: [],
    });
  });

  it('reports the AI plan from runs only: used today, the provider, a reported reset, never a share', async () => {
    await freshState();
    let h = await home();
    expect(h.aiPlan).toEqual({ usedToday: false, share: null, provider: null, resetsAt: null });

    const grace = await w.hire('Grace', 'builder', 'senior');
    h = await home();
    expect(h.aiPlan).toEqual({ usedToday: false, share: null, provider: 'API key', resetsAt: null });

    await runShift(grace.id, null, 'chat');
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const before = (await q('SELECT runtimes FROM workstations WHERE id=$1', [w.workstationId]))[0]?.runtimes;
    await q('UPDATE workstations SET runtimes=$2 WHERE id=$1', [
      w.workstationId,
      JSON.stringify([{ id: 'mock', available: false, usage: 'limited', limitedUntil: until }]),
    ]);
    try {
      h = await home();
      expect(h.aiPlan).toEqual({
        usedToday: true,
        share: null,
        provider: 'API key',
        resetsAt: new Date(until).toISOString(),
      });
    } finally {
      await q('UPDATE workstations SET runtimes=$2 WHERE id=$1', [
        w.workstationId,
        JSON.stringify(before ?? []),
      ]);
    }
  });

  it('names the first open stage while no card was ever done', async () => {
    await freshState();
    await w.card();
    const h = await home();
    expect(h.cardsDone).toMatchObject({ thisWeek: 0, lastWeek: 0 });
    expect(typeof h.cardsDone.firstOpenStage).toBe('string');
    expect(h.projects[0]).toMatchObject({ cardsDone: 0, cardsTotal: 1, noneDone: true });
  });

  it('a member not on the project sees no card, card title or project of it; Live now hides project-less shifts', async () => {
    await freshState();
    const grace = await w.hire('Grace', 'builder', 'senior');
    const ada = await w.hire('Bob', 'reviewer', 'senior');
    const c1 = await w.card({ title: 'Secret work' });
    await runShift(grace.id, c1.id);
    await runShift(ada.id, null, 'chat');
    await q(`UPDATE cards SET status='done', finalized_at=now() WHERE id=$1`, [(await w.card()).id]);

    const mine = await home(member.cookie);
    expect(mine.projects).toEqual([]);
    expect(mine.cardsDone).toMatchObject({ thisWeek: 0, lastWeek: 0, firstOpenStage: null });
    expect(mine.live).toHaveLength(1);
    expect(mine.live[0].card).toBeNull();
    expect(JSON.stringify(mine)).not.toContain('Secret work');
    // A member sees only the computers that hold the agents they manage.
    expect(mine.computers.total).toBe(0);

    const owner = await home();
    expect(owner.live).toHaveLength(2);
  });

  it('Live now keeps a member card shift when many newer project-less shifts run, and lists at most 10', async () => {
    await freshState();
    const grace = await w.hire('Grace', 'builder', 'senior');
    await runShift(grace.id, (await w.card()).id, 'card', "now() - interval '1 hour'");
    for (let i = 0; i < 11; i++) {
      const a = await w.hire(`Chat${i}`, 'reviewer', 'senior');
      await runShift(a.id, null, 'chat');
    }
    const mine = await home(member.cookie);
    expect(mine.live).toHaveLength(1);
    expect(mine.live[0]).toMatchObject({ agentName: 'Grace', kind: 'card' });
    const owner = await home();
    expect(owner.live).toHaveLength(10);
    expect(owner.agents.working).toBe(12);
  });

  it('a user of another organization gets nothing of this one', async () => {
    const stranger = await w.t.userSession(uniqueEmail('stranger'));
    const r = await w.t.req('GET', '/api/home', {
      cookie: stranger.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(r.status).toBe(403);
  });

  it('imports no model provider, assistant or secret code', () => {
    for (const f of ['src/queries/home-summary.ts', 'src/routes/home.ts']) {
      const src = readFileSync(join(__dirname, '..', f), 'utf8');
      const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string);
      for (const i of imports)
        expect(i).not.toMatch(/provider|assistant|ceo|anthropic|openai|secret|vault|model/i);
    }
  });
});

describe('home windows and resets', () => {
  it('starts the week on Monday 00:00 in the organization time zone', () => {
    // Monday 2026-12-14 00:30 in Auckland is Sunday 11:30 UTC.
    const now = new Date('2026-12-13T11:30:00Z');
    const auckland = homeWindows(now, 'Pacific/Auckland');
    expect(auckland.weekStart.toISOString()).toBe('2026-12-13T11:00:00.000Z');
    expect(auckland.todayStart.toISOString()).toBe('2026-12-13T11:00:00.000Z');
    const utc = homeWindows(now, 'UTC');
    expect(utc.weekStart.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(utc.todayStart.toISOString()).toBe('2026-12-13T00:00:00.000Z');
  });

  it('takes the earliest future reset of a limited runtime or account', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    expect(
      earliestReset(
        [
          { id: 'claude-code', available: false, usage: 'limited', limitedUntil: '2026-12-16T15:00:00Z' },
          {
            id: 'claude-code',
            available: true,
            accounts: [
              { usage: 'limited', limitedUntil: '2026-12-16T12:00:00Z' },
              { usage: 'limited', limitedUntil: '2026-12-16T09:00:00Z' },
            ],
          },
        ] as any,
        now,
      ),
    ).toBe('2026-12-16T12:00:00.000Z');
    expect(earliestReset([{ id: 'claude-code', available: true, usage: 'ok' }] as any, now)).toBeNull();
  });
});
