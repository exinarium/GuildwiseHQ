import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Browser } from './helpers/browser.ts';
import { closeAdminPool } from './helpers/db.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** An agent chat (intake, BA and the others) carries the conversation so far, for a runner that cannot resume. */
let w: World;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('agent chat history', () => {
  it('turn 5 carries turns 1 to 4 in its history and still resumes the last session', async () => {
    await freshState();
    const r = await w.connectRunner();
    const agent = await w.hire('Bea', 'ba', 'senior');
    const chat = (
      await ok<any>(
        w.t.req('POST', '/api/chats', {
          cookie: w.owner.cookie,
          body: { agentId: agent.id, projectId: w.projectId },
        }),
        201,
      )
    ).chat;
    const b = await Browser.open(w.baseUrl, w.owner.cookie);
    await b.hello();
    const turns = [
      [
        'Which tickets came in this week?',
        '1. Login is slow\n2. Export to CSV fails\n3. Typo on the pricing page',
      ],
      ['Make a card for the first one', 'Drafted a card for the slow login.'],
      ['Who should own it?', 'The platform team.'],
      ['Fine, go on', 'Done.'],
    ] as const;
    let i = 0;
    for (const [ask, answer] of turns) {
      i++;
      b.send({ type: 'chat.send', threadId: chat.threadId, body: ask, clientMsgId: `m${i}` });
      const start = await r.waitFor('chat.start', (f) => f.message === ask);
      if (i === 1) expect(start.history).toBeUndefined();
      r.send('chat.done', {
        chatId: start.chatId,
        threadId: start.threadId,
        messageText: answer,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        runtimeSessionId: `sess-${i}`,
      });
      await b.until(() => b.of('chat.done').length === i);
    }
    b.send({ type: 'chat.send', threadId: chat.threadId, body: 'add the second one too', clientMsgId: 'm5' });
    const fifth = await r.waitFor('chat.start', (f) => f.message === 'add the second one too');
    expect(fifth.resumeSessionId).toBe('sess-4');
    expect(fifth.history).toContain('Which tickets came in this week?');
    expect(fifth.history).toContain('2. Export to CSV fails');
    expect(fifth.history).toContain('(8 messages, all in full)');
    expect(fifth.history).not.toContain('add the second one too');
    b.close();
    r.close();
  });
});
