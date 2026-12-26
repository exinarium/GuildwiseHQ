import { randomUUID } from 'node:crypto';
import { type CeoPolicy, type InvolvementLevel, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detectOperatorConditions, operatorStep } from '../src/ceo/operator.ts';
import { buildSnapshot } from '../src/ceo/snapshot.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { cardConflictAttemptEvents } from '../src/commands/conflict-attempts.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { conflictNoticePass } from '../src/dispatcher/bottleneck.ts';
import { DESK_WAITING_SQL } from '../src/queries/desk-attention.ts';
import { act, appoint, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { hireDevopsEngineer } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * At Hands-off Ada follows and closes the DevOps request the server opens for a card's merge conflict (origin
 * `conflict`): it is in her snapshot, an applied resolution is closed as hers with no shift of hers, a failed attempt
 * wakes her exactly once, and she gets no new right. Other levels: unchanged. The card's "DevOps is resolving a
 * conflict" notice closes once the request ended, at every level. One DevOps shift per conflict.
 */
let w: World;
let r: FakeRunner;
let shiftId: string;
let orgId: string;
let wsName: string;

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, ...(body === undefined ? {} : { body }) });
const setLevel = async (level: InvolvementLevel) => {
  await keepOnline(w);
  const cur = (await ok<any>(owner('GET', '/api/ceo/policy'))).policy as CeoPolicy;
  await ok<any>(
    owner('PUT', '/api/ceo/policy', {
      policy: { ...cur, involvement: involvementPreset(level) },
      confirmDelegation: true,
      confirmInvolvement: true,
    }),
  );
};
const ada = async (action: string, params: Record<string, unknown>) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  const res = await act(r, shiftId, action, params, { key: randomUUID() });
  return res.result ?? res;
};
const requestOf = async (id: string) => (await q('SELECT * FROM devops_requests WHERE id=$1', [id]))[0]!;
const cardNotes = async (cardId: string) =>
  (await q(`SELECT m.body FROM thread_messages m WHERE m.thread_id=$1`, [cardId])).map((m) => String(m.body));
const found = async () => {
  const ceo = await loadCeo(w.t.app.ctx.pool, orgId);
  return (await detectOperatorConditions(w.t.app.ctx, ceo!, w.t.clock.now())).filter(
    (f) => f.kind === 'devops_follow',
  );
};
/** One operator pass, five minutes after the last; Ada handles what woke her (a pending wake does not coalesce). */
const step = async () => {
  w.t.clock.advance(5 * 60_000 + 1000);
  await operatorStep(w.t.app.ctx, w.t.clock.now());
  await q(`UPDATE ceo_wakes SET status='done' WHERE org_id=$1 AND status='pending'`, [orgId]);
};
const conflictWakes = (id: string) =>
  q(
    `SELECT * FROM ceo_wakes WHERE org_id=$1 AND reason='operator_stuck' AND detail->>'cause'='conflict_failed'
        AND detail->>'request' = $2`,
    [orgId, id],
  );
const anyConflictWakes = (id: string) =>
  q(`SELECT * FROM ceo_wakes WHERE org_id=$1 AND detail::text LIKE '%' || $2 || '%'`, [orgId, id]);
const conflictNotice = async (cardId: string) =>
  (await q(`SELECT id, status FROM desk_items WHERE card_id=$1 AND subkind='conflict_attempt'`, [cardId]))[0];

