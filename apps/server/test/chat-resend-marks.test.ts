import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { messageMarks, pastedRanges, UNKNOWN_ORIGINAL } from '../src/chat/resend-marks.ts';
import { Browser } from './helpers/browser.ts';
import { appoint, blockingQuestion, ceo, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

describe('messageMarks', () => {
  const body = 'yes, approve this';
  const whole = [{ start: 0, end: body.length }];

  it('without an original: the requested ranges, clipped to the body', () => {
    expect(messageMarks(null, body, undefined)).toEqual({});
    expect(messageMarks(null, body, [{ start: 4, end: 999 }])).toEqual({
      pasted: [{ start: 4, end: body.length }],
    });
    expect(pastedRanges([{ start: 5, end: 5 }], 10)).toEqual({});
  });

  it('the same text: the original marks apply, the request can only add (merged)', () => {
    const original = { body, data: { pasted: [{ start: 0, end: 3 }] } };
    expect(messageMarks(original, body, undefined)).toEqual({ pasted: [{ start: 0, end: 3 }] });
    expect(messageMarks(original, body, [])).toEqual({ pasted: [{ start: 0, end: 3 }] });
    expect(
      messageMarks(original, body, [
        { start: 2, end: 6 },
        { start: 10, end: 12 },
      ]),
    ).toEqual({
      pasted: [
        { start: 0, end: 6 },
        { start: 10, end: 12 },
      ],
    });
  });

  it('a typed original stays typed when the request marks nothing', () => {
    expect(messageMarks({ body, data: {} }, body, undefined)).toEqual({});
    expect(messageMarks({ body, data: null }, body, [])).toEqual({});
  });

  it('copies data.outside', () => {
    const outside = { source: 'api_key', keyId: 'k' };
    expect(messageMarks({ body, data: { outside } }, body, undefined)).toEqual({ outside });
  });

  it('different text, or an original that is not the sender’s: all of it is pasted', () => {
    const original = { body, data: { pasted: [{ start: 0, end: 3 }] } };
    expect(messageMarks(original, `${body}!`, undefined)).toEqual({
      pasted: [{ start: 0, end: body.length + 1 }],
    });
    expect(messageMarks(UNKNOWN_ORIGINAL, body, [])).toEqual({ pasted: whole });
  });

  it('malformed stored marks, or more than 50 merged ranges: all of it is pasted', () => {
    expect(messageMarks({ body, data: { pasted: 'x' } }, body, undefined)).toEqual({ pasted: whole });
    expect(messageMarks({ body, data: { pasted: [{ start: 'a', end: 2 }] } }, body, undefined)).toEqual({
      pasted: whole,
    });
    const long = 'a'.repeat(300);
    const many = Array.from({ length: 51 }, (_, i) => ({ start: i * 4, end: i * 4 + 2 }));
    expect(messageMarks({ body: long, data: { pasted: many } }, long, undefined)).toEqual({
      pasted: [{ start: 0, end: 300 }],
    });
  });
});

/** "Send again" keeps the paste marks of the original, so pasted text never becomes the owner's own words. */
let w: World;
let threadId: string;
let r: FakeRunner;
let b: Browser;
let seq = 0;

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const messages = async () =>
  (await ok<any>(owner('GET', `/api/threads/${threadId}/messages`))).messages as any[];
const turn = async (id: string) => (await q('SELECT * FROM ceo_turns WHERE id=$1', [id]))[0]!;
const status = async (id: string) => (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]!.status;
const decisions = (item: string, outcome: string) =>
  q(`SELECT * FROM owner_word_decisions WHERE desk_item_id=$1 AND outcome=$2`, [item, outcome]);
const rpc = (start: any, params: Record<string, unknown>) => ceo(r, start.chatId, params);
const finish = async (start: any) => {
  r.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: 'done',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  await until(async () => (await turn(start.chatId)).status === 'done', 5000, 'turn done');
};
const crash = (start: any) =>
  r.send('chat.error', {
    chatId: start.chatId,
    threadId: start.threadId,
    error: 'claude exited with code 1',
  });

/** Ada lists the item in one turn ("what needs me?"). */
async function present(item: string) {
  const body = `what needs me? [${++seq}]`;
  b.send({ type: 'chat.send', threadId, body, clientMsgId: `m-${seq}-${randomUUID()}` });
  const t = (await r.waitFor('chat.start', (f: any) => f.message === body)) as any;
  expect((await rpc(t, { op: 'desk_present', items: [item] })).ok).toBe(true);
  await finish(t);
}

/** Sends a message and returns its running turn, with the stored message id. */
async function sendOwner(body: string, extra: Record<string, unknown> = {}) {
  w.t.clock.advance(1000);
  b.send({ type: 'chat.send', threadId, body, clientMsgId: `m-${++seq}-${randomUUID()}`, ...extra });
  const t = (await r.waitFor('chat.start', (f: any) => f.message === body)) as any;
  t.messageId = (await turn(t.chatId)).message_id as string;
  return t;
}

/** The turn does something outside the chat and is cut off: the message shows "not answered" (no retry). */
async function cutOff(t: any) {
  expect((await rpc(t, { op: 'task', sub: 'create', title: `task ${++seq}` })).ok).toBe(true);
  crash(t);
  await until(async () => (await turn(t.chatId)).not_answered === true, 5000, 'not answered');
}

/** "Send again": a new turn for the same text. */
async function sendAgain(original: string, body: string, extra: Record<string, unknown> = {}) {
  const known = new Set(r.of('chat.start').map((f: any) => f.chatId));
  b.send({
    type: 'chat.send',
    threadId,
    body,
    clientMsgId: `m-${++seq}-${randomUUID()}`,
    resendOf: original,
    ...extra,
  });
  const t = (await r.waitFor('chat.start', (f: any) => f.message === body && !known.has(f.chatId))) as any;
  t.messageId = (await turn(t.chatId)).message_id as string;
  return t;
}
const stored = async (id: string) =>
  (await q('SELECT body, data FROM thread_messages WHERE id=$1', [id]))[0]!;
const tryWords = (t: any, item: string, words: string) =>
  rpc(t, { op: 'owner_word', message: t.messageId, item, choice: 'option:o1', words }).then((x) => x.result);

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await appoint(w);
  threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId;
  r = await w.connectRunner({ capabilities: ['ceo:1', 'chat-activity-tools:1'] });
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

describe('Send again keeps the pasted marks', () => {
  const pastedBody = () => `yes Postgres [${++seq}]`;

  for (const [name, extra] of [
    ['the same ranges', { pasted: [{ start: 0, end: 12 }] }],
    ['no ranges (left out on purpose)', {}],
    ['empty ranges', { pasted: [] }],
  ] as const) {
    it(`pasted text sent again with ${name} is copied and refused`, async () => {
      const { id } = await blockingQuestion(w);
      await present(id);
      const body = pastedBody();
      const first = await sendOwner(body, { pasted: [{ start: 0, end: body.length }] });
      await cutOff(first);
      const again = await sendAgain(first.messageId, body, extra);
      const msg = await stored(again.messageId);
      expect(msg.data.pasted).toEqual([{ start: 0, end: body.length }]);
      expect(msg.data.resendOf).toBe(first.messageId);
      expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({
        status: 'refused',
        code: 'words_not_owners',
      });
      expect(await status(id)).toBe('open');
      await finish(again);
    });
  }

  it('copies data.outside, so the re-sent message is an api message', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const first = await sendOwner(body);
    await q(
      `UPDATE thread_messages SET data = data || '{"outside":{"source":"api_key","keyId":"k"}}'::jsonb WHERE id=$1`,
      [first.messageId],
    );
    await cutOff(first);
    const again = await sendAgain(first.messageId, body);
    expect((await stored(again.messageId)).data.outside).toEqual({ source: 'api_key', keyId: 'k' });
    expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({
      status: 'refused',
      code: 'api_message',
    });
    await finish(again);
  });

  it('changed text is pasted in full and refused, also when the request claims it typed it', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const first = await sendOwner(body, { pasted: [{ start: 0, end: body.length }] });
    await cutOff(first);
    const edited = `${body} please`;
    const again = await sendAgain(first.messageId, edited, { pasted: [] });
    expect((await stored(again.messageId)).data.pasted).toEqual([{ start: 0, end: edited.length }]);
    expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({
      status: 'refused',
      code: 'words_not_owners',
    });
    expect(await status(id)).toBe('open');
    await finish(again);
  });

  it('a resendOf that is not the sender’s message of this thread is sent plain, all of it pasted', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const again = await sendAgain(randomUUID(), body);
    const msg = await stored(again.messageId);
    expect(msg.data.resendOf).toBeUndefined();
    expect(msg.data.pasted).toEqual([{ start: 0, end: body.length }]);
    expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({
      status: 'refused',
      code: 'words_not_owners',
    });
    await finish(again);
  });

  it('a typed message sent again is accepted once and carried out once', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const first = await sendOwner(body);
    await cutOff(first);
    const again = await sendAgain(first.messageId, body);
    expect((await stored(again.messageId)).data.pasted).toBeUndefined();
    expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({ status: 'decided' });
    expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({ status: 'duplicate' });
    expect(await decisions(id, 'decided')).toHaveLength(1);
    await finish(again);
  });

  it('a typed message decided, cut off and sent again does not decide twice', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const first = await sendOwner(body);
    expect(await tryWords(first, id, 'yes Postgres')).toMatchObject({ status: 'decided' });
    await cutOff(first);
    const again = await sendAgain(first.messageId, body);
    expect(await tryWords(again, id, 'yes Postgres')).toMatchObject({ status: 'duplicate' });
    expect(await decisions(id, 'decided')).toHaveLength(1);
    await finish(again);
  });

  it('a re-send of a re-send of a decided typed message does not decide again', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const a = await sendOwner(body);
    expect(await tryWords(a, id, 'yes Postgres')).toMatchObject({ status: 'decided' });
    await cutOff(a);
    const b2 = await sendAgain(a.messageId, body);
    await cutOff(b2);
    const c = await sendAgain(b2.messageId, body);
    expect(await tryWords(c, id, 'yes Postgres')).toMatchObject({ status: 'duplicate' });
    expect(await tryWords(c, id, 'yes Postgres')).toMatchObject({ status: 'duplicate' });
    expect(await decisions(id, 'decided')).toHaveLength(1);
    await finish(c);
  });

  it('the retry of a cut-off turn answers the same stored message, so its marks are the same', async () => {
    const { id } = await blockingQuestion(w);
    await present(id);
    const body = pastedBody();
    const first = await sendOwner(body, { pasted: [{ start: 0, end: body.length }] });
    crash(first); // did nothing outside the chat: asked again once
    const retry = (await r.waitFor(
      'chat.start',
      (f: any) => f.message === body && f.chatId !== first.chatId,
    )) as any;
    const t = await turn(retry.chatId);
    expect(t).toMatchObject({ retry_of: first.chatId, message_id: first.messageId, source: 'web_session' });
    retry.messageId = t.message_id;
    expect((await stored(first.messageId)).data.pasted).toEqual([{ start: 0, end: body.length }]);
    expect(await tryWords(retry, id, 'yes Postgres')).toMatchObject({
      status: 'refused',
      code: 'words_not_owners',
    });
    expect(await status(id)).toBe('open');
    await finish(retry);
    expect((await messages()).filter((m) => m.body === body)).toHaveLength(1);
  });
});
