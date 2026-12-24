import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevOpsRequestIn } from '../src/commands/devops.ts';
import { environmentProblemGate, problemOfText } from '../src/commands/env-questions.ts';
import { applyQuestionReport } from '../src/commands/escalation.ts';
import { environmentNotReadyEvents } from '../src/commands/testing.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { pipeline } from './helpers/pipeline.ts';
import { createWorld, ok, type World } from './helpers/world.ts';
import { twoOptions } from './helpers/questions.ts';

/**
 * An environment question is one Desk question per problem and never files a DevOps request by itself: the owner picks
 * "Let DevOps fix it", or answers that it is fixed (which withdraws the open requests and stops later shifts asking).
 * The two texts are the incident of GWP-3 and GWP-5 (the shared memory of the test Postgres).
 */

let w: World;
let r: FakeRunner;
let p: ReturnType<typeof pipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' }, project: {} });
  r = await w.connectRunner({ capabilities: ['question-continue:1'] });
  p = pipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const TEXT_A =
  'Global setup fails: could not resize shared memory segment "/PostgreSQL.1": No space left on device, on the test database at 127.0.0.1:5433. Please ask the owner or DevOps to enlarge its shared memory.';
const TEXT_B =
  'The tests cannot run at all: postgres-test (localhost:5433) answers with a shared memory resize error. Needs a larger --shm-size.';

