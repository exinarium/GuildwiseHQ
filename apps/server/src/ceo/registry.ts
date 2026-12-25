import type { CeoActionName } from '@aom/shared';
import { ACTIONS as RUN1 } from './actions.ts';
import { ACTIONS2 } from './actions2.ts';
import { ACTIONS3 } from './actions3.ts';
import { ACTIONS4 } from './actions4.ts';
import { ACTIONS5 } from './actions5.ts';
import { ACTIONS6 } from './actions6.ts';
import { ACTIONS7 } from './actions7.ts';
import { ACTIONS8 } from './actions8.ts';
import { ACTIONS9 } from './actions9.ts';
import { ACTIONS10 } from './actions10.ts';
import { ACTIONS11 } from './actions11.ts';
import { ACTIONS12 } from './actions12.ts';
import { ACTIONS13 } from './actions13.ts';
import { ACTIONS14 } from './actions14.ts';
import { ACTIONS15 } from './actions15.ts';
import type { ActionDef } from './types.ts';

type ActionList = Partial<Record<CeoActionName, ActionDef>>;

/**
 * Joins the action lists in order (a later list wins). A list that is not loaded yet (an import cycle through the
 * registry) is an error that names its module, never a shorter registry.
 */
export function joinActionLists(lists: Record<string, ActionList | undefined>): ActionList {
  const out: ActionList = {};
  for (const [module, list] of Object.entries(lists)) {
    if (!list)
      throw new Error(`CEO action registry: the action list of ${module} is not loaded yet (import cycle)`);
    Object.assign(out, list);
  }
  return out;
}

/** Every management action the CEO has, by its CLI name. */
export const ACTIONS: ActionList = joinActionLists({
  'actions.ts': RUN1,
  'actions2.ts': ACTIONS2,
  'actions3.ts': ACTIONS3,
  'actions4.ts': ACTIONS4,
  'actions5.ts': ACTIONS5,
  'actions6.ts': ACTIONS6,
  'actions7.ts': ACTIONS7,
  'actions8.ts': ACTIONS8,
  'actions10.ts': ACTIONS10,
  'actions11.ts': ACTIONS11,
  'actions12.ts': ACTIONS12,
  'actions13.ts': ACTIONS13,
  'actions14.ts': ACTIONS14,
  'actions15.ts': ACTIONS15,
  'actions9.ts': ACTIONS9,
});
