import type { InvolvementLevel } from '../ceo/involvement-schema.ts';
import type { OwnerReservedKey } from '../ceo/policy.ts';
import type { BacklogPriority } from './index.ts';

/**
 * Backlog triage after a release (GW2-07, GWP-422). Pure parts: the verdict rule, the gate that decides who may act on a
 * verdict, the reserved list for backlog items and the words of the report. The run itself is on the server.
 */

export const TRIAGE_VERDICTS = ['release_now', 'next_batch', 'park', 'drop'] as const;
export type TriageVerdict = (typeof TRIAGE_VERDICTS)[number];
export const TRIAGE_STATES = [
  'acted',
  'pending',
  'with_owner',
  'suggested',
  'owner_decided',
  'owner_kept',
] as const;
export type TriageState = (typeof TRIAGE_STATES)[number];

export const TRIAGE = {
  releaseQuietMinutes: 30,
  untriagedThreshold: 15,
  sweepDays: 7,
  releaseNowMax: 5,
  /** `runAction` calls (drops and sends) per operator pass; the rest stay pending. */
  maxActsPerPass: 10,
  repeatSimilarity: 0.7,
  repeatLookbackDays: 365,
  repeatLookbackMax: 500,
  /** An unchanged item parked in this many runs is dropped on the next. */
  parkedRunsBeforeDrop: 2,
  staleLowDays: 90,
  deskListMax: 25,
} as const;

export const RARE_CASE_TAGS = ['rare-case', 'rare', 'edge-case', 'corner-case'] as const;
export const RARE_CASE_TEXT =
  /\b(rare(ly)?|edge[- ]case|corner[- ]case|intermittent(ly)?|one[- ]off|once in a while|occasionally|only (happens )?(when|if))\b/i;

export const VERDICT_LABEL: Record<TriageVerdict, string> = {
  release_now: 'Released now',
  next_batch: 'Next batch',
  park: 'Parked',
  drop: 'Dropped',
};

export type TriageRule =
  | 'covered_by_card'
  | 'repeat_dropped'
  | 'repeat_fixed'
  | 'repeat_open'
  | 'rare_case'
  | 'parked_unchanged'
  | 'stale_low'
  | 'waited_a_batch'
  | 'urgent'
  | 'normal'
  | 'low';

export interface TriageItemFacts {
  id: string;
  title: string;
  description: string;
  priority: BacklogPriority;
  tags: string[];
  flagged: boolean;
  source: 'owner' | 'agent';
  createdAt: Date;
  updatedAt: Date;
  /** Refs of linked cards that are not done or cancelled. */
  liveLinkedCards: string[];
  /** Earlier verdicts of this item, newest first. */
  previous: { verdict: TriageVerdict; state: TriageState; runKey: string; at: Date; rule: string }[];
  repeatOf?:
    | {
        kind: 'item_dropped' | 'item_done' | 'item_open' | 'card_done';
        id: string;
        label: string;
        at: Date;
        reason?: string | undefined;
      }
    | undefined;
}

