import { SquareKanban } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { useBoard } from '../../api/queries/board.ts';
import { useDesk } from '../../api/queries/desk.ts';
import { usePhases } from '../../api/queries/phases.ts';
import { useRuns } from '../../api/queries/runs.ts';
import { useRunningShifts } from '../../api/queries/shifts.ts';
import { StarterCopyAddress } from '../../components/copy-address/CopyAddress.tsx';
import { type FrameProject, ProjectFrame } from '../../components/project/ProjectFrame.tsx';
import { ButtonLink, EmptyState, ErrorBox, Skeleton } from '../../components/ui.tsx';
import { GameFilesPart } from './GameFilesPart.tsx';
import { overviewOf } from './overview-model.ts';
import { W } from './words.ts';

const Label = ({ children }: { children: string }) => (
  <p className="text-xs font-semibold tracking-wide text-muted uppercase">{children}</p>
);

function OverviewBody({ project }: { project: FrameProject }) {
  const board = useBoard(project.id);
  const phases = usePhases(project.id);
  const shifts = useRunningShifts();
  const runs = useRuns({ projectId: project.id });
  const desk = useDesk({ projectId: project.id });

  if (board.isPending || phases.isPending)
    return (
      <div role="status" aria-live="polite" data-testid="overview-loading" className="grid gap-4">
        <span className="sr-only">Loading the overview</span>
        <Skeleton className="h-36" />
        <Skeleton className="h-24" />
      </div>
    );
  if (board.isError) return <ErrorBox error={board.error} onRetry={() => board.refetch()} />;

  const vm = overviewOf({
    projectKey: project.key,
    phases: phases.data ?? [],
    columns: board.data?.columns ?? [],
    shifts: shifts.data ?? [],
    runs: runs.data ?? [],
    devops: null,
  });

  if (vm.empty)
    return (
      <div className="grid gap-4">
        <GameFilesPart projectId={project.id} />
        <EmptyState
          data-testid="overview-empty"
          icon={SquareKanban}
          title="No cards yet"
          description="Create the first card, or bring work in from Jira or GitHub."
          action={
            <ButtonLink to={`/cards/new?project=${project.key}`} variant="primary">
              New card
            </ButtonLink>
          }
        />
        <StarterCopyAddress projectId={project.id} projectName={project.name} />
      </div>
    );

  return (
    <div className="grid gap-4" data-testid="overview">
      <GameFilesPart projectId={project.id} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[1.3fr_1fr_1fr]">
        <section
          data-testid="overview-progress"
          className="flex items-center gap-4 rounded-card bg-fg p-5 text-surface"
        >
          <div
            role="img"
            aria-label={`${vm.progress.pct}%`}
            className="grid size-20 shrink-0 place-items-center rounded-full text-lg font-semibold"
            style={{
              background: `conic-gradient(#c6f432 ${vm.progress.pct * 3.6}deg, rgba(255,255,255,.15) 0)`,
            }}
          >
            <span className="grid size-16 place-items-center rounded-full bg-fg">{vm.progress.pct}%</span>
          </div>
          <div className="min-w-0">
            <p className="text-xs tracking-wide uppercase opacity-70">{vm.progress.label}</p>
            <p className="text-lg font-semibold">{vm.progress.name}</p>
            <p className="text-sm opacity-80">{vm.progress.line}</p>
          </div>
        </section>
        <section data-testid="overview-working" className="rounded-card border border-line bg-surface p-4">
          <Label>WORKING NOW</Label>
          {vm.working.length === 0 ? (
            <p className="mt-2 text-sm text-muted">{W.nobodyWorking}</p>
          ) : (
            <ul className="mt-2 grid gap-2">
              {vm.working.map((w) => (
                <li key={`${w.agent}-${w.doing}`} className="flex items-center gap-2 text-sm">
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-sunken text-xs font-semibold">
                    {w.initials}
                  </span>
                  <span className="min-w-0">
                    <span className="font-medium">{w.agent}</span>{' '}
                    {w.to ? (
                      <Link to={w.to} className="text-muted hover:underline">
                        {w.doing}
                      </Link>
                    ) : (
                      <span className="text-muted">{w.doing}</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section data-testid="overview-needs-you" className="rounded-card border border-line bg-surface p-4">
          <Label>NEEDS YOU</Label>
          {desk.isError ? (
            <ErrorBox error={desk.error} onRetry={() => desk.refetch()} />
          ) : desk.isPending ? (
            <Skeleton className="mt-2 h-8 w-16" />
          ) : (
            <p className="tnum mt-1 text-3xl font-semibold">{desk.data?.items.length ?? 0}</p>
          )}
          <Link to="/desk" className="mt-2 inline-block text-sm text-brand-text hover:underline">
            Open Desk
          </Link>
        </section>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[repeat(auto-fit,minmax(0,1fr))]">
        <StarterCopyAddress projectId={project.id} projectName={project.name} />
        {vm.nextUp.length > 0 && (
          <section data-testid="overview-next-up" className="rounded-card border border-line bg-surface p-4">
            <h2 className="font-semibold">Next up</h2>
            <ul className="mt-2 grid gap-1.5">
              {vm.nextUp.map((c) => (
                <li key={c.ref} className="flex gap-2 text-sm">
                  <Link to={`/cards/${c.ref}`} className="tnum shrink-0 text-muted hover:underline">
                    {c.ref}
                  </Link>
                  <span className="min-w-0 truncate">{c.title}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

/** The project's Overview tab (w-12, p-07): progress, who works on it, what needs you, the starter and what comes next. */
export function ProjectOverview() {
  const { projectKey = '' } = useParams();
  return (
    <ProjectFrame projectKey={projectKey} tab="overview">
      {(p) => <OverviewBody project={p} />}
    </ProjectFrame>
  );
}
