import type { HeldFor, Workability } from '@aom/shared';
import { heldForText } from '@aom/shared';
import { Link } from 'react-router';
import { formatClockTime, formatDateTime } from '../lib/time.ts';
import { CardNotice } from './CardNotice.tsx';

/** The latest time a held card waits, for the reader: the clock time today, else the date and time. */
function localUntil(iso: string): string {
  return new Date(iso).toDateString() === new Date().toDateString()
    ? formatClockTime(iso)
    : formatDateTime(iso);
}

/** Why a held card goes to one agent, and what happens after the hold ends. */
const HELD_DETAIL: Record<HeldFor['hold'], string> = {
  group:
    "The group's cards go to one builder in order. After that time any builder who may take it can claim it.",
  affinity:
    'The card is kept for the agent who worked on it. After that time anyone who may take it can claim it.',
};

/** HR board URL with the Hire form opened and prefilled for what a `blocked` card is missing. */
export function hireUrlFor(w: Workability, projectId: string | undefined): string | null {
  if (!w.hire) return null;
  const q = new URLSearchParams({ hire: w.hire.roleKey });
  if (w.hire.seniority) q.set('seniority', w.hire.seniority);
  if (projectId) q.set('projectId', projectId);
  return `/agents?${q.toString()}`;
}

/**
 * The "this card may never move" warning, as a banner on the card: amber when agents exist but are away or busy
 * (waiting), red when nobody hired could ever take the stage (blocked). The reason is written out on the card; for a
 * blocked card a link opens the HR board's Hire form prefilled with the missing role. A card kept for one agent who
 * cannot start it now names that agent and the latest time it waits, in the reader's time. Renders nothing for a
 * workable card.
 * The links are the same in every view.
 */
export function WorkabilityWarning({
  workability,
  projectId,
  className = '',
}: {
  workability: Workability | undefined;
  projectId?: string | undefined;
  className?: string;
}) {
  if (!workability || workability.ok) return null;
  const blocked = workability.level !== 'waiting';
  const { heldFor } = workability;
  const reason = heldFor
    ? heldForText(heldFor, localUntil(heldFor.until))
    : (workability.reason ?? (blocked ? 'Not workable' : 'Waiting'));
  const hireUrl = hireUrlFor(workability, projectId);
  const settingsUrl =
    workability.settings === 'repositories' && projectId ? `/projects/${projectId}/settings#repos` : null;
  // Nobody on the team does the step: a plain "Hire" (the notice already names the role).
  const hireLabel = workability.nobody
    ? 'Hire'
    : workability.hire
      ? `Hire ${workability.hire.seniority ? `${workability.hire.seniority} ` : ''}${workability.hire.roleKey}`
      : '';
  return (
    <CardNotice
      testId="workability-warning"
      level={blocked ? 'danger' : 'warning'}
      summary={reason}
      detail={heldFor ? HELD_DETAIL[heldFor.hold] : undefined}
      className={className}
      action={
        (settingsUrl || hireUrl) && (
          <>
            {settingsUrl && (
              <Link to={settingsUrl} data-testid="workability-settings" className="font-medium underline">
                Open repository settings
              </Link>
            )}
            {hireUrl && (
              <Link to={hireUrl} data-testid="workability-hire" className="font-medium underline">
                {hireLabel}
              </Link>
            )}
          </>
        )
      }
    />
  );
}
