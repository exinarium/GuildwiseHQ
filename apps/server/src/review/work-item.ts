import {
  cardTicketRef,
  criteriaFromItems,
  INTENT_LIMITS,
  type PrRepoVisibility,
  parseCriteriaList,
  type ReviewWorkItem,
  ReviewWorkItemSchema,
} from '@aom/shared';
import { type Queryable, rows } from '../db/sql.ts';

const REF_TOKEN = /\b[A-Za-z][A-Za-z0-9]{1,9}-\d+\b/g;

/** The url without a trailing slash and with a lower-case scheme and host, for comparing pull request urls. */
export function normalisePrUrl(url: string): string {
  const t = url.trim().replace(/\/+$/, '');
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(.*)$/i.exec(t);
  return m ? `${(m[1] as string).toLowerCase()}${m[2]}` : t;
}

/** Card-ref-shaped tokens of a title or branch name, upper-cased. */
export function refTokens(...texts: Array<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const t of texts) for (const m of (t ?? '').matchAll(REF_TOKEN)) out.add(m[0].toUpperCase());
  return [...out];
}

interface CardRow {
  id: string;
  ref: string;
  title: string;
  fields: unknown;
  prUrl: string | null;
  /** The card's own branch: a pull request opened from it is that card's pull request. */
  branchName?: string | null;
}

/**
 * Picks the card a pull request was made for, among the cards of its own project (newest first). Pure.
 * 1. The newest card whose branch is exactly the pull request's head branch (a pull request the card opened).
 * 2. Else the card whose finalize result names this pull request's url.
 * 3. Else a card whose ref or ticket key appears in the title or head branch; more than one card is ambiguous: none.
 * A reference only in the description is not seen (the server does not have the description).
 */
export function pickWorkItemCard(
  cards: readonly CardRow[],
  pr: { url: string; title: string; headBranch: string },
): { card: CardRow | null; ambiguous: boolean } {
  const byBranch = pr.headBranch ? cards.find((c) => c.branchName === pr.headBranch) : undefined;
  if (byBranch) return { card: byBranch, ambiguous: false };
  const url = normalisePrUrl(pr.url);
  const byUrl = cards.find((c) => c.prUrl && normalisePrUrl(c.prUrl) === url);
  if (byUrl) return { card: byUrl, ambiguous: false };
  const tokens = new Set(refTokens(pr.title, pr.headBranch));
  if (tokens.size === 0) return { card: null, ambiguous: false };
  const hits = cards.filter((c) => {
    if (tokens.has(c.ref.toUpperCase())) return true;
    const key = cardTicketRef(c.fields)?.key;
    return Boolean(key && tokens.has(key.toUpperCase()));
  });
  if (hits.length === 1) return { card: hits[0] as CardRow, ambiguous: false };
  return { card: null, ambiguous: hits.length > 1 };
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The work item sent to the reviewer: title, context and requirements, criteria. Never the card ref. */
export function workItemFromCard(card: { title: string; fields: unknown }): ReviewWorkItem {
  const fields = (card.fields && typeof card.fields === 'object' ? card.fields : {}) as Record<
    string,
    unknown
  >;
  const parts: string[] = [];
  if (text(fields.context)) parts.push(`Context:\n${text(fields.context)}`);
  if (text(fields.requirements)) parts.push(`Requirements:\n${text(fields.requirements)}`);
  const description = parts.join('\n\n').replace(/\r\n?/g, '\n');
  const cut = description.length > INTENT_LIMITS.workItemDescription;
  // Cards store a list (CodeFieldsSchema); free text is accepted as a fallback for older or imported fields.
  const criteria = Array.isArray(fields.acceptanceCriteria)
    ? criteriaFromItems(fields.acceptanceCriteria)
    : parseCriteriaList(text(fields.acceptanceCriteria));
  return ReviewWorkItemSchema.parse({
    source: 'card',
    title: card.title.replace(/\s+/g, ' ').trim().slice(0, INTENT_LIMITS.workItemTitle),
    description: description.slice(0, INTENT_LIMITS.workItemDescription),
    criteria: criteria.items,
    ...(criteria.total > criteria.items.length ? { criteriaTotal: criteria.total } : {}),
    ...(cut ? { truncated: true } : {}),
  });
}

/**
 * May a pull request be linked to a card, so that the card's text may reach the reviewer? Decided by the provider's
 * facts only, never by the title, the branch or the body. An unknown fork status counts as a fork and an unknown
 * visibility as public; `internal` is not private. A branch of the repository itself is linked on any visibility.
 */
export function mayLinkCard(pr: { crossRepo: boolean | null; visibility: PrRepoVisibility | null }): boolean {
  if (pr.crossRepo === false) return true;
  return pr.crossRepo === true && pr.visibility === 'private';
}

/**
 * The linked card of a pull request of `projectId` as a reviewer work item; undefined when none (or ambiguous), and
 * always undefined for a pull request `mayLinkCard` refuses. The guard runs before the query: a fork can match a card
 * by its exact branch name too, not only by a ref in the title.
 */
export async function reviewWorkItemFor(
  db: Queryable,
  projectId: string,
  pr: {
    url: string;
    title: string;
    headBranch: string;
    crossRepo: boolean | null;
    visibility: PrRepoVisibility | null;
  },
  log?: (msg: string) => void,
): Promise<ReviewWorkItem | undefined> {
  if (!mayLinkCard(pr)) {
    // no title, branch or ref in the log: the pull request is attacker-chosen
    log?.('card link skipped: fork pull request or unknown fork status');
    return undefined;
  }
  const tokens = refTokens(pr.title, pr.headBranch);
  const list = await rows(
    db,
    `SELECT id, ref, title, fields, branch_name, finalize_result->>'prUrl' AS pr_url FROM cards
      WHERE project_id=$1 AND status <> 'cancelled'
        AND (branch_name = $4
             OR lower(rtrim(finalize_result->>'prUrl', '/')) = lower($2)
             OR upper(ref) = ANY($3::text[])
             OR (cardinality($3::text[]) > 0 AND fields->>'externalRef' IS NOT NULL))
      ORDER BY created_at DESC, id`,
    [projectId, normalisePrUrl(pr.url), tokens, pr.headBranch],
  );
  const picked = pickWorkItemCard(
    list.map((c) => ({
      id: c.id as string,
      ref: c.ref as string,
      title: c.title as string,
      fields: c.fields,
      prUrl: (c.pr_url as string | null) ?? null,
      branchName: (c.branch_name as string | null) ?? null,
    })),
    pr,
  );
  if (picked.ambiguous) log?.('ambiguous card link');
  return picked.card ? workItemFromCard(picked.card) : undefined;
}
