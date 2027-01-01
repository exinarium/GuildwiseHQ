import {
  API_SCOPES,
  type DeskItemDto,
  deskLevelOf,
  keyMayCloseDeskItem,
  type PhoneDeskItem,
  type PhoneDeskListResponse,
  PUBLIC_BODY_MAX,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { type Row, rows } from '../db/sql.ts';
import { HttpError, notFound } from '../errors.ts';
import { dismissOnlyCloses, getDeskDto, listDesk } from '../queries/desk.ts';
import type { PhoneKeyRow } from './keys.ts';

/*
 * The person's Desk on the phone: the web Desk's open items and order, scoped to the key's organization, as a strict
 * whitelist DTO. Items that need a passkey, touch a secret or belong to the organization (no project) are sealed: only
 * the title leaves, with "open it in Guildwise".
 */

const ALL_SCOPES = new Set(API_SCOPES);
const PASSKEY_TEXT = 'This needs your passkey: open it in Guildwise.';
const ORG_TEXT = 'Open it in Guildwise.';

/** Whether an item leaves sealed, and the sentence that says why; from the server's own row. */
export function sealOf(row: Row | undefined): { sealed: boolean; text: string } {
  if (!row) return { sealed: true, text: PASSKEY_TEXT };
  const facts = {
    kind: row.kind,
    subkind: row.subkind ?? null,
    data: row.data ?? null,
    dismissOnlyCloses: dismissOnlyCloses(row),
  };
  try {
    if (deskLevelOf(facts).level === 'passkey') return { sealed: true, text: PASSKEY_TEXT };
    if (keyMayCloseDeskItem({ ...facts, ownerKeeps: () => true }, ALL_SCOPES) === 'security_approval')
      return { sealed: true, text: PASSKEY_TEXT };
  } catch {
    // An item that cannot be read is a passkey item.
    return { sealed: true, text: PASSKEY_TEXT };
  }
  if (!row.project_id) return { sealed: true, text: ORG_TEXT };
  return { sealed: false, text: 'Answer it in Guildwise.' };
}

async function rowsOf(ctx: Ctx, orgId: string, ids: string[]): Promise<Map<string, Row>> {
  if (ids.length === 0) return new Map();
  const found = await rows(
    ctx.pool,
    'SELECT id, kind, subkind, data, project_id, status, answered_at, answered_by, updated_at FROM desk_items WHERE id = ANY($1::uuid[]) AND org_id=$2',
    [ids, orgId],
  );
  return new Map(found.map((r) => [r.id as string, r]));
}

/** The phone's view of one item (a whitelist: no field of the web DTO passes as it is). */
export function toPhoneDeskItem(d: DeskItemDto, row: Row | undefined): PhoneDeskItem {
  const seal = sealOf(row);
  const open = d.status === 'open';
  const level =
    seal.sealed && seal.text === PASSKEY_TEXT ? 'passkey' : d.level === 'passkey' ? 'passkey' : 'routine';
  const item: PhoneDeskItem = {
    id: d.id,
    kind: d.kind,
    subkind: d.subkind ?? null,
    title: d.title,
    level,
    levelText: level === 'passkey' ? 'Needs your passkey' : (d.levelText ?? 'You can decide this'),
    project: d.projectId && d.project ? { id: d.projectId, key: d.project.key } : null,
    cardRef: d.card?.ref ?? null,
    status: open ? 'open' : 'closed',
    createdAt: d.createdAt,
    urgency: {
      waitingOnYou: d.attention === 'waiting',
      pinned: d.pinned,
      blocking: d.blocking,
      affectedCards: d.affectedCount,
    },
    sealed: seal.sealed,
    openInGuildwise: { text: seal.text, path: `/desk?item=${d.id}` },
  };
  if (!seal.sealed) {
    item.body = d.body.slice(0, PUBLIC_BODY_MAX);
    item.bodyTruncated = d.body.length > PUBLIC_BODY_MAX;
    item.options = d.options.map((o) => ({
      id: o.id,
      label: o.label,
      recommended: d.recommendation === o.id,
    }));
  }
  if (!open) {
    const at = row?.answered_at ?? row?.updated_at;
    if (at) item.closedAt = new Date(at).toISOString();
    item.outcome =
      d.status === 'dismissed'
        ? 'dismissed'
        : d.status === 'answered' && row?.answered_by
          ? 'answered'
          : 'closed_by_system';
  }
  return item;
}

interface Position {
  i: number;
  id: string;
}

// A position in the web Desk's order, not a Public API keyset cursor: the phone list keeps the web order.
const positionToken = (p: Position): string => Buffer.from(JSON.stringify(p)).toString('base64url');

function positionOf(c: string | undefined): Position | null {
  if (!c) return null;
  try {
    const p = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as Position;
    if (typeof p.i !== 'number' || typeof p.id !== 'string') throw new Error('bad');
    return p;
  } catch {
    throw new HttpError(400, 'invalid_cursor', 'that cursor is not valid');
  }
}

/**
 * The person's open items in the key's organization, in the web Desk's order. The cursor names the last item shown;
 * the next page starts after it (or, if it closed meanwhile, at the position it had).
 */
export async function phoneDeskList(
  ctx: Ctx,
  key: PhoneKeyRow,
  q: { cursor?: string | undefined; limit?: number | undefined },
): Promise<PhoneDeskListResponse> {
  const limit = q.limit ?? 50;
  const after = positionOf(q.cursor);
  const res = await listDesk(ctx.pool, key.user_id, key.org_id, { status: 'open', now: ctx.clock.now() });
  const facts = await rowsOf(
    ctx,
    key.org_id,
    res.items.map((d) => d.id),
  );
  // Only the key's organization (the web list also shows guest projects of other organizations) and open items.
  const mine = res.items.filter((d) => d.status === 'open' && facts.has(d.id));
  let start = 0;
  if (after) {
    const at = mine.findIndex((d) => d.id === after.id);
    start = at >= 0 ? at + 1 : Math.min(after.i + 1, mine.length);
  }
  const page = mine.slice(start, start + limit);
  const last = page[page.length - 1];
  return {
    data: page.map((d) => toPhoneDeskItem(d, facts.get(d.id))),
    nextCursor:
      last && start + limit < mine.length ? positionToken({ i: start + page.length - 1, id: last.id }) : null,
    counts: { open: mine.length, waitingOnYou: mine.filter((d) => d.attention === 'waiting').length },
  };
}

/** One item the person may see in the web Desk, in the key's organization; the same 404 for every other case. */
export async function phoneDeskItem(ctx: Ctx, key: PhoneKeyRow, itemId: string): Promise<PhoneDeskItem> {
  const facts = await rowsOf(ctx, key.org_id, [itemId]);
  const row = facts.get(itemId);
  const dto = row ? await getDeskDto(ctx.pool, key.user_id, itemId) : undefined;
  if (!row || !dto) throw notFound('desk item not found', 'desk_item_not_found');
  return toPhoneDeskItem(dto, row);
}
