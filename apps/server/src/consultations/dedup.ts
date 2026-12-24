import { formatLedgerMatches, type LedgerMatch } from '@aom/shared';
import { DUPLICATE_SIMILARITY, questionSimilarity } from '../commands/escalation.ts';
import { type Queryable, rows } from '../db/sql.ts';
import { dedupMatches } from '../queries/ledger.ts';

/**
 * The ledger check before a new consultation: the same question should not be asked twice. Refused only when an entry
 * is practically the same question (`questionSimilarity >= DUPLICATE_SIMILARITY`), whatever wrote it; outcomes of
 * earlier consultations are listed first. `force` opens it anyway.
 */
export async function consultationLedgerMatches(
  db: Queryable,
  input: {
    orgId: string;
    projectId: string | null;
    question: string;
    agentAllowedProjectIds?: string[] | null;
  },
): Promise<LedgerMatch[]> {
  let matches = await dedupMatches(db, input.orgId, input.projectId, input.question);
  // A project-less ask searches the whole organization: drop entries of projects the agent may not work on.
  if (!input.projectId && input.agentAllowedProjectIds && matches.length) {
    const allowed = new Set(input.agentAllowedProjectIds);
    const projectOf = new Map(
      (
        await rows(db, 'SELECT id, project_id FROM ledger_entries WHERE id = ANY($1::uuid[])', [
          matches.map((m) => m.id),
        ])
      ).map((r) => [r.id as string, (r.project_id as string | null) ?? null]),
    );
    matches = matches.filter((m) => {
      const p = projectOf.get(m.id) ?? null;
      return p === null || allowed.has(p);
    });
  }
  return orderConsultationFirst(matches);
}

/** Matches from consultations first, the rest in their rank order (a stable sort). */
export const orderConsultationFirst = (matches: readonly LedgerMatch[]): LedgerMatch[] =>
  [...matches].sort((a, b) => Number(!!b.consultationId) - Number(!!a.consultationId));

/** The refusal text, or null when no entry is practically the same question (or `force`). */
export function consultationDuplicateRefusal(
  question: string,
  matches: readonly LedgerMatch[],
  force: boolean,
): string | null {
  if (force || matches.length === 0) return null;
  if (!matches.some((m) => questionSimilarity(question, m.title) >= DUPLICATE_SIMILARITY)) return null;
  return `The ledger already has similar entries (below). If they do not answer your question, ask again with --force.\n${formatLedgerMatches(matches)}`;
}

export async function consultationLedgerCheck(
  db: Queryable,
  input: {
    orgId: string;
    projectId: string | null;
    question: string;
    agentAllowedProjectIds?: string[] | null;
    force?: boolean;
  },
): Promise<{ refusal: string; matches: LedgerMatch[] } | null> {
  if (input.force) return null;
  const matches = await consultationLedgerMatches(db, input);
  const refusal = consultationDuplicateRefusal(input.question, matches, false);
  return refusal ? { refusal, matches } : null;
}
