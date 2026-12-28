import { overrideLabel, type WorkstationDto } from '@aom/shared';
import { ChevronRight, Server, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAgentHomes } from '../api/queries/agent-move.ts';
import { useMe } from '../api/queries/auth.ts';
import { useDevOpsRequestWorkstation } from '../api/queries/devops.ts';
import { useRuns } from '../api/queries/runs.ts';
import { useRunningShifts } from '../api/queries/shifts.ts';
import {
  usePairingCode,
  useUnlinkImpact,
  useUnlinkWorkstation,
  useWorkstations,
} from '../api/queries/workstations.ts';
import { BRAND } from '../brand.ts';
import { MoveAllAgentsDialog } from '../components/agents/MoveAllAgentsDialog.tsx';
import { DevOpsPanel } from '../components/DevOpsPanel.tsx';
import { GitConnectionsPanel } from '../components/GitConnections.tsx';
import { JiraStatusLine } from '../components/JiraStatusLine.tsx';
import { ApprovalsLink } from '../components/LocalCommand.tsx';
import { RepoSyncLine } from '../components/RepoSync.tsx';
import { RunList } from '../components/runs/RunPanel.tsx';
import { SandboxUnavailable, SandboxWarning } from '../components/SandboxWarning.tsx';
import { ShiftClock, ShiftStopControls } from '../components/ShiftStop.tsx';
import { formatUntil } from '../components/UsageLimitBanner.tsx';
import {
  Badge,
  Button,
  ButtonLink,
  Callout,
  ConfirmDialog,
  ConnectionDot,
  Dialog,
  Disclosure,
  EmptyState,
  ErrorBox,
  ListSkeleton,
  PageHeader,
  Panel,
  useToast,
} from '../components/ui.tsx';
import { signInProblems, WorkstationSignIns } from '../components/WorkstationSignIns.tsx';
import { AddWorkstationWizard } from '../components/workstations/AddWorkstationWizard.tsx';
import { AgentToolchains } from '../components/workstations/AgentToolchains.tsx';
import { CheckForUpdates } from '../components/workstations/CheckForUpdates.tsx';
import { ClaudeAccountsTable } from '../components/workstations/ClaudeAccountsTable.tsx';
import { CloudWorkstations } from '../components/workstations/CloudWorkstations.tsx';
import { DiskLimits, DiskSpaceStatus } from '../components/workstations/DiskSpace.tsx';
import { ModelProviders } from '../components/workstations/ModelProviders.tsx';
import { OfficeOnlyBadge } from '../components/workstations/OfficeOnly.tsx';
import { OrgSourceFolder } from '../components/workstations/OrgSourceFolder.tsx';
import { RetireWorkstationDialog } from '../components/workstations/RetireWorkstationDialog.tsx';
import { RunnerUpdateBadge } from '../components/workstations/RunnerUpdateBadge.tsx';
import { SafetyChoice } from '../components/workstations/SafetyChoice.tsx';
import { ShiftLimit, ShiftLimitStatus } from '../components/workstations/ShiftLimit.tsx';
import { ReinstallRequired } from '../components/workstations/SignedRunners.tsx';
import { UNINSTALL_WORDS } from '../components/workstations/uninstall-words.ts';
import { NotServedNotice, WorksFor } from '../components/workstations/WorksFor.tsx';
import { ModelOverrideBadge } from '../components/workstations/WorkstationModelSwitch.tsx';
import { integrationsLink } from '../lib/integrations.ts';
import { useBusinessView } from '../lib/orgMode.ts';
import { useCanManageOrg } from '../lib/orgRole.ts';
import { unavailableRuntimes, unsandboxedConsequence, unsandboxedRuntimes } from '../lib/sandbox.ts';
import { copyText } from '../lib/secure.ts';
import { formatDateTime } from '../lib/time.ts';
import { unlinkReasonText } from '../lib/unlinkReason.ts';
import { offlineNotice } from '../lib/workstations.ts';