/** A card whose rebase conflicted: the server opens its conflict request (and the Desk notice), as in production. */
async function conflicted(card?: { id: string; ref: string }) {
  const c = card ?? (await w.card());
  await q(`UPDATE cards SET branch_name='guildwise/x', worktree_path='/w/x' WHERE id=$1`, [c.id]);
  const row = (await q('SELECT * FROM cards WHERE id=$1', [c.id]))[0]!;
  await withAppendTx(w.t.app.ctx.pool, async (tx) => {
    const events = await cardConflictAttemptEvents(
      w.t.app.ctx,
      tx,
      row,
      w.workstationId,
      'test',
      'development',
      ['src/a.ts'],
    );
    if (events.length) await w.t.app.ctx.store.append(events, { tx });
  });
  const req = (
    await q(
      `SELECT id FROM devops_requests WHERE card_id=$1 AND origin='conflict' ORDER BY created_at DESC LIMIT 1`,
      [c.id],
    )
  )[0];
  return { card: c, id: req ? String(req.id) : undefined };
}
/** DevOps reported and the dispatcher's unpark pass moved the card on. */
const ended = async (id: string, status: string, summary: string, applied: boolean) => {
  await q(
    `UPDATE devops_requests SET status=$2, result_summary=$3, updated_at=$4,
            context = context || $5::jsonb WHERE id=$1`,
    [
      id,
      status,
      summary,
      w.t.clock.now(),
      JSON.stringify(applied ? { conflictMove: { status: 'applied' } } : {}),
    ],
  );
  await q(`UPDATE cards SET parked_request_id=NULL, status='queued' WHERE parked_request_id=$1`, [id]);
};

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = String((await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id);
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await hireDevopsEngineer(w);
  wsName = String((await q('SELECT name FROM workstations WHERE id=$1', [w.workstationId]))[0]!.name);
  await appoint(w, 'Ada');
  await keepOnline(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r, r.received.length)).shiftId;
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await setLevel('hands_off');
  await q(`UPDATE agents SET paused_at=NULL WHERE is_devops`);
  // only the requests of each test are followed
  await q(`UPDATE devops_requests SET ada_closed_at=now(), status='cancelled' WHERE ada_closed_at IS NULL`);
  await q(`DELETE FROM ceo_operator_log WHERE org_id=$1`, [orgId]);
  await q(`DELETE FROM ceo_wakes WHERE org_id=$1`, [orgId]);
});

describe('Hands-off: Ada follows the conflict requests of her cards', () => {
  it('an open conflict request is in her snapshot; origin and requester stay the server’s', async () => {
    const { card, id } = await conflicted();
    expect(id).toBeTruthy();
    const row = await requestOf(id!);
    expect(row).toMatchObject({ origin: 'conflict', requested_by_kind: 'system', requested_by_id: null });
    const snap = await buildSnapshot(w.t.app.ctx, orgId, 'devops');
    expect(snap).toContain('## Conflict requests you follow');
    expect(snap).toContain(`request=${id} status=queued card=${card.ref} attempt=1/2`);
    expect(snap).toContain('repair: not for conflict requests');
    // open and progressing: nothing to do
    expect(await found()).toHaveLength(0);
  });

  it('an applied resolution is closed as hers (fixed, outcome on the card) with no shift of hers', async () => {
    const { card, id } = await conflicted();
    await ended(id!, 'done', 'Resolved: kept both sides', true);
    const [f] = await found();
    expect(f).toMatchObject({ key: `devops:${id}:close` });
    expect(f?.act).toMatchObject({ action: 'devops-close', params: { request: id, outcome: 'fixed' } });
    const shiftsBefore = Number((await q(`SELECT count(*)::int AS n FROM shifts`))[0]!.n);
    await step();
    const row = await requestOf(id!);
    expect(row.origin).toBe('conflict');
    expect(row.ada_closed_at).toBeTruthy();
    expect(row.ada_close_outcome).toBe('fixed');
    expect(
      (await cardNotes(card.id)).some((b) => b.includes(`closed DevOps request ${id!.slice(0, 8)}: fixed`)),
    ).toBe(true);
    expect(await anyConflictWakes(id!)).toHaveLength(0);
    expect(Number((await q(`SELECT count(*)::int AS n FROM shifts`))[0]!.n)).toBe(shiftsBefore);
  });

  it('a failed attempt wakes her exactly once and is closed as not fixed; more passes add no wake', async () => {
    const { card, id } = await conflicted();
    await ended(id!, 'failed', 'Tests failed after the merge', false);
    await step();
    const wakes = await conflictWakes(id!);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.urgency).toBe('urgent');
    expect(wakes[0]!.detail).toMatchObject({ request: id, attempt: '1 of 2' });
    expect(String(wakes[0]!.detail.next)).toMatch(/cannot merge, push or start another DevOps attempt/);
    expect((await requestOf(id!)).ada_close_outcome).toBe('not_fixed');
    for (let i = 0; i < 3; i++) await step();
    expect(await conflictWakes(id!)).toHaveLength(1);
    // the second attempt is the server's, as before: attempt 2 of 2 on the card
    const second = await conflicted(card);
    expect(second.id).not.toBe(id);
    expect((await cardNotes(card.id)).some((b) => b.includes('attempt 2 of 2'))).toBe(true);
  });

  it('"Not resolved:" (done, no applied move) counts as a failed attempt', async () => {
    const { id } = await conflicted();
    await ended(id!, 'done', 'Not resolved: both sides rewrote the same function', false);
    await step();
    expect(await conflictWakes(id!)).toHaveLength(1);
    expect((await requestOf(id!)).ada_close_outcome).toBe('not_fixed');
    await step();
    expect(await conflictWakes(id!)).toHaveLength(1);
  });

  it('cancelled by the owner: closed as not needed, no wake', async () => {
    const { id } = await conflicted();
    await ended(id!, 'cancelled', '', false);
    await step();
    expect((await requestOf(id!)).ada_close_outcome).toBe('not_needed');
    expect(await anyConflictWakes(id!)).toHaveLength(0);
  });

  it('stuck past the time limit of her own requests: one wake, a second pass adds none', async () => {
    const { id } = await conflicted();
    const req = await requestOf(id!);
    await q(
      `UPDATE devops_requests SET status='running', created_at=$2::timestamptz - interval '40 minutes',
              updated_at=$2::timestamptz - interval '31 minutes' WHERE id=$1`,
      [id, w.t.clock.now()],
    );
    await q(`UPDATE thread_messages SET created_at = created_at - interval '40 minutes' WHERE thread_id=$1`, [
      req.thread_id,
    ]);
    const [f] = await found();
    expect(f).toMatchObject({ key: `devops:${id}:stuck`, wake: { cause: 'stuck', urgent: true } });
    expect(String(f?.wake?.detail?.next)).not.toMatch(/act repair/);
    await step();
    await step();
    const stuck = await q(
      `SELECT * FROM ceo_wakes WHERE org_id=$1 AND reason='operator_stuck' AND detail->>'cause'='stuck'`,
      [orgId],
    );
    expect(stuck).toHaveLength(1);
  });
});

