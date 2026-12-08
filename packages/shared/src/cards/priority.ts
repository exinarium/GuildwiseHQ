import { z } from 'zod';
import { DEFAULT_CARD_PRIORITY } from './types.ts';

/**
 * The board's priority scale. The API stays numeric (1 = most urgent … 9); these levels are what the board shows and the
 * labels an intake may name. `aliases` are other words for a level ("Medium" is the board's Normal).
 */
export const CARD_PRIORITY_LEVELS = [
  { key: 'urgent', label: 'Urgent', value: 1, aliases: ['critical', 'highest'] },
  { key: 'high', label: 'High', value: 3, aliases: [] },
  { key: 'normal', label: 'Normal', value: 5, aliases: ['medium'] },
  { key: 'low', label: 'Low', value: 8, aliases: ['lowest'] },
] as const;

export const PriorityScaleSchema = z.object({
  levels: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        value: z.number().int().min(1).max(9),
        aliases: z.array(z.string()).optional(),
      }),
    )
    .min(1),
  /** The priority of a card nobody prioritised. */
  default: z.number().int().min(1).max(9),
});
export type PriorityScale = z.infer<typeof PriorityScaleSchema>;

/** The board's scale: the levels the web shows and the default. The one source of these numbers. */
export const BOARD_PRIORITY_SCALE: PriorityScale = {
  levels: CARD_PRIORITY_LEVELS.map((l) => ({ ...l, aliases: [...l.aliases] })),
  default: DEFAULT_CARD_PRIORITY,
};

/** A drafted priority: a number 1-9 (as before) or a label of the board's scale ("Medium", "High"). */
export const PriorityInput = z.union([z.number().int().min(1).max(9), z.string().trim().min(1).max(40)]);
export type PriorityInput = z.infer<typeof PriorityInput>;

export type PriorityResolution = { ok: true; value: number } | { ok: false; error: string };

/**
 * Resolves a label or a number to the scale's number. In order: a number (or a numeric string) 1-9 as written; an exact
 * key or label (any case); then an alias. Anything else is an error that lists the scale.
 */
export function resolvePriority(input: number | string, scale: PriorityScale): PriorityResolution {
  if (typeof input === 'number') {
    return Number.isInteger(input) && input >= 1 && input <= 9
      ? { ok: true, value: input }
      : { ok: false, error: `${input} is not a priority from 1 to 9 (${describePriorityScale(scale)})` };
  }
  const word = input.trim();
  if (/^\d+$/.test(word)) return resolvePriority(Number(word), scale);
  const lower = word.toLowerCase();
  const exact = scale.levels.find((l) => l.key.toLowerCase() === lower || l.label.toLowerCase() === lower);
  if (exact) return { ok: true, value: exact.value };
  const alias = scale.levels.find((l) => (l.aliases ?? []).some((a) => a.toLowerCase() === lower));
  if (alias) return { ok: true, value: alias.value };
  return {
    ok: false,
    error: `'${word}' is not on the board's priority scale (${describePriorityScale(scale)})`,
  };
}

/** The level a number stands for exactly, if any. */
function levelOf(scale: PriorityScale, value: number): PriorityScale['levels'][number] | undefined {
  return scale.levels.find((l) => l.value === value);
}

/** "Urgent = 1, High = 3, Normal (also: medium) = 5, Low = 8; default Normal = 5", for prompts and errors. */
export function describePriorityScale(scale: PriorityScale): string {
  const levels = scale.levels
    .map((l) => `${l.label}${l.aliases?.length ? ` (also: ${l.aliases.join(', ')})` : ''} = ${l.value}`)
    .join(', ');
  const def = levelOf(scale, scale.default);
  return `${levels}; default ${def ? `${def.label} = ${scale.default}` : scale.default}`;
}

/** A stored number as the scale names it: "Normal (5)", or the bare number when no level has it. */
export function priorityName(scale: PriorityScale, value: number): string {
  const l = levelOf(scale, value);
  return l ? `${l.label} (${value})` : String(value);
}
