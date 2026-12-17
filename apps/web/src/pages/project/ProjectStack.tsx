import { Link, useParams } from 'react-router';
import { useMe } from '../../api/queries/auth.ts';
import { useAgents } from '../../api/queries/agents.ts';
import { useCeoStatus } from '../../api/queries/ceo.ts';
import { useProject } from '../../api/queries/projects.ts';
import { type FrameProject, ProjectFrame } from '../../components/project/ProjectFrame.tsx';
import { ButtonLink, ErrorBox, Skeleton } from '../../components/ui.tsx';
import { useProjectWorkflowTraits } from '../../lib/projectWorkflow.ts';
import { builtWithOf, type StackEnv, toolCardsOf } from './stack-model.ts';
import { ToneChip } from './ToneChip.tsx';
import { W } from './words.ts';

const Card = ({ children, testId }: { children: React.ReactNode; testId: string }) => (
  <section data-testid={testId} className="rounded-card border border-line bg-surface p-4">
    {children}
  </section>
);

function StackBody({ project }: { project: FrameProject }) {
  const detail = useProject(project.id);
  const traits = useProjectWorkflowTraits(project.id, project.workflowKey);
  const agents = useAgents(project.id);
  const me = useMe();
  const owner = me.data?.activeOrg?.role === 'owner';
  const ceo = useCeoStatus(owner);
  const cs = ceo.data;
  const ceoLive = owner && !!cs?.hired && !!cs.agent && cs.state !== 'disabled' && cs.state !== 'none';

  if (detail.isPending)
    return (
      <div role="status" aria-live="polite" className="grid gap-4 md:grid-cols-2">
        <span className="sr-only">Loading the stack</span>
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </div>
    );
  if (detail.isError) return <ErrorBox error={detail.error} onRetry={() => detail.refetch()} />;

  const envs = (detail.data?.environments ?? []) as StackEnv[];
  const repos = (detail.data?.repos ?? []).filter((r) => !r.removedAt);
  const built = builtWithOf({ usesRepos: traits.usesRepos, envs });
  const tools = toolCardsOf(envs);
  const team = (agents.data ?? []).filter((a) => a.status === 'active' && a.roleKey !== 'ceo');

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      <div className="grid content-start gap-4">
        <Card testId="stack-built-with">
          <h2 className="font-semibold">Built with</h2>
          <div data-state={built.state} data-testid="stack-built-with-state" className="mt-2">
            {built.state === 'found' && (
              <>
                <p className="font-medium">{built.title}</p>
                {built.chips.length > 0 && (
                  <ul className="mt-2 flex flex-wrap gap-1.5">
                    {built.chips.map((c) => (
                      <li key={c} className="rounded-full bg-sunken px-2 py-0.5 text-xs">
                        {c}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {built.state === 'checking' && <p className="text-sm text-muted">{W.stackChecking}</p>}
            {built.state === 'failed' && (
              <p className="text-sm text-danger-text">
                {built.text}{' '}
                <Link to={`/projects/${project.id}/settings#environment`} className="underline">
                  {W.seeDetails}
                </Link>
              </p>
            )}
            {built.state === 'unknown' && (
              <>
                <p className="font-medium">{W.stackUnknownTitle}</p>
                <p className="text-sm text-muted">{W.stackUnknownText}</p>
              </>
            )}
            {built.state === 'no-code' && <p className="text-sm text-muted">{W.noCode}</p>}
          </div>
          {ceoLive && (
            <ButtonLink to="/ceo-chat" size="sm" className="mt-3" data-testid="stack-ask-ada">
              Ask Ada to change it
            </ButtonLink>
          )}
        </Card>
        {traits.usesRepos && tools.length === 0 && (
          <Card testId="stack-tools-none">
            <p className="text-sm text-muted">{W.noComputerYet}</p>
          </Card>
        )}
        {tools.map((t) => (
          <Card key={t.id} testId={`stack-tools-${t.id}`}>
            <h2 className="font-semibold">{t.title}</h2>
            <p className="text-sm text-muted">{W.devopsFallback} keeps these up to date</p>
            {t.rows.length === 0 ? (
              <p className="mt-2 text-sm text-muted">{W.noToolsYet}</p>
            ) : (
              <ul className="mt-2 grid gap-1.5">
                {t.rows.map((r) => (
                  <li key={r.tool} className="flex items-center gap-2 text-sm" title={r.detail ?? undefined}>
                    <span className="min-w-0 flex-1 truncate">
                      {r.tool}
                      {r.version && <span className="text-muted"> {r.version}</span>}
                    </span>
                    <ToneChip tone={r.chip.tone}>{r.chip.label}</ToneChip>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        ))}
      </div>
      <div className="grid content-start gap-4">
        <Card testId="stack-code">
          <h2 className="font-semibold">Code</h2>
          {repos.length === 0 ? (
            <p className="mt-2 text-sm text-muted">{W.noCode}</p>
          ) : (
            repos.map((r) => (
              <dl key={r.id} className="mt-2 grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-muted">Repository</dt>
                <dd className="min-w-0 truncate">{r.local ? r.name : r.remoteUrlNormalized || r.name}</dd>
                <dt className="text-muted">Main branch</dt>
                <dd>{r.workingBranch ?? project.workingBranch ?? W.notSet}</dd>
              </dl>
            ))
          )}
        </Card>
        <Card testId="stack-team">
          <h2 className="font-semibold">Team on this project</h2>
          {team.length === 0 ? (
            <p className="mt-2 text-sm text-muted">{W.noTeamYet}</p>
          ) : (
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {team.map((a) => (
                <li key={a.id} className="rounded-full bg-sunken px-2 py-0.5 text-xs">
                  {a.name}
                </li>
              ))}
            </ul>
          )}
          <ButtonLink to="/agents" size="sm" className="mt-3">
            Team
          </ButtonLink>
        </Card>
      </div>
    </div>
  );
}

/** The project's Stack and tools tab (w-14): what it is built with, the tools on each computer, the code and the team. */
export function ProjectStack() {
  const { projectKey = '' } = useParams();
  return (
    <ProjectFrame projectKey={projectKey} tab="stack">
      {(p) => <StackBody project={p} />}
    </ProjectFrame>
  );
}
