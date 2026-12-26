import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { badgeCountFor } from '../src/push/sender.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

// GWP-387: an item Ada annotated still waits for the owner, so it stays in Waiting on you with her recommendation.
let w: World;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q('TRUNCATE desk_items CASCADE');
  await q('DELETE FROM desk_snoozes');
});

const scope = () => ({ orgId, projectId: w.projectId, audience: 'project' as const });
const system = { kind: 'system', id: null } as const;

/** An open approval item with Ada's annotation: the ceo action, her recommendation and (as the old code wrote it) the decision block. */
async function annotated(
  subkind: string,
  text: string | null,
  opts: { decisionBlock?: boolean } = {},
): Promise<{ id: string; actionId: string }> {
  const deskItemId = randomUUID();
  const actionId = randomUUID();
  const card = await w.card();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'approval',
          subkind,
          title: `GWP-356 ${subkind}`,
          body: '',
          options: [],
          blocking: false,
          pinned: true,
          cardId: card.id,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  await q(
    `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, subject_kind, subject_id, reason, confidence, idem_key, created_at, event_seq)
     VALUES ($1,$2,'desk.triage','annotate','recommended','recommended','desk',$3,'Only a nit is left.',0.8,$4,now(),1)`,
    [actionId, orgId, deskItemId, `k-${actionId}`],
  );
  await q(
    `UPDATE desk_items SET ceo_action_id=$2, ceo_recommendation=$3,
       data = COALESCE(data,'{}'::jsonb) || $4::jsonb WHERE id=$1`,
    [
      deskItemId,
      actionId,
      text ? { actionId, option: null, text, reason: 'Only a nit is left.', confidence: 0.8 } : null,
      JSON.stringify(
        opts.decisionBlock === false
          ? {}
          : {
              ceoDecision: { question: 'q', decision: 'Annotated', reason: 'r', questionItemId: deskItemId },
            },
      ),
    ],
  );
  // The card the item holds, in the state each decision subkind needs to count as waiting.
  if (subkind === 'requirement_gap')
    await q('UPDATE cards SET finalize_desk_item_id=$2 WHERE id=$1', [card.id, deskItemId]);
  if (subkind === 'large_merge')
    await q(`UPDATE cards SET finalize_state='awaiting_approval' WHERE id=$1`, [card.id]);
  if (subkind === 'approval_step')
    await q(
      `UPDATE desk_items SET data = data || jsonb_build_object('stageId', (SELECT stage FROM cards WHERE id=$2)) WHERE id=$1`,
      [deskItemId, card.id],
    );
  return { id: deskItemId, actionId };
}

const desk = (qs = '') => ok<any>(w.t.req('GET', `/api/desk${qs}`, { cookie: w.owner.cookie }));
const find = async (id: string) => (await desk('?status=all')).items.find((i: any) => i.id === id);

describe('Desk: an item Ada annotated', () => {
  const cases: Array<[string, string, string]> = [
    ['requirement_gap', 'Finish anyway', 'approved'],
    ['large_merge', 'Approve merge', 'approved'],
    ['approval_step', 'Send back', 'send_back'],
    ['manual_qa', 'Skip the test', 'skip'],
  ];
  for (const [subkind, text, choice] of cases) {
    it(`${subkind}: stays in Waiting on you, no CEO decision, recommendation maps to ${choice}`, async () => {
      const { id } = await annotated(subkind, text);
      const list = await desk();
      const i = list.items.find((x: any) => x.id === id);
      expect(i).toBeTruthy();
      expect(i.status).toBe('open');
      expect(i.attention).toBe('waiting');
      expect(i.ceoDecision).toBeUndefined();
      expect(i.ceo.recommendation.choice).toBe(choice);
      expect(list.counts.waiting).toBe(1);
      expect(list.counts.ceoDecisions).toBeUndefined();
      expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(1);
    });
  }

  it('an unmapped recommendation has no choice', async () => {
    const { id } = await annotated('requirement_gap', "Don't finish anyway");
    expect((await find(id)).ceo.recommendation.choice).toBeNull();
  });

  it('snoozing hides it for the one who snoozed it', async () => {
    const { id } = await annotated('requirement_gap', 'Finish anyway');
    await ok(w.t.req('POST', `/api/desk/${id}/snooze`, { cookie: w.owner.cookie, body: { days: 3 } }));
    expect((await desk()).items.find((x: any) => x.id === id)).toBeUndefined();
  });

  it('an owner resolving it records that the recommendation was accepted, and it is no CEO decision afterwards', async () => {
    const { id, actionId } = await annotated('requirement_gap', 'Finish anyway');
    await ok(
      w.t.req('POST', `/api/desk/${id}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'approved' },
      }),
    );
    const after = await find(id);
    expect(after.ceoDecision).toBeUndefined();
    const a = (await q('SELECT response FROM ceo_actions WHERE id=$1', [actionId]))[0]!;
    expect(a.response).toBe('accepted');
  });

  it('records a different choice as different', async () => {
    const { id, actionId } = await annotated('requirement_gap', 'Finish anyway');
    await ok(
      w.t.req('POST', `/api/desk/${id}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'rejected' },
      }),
    );
    expect((await q('SELECT response FROM ceo_actions WHERE id=$1', [actionId]))[0]!.response).toBe(
      'different',
    );
  });
});
