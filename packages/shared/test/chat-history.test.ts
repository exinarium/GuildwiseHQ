import { describe, expect, it } from 'vitest';
import {
  type ConversationMessage,
  HISTORY_LIMITS,
  MESSAGE_CUT_MARKER_MAX,
  messageCutMarker,
  renderConversationHistory,
  trimConversation,
  trimHistoryMessages,
} from '../src/chat/history.ts';

const names = { owner: 'Owner', agent: 'Ada' };
const convo = (n: number, size: number): ConversationMessage[] =>
  Array.from({ length: n }, (_, i) => ({
    author: i % 2 === 0 ? 'owner' : 'agent',
    body: `message ${i} ${'x'.repeat(size)}`,
  }));

describe('trimConversation / renderConversationHistory', () => {
  it('under the limit: every message in full, no marker', () => {
    const msgs = convo(5, 100);
    const text = renderConversationHistory(msgs, names);
    expect(text).toContain('(5 messages, all in full)');
    for (const m of msgs) expect(text).toContain(m.body);
    expect(text).not.toContain('earlier message');
    expect(renderConversationHistory([], names)).toBe('');
  });

  it('a long conversation keeps the first owner message and the newest ones, and counts every message', () => {
    const msgs = convo(200, 2_000);
    const t = trimConversation(msgs);
    expect(t.first?.index).toBe(0);
    expect(t.recent.length).toBeGreaterThanOrEqual(HISTORY_LIMITS.keepRecent);
    expect(t.recent.at(-1)?.index).toBe(199);
    // the recent ones are contiguous up to the newest
    expect(t.recent.map((k) => k.index)).toEqual(t.recent.map((_, i) => 200 - t.recent.length + i));
    expect(t.digest.length).toBe(HISTORY_LIMITS.digestLines);
    // nothing drops without being counted
    expect(1 + t.recent.length + t.digest.length + t.omitted).toBe(t.total);
    expect(t.total).toBe(200);
    const text = renderConversationHistory(msgs, names);
    expect(text).toContain(msgs[0]!.body);
    expect(text).toContain(msgs[199]!.body);
    expect(text).toContain(
      `[… ${HISTORY_LIMITS.digestLines} earlier messages summarised as one line each, ${t.omitted} earlier messages left out …]`,
    );
    expect(text).toContain(
      `(200 messages: ${1 + t.recent.length} in full, ${t.digest.length} summarised as one line, ${t.omitted} left out`,
    );
    expect(text.length).toBeLessThan(HISTORY_LIMITS.maxChars + 10_000);
    // the marker sits right after the first message, before the digest
    expect(text.indexOf(msgs[0]!.body)).toBeLessThan(text.indexOf('[…'));
  });

  it('a single message over 20,000 characters is shortened with a marker; head, tail and turn 1 stay', () => {
    const big = `1. first item\n2. second item\n${'y'.repeat(25_000)}THE-END`;
    const msgs: ConversationMessage[] = [
      { author: 'owner', body: 'List the options' },
      { author: 'agent', body: big },
      { author: 'owner', body: 'add the second one too' },
    ];
    const text = renderConversationHistory(msgs, names);
    expect(text).toContain('List the options');
    expect(text).toContain('2. second item');
    expect(text).toContain('THE-END');
    expect(text).toContain('characters of this message cut');
    expect(text).toContain('(1 of them shortened)');
    expect(text).not.toContain('y'.repeat(9_000));
  });

  it('leftOutBefore is counted in the marker', () => {
    const t = trimConversation(convo(4, 10), HISTORY_LIMITS, 7);
    expect(t.total).toBe(11);
    expect(t.omitted).toBe(7);
    expect(renderConversationHistory(convo(4, 10), names, HISTORY_LIMITS, 7)).toContain(
      '7 earlier messages left out',
    );
  });

  it('is deterministic and the limits always fit the newest messages', () => {
    const msgs = convo(120, 3_000);
    expect(renderConversationHistory(msgs, names)).toBe(renderConversationHistory(msgs, names));
    const l = HISTORY_LIMITS;
    expect((l.keepRecent + 1) * (l.messageMaxChars + MESSAGE_CUT_MARKER_MAX)).toBeLessThanOrEqual(l.maxChars);
    expect(messageCutMarker(10_000_000).length + 2).toBeLessThanOrEqual(MESSAGE_CUT_MARKER_MAX);
  });
});

