import type { ProjectDetailResponse } from '@aom/shared';
import { useSetMergePolicy, useSetOwnerApproval } from '../api/queries/projects.ts';
import { HighRiskApprovalSwitch, OwnerApprovalHistory } from './HighRiskApprovalSwitch.tsx';
import { Badge, ErrorBox, Panel } from './ui.tsx';

const stateText = (policy: string, highRisk: boolean, large: boolean): string => {
  if (policy === 'always') return 'Every card';
  if (highRisk && large) return 'Large and high-risk cards';
  if (highRisk) return 'High-risk cards only';
  if (large) return 'Large cards only';
  return 'Small low-risk cards are automatic';
};

/**
 * Lean team workflow (`code` version 6) settings of a project: when the project owner approves a card after the Opus review.
 * Two switches (high-risk cards, large cards; both on by default, project owner only) and "Every card". A project whose
 * workflow has no such step shows nothing.
 */
export function OwnerApprovalPanel({
  projectId,
  project,
  canChange,
  history = [],
}: {
  projectId: string;
  project: ProjectDetailResponse['project'];
  canChange: boolean;
  history?: ProjectDetailResponse['ownerApprovalHistory'];
}) {
  const set = useSetOwnerApproval(projectId);
  const setLarge = useSetMergePolicy(projectId);
  const policy = project.ownerApprovalPolicy ?? 'large_or_high_risk';
  const highRisk = project.ownerApprovalHighRisk ?? true;
  const large = !(project.mergeLargeWithoutApproval ?? false);
  const isOwner = project.myRole === 'owner';
  if (project.leanTeam !== true) return null;
  return (
    <Panel>
      <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold text-fg">
        Owner approval after the review
        <Badge tone={highRisk ? 'brand' : 'amber'}>
          <span data-testid="owner-approval-state">{stateText(policy, highRisk, large)}</span>
        </Badge>
      </h2>
      <p className="mb-3 text-sm text-muted">
        After the Opus review the owner reads the final diff of the reviewed commit and approves it. The
        approval is for that commit: when the code changes, it is asked again. By default high-risk and large
        cards need it and a small low-risk card is approved automatically. Turning a switch off only removes your
        approval: the full review (with the second Opus approval of a high-risk change), the tests and every other
        gate stay.
      </p>
      <div className="flex flex-col gap-2">
        <HighRiskApprovalSwitch projectId={projectId} project={project} />
        <label className="flex items-start gap-2 text-sm text-fg">
          <input
            type="checkbox"
            className="mt-1"
            checked={large}
            disabled={!isOwner || setLarge.isPending}
            data-testid="owner-approval-large"
            onChange={(e) => setLarge.mutate(!e.target.checked)}
          />
          <span>
            <strong>Large cards</strong>: ask me to approve a large change
          </span>
        </label>
        <ErrorBox error={setLarge.error} />
        {!isOwner && (
          <p className="text-sm text-subtle" data-testid="owner-approval-switches-readonly">
            Only the project owner can change these switches.
          </p>
        )}
        <label className="flex items-start gap-2 text-sm text-fg">
          <input
            type="checkbox"
            className="mt-1"
            checked={policy === 'always'}
            disabled={!canChange || set.isPending}
            data-testid="owner-approval-always"
            onChange={(e) => set.mutate(e.target.checked ? 'always' : 'large_or_high_risk')}
          />
          <span>
            <strong>Every card</strong>: ask me to approve every card, also small low-risk ones (whatever the
            switches say)
          </span>
        </label>
      </div>
      {!canChange && (
        <p className="mt-2 text-sm text-subtle" data-testid="owner-approval-readonly">
          Only the project Owner and the organization's Owners and Admins can change this setting.
        </p>
      )}
      <ErrorBox error={set.error} />
      <OwnerApprovalHistory history={history} />
    </Panel>
  );
}
