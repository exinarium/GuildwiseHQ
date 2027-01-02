import {
  type HomeSummary,
  homeProviderName,
  isOrgManager,
  memberOutcome,
  type OrgRole,
  pickHomeRuntime,
  type RuntimeInfo,
  zonedDayStart,
} from '@aom/shared';
import { memberState } from '../commands/phase-events.ts';
import { orgCostCtx } from '../costs/index.ts';
import { iso, type Queryable, rows } from '../db/sql.ts';
import { orgAgentVisibleSql } from './agents.ts';
import { finalizedCardSql, memberProjectIds } from './cards-finalized.ts';
import { agentHomes } from './move-targets.ts';

const DAY_MS = 86_400_000;
/** Phase statuses that count as the project's current (open) phase on Home. */
const OPEN_PHASE_STATUSES = [
  'open',
  'reporting',
  'awaiting_approval',
  'running_followups',
  'reporting_results',
];

/** Today's local date (`YYYY-MM-DD`) and ISO weekday (1 = Monday) of `now` in `timeZone`. */
function localDay(now: Date, timeZone: string): { ymd: string; weekday: number } {
  let tz = timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = 'UTC';
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  return { ymd: `${get('year')}-${get('month')}-${get('day')}`, weekday: weekday || 1 };
}

const minusDays = (ymd: string, n: number): string => {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
};

/** Start of today and of this week (Monday 00:00) in the organization's time zone. */
export function homeWindows(now: Date, timeZone: string): { todayStart: Date; weekStart: Date } {
  const { ymd, weekday } = localDay(now, timeZone);
  return {
    todayStart: zonedDayStart(ymd, timeZone),
    weekStart: zonedDayStart(minusDays(ymd, weekday - 1), timeZone),
  };
}

export interface HomeViewer {
  orgId: string;
  userId: string;
  orgRole: OrgRole | null;
  now: Date;
}

/**
 * Home's summary (docs/investigations/GWP-256-2-0-d2-home.md section 5.2): agents working, the AI plan today, the
 * organization's computers, cards done this week, Live now and each member project's progress. Read only; every block is
 * scoped to the viewer's organization and to the projects they are an active member of.
 */
export async function homeSummary(db: Queryable, v: HomeViewer): Promise<HomeSummary> {
  const cost = await orgCostCtx(db, v.orgId);
  const { todayStart, weekStart } = homeWindows(v.now, cost.timezone);
  const projectIds = await memberProjectIds(db, v.userId, v.orgId);
  const manager = isOrgManager({ orgRole: v.orgRole });
  const [agents, computers, cardsDone, live, projects, runs] = await Promise.all([
    agentsBlock(db, v),
    computersBlock(db, v, manager),
    cardsDoneBlock(db, projectIds, weekStart, v.now),
    liveBlock(db, v, projectIds, manager),
    projectsBlock(db, projectIds),
    todayRuns(db, v, todayStart),
  ]);
  return {
    weekStartsAt: weekStart.toISOString(),
    timezone: cost.timezone,
    agents,
    aiPlan: await aiPlanBlock(db, v, runs, computers.ids),
    computers: computers.dto,
    cardsDone,
    live,
    projects,
  };
}

async function agentsBlock(db: Queryable, v: HomeViewer): Promise<HomeSummary['agents']> {
  const list = await rows(
    db,
    `SELECT a.id, a.name,
            (SELECT min(s.started_at) FROM shifts s WHERE s.agent_id = a.id AND s.status <> 'ended') AS working_since
       FROM agents a
      WHERE ${orgAgentVisibleSql('a', '$2', '$1::uuid')} AND a.status = 'active'
      ORDER BY a.hired_at, a.id`,
    [v.orgId, v.userId],
  );
  const working = list
    .filter((a) => a.working_since)
    .sort((a, b) => new Date(a.working_since).getTime() - new Date(b.working_since).getTime());
  return {
    working: working.length,
    total: list.length,
    workingNames: working.slice(0, 3).map((a) => a.name as string),
  };
}