/** Which workstation rows the user has expanded, remembered per user in this browser (never required: storage may be blocked). */
function useOpenRows(userId: string | undefined): [Set<string>, (id: string, open: boolean) => void] {
  const key = `${BRAND.storagePrefix}-workstations-open-${userId ?? 'anon'}`;
  const read = useCallback((): Set<string> => {
    try {
      const raw = localStorage.getItem(key);
      const list: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  }, [key]);
  const [open, setOpen] = useState<Set<string>>(read);
  const [forKey, setForKey] = useState(key);
  if (forKey !== key) {
    setForKey(key);
    setOpen(read());
  }
  const set = (id: string, on: boolean) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (on) next.add(id);
      else next.delete(id);
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        /* storage blocked: the row still opens for this page */
      }
      return next;
    });
  return [open, set];
}

export { OFFLINE_NOTICE_MS, offlineNotice } from '../lib/workstations.ts';

export function pairCommand(code: string, origin: string = location.origin): string {
  return `guildwise-runner pair --server ${origin} --code ${code} --name "My workstation"`;
}

export function Workstations() {
  const q = useWorkstations();
  const me = useMe();
  const canManageCloud = useCanManageOrg();
  const [open, setOpen] = useOpenRows(me.data?.user.id);
  const [pairOpen, setPairOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  const [addOpen, setAddOpen] = useState(() => params.get('add') === '1');
  // Closing the window drops `?add=1` (replace, so Back does not reopen it and a reload stays closed).
  const onAddOpenChange = (o: boolean) => {
    setAddOpen(o);
    if (!o && params.has('add'))
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('add');
          return next;
        },
        { replace: true },
      );
  };
  // `?open=<id>` (the Desk's "Turn on ..." link for a DevOps switch) opens that workstation's card
  const openParam = params.get('open');
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!openParam || openedFor.current === openParam) return;
    openedFor.current = openParam;
    setOpen(openParam, true);
  }, [openParam, setOpen]);
  // `?devopsRequest=<id>` (a run environment, Ada's report) shows a request: open the workstation it runs on, whose
  // DevOps panel then expands the request's thread
  const requestParam = params.get('devopsRequest');
  const requestWs = useDevOpsRequestWorkstation(requestParam).data;
  const openedForRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!requestWs || openedForRequest.current === requestWs) return;
    openedForRequest.current = requestWs;
    setOpen(requestWs, true);
  }, [requestWs, setOpen]);
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title="Workstations"
        sub="The machines that run your agents."
        actions={
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
            <Button variant="secondary" className="max-sm:min-h-11" onClick={() => setPairOpen(true)}>
              Pair with a code
            </Button>
            <Button
              variant="primary"
              className="max-sm:min-h-11"
              data-testid="add-workstation-button"
              onClick={() => setAddOpen(true)}
            >
              Add a workstation
            </Button>
          </div>
        }
      />
      {me.data?.activeOrg?.simulation && (
        <div className="mb-4">
          <Callout tone="warning" role="status" data-testid="simulation-workstations-note">
            This is a simulation organization. Its agents run on the <strong>Simulated workstation</strong>,
            which Guildwise hosts. Your own workstations do not receive any work from it.
          </Callout>
        </div>
      )}
      {q.isPending && <ListSkeleton label="Loading workstations" rows={2} />}
      {q.isError && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {q.data?.length === 0 && (
        <EmptyState
          icon={Server}
          title="No workstations paired"
          description="A workstation is a computer of yours that runs your agents. The guided setup installs everything for you and connects it to your account."
          data-testid="workstations-empty"
          action={
            <Button variant="primary" data-testid="add-workstation-empty" onClick={() => setAddOpen(true)}>
              Add a workstation
            </Button>
          }
          secondaryAction={
            <Button variant="ghost" onClick={() => setPairOpen(true)}>
              Pair with a code
            </Button>
          }
        />
      )}
      <ReinstallRequired onReinstall={() => setAddOpen(true)} />
      <CloudWorkstations canManage={canManageCloud} />
      {q.data && !me.data?.activeOrg?.simulation && (
        <NotServedNotice workstations={q.data.filter((w) => w.status === 'active')} />
      )}
      <ul className="flex flex-col gap-3">
        {q.data
          ?.filter((w) => w.status === 'active')
          .map((w) => (
            <WorkstationCard
              key={w.id}
              w={w}
              expanded={open.has(w.id)}
              onExpandedChange={(v) => setOpen(w.id, v)}
            />
          ))}
      </ul>
      <StrandedWorkstations />
      <AddWorkstationWizard
        open={addOpen}
        onOpenChange={onAddOpenChange}
        onPairWithCode={() => setPairOpen(true)}
      />
      <PairDialog open={pairOpen} onOpenChange={setPairOpen} />
    </div>
  );
}

