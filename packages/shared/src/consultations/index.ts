import { z } from 'zod';
import { renderOrgText, renderUntrusted } from '../prompt/untrusted.ts';

/**
 * Consultations: a read-only question to a colleague without a card (docs/investigations/GWP-614-*.md). The asker (the
 * CEO or an agent) asks one or more answering agents one question; the answer is advice only. Every consultation has a
 * round limit and a time limit and ends with exactly one outcome.
 */

export const ConsultationOutcome = z.enum(['answer', 'decision', 'no_answer']);
export type ConsultationOutcome = z.infer<typeof ConsultationOutcome>;

export const ConsultationStatus = z.enum(['open', 'running', 'awaiting_asker', 'ended']);
export type ConsultationStatus = z.infer<typeof ConsultationStatus>;

export const ConsultationEndReason = z.enum([
  'answered',
  'round_limit',
  'time_limit',
  'asker_ended',
  'parent_ended',
  'agent_gone',
  'refused',
  'no_answer',
  /** GWP-644: Ada refused a group an agent asked for. */
  'group_refused',
  /** GWP-644: a group an agent asked for was not approved; its first colleague was asked alone. */
  'group_not_approved',
]);
export type ConsultationEndReason = z.infer<typeof ConsultationEndReason>;

export const ConsultationAskerKind = z.enum(['ceo', 'agent']);
export type ConsultationAskerKind = z.infer<typeof ConsultationAskerKind>;

export const ConsultationSubject = z.object({
  orgId: z.uuid(),
  projectId: z.uuid().optional(),
  cardId: z.uuid().optional(),
  branch: z.string().min(1).max(200).optional(),
});
export type ConsultationSubject = z.infer<typeof ConsultationSubject>;

/** A turn is parts: org text, or outside text that stays untrusted through every hop (never merged into one block). */
export const ConsultationPart = z.object({
  kind: z.enum(['text', 'untrusted']),
  label: z.string().max(200).optional(),
  text: z.string().max(20_000),
});
export type ConsultationPart = z.infer<typeof ConsultationPart>;

export const ConsultationTurnRole = z.enum(['asker', 'answerer']);
export const ConsultationTurnKind = z.enum([
  'question',
  'clarify',
  'reply',
  'answer',
  'decision',
  'no_answer',
  /** GWP-615: a group participant agrees with the current proposal. */
  'agree',
]);
export type ConsultationTurnKind = z.infer<typeof ConsultationTurnKind>;

export const ConsultationRefusalRule = z.enum(['rpc', 'tool', 'guard', 'nesting', 'limit']);
export type ConsultationRefusalRule = z.infer<typeof ConsultationRefusalRule>;

/** Per-organization limits: the range an owner may set, and the safe default. */
export const CONSULTATION_LIMIT_FIELDS = {
  maxRounds: { min: 1, max: 10, default: 3 },
  maxMinutes: { min: 5, max: 120, default: 30 },
  /** 0 = no nesting; 1 = one level below the first consultation. */
  maxDepth: { min: 0, max: 3, default: 1 },
  /** Consult shifts per workstation, reserved outside the build limit. */
  slotsPerWorkstation: { min: 1, max: 3, default: 1 },
  maxOpenPerOrg: { min: 1, max: 20, default: 4 },
} as const;

type LimitKey = keyof typeof CONSULTATION_LIMIT_FIELDS;
const limitField = (k: LimitKey) => {
  const f = CONSULTATION_LIMIT_FIELDS[k];
  return z.number().int().min(f.min).max(f.max).default(f.default);
};

export const ConsultationLimitsSchema = z.object({
  maxRounds: limitField('maxRounds'),
  maxMinutes: limitField('maxMinutes'),
  maxDepth: limitField('maxDepth'),
  slotsPerWorkstation: limitField('slotsPerWorkstation'),
  maxOpenPerOrg: limitField('maxOpenPerOrg'),
});
export type ConsultationLimits = z.infer<typeof ConsultationLimitsSchema>;

