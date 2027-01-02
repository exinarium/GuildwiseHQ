import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClearStoppedShiftParamsSchema } from '@aom/shared';
import type { z } from 'zod';
import { worktreeHolders } from '../../../adapters/sandbox-placeholders.ts';
import type { RepairAction, RepairDeps } from '../types.ts';
import { refusal } from '../words.ts';
import { saveReport } from './reinstall-packages.ts';

type P = z.infer<typeof ClearStoppedShiftParamsSchema>;

export const CLEAR_NOT_UNDOABLE =
  "clear-stopped-shift cannot be undone: the shift's processes were already gone, and restoring its record would only make the runner resume a shift the server has released, or bring back the hold that blocked the card. Nothing in the worktree or branch was changed; the card starts a new shift.";

/** The one shift this request is about: the named one, or the only stopped one the runner holds for the card. */
function targetShift(deps: RepairDeps, p: P): { id: string } | { none: true } | { many: string[] } {
  if (p.shift) return { id: p.shift };
  const stopped = deps.card && deps.shifts ? deps.shifts.stoppedShifts(deps.card.ref) : [];
  if (stopped.length === 0) return { none: true };
  if (stopped.length > 1) return { many: stopped };
  return { id: stopped[0] as string };
}

/** Clears what a stopped shift of the card left (its runner record, holds, processes the runner started for it). */
export const clearStoppedShift: RepairAction<P> = {
  name: 'clear-stopped-shift',
  params: ClearStoppedShiftParamsSchema,
  summary:
    'clear-stopped-shift [--shift <id>]: clear what a stopped shift of this card left, so the card can start a new shift (never a running one)',
  undoable: { reason: CLEAR_NOT_UNDOABLE },
  // only the target shift's own hold, and only once it is proven stopped, is not "a shift works in the folder"
  async busyExcept(deps, p) {
    if (!deps.shifts) return [];
    const t = targetShift(deps, p);
    if (!('id' in t)) return [];
    return deps.shifts.stopEvidence(t.id).stopped ? [t.id] : [];
  },
  async plan(ctx, p) {
    const shifts = ctx.deps.shifts;
    if (!shifts) return { refused: refusal('unsupported', 'this runner cannot clear shifts') };
    const t = targetShift(ctx.deps, p);
    if ('none' in t) return { nothing: `no stopped shift of ${ctx.target.card.ref} is left on this runner` };
    if ('many' in t)
      return {
        refused: refusal('bad_params', `several stopped shifts, name one with --shift: ${t.many.join(', ')}`),
      };
    const ev = shifts.stopEvidence(t.id);
    if (!ev.stopped) return { refused: refusal('shift_running', ev.why) };
    if (ev.kind !== 'card') return { refused: refusal('not_card_shift', `${t.id} is a ${ev.kind} shift`) };
    if (ev.cardRef !== ctx.target.card.ref || (ev.projectKey && ev.projectKey !== ctx.target.card.projectKey))
      return { refused: refusal('other_project', `${t.id} is a shift of ${ev.cardRef}`) };
    return {
      touches: { refs: [], head: false, index: false, worktreeFiles: false, files: [] },
      describe: `clear stopped shift ${t.id} of ${ctx.target.card.ref} (${ev.leftovers.join(', ') || 'nothing left'})`,
      data: { shiftId: t.id, leftovers: ev.leftovers, record: ev.record },
    };
  },
  async backupExtra(_ctx, plan, dir) {
    // the shift's record as evidence: private data, written by the action itself, never sent
    const d = plan.data as { shiftId: string; leftovers: string[]; record: Record<string, unknown> };
    writeFileSync(join(dir, 'shift.json'), JSON.stringify(d, null, 2), { mode: 0o600 });
    return { shiftId: d.shiftId, leftovers: d.leftovers };
  },
  async apply(ctx, plan) {
    const id = (plan.data as { shiftId: string }).shiftId;
    const r = (ctx.deps.shifts as NonNullable<RepairDeps['shifts']>).clearStopped(id);
    if ('running' in r) throw new Error(`shift ${id} is still running: ${r.running}`);
    (plan.data as { cleared?: string[] }).cleared = r.cleared;
  },
  async verify(ctx, plan) {
    const id = (plan.data as { shiftId: string }).shiftId;
    if (worktreeHolders(ctx.target.worktree).includes(id)) return `shift ${id} still holds the worktree`;
    if (ctx.deps.shifts?.stoppedShifts(ctx.target.card.ref).includes(id))
      return `shift ${id} is still listed`;
    if (ctx.deps.cardShiftActive?.(ctx.target.card.ref))
      return `a shift of ${ctx.target.card.ref} is still active`;
    return null;
  },
  async after(ctx, plan) {
    const d = plan.data as { shiftId: string; cleared?: string[] };
    plan.describe = `cleared stopped shift ${d.shiftId} of ${ctx.target.card.ref}: ${(d.cleared ?? []).join(', ') || 'nothing was left'}. The server releases the card's claim within about two heartbeats, then the card starts a new shift`;
    await saveReport(ctx, {
      shiftId: d.shiftId,
      cardRef: ctx.target.card.ref,
      cleared: d.cleared ?? [],
      claim: 'released by the server within about two heartbeats',
    });
  },
};
