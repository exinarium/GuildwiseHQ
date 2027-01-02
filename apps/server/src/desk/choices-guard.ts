import {
  DISMISS_CHOICE_ID,
  deskChoiceMin,
  deskDecisionFor,
  deskItemAsks,
  OWN_JUDGEMENT_CHOICE_ID,
} from '@aom/shared';
import { badRequest } from '../errors.ts';
import type { Interceptor } from '../eventstore/pg-event-store.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { isDecisionItem } from '../queries/desk-attention.ts';

/** What an agent is told when its question cannot be answered without typing. */
export const QUESTION_CHOICES_REQUIRED =
  'A question needs at least two --option values and --recommend <n> (with --why "<one line>"), so the owner can answer without typing.';

/** Choices every question has anyway; they do not count as the asker's own options. */
const UNIVERSAL_CHOICE_IDS: ReadonlySet<string> = new Set([OWN_JUDGEMENT_CHOICE_ID, DISMISS_CHOICE_ID]);

/** Why a new Desk item that asks the owner something is refused, or null when it has complete choices. */
export function missingChoices(input: AppendInput): string | null {
  const ev = input.event;
  if (ev.type !== 'QuestionRaised' && ev.type !== 'DeskItemCreated') return null;
  const p = ev.payload;
  const kind = ev.type === 'QuestionRaised' ? 'question' : ev.payload.kind;
  const subkind = p.subkind ?? null;
  const options = p.options ?? [];
  const blocking = p.blocking === true;
  const isDecision = isDecisionItem(kind, subkind);
  if (!deskItemAsks({ kind, subkind, blocking, isDecision })) return null;
  // An agent's own question: the universal "use your own judgement" and "not needed" do not count as its choices.
  if (kind === 'question' && p.askedBy?.kind === 'agent' && !subkind) {
    const own = options.filter((o) => !UNIVERSAL_CHOICE_IDS.has(o.id));
    if (own.length < 2) return QUESTION_CHOICES_REQUIRED;
    if (!p.recommendation || !own.some((o) => o.id === p.recommendation)) return QUESTION_CHOICES_REQUIRED;
  }
  const decision = deskDecisionFor({
    kind,
    subkind,
    status: 'open',
    blocking,
    isDecision,
    options,
    recommendation: p.recommendation ?? null,
    recommendationReason: p.recommendationReason ?? null,
    data: (p.data ?? null) as Record<string, unknown> | null,
  });
  if (!decision) return `a ${subkind ?? kind} item that asks the owner needs choices`;
  if (decision.choices.length < deskChoiceMin(kind, subkind))
    return `a ${subkind ?? kind} item needs at least ${deskChoiceMin(kind, subkind)} choices`;
  // A null recommendation only comes from a kind that declares none (a workstation hold); refuse one that does not resolve.
  if (decision.recommended && !decision.choices.some((ch) => ch.id === decision.recommended?.choiceId))
    return `a ${subkind ?? kind} item needs one recommended choice`;
  return null;
}

/**
 * Refuses, inside the append transaction, a new Desk item that asks the owner something without complete choices and a
 * recommendation. It runs on new appends only: a projection rebuild replays stored events through the projectors and
 * never through the interceptors, so items already stored keep their buttons.
 */
export function createDeskChoicesInterceptor(): Interceptor {
  return async (_tx, inputs) => {
    for (const input of inputs) {
      const why = missingChoices(input);
      if (why) throw badRequest('choices_required', why);
    }
    return inputs;
  };
}