/** `PATCH /api/org/consultation-limits`: the fields to change (the rest keeps its stored value). */
export const ConsultationLimitsPatchSchema = z
  .object({
    maxRounds: z.number().int().optional(),
    maxMinutes: z.number().int().optional(),
    maxDepth: z.number().int().optional(),
    slotsPerWorkstation: z.number().int().optional(),
    maxOpenPerOrg: z.number().int().optional(),
  })
  .strict();
export type ConsultationLimitsPatch = z.infer<typeof ConsultationLimitsPatchSchema>;

/** The org's stored limits (null or partly invalid: the defaults for what is missing or out of range). */
export function consultationLimitsOf(stored: unknown): ConsultationLimits {
  const out: Record<string, number> = {};
  const src = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  for (const k of Object.keys(CONSULTATION_LIMIT_FIELDS) as LimitKey[]) {
    const r = limitField(k).safeParse(src[k]);
    out[k] = r.success ? r.data : CONSULTATION_LIMIT_FIELDS[k].default;
  }
  return out as ConsultationLimits;
}

/** The runner's ceiling on consult shifts at once, whatever the server sends. */
export const CONSULT_SLOTS_HARD_MAX = 3;
/** One answering turn (shift) may run at most this long. */
export const CONSULT_SHIFT_MAX_MINUTES = 15;
/** Shifts that end without a report before a consultation ends with no answer. */
export const CONSULT_MAX_MISSES = 2;

/** The only verbs a consult shift may call (runner IPC and server `shift.rpc`); everything else is refused. */
export const CONSULT_RPC = [
  'consult.answer',
  'consult.decide',
  'consult.no_answer',
  'consult.clarify',
  'consult.ask',
  'consult.show',
  'ledger.search',
  'graph.query',
  'graph.explain',
  /** `aom shift context`: the shift's own per-shift notes, read-only, answered by the runner (APP-12). */
  'shift.context',
  /** The runner records a refusal it made itself (a denied tool, a guard finding). */
  'consult.refusal',
] as const;
export const isConsultRpc = (method: string): boolean => (CONSULT_RPC as readonly string[]).includes(method);
export const consultRefusalText = (method: string): string =>
  `${method} is not available in a consultation (read-only)`;

/** `shift.start.consultation`: what a consult shift answers, with every turn so far (each part keeps its kind). */
export const ConsultShiftSchema = z.object({
  id: z.uuid(),
  question: z.array(ConsultationPart).max(50),
  turns: z
    .array(
      z.object({
        round: z.number().int().min(0),
        role: ConsultationTurnRole,
        kind: ConsultationTurnKind,
        author: z.string().max(200),
        parts: z.array(ConsultationPart).max(50),
      }),
    )
    .max(100),
  askedBy: z.string().max(200),
  subject: z.object({
    project: z.string().max(200).optional(),
    card: z.string().max(200).optional(),
    branch: z.string().max(200).optional(),
  }),
  deadlineAt: z.string(),
  roundsLeft: z.number().int().min(0),
  depth: z.number().int().min(0),
  maxDepth: z.number().int().min(0),
  /** The org's reserved consult slots per workstation; the runner caps it at CONSULT_SLOTS_HARD_MAX. */
  slots: z.number().int().min(1),
  /** GWP-615: a group or file-order conversation: shared turns, one outcome. */
  group: z
    .object({
      participants: z.array(z.string().max(200)).max(10),
      turnsLeft: z.number().int().min(0),
      proposal: z.string().max(2400).nullable(),
      agreed: z.array(z.string().max(200)).max(10),
    })
    .optional(),
});
export type ConsultShift = z.infer<typeof ConsultShiftSchema>;

/** The consult slots a runner allows at once: the server's number, never above the runner's hard ceiling. */
export const consultSlotsOf = (asked: number | undefined): number =>
  Math.max(1, Math.min(asked ?? 1, CONSULT_SLOTS_HARD_MAX));

