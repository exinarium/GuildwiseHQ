import type { DeskItemDto, DeskLedgerChoice } from '@aom/shared';

/**
 * Desk order (docs/ARCHITECTURE.md section 15): pinned first, then blocking, then the number of cards the item holds
 * up, then oldest first. The server already sends items this way; the page re-applies it so live updates and
 * optimistic edits can never reorder the list.
 */
export function sortDeskItems<
  T extends Pick<DeskItemDto, 'pinned' | 'blocking' | 'affectedCount' | 'createdAt'>,
>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      Number(b.blocking) - Number(a.blocking) ||
      b.affectedCount - a.affectedCount ||
      a.createdAt.localeCompare(b.createdAt),
  );
}

/**
 * The two Desk sections, by the server's `attention` (the web app never classifies items itself). Order is kept; an item
 * without `attention` counts as waiting.
 */
export function splitByAttention<T extends Pick<DeskItemDto, 'attention'>>(
  items: readonly T[],
): { waiting: T[]; fyi: T[] } {
  const waiting: T[] = [];
  const fyi: T[] = [];
  for (const i of items) (i.attention === 'fyi' ? fyi : waiting).push(i);
  return { waiting, fyi };
}

/** What a waiting item holds, e.g. "Holds GWP-45: merge" or "Holds release 2.4: approve release" (null when none). */
export function holdsText(item: Pick<DeskItemDto, 'holds'>): string | null {
  const h = item.holds;
  if (!h) return null;
  const { kind, ref } = h.subject;
  const what =
    kind === 'card'
      ? (ref ?? 'a card')
      : kind === 'release'
        ? ref
          ? `release ${ref}`
          : 'a release'
        : kind === 'deploy'
          ? ref
            ? `deploy ${ref}`
            : 'a deploy'
          : kind === 'request'
            ? 'a request'
            : null;
  return what ? `Holds ${what}: ${h.label}` : `Waiting on you: ${h.label}`;
}

/** The toast after Mark all as read: "3 items marked as read", and how many were left because they need you. */
export function markedReadText(dismissed: number, skipped: number): string {
  const base = `${dismissed} ${dismissed === 1 ? 'item' : 'items'} marked as read`;
  return skipped > 0 ? `${base} (${skipped} left: they need you or a decision)` : base;
}

/** "Add to ledger as" choices on the answer form. */
export const LEDGER_CHOICES = [
  { key: 'decision', label: 'Decision (project log)', choice: { scope: 'decision' } },
  { key: 'feature', label: 'Requirement (this card)', choice: { scope: 'feature' } },
  { key: 'standing_project', label: 'Standing order (this project)', choice: { scope: 'standing_order' } },
  {
    key: 'standing_org',
    label: 'Standing order (every project)',
    choice: { scope: 'standing_order', orgWide: true },
  },
] as const satisfies ReadonlyArray<{ key: string; label: string; choice: DeskLedgerChoice }>;
export type LedgerChoiceKey = (typeof LEDGER_CHOICES)[number]['key'];

export const choiceFor = (key: LedgerChoiceKey): DeskLedgerChoice =>
  (LEDGER_CHOICES.find((c) => c.key === key)?.choice ?? { scope: 'decision' }) as DeskLedgerChoice;

/** The answer text sent: what the manager typed, else the label of the chosen option. */
export function answerText(
  typed: string,
  optionId: string | null,
  options: ReadonlyArray<{ id: string; label: string }>,
): string {
  const t = typed.trim();
  if (t) return t;
  return options.find((o) => o.id === optionId)?.label ?? '';
}

/** The option preselected on the form: the agent's recommendation when it gave one. */
export const defaultOption = (item: Pick<DeskItemDto, 'recommendation' | 'options'>): string | null =>
  item.recommendation && item.options.some((o) => o.id === item.recommendation) ? item.recommendation : null;

const KIND_LABEL: Record<string, string> = {
  question: 'Question',
  approval: 'Approval',
  escalation: 'Escalation',
  alert: 'Alert',
  rating: 'Rating',
};

