import { z } from 'zod';
import { SCHEDULE_PRESETS } from '../api/schedules.ts';
import { MODEL_CHOICES } from '../models/choices.ts';
import { GitRefSchema } from '../safe.ts';
import {
  applyFindingsCap,
  FINDING_KINDS,
  FINDINGS_CAP_MAX,
  type FindingKind,
  type FindingSeverity,
  findingsCap,
  kindCap,
} from './findings.ts';
import { type PrReviewer, REVIEWER_MODEL } from './pr-review.ts';

/**
 * Per-repository PR review settings: which triggers and branches start a review (read by the workflow wiring), which
 * finding kinds are posted and how many of each, and the first reviewer's model and effort. A repository without
 * settings behaves exactly as before (`PR_REVIEW_REPO_SETTINGS_TODAY`).
 */

const KIND_LIST = FINDING_KINDS.join(', ');
export const REVIEWER_RUNTIME = 'claude-code';
/** The models the reviewer can run with (the registry's claude-code models). */
export const REVIEWER_MODELS: readonly string[] = (MODEL_CHOICES[REVIEWER_RUNTIME] ?? []).map((m) => m.id);
const SCHEDULE_CRONS = SCHEDULE_PRESETS.map((p) => p.cron) as [string, ...string[]];

/** Announced by a runner that takes `effort` in `pr_review.run` and reads REVIEW.md. */
export const PR_REVIEW_SETTINGS_CAPABILITY = 'pr-review-settings:1';

const KindSchema = z.enum(FINDING_KINDS, {
  error: (i) => `unknown finding kind "${String(i.input)}"; use one of ${KIND_LIST}`,
});
const CapSchema = z
  .number({ error: 'the cap must be a whole number' })
  .int('the cap must be a whole number')
  .min(0, 'the cap cannot be negative')
  .max(FINDINGS_CAP_MAX, `the cap is at most ${FINDINGS_CAP_MAX}`);

/** 'default': the repository's main branch; 'any': every branch; or a list of branch names. */
export const PrReviewBranchesSchema = z.union([
  z.literal('default'),
  z.literal('any'),
  z.array(GitRefSchema).min(1, 'name at least one branch').max(20, 'at most 20 branches'),
]);
export const PrReviewMergeBranchSchema = z.union([z.literal('default'), GitRefSchema]);

const TriggersSchema = z
  .object({
    /** A pull request opened or updated. */
    pullRequest: z.boolean(),
    /** A merge into `mergeBranch`. */
    merge: z.boolean(),
    schedule: z.boolean(),
    /** By hand. */
    manual: z.boolean(),
  })
  .strict();

/** The shape only, with no rules: used to read stored values back (a response never runs input validation). */
export const PrReviewRepoSettingsShapeSchema = z.object({
  triggers: TriggersSchema,
  scheduleCron: z.string().nullable(),
  pullRequestBranches: z.union([z.literal('default'), z.literal('any'), z.array(z.string())]),
  mergeBranch: z.string(),
  postedKinds: z.array(z.enum(FINDING_KINDS)),
  capPerKind: z.partialRecord(z.enum(FINDING_KINDS), z.number().int().nullable()),
  model: z.string().nullable(),
  effort: z.string().nullable(),
});

/** The effort levels of a reviewer model (null: today's first-reviewer model); empty when it has none. */
export function reviewerEffortLevels(model: string | null): readonly string[] {
  const id = model ?? REVIEWER_MODEL.first.model;
  return (MODEL_CHOICES[REVIEWER_RUNTIME] ?? []).find((m) => m.id === id)?.effortLevels ?? [];
}

export const PrReviewRepoSettingsSchema = z
  .object({
    triggers: TriggersSchema,
    scheduleCron: z.enum(SCHEDULE_CRONS, { error: 'choose one of the offered schedules' }).nullable(),
    pullRequestBranches: PrReviewBranchesSchema,
    mergeBranch: PrReviewMergeBranchSchema,
    /** The kinds that are posted; [] posts none. */
    postedKinds: z.array(KindSchema).max(FINDING_KINDS.length),
    /** Absent or null: the kind's default limit. */
    capPerKind: z.partialRecord(KindSchema, CapSchema.nullable()),
    /** Null: today's first-reviewer model. */
    model: z.string().max(120).nullable(),
    /** Null: the model's own default. */
    effort: z.string().max(20).nullable(),
  })
  .strict()
  .superRefine((s, c) => {
    if (s.triggers.schedule && !s.scheduleCron)
      c.addIssue({ code: 'custom', path: ['scheduleCron'], message: 'choose a schedule' });
    if (new Set(s.postedKinds).size !== s.postedKinds.length)
      c.addIssue({ code: 'custom', path: ['postedKinds'], message: 'name each kind once' });
    if (s.model !== null && !REVIEWER_MODELS.includes(s.model)) {
      c.addIssue({
        code: 'custom',
        path: ['model'],
        message: `unknown model "${s.model}"; use one of ${REVIEWER_MODELS.join(', ')}`,
      });
      return;
    }
    const levels = reviewerEffortLevels(s.model);
    if (s.effort !== null && !levels.includes(s.effort))
      c.addIssue({
        code: 'custom',
        path: ['effort'],
        message: levels.length
          ? `effort "${s.effort}" is not offered for this model; use one of ${levels.join(', ')}`
          : 'this model has no effort setting',
      });
  });
