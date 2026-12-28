import {
  effectiveFeatures,
  type InstallerOs,
  InstallerOsSchema,
  involvementOf,
  isDevOnlyRoleKey,
  isOrgManager,
  type OrgRole,
  SETUP_TEAM_ROLES,
  type SetupChecklist,
  type SetupStep,
} from '@aom/shared';
import { loadCeo } from '../ceo/state.ts';
import { INSTALLER_PROGRESS_WINDOW_MS, installerSessionState } from '../commands/installer.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { desktopRelease } from '../installer/desktop-release.ts';
import { effectiveViewOf } from '../orgs/mode.ts';
import { buildSetupHub, type HubComputer, type SetupHubFacts } from './setup-hub.ts';

export interface SetupFacts {
  business: boolean;
  manager: boolean;
  intakeOn: boolean;
  project: { id: string } | null;
  /** Whether a project has a repository (the Software view's second step). */
  withRepo: boolean;
  workstation: boolean;
  /** SETUP_TEAM_ROLES not hired; dev-only roles are left out in business orgs. */
  missing: string[];
  talked: boolean;
  /** The Business view's steps. */
  knowledge: boolean;
  rules: boolean;
  connections: boolean;
}

const ROLE_NAME: Record<string, string> = {
  ba: 'business analyst',
  builder: 'builder',
  reviewer: 'reviewer',
  tester: 'tester',
};

/**
 * The state of the organization's "Get started" checklist, computed from what exists now (so it also ticks by itself
 * when the work was done elsewhere, and un-ticks if something is removed). Every member sees the progress; a step the
 * viewer's role may not do comes without a link ("ask an Owner or Admin"). Guests have no checklist.
 */
