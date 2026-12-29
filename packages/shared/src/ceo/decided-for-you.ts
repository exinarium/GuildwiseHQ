import { z } from 'zod';
import { CompensationResultSchema } from './compensation.ts';

/** "Decided for you" and "Handled by the team" (GW2-07 4.2, 4.3 and the glossary in section 13): words, links, text. */

export const DECIDED_FOR_YOU = {
  heading: 'Decided for you',
  sub: 'What Ada decided in the last 24 hours that would have come to you. Correct anything you would have done differently.',
  empty: 'Ada decided nothing for you yesterday.',
  correct: 'Correct this',
  showChange: 'Show the change',
  undo: 'Undo it',
  doInstead: 'Do this instead: ',
  remember: 'Just remember for next time',
  willRemember: 'Ada will remember: ',
  cantUndoChip: "Can't be undone",
  cantUndoLead: "This can't be undone. Tell Ada what you would have done; Ada will do that next time.",
  handledHeading: 'Handled by the team',
} as const;

/** The CEO's name when the organization has not given its CEO another name. */
export const DEFAULT_CEO_NAME = 'Ada';

/** The CEO's real name in place of the whole word "Ada" (never inside a word such as "Adapter"). */
export const withCeoName = (s: string, name: string): string => (name ? s.replace(/\bAda\b/g, name) : s);

export const DecidedSubjectSchema = z.object({
  kind: z.string(),
  id: z.string(),
  label: z.string(),
  cardRef: z.string().nullable(),
});
export const DecidedChangeSchema = z.object({
  kind: z.enum(['card_diff', 'commit', 'pull_request', 'design_report']),
  cardId: z.string().nullable(),
  cardRef: z.string().nullable(),
  sha: z.string().nullable(),
  url: z.string().nullable(),
});
export const DecidedEntrySchema = z.object({
  decisionId: z.uuid(),
  at: z.string(),
  what: z.string(),
  why: z.string(),
  basis: z.enum(['level', 'switch', 'go_with_recommendations', 'handover', 'policy']),
  level: z.enum(['hands_off', 'check_ins', 'hands_on']),
  reversible: z.boolean(),
  actionId: z.string().nullable(),
  undoable: z.boolean(),
  undone: z.boolean(),
  corrected: z.boolean(),
  /** The way back the owner took when correcting it (a revert card, the previous release, a new hire). */
  compensation: CompensationResultSchema.nullable().optional(),
  subject: DecidedSubjectSchema.nullable(),
  change: DecidedChangeSchema.nullable(),
  /** "Do this instead": the other answers of the question (answers only). */
  instead: z.array(
    z.object({ label: z.string(), action: z.string(), params: z.record(z.string(), z.unknown()) }),
  ),
});
export type DecidedEntry = z.infer<typeof DecidedEntrySchema>;
export type DecidedSubject = z.infer<typeof DecidedSubjectSchema>;
export type DecidedChange = z.infer<typeof DecidedChangeSchema>;

export interface HandledEntry {
  decisionId: string;
  at: string;
  what: string;
  subject: DecidedSubject | null;
  change: DecidedChange | null;
}
export interface DecidedSection {
  decided: DecidedEntry[];
  handled: { entries: HandledEntry[]; more: number; moreWhat: string };
}

const LEVEL_WORDS = { hands_off: 'hands-off', check_ins: 'check-ins', hands_on: 'hands-on' } as const;

/**
 * The small line under an entry: why the decision was the CEO's, named by `ceoName` (Ada when none is given). Null for
 * a plain policy decision.
 */
export function chipText(
  e: {
    basis: DecidedEntry['basis'];
    level: DecidedEntry['level'];
    handedAt?: string | null;
  },
  ceoName = '',
): string | null {
  const name = ceoName.trim() || DEFAULT_CEO_NAME;
  switch (e.basis) {
    case 'level':
      return `Your level: ${LEVEL_WORDS[e.level]}`;
    case 'switch':
      return `Your switch: ${name} decides`;
    case 'go_with_recommendations':
      return 'Go with your recommendations';
    case 'handover': {
      if (!e.handedAt) return `Handed to ${name}`;
      const d = new Date(e.handedAt);
      return Number.isNaN(d.getTime())
        ? `Handed to ${name}`
        : `Handed to ${name} on ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`;
    }
    default:
      return null;
  }
}

/** Where "Show the change" goes: a PR (https only), a card's diff at the decided commit, or what the decision touched. */
export function changeHref(e: {
  subject: DecidedSubject | null;
  change: DecidedChange | null;
}): string | null {
  const c = e.change;
  if (c) {
    if (c.kind === 'pull_request') return c.url && /^https:\/\//i.test(c.url) ? c.url : null;
    const ref = c.cardRef ?? e.subject?.cardRef ?? null;
    if (ref && (c.kind === 'card_diff' || c.kind === 'commit'))
      return `/cards/${encodeURIComponent(ref)}?change=${encodeURIComponent(c.sha ?? 'latest')}`;
    if (ref) return `/cards/${encodeURIComponent(ref)}`;
  }
  const s = e.subject;
  if (!s) return null;
  if (s.cardRef) return `/cards/${encodeURIComponent(s.cardRef)}`;
  if (s.kind === 'card') return null;
  if (s.kind === 'desk' || s.kind === 'desk_item') return `/desk/${encodeURIComponent(s.id)}`;
  if (s.kind === 'setting') return '/org/ceo';
  return null;
}

const absolute = (href: string, origin?: string): string =>
  origin && href.startsWith('/') ? `${origin.replace(/\/$/, '')}${href}` : href;

/** The section as Markdown lines: the fallback report and the plain text of the e-mail. */
export function renderDecidedMarkdown(d: DecidedSection, ceoName: string, origin?: string): string[] {
  const w = (s: string) => withCeoName(s, ceoName);
  const out: string[] = [`## ${DECIDED_FOR_YOU.heading}`, '', w(DECIDED_FOR_YOU.sub), ''];
  if (!d.decided.length) out.push(w(DECIDED_FOR_YOU.empty));
  for (const e of d.decided) {
    const chip = chipText(e, ceoName);
    const href = changeHref(e);
    out.push(
      `- ${e.what} — ${e.why}${chip ? ` [${chip}]` : ''}${e.reversible ? '' : ` [${DECIDED_FOR_YOU.cantUndoChip}]`}${
        href ? ` (${DECIDED_FOR_YOU.showChange}: ${absolute(href, origin)})` : ''
      }`,
    );
  }
  if (d.handled.entries.length) {
    out.push('', `## ${DECIDED_FOR_YOU.handledHeading}`, '');
    for (const e of d.handled.entries) {
      const href = changeHref(e);
      out.push(`- ${e.what}${href ? ` (${DECIDED_FOR_YOU.showChange}: ${absolute(href, origin)})` : ''}`);
    }
    if (d.handled.more > 0)
      out.push(`- and ${d.handled.more} more${d.handled.moreWhat ? ` (${d.handled.moreWhat})` : ''}`);
  }
  return out;
}
