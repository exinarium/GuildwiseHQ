import { ciSlug } from '@aom/shared';
import type { EnvStatusDto } from '../../api/queries/environments.ts';
import { CiManualActions } from '../delivery/CiManualActions.tsx';
import { Callout } from '../ui.tsx';

const STATE_WORDS: Record<string, string> = {
  running: 'running',
  passed: 'passed',
  failed: 'failed',
  error: 'could not run',
  not_run: 'not run yet',
  not_checked: 'not checked',
  awaiting_approval: 'CI checks wait for approval',
  refused: 'could not be asked',
};

/**
 * A deploy of this environment held by the CI gate: "Blocked: CI failing" naming the failing repositories, or "Waiting for
 * CI checks". Each repository links to its section of the CI checks block on this page.
 */
export function CiHoldBanner({
  env,
  ci,
  projectId,
  ciManual,
}: {
  env: string;
  ci: EnvStatusDto['ci'];
  projectId?: string | undefined;
  ciManual?: EnvStatusDto['ciManual'];
}) {
  if (!ci) return null;
  const failing = ci.state === 'failing';
  const shown = ci.repos.filter((r) =>
    failing ? r.state === 'failed' || r.state === 'error' || r.state === 'refused' : r.state !== 'passed',
  );
  return (
    <Callout tone={failing ? 'danger' : 'info'} data-testid={`env-ci-${env}`}>
      <p className="font-medium">
        {failing
          ? `Blocked: CI failing in ${shown.map((r) => r.repoName).join(', ') || 'a repository'}`
          : 'Waiting for CI checks'}
      </p>
      <ul className="mt-1 list-none space-y-0.5 text-sm">
        {ci.repos.map((r) => (
          <li key={`${r.repoName}:${r.commit}`} data-testid={`env-ci-repo-${env}-${ciSlug(r.repoName)}`}>
            <a className="text-brand underline-offset-2 hover:underline" href={`#ci-${ciSlug(r.repoName)}`}>
              {r.repoName}
            </a>{' '}
            <span className="tnum text-muted">{r.commit.slice(0, 7)}</span>: {STATE_WORDS[r.state] ?? r.state}
            {r.reason && (r.state === 'error' || r.state === 'refused') ? ` (${r.reason})` : ''}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-sm text-muted">
        {failing
          ? 'It deploys this same version by itself once CI passes.'
          : 'It deploys by itself once CI passes for every repository.'}
      </p>
      {failing && projectId && (
        <CiManualActions
          projectId={projectId}
          env={env}
          ciManual={ciManual}
          failingRepos={shown.map((r) => r.repoName)}
        />
      )}
    </Callout>
  );
}
