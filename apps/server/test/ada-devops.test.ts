import { randomUUID } from 'node:crypto';
import { type CeoPolicy, type InvolvementKind, involvementPreset, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentActor, orgScope, SYSTEM_ACTOR } from '../src/commands/common.ts';
import { devopsQuestionEvents } from '../src/commands/devops-routing.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { devopsCardBrief } from '../src/runner-gateway/brief.ts';
import { act, appoint, ledgerEntry, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Ada directs DevOps (GW2-07 follow-up 3): her request is hers (origin ceo), the card gets a line and the shift brief the
 * card's branch and worktree; her request's end wakes her with the commands; a DevOps question on it is held for her and
 * not shown to the owner at Hands-off; an approval she decides leaves a trail on the request and on the card.
 */
let w: World;
let r: FakeRunner;
let org: string;
let shiftId: string;
let cardId: string;
let cardRef: string;
let projectKey: string;

const until = async (fn: () => Promise<unknown>, what: string) => {
  for (let i = 0; i < 40; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`timed out: ${what}`);
};
const setLevel = async (
  level: 'hands_on' | 'hands_off',
  kinds: Partial<Record<InvolvementKind, 'ada' | 'owner'>> = {},
) => {
  const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
    .policy as CeoPolicy;
  const inv = involvementPreset(level);
  for (const [k, v] of Object.entries(kinds)) inv.kinds[k as InvolvementKind] = v as never;
  inv.handSet = Object.keys(kinds) as InvolvementKind[];
  await ok<any>(
    w.t.req('PUT', '/api/ceo/policy', {
      cookie: w.owner.cookie,
      body: { policy: { ...cur, involvement: inv }, confirmDelegation: true, confirmInvolvement: true },
    }),
  );
};
/** The CEO's own limit (3 actions per subject per day) is not what these tests are about: age the earlier ones. */
const fileAda = async (params: Record<string, unknown>) => {
  await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
  return act(r, shiftId, 'devops', params, { key: randomUUID() });
};
const request = async (id: string) => (await q('SELECT * FROM devops_requests WHERE id=$1', [id]))[0] as any;
const cardLines = async () =>
  (await q(`SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at`, [cardId])).map((m) =>
    String(m.body),
  );

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  org = w.owner.id;
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r, r.received.length)).shiftId;
  const card = (
    await ok<any>(
      w.t.req('POST', '/api/cards', {
        cookie: w.owner.cookie,
        body: {
          projectId: w.projectId,
          title: 'Broken test env',
          cardType: 'feature',
          fields: {},
          specify: true,
        },
      }),
      201,
    )
  ).card;
  cardId = card.id;
  cardRef = card.ref;
  projectKey = String((await q('SELECT key FROM projects WHERE id=$1', [w.projectId]))[0]!.key);
  await q(`UPDATE cards SET branch_name='agent/x-1', worktree_path='/work/x-1' WHERE id=$1`, [cardId]);
});
afterAll(async () => {
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

describe('Ada files a DevOps request', () => {
  it('is hers, goes straight to the DevOps helper, leaves a line on the card and carries the card context', async () => {
    await setLevel('hands_off');
    const res = await fileAda({ text: 'fix the test environment', card: cardRef, project: projectKey });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.result.status, JSON.stringify(res)).toBe('executed');
    const id = res.result.result.requestId as string;
    const req = await request(id);
    expect(req).toMatchObject({ origin: 'ceo', requested_by_kind: 'agent', status: 'queued' });
    expect((await cardLines()).some((l) => /asked DevOps/.test(l))).toBe(true);
    const brief = await devopsCardBrief(w.t.app.ctx, cardId, org);
    expect(brief).toMatchObject({ ref: cardRef, branch: 'agent/x-1', worktreePath: '/work/x-1' });
  });
});

describe('Ada is told when her request ends', () => {
  const file = async (text: string, card?: string) => {
    const res = await fileAda({ text, project: projectKey, ...(card ? { card } : {}) });
    expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
    return res.result.result.requestId as string;
  };
  const end = (requestId: string, event: Record<string, unknown>) =>
    w.t.app.ctx.store.append([
      {
        streamId: streamId.thread(requestId),
        event: event as never,
        actor: SYSTEM_ACTOR,
        scope: orgScope(org),
      },
    ]);
  const wakeOf = async (requestId: string) =>
    (await until(async () => {
      const v = (
        await q(`SELECT * FROM ceo_wakes WHERE reason='devops_result' AND subject_id=$1`, [requestId])
      )[0];
      // The result text comes from the DevOps helper: the wake is outside data.
      if (v) expect(v.untrusted).toBe(true);
      return v;
    }, `wake of ${requestId}`)) as any;
  const wakeOfOld = async (requestId: string) =>
    (await until(
      async () =>
        (
          await q(`SELECT * FROM ceo_wakes WHERE reason='devops_result' AND subject_id=$1`, [requestId])
        )[0],
      `wake of ${requestId}`,
    )) as any;

  it('done: the summary and the commands', async () => {
    const id = await file('fix the test environment again');
    const req = await request(id);
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.thread(req.thread_id),
        event: {
          type: 'ThreadMessagePosted',
          payload: {
            threadId: req.thread_id,
            messageId: randomUUID(),
            authorKind: 'system',
            kind: 'handoff',
            body: 'done',
            data: { commands: ['docker restart db'] },
          },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: orgScope(org),
      },
    ]);
    await end(id, {
      type: 'DevOpsRequestCompleted',
      payload: { requestId: id, status: 'done', summary: 'db restarted' },
    });
    const wake = await wakeOf(id);
    expect(wake.urgency).toBe('normal');
    expect(wake.detail).toMatchObject({
      status: 'done',
      summary: 'db restarted',
      commands: ['docker restart db'],
    });
  });

  it('failed and cancelled: urgent, with the reason', async () => {
    const a = await file('fix the build box');
    await end(a, {
      type: 'DevOpsRequestCompleted',
      payload: { requestId: a, status: 'failed', summary: 'disk full' },
    });
    expect((await wakeOf(a)).detail).toMatchObject({ status: 'failed', reason: 'disk full' });
    const b = await file('fix the cache');
    await end(b, {
      type: 'DevOpsRequestCancelled',
      payload: {
        requestId: b,
        by: { kind: 'user', userId: w.owner.id, name: 'Owner' },
        source: 'list',
        note: 'not needed any more',
      },
    });
    const wake = await wakeOf(b);
    expect(wake.urgency).toBe('urgent');
    expect(wake.detail).toMatchObject({ status: 'cancelled', reason: 'not needed any more' });
  });

  it('a builder or owner request wakes nobody', async () => {
    const created = await ok<any>(
      w.t.req('POST', '/api/devops/requests', {
        cookie: w.owner.cookie,
        body: { workstationId: w.workstationId, summary: 'install pwsh', origin: 'app', context: {} },
      }),
      201,
    );
    const id = created.request.id as string;
    await end(id, {
      type: 'DevOpsRequestCompleted',
      payload: { requestId: id, status: 'done', summary: 'ok' },
    });
    await new Promise((res) => setTimeout(res, 600));
    expect(
      await q(`SELECT 1 FROM ceo_wakes WHERE reason='devops_result' AND subject_id=$1`, [id]),
    ).toHaveLength(0);
  });
});

