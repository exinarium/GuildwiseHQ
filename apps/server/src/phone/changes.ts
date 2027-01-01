import { PHONE_CHANGES_PAGE_MAX, type PhoneChange } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { DESK_VISIBLE } from '../queries/desk.ts';
import { phoneAdaThreadOf } from './ada.ts';
import { sealOf } from './desk.ts';
import type { PhoneKeyRow } from './keys.ts';

/*
 * The phone's change feed: the event log read by `events.seq` (commit order equals seq order, so a cursor never skips a
 * late commit) and mapped at read time to changes of this person in the key's organization. Items are checked now
 * against the person's rights; an item they cannot see gives nothing. One change per (seq, item or message), so
 * resuming after the last seq seen gives no gap and no repeat.
 */

/** Desk events that put an item in front of the person. */
export const PHONE_OPEN_EVENTS = new Set([
  'QuestionRaised',
  'DeskItemCreated',
  'DeskItemRestored',
  'QuestionReopened',
  'QuestionEscalated',
  'DeskItemTriaged',
  'DeskItemUnsnoozed',
]);
/** Desk events that close an item. */
export const PHONE_CLOSE_EVENTS = new Set(['QuestionAnswered', 'DeskItemResolved', 'QuestionMerged']);
/** Every other Desk event (it carries `deskItemId`) is an update of a visible item. */

const visibleItems = async (ctx: Ctx, key: PhoneKeyRow, ids: string[]): Promise<Map<string, Row>> => {
  if (ids.length === 0) return new Map();
  const found = await rows(
    ctx.pool,
    `SELECT d.id, d.kind, d.subkind, d.data, d.project_id, d.title, d.status, d.routed_to
       FROM desk_items d WHERE d.id = ANY($2::uuid[]) AND d.org_id=$3 AND ${DESK_VISIBLE}`,
    [key.user_id, ids, key.org_id],
  );
  return new Map(found.map((r) => [r.id as string, r]));
};

/** The newest seq now: the start cursor the app takes before its first reads. */
export async function phoneChangesHead(ctx: Ctx): Promise<number> {
  const r = await one<{ seq: string | null }>(ctx.pool, 'SELECT max(seq)::text AS seq FROM events', []);
  return Number(r?.seq ?? 0);
}

/** The person's changes after `after`, at most `limit`, and the last seq looked at (the next cursor). */
export async function phoneChanges(
  ctx: Ctx,
  key: PhoneKeyRow,
  after: number,
  limit = 100,
): Promise<{ changes: PhoneChange[]; scannedTo: number; more: boolean }> {
  const take = Math.min(Math.max(limit, 1), PHONE_CHANGES_PAGE_MAX);
  // The scan window: the next `take` events of the organization. The cursor moves to the last one read, never past an
  // event this read did not see.
  const evs = await rows(
    ctx.pool,
    `SELECT seq::text AS seq, type, payload, created_at FROM events
      WHERE seq > $1 AND org_id = $2 ORDER BY seq LIMIT $3`,
    [after, key.org_id, take + 1],
  );
  // Nothing new (the stream's pump, most seconds): no Desk or chat lookup at all.
  if (!evs.length) return { changes: [], scannedTo: after, more: false };
  const more = evs.length > take;
  const window = evs.slice(0, take);
  const scannedTo = Number(window[window.length - 1]?.seq ?? after);
  const out: PhoneChange[] = [];
  const at = (e: Row) => new Date(e.created_at).toISOString();

  // Desk events naming an item.
  const deskEvents = window.filter(
    (e) => typeof e.payload?.deskItemId === 'string' && /^[0-9a-f-]{36}$/i.test(e.payload.deskItemId),
  );
  // Side-effect closes and releases: an attention trail entry at a seq of this window.
  const trail = await rows(
    ctx.pool,
    `SELECT d.id, (t->>'eventSeq')::bigint::text AS seq
       FROM desk_items d, jsonb_array_elements(d.attention_trail) t
      WHERE d.org_id=$1 AND t->>'kind' IN ('closed','released') AND (t->>'eventSeq') ~ '^[0-9]+$'
        AND (t->>'eventSeq')::bigint > $2 AND (t->>'eventSeq')::bigint <= $3`,
    [key.org_id, after, scannedTo],
  );
  const items = await visibleItems(ctx, key, [
    ...new Set([
      ...deskEvents.map((e) => e.payload.deskItemId as string),
      ...trail.map((t) => t.id as string),
    ]),
  ]);
  type Seen = { seq: number; change: PhoneChange };
  const found: Seen[] = [];
  const seen = new Set<string>();
  const push = (seq: number, change: PhoneChange) => {
    if (seen.has(change.id)) return;
    seen.add(change.id);
    found.push({ seq, change });
  };
  for (const e of deskEvents) {
    const item = items.get(e.payload.deskItemId);
    if (!item) continue;
    const seq = Number(e.seq);
    const id = `${seq}:${item.id}`;
    const closes =
      PHONE_CLOSE_EVENTS.has(e.type) ||
      (e.type === 'DeskItemTriaged' && ['dismissed', 'merged'].includes(String(e.payload.outcome)));
    if (closes) push(seq, { id, seq, type: 'desk.item_closed', at: at(e), deskItemId: item.id });
    else if (PHONE_OPEN_EVENTS.has(e.type)) {
      if (item.status !== 'open' || item.routed_to !== 'manager') continue;
      push(seq, {
        id,
        seq,
        type: 'desk.item_opened',
        at: at(e),
        deskItemId: item.id,
        title: item.title,
        sealed: sealOf(item).sealed,
      });
    } else push(seq, { id, seq, type: 'desk.item_updated', at: at(e), deskItemId: item.id });
  }
  for (const t of trail) {
    const item = items.get(t.id);
    if (!item) continue;
    const seq = Number(t.seq);
    const e = window.find((w) => Number(w.seq) === seq);
    push(seq, {
      id: `${seq}:${item.id}`,
      seq,
      type: 'desk.item_closed',
      at: e ? at(e) : ctx.clock.now().toISOString(),
      deskItemId: item.id,
    });
  }

  // Ada: messages of the person's own standing chat (the Owner only; the organization key's chat never matches).
  const threadId = await phoneAdaThreadOf(ctx.pool, key);
  if (threadId) {
    const msgs = await rows(
      ctx.pool,
      `SELECT id, author_kind, event_seq::text AS seq, created_at FROM thread_messages
        WHERE thread_id=$1 AND kind='chat' AND event_seq > $2 AND event_seq <= $3
          AND ((author_kind='user' AND author_user_id=$4) OR author_kind='agent')`,
      [threadId, after, scannedTo, key.user_id],
    );
    for (const m of msgs) {
      const seq = Number(m.seq);
      push(seq, {
        id: `${seq}:${m.id}`,
        seq,
        type: m.author_kind === 'agent' ? 'ada.answer' : 'ada.message_sent',
        at: new Date(m.created_at).toISOString(),
        messageId: m.id,
        threadId,
      });
    }
  }
  found.sort((a, b) => a.seq - b.seq || a.change.id.localeCompare(b.change.id));
  return { changes: found.map((f) => f.change), scannedTo, more };
}
