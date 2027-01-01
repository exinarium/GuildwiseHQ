import { teamCapacity, withCeoName } from '@aom/shared';
import { Users } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useRoles } from '../api/queries/agents.ts';
import { useMe } from '../api/queries/auth.ts';
import { useAiSeats } from '../api/queries/crews.ts';
import { useDesk } from '../api/queries/desk.ts';
import { useHrBoard } from '../api/queries/hr.ts';
import { useProjects } from '../api/queries/projects.ts';
import { useRunningShifts } from '../api/queries/shifts.ts';
import { useWorkstations } from '../api/queries/workstations.ts';
import { useCeoName } from '../components/ceo/useCeoName.ts';
import { AgentAvatar } from '../components/Face.tsx';
import { AdaSuggestion, type HirePrefill } from '../components/team/AdaSuggestion.tsx';
import { activityOf } from '../components/team/activity.ts';
import { CapacityPanel } from '../components/team/CapacityPanel.tsx';
import { HireSheet } from '../components/team/HireSheet.tsx';
import { RenameCeo } from '../components/team/RenameCeo.tsx';
import { roleLineOf } from '../components/team/roleLines.ts';
import { projectsLine, TeamTile } from '../components/team/TeamTile.tsx';
import {
  EMPTY_ACTION,
  EMPTY_TEXT,
  EMPTY_TITLE,
  HIRE,
  LOADING_TEAM,
  MANAGE,
  TEAM_SUB,
  TEAM_TITLE,
} from '../components/team/words.ts';
import { Button, ButtonLink, EmptyState, ErrorBox, ListSkeleton, PageHeader } from '../components/ui.tsx';

/** The role order of the boards: Ada first, DevOps last. */
const ORDER = ['ceo', 'ba', 'architect', 'builder', 'reviewer', 'tester', 'writer'];
const rank = (a: { roleKey: string; isDevops: boolean }) =>
  a.isDevops ? 1000 : ORDER.indexOf(a.roleKey) >= 0 ? ORDER.indexOf(a.roleKey) : 100;

function useNow(ms: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function Team() {
  // The same queries and live refresh as the Agents page: a shift that starts or ends changes the tile with no reload.
  const board = useHrBoard();
  const ceoName = useCeoName();
  const isOwner = useMe().data?.activeOrg?.role === 'owner';
  const shifts = useRunningShifts();
  const stations = useWorkstations();
  const projects = useProjects();
  const roles = useRoles();
  const desk = useDesk({ status: 'open' });
  const seats = useAiSeats();
  const now = useNow(30_000);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [prefill, setPrefill] = useState<HirePrefill | null>(null);

  const hrAgents = board.data?.agents ?? [];
  const agents = hrAgents.filter((h) => h.agent.status !== 'retired');
  const shiftOf = useMemo(() => {
    const m = new Map<string, NonNullable<typeof shifts.data>[number]>();
    for (const s of shifts.data ?? []) if (s.status !== 'ended') m.set(s.agentId, s);
    return m;
  }, [shifts.data]);
  const ordered = useMemo(
    () =>
      [...agents].sort((a, b) => rank(a.agent) - rank(b.agent) || a.agent.name.localeCompare(b.agent.name)),
    [agents],
  );
  const ada = agents.find((h) => h.agent.roleKey === 'ceo')?.agent;
  const team = agents.filter((h) => h.agent.roleKey !== 'ceo');
  const empty = !!board.data && !agents.some((h) => !h.agent.isDevops && h.agent.roleKey !== 'ceo');
  const keyOf = (id: string) => projects.data?.find((p) => p.id === id)?.key;
  const roleOf = (key: string) => roles.data?.find((r) => r.definition.key === key)?.definition;

  const capacity = teamCapacity({
    seats,
    workstations: stations.data ?? [],
    agents: team.map((h) => ({ workstationId: h.agent.workstationId, runtime: h.agent.runtime })),
    runningShifts: team.filter((h) => shiftOf.has(h.agent.id)).length,
    now,
  });

  const openSheet = (p: HirePrefill | null) => {
    setPrefill(p);
    setSheetOpen(true);
  };
  const projectNames = (projects.data ?? []).map((p) => p.name);
  const testerNames = (projectId: string | null) =>
    agents
      .filter(
        (h) =>
          h.agent.roleKey === 'tester' &&
          !h.agent.pausedAt &&
          (h.agent.allowedProjectIds === null || !projectId || h.agent.allowedProjectIds.includes(projectId)),
      )
      .map((h) => h.agent.name);

  return (
    <div data-testid="team-page">
      <PageHeader
        title={TEAM_TITLE}
        sub={TEAM_SUB}
        actions={
          <>
            {isOwner && ada && <RenameCeo name={ada.name} />}
            <ButtonLink to="/agents">{MANAGE}</ButtonLink>
            <Button variant="primary" onClick={() => openSheet(null)} data-testid="team-hire">
              {HIRE}
            </Button>
          </>
        }
      />
      {board.isPending && <ListSkeleton label={LOADING_TEAM} />}
      {board.isError && <ErrorBox error={board.error} onRetry={() => void board.refetch()} />}
      {board.data && empty && (
        <EmptyState
          icon={Users}
          title={withCeoName(EMPTY_TITLE, ceoName)}
          description={withCeoName(EMPTY_TEXT, ceoName)}
          data-testid="team-empty"
          action={
            <ButtonLink to="/projects" variant="primary">
              {EMPTY_ACTION}
            </ButtonLink>
          }
        />
      )}
      {board.data && !empty && (
        <>
          <div className="mb-4 grid gap-3 md:grid-cols-[1.4fr_1fr]">
            <AdaSuggestion
              face={
                ada ? (
                  <AgentAvatar
                    agentId={ada.id}
                    name={ada.name}
                    size={40}
                    {...(ada.avatarSeed ? { seed: ada.avatarSeed } : {})}
                    {...(ada.avatarStyle ? { style: ada.avatarStyle } : {})}
                  />
                ) : null
              }
              loading={desk.isPending}
              error={desk.isError}
              onRetry={() => void desk.refetch()}
              items={desk.data?.items ?? []}
              projectNames={projectNames}
              testerNames={testerNames}
              onHireTester={openSheet}
            />
            <CapacityPanel capacity={capacity} now={now} />
          </div>
          <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="team-grid">
            {ordered.map((h) => (
              <li key={h.agent.id}>
                <TeamTile
                  agent={h.agent}
                  line={roleLineOf(h.agent, roleOf(h.agent.roleKey))}
                  projects={projectsLine(h.agent.allowedProjectIds, keyOf)}
                  activity={activityOf({
                    agent: h.agent,
                    blockedOn: h.blockedOn,
                    shift: shiftOf.get(h.agent.id),
                    now,
                    ceoName,
                  })}
                />
              </li>
            ))}
          </ul>
        </>
      )}
      <HireSheet open={sheetOpen} onOpenChange={setSheetOpen} prefill={prefill} />
    </div>
  );
}
