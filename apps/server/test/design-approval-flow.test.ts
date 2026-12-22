import { type CeoPolicy, DESIGN_REVIEW_CAPABILITY, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepSubworkflows } from '../src/commands/subworkflows.ts';
import { act, appoint, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { designed, hireLeanTeam, leanPipeline, planned, resetLean } from './helpers/lean.ts';
import { cardRow } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, fullFields, ok, type World } from './helpers/world.ts';

/**
 * Design approval by another architect (code v9), end to end through the runner protocol: at hands-off the design goes
 * to a second architect, two send-backs hand it to Ada, and the owner's Desk never gets a design approval.
 */
let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' },
    project: { workflowKey: 'code' },
    lean: true,
    designGate: true,
    integrationTests: 'off',
  });
  r = await w.connectRunner({ capabilities: ['ceo:1', DESIGN_REVIEW_CAPABILITY] });
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

const setLevel = async (level: 'hands_off' | 'check_ins') => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset(level) },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};

async function team() {
  await freshState();
  await resetLean();
  w.t.app.ctx.services.dispatcher.cooldown.clear();
  await q(`UPDATE projects SET design_gate=true WHERE id=$1`, [w.projectId]);
  await hireLeanTeam(w);
  await w.hire('Ari', 'architect', 'senior');
  await appoint(w, 'Ada Prime');
}

/** Design approval items that reach the owner (not held for Ada). */
const ownerDesignItems = async (cardId: string) =>
  q(
    `SELECT id FROM desk_items WHERE $1 = ANY(affected_card_ids) AND subkind='approval_step'
       AND data ? 'design' AND triage <> 'pending' AND held_for IS NULL`,
    [cardId],
  );

const review = (outcomeId: 'approve' | 'send_back', data: Record<string, unknown>, note = 'reviewed') => ({
  kind: 'outcome',
  outcomeId,
  note,
  data,
});

const MISSING = 'Acceptance criterion "the hands-off test" is not addressed';

describe('design approval by another architect (hands-off)', () => {
  it('a weak design is sent back with the reason on the thread, in the history and in the next brief', async () => {
    await team();
    await setLevel('hands_off');
    const card = await w.card({
      title: 'weak',
      fields: fullFields({ affectedAreas: 'apps/web/src/components/' }),
    });
    await p.run('Pia', planned());
    await p.run('Arc', designed(card.ref));
    expect(await cardRow(card.id)).toMatchObject({ stage: 'design_review' });

    const rv = await p.run(
      'Ari',
      review('send_back', {
        reasons: [MISSING],
        criteria: [{ criterion: 'the hands-off test', verdict: 'missing' }],
      }),
    );
    expect(rv.start.brief.designReview).toMatchObject({ round: 1, designerNames: ['Arc'] });
    expect((await cardRow(card.id)).stage).toBe('investigate');

    const thread = await q(
      `SELECT m.body FROM thread_messages m JOIN threads t ON t.id = m.thread_id WHERE t.card_id=$1`,
      [card.id],
    );
    expect(thread.some((m: any) => String(m.body).includes(MISSING))).toBe(true);
    const hist = await q(
      `SELECT summary, reason, agent_id FROM card_activity WHERE card_id=$1 AND kind='approval'`,
      [card.id],
    );
    expect(hist.some((h: any) => String(h.reason ?? h.summary).includes(MISSING))).toBe(true);

    // The designer's next brief carries the reason.
    const next = await p.next('Arc');
    expect(next.brief.card.reworkRound).toBeGreaterThan(0);
    expect(next.brief.reviewComments.at(-1)?.comments).toContain(MISSING);
  });

  it('two send-backs go to Ada, she approves, and the owner never gets a design approval', async () => {
    await team();
    await setLevel('hands_off');
    const card = await w.card({
      title: 'e2e',
      fields: fullFields({ affectedAreas: 'apps/web/src/components/' }),
    });
    await p.run('Pia', planned());
    await p.run('Arc', designed(card.ref));
    expect((await cardRow(card.id)).stage).toBe('design_review');
    expect(await ownerDesignItems(card.id)).toEqual([]);

    await p.run('Ari', review('send_back', { reasons: ['No rollback plan'] }));
    expect((await cardRow(card.id)).stage).toBe('investigate');
    expect(await ownerDesignItems(card.id)).toEqual([]);

    await p.run('Arc', designed(card.ref));
    expect((await cardRow(card.id)).stage).toBe('design_review');
    const second = await p.run('Ari', review('send_back', { reasons: ['Still no rollback plan'] }));
    expect(second.start.brief.designReview?.round).toBe(2);
    // The second send-back goes to Ada at the gate, not back to the reviewer or the designer.
    expect(await cardRow(card.id)).toMatchObject({ stage: 'design_gate' });
    expect((await cardRow(card.id)).design_approval).toMatchObject({ route: 'ada', sendBacks: 2 });
    // The gate opens its approval step: it is held for Ada, not put on the owner's Desk.
    await sweepSubworkflows(w.t.app.ctx);
    expect((await cardRow(card.id)).approval).toMatchObject({ state: 'open' });
    expect(await ownerDesignItems(card.id)).toEqual([]);

    // Ada decides.
    await keepOnline(w);
    await wakeNow(w);
    const { shiftId } = await startCeoShift(w, r, r.received.length);
    const res = await act(r, shiftId, 'approve-step', {
      card: card.id,
      decision: 'approve',
      note: 'the rollback is covered by the existing migration tooling',
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect((await cardRow(card.id)).stage, JSON.stringify(res)).toBe('build');
    expect((await cardRow(card.id)).design_approval).toMatchObject({
      state: 'approved',
      decidedBy: { role: 'ada' },
    });
    expect(await ownerDesignItems(card.id)).toEqual([]);

    const kinds = await q(
      `SELECT type FROM events WHERE (type LIKE 'DesignReview%' OR type LIKE 'DesignApproval%')
          AND payload->>'cardId'=$1 ORDER BY seq`,
      [card.id],
    );
    expect(kinds.map((k: any) => k.type)).toEqual([
      'DesignReviewRequested',
      'DesignApprovalDecided',
      'DesignReviewRequested',
      'DesignApprovalDecided',
      'DesignApprovalEscalated',
    ]);
    const hist = await q(`SELECT summary FROM card_activity WHERE card_id=$1 AND kind='approval'`, [card.id]);
    expect(hist.length).toBeGreaterThanOrEqual(5);
  });

  it('an architect approval moves the card on to Build, as an owner approval does', async () => {
    await team();
    await setLevel('hands_off');
    const card = await w.card({
      title: 'good',
      fields: fullFields({ affectedAreas: 'apps/web/src/components/' }),
    });
    await p.run('Pia', planned());
    await p.run('Arc', designed(card.ref));
    await p.run('Ari', review('approve', { criteria: [{ criterion: 'all', verdict: 'addressed' }] }, 'fits'));
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build' });
    expect((await cardRow(card.id)).design_approval).toMatchObject({
      state: 'approved',
      decidedBy: { role: 'architect', name: 'Ari' },
    });
    expect(await ownerDesignItems(card.id)).toEqual([]);
  });
});
