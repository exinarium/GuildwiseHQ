import {
  type DependencyAwaited,
  type DependencyKind,
  type DependencyWait,
  type DependencyWaitLine,
  dependencyKindOf,
  dependencyWaitText,
} from '@aom/shared';
import { type Queryable, type Row, rows } from '../db/sql.ts';
import { dependencyHoldsStage, landedSql } from '../dispatcher/dependencies.ts';
import { passedReviewSql, stackExempt } from '../dispatcher/stack.ts';

/** One dependency of a card, with the facts the wait rule reads. */
export interface EdgeFacts {
  id: string;
  ref: string;
  title: string;
  kind: DependencyKind;
  landed: boolean;
  /** It passed review at its current head (another card may be built on it). */
  passedReview: boolean;
  headSha: string | null;
}

/** The facts of the waiting card the wait rule reads. */
export interface CardFacts {
  stage: string;
  repo_id: string | null;
  worktree_path: string | null;
  worktree_card_id: string | null;
  investigation_only?: boolean | null;
  stackBaseCardId: string | null;
  stackBaseSha: string | null;
  stackChain: readonly string[];
  /** An update onto the base card was asked and not answered (GWP-612 `stack_restack_pending_at`). */
  restackPendingAt: Date | null;
  /** The stack top the card may be built on, at Build with no branch yet (dispatcher stackTopSql), else null. */
  top: { id: string; chain: readonly string[]; passedReview: boolean; home: boolean } | null;
}

/**
 * What card `c` awaits from dependency `e` at its current stage, or null when it does not hold the card. The same
 * predicates as the dispatcher (dependencyHoldsStage, stackExempt, and stackFreshSql's rule), so the board says a card
 * waits exactly when the dispatcher holds it:
 * - `review`: the card is (or would be) built on `e`'s branch and `e` has not passed review at its head;
 * - `update`: the card is built on `e`'s branch, `e` passed review, and the card is not on `e`'s reviewed head;
 * - `landed`: `e` holds the card until it lands (no build ahead possible, or 'only the order' at Finalize).
 */
export function awaitedOf(
  e: EdgeFacts,
  c: CardFacts,
  claimRole: string | null | undefined,
  buildsAhead: boolean,
): DependencyAwaited | null {
  if (e.landed) return null;
  if (!dependencyHoldsStage(e.kind, c, claimRole, buildsAhead)) return null;
  const hasWorktree = !!(c.worktree_path || c.worktree_card_id);
  if (stackExempt(c, e.id, c.top, hasWorktree)) {
    if (c.stackBaseCardId !== e.id) return null; // on the chain below the base card, or may be stacked now
    if (!e.passedReview) return 'review';
    if (c.restackPendingAt || (e.headSha && e.headSha !== c.stackBaseSha)) return 'update';
    return null;
  }
  // Would be built on this card's branch once it passed review (at Build, no branch yet).
  if (
    c.stage === 'build' &&
    !c.stackBaseCardId &&
    !hasWorktree &&
    c.top?.home &&
    (c.top.id === e.id || c.top.chain.includes(e.id)) &&
    !c.top.passedReview
  )
    return 'review';
  return 'landed';
}

/** The order of lines: a decision first, then by the dependency's ref. */
const AWAITED_ORDER: Record<DependencyAwaited, number> = { decision: 0, update: 1, review: 2, landed: 3 };

/**
 * The wait of each card (on which dependencies, what it awaits, since when), read at the time of the call from the same
 * facts as the dispatcher. `since` of the card: when it was last queued; a line starts no earlier than its own event (an
 * open decision, a pending rebuild or update).
 */
