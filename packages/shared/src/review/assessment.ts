import { z } from 'zod';
import type { FindingKind } from './findings.ts';

/**
 * What a PR review says besides its findings: whether the change does what was asked (per acceptance criterion), what
 * each changed file is for, what a leaner version would drop, and which changed behaviour has no test. The runner builds
 * it from the reviewer's answer; the server stores it and renders it in the review body.
 */

export const CRITERION_STATUSES = ['met', 'not_met', 'unclear'] as const;
export const CriterionStatusSchema = z.enum(CRITERION_STATUSES);
export type CriterionStatus = z.infer<typeof CriterionStatusSchema>;

/** `unclassified`: a changed file the reviewer did not classify (filled in by the runner). */
export const FILE_ROLES = ['needed', 'supporting', 'unrelated', 'unclassified'] as const;
export const FileRoleSchema = z.enum(FILE_ROLES);
export type FileRole = z.infer<typeof FileRoleSchema>;

export const REVIEW_GOALS = ['criteria', 'description', 'title'] as const;

/** Limits of the intent sources the reviewer is given (characters, after normalising line ends). */
export const INTENT_LIMITS = {
  prBody: 8000,
  workItemTitle: 300,
  workItemDescription: 6000,
  criteria: 30,
  criterion: 500,
  guide: 12_000,
  guideBlobBytes: 1_000_000,
} as const;

/** The linked card or issue the change is meant to do. Never a card or ticket reference. */
export const ReviewWorkItemSchema = z
  .object({
    source: z.enum(['card', 'issue']),
    title: z.string().max(INTENT_LIMITS.workItemTitle),
    description: z.string().max(INTENT_LIMITS.workItemDescription),
    criteria: z.array(z.string().max(INTENT_LIMITS.criterion)).max(INTENT_LIMITS.criteria),
    /** How many criteria there were before the cut to 30. */
    criteriaTotal: z.number().int().nonnegative().optional(),
    /** The description was cut by the sender. */
    truncated: z.boolean().optional(),
  })
  .strict();
export type ReviewWorkItem = z.infer<typeof ReviewWorkItemSchema>;

export const ReviewAssessmentSchema = z.object({
  goal: z.enum(REVIEW_GOALS),
  workItem: z.enum(['card', 'issue']).nullable(),
  criteria: z
    .array(
      z.object({
        id: z.string().max(8),
        text: z.string().max(300),
        status: CriterionStatusSchema,
        evidence: z.string().max(500),
        /** Nothing ran or checked it (optional, so an older server drops it instead of refusing the run). */
        neverRan: z.boolean().optional(),
      }),
    )
    .max(30),
  files: z
    .array(z.object({ path: z.string().max(500), role: FileRoleSchema, reason: z.string().max(200) }))
    .max(300),
  leaner: z
    .object({ note: z.string().max(1000), linesSaved: z.number().int().nonnegative().nullable() })
    .nullable(),
  tests: z
    .array(z.object({ behaviour: z.string().max(300), covered: z.boolean(), evidence: z.string().max(300) }))
    .max(20),
});
export type ReviewAssessment = z.infer<typeof ReviewAssessmentSchema>;

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/;

