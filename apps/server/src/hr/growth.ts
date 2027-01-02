import {
  crewCapacity,
  DEFAULT_CEO_POLICY,
  GROW_HOLD_CARDS,
  GROW_HOLD_MINUTES,
  GROW_WAIT_MINUTES,
  HR_WINDOW_DAYS,
  whoTakes,
} from '@aom/shared';
import { loadCeo } from '../ceo/state.ts';
import type { Ctx } from '../context.ts';
import { type Row, rows } from '../db/sql.ts';
import { aiCapacityForOrg } from '../queries/ai-capacity.ts';
import { takesSlotSql } from '../runner-gateway/shift-limit.ts';
import type { OrgRecommendation } from './recommendations.ts';
import type { AgentTrack } from './track-record.ts';

const REVIEW_ROLES = new Set(['reviewer', 'pre_reviewer']);
const minutes = (ms: number): number => Math.floor(ms / 60_000);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * Growth (`add_to_role`): one extra person for a role of a project when the numbers the system already has show the need,
 * with those numbers as the evidence. Per project and role that takes a queued card:
 * - A: everybody of the role who may work the project is busy, there is room on their computer and the AI plan, and the
 *   oldest card has waited `GROW_WAIT_MINUTES` or more;
 * - B (reviewer, pre-reviewer): the only person of the role is busy and `GROW_HOLD_CARDS` or more cards have waited
 *   `GROW_HOLD_MINUTES` or more for them, with room.
 * Never for a role nobody has (that is a staffing gap), at the per-role limit, or for a tester while the tester bottleneck
 * alert is open. It never proposes removing anyone.
 */
