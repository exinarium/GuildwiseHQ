import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { raiseOrCoalesce } from '../src/commands/desk-coalesce.ts';
import { badgeCountFor } from '../src/push/sender.ts';
import { dismissOnlyCloses } from '../src/queries/desk.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { twoStoredOptions } from './helpers/questions.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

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
  await q('TRUNCATE desk_items, ledger_entries CASCADE');
});

const scope = () => ({ orgId, projectId: w.projectId, audience: 'project' as const });
const system = { kind: 'system', id: null } as const;

async function raise(over: Record<string, unknown> = {}): Promise<string> {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId,
          question: 'Which cache should we use?',
          ...twoStoredOptions(),
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  return deskItemId;
}

async function createItem(over: Record<string, unknown> = {}): Promise<string> {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          title: 'Something happened',
          body: '',
          options: [],
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...over,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  return deskItemId;
}

const markRead = (ids: string[], cookie = w.owner.cookie) =>
  ok<any>(w.t.req('POST', '/api/desk/mark-read', { cookie, body: { ids } }));
const restore = (ids: string[], cookie = w.owner.cookie) =>
  ok<any>(w.t.req('POST', '/api/desk/restore', { cookie, body: { ids } }));
const desk = (qs = '') => ok<any>(w.t.req('GET', `/api/desk${qs}`, { cookie: w.owner.cookie }));
const item = async (id: string) => (await desk('?status=all')).items.find((i: any) => i.id === id);
const row = async (id: string) => (await q('SELECT * FROM desk_items WHERE id=$1', [id]))[0]!;
const resolvedEvents = (id: string) =>
  q(`SELECT payload FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`, [id]);

describe('POST /api/desk/mark-read', () => {
  it('dismisses the read-safe FYI items and skips waiting items and items that need a decision', async () => {
    const card = await w.card();
    const waiting = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    const fyi = [await createItem(), await createItem(), await createItem()];
    const failed = await createItem({ subkind: 'release_failed', title: 'Release stopped' });

    const before = await desk();
    expect(before.items.find((i: any) => i.id === waiting).markReadable).toBeUndefined();
    expect(before.items.find((i: any) => i.id === fyi[0]).markReadable).toBe(true);
    expect(before.items.find((i: any) => i.id === failed).markReadable).toBeUndefined();

    const res = await markRead([...fyi, waiting, failed]);
    expect([...res.dismissed].sort()).toEqual([...fyi].sort());
    expect(res.alreadyDismissed).toEqual([]);
    expect(res.skipped).toEqual(
      expect.arrayContaining([
        { id: waiting, reason: 'waiting' },
        { id: failed, reason: 'needs_decision' },
      ]),
    );
    for (const id of fyi) {
      const r = await row(id);
      expect(r.status).toBe('dismissed');
      expect(r.read_dismissed_at).not.toBeNull();
      const events = await resolvedEvents(id);
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({ resolution: 'dismissed', read: true });
    }
    expect((await row(waiting)).status).toBe('open');
    expect((await row(failed)).status).toBe('open');
    expect(await resolvedEvents(waiting)).toHaveLength(0);
    // The waiting count (badge) does not move.
    const after = await desk();
    expect(after.counts.waiting).toBe(1);
    expect(after.counts.open).toBe(1);
    expect(await badgeCountFor(w.t.app.ctx, w.owner.id)).toBe(1);
  });

  it('is idempotent: a second request reports the items as already dismissed and appends nothing', async () => {
    const a = await createItem();
    const b = await createItem();
    await markRead([a, b]);
    const again = await markRead([a, b, a]);
    expect(again.dismissed).toEqual([]);
    expect([...again.alreadyDismissed].sort()).toEqual([a, b].sort());
    expect(await resolvedEvents(a)).toHaveLength(1);
    expect(await resolvedEvents(b)).toHaveLength(1);
  });

  it('leaves the items of other organizations alone (not found)', async () => {
    const mine = await createItem();
    const outsider = await w.t.userSession(uniqueEmail('outsider'));
    const res = await markRead([mine], outsider.cookie);
    expect(res).toEqual({
      dismissed: [],
      alreadyDismissed: [],
      skipped: [{ id: mine, reason: 'not_found' }],
    });
    expect((await row(mine)).status).toBe('open');
  });

  it('skips closed items that were not dismissed as read', async () => {
    const q1 = await raise();
    await ok(w.t.req('POST', `/api/desk/${q1}/dismiss`, { cookie: w.owner.cookie, body: {} }));
    const res = await markRead([q1]);
    expect(res.skipped).toEqual([{ id: q1, reason: 'not_open' }]);
  });

  it('declines a non-blocking question (FYI) the same way a single Dismiss does', async () => {
    const card = await w.card();
    const question = await raise({ cardId: card.id, affectedCardIds: [card.id] });
    const res = await markRead([question]);
    expect(res.dismissed).toEqual([question]);
    expect((await row(question)).status).toBe('dismissed');
  });
});

