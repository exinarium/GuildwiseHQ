import { useEnvStatus } from '../../api/queries/environments.ts';
import { CiManualActions } from '../delivery/CiManualActions.tsx';

/**
 * Run CI now and the fix card on the open "is blocked: CI fails" Desk item. The item only says which project and
 * environment; the actions come from the live environment status, because the fix card is linked after the item was
 * raised.
 */
export function CiBlockedActions({ data }: { data: Record<string, unknown> }) {
  const projectId = typeof data.projectId === 'string' ? data.projectId : undefined;
  const env = typeof data.env === 'string' ? data.env : undefined;
  const status = useEnvStatus(projectId);
  const s = status.data?.find((e) => e.env === env);
  if (!projectId || !env || !s?.ciManual) return null;
  const failing = (s.ci?.repos ?? [])
    .filter((r) => r.state === 'failed' || r.state === 'error' || r.state === 'refused')
    .map((r) => r.repoName);
  return (
    <div data-testid="desk-ci-blocked-actions">
      <CiManualActions projectId={projectId} env={env} ciManual={s.ciManual} failingRepos={failing} />
    </div>
  );
}
