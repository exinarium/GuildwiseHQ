import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useCopyAddresses, useIsOwnerCached } from '../../api/queries/copy-addresses.ts';
import { useSetupState } from '../../api/queries/deploy-setup.ts';
import { useEnvStatus } from '../../api/queries/environments.ts';
import { useProject } from '../../api/queries/projects.ts';
import { useRunPlanOverview } from '../../api/queries/run-plan.ts';
import { useRuns } from '../../api/queries/runs.ts';
import { CopyAddressRow } from '../../components/copy-address/CopyAddress.tsx';
import { EnvironmentDialog } from '../../components/environments/EnvironmentDialog.tsx';
import { allEnvironments, hostOf, placesOf, roleOf } from '../../components/environments/model.ts';
import { type FrameProject, ProjectFrame } from '../../components/project/ProjectFrame.tsx';
import { Button, ButtonLink, EmptyState, ErrorBox, Skeleton } from '../../components/ui.tsx';
import { useProjectWorkflowTraits } from '../../lib/projectWorkflow.ts';
import { ToneChip } from './ToneChip.tsx';
import { type PlaceCardVm, type WhereSite, whereItRuns } from './where-model.ts';
import { W } from './words.ts';

function PlaceCard({ card, children }: { card: PlaceCardVm; children?: React.ReactNode }) {
  return (
    <section
      data-testid={`where-${card.id}`}
      className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">{card.title}</h2>
        <ToneChip tone={card.chip.tone}>{card.chip.label}</ToneChip>
      </div>
      <p className="text-sm text-muted">{card.text}</p>
      {card.link && (
        <a href={card.link.href} target="_blank" rel="noopener" className="text-sm text-brand-text hover:underline">
          {card.link.label}
        </a>
      )}
      {card.rows && card.rows.length > 0 && (
        <ul className="grid gap-2 border-t border-line pt-2">
          {card.rows.map((r, i) => (
            <li
              key={`${r.ref ?? 'starter'}-${i}`}
              data-testid="where-copy-row"
              data-state={r.state}
              className="grid gap-1 text-sm"
            >
              <div className="flex items-center gap-2">
                {r.ref ? (
                  <Link to={`/cards/${r.ref}`} className="tnum font-medium hover:underline">
                    {r.ref}
                  </Link>
                ) : (
                  <span className="font-medium">{W.starter}</span>
                )}
                {r.state === 'running' && r.stopsAt && <span className="text-muted">{r.stopsAt}</span>}
              </div>
              {r.reason && (
                <span className={r.state === 'failed' ? 'text-danger-text' : 'text-muted'}>{r.reason}</span>
              )}
              <CopyAddressRow address={r.address} />
            </li>
          ))}
        </ul>
      )}
      {card.action && (
        <div className="rounded-control bg-sunken p-2 text-sm">
          {card.action.text}{' '}
          <Link to={card.action.to} className="text-brand-text hover:underline">
            {card.action.label}
          </Link>
        </div>
      )}
      {children}
    </section>
  );
}

