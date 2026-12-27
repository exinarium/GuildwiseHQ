import { z } from 'zod';
import { InvolvementLevel } from '../ceo/involvement-schema.ts';
import { InstallerOsSchema } from './installer.ts';

export const SETUP_STEP_IDS = [
  'project',
  'repository',
  'workstation',
  'team',
  'ba',
  'knowledge',
  'rules',
  'connections',
] as const;
export const SetupStepId = z.enum(SETUP_STEP_IDS);
export type SetupStepId = z.infer<typeof SetupStepId>;

/** The roles the "hire your team" step wants (DevOps comes with the workstation). */
export const SETUP_TEAM_ROLES = ['ba', 'builder', 'reviewer', 'tester'] as const;

export const SetupStepSchema = z.object({
  id: SetupStepId,
  title: z.string(),
  hint: z.string(),
  done: z.boolean(),
  /** The viewer may do this step (Members cannot create projects or add repositories). Read-only when false. */
  actionable: z.boolean(),
  /** Where the step is done: a path with the form opened where one exists. Null when not actionable or nothing is left to do. */
  link: z.string().nullable(),
  /** For the team step: the roles still missing. */
  missing: z.array(z.string()).optional(),
  /** Recommended, not needed to finish the checklist (a business org's Connections step). Shown, never counted. */
  optional: z.boolean().optional(),
});
export type SetupStep = z.infer<typeof SetupStepSchema>;

/**
 * `GET /api/setup-checklist`: the "Get started" checklist of the tab's organization, computed from real state.
 * `dismissed` is the viewer's own choice (kept per user); `complete` is every step done. Guests get no steps.
 */

export const UpdateSetupChecklistRequestSchema = z.object({ dismissed: z.boolean() });
export type UpdateSetupChecklistRequest = z.infer<typeof UpdateSetupChecklistRequestSchema>;

// ------------------------------------------------------------------ setup hub (`/start`)

/** The hub's steps in order: four required, then the optional phone and watch. */
export const SETUP_HUB_STEP_IDS = ['computer', 'ai', 'code', 'project', 'involvement', 'devices'] as const;
export const SetupHubStepId = z.enum(SETUP_HUB_STEP_IDS);
export type SetupHubStepId = z.infer<typeof SetupHubStepId>;

export const SetupHubStepStateSchema = z.enum(['todo', 'waiting', 'failed', 'done']);
export type SetupHubStepState = z.infer<typeof SetupHubStepStateSchema>;

/** Why a step waits or failed; the web owns the words for each. */
export const SetupHubReasonSchema = z.enum([
  /** computer: an install of this user is under way. */
  'installer_running',
  /** computer: this user's latest install ended in failure and there is no computer yet. */
  'installer_failed',
  /** ai: every login runtime reports its sign-in expired. */
  'signin_expired',
  /** code: the host refused the sign-in. */
  'git_refused',
  /** code: the host could not be reached. */
  'git_unreachable',
]);
export type SetupHubReason = z.infer<typeof SetupHubReasonSchema>;

/** Labels for the step's line. Strict: an unknown field fails the parse, so nothing secret can ride along. */
export const SetupHubValuesSchema = z.strictObject({
  computerName: z.string().max(200).optional(),
  computerOnline: z.boolean().optional(),
  checksPassed: z.number().int().nonnegative().optional(),
  /** Display label: Claude, ChatGPT, Gemini, GitHub, ... */
  provider: z.string().max(60).optional(),
  /** The AI e-mail or git account: only when the viewer owns that computer. */
  account: z.string().max(200).optional(),
  /** `owner/name`, never a URL. */
  repository: z.string().max(400).optional(),
  projectName: z.string().max(200).optional(),
  projectKey: z.string().max(20).optional(),
  agentsHired: z.number().int().nonnegative().optional(),
  /** involvement: the level the organization is on once it was chosen. */
  involvementLevel: InvolvementLevel.optional(),
  devices: z.array(z.string().max(120)).max(3).optional(),
  /** The runner's plain sentence for a problem (git) or the failed install step. */
  detail: z.string().max(400).optional(),
});
export type SetupHubValues = z.infer<typeof SetupHubValuesSchema>;

export const SetupHubStepSchema = z.object({
  id: SetupHubStepId,
  /** Never counted towards done: the phone and watch, and the code step in the Business view. */
  optional: z.boolean(),
  state: SetupHubStepStateSchema,
  reason: SetupHubReasonSchema.nullable(),
  /** False when the viewer's role may not do this step ("An Owner or Admin does this step."). */
  actionable: z.boolean(),
  /** The screen that completes the step; null when not actionable. */
  link: z.string().nullable(),
  values: SetupHubValuesSchema,
});
export type SetupHubStep = z.infer<typeof SetupHubStepSchema>;

export const SetupHubSchema = z.object({
  /** computer, ai, code, project, then devices (left out when push notifications are off on the server). */
  steps: z.array(SetupHubStepSchema),
  /** Required steps done. */
  doneCount: z.number().int().nonnegative(),
  /** 4 (3 in the Business view, where the code step is optional). */
  requiredCount: z.number().int().nonnegative(),
  allRequiredDone: z.boolean(),
  /** The first required step not done; else the optional one if not done; else null. */
  resumeAt: SetupHubStepId.nullable(),
  /** A new person in an organization with no project, never shown the setup: `/` sends them to `/start` once. */
  landOnStart: z.boolean(),
  /** The systems this server offers the desktop app for (none: the computer step shows the terminal installer). */
  desktopSystems: z.array(InstallerOsSchema).max(3).optional(),
});
export type SetupHub = z.infer<typeof SetupHubSchema>;

/**
 * `GET /api/setup-checklist`: the organization's setup, computed from real state. `hub` is the setup hub (`/start`);
 * the other fields are the old "Get started" checklist, kept for compatibility. Guests get no steps and no hub.
 */
export const SetupChecklistSchema = z.object({
  /** @deprecated the old checklist; no client left. */
  steps: z.array(SetupStepSchema),
  /** @deprecated the old checklist. */
  doneCount: z.number().int(),
  /** @deprecated the old checklist. */
  complete: z.boolean(),
  /** @deprecated the old checklist's hide preference. */
  dismissed: z.boolean(),
  /** The setup hub; null for guests. */
  hub: SetupHubSchema.nullable(),
});
export type SetupChecklist = z.infer<typeof SetupChecklistSchema>;
