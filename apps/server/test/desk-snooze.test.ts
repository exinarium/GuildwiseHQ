import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { followUpSweep } from '../src/commands/follow-up.ts';
import { badgeCountFor } from '../src/push/sender.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { addMember, type Member } from './helpers/members.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

const DAY = 86_400_000;
let w: World;
let m: Member;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  m = await addMember(w, 'peer');
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
  await q('DELETE FROM desk_follow_ups');
  await q('DELETE FROM desk_snoozes');
  await q(`UPDATE project_members SET role='manager' WHERE user_id=$1`, [m.id]);
});

const scope = () => ({ orgId: w.owner.id, projectId: w.projectId, audience: 'project' as const });
const system = { kind: 'system', id: null } as const;

async function raise(
  over: Record<string, unknown> = {},
  type: 'QuestionRaised' | 'DeskItemCreated' = 'QuestionRaised',
): Promise<string> {
  const deskItemId = randomUUID();
  const payload =
    type === 'QuestionRaised'
      ? {
          deskItemId,
          question: 'Which payment provider should we use for the pilot?',
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        }
      : {
          deskItemId,
          kind: 'approval',
          title: 'Size exception',
          body: '',
          options: [],
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        };
  await seed(w, [
    { streamId: streamId.desk(deskItemId), event: { type, payload }, actor: system, scope: scope() },
  ]);
  return deskItemId;
}

const desk = (s: { cookie: string }, qs = '') =>
  ok<any>(w.t.req('GET', `/api/desk${qs}`, { cookie: s.cookie }));
const ids = (d: any) => d.items.map((i: any) => i.id);
const snooze = (id: string, days = 3, s: { cookie: string } = w.owner) =>
  w.t.req('POST', `/api/desk/${id}/snooze`, { cookie: s.cookie, body: { days } });
const unsnooze = (id: string, s: { cookie: string } = w.owner) =>
  w.t.req('POST', `/api/desk/${id}/unsnooze`, { cookie: s.cookie });
const appendDesk = (id: string, event: { type: string; payload: Record<string, unknown> }) =>
  seed(w, [{ streamId: streamId.desk(id), event, actor: system, scope: scope() }]);
async function age(ms: number) {
  await q(`UPDATE desk_snoozes SET until = until - ${ms} * interval '1 millisecond'`);
}

