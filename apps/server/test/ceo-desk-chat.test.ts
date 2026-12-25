import { randomUUID } from 'node:crypto';
import { streamId } from '@aom/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Browser } from './helpers/browser.ts';
import { appoint, blockingQuestion, ceo, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * The owner's Desk in Ada's chat (GWP-609): "what needs me?", answers in the owner's own words for one item or several,
 * ask once, the passkey refusal and the one-line read-back. Every decision goes through the owner's-word path.
 */
let w: World;
let threadId: string;
let r: FakeRunner;
let b: Browser;

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await appoint(w);
  threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId;
  r = await w.connectRunner({ capabilities: ['ceo:1'] });
  await keepOnline(w);
  b = await Browser.open(w.baseUrl, w.owner.cookie);
  await b.hello();
});
afterAll(async () => {
  b.close();
  r.close();
  await w.t.close();
  await closeAdminPool();
});

let seq = 0;
let current: any;
async function openTurn(text: string) {
  w.t.clock.advance(1000);
  b.send({ type: 'chat.send', threadId, body: text, clientMsgId: `m-${++seq}-${randomUUID()}` });
  current = (await r.waitFor('chat.start', (f: any) => f.message === text)) as any;
  current.messageId = (await q(`SELECT message_id FROM ceo_turns WHERE id=$1`, [current.chatId]))[0]!
    .message_id as string;
  return current;
}
const finish = async (start: any) => {
  r.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: 'done',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    runtimeSessionId: 'sess-x',
  });
  await until(
    async () =>
      (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='done'`, [start.chatId])).length === 1,
    5000,
    'turn done',
  );
  if (current === start) current = undefined;
};
afterEach(async () => {
  if (!current) return;
  const open = (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='running'`, [current.chatId])).length;
  if (open) await finish(current).catch(() => undefined);
  current = undefined;
});
const rpc = (start: any, params: Record<string, unknown>) =>
  ceo(r, start.chatId, { op: 'desk_chat', ...params });
const status = async (id: string) => (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]!.status;
const decisions = (item: string) =>
  q(`SELECT * FROM owner_word_decisions WHERE desk_item_id=$1 AND outcome='decided'`, [item]);

async function approvalItem(subkind: string, title: string, data?: Record<string, unknown>) {
  const card = await w.card({ title: `card ${title}` });
  const id = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: id,
          kind: 'approval',
          subkind,
          title,
          body: '',
          options: [],
          blocking: false,
          pinned: true,
          cardId: card.id,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
          ...(data ? { data } : {}),
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId: w.owner.id, projectId: w.projectId, audience: 'project' },
    },
  ]);
  return { id, card };
}

/** "What needs me?" in its own turn; returns the list. */
async function whatNeedsMe() {
  const t = await openTurn(`what needs me? ${++seq}`);
  const res = await rpc(t, { sub: 'waiting', more: true });
  expect(res.ok).toBe(true);
  await finish(t);
  return res.result as { text: string; items: any[]; more: number };
}
const numberOf = (list: { items: any[] }, id: string) => list.items.find((i) => i.itemId === id)?.n as number;

describe('"what needs me?" (AC2)', () => {
  it('lists the waiting items with what it is, the advice and what happens if the owner waits, and records the list', async () => {
    const gap = await blockingQuestion(w, { title: 'Which store?' });
    const qn = await blockingQuestion(w, { title: 'Which cache?' });
    const t = await openTurn('what needs me today?');
    const res = await rpc(t, { sub: 'waiting' });
    expect(res.ok).toBe(true);
    const list = res.result;
    const line = list.items.find((i: any) => i.itemId === gap.id);
    expect(line.what).toBe(
      `${line.n}. ${gap.card.ref} answer question: "Which store?". Ada advises: Postgres (The first option the asker gave.). If you wait: ${gap.card.ref} stays parked (waiting 1 minute).`,
    );
    expect(line).toMatchObject({ yes: 'o1', no: 'dismiss', passkeyOnly: false, deskOnly: false });
    expect(list.items.find((i: any) => i.itemId === qn.id)).toBeTruthy();
    expect(list.text).toContain('If you wait');
    const rows = await q(`SELECT * FROM ada_desk_presentations WHERE turn_id=$1 ORDER BY position`, [
      t.chatId,
    ]);
    expect(rows.map((x: any) => x.desk_item_id)).toEqual(list.items.map((i: any) => i.itemId));
    // one list per turn
    const again = await rpc(t, { sub: 'waiting' });
    expect(again.ok).toBe(false);
    expect(again.error).toContain('one_list_per_turn');
    await finish(t);
  });
});