export async function getSetupChecklist(
  ctx: Ctx,
  userId: string,
  orgId: string,
  role: OrgRole | null,
): Promise<SetupChecklist> {
  const prefs = await one<{ d: boolean; s: boolean }>(
    ctx.pool,
    'SELECT setup_checklist_dismissed AS d, setup_start_seen_at IS NOT NULL AS s FROM users WHERE id=$1',
    [userId],
  );
  const dismissed = prefs?.d === true;
  const startSeen = prefs?.s === true;
  if (role === null) return { steps: [], doneCount: 0, complete: false, dismissed, hub: null };
  const manager = isOrgManager({ orgRole: role });
  const org = await one<{ plan: string; features: unknown }>(
    ctx.pool,
    'SELECT plan, features FROM organizations WHERE id=$1',
    [orgId],
  );
  // The intake page is part of the integrations feature; when it is off, everyone chats from the desk.
  const intakeOn = org ? effectiveFeatures(org.plan, org.features as never).integrations : true;

  // The member's view picks which list of steps they see; the facts are computed for every organization.
  const business = (await effectiveViewOf(ctx.pool, orgId, userId)) === 'business';

  const project = await one<{ id: string }>(
    ctx.pool,
    `SELECT id FROM projects WHERE org_id=$1 AND kind <> 'interest' AND status = 'active' ORDER BY created_at LIMIT 1`,
    [orgId],
  );
  const withRepo = await one<{ id: string }>(
    ctx.pool,
    `SELECT p.id FROM projects p WHERE p.org_id=$1 AND p.kind <> 'interest' AND p.status = 'active'
        AND EXISTS (SELECT 1 FROM project_repos r WHERE r.project_id = p.id AND r.removed_at IS NULL) ORDER BY p.created_at LIMIT 1`,
    [orgId],
  );
  const ws = await one(
    ctx.pool,
    `SELECT 1 FROM workstations w JOIN org_members om ON om.user_id = w.user_id AND om.org_id = $1 AND om.status = 'active'
      WHERE w.status = 'active' LIMIT 1`,
    [orgId],
  );
  const hired = await one<{ roles: string[] }>(
    ctx.pool,
    `SELECT COALESCE(array_agg(DISTINCT role_key), ARRAY[]::text[]) AS roles FROM agents
      WHERE org_id=$1 AND status = 'active' AND NOT is_devops`,
    [orgId],
  );
  const have = new Set(hired?.roles ?? []);
  // The Business view's checklist leaves out the builder, reviewer and tester (they stay hireable).
  const missing = SETUP_TEAM_ROLES.filter((r) => !have.has(r) && !(business && isDevOnlyRoleKey(r)));
  const talked = await one(
    ctx.pool,
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM intakes WHERE org_id=$1)
         OR EXISTS (SELECT 1 FROM threads t JOIN agents a ON a.id = t.agent_id AND a.role_key = 'ba'
                     WHERE t.org_id=$1 AND t.kind = 'chat'
                       AND EXISTS (SELECT 1 FROM thread_messages m WHERE m.thread_id = t.id AND m.author_kind = 'user'))`,
    [orgId],
  );

  let knowledge = false;
  let rules = false;
  let connections = false;
  // A note on the runner, or a document the user wrote or uploaded (not one an agent drafted from a chat).
  knowledge = !!(await one(
    ctx.pool,
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM documents d WHERE d.org_id = $1 AND d.status <> 'archived'
                               AND (d.kind = 'file' OR cardinality(d.source_thread_ids) = 0))
         OR EXISTS (SELECT 1 FROM workstation_vaults wv
                      JOIN vaults v ON v.id = wv.vault_id AND v.org_id = $1 AND v.kind IN ('org','project')
                      JOIN workstations w ON w.id = wv.workstation_id AND w.status = 'active'
                     WHERE wv.note_count > 0)`,
    [orgId],
  ));
  rules = !!(await one(
    ctx.pool,
    `SELECT 1 FROM ledger_entries WHERE org_id = $1 AND scope = 'standing_order'
          AND superseded_by IS NULL AND retired_at IS NULL LIMIT 1`,
    [orgId],
  ));
  // An MCP grant, a digest webhook/e-mail automation, or an automation that delivers its output.
  connections = !!(await one(
    ctx.pool,
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM projects p WHERE p.org_id = $1 AND p.status = 'active'
                               AND cardinality(p.mcp_servers) > 0)
         OR EXISTS (SELECT 1 FROM schedules s WHERE s.org_id = $1 AND s.enabled
                      AND ((s.action->>'kind' = 'integration' AND s.action->>'integration' IN ('webhook','email'))
                           OR jsonb_array_length(COALESCE(s.action->'deliverOutput'->'destinations', '[]'::jsonb)) > 0))`,
    [orgId],
  ));

  const hub = buildSetupHub(await hubFacts(ctx, userId, orgId, role === 'owner'), {
    userId,
    manager,
    business,
    startSeen,
  });

  const checklist = summarize(
    buildSetupSteps({
      business,
      manager,
      intakeOn,
      project: project ?? null,
      withRepo: !!withRepo,
      workstation: !!ws,
      missing: [...missing],
      talked: !!talked,
      knowledge,
      rules,
      connections,
    }),
    dismissed,
  );
  return { ...checklist, hub };
}

/** The facts the setup hub reads. Raw rows stay here; `buildSetupHub` copies out labels only. */
async function hubFacts(ctx: Ctx, userId: string, orgId: string, owner: boolean): Promise<SetupHubFacts> {
  const computers: HubComputer[] = (
    await rows(
      ctx.pool,
      `SELECT w.id, w.name, w.user_id, w.connected, w.runtimes, w.git_connections FROM workstations w
         JOIN org_members om ON om.user_id = w.user_id AND om.org_id = $1 AND om.status = 'active'
        WHERE w.status = 'active'
        ORDER BY (w.user_id = $2) DESC, w.connected DESC, w.last_seen_at DESC NULLS LAST, w.id
        LIMIT 20`,
      [orgId, userId],
    )
  ).map((r) => ({
    id: r.id,
    name: String(r.name ?? ''),
    userId: r.user_id,
    connected: r.connected === true,
    runtimes: Array.isArray(r.runtimes) ? r.runtimes : [],
    gitConnections: Array.isArray(r.git_connections) ? r.git_connections : [],
  }));

  let checksPassed: number | null = null;
  if (computers[0]) {
    const s = await one<{ steps: Row[] }>(
      ctx.pool,
      `SELECT i.steps FROM installer_sessions i JOIN pairing_codes c ON c.id = i.pairing_code_id
        WHERE c.workstation_id = $1 AND i.finished_at IS NOT NULL ORDER BY i.finished_at DESC LIMIT 1`,
      [computers[0].id],
    );
    if (s) checksPassed = doctorOk(s.steps);
  }

  const now = ctx.clock.now();
  let installer: SetupHubFacts['installer'] = null;
  const i = await one(
    ctx.pool,
    `SELECT i.*, c.used_at, w.name AS workstation_name FROM installer_sessions i
       LEFT JOIN pairing_codes c ON c.id = i.pairing_code_id
       LEFT JOIN workstations w ON w.id = c.workstation_id
      WHERE i.user_id = $1 AND i.created_at > $2 ORDER BY i.created_at DESC LIMIT 1`,
    [userId, new Date(now.getTime() - INSTALLER_PROGRESS_WINDOW_MS)],
  );
  if (i) {
    const steps = Array.isArray(i.steps) ? (i.steps as Row[]) : [];
    const doctorLines = steps.filter((x) => String(x.step ?? '').startsWith('doctor:')).length;
    const lastFail = [...steps].reverse().find((x) => x.status === 'fail');
    installer = {
      state: installerSessionState(i, doctorLines, now),
      failed: !!i.result && i.result !== 'success',
      detail: lastFail ? String(lastFail.detail ?? '') || null : null,
      computerName: i.workstation_name ?? null,
    };
  }

  const project = await one<{ name: string; key: string }>(
    ctx.pool,
    `SELECT name, key FROM projects WHERE org_id=$1 AND kind <> 'interest' AND status = 'active' ORDER BY created_at LIMIT 1`,
    [orgId],
  );
  const agents = await one<{ n: number }>(
    ctx.pool,
    `SELECT count(*)::int AS n FROM agents WHERE org_id=$1 AND status = 'active' AND NOT is_devops`,
    [orgId],
  );
  // The normalized remote (host/path, no scheme or user), so no credential can ride along.
  const repo = await one<{ n: string }>(
    ctx.pool,
    `SELECT r.remote_url_normalized AS n FROM project_repos r JOIN projects p ON p.id = r.project_id
      WHERE p.org_id=$1 AND p.kind <> 'interest' AND p.status = 'active' AND r.removed_at IS NULL
        AND r.local_workstation_id IS NULL
      ORDER BY p.created_at LIMIT 1`,
    [orgId],
  );
  // Code kept on a computer is not a host repository: it marks the code step done "on {computer}".
  const local = await one<{ name: string }>(
    ctx.pool,
    `SELECT w.name FROM project_repos r JOIN projects p ON p.id = r.project_id JOIN workstations w ON w.id = r.local_workstation_id
      WHERE p.org_id=$1 AND p.kind <> 'interest' AND p.status = 'active' AND r.removed_at IS NULL
      ORDER BY p.created_at LIMIT 1`,
    [orgId],
  );
  const pushEnabled = ctx.config.push.enabled === true;
  const devices = pushEnabled
    ? (
        await rows<{ label: string }>(
          ctx.pool,
          `SELECT label FROM push_subscriptions WHERE user_id=$1 ORDER BY created_at LIMIT 3`,
          [userId],
        )
      ).map((r) => r.label)
    : [];
  let involvement: SetupHubFacts['involvement'];
  if (owner) {
    const policy = (await loadCeo(ctx.pool, orgId))?.policy;
    if (policy) {
      const raw = policy.involvement;
      involvement = { level: involvementOf(policy).level, chosen: raw?.chosen !== false };
    }
  }
  return {
    computers,
    checksPassed,
    installer,
    project: project ?? null,
    agentsHired: agents?.n ?? 0,
    repository: repo ? splitRemote(repo.n) : null,
    localCodeOn: local?.name ?? null,
    devices,
    pushEnabled,
    ...(involvement ? { involvement } : {}),
    desktopSystems: await desktopSystemsOnOffer(ctx.config),
  };
}

/** The systems a desktop app file is offered for, as `GET /api/desktop/release/:os` answers; a broken release folder offers none. */
export async function desktopSystemsOnOffer(
  config: Parameters<typeof desktopRelease>[0],
): Promise<InstallerOs[]> {
  try {
    const offered = await Promise.all(
      InstallerOsSchema.options.map(async (os) => ((await desktopRelease(config, os)) ? os : null)),
    );
    return offered.filter((os): os is InstallerOs => os !== null);
  } catch {
    return [];
  }
}

/** Doctor lines an install reported as ok. */
export function doctorOk(steps: Row[] | null | undefined): number {
  return (steps ?? []).filter((x) => String(x.step ?? '').startsWith('doctor:') && x.status === 'ok').length;
}

/** `github.com/acme/web` into its host and `acme/web`; a user part, if any, is dropped. */
export function splitRemote(normalized: string): { host: string; fullName: string } {
  const n = normalized.replace(/^[^@/]*@/, '');
  const slash = n.indexOf('/');
  return slash < 0 ? { host: n, fullName: n } : { host: n.slice(0, slash), fullName: n.slice(slash + 1) };
}

/** The steps for the facts. Pure: dev orgs get the five original steps, business orgs the seven business ones. */
export function buildSetupSteps(f: SetupFacts): SetupStep[] {
  const { manager, project, missing } = f;
  const teamDone = missing.length === 0;
  const ba: SetupStep = {
    id: 'ba',
    title: 'Talk to the business analyst',
    hint: 'Describe something you need, in a chat or an intake; the analyst turns it into cards.',
    done: f.talked,
    actionable: true,
    // Intake is for Owners and Admins (when the feature is on); everyone else reaches the analyst from Chat (top bar, or on the desk).
    link: f.talked ? null : manager && f.intakeOn ? '/intake' : '/desk',
  };
  const teamLink = teamDone ? null : `/agents?hire=${missing[0]}`;
  const missingNames = missing.map((r) => ROLE_NAME[r] ?? r);
  if (!f.business) {
    return [
      {
        id: 'project',
        title: 'Create your first project',
        hint: 'A project holds a board of cards, its repositories and its team.',
        done: !!project,
        actionable: manager,
        link: manager && !project ? '/new' : null,
      },
      {
        id: 'repository',
        title: 'Add its repository',
        hint: 'Tell Guildwise HQ where the code lives: GitHub, GitLab, Bitbucket, Azure DevOps or any git server.',
        done: f.withRepo,
        actionable: manager,
        link: manager && !f.withRepo ? (project ? `/projects/${project.id}/settings#repos` : '/new') : null,
      },
      {
        id: 'workstation',
        title: 'Add a workstation',
        hint: 'The machine that runs your agents: your own computer, a VPS or a GitHub Codespace. A DevOps engineer for it is hired automatically.',
        done: f.workstation,
        actionable: true,
        link: f.workstation ? null : '/settings/computers?add=1',
      },
      {
        id: 'team',
        title: 'Hire your team',
        hint: 'A business analyst, a builder, a reviewer and a tester.',
        done: teamDone,
        actionable: true,
        link: teamLink,
        missing: missingNames,
      },
      ba,
    ];
  }
  return [
    {
      id: 'project',
      title: 'Create your first project',
      hint: 'A project holds a board of cards and the team that works on it.',
      done: !!project,
      actionable: manager,
      link: manager && !project ? '/new' : null,
    },
    {
      id: 'workstation',
      title: 'Add a workstation',
      hint: 'The computer that runs your agents: your own machine or a server you rent.',
      done: f.workstation,
      actionable: true,
      link: f.workstation ? null : '/settings/computers?add=1',
    },
    {
      id: 'team',
      title: 'Hire your team',
      hint: 'A business analyst: they turn what you describe into cards for the team.',
      done: teamDone,
      actionable: true,
      link: teamLink,
      missing: missingNames,
    },
    {
      id: 'knowledge',
      title: 'Add something to Knowledge',
      hint: 'Upload a document or write a note your agents should know about your business.',
      done: f.knowledge,
      actionable: manager,
      link: manager && !f.knowledge ? '/documents' : null,
    },
    {
      id: 'rules',
      title: 'Set your first rule',
      hint: 'Add a standing order in Rules & decisions: something your agents must always or never do.',
      done: f.rules,
      actionable: manager,
      link: manager && !f.rules ? '/ledger' : null,
    },
    ba,
    {
      id: 'connections',
      title: 'Connect a tool or a destination',
      hint: 'Recommended: let your agents use one of your tools, or send their results to an e-mail address, a chat or a sheet.',
      done: f.connections,
      actionable: manager,
      link: manager && !f.connections ? '/automations' : null,
      optional: true,
    },
  ];
}

/** `doneCount` and `complete` count only the required (not optional) steps. */
export function summarize(steps: SetupStep[], dismissed = false): Omit<SetupChecklist, 'hub'> {
  const required = steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  return { steps, doneCount, complete: doneCount === required.length, dismissed };
}