export type PrReviewRepoSettings = z.infer<typeof PrReviewRepoSettingsSchema>;

/** What a repository without settings does: exactly today's behaviour. */
export const PR_REVIEW_REPO_SETTINGS_TODAY: PrReviewRepoSettings = {
  triggers: { pullRequest: true, merge: false, schedule: false, manual: true },
  scheduleCron: null,
  pullRequestBranches: 'any',
  mergeBranch: 'default',
  postedKinds: [...FINDING_KINDS],
  capPerKind: {},
  model: null,
  effort: null,
};

/** Where the settings form starts the first time: pull requests into the repository's main branch. */
export const PR_REVIEW_REPO_SETTINGS_DEFAULT: PrReviewRepoSettings = {
  ...PR_REVIEW_REPO_SETTINGS_TODAY,
  pullRequestBranches: 'default',
};

export const effectivePrReviewRepoSettings = (
  s: PrReviewRepoSettings | null | undefined,
): PrReviewRepoSettings => s ?? PR_REVIEW_REPO_SETTINGS_TODAY;

/** Does a pull request into `base` match the setting? `main` is the repository's resolved main branch. */
export function prBranchMatches(
  setting: PrReviewRepoSettings['pullRequestBranches'],
  base: string,
  main: string,
): boolean {
  if (setting === 'any') return true;
  if (setting === 'default') return base === main;
  return setting.includes(base);
}

/** The branch whose merges are reviewed: the configured name, or `main` for 'default'. */
export const mergeBranchOf = (setting: PrReviewRepoSettings['mergeBranch'], main: string): string =>
  setting === 'default' ? main : setting;

/** Model and effort of one reviewer: the repository's choice applies to the first reviewer only. */
export function reviewerModelFor(
  reviewer: PrReviewer,
  s: PrReviewRepoSettings | null | undefined,
): { runtime: string; model: string; effort?: string } {
  const base = REVIEWER_MODEL[reviewer];
  if (reviewer !== 'first' || !s) return { ...base };
  return {
    runtime: base.runtime,
    model: s.model ?? base.model,
    ...(s.effort ? { effort: s.effort } : {}),
  };
}

/** Why a finding was held back: the size cap, its kind turned off, or its kind's configured cap. */
export type HeldReason = 'cap' | 'kind_off' | 'kind_cap';

/**
 * The limit of one kind under a repository's settings: a kind turned off is 0; a configured cap replaces the kind's
 * default but never exceeds the size-based cap (`findingsCap`); settings null is today's `kindCap`.
 */
export function repoKindLimit(
  kind: FindingKind,
  changedLines: number | null | undefined,
  settings: PrReviewRepoSettings | null | undefined,
): number {
  if (!settings) return kindCap(kind, changedLines);
  if (!settings.postedKinds.includes(kind)) return 0;
  const c = settings.capPerKind[kind];
  return c == null ? kindCap(kind, changedLines) : Math.min(c, findingsCap(changedLines));
}

/** Today's order and per-kind caps, with the repository's kind filter and caps. Settings null = `applyFindingsCap`. */
export function applyRepoFindingsPolicy<
  T extends { severity: FindingSeverity; kind?: FindingKind | undefined; secondOpinion?: boolean },
>(
  findings: readonly T[],
  changedLines: number | null | undefined,
  settings: PrReviewRepoSettings | null | undefined,
) {
  const r = applyFindingsCap(findings, changedLines, (k) => repoKindLimit(k, changedLines, settings));
  const ordered = r.ordered.map((f) => {
    const kind = f.kind ?? 'defect';
    const heldReason: HeldReason | null =
      f.disposition !== 'held_back'
        ? null
        : settings && !settings.postedKinds.includes(kind)
          ? 'kind_off'
          : settings && settings.capPerKind[kind] != null
            ? 'kind_cap'
            : 'cap';
    return { ...f, heldReason };
  });
  return { ...r, ordered };
}

/** Request: replace the repository's settings whole; null resets to today's behaviour. */
export const SetPrReviewRepoSettingsRequestSchema = z
  .object({ settings: PrReviewRepoSettingsSchema.nullable() })
  .strict();
export type SetPrReviewRepoSettingsRequest = z.infer<typeof SetPrReviewRepoSettingsRequestSchema>;

/** `GET .../repos/:repoId/pr-review-settings`: what is stored (null: none) and what applies. */
export const PrReviewRepoSettingsResponseSchema = z.object({
  repoId: z.uuid(),
  stored: PrReviewRepoSettingsShapeSchema.nullable(),
  effective: PrReviewRepoSettingsShapeSchema,
});
export type PrReviewRepoSettingsResponse = z.infer<typeof PrReviewRepoSettingsResponseSchema>;

/** The REVIEW.md a reviewer run used (never the text). */
export const HouseRulesUsedSchema = z.object({
  source: z.enum(['head', 'base']),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** The change itself edits REVIEW.md. */
  changed: z.boolean(),
});
export type HouseRulesUsed = z.infer<typeof HouseRulesUsedSchema>;

/** A readable message for the first problem of a settings value ("capPerKind.bloat: the cap cannot be negative"). */
export function prReviewRepoSettingsProblem(error: z.ZodError): string {
  const i = error.issues[0];
  if (!i) return 'invalid settings';
  const path = i.path.filter((p) => p !== 'settings').join('.');
  return path ? `${path}: ${i.message}` : i.message;
}
