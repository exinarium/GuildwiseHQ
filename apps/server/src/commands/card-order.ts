import { DEPENDENCY_KIND_LABEL, type DependencyKind, dependencyKindOf, streamId } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { badRequest } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { agentActor, cardMessage, projectScope, userActor } from './common.ts';

/**
 * The order between cards ("A waits for B"): the one set of rules every writer shares (the owner's PATCH and create, the
 * BA's intake, an agent's `aom block --on dependency`, and the CEO's depend-* actions and batch filing), and the one
 * function that writes a change. The storage is `card_dependencies`; the event is `CardUpdated{dependencies}`.
 */

export type OrderAuthor =
  | { kind: 'agent'; agentId: string; name: string }
  | { kind: 'user'; userId: string; name: string };

/**
 * A path that closes a cycle, for example `['A', 'B', 'C', 'A']`: `start` waits (directly or through others) for itself.
 * Pure: `edges` maps a card to the cards it waits for. Null when there is none.
 */
export function findOrderCycle(
  edges: ReadonlyMap<string, readonly string[]>,
  start: string,
): string[] | null {
  const seen = new Set<string>();
  const walk = (at: string, path: string[]): string[] | null => {
    for (const next of edges.get(at) ?? []) {
      if (next === start) return [...path, start];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(start, [start]);
}

/** Every order among the cards of a project (card -> the cards it waits for), for the cycle check. */
export async function projectOrderEdges(db: Queryable, projectId: string): Promise<Map<string, string[]>> {
  const r = await rows<{ card_id: string; depends_on_card_id: string }>(
    db,
    `SELECT d.card_id, d.depends_on_card_id FROM card_dependencies d JOIN cards c ON c.id = d.card_id
      WHERE c.project_id=$1`,
    [projectId],
  );
  const out = new Map<string, string[]>();
  for (const e of r) out.set(e.card_id, [...(out.get(e.card_id) ?? []), e.depends_on_card_id]);
  return out;
}

export interface OrderCheck {
  projectId: string;
  /** The waiting card. Absent for a card that is not created yet (no cycle is possible through it). */
  card?: { id: string; ref: string; status?: string };
  /** The cards it waits for from now on: replaces its current set. */
  next: string[];
  /** Orders of other cards that apply too (a batch that is created together). */
  extraEdges?: ReadonlyMap<string, readonly string[]>;
}

async function refsOf(db: Queryable, ids: string[]): Promise<Map<string, string>> {
  const r = await rows<{ id: string; ref: string }>(
    db,
    'SELECT id, ref FROM cards WHERE id = ANY($1::uuid[])',
    [ids],
  );
  return new Map(r.map((c) => [c.id, c.ref]));
}

/**
 * Throws `badRequest('invalid_dependency', <reason>)` when the order is not allowed: a card that waits for itself, a card
 * of another project or an unknown one, a closed waiting card, or a cycle. Nothing is written: call it before appending.
 */
export async function assertOrder(db: Queryable, check: OrderCheck): Promise<void> {
  const next = [...new Set(check.next)];
  if (next.length === 0) return;
  const card = check.card;
  if (card && next.includes(card.id))
    throw badRequest('invalid_dependency', `${card.ref} cannot wait for itself`);
  const found = await rows<{ id: string }>(
    db,
    'SELECT id FROM cards WHERE project_id=$1 AND id = ANY($2::uuid[])',
    [check.projectId, next],
  );
  if (found.length !== next.length)
    throw badRequest(
      'invalid_dependency',
      'dependencies must be cards of the same project: an order joins cards of one project',
    );
  if (card?.status === 'done' || card?.status === 'cancelled')
    throw badRequest('invalid_dependency', `${card.ref} is ${card.status}: orders are set on open cards`);
  if (!card) return;
  const edges = await projectOrderEdges(db, check.projectId);
  for (const [k, v] of check.extraEdges ?? []) edges.set(k, [...v]);
  edges.set(card.id, next);
  const cycle = findOrderCycle(edges, card.id);
  if (!cycle) return;
  const refs = await refsOf(db, cycle);
  const path = cycle.map((id) => refs.get(id) ?? id);
  const via = refs.get(cycle[1] as string) ?? (cycle[1] as string);
  throw badRequest(
    'invalid_dependency',
    `${card.ref} cannot wait for ${via}: ${via} already waits for ${card.ref} (${path.slice(1).join(' -> ')}), so neither could ever start (a dependency cycle). Nothing was changed.`,
    { reason: 'cycle', cycle: path },
  );
}

export interface OrderChange {
  added: Row[];
  removed: Row[];
}

const noteOn = (author: OrderAuthor, text: string) => `${author.name} set the order: ${text}`;

/**
 * The thread notes of one change of a card's prerequisites (from `before` to `next`): one on the waiting card and one on
 * every prerequisite that was added or removed, with `author` as their author. Nothing is written.
 */
export async function orderNotes(
  tx: Queryable,
  card: Row,
  before: string[],
  next: string[],
  author: OrderAuthor,
  extra?: string,
  kinds?: Record<string, DependencyKind>,
): Promise<{ added: Row[]; removed: Row[]; notes: AppendInput[] }> {
  const addedIds = next.filter((id) => !before.includes(id));
  const removedIds = before.filter((id) => !next.includes(id));
  if (addedIds.length === 0 && removedIds.length === 0) return { added: [], removed: [], notes: [] };
  const load = (ids: string[]) =>
    rows(tx, 'SELECT * FROM cards WHERE id = ANY($1::uuid[]) ORDER BY number', [ids]);
  const added = addedIds.length ? await load(addedIds) : [];
  const removed = removedIds.length ? await load(removedIds) : [];
  const msgAuthor =
    author.kind === 'agent'
      ? ({ kind: 'agent', agentId: author.agentId } as const)
      : ({ kind: 'user', userId: author.userId } as const);
  const via = author.kind === 'agent' ? { viaCeo: true } : {};
  const swap = added.length === 1 && removed.length === 1;
  const lines: string[] = [];
  if (swap)
    lines.push(
      `${card.ref} now waits for ${(added[0] as Row).ref} (${(added[0] as Row).title}) instead of ${(removed[0] as Row).ref}.`,
    );
  else {
    for (const d of added)
      lines.push(
        kinds?.[d.id] === 'order'
          ? `${card.ref} lands after ${d.ref} (${d.title}): only the order, it is built now and merges after it.`
          : `${card.ref} waits for ${d.ref} (${d.title}) until it has landed.`,
      );
    for (const d of removed) lines.push(`${card.ref} no longer waits for ${d.ref}.`);
  }
  if (extra) lines.push(extra);
  const notes: AppendInput[] = [
    cardMessage(card, msgAuthor, 'comment', noteOn(author, lines.join(' ')), {
      order: {
        waiting: card.ref,
        on: added.map((d) => d.ref),
        off: removed.map((d) => d.ref),
      },
      ...via,
    }),
  ];
  for (const d of added)
    notes.push(
      cardMessage(
        d,
        msgAuthor,
        'comment',
        noteOn(author, `${card.ref} (${card.title}) waits for this card.`),
        { order: { waiting: card.ref, on: d.ref, op: 'add', kind: dependencyKindOf(kinds?.[d.id]) }, ...via },
      ),
    );
  for (const d of removed)
    notes.push(
      cardMessage(
        d,
        msgAuthor,
        'comment',
        noteOn(author, `${card.ref} (${card.title}) no longer waits for this card.`),
        { order: { waiting: card.ref, on: d.ref, op: 'remove' }, ...via },
      ),
    );
  return { added, removed, notes };
}

/** Who a card edit is by: the agent that acts, else the signed-in user. */
export async function orderAuthor(
  db: Queryable,
  user: { id: string; displayName: string },
  actor?: AppendInput['actor'],
): Promise<OrderAuthor> {
  if (actor?.kind === 'agent' && actor.id) {
    const a = await one(db, 'SELECT name FROM agents WHERE id=$1', [actor.id]);
    return { kind: 'agent', agentId: actor.id, name: (a?.name as string | undefined) ?? 'An agent' };
  }
  return { kind: 'user', userId: user.id, name: user.displayName };
}

/** The orders of a card now, with their kinds. */
export async function currentOrders(db: Queryable, cardId: string): Promise<Map<string, DependencyKind>> {
  const r = await rows<{ depends_on_card_id: string; kind: string }>(
    db,
    'SELECT depends_on_card_id, kind FROM card_dependencies WHERE card_id=$1',
    [cardId],
  );
  return new Map(r.map((d) => [d.depends_on_card_id, dependencyKindOf(d.kind)]));
}

/** The ids a card waits for now. */
export async function currentPrerequisites(db: Queryable, cardId: string): Promise<string[]> {
  return (
    await rows<{ depends_on_card_id: string }>(
      db,
      'SELECT depends_on_card_id FROM card_dependencies WHERE card_id=$1',
      [cardId],
    )
  ).map((r) => r.depends_on_card_id);
}

/**
 * Writes one change of a card's prerequisites: one `CardUpdated{dependencies: next}` on the waiting card and the thread
 * notes (`orderNotes`). The rules run first (`assertOrder`), so a refused change appends nothing. Returns what was added
 * and removed (nothing, and nothing appended, when the set does not change).
 */
export async function changeCardOrderIn(
  ctx: Ctx,
  tx: Tx,
  input: {
    card: Row;
    next: string[];
    author: OrderAuthor;
    note?: string;
    /** The kind of added orders (absent: 'code'); orders that stay keep theirs. */
    kinds?: Record<string, DependencyKind>;
  },
): Promise<OrderChange> {
  const { card, author } = input;
  const next = [...new Set(input.next)];
  const before = await currentPrerequisites(tx, card.id);
  const { added, removed, notes } = await orderNotes(tx, card, before, next, author, input.note, input.kinds);
  const kinds = Object.fromEntries(
    Object.entries(input.kinds ?? {}).filter(([id]) => next.includes(id) && !before.includes(id)),
  );
  if (notes.length === 0) return { added, removed };
  await assertOrder(tx, {
    projectId: card.project_id,
    card: { id: card.id, ref: card.ref, status: card.status },
    next,
  });
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardUpdated',
          payload: {
            cardId: card.id,
            changes: { dependencies: next, ...(Object.keys(kinds).length ? { dependencyKinds: kinds } : {}) },
          },
        },
        actor: author.kind === 'agent' ? agentActor(author.agentId) : userActor(author.userId),
        scope: projectScope(card.org_id, card.project_id),
      },
      ...notes,
    ],
    { tx },
  );
  return { added, removed };
}

