import { type AiSeats, type CrewPreset, seatCheck } from '@aom/shared';
import { Link } from 'react-router';
import { ChoosePlanLink } from '../ai-capacity/AccountCapacity.tsx';
import { Skeleton } from '../ui.tsx';
import {
  AGENTS_AT_ONCE,
  AI_PLAN_TITLE,
  CREW_WANTS,
  DO_THIS,
  FITS_AI_PLAN,
  FITS_PLAN,
  NO_AI_ROW,
  SEATS_UNKNOWN_TEXT,
  SEATS_UNKNOWN_VALUE,
} from './words.ts';

/** The "Your AI plan" card (boards np-04, np-09): how many agents the plan runs at once, and whether the crew fits. */
export function AiPlanCard({ crew, seats }: { crew: CrewPreset; seats: AiSeats }) {
  const check = seatCheck(crew, seats);
  return (
    <section
      aria-label={AI_PLAN_TITLE}
      data-testid="ai-plan-card"
      data-state={seats.state}
      className="rounded-control border border-line bg-surface p-3 text-sm"
    >
      <h3 className="font-semibold text-fg">{AI_PLAN_TITLE}</h3>
      {seats.state === 'waiting' && <Skeleton className="mt-2 h-4 w-40" />}
      {seats.state === 'none' && (
        <p className="mt-1 flex flex-wrap items-center gap-2" data-testid="ai-plan-none">
          <span className="text-fg">{NO_AI_ROW}</span>
          <Link to="/settings/computers" className="font-medium text-brand-text hover:underline">
            {DO_THIS}
          </Link>
        </p>
      )}
      {seats.state === 'unknown' && (
        <div className="mt-1" data-testid="ai-plan-unknown">
          <p className="font-medium text-fg">{SEATS_UNKNOWN_VALUE}</p>
          <p className="text-muted">{SEATS_UNKNOWN_TEXT}</p>
          <ChoosePlanLink />
        </div>
      )}
      {seats.state === 'known' && (
        <div className="mt-1" data-testid="ai-plan-known">
          <p className="font-medium text-fg">{AGENTS_AT_ONCE(Math.min(crew.seatNeed, seats.seats))}</p>
          <p className="text-muted">
            {check === 'over'
              ? CREW_WANTS(crew.seatNeed)
              : seats.label === 'AI' || seats.label === 'An API key'
                ? FITS_AI_PLAN
                : FITS_PLAN(seats.label)}
          </p>
        </div>
      )}
    </section>
  );
}
