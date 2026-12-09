import { z } from 'zod';
import type { CiDefinition } from '../delivery/ci.ts';
import {
  CI_IMPORT_SOURCES,
  type CiImportFileSummary,
  type CiImportItem,
  type CiImportSource,
  type CiImportTotals,
} from '../delivery/ci-import.ts';
import { type CiJobResult, FULL_SHA } from '../delivery/ci-run.ts';
import { GateSchema } from '../delivery/gate.ts';
import type { LintItem, Recipe } from '../delivery/recipe.ts';
import { SECRET_NAME } from '../delivery/recipe.ts';
import { IsoTime } from './common.ts';

/**
 * Delivery recipes, the release queue and the deploy runs (docs/design/ceo-front-door.md section 9 and 14.2). Nothing here
 * carries a secret value or a script's content.
 */

export const DeliveryRecipeStatusSchema = z.enum([
  'observed',
  'approved',
  'changed_unapproved',
  'rejected',
  'absent',
]);

export interface DeliveryRecipeDto {
  id: string;
  status: z.infer<typeof DeliveryRecipeStatusSchema>;
  present: boolean;
  observedHash: string | null;
  observedCommit: string | null;
  approvedHash: string | null;
  approvedCommit: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  version: number;
  observedAt: string | null;
  /** The parsed, normalized recipe as observed in the vault now. */
  recipe: Recipe | null;
  /** The recipe as the Owner approved it (what runs). */
  approvedRecipe: Recipe | null;
  lint: LintItem[];
  fileCount: number;
  /** What changed since the approved version, in plain words (environments and files). */
  changes: string[];
}

export const DeliveryModeSchema = z.enum(['instructions', 'recipe']);
export const SetDeliveryModeRequestSchema = z.object({ mode: DeliveryModeSchema });
export type SetDeliveryModeRequest = z.infer<typeof SetDeliveryModeRequestSchema>;

/** The hash is the one the Owner saw: approving anything else is refused. */
export const ApproveRecipeRequestSchema = z.object({ hash: z.string().length(64) });
export const RejectRecipeRequestSchema = z.object({
  hash: z.string().length(64),
  reason: z.string().trim().max(500).optional(),
});

export const DeliverySecretStatusSchema = z.object({
  workstationId: z.uuid(),
  workstationName: z.string(),
  name: z.string(),
  setAt: IsoTime,
});
export type DeliverySecretStatus = z.infer<typeof DeliverySecretStatusSchema>;

export const SetDeploySecretRequestSchema = z.object({
  projectId: z.uuid(),
  name: z.string().regex(SECRET_NAME),
  keyId: z.string().min(1).max(100),
  ciphertext: z.string().min(1).max(4000),
});
export type SetDeploySecretRequest = z.infer<typeof SetDeploySecretRequestSchema>;

/** Where the commit of a deploy came from. `rollback` is only ever recorded on a run, never previewed. */
export const DEPLOY_COMMIT_SOURCES = ['explicit', 'release', 'promoted', 'working-branch'] as const;
export const DeployCommitSourceSchema = z.enum(DEPLOY_COMMIT_SOURCES);
export type DeployCommitSource = z.infer<typeof DeployCommitSourceSchema>;
export const DeployRunCommitSourceSchema = z.enum([...DEPLOY_COMMIT_SOURCES, 'rollback']);
export type DeployRunCommitSource = z.infer<typeof DeployRunCommitSourceSchema>;

