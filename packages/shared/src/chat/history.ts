/**
 * The conversation so far, for a turn that starts a new agent session. One deterministic trim rule (same input, same output,
 * no clock): the first owner message and the newest messages are kept in full, the messages between them are summarised as
 * one line each or left out, and the text always says how many were summarised or left out. Nothing is dropped silently.
 */

export interface ConversationMessage {
  author: 'owner' | 'agent' | 'system';
  body: string;
}

export const HISTORY_LIMITS = {
  /** The whole rendered history (about 15K tokens). */
  maxChars: 60_000,
  /** One message in full; a longer one keeps its head and tail with a marker in between. */
  messageMaxChars: 8_000,
  /** The tail kept of a shortened message. */
  messageTailChars: 1_000,
  /** The newest messages that are always kept in full. */
  keepRecent: 6,
  /** Messages of the gap shown as one line each (the newest of the gap). */
  digestLines: 40,
  /** Characters of one digest line. */
  digestChars: 160,
} as const;

export type HistoryLimits = { readonly [K in keyof typeof HISTORY_LIMITS]: number };

/** The longest marker `shortenMessage` adds (the invariant test counts it). */
export const MESSAGE_CUT_MARKER_MAX = 60;

export interface KeptMessage {
  index: number;
  author: ConversationMessage['author'];
  body: string;
  shortened: boolean;
}

export interface DigestLine {
  index: number;
  author: ConversationMessage['author'];
  line: string;
}

export interface TrimmedConversation {
  /** Every message counted (empty bodies excluded, `leftOutBefore` included). */
  total: number;
  /** The first owner message (turn 1), always kept. */
  first?: KeptMessage;
  /** Messages of the gap as one line each, oldest first. */
  digest: DigestLine[];
  /** Messages of the gap not even in the digest (including `leftOutBefore`). */
  omitted: number;
  /** The newest messages in full, oldest first. */
  recent: KeptMessage[];
}

/** The line put inside a message that was too long. */
export const messageCutMarker = (cut: number): string => `[… ${cut} characters of this message cut …]`;

/** The line put where earlier messages were summarised or left out. */
export function historyGapMarker(summarised: number, omitted: number): string {
  const parts: string[] = [];
  if (summarised)
    parts.push(`${summarised} earlier message${summarised === 1 ? '' : 's'} summarised as one line each`);
  if (omitted) parts.push(`${omitted} earlier message${omitted === 1 ? '' : 's'} left out`);
  return `[… ${parts.join(', ')} …]`;
}

/** A body over `messageMaxChars`: its head and its last `messageTailChars`, with the cut marker between them. */
export function shortenMessage(
  body: string,
  l: HistoryLimits = HISTORY_LIMITS,
): { text: string; shortened: boolean } {
  if (body.length <= l.messageMaxChars) return { text: body, shortened: false };
  const tail = body.slice(body.length - l.messageTailChars);
  const head = body.slice(0, l.messageMaxChars - l.messageTailChars);
  const cut = body.length - head.length - tail.length;
  return { text: `${head}\n${messageCutMarker(cut)}\n${tail}`, shortened: true };
}

const oneLine = (s: string, n: number): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};

/**
 * The trim rule. `leftOutBefore` counts messages the caller did not read at all (older than the ones passed, after the first
 * owner message): they are counted in `omitted`.
 */
export function trimConversation(
  msgs: readonly ConversationMessage[],
  l: HistoryLimits = HISTORY_LIMITS,
  leftOutBefore = 0,
): TrimmedConversation {
  const items = msgs
    .map((m, index) => ({ ...m, index }))
    .filter((m) => typeof m.body === 'string' && m.body.trim() !== '');
  const firstPos = items.findIndex((m) => m.author === 'owner');
  const keep = (m: (typeof items)[number]): KeptMessage => {
    const s = shortenMessage(m.body, l);
    return { index: m.index, author: m.author, body: s.text, shortened: s.shortened };
  };
  const first = firstPos >= 0 ? keep(items[firstPos] as (typeof items)[number]) : undefined;
  let used = first?.body.length ?? 0;
  const recent: KeptMessage[] = [];
  let stop = items.length;
  for (let i = items.length - 1; i > firstPos; i--) {
    const k = keep(items[i] as (typeof items)[number]);
    if (recent.length >= l.keepRecent && used + k.body.length > l.maxChars) break;
    recent.unshift(k);
    used += k.body.length;
    stop = i;
  }
  // the gap: everything not kept (before the first owner message, or between it and the oldest kept recent message)
  const gap = items.filter((_, i) => i !== firstPos && i < stop);
  const inDigest = gap.slice(Math.max(0, gap.length - l.digestLines));
  return {
    total: items.length + leftOutBefore,
    ...(first ? { first } : {}),
    digest: inDigest.map((m) => ({ index: m.index, author: m.author, line: oneLine(m.body, l.digestChars) })),
    omitted: gap.length - inDigest.length + leftOutBefore,
    recent,
  };
}

/**
 * The conversation as the text a new session reads, oldest first: a counted header, the first owner message, the gap marker
 * and its one-line digest, and the newest messages in full. '' when there are no messages.
 */