describe('trimHistoryMessages', () => {
  const plain = (n: number, size: number) =>
    Array.from({ length: n }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `m${i} ${'z'.repeat(size)}`,
    }));

  it('keeps the first user message and the newest, with a counted marker after the gap', () => {
    const out = trimHistoryMessages(plain(50, 10), { maxMessages: 40, maxChars: 60_000 });
    expect(out.length).toBe(40);
    expect(out[0]!.content.startsWith('m0 ')).toBe(true);
    expect(out[1]!.content).toBe(`[… 10 earlier messages left out …]\n\nm11 ${'z'.repeat(10)}`);
    expect(out.at(-1)!.content.startsWith('m49 ')).toBe(true);
  });

  it('keeps within the character limit and folds an earlier marker into the count', () => {
    const once = trimHistoryMessages(plain(30, 1_000), { maxMessages: 40, maxChars: 10_000 });
    // the pinned first message has a budget of its own: the rest stays within maxChars
    expect(once.slice(1).reduce((n, m) => n + m.content.length, 0)).toBeLessThan(10_200);
    expect(once[0]!.content.startsWith('m0 ')).toBe(true);
    const leftOut = Number(/\[… (\d+) earlier/.exec(once[1]!.content)?.[1]);
    expect(leftOut + once.length).toBe(30);
    const twice = trimHistoryMessages([...once, ...plain(4, 1_000)], { maxMessages: 40, maxChars: 10_000 });
    const leftOut2 = Number(/\[… (\d+) earlier/.exec(twice[1]!.content)?.[1]);
    expect(leftOut2 + twice.length).toBe(34);
    expect(twice.filter((m) => m.content.includes('earlier message')).length).toBe(1);
  });

  it('a large pinned first message does not crowd out the turns after it, and is capped with a marker', () => {
    // a new session's first message: the context and ~67K of history
    const msgs = [
      { role: 'user' as const, content: `FIRST ${'h'.repeat(67_000)} END` },
      ...plain(20, 1_000).slice(1),
    ];
    const out = trimHistoryMessages(msgs, { maxMessages: 40, maxChars: 60_000, maxFirstChars: 100_000 });
    // every turn after it is still there (20 messages, ~20K characters), nothing left out
    expect(out.length).toBe(20);
    expect(out.some((m) => m.content.includes('left out'))).toBe(false);
    expect(out[0]!.content).toBe(msgs[0]!.content);
    // over its own budget it keeps head and tail around the cut marker, and stays within it
    const capped = trimHistoryMessages(msgs, { maxMessages: 40, maxChars: 60_000, maxFirstChars: 20_000 });
    expect(capped.length).toBe(20);
    expect(capped[0]!.content.length).toBeLessThanOrEqual(20_000);
    expect(capped[0]!.content.startsWith('FIRST ')).toBe(true);
    expect(capped[0]!.content.endsWith(' END')).toBe(true);
    expect(capped[0]!.content).toMatch(/\[… \d+ characters of this message cut …\]/);
    // capping is stable: a second save keeps it as it was
    expect(
      trimHistoryMessages(capped, { maxMessages: 40, maxChars: 60_000, maxFirstChars: 20_000 })[0],
    ).toEqual(capped[0]);
  });

  it('under the limits nothing changes', () => {
    const msgs = plain(6, 10);
    expect(trimHistoryMessages(msgs, { maxMessages: 40, maxChars: 60_000 })).toEqual(msgs);
  });
});
