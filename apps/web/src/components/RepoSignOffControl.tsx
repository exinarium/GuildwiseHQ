import type { ProjectRepoDto } from '@aom/shared';
import { useCommitAs } from '../api/queries/commit-as.ts';
import { useSetRepoSignOff } from '../api/queries/forges.ts';
import { Badge, ErrorBox } from './ui.tsx';

type Choice = 'inherit' | 'on' | 'off';

const toChoice = (v: boolean | null | undefined): Choice =>
  v === true ? 'on' : v === false ? 'off' : 'inherit';
const toValue = (c: Choice): boolean | null => (c === 'on' ? true : c === 'off' ? false : null);

/**
 * "Sign off commits (DCO)" for one repository: inherit the project value, or force it on or off. Shows the value in effect
 * and, when it is off while the repository asks for a sign-off (a DCO workflow), a one-line suggestion.
 */
export function RepoSignOffControl({
  projectId,
  repo,
  canEdit,
}: {
  projectId: string;
  repo: ProjectRepoDto;
  canEdit: boolean;
}) {
  const set = useSetRepoSignOff(projectId);
  const commitAs = useCommitAs(projectId);
  // the project value, shown next to "Inherit"
  const projectSignOff = commitAs.data?.signOff ?? false;
  const override = repo.signOff ?? null;
  const effective = repo.signOffEffective ?? override ?? projectSignOff;
  const detected = commitAs.data?.signOffRepos?.find((r) => r.repoId === repo.id)?.detected ?? null;
  const selectId = `repo-sign-off-${repo.id}`;

  return (
    <div className="mt-2 text-sm">
      <div className="flex min-h-11 flex-wrap items-center gap-3 text-fg">
        <label htmlFor={selectId} className="text-xs font-medium text-subtle">
          Sign off commits (DCO)
        </label>
        <select
          id={selectId}
          className="rounded border border-border bg-surface px-2 py-1 text-sm"
          value={toChoice(override)}
          disabled={!canEdit || set.isPending}
          data-testid={`repo-sign-off-${repo.name}`}
          onChange={(e) => set.mutate({ repoId: repo.id, signOff: toValue(e.target.value as Choice) })}
        >
          <option value="inherit">Inherit (project: {projectSignOff ? 'On' : 'Off'})</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
        <Badge tone={effective ? 'green' : 'neutral'} data-testid={`repo-sign-off-state-${repo.name}`}>
          Sign-off: {effective ? 'On' : 'Off'}
        </Badge>
      </div>
      {!effective && detected && (
        <p className="text-xs text-warning-fg" data-testid={`repo-sign-off-hint-${repo.name}`}>
          This repository asks for a DCO sign-off ({detected.reason}). Turn on Sign off commits for it.
        </p>
      )}
      {!canEdit && (
        <p className="text-xs text-subtle">
          Only the project Owner or an organization Owner or Admin can change this.
        </p>
      )}
      {set.error && <ErrorBox error={set.error} />}
    </div>
  );
}