/** Acceptance criteria from free text: its list items (checkbox and marker stripped), else its non-empty lines. */
export function parseCriteriaList(text: string | null | undefined): { items: string[]; total: number } {
  const lines = (text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const listed = lines.map((l) => LIST_ITEM.exec(l)?.[1]).filter((v): v is string => v !== undefined);
  const raw = (listed.length > 0 ? listed : lines).map((l) => l.trim()).filter((l) => l.length > 0);
  return {
    items: raw.slice(0, INTENT_LIMITS.criteria).map((l) => oneLine(l, INTENT_LIMITS.criterion)),
    total: raw.length,
  };
}

/**
 * Acceptance criteria stored as a list (a card's `acceptanceCriteria`): one criterion per item, a leading list
 * marker or checkbox stripped, whitespace collapsed, empty items dropped; `total` counts every non-empty item.
 */
export function criteriaFromItems(list: readonly unknown[]): { items: string[]; total: number } {
  const raw = list
    .filter((v): v is string => typeof v === 'string')
    .map((v) => {
      const t = v.replace(/\s+/g, ' ').trim();
      return (LIST_ITEM.exec(t)?.[1] ?? t).trim();
    })
    .filter((v) => v.length > 0);
  return {
    items: raw.slice(0, INTENT_LIMITS.criteria).map((l) => oneLine(l, INTENT_LIMITS.criterion)),
    total: raw.length,
  };
}

const HEADING = /^\s*(?:#{1,6}\s+(.*?)\s*#*\s*|\*\*(.+?)\*\*:?\s*|__(.+?)__:?\s*)$/;

/** The criteria under the first "Acceptance criteria" or "Definition of done" heading of a markdown body; none without one. */
export function parseCriteriaFromMarkdown(body: string | null | undefined): {
  items: string[];
  total: number;
} {
  const lines = (body ?? '').replace(/\r\n?/g, '\n').split('\n');
  let start = -1;
  for (const [i, l] of lines.entries()) {
    const h = HEADING.exec(l);
    const title = h ? (h[1] ?? h[2] ?? h[3] ?? '') : '';
    if (h && /acceptance criteria|definition of done/i.test(title)) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return { items: [], total: 0 };
  const section: string[] = [];
  for (const l of lines.slice(start)) {
    if (HEADING.exec(l)) break;
    section.push(l);
  }
  return parseCriteriaList(section.join('\n'));
}

const GOAL_LINE: Record<string, string> = {
  card: "the linked card's acceptance criteria",
  issue: "the linked issue's acceptance criteria",
  description: 'the pull request description (no acceptance criteria were given)',
  title: 'the title only (no description or linked work item)',
};

const STATUS_LABEL: Record<CriterionStatus, string> = { met: 'Met', not_met: 'Not met', unclear: 'Unclear' };

/** The assessment sections of a review body, in markdown. Empty when there is no assessment (an older runner). */
export function renderAssessment(a: ReviewAssessment | null | undefined): string {
  if (!a) return '';
  const out: string[] = ['### Does it do what was asked?'];
  const measured = a.goal === 'criteria' ? GOAL_LINE[a.workItem ?? 'card'] : GOAL_LINE[a.goal];
  out.push(`Measured against: ${measured}.`);
  if (a.criteria.length === 0) {
    out.push(
      a.goal === 'title'
        ? 'No acceptance criteria or description were given; the review used the title as the goal.'
        : 'No acceptance criteria were given; the review used the pull request description as the goal.',
    );
  } else {
    for (const c of a.criteria)
      out.push(
        `- ${STATUS_LABEL[c.status]}${c.neverRan ? ' (never ran)' : ''}: ${c.id} ${oneLine(c.text, 300)}${c.evidence ? ` (${oneLine(c.evidence, 300)})` : ''}`,
      );
  }

  if (a.files.length > 0) {
    out.push('', '### Scope');
    const count = (r: FileRole) => a.files.filter((f) => f.role === r).length;
    const n = (k: number, what: string) => `${k} file${k === 1 ? '' : 's'} ${what}`;
    const head = [
      n(count('needed'), 'needed'),
      `${count('supporting')} supporting`,
      `${count('unrelated')} unrelated`,
    ];
    const un = count('unclassified');
    out.push(`${head.join(', ')}${un > 0 ? ` (${un} not classified)` : ''}.`);
    const listed = [
      ...a.files.filter((f) => f.role === 'unrelated'),
      ...a.files.filter((f) => f.role === 'supporting'),
    ];
    for (const f of listed.slice(0, 20))
      out.push(
        `- ${f.role === 'unrelated' ? 'Unrelated' : 'Supporting'}: \`${f.path}\`${f.reason ? ` (${oneLine(f.reason, 200)})` : ''}`,
      );
    if (listed.length > 20) out.push(`- … and ${listed.length - 20} more`);
  }

  const note = a.leaner?.note.trim();
  if (a.leaner && note) {
    out.push('', '### Leaner version');
    const saved = a.leaner.linesSaved;
    out.push(
      `${oneLine(note, 1000)}${saved !== null && saved > 0 ? ` (about ${saved} lines could go)` : ''}`,
    );
  }

  if (a.tests.length > 0) {
    out.push('', '### Tests');
    const missing = a.tests.filter((t) => !t.covered);
    if (missing.length === 0)
      out.push('Every changed behaviour has a test that would fail if it were reverted.');
    else {
      out.push('Changed behaviour without a test that would fail if it were reverted:');
      for (const t of missing)
        out.push(`- ${oneLine(t.behaviour, 300)}${t.evidence ? ` (${oneLine(t.evidence, 300)})` : ''}`);
    }
  }
  return out.join('\n');
}

/** A posted finding's title label: `[kind · severity] title` (a missing kind reads as defect). */
export function findingLabel(f: {
  kind?: FindingKind | null | undefined;
  severity: string;
  title: string;
}): string {
  return `[${f.kind ?? 'defect'} · ${f.severity}] ${f.title}`;
}

/** The review body: the summary, then the assessment sections. Exactly the summary when there is no assessment. */
export function renderReviewBody(input: { summary: string; assessment?: ReviewAssessment | null }): string {
  const sections = renderAssessment(input.assessment);
  const summary = input.summary.trim();
  if (!sections) return summary;
  return summary ? `${summary}\n\n${sections}` : sections;
}
