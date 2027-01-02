import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeSession } from '../src/adapters/types.ts';
import { composeTurnMessage } from '../src/ceo/turn-files.ts';
import { ChatHistory } from '../src/direct/history.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { ceoChatStart, FakeChatAdapter } from './owner-helpers.ts';

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  cleanupTmp();
});

/** A fake that says whether it still has the session, and reports a context size. */
class SessionAwareAdapter extends FakeChatAdapter {
  present = true;
  hasSession(): boolean {
    return this.present;
  }
  override async startChat(input: Parameters<FakeChatAdapter['startChat']>[0]): Promise<RuntimeSession> {
    const s = await super.startChat(input);
    return { ...s, contextTokens: () => 42_000 };
  }
}

async function runner(fullPower = false) {
  h = await startHarness();
  const adapter = new SessionAwareAdapter();
  h.runner.chat.deps.adapters.set('mock', adapter);
  (h.runner as unknown as { opts: { config: { ceo: { fullPower: boolean } } } }).opts.config.ceo = {
    fullPower,
  };
  return adapter;
}

const DELTA = '## New since your last turn: what the owner told you\n- nothing';
const FRESH =
  "## The owner's rules\n- correction: never merge on Fridays\n\n## The tasks the owner gave you\n- task t1 [open] Weekly digest";

const HISTORY =
  '## The conversation so far\n\n### Owner\nList five options\n\n### Ada\n1. A\n2. Weekly digest';

describe('a chat turn and its history', () => {
  it('a CEO turn without ceoMode still carries its context delta, and the history when it starts a new session', async () => {
    const adapter = await runner();
    const msg = ceoChatStart('add the second one too', {
      briefDelta: '## Handover: new session',
      history: HISTORY,
    });
    h!.server.send('chat.start', msg);
    const done = await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    const sent = adapter.chats[0]!;
    expect(sent.resumeSessionId).toBeUndefined();
    expect(sent.message).toContain('<guildwise-context>\n## Handover: new session');
    expect(sent.message).toContain('<conversation-history>');
    expect(sent.message).toContain('2. Weekly digest');
    expect(sent.message.endsWith('add the second one too')).toBe(true);
    expect(sent.message.indexOf('<guildwise-context>')).toBeLessThan(
      sent.message.indexOf('<conversation-history>'),
    );
    expect(done.contextTokens).toBe(42_000);
    expect(done.resumed).toBeUndefined();
  });

  it('the session is here: it resumes and the history is not repeated', async () => {
    const adapter = await runner();
    const msg = ceoChatStart('add the second one too', { resumeSessionId: 'sess-1', history: HISTORY });
    h!.server.send('chat.start', msg);
    const done = await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    expect(adapter.chats[0]!.resumeSessionId).toBe('sess-1');
    expect(adapter.chats[0]!.message).not.toContain('conversation-history');
    expect(done.resumed).toBeUndefined();
  });

  it('the session is not on this workstation: a new one starts with the history and the server is told', async () => {
    const adapter = await runner();
    adapter.present = false;
    const msg = ceoChatStart('add the second one too', { resumeSessionId: 'sess-gone', history: HISTORY });
    h!.server.send('chat.start', msg);
    const done = await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    expect(adapter.chats[0]!.resumeSessionId).toBeUndefined();
    expect(adapter.chats[0]!.message).toContain('2. Weekly digest');
    expect(done.resumed).toBe(false);
  });

  it('the session is not here: the new session gets the full first-turn context, not the delta', async () => {
    const adapter = await runner();
    adapter.present = false;
    const msg = ceoChatStart('add the second one too', {
      resumeSessionId: 'sess-gone',
      briefDelta: DELTA,
      briefFresh: FRESH,
      history: HISTORY,
    });
    h!.server.send('chat.start', msg);
    const done = await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    const sent = adapter.chats[0]!.message;
    expect(sent).toContain('never merge on Fridays');
    expect(sent).toContain('task t1 [open] Weekly digest');
    expect(sent).not.toContain('New since your last turn');
    expect(sent).toContain('2. Weekly digest');
    expect(done.resumed).toBe(false);
  });

  it('a resumed session gets the delta, not the full context again', async () => {
    const adapter = await runner();
    const msg = ceoChatStart('next', {
      resumeSessionId: 'sess-1',
      briefDelta: DELTA,
      briefFresh: FRESH,
      history: HISTORY,
    });
    h!.server.send('chat.start', msg);
    await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    const sent = adapter.chats[0]!.message;
    expect(sent).toContain('New since your last turn');
    expect(sent).not.toContain('never merge on Fridays');
  });

  it('full power: the server asks to resume, the session is not here, so the turn starts fresh with the history and the full context', async () => {
    const adapter = await runner(true);
    adapter.present = false;
    const msg = ceoChatStart('add the second one too', {
      ceoMode: 'owner',
      cwd: '/tmp',
      resumeSessionId: 'sess-prev',
      briefDelta: DELTA,
      briefFresh: FRESH,
      history: HISTORY,
    });
    h!.server.send('chat.start', msg);
    const done = await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    expect(adapter.ownerTurns).toHaveLength(1);
    const t = adapter.ownerTurns[0]!;
    expect(t.resumeSessionId).toBeUndefined();
    expect(t.message).toContain('<guildwise-context>');
    expect(t.message).toContain('never merge on Fridays');
    expect(t.message).toContain('task t1 [open] Weekly digest');
    expect(t.message).not.toContain('New since your last turn');
    expect(t.message).toContain('<conversation-history>');
    expect(t.message).toContain('2. Weekly digest');
    expect(t.message.endsWith('add the second one too')).toBe(true);
    expect(done.resumed).toBe(false);
  });

  it('an older server sends no full context: a turn that cannot resume keeps the delta', () => {
    const m = composeTurnMessage(
      { message: 'hi', briefDelta: DELTA, history: HISTORY },
      { withHistory: true, notResumed: true },
    );
    expect(m).toContain('New since your last turn');
    expect(m).toContain('<conversation-history>');
  });

  it('another agent gets the history but no context delta', () => {
    const m = composeTurnMessage({ message: 'hi', history: HISTORY }, { withHistory: true });
    expect(m).toContain('<conversation-history>');
    expect(m).not.toContain('guildwise-context');
    expect(composeTurnMessage({ message: 'hi', history: HISTORY }, { withHistory: false })).toBe('hi');
  });
});

