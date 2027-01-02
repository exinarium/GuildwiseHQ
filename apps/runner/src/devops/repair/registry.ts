import { NoParamsSchema, type RepairActionName } from '@aom/shared';
import { branchRestore } from './actions/branch-restore.ts';
import { cleanStrayFiles } from './actions/clean-stray-files.ts';
import { clearStoppedShift } from './actions/clear-stopped-shift.ts';
import { removeEmptyRef, removeStaleLock } from './actions/locks-and-refs.ts';
import { reinstallPackages } from './actions/reinstall-packages.ts';
import { restartCheck } from './actions/restart-check.ts';
import { undo } from './actions/undo.ts';
import { worktreeReattach } from './actions/worktree-reattach.ts';
import type { Refusal, RepairAction } from './types.ts';
import { refusal } from './words.ts';

/** `list`: read-only, answered by the service (the catalogue and this card's recent records). */
export const listAction: RepairAction<Record<string, never>> = {
  name: 'list',
  params: NoParamsSchema,
  summary: "list: the repair catalogue and this card's last 20 repair records",
  readOnly: true,
  plan: async () => ({ nothing: 'list' }),
  apply: async () => {},
  verify: async () => null,
};

// biome-ignore lint/suspicious/noExplicitAny: each action has its own params type
export const REPAIR_ACTIONS: ReadonlyMap<RepairActionName, RepairAction<any>> = new Map<
  RepairActionName,
  // biome-ignore lint/suspicious/noExplicitAny: each action has its own params type
  RepairAction<any>
>([
  ['branch-restore', branchRestore],
  ['worktree-reattach', worktreeReattach],
  ['clean-stray-files', cleanStrayFiles],
  ['remove-stale-lock', removeStaleLock],
  ['remove-empty-ref', removeEmptyRef],
  ['undo', undo],
  ['list', listAction],
  ['reinstall-packages', reinstallPackages],
  ['clear-stopped-shift', clearStoppedShift],
  ['restart-check', restartCheck],
]);

/**
 * The repairs Ada may run herself (through the server's `repair.run`). The runner's own copy: it never trusts the
 * server's list alone. `undo` only of a repair Ada ran.
 */
export const CEO_ALLOWED: ReadonlySet<RepairActionName> = new Set<RepairActionName>([
  'branch-restore',
  'worktree-reattach',
  'remove-stale-lock',
  'undo',
]);

export interface ParsedRepair {
  // biome-ignore lint/suspicious/noExplicitAny: each action has its own params type
  action: RepairAction<any>;
  params: Record<string, unknown>;
  dryRun: boolean;
}

/** Name and params, strictly: an unknown action or params that fail the action's schema are refused. */
export function parseRepairRequest(raw: unknown): ParsedRepair | { refused: Refusal; action: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as {
    action?: unknown;
    params?: unknown;
    dryRun?: unknown;
  };
  const name = typeof r.action === 'string' ? r.action : '';
  const action = REPAIR_ACTIONS.get(name as RepairActionName);
  if (!action)
    return { refused: refusal('unknown_action', name.slice(0, 60) || 'none'), action: name.slice(0, 60) };
  const p = action.params.safeParse(r.params ?? {});
  if (!p.success)
    return {
      refused: refusal(
        'bad_params',
        p.error.issues
          .map((i) => i.message)
          .join('; ')
          .slice(0, 300),
      ),
      action: name,
    };
  return { action, params: p.data as Record<string, unknown>, dryRun: r.dryRun === true };
}
