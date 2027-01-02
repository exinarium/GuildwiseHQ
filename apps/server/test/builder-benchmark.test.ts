import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { benchmarkCards, builderBenchmark } from '../src/costs/benchmark.ts';
import { recordShiftEffort, recordShiftModel } from '../src/runner-gateway/shift-start.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** The builder benchmark: the real query over seeded shifts, costs, transitions, handoffs and test runs. */
let w: World;
let agent: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  await w.hire('Vera', 'builder', 'junior', { model: 'claude-sonnet-4-5', capacity: 1 });
  agent = (await q(`SELECT id FROM agents LIMIT 1`))[0]?.id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string) => w.t.req(method, url, { cookie: w.owner.cookie });
const orgId = async (): Promise<string> =>
  (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
const NOW = new Date('2026-12-18T12:00:00Z');
const at = (iso: string) => new Date(iso);

async function shift(
  cardId: string,
  model: string,
  startedAt: string,
  stage = 'build',
  outcome = 'reported',
  effort: string | null = null,
  startModel: string | null = null,
) {
  const id = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, stage, status, outcome, runtime, model, started_at, effort, start_model)
     VALUES ($1,$2,$3,$4,$5,'card',$6,'ended',$7,'claude',$8,$9,$10,$11)`,
    [id, await orgId(), agent, w.workstationId, cardId, stage, outcome, model, startedAt, effort, startModel],
  );
  return id;
}
async function cost(cardId: string, usd: number, endedAt: string, shiftId = randomUUID()) {
  await q(
    `INSERT INTO shift_costs (shift_id, org_id, agent_id, project_id, card_id, kind, model, cost_usd_micros, ended_at)
     VALUES ($1,$2,$3,$4,$5,'card','m',$6,$7)`,
    [shiftId, await orgId(), agent, w.projectId, cardId, usd, endedAt],
  );
}
let seq = 1000;
async function transition(
  cardId: string,
  fromStage: string | null,
  toStage: string,
  fromStatus: string,
  toStatus: string,
  reason: string,
  when: string,
) {
  await q(
    `INSERT INTO card_transitions (card_id, from_stage, to_stage, from_status, to_status, reason, event_seq, at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [cardId, fromStage, toStage, fromStatus, toStatus, reason, seq++, when],
  );
}
async function handoff(cardId: string, stage: string, outcome: string, when: string) {
  await q(
    `INSERT INTO card_handoffs (id, card_id, stage, outcome, note, event_seq, created_at) VALUES ($1,$2,$3,$4,'n',$5,$6)`,
    [randomUUID(), cardId, stage, outcome, seq++, when],
  );
}
async function testRun(cardId: string, result: string, when: string) {
  await q(
    `INSERT INTO test_runs (card_id, kind, result, event_seq, created_at) VALUES ($1,'feature',$2,$3,$4)`,
    [cardId, result, seq++, when],
  );
}