/** Specific labels, keyed by subkind (the more specific the better: a `devops` approval is a "DevOps approval"). */
const SUBKIND_LABEL: Record<string, string> = {
  devops: 'DevOps approval',
  digest: 'Digest to rate',
  outbound: 'Outbound update',
  outbound_failed: 'Posting failed',
  unmapped_ticket: 'Unmapped ticket',
  definition: 'Role or workflow',
  large_merge: 'Merge approval',
  requirement_gap: 'Requirement gap',
  repo_create: 'Create repository',
  repo_create_failed: 'Repository setup failed',
  release_failed: 'Release stopped',
  release_committed: 'Release prepared',
  budget_warning: 'Budget warning',
  budget_paused: 'Budget paused',
  provider_cap_warning: 'Provider cap warning',
  provider_cap_paused: 'Provider cap reached',
  tester_bottleneck: 'Tester bottleneck',
  test_environment: 'Test environment',
  bug_reported: 'Bug reported',
  regression_target_mismatch: 'Stale test target',
  regression_loop: 'Regression loop',
  finalize_failed: 'Finalize failed',
  pr_notice: 'Pull request notice',
  taste_rule: 'Taste rule',
  standing_order: 'Standing order',
  schedule_failed: 'Schedule failed',
  vault_conflict: 'Vault conflict',
  phase_proposal: 'Phase proposal',
  phase_done: 'Phase done',
  phase_results: 'Phase results',
  ba_report: 'BA report',
  floor_report: 'Daily report',
  loop_backoff: 'Card keeps failing',
  working_branch: 'Working branch',
  main_merge_skipped: 'Main not merged',
  no_architect: 'No architect hired',
  ceo_recommendation: 'CEO recommendation',
  ceo_report: 'Daily report',
  ceo_notice: 'CEO notice',
  ceo_decision: 'CEO decision',
  ceo_permission: 'Authorize this execution',
  ledger_conflict: 'Ledger conflict',
  worktree_rejections: 'Card keeps being rejected',
};

const titleCase = (raw: string) => {
  const t = raw.replaceAll('_', ' ').trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
};

/** The human label of a desk item's kind: shown on the badge in the list and in the item detail. */
export function deskKindLabel(
  item: Pick<DeskItemDto, 'kind' | 'subkind'>,
  reword: (text: string) => string = (text) => text,
): string {
  if (item.subkind && SUBKIND_LABEL[item.subkind]) return reword(SUBKIND_LABEL[item.subkind] as string);
  if (item.subkind) return titleCase(item.subkind);
  return reword(KIND_LABEL[item.kind] ?? titleCase(item.kind));
}

/** An answer choice of a question: the option id to send (null for a choice the item did not store) and the text. */
export interface AnswerChoice {
  id: string;
  label: string;
  description?: string;
  /**
   * The option id to send with the answer: a stored option, or a server answer choice that names one; null for a choice
   * answered by its text only (use your own judgement).
   */
  optionId: string | null;
  answer: string;
}

/**
 * The answer choices of a question or escalation: its stored options, or, on an item that stored none (it waited
 * before every question had choices), the server's answer choices, so no answer needs free text.
 */
export function answerChoicesOf(item: Pick<DeskItemDto, 'options' | 'decision'>): AnswerChoice[] {
  if (item.options.length > 0)
    return item.options.map((o) => ({
      id: o.id,
      label: o.label,
      ...(o.description ? { description: o.description } : {}),
      optionId: o.id,
      answer: o.label,
    }));
  return (item.decision?.choices ?? []).flatMap((c) =>
    c.effect.via === 'answer'
      ? [
          {
            id: c.id,
            label: c.label,
            ...(c.description ? { description: c.description } : {}),
            // the server accepts a choice whose answer names its option id (a card escalation's to_ba, cancel_card...)
            optionId: c.effect.optionId ?? null,
            answer: c.effect.text ?? c.label,
          },
        ]
      : [],
  );
}

/** The recommended choice id of an item: the server's decision first, then the asker's option. */
export function recommendedChoiceIdOf(item: Pick<DeskItemDto, 'recommendation' | 'decision'>): string | null {
  return item.decision?.recommended?.choiceId ?? item.recommendation ?? null;
}