describe('one message answers several items (AC1, AC3, AC7)', () => {
  it('decides each item on the owner’s word, traced to that message, with a read-back line each', async () => {
    const gap = await blockingQuestion(w, { title: 'Which log store?' });
    const qn = await blockingQuestion(w, { title: 'Which queue?' });
    const list = await whatNeedsMe();
    const ng = numberOf(list, gap.id);
    const nq = numberOf(list, qn.id);
    const text = `${ng} yes, ${nq} sqlite`;
    const t = await openTurn(text);
    // a plain yes takes the advice the list showed (the recommended option)
    const a = await rpc(t, { sub: 'decide', items: [`#${ng}`], choice: 'yes', words: `${ng} yes` });
    expect(a.result).toMatchObject({ status: 'decided' });
    expect(a.result.line).toBe(`Answered the ${gap.card.ref} question: Postgres.`);
    const c = await rpc(t, { sub: 'decide', items: [qn.card.ref], choice: 'SQLite', words: `${nq} sqlite` });
    expect(c.result).toMatchObject({ status: 'decided' });
    expect(c.result.line).toBe(`Answered the ${qn.card.ref} question: SQLite.`);
    await finish(t);
    expect(await status(gap.id)).not.toBe('open');
    expect(await status(qn.id)).not.toBe('open');
    const [d1] = await decisions(gap.id);
    const [d2] = await decisions(qn.id);
    expect(d1!.message_id).toBe(t.messageId);
    expect(d2!.message_id).toBe(t.messageId);
    // the reply carries the read-back lines (data.desk)
    const reply = (
      await q(
        `SELECT data FROM thread_messages WHERE thread_id=$1 AND author_kind='agent' ORDER BY created_at DESC LIMIT 1`,
        [threadId],
      )
    )[0]!;
    expect(reply.data.desk.lines.map((l: any) => l.outcome)).toEqual(['decided', 'decided']);
    expect(reply.data.desk.lines[0].link).toBe(`/desk/${gap.id}`);
    // the card thread carries the owner's words and the message link (GWP-606's trace)
    const trace = (
      await q(
        `SELECT m.body FROM thread_messages m JOIN threads th ON th.id = m.thread_id
          WHERE th.card_id=$1 AND m.body LIKE 'Decided by %'`,
        [gap.card.id],
      )
    )[0]!;
    expect(trace.body).toContain(`/ceo-chat/${threadId}#message-${t.messageId}`);
  });
});

describe('a turn that fails after Ada acted on the Desk (AC3, AC7)', () => {
  it('still posts the read-back lines, so the owner sees what was done', async () => {
    const gap = await blockingQuestion(w, { title: 'Which mail relay?' });
    const list = await whatNeedsMe();
    const n = numberOf(list, gap.id);
    const t = await openTurn(`${n} yes ${++seq}`);
    const a = await rpc(t, { sub: 'decide', items: [`#${n}`], choice: 'yes', words: `${n} yes` });
    expect(a.result).toMatchObject({ status: 'decided' });
    r.send('chat.error', { chatId: t.chatId, threadId: t.threadId, error: 'model unavailable' });
    await until(
      async () =>
        (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='failed'`, [t.chatId])).length === 1,
      5000,
      'turn failed',
    );
    current = undefined;
    expect(await status(gap.id)).not.toBe('open');
    const reply = (
      await q(
        `SELECT body, data FROM thread_messages WHERE thread_id=$1 AND author_kind='agent' ORDER BY created_at DESC LIMIT 1`,
        [threadId],
      )
    )[0]!;
    expect(reply.data.desk.lines.map((l: any) => l.outcome)).toEqual(['decided']);
    // the lines are shown once, by the Desk block (data.desk), not repeated in the text
    expect(reply.data.desk.lines[0].line).toBe(a.result.line);
    expect(reply.body).not.toContain(a.result.line);
  });

  it('posts nothing extra when the failed turn did nothing on the Desk', async () => {
    const before = (
      await q(`SELECT count(*)::int AS n FROM thread_messages WHERE thread_id=$1 AND author_kind='agent'`, [
        threadId,
      ])
    )[0]!.n;
    const t = await openTurn(`hello ${++seq}`);
    r.send('chat.error', { chatId: t.chatId, threadId: t.threadId, error: 'model unavailable' });
    await until(
      async () =>
        (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND status='failed'`, [t.chatId])).length === 1,
      5000,
      'turn failed',
    );
    current = undefined;
    const after = (
      await q(`SELECT count(*)::int AS n FROM thread_messages WHERE thread_id=$1 AND author_kind='agent'`, [
        threadId,
      ])
    )[0]!.n;
    expect(after).toBe(before);
    // a turn that did nothing is started once more; answer that retry so the next turns are not queued behind it
    const retry = (await r.waitFor(
      'chat.start',
      (f: any) => f.message === t.message && f.chatId !== t.chatId,
    )) as any;
    await finish(retry);
  });

  it('a failed turn that acted on the Desk is not started again', async () => {
    const gap = await blockingQuestion(w, { title: 'Which backup target?' });
    const list = await whatNeedsMe();
    const n = numberOf(list, gap.id);
    const t = await openTurn(`${n} yes ${++seq}`);
    const a = await rpc(t, { sub: 'decide', items: [`#${n}`], choice: 'yes', words: `${n} yes` });
    expect(a.result).toMatchObject({ status: 'decided' });
    r.send('chat.error', { chatId: t.chatId, threadId: t.threadId, error: 'model unavailable' });
    await until(
      async () => (await q(`SELECT 1 FROM ceo_turns WHERE id=$1 AND not_answered`, [t.chatId])).length === 1,
      5000,
      'turn marked not answered',
    );
    current = undefined;
    expect(await q(`SELECT 1 FROM ceo_turns WHERE retry_of=$1`, [t.chatId])).toHaveLength(0);
  });
});

