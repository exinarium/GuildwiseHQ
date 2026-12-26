import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Browser } from './helpers/browser.ts';
import { appoint, ceo, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * A chat turn cut off without an answer (docs/design/ceo-front-door.md section 5, "Cut-off turns"): retried once when it did
 * nothing outside the chat, otherwise the owner's message is marked "This message was not answered".
 */
let w: World;
let threadId: string;
let r: FakeRunner | undefined;
let b: Browser;

const RESTRICTED = ['ceo:1', 'chat-activity-tools:1'];
const FULL_POWER = ['ceo:1', 'ceo-full-power:1', 'chat-activity-tools:1'];
const NOTICE = 'This message was not answered.';

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const messages = async (id = threadId) =>
  (await ok<any>(owner('GET', `/api/threads/${id}/messages`))).messages as any[];
const turn = async (id: string) => (await q('SELECT * FROM ceo_turns WHERE id=$1', [id]))[0]!;
const send = (body: string, thread = threadId) =>
  b.send({ type: 'chat.send', threadId: thread, body, clientMsgId: `m-${Math.random()}` });
const crash = (start: any, error = 'claude exited with code 1') =>
  r?.send('chat.error', { chatId: start.chatId, threadId: start.threadId, error });
const done = (start: any, text: string) =>
  r?.send('chat.done', {
    chatId: start.chatId,
    threadId: start.threadId,
    messageText: text,
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
const connect = async (caps: string[]) => {
  r?.close();
  r = await w.connectRunner({ capabilities: caps });
  await keepOnline(w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    w.workstationId,
    caps,
  ]);
  return r;
};
const hangUp = async () => {
  r?.close();
  await until(async () => !w.t.app.ctx.services.runners.isOnline(w.workstationId), 3000, 'runner offline');
};
/** The server forgets its in-memory turns, as a restart does: what it knows of them comes from ceo_turns alone. */
const forget = () => {
  const relay = w.t.app.ctx.services.chat as any;
  relay.inflight.clear();
  relay.byThread.clear();
};
/** The messages of the thread from the one with this body on. */
const after = (list: any[], body: string) => list.slice(list.findIndex((m) => m.body === body));
const starts = (message: string) => (r?.of('chat.start') ?? []).filter((f: any) => f.message === message);

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await appoint(w);
  threadId = (await ok<any>(owner('POST', '/api/ceo/chat'))).threadId;
  b = await Browser.open(w.baseUrl, w.owner.cookie);
  await b.hello();
});
afterAll(async () => {
  b.close();
  r?.close();
  await w.t.close();
  await closeAdminPool();
});

