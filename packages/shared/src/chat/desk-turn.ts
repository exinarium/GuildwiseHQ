import { z } from 'zod';

/** One read-back line of Ada's reply: what she did (or did not do) for one Desk item in this turn. */
export const DeskTurnLineSchema = z.object({
  itemId: z.string().nullable(),
  ref: z.string().nullable(),
  outcome: z.enum(['decided', 'needs_passkey', 'desk_only', 'unclear', 'refused', 'asked', 'left_waiting']),
  line: z.string(),
  link: z.string().nullable(),
});
export type DeskTurnLine = z.infer<typeof DeskTurnLineSchema>;

/** The one question Ada asked about unclear answers, with its concrete options. */
export const DeskTurnAskSchema = z.object({
  itemIds: z.array(z.string()),
  question: z.string(),
  options: z.array(z.string()),
});
export type DeskTurnAsk = z.infer<typeof DeskTurnAskSchema>;

/** `data.desk` on Ada's reply: the read-back lines and the question of the turn. */
export const DeskTurnDataSchema = z.object({
  lines: z.array(DeskTurnLineSchema),
  ask: z.array(DeskTurnAskSchema),
});
export type DeskTurnData = z.infer<typeof DeskTurnDataSchema>;

/** The desk block of a message's data, or null when it has none (or it does not parse). */
export function parseDeskTurn(data: unknown): DeskTurnData | null {
  const raw = (data as { desk?: unknown } | null | undefined)?.desk;
  if (!raw) return null;
  const parsed = DeskTurnDataSchema.safeParse(raw);
  if (!parsed.success || (!parsed.data.lines.length && !parsed.data.ask.length)) return null;
  return parsed.data;
}