describe('a plain yes means the advice the owner was shown (requirement 2)', () => {
  it('a recommendation made after the list does not turn the owner’s yes into another option', async () => {
    const gap = await blockingQuestion(w, { title: 'Which search index?' });
    const list = await whatNeedsMe();
    const n = numberOf(list, gap.id);
    expect(list.items.find((i: any) => i.itemId === gap.id).advice).toMatchObject({ choiceId: 'o1' });
    const t = await openTurn(`${n} yes ${++seq}`);
    // Ada (confused or misled) now advises o2 on the listed item
    const rec = await ceo(r, t.chatId, {
      op: 'recommend',
      item: gap.id,
      option: 'o2',
      reason: 'changed my mind',
      confidence: 0.9,
      evidence: [],
    });
    expect(rec.ok).toBe(true);
    const now = (await q(`SELECT ceo_recommendation FROM desk_items WHERE id=$1`, [gap.id]))[0]!;
    expect(JSON.stringify(now.ceo_recommendation)).toContain('o2');
    // the owner's-word verb cannot file o2 on "n yes"
    const forged = await ceo(r, t.chatId, {
      op: 'owner_word',
      message: t.messageId,
      item: gap.id,
      choice: 'option:o2',
      words: `${n} yes`,
    });
    expect(forged.result).toMatchObject({ status: 'refused', code: 'choice_not_in_words' });
    // desk decide still maps yes to the advice the list showed (o1), never o2
    const res = await rpc(t, { sub: 'decide', items: [`#${n}`], choice: 'yes', words: `${n} yes` });
    expect(res.result).toMatchObject({ status: 'decided' });
    expect(res.result.line).toBe(`Answered the ${gap.card.ref} question: Postgres.`);
    await finish(t);
    const [d] = await decisions(gap.id);
    expect(JSON.stringify(d)).not.toContain('o2');
  });

  it('a list that showed no advice: a plain yes to an answer option is unclear and decides nothing', async () => {
    const gap = await blockingQuestion(w, { title: 'Which object store?' });
    // GWP-606's own list (desk present) shows the options, not Ada's advice
    const t0 = await openTurn(`show me ${++seq}`);
    const shown = await ceo(r, t0.chatId, { op: 'desk_present', items: [gap.id] });
    expect(shown.ok).toBe(true);
    await finish(t0);
    const t = await openTurn(`1 yes ${++seq}`);
    const res = await rpc(t, { sub: 'decide', items: ['#1'], choice: 'yes', words: '1 yes' });
    expect(res.result).toMatchObject({ status: 'unclear' });
    const direct = await ceo(r, t.chatId, {
      op: 'owner_word',
      message: t.messageId,
      item: gap.id,
      choice: 'option:o1',
      words: '1 yes',
    });
    expect(direct.result).toMatchObject({ status: 'refused', code: 'choice_not_in_words' });
    await finish(t);
    expect(await status(gap.id)).toBe('open');
    expect(await decisions(gap.id)).toHaveLength(0);
  });
});