describe('her actions on conflict requests: close at Hands-off only, no new right', () => {
  it('devops-close is accepted at Hands-off and refused at the other levels', async () => {
    const { id } = await conflicted();
    for (const level of ['check_ins', 'hands_on'] as const) {
      await setLevel(level);
      const res = await ada('devops-close', { request: id, outcome: 'not_needed', note: 'not needed now' });
      expect(res.status, level).toBe('refused');
      expect(JSON.stringify(res)).toMatch(/only at Hands-off/);
    }
    await setLevel('hands_off');
    const res = await ada('devops-close', { request: id, outcome: 'not_needed', note: 'not needed now' });
    expect(res.status, JSON.stringify(res)).toBe('executed');
    const row = await requestOf(id!);
    expect(row).toMatchObject({ status: 'cancelled', origin: 'conflict', ada_close_outcome: 'not_needed' });
  });

  it('repair on a conflict request is refused, and nothing is sent', async () => {
    const { id } = await conflicted();
    await q(`UPDATE agents SET paused_at=now() WHERE is_devops`);
    const before = (await q(`SELECT 1 FROM runner_commands WHERE type='repair.run'`)).length;
    const res = await ada('repair', { request: id, action: 'branch-restore', params: {} });
    expect(res.status).toBe('refused');
    expect(JSON.stringify(res)).toMatch(/not run on a conflict request/);
    expect((await q(`SELECT 1 FROM runner_commands WHERE type='repair.run'`)).length).toBe(before);
  });

  it('after two attempts she closed, a third conflict opens no request and goes to the desk (stop-loss unchanged)', async () => {
    const card = await w.card();
    for (let i = 0; i < 2; i++) {
      const { id } = await conflicted(card);
      await ended(id!, 'failed', 'Tests failed', false);
      await step();
      expect((await requestOf(id!)).ada_closed_at).toBeTruthy();
    }
    const third = await conflicted(card);
    const all = await q(`SELECT 1 FROM devops_requests WHERE card_id=$1 AND origin='conflict'`, [card.id]);
    expect(all).toHaveLength(2);
    expect(third.id).toBeDefined();
    expect(
      await q(
        `SELECT 1 FROM desk_items WHERE card_id=$1 AND subkind='conflict_unresolved' AND status='open'`,
        [card.id],
      ),
    ).toHaveLength(1);
  });
});

