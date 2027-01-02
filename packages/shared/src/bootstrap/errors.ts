import { z } from 'zod';

export const BOOTSTRAP_ERROR_CODES = [
  'runner_offline',
  'runner_too_old',
  'runner_lost',
  'not_signed_in',
  'no_default_owner',
  'outside_limit',
  'repo_exists_other',
  'folder_exists',
  'create_refused',
  'clone_failed',
  'created_not_copied',
  'created_not_added',
  'download_failed',
  'checksum_failed',
  'tool_unsupported',
  'tool_not_allowed',
  'tools_declined',
  'tool_install_failed',
  'starter_failed',
  'starter_timeout',
  'no_identity',
  'push_refused',
  'origin_unreachable',
  'repo_not_empty',
  'start_failed',
  'env_tool_declined',
  'env_approval_expired',
  'env_not_ready',
  'env_needs_access',
  'hire_refused',
  'no_workstation',
  'key_taken',
  'no_ba',
  'internal',
] as const;
export const BootstrapErrorCodeSchema = z.enum(BOOTSTRAP_ERROR_CODES);
export type BootstrapErrorCode = z.infer<typeof BootstrapErrorCodeSchema>;

/**
 * What a step reports besides done or failed: codes and counts only. Strict, so a credential or a free-text error
 * cannot ride along in a field nobody checks.
 */
export const BootstrapFactsSchema = z.strictObject({
  toolId: z.string().max(60).optional(),
  toolVersion: z.string().max(40).optional(),
  toolsDone: z.number().int().min(0).max(100).optional(),
  toolsTotal: z.number().int().min(0).max(100).optional(),
  percent: z.number().min(0).max(100).optional(),
  exitCode: z.number().int().optional(),
  slot: z.number().int().min(0).max(50).optional(),
  httpCode: z.string().max(40).optional(),
  repoFullName: z.string().max(200).optional(),
  /** `~`-relative only. */
  localFolder: z
    .string()
    .max(200)
    .regex(/^~(\/|$)/)
    .optional(),
  sha: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  envId: z.uuid().optional(),
  agentIds: z.array(z.uuid()).max(100).optional(),
  /** Of `agentIds`: the people already in the organization who joined the project (the rest are new). */
  reusedAgentIds: z.array(z.uuid()).max(100).optional(),
  cardIds: z.array(z.uuid()).max(20).optional(),
  refs: z.array(z.string().max(40)).max(8).optional(),
  waitingOnDesk: z.number().int().min(0).max(100).optional(),
  notApplicable: z.boolean().optional(),
  existing: z.boolean().optional(),
  /** The step was skipped because the person said Not now to one of its questions. */
  declined: z.boolean().optional(),
  /** The tools the person said Not now to (a declined skip). */
  declinedToolIds: z.array(z.string().max(60)).max(20).optional(),
});
export type BootstrapFacts = z.infer<typeof BootstrapFactsSchema>;