let fromFrame = 0;
const taken = new Set<string>();
async function reset() {
  await q(
    `TRUNCATE cards, card_dependencies, card_handoffs, card_transitions, shifts, threads, thread_messages,
       desk_items, card_blockers, ledger_entries, runner_commands, runner_inbox, devops_requests, ceo_settings CASCADE`,
  );
  await q('DELETE FROM agents WHERE NOT is_devops');
  fromFrame = r.received.length;
}
async function claimCard(cardId: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    await q('UPDATE workstations SET last_seen_at=$1 WHERE connected', [w.t.clock.now()]);
    await r.barrier();
    await p.dispatcher().run();
    const found = r.received
      .slice(fromFrame)
      .find(
        (f: any) =>
          f.type === 'shift.start' &&
          f.kind === 'card' &&
          !taken.has(f.shiftId) &&
          f.brief.card.id === cardId,
      ) as any;
    if (found) {
      taken.add(found.shiftId);
      await p.startShift(r, found);
      return found;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for a claim of ${cardId}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}
const ask = (shiftId: string, over: Record<string, unknown> = {}) =>
  p.report(r, shiftId, {
    kind: 'question',
    text: TEXT_A,
    ...twoOptions(),
    doing: 'running the tests',
    blocking: true,
    ...over,
  });
/** A card whose shift asks `over` and ends. */
async function cardAsks(title: string, over: Record<string, unknown>) {
  const card = await w.card({ title });
  const start = await claimCard(card.id);
  const res = await ask(start.shiftId, over);
  r.ended(start.shiftId, 'reported');
  return { card, res };
}
const cardRow = async (id: string) => (await q('SELECT * FROM cards WHERE id=$1', [id]))[0]!;
const envItems = () =>
  q(`SELECT * FROM desk_items WHERE subkind='environment_problem' ORDER BY created_at, id`);
const requests = () => q('SELECT * FROM devops_requests ORDER BY created_at');
const ownerAnswer = (id: string, body: Record<string, unknown>) =>
  w.t.req('POST', `/api/desk/${id}/answer`, { cookie: w.owner.cookie, body });
const problemKey = () => problemOfText(TEXT_A, w.workstationId)!.key;

/** A DevOps request for the problem, as a CEO or a shift would have filed it. */
const fileRequest = async (status?: string) => {
  const id = await withAppendTx(w.t.app.ctx.pool, async (tx) => {
    const ownerId = (await q('SELECT user_id FROM workstations WHERE id=$1', [w.workstationId]))[0]!
      .user_id as string;
    const { requestId } = await createDevOpsRequestIn(w.t.app.ctx, tx, {
      workstationId: w.workstationId,
      summary: 'Enlarge the shm of postgres-test',
      requestedBy: { kind: 'user', id: ownerId },
      problemKey: problemKey(),
    });
    return requestId;
  });
  if (status) await q('UPDATE devops_requests SET status=$2 WHERE id=$1', [id, status]);
  return id;
};

describe('an environment question waits for the owner', () => {
  it('one question per problem: a second card with other words joins it; no DevOps request', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Sam', 'builder', 'senior');
    const a = await cardAsks('Card A', { text: TEXT_A });
    const items = await envItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ routed_to: 'manager', subject_key: problemKey(), status: 'open' });
    expect((items[0]!.options as Array<{ id: string }>).map((o) => o.id)).toEqual(
      expect.arrayContaining(['env-fixed', 'env-devops']),
    );
    expect((await cardRow(a.card.id)).status).toBe('blocked');

    const b = await cardAsks('Card B', { text: TEXT_B });
    const all = await envItems();
    expect(all.filter((i) => i.status === 'open')).toHaveLength(1);
    expect(all.filter((i) => i.status === 'superseded')).toHaveLength(1);
    const open = all.find((i) => i.status === 'open')!;
    expect(open.id).toBe(items[0]!.id);
    expect([...open.affected_card_ids].sort()).toEqual([a.card.id, b.card.id].sort());
    expect((await cardRow(b.card.id)).status).toBe('blocked');
    expect(await requests()).toHaveLength(0);
  });

  it('the gateway refuses `aom devops` for the same problem while the question is open and after the answer', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Sam', 'builder', 'senior');
    await cardAsks('Card A', { text: TEXT_A });
    const c = await w.card({ title: 'Card C' });
    const startC = await claimCard(c.id);
    const devopsRpc = async (text: string) => {
      const rpcId = `rpc-${randomUUID()}`;
      r.send('rpc.request', { rpcId, shiftId: startC.shiftId, method: 'devops.request', params: { text } });
      return r.waitFor('rpc.response', (f) => f.rpcId === rpcId) as Promise<any>;
    };
    const open = await devopsRpc(TEXT_B);
    expect(open.ok).toBe(false);
    expect(open.error).toMatch(/open question/);
    expect(await requests()).toHaveLength(0);

    const [item] = await envItems();
    await ok(
      ownerAnswer(item!.id, { answer: 'This has been fixed. Just rerun the test', optionId: 'env-fixed' }),
    );
    const done = await devopsRpc(TEXT_B);
    expect(done.ok).toBe(false);
    expect(done.error).toMatch(/already answered/);
    expect(await requests()).toHaveLength(0);

    // an unrelated request is still created
    const other = await devopsRpc('Install the formatter binary on this machine');
    expect(other.ok).toBe(true);
    expect(await requests()).toHaveLength(1);
  });

  it('"Let DevOps fix it" files one request for the problem and parks both cards on it', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Sam', 'builder', 'senior');
    const a = await cardAsks('Card A', { text: TEXT_A });
    const b = await cardAsks('Card B', { text: TEXT_B });
    const [item] = (await envItems()).filter((i) => i.status === 'open');
    expect(await requests()).toHaveLength(0);
    await ok(ownerAnswer(item!.id, { answer: 'Let DevOps fix it', optionId: 'env-devops' }));
    const reqs = await requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ problem_key: problemKey(), requested_by_kind: 'user' });
    for (const id of [a.card.id, b.card.id]) {
      const c = await cardRow(id);
      expect(c.status).toBe('waiting');
      expect(c.parked_request_id).toBe(reqs[0]!.id);
    }
  });

  it('"fixed" resumes both cards, withdraws queued requests, tells running ones and nobody asks again', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await w.hire('Sam', 'builder', 'senior');
    const a = await cardAsks('Card A', { text: TEXT_A });
    const b = await cardAsks('Card B', { text: TEXT_B });
    const queued = await fileRequest();
    const approval = await fileRequest('needs_approval');
    const running = await fileRequest('running');
    const [item] = (await envItems()).filter((i) => i.status === 'open');
    await ok(
      ownerAnswer(item!.id, { answer: 'This has been fixed. Just rerun the test', optionId: 'env-fixed' }),
    );

    for (const id of [a.card.id, b.card.id]) expect((await cardRow(id)).status).toBe('queued');
    const status = async (id: string) =>
      (await q('SELECT status FROM devops_requests WHERE id=$1', [id]))[0]!.status;
    expect(await status(queued)).toBe('failed');
    expect(await status(approval)).toBe('failed');
    // the running one is not failed by the answer (it is told, and closes itself as already fixed)
    expect(
      await q(`SELECT 1 FROM thread_messages WHERE thread_id=$1 AND body LIKE 'Withdrawn%'`, [running]),
    ).toHaveLength(0);
    const note = await q(
      `SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%Already fixed%'`,
      [running],
    );
    expect(note).toHaveLength(1);

    // Another card hits the same error after the answer: it gets the answer, nothing new is raised, no request is filed.
    await q(`UPDATE cards SET status='cancelled' WHERE id = ANY($1)`, [[a.card.id, b.card.id]]);
    const d = await w.card({ title: 'Card D' });
    const start = await claimCard(d.id);
    const res = await ask(start.shiftId, { text: TEXT_B });
    expect(res.accepted).toBe(true);
    expect(JSON.stringify(res)).toContain('The owner already answered this problem');
    r.ended(start.shiftId, 'reported');
    expect((await envItems()).filter((i) => i.status === 'open')).toHaveLength(0);
    expect((await envItems())[0]!.repeat_count).toBe(2);
    expect(await q(`SELECT 1 FROM devops_requests WHERE status IN ('queued','needs_approval')`)).toHaveLength(
      0,
    );
    expect((await cardRow(d.id)).status).toBe('queued');

    // Asking again after being given the answer is "still failing": a new item reaches the owner.
    const again = await claimCard(d.id);
    await ask(again.shiftId, { text: TEXT_B });
    r.ended(again.shiftId, 'reported');
    const open = (await envItems()).filter((i) => i.status === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]!.title).toMatch(/^Still failing after "This has been fixed/);
  });

  it('the gate reports open and answered questions, and ignores an answer that went to DevOps', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    const orgId = w.owner.id;
    const now = w.t.clock.now();
    expect(await environmentProblemGate(w.t.app.ctx.pool, orgId, problemKey(), now)).toBeUndefined();
    await cardAsks('Card A', { text: TEXT_A });
    expect(await environmentProblemGate(w.t.app.ctx.pool, orgId, problemKey(), now)).toMatchObject({
      state: 'open',
    });
    const [item] = await envItems();
    await ok(ownerAnswer(item!.id, { answer: 'Let DevOps fix it', optionId: 'env-devops' }));
    expect(await environmentProblemGate(w.t.app.ctx.pool, orgId, problemKey(), now)).toBeUndefined();
  });
});