describe('a DevOps question on Ada’s request', () => {
  const ask = async (requestId: string) => {
    const req = await request(requestId);
    const agent = (
      await q(`SELECT * FROM agents WHERE id=$1`, [req.agent_id ?? req.devops_agent_id])
    )[0] as any;
    const ws = { id: req.workstation_id as string, userId: w.owner.id };
    const out = await withAppendTx(w.t.app.ctx.pool, async (tx) => {
      const qn = await devopsQuestionEvents(
        w.t.app.ctx,
        tx,
        req,
        ws,
        agent,
        { action: 'Question: restart the db?', reason: 'it hangs', commands: [] } as never,
        undefined,
      );
      await w.t.app.ctx.store.append(qn.events, { tx });
      return qn.deskItemId;
    });
    return (await q(`SELECT status, held_for, triage FROM desk_items WHERE id=$1`, [out]))[0] as any;
  };
  const adaReq = async () =>
    (await fileAda({ text: `fix ${randomUUID()}`, project: projectKey })).result.result.requestId as string;

  it('Hands-off: held for Ada, not for the owner', async () => {
    await setLevel('hands_off');
    const item = await ask(await adaReq());
    expect(item.held_for).toBeTruthy();
    expect(item.triage).toBe('pending');
  });

  it('Hands-on, or the owner keeping environment problems: not held', async () => {
    await setLevel('hands_off', { environment_problem: 'owner' });
    expect((await ask(await adaReq())).held_for).toBeFalsy();
    await setLevel('hands_on');
    expect((await ask(await adaReq())).held_for).toBeFalsy();
  });

  it('a builder request is never held', async () => {
    await setLevel('hands_off');
    const created = await ok<any>(
      w.t.req('POST', '/api/devops/requests', {
        cookie: w.owner.cookie,
        body: { workstationId: w.workstationId, summary: 'install pwsh', origin: 'app', context: {} },
      }),
      201,
    );
    expect((await ask(created.request.id)).held_for).toBeFalsy();
  });
});