export async function growthRecommendations(
  ctx: Ctx,
  orgId: string,
  now: Date,
  agentRows: readonly Row[],
  track: ReadonlyMap<string, AgentTrack>,
): Promise<OrgRecommendation[]> {
  const waiting = await rows(
    ctx.pool,
    `SELECT c.project_id, p.key AS project_key, c.stage, st.claim_role, st.fallback_role, c.queued_at
       FROM cards c
       JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
       JOIN projects p ON p.id = c.project_id
      WHERE c.org_id=$1 AND c.status='queued' AND c.claim_id IS NULL AND st.kind='agent' AND c.queued_at IS NOT NULL
        AND p.status='active' AND p.paused_at IS NULL AND (c.retry_after IS NULL OR c.retry_after <= $2)
      ORDER BY c.queued_at`,
    [orgId, now],
  );
  if (waiting.length === 0) return [];

  const ceo = await loadCeo(ctx.pool, orgId);
  const perRole = (ceo?.effectivePolicy ?? DEFAULT_CEO_POLICY).limits.maxAgentsPerRolePerProject;
  const claims = new Map(
    (
      await rows(
        ctx.pool,
        `SELECT claimed_by_agent_id AS id, count(*)::int AS n FROM cards
          WHERE org_id=$1 AND claim_id IS NOT NULL AND claimed_by_agent_id IS NOT NULL GROUP BY claimed_by_agent_id`,
        [orgId],
      )
    ).map((r) => [r.id as string, Number(r.n)]),
  );
  const bottleneck = new Set(
    (
      await rows(
        ctx.pool,
        `SELECT project_id FROM desk_items WHERE org_id=$1 AND subkind='tester_bottleneck' AND status='open'`,
        [orgId],
      )
    ).map((r) => r.project_id as string),
  );
  const mayWork = (a: Row, projectId: string): boolean =>
    a.allowed_project_ids === null || (a.allowed_project_ids as string[]).includes(projectId);
  const busy = (a: Row): boolean => (claims.get(a.id) ?? 0) >= Number(a.capacity ?? 1);

  // Room: the AI plan (seats known and some free, or not known) and the computers (shift limit in force).
  const running = await rows(
    ctx.pool,
    `SELECT s.workstation_id, count(*)::int AS n FROM shifts s JOIN agents a ON a.id = s.agent_id
      WHERE a.org_id=$1 AND s.status <> 'ended' AND ${takesSlotSql('s')} GROUP BY s.workstation_id`,
    [orgId],
  );
  const runningOn = new Map(running.map((r) => [r.workstation_id as string, Number(r.n)]));
  const runningAll = [...runningOn.values()].reduce((s, n) => s + n, 0);
  const seats = (await aiCapacityForOrg(ctx, orgId, orgId)).org;
  // Seats not known (or no plan reported, as with a local model): only the computers' limit says whether there is room.
  const aiRoom = seats.state === 'known' ? runningAll < seats.seats : true;
  const aiLine =
    seats.state === 'known' ? `${runningAll} of ${seats.seats} busy` : 'not known how many can work at once';
  const wsNames = new Map(
    (
      await rows(ctx.pool, 'SELECT id, name FROM workstations WHERE id = ANY($1::uuid[])', [
        [...new Set(agentRows.map((a) => a.workstation_id).filter(Boolean))],
      ])
    ).map((r) => [r.id as string, r.name as string]),
  );
  const computerRoom = (wsId: string): { room: boolean; line: string } => {
    const conn = ctx.services.runners.isOnline(wsId) ? ctx.services.runners.get(wsId) : undefined;
    const max = conn?.maxShifts;
    const n = runningOn.get(wsId) ?? 0;
    if (max === undefined || max === null || max >= 100_000) return { room: true, line: `${n} running` };
    return { room: n < max, line: `${n} of ${max} running` };
  };

  const groups = new Map<string, Row[]>();
  for (const c of waiting) {
    const hired = new Set(agentRows.filter((a) => mayWork(a, c.project_id)).map((a) => a.role_key as string));
    const taker = whoTakes(
      { claimRole: c.claim_role, fallbackRole: c.fallback_role ?? undefined },
      hired,
      false,
    );
    if (!taker) continue; // nobody can take it: a staffing gap, not growth
    const k = `${c.project_id}|${taker.role}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }

  const recs: OrgRecommendation[] = [];
  for (const [k, cards] of groups) {
    const [projectId, role] = k.split('|') as [string, string];
    const first = cards[0] as Row;
    const people = agentRows.filter((a) => a.role_key === role && mayWork(a, projectId));
    if (people.length === 0 || people.length >= perRole) continue;
    if (role === 'tester' && bottleneck.has(projectId)) continue;
    if (!people.every(busy)) continue;
    const comp = [...new Set(people.map((a) => a.workstation_id as string).filter(Boolean))].map((id) => ({
      id,
      ...computerRoom(id),
    }));
    if (!aiRoom || !comp.some((c) => c.room)) continue;
    const oldest = minutes(now.getTime() - new Date(first.queued_at).getTime());
    const held = cards.filter(
      (c) => now.getTime() - new Date(c.queued_at).getTime() >= GROW_HOLD_MINUTES * 60_000,
    );
    const triggerA = oldest >= GROW_WAIT_MINUTES;
    const triggerB = REVIEW_ROLES.has(role) && people.length === 1 && held.length >= GROW_HOLD_CARDS;
    if (!triggerA && !triggerB) continue;

    const team = agentRows.filter((a) => mayWork(a, projectId)).length + 1;
    const runnerSlots = comp
      .map((c) => {
        const conn = ctx.services.runners.isOnline(c.id) ? ctx.services.runners.get(c.id) : undefined;
        const m = conn?.maxShifts;
        return m === undefined || m === null || m >= 100_000 ? null : m;
      })
      .filter((x): x is number => x !== null);
    const cap = crewCapacity(
      team,
      seats.state === 'known'
        ? { state: 'known', seats: seats.seats, label: seats.label }
        : { state: 'unknown' },
      runnerSlots.length ? runnerSlots.reduce((s, n) => s + n, 0) : null,
    );
    const stages = [...new Set(cards.map((c) => c.stage as string))].join(', ');
    const waitLine = `${plural(cards.length, 'card')}, the oldest ${plural(oldest, 'minute')}`;
    const busyLines = people.map((a) => {
      const t = track.get(a.id)?.raw;
      const share = t && t.availableMs > 0 ? Math.round(Math.min(1, t.shiftMs / t.availableMs) * 100) : 0;
      return { label: `Busy share ${a.name}`, value: `${share}% over ${HR_WINDOW_DAYS} days` };
    });
    const turns =
      cap.state === 'turns' && cap.atOnce !== null
        ? ` With one more the team has ${team} people and ${cap.atOnce} can work at the same time, so they take turns.`
        : '';
    const why = triggerB
      ? `${people[0]?.name} is the only ${role} and holds up ${plural(held.length, 'card')} waiting ${GROW_HOLD_MINUTES} minutes or more.`
      : `Every ${role} is busy and ${waitLine} waited at ${stages}.`;
    recs.push({
      id: `add_to_role:${projectId}:${role}`,
      kind: 'add_to_role',
      agentId: null,
      agentName: null,
      roleKey: role,
      title: `${first.project_key}: add a ${role}`,
      summary: `${why} The computer and the AI plan have room, so one more ${role} would start at once.${turns}`,
      evidence: {
        metrics: [
          { label: `Waiting at ${stages}`, value: waitLine },
          ...busyLines,
          ...comp.map((c) => ({ label: `Computer ${wsNames.get(c.id) ?? c.id}`, value: c.line })),
          { label: 'AI plan', value: aiLine },
        ],
        items: [],
      },
      action: { type: 'none' },
      ownerOnly: false,
    });
  }
  return recs;
}