function WhereBody({ project }: { project: FrameProject }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState(false);
  const traits = useProjectWorkflowTraits(project.id, project.workflowKey);
  const detail = useProject(project.id);
  const runs = useRuns({ projectId: project.id });
  const plan = useRunPlanOverview(project.id);
  const setup = useSetupState(project.id);
  const status = useEnvStatus(project.id);
  const copies = useCopyAddresses(project.id, useIsOwnerCached());

  if (!traits.usesRepos)
    return <EmptyState data-testid="where-no-code" title={W.noCodeWhere} />;
  if (runs.isPending || setup.isPending)
    return (
      <div role="status" aria-live="polite" className="grid gap-4 md:grid-cols-3">
        <span className="sr-only">Loading where it runs</span>
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </div>
    );

  const s = setup.data;
  const places = s ? placesOf(s) : [];
  const sites: WhereSite[] = s
    ? allEnvironments(s)
        .filter((e) => !e.draft)
        .map(({ env }) => {
          const place = places.find((p) => p.key === env.target);
          const st = status.data?.find((x) => x.env === env.name);
          const url = st?.appUrl ?? place?.appUrl ?? null;
          return {
            role: roleOf(env, place),
            host: url ? hostOf(url) : null,
            url,
            health: st?.health ?? 'unknown',
            version: st?.version ?? null,
            failure: st?.lastRun?.status === 'failed' ? (st.lastRun.reason ?? st.lastRun.summary ?? null) : null,
          };
        })
    : [];
  const vm = whereItRuns({
    projectKey: project.key,
    runs: (runs.data ?? []).map((r) => ({
      purpose: r.purpose,
      cardRef: r.cardRef,
      state: r.state,
      expiresAt: r.expiresAt,
      lastError: r.lastError,
      createdAt: r.createdAt,
    })),
    hasStartSteps: !!plan.data?.projectPlan,
    sites,
    copies: Array.isArray(copies.data) ? copies.data : [],
    computers: [...new Set((detail.data?.environments ?? []).map((e) => e.workstationName))],
    devops: null,
  });
  const [copiesCard, testCard, liveCard] = vm.cards as [PlaceCardVm, PlaceCardVm, PlaceCardVm];
  const canGoLive = !vm.everLive && !!s?.canEdit;
  const stepOpen = canGoLive && params.get('step') === 'go-live';
  const closeStep = () => {
    const next = new URLSearchParams(params);
    next.delete('step');
    setParams(next);
  };

  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <PlaceCard card={copiesCard} />
        {setup.isError ? (
          <div className="md:col-span-2">
            <ErrorBox error={setup.error} onRetry={() => setup.refetch()} />
          </div>
        ) : (
          <>
            <PlaceCard card={testCard} />
            <PlaceCard card={liveCard} />
          </>
        )}
      </div>
      {!vm.everLive && !setup.isError && (
        <div data-testid="where-not-yet" className="rounded-card bg-sunken p-4 text-sm">
          <p>
            You do not need to decide hosting today. The team builds and tests on this computer until you say “go
            live”.
          </p>
          {canGoLive && !stepOpen && (
            <Button
              className="mt-3"
              data-testid="go-live"
              onClick={() => {
                const next = new URLSearchParams(params);
                next.set('step', 'go-live');
                setParams(next);
              }}
            >
              {W.goLive}
            </Button>
          )}
        </div>
      )}
      {stepOpen && s && (
        <section data-testid="where-hosting" className="rounded-card border border-line bg-surface p-4">
          <h2 className="font-semibold">{W.goLiveTitle}</h2>
          <p className="mt-1 text-sm text-muted">{W.goLiveText}</p>
          <div className="mt-3 flex gap-2">
            <Button variant="primary" data-testid="choose-hosting" onClick={() => setDialog(true)}>
              {W.chooseHosting}
            </Button>
            <Button variant="ghost" data-testid="go-live-not-now" onClick={closeStep}>
              {W.notNow}
            </Button>
          </div>
          {dialog && (
            <EnvironmentDialog
              projectId={project.id}
              state={s}
              initialRole="live"
              onClose={() => setDialog(false)}
              onAdvanced={() => navigate(`/p/${project.key}/environments`)}
            />
          )}
        </section>
      )}
      {vm.everLive && (
        <p className="text-sm">
          <ButtonLink to={`/p/${project.key}/environments`} variant="ghost" size="sm">
            Environments
          </ButtonLink>
        </p>
      )}
    </div>
  );
}

/**
 * The project's Where it runs tab (w-15): test copies, the test site and the live site. Nothing asks about hosting until
 * the user presses Go live.
 */
export function ProjectWhereItRuns() {
  const { projectKey = '' } = useParams();
  return (
    <ProjectFrame projectKey={projectKey} tab="where-it-runs">
      {(p) => <WhereBody project={p} />}
    </ProjectFrame>
  );
}