describe('snoozed Desk items', () => {
  it('hides a snoozed item from the snoozer’s list and counts but not from another person', async () => {
    // `a` is For your information (listed, not counted); `b` is Waiting on you.
    const a = await raise();
    const b = await raise({ blocking: true });
    expect((await desk(w.owner)).counts).toMatchObject({ open: 1, blocking: 1, fyi: 1 });
    const badgeBefore = await badgeCountFor(w.t.app.ctx, w.owner.id);
    await ok(snooze(b, 2));
    const mine = await desk(w.owner);
    expect(ids(mine)).toEqual([a]);
    expect(mine.counts).toMatchObject({ open: 0, blocking: 0, snoozed: 1 });
    // the other person still sees and counts it
    const theirs = await desk(m);
    expect(ids(theirs).sort()).toEqual([a, b].sort());
    expect(theirs.counts).toMatchObject({ open: 1, blocking: 1 });
    expect(theirs.counts.snoozed).toBeUndefined();
    // the push badge agrees with the list
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(badgeBefore - 1);
    expect(await badgeCountFor(w.t.app.ctx, m.id)).toBe(1);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(mine.counts.open);
  });

  it('the badge counts what the Desk counts open: no agent-routed item, no legacy CEO decision, no snoozed item', async () => {
    const normal = await raise({ blocking: true });
    const routed = await raise({ routedTo: 'agent', blocking: true });
    const legacy = await raise(
      { kind: 'alert', subkind: 'ceo_decision', title: 'CEO decision: use Stripe' },
      'DeskItemCreated',
    );
    const snoozed = await raise({ blocking: true });
    await ok(snooze(snoozed, 2));
    const rows = await q(`SELECT id, status, routed_to, subkind FROM desk_items WHERE id = ANY($1)`, [
      [normal, routed, legacy, snoozed],
    ]);
    expect(rows.every((r: any) => r.status === 'open')).toBe(true);
    expect(rows.find((r: any) => r.id === routed)?.routed_to).toBe('agent');
    expect(rows.find((r: any) => r.id === legacy)?.subkind).toBe('ceo_decision');
    const mine = await desk(w.owner);
    expect(mine.counts.open).toBe(1);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(mine.counts.open);
  });

  it('brings the item back when the snooze ends, and the reminder fires', async () => {
    const id = await raise({ blocking: true });
    await ok(snooze(id, 2));
    expect(ids(await desk(w.owner))).toEqual([]);
    w.t.clock.setOffset(2 * DAY + 1000);
    try {
      const back = await desk(w.owner);
      expect(ids(back)).toEqual([id]);
      expect(back.counts).toMatchObject({ open: 1 });
      expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(1);
    } finally {
      w.t.clock.setOffset(0);
    }
  });

  it('lists only my snoozed items, soonest back first, with the time it comes back', async () => {
    const a = await raise();
    const b = await raise();
    await ok(snooze(a, 5));
    await ok(snooze(b, 1));
    const list = await desk(w.owner, '?status=open&snoozed=true');
    expect(ids(list)).toEqual([b, a]);
    expect(list.counts.snoozed).toBe(2);
    for (const i of list.items)
      expect(new Date(i.followUp.snoozedUntil).getTime()).toBeGreaterThan(Date.now());
    const theirs = await desk(m, '?status=open&snoozed=true');
    expect(ids(theirs)).toEqual([]);
  });

  it('unsnooze puts the item straight back, leaves the Snoozed list, and is idempotent', async () => {
    const id = await raise();
    await ok(snooze(id, 4));
    expect(await ok<any>(unsnooze(id))).toEqual({ unsnoozed: true });
    expect(ids(await desk(w.owner))).toEqual([id]);
    expect((await desk(w.owner, '?snoozed=true')).items).toEqual([]);
    expect((await desk(w.owner)).counts.snoozed).toBeUndefined();
    expect(await ok<any>(unsnooze(id))).toEqual({ unsnoozed: false });
    expect(Number((await q(`SELECT count(*) AS n FROM events WHERE type='DeskItemUnsnoozed'`))[0]!.n)).toBe(
      1,
    );
    expect((await unsnooze(randomUUID())).status).toBe(404);
    expect((await w.t.req('POST', `/api/desk/${id}/unsnooze`)).status).toBe(401);
    // a person who can see the item but not act on it cannot unsnooze it
    expect((await unsnooze(id, m)).status).toBe(403);
  });

  it('a snooze by one person does not stop the reminder for another recipient', async () => {
    await q(`UPDATE project_members SET role='owner' WHERE user_id=$1`, [m.id]);
    const id = await raise();
    await ok(snooze(id, 5));
    await q(
      `UPDATE desk_items SET updated_at = updated_at - interval '4 days', created_at = created_at - interval '4 days'`,
    );
    expect(await followUpSweep(w.t.app.ctx)).toEqual({ nudged: 1, requeued: 0 });
    const nudge = (
      await q(`SELECT payload FROM events WHERE type='DeskItemNudged' AND stream_id=$1`, [streamId.desk(id)])
    )[0]!.payload as { recipients: string[] };
    expect(nudge.recipients).toEqual([m.id]);
  });

  it('holds the reminder back when every recipient snoozed, and reminds once the snooze ends', async () => {
    const id = await raise();
    await ok(snooze(id, 5));
    await q(
      `UPDATE desk_items SET updated_at = updated_at - interval '4 days', created_at = created_at - interval '4 days'`,
    );
    expect(await followUpSweep(w.t.app.ctx)).toEqual({ nudged: 0, requeued: 0 });
    await age(6 * DAY);
    expect(await followUpSweep(w.t.app.ctx)).toEqual({ nudged: 1, requeued: 0 });
  });

  describe('a change that needs the person again ends the snooze', () => {
    const wakes: [string, (id: string) => Promise<unknown>][] = [
      [
        'escalation',
        (id) =>
          appendDesk(id, {
            type: 'QuestionEscalated',
            payload: { deskItemId: id, routedTo: 'manager', note: 'needs the owner' },
          }),
      ],
      [
        'asked again',
        (id) => appendDesk(id, { type: 'DeskItemRepeated', payload: { deskItemId: id, count: 2 } }),
      ],
      [
        'made blocking',
        async (id) => {
          const card = await w.card();
          await appendDesk(id, {
            type: 'QuestionMadeBlocking',
            payload: { deskItemId: id, cardId: card.id },
          });
        },
      ],
      [
        'merged into it',
        async (id) => {
          const dup = await raise();
          await appendDesk(dup, {
            type: 'QuestionMerged',
            payload: { deskItemId: dup, intoDeskItemId: id, note: '' },
          });
        },
      ],
      [
        'reopened',
        (id) =>
          appendDesk(id, {
            type: 'QuestionReopened',
            payload: { deskItemId: id, by: { kind: 'system' }, blockedCardIds: [] },
          }),
      ],
    ];
    for (const [name, wake] of wakes)
      it(name, async () => {
        const id = await raise();
        await ok(snooze(id, 5));
        expect((await desk(w.owner, '?snoozed=true')).items).toHaveLength(1);
        await wake(id);
        expect(ids(await desk(w.owner))).toContain(id);
        expect((await desk(w.owner, '?snoozed=true')).items).toEqual([]);
        expect((await desk(w.owner)).counts.snoozed).toBeUndefined();
        expect((await q('SELECT 1 FROM desk_snoozes WHERE desk_item_id=$1', [id])).length).toBe(0);
      });
  });

  it('refuses size exceptions and closed items, and counts the limit per person', async () => {
    const exception = await raise({ subkind: 'size_exception' }, 'DeskItemCreated');
    const refused = await snooze(exception);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code ?? refused.body.code).toBe('not_snoozable');
    expect((await desk(w.owner, '?snoozed=true')).items).toEqual([]);

    const closed = await raise();
    await ok(
      w.t.req('POST', `/api/desk/${closed}/answer`, { cookie: w.owner.cookie, body: { answer: 'Stripe' } }),
    );
    expect((await snooze(closed)).status).toBe(409);

    // the limit is five snoozes by the same person; another owner still may snooze
    await q(`UPDATE project_members SET role='owner' WHERE user_id=$1`, [m.id]);
    const id = await raise();
    for (let i = 0; i < 5; i++) await ok(snooze(id, 1));
    expect((await snooze(id, 1)).status).toBe(409);
    await ok(snooze(id, 1, m));
  });

  it('keeps a running snooze of the person who set it when the migration backfills', async () => {
    const id = await raise();
    await ok(snooze(id, 6));
    const row = (await q('SELECT user_id, until FROM desk_snoozes WHERE desk_item_id=$1', [id]))[0]!;
    expect(row.user_id).toBe(w.owner.id);
    // the backfill SQL of migration 3028 rebuilds the same row from the last DeskItemSnoozed event
    await q('DELETE FROM desk_snoozes');
    await q('UPDATE desk_follow_ups SET snoozed_until=$2 WHERE desk_item_id=$1', [id, row.until]);
    await q(
      `INSERT INTO desk_follow_ups (desk_item_id, org_id, snoozed_until, updated_at)
       SELECT $1, org_id, $2, now() FROM desk_items WHERE id=$1 ON CONFLICT (desk_item_id) DO UPDATE SET snoozed_until=$2`,
      [id, row.until],
    );
    const sql = (await import('node:fs')).readFileSync(
      new URL('../migrations/3028_desk_snoozes.sql', import.meta.url),
      'utf8',
    );
    await q(sql);
    const back = (await q('SELECT user_id, until FROM desk_snoozes WHERE desk_item_id=$1', [id]))[0]!;
    expect(back.user_id).toBe(w.owner.id);
    expect(new Date(back.until).getTime()).toBe(new Date(row.until).getTime());
    expect(
      (await q('SELECT snoozed_until FROM desk_follow_ups WHERE desk_item_id=$1', [id]))[0]!.snoozed_until,
    ).toBeNull();
  });
});