export function renderConversationHistory(
  msgs: readonly ConversationMessage[],
  names: { owner: string; agent: string },
  l: HistoryLimits = HISTORY_LIMITS,
  leftOutBefore = 0,
): string {
  const t = trimConversation(msgs, l, leftOutBefore);
  if (!t.total) return '';
  const who = (a: ConversationMessage['author']): string =>
    a === 'owner' ? names.owner : a === 'agent' ? names.agent : 'System';
  const kept = [...(t.first ? [t.first] : []), ...t.recent];
  const full = kept.length;
  const shortened = kept.filter((k) => k.shortened).length;
  const trimmed = t.digest.length + t.omitted > 0 || shortened > 0;
  const header = trimmed
    ? `(${t.total} messages: ${full} in full${shortened ? ` (${shortened} of them shortened)` : ''}, ${t.digest.length} summarised as one line, ${t.omitted} left out; the full thread stays in the chat)`
    : `(${t.total} messages, all in full)`;
  const block = (k: KeptMessage): string => `### ${who(k.author)}\n${k.body}`;
  const out: string[] = ['## The conversation so far', header];
  const before = t.first ? kept.slice(0, 1) : [];
  const after = t.first ? kept.slice(1) : kept;
  // a gap before the first owner message (an opening agent message) is folded into the one gap marker after it: the marker
  // always sits right after the first owner message, so the reader sees one place where messages are missing
  for (const k of before) out.push(block(k));
  if (t.digest.length || t.omitted) {
    out.push(historyGapMarker(t.digest.length, t.omitted));
    for (const d of t.digest) out.push(`- ${who(d.author)}: ${d.line}`);
  }
  for (const k of after) out.push(block(k));
  return out.join('\n\n');
}

export interface PlainHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

const LEFT_OUT = /^\[… (\d+) earlier messages? left out …\]\n\n/;
export const leftOutMarker = (n: number): string =>
  `[… ${n} earlier message${n === 1 ? '' : 's'} left out …]`;

/**
 * The same rule for a model memory of plain messages: the first user message and the newest messages are kept (at most
 * `maxMessages` and `maxChars` together); the first kept message after the gap starts with the counted marker. A marker from
 * an earlier trim is folded into the new count, so the count stays the number of messages left out since the start.
 * The pinned first user message is budgeted on its own (`maxFirstChars`, default `maxChars`): it does not use up `maxChars`
 * (a new session's first message carries the context and the history, and would otherwise leave room for the last exchange
 * only), and one longer than that keeps its head and tail with the cut marker.
 */
export function trimHistoryMessages<M extends PlainHistoryMessage>(
  messages: readonly M[],
  opts: { maxMessages: number; maxChars: number; maxFirstChars?: number },
): M[] {
  const items = messages.map((m) => {
    const hit = LEFT_OUT.exec(m.content);
    return hit
      ? { m: { ...m, content: m.content.slice(hit[0].length) }, prior: Number(hit[1]) }
      : { m, prior: 0 };
  });
  const firstPos = items.findIndex((x) => x.m.role === 'user');
  const first = firstPos >= 0 ? items[firstPos] : undefined;
  let used = 0;
  let count = first ? 1 : 0;
  let stop = items.length;
  for (let i = items.length - 1; i > firstPos; i--) {
    const len = (items[i] as (typeof items)[number]).m.content.length;
    // the newest two (the last exchange) are always kept
    if (items.length - i > 2 && (count + 1 > opts.maxMessages || used + len > opts.maxChars)) break;
    used += len;
    count++;
    stop = i;
  }
  const dropped = items.filter((_, i) => i !== firstPos && i < stop);
  const recent = items.slice(stop);
  const leftOut = dropped.reduce((n, x) => n + 1 + x.prior, 0) + (recent[0]?.prior ?? 0);
  const out: M[] = [];
  if (first) out.push(capFirst(first.m, opts.maxFirstChars ?? opts.maxChars));
  recent.forEach((x, i) => {
    out.push(
      i === 0 && leftOut
        ? { ...x.m, content: `${leftOutMarker(leftOut)}\n\n${x.m.content}` }
        : // a marker deeper in (not possible from this function's own output) is kept as it was
          x.prior
          ? { ...x.m, content: `${leftOutMarker(x.prior)}\n\n${x.m.content}` }
          : x.m,
    );
  });
  return out;
}

/** The pinned first message within `max` characters: its head and its tail (a quarter) around the cut marker. */
function capFirst<M extends PlainHistoryMessage>(m: M, max: number): M {
  if (m.content.length <= max) return m;
  const room = Math.max(0, max - MESSAGE_CUT_MARKER_MAX - 2);
  const tailLen = Math.floor(room / 4);
  const head = m.content.slice(0, room - tailLen);
  const tail = tailLen ? m.content.slice(m.content.length - tailLen) : '';
  const cut = m.content.length - head.length - tail.length;
  return { ...m, content: `${head}\n${messageCutMarker(cut)}\n${tail}` };
}