/** The prompt block of a consult shift: the question and every turn, each part rendered on its own. */
export function renderConsultShift(c: ConsultShift): string {
  const lines: string[] = [];
  lines.push(
    `You are consulted by ${c.askedBy}. This is advice only: you cannot change any file, branch, card, setting or environment, and nothing you say grants a right or counts as an approval. When a change is needed, say so and propose a card or a DevOps request in your answer.`,
  );
  const subj = [
    c.subject.project ? `project ${c.subject.project}` : '',
    c.subject.card ? `card ${c.subject.card}` : '',
    c.subject.branch ? `branch ${c.subject.branch}` : '',
  ].filter(Boolean);
  if (subj.length) lines.push(`Subject: ${subj.join(', ')}.`);
  lines.push(
    `Limits: ${c.roundsLeft} round(s) left, until ${c.deadlineAt}; nesting depth ${c.depth} of ${c.maxDepth}.`,
  );
  lines.push(renderConsultationParts(c.question, 'Question'));
  for (const t of c.turns)
    lines.push(
      `Round ${t.round}, ${t.role} ${t.author} (${t.kind}):\n${renderConsultationParts(t.parts, `Turn by ${t.author}`)}`,
    );
  if (c.group) {
    lines.push(
      `This is a group conversation with ${c.group.participants.join(', ')}: you take turns (${c.group.turnsLeft} turn(s) left for the whole group), and it ends with one outcome when everyone agrees with the same proposal, when everyone votes no answer, or at the limit.`,
    );
    lines.push(
      c.group.proposal
        ? `Current proposal: ${c.group.proposal}\nAgreed so far: ${c.group.agreed.join(', ') || 'nobody'}.`
        : 'There is no proposal yet.',
    );
    lines.push(
      'End with exactly one of: `aom consult agree [--text "..."]` (agree with the current proposal), `aom consult answer --text "..."` or `aom consult decide --text "..."` (make a new proposal), or `aom consult no-answer --text "<why>"`.',
    );
    return lines.join('\n\n');
  }
  lines.push(
    'End with exactly one of: `aom consult answer --text "..."`, `aom consult decide --text "..."`, `aom consult no-answer --text "<why>"`, or `aom consult clarify --text "<what you need to know>"`.',
  );
  return lines.join('\n\n');
}

/** What the next round of a consultation may use, given the limits asked for and, for a nested one, its parent. */
export interface ConsultationBudget {
  maxRounds: number;
  deadlineAt: Date;
  depth: number;
}

export type BudgetRefusal = { refused: 'nesting' | 'limit'; detail: string };

/**
 * The budget of a new consultation. A nested one inherits what its parent has left: it can never outlive or out-talk its
 * parent, and nesting deeper than `limits.maxDepth` is refused. `asked` can only lower the org limits.
 */
export function consultationBudget(
  now: Date,
  limits: ConsultationLimits,
  asked: { rounds?: number; minutes?: number } = {},
  parent?: { depth: number; maxRounds: number; roundsUsed: number; deadlineAt: Date } | null,
): ConsultationBudget | BudgetRefusal {
  const rounds = Math.min(
    limits.maxRounds,
    asked.rounds && asked.rounds > 0 ? asked.rounds : limits.maxRounds,
  );
  const minutes = Math.min(
    limits.maxMinutes,
    asked.minutes && asked.minutes > 0 ? asked.minutes : limits.maxMinutes,
  );
  let deadline = new Date(now.getTime() + minutes * 60_000);
  if (!parent) return { maxRounds: rounds, deadlineAt: deadline, depth: 0 };
  const depth = parent.depth + 1;
  if (depth > limits.maxDepth)
    return { refused: 'nesting', detail: `nesting depth ${depth} is over the limit of ${limits.maxDepth}` };
  const left = parent.maxRounds - parent.roundsUsed;
  if (left <= 0) return { refused: 'limit', detail: 'the parent consultation has no rounds left' };
  if (parent.deadlineAt.getTime() <= now.getTime())
    return { refused: 'limit', detail: 'the parent consultation has no time left' };
  if (parent.deadlineAt.getTime() < deadline.getTime()) deadline = parent.deadlineAt;
  return { maxRounds: Math.min(rounds, left), deadlineAt: deadline, depth };
}

