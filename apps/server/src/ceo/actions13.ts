import type { CeoActionName } from '@aom/shared';
import { z } from 'zod';
import {
  assertOrder,
  changeCardOrderIn,
  currentPrerequisites,
  lockCard,
  type OrderChange,
} from '../commands/card-order.ts';
import type { Row } from '../db/sql.ts';
import { rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import { cardOf, refuse, truncate } from './actions.ts';
import type { ActionDef, ActionEnv, Prepared } from './types.ts';

/**
 * Ada sets, changes and removes the order between cards ("A waits for B"): `depend-add`, `depend-change` and
 * `depend-remove`. They share the order module with every other writer (commands/card-order.ts), so her orders follow the
 * same rules as the owner's: no card waits for itself, an order joins cards of one project, and a cycle is refused with its
 * path before anything is written. Every change shows in both card threads with Ada as author.
 */

const Ref = z.string().trim().min(1).max(40);
const AddP = z.object({ card: Ref, on: z.union([Ref, z.array(Ref).min(1).max(10)]) });
const ChangeP = z.object({ card: Ref, from: Ref, to: Ref });
const RemoveP = z.object({ card: Ref, on: Ref });

type Op =
  | { op: 'add'; on: string[] }
  | { op: 'change'; from: string; to: string }
  | { op: 'remove'; on: string };

/** The set of prerequisites an operation leads to, or the reason it cannot. */
function nextOf(card: Row, before: string[], o: Op, refs: Map<string, string>): string | string[] {
  const name = (id: string) => refs.get(id) ?? id;
  if (o.op === 'add') {
    const have = o.on.filter((id) => before.includes(id));
    if (have.length) return `${card.ref} already waits for ${have.map(name).join(', ')}`;
    return [...before, ...o.on];
  }
  if (o.op === 'remove') {
    if (!before.includes(o.on)) return `${card.ref} does not wait for ${name(o.on)}`;
    return before.filter((id) => id !== o.on);
  }
  if (!before.includes(o.from)) return `${card.ref} does not wait for ${name(o.from)}`;
  if (before.includes(o.to)) return `${card.ref} already waits for ${name(o.to)}`;
  return [...before.filter((id) => id !== o.from), o.to];
}

/** Looks the refs up in the project of the waiting card; the unknown ones are named. */
async function projectCards(
  env: ActionEnv,
  card: Row,
  refs: string[],
): Promise<{ byRef: Map<string, Row>; unknown: string[] }> {
  const wanted = [...new Set(refs.map((r) => r.toUpperCase()))];
  const found = await rows(
    env.ctx.pool,
    'SELECT * FROM cards WHERE project_id=$1 AND ref = ANY($2::text[])',
    [card.project_id, wanted],
  );
  const byRef = new Map(found.map((c) => [c.ref as string, c]));
  return { byRef, unknown: wanted.filter((r) => !byRef.has(r)) };
}

function orderAction<P extends { card: string }>(
  schema: z.ZodType<P>,
  refsOf: (p: P) => string[],
  opOf: (p: P, cards: Map<string, Row>) => Op,
  describe: (p: P, label: string) => string,
): ActionDef<P> {
  return {
    cls: 'card.order',
    undoable: true,
    schema,
    describe: (p, pr) => describe(p, pr.subjectLabel),
    async prepare(env, p): Promise<Prepared> {
      const card = await cardOf(env.ctx.pool, env, p.card);
      if (!card) return refuse(`card ${p.card} not found`);
      const base = {
        subjectKind: 'card',
        subjectId: card.id as string,
        subjectLabel: `${card.ref} ${truncate(card.title, 80)}`,
      };
      const { byRef, unknown } = await projectCards(env, card, refsOf(p));
      if (unknown.length)
        return {
          ...base,
          refuse: `${unknown.join(', ')} is not a card of this project: an order joins cards of one project`,
        };
      const op = opOf(p, byRef);
      const before = await currentPrerequisites(env.ctx.pool, card.id);
      const refs = new Map([...byRef.values()].map((c) => [c.id as string, c.ref as string]));
      for (const id of before) if (!refs.has(id)) refs.set(id, id);
      const next = nextOf(card, before, op, refs);
      if (typeof next === 'string') return { ...base, refuse: next };
      try {
        await assertOrder(env.ctx.pool, {
          projectId: card.project_id,
          card: { id: card.id, ref: card.ref, status: card.status },
          next,
        });
      } catch (e) {
        if (e instanceof HttpError && e.code === 'invalid_dependency') return { ...base, refuse: e.message };
        throw e;
      }
      return { ...base, data: { card, op } };
    },
    async execute(env, _p, pr) {
      const op = pr.data?.op as Op;
      const card = pr.data?.card as Row;
      const { change, before, after, fresh } = await withAppendTx(env.ctx.pool, async (tx) => {
        const fresh = await lockCard(tx, card.id);
        const before = await currentPrerequisites(tx, card.id);
        const refs = new Map<string, string>();
        const next = nextOf(fresh, before, op, refs);
        if (typeof next === 'string')
          throw new HttpError(409, 'order_changed', `${next} (it changed just now)`);
        const change = await changeCardOrderIn(env.ctx, tx, {
          card: fresh,
          next,
          author: { kind: 'agent', agentId: env.agentId, name: env.agentName },
          ...(fresh.claim_id
            ? { note: `${fresh.ref} is being worked on: the order applies from its next claim.` }
            : {}),
        });
        return { change, before, after: next, fresh };
      });
      // A removed order may have made the card workable.
      if (change.removed.length) env.ctx.services.dispatcher.trigger();
      return {
        message: orderMessage(fresh, change),
        result: {
          cardId: fresh.id,
          before: before.length,
          after: after.length,
          added: change.added.map((c) => c.ref),
          removed: change.removed.map((c) => c.ref),
        },
        inverse: {
          kind: 'inverse',
          action: 'depend-restore',
          params: { card: fresh.id, dependencies: before },
          preconditions: { dependencies: after },
          label: `Put the order of ${fresh.ref} back`,
        },
      };
    },
  };
}

function orderMessage(card: Row, change: OrderChange): string {
  const names = (cs: Row[]) => cs.map((c) => c.ref).join(', ');
  const parts: string[] = [];
  if (change.added.length && change.removed.length)
    parts.push(`${card.ref} now waits for ${names(change.added)} instead of ${names(change.removed)}.`);
  else if (change.added.length)
    parts.push(
      `${card.ref} now waits for ${names(change.added)}; it starts once ${change.added.length === 1 ? 'that card has' : 'they have'} landed.`,
    );
  else if (change.removed.length) parts.push(`${card.ref} no longer waits for ${names(change.removed)}.`);
  else parts.push(`${card.ref} already had that order.`);
  if (card.claim_id) parts.push('It is being worked on: the order applies from its next claim.');
  return parts.join(' ');
}

const refList = (on: string | string[]): string[] => (Array.isArray(on) ? on : [on]);
const upper = (r: string) => r.toUpperCase();

const dependAdd = orderAction(
  AddP,
  (p) => refList(p.on),
  (p, cards) => ({ op: 'add', on: refList(p.on).map((r) => (cards.get(upper(r)) as Row).id) }),
  (p, label) => `${label} waits for ${refList(p.on).map(upper).join(', ')}`,
);

const dependChange = orderAction(
  ChangeP,
  (p) => [p.from, p.to],
  (p, cards) => ({
    op: 'change',
    from: (cards.get(upper(p.from)) as Row).id,
    to: (cards.get(upper(p.to)) as Row).id,
  }),
  (p, label) => `${label} waits for ${upper(p.to)} instead of ${upper(p.from)}`,
);

const dependRemove = orderAction(
  RemoveP,
  (p) => [p.on],
  (p, cards) => ({ op: 'remove', on: (cards.get(upper(p.on)) as Row).id }),
  (p, label) => `${label} no longer waits for ${upper(p.on)}`,
);

export const ACTIONS13: Partial<Record<CeoActionName, ActionDef>> = {
  'depend-add': dependAdd,
  'depend-change': dependChange,
  'depend-remove': dependRemove,
};
