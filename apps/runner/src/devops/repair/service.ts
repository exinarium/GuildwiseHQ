import { withWorktreeHeld } from '../../adapters/sandbox-placeholders.ts';
import { withRepoLock } from '../../git/repo-lock.ts';
import { recentRepairAudit, writeRepairAudit } from './audit.ts';
import {
  backupDir,
  createBackup,
  newRepairId,
  pruneBackups,
  readManifest,
  restoreBackup,
  saveManifest,
} from './backup.ts';
import { parseRepairRequest, REPAIR_ACTIONS } from './registry.ts';
import { captureState, type RepairState } from './state.ts';
import { cloneHolders, otherHolders, planRefusal, resolveRepairTarget } from './target.ts';
import type { Refusal, RepairContext, RepairDeps, RepairPlan, RepairResult } from './types.ts';
import { refusal, undoHint } from './words.ts';

const HOLD_PREFIX = 'runner:repair:';

/**
 * Runs one named repair for the DevOps request's own card: parse, caller check, target refusals, repo lock and
 * worktree hold (busy re-check), card fence, plan, plan refusals, backup (fail: nothing runs), apply, verify (fail:
 * automatic restore), records, audit, report, fence restart.
 */
export async function runRepair(deps: RepairDeps, raw: unknown): Promise<RepairResult> {
  const now = () => deps.now?.() ?? Date.now();
  const id = newRepairId(now());
  const parsed = parseRepairRequest(raw);
  const finish = (
    r: RepairResult,
    params: Record<string, unknown>,
    dryRun: boolean,
    undoOf: string | null,
  ) => {
    writeRepairAudit(deps, r, params, dryRun, undoOf);
    return r;
  };
  const refused = (
    action: string,
    rf: Refusal,
    params: Record<string, unknown>,
    dryRun: boolean,
  ): RepairResult =>
    finish(
      { id, action, decision: 'refused', refusal: rf, report: `Refused (${rf.rule}): ${rf.text}` },
      params,
      dryRun,
      null,
    );
  if ('refused' in parsed) return refused(parsed.action, parsed.refused, {}, false);
  const { action, params, dryRun } = parsed;
  const undoOf = action.name === 'undo' ? (params.id as string) : null;
  if (!deps.isDevops) return refused(action.name, refusal('not_devops'), params, dryRun);
  if (deps.readOnlyScan && !action.readOnly && !dryRun)
    return refused(action.name, refusal('not_devops'), params, dryRun);
  if (action.name === 'list') {
    const lines = [...REPAIR_ACTIONS.values()].map((a) => `- ${a.summary}`);
    const recent = deps.card ? recentRepairAudit(deps.dataDir, deps.card.ref) : [];
    const report = [
      'Repair actions:',
      ...lines,
      ...(recent.length
        ? ['Recent repairs of this card:', ...recent.map((r) => `- ${r.id} ${r.action} ${r.decision}`)]
        : []),
    ].join('\n');
    return { id, action: 'list', decision: 'nothing_to_do', report };
  }
  const resolved = await resolveRepairTarget(deps, HOLD_PREFIX);
  if ('refused' in resolved) return refused(action.name, resolved.refused, params, dryRun);
  const target = resolved.target;
  const ctx: RepairContext = { deps, target, id };
  // the card fence first, before this repair holds the worktree (a held worktree is skipped by the fence): a hand edit
  // DevOps made in a card worktree is reverted as always, and the repair is refused, so it can never hide one
  if (deps.fenceCheck) {
    const fence = await deps.fenceCheck();
    if (fence) return refused(action.name, refusal('fence', fence), params, dryRun);
  }
  // every run that entered the hold restarts the fence after the release, whatever it decided: the hold marks the
  // worktree as used, and a fence that kept skipping it would hide later hand edits (a dry run is enough for that)
  let entered = false;
  let result: RepairResult;
  try {
    result = await withRepoLock(target.clone, () =>
      withWorktreeHeld(target.worktree, `repair:${action.name}`, async (): Promise<RepairResult> => {
        entered = true;
        // busy again, inside the lock
        const busy = otherHolders(target.worktree, HOLD_PREFIX);
        if (busy.length > 0 || deps.cardShiftActive?.(target.card.ref))
          return refused(
            action.name,
            refusal('shift_holds_worktree', busy.join(', ') || target.card.ref),
            params,
            dryRun,
          );
        const planned = await action.plan(ctx, params);
        if ('refused' in planned) return refused(action.name, planned.refused, params, dryRun);
        if ('nothing' in planned)
          return finish(
            {
              id,
              action: action.name,
              decision: 'nothing_to_do',
              report: `Nothing to do: ${planned.nothing}.`,
            },
            params,
            dryRun,
            undoOf,
          );
        const plan: RepairPlan = planned;
        const common =
          plan.touches.files.some(
            (f) => f.startsWith(`${target.common}/`) && !f.startsWith(`${target.admin}/`),
          ) || plan.touches.refs.some((r) => r !== target.branchRef);
        const rf = planRefusal(deps, target, plan, id, {
          anyRef: action.name === 'remove-empty-ref' || action.name === 'undo',
          ownHoldPrefix: HOLD_PREFIX,
          commonHeldBy: common ? await cloneHolders(target, HOLD_PREFIX) : [],
        });
        if (rf) return refused(action.name, rf, params, dryRun);
        if (dryRun)
          return finish(
            {
              id,
              action: action.name,
              decision: 'nothing_to_do',
              report: `Dry run: would ${plan.describe}.`,
            },
            params,
            dryRun,
            undoOf,
          );
        const before = await captureState(target, plan.touches, deps.dataDir);
        // retention first (30 days / 2 GB): never this repair's own backup, which is written next
        await pruneBackups(deps.dataDir, now());
        let manifest: Awaited<ReturnType<typeof createBackup>>;
        try {
          manifest = await createBackup({
            dataDir: deps.dataDir,
            id,
            action: action.name,
            params,
            target,
            by: deps.by,
            ...(deps.orgId ? { orgId: deps.orgId } : {}),
            touches: plan.touches,
            before,
            tipBefore: deps.tips?.latest(target.repoKey, target.branchRef) ?? null,
            at: new Date(now()).toISOString(),
          });
        } catch (e) {
          return refused(action.name, refusal('backup_failed', (e as Error).message), params, dryRun);
        }
        const backupPath = backupDir(deps.dataDir, id);
        let failure: string | null = null;
        try {
          await action.apply(ctx, plan);
          failure = await action.verify(ctx, plan);
        } catch (e) {
          failure = (e as Error).message;
        }
        if (failure) {
          const left = await restoreBackup(deps.dataDir, manifest, target, deps.dataDir);
          const decision = left.length ? 'failed' : 'failed_rolled_back';
          return finish(
            {
              id,
              action: action.name,
              decision,
              report:
                decision === 'failed'
                  ? `Failed: ${failure}. The rollback did not restore everything (${left.join('; ')}); backup ${id} is kept for the owner.`
                  : `Failed: ${failure}. Everything was put back as it was.`,
              before,
              backupPath,
            },
            params,
            dryRun,
            undoOf,
          );
        }
        await action.after?.(ctx, plan);
        const after: RepairState = await captureState(target, plan.touches, deps.dataDir);
        // a moved card branch is recorded, so Rule D accepts it at finalize
        const tipAfter = after.refs[target.branchRef];
        const tipBefore = before.refs[target.branchRef];
        if (tipAfter && tipAfter !== tipBefore && action.name !== 'undo')
          deps.tips?.record(target.repoKey, target.branchRef, tipAfter, 'repair');
        // the move is part of the runner's chain for this card (a read-only shift then accepts it)
        if (tipAfter && tipBefore && tipAfter !== tipBefore)
          deps.moves?.record({
            repo: target.repoKey,
            branch: target.card.branch,
            cardRef: target.card.ref,
            from: tipBefore,
            to: tipAfter,
            kind: 'repair',
            why: `repair ${id} (${action.name})`,
          });
        const m = readManifest(deps.dataDir, id);
        if (m) saveManifest(deps.dataDir, { ...m, after, ...(undoOf ? { undoOf } : {}) });
        const report = `${target.card.ref}: ${plan.describe}. ${undoHint(id)}`;
        return finish(
          { id, action: action.name, decision: 'done', report, before, after, backupPath },
          params,
          dryRun,
          undoOf,
        );
      }),
    );
  } finally {
    if (entered) await deps.fenceRefresh?.().catch(() => {});
  }
  if (result.decision === 'done' || result.decision === 'failed_rolled_back' || result.decision === 'failed')
    await deps.comment?.(result.report).catch(() => {});
  return result;
}
