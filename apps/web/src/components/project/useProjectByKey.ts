import { useInterests } from '../../api/queries/interests.ts';
import { useProjects } from '../../api/queries/projects.ts';

type ProjectOf = NonNullable<ReturnType<typeof useProjects>['data']>[number];

export type ProjectByKey =
  | { state: 'loading' }
  | { state: 'error'; error: unknown; retry: () => void }
  | { state: 'interest'; interestId: string }
  | { state: 'missing' }
  | { state: 'ok'; project: ProjectOf };

/** A project from its key, as the board resolves it: an interest's hidden project is the interest. */
export function useProjectByKey(key: string): ProjectByKey {
  const projects = useProjects();
  const project = projects.data?.find((p) => p.key === key);
  const interests = useInterests();
  if (projects.isPending) return { state: 'loading' };
  if (projects.isError)
    return { state: 'error', error: projects.error, retry: () => void projects.refetch() };
  if (project) return { state: 'ok', project };
  const interest = interests.data?.interests?.find((i) => i.projectKey === key);
  if (interest) return { state: 'interest', interestId: interest.id };
  return { state: 'missing' };
}
