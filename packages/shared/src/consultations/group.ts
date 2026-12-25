import type { ConsultationEndReason, ConsultationOutcome } from './index.ts';

/**
 * A group (or file-order) consultation: participants take turns in order; a turn proposes an outcome, agrees with the
 * current proposal or votes no-answer. It ends when every participant agrees with the same proposal, when every one
 * voted no-answer, or at its limit (docs/investigations/GWP-615-*.md section 4.5). Pure.
 */

export interface GroupOrder {
  first: string;
  after: string;
}

export interface GroupProposal {
  kind: 'answer' | 'decision';
  text: string;
  order?: GroupOrder;
  by: string;
  turn: number;
}

export type GroupStance =
  | { type: 'propose'; kind: 'answer' | 'decision'; text: string; order?: GroupOrder }
  | { type: 'agree' }
  | { type: 'no_answer' };

export interface GroupState {
  /** Every participant, in turn order (active answerers). */
  participants: string[];
  /** Rounds the organization allows (clamped); one round is one turn of every participant. */
  maxRounds: number;
  /** Answering turns used so far (GWP-614's per-turn counter). */
  roundsUsed: number;
  proposal: GroupProposal | null;
  /** Participants that agree with the current proposal. */
  agreed: string[];
  /** Participants whose last stance was a no-answer vote. */
  noAnswer: string[];
}

export type GroupStep =
  | {
      status: 'open';
      roundsUsed: number;
      proposal: GroupProposal | null;
      agreed: string[];
      noAnswer: string[];
    }
  | {
      status: 'ended';
      roundsUsed: number;
      outcome: ConsultationOutcome;
      reason: ConsultationEndReason;
      proposal: GroupProposal | null;
      agreed: string[];
      noAnswer: string[];
      detail?: string;
    };

export class GroupStanceError extends Error {}

/** One round is a turn of every participant: the group's turn cap. */
export const groupTurnCap = (maxRounds: number, participants: number): number =>
  Math.max(1, maxRounds) * Math.max(1, participants);

const sameMembers = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && b.every((x) => a.includes(x));

/** The outcome when everybody agrees, or everybody voted no-answer; null otherwise. */
export function consensusOf(
  s: Pick<GroupState, 'participants' | 'proposal' | 'agreed' | 'noAnswer'>,
): 'proposal' | 'no_answer' | null {
  if (s.proposal && sameMembers(s.agreed, s.participants)) return 'proposal';
  if (sameMembers(s.noAnswer, s.participants)) return 'no_answer';
  return null;
}

/** The last proposal and the stances, for the end detail at a limit. */
export function groupSummary(s: Pick<GroupState, 'proposal' | 'agreed' | 'noAnswer'>): string {
  const p = s.proposal
    ? `last proposal (${s.proposal.kind}): ${s.proposal.text.slice(0, 600)}`
    : 'no proposal was made';
  return `${p}; agreed: ${s.agreed.length}; voted no answer: ${s.noAnswer.length}`;
}

/** Applies one participant's stance; throws GroupStanceError for a stance the state does not allow. */
export function stepGroupConsultation(s: GroupState, participant: string, stance: GroupStance): GroupStep {
  if (!s.participants.includes(participant))
    throw new GroupStanceError('only a participant of the group may take a turn');
  const used = s.roundsUsed + 1;
  let proposal = s.proposal;
  let agreed = s.agreed.filter((a) => a !== participant);
  const noAnswer = s.noAnswer.filter((a) => a !== participant);
  if (stance.type === 'propose') {
    proposal = {
      kind: stance.kind,
      text: stance.text,
      ...(stance.order ? { order: stance.order } : {}),
      by: participant,
      turn: used,
    };
    agreed = [participant];
  } else if (stance.type === 'agree') {
    if (!proposal) throw new GroupStanceError('there is no proposal to agree with yet: propose one');
    agreed = [...agreed, participant];
  } else {
    noAnswer.push(participant);
  }
  const next = { participants: s.participants, proposal, agreed, noAnswer };
  const consensus = consensusOf(next);
  if (consensus === 'proposal' && proposal)
    return { status: 'ended', roundsUsed: used, outcome: proposal.kind, reason: 'answered', ...next };
  if (consensus === 'no_answer')
    return { status: 'ended', roundsUsed: used, outcome: 'no_answer', reason: 'no_answer', ...next };
  const cap = groupTurnCap(s.maxRounds, s.participants.length);
  if (used >= cap)
    return {
      status: 'ended',
      roundsUsed: used,
      outcome: 'no_answer',
      reason: 'round_limit',
      ...next,
      detail: `the group used all ${s.maxRounds} rounds (${cap} turns); ${groupSummary(next)}`,
    };
  return { status: 'open', roundsUsed: used, ...next };
}

/**
 * A group an agent asks for waits for Ada's approval (docs/investigations/GWP-644-*.md): `pending` until she approves or
 * refuses it, or until it falls back to a two-party consultation with the first colleague named (no decision within
 * `CONSULT_CHAIN.groupApprovalMinutes`, or no active Ada). Only the first decision counts. Approval only lets the group
 * talk: it grants no right, budget or permission.
 */
export type GroupApprovalStatus = 'pending' | 'approved' | 'refused' | 'fallback';
export type GroupFallbackWhy = 'timeout' | 'no_ada';
/** The end reason of a group that fell back to its first colleague. */
export const GROUP_NOT_APPROVED = 'group_not_approved';

/** A decision that came after the first one: logged, never applied. */
export interface GroupDecisionIgnored {
  by: string;
  at: string;
  attempted: 'approve' | 'refuse';
}

/** What the consultation keeps of its approval (`consultations.approval`). */
export interface GroupApprovalState {
  status: GroupApprovalStatus;
  requestedAt: string;
  deadlineAt: string;
  decidedAt?: string;
  /** Ada's agent id, or `system` for a fallback. */
  by?: string;
  /** Ada's refusal reason (org text). */
  reason?: string;
  fallback?: {
    reason: typeof GROUP_NOT_APPROVED;
    why: GroupFallbackWhy;
    /** The two-party consultation with the first colleague; null when that one could not be opened. */
    consultationId: string | null;
    refused?: string;
  };
  ignored?: GroupDecisionIgnored[];
}

/** One line per step of a group's approval, oldest first (the CLI and the web view show these). */
export function groupApprovalLines(
  a: GroupApprovalState,
  names: (id: string) => string = (id) => id,
): string[] {
  const lines = [`Asked for a group; waiting for Ada's approval until ${a.deadlineAt}.`];
  if (a.status === 'approved')
    lines.push(`Ada approved the group${a.decidedAt ? ` at ${a.decidedAt}` : ''}.`);
  if (a.status === 'refused') lines.push(`Ada refused the group: ${a.reason ?? 'no reason given'}`);
  if (a.status === 'fallback' && a.fallback) {
    const why = a.fallback.why === 'no_ada' ? 'no active Ada' : 'Ada did not decide in time';
    lines.push(
      a.fallback.consultationId
        ? `Not approved (${why}): the first colleague was asked alone in consultation ${a.fallback.consultationId}.`
        : `Not approved (${why}): the first colleague could not be asked (${a.fallback.refused ?? 'refused'}).`,
    );
  }
  for (const i of a.ignored ?? [])
    lines.push(`A late ${i.attempted} by ${names(i.by)} at ${i.at} was ignored (already decided).`);
  return lines;
}