describe('the direct-model memory', () => {
  it('keeps the first user message and marks the left-out ones', () => {
    const store = new ChatHistory(mkdtempSync(join(tmpdir(), 'direct-hist-')));
    const id = store.newId();
    const msgs = Array.from({ length: 50 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `m${i}`,
    }));
    store.save(id, msgs);
    const kept = store.load(id);
    expect(kept).toHaveLength(40);
    expect(kept[0]!.content).toBe('m0');
    expect(kept[1]!.content).toBe('[… 10 earlier messages left out …]\n\nm11');
    expect(kept.at(-1)!.content).toBe('m49');
  });

  it("a new session's large first message does not push out the turns after it", () => {
    const store = new ChatHistory(mkdtempSync(join(tmpdir(), 'direct-hist-')));
    const id = store.newId();
    // the context and ~67K of history in the first message, then 16 turns of 2K
    const msgs = [
      { role: 'user' as const, content: `<guildwise-context>x</guildwise-context>\n${'h'.repeat(67_000)}` },
      ...Array.from({ length: 16 }, (_, i) => ({
        role: (i % 2 === 0 ? 'assistant' : 'user') as 'user' | 'assistant',
        content: `t${i} ${'y'.repeat(2_000)}`,
      })),
    ];
    store.save(id, msgs);
    const kept = store.load(id);
    expect(kept).toHaveLength(17);
    expect(kept.some((m) => m.content.includes('left out'))).toBe(false);
  });
});
