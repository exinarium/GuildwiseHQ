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
  /** The reviewer or BA marks a security criterion (only makes the gap rules stricter). */
  security: z.boolean().optional(),
  /** No test, run or manual check exercised this item (only makes the gap rules stricter). */
  neverRan: z.boolean().optional(),
  /** The test files that prove this item (`aom test run` runs them). */
  tests: z.array(z.string().min(1).max(300)).max(10).optional(),
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

/**
 * The only two reasons a card may be finished with an unmet required item by the CEO: the gap needs a real device, or
 * its check runs elsewhere anyway.
 */
export const GAP_REASON_CLASSES = ['real_device', 'runs_elsewhere'] as const;
export const GapReasonClass = z.enum(GAP_REASON_CLASSES);
export type GapReasonClass = z.infer<typeof GapReasonClass>;
export const GAP_REASON_LABEL: Record<GapReasonClass, string> = {
  real_device: 'needs a real device',
  runs_elsewhere: 'runs elsewhere anyway',
};

/** Words that make an item a security criterion (the card tag `[security]` matches too). */
export const SECURITY_WORDING =
  /\b(security|secure|secrets?|credentials?|tokens?|passwords?|passkeys?|auth|authentication|authori[sz]ation|permissions?|privileges?|rights|access control|owner only|owner's|sandbox|escape|injection|xss|csrf|ssrf|encrypt\w*|signature|signing|vulnerab\w*|exploit\w*|leak\w*|untrusted|redact\w*|mask\w*)\b/i;

/** Words in a finalize reason that say the item's check never ran. */
export const NEVER_RAN_WORDING =
  /\b(never ran|not run|did not run|didn't run|was not run|not (been )?(tested|verified|checked|exercised)|untested|unverified|could not (run|test|verify)|skipped|no (test|check|run))\b/i;

/** A security criterion: the flag OR the wording. Nothing can unmark it (fails closed). */
export const isSecurityItem = (i: Pick<ChecklistItem, 'text' | 'security'>): boolean =>
  i.security === true || SECURITY_WORDING.test(i.text);

/** A check that never ran: the flag, a deferred item (not delivered), or the wording of its reason. */
export const isNeverRan = (i: Pick<ChecklistItem, 'verdict' | 'reason' | 'neverRan'>): boolean =>
  i.neverRan === true || i.verdict === 'deferred' || NEVER_RAN_WORDING.test(i.reason);

/** One gap the CEO finishes with, per missing item (1-based index into the Desk item's `missing`). */
export const GapFinishSchema = z.object({
  item: z.number().int().min(1).max(60),
  /** Kept a plain string on the wire, so a wrong class is refused with its reason, not a parse error. */
  reasonClass: z.string().trim().min(1).max(40),
  reason: z.string().trim().max(1000),
  neverRan: z.boolean().optional(),
  checkRun: z.string().trim().min(1).max(64).optional(),
});
export type GapFinish = z.infer<typeof GapFinishSchema>;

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
