import type { ReviewAssessment, ReviewerOutput } from '@aom/shared';

const cutTo = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * The run's assessment from the reviewer's answer and what the runner itself knows. Pure.
 * - Every criterion the runner numbered gets an entry: one the reviewer skipped is `unclear`; ids it does not know are dropped.
 * - Every changed path gets an entry: one the reviewer skipped is `unclassified`; paths outside the change are dropped.
 * - `goal`: the criteria when there are any, else the description when the PR body or work item has text, else the title.
 */
export function buildAssessment(
  out: Pick<ReviewerOutput, 'criteria' | 'files' | 'leaner' | 'tests'>,
  ctx: {
    criteria: readonly string[];
    changedPaths: readonly string[];
    hasDescription: boolean;
    workItem: 'card' | 'issue' | null;
  },
): ReviewAssessment {
  const answered = new Map((out.criteria ?? []).map((c) => [c.id.trim().toUpperCase(), c]));
  const criteria = ctx.criteria.slice(0, 30).map((text, i) => {
    const id = `C${i + 1}`;
    const a = answered.get(id);
    return {
      id,
      text: cutTo(text, 300),
      status: a?.status ?? 'unclear',
      evidence: a ? cutTo(a.evidence, 500) : 'not assessed by the reviewer',
      ...(a?.neverRan ? { neverRan: true } : {}),
    };
  });
  const roles = new Map((out.files ?? []).map((f) => [f.path, f]));
  const files = ctx.changedPaths.slice(0, 300).map((path) => {
    const f = roles.get(path);
    return f
      ? { path, role: f.role, reason: cutTo(f.reason, 200) }
      : { path, role: 'unclassified' as const, reason: '' };
  });
  const leaner =
    out.leaner && out.leaner.note.trim()
      ? { note: out.leaner.note, linesSaved: out.leaner.linesSaved }
      : null;
  const tests = (out.tests ?? []).slice(0, 20).map((t) => ({
    behaviour: t.behaviour,
    covered: t.covered,
    evidence: cutTo(t.test, 300),
  }));
  const goal = criteria.length > 0 ? 'criteria' : ctx.hasDescription ? 'description' : 'title';
  return { goal, workItem: ctx.workItem, criteria, files, leaner, tests };
}