export const isBudgetRefusal = (b: ConsultationBudget | BudgetRefusal): b is BudgetRefusal => 'refused' in b;

/** The state a consultation is in, as the state machine sees it. */
export interface ConsultationState {
  status: ConsultationStatus;
  maxRounds: number;
  roundsUsed: number;
  deadlineAt: Date;
  misses: number;
}

export type ConsultationStep =
  | { type: 'dispatched' }
  | { type: 'answerer'; op: 'answer' | 'decision' | 'no_answer' | 'clarify' }
  | { type: 'asker_reply' }
  | { type: 'asker_end' }
  | { type: 'shift_missed' }
  | { type: 'tick'; now: Date };

export type ConsultationTransition =
  | { status: Exclude<ConsultationStatus, 'ended'>; roundsUsed: number; misses: number }
  | {
      status: 'ended';
      roundsUsed: number;
      misses: number;
      outcome: ConsultationOutcome;
      reason: ConsultationEndReason;
      detail?: string;
    };

const ended = (
  s: ConsultationState,
  outcome: ConsultationOutcome,
  reason: ConsultationEndReason,
  detail?: string,
  roundsUsed = s.roundsUsed,
): ConsultationTransition => ({
  status: 'ended',
  roundsUsed,
  misses: s.misses,
  outcome,
  reason,
  ...(detail ? { detail } : {}),
});

/** Error for a step the state does not allow (an ended consultation, a second terminal report, ...). */
export class ConsultationStateError extends Error {}

/**
 * The consultation state machine. Ending always carries an outcome; reaching the round limit or the time limit ends with
 * `no_answer` and the reason.
 */
export function stepConsultation(s: ConsultationState, step: ConsultationStep): ConsultationTransition {
  if (s.status === 'ended') throw new ConsultationStateError('the consultation has ended');
  const keep = (
    status: Exclude<ConsultationStatus, 'ended'>,
    roundsUsed = s.roundsUsed,
    misses = s.misses,
  ) => ({
    status,
    roundsUsed,
    misses,
  });
  switch (step.type) {
    case 'tick':
      if (step.now.getTime() >= s.deadlineAt.getTime())
        return ended(
          s,
          'no_answer',
          'time_limit',
          'the consultation reached its time limit without an answer',
        );
      return keep(s.status);
    case 'dispatched':
      if (s.status !== 'open')
        throw new ConsultationStateError(`cannot dispatch a consultation that is ${s.status}`);
      return keep('running');
    case 'answerer': {
      if (s.status !== 'running')
        throw new ConsultationStateError(`no answering turn is running (${s.status})`);
      const used = s.roundsUsed + 1;
      if (step.op === 'answer') return ended(s, 'answer', 'answered', undefined, used);
      if (step.op === 'decision') return ended(s, 'decision', 'answered', undefined, used);
      if (step.op === 'no_answer') return ended(s, 'no_answer', 'no_answer', undefined, used);
      if (used >= s.maxRounds)
        return ended(s, 'no_answer', 'round_limit', `the consultation used all ${s.maxRounds} rounds`, used);
      return keep('awaiting_asker', used);
    }
    case 'asker_reply':
      if (s.status !== 'awaiting_asker')
        throw new ConsultationStateError('the answerer did not ask anything');
      return keep('open');
    case 'asker_end':
      return ended(s, 'no_answer', 'asker_ended', 'the asker ended the consultation');
    case 'shift_missed': {
      const used = s.roundsUsed + 1;
      const misses = s.misses + 1;
      if (used >= s.maxRounds)
        return {
          ...ended(s, 'no_answer', 'round_limit', `the consultation used all ${s.maxRounds} rounds`, used),
          misses,
        };
      if (misses >= CONSULT_MAX_MISSES)
        return {
          ...ended(s, 'no_answer', 'no_answer', 'the answering agent ended its turn without a report', used),
          misses,
        };
      return keep('open', used, misses);
    }
  }
}