/**
 * Changes the kind of one existing order (the set of prerequisites stays): one `CardUpdated{dependencyKinds}` and a note
 * on both cards. Returns false and appends nothing when the order does not exist or already has that kind. The rules of
 * `assertOrder` need not run: the set, and so the cycles, do not change.
 */
export async function changeOrderKindIn(
  ctx: Ctx,
  tx: Tx,
  input: { card: Row; dep: Row; kind: DependencyKind; author: OrderAuthor },
): Promise<boolean> {
  const { card, dep, kind, author } = input;
  const current = (await currentOrders(tx, card.id)).get(dep.id);
  if (current === undefined || current === kind) return false;
  const msgAuthor =
    author.kind === 'agent'
      ? ({ kind: 'agent', agentId: author.agentId } as const)
      : ({ kind: 'user', userId: author.userId } as const);
  const via = author.kind === 'agent' ? { viaCeo: true } : {};
  const label = DEPENDENCY_KIND_LABEL[kind];
  const meta = { order: { waiting: card.ref, on: dep.ref, op: 'kind', kind }, ...via };
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardUpdated',
          payload: { cardId: card.id, changes: { dependencyKinds: { [dep.id]: kind } } },
        },
        actor: author.kind === 'agent' ? agentActor(author.agentId) : userActor(author.userId),
        scope: projectScope(card.org_id, card.project_id),
      },
      cardMessage(
        card,
        msgAuthor,
        'comment',
        noteOn(author, `${card.ref} on ${dep.ref} is now '${label}'.`),
        meta,
      ),
      cardMessage(
        dep,
        msgAuthor,
        'comment',
        noteOn(author, `${card.ref} on this card is now '${label}'.`),
        meta,
      ),
    ],
    { tx },
  );
  return true;
}

/** The card row, locked for the change (the order is checked against what is true now). */
export async function lockCard(tx: Tx, cardId: string): Promise<Row> {
  return (await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [cardId])) as Row;
}