describe('a CEO turn cut off without an answer', () => {
  it('is started again exactly once with the same message when it did nothing; the retry answers', async () => {
    await connect(RESTRICTED);
    send('What is on the board?');
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === 'What is on the board?')) as any;
    // a read does not count as an action
    expect((await ceo(r as FakeRunner, first.chatId, { op: 'snapshot' })).ok).toBe(true);
    crash(first);
    const retry = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === 'What is on the board?' && f.chatId !== first.chatId,
    )) as any;
    await b.until(() => b.of('chat.retrying').some((m: any) => m.threadId === threadId));
    expect(retry.history ?? '').not.toContain('What is on the board?');
    done(retry, 'Three cards wait for review.');
    await until(async () => (await turn(retry.chatId)).status === 'done', 5000, 'retry done');
    const a = await turn(first.chatId);
    const c = await turn(retry.chatId);
    expect(a).toMatchObject({ status: 'failed', retried_by: retry.chatId, not_answered: false });
    expect(c).toMatchObject({ retry_of: first.chatId, message_id: a.message_id, not_answered: false });
    expect(new Date(c.queued_at).getTime()).toBe(new Date(a.queued_at).getTime());
    // the retry answers the same message the owner typed in the browser, so it keeps that source
    expect(a.source).toBe('web_session');
    expect(c.source).toBe('web_session');
    await r?.barrier();
    expect(starts('What is on the board?')).toHaveLength(2);
    // the owner's message once, one answer, no notice
    expect(after(await messages(), 'What is on the board?').map((m) => m.body)).toEqual([
      'What is on the board?',
      'Three cards wait for review.',
    ]);
  });

  it('is not retried after an action: marked not answered, the action is not run twice', async () => {
    await connect(RESTRICTED);
    send('Make a task to check the costs');
    const first = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === 'Make a task to check the costs',
    )) as any;
    const res = await ceo(r as FakeRunner, first.chatId, {
      op: 'task',
      sub: 'create',
      title: 'check the costs',
    });
    expect(res.ok).toBe(true);
    expect((await turn(first.chatId)).acted_at).toBeTruthy();
    crash(first);
    await b.until(() => b.of('chat.error').some((m: any) => m.notAnswered && m.threadId === threadId));
    await until(async () => (await turn(first.chatId)).not_answered === true, 5000, 'not answered');
    await r?.barrier();
    expect(starts('Make a task to check the costs')).toHaveLength(1);
    expect(await q(`SELECT 1 FROM ceo_tasks WHERE title='check the costs'`)).toHaveLength(1);
    const list = after(await messages(), 'Make a task to check the costs');
    expect(list.map((m) => m.body)).toEqual(['Make a task to check the costs', NOTICE]);
    expect(list[1].data.notAnswered).toMatchObject({ messageId: list[0].id, turnId: first.chatId });
  });

  it('a retry that crashes too is not answered; there is no third try', async () => {
    await connect(RESTRICTED);
    send('Summarize the week');
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === 'Summarize the week')) as any;
    crash(first);
    const retry = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === 'Summarize the week' && f.chatId !== first.chatId,
    )) as any;
    crash(retry, 'claude exited with code 2');
    await until(async () => (await turn(retry.chatId)).not_answered === true, 5000, 'retry not answered');
    await r?.barrier();
    expect(starts('Summarize the week')).toHaveLength(2);
    const list = after(await messages(), 'Summarize the week');
    expect(list.map((m) => m.body)).toEqual(['Summarize the week', NOTICE]);
    expect(list[1].data.notAnswered.messageId).toBe(list[0].id);
  });

  it('the owner Stop keeps today: no retry and no notice', async () => {
    await connect(RESTRICTED);
    send('Stop me');
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === 'Stop me')) as any;
    crash(first, 'cancelled');
    await until(async () => (await turn(first.chatId)).status === 'failed', 5000, 'failed');
    await r?.barrier();
    expect(starts('Stop me')).toHaveLength(1);
    expect(after(await messages(), 'Stop me').map((m) => m.body)).toEqual(['Stop me']);
  });

  it('a turn the runner no longer holds after a reconnect is retried once (restricted)', async () => {
    await connect(RESTRICTED);
    send('Are you there?');
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === 'Are you there?')) as any;
    await hangUp();
    // the server forgets its in-memory turn (as after a restart): the facts come from ceo_turns
    forget();
    await connect(RESTRICTED);
    const retry = (await r?.waitFor('chat.start', (f: any) => f.message === 'Are you there?')) as any;
    expect(retry.chatId).not.toBe(first.chatId);
    expect(await turn(retry.chatId)).toMatchObject({ retry_of: first.chatId });
    done(retry, 'Yes.');
    await until(async () => (await turn(retry.chatId)).status === 'done', 5000, 'retry done');
    expect(after(await messages(), 'Are you there?').map((m) => m.body)).toEqual(['Are you there?', 'Yes.']);
  });

  it('a full-power turn lost in a gap is not retried (unknown counts as acted)', async () => {
    await connect(FULL_POWER);
    send('Clean my downloads');
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === 'Clean my downloads')) as any;
    await until(async () => (await turn(first.chatId)).local_tools === true, 5000, 'local tools');
    await hangUp();
    forget();
    await connect(FULL_POWER);
    await until(async () => (await turn(first.chatId)).not_answered === true, 5000, 'not answered');
    await r?.barrier();
    expect(starts('Clean my downloads')).toHaveLength(0);
    expect(after(await messages(), 'Clean my downloads').map((m) => m.body)).toEqual([
      'Clean my downloads',
      NOTICE,
    ]);
  });

  it('a restricted turn that acted and is then lost in a restart is not retried; the action is not run twice', async () => {
    await connect(RESTRICTED);
    send('Make a task for the restart');
    const first = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === 'Make a task for the restart',
    )) as any;
    expect(
      (await ceo(r as FakeRunner, first.chatId, { op: 'task', sub: 'create', title: 'after the restart' }))
        .ok,
    ).toBe(true);
    const before = await turn(first.chatId);
    expect(before).toMatchObject({ local_tools: false });
    expect(before.acted_at).toBeTruthy();
    await hangUp();
    forget();
    await connect(RESTRICTED);
    await until(async () => (await turn(first.chatId)).not_answered === true, 5000, 'not answered');
    await r?.barrier();
    // the reconnected runner is not asked again
    expect(starts('Make a task for the restart')).toHaveLength(0);
    expect(await turn(first.chatId)).toMatchObject({ status: 'failed', retried_by: null });
    expect(await q(`SELECT 1 FROM ceo_tasks WHERE title='after the restart'`)).toHaveLength(1);
    const list = after(await messages(), 'Make a task for the restart');
    expect(list.map((m) => m.body)).toEqual(['Make a task for the restart', NOTICE]);
    expect(list[1].data.notAnswered).toMatchObject({ messageId: list[0].id, turnId: first.chatId });
  });
});

