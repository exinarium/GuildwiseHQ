import { isOlderGenerator } from '@aom/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Cloud, Plus, ScanSearch } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useDelivery, useInspectRecipe, useSetDeliveryMode } from '../api/queries/delivery.ts';
import { useSaveAgain, useSetupState, useStartDeployScan } from '../api/queries/deploy-setup.ts';
import {
  useEnvStatus,
  usePlacesApi,
  usePublishDraft,
  useUnmodelledFiles,
} from '../api/queries/environments.ts';
import { useProjects } from '../api/queries/projects.ts';
import { useRecipeFiles } from '../api/queries/recipe-review.ts';
import { useRunPlanOverview, useStartScan } from '../api/queries/run-plan.ts';
import { ComputerWaitNotice } from '../components/ComputerWaitNotice.tsx';
import { CiChecksBlock } from '../components/delivery/CiChecksBlock.tsx';
import { AdvancedSetup } from '../components/delivery/setup/AdvancedSetup.tsx';
import { AddServerDialog } from '../components/environments/AddPlaceDialogs.tsx';
import { blockingQuestions } from '../components/environments/AnswerFields.tsx';
import { EnvironmentCard } from '../components/environments/EnvironmentCard.tsx';
import { EnvironmentDialog } from '../components/environments/EnvironmentDialog.tsx';
import { HistorySection } from '../components/environments/HistorySection.tsx';
import { ImprovedSteps } from '../components/environments/ImprovedSteps.tsx';
import {
  allEnvironments,
  displayLabel,
  placesFromApi,
  placesOf,
  roleOf,
} from '../components/environments/model.ts';
import { PlacesPanel } from '../components/environments/PlacesPanel.tsx';
import { RecipeEnvCard } from '../components/environments/RecipeEnvCard.tsx';
import { CleanUpDialog } from '../components/environments/RemoveDialogs.tsx';
import { RulesSection } from '../components/environments/RulesSection.tsx';
import { ScanReviewDialog } from '../components/environments/ScanReviewDialog.tsx';
import { DeliverySecrets } from '../components/environments/SecretsPanel.tsx';
import { Section } from '../components/environments/Section.tsx';
import { TestCopiesCard } from '../components/environments/TestCopiesCard.tsx';
import { YourAppCard } from '../components/environments/YourAppCard.tsx';
import {
  Button,
  Callout,
  Dialog,
  Disclosure,
  EmptyState,
  ErrorBox,
  PageHeader,
  PageSkeleton,
  Spinner,
  useToast,
} from '../components/ui.tsx';
import { RELEASES_PATH } from '../lib/paths.ts';

/**
 * Project > Environments (docs/design/environments-ux.md section 3): one place to say where the app runs. Your app (how to
 * start it), the environments (test copies of cards, the test site, the live site, extra sites), the places they run on, the
 * rules and the history. The Owner changes things; everyone else sees the same page read-only.
 */
export function ProjectEnvironments() {
  const { projectKey = '' } = useParams();
  const projects = useProjects();
  const project = projects.data?.find((p) => p.key === projectKey);
  if (projects.isPending)
    return (
      <div className="mx-auto max-w-4xl">
        <PageSkeleton label="Loading the environments" panels={3} />
      </div>
    );
  if (!project)
    return (
      <EmptyState
        icon={Cloud}
        tone="warning"
        title="That project does not exist or you do not have access"
        description={`Nothing is called ${projectKey}.`}
      />
    );
  return <EnvironmentsBody projectId={project.id} projectKey={project.key} projectName={project.name} />;
}