/** Owner/Admin: workstations that were unpaired but still hold the organization's agents; retiring one hands them over. */
function StrandedWorkstations() {
  const canManage = useCanManageOrg();
  const homes = useAgentHomes(canManage);
  const [retire, setRetire] = useState<{ id: string; name: string } | null>(null);
  const [movingAll, setMovingAll] = useState<{ id: string; name: string } | null>(null);
  const stranded = (homes.data ?? []).filter((h) => h.status === 'unlinked' && h.agentCount > 0);
  if (!canManage || (stranded.length === 0 && !movingAll)) return null;
  // The dialog stays mounted while a move is open: moving the last worker empties the homes row, and the result must stay.
  return (
    <section className="mt-6" data-testid="stranded-workstations" aria-labelledby="stranded-title">
      <h2 id="stranded-title" className="mb-2 text-sm font-medium">
        Removed workstations with agents
      </h2>
      <ul className="flex flex-col gap-2">
        {stranded.map((h) => (
          <li
            key={h.id}
            className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
          >
            <span className="flex flex-col gap-0.5">
              <span>
                {h.name} ({h.ownerName}), {h.agentCount} {h.agentCount === 1 ? 'agent' : 'agents'}
              </span>
              {unlinkReasonText(h.unlinkedBy) && (
                <span className="text-xs text-muted" data-testid="stranded-reason">
                  {unlinkReasonText(h.unlinkedBy)}
                </span>
              )}
            </span>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                size="sm"
                className="max-sm:min-h-11"
                aria-label={`Move all agents from ${h.name}`}
                onClick={() => setMovingAll({ id: h.id, name: h.name })}
              >
                Move all agents from this workstation
              </Button>
              <Button
                size="sm"
                className="max-sm:min-h-11"
                aria-label={`Hand over agents of ${h.name}`}
                onClick={() => setRetire({ id: h.id, name: h.name })}
              >
                Hand over agents
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <RetireWorkstationDialog workstation={retire} onClose={() => setRetire(null)} />
      <MoveAllAgentsDialog
        key={movingAll?.id ?? 'none-all'}
        source={movingAll}
        onClose={() => setMovingAll(null)}
      />
    </section>
  );
}

/** Running shifts of this workstation that belong to no card (DevOps work, chats): each can be stopped here. */
function CardlessShifts({ workstationId }: { workstationId: string }) {
  const running = useRunningShifts();
  const list = (running.data ?? []).filter(
    (s) => s.workstationId === workstationId && s.cardId === null && s.status !== 'ended',
  );
  if (list.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-col gap-2" data-testid="cardless-shifts">
      {list.map((s) => (
        <li key={s.id} className="flex flex-col gap-1.5 rounded-control border border-line px-2 py-1.5">
          <span className="text-xs text-muted">
            {s.agentName ?? 'Agent'} · {s.kind}
          </span>
          <ShiftClock shift={s} />
          <ShiftStopControls shift={s} />
        </li>
      ))}
    </ul>
  );
}

/** Test copies running on this computer, all projects (backlog #58); each can be extended and stopped here. */
function WorkstationRuns({ workstationId }: { workstationId: string }) {
  const runs = useRuns({ workstationId });
  if (!runs.data || runs.data.length === 0) return null;
  return (
    <div className="mt-3" data-testid="workstation-runs">
      <p className="mb-1 text-xs font-medium text-subtle">Test copies running here</p>
      <RunList envs={runs.data} showProject />
    </div>
  );
}

export function WorkstationCard({
  w,
  admin = false,
  expanded: expandedProp,
  onExpandedChange,
}: {
  w: WorkstationDto & { ownerEmail?: string };
  admin?: boolean;
  /** Controlled by the page (remembered per user); a card used alone keeps its own state, collapsed at first. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const unpair = useUnlinkWorkstation();
  const toast = useToast();
  const business = useBusinessView();
  const [confirm, setConfirm] = useState(false);
  const [retireOpen, setRetireOpen] = useState(false);
  const canRetire = useCanManageOrg() && !admin;
  const homes = useAgentHomes(!admin && !w.connected);
  const holdsAgents = (homes.data ?? []).some((h) => h.id === w.id && h.agentCount > 0);
  const [moveAllOpen, setMoveAllOpen] = useState(false);
  const [own, setOwn] = useState(false);
  const expanded = expandedProp ?? own;
  const setExpanded = (v: boolean) => (onExpandedChange ? onExpandedChange(v) : setOwn(v));
  const bodyId = useId();
  const problems = signInProblems(w);
  const warnings =
    unsandboxedRuntimes(w.runtimes).length +
    unavailableRuntimes(w.runtimes).length +
    (problems.claude ? 1 : 0) +
    problems.mcp.length;
  return (
    <li data-testid={`workstation-${w.name}`}>
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-3">
          <button
            type="button"
            data-testid="workstation-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            aria-label={`${expanded ? 'Hide' : 'Show'} details of ${w.name}`}
            onClick={() => setExpanded(!expanded)}
            className="group -m-1 flex min-h-11 min-w-0 flex-1 basis-full items-center gap-2 rounded-control p-1 text-left sm:basis-48 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <ChevronRight
              aria-hidden="true"
              className={`size-4 shrink-0 text-subtle transition-transform ${expanded ? 'rotate-90' : ''}`}
            />
            <span className="min-w-0">
              <span className="block text-lg font-semibold text-fg">{w.name}</span>
              <span
                className="block text-sm break-words text-muted"
                title={w.runnerBuiltAt ? `Runner build packaged ${w.runnerBuiltAt}` : undefined}
              >
                {[
                  w.platform,
                  w.hostname,
                  w.runnerVersion &&
                    `runner ${w.runnerVersion}${w.runnerBuild ? ` (build ${w.runnerBuild})` : ''}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                {w.ownerEmail && ` · ${w.ownerEmail}`}
              </span>
            </span>
          </button>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:gap-3 [&_a]:max-sm:min-h-11 [&_button]:max-sm:min-h-11">
            {!admin && <CheckForUpdates w={w} />}
            <RunnerUpdateBadge update={w.runnerUpdate} />
            <OfficeOnlyBadge w={w} />
            {w.runnerPin && (
              <Badge
                tone="amber"
                title={`Safe mode: the platform team pinned this runner to ${w.runnerPin.version}${w.runnerPin.reason ? ` (${w.runnerPin.reason})` : ''}. It does not follow newer releases until the pin is removed.`}
                data-testid="runner-pin"
              >
                Pinned to {w.runnerPin.version}
              </Badge>
            )}
            {(w.platformPauses ?? 0) > 0 && (
              <Badge
                tone="amber"
                title="The platform team paused new work on this workstation while a bug is fixed."
                data-testid="platform-paused"
              >
                Paused by platform team
              </Badge>
            )}
            {!expanded && warnings > 0 && (
              <Badge
                tone="amber"
                title="Something on this workstation needs attention (sandbox, sign-in). Show the details."
              >
                <TriangleAlert aria-hidden="true" className="mr-1 size-3" />
                {warnings} {warnings === 1 ? 'warning' : 'warnings'}
              </Badge>
            )}
            {!expanded && w.shifts && (
              <span className="hidden text-xs text-subtle sm:inline">
                {w.shifts.running} {w.shifts.running === 1 ? 'shift' : 'shifts'} running
              </span>
            )}
            <ConnectionDot connected={w.connected} />
            {!admin && (
              <ButtonLink
                to={`/workstations/${w.id}/devops-log`}
                variant="ghost"
                size="sm"
                data-testid="workstation-devops-log"
                aria-label={`DevOps commands on ${w.name}`}
              >
                DevOps log
              </ButtonLink>
            )}
            {!admin && (
              <ButtonLink
                to={integrationsLink(w.id)}
                variant="secondary"
                size="sm"
                data-testid="workstation-integrations"
                aria-label={`Integrations of ${w.name}`}
              >
                Integrations
              </ButtonLink>
            )}
            {!admin && (
              <ButtonLink
                to={`/workstations/${w.id}/approvals`}
                variant="secondary"
                size="sm"
                data-testid="workstation-approvals"
                aria-label={`Approvals of ${w.name}`}
              >
                Approvals
              </ButtonLink>
            )}
            {w.modelOverride && <ModelOverrideBadge label={overrideLabel(w.modelOverride)} />}
            {!admin && (w.heldCount ?? 0) > 0 && (
              <Link
                to={`/workstations/${w.id}/approvals`}
                data-testid="workstation-held-count"
                aria-label={`${w.heldCount} waiting for approval on ${w.name}`}
              >
                <Badge tone="warning">{w.heldCount} waiting</Badge>
              </Link>
            )}
            {!admin && w.localAuthority?.windowPort ? (
              <ApprovalsLink port={w.localAuthority.windowPort} testId="workstation-approvals-window" />
            ) : null}
            {!admin && w.localAuthority?.windowError ? (
              <span
                role="status"
                className="text-sm text-warning"
                data-testid="workstation-approvals-window-error"
              >
                Approvals on this computer could not start: {w.localAuthority.windowError}
              </span>
            ) : null}
            {offlineNotice(w) && (
              <span role="status" className="text-sm text-warning" data-testid="workstation-offline-notice">
                {offlineNotice(w)}
              </span>
            )}
            {!w.connected && holdsAgents && (
              <Button
                size="sm"
                className="max-sm:min-h-11"
                aria-label={`Move all agents from ${w.name}`}
                onClick={() => setMoveAllOpen(true)}
              >
                Move all agents from this workstation
              </Button>
            )}
            {canRetire && (
              <Button
                variant="danger-ghost"
                size="sm"
                aria-label={`Retire ${w.name}`}
                onClick={() => setRetireOpen(true)}
              >
                Retire
              </Button>
            )}
            <Button
              variant="danger-ghost"
              size="sm"
              aria-label={`Unpair ${w.name}`}
              onClick={() => setConfirm(true)}
            >
              Unpair
            </Button>
          </div>
        </div>
        <DiskSpaceStatus w={w} />
        {expanded && (
          <div id={bodyId} data-testid="workstation-details">
            <WorkstationSignIns w={w} />
            {unsandboxedRuntimes(w.runtimes).map((r) => (
              <div key={r.id} className="mt-2" data-testid={`sandbox-warning-${r.id}`}>
                <SandboxWarning testId="sandbox-warning">
                  The {r.id} runtime on {w.name} runs agents without an OS sandbox
                  {r.sandboxReason ? ` (${r.sandboxReason})` : ''}: {unsandboxedConsequence(r.sandboxReason)}
                </SandboxWarning>
              </div>
            ))}
            {unavailableRuntimes(w.runtimes).map((r) => (
              <div key={r.id} className="mt-2">
                <SandboxUnavailable runtime={r.id} reason={r.sandboxReason} />
              </div>
            ))}
            <div className="mt-4 grid gap-4 border-t border-line pt-3 text-sm text-fg sm:grid-cols-2">
              <div>
                <p className="mb-1 text-xs font-medium text-subtle">Runtimes</p>
                <p className="flex flex-wrap gap-1">
                  {w.runtimes.length === 0 && <span className="text-subtle">None reported</span>}
                  {w.runtimes.map((r) => (
                    <Badge key={r.id} tone={r.available ? 'green' : 'neutral'}>
                      {r.id} {r.version}
                      {r.auth === 'expired' ? ' (login expired)' : ''}
                      {r.usage === 'limited' && r.limitedUntil
                        ? ` (usage limit until ${formatUntil(r.limitedUntil)})`
                        : ''}
                    </Badge>
                  ))}
                </p>
                <ClaudeAccountsTable runtimes={w.runtimes} />
                <ModelProviders w={w} canEdit={!admin} />
              </div>
              <div>
                <p className="mb-1 text-xs font-medium text-subtle">Shifts running</p>
                <p
                  data-testid="workstation-shifts"
                  title={
                    admin
                      ? undefined
                      : 'Change the limit below, or set maxConcurrentShifts in the runner config.json'
                  }
                >
                  {w.shifts
                    ? w.shifts.limit
                      ? `${w.shifts.running} of ${w.shifts.limit}`
                      : w.shifts.unlimited
                        ? `${w.shifts.running} (unlimited)`
                        : `${w.shifts.running} (limit shown while connected)`
                    : 'Not reported'}
                </p>
                <ShiftLimitStatus w={w} />
                {!admin && <ShiftLimit w={w} />}
                {!admin && <DiskLimits w={w} />}
                {!admin && <CardlessShifts workstationId={w.id} />}
              </div>
              <div>
                <p className="mb-1 text-xs font-medium text-subtle">Repositories</p>
                <ul data-testid="workstation-repos">
                  {w.repos.length === 0 && <li className="text-subtle">None reported</li>}
                  {w.repos.map((r) => (
                    <li key={r.projectRepoId}>
                      <span className="font-mono text-xs break-all">{r.localPath}</span>
                      <RepoSyncLine
                        sync={r.sync}
                        workstationId={w.id}
                        repoId={r.projectRepoId}
                        canSync={!admin}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            </div>
            {w.lastSeenAt && (
              <p className="mt-1 text-xs text-subtle">Last seen {formatDateTime(w.lastSeenAt)}</p>
            )}
            {!admin && <WorksFor w={w} />}
            {!admin && <OrgSourceFolder w={w} />}
            {!admin && <AgentToolchains w={w} />}
            {!admin && !business && <GitConnectionsPanel w={w} />}
            {!admin && <JiraStatusLine w={w} />}
            {!admin && !business && <DevOpsPanel w={w} />}
            {!admin && business && (
              <Disclosure summary="Software connections and DevOps" data-testid="software-fold">
                <div className="flex flex-col gap-4">
                  <GitConnectionsPanel w={w} />
                  <DevOpsPanel w={w} />
                </div>
              </Disclosure>
            )}
            {!admin && (
              <Disclosure summary="Safety settings" data-testid="safety-fold">
                <SafetyChoice workstationId={w.id} name={w.name} online={w.connected} />
              </Disclosure>
            )}
            {!admin && <WorkstationRuns workstationId={w.id} />}
            <ErrorBox error={unpair.error} />
          </div>
        )}
      </Panel>
      {(holdsAgents || moveAllOpen) && (
        <MoveAllAgentsDialog
          key={moveAllOpen ? w.id : 'none-all'}
          source={moveAllOpen ? { id: w.id, name: w.name } : null}
          onClose={() => setMoveAllOpen(false)}
        />
      )}
      {canRetire && (
        <RetireWorkstationDialog
          workstation={retireOpen ? { id: w.id, name: w.name } : null}
          onClose={() => setRetireOpen(false)}
        />
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Unpair ${w.name}?`}
        description="The machine stops working for you: its runner token is revoked and its runner shuts down."
        confirmLabel="Unpair"
        pending={unpair.isPending}
        onConfirm={() =>
          unpair.mutate(w.id, {
            onSuccess: () => {
              setConfirm(false);
              toast.success(`${w.name} unpaired`);
            },
          })
        }
      >
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
          <li>Its runner token stops working. The runner exits with a message that it was unpaired.</li>
          <li>Cards claimed there go back to the queue and its running shifts stop.</li>
          <li>DevOps requests waiting for it fail with that reason.</li>
          <li>Its agents wait until you re-home them. To use the machine again, pair it with a new code.</li>
          <li data-testid="unpair-uninstall-note">
            {UNINSTALL_WORDS.dialogNote}{' '}
            <Link className="underline" to={`/settings/computers#computer-${w.id}`}>
              {UNINSTALL_WORDS.dialogLink}
            </Link>
          </li>
        </ul>
        <UnpairImpact workstationId={w.id} />
        <ErrorBox error={unpair.error} />
      </ConfirmDialog>
    </li>
  );
}

/** The places and environments that ran on this computer: they stay, and need another computer after it is unpaired. */
function UnpairImpact({ workstationId }: { workstationId: string }) {
  const impact = useUnlinkImpact(workstationId);
  const places = impact.data?.places ?? [];
  if (places.length === 0) return null;
  return (
    <div className="mt-3 text-sm" data-testid="unpair-impact">
      <p className="font-medium text-fg">These will need another computer:</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
        {places.map((p) => (
          <li key={p.placeId} data-testid={`unpair-impact-${p.placeName}`}>
            <span className="text-fg">{p.placeName}</span> ({p.kind === 'server' ? 'server' : 'computer'}
            {p.production ? ', live' : ''}) in {p.projectName}
            {p.environments.length > 0 ? `: ${p.environments.map((e) => e.label).join(', ')}` : ''}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-subtle">
        They are kept. After you unpair, open the project's Environments and choose a computer for each.
      </p>
    </div>
  );
}

function PairDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const gen = usePairingCode();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const code = gen.data?.code;
  const cmd = code ? pairCommand(code) : '';
  const copy = async () => {
    const ok = await copyText(cmd);
    setCopied(ok);
    if (ok) toast.success('Command copied');
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          gen.reset();
          setCopied(false);
        }
      }}
      title="Pair with a code"
      description="Generate a one-time code, then run the command on the machine that will host your agents."
    >
      {!code && (
        <div className="flex flex-col gap-4">
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            <li>Generate a one-time code.</li>
            <li>Run the command it shows on the machine that will host your agents.</li>
            <li>Wait for the connection: this page updates when the runner connects.</li>
          </ol>
          <ErrorBox error={gen.error} />
          <Button
            variant="primary"
            onClick={() => gen.mutate()}
            disabled={gen.isPending}
            className="self-start"
          >
            Generate pairing code
          </Button>
        </div>
      )}
      {code && (
        <div className="flex flex-col gap-3">
          <p
            className="rounded-card bg-sunken py-4 text-center font-mono text-3xl font-semibold tracking-widest text-fg"
            data-testid="pairing-code"
          >
            {code}
          </p>
          <p className="text-sm text-muted">Expires {formatDateTime(gen.data?.expiresAt)}. Shown once.</p>
          <pre
            data-testid="pair-command"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard reachable
            tabIndex={0}
            className="overflow-x-auto rounded-control bg-side p-2 font-mono text-xs text-side-strong"
          >
            {cmd}
          </pre>
          <Button onClick={copy} className="self-start">
            {copied ? 'Copied' : 'Copy command'}
          </Button>
          <p className="text-xs text-subtle">
            Then run <code className="font-mono">guildwise-runner start</code>. This page updates when it
            connects. The older name <code className="font-mono">aom-runner</code> still works too.
          </p>
        </div>
      )}
    </Dialog>
  );
}
