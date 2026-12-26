/**
 * What a recommendation on a decision item can mean: the choices of each decision subkind, with the labels of the
 * Desk buttons. A recommendation maps to a choice only on an exact (normalised) match, never on "contains".
 */
export type RecommendedChoice = 'approved' | 'rejected' | 'pass' | 'skip' | 'send_back';

export interface RecommendableChoice {
  id: RecommendedChoice;
  label: string;
  aliases?: string[];
}

export const RECOMMENDABLE_CHOICES: Record<string, ReadonlyArray<RecommendableChoice>> = {
  requirement_gap: [
    { id: 'approved', label: 'Finish anyway' },
    { id: 'rejected', label: 'Keep it open' },
  ],
  large_merge: [
    { id: 'approved', label: 'Approve merge', aliases: ['approve', 'merge'] },
    { id: 'rejected', label: 'Reject' },
  ],
  approval_step: [
    { id: 'approved', label: 'Approve' },
    { id: 'send_back', label: 'Send back' },
  ],
  manual_qa: [
    { id: 'pass', label: 'Pass' },
    { id: 'skip', label: 'Skip the test', aliases: ['skip'] },
    { id: 'send_back', label: 'Send back' },
  ],
};

function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`‘“]+/, '')
    .replace(/["'`’”.!\s]+$/, '')
    .trim();
}

/** The choice a recommendation maps to on this item, or null: `option` is a choice id, or the text matches a label exactly. */
export function recommendedChoiceOf(
  subkind: string | null | undefined,
  rec: { option?: string | null; text?: string | null } | null | undefined,
): RecommendedChoice | null {
  const choices = subkind ? RECOMMENDABLE_CHOICES[subkind] : undefined;
  if (!choices || !rec) return null;
  if (rec.option) {
    const hit = choices.find((c) => c.id === rec.option);
    if (hit) return hit.id;
  }
  if (rec.text) {
    const t = normalise(rec.text);
    if (!t) return null;
    const hit = choices.find(
      (c) => normalise(c.label) === t || c.id === t || (c.aliases ?? []).some((a) => normalise(a) === t),
    );
    if (hit) return hit.id;
  }
  return null;
}

/** The button label of a choice on this subkind, or null. */
export function choiceLabel(
  subkind: string | null | undefined,
  choice: string | null | undefined,
): string | null {
  const choices = subkind ? RECOMMENDABLE_CHOICES[subkind] : undefined;
  return choices?.find((c) => c.id === choice)?.label ?? null;
}

/** The label of the one-tap button; fixed wording. */
export const GO_WITH_ADA_LABEL = "Go with Ada's recommendation";