export const DeployRunDtoSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string(),
  env: z.string(),
  targetName: z.string(),
  targetId: z.uuid().nullable(),
  commit: z.string().nullable(),
  /** Why this commit: the source it was resolved from, and a short human detail ("release 1.9.0"). */
  commitSource: DeployRunCommitSourceSchema.nullable(),
  commitSourceDetail: z.string().nullable(),
  deployedCommit: z.string().nullable(),
  status: z.enum([
    'requested',
    'waiting_release',
    'waiting_ci',
    'queued',
    'running',
    'succeeded',
    'failed',
    'refused',
    'cancelled',
  ]),
  waitingFor: z.enum(['owner', 'ceo']).nullable(),
  releasedByPolicy: z.enum(['owner', 'ceo', 'auto']),
  trigger: z.string(),
  trial: z.boolean(),
  dryRun: z.boolean(),
  requestedBy: z.object({ kind: z.string(), id: z.string().nullable(), name: z.string().optional() }),
  releasedBy: z
    .object({ kind: z.string(), id: z.string().nullable(), name: z.string().optional() })
    .nullable(),
  recipeHash: z.string(),
  evidence: z.array(z.object({ requirement: z.string(), ref: z.string().nullable(), detail: z.string() })),
  missing: z.array(z.string()),
  refusal: z.string().nullable(),
  refusalDetail: z.string().nullable(),
  health: z.object({ ok: z.boolean(), detail: z.string().optional() }).nullable(),
  smoke: z.object({ ok: z.boolean(), detail: z.string().optional() }).nullable(),
  summary: z.string().nullable(),
  logTail: z.string().nullable(),
  url: z.string().nullable(),
  createdAt: IsoTime,
  startedAt: IsoTime.nullable(),
  finishedAt: IsoTime.nullable(),
});
export type DeployRunDto = z.infer<typeof DeployRunDtoSchema>;

/** One ready release: a commit of an environment with one row per server (the chooser). */
export const ReleaseQueueItemSchema = z.object({
  projectId: z.uuid(),
  projectKey: z.string(),
  env: z.string(),
  commit: z.string().nullable(),
  waitingFor: z.enum(['owner', 'ceo']),
  requestedAt: IsoTime,
  /** A release the gate no longer allows (the window closed, a freeze): still listed, with why. */
  gateNow: z.object({ satisfied: z.boolean(), missing: z.array(z.string()) }),
  targets: z.array(
    z.object({
      runId: z.uuid(),
      targetId: z.uuid().nullable(),
      targetName: z.string(),
      production: z.boolean(),
      host: z.string().nullable(),
      workstationName: z.string().nullable(),
    }),
  ),
});
export type ReleaseQueueItem = z.infer<typeof ReleaseQueueItemSchema>;

export const ReleaseRequestSchema = z.object({ runIds: z.array(z.uuid()).min(1).max(30) });
const Sha = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{7,64}$/, 'a commit is 7 to 64 hex characters');

export const DeployRequestSchema = z.object({
  env: z.string().min(1).max(40),
  commit: Sha.optional(),
  /** The commit the preview showed: refused with 409 `commit_moved` when the default now resolves to another one. */
  expectCommit: Sha.optional(),
  /** Target names; absent: every target of the environment. */
  targets: z.array(z.string().max(80)).max(20).optional(),
});
/** GET /api/projects/:id/delivery/deploy/preview */
export const DeployCommitPreviewQuerySchema = z.object({
  env: z.string().min(1).max(40),
  commit: Sha.optional(),
  target: z.string().max(80).optional(),
});
export type DeployCommitPreviewQuery = z.infer<typeof DeployCommitPreviewQuerySchema>;
export const DeployCommitPreviewSchema = z.object({
  env: z.string(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string().nullable(),
  author: z.string().nullable(),
  committedAt: IsoTime.nullable(),
  source: DeployCommitSourceSchema,
  /** e.g. "release 1.9.0", "what test runs", "tip of release/1.9.0" */
  sourceDetail: z.string().nullable(),
});
export type DeployCommitPreview = z.infer<typeof DeployCommitPreviewSchema>;

export type DeployRequest = z.infer<typeof DeployRequestSchema>;

export const DeployRunOutcomeSchema = z.object({
  runId: z.uuid(),
  target: z.string(),
  status: z.enum(['queued', 'waiting_release', 'waiting_ci', 'refused']),
  waitingFor: z.enum(['owner', 'ceo']).optional(),
  refusal: z.string().optional(),
  detail: z.string().optional(),
  missing: z.array(z.string()).optional(),
});
export const DeployResultSchema = z.object({
  runs: z.array(DeployRunOutcomeSchema),
  message: z.string(),
});
export type DeployResult = z.infer<typeof DeployResultSchema>;

export const GatePresetSchema = z.object({
  name: z.string(),
  gate: GateSchema,
  updatedAt: IsoTime.nullable(),
});
export type GatePresetDto = z.infer<typeof GatePresetSchema>;
export const SetGatePresetRequestSchema = z.object({
  name: z.string().trim().min(1).max(60),
  gate: GateSchema,
});
export const GateBindingSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid().nullable(),
  repoId: z.uuid().nullable(),
  envMatch: z.enum(['production', '*']),
  preset: z.string(),
});
export type GateBindingDto = z.infer<typeof GateBindingSchema>;
export const SetGateBindingRequestSchema = z
  .object({
    projectId: z.uuid().optional(),
    repoId: z.uuid().optional(),
    envMatch: z.enum(['production', '*']),
    /** null removes the binding. */
    preset: z.string().min(1).max(60).nullable(),
  })
  .refine((b) => !!b.projectId !== !!b.repoId, { message: 'bind to a project or a repository' });
