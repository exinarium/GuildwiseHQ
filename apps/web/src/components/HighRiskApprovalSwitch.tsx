import type { ProjectDetailResponse } from '@aom/shared';
import { useState } from 'react';
import { useSetHighRiskApproval } from '../api/queries/projects.ts';
import { Button, ErrorBox } from './ui.tsx';

const when = (iso: string) => new Date(iso).toLocaleString();

/**
 * "Owner approval for high-risk cards" (on by default). Only the project owner can change it. Turning it off first asks
 * for a confirmation here; the server then asks the owner to confirm it's them (the app's step-up dialog) before it
 * takes effect. While it is off a warning names who turned it off and when.
 */
export function HighRiskApprovalSwitch({
  projectId,
  project,
}: {
  projectId: string;
  project: ProjectDetailResponse['project'];
}) {
  const set = useSetHighRiskApproval(projectId);
  const [confirming, setConfirming] = useState(false);
  const on = project.ownerApprovalHighRisk ?? true;
  const isOwner = project.myRole === 'owner';
  const changed = project.ownerApprovalHighRiskChanged ?? null;
  return (
    <div className="flex flex-col gap-2">
      <label className="flex items-start gap-2 text-sm text-fg">
        <input
          type="checkbox"
          className="mt-1"
          checked={on}
          disabled={!isOwner || set.isPending || confirming}
          data-testid="owner-approval-high-risk"
          onChange={(e) => (e.target.checked ? set.mutate(true) : setConfirming(true))}
        />
        <span>
          <strong>High-risk cards</strong>: ask me to approve a change to authentication, permissions or
          secrets, data and migrations, tenancy and billing, or the checks' configuration, and any change the
          reviewer rated high risk
        </span>
      </label>
      {confirming && (
        <div
          role="alertdialog"
          aria-label="Confirm turning off owner approval for high-risk cards"
          className="flex flex-col gap-2"
          data-testid="owner-approval-high-risk-confirm"
        >
          <p className="text-sm font-medium">
            High-risk changes will merge after the full review without your approval. They are listed in the
            daily report. You will be asked to confirm it's you.
          </p>
          <div className="flex gap-2">
            <Button
              variant="danger"
              disabled={set.isPending}
              data-testid="owner-approval-high-risk-confirm-off"
              onClick={() => set.mutate(false, { onSuccess: () => setConfirming(false) })}
            >
              Turn off owner approval for high-risk cards
            </Button>
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </div>
      )}
      {!on && (
        <p
          role="note"
          data-testid="owner-approval-high-risk-warning"
          className="rounded-control border border-warning-fill/40 bg-warning-soft p-2 text-sm text-warning-soft-fg"
        >
          Owner approval for high-risk cards is off.
          {changed ? ` Turned off by ${changed.byName} on ${when(changed.at)}.` : ''} High-risk changes merge
          after the full review (including the second Opus approval) and are listed in the daily report.
        </p>
      )}
      <ErrorBox error={set.error} />
    </div>
  );
}

/** The change history of both owner-approval switches (the project's audit of them). */
export function OwnerApprovalHistory({
  history,
}: {
  history: ProjectDetailResponse['ownerApprovalHistory'];
}) {
  if (history.length === 0) return null;
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-muted">History</summary>
      <ul className="mt-1 flex flex-col gap-0.5" data-testid="owner-approval-history">
        {history.map((h) => (
          <li key={`${h.at}-${h.setting}-${h.to}`}>
            {when(h.at)}: {h.byName} turned owner approval for{' '}
            {h.setting === 'high_risk' ? 'high-risk' : 'large'} cards {h.to ? 'on' : 'off'}
          </li>
        ))}
      </ul>
    </details>
  );
}
