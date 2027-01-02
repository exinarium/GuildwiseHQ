import type { TeamCapacity } from '@aom/shared';
import { Link } from 'react-router';
import { ChoosePlanLink } from '../ai-capacity/AccountCapacity.tsx';
import { formatUntil } from '../UsageLimitBanner.tsx';
import { Panel, Skeleton } from '../ui.tsx';
import {
  ADD_AI_ACCOUNT,
  AT_LIMIT,
  CAPACITY_LABEL,
  DO_THIS,
  FOR_MORE_AT_ONCE,
  NO_AI_ROW,
  RESETS_UNKNOWN,
  resetsAt,
  roomForMore,
  SEATS_UNKNOWN_TEXT,
  SEATS_UNKNOWN_VALUE,
  seatsBusy,
  someLimited,
  takeTurns,
} from './words.ts';

const AI_SETTINGS = '/settings/computers';
const MAX_BARS = 12;

export function CapacityPanel({ capacity, now }: { capacity: TeamCapacity; now: Date }) {
  return (
    <Panel data-testid="team-capacity" className="flex flex-col gap-1.5">
      <span data-testid="team-capacity-state" className="sr-only">
        {capacity.state}
      </span>
      <p className="text-xs font-semibold tracking-wide text-subtle">{CAPACITY_LABEL}</p>
      <Body capacity={capacity} now={now} />
    </Panel>
  );
}

function Body({ capacity, now }: { capacity: TeamCapacity; now: Date }) {
  switch (capacity.state) {
    case 'waiting':
      return <Skeleton className="h-5 w-2/3" />;
    case 'none':
      return (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-semibold text-fg">{NO_AI_ROW}</span>
          <Link to={AI_SETTINGS} className="font-medium text-brand-text hover:underline">
            {DO_THIS}
          </Link>
        </p>
      );
    case 'unknown':
      return (
        <>
          <p className="text-lg font-semibold text-fg">{SEATS_UNKNOWN_VALUE}</p>
          <p className="text-sm text-muted">{SEATS_UNKNOWN_TEXT}</p>
          <ChoosePlanLink />
        </>
      );
    case 'limited':
      return (
        <>
          <p className="text-lg font-semibold text-fg">{AT_LIMIT}</p>
          <p className="text-sm text-muted">
            {capacity.until ? resetsAt(formatUntil(capacity.until, now)) : RESETS_UNKNOWN}
          </p>
        </>
      );
    case 'known': {
      const bars = Math.min(capacity.seats, MAX_BARS);
      return (
        <>
          <p className="text-lg font-semibold text-fg">{seatsBusy(capacity.busy, capacity.seats)}</p>
          <div aria-hidden="true" className="flex gap-1">
            {Array.from({ length: bars }, (_, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed row of bars
                key={i}
                className={`h-2 w-6 rounded-full ${i < capacity.busy ? 'bg-brand' : 'bg-sunken'}`}
              />
            ))}
          </div>
          {capacity.agents > capacity.seats ? (
            <p className="text-sm text-muted">
              {takeTurns(capacity.agents, capacity.seats)}{' '}
              <Link to={AI_SETTINGS} className="font-medium text-brand-text hover:underline">
                {ADD_AI_ACCOUNT}
              </Link>
              {FOR_MORE_AT_ONCE}
            </p>
          ) : (
            <p className="text-sm text-muted">{roomForMore(capacity.seats - capacity.agents)}</p>
          )}
          {capacity.partialUntil !== null && (
            <p className="text-sm text-muted">{someLimited(formatUntil(capacity.partialUntil, now))}</p>
          )}
        </>
      );
    }
  }
}
