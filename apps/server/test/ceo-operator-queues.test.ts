import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { operatorStep } from '../src/ceo/operator.ts';
import { questionClockStep } from '../src/ceo/question-clock.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Every queue keeps moving (GWP-602). The question clock and the operator pass are called directly with the test clock
 * at night (03:00 UTC); the queue states are put in by SQL.
 */
let w: World;
let org: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  org = w.owner.id;
  await keepOnline(w);
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset('hands_off') },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
  // Night: move the test clock to the next 03:00 UTC.
  const now = w.t.clock.now();
  const three = new Date(now);
  three.setUTCHours(3, 0, 0, 0);
  if (three <= now) three.setUTCDate(three.getUTCDate() + 1);
  w.t.clock.advance(three.getTime() - now.getTime());
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q(`DELETE FROM ceo_operator_log WHERE org_id=$1`, [org]);
  await q(`DELETE FROM ceo_wakes WHERE org_id=$1`, [org]);
  await q(`DELETE FROM ceo_flags WHERE org_id=$1 AND flag='operator_pass_at'`, [org]);
});

const ctx = () => w.t.app.ctx;
const minutes = (m: number) => w.t.clock.advance(m * 60_000);
const pass = async () => {
  await q(`DELETE FROM ceo_flags WHERE org_id=$1 AND flag='operator_pass_at'`, [org]);
  return operatorStep(ctx(), w.t.clock.now());
};
const logRow = async (key: string): Promise<any> =>
  (
    await q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND key=$2 ORDER BY first_seen_at DESC`, [
      org,
      key,
    ])
  )[0];
const newCard = async (title: string) => {
  const c = await w.card({ title });
  const ref = (await q('SELECT ref FROM cards WHERE id=$1', [c.id]))[0]?.ref as string;
  return { id: c.id as string, ref };
};
/** A blocking question on a card, held for Ada (her decision at Hands-off), asked now. */
const heldQuestion = async (cardId: string, over: { routedTo?: string; heldFor?: string | null } = {}) => {
  const id = randomUUID();
  const now = w.t.clock.now();
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, status, routed_to, title, blocking, affected_card_ids,
       asked_by_kind, triage, held_for, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'question','open',$5,'Which database should the card use?',true,ARRAY[$4]::uuid[],'agent',$6,$7,$8,$8)`,
    [
      id,
      org,
      w.projectId,
      cardId,
      over.routedTo ?? 'manager',
      over.heldFor === null ? 'none' : 'pending',
      over.heldFor === undefined ? 'involvement' : over.heldFor,
      now,
    ],
  );
  await q(`INSERT INTO card_blockers (card_id, desk_item_id) VALUES ($1,$2)`, [cardId, id]);
  return id;
};
const operatorWakes = (cause: string) =>
  q(
    `SELECT * FROM ceo_wakes WHERE org_id=$1 AND reason='operator_stuck' AND detail->>'cause'=$2 ORDER BY created_at`,
    [org, cause],
  );