describe('dismissOnlyCloses', () => {
  const denied = [
    'workstation_hold',
    'workstation_local_step',
    'release_failed',
    'batch_question',
    'pr_review_timed_out_twice',
    'manual_qa',
    'approval_step',
    'ceo_permission',
    'ceo_recommendation',
    'ceo_blog_topics',
    'size_exception',
    'unmapped_ticket',
    'working_branch',
    'journey_gate',
    'ceo_decision',
  ];
  it.each(denied)('is false for %s', (subkind) => {
    expect(dismissOnlyCloses({ kind: 'alert', subkind })).toBe(false);
  });
  it('is false for approvals and CEO decisions, true for plain alerts and questions', () => {
    expect(dismissOnlyCloses({ kind: 'approval', subkind: 'large_merge' })).toBe(false);
    expect(dismissOnlyCloses({ kind: 'alert', subkind: null, data: { ceoDecision: {} } })).toBe(false);
    expect(dismissOnlyCloses({ kind: 'alert', subkind: 'repo_create_failed' })).toBe(true);
    expect(dismissOnlyCloses({ kind: 'question', subkind: null })).toBe(true);
  });

  it('the server skips a denylisted FYI item as needs_decision', async () => {
    const id = await raise({ subkind: 'working_branch', data: { repoId: randomUUID() } });
    const res = await markRead([id]);
    expect(res.skipped).toEqual([{ id, reason: 'needs_decision' }]);
  });

  it('is false for a DevOps question, since dismissing it refuses the request', () => {
    expect(
      dismissOnlyCloses({ kind: 'question', subkind: null, data: { devopsRequestId: randomUUID() } }),
    ).toBe(false);
  });

  it('skips a DevOps question and leaves its request waiting for approval', async () => {
    const ws = (await q('SELECT id FROM workstations LIMIT 1'))[0]?.id ?? null;
    const agent = (await q('SELECT id FROM agents LIMIT 1'))[0]?.id ?? null;
    expect(ws && agent).toBeTruthy();
    const requestId = randomUUID();
    const id = await raise({ data: { devopsRequestId: requestId } });
    const now = new Date();
    await q(
      `INSERT INTO devops_requests (id, org_id, workstation_id, devops_agent_id, thread_id, requested_by_kind, summary, status, approval, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'agent','Install the toolchain','needs_approval',$6,$7,$7)`,
      [
        requestId,
        w.owner.id,
        ws,
        agent,
        randomUUID(),
        JSON.stringify({ deskItemId: id, question: true }),
        now,
      ],
    );
    try {
      expect((await item(id)).markReadable).toBeUndefined();
      const res = await markRead([id]);
      expect(res.dismissed).toEqual([]);
      expect(res.skipped).toEqual([{ id, reason: 'needs_decision' }]);
      expect((await row(id)).status).toBe('open');
      const req = (await q('SELECT status, approval FROM devops_requests WHERE id=$1', [requestId]))[0]!;
      expect(req.status).toBe('needs_approval');
      expect(req.approval.resolution).toBeUndefined();
    } finally {
      await q('DELETE FROM devops_requests WHERE id=$1', [requestId]);
    }
  });
});

