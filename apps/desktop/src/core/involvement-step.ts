import { INVOLVEMENT_WORDS, InvolvementLevel, type InvolvementLevel as Level } from '@aom/shared';
import { z } from 'zod';
import type { SetupView } from './setup-steps.ts';

/**
 * "How involved do you want to be?" in the app (GW2-07 1.1, 8.1): an app-only line after the safety choice. It is not a
 * step of the shared `SETUP_STEPS`, so the six drawn lines, the doctor grouping and "Six checks passed." stay as they
 * are. The runner reports it from the server's offers (`GET involvement`) and relays the first answer to the server.
 */
export const AppInvolvementSchema = z.object({
  state: z.enum(['none', 'ask', 'saving', 'set']),
  orgId: z.string().max(64).optional(),
  orgName: z.string().max(200).optional(),
  level: InvolvementLevel.optional(),
});
export type AppInvolvement = z.infer<typeof AppInvolvementSchema>;

/** Undrawn words of the involvement line (the drawn ones are INVOLVEMENT_WORDS). */
export const involvementWords = {
  // undrawn
  saving: 'Saving your choice.',
  // undrawn
  failedTitle: 'Your choice was not saved.',
  // undrawn
  tryAgain: 'Try again',
} as const;

/** What the line shows: nothing (an older runner or nothing to ask), a choice to make, saving, failed, set, or hidden. */
export type InvolvementStepView =
  | { state: 'unknown' }
  | { state: 'choose'; orgId: string; orgName: string; level: Level }
  | { state: 'saving'; orgId: string; orgName: string; level: Level }
  | { state: 'failed'; orgId: string; orgName: string; level: Level; detail: string }
  | { state: 'set'; orgId: string; orgName: string; level: Level }
  | { state: 'dismissed'; orgId: string };

export const INVOLVEMENT_UNKNOWN: InvolvementStepView = { state: 'unknown' };

/** The view of what the runner reports. A "Not now" for this window hides the question, never the stored level. */
export function involvementViewOf(
  s: AppInvolvement | null,
  dismissedOrg: string | null = null,
): InvolvementStepView {
  if (!s || s.state === 'none' || !s.orgId || !s.level) return INVOLVEMENT_UNKNOWN;
  const base = { orgId: s.orgId, orgName: s.orgName ?? '', level: s.level };
  if (s.state === 'set') return { state: 'set', ...base };
  if (s.state === 'saving') return { state: 'saving', ...base };
  if (dismissedOrg === s.orgId) return { state: 'dismissed', orgId: s.orgId };
  return { state: 'choose', ...base };
}

/** The one line shown once a level is stored. */
export const involvementSetLine = (v: { level: Level; orgName: string }): string =>
  INVOLVEMENT_WORDS.setLine(v.level, v.orgName);

/**
 * The involvement line does not gate the passkey line or the other steps; it only keeps the app from showing the
 * connected screen while the question is open.
 */
export function withInvolvement(view: SetupView, v: InvolvementStepView): SetupView {
  if (v.state === 'choose' || v.state === 'saving' || v.state === 'failed')
    return { ...view, connected: false };
  return view;
}

/** Why a choice was not saved, in words (the runner's reason codes). */
export function involvementFailure(reason: string | undefined, detail?: string): string {
  if (reason === 'closed') return 'This question was already answered. Change it in Settings > Ada.';
  if (reason === 'release_production_owner_only') return 'Release to production stays with you.';
  return detail ?? '';
}