export type SetGateBindingRequest = z.infer<typeof SetGateBindingRequestSchema>;

export interface DeliverySettingsResponse {
  mode: 'instructions' | 'recipe';
  /** The project vault the recipe lives in; the UI says who backs it up. */
  vault: { storage: 'git' | 'local'; name: string; folder: string } | null;
  recipe: DeliveryRecipeDto | null;
  canApprove: boolean;
  canChangeMode: boolean;
  /** Per environment of the approved (else observed) recipe: who releases, where, and the secrets it names. */
  environments: Array<{
    name: string;
    targets: Array<{ name: string; production: boolean; exists: boolean }>;
    releasedBy: 'owner' | 'ceo' | 'auto';
    triggers: string[];
    gate: string;
    secrets: string[];
  }>;
  secrets: DeliverySecretStatus[];
}

// ---------------------------------------------------------------------------------------------------- CI checks

export const CiStatusSchema = z.enum(['none', 'awaiting_approval', 'approved', 'changed', 'removed']);
export type CiStatus = z.infer<typeof CiStatusSchema>;

export interface CiRepoChecksDto {
  /** null: a file for a repository that is no longer attached. */
  repoId: string | null;
  repoName: string;
  /** Relative to `delivery/`: `ci/acme__web.yml`. */
  path: string;
  status: CiStatus;
  /** It has an approved definition that is what the vault holds now. */
  covered: boolean;
  observedSha256: string | null;
  approvedSha256: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  /** What is in the vault now: the editor starts from it. */
  definition: CiDefinition | null;
  /** What the Owner approved (what later runs). */
  approvedDefinition: CiDefinition | null;
  parseError: string | null;
  lint: Array<{ level: 'error' | 'warn'; code: string; message: string }>;
  /** What changed since the approved version, in plain words. */
  changes: string[];
  /** Secret names the jobs ask for; a name is a request until the Owner grants it for that job. */
  secrets: Array<{ job: string; name: string; granted: boolean }>;
  pendingWrite: { commandId: string; since: string } | null;
  lastWriteError: string | null;
  /** The newest CI run of this repository (any commit); absent from older servers. */
  lastRun?: CiRunDto | null;
  /** The user may start a CI run of this repository (an approved definition and the right role). */
  canRun?: boolean;
}

