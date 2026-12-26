import { SquareKanban } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { Navigate } from 'react-router';
import { setLastProjectKey } from '../../lib/lastProject.ts';
import { W } from '../../pages/project/words.ts';
import { ProjectPausedBanner } from '../ProjectPause.tsx';
import { type ProjectMainTab, ProjectTabs } from '../ProjectTabs.tsx';
import { PlatformPauseBanner } from '../platform/PlatformPauseBanner.tsx';
import { KeyChip, projectTypeLabel } from '../shell/ProjectSwitcher.tsx';
import { UsageLimitBanner } from '../UsageLimitBanner.tsx';
import { panelId, tabId } from '../ui/Tabs.tsx';
import { ButtonLink, EmptyState, ErrorBox, PageHeader, PageSkeleton } from '../ui.tsx';
import { type ProjectByKey, useProjectByKey } from './useProjectByKey.ts';

export type FrameProject = Extract<ProjectByKey, { state: 'ok' }>['project'];

const TITLE: Record<ProjectMainTab, string> = {
  overview: 'Overview',
  board: 'Board',
  stack: 'Stack and tools',
  'where-it-runs': 'Where it runs',
};

/**
 * The frame of the project page's tabs (w-12 to w-15): the key resolved as the board does it, the header (key chip, name,
 * New card), the tab row and the project's banners, then the tab's own content.
 */
export function ProjectFrame({
  projectKey,
  tab,
  children,
}: {
  projectKey: string;
  tab: ProjectMainTab;
  children: (project: FrameProject) => ReactNode;
}) {
  const r = useProjectByKey(projectKey);
  const project = r.state === 'ok' ? r.project : null;
  useEffect(() => {
    if (project) setLastProjectKey(project.key);
  }, [project]);

  if (r.state === 'loading')
    return (
      <>
        <PageHeader title={TITLE[tab]} />
        <PageSkeleton label="Loading the project" panels={3} />
      </>
    );
  if (r.state === 'error')
    return (
      <>
        <PageHeader title={TITLE[tab]} />
        <ErrorBox error={r.error} onRetry={r.retry} />
      </>
    );
  if (r.state === 'interest') return <Navigate to={`/interests/${r.interestId}`} replace />;
  if (r.state === 'missing')
    return (
      <>
        <PageHeader title={TITLE[tab]} />
        <div data-testid="project-missing">
          <EmptyState
            icon={SquareKanban}
            tone="warning"
            title={W.missingProject(projectKey)}
            action={
              <ButtonLink to="/projects" variant="primary">
                All projects
              </ButtonLink>
            }
          />
        </div>
      </>
    );
  const p = r.project;
  return (
    <>
      <PageHeader
        title={p.name}
        eyebrow={<KeyChip className="mb-1">{p.key}</KeyChip>}
        documentTitle={`${p.name} ${TITLE[tab].toLowerCase()}`}
        sub={
          <span className="tnum">
            {p.key} · {projectTypeLabel(p.workflowKey)}
          </span>
        }
        actions={
          <ButtonLink to={`/cards/new?project=${p.key}`} variant="primary" data-testid="project-new-card">
            New card
          </ButtonLink>
        }
      />
      <ProjectTabs projectKey={p.key} projectId={p.id} active={tab} />
      <ProjectPausedBanner project={p} />
      <UsageLimitBanner limit={p.usageLimit} />
      <PlatformPauseBanner projectId={p.id} />
      <div role="tabpanel" id={panelId('project', tab)} aria-labelledby={tabId('project', tab)}>
        {children(p)}
      </div>
    </>
  );
}
