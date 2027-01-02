import type { HealthComputer } from '@aom/shared';
import { Server } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { useMe } from '../../api/queries/auth.ts';
import { useDevOpsRequestWorkstation } from '../../api/queries/devops.ts';
import { useOrgHealth } from '../../api/queries/health.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import {
  ChecksBlock,
  dayOf,
  HealthRows,
  OfflinePanel,
  osOf,
  SafetyButton,
  SettingUpPanel,
} from '../../components/health/ComputerHealth.tsx';
import { type CheckPhase, useCheckPhases } from '../../components/health/checkRun.ts';
import { isOffline, isSettingUp } from '../../components/health/lines.ts';
import { HEALTH_WORDS as W } from '../../components/health/words.ts';
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  ErrorBox,
  ListSkeleton,
  PageHeader,
} from '../../components/ui.tsx';
import { AddWorkstationWizard } from '../../components/workstations/AddWorkstationWizard.tsx';
import { CloudWorkstations } from '../../components/workstations/CloudWorkstations.tsx';
import { PairDialog } from '../../components/workstations/PairDialog.tsx';
import { ReinstallRequired } from '../../components/workstations/SignedRunners.tsx';
import { StrandedWorkstations } from '../../components/workstations/StrandedWorkstations.tsx';
import { UninstallPanel } from '../../components/workstations/UninstallPanel.tsx';
import { NotServedNotice } from '../../components/workstations/WorksFor.tsx';
import { useOpenRows, WorkstationCard } from '../../components/workstations/WorkstationCard.tsx';
import { useCanManageOrg } from '../../lib/orgRole.ts';

export { OfflinePanel, RECONNECT_WATCH_MS, reconnectStep } from '../../components/health/ComputerHealth.tsx';

/**
 * Settings > Computers (boards s-03, s-04), the one Computers page: your own computers with every action (details,
 * Retire, Unpair, DevOps log, integrations, approvals) and their health, then the other computers of the organization
 * from the health report, cloud computers and removed computers that still hold agents.
 */