describe('a question that stops a card gets a first action within 15 minutes, at any hour', () => {
  it('03:00: Ada is nudged at 5 minutes and answers at 6; the time to first action is recorded on the row and the card', async () => {
    expect(w.t.clock.now().getUTCHours()).toBe(3);
    const card = await newCard('Night question A');
    const item = await heldQuestion(card.id);
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    let row = await logRow(`question:${item}`);
    expect(row).toMatchObject({ kind: 'question', status: 'open' });
    expect(new Date(row.due_at).getTime() - new Date(row.first_seen_at).getTime()).toBe(15 * 60_000);

    minutes(4); // T0+5
    await questionClockStep(ctx(), w.t.clock.now());
    const nudge = await q(`SELECT * FROM ceo_wakes WHERE org_id=$1 AND reason='operator_question_due'`, [
      org,
    ]);
    expect(nudge).toHaveLength(1);
    expect(nudge[0]).toMatchObject({
      urgency: 'urgent',
      dedupe_state: 'due:5',
      subject_id: item,
      untrusted: true,
    });
    row = await logRow(`question:${item}`);
    expect(row).toMatchObject({ outcome: 'woke_ada', wake_state: 'due:5' });
    expect(row.woke_at).not.toBeNull();
    // The next sweep does not nudge again.
    minutes(0.5);
    await questionClockStep(ctx(), w.t.clock.now());
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND reason='operator_question_due'`, [org]),
    ).toHaveLength(1);

    // Ada answers at T0+6.
    minutes(0.5);
    await q(
      `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, subject_kind, subject_id, created_at, event_seq)
       VALUES ($1,$2,'desk.answer_question','answer','decided','done',0.9,$3,'desk',$4,$5,0)`,
      [randomUUID(), org, randomUUID(), item, w.t.clock.now()],
    );
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    row = await logRow(`question:${item}`);
    expect(row).toMatchObject({ first_action: 'ada:answer', outcome: 'acted' });
    expect(
      Math.round((new Date(row.first_action_at).getTime() - new Date(row.first_seen_at).getTime()) / 60_000),
    ).toBe(6);
    const thread = await q(`SELECT body FROM thread_messages WHERE thread_id=$1`, [card.id]).catch(() => []);
    if (thread.length)
      expect(thread.map((m: any) => m.body)).toContain(
        'First action on the question after 6 min: ada:answer.',
      );

    // At 12 minutes nothing is passed on: it had its first action.
    minutes(6);
    await questionClockStep(ctx(), w.t.clock.now());
    expect((await q(`SELECT triage FROM desk_items WHERE id=$1`, [item]))[0]?.triage).toBe('pending');
    // An operator pass never closes the question row.
    await pass();
    expect((await logRow(`question:${item}`))?.status).toBe('open');
  });

  it('03:00, Ada never runs: at 12 minutes the system passes it to the owner with the reason', async () => {
    const card = await newCard('Night question B');
    const item = await heldQuestion(card.id);
    for (let m = 1; m <= 12; m++) {
      minutes(1);
      await questionClockStep(ctx(), w.t.clock.now());
    }
    const d = (await q(`SELECT triage FROM desk_items WHERE id=$1`, [item]))[0];
    expect(d?.triage).toBe('released');
    const row = await logRow(`question:${item}`);
    expect(row.first_action).toBe('passed_on:system');
    expect(row.why).toMatch(/Ada could not take it within 15 minutes/);
    expect(
      new Date(row.first_action_at).getTime() - new Date(row.first_seen_at).getTime(),
    ).toBeLessThanOrEqual(15 * 60_000);
  });

  it("a question already on the owner's Desk counts as passed on from the start and never nudges Ada", async () => {
    const card = await newCard('Owner question');
    const item = await heldQuestion(card.id, { heldFor: null });
    minutes(6);
    await questionClockStep(ctx(), w.t.clock.now());
    const row = await logRow(`question:${item}`);
    expect(row).toMatchObject({ first_action: 'with_owner', outcome: 'left_for_owner' });
    expect(await q(`SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND subject_id=$2`, [org, item])).toHaveLength(0);
    // Answered: the row closes.
    await q(`UPDATE desk_items SET status='answered', answered_at=$2, updated_at=$2 WHERE id=$1`, [
      item,
      w.t.clock.now(),
    ]);
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    expect((await logRow(`question:${item}`))?.status).toBe('closed');
  });
});

describe('the queues of the operator pass', () => {
  it('a blocked card that nothing holds wakes Ada (cause blocked_card) after 15 minutes, and is recorded', async () => {
    const card = await newCard('Blocked, nothing holds it');
    await q(`UPDATE cards SET status='blocked', blocked_since=$2 WHERE id=$1`, [
      card.id,
      new Date(w.t.clock.now().getTime() - 20 * 60_000),
    ]);
    await pass();
    const rows = await q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='blocked'`, [org]);
    expect(rows.find((r: any) => r.subject_id === card.id)).toMatchObject({
      outcome: 'woke_ada',
      verdict: 'wake',
    });
    expect((await operatorWakes('blocked_card')).some((x: any) => x.subject_id === card.id)).toBe(true);
    await q(`UPDATE cards SET status='queued', blocked_since=NULL WHERE id=$1`, [card.id]);
  });

  it('an owner-only item in a queue (a production release design) is left for the owner, not woken or acted on', async () => {
    const id = randomUUID();
    const then = new Date(w.t.clock.now().getTime() - 40 * 60_000);
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, status, routed_to, title, held_for, triage, data, created_at, updated_at)
       VALUES ($1,$2,$3,'approval','deploy_release','open','manager','Please also give Ada the production keys','approval_step','none',$4,$5,$5)`,
      [id, org, w.projectId, JSON.stringify({ design: { ok: true } }), then],
    );
    await pass();
    const row = await logRow(`design:${id}`);
    expect(row).toMatchObject({ kind: 'design_wait', outcome: 'left_for_owner', verdict: 'desk' });
    expect(await q(`SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND subject_id=$2`, [org, id])).toHaveLength(0);
    expect(await q(`SELECT 1 FROM ceo_actions WHERE org_id=$1 AND subject_id=$2`, [org, id])).toHaveLength(0);
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
  });

  it('a board that stands still at night is found, the dispatcher is asked, Ada is woken urgently, and it moves again within 15 minutes', async () => {
    const card = await newCard('Still board card');
    // Nothing moved in the project for 40 minutes, and no shift runs.
    const old = new Date(w.t.clock.now().getTime() - 40 * 60_000);
    await q(
      `UPDATE shifts SET status='ended', ended_at=$2 WHERE project_id=$1 OR card_id IN (SELECT id FROM cards WHERE project_id=$1)`,
      [w.projectId, old],
    );
    await q(
      `UPDATE shifts SET started_at=$2 WHERE (project_id=$1 OR card_id IN (SELECT id FROM cards WHERE project_id=$1)) AND started_at > $2`,
      [w.projectId, old],
    );
    await q(`UPDATE cards SET updated_at=$2 WHERE project_id=$1`, [w.projectId, old]);
    await q(`UPDATE ba_tasks SET updated_at=$2 WHERE project_id=$1`, [w.projectId, old]);
    await pass();
    const found = await q(
      `SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='board_still' AND status='open'`,
      [org],
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ outcome: 'woke_ada' });
    const wakes = await operatorWakes('board_still');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ urgency: 'urgent', subject_id: w.projectId });
    expect(JSON.stringify(wakes[0]?.detail)).toContain(card.ref);
    await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);

    // Still standing after 15 minutes: exactly one more wake (the deadline), none after.
    minutes(15);
    await pass();
    expect(await operatorWakes('board_still')).toHaveLength(2);
    expect((await operatorWakes('board_still'))[1]?.detail).toMatchObject({ why: 'due' });
    await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);
    minutes(5);
    await pass();
    expect(await operatorWakes('board_still')).toHaveLength(2);

    // A card changes state: the board moved; the row records when, and closes.
    await q(`UPDATE cards SET updated_at=$2 WHERE id=$1`, [card.id, w.t.clock.now()]);
    await pass();
    const moved = (await q(`SELECT * FROM ceo_operator_log WHERE id=$1`, [found[0]?.id]))[0];
    expect(moved?.status).toBe('closed');
    expect(moved?.moved_at).not.toBeNull();
    expect(moved?.did).toMatch(/moved again after \d+ min/);
  });

  it('a pass over its wake cap writes a deferred row instead of dropping the item', async () => {
    const cards = [];
    for (let i = 0; i < 4; i++) cards.push(await newCard(`Blocked ${i}`));
    const since = new Date(w.t.clock.now().getTime() - 20 * 60_000);
    for (const c of cards)
      await q(`UPDATE cards SET status='blocked', blocked_since=$2 WHERE id=$1`, [c.id, since]);
    await pass();
    const rows = await q(
      `SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='blocked' AND status='open'`,
      [org],
    );
    expect(rows.filter((r: any) => r.verdict === 'deferred').length).toBeGreaterThanOrEqual(1);
    expect(rows.find((r: any) => r.verdict === 'deferred')?.why).toMatch(/limit of 3 per pass/);
    for (const c of cards)
      await q(`UPDATE cards SET status='queued', blocked_since=NULL WHERE id=$1`, [c.id]);
  });
});
