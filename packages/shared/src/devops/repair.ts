import { z } from 'zod';
import { IntegrationSuiteSchema } from '../runs/integration.ts';
import { isSafeGitRef } from '../safe.ts';

/**
 * Repair actions: a fixed catalogue of named git and worktree repairs the runner performs itself for a DevOps shift
 * (`aom repair <action>`). Each action takes typed parameters only; none takes a command or a path outside the card's
 * own worktree. The target is always the DevOps request's own card.
 */
export const REPAIR_ACTION_NAMES = [
  'branch-restore',
  'worktree-reattach',
  'clean-stray-files',
  'remove-stale-lock',
  'remove-empty-ref',
  'undo',
  'list',
  'reinstall-packages',
  'clear-stopped-shift',
  'restart-check',
] as const;
export const RepairActionNameSchema = z.enum(REPAIR_ACTION_NAMES);
export type RepairActionName = z.infer<typeof RepairActionNameSchema>;

export const REPAIR_LOCK_NAMES = ['index', 'head', 'branch', 'packed-refs', 'config'] as const;
export type RepairLockName = (typeof REPAIR_LOCK_NAMES)[number];

/**
 * A relative path inside the worktree: no `..` component, not absolute, no control character (NUL, line breaks, escape
 * sequences) and no backtick, so a requested path can never break out of a prompt line or a command.
 */
export const isConfinedRelativePath = (p: string): boolean =>
  p.length > 0 &&
  !p.startsWith('/') &&
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  !/[\u0000-\u001f\u007f-\u009f\u2028\u2029`]/.test(p) &&
  !p.includes('\\') &&
  p.split('/').every((c) => c !== '..' && c !== '') &&
  p.split('/')[0] !== '.git';

export const REPAIR_ID = /^rp-\d{8}-[0-9a-f]{8}$/;

export const BranchRestoreParamsSchema = z
  .object({
    to: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .optional(),
  })
  .strict();
export const NoParamsSchema = z.object({}).strict();
export const CleanStrayParamsSchema = z
  .object({
    paths: z
      .array(
        z
          .string()
          .min(1)
          .max(4000)
          .refine(isConfinedRelativePath, { message: 'not a path inside the worktree' }),
      )
      .max(200)
      .optional(),
  })
  .strict();
export const RemoveStaleLockParamsSchema = z.object({ lock: z.enum(REPAIR_LOCK_NAMES).optional() }).strict();
export const RemoveEmptyRefParamsSchema = z
  .object({
    ref: z
      .string()
      .max(250)
      .refine((r) => isSafeGitRef(r) && r.startsWith('refs/'), { message: 'not a safe full ref name' })
      .optional(),
  })
  .strict();
export const UndoParamsSchema = z.object({ id: z.string().regex(REPAIR_ID) }).strict();
/** reinstall-packages: from the committed lockfile, frozen and offline; `online` is accepted only to be refused clearly (no registry install in a repair). */
export const ReinstallPackagesParamsSchema = z.object({ online: z.boolean().optional() }).strict();
/** clear-stopped-shift: default is the one stopped shift the runner holds for the card. */
export const ClearStoppedShiftParamsSchema = z.object({ shift: z.string().uuid().optional() }).strict();
/** A check name (letters, digits, space and `_ . - /`, as suite names), never a command. */
export const RepairCheckNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _.\-/]*$/, { message: 'not a check name' });
export const RestartCheckParamsSchema = z.object({ check: RepairCheckNameSchema }).strict();

/** A check `restart-check` may run for a card, as the server lists it in the DevOps shift start (never E2E). */
export const RepairCheckSchema = z.object({
  name: z.string().max(60),
  kind: z.enum(['check', 'unit', 'pack']),
  /** The suite as the handoff checks run it; absent for the built-in assistant pack check. */
  suite: IntegrationSuiteSchema.optional(),
});
export type RepairCheck = z.infer<typeof RepairCheckSchema>;

export const RepairRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('branch-restore'), params: BranchRestoreParamsSchema }),
  z.object({ action: z.literal('worktree-reattach'), params: NoParamsSchema }),
  z.object({ action: z.literal('clean-stray-files'), params: CleanStrayParamsSchema }),
  z.object({ action: z.literal('remove-stale-lock'), params: RemoveStaleLockParamsSchema }),
  z.object({ action: z.literal('remove-empty-ref'), params: RemoveEmptyRefParamsSchema }),
  z.object({ action: z.literal('undo'), params: UndoParamsSchema }),
  z.object({ action: z.literal('list'), params: NoParamsSchema }),
  z.object({ action: z.literal('reinstall-packages'), params: ReinstallPackagesParamsSchema }),
  z.object({ action: z.literal('clear-stopped-shift'), params: ClearStoppedShiftParamsSchema }),
  z.object({ action: z.literal('restart-check'), params: RestartCheckParamsSchema }),
]);
export type RepairRequest = z.infer<typeof RepairRequestSchema>;

export const REPAIR_DECISIONS = ['done', 'nothing_to_do', 'refused', 'failed_rolled_back', 'failed'] as const;
export type RepairDecision = (typeof REPAIR_DECISIONS)[number];

/** The short state of a repair target, as audited (before and after). */
export const RepairStateSummarySchema = z.object({
  head: z.string().max(400),
  refs: z.record(z.string().max(300), z.string().max(64).nullable()),
  dirty: z.number().int().nonnegative(),
});
export type RepairStateSummary = z.infer<typeof RepairStateSummarySchema>;

/** The structured part of a `devops.audit` entry of kind `repair` (no local paths besides the backup id). */
export const RepairAuditSchema = z.object({
  id: z.string().regex(REPAIR_ID),
  action: z.string().max(60),
  params: z.record(z.string(), z.unknown()),
  dryRun: z.boolean().optional(),
  decision: z.enum(REPAIR_DECISIONS),
  card: z.object({ ref: z.string().max(60), projectKey: z.string().max(40) }),
  refusalRule: z.string().max(60).optional(),
  before: RepairStateSummarySchema.optional(),
  after: RepairStateSummarySchema.optional(),
  backupId: z.string().regex(REPAIR_ID).optional(),
  undoOf: z.string().regex(REPAIR_ID).optional(),
  /** Who ran it: DevOps (absent) or Ada through the server's `repair.run`, with the ground the server measured. */
  by: z.object({ kind: z.enum(['devops', 'ceo']), name: z.string().max(200).optional() }).optional(),
  ground: z.enum(['stuck', 'offline', 'devops_problem']).optional(),
});
export type RepairAudit = z.infer<typeof RepairAuditSchema>;

/** IPC method of `aom repair`. */
export const REPAIR_RPC = 'devops.repair';
/** IPC method of `aom repair status`: the result of a long repair running in the background. */
export const REPAIR_STATUS_RPC = 'devops.repair.status';
/** A server that stores kind `repair` audit rows. */
export const REPAIR_FEATURE = 'devops-repair:1';
