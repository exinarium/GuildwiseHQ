import {
  DEFAULT_CEO_NAME,
  presetName,
  SAFETY_CHOICE_WORDS,
  SAFETY_PRESETS,
  type SafetyPreset,
} from '@aom/shared';
import { z } from 'zod';
import { type SetupView, STATE_LABELS, type StepLine } from './setup-steps.ts';

/** One of the twelve rows as the runner's app API reports them (`GET /app/v1/safety`). */
export const RowSchema = z.object({
  id: z.string().max(40),
  n: z.string().max(4),
  label: z.string().max(200),
  value: z.string().max(200),
});
export type SafetyRowView = z.infer<typeof RowSchema>;

export const AppSafetySchema = z.object({
  choiceOpen: z.boolean(),
  paired: z.boolean(),
  preset: z.enum(SAFETY_PRESETS),
  rows: z.array(RowSchema).max(12),
  preview: z.object({ balanced: z.array(RowSchema).max(12), strict: z.array(RowSchema).max(12) }).optional(),
  canChange: z.enum(['passkey', 'terminal']),
  /** The maintenance permission per organization; optional (an older runner has none). Read only here. */
  maintenance: z
    .array(
      z.object({
        orgId: z.string().max(64),
        orgName: z.string().max(200),
        on: z.boolean(),
        /** The name the organization gave its CEO (older runners: absent, shown as Ada); a bad value drops only itself. */
        ceoName: z.string().max(200).optional().catch(undefined),
      }),
    )
    .max(50)
    .optional(),
});
export type AppSafety = z.infer<typeof AppSafetySchema>;
export type MaintenanceLine = NonNullable<AppSafety['maintenance']>[number];

/**
 * The CEO names for the maintenance line, which is shared by every listed organization: each organization's own name in
 * list order, Ada for one without a name, each name once, joined with " or ".
 */
export function ceoNamesOf(maintenance: readonly MaintenanceLine[]): string {
  return [...new Set(maintenance.map((m) => m.ceoName || DEFAULT_CEO_NAME))].join(' or ') || DEFAULT_CEO_NAME;
}

/** Undrawn words of the safety step (the drawn ones are SAFETY_CHOICE_WORDS). */
export const safetyWords = {
  // undrawn
  waitingPairing: 'Waiting for this computer to connect.',
  // undrawn
  saving: 'Saving your choice on this computer.',
  // undrawn
  failedTitle: 'Your choice was not saved.',
  // undrawn
  failedBody: (detail: string) => `Nothing changed on this computer.${detail ? ` ${detail}` : ''}`,
  // undrawn
  tryAgain: 'Try again',
} as const;

/** What the safety line shows: not known (an older runner), a choice to make, saving, failed or done. */
export type SafetyStepView =
  | { state: 'unknown' }
  | { state: 'waiting-pairing' }
  | { state: 'choose'; safety: AppSafety }
  | { state: 'saving'; safety: AppSafety }
  | { state: 'failed'; safety: AppSafety; detail: string }
  | { state: 'done'; preset: SafetyPreset; maintenance?: MaintenanceLine[] };

export const SAFETY_UNKNOWN: SafetyStepView = { state: 'unknown' };

/** The view of what the runner reports. The selection is never part of it: it lives in the window only. */
export function safetyViewOf(s: AppSafety | null): SafetyStepView {
  if (!s) return SAFETY_UNKNOWN;
  if (!s.choiceOpen)
    return { state: 'done', preset: s.preset, ...(s.maintenance ? { maintenance: s.maintenance } : {}) };
  if (!s.paired) return { state: 'waiting-pairing' };
  return { state: 'choose', safety: s };
}

/** Why a choice was not saved, in words (the runner's reason codes). */
export function chooseFailure(reason: string | undefined, detail?: string): string {
  if (reason === 'closed')
    return 'The choice is closed on this computer: change it with your approval passkey.';
  if (reason === 'not_paired') return safetyWords.waitingPairing;
  return detail ?? '';
}

/**
 * The safety line of the setup view. An older runner without the route leaves the line as the installer set it. Until
 * the choice is made the line needs the person and the setup is not connected; the passkey line waits for it.
 */
export function withSafety(view: SetupView, safety: SafetyStepView): SetupView {
  if (safety.state === 'unknown') return view;
  const to = (
    s: StepLine,
    state: StepLine['state'],
    detail: string,
    extra: Partial<StepLine> = {},
  ): StepLine => {
    const { button: _b, callout: _c, ...rest } = s;
    return { ...rest, state, stateLabel: STATE_LABELS[state], detail, ...extra };
  };
  const steps = view.steps.map((s): StepLine => {
    if (s.step === 'safety') {
      switch (safety.state) {
        case 'waiting-pairing':
          return to(s, 'waiting', safetyWords.waitingPairing);
        case 'choose':
          return to(s, 'needs_you', SAFETY_CHOICE_WORDS.line);
        case 'saving':
          return to(s, 'running', safetyWords.saving);
        case 'failed':
          return to(s, 'failed', SAFETY_CHOICE_WORDS.line, {
            callout: { title: safetyWords.failedTitle, body: safetyWords.failedBody(safety.detail) },
          });
        case 'done':
          return to(s, 'ok', presetName(safety.preset));
      }
    }
    // the passkey closes the first choice: its line waits until the choice is made
    if (s.step === 'passkey' && safety.state !== 'done' && s.state !== 'ok')
      return to(s, 'waiting', s.sentence ?? s.detail);
    return s;
  });
  const connected = safety.state === 'done' && steps.every((s) => s.state === 'ok');
  return { ...view, steps, connected: safety.state === 'done' ? view.connected || connected : false };
}
