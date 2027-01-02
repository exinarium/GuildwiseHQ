import { type HealthComputer, overrideLabel, type WorkstationDto } from '@aom/shared';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import { useCallback, useId, useState } from 'react';
import { Link } from 'react-router';
import { useAgentHomes } from '../../api/queries/agent-move.ts';
import { useRuns } from '../../api/queries/runs.ts';
import { useRunningShifts } from '../../api/queries/shifts.ts';
import { useUnlinkImpact, useUnlinkWorkstation } from '../../api/queries/workstations.ts';
import { BRAND } from '../../brand.ts';
import { useBusinessView } from '../../lib/orgMode.ts';
import { useCanManageOrg } from '../../lib/orgRole.ts';
import { unavailableRuntimes, unsandboxedConsequence, unsandboxedRuntimes } from '../../lib/sandbox.ts';
import { serviceLink } from '../../lib/service-home.ts';
import { formatDateTime } from '../../lib/time.ts';
import { offlineNotice } from '../../lib/workstations.ts';
import { MoveAllAgentsDialog } from '../agents/MoveAllAgentsDialog.tsx';
import { DevOpsPanel } from '../DevOpsPanel.tsx';
import {
  ChecksBlock,
  HealthRows,
  OfflinePanel,
  SafetyButton,
  SettingUpPanel,
} from '../health/ComputerHealth.tsx';
import type { CheckPhase } from '../health/checkRun.ts';
import { isOffline, isSettingUp } from '../health/lines.ts';
import { HEALTH_WORDS } from '../health/words.ts';
import { JiraStatusLine } from '../JiraStatusLine.tsx';
import { ApprovalsLink } from '../LocalCommand.tsx';
import { RepoSyncLine } from '../RepoSync.tsx';
import { RunList } from '../runs/RunPanel.tsx';
import { SandboxUnavailable, SandboxWarning } from '../SandboxWarning.tsx';
import { ShiftClock, ShiftStopControls } from '../ShiftStop.tsx';
import { SetupLivesIn } from '../settings/SetupLivesIn.tsx';
import { codeSetupFacts } from '../settings/setup-facts.ts';
import { formatUntil } from '../UsageLimitBanner.tsx';
import {
  Badge,
  Button,
  ButtonLink,
  ConfirmDialog,
  ConnectionDot,
  Disclosure,
  ErrorBox,
  Panel,
  useToast,
} from '../ui.tsx';
import { signInProblems, WorkstationSignIns } from '../WorkstationSignIns.tsx';
import { AgentToolchains } from './AgentToolchains.tsx';
import { CheckForUpdates } from './CheckForUpdates.tsx';
import { ClaudeAccountsTable } from './ClaudeAccountsTable.tsx';
import { DiskLimits, DiskSpaceStatus } from './DiskSpace.tsx';
import { ModelProviders } from './ModelProviders.tsx';
import { OfficeOnlyBadge } from './OfficeOnly.tsx';
import { OrgSourceFolder } from './OrgSourceFolder.tsx';
import { RetireWorkstationDialog } from './RetireWorkstationDialog.tsx';
import { RunnerUpdateBadge } from './RunnerUpdateBadge.tsx';
import { SafetyChoice } from './SafetyChoice.tsx';
import { ShiftLimit, ShiftLimitStatus } from './ShiftLimit.tsx';
import { UninstallPanel } from './UninstallPanel.tsx';
import { UNINSTALL_WORDS } from './uninstall-words.ts';
import { WorksFor } from './WorksFor.tsx';
import { ModelOverrideBadge } from './WorkstationModelSwitch.tsx';
/** Which workstation rows the user has expanded, remembered per user in this browser (never required: storage may be blocked). */
export function useOpenRows(userId: string | undefined): [Set<string>, (id: string, open: boolean) => void] {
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

/** The computer's code hosts in one line; they are connected, changed and disconnected on Settings > Code hosting. */
function CodeHostingStatus({ w }: { w: WorkstationDto }) {
  return (
    <div className="mt-4">
      <SetupLivesIn home="code" workstationId={w.id} facts={codeSetupFacts(undefined, w.git?.connections)} />
    </div>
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
  health,
  cli = null,
  checkPhase = 'idle',
}: {
  w: WorkstationDto & { ownerEmail?: string };
  admin?: boolean;
  /** The health report entry of this computer (Settings > Computers): summary rows, checks and the uninstall panel. */
  health?: HealthComputer;
  /** Whether a check of this computer is running (`useCheckPhases`): shown on its checks. */
  checkPhase?: CheckPhase;
  /** The runner's own command prefix on this computer, for the uninstall panel. */
  cli?: string | null;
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
  const offline = health ? isOffline(health, Date.now()) : false;
  // the first install: the panel and the dot say the same (never 'Offline' before the first connection)
  const settingUp = health ? isSettingUp(health) : !w.connected && !w.lastSeenAt;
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
    <li id={`computer-${w.id}`} data-testid={`workstation-${w.name}`}>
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
                title={w.runnerBuiltAt ? `Guildwise app build packaged ${w.runnerBuiltAt}` : undefined}
              >
                {[
                  w.platform,
                  w.hostname,
                  w.runnerVersion &&
                    `Guildwise app ${w.runnerVersion}${w.runnerBuild ? ` (build ${w.runnerBuild})` : ''}`,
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
                title={`Safe mode: the platform team pinned the Guildwise app on this computer to ${w.runnerPin.version}${w.runnerPin.reason ? ` (${w.runnerPin.reason})` : ''}. It does not follow newer releases until the pin is removed.`}
                data-testid="runner-pin"
              >
                Pinned to {w.runnerPin.version}
              </Badge>
            )}
            {(w.platformPauses ?? 0) > 0 && (
              <Badge
                tone="amber"
                title="The platform team paused new work on this computer while a bug is fixed."
                data-testid="platform-paused"
              >
                Paused by platform team
              </Badge>
            )}
            {!expanded && warnings > 0 && (
              <Badge
                tone="amber"
                title="Something on this computer needs attention (private space, sign-in). Show the details."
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
            <ConnectionDot
              connected={w.connected}
              {...(settingUp ? { label: HEALTH_WORDS.settingUpBadge } : {})}
            />
            {!admin && (
              <ButtonLink
                to={`/settings/computers/${w.id}/devops-log`}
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
                to={serviceLink(w.id)}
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
                to={`/settings/computers/${w.id}/approvals`}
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
                to={`/settings/computers/${w.id}/approvals`}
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
            {/* an offline computer's panel below offers "Move its work" */}
            {!w.connected && holdsAgents && !offline && (
              <Button
                size="sm"
                className="max-sm:min-h-11"
                aria-label={`Move all agents from ${w.name}`}
                onClick={() => setMoveAllOpen(true)}
              >
                Move all agents from this computer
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
        {health &&
          (settingUp ? (
            <SettingUpPanel c={health} />
          ) : offline ? (
            <OfflinePanel c={health} />
          ) : (
            <HealthRows c={health} />
          ))}
        {health && <ChecksBlock c={health} phase={checkPhase} />}
        {health && <SafetyButton c={health} offline={offline} />}
        {/* keyed by the prefix: it arrives after the card, and the choices start from it */}
        {health?.canManage && <UninstallPanel key={cli ?? ''} c={health} cli={cli} />}
        {expanded && (
          <div id={bodyId} data-testid="workstation-details">
            <WorkstationSignIns w={w} />
            {unsandboxedRuntimes(w.runtimes).map((r) => (
              <div key={r.id} className="mt-2" data-testid={`sandbox-warning-${r.id}`}>
                <SandboxWarning testId="sandbox-warning">
                  On {w.name}, the {r.id} runtime runs agents without a private space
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
                      : "Change the limit below, or set maxConcurrentShifts in the Guildwise app's config.json"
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
            {!admin && !business && <CodeHostingStatus w={w} />}
            {!admin && <JiraStatusLine w={w} />}
            {!admin && !business && <DevOpsPanel w={w} />}
            {!admin && business && (
              <Disclosure summary="Software connections and DevOps" data-testid="software-fold">
                <div className="flex flex-col gap-4">
                  <CodeHostingStatus w={w} />
                  <DevOpsPanel w={w} />
                </div>
              </Disclosure>
            )}
            {/* without a health entry (it does not work for this organization) the card has no Safety button */}
            {!admin && !health && (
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
        description="This computer stops working for you: the Guildwise app on it loses its access and shuts down."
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
          <li>Its access key stops working: the Guildwise app there stops and says it was unpaired.</li>
          <li>Cards claimed there go back to the queue and its running shifts stop.</li>
          <li>DevOps requests waiting for it fail with that reason.</li>
          <li>
            Its agents wait until you give them a new home. To use this computer again, pair it with a new
            code.
          </li>
          <li data-testid="unpair-uninstall-note">
            {UNINSTALL_WORDS.dialogNote}{' '}
            <Link
              className="underline"
              to={`/settings/computers#computer-${w.id}`}
              onClick={() => setConfirm(false)}
            >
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
