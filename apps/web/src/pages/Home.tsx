import { useLocation } from 'react-router';
import { useMe } from '../api/queries/auth.ts';
import { useDesk } from '../api/queries/desk.ts';
import { useHomeSummary } from '../api/queries/home.ts';
import { useProjects } from '../api/queries/projects.ts';
import { BootstrapProgressCard } from '../components/bootstrap/BootstrapProgressCard.tsx';
import { SectionBoundary, SectionFailed, SectionLoading } from '../components/home/SectionState.tsx';
import {
  CurrentProjectHero,
  Greeting,
  HomeEmpty,
  HomeProjects,
  HomeStats,
  LiveNow,
  NeedsYouBanner,
} from '../components/home/sections.tsx';
import { FinishSetupCard } from '../components/setup/FinishSetupCard.tsx';
import { pickCurrentProject } from '../components/shell/useCurrentProject.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';

/**
 * Home (GW2-01-SPEC s5.11, boards w-01 to w-03 and p-01): does anything need me, and is the team working? Each section
 * reads its own query and shows its own waiting and failed state, so one failure never blanks the page.
 */
export function Home() {
  const me = useMe();
  const desk = useDesk();
  const summary = useHomeSummary();
  const {
    project,
    projects,
    isPending: projectsPending,
    projectsQuery,
  } = useHomeProjects(me.data?.activeOrg?.id ?? null, me.isPending);
  const phone = useIsMobile();
  const hasProject = projects.length > 0;

  const banner = desk.isPending ? (
    <SectionLoading label="Needs you" rows={1} />
  ) : desk.isError ? (
    <SectionFailed what="your Desk" onRetry={() => void desk.refetch()} />
  ) : (
    <NeedsYouBanner count={desk.data.counts.open} items={desk.data.items} hasProject={hasProject} />
  );

  const stats = summary.isPending ? (
    <SectionLoading label="Stats" rows={4} />
  ) : summary.isError ? (
    <SectionFailed what="the stats" onRetry={() => void summary.refetch()} />
  ) : (
    <HomeStats summary={summary.data} />
  );

  const live = summary.isPending ? (
    <SectionLoading label="Live now" />
  ) : summary.isError ? (
    <SectionFailed what="Live now" onRetry={() => void summary.refetch()} />
  ) : (
    <LiveNow live={summary.data.live} working={summary.data.agents.working} />
  );

  let body = null;
  if (projectsPending) body = null;
  else if (projectsQuery.isError)
    body = <SectionFailed what="your projects" onRetry={() => void projectsQuery.refetch()} />;
  else if (!hasProject || !project)
    body = (
      <SectionBoundary what="Home">
        <HomeEmpty />
      </SectionBoundary>
    );
  else
    body = (
      <div className={phone ? 'flex flex-col gap-4' : 'grid grid-cols-2 gap-4'} data-testid="home-grid">
        <SectionBoundary what="the current project">
          <CurrentProjectHero
            project={project}
            progress={summary.data?.projects.find((p) => p.projectId === project.id)}
          />
        </SectionBoundary>
        <SectionBoundary what="the stats">{stats}</SectionBoundary>
        <SectionBoundary what="your projects">
          <HomeProjects projects={projects} progress={summary.data?.projects} desk={desk.data?.items ?? []} />
        </SectionBoundary>
        <SectionBoundary what="Live now">{live}</SectionBoundary>
      </div>
    );

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4 p-4" data-testid="home">
      <Greeting name={me.data?.user.displayName} now={new Date()} />
      <FinishSetupCard />
      <BootstrapProgressCard />
      <SectionBoundary what="your Desk">{banner}</SectionBoundary>
      {body}
    </div>
  );
}

/**
 * The active organization's own projects (as on the Projects page; projects shared from another organization and
 * projects of the user's other organizations are not this organization's), and the current one among them by D1's
 * rule (URL, last project, first). Waits for the signed-in user so it never shows another organization's project.
 */
function useHomeProjects(activeOrgId: string | null, mePending: boolean) {
  const { pathname } = useLocation();
  const projectsQuery = useProjects();
  const projects = activeOrgId ? (projectsQuery.data ?? []).filter((p) => p.orgId === activeOrgId) : [];
  return {
    project: pickCurrentProject(projects, pathname),
    projects,
    isPending: projectsQuery.isPending || mePending,
    projectsQuery,
  };
}
