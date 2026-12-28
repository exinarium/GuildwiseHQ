import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { operatorStep } from '../src/ceo/operator.ts';
import { insertRow, operatorEntriesOfPeriod } from '../src/ceo/operator-log.ts';
import { firstActionWhy, questionClockStep } from '../src/ceo/question-clock.ts';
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
  // The owner's quiet hours cover the night: the question rule and the still board must not wait for them.
  await q(`UPDATE ceo_settings SET settings = COALESCE(settings, '{}'::jsonb) || $2::jsonb WHERE org_id=$1`, [
    org,
    JSON.stringify({ quietHours: { from: '22:00', to: '07:00' } }),
  ]);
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
    expect(row.why).toBe('Ada Prime acted on the question (answer)');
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
    expect(row.why).toMatch(/Ada Prime could not take it within 15 minutes/);
    expect(
      new Date(row.first_action_at).getTime() - new Date(row.first_seen_at).getTime(),
    ).toBeLessThanOrEqual(15 * 60_000);
  });

  it('a question Ada acted on that still blocks the card wakes her once more after 60 minutes', async () => {
    const card = await newCard('Night question follow-up');
    const item = await heldQuestion(card.id);
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    minutes(1);
    await q(
      `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, confidence, idem_key, subject_kind, subject_id, created_at, event_seq)
       VALUES ($1,$2,'desk.answer_question','route','decided','done',0.9,$3,'desk',$4,$5,0)`,
      [randomUUID(), org, randomUUID(), item, w.t.clock.now()],
    );
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    expect((await logRow(`question:${item}`))?.first_action).toBe('ada:route');
    const followUps = () =>
      q(`SELECT * FROM ceo_wakes WHERE org_id=$1 AND subject_id=$2 AND dedupe_state='follow_up'`, [
        org,
        item,
      ]);
    minutes(50);
    await questionClockStep(ctx(), w.t.clock.now());
    expect(await followUps()).toHaveLength(0);
    minutes(10); // 60 minutes after the first action
    await questionClockStep(ctx(), w.t.clock.now());
    expect(await followUps()).toHaveLength(1);
    expect((await followUps())[0]).toMatchObject({ reason: 'operator_question_due', urgency: 'urgent' });
    expect((await logRow(`question:${item}`))?.wake_state).toBe('follow_up');
    minutes(5);
    await questionClockStep(ctx(), w.t.clock.now());
    expect(await followUps()).toHaveLength(1);
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [item]);
  });

  it('03:00, a question routed to an agent that nobody takes goes up the chain at 12 minutes', async () => {
    const card = await newCard('Night question agent');
    const item = await heldQuestion(card.id, { routedTo: 'agent', heldFor: null });
    for (let m = 1; m <= 12; m++) {
      minutes(1);
      await questionClockStep(ctx(), w.t.clock.now());
    }
    const row = await logRow(`question:${item}`);
    expect(row.first_action).toBe('passed_on:system');
    expect(
      new Date(row.first_action_at).getTime() - new Date(row.first_seen_at).getTime(),
    ).toBeLessThanOrEqual(15 * 60_000);
    expect((await q(`SELECT routed_to FROM desk_items WHERE id=$1`, [item]))[0]?.routed_to).not.toBe('agent');
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [item]);
  });

  it("a question already on the owner's Desk counts as passed on from the start and never nudges Ada", async () => {
    const card = await newCard('Owner question');
    const item = await heldQuestion(card.id, { heldFor: null });
    minutes(6);
    await questionClockStep(ctx(), w.t.clock.now());
    const row = await logRow(`question:${item}`);
    expect(row).toMatchObject({ first_action: 'with_owner', outcome: 'left_for_owner' });
    // The daily report shows a reason for every entry.
    expect(row.why).toMatch(/asked on your Desk/);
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

describe('the daily report lists each Desk item once', () => {
  it('a blocking escalation the pass already left for the owner shows only the pass entry; a question alone shows its own, with a reason', async () => {
    const ownerItem = async (title: string) => {
      const id = randomUUID();
      const now = w.t.clock.now();
      await q(
        `INSERT INTO desk_items (id, org_id, project_id, kind, status, routed_to, title, blocking, asked_by_kind, triage, created_at, updated_at)
         VALUES ($1,$2,$3,'escalation','open','manager',$4,true,'agent','none',$5,$5)`,
        [id, org, w.projectId, title, now],
      );
      return id;
    };
    const since = new Date(w.t.clock.now().getTime() - 60_000);
    const kept = await ownerItem('The cache volume is full');
    const lone = await ownerItem('Which region?');
    await insertRow(
      ctx().pool,
      {
        orgId: org,
        projectId: w.projectId,
        key: `env:${kept}`,
        kind: 'blocked',
        verdict: 'desk',
        outcome: 'left_for_owner',
        saw: 'an environment problem was reported: The cache volume is full',
        did: 'Left it for you.',
        why: 'your setting for this is Ask me',
        subjectKind: 'desk',
        subjectId: kept,
        linkLabel: 'The cache volume is full',
        level: 'hands_off',
      },
      w.t.clock.now(),
    );
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    expect((await logRow(`question:${kept}`))?.first_action).toBe('with_owner');
    expect((await logRow(`question:${lone}`))?.first_action).toBe('with_owner');

    const entries = await operatorEntriesOfPeriod(ctx().pool, org, since);
    const onKept = entries.filter((e) => e.link?.id === kept || e.key === `question:${kept}`);
    expect(onKept).toHaveLength(1);
    expect(onKept[0]).toMatchObject({ key: `env:${kept}`, outcome: 'left_for_owner' });
    const onLone = entries.filter((e) => e.key === `question:${lone}`);
    expect(onLone).toHaveLength(1);
    expect(onLone[0]?.why).toBeTruthy();
    for (const id of [kept, lone]) await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
  });

  it("a card's conflict escalation seen by the pass and the question clock gives one entry", async () => {
    const card = await newCard('Conflict report once');
    const id = randomUUID();
    const now = w.t.clock.now();
    const since = new Date(now.getTime() - 60_000);
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, subkind, status, routed_to, title, blocking,
         affected_card_ids, asked_by_kind, triage, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'escalation','conflict_unresolved','open','manager',$5,true,ARRAY[$4]::uuid[],'system','none',$6,$6)`,
      [id, org, w.projectId, card.id, `${card.ref} has a conflict DevOps could not resolve`, now],
    );
    try {
      await pass();
      const conflictRow = await logRow(`conflict:${id}`);
      expect(conflictRow).toMatchObject({ subject_kind: 'card', subject_id: card.id, desk_item_id: id });
      minutes(1);
      await questionClockStep(ctx(), w.t.clock.now());
      expect(await logRow(`question:${id}`)).toMatchObject({ desk_item_id: id });

      const entries = await operatorEntriesOfPeriod(ctx().pool, org, since);
      const onItem = entries.filter((e) => e.key === `conflict:${id}` || e.key === `question:${id}`);
      expect(onItem.map((e) => e.key)).toEqual([`conflict:${id}`]);
    } finally {
      await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
      // the card is no longer on the board for the later tests of this file
      await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
    }
  });

  it('an open question row and its 5-minute nudge carry a reason before any first action', async () => {
    const card = await newCard('Night question reason');
    const item = await heldQuestion(card.id);
    minutes(1);
    await questionClockStep(ctx(), w.t.clock.now());
    expect((await logRow(`question:${item}`))?.why).toMatch(/within 15 minutes, at any hour/);
    minutes(4);
    await questionClockStep(ctx(), w.t.clock.now());
    const row = await logRow(`question:${item}`);
    expect(row).toMatchObject({ outcome: 'woke_ada' });
    expect(row.why).toMatch(/no first action after 5 minutes/);
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [item]);
  });
});

describe('every first action on a question carries a reason for the report', () => {
  it.each([
    'with_owner',
    'answered',
    'taken_by:Mary',
    'passed_on:escalated',
    'passed_on:owner',
    'ada:route',
    'passed_on:system',
  ])('%s has a reason', (label) => {
    expect(firstActionWhy(label).length).toBeGreaterThan(0);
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

  /** An open Desk item of the given subkind on a card, put in by SQL. */
  const deskItem = async (cardId: string | null, subkind: string, over: { triage?: string } = {}) => {
    const id = randomUUID();
    const then = new Date(w.t.clock.now().getTime() - 40 * 60_000);
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, subkind, status, routed_to, title, triage, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'escalation',$5,'open','manager',$6,$7,$8,$8)`,
      [id, org, w.projectId, cardId, subkind, `Item ${subkind}`, over.triage ?? 'none', then],
    );
    return id;
  };

  it('a merge conflict nobody resolved wakes Ada (cause merge_conflict), with the title as untrusted data', async () => {
    const card = await newCard('Conflict card');
    const item = await deskItem(card.id, 'conflict_unresolved');
    await pass();
    expect(await logRow(`conflict:${item}`)).toMatchObject({
      kind: 'merge_conflict',
      verdict: 'wake',
      outcome: 'woke_ada',
      subject_id: card.id,
    });
    const wake = (await operatorWakes('merge_conflict')).find((x: any) => x.detail?.deskItemId === item);
    expect(wake).toMatchObject({ untrusted: true, subject_id: card.id });
    // Resolved: the row closes on the next pass.
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [item]);
    await pass();
    expect((await logRow(`conflict:${item}`))?.status).toBe('closed');
  });

  it('a failed merge check on the Desk wakes Ada (cause merge_check)', async () => {
    const card = await newCard('Merge check failed card');
    const item = await deskItem(card.id, 'finalize_failed');
    await pass();
    expect(await logRow(`mergecheck:${card.id}:${item}`)).toMatchObject({
      kind: 'merge_check',
      verdict: 'wake',
      outcome: 'woke_ada',
    });
    expect((await operatorWakes('merge_check')).some((x: any) => x.detail?.deskItemId === item)).toBe(true);
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [item]);
  });

  it('a card in the merge stage that nothing moved for 30 minutes wakes Ada (cause merge_check)', async () => {
    const card = await newCard('Idle finalize card');
    await q(`UPDATE cards SET stage='finalize', status='queued', updated_at=$2 WHERE id=$1`, [
      card.id,
      new Date(w.t.clock.now().getTime() - 31 * 60_000),
    ]);
    await pass();
    expect(await logRow(`mergecheck:${card.id}:idle`)).toMatchObject({
      kind: 'merge_check',
      verdict: 'wake',
      outcome: 'woke_ada',
      subject_id: card.id,
    });
    expect((await operatorWakes('merge_check')).some((x: any) => x.subject_id === card.id)).toBe(true);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
  });

  it('a draft whose spec task waits 30 minutes for a BA wakes Ada (cause draft_ba)', async () => {
    const card = await newCard('Draft waiting for a BA');
    const task = randomUUID();
    const then = new Date(w.t.clock.now().getTime() - 35 * 60_000);
    await q(
      `INSERT INTO ba_tasks (id, org_id, project_id, card_id, kind, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'spec_card','queued',$5,$5)`,
      [task, org, w.projectId, card.id, then],
    );
    await pass();
    expect(await logRow(`draftba:${task}`)).toMatchObject({
      kind: 'draft_ba',
      verdict: 'wake',
      outcome: 'woke_ada',
      subject_id: card.id,
    });
    expect((await operatorWakes('draft_ba')).some((x: any) => x.subject_id === card.id)).toBe(true);
    await q(`UPDATE ba_tasks SET status='cancelled' WHERE id=$1`, [task]);
    await q(`UPDATE cards SET status='cancelled' WHERE id=$1`, [card.id]);
  });

  it('an owner-only design held for Ada is released to the owner by the pass, with the reason', async () => {
    const id = randomUUID();
    const then = new Date(w.t.clock.now().getTime() - 40 * 60_000);
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, status, routed_to, title, held_for, triage, data, created_at, updated_at)
       VALUES ($1,$2,$3,'approval','deploy_release','open','manager','Release to production','approval_step','pending',$4,$5,$5)`,
      [id, org, w.projectId, JSON.stringify({ design: { ok: true } }), then],
    );
    await pass();
    expect(await logRow(`design:${id}`)).toMatchObject({ outcome: 'left_for_owner', verdict: 'desk' });
    expect((await q(`SELECT triage FROM desk_items WHERE id=$1`, [id]))[0]?.triage).toBe('released');
    expect(await q(`SELECT 1 FROM ceo_wakes WHERE org_id=$1 AND subject_id=$2`, [org, id])).toHaveLength(0);
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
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

  /** Nothing moved in the project for 40 minutes, and no shift runs. */
  const stillBoard = async () => {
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
  };
  const openStill = () =>
    q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='board_still' AND status='open'`, [org]);

  it('a board that stands still at night is found, the dispatcher is asked, Ada is woken urgently, and it moves again within 15 minutes', async () => {
    const card = await newCard('Still board card');
    await stillBoard();
    const kick = vi.spyOn(ctx().services.dispatcher, 'trigger');
    try {
      await pass();
      expect(kick).toHaveBeenCalled();
    } finally {
      kick.mockRestore();
    }
    const found = await openStill();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ outcome: 'woke_ada' });
    const wakes = await operatorWakes('board_still');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ urgency: 'urgent', subject_id: w.projectId, untrusted: true });
    expect(JSON.stringify(wakes[0]?.detail)).toContain(card.ref);
    await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);

    // Ada acts at +10 minutes: a card changes state. The next pass records when it moved, and closes the row.
    minutes(10);
    await q(`UPDATE cards SET updated_at=$2 WHERE id=$1`, [card.id, w.t.clock.now()]);
    await pass();
    const moved: any = (await q(`SELECT * FROM ceo_operator_log WHERE id=$1`, [found[0]?.id]))[0];
    expect(moved?.status).toBe('closed');
    expect(moved?.moved_at).not.toBeNull();
    expect(new Date(moved.moved_at).getTime() - new Date(moved.first_seen_at).getTime()).toBeLessThanOrEqual(
      15 * 60_000,
    );
    expect(moved?.did).toMatch(/moved again after \d+ min/);
    // No deadline wake for a board that already moved.
    expect(await operatorWakes('board_still')).toHaveLength(1);
  });

  it('a board still standing 15 minutes after it was found wakes Ada once more (the deadline), and not again', async () => {
    const card = await newCard('Still board card, nobody acts');
    await stillBoard();
    await pass();
    expect(await openStill()).toHaveLength(1);
    expect(await operatorWakes('board_still')).toHaveLength(1);
    await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);

    minutes(15);
    await pass();
    expect(await operatorWakes('board_still')).toHaveLength(2);
    expect((await operatorWakes('board_still'))[1]?.detail).toMatchObject({ why: 'due' });
    await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [org]);
    minutes(5);
    await pass();
    expect(await operatorWakes('board_still')).toHaveLength(2);

    await q(`UPDATE cards SET updated_at=$2 WHERE id=$1`, [card.id, w.t.clock.now()]);
    await pass();
    expect(await openStill()).toHaveLength(0);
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
