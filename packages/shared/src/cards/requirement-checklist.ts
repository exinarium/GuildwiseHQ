import { z } from 'zod';

/**
 * The requirement checklist (GWP-114): before a card is finalized, the reviewer and the BA list every requirement and
 * acceptance criterion of the card with a verdict. The server reads it at finalize and refuses to finish a card that
 * would skip a required item without the owner's agreement.
 */
export const ChecklistVerdict = z.enum(['met', 'not_met', 'deferred']);
export type ChecklistVerdict = z.infer<typeof ChecklistVerdict>;
export const ChecklistClass = z.enum(['required', 'optional']);
export type ChecklistClass = z.infer<typeof ChecklistClass>;

export const ChecklistItemSchema = z.object({
  kind: z.enum(['requirement', 'acceptance']),
  /** The item as the card words it. */
  text: z.string().trim().min(1).max(500),
  class: ChecklistClass,
  verdict: ChecklistVerdict,
  reason: z.string().trim().min(1).max(500),
  /** `deferred` only: the Desk item or ledger entry id of the owner's agreement. */
  agreement: z.string().max(64).optional(),
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const RequirementChecklistSchema = z.object({
  items: z.array(ChecklistItemSchema).min(1).max(60),
});
export type RequirementChecklist = z.infer<typeof RequirementChecklistSchema>;

/** Wording that lets an item count as optional. */
export const OPTIONAL_WORDING = /\b(if possible|nice to have|optional|where feasible)\b/i;

/**
 * An item is optional only when the agent says so AND the card's own text has optional wording. An agent cannot
 * avoid the gate by labelling a required item optional ("add an optional flag" stays required).
 */
export const effectiveClass = (item: Pick<ChecklistItem, 'class' | 'text'>): ChecklistClass =>
  item.class === 'optional' && OPTIONAL_WORDING.test(item.text) ? 'optional' : 'required';

export const normaliseItemText = (t: string): string => t.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The required items finalize would skip: required and `not_met`, or `deferred` without agreement.
 * `agreedTexts`: normalised texts the owner already agreed to finish without. `agreedRefs`: the agreement ids the
 * server verified (answered by a person on this card).
 */
export function missingRequired(
  items: readonly ChecklistItem[],
  agreedTexts: ReadonlySet<string> = new Set(),
  agreedRefs: ReadonlySet<string> = new Set(),
): ChecklistItem[] {
  return items.filter((i) => {
    if (effectiveClass(i) !== 'required') return false;
    if (i.verdict === 'met') return false;
    if (agreedTexts.has(normaliseItemText(i.text))) return false;
    if (i.verdict === 'deferred' && i.agreement && agreedRefs.has(i.agreement)) return false;
    return true;
  });
}

const cut = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 3).trimEnd()}...`);

/**
 * The longest Desk item title: a rewritten open item goes through DeskItemUpdated, whose title is
 * limited to 280 characters, so the title never grows past that.
 */
export const REQUIREMENT_GAP_TITLE_MAX = 280;

/** The Desk item title: "<ref> would finish without: <requirement(s)>. Finish anyway, or keep it open?" */
export function requirementGapTitle(ref: string, missing: readonly ChecklistItem[]): string {
  const shown: string[] = [];
  const head = `${ref} would finish without: `;
  const tail = '. Finish anyway, or keep it open?';
  const more = (n: number): string => (n > 0 ? ` (and ${n} more)` : '');
  for (const m of missing) {
    const next = [...shown, cut(m.text, 120)];
    const len =
      head.length + next.join('; ').length + more(missing.length - next.length).length + tail.length;
    if (shown.length > 0 && len > REQUIREMENT_GAP_TITLE_MAX) break;
    shown.push(cut(m.text, 120));
  }
  const rest = missing.length - shown.length;
  const title = `${head}${shown.join('; ')}${more(rest)}${tail}`;
  if (title.length <= REQUIREMENT_GAP_TITLE_MAX) return title;
  // Only the first item is ever over the limit (a very long card ref): shorten it to fit.
  const room = REQUIREMENT_GAP_TITLE_MAX - head.length - more(rest).length - tail.length;
  const first = room >= 4 ? cut(shown[0] ?? '', room) : '';
  return `${head}${first}${more(rest)}${tail}`.slice(0, REQUIREMENT_GAP_TITLE_MAX);
}
