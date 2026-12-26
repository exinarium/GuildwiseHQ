import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Browser } from './helpers/browser.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * A CEO conversation keeps its earlier turns: a later message that refers back to turn 1 is answered in the same session
 * (the rotation measures the context size, not the summed usage of all model calls of a turn), and every turn carries the
 * trimmed conversation so far for a runner that has to start a new session.
 */
let w: World;
let threadId: string;
let r: FakeRunner | undefined;
let b: Browser;

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const FULL_POWER = ['ceo:1', 'ceo-full-power:1'];
// a tool-using turn: four model calls each re-read a ~30K-token prompt, so the summed usage is far above 120K
const TOOL_TURN_USAGE = {
  inputTokens: 2_000,
  outputTokens: 400,
  cacheReadTokens: 150_000,
  cacheWriteTokens: 3_000,
};

const LONG_ITEM_1 = `1. Self-serve onboarding: ${'a guided setup that walks a new member through the workspace, '.repeat(11)}`;
const LIST_REPLY = [
  'Here are five options:',
  LONG_ITEM_1,
  '2. Weekly digest by email',
  '3. Slack alerts for blocked cards',
  '4. A public roadmap page',
  '5. Usage-based billing',
].join('\n');

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await appoint(w);
  threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId;
  b = await Browser.open(w.baseUrl, w.owner.cookie);
  await b.hello();
  r = await w.connectRunner({ capabilities: FULL_POWER });
  await keepOnline(w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    w.workstationId,
    FULL_POWER,
  ]);
});
afterAll(async () => {
  b.close();
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

const send = (body: string) =>
  b.send({ type: 'chat.send', threadId, body, clientMsgId: `m-${Math.random()}` });
const turnDone = async (id: string) =>
  until(
    async () => (await q('SELECT status FROM ceo_turns WHERE id=$1', [id]))[0]?.status === 'done',
    5000,
    'turn done',
  );

async function exchange(message: string, reply: string, extra: Record<string, unknown>) {
  send(message);
  const start = (await r?.waitFor('chat.start', (f: any) => f.message === message)) as any;
  r?.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: reply,
    usage: TOOL_TURN_USAGE,
    ...extra,
  });
  await turnDone(start.chatId);
  return start;
}

describe('a CEO conversation keeps its earlier turns', () => {
  it('turn 5 refers back to the list of turn 1: same session, and the list is in the history', async () => {
    expect(LONG_ITEM_1.length).toBeGreaterThan(600);
    const ctx = { runtimeSessionId: 'sess-1', contextTokens: 30_000 };
    const s1 = await exchange('List five options for the next release', LIST_REPLY, ctx);
    expect(s1.resumeSessionId).toBeUndefined();
    expect(s1.history).toBeUndefined();
    const s2 = await exchange('Which one is cheapest?', 'Option 3 is the cheapest.', ctx);
    expect(s2.resumeSessionId).toBe('sess-1');
    await exchange('And the fastest to build?', 'Option 3 again.', ctx);
    await exchange('Put option 1 on the board', 'Done: a card for self-serve onboarding.', ctx);
    send('add the second one too');
    const s5 = (await r?.waitFor('chat.start', (f: any) => f.message === 'add the second one too')) as any;
    expect(s5.resumeSessionId).toBe('sess-1');
    // for a runner that does not have sess-1: the full first-turn context with the handover, not only the delta
    expect(s5.briefFresh).toContain("The owner's rules");
    expect(s5.briefFresh).toContain('Handover');
    expect(s5.briefDelta ?? '').not.toContain("The owner's rules");
    expect(s5.history).toContain('List five options for the next release');
    expect(s5.history).toContain('2. Weekly digest by email');
    // the message this turn answers travels as `message`, not twice
    expect(s5.history).not.toContain('add the second one too');
    r?.send('chat.done', {
      chatId: s5.chatId,
      threadId: s5.threadId,
      messageText: 'Added the weekly digest.',
      usage: TOOL_TURN_USAGE,
      runtimeSessionId: 'sess-1',
      contextTokens: 130_000,
    });
    await turnDone(s5.chatId);
    // the context really is full now: a new session, with the handover and the list in the history
    send('one more thing');
    const s6 = (await r?.waitFor('chat.start', (f: any) => f.message === 'one more thing')) as any;
    expect(s6.resumeSessionId).toBeUndefined();
    expect(s6.briefDelta).toContain('Handover');
    // a new session gets the full context in briefDelta already
    expect(s6.briefFresh).toBeUndefined();
    expect(s6.history).toContain('2. Weekly digest by email');
    expect(s6.history).toContain('add the second one too');
    r?.send('chat.done', {
      chatId: s6.chatId,
      threadId: s6.threadId,
      messageText: 'ok',
      usage: TOOL_TURN_USAGE,
      runtimeSessionId: 'sess-2',
      contextTokens: 20_000,
    });
    await turnDone(s6.chatId);
    const reply = (
      await q(`SELECT data FROM thread_messages WHERE thread_id=$1 AND body='ok'`, [threadId])
    )[0]!.data;
    expect(reply).toMatchObject({ runtimeSessionId: 'sess-2', contextTokens: 20_000 });
  });
});
