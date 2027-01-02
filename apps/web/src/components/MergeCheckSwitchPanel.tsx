import type { ProjectDetailResponse } from '@aom/shared';
import { useState } from 'react';
import { useSetMergeCheck } from '../api/queries/projects.ts';
import { ConfirmDialog } from './ui/ConfirmDialog.tsx';
import { Badge, ErrorBox, Panel } from './ui.tsx';

/** The plain warning shown before the merge check is switched off. */
export const MERGE_CHECK_OFF_WARNING =
  'Cards will then land on the working branch without being tested first. Test failures will only be found after the merge, and a card that breaks the tests will already be on the working branch. Cards waiting in the merge check now will land without their test.';
/** Added to the warning when the unit suites after each merge are off too. */
export const MERGE_CHECK_OFF_NO_POST_MERGE =
  'The unit suites after each merge are also off, so failures will not be found automatically at all.';

/**
 * "Test before the merge": before a card lands, its merge with the newest working branch runs all confirmed unit
 * suites. On by default; only the project owner changes it, and switching it off asks first with a plain warning.
 */
export function MergeCheckSwitchPanel({
  projectId,
  project,
}: {
  projectId: string;
  project: ProjectDetailResponse['project'];
}) {
  const set = useSetMergeCheck(projectId);
  const [confirming, setConfirming] = useState(false);
  const on = project.mergeCheck ?? true;
  const canChange = project.myRole === 'owner';
  return (
    <Panel>
      <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold text-fg">
        Test before the merge
        <Badge tone={on ? 'brand' : 'neutral'}>
          <span data-testid="merge-check-state">{on ? 'On' : 'Off'}</span>
        </Badge>
      </h2>
      <label className="flex items-start gap-2 text-sm text-fg">
        <input
          type="checkbox"
          className="mt-1"
          checked={on}
          disabled={!canChange || set.isPending}
          data-testid="merge-check-toggle"
          onChange={(e) => (e.target.checked ? set.mutate(true) : setConfirming(true))}
        />
        <span>Test every card before it lands</span>
      </label>
      <p className="mt-2 text-sm text-muted">
        Before a card lands, its merge with the newest working branch is tested with all confirmed unit
        suites. A card that turns a suite red goes back and never lands. Suites tested here do not run again
        after the merge.
      </p>
      {!canChange && (
        <p className="mt-2 text-sm text-subtle" data-testid="merge-check-readonly">
          Only the project owner can change this setting.
        </p>
      )}
      <ErrorBox error={set.error} />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Turn off the merge check?"
        confirmLabel="Turn off"
        cancelLabel="Keep it on"
        pending={set.isPending}
        onConfirm={() => set.mutate(false, { onSuccess: () => setConfirming(false) })}
      >
        <div className="space-y-2 text-sm text-fg" data-testid="merge-check-off-confirm">
          <p>{MERGE_CHECK_OFF_WARNING}</p>
          {project.postMergeUnits === false && <p>{MERGE_CHECK_OFF_NO_POST_MERGE}</p>}
        </div>
      </ConfirmDialog>
    </Panel>
  );
}
