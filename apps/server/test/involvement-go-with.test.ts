import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decidedForYou } from '../src/ceo/decided-for-you.ts';
import { relevantMemories } from '../src/ceo/memory.ts';
import { postFallbackReview } from '../src/ceo/report.ts';
import { act, appoint, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
let shiftId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const setPolicy = async (goWith: boolean, mode: 'decide' | 'recommend' = 'recommend') => {
  const cur = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
  cur.classes['card.reprioritise']!.mode = mode;
  const inv = involvementPreset('check_ins');
  inv.goWithRecommendations = goWith;
  await ok(
    owner('PUT', '/api/ceo/policy', { policy: { ...cur, involvement: inv }, confirmDelegation: true }),
  );
};
const reprioritise = async (extra: Record<string, unknown> = {}) => {
  const card = await w.card({ title: `Prioritise ${Math.random()}` });
  const res = await act(r, shiftId, 'priority', { card: card.ref, to: 1 }, extra);
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return { card, result: res.result };
};

describe('go with your recommendations', () => {
  it('off: a recommendation waits', async () => {
    await setPolicy(false);
    const { result } = await reprioritise();
    expect(result.status).not.toBe('executed');
    expect(await q(`SELECT 1 FROM involvement_decisions WHERE basis='go_with_recommendations'`)).toHaveLength(
      0,
    );
  });

  it('on: the recommendation is taken and recorded as decided for the owner', async () => {
    await setPolicy(true);
    const { result } = await reprioritise({ evidence: [] });
    expect(result.status).toBe('executed');
    const d = (await q(`SELECT * FROM involvement_decisions WHERE basis='go_with_recommendations'`))[0]!;
    expect(d).toMatchObject({ section: 'decided', reported_in: null });
    expect(d.action_id).toBe(result.actionId);
  });

  it('on: an action that fails its own checks still does not run (reserved, irreversible and kept-at-Ask-me are covered in packages/shared ceo-go-with)', async () => {
    const res = await act(r, shiftId, 'priority', { card: 'NOPE-1', to: 1 });
    expect(res.result?.status).not.toBe('executed');
  });

  it('the daily report lists it once and marks it reported', async () => {
    const before = await decidedForYou(w.t.app.ctx.pool, w.owner.id);
    expect(before.decided.length).toBeGreaterThan(0);
    await postFallbackReview(w.t.app.ctx, w.owner.id, '2026-12-22', []);
    const item = (
      await q(`SELECT body, data FROM desk_items WHERE subkind='ceo_report' ORDER BY created_at DESC LIMIT 1`)
    )[0]!;
    expect(item.body).toContain('Decided for you');
    expect(item.data.ceo.decidedForYou).toHaveLength(before.decided.length);
    expect((await decidedForYou(w.t.app.ctx.pool, w.owner.id)).decided).toHaveLength(0);
  });

  it('Correct this makes a rule Ada sees, and a repeat without citing it stays a recommendation', async () => {
    const d = (await q(`SELECT id FROM involvement_decisions WHERE basis='go_with_recommendations'`))[0]!;
    await ok(
      owner('POST', '/api/ceo/corrections', {
        involvementDecisionId: d.id,
        text: 'Leave priorities to me',
        rule: 'Never change card priorities without asking the owner first.',
        remedy: 'none',
      }),
    );
    const row = (await q(`SELECT correction_id FROM involvement_decisions WHERE id=$1`, [d.id]))[0]!;
    expect(row.correction_id).toBeTruthy();
    const mem = await relevantMemories(w.t.app.ctx, w.owner.id, 'card priorities');
    const rule = mem.find((m) => m.kind === 'correction');
    expect(rule?.text).toContain('Never change card priorities');
    // the same situation again, rule not cited: stays a recommendation
    expect((await reprioritise()).result.status).not.toBe('executed');
    // cited: Ada followed the rule, the switch may lift
    expect((await reprioritise({ evidence: [`memory:${rule!.id}`] })).result.status).toBe('executed');
  });

  it('a decision the owner took by accepting a recommendation is not listed under Decided for you', async () => {
    // a row written for an action the owner accepted (as before the fix) is left out; an Ada-taken one stays
    const d = (
      await q(`SELECT id, action_id FROM involvement_decisions WHERE basis='go_with_recommendations' LIMIT 1`)
    )[0]!;
    await q(`UPDATE involvement_decisions SET reported_in=NULL WHERE id=$1`, [d.id]);
    expect((await decidedForYou(w.t.app.ctx.pool, w.owner.id)).decided.map((x) => x.decisionId)).toContain(
      d.id,
    );
    await q(`UPDATE ceo_actions SET accepted_from=id WHERE id=$1`, [d.action_id]);
    expect(
      (await decidedForYou(w.t.app.ctx.pool, w.owner.id)).decided.map((x) => x.decisionId),
    ).not.toContain(d.id);
    await q(`UPDATE ceo_actions SET accepted_from=NULL WHERE id=$1`, [d.action_id]);
  });
});