export function SettingsComputers() {
  const q = useWorkstations();
  // a computer is running a check this page waits for: read the report more often (the push normally brings it)
  const [waiting, setWaiting] = useState(false);
  const health = useOrgHealth({ waiting });
  const phases = useCheckPhases(health.data?.computers ?? []);
  const anyChecking = [...phases.values()].includes('checking');
  useEffect(() => setWaiting(anyChecking), [anyChecking]);
  const me = useMe();
  const canManageOrg = useCanManageOrg();
  const [open, setOpen] = useOpenRows(me.data?.user?.id);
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
  // `?open=<id>` (the Desk's "Turn on ..." link for a DevOps switch) opens that computer's card
  const openParam = params.get('open');
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!openParam || openedFor.current === openParam) return;
    openedFor.current = openParam;
    setOpen(openParam, true);
  }, [openParam, setOpen]);
  // `?devopsRequest=<id>` (a run environment, Ada's report) shows a request: open the computer it runs on, whose
  // DevOps panel then expands the request's thread
  const requestParam = params.get('devopsRequest');
  const requestWs = useDevOpsRequestWorkstation(requestParam).data;
  const openedForRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!requestWs || openedForRequest.current === requestWs) return;
    openedForRequest.current = requestWs;
    setOpen(requestWs, true);
  }, [requestWs, setOpen]);
  const { hash } = useLocation();
  const target = hash ? hash.slice(1) : openParam ? `computer-${openParam}` : '';
  const ready = Boolean(q.data || health.data);
  useEffect(() => {
    if (!target || !ready) return;
    document.getElementById(target)?.scrollIntoView?.({ block: 'start' });
  }, [target, ready]);

  const mine = (q.data ?? []).filter((w) => w.status === 'active');
  const healthOf = new Map((health.data?.computers ?? []).map((c) => [c.id, c]));
  const mineIds = new Set(mine.map((w) => w.id));
  // the other members' computers, and an own one the computer list does not hold (it failed, or has not loaded)
  const others = (health.data?.computers ?? []).filter((c) => !mineIds.has(c.id));
  const empty =
    q.isSuccess && mine.length === 0 && (health.isError || (health.isSuccess && others.length === 0));
  const simulation = me.data?.activeOrg?.simulation;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={W.computersTitle}
        sub={W.computersSub}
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
              {W.addComputer}
            </Button>
          </div>
        }
      />
      {simulation && (
        <Callout tone="warning" role="status" data-testid="simulation-workstations-note">
          This is a simulation organization. Its team works on a simulated computer that Guildwise hosts. Your
          own computers do not receive any work from it.
        </Callout>
      )}
      {q.isPending && <ListSkeleton label="Loading computers" rows={2} />}
      {q.isError && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {empty && (
        <div data-testid="computers-empty">
          <EmptyState
            icon={Server}
            title={W.noComputer}
            description={W.noComputerSub}
            data-testid="workstations-empty"
            action={
              <Button variant="primary" data-testid="add-workstation-empty" onClick={() => setAddOpen(true)}>
                {W.connectThis}
              </Button>
            }
            secondaryAction={
              <Button variant="ghost" onClick={() => setPairOpen(true)}>
                Pair with a code
              </Button>
            }
          />
        </div>
      )}
      <ReinstallRequired onReinstall={() => setAddOpen(true)} />
      <CloudWorkstations canManage={canManageOrg} />
      {q.data && !simulation && <NotServedNotice workstations={mine} />}
      {mine.length > 0 && (
        <ul className="flex flex-col gap-3" data-testid="my-computers">
          {mine.map((w) => (
            <WorkstationCard
              key={w.id}
              w={w}
              expanded={open.has(w.id)}
              onExpandedChange={(v) => setOpen(w.id, v)}
              health={healthOf.get(w.id)}
              checkPhase={phases.get(w.id)}
              cli={w.localAuthority?.cli ?? null}
            />
          ))}
        </ul>
      )}
      {health.isError && <ErrorBox error={health.error} onRetry={() => void health.refetch()} />}
      {others.length > 0 && (
        <div className="flex flex-col gap-3" data-testid="other-computers">
          {others.map((c) => (
            <ComputerCard key={c.id} c={c} phase={phases.get(c.id)} />
          ))}
        </div>
      )}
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

/** A computer known only from the health report (another member's): its state, checks and (for Owner/Admin) the uninstall panel. */
function ComputerCard({ c, phase }: { c: HealthComputer; phase?: CheckPhase }) {
  const offline = isOffline(c, Date.now());
  const settingUp = isSettingUp(c);
  return (
    <section
      id={`computer-${c.id}`}
      className="rounded-[10px] border border-line p-4"
      data-testid={`computer-${c.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-medium">{c.name}</h2>
          <p className="text-sm text-subtle">
            {settingUp
              ? `${osOf(c.platform)} · ${W.settingUpBadge.toLowerCase()}`
              : offline
                ? `${osOf(c.platform)} · last seen ${c.lastSeenAt ? dayOf(c.lastSeenAt) : 'never'}`
                : `${osOf(c.platform)} · ${c.agentsWorking > 0 ? `${c.agentsWorking} agents working` : 'idle'}`}
            {c.ownerName ? ` · ${c.ownerName}` : ''}
          </p>
        </div>
        {settingUp ? (
          <Badge tone="neutral">{W.settingUpBadge}</Badge>
        ) : (
          <Badge tone={offline ? 'danger' : c.connected ? 'success' : 'neutral'}>
            {offline || !c.connected ? 'Offline' : 'Online'}
          </Badge>
        )}
      </div>
      {settingUp ? <SettingUpPanel c={c} /> : offline ? <OfflinePanel c={c} /> : <HealthRows c={c} />}
      <ChecksBlock c={c} phase={phase} />
      <SafetyButton c={c} offline={offline} />
      {c.canManage && <UninstallPanel c={c} cli={null} />}
    </section>
  );
}