export interface TriageDecision {
  verdict: TriageVerdict;
  rule: TriageRule;
  reason: string;
  repeatOfId?: string | undefined;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

export function isRareCase(i: Pick<TriageItemFacts, 'title' | 'description' | 'tags'>): boolean {
  if (i.tags.some((t) => (RARE_CASE_TAGS as readonly string[]).includes(t))) return true;
  return RARE_CASE_TEXT.test(i.title) || RARE_CASE_TEXT.test(i.description.slice(0, 400));
}

const STOP = new Set([
  'a',
  'an',
  'the',
  'on',
  'in',
  'of',
  'to',
  'for',
  'and',
  'or',
  'when',
  'with',
  'is',
  'are',
  'fix',
  'fixes',
  'fixed',
  'follow',
  'up',
  'followup',
  'add',
  'rare',
  'rarely',
  'case',
  'cases',
  'edge',
  'corner',
  'error',
  'errors',
  'fails',
  'fail',
  'failing',
  'failure',
]);

/** Lower case alphanumeric words with the stop words and the small endings removed. */
export function backlogTitleTokens(title: string): string[] {
  const words = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return [
    ...new Set(
      words.filter((w) => !STOP.has(w)).map((w) => (w.length > 4 ? w.replace(/(ing|ed|s)$/, '') : w)),
    ),
  ];
}

/** Token Jaccard of two titles. */
export function similarity(a: string, b: string): number {
  const ta = new Set(backlogTitleTokens(a));
  const tb = new Set(backlogTitleTokens(b));
  if (!ta.size || !tb.size) return 0;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both++;
  return both / (ta.size + tb.size - both);
}

/** The verdict of one open item. The order of the rules is the spec: the rare-case and repeat rules come before every release rule. */
export function triageVerdict(i: TriageItemFacts, now: Date): TriageDecision {
  const rare = isRareCase(i);
  if (i.liveLinkedCards.length)
    return {
      verdict: 'park',
      rule: 'covered_by_card',
      reason: `${i.liveLinkedCards.join(', ')} will close it when it finishes`,
    };
  const r = i.repeatOf;
  if (r?.kind === 'item_dropped')
    return {
      verdict: 'drop',
      rule: 'repeat_dropped',
      reason: `Same as "${r.label}", dropped on ${day(r.at)}: ${r.reason ?? 'by you'}`,
      repeatOfId: r.id,
    };
  if (r && (r.kind === 'item_done' || r.kind === 'card_done')) {
    if (rare)
      return {
        verdict: 'drop',
        rule: 'repeat_fixed',
        reason: `Rare case already fixed in ${r.label} on ${day(r.at)}. Not fixing it again.`,
        repeatOfId: r.id,
      };
    return {
      verdict: 'park',
      rule: 'repeat_fixed',
      reason: `Looks like ${r.label}, which shipped on ${day(r.at)}. Kept in case it really came back; send it when it does.`,
      repeatOfId: r.id,
    };
  }
  if (r?.kind === 'item_open')
    return {
      verdict: 'drop',
      rule: 'repeat_open',
      reason: `Duplicate of "${r.label}"`,
      repeatOfId: r.id,
    };
  if (rare)
    return {
      verdict: 'park',
      rule: 'rare_case',
      reason: 'A rare case: it waits until it happens again or you ask for it.',
    };
  const parks = i.previous.filter((p) => p.verdict === 'park');
  if (parks.length >= TRIAGE.parkedRunsBeforeDrop) {
    const first = parks[parks.length - 1] as (typeof parks)[number];
    if (i.updatedAt.getTime() <= first.at.getTime())
      return {
        verdict: 'drop',
        rule: 'parked_unchanged',
        reason: `Parked since ${day(first.at)} with no change`,
      };
  }
  if (i.priority === 'low' && parks.length >= 1) {
    const days = Math.floor((now.getTime() - i.createdAt.getTime()) / 86_400_000);
    if (days > TRIAGE.staleLowDays)
      return {
        verdict: 'drop',
        rule: 'stale_low',
        reason: `Low priority and untouched for ${days} days`,
      };
  }
  const last = i.previous[0];
  if (last && last.verdict === 'next_batch' && last.state === 'acted')
    return { verdict: 'release_now', rule: 'waited_a_batch', reason: 'Waited one batch' };
  if (i.priority === 'critical' || i.priority === 'high' || i.flagged)
    return {
      verdict: 'release_now',
      rule: 'urgent',
      reason: i.priority === 'critical' ? 'Critical' : i.priority === 'high' ? 'High priority' : 'Flagged',
    };
  if (i.priority === 'normal')
    return { verdict: 'next_batch', rule: 'normal', reason: 'Normal priority: goes with the next batch' };
  return { verdict: 'park', rule: 'low', reason: 'Low priority' };
}

const RANK: Record<BacklogPriority, number> = { critical: 0, high: 1, normal: 2, low: 3 };

/** At most `max` release-now verdicts per run: the overflow becomes next batch, ranked by priority, flag and age. */
export function capReleaseNow(ds: Array<{ item: TriageItemFacts; d: TriageDecision }>, max: number): void {
  const rel = ds
    .filter((x) => x.d.verdict === 'release_now')
    .sort(
      (a, b) =>
        RANK[a.item.priority] - RANK[b.item.priority] ||
        Number(b.item.flagged) - Number(a.item.flagged) ||
        a.item.createdAt.getTime() - b.item.createdAt.getTime(),
    );
  for (const x of rel.slice(Math.max(0, max)))
    x.d = { ...x.d, verdict: 'next_batch', reason: `Over this batch's limit of ${max}` };
}

// ------------------------------------------------------------------------------------------------ reserved items

export interface BacklogReservation {
  why: string;
  key?: OwnerReservedKey | undefined;
  hardNever?: boolean | undefined;
}

export const BACKLOG_RESERVED_TAGS: Record<string, BacklogReservation> = {
  owner: { why: 'you tagged it "owner"' },
  billing: { why: 'billing is always yours', hardNever: true },
  pricing: { why: 'billing is always yours', hardNever: true },
  payments: { why: 'billing is always yours', hardNever: true },
  secrets: { why: 'secrets are always yours', hardNever: true },
  security: { why: 'security settings are always yours', hardNever: true },
  permissions: { why: 'who can act is always yours', hardNever: true },
  production: { why: 'releases to your live site are yours', key: 'production_deploy' },
  release: { why: 'publishing a release is yours', key: 'release_publish' },
  outbound: { why: 'posting to outside systems is yours', key: 'outbound' },
};
export const RESERVED_TITLE_TEXT =
  /\b(secrets?|credentials?|passwords?|billing|payments?|pricing|permissions?)\b/i;

export function backlogItemReservation(i: { title: string; tags: string[] }): BacklogReservation | null {
  for (const t of i.tags) {
    const r = BACKLOG_RESERVED_TAGS[t];
    if (r) return r;
  }
  if (RESERVED_TITLE_TEXT.test(i.title))
    return { why: 'it touches something that is always yours', hardNever: true };
  return null;
}

export const isOwnersOwn = (i: { source: 'owner' | 'agent'; flagged: boolean }) =>
  i.source === 'owner' || i.flagged;

// ------------------------------------------------------------------------------------------------ gate

export type TriageOutcome =
  | { state: 'act' }
  | { state: 'with_owner'; why: string }
  | { state: 'suggested'; why: string };

export interface TriageGateInput {
  verdict: TriageVerdict;
  level: InvolvementLevel;
  classMode: (cls: 'card.create_via_ba' | 'backlog.manage') => 'decide' | 'recommend' | 'never';
  reserved: BacklogReservation | null;
  reservedDelegated: boolean;
  ownersOwn: boolean;
  ownerCorrected: boolean;
  ownerKept: boolean;
  /** The CEO's configured name, for the reasons the owner reads (Ada when not given). */
  ceoName?: string | undefined;
}

/** Whether Ada may act on a verdict. The order of the rules is the spec. */
export function triageGate(i: TriageGateInput): TriageOutcome {
  if (i.level === 'hands_on') return { state: 'suggested', why: 'Hands-on: I only suggest' };
  if (i.reserved?.hardNever) return { state: 'with_owner', why: i.reserved.why };
  if (i.reserved && !i.reservedDelegated) return { state: 'with_owner', why: i.reserved.why };
  const closing = i.verdict === 'park' || i.verdict === 'drop';
  if (i.ownerKept && closing) return { state: 'suggested', why: 'you kept it open' };
  if (i.ownersOwn && closing) return { state: 'with_owner', why: "yours: I don't park or drop your items" };
  if (i.ownerCorrected) return { state: 'with_owner', why: 'you undid my last action on it' };
  const mode = i.classMode(i.verdict === 'release_now' ? 'card.create_via_ba' : 'backlog.manage');
  if (mode === 'never')
    return { state: 'suggested', why: `your setting keeps this from ${i.ceoName?.trim() || 'Ada'}` };
  if (mode === 'recommend') return { state: 'with_owner', why: 'your setting asks you first' };
  return { state: 'act' };
}

// ------------------------------------------------------------------------------------------------ report

export interface TriageReportEntry {
  runKey: string;
  releaseLabel?: string | undefined;
  itemId: string;
  title: string;
  verdict: TriageVerdict;
  state: TriageState;
  reason: string;
  why?: string | undefined;
  cardRef?: string | undefined;
  priority?: string | undefined;
}

const q = (s: string) => `"${s.length > 60 ? `${s.slice(0, 57)}...` : s}"`;

function entryText(e: TriageReportEntry): string {
  if (e.verdict === 'release_now' && e.cardRef) return `${q(e.title)} → ${e.cardRef} (${e.reason})`;
  return `${q(e.title)} (${e.reason})`;
}

/** The triage verdicts as indented child lines, grouped per run. Empty for no entries. */
export function renderTriageLines(entries: readonly TriageReportEntry[]): string[] {
  const out: string[] = [];
  const runs = [...new Set(entries.map((e) => e.runKey))];
  for (const run of runs) {
    const list = entries.filter((e) => e.runKey === run);
    const label = list[0]?.releaseLabel;
    out.push(
      `Backlog${label ? ` after ${label}` : ''} (${list.length} ${list.length === 1 ? 'item' : 'items'}):`,
    );
    const mine = list.filter((e) => e.state === 'acted' || e.state === 'owner_decided');
    const kept = list.filter((e) => e.state === 'owner_kept');
    const waiting = list.filter((e) => e.state === 'pending');
    const owner = list.filter((e) => e.state === 'with_owner');
    const suggested = list.filter((e) => e.state === 'suggested');
    for (const v of TRIAGE_VERDICTS) {
      const these = mine.filter((e) => e.verdict === v);
      if (these.length) out.push(`  ${VERDICT_LABEL[v]}: ${these.map(entryText).join('. ')}.`);
    }
    if (kept.length) out.push(`  You kept open: ${kept.map((e) => q(e.title)).join('. ')}.`);
    if (waiting.length)
      out.push(
        `  Waiting for the hourly limit: ${waiting.map((e) => `${q(e.title)}: ${VERDICT_LABEL[e.verdict].toLowerCase()}`).join('. ')}.`,
      );
    if (owner.length)
      out.push(`  Left for you: ${owner.map((e) => `${q(e.title)} (${e.why ?? e.reason})`).join('. ')}.`);
    if (suggested.length)
      out.push(
        `  I suggest: ${suggested.map((e) => `${q(e.title)}: ${VERDICT_LABEL[e.verdict].toLowerCase()} (${e.reason})`).join('. ')}.`,
      );
  }
  return out;
}