async function computersBlock(
  db: Queryable,
  v: HomeViewer,
  manager: boolean,
): Promise<{ dto: HomeSummary['computers']; ids: string[] }> {
  const homes = (await agentHomes(db, v.orgId, v.userId, { own: !manager })).filter(
    (w) => w.status === 'active',
  );
  const byName = [...homes].sort((a, b) => a.name.localeCompare(b.name));
  // Linked but never connected yet (a first install between linking and the first start): not offline.
  const neverConnected = new Set(
    homes.length === 0
      ? []
      : (
          await rows(
            db,
            `SELECT id FROM workstations WHERE id = ANY($1::uuid[]) AND last_seen_at IS NULL AND NOT connected`,
            [homes.map((w) => w.id)],
          )
        ).map((r) => r.id as string),
  );
  const settingUp = byName.filter((w) => !w.connected && neverConnected.has(w.id));
  return {
    dto: {
      total: homes.length,
      online: homes.filter((w) => w.connected).length,
      onlyName: homes.length === 1 ? (homes[0]?.name ?? null) : null,
      offlineNames: byName
        .filter((w) => !w.connected && !neverConnected.has(w.id))
        .slice(0, 3)
        .map((w) => w.name),
      settingUp: settingUp.length,
      settingUpNames: settingUp.slice(0, 3).map((w) => w.name),
    },
    ids: homes.map((w) => w.id),
  };
}

async function cardsDoneBlock(
  db: Queryable,
  projectIds: string[],
  weekStart: Date,
  now: Date,
): Promise<HomeSummary['cardsDone']> {
  const lastWeekStart = new Date(weekStart.getTime() - 7 * DAY_MS);
  const [r] = await rows(
    db,
    `SELECT count(*) FILTER (WHERE finalized_at >= $2 AND finalized_at < $3)::int AS this_week,
            count(*) FILTER (WHERE finalized_at >= $4 AND finalized_at < $2)::int AS last_week,
            count(*)::int AS ever,
            (SELECT o.stage FROM cards o WHERE o.project_id = ANY($1::uuid[])
                AND o.status NOT IN ('done','cancelled') AND o.card_type <> 'regression'
              ORDER BY o.created_at, o.id LIMIT 1) AS first_open_stage
       FROM cards WHERE project_id = ANY($1::uuid[]) AND ${finalizedCardSql()}`,
    [projectIds, weekStart, now, lastWeekStart],
  );
  return {
    thisWeek: r?.this_week ?? 0,
    lastWeek: r?.last_week ?? 0,
    firstOpenStage: r && r.ever === 0 ? (r.first_open_stage ?? null) : null,
  };
}

async function liveBlock(
  db: Queryable,
  v: HomeViewer,
  projectIds: string[],
  manager: boolean,
): Promise<HomeSummary['live']> {
  const list = await rows(
    db,
    `SELECT s.id, s.agent_id, s.kind, s.stage, s.started_at, a.name AS agent_name, a.avatar_seed, a.avatar_style,
            c.id AS card_id, c.ref AS card_ref, c.title AS card_title, c.stage AS card_stage, p.key AS project_key,
            (c.project_id = ANY($3::uuid[])) AS member
       FROM shifts s
       JOIN agents a ON a.id = s.agent_id
       LEFT JOIN cards c ON c.id = s.card_id
       LEFT JOIN projects p ON p.id = c.project_id
      WHERE s.status <> 'ended' AND ${orgAgentVisibleSql('a', '$2', '$1::uuid')}
        AND (s.card_id IS NOT NULL OR $4::boolean)
      ORDER BY s.started_at DESC, s.id
      LIMIT 10`,
    [v.orgId, v.userId, projectIds, manager],
  );
  return list.map((s) => {
    const card =
      s.card_id && s.member === true
        ? { id: s.card_id, ref: s.card_ref, title: s.card_title, projectKey: s.project_key }
        : null;
    return {
      shiftId: s.id,
      agentId: s.agent_id,
      agentName: s.agent_name,
      avatarSeed: s.avatar_seed ?? s.agent_id,
      avatarStyle: s.avatar_style ?? 'notionists',
      kind: s.kind,
      card,
      stage: card ? (s.stage ?? s.card_stage ?? null) : null,
      startedAt: iso(s.started_at) as string,
    };
  });
}

