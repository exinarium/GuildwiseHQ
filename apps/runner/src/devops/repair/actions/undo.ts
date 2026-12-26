import { UndoParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { type RepairManifest, readManifest, restoreBackup, saveManifest } from '../backup.ts';
import { repairJobRunning } from '../jobs.ts';
import { captureState, stateDiff } from '../state.ts';
import type { RepairAction } from '../types.ts';
import { refusal } from '../words.ts';

type P = z.infer<typeof UndoParamsSchema>;

/** Reverses a repair from its backup; refused when anything changed since. Itself backed up, so it can be undone. */
export const undo: RepairAction<P> = {
  name: 'undo',
  params: UndoParamsSchema,
  summary: 'undo --id <audit id>: put back exactly what a repair changed, from its backup',
  async plan(ctx, p) {
    const m = readManifest(ctx.deps.dataDir, p.id);
    if (!m) return { refused: refusal('expired', p.id) };
    if (
      m.card.ref !== ctx.target.card.ref ||
      m.repoKey !== ctx.target.repoKey ||
      (m.orgId ?? null) !== (ctx.deps.orgId ?? null)
    )
      return { refused: refusal('other_project', `${p.id} belongs to another card`) };
    if (m.notUndoable) return { refused: refusal('cannot_undo', m.notUndoable) };
    if (m.undoneBy) return { refused: refusal('already_undone', `by ${m.undoneBy}`) };
    // a long repair the runner stopped in the middle of (it never recorded its end state): its backup is put back as is
    const interrupted = !m.after && m.running === true && !repairJobRunning(m.id);
    if (!m.after && m.running && !interrupted) return { refused: refusal('repair_running', p.id) };
    if (!m.after && !interrupted) return { refused: refusal('not_undoable', p.id) };
    if (m.after) {
      const now = await captureState(ctx.target, m.touches, ctx.deps.dataDir);
      const diff = stateDiff(m.after, now);
      if (diff.length) return { refused: refusal('changed_since', diff.join('; ')) };
    }
    if (interrupted)
      return {
        touches: m.touches,
        describe: `undo ${p.id} (${m.action}, cut short when the runner stopped): put back what it moved aside and ${m.files.length} file(s)`,
        data: { manifestId: p.id },
      };
    return {
      touches: m.touches,
      describe: `undo ${p.id} (${m.action}): put back ${Object.keys(m.before.refs).length} ref(s), ${m.files.length} file(s)${m.touches.head ? ', HEAD' : ''}`,
      data: { manifestId: p.id },
    };
  },
  async apply(ctx, plan) {
    const m = readManifest(
      ctx.deps.dataDir,
      (plan.data as { manifestId: string }).manifestId,
    ) as RepairManifest;
    // the action's own backup first (folders it moved aside), then the generic one
    if (m.extra) {
      const { REPAIR_ACTIONS } = await import('../registry.ts');
      const own = REPAIR_ACTIONS.get(m.action as never);
      if (own?.restoreExtra) {
        const missing = await own.restoreExtra(ctx, m.extra);
        if (missing.length) throw new Error(missing.join('; '));
      }
    }
    const left = await restoreBackup(ctx.deps.dataDir, m, ctx.target, ctx.deps.dataDir);
    if (left.length) throw new Error(left.join('; '));
    const ref = ctx.target.branchRef;
    if (ctx.deps.tips && ref in m.before.refs) {
      const before = m.before.refs[ref];
      if (m.tipBefore)
        ctx.deps.tips.record(m.tipBefore.repo, ref, m.tipBefore.sha, m.tipBefore.how, m.tipBefore.pushed);
      else if (before) ctx.deps.tips.record(ctx.target.repoKey, ref, before, 'repair');
    }
  },
  async verify(ctx, plan) {
    const m = readManifest(
      ctx.deps.dataDir,
      (plan.data as { manifestId: string }).manifestId,
    ) as RepairManifest;
    const now = await captureState(ctx.target, m.touches, ctx.deps.dataDir);
    const diff = stateDiff(m.before, now);
    return diff.length ? diff.join('; ') : null;
  },
  async after(ctx, plan) {
    const m = readManifest(
      ctx.deps.dataDir,
      (plan.data as { manifestId: string }).manifestId,
    ) as RepairManifest;
    const { running: _, ...rest } = m;
    saveManifest(ctx.deps.dataDir, { ...rest, undoneBy: ctx.id });
  },
};