/** One CI run of a repository's approved CI checks on one exact commit. */
export interface CiRunDto {
  id: string;
  repoId: string | null;
  repoName: string;
  path: string;
  commit: string;
  shortCommit: string;
  definitionSha256: string;
  /** The run used the CI checks version approved now. */
  current: boolean;
  trigger: 'manual' | 'auto';
  status: 'running' | 'passed' | 'failed' | 'error';
  /** Run level: no sandbox, hash mismatch, commit unavailable, no answer in time. */
  error: string | null;
  jobs: CiJobResult[];
  /** Where the full logs are: "Full log on <computer>: <path>". */
  workstationName: string | null;
  requestedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

/** The full masked log of one job of a CI run, read live from the workstation that ran it. Nothing is stored. */
export interface CiRunLogDto {
  runId: string;
  job: number;
  jobName: string;
  /** Masked; the end of the log when `truncated`. */
  text: string;
  /** Size of the log on the workstation (bytes). */
  totalBytes: number;
  /** Bytes in `text` (UTF-8). */
  shownBytes: number;
  truncated: boolean;
  computer: string | null;
}

export const RunCiRequestSchema = z.object({
  /** A full sha (absent: the head of the repository's working branch). */
  commit: z.string().regex(FULL_SHA).optional(),
  /** Run even when this commit already has a result for these CI checks. */
  force: z.boolean().optional(),
});
export type RunCiRequest = z.infer<typeof RunCiRequestSchema>;

/** The answer of 'Run CI now'. */
export interface RunCiAnswerDto {
  kind: 'reused' | 'started' | 'in_flight';
  run: CiRunDto;
}

export interface CiChecksDto {
  /** One per attached repository (status `none` when it has no file), then files of repositories no longer attached. */
  repos: CiRepoChecksDto[];
  canEdit: boolean;
  /** The org Owner: approve, remove and grant secrets. */
  canApprove: boolean;
  /** Why a save cannot go out now, in plain words. */
  workstationProblem: string | null;
}

export const CiImportedFromSchema = z.object({
  source: z.enum(CI_IMPORT_SOURCES),
  commit: z.string().regex(/^[0-9a-f]{7,64}$/),
});
export type CiImportedFrom = z.infer<typeof CiImportedFromSchema>;

export const SaveCiDefinitionRequestSchema = z.object({
  definition: z.unknown(),
  baseSha256: z.string().length(64).nullable(),
  /** The save of a reviewed import: only the commit message says where it came from. */
  importedFrom: CiImportedFromSchema.optional(),
});

export const CiImportRequestSchema = z.object({ source: z.enum(CI_IMPORT_SOURCES) });
export type CiImportRequest = z.infer<typeof CiImportRequestSchema>;

/** A proposal from a repository's own CI. Nothing is stored: saving it goes through the normal save. */
export interface CiImportProposalDto {
  source: CiImportSource;
  sourceLabel: string;
  repoId: string;
  repoName: string;
  branch: string;
  commit: { sha: string; shortSha: string };
  /** unreadable: files were found, none could be read as workflows. */
  status: 'proposal' | 'no_workflows' | 'unreadable';
  message: string | null;
  definition: CiDefinition | null;
  items: CiImportItem[];
  files: CiImportFileSummary[];
  skippedFiles: Array<{ path: string; reason: string }>;
  totals: CiImportTotals;
  /** What the vault holds now: the import replaces it only after the Owner confirms. */
  existing: { sha256: string; definition: CiDefinition | null; status: CiStatus } | null;
  changes: string[];
}
export type SaveCiDefinitionRequest = z.infer<typeof SaveCiDefinitionRequestSchema>;

export const ApproveCiDefinitionRequestSchema = z.object({ sha256: z.string().length(64).nullable() });
export type ApproveCiDefinitionRequest = z.infer<typeof ApproveCiDefinitionRequestSchema>;

export const SetCiSecretGrantRequestSchema = z.object({
  job: z.string().min(1).max(60),
  secret: z.string().regex(SECRET_NAME),
  granted: z.boolean(),
});
export type SetCiSecretGrantRequest = z.infer<typeof SetCiSecretGrantRequestSchema>;

export interface SaveCiDefinitionResponse {
  commandId: string;
  sha256: string | null;
}