describe('builder benchmark', () => {
  it('computes every metric of a card from the raw rows, honours the filters and is read only', async () => {
    const c = await w.card({ title: `bench ${randomUUID().slice(0, 5)}` });
    await q(`UPDATE cards SET status='done', risk_tier='large' WHERE id=$1`, [c.id]);
    await shift(c.id, 'claude-opus-4-5', '2026-12-01T10:00:00Z');
    await shift(c.id, 'claude-opus-4-1', '2026-12-02T10:00:00Z'); // same family
    await shift(c.id, 'claude-sonnet-4-5', '2026-12-03T10:00:00Z', 'review'); // not a builder shift
    await shift(c.id, 'claude-haiku-4-5', '2026-12-04T10:00:00Z', 'build', 'rejected'); // never ran
    await cost(c.id, 3_000_000, '2026-12-01T12:00:00Z');
    await cost(c.id, 1_000_000, '2026-12-03T12:00:00Z'); // reviewer: all roles count
    await transition(
      c.id,
      'build',
      'review',
      'in_progress',
      'in_progress',
      'ReviewRequested',
      '2026-12-02T09:00:00Z',
    );
    await transition(
      c.id,
      'review',
      'build',
      'in_progress',
      'in_progress',
      'ReviewChangesRequested',
      '2026-12-02T11:00:00Z',
    );
    await transition(
      c.id,
      'review',
      'build',
      'in_progress',
      'in_progress',
      'RebaseConflict',
      '2026-12-03T11:00:00Z',
    );
    await transition(
      c.id,
      'test',
      'build',
      'in_progress',
      'in_progress',
      'TestFailed',
      '2026-12-04T11:00:00Z',
    );
    await transition(c.id, 'merge', 'done', 'in_progress', 'done', 'CardMerged', '2026-12-05T10:00:00Z');
    await handoff(c.id, 'build', 'done', '2026-12-01T11:00:00Z');
    await handoff(c.id, 'review', 'changes', '2026-12-02T10:30:00Z');
    await handoff(c.id, 'review', 'approve', '2026-12-04T10:30:00Z');
    await testRun(c.id, 'failed', '2026-12-04T10:00:00Z');
    await testRun(c.id, 'passed', '2026-12-04T12:00:00Z');

    const org = await orgId();
    const range = { start: at('2026-10-01T00:00:00Z'), end: at('2026-12-19T00:00:00Z') };
    const rows = (await benchmarkCards(w.t.app.ctx.pool, org, range, {})).filter((r) => r.id === c.id);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r?.models.sort()).toEqual(['claude-opus-4-1', 'claude-opus-4-5']);
    expect(new Date(r?.first_build_at as Date).toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(new Date(r?.finished_at as Date).toISOString()).toBe('2026-12-05T10:00:00.000Z');
    expect(Number(r?.cost_usd_micros)).toBe(4_000_000);
    expect(r?.rework).toBe(2); // review->build and test->build; the rebase conflict does not count
    expect(r?.first_review).toBe('changes');
    expect(r?.test_runs).toBe(2);
    expect(r?.test_failures).toBe(1);

    const rep = await builderBenchmark(w.t.app.ctx.pool, org, {}, NOW);
    expect(rep.from).toBe('2026-09-20');
    expect(rep.to).toBe('2026-12-18');
    const cell = rep.cells.find((x) => x.model === 'Opus' && x.size === 'large');
    expect(cell).toMatchObject({ cards: 1, accepted: 1, tooFew: true });
    expect(rep.includedCards).toBe(rep.cells.reduce((a, x) => a + x.cards, 0));

    // filters: risk tier, project, range
    expect(await benchmarkCards(w.t.app.ctx.pool, org, range, { riskTier: 'small' })).toHaveLength(0);
    expect(await benchmarkCards(w.t.app.ctx.pool, org, range, { projectId: randomUUID() })).toHaveLength(0);
    const late = { start: at('2026-12-06T00:00:00Z'), end: at('2026-12-19T00:00:00Z') };
    expect(await benchmarkCards(w.t.app.ctx.pool, org, late, {})).toHaveLength(0);

    // the route, the export and the writes
    const before = (await q('SELECT count(*)::int AS n FROM events'))[0]?.n;
    const page = await ok<any>(owner('GET', '/api/costs/benchmark?from=2026-12-01&to=2026-12-10'));
    expect(page.includedCards).toBe(1);
    const csv = await owner('GET', '/api/costs/benchmark/export.csv?from=2026-12-01&to=2026-12-10');
    expect(csv.status).toBe(200);
    const text = String(csv.body ?? (csv as any).text ?? '');
    expect(text).toContain('model,effort,size,cards,shifts,accepted,cancelled,median_hours_to_done');
    expect(text).toContain(
      'Opus,effort not recorded,large,1,2,1,0,too few to compare,1,too few to compare,1',
    );
    expect(text).toContain('TOTAL,,,1,2');
    expect((await q('SELECT count(*)::int AS n FROM events'))[0]?.n).toBe(before);
  });

  it('splits by the recorded effort, keeps legacy shifts apart and adds up to the unsplit cells', async () => {
    const done = async (efforts: Array<string | null>) => {
      const c = await w.card({ title: `effort ${randomUUID().slice(0, 5)}` });
      await q(`UPDATE cards SET status='done', risk_tier='small' WHERE id=$1`, [c.id]);
      for (const [i, e] of efforts.entries())
        await shift(c.id, 'claude-sonnet-4-5', `2026-12-0${i + 1}T10:00:00Z`, 'build', 'reported', e);
      await transition(c.id, 'merge', 'done', 'in_progress', 'done', 'CardMerged', '2026-12-08T10:00:00Z');
      return c.id as string;
    };
    const high = await done(['High']);
    const legacy = await done([null]);
    const straddle = await done([null, 'high']);
    const mixed = await done(['low', 'high']);
    const org = await orgId();
    const rep = await builderBenchmark(w.t.app.ctx.pool, org, {}, NOW);
    const parts = rep.effortCells.filter((x) => x.model === 'Sonnet' && x.size === 'small');
    const by = Object.fromEntries(parts.map((x) => [x.effort, x]));
    expect(by.high).toMatchObject({ cards: 1, shifts: 1 });
    expect(by['effort not recorded']).toMatchObject({ cards: 2, shifts: 3 });
    expect(by.mixed).toMatchObject({ cards: 1, shifts: 2 });
    const total = rep.cells.find((x) => x.model === 'Sonnet' && x.size === 'small');
    expect(total?.cards).toBe(parts.reduce((a, x) => a + x.cards, 0));
    expect(total?.shifts).toBe(parts.reduce((a, x) => a + x.shifts, 0));
    expect(rep.efforts).toContain('effort not recorded');
    expect([high, legacy, straddle, mixed]).toHaveLength(4);
  });

  it('projects the recorded effort onto the shift row and leaves the others NULL', async () => {
    const c = await w.card({ title: `rec ${randomUUID().slice(0, 5)}` });
    const withEffort = await shift(c.id, 'claude-sonnet-4-5', '2026-12-01T10:00:00Z');
    const without = await shift(c.id, 'claude-sonnet-4-5', '2026-12-02T10:00:00Z');
    await recordShiftEffort(w.t.app.ctx, withEffort, 'xhigh');
    await recordShiftEffort(w.t.app.ctx, without, undefined);
    const e = async (id: string) => (await q('SELECT effort FROM shifts WHERE id=$1', [id]))[0]?.effort;
    expect(await e(withEffort)).toBe('xhigh');
    expect(await e(without)).toBeNull();
  });

  it('attributes a raised shift to its recorded start model and keeps legacy shifts on shifts.model', async () => {
    const raised = await w.card({ title: `raised ${randomUUID().slice(0, 5)}` });
    await q(`UPDATE cards SET status='done', risk_tier='large' WHERE id=$1`, [raised.id]);
    await shift(
      raised.id,
      'claude-sonnet-4-5',
      '2026-12-01T10:00:00Z',
      'build',
      'reported',
      null,
      'claude-opus-4-1',
    );
    await transition(raised.id, 'merge', 'done', 'in_progress', 'done', 'CardMerged', '2026-12-08T10:00:00Z');
    const legacy = await w.card({ title: `legacy ${randomUUID().slice(0, 5)}` });
    await q(`UPDATE cards SET status='done', risk_tier='large' WHERE id=$1`, [legacy.id]);
    await shift(legacy.id, 'claude-sonnet-4-5', '2026-12-01T10:00:00Z');
    await transition(legacy.id, 'merge', 'done', 'in_progress', 'done', 'CardMerged', '2026-12-08T10:00:00Z');
    const rows = await benchmarkCards(
      w.t.app.ctx.pool,
      await orgId(),
      { start: at('2026-10-01T00:00:00Z'), end: at('2026-12-19T00:00:00Z') },
      {},
    );
    expect(rows.find((r) => r.id === raised.id)?.models).toEqual(['claude-opus-4-1']);
    expect(rows.find((r) => r.id === legacy.id)?.models).toEqual(['claude-sonnet-4-5']);
  });

  it('projects the recorded start model onto the shift row and leaves the others NULL', async () => {
    const c = await w.card({ title: `recm ${randomUUID().slice(0, 5)}` });
    const withModel = await shift(c.id, 'claude-sonnet-4-5', '2026-12-01T10:00:00Z');
    const without = await shift(c.id, 'claude-sonnet-4-5', '2026-12-02T10:00:00Z');
    await recordShiftModel(w.t.app.ctx, withModel, 'claude-opus-4-1');
    await recordShiftModel(w.t.app.ctx, without, undefined);
    const m = async (id: string) =>
      (await q('SELECT start_model FROM shifts WHERE id=$1', [id]))[0]?.start_model;
    expect(await m(withModel)).toBe('claude-opus-4-1');
    expect(await m(without)).toBeNull();
  });

  it('refuses a member like the Costs report', async () => {
    const m = await w.t.userSession(uniqueEmail('member'));
    await w.t.addOrgMember(await orgId(), m.id, 'member');
    const headers = { 'x-aom-org': await orgId() };
    const status = async (url: string) => (await w.t.req('GET', url, { cookie: m.cookie, headers })).status;
    expect(await status('/api/costs')).toBe(403);
    expect(await status('/api/costs/benchmark')).toBe(403);
    expect(await status('/api/costs/benchmark/export.csv')).toBe(403);
  });
});