async function projectsBlock(db: Queryable, projectIds: string[]): Promise<HomeSummary['projects']> {
  if (projectIds.length === 0) return [];
  const [phases, totals] = await Promise.all([
    rows(
      db,
      `SELECT DISTINCT ON (project_id) id, project_id, number, name FROM phases
        WHERE project_id = ANY($1::uuid[]) AND status = ANY($2::text[])
        ORDER BY project_id, number`,
      [projectIds, OPEN_PHASE_STATUSES],
    ),
    rows(
      db,
      `SELECT project_id, count(*) FILTER (WHERE status = 'done')::int AS done, count(*)::int AS total
         FROM cards WHERE project_id = ANY($1::uuid[]) AND status <> 'cancelled' AND card_type <> 'regression'
        GROUP BY project_id`,
      [projectIds],
    ),
  ]);
  const members = phases.length
    ? await rows(
        db,
        `SELECT phase_id, id, status, phase_assignment, finalize_result, finalize_action, merged_into_working_at
           FROM cards WHERE phase_id = ANY($1::uuid[]) AND phase_assignment = 'confirmed'`,
        [phases.map((p) => p.id)],
      )
    : [];
  return projectIds.map((projectId) => {
    const phase = phases.find((p) => p.project_id === projectId);
    const t = totals.find((x) => x.project_id === projectId);
    const done = t?.done ?? 0;
    if (!phase)
      return { projectId, phase: null, cardsDone: done, cardsTotal: t?.total ?? 0, noneDone: done === 0 };
    const mine = members.filter((m) => m.phase_id === phase.id);
    const resolved = mine.filter((m) => {
      const o = memberOutcome(memberState(m));
      return o !== null && o !== 'waiting_merge';
    }).length;
    return {
      projectId,
      phase: { number: phase.number, name: phase.name },
      cardsDone: resolved,
      cardsTotal: mine.length,
      noneDone: done === 0,
    };
  });
}

/** The runtimes of today's runs: runs that ended today plus shifts running now, of the organization's agents. */
async function todayRuns(db: Queryable, v: HomeViewer, todayStart: Date): Promise<string[]> {
  const list = await rows<{ runtime: string }>(
    db,
    `SELECT s.runtime FROM shift_costs sc JOIN shifts s ON s.id = sc.shift_id
      WHERE sc.org_id = $1 AND sc.ended_at >= $2
     UNION ALL
     SELECT s.runtime FROM shifts s JOIN agents a ON a.id = s.agent_id
      WHERE s.status <> 'ended' AND a.org_id = $1`,
    [v.orgId, todayStart],
  );
  return list.map((r) => r.runtime);
}

async function aiPlanBlock(
  db: Queryable,
  v: HomeViewer,
  runs: string[],
  computerIds: string[],
): Promise<HomeSummary['aiPlan']> {
  let runtime = pickHomeRuntime(runs);
  if (!runtime) {
    const agents = await rows<{ runtime: string }>(
      db,
      `SELECT runtime FROM agents WHERE org_id = $1 AND status = 'active'`,
      [v.orgId],
    );
    runtime = pickHomeRuntime(agents.map((a) => a.runtime));
  }
  let resetsAt: string | null = null;
  if (runtime && computerIds.length) {
    const ws = await rows<{ runtimes: RuntimeInfo[] | null }>(
      db,
      'SELECT runtimes FROM workstations WHERE id = ANY($1::uuid[])',
      [computerIds],
    );
    resetsAt = earliestReset(
      ws.flatMap((w) => (w.runtimes ?? []).filter((r) => r.id === runtime)),
      v.now,
    );
  }
  return {
    usedToday: runs.length > 0,
    share: null,
    provider: runtime ? homeProviderName(runtime) : null,
    resetsAt,
  };
}

/** The earliest future `limitedUntil` among runtimes (or their accounts) reported at their usage limit. */
export function earliestReset(runtimes: RuntimeInfo[], now: Date): string | null {
  const times = runtimes.flatMap((r) => [
    ...(r.usage === 'limited' && r.limitedUntil ? [r.limitedUntil] : []),
    ...(r.accounts ?? []).flatMap((a) => (a.usage === 'limited' && a.limitedUntil ? [a.limitedUntil] : [])),
  ]);
  const future = times
    .map((t) => new Date(t))
    .filter((t) => t.getTime() > now.getTime())
    .sort((a, b) => a.getTime() - b.getTime());
  return future[0]?.toISOString() ?? null;
}
