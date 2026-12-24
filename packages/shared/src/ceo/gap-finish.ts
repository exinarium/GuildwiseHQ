import {
  type ChecklistItem,
  GAP_REASON_CLASSES,
  GAP_REASON_LABEL,
  type GapFinish,
  type GapReasonClass,
  isNeverRan,
  isSecurityItem,
  normaliseItemText,
} from '../cards/requirement-checklist.ts';

/**
 * The rules of the CEO's "finish with a gap" (owner's Card 71, point 4): a required item that is not met may be finished
 * only when it needs a real device or its check runs elsewhere anyway, with a reason in her own words. A security item or
 * a check that never ran needs a recorded check run first. Pure, so the server and the tests share one set of rules.
 */

/** A check run as the check-run service (Card 69) records it. */
export interface CheckRunRecord {
  id: string;
  cardId: string;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'cancelled';
  headSha: string | null;
  finishedAt: Date | null;
}

export const GAP_REASON_REFUSAL =
  'a gap may only be finished when it needs a real device or the check runs elsewhere anyway (reason class real_device or runs_elsewhere)';

/** Finish with a gap, refused: the missing list was added to, cut or reworded after the decider read it. */
export const GAP_LIST_CHANGED =
  'the gap list changed since it was checked (a gap was added, removed or changed): nothing was finished; look at the list again and decide on the new one';

/** Finish with a gap, refused: the decision does not name the list it was taken on. */
export const GAP_LIST_UNCONFIRMED =
  'this decision does not say which gap list it was taken on: nothing was finished; reload the item, look at the list again and decide';

export const CHECK_RUNS_UNAVAILABLE =
  'the check run (Card 69) is not available on this server yet, so a security criterion or a check that never ran cannot be finished with a gap; keep it open or leave it for the owner';

const isReasonClass = (v: string): v is GapReasonClass =>
  (GAP_REASON_CLASSES as readonly string[]).includes(v);

/** The label of an item in a refusal: "item 2 (Works offline)". */
const label = (n: number, m: ChecklistItem | undefined): string =>
  `item ${n}${m ? ` (${m.text.length > 60 ? `${m.text.slice(0, 57)}...` : m.text})` : ''}`;

/** The item needs a check run before it may be finished with a gap. */
export const gapNeedsCheckRun = (m: ChecklistItem, g: Pick<GapFinish, 'neverRan'>): boolean =>
  isSecurityItem(m) || isNeverRan(m) || g.neverRan === true;

/**
 * The first rule a set of gaps breaks (coverage, reason class, reason text, a check run named where one is needed), or
 * null. Check runs themselves are looked up by the server (`checkRunRefusal`).
 */
export function gapFinishRefusal(
  missing: readonly ChecklistItem[],
  gaps: readonly GapFinish[],
): string | null {
  if (missing.length === 0) return 'this decision lists no missing item';
  const seen = new Map<number, number>();
  for (const g of gaps) seen.set(g.item, (seen.get(g.item) ?? 0) + 1);
  const outOfRange = [...seen.keys()].filter((n) => n < 1 || n > missing.length);
  if (outOfRange.length)
    return `gap ${outOfRange.join(', ')} is out of range: this decision lists ${missing.length} missing item(s)`;
  const twice = [...seen.entries()].filter(([, c]) => c > 1).map(([n]) => n);
  if (twice.length) return `each missing item takes one gap entry; named more than once: ${twice.join(', ')}`;
  const uncovered = missing.map((m, i) => ({ m, n: i + 1 })).filter((x) => !seen.has(x.n));
  if (uncovered.length)
    return `every missing item needs a gap entry; without one: ${uncovered.map((x) => label(x.n, x.m)).join('; ')}`;
  for (const g of gaps) {
    const m = missing[g.item - 1] as ChecklistItem;
    if (!isReasonClass(g.reasonClass)) return `${label(g.item, m)}: ${GAP_REASON_REFUSAL}`;
    const reason = g.reason.trim();
    if (reason.length < 10)
      return `${label(g.item, m)}: give the reason in your own words (at least 10 characters)`;
    if (normaliseItemText(reason) === normaliseItemText(m.reason))
      return `${label(g.item, m)}: the reason repeats the finalize reason; give the reason in your own words`;
    if (gapNeedsCheckRun(m, g) && !g.checkRun) {
      const why = isSecurityItem(m) ? 'a security criterion' : 'a check that never ran';
      return `${label(g.item, m)} is ${why}: run it through the check run (Card 69) first and name the run (checkRun)`;
    }
  }
  return null;
}

/**
 * Why a recorded check run does not count for this gap, or null: it must belong to this card, have finished (passed or
 * failed), have finished after the gap was raised and, when both are known, be at the card's head.
 */
export function checkRunRefusal(
  run: CheckRunRecord | null,
  at: { runId: string; cardId: string; raisedAt: Date; headSha: string | null },
): string | null {
  if (!run) return `check run ${at.runId} was not found`;
  if (run.cardId !== at.cardId) return `check run ${at.runId} belongs to another card`;
  if (run.status !== 'passed' && run.status !== 'failed')
    return `check run ${at.runId} is ${run.status}: it did not finish, so the check did not run`;
  if (!run.finishedAt || run.finishedAt.getTime() <= at.raisedAt.getTime())
    return `check run ${at.runId} finished before this gap was raised: run it again`;
  if (run.headSha && at.headSha && run.headSha !== at.headSha)
    return `check run ${at.runId} ran at another commit than the card's head: run it again`;
  return null;
}

/** One line of the daily report section "Finished with a gap". */
export interface GapFinishEntry {
  cardRef: string;
  cardTitle: string;
  itemKind: 'requirement' | 'acceptance';
  itemText: string;
  reasonClass: GapReasonClass | null;
  reason: string;
  checkRun: { id: string; status: string } | null;
  decidedBy: 'owner' | 'ceo';
}

export const GAP_SECTION_HEADING = '## Finished with a gap';
export const GAP_SECTION_EMPTY = 'No card was finished with a gap in the last 24 hours.';

/** The thread / report wording of one gap: `needs a real device. <reason>. Check run <id> (failed).` */
export function gapReasonText(e: Pick<GapFinishEntry, 'reasonClass' | 'reason' | 'checkRun'>): string {
  const cls = e.reasonClass ? `${GAP_REASON_LABEL[e.reasonClass]}. ` : '';
  const reason = e.reason.trim().replace(/[.\s]+$/, '');
  const run = e.checkRun ? ` Check run ${e.checkRun.id} (${e.checkRun.status}).` : '';
  return `${cls}${reason}.${run}`;
}

/** The daily report section. Always present: with no entries it says so. */
export function renderGapSection(entries: readonly GapFinishEntry[]): string {
  const body = entries.length
    ? entries
        .map(
          (e) =>
            `- ${e.cardRef} (${e.cardTitle}): ${e.itemKind === 'acceptance' ? 'acceptance criterion' : 'requirement'} "${e.itemText}": ${gapReasonText(e)} Decided by ${e.decidedBy === 'ceo' ? 'Ada' : 'you'}.`,
        )
        .join('\n')
    : GAP_SECTION_EMPTY;
  return `${GAP_SECTION_HEADING}\n${body}`;
}
