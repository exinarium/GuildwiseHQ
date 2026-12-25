import { withWorktreeHeld } from '../../adapters/sandbox-placeholders.ts';
import { withRepoLock } from '../../git/repo-lock.ts';
import { recentRepairAudit, writeRepairAudit } from './audit.ts';
import {
  backupDir,
  createBackup,
  newRepairId,
  pruneBackups,
  type RepairManifest,
  readManifest,
  restoreBackup,
  saveManifest,
} from './backup.ts';
import { CEO_ALLOWED, parseRepairRequest, REPAIR_ACTIONS } from './registry.ts';
import { captureState, type RepairState } from './state.ts';
import { busyRefusal, cloneHolders, otherHolders, planRefusal, resolveRepairTarget } from './target.ts';
import type { Refusal, RepairContext, RepairDeps, RepairPlan, RepairResult } from './types.ts';
import { refusal, undoHint } from './words.ts';

const HOLD_PREFIX = 'runner:repair:';

/**
 * Runs one named repair for the DevOps request's own card: parse, caller check, target refusals, repo lock and
 * worktree hold (busy re-check), card fence, plan, plan refusals, backup (fail: nothing runs), apply, verify (fail:
 * automatic restore), records, audit, report, fence restart.
 */
export interface RunRepairOptions {
  /** A long action wrote its backup and now runs its change (the rpc answers `started` then). */
  onStarted?: (id: string) => void;
}

export async function runRepair(
  deps: RepairDeps,
  raw: unknown,
  opts: RunRepairOptions = {},
): Promise<RepairResult> {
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
  if (deps.caller === 'ceo') {
    // Ada, through the server's `repair.run` (owner's Card 71): the runner's own list, the per-computer permission, and
    // `undo` only of her own repairs. The server already checked the ground; these checks never trust it alone.
    if (!CEO_ALLOWED.has(action.name)) return refused(action.name, refusal('not_for_ada'), params, dryRun);
    if (!deps.adaAllowed?.()) return refused(action.name, refusal('permission_off'), params, dryRun);
    if (undoOf && readManifest(deps.dataDir, undoOf)?.by?.kind !== 'ceo')
      return refused(action.name, refusal('not_own_repair', undoOf), params, dryRun);
  } else if (!deps.isDevops) return refused(action.name, refusal('not_devops'), params, dryRun);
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
  // a stopped shift's own leftover hold does not count as "a shift works here" (clear-stopped-shift only)
  const except = new Set(action.busyExcept ? await action.busyExcept(deps, params) : []);
  const resolved = await resolveRepairTarget(deps, HOLD_PREFIX, except);
  if ('refused' in resolved) return refused(action.name, resolved.refused, params, dryRun);
  const target = resolved.target;
  const abort = new AbortController();
  const ctx: RepairContext = { deps, target, id, signal: abort.signal };
  // the card fence first, before this repair holds the worktree (a held worktree is skipped by the fence): a hand edit
  // DevOps made in a card worktree is reverted as always, and the repair is refused, so it can never hide one
  if (deps.fenceCheck) {
    const fence = await deps.fenceCheck();
    if (fence) return refused(action.name, refusal('fence', fence), params, dryRun);
  }
  type Prepared = {
    plan: RepairPlan;
    before: RepairState;
    manifest: RepairManifest;
  };
  // plan, refusals and backup: always under the clone lock and the worktree hold
  const prepare = async (): Promise<RepairResult | Prepared> => {
    // busy again, inside the lock and this repair's own hold (the one repair hold not counted): a long repair keeps
    // only its worktree hold after its backup, so a second repair here is refused while it still runs
    const busy = otherHolders(target.worktree, HOLD_PREFIX, except, 1);
    if (
      except.size ? deps.cardShiftActive?.(target.card.ref, except) : deps.cardShiftActive?.(target.card.ref)
    )
      return refused(
        action.name,
        refusal('shift_holds_worktree', busy.join(', ') || target.card.ref),
        params,
        dryRun,
      );
    if (busy.length > 0)
      return refused(action.name, busyRefusal(busy, HOLD_PREFIX, target.card.ref), params, dryRun);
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
    let manifest: RepairManifest;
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
    if (action.backupExtra || action.undoable) {
      let extra: Record<string, unknown> | undefined;
      if (action.backupExtra) {
        try {
          extra = await action.backupExtra(ctx, plan, backupDir(deps.dataDir, id));
        } catch (e) {
          // the action's own backup puts back what it already moved before it throws
          return refused(action.name, refusal('backup_failed', (e as Error).message), params, dryRun);
        }
      }
      manifest = {
        ...manifest,
        ...(extra ? { extra } : {}),
        ...(action.undoable ? { notUndoable: action.undoable.reason } : {}),
      };
      saveManifest(deps.dataDir, manifest);
    }
    return { plan, before, manifest };
  };
  // apply, verify (automatic rollback), records and report
  const act = async ({ plan, before, manifest }: Prepared): Promise<RepairResult> => {
    const backupPath = backupDir(deps.dataDir, id);
    let failure: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = (async () => {
        await action.apply(ctx, plan);
        return action.verify(ctx, plan);
      })();
      failure = action.long
        ? await Promise.race([
            work,
            new Promise<string>((resolve) => {
              timer = setTimeout(() => {
                abort.abort();
                resolve(`it ran out of its ${Math.round(action.long!.budgetMs / 60_000)} min budget`);
              }, action.long!.budgetMs);
            }),
          ])
        : await work;
    } catch (e) {
      failure = (e as Error).message;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (failure) {
      const left = await restoreBackup(deps.dataDir, manifest, target, deps.dataDir);
      if (action.restoreExtra && manifest.extra)
        left.push(...(await action.restoreExtra(ctx, manifest.extra)));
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
    const report = `${target.card.ref}: ${plan.describe}.${action.undoable ? '' : ` ${undoHint(id)}`}`;
    return finish(
      { id, action: action.name, decision: 'done', report, before, after, backupPath },
      params,
      dryRun,
      undoOf,
    );
  };
  const isResult = (r: RepairResult | Prepared): r is RepairResult => 'decision' in r;
  // every run that entered the hold restarts the fence after the release, whatever it decided: the hold marks the
  // worktree as used, and a fence that kept skipping it would hide later hand edits (a dry run is enough for that)
  let entered = false;
  let result: RepairResult;
  try {
    if (!action.long) {
      result = await withRepoLock(target.clone, () =>
        withWorktreeHeld(target.worktree, `repair:${action.name}`, async (): Promise<RepairResult> => {
          entered = true;
          const p = await prepare();
          return isResult(p) ? p : act(p);
        }),
      );
    } else {
      // a long action holds the clone only for its plan and backup, and the worktree until it ends
      result = await withWorktreeHeld(target.worktree, `repair:${action.name}`, async () => {
        entered = true;
        const p = await withRepoLock(target.clone, prepare);
        if (isResult(p)) return p;
        // marked as running on disk: a runner that stops in the middle leaves the mark, and undo then puts it back
        saveManifest(deps.dataDir, { ...p.manifest, running: true });
        opts.onStarted?.(id);
        try {
          return await act(p);
        } finally {
          const m = readManifest(deps.dataDir, id);
          if (m?.running) {
            const { running: _, ...rest } = m;
            saveManifest(deps.dataDir, rest);
          }
        }
      });
    }
  } finally {
    if (entered) await deps.fenceRefresh?.().catch(() => {});
  }
  if (result.decision === 'done' || result.decision === 'failed_rolled_back' || result.decision === 'failed')
    await deps.comment?.(result.report).catch(() => {});
  return result;
}
