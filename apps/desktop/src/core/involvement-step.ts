import {
  DEFAULT_CEO_NAME,
  devopsOfferApplies,
  INVOLVEMENT_WORDS,
  type InvolvementKind,
  InvolvementLevel,
  type InvolvementLevel as Level,
  type SwitchValue,
  withCeoName,
} from '@aom/shared';
import { z } from 'zod';
import { RowSchema, type SafetyRowView } from './safety-step.ts';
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
  /** GW2-07 8.1: the row-2 offer on this computer (older runners: absent). `rows` come with `offer` only. */
  devopsOffer: z.enum(['offer', 'strict']).optional(),
  rows: z.array(RowSchema).max(12).optional(),
  /**
   * The name the organization gave its CEO (older runners or servers: absent, shown as Ada). A bad value drops only
   * itself, never the report.
   */
  ceoName: z.string().max(200).optional().catch(undefined),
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

/** The row-2 offer the runner reports with the question (GW2-07 8.1). */
export interface DevopsOfferView {
  devopsOffer?: 'offer' | 'strict';
  rows?: SafetyRowView[];
}

/** The name the organization gave its CEO (absent: none, shown as Ada). */
export interface CeoNameView {
  ceoName?: string;
}

/** What the line shows: nothing (an older runner or nothing to ask), a choice to make, saving, failed, set, or hidden. */
export type InvolvementStepView =
  | { state: 'unknown' }
  | ({ state: 'choose'; orgId: string; orgName: string; level: Level } & DevopsOfferView & CeoNameView)
  | ({ state: 'saving'; orgId: string; orgName: string; level: Level } & CeoNameView)
  | ({ state: 'failed'; orgId: string; orgName: string; level: Level; detail: string } & DevopsOfferView &
      CeoNameView)
  | ({ state: 'set'; orgId: string; orgName: string; level: Level; detail?: string } & DevopsOfferView &
      CeoNameView)
  | { state: 'dismissed'; orgId: string };

/** The CEO's name to show for a view: the organization's own, or Ada. */
export const ceoNameOf = (v: CeoNameView): string => v.ceoName || DEFAULT_CEO_NAME;

export const INVOLVEMENT_UNKNOWN: InvolvementStepView = { state: 'unknown' };

/** The view of what the runner reports. A "Not now" for this window hides the question, never the stored level. */
export function involvementViewOf(
  s: AppInvolvement | null,
  dismissedOrg: string | null = null,
): InvolvementStepView {
  if (!s || s.state === 'none' || !s.orgId || !s.level) return INVOLVEMENT_UNKNOWN;
  const base = {
    orgId: s.orgId,
    orgName: s.orgName ?? '',
    level: s.level,
    ...(s.ceoName ? { ceoName: s.ceoName } : {}),
  };
  // a later computer (GWP-569): the row-2 offer under the set line, 'offer' only (never the Strict note there)
  if (s.state === 'set')
    return {
      state: 'set',
      ...base,
      ...(s.devopsOffer === 'offer'
        ? { devopsOffer: 'offer' as const, ...(s.rows ? { rows: s.rows } : {}) }
        : {}),
    };
  if (s.state === 'saving') return { state: 'saving', ...base };
  if (dismissedOrg === s.orgId) return { state: 'dismissed', orgId: s.orgId };
  return {
    state: 'choose',
    ...base,
    ...(s.devopsOffer ? { devopsOffer: s.devopsOffer } : {}),
    ...(s.devopsOffer === 'offer' && s.rows ? { rows: s.rows } : {}),
  };
}

/**
 * What the DevOps row shows for the level and switches picked now: the offer callout, the Strict note (board inv-01s),
 * or nothing (Hands-on, or switch 7 at "Ask me").
 */
export function devopsOfferShown(
  offer: 'offer' | 'strict' | undefined,
  level: Level,
  kinds?: Partial<Record<InvolvementKind, SwitchValue>>,
): 'offer' | 'strict' | null {
  return offer && devopsOfferApplies(level, kinds) ? offer : null;
}

/**
 * Whether a later computer shows the row-2 offer under the set line. The runner already checked switch 7 for every
 * organization; this keeps a Hands-on level from showing it even if a runner reports it.
 */
export function laterOfferShown(v: InvolvementStepView): boolean {
  return v.state === 'set' && v.devopsOffer === 'offer' && devopsOfferApplies(v.level);
}

/** "this PC" on Windows, else "this computer" (the same rule as the "Check this PC" line). */
export const computerNoun = (os: string): string => (os === 'win32' ? 'this PC' : 'this computer');

/** The one line shown once a level is stored. */
export const involvementSetLine = (v: { level: Level; orgName: string } & CeoNameView): string =>
  INVOLVEMENT_WORDS.setLine(v.level, v.orgName, ceoNameOf(v));

/**
 * The involvement line does not gate the passkey line or the other steps; it only keeps the app from showing the
 * connected screen while the question (or a later computer's row-2 offer) is open.
 */
export function withInvolvement(view: SetupView, v: InvolvementStepView): SetupView {
  if (v.state === 'choose' || v.state === 'saving' || v.state === 'failed' || laterOfferShown(v))
    return { ...view, connected: false };
  return view;
}

/** Why a choice was not saved, in words (the runner's reason codes); the runner's own detail is never renamed. */
export function involvementFailure(
  reason: string | undefined,
  detail?: string,
  ceoName: string = DEFAULT_CEO_NAME,
): string {
  if (reason === 'devops_offer_not_for_level') return 'DevOps cannot start without asking at this level.';
  if (reason === 'closed')
    return withCeoName('This question was already answered. Change it in Settings > Ada.', ceoName);
  if (reason === 'release_production_owner_only') return 'Release to production stays with you.';
  return detail ?? '';
}