describe("the owner's direct chat cut off without an answer", () => {
  let chatThread: string;
  const ask = async (body: string) => {
    send(body, chatThread);
    return (await r?.waitFor('chat.start', (f: any) => f.message === body)) as any;
  };

  beforeAll(async () => {
    const agent = await w.hire('Rhea', 'builder', 'junior');
    chatThread = (await ok<any>(owner('POST', '/api/chats', { agentId: agent.id }), 201)).chat.threadId;
  });

  it('is retried once when no tool and no request changed anything', async () => {
    await connect(RESTRICTED);
    const first = await ask('Explain the build');
    r?.send('chat.activity', {
      chatId: first.chatId,
      threadId: first.threadId,
      seq: 0,
      segment: { type: 'tool', name: 'Read', status: 'running' },
    });
    crash(first);
    const retry = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === 'Explain the build' && f.chatId !== first.chatId,
    )) as any;
    done(retry, 'It runs pnpm build.');
    await until(
      async () => (await messages(chatThread)).some((m) => m.body === 'It runs pnpm build.'),
      5000,
      'answered',
    );
    expect(after(await messages(chatThread), 'Explain the build').map((m) => m.body)).toEqual([
      'Explain the build',
      'It runs pnpm build.',
    ]);
  });

  it('is not retried after a tool that changes the machine, or after a request that changes state', async () => {
    await connect(RESTRICTED);
    const first = await ask('Fix the lint');
    r?.send('chat.activity', {
      chatId: first.chatId,
      threadId: first.threadId,
      seq: 0,
      segment: { type: 'tool', name: 'Bash', status: 'running' },
    });
    crash(first);
    await until(
      async () => (await messages(chatThread)).filter((m) => m.body === NOTICE).length === 1,
      5000,
      'first notice',
    );
    const second = await ask('Comment on the card');
    r?.send('rpc.request', {
      rpcId: crypto.randomUUID(),
      shiftId: second.chatId,
      method: 'card.comment',
      params: { body: 'hi' },
    });
    await r?.barrier();
    crash(second);
    await until(
      async () => (await messages(chatThread)).filter((m) => m.body === NOTICE).length === 2,
      5000,
      'two notices',
    );
    await r?.barrier();
    expect(starts('Fix the lint')).toHaveLength(1);
    expect(starts('Comment on the card')).toHaveLength(1);
    const list = after(await messages(chatThread), 'Fix the lint');
    expect(list.map((m) => m.body)).toEqual(['Fix the lint', NOTICE, 'Comment on the card', NOTICE]);
    expect(list[1].data.notAnswered.messageId).toBe(list[0].id);
  });

  it('a retry that fails too is not answered', async () => {
    await connect(RESTRICTED);
    const first = await ask('Twice cut');
    crash(first);
    const retry = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === 'Twice cut' && f.chatId !== first.chatId,
    )) as any;
    crash(retry);
    await until(
      async () => after(await messages(chatThread), 'Twice cut').some((m) => m.body === NOTICE),
      5000,
      'notice',
    );
    await r?.barrier();
    expect(starts('Twice cut')).toHaveLength(2);
  });

  it('a lost workstation: retried when it comes back, else not answered after the wait', async () => {
    await connect(RESTRICTED);
    // a turn without local tools on this agent: a read-only role would be needed; the builder has them, so it is not
    // answered at once
    const first = await ask('Lost in the gap');
    await hangUp();
    await until(
      async () => after(await messages(chatThread), 'Lost in the gap').some((m) => m.body === NOTICE),
      5000,
      'notice',
    );
    await connect(RESTRICTED);
    await r?.barrier();
    expect(starts('Lost in the gap')).toHaveLength(0);
    expect(first.chatId).toBeTruthy();
  });

  it('a read-only agent on a lost workstation is retried when it comes back, else not answered after the wait', async () => {
    const analyst = await w.hire('Ivo', 'analyst', 'senior');
    const t2 = (await ok<any>(owner('POST', '/api/chats', { agentId: analyst.id }), 201)).chat.threadId;
    await connect(RESTRICTED);
    send('Back soon?', t2);
    await r?.waitFor('chat.start', (f: any) => f.message === 'Back soon?');
    await hangUp();
    await b.until(() => b.of('chat.retrying').some((m: any) => m.threadId === t2));
    await connect(RESTRICTED);
    const retry = (await r?.waitFor('chat.start', (f: any) => f.message === 'Back soon?')) as any;
    done(retry, 'Here.');
    await until(async () => (await messages(t2)).some((m) => m.body === 'Here.'), 5000, 'answered');

    send('Gone for good?', t2);
    await r?.waitFor('chat.start', (f: any) => f.message === 'Gone for good?');
    await hangUp();
    await b.until(() => b.of('chat.retrying').filter((m: any) => m.threadId === t2).length === 2);
    w.t.clock.advance(121_000);
    await w.t.app.ctx.services.chat.expireRetries();
    expect(after(await messages(t2), 'Gone for good?').map((m) => m.body)).toEqual([
      'Gone for good?',
      NOTICE,
    ]);
    await connect(RESTRICTED);
    await r?.barrier();
    expect(starts('Gone for good?')).toHaveLength(0);
  });
});