describe('other levels: unchanged', () => {
  it('at Check-ins and Hands-on a conflict request is not followed, not in her snapshot, not closed as hers', async () => {
    for (const level of ['check_ins', 'hands_on'] as const) {
      await setLevel(level);
      const { id } = await conflicted();
      await ended(id!, 'done', 'Resolved: merged', true);
      expect((await found()).filter((f) => f.key.startsWith(`devops:${id}`))).toHaveLength(0);
      expect(await buildSnapshot(w.t.app.ctx, orgId, 'devops')).not.toContain('Conflict requests you follow');
      await step();
      expect((await requestOf(id!)).ada_closed_at).toBeNull();
    }
  });
});

describe('one DevOps shift per conflict', () => {
  it('Ada second: her devops --card is refused while the card has an open conflict request', async () => {
    const { card } = await conflicted();
    const res = await ada('devops', { workstation: wsName, card: card.ref, text: 'resolve the conflict' });
    expect(res.status).toBe('refused');
    expect(JSON.stringify(res)).toMatch(/already working on the conflict/);
    expect(
      await q(`SELECT 1 FROM devops_requests WHERE card_id=$1 AND origin='ceo'`, [card.id]),
    ).toHaveLength(0);
  });

  it('conflict second: no conflict request is opened while her own request is open; the card says why', async () => {
    const card = await w.card();
    const filed = await ada('devops', {
      workstation: wsName,
      card: card.ref,
      text: 'the branch lost a commit',
    });
    expect(filed.status, JSON.stringify(filed)).toBe('executed');
    const { id } = await conflicted(card);
    expect(id).toBeUndefined();
    expect(
      (await cardNotes(card.id)).some((b) =>
        b.includes('no second DevOps attempt is started on this conflict'),
      ),
    ).toBe(true);
    expect(await conflictNotice(card.id)).toBeUndefined();
    const open = await q(
      `SELECT 1 FROM devops_requests WHERE card_id=$1 AND status IN ('queued','running','needs_approval')`,
      [card.id],
    );
    expect(open).toHaveLength(1);
  });
});

describe('the "DevOps is resolving a conflict" notice', () => {
  it('is not waiting on the owner at Hands-off, and names its request', async () => {
    const { card, id } = await conflicted();
    const n = await conflictNotice(card.id);
    expect(n).toBeTruthy();
    expect((await q(`SELECT data FROM desk_items WHERE id=$1`, [n!.id]))[0]!.data).toMatchObject({
      devopsRequestId: id,
    });
    expect(await q(`SELECT 1 FROM desk_items d WHERE d.id=$1 AND ${DESK_WAITING_SQL}`, [n!.id])).toHaveLength(
      0,
    );
  });

  it('closes at every level once the request ended (done, failed, cancelled); hygiene notices are untouched', async () => {
    const hygiene = randomUUID();
    await q(
      `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, body, status, created_at, updated_at)
       VALUES ($1,$2,$3,'alert','conflict_attempt','DevOps is resolving a conflict in repo','', 'open', $4, $4)`,
      [hygiene, orgId, w.projectId, w.t.clock.now()],
    );
    for (const [level, status] of [
      ['hands_on', 'done'],
      ['check_ins', 'failed'],
      ['hands_off', 'cancelled'],
    ] as const) {
      await setLevel(level);
      const { card, id } = await conflicted();
      // still open while the request is (where Ada holds it, routing already closed it as report-only)
      await conflictNoticePass(w.t.app.ctx);
      if (level === 'hands_on') expect((await conflictNotice(card.id))?.status).toBe('open');
      await ended(id!, status, 'x', false);
      await conflictNoticePass(w.t.app.ctx);
      expect((await conflictNotice(card.id))?.status, `${level} ${status}`).not.toBe('open');
    }
    expect((await q(`SELECT status FROM desk_items WHERE id=$1`, [hygiene]))[0]!.status).toBe('open');
  });
});