describe('the other ways in are gated too', () => {
  const notReady = async (cardId: string) => {
    const card = (await q('SELECT * FROM cards WHERE id=$1', [cardId]))[0]!;
    return withAppendTx(w.t.app.ctx.pool, async (tx) => {
      const events = await environmentNotReadyEvents(
        w.t.app.ctx,
        tx,
        { id: w.workstationId, userId: w.owner.id },
        card as any,
        { problem: 'app_not_running', detail: TEXT_A } as any,
      );
      await w.t.app.ctx.store.append(events, { tx });
      return events;
    });
  };

  it('a tester rejection for a problem with an open question blocks the card on it and files no request', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await cardAsks('Card A', { text: TEXT_A });
    const other = await w.card({ title: 'Card T' });
    const events = await notReady(other.id);
    expect(events.map((e) => e.event.type)).toContain('QuestionMadeBlocking');
    expect(await requests()).toHaveLength(0);
    expect((await cardRow(other.id)).status).toBe('blocked');
    const [item] = (await envItems()).filter((i) => i.status === 'open');
    expect(
      await q('SELECT 1 FROM card_blockers WHERE card_id=$1 AND desk_item_id=$2', [other.id, item!.id]),
    ).toHaveLength(1);
  });

  it('after the owner answered "fixed" a tester rejection files no request and does not block', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    await cardAsks('Card A', { text: TEXT_A });
    const [item] = await envItems();
    await ok(ownerAnswer(item!.id, { answer: 'Fixed, rerun', optionId: 'env-fixed' }));
    const other = await w.card({ title: 'Card T' });
    const events = await notReady(other.id);
    expect(events.map((e) => e.event.type)).not.toContain('QuestionMadeBlocking');
    expect(await requests()).toHaveLength(0);
    expect((await cardRow(other.id)).status).not.toBe('blocked');
  });

  it('an agent may not answer an environment question', async () => {
    await reset();
    const bea = await w.hire('Bea', 'builder', 'junior');
    await cardAsks('Card A', { text: TEXT_A });
    const [item] = await envItems();
    const agentId = (await q(`SELECT id FROM agents WHERE name='Bea'`))[0]!.id as string;
    await q('UPDATE desk_items SET routed_agent_id=$2 WHERE id=$1', [item!.id, agentId]);
    const res = await withAppendTx(w.t.app.ctx.pool, (tx) =>
      applyQuestionReport(
        w.t.app.ctx,
        tx,
        { id: w.workstationId } as any,
        { kind: 'answer', itemId: item!.id, text: 'Use env-devops' },
        { agent_id: agentId, desk_item_id: item!.id } as any,
      ),
    );
    expect(res).toMatchObject({ accepted: false });
    expect(JSON.stringify(res)).toMatch(/decided by the owner/);
    expect(bea).toBeDefined();
  });
});