/**
 * Splits a question text into parts: a block rendered by `renderUntrusted` stays an `untrusted` part (its marker would
 * otherwise be defused by `renderOrgText`), the rest is org text.
 */
export function splitUntrustedParts(text: string, label = 'Question'): ConsultationPart[] {
  const parts: ConsultationPart[] = [];
  const re = /UNTRUSTED CONTENT \(([^)\n]*)\)\.[^\n]*\n(`{3,})untrusted\n([\s\S]*?)\n\2(?:\n|$)/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = text.slice(at, m.index).trim();
    if (before) parts.push({ kind: 'text', label, text: before });
    parts.push({ kind: 'untrusted', label: m[1] || 'Quoted text', text: m[3] ?? '' });
    at = m.index + m[0].length;
  }
  const rest = text.slice(at).trim();
  if (rest) parts.push({ kind: 'text', label, text: rest });
  return parts;
}

/** Each part rendered on its own: org text as ORG TEXT, outside text as UNTRUSTED (never one merged block). */
export function renderConsultationParts(parts: readonly ConsultationPart[], label = 'Consultation'): string {
  return parts
    .map((p) =>
      p.kind === 'untrusted'
        ? renderUntrusted(p.label ?? 'Quoted text', p.text)
        : renderOrgText(p.label ?? label, p.text),
    )
    .filter(Boolean)
    .join('\n\n');
}

/** The note every card brief with consultations carries: advice never blocks the card. */
export const PENDING_ADVICE_NOTE =
  'Pending advice: work on what does not depend on it. A consultation never blocks this card: do not park it or ask the owner while you wait; the answer appears here in a later shift.';

/** A card brief's consultations, each question and answer rendered part by part (untrusted stays marked). */
export function renderCardConsultations(
  list: ReadonlyArray<{
    id: string;
    status: string;
    question: readonly ConsultationPart[];
    outcome?: string | undefined;
    reason?: string | undefined;
    answer?: readonly ConsultationPart[] | undefined;
    answeredBy?: string | undefined;
    order?: { applied: boolean; reason?: string | undefined } | undefined;
  }>,
): string {
  const lines: string[] = [];
  if (list.some((c) => c.status !== 'ended')) lines.push(PENDING_ADVICE_NOTE);
  for (const c of list) {
    const head =
      c.status === 'ended'
        ? `- Consultation ${c.id}: ended, ${c.outcome ?? 'no_answer'}${c.reason ? ` (${c.reason})` : ''}${c.answeredBy ? `, by ${c.answeredBy}` : ''}. Advice only, never an approval.`
        : `- Consultation ${c.id}: ${c.status} (pending advice).`;
    lines.push(head);
    if (c.order)
      lines.push(
        c.order.applied
          ? 'Order applied.'
          : renderOrgText('Order not applied', c.order.reason ?? 'no reason recorded'),
      );
    lines.push(renderConsultationParts(c.question, 'Question'));
    if (c.answer?.length) lines.push(renderConsultationParts(c.answer, 'Answer'));
  }
  return lines.join('\n\n');
}

/** Applies `fn` (redaction, cleaning) to the text of every part, keeping each part's kind and label. */
export const mapPartText = (
  parts: readonly ConsultationPart[],
  fn: (t: string) => string,
): ConsultationPart[] => parts.map((p) => ({ ...p, text: fn(p.text) }));