function EnvironmentsBody({
  projectId,
  projectKey,
  projectName,
}: {
  projectId: string;
  projectKey: string;
  projectName: string;
}) {
  const q = useSetupState(projectId);
  const status = useEnvStatus(projectId);
  const placesApi = usePlacesApi(projectId);
  const saveDraft = usePublishDraft(projectId);
  const delivery = useDelivery(projectId);
  const run = useRunPlanOverview(projectId);
  const scanDeploy = useStartDeployScan(projectId);
  const scanRun = useStartScan(projectId);
  const saveAgain = useSaveAgain(projectId);
  const inspect = useInspectRecipe(projectId);
  const toast = useToast();
  const setMode = useSetDeliveryMode(projectId);
  const [pausing, setPausing] = useState(false);
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState<null | { role?: 'test' | 'live' | 'other' }>(null);
  const [addingServer, setAddingServer] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const s = q.data;
  const hasPlan = !!run.data?.projectPlan;
  const unmodelled = useUnmodelledFiles(projectId, s?.current.setup, s?.current.observedHash ?? 'none');

  // `?dialog=answer&proposal=<id>`: the desk item that deep-links to the questions
  useEffect(() => {
    if (params.get('dialog') === 'answer' && s?.proposal) {
      setReviewing(true);
      const next = new URLSearchParams(params);
      next.delete('dialog');
      next.delete('proposal');
      setParams(next, { replace: true });
    }
  }, [params, s?.proposal, setParams]);
  // `?release=<env>&commit=<sha>`: the desk item that asks for a signature opens that environment's release sheet. Kept in
  // state so the sheet stays open after the address is cleaned.
  const [openRelease, setOpenRelease] = useState<{ env: string; commit: string } | null>(null);
  useEffect(() => {
    const env = params.get('release');
    if (!env) return;
    setOpenRelease({ env, commit: params.get('commit') ?? '' });
    const next = new URLSearchParams(params);
    next.delete('release');
    next.delete('commit');
    setParams(next, { replace: true });
  }, [params, setParams]);
  // the address may end in an anchor (#places, #start-steps, #run-technical: a folded section is opened)
  useEffect(() => {
    if (!s) return;
    const id = window.location.hash.slice(1);
    const el = id ? document.getElementById(id) : null;
    if (el instanceof HTMLDetailsElement) el.open = true;
    el?.scrollIntoView({ block: 'start' });
  }, [s]);

  const items = useMemo(() => (s ? allEnvironments(s) : []), [s]);
  // a recipe written by hand (no setup.json): one card per environment of recipe.yaml, read once for all cards
  const handRecipe = s?.current.custom ? (delivery.data?.recipe ?? null) : null;
  const recipeFiles = useRecipeFiles(projectId, handRecipe?.present ? handRecipe.observedHash : null);
  if (q.isPending)
    return (
      <div className="mx-auto max-w-4xl">
        <PageHeader title="Environments" />
        <PageSkeleton label="Loading the environments" panels={3} />
      </div>
    );
  if (q.isError || !s)
    return (
      <div className="mx-auto max-w-4xl">
        <PageHeader title={`${projectName} Environments`} />
        <ErrorBox error={q.error} onRetry={() => q.refetch()} />
      </div>
    );

  const places = placesApi.data ? placesFromApi(placesApi.data, s) : placesOf(s);
  const labelOf = (name: string) => {
    const e = items.find((x) => x.env.name === name)?.env;
    return e ? displayLabel(e, roleOf(e)) : name;
  };
  const statusOf = (name: string) => status.data?.find((x) => x.env === name);
  const noneCan = s.workstations.length > 0 && s.workstations.every((w) => !w.canProbe);
  const dirty = !!s.draft?.setup && JSON.stringify(s.draft.setup) !== JSON.stringify(s.current.setup);
  // a save the computer holds, cannot take or refused: the notice says what to do (instead of a bare spinner)
  const publishWaitShown =
    !!s.publish?.wait &&
    ['held', 'not_connected', 'no_answer', 'refused', 'expired'].includes(s.publish.wait.state);
  const questions = s.proposal?.proposal.questions ?? [];
  const blocking = blockingQuestions(questions);
  const empty = items.length === 0 && !s.current.custom;
  const unmodelledFiles = unmodelled.data ?? [];
  const oldCount = (s.draft && dirty ? 1 : 0) + unmodelledFiles.length;
  const recipe = delivery.data?.recipe;
  const handEnvs = handRecipe?.present ? (handRecipe.recipe?.environments ?? []) : [];
  const liveEnvs = items.filter(
    (i) =>
      roleOf(
        i.env,
        places.find((p) => p.key === i.env.target),
      ) === 'live',
  );
  const approvedWaiting = items.filter((i) => statusOf(i.env.name)?.waitingRelease);
  const releasesOn = s.deliveryMode === 'recipe';
  // turning on needs an approved recipe; pausing is always possible. Only the owner flips it.
  const canSwitch = s.canEdit && s.canApprove && (releasesOn || !!s.current.approvedHash);
  const turnOn = () => setMode.mutate('recipe', { onSuccess: () => toast.success('Releases are on') });

  const scanAll = () => {
    scanDeploy.mutate({}, { onSuccess: () => toast.success('DevOps is looking') });
    const w = run.data?.workstations.find((x) => x.canScan);
    if (w && !run.data?.scan && !run.data?.projectPlan) scanRun.mutate({ area: 'run', workstationId: w.id });
  };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5" data-testid="environments-page">
      <PageHeader
        title={`${projectName} Environments`}
        documentTitle={`${projectName} environments`}
        sub="Where your app runs. Guildwise looks at what is already there and never changes it without asking."
        actions={
          s.canEdit ? (
            <>
              <Button
                onClick={scanAll}
                loading={scanDeploy.isPending}
                disabled={!!s.scan}
                data-testid="setup-scan"
              >
                <ScanSearch aria-hidden="true" className="size-4" />
                Scan with DevOps
              </Button>
              <Button variant="primary" onClick={() => setAdding({})} data-testid="setup-add">
                <Plus aria-hidden="true" className="size-4" />
                Add an environment
              </Button>
            </>
          ) : undefined
        }
      />

      {!s.canEdit && (
        <p className="-mt-3 text-sm text-muted" data-testid="env-readonly">
          Only the project owner changes environments.
        </p>
      )}
      {noneCan && (
        <Callout
          tone="warning"
          title={`Guildwise on ${s.workstations.find((w) => w.blocked)?.name ?? 'your computer'} needs an update to set up environments`}
          data-testid="setup-runner-old"
        >
          {s.workstations.find((w) => w.blocked)?.blocked} The cards below still show what was last known.
        </Callout>
      )}
      {(s.current.recipePresent || s.deliveryMode === 'recipe') && (
        <div
          className="-mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-line bg-surface px-4 py-3"
          data-testid="releases-switch"
        >
          <span className="text-sm font-medium text-fg">Releases:</span>
          <button
            type="button"
            role="switch"
            aria-checked={releasesOn}
            aria-label="Releases"
            disabled={!canSwitch || setMode.isPending}
            onClick={() => (releasesOn ? setPausing(true) : turnOn())}
            className={`inline-flex min-h-9 items-center rounded-full border px-3 text-sm font-medium disabled:opacity-60 ${
              releasesOn ? 'border-success bg-success/10 text-fg' : 'border-warning bg-warning/10 text-fg'
            }`}
            data-testid="releases-toggle"
          >
            {releasesOn ? 'On' : 'Paused'}
          </button>
          {!s.current.approvedHash && !releasesOn ? (
            <span className="text-sm text-muted" data-testid="releases-needs-approval">
              Approve an environment first.
            </span>
          ) : !canSwitch ? (
            <span className="text-sm text-muted">Only the project owner changes this.</span>
          ) : null}
        </div>
      )}
      {s.deliveryMode === 'instructions' &&
        !s.releasesPaused &&
        s.current.recipePresent &&
        s.current.recipeStatus === 'approved' && (
          <Callout
            tone="warning"
            title="Releases from these environments are off"
            data-testid="env-mode-off"
            actions={
              s.canEdit && s.canApprove ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={setMode.isPending}
                  onClick={turnOn}
                  data-testid="env-mode-on"
                >
                  Turn on deploys from these environments
                </Button>
              ) : undefined
            }
          >
            Your setup is approved, but this project still delivers by instructions, so releases and updates
            after a merge do not use it.{canSwitch ? '' : ' The project owner can turn it on.'}
          </Callout>
        )}
      {pausing && (
        <Dialog
          open
          onOpenChange={(o) => !o && setPausing(false)}
          title="Pause releases?"
          footer={
            <>
              <Button variant="ghost" onClick={() => setPausing(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={setMode.isPending}
                onClick={() =>
                  setMode.mutate('instructions', {
                    onSuccess: () => {
                      toast.success('Releases are paused');
                      setPausing(false);
                    },
                  })
                }
                data-testid="releases-pause-confirm"
              >
                Pause releases
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-2 text-sm" data-testid="releases-pause-dialog">
            <p>
              <strong>This stops:</strong> automatic updates after a merge, the Release and Update now
              buttons, and deploy follow-ups that use these environments.
            </p>
            <p>
              <strong>This does not:</strong> stop or remove anything that is running. Your setups and
              approvals are kept. Turning Releases back on needs no new approval, unless the files changed in
              the meantime.
            </p>
          </div>
        </Dialog>
      )}
      {s.writeBlocked && !noneCan && (
        <Callout tone="warning" title="Saving is not possible yet" data-testid="setup-write-blocked">
          {s.writeBlocked}
        </Callout>
      )}
      {s.scan && (
        <Callout tone="info" title="DevOps is looking" data-testid="deploy-scan-progress" role="status">
          <div className="flex items-center gap-2">
            <Spinner inline label="Scanning" />
            DevOps is looking on {s.scan.workstationName}. Usually 2 to 5 minutes. You can leave this page.
          </div>
        </Callout>
      )}
      {!s.scan && s.scanProblem && (
        <Callout tone="warning" title="The scan did not give a result" data-testid="deploy-scan-problem">
          {s.scanProblem}
        </Callout>
      )}
      {s.proposal && blocking.length > 0 && (
        <Callout
          tone="warning"
          title={`DevOps asks ${blocking.length === 1 ? 'a question' : `${blocking.length} questions`}`}
          data-testid="needs-answer"
          actions={
            s.canEdit ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => setReviewing(true)}
                data-testid="needs-answer-open"
              >
                Answer
              </Button>
            ) : undefined
          }
        >
          {blocking[0]?.question}
        </Callout>
      )}
      {s.proposal && blocking.length === 0 && (
        <Callout
          tone="info"
          title="DevOps has a suggestion"
          data-testid="deploy-proposal-waiting"
          actions={
            s.canEdit ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => setReviewing(true)}
                data-testid="deploy-proposal-open"
              >
                Review
              </Button>
            ) : undefined
          }
        >
          {s.proposal.proposal.deploy?.environments.length ?? 0}{' '}
          {(s.proposal.proposal.deploy?.environments.length ?? 0) === 1 ? 'environment' : 'environments'}{' '}
          found.
        </Callout>
      )}
      {dirty && s.canEdit && (
        <Callout tone="info" title="You have unfinished changes" data-testid="setup-draft">
          Saved as a draft {s.draft ? new Date(s.draft.updatedAt).toLocaleString() : ''}. Nothing from it is
          in the project yet.
        </Callout>
      )}
      {s.publish?.wait && publishWaitShown && (
        <ComputerWaitNotice
          wait={s.publish.wait}
          testId="setup-publish-wait"
          onSaveAgain={
            s.canEdit && s.draft && s.publish.wait.state !== 'held'
              ? () => void saveAgain.run(s.draft?.setup).catch(() => undefined)
              : undefined
          }
          saveAgainBusy={saveAgain.isPending}
        />
      )}
      {s.publish?.status === 'failed' && !publishWaitShown && (
        <Callout
          tone="danger"
          title="The last save did not work"
          data-testid="setup-publish-failed"
          role="alert"
        >
          {s.publish.error}
        </Callout>
      )}
      {s.publish?.status === 'pending' && !publishWaitShown && (
        <Callout
          tone="info"
          title="Saving to the project's files"
          data-testid="setup-publish-pending"
          role="status"
        >
          <div className="flex items-center gap-2">
            <Spinner inline label="Saving" />
            The computer is writing the steps...
          </div>
        </Callout>
      )}
      {(s.improvedAvailable || (s.current.setup && isOlderGenerator(s.current.setup.generator))) &&
        s.current.setup && <ImprovedSteps projectId={projectId} s={s} />}
      {approvedWaiting.length > 0 && (
        <Callout tone="info" data-testid="release-waiting-note">
          Waiting for you: {approvedWaiting.length} {approvedWaiting.length === 1 ? 'release' : 'releases'}.{' '}
          <Link className="font-medium underline" to={`${RELEASES_PATH}?tab=waiting`}>
            Open Releases
          </Link>
        </Callout>
      )}

      {empty && (
        <section
          className="flex flex-col gap-3 rounded-card border border-dashed border-line bg-surface p-5"
          data-testid="setup-empty"
          aria-labelledby="empty-title"
        >
          <div>
            <h2 id="empty-title" className="text-lg font-semibold text-fg">
              Where does your app run?
            </h2>
            <p className="text-sm text-muted">Nothing is set up yet. Pick what you want first:</p>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <Button
              className="h-auto min-h-16 flex-col items-start justify-start gap-1 py-3 text-left whitespace-normal"
              onClick={() => document.getElementById('start-steps')?.scrollIntoView({ block: 'start' })}
              data-testid="empty-card-tests"
            >
              <span className="font-semibold">I only want card test copies</span>
              <span className="text-xs font-normal text-muted">Start with your app's start steps</span>
            </Button>
            <Button
              className="h-auto min-h-16 flex-col items-start justify-start gap-1 py-3 text-left whitespace-normal"
              disabled={!s.canEdit}
              onClick={() => setAdding({ role: 'test' })}
              data-testid="empty-test-site"
            >
              <span className="font-semibold">A test site my team can try</span>
              <span className="text-xs font-normal text-muted">Then a live site later</span>
            </Button>
            <Button
              variant="primary"
              className="h-auto min-h-16 flex-col items-start justify-start gap-1 py-3 text-left whitespace-normal"
              disabled={!s.canEdit || !!s.scan}
              onClick={scanAll}
              data-testid="empty-scan"
            >
              <span className="font-semibold">Not sure: let DevOps look</span>
              <span className="text-xs font-normal opacity-90">At my project and my computer</span>
            </Button>
          </div>
          <p className="text-xs text-subtle">
            You can do all of it step by step, and nothing changes until you confirm.
          </p>
          <ErrorBox error={scanDeploy.error ?? scanRun.error} />
        </section>
      )}

      <YourAppCard projectId={projectId} canEdit={s.canEdit} />

      <section
        aria-labelledby="envs-title"
        className="flex flex-col gap-3"
        id="environments"
        data-testid="environments"
      >
        <h2 id="envs-title" className="text-sm font-semibold tracking-wide text-fg uppercase">
          Environments
        </h2>
        <ul className="flex flex-col gap-3" data-testid="setup-envs">
          <TestCopiesCard projectId={projectId} canEdit={s.canEdit} />
          {handEnvs.map((e) => (
            <RecipeEnvCard
              key={`recipe-${e.name}`}
              projectId={projectId}
              env={e}
              allEnvs={handEnvs.map((x) => x.name)}
              status={statusOf(e.name)}
              observedHash={s.current.observedHash}
              approvedHash={s.current.approvedHash}
              lint={s.current.lint}
              dryRunMissing={s.current.dryRunMissing ?? []}
              changes={recipe?.changes ?? []}
              releasesOn={releasesOn}
              live={
                !!delivery.data?.environments
                  .find((x) => x.name === e.name)
                  ?.targets.some((t) => t.production)
              }
              files={recipeFiles}
              viewer={{ canApprove: s.canApprove, canEdit: s.canEdit, canRelease: !!s.canRelease }}
            />
          ))}
          {items
            .filter(({ env }) => !handEnvs.some((h) => h.name === env.name))
            .map(({ env, draft }) => (
              <EnvironmentCard
                key={env.name}
                projectId={projectId}
                s={s}
                env={env}
                draft={draft}
                places={places}
                status={statusOf(env.name)}
                hasPlan={hasPlan}
                labelOf={labelOf}
                changesSinceApproval={recipe?.changes ?? []}
                onAdvanced={() => setAdvanced(true)}
                onAnswer={() => setReviewing(true)}
                openRelease={openRelease?.env === env.name ? { commit: openRelease.commit } : undefined}
              />
            ))}
        </ul>
        {s.current.custom && (
          <Callout tone="info" title="These steps are a script" data-testid="setup-custom">
            These environments run scripts written by hand. Review each one below, try it with a dry run and
            approve the version. DevOps can also turn them into guided steps.
          </Callout>
        )}
        {s.canEdit && (
          <div>
            <Button onClick={() => setAdding({})} data-testid="setup-add-below">
              <Plus aria-hidden="true" className="size-4" />
              Add an environment
            </Button>
          </div>
        )}
        {liveEnvs.length === 0 && items.length > 0 && s.canEdit && (
          <p className="text-xs text-subtle">No live site yet. Add one when the test site works.</p>
        )}
      </section>

      <Section
        id="places"
        title="Places"
        sub="Computers and servers this project can use."
        collapsible
        chip={<span className="text-xs text-subtle">{places.filter((p) => p.role === 'active').length}</span>}
      >
        <PlacesPanel projectId={projectId} s={s} places={places} onAddServer={() => setAddingServer(true)} />
      </Section>

      <RulesSection projectId={projectId} s={s} />
      <CiChecksBlock projectId={projectId} />
      <HistorySection projectId={projectId} labelOf={labelOf} modeHistory={s.modeHistory ?? []} />

      <Disclosure
        summary="Show technical details (setup file, scripts, what was found)"
        className="rounded-card border border-line bg-surface p-4"
        data-testid="technical-details"
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setAdvanced(true)} data-testid="setup-advanced">
              Open the setup file and scripts
            </Button>
            {s.canEdit && (
              <Button
                variant="ghost"
                loading={inspect.isPending}
                onClick={() =>
                  inspect.mutate(undefined, {
                    onSuccess: () => {
                      toast.success('Checking the deploy files');
                      void qc.invalidateQueries({ queryKey: ['deploy-setup', projectId] });
                    },
                  })
                }
              >
                Check for changes
              </Button>
            )}
          </div>
          {delivery.data && <DeliverySecrets projectId={projectId} d={delivery.data} />}
          <div
            className="flex flex-wrap items-center gap-2 border-t border-line pt-3"
            data-testid="old-setups"
          >
            <span className="text-sm text-fg">Old setups and drafts ({oldCount})</span>
            {s.canEdit && oldCount > 0 && (
              <Button size="sm" onClick={() => setCleaning(true)} data-testid="cleanup-open">
                Clean up
              </Button>
            )}
          </div>
        </div>
      </Disclosure>

      {adding && (
        <EnvironmentDialog
          projectId={projectId}
          state={s}
          initialRole={adding.role}
          onClose={() => setAdding(null)}
          onAdvanced={() => {
            setAdding(null);
            setAdvanced(true);
          }}
        />
      )}
      {addingServer && (
        <AddServerDialog
          projectId={projectId}
          state={s}
          onClose={() => setAddingServer(false)}
          onAdded={() => setAddingServer(false)}
        />
      )}
      {reviewing && s.proposal && (
        <ScanReviewDialog
          projectId={projectId}
          proposal={s.proposal}
          onClose={() => setReviewing(false)}
          onUsed={() => setReviewing(false)}
        />
      )}
      {advanced && (
        <Dialog open onOpenChange={(o) => !o && setAdvanced(false)} title="Technical details" size="xl">
          <AdvancedSetup projectId={projectId} state={s} onClose={() => setAdvanced(false)} />
        </Dialog>
      )}
      {cleaning && (
        <CleanUpDialog
          projectId={projectId}
          s={s}
          unmodelled={unmodelledFiles}
          onClose={() => setCleaning(false)}
        />
      )}
      <p className="sr-only">{projectKey}</p>
    </div>
  );
}
