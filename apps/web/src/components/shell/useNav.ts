import { isBusinessView } from '@aom/shared';
import { useMe } from '../../api/queries/auth.ts';
import { useOrgTerms } from '../../lib/terms.ts';
import { buildNav } from './nav-config.ts';
import { useCurrentProject } from './useCurrentProject.ts';

/** The navigation of the signed-in user: the same inputs for the shell, Settings (More pages) and search. */
export function useNav() {
  const me = useMe();
  const { project } = useCurrentProject();
  const terms = useOrgTerms();
  const org = me.data?.activeOrg ?? null;
  const canManage = org?.role === 'owner' || org?.role === 'admin';
  const business = isBusinessView(org);
  const nav = buildNav({
    projectKey: project?.key ?? null,
    hasEnvironments: !!project && project.workflowKey !== 'research',
    hasResearch:
      !!project &&
      ((project.publishedNotes ?? 0) > 0 || (project.startedAs ?? project.workflowKey) === 'research'),
    canManage,
    features: org?.features ?? {},
    business,
    terms,
    ceoName: org?.ceoName ?? undefined,
  });
  return { ...nav, project, canManage, business };
}
