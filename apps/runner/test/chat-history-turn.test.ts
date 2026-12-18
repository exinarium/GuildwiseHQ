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

async function runner() {
  h = await startHarness();
  const adapter = new SessionAwareAdapter();
  h.runner.chat.deps.adapters.set('mock', adapter);
  (h.runner as unknown as { opts: { config: { ceo: { fullPower: boolean } } } }).opts.config.ceo = {
    fullPower: false,
  };
  return adapter;
}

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
});