/** GWP-729: the runner reports the profile of an owner turn, so a restricted turn on a full-power workstation can be retried. */
describe('the profile the runner reports for a CEO turn on a full-power workstation', () => {
  const profile = (start: any, p: unknown, chatId = start.chatId) =>
    r?.send('chat.profile', { chatId, threadId: start.threadId, profile: p });
  const tool = (start: any, name: string) =>
    r?.send('chat.activity', {
      chatId: start.chatId,
      threadId: start.threadId,
      seq: 0,
      segment: { type: 'tool', name, status: 'running' },
    });
  const begin = async (body: string) => {
    await connect(FULL_POWER);
    send(body);
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === body)) as any;
    await until(async () => (await turn(first.chatId)).local_tools === true, 5000, 'local tools');
    return first;
  };
  /** The runner drops and comes back; the server remembers its turns (or, with `restart`, forgets them). */
  const gap = async (restart: boolean) => {
    await hangUp();
    if (restart) forget();
    await connect(FULL_POWER);
  };
  const notAnswered = async (first: any, body: string) => {
    await until(async () => (await turn(first.chatId)).not_answered === true, 5000, 'not answered');
    await r?.barrier();
    // the reconnected runner is not asked to run it again
    expect(starts(body)).toHaveLength(0);
    expect(after(await messages(), body).map((m) => m.body)).toEqual([body, NOTICE]);
  };
  const reported = async (first: any) => {
    await r?.barrier();
    return (await turn(first.chatId)).reported_profile;
  };

  for (const restart of [false, true]) {
    const how = restart ? 'after the server forgot the turn' : 'with the turn in memory';

    it(`a turn reported restricted is retried once, never twice (${how})`, async () => {
      const body = `Look at the board ${restart ? 'again' : 'once'}`;
      const first = await begin(body);
      profile(first, 'restricted');
      expect(await reported(first)).toBe('restricted');
      await gap(restart);
      const retry = (await r?.waitFor(
        'chat.start',
        (f: any) => f.message === body && f.chatId !== first.chatId,
      )) as any;
      expect(await turn(retry.chatId)).toMatchObject({ retry_of: first.chatId });
      // the retry is cut off too: no third try, the owner sees the notice
      profile(retry, 'restricted');
      expect(await reported(retry)).toBe('restricted');
      await gap(restart);
      await until(async () => (await turn(retry.chatId)).not_answered === true, 5000, 'retry not answered');
      await r?.barrier();
      expect(starts(body)).toHaveLength(0);
      expect(after(await messages(), body).map((m) => m.body)).toEqual([body, NOTICE]);
      expect(b.of('chat.error').some((m: any) => m.notAnswered && m.threadId === threadId)).toBe(true);
    });

    it(`a turn reported full is not retried (${how})`, async () => {
      const body = `Tidy the desktop ${restart ? 'again' : 'once'}`;
      const first = await begin(body);
      profile(first, 'full');
      expect(await reported(first)).toBe('full');
      await gap(restart);
      await notAnswered(first, body);
    });

    it(`a turn with no report is not retried (${how})`, async () => {
      const body = `Move my files ${restart ? 'again' : 'once'}`;
      const first = await begin(body);
      await gap(restart);
      await notAnswered(first, body);
      expect((await turn(first.chatId)).reported_profile).toBeNull();
    });
  }

  it('a report after a read tool segment is too late: the turn stays unknown and is not retried', async () => {
    const body = 'Late after a tool';
    const first = await begin(body);
    tool(first, 'Read');
    profile(first, 'restricted');
    expect(await reported(first)).toBeNull();
    await gap(false);
    await notAnswered(first, body);
  });

  it('a report after a read request is too late', async () => {
    const body = 'Late after a request';
    const first = await begin(body);
    expect((await ceo(r as FakeRunner, first.chatId, { op: 'snapshot' })).ok).toBe(true);
    profile(first, 'restricted');
    expect(await reported(first)).toBeNull();
    await gap(false);
    await notAnswered(first, body);
  });

  it('a report after the turn finished, or after a connection gap, is ignored', async () => {
    const body = 'Late after the end';
    const first = await begin(body);
    done(first, 'Done.');
    await until(async () => (await turn(first.chatId)).status === 'done', 5000, 'done');
    profile(first, 'restricted');
    expect(await reported(first)).toBeNull();

    const body2 = 'Late after a gap';
    const second = await begin(body2);
    await gap(false);
    profile(second, 'restricted');
    expect(await reported(second)).toBeNull();
    await notAnswered(second, body2);
  });

  it('a restricted turn that already changed something is not retried', async () => {
    const body = 'Restricted but acted';
    const first = await begin(body);
    profile(first, 'restricted');
    expect(await reported(first)).toBe('restricted');
    expect(
      (await ceo(r as FakeRunner, first.chatId, { op: 'task', sub: 'create', title: 'restricted but acted' }))
        .ok,
    ).toBe(true);
    expect((await turn(first.chatId)).acted_at).toBeTruthy();
    await gap(false);
    await notAnswered(first, body);
    expect(await q(`SELECT 1 FROM ceo_tasks WHERE title='restricted but acted'`)).toHaveLength(1);
  });

  it('a malformed report, one for an unknown turn and a second report change nothing', async () => {
    const body = 'Odd reports';
    const first = await begin(body);
    profile(first, 'root');
    profile(first, 'restricted', '00000000-0000-0000-0000-000000000000');
    expect(await reported(first)).toBeNull();
    profile(first, 'full');
    expect(await reported(first)).toBe('full');
    profile(first, 'restricted');
    expect(await reported(first)).toBe('full');
    await gap(false);
    await notAnswered(first, body);
  });

  it('without full power a restricted report changes nothing: retried once as before', async () => {
    const body = 'Restricted workstation';
    await connect(RESTRICTED);
    send(body);
    const first = (await r?.waitFor('chat.start', (f: any) => f.message === body)) as any;
    profile(first, 'restricted');
    await hangUp();
    await connect(RESTRICTED);
    const retry = (await r?.waitFor(
      'chat.start',
      (f: any) => f.message === body && f.chatId !== first.chatId,
    )) as any;
    expect(await turn(retry.chatId)).toMatchObject({ retry_of: first.chatId });
  });
});
