import { z } from 'zod';

/**
 * "E2E change required": a change to an existing E2E spec that a card needs. Builders never change specs, so the planner,
 * the architect or a reviewer records it (`aom e2e-change`), or the runner records it when it leaves a refused builder
 * spec edit out of the branch; the tester makes it in the Test stage and reports each entry.
 */
export const E2E_CHANGE_SOURCES = [
  'planner',
  'architect',
  'pre_reviewer',
  'reviewer',
  'refused_builder_handoff',
] as const;
export type E2eChangeSource = (typeof E2E_CHANGE_SOURCES)[number];
/** The roles that may record an entry with `aom e2e-change`. */
export const E2E_CHANGE_ROLES = ['planner', 'architect', 'pre_reviewer', 'reviewer'] as const;
export const E2E_CHANGE_PATHS_MAX = 10;
export const E2E_CHANGE_TEXT_MAX = 2000;
export const E2E_CHANGE_NOTE_MAX = 500;
export const E2E_CHANGES_PER_CARD_MAX = 20;

export const E2eChangeInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(300)).min(1).max(E2E_CHANGE_PATHS_MAX),
  change: z.string().trim().min(1).max(E2E_CHANGE_TEXT_MAX),
});
export type E2eChangeInput = z.infer<typeof E2eChangeInputSchema>;

/** A runner-recorded entry (a refused builder handoff): the input plus where its description came from. */
export const RoutedE2eChangeSchema = E2eChangeInputSchema.extend({
  note: z.string().max(E2E_CHANGE_NOTE_MAX),
});
export type RoutedE2eChange = z.infer<typeof RoutedE2eChangeSchema>;

/** The `shift.report` envelope's routed entries: one schema for the runner's pre-check and the protocol. */
export const RoutedE2eChangesSchema = z.array(RoutedE2eChangeSchema).max(E2E_CHANGES_PER_CARD_MAX);

export const E2eChangeStatus = z.enum(['open', 'made', 'not_made']);
export type E2eChangeStatus = z.infer<typeof E2eChangeStatus>;

export const E2eChangeEntrySchema = E2eChangeInputSchema.extend({
  id: z.uuid(),
  source: z.enum(E2E_CHANGE_SOURCES),
  /** refused_builder_handoff: where the description came from. */
  note: z.string().max(E2E_CHANGE_NOTE_MAX).optional(),
  agentId: z.uuid().optional(),
  at: z.iso.datetime(),
  status: E2eChangeStatus.default('open'),
  commit: z.string().max(64).optional(),
  why: z.string().max(1000).optional(),
});
export type E2eChangeEntry = z.infer<typeof E2eChangeEntrySchema>;

/** What the tester reports per entry (TestEvidence.e2eChanges). The runner fills entryId and commit. */
export const E2eChangeResultSchema = z.object({
  entryId: z.uuid(),
  made: z.boolean(),
  commit: z.string().max(64).optional(),
  why: z.string().max(1000).optional(),
});
export type E2eChangeResult = z.infer<typeof E2eChangeResultSchema>;

/** What `aom test pass|fail --e2e-change-made <n> / --e2e-change-not-made "<n>: <why>"` sends (1-based entry numbers). */
export const E2eChangeClaimSchema = z.object({
  n: z.number().int().min(1).max(E2E_CHANGES_PER_CARD_MAX),
  made: z.boolean(),
  why: z.string().max(1000).optional(),
});
export type E2eChangeClaim = z.infer<typeof E2eChangeClaimSchema>;

/** Open entries, in recorded order: the tester's numbered tasks (1-based). */
export const openE2eChanges = (entries: readonly E2eChangeEntry[] | undefined): E2eChangeEntry[] =>
  (entries ?? []).filter((e) => e.status === 'open');

/**
 * The entries a brief carries: all of them up to the cap; past it (a card stored before the cap) every open entry (the
 * first MAX, in recorded order) and the newest closed ones to fill, still in recorded order.
 */
export function briefE2eChanges(entries: readonly E2eChangeEntry[]): E2eChangeEntry[] {
  if (entries.length <= E2E_CHANGES_PER_CARD_MAX) return [...entries];
  const open = entries.filter((e) => e.status === 'open').slice(0, E2E_CHANGES_PER_CARD_MAX);
  const room = E2E_CHANGES_PER_CARD_MAX - open.length;
  const closed = room > 0 ? entries.filter((e) => e.status !== 'open').slice(-room) : [];
  const keep = new Set([...open, ...closed]);
  return entries.filter((e) => keep.has(e));
}

/** Parses one `--e2e-change-not-made` value, `"<n>: <why>"`. Null when it has no number or no reason. */
export function parseE2eChangeNotMade(value: string): { n: number; why: string } | null {
  const m = /^\s*(\d+)\s*[:\-–—]\s*([\s\S]+)$/.exec(value);
  if (!m) return null;
  const why = (m[2] ?? '').trim();
  const n = Number(m[1]);
  return why && n >= 1 ? { n, why } : null;
}