describe('POST /api/desk/restore', () => {
  it('reopens a dismissed-as-read item, idempotently, with one DeskItemRestored', async () => {
    const id = await createItem();
    await markRead([id]);
    const dismissed = await item(id);
    expect(dismissed.status).toBe('dismissed');
    expect(dismissed.restorable).toBe(true);
    const res = await restore([id]);
    expect(res).toEqual({ restored: [id], alreadyOpen: [], skipped: [] });
    const back = await item(id);
    expect(back.status).toBe('open');
    expect(back.attention).toBe('fyi');
    expect(back.markReadable).toBe(true);
    expect(back.restorable).toBeUndefined();
    expect(await restore([id])).toEqual({ restored: [], alreadyOpen: [id], skipped: [] });
    expect(
      await q(`SELECT 1 FROM events WHERE type='DeskItemRestored' AND payload->>'deskItemId'=$1`, [id]),
    ).toHaveLength(1);
  });

  it('refuses an item that was declined, not dismissed as read', async () => {
    const id = await raise();
    await ok(w.t.req('POST', `/api/desk/${id}/dismiss`, { cookie: w.owner.cookie, body: {} }));
    expect((await item(id)).restorable).toBeUndefined();
    expect((await restore([id])).skipped).toEqual([{ id, reason: 'not_restorable' }]);
    expect((await row(id)).status).toBe('dismissed');
  });

  it('brings a released item back For your information with its note, without blocking its card again', async () => {
    const card = await w.card();
    const id = await raise({ blocking: true, cardId: card.id, affectedCardIds: [card.id] });
    await seed(w, [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardFinalized',
          payload: {
            cardId: card.id,
            action: 'merge',
            resultRef: { mergeCommit: 'abc1234' },
            toStage: 'done',
          },
        },
        actor: system,
        scope: scope(),
      },
    ]);
    const released = await item(id);
    expect(released.attention).toBe('fyi');
    expect(released.releasedNote).toBeTruthy();
    expect((await markRead([id])).dismissed).toEqual([id]);
    await restore([id]);
    const back = await item(id);
    expect(back.status).toBe('open');
    expect(back.attention).toBe('fyi');
    expect(back.releasedNote).toBe(released.releasedNote);
    expect(await q('SELECT 1 FROM card_blockers WHERE desk_item_id=$1', [id])).toHaveLength(0);
  });

  it('is not available to someone outside the organization', async () => {
    const id = await createItem();
    await markRead([id]);
    const outsider = await w.t.userSession(uniqueEmail('outsider'));
    expect((await restore([id], outsider.cookie)).skipped).toEqual([{ id, reason: 'not_found' }]);
    expect((await row(id)).status).toBe('dismissed');
  });
});

describe('resurfacing after a dismissal', () => {
  it('a new event on the same subject shows a new item; restoring the old one is superseded', async () => {
    const subjectKey = `test:subject:${randomUUID()}`;
    const raiseIt = () =>
      raiseOrCoalesce(w.t.app.ctx, {
        orgId,
        projectId: w.projectId,
        kind: 'alert',
        subkind: 'ci_failed_notice',
        title: 'CI failed on main',
        body: '',
        subjectKey,
        actor: system,
        scope: scope(),
      });
    const first = await raiseIt();
    await w.t.app.ctx.notifier.flush();
    expect((await markRead([first.deskItemId])).dismissed).toEqual([first.deskItemId]);
    const second = await raiseIt();
    await w.t.app.ctx.notifier.flush();
    expect(second.created).toBe(true);
    expect(second.deskItemId).not.toBe(first.deskItemId);
    const shown = await desk();
    expect(shown.items.find((i: any) => i.id === second.deskItemId)?.attention).toBe('fyi');
    expect((await restore([first.deskItemId])).skipped).toEqual([
      { id: first.deskItemId, reason: 'superseded' },
    ]);
  });
});
