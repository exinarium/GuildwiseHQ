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

/** Every management action the CEO has, by its CLI name. */
export const ACTIONS: Partial<Record<CeoActionName, ActionDef>> = {
  ...RUN1,
  ...ACTIONS2,
  ...ACTIONS3,
  ...ACTIONS4,
  ...ACTIONS5,
  ...ACTIONS6,
  ...ACTIONS7,
  ...ACTIONS8,
  ...ACTIONS10,
  ...ACTIONS11,
  ...ACTIONS12,
  ...ACTIONS13,
  ...ACTIONS14,
  ...ACTIONS15,
  ...ACTIONS9,
};
