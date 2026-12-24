// The commands the undo paths run, apart from `commands.ts` so that file stays free of these imports.

import type { DependencyKind } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { changeCardOrderIn, changeOrderKindIn, currentOrders, lockCard } from '../commands/card-order.ts';
import { dismissDeskItem } from '../commands/desk.ts';
import type { Ctx } from '../context.ts';
import { withAppendTx } from '../db/tx.ts';

export { cancelCard, patchCard, reopenCard } from '../commands/cards.ts';

export const dismissInto = (ctx: Ctx, user: AuthSession['user'], itemId: string): Promise<void> =>
  dismissDeskItem(ctx, user, itemId, 'withdrawn by the owner (undo)');

/**
 * Puts the order of a card back to a set of prerequisites (the undo of depend-add, depend-change and depend-remove), with
 * their kinds when the undo recorded them: a re-added order comes back with its kind, and an order that stayed gets its
 * kind back. An undo recorded without kinds restores the set only (re-added orders as 'code').
 */
export const restoreCardOrder = (
  ctx: Ctx,
  user: AuthSession['user'],
  cardId: string,
  dependencies: string[],
  kinds?: Record<string, DependencyKind>,
): Promise<void> =>
  withAppendTx(ctx.pool, async (tx) => {
    const author = { kind: 'user', userId: user.id, name: user.displayName } as const;
    const card = await lockCard(tx, cardId);
    await changeCardOrderIn(ctx, tx, {
      card,
      next: dependencies,
      author,
      note: 'The owner undid the change.',
      ...(kinds ? { kinds } : {}),
    });
    if (!kinds) return;
    const now = await currentOrders(tx, cardId);
    for (const [depId, kind] of Object.entries(kinds)) {
      const current = now.get(depId);
      if (current === undefined || current === kind) continue;
      const dep = await lockCard(tx, depId);
      await changeOrderKindIn(ctx, tx, { card, dep, kind, author });
    }
  });