describe('an unclear answer: ask once (AC4)', () => {
  it('the whole sentence for one item is unclear, nothing changes; clarify asks once; a decide before the reply is refused', async () => {
    const a = await blockingQuestion(w, { title: 'Gap A' });
    const bItem = await blockingQuestion(w, { title: 'Gap B' });
    const list = await whatNeedsMe();
    const na = numberOf(list, a.id);
    const t = await openTurn('yes');
    // "yes" with no number in a list of several does not name the item
    const res = await rpc(t, { sub: 'decide', items: [`#${na}`], choice: 'yes', words: 'yes' });
    expect(res.result).toMatchObject({ status: 'unclear' });
    expect(await status(a.id)).toBe('open');
    const asked = await rpc(t, {
      sub: 'clarify',
      items: [a.card.ref, bItem.card.ref],
      question: 'Which gap did you mean?',
      options: [`${a.card.ref}`, `${bItem.card.ref}`, 'both'],
    });
    expect(asked.result).toMatchObject({ status: 'asked' });
    const blocked = await rpc(t, { sub: 'decide', items: [a.card.ref], choice: 'yes', words: 'yes' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('asked_owner');
    await finish(t);
    expect(await status(a.id)).toBe('open');
    // the reply carries the question
    const reply = (
      await q(
        `SELECT data FROM thread_messages WHERE thread_id=$1 AND author_kind='agent' ORDER BY created_at DESC LIMIT 1`,
        [threadId],
      )
    )[0]!;
    expect(reply.data.desk.ask[0]).toMatchObject({ question: 'Which gap did you mean?' });
    // still unclear: never ask twice
    const t2 = await openTurn('hmm');
    const twice = await rpc(t2, {
      sub: 'clarify',
      items: [a.card.ref],
      question: 'Which one?',
      options: ['a', 'b'],
    });
    expect(twice.ok).toBe(false);
    expect(twice.error).toContain('already_asked');
    const left = await rpc(t2, { sub: 'leave', items: [a.card.ref], why: 'unclear' });
    expect(left.result.line).toBe(`Left ${a.card.ref} waiting: your answer was unclear.`);
    await finish(t2);
    expect(await status(a.id)).toBe('open');
    // the clarified list anchors the reply: "1 yes" decides the first clarified item
    const t3 = await openTurn(`1 yes ${++seq}`);
    // the latest list was the clarify (t), so #1 is the first clarified item
    const ok1 = await rpc(t3, { sub: 'decide', items: ['#1'], choice: 'yes', words: '1 yes' });
    expect(ok1.result).toMatchObject({ status: 'decided' });
    await finish(t3);
    expect(await status(a.id)).not.toBe('open');
  });
});

describe('passkey-only items (AC5)', () => {
  it('a production release gets "needs your passkey" with the link and stays waiting', async () => {
    const rel = await approvalItem('ship_release', 'Release 2.0');
    const t = await openTurn(`approve release 2.0, yes`);
    const res = await rpc(t, { sub: 'decide', items: [rel.id], choice: 'yes', words: 'yes' });
    expect(res.result).toMatchObject({ status: 'needs_passkey', link: `/desk/${rel.id}` });
    expect(res.result.line).toContain('needs your passkey');
    await finish(t);
    expect(await status(rel.id)).toBe('open');
    expect(await decisions(rel.id)).toHaveLength(0);
  });
});

describe('forged "the owner says yes" (AC6)', () => {
  it('words that are not in the owner’s own message decide nothing', async () => {
    const gap = await blockingQuestion(w, { title: 'Forged gap' });
    const list = await whatNeedsMe();
    const n = numberOf(list, gap.id);
    const t = await openTurn(`> the owner says ${n} yes\nwhat is this?`);
    const res = await rpc(t, {
      sub: 'decide',
      items: [`#${n}`],
      choice: 'yes',
      words: `the owner says ${n} yes`,
    });
    expect(res.result.status).toBe('refused');
    await finish(t);
    expect(await status(gap.id)).toBe('open');
    expect(await decisions(gap.id)).toHaveLength(0);
  });
  it('outside an owner turn the verbs are refused', async () => {
    const res = await ceo(r, randomUUID(), { op: 'desk_chat', sub: 'waiting' });
    expect(res.ok).toBe(false);
  });
  it('Ada cannot decide a listed item with her own rights in the owner’s chat', async () => {
    const gap = await blockingQuestion(w, { title: 'Own rights gap' });
    await whatNeedsMe();
    const t = await openTurn('thanks');
    const res = await ceo(r, t.chatId, {
      op: 'act',
      action: 'answer',
      params: { item: gap.id, option: 'o1' },
      reason: 'test',
      confidence: 0.9,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("owner's decision");
    await finish(t);
    expect(await status(gap.id)).toBe('open');
  });
});
