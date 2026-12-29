import {
  type BoardCard,
  FREE_SHIFT_WAIT_QUESTION_DETAIL,
  freeShiftWaitSince,
  type HeldFor,
  HYGIENE_PROBLEM_LABEL,
  type HygieneProblemKind,
} from '@aom/shared';
import { Link } from 'react-router';
import { formatClockTime, formatDateTime } from '../lib/time.ts';
import { CardNotice } from './CardNotice.tsx';

const FIX = 'font-medium underline';

/**
 * "Waiting on you: merge / answer question": the open Desk items that wait on the viewer and hold this card. One item
 * links to that item on the Desk; several open the Desk filtered to the card.
 */
export function WaitingOnYouNotice({ card }: { card: Pick<BoardCard, 'id' | 'waitingOnYou'> }) {
  const list = card.waitingOnYou ?? [];
  const first = list[0];
  if (!first) return null;
  const labels = [...new Set(list.map((w) => w.label))];
  const to = list.length === 1 ? `/desk#desk-item-${first.deskItemId}` : `/desk?card=${card.id}`;
  return (
    <CardNotice
      testId="waiting-on-you"
      level="warning"
      summary={`Waiting on you: ${labels.join(' / ')}`}
      action={
        <Link to={to} data-testid="waiting-on-you-link" className={FIX}>
          {list.length === 1 ? 'Open on the desk' : `Open the ${list.length} items on the desk`}
        </Link>
      }
    />
  );
}

/**
 * Why the card is "Blocked": the open desk item holding it, with a link to the desk. When that item already waits on
 * the viewer (`waitingIds`), the Waiting on you notice carries the claim and the link, so this one only says what blocks it.
 */
export function BlockedReasonNotice({
  reason,
  waitingIds,
}: {
  reason: BoardCard['blockedReason'];
  waitingIds?: readonly string[] | undefined;
}) {
  if (!reason) return null;
  const more = reason.others > 0 ? ` (and ${reason.others} more)` : '';
  if (reason.wait)
    // The question is with an agent, not on the desk: say why it is not answered yet.
    return (
      <CardNotice
        testId="blocked-reason"
        level="danger"
        summary={`Blocked: ${reason.title}${more} (${freeShiftWaitSince(formatClockTime(reason.wait.since))})`}
        detail={FREE_SHIFT_WAIT_QUESTION_DETAIL}
      />
    );
  const summary = `Blocked: ${reason.title}${more}`;
  if (reason.deskItemId && waitingIds?.includes(reason.deskItemId))
    return <CardNotice testId="blocked-reason" level="danger" summary={summary} />;
  return (
    <CardNotice
      testId="blocked-reason"
      level="danger"
      summary={summary}
      detail="The card moves on when a manager answers this on your desk."
      action={
        <Link to="/desk" data-testid="blocked-reason-fix" className={FIX}>
          Answer on the desk
        </Link>
      }
    />
  );
}

/** A queued build card held for its group's builder: who, and what that builder is doing. */
export function GroupReservationNotice({
  reservation,
  heldFor,
}: {
  reservation: BoardCard['groupReservation'];
  /** The card's workability names its holder (it cannot start the card now): that warning says it, so this one is not shown. */
  heldFor?: HeldFor | undefined;
}) {
  if (!reservation || heldFor) return null;
  const { name, workingOn } = reservation;
  const summary = workingOn
    ? `Reserved for ${name}, who works on ${workingOn.ref} of the same group`
    : reservation.online
      ? `Reserved for ${name} (free, will be offered next)`
      : reservation.waitsUntil
        ? `Reserved for ${name}, who is offline. Waits until ${formatClockTime(reservation.waitsUntil)}, then any builder may take it.`
        : `Reserved for ${name}, who is offline (until ${formatDateTime(reservation.until)} at the latest)`;
  return (
    <CardNotice
      testId="group-reservation"
      level="warning"
      summary={summary}
      detail={`The group's cards go to one builder in order. If ${name} starts other work, any builder who may take this card can claim it.`}
    />
  );
}

/** The card's BA task waits for a free shift: every BA that could work it is on a workstation at its shift limit. */
export function BaWaitNotice({ wait }: { wait: BoardCard['baWait'] }) {
  if (!wait) return null;
  return (
    <CardNotice
      testId="ba-wait"
      level="warning"
      summary={`BA task ${freeShiftWaitSince(formatClockTime(wait.since))}`}
      detail="The workstation of the BA is at its shift limit. Once the task has waited two minutes, it gets the next free shift before a new card."
    />
  );
}

/** The Desk item ids behind a card's Waiting on you notice. */
export const waitingIdsOf = (card: Pick<BoardCard, 'waitingOnYou'>): string[] =>
  (card.waitingOnYou ?? []).map((w) => w.deskItemId);

/** Open repository hygiene findings (a conflict, a failed login, an unconfirmed branch) on the card's repository. */
export function HygieneNotice({
  findings,
  projectId,
}: {
  findings: BoardCard['hygiene'];
  projectId: string | undefined;
}) {
  const f = findings?.[0];
  if (!findings || !f) return null;
  const label = HYGIENE_PROBLEM_LABEL[f.kind as HygieneProblemKind] ?? 'Repository problem';
  const more = findings.length > 1 ? ` (and ${findings.length - 1} more)` : '';
  return (
    <CardNotice
      testId="hygiene-warning"
      level="warning"
      summary={`${f.repoName}: ${label}${more}`}
      {...(f.detail ? { detail: f.detail } : {})}
      action={
        projectId && (
          <Link to={`/projects/${projectId}/settings#repos`} data-testid="hygiene-fix" className={FIX}>
            Open repository settings
          </Link>
        )
      }
    />
  );
}

/** The project's budget as it touches this card: paused (it will not start), nearly used up, or overridden. */
export function BudgetNotice({
  budget,
  projectId,
}: {
  budget: BoardCard['budget'];
  projectId: string | undefined;
}) {
  if (!budget) return null;
  const pct = budget.percent !== null ? ` (${Math.round(budget.percent)}% spent)` : '';
  const resets = new Date(budget.resetsAt).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const summary =
    budget.state === 'paused'
      ? `Waiting: the project's monthly budget is used up${pct}`
      : budget.state === 'overridden'
        ? `The monthly budget is used up, but dispatching continues (overridden)${pct}`
        : `The monthly budget is nearly used up${pct}`;
  const detail =
    budget.state === 'paused'
      ? `Nothing new starts until the budget is raised, overridden, or resets on ${resets}.`
      : `At 100% dispatching pauses. It resets on ${resets}.`;
  return (
    <CardNotice
      testId="budget-warning"
      level={budget.state === 'paused' ? 'danger' : 'warning'}
      summary={summary}
      detail={detail}
      action={
        budget.canEdit &&
        projectId && (
          <Link to={`/projects/${projectId}/settings#budget`} data-testid="budget-fix" className={FIX}>
            Open budget settings
          </Link>
        )
      }
    />
  );
}
