import { CARD_PRIORITY_LEVELS } from '@aom/shared';

/** Card priority as the manager sees it. The API stays numeric (1 = most urgent … 9); the board's levels map to it. */
export const PRIORITY_LEVELS = CARD_PRIORITY_LEVELS;

export type PriorityKey = (typeof PRIORITY_LEVELS)[number]['key'];

export { DEFAULT_CARD_PRIORITY as DEFAULT_PRIORITY } from '@aom/shared';

/** The level nearest to a stored value (ties go to the more urgent level). */
export function priorityLevel(n: number): (typeof PRIORITY_LEVELS)[number] {
  let best: (typeof PRIORITY_LEVELS)[number] = PRIORITY_LEVELS[2];
  let bestD = Number.POSITIVE_INFINITY;
  for (const l of PRIORITY_LEVELS) {
    const d = Math.abs(l.value - n);
    if (d < bestD) {
      best = l;
      bestD = d;
    }
  }
  return best;
}

export const priorityLabel = (n: number): string => priorityLevel(n).label;