describe('an approval Ada decides', () => {
  it('leaves the level on the request and a line on the card', async () => {
    await setLevel('hands_off', { devops_outside: 'ada' });
    const id = (await fileAda({ text: 'install a tool', card: cardRef, project: projectKey })).result.result
      .requestId as string;
    const itemId = randomUUID();
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.desk(itemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId: itemId,
            kind: 'approval',
            subkind: 'devops',
            title: 'DevOps: install a tool',
            body: '',
            options: [],
            blocking: true,
            pinned: true,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
            addresseeUserId: w.owner.id,
            data: { devopsRequestId: id },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(org),
      },
    ]);
    await q(
      `UPDATE devops_requests SET status='needs_approval',
         approval = jsonb_build_object('deskItemId', $2::text, 'action', 'install', 'reason', 'x',
                                       'commands', '["apt-get install x"]'::jsonb, 'resolution', null)
       WHERE id=$1`,
      [id, itemId],
    );
    const res = await act(r, shiftId, 'approve-devops', { item: itemId, decision: 'approve', note: 'fine' });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const ev = (
      await q(`SELECT payload FROM events WHERE type='DevOpsApprovalResolved' AND payload->>'requestId'=$1`, [
        id,
      ])
    )[0] as any;
    expect(ev.payload.involvement).toMatchObject({ level: 'hands_off', kind: 'devops_outside' });
    expect((await cardLines()).some((l) => /approved by Ada/.test(l))).toBe(true);
  });
});

describe('an environment problem Ada answers with "Let DevOps fix it"', () => {
  const raiseEnv = async () => {
    const id = randomUUID();
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.desk(id),
        event: {
          type: 'QuestionRaised',
          payload: {
            deskItemId: id,
            cardId,
            askedBy: { kind: 'system' },
            doing: 'testing',
            question: 'The test database is down',
            subkind: 'environment_problem',
            options: [
              { id: 'env-devops', label: 'Let DevOps fix it' },
              { id: 'env-fixed', label: 'It is fixed' },
            ],
            blocking: true,
            routedTo: 'manager',
            chainLevel: 'desk',
            dedupLedgerIds: [],
            affectedCardIds: [cardId],
            pinned: false,
            data: { workstationId: w.workstationId },
          },
        } as never,
        actor: SYSTEM_ACTOR,
        scope: orgScope(org),
      },
    ]);
    return id;
  };

  it('at Hands-off the request is filed as hers and the card line says so', async () => {
    await setLevel('hands_off');
    const id = await raiseEnv();
    await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
    const ev = await ledgerEntry(w, 'Fix a broken test database through DevOps');
    const res = await act(
      r,
      shiftId,
      'answer',
      { item: id, option: 'env-devops' },
      { key: randomUUID(), evidence: [`ledger:${ev}`] },
    );
    expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
    const req = (
      await q(
        `SELECT origin, requested_by_kind, status FROM devops_requests WHERE context->>'deskItemId'=$1`,
        [id],
      )
    )[0] as any;
    expect(req).toMatchObject({ origin: 'ceo', requested_by_kind: 'agent' });
    expect((await cardLines()).some((l) => /sent the environment problem to DevOps/.test(l))).toBe(true);
  });

  it('with the owner keeping environment problems Ada may not answer it', async () => {
    await setLevel('hands_off', { environment_problem: 'owner' });
    const id = await raiseEnv();
    await q(`UPDATE ceo_actions SET created_at = created_at - interval '2 days'`);
    const res = await act(r, shiftId, 'answer', { item: id, option: 'env-devops' }, { key: randomUUID() });
    expect(res.result.status).toBe('refused');
  });
});
void agentActor;

describe('a request Ada filed that the DevOps runtime refuses', () => {
  it('is closed as failed and wakes her, urgent, with the refusal; her card gets the line', async () => {
    const why =
      'a read-only scan runs outside the safety box and this runtime cannot hold it: use Claude Code for it';
    // only this request may take the DevOps engineer's slot
    await q(
      `UPDATE devops_requests SET status='done', shift_id=NULL WHERE status IN ('queued','running','needs_approval')`,
    );
    await q(`UPDATE shifts SET status='ended' WHERE kind='devops' AND status <> 'ended'`);
    w.t.app.ctx.services.dispatcher.cooldown.clear();
    const res = await fileAda({ text: 'scan the test environment', card: cardRef, project: projectKey });
    expect(res.result.status, JSON.stringify(res.result)).toBe('executed');
    const id = res.result.result.requestId as string;
    const from = r.received.length;
    await w.t.app.ctx.services.dispatcher.run();
    const start = await r.waitFor(
      'shift.start',
      (f) => f.kind === 'devops' && f.devops?.requestId === id,
      5000,
      from,
    );
    r.rejected(start.shiftId, 'internal', { detail: `Shift could not start: runtime_role_refused: ${why}` });
    await until(async () => (await request(id)).status === 'failed', 'request failed');
    const req = await request(id);
    expect(req.context.runtimeRefusal).toMatchObject({ why });
    const wake = (await until(
      async () =>
        (
          await q(`SELECT * FROM ceo_wakes WHERE reason='devops_result' AND subject_id=$1`, [id])
        )[0],
      'refusal wake',
    )) as any;
    expect(wake.urgency).toBe('urgent');
    expect(wake.untrusted).toBe(true);
    expect(wake.detail.status).toBe('failed');
    expect(String(wake.detail.reason)).toContain(why);
    expect((await cardLines()).some((l) => l.includes(why))).toBe(true);
  });
});
