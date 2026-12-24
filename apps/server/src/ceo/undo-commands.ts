// The commands the undo paths run, apart from `commands.ts` so that file stays free of these imports.
import type { AuthSession } from '../auth/sessions.ts';
import { changeCardOrderIn, lockCard } from '../commands/card-order.ts';
import { dismissDeskItem } from '../commands/desk.ts';
import type { Ctx } from '../context.ts';
import { withAppendTx } from '../db/tx.ts';

export { cancelCard, patchCard, reopenCard } from '../commands/cards.ts';

export const dismissInto = (ctx: Ctx, user: AuthSession['user'], itemId: string): Promise<void> =>
  dismissDeskItem(ctx, user, itemId, 'withdrawn by the owner (undo)');

/** Puts the order of a card back to a set of prerequisites (the undo of depend-add, depend-change and depend-remove). */
export const restoreCardOrder = (
  ctx: Ctx,
  user: AuthSession['user'],
  cardId: string,
  dependencies: string[],
): Promise<void> =>
  withAppendTx(ctx.pool, async (tx) => {
    await changeCardOrderIn(ctx, tx, {
      card: await lockCard(tx, cardId),
      next: dependencies,
      author: { kind: 'user', userId: user.id, name: user.displayName },
      note: 'The owner undid the change.',
    });
  });