describe('a request filed before the question is withdrawn by the answer', () => {
  it('a tester rejection files a request keyed to the problem; "fixed" then withdraws it', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    const other = await w.card({ title: 'Card T' });
    const card = (await q('SELECT * FROM cards WHERE id=$1', [other.id]))[0]!;
    await withAppendTx(w.t.app.ctx.pool, async (tx) => {
      const events = await environmentNotReadyEvents(
        w.t.app.ctx,
        tx,
        { id: w.workstationId, userId: w.owner.id },
        card as any,
        { problem: 'app_not_deployed', detail: TEXT_A } as any,
      );
      await w.t.app.ctx.store.append(events, { tx });
    });
    const filed = await requests();
    expect(filed).toHaveLength(1);
    expect(filed[0]!.problem_key).toBe(problemKey());
    await cardAsks('Card A', { text: TEXT_A });
    const [item] = (await envItems()).filter((i) => i.status === 'open');
    // the dispatcher may have picked it up already; withdrawal applies to a request still waiting
    await q(`UPDATE devops_requests SET status='queued' WHERE id=$1`, [filed[0]!.id]);
    await ok(ownerAnswer(item!.id, { answer: 'Fixed, rerun', optionId: 'env-fixed' }));
    expect((await requests())[0]!.status).toBe('failed');
  });

  it('a design question that cites a source file and a quote is not an environment question', async () => {
    await reset();
    await w.hire('Bea', 'builder', 'junior');
    const { res } = await cardAsks('Card Z', {
      text: `In apps/server/src/commands/testing.ts:468 the card says "return 404 for a missing card". Should it be 410?`,
      topic: 'design',
    });
    expect(res.accepted).toBe(true);
    expect(await envItems()).toHaveLength(0);
  });
});
