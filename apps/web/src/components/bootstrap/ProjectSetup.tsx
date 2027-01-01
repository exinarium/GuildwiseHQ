import { BOOTSTRAP_WORDS, type ProjectDto } from '@aom/shared';
import { Link, matchPath, useLocation } from 'react-router';
import { type ProjectSetup, useProjectSetups } from '../../api/queries/bootstrap.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { Badge, ButtonLink, Callout } from '../ui.tsx';
import { BootstrapProgressCardView, BootstrapSettingUpNotice } from './BootstrapProgressCard.tsx';

/** The project a page is about, from the URL only: a project page (`/p/:key/...`) or the project's settings. */
export function projectOfPath<P extends { id: string; key: string }>(list: readonly P[], pathname: string) {
  const key = matchPath('/p/:key/*', pathname)?.params.key;
  if (key) return list.find((p) => p.key === key) ?? null;
  const id = matchPath('/projects/:id/settings', pathname)?.params.id;
  return id ? (list.find((p) => p.id === id) ?? null) : null;
}

/**
 * On top of every page of a project whose setup is not done: the Home setup card (the step that needs the person, and
 * Continue) for whoever may continue it, else only the words "Setting up". Nothing on other pages.
 */
export function ProjectSetupBanner({
  projects,
  className,
}: {
  projects: readonly ProjectDto[];
  className?: string;
}) {
  const { pathname } = useLocation();
  const project = projectOfPath(projects, pathname);
  return project ? <ProjectSetupBannerFor project={project} className={className} /> : null;
}

function ProjectSetupBannerFor({
  project,
  className,
}: {
  project: ProjectDto;
  className?: string | undefined;
}) {
  const setup = useProjectSetups([project])(project);
  if (!setup) return null;
  if (!setup.canContinue) return <BootstrapSettingUpNotice {...(className ? { className } : {})} />;
  // while the job's detail loads: nothing rather than a second card design
  if (!setup.job) return null;
  return <BootstrapProgressCardView job={setup.job} {...(className ? { className } : {})} />;
}

/** The setup status of a project in the projects list: a link back into the setup, or only "Setting up". */
export function ProjectSetupStatus({ project, setup }: { project: ProjectDto; setup: ProjectSetup | null }) {
  if (!setup) return null;
  const testId = `project-setup-${project.key}`;
  if (!setup.canContinue)
    return (
      <Badge tone="neutral" data-testid={testId}>
        {BOOTSTRAP_WORDS.settingUp}
      </Badge>
    );
  const words = setup.needsYou ? BOOTSTRAP_WORDS.setupNeedsYou : BOOTSTRAP_WORDS.settingUp;
  return (
    <Link
      to={`/new/${setup.jobId}`}
      data-testid={testId}
      aria-label={`${words}: ${BOOTSTRAP_WORDS.continueSetup.toLowerCase()} of ${project.name}`}
      className="relative z-10 inline-flex rounded-full hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <Badge tone={setup.needsYou ? 'amber' : 'blue'}>{words}</Badge>
    </Link>
  );
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Starting a project with the name of one whose setup is not done: offer to continue that setup first. Only for whoever
 * may continue it; the new project can still be made if the usual checks allow it.
 */
export function ContinueSetupOffer({ name, className }: { name: string; className?: string }) {
  const projects = useProjects().data ?? [];
  const setupOf = useProjectSetups(projects);
  if (!name.trim()) return null;
  for (const p of projects) {
    if (!p.setup?.jobId || !sameName(p.name, name)) continue;
    const s = setupOf(p);
    if (!s?.canContinue) continue;
    return (
      <Callout
        tone="info"
        data-testid="continue-setup-offer"
        {...(className ? { className } : {})}
        title={BOOTSTRAP_WORDS.continueSetupTitle(p.name)}
        actions={
          <ButtonLink to={`/new/${s.jobId}`} variant="primary" data-testid="continue-setup-link">
            {BOOTSTRAP_WORDS.continueSetup}
          </ButtonLink>
        }
      />
    );
  }
  return null;
}