export async function dependencyWaits(
  db: Queryable,
  cards: (Row & { claimRole?: string | null; buildsAhead?: boolean })[],
  tops: Map<string, CardFacts['top']>,
  now: Date,
): Promise<Map<string, DependencyWait>> {
  const out = new Map<string, DependencyWait>();
  if (cards.length === 0) return out;
  const ids = cards.map((c) => c.id as string);
  const edges = new Map<string, EdgeFacts[]>();
  for (const r of await rows(
    db,
    `SELECT d.card_id, dc.id, dc.ref, dc.title, d.kind, ${landedSql('dc')} AS landed, ${passedReviewSql('dc')} AS passed,
            dc.head_sha
       FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id
      WHERE d.card_id = ANY($1::uuid[]) ORDER BY dc.number`,
    [ids],
  ))
    edges.set(r.card_id, [
      ...(edges.get(r.card_id) ?? []),
      {
        id: r.id,
        ref: r.ref,
        title: r.title,
        kind: dependencyKindOf(r.kind),
        landed: !!r.landed,
        passedReview: !!r.passed,
        headSha: r.head_sha ?? null,
      },
    ]);
  const decisions = new Map<string, DependencyWaitLine[]>();
  for (const r of await rows(
    db,
    `SELECT x.id, x.card_id, x.state, x.dep_kind, x.opened_at, x.rebuild_requested_at, x.rebuild_state, a.id AS a_id,
            a.ref, a.title, (x.built_on_sha IS NOT NULL AND x.via_card_id IS NULL) AS built_on
       FROM dependency_decisions x JOIN cards a ON a.id = x.cancelled_card_id
      WHERE x.card_id = ANY($1::uuid[]) AND (x.state = 'open' OR x.rebuild_state = 'pending')
      ORDER BY a.number`,
    [ids],
  ))
    decisions.set(r.card_id, [
      ...(decisions.get(r.card_id) ?? []),
      {
        cardId: r.a_id,
        ref: r.ref,
        title: r.title,
        kind: dependencyKindOf(r.dep_kind),
        awaited: r.state === 'open' ? 'decision' : 'update',
        since: new Date(
          r.state === 'open' ? r.opened_at : (r.rebuild_requested_at ?? r.opened_at),
        ).toISOString(),
        ...(r.state === 'open' ? { deskItemId: r.id } : {}),
        ...(r.state === 'open' && r.rebuild_state === 'failed' ? { rebuildFailed: true } : {}),
        ...(r.state === 'open' && r.built_on ? { builtOn: true } : {}),
      },
    ]);
  for (const c of cards) {
    const lines = waitLines(c, edges.get(c.id) ?? [], decisions.get(c.id) ?? [], tops.get(c.id) ?? null);
    if (!lines.length) continue;
    const since = lines.map((l) => l.since).sort()[0] as string;
    out.set(c.id, { since, on: lines, reason: dependencyWaitText({ since, on: lines }, now) });
  }
  return out;
}

/** The wait lines of one card (pure: the facts are read by dependencyWaits). */
export function waitLines(
  c: Row & { claimRole?: string | null; buildsAhead?: boolean },
  edges: EdgeFacts[],
  decisions: DependencyWaitLine[],
  top: CardFacts['top'],
): DependencyWaitLine[] {
  if (c.claim_id) return []; // a claimed card is being worked; it waits for nothing now
  const cardSince = new Date(c.queued_at ?? c.updated_at ?? 0).toISOString();
  const later = (t: Date | string | null | undefined): string => {
    const s = t ? new Date(t).toISOString() : cardSince;
    return s > cardSince ? s : cardSince;
  };
  const facts: CardFacts = {
    stage: c.stage,
    repo_id: c.repo_id ?? null,
    worktree_path: c.worktree_path ?? null,
    worktree_card_id: c.worktree_card_id ?? null,
    investigation_only: c.investigation_only ?? null,
    stackBaseCardId: c.stack_base_card_id ?? null,
    stackBaseSha: c.stack_base_sha ?? null,
    stackChain: c.stack_chain ?? [],
    restackPendingAt: c.stack_restack_pending_at ?? null,
    top,
  };
  const lines: DependencyWaitLine[] = decisions.map((d) => ({ ...d, since: later(d.since) }));
  // an open decision holds every stage, planning included; the dependency rules start after planning
  if (c.stage !== 'planning')
    for (const e of edges) {
      const awaited = awaitedOf(e, facts, c.claimRole, c.buildsAhead ?? false);
      if (!awaited) continue;
      lines.push({
        cardId: e.id,
        ref: e.ref,
        title: e.title,
        kind: e.kind,
        ...(e.kind === 'order' && !c.buildsAhead ? { actsAs: 'code' as const } : {}),
        awaited,
        since: later(awaited === 'update' ? facts.restackPendingAt : null),
      });
    }
  return lines.sort((x, y) => AWAITED_ORDER[x.awaited] - AWAITED_ORDER[y.awaited]);
}
