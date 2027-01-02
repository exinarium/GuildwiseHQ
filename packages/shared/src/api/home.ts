import { z } from 'zod';
import { AvatarStyleSchema } from '../avatars/index.ts';
import { ShiftKind } from '../events/shift.ts';
import { IsoTime } from './common.ts';

/** `GET /api/home`: what Home shows besides the Desk count and the project list. Read only, organization-scoped. */
export const HomeSummarySchema = z.object({
  /** Start of this week (Monday 00:00) in the organization's time zone, used for "this week". */
  weekStartsAt: IsoTime,
  timezone: z.string(),
  agents: z.object({
    /** The organization's active agents the viewer may see, with a shift that has not ended. */
    working: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    /** First three working agents by shift start (the sub-line adds "…" when working > 3). */
    workingNames: z.array(z.string()).max(3),
  }),
  aiPlan: z.object({
    /** A run used the plan today: a run ended today or a shift is running now. */
    usedToday: z.boolean(),
    /** Share of the plan used today, 0..1. Null until a runner reports it; never derived from tokens or money. */
    share: z.number().min(0).max(1).nullable(),
    /** Display name: Claude, ChatGPT, Gemini, API key; null when the organization has no agent yet. */
    provider: z.string().nullable(),
    /** Earliest reset reported by a computer whose runtime for this provider is at its usage limit; else null. */
    resetsAt: IsoTime.nullable(),
  }),
  computers: z.object({
    total: z.number().int().nonnegative(),
    online: z.number().int().nonnegative(),
    /** Name of the only computer when total === 1. */
    onlyName: z.string().nullable(),
    /** Offline computers that connected before, first three by name. */
    offlineNames: z.array(z.string()).max(3),
    /** Linked computers that never connected yet (first install still running); not counted as offline. */
    settingUp: z.number().int().nonnegative().optional(),
    /** Computers being set up, first three by name. */
    settingUpNames: z.array(z.string()).max(3).optional(),
  }),
  cardsDone: z.object({
    thisWeek: z.number().int().nonnegative(),
    lastWeek: z.number().int().nonnegative(),
    /** Stage of the oldest open card when no card was ever done; null otherwise or when there is no card. */
    firstOpenStage: z.string().nullable(),
  }),
  live: z
    .array(
      z.object({
        shiftId: z.uuid(),
        agentId: z.uuid(),
        agentName: z.string(),
        avatarSeed: z.string().optional(),
        avatarStyle: AvatarStyleSchema.optional(),
        kind: ShiftKind,
        /** Null for a shift without a card, or a card in a project the viewer is not a member of. */
        card: z
          .object({ id: z.uuid(), ref: z.string(), title: z.string(), projectKey: z.string() })
          .nullable(),
        stage: z.string().nullable(),
        startedAt: IsoTime,
      }),
    )
    .max(10),
  projects: z.array(
    z.object({
      projectId: z.uuid(),
      /** The open phase with the lowest number; null when the project has no open phase. */
      phase: z.object({ number: z.number().int(), name: z.string() }).nullable(),
      /** Over the open phase's members when there is one, else over the project's cards (no cancelled, no regression). */
      cardsDone: z.number().int().nonnegative(),
      cardsTotal: z.number().int().nonnegative(),
      /** No card of the project is done yet. */
      noneDone: z.boolean(),
    }),
  ),
});
export type HomeSummary = z.infer<typeof HomeSummarySchema>;
export type HomeLiveShift = HomeSummary['live'][number];
export type HomeProjectProgress = HomeSummary['projects'][number];

/** Runtime id to the provider name on Home (the words of the AI sign-in screens). Any other runtime: `API key`. */
export const HOME_PROVIDER_NAME: Record<string, string> = {
  'claude-code': 'Claude',
  codex: 'ChatGPT',
  gemini: 'Gemini',
};
export const HOME_PROVIDER_ORDER = ['claude-code', 'codex', 'gemini'] as const;
export const homeProviderName = (runtime: string): string => HOME_PROVIDER_NAME[runtime] ?? 'API key';

/**
 * The runtime Home names: the one with the most runs; a tie goes to claude-code, codex, gemini in that order, then
 * alphabetical. Null with no runs.
 */
export function pickHomeRuntime(runs: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const r of runs) counts.set(r, (counts.get(r) ?? 0) + 1);
  const rank = (r: string) => {
    const i = (HOME_PROVIDER_ORDER as readonly string[]).indexOf(r);
    return i === -1 ? HOME_PROVIDER_ORDER.length : i;
  };
  const sorted = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]),
  );
  return sorted[0]?.[0] ?? null;
}
