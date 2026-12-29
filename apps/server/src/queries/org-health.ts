import {
  type HealthCheckState,
  type HealthComputer,
  type HealthWaiting,
  type OrgHealthResponse,
  PREFLIGHT_CAPABILITY,
  PREFLIGHT_FIRST_DELAY_MS,
  PREFLIGHT_INTERVAL_MS,
  PreflightCheckSchema,
} from '@aom/shared';
import type { Who } from '../auth/org-context.ts';
import { PREFLIGHT_CHECK_TIMEOUT_MS } from '../commands/preflight.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { placesOfComputer } from '../delivery/environments.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';

/** A computer counts as offline for "what waits for it" after this long without a connection (the web's notice). */
export const OFFLINE_WAITING_MS = 5 * 60_000;

const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

/**
 * The state of the last "Check again". With a request id (a runner that echoes it), only the report that answers that
 * id ends it: a re-check after a sign-in or a scheduled report that arrives meanwhile does not. Without one (an older
 * runner), any report received after the request ends it.
 */
export function checkStateOf(
  requestedAt: Date | null,
  checkedAt: Date | null,
  now: Date,
  ids: { requestId?: string | null; answeredId?: string | null } = {},
): HealthCheckState {
  if (!requestedAt) return 'idle';
  const req = new Date(requestedAt).getTime();
  if (ids.requestId) {
    if (ids.answeredId === ids.requestId) return 'idle';
  } else if (checkedAt && new Date(checkedAt).getTime() >= req) return 'idle';
  return now.getTime() - req < PREFLIGHT_CHECK_TIMEOUT_MS ? 'checking' : 'timed_out';
}

/**
 * When the next check report of a computer is due: by the end of an asked check, a minute after it connected when no
 * report came since, else six hours after the last report. It may be in the past (the report is overdue). null when the
 * computer is not connected or its runner cannot report.
 */
export function checksExpectedAt(
  w: { connected: boolean; connectedAt: Date | null; checkedAt: Date | null; requestedAt: Date | null },
  support: 'yes' | 'unsupported' | 'unknown',
  state: HealthCheckState,
): string | null {
  if (!w.connected || support !== 'yes') return null;
  if (state === 'checking' && w.requestedAt)
    return iso(new Date(new Date(w.requestedAt).getTime() + PREFLIGHT_CHECK_TIMEOUT_MS));
  const first = w.connectedAt ? new Date(w.connectedAt).getTime() + PREFLIGHT_FIRST_DELAY_MS : null;
  const checked = w.checkedAt ? new Date(w.checkedAt).getTime() : null;
  if (checked === null || (first !== null && checked < first))
    return first === null ? null : iso(new Date(first));
  return iso(new Date(checked + PREFLIGHT_INTERVAL_MS));
}

/** How the Guildwise app is installed on a computer, as stored at its last hello; null when it never said. */
export function installOf(kind: unknown, instance: unknown): HealthComputer['install'] {
  if (kind !== 'system' && kind !== 'own' && kind !== 'wsl') return null;
  return { kind, instance: typeof instance === 'string' && instance ? instance : null };
}

/**
 * Settings "Is everything working?" for the whole organization: every active computer that works for it (it serves the
 * organization, or holds one of its agents), never another organization's. Each carries its last preflight records (what
 * its runner reported; no secret is selected) and, when offline, the work of this organization that waits for it. The
 * cards and places waiting are shown to whoever may act on the computer (its owner, an Owner or Admin).
 */
export async function orgHealth(ctx: Ctx, who: Who): Promise<OrgHealthResponse> {
  const admin = who.role === 'owner' || who.role === 'admin';
  const list = await rows(
    ctx.pool,
    `SELECT w.id, w.name, w.platform, w.user_id, w.connected, w.last_seen_at, w.paired_at, w.runner_version,
            w.runner_install, w.runner_instance,
            w.preflight, w.preflight_checked_at, w.preflight_requested_at, w.connected_at,
            w.preflight_request_id, w.preflight_answered_id,
            u.display_name AS owner_name,
            ($3 = ANY(COALESCE(cap.capabilities, '{}'::text[]))) AS preflight_cap,
            cap.workstation_id IS NOT NULL AS has_caps,
            (SELECT cw.provider FROM cloud_workstations cw
              WHERE cw.workstation_id = w.id AND cw.removed_at IS NULL LIMIT 1) AS cloud_provider,
            (SELECT count(*) FROM agents a
              WHERE a.workstation_id = w.id AND a.org_id = $1 AND a.status <> 'retired' AND NOT a.is_builtin)::int AS agent_count,
            (SELECT count(DISTINCT s.agent_id) FROM shifts s JOIN agents a ON a.id = s.agent_id
              WHERE a.workstation_id = w.id AND a.org_id = $1 AND s.status <> 'ended' AND NOT a.is_builtin)::int AS working
       FROM workstations w
       JOIN users u ON u.id = w.user_id
       LEFT JOIN workstation_capabilities cap ON cap.workstation_id = w.id
      WHERE w.status = 'active'
        AND (${wsServesOrgSql('w', '$1::uuid')}
             OR EXISTS (SELECT 1 FROM agents a WHERE a.workstation_id = w.id AND a.org_id = $1 AND a.status <> 'retired'))
      ORDER BY (w.user_id = $2) DESC, lower(w.name), w.id`,
    [who.orgId, who.userId, PREFLIGHT_CAPABILITY],
  );
  const now = ctx.clock.now();
  const computers: HealthComputer[] = [];
  for (const w of list) {
    const mine = w.user_id === who.userId;
    const canManage = mine || admin;
    const lastSeen = w.last_seen_at ? new Date(w.last_seen_at) : null;
    const offline = !w.connected && (!lastSeen || now.getTime() - lastSeen.getTime() >= OFFLINE_WAITING_MS);
    const checks = Array.isArray(w.preflight)
      ? w.preflight.flatMap((c: unknown) => {
          const p = PreflightCheckSchema.safeParse(c);
          return p.success ? [p.data] : [];
        })
      : null;
    const support: HealthComputer['preflightSupport'] = w.preflight_cap
      ? 'yes'
      : w.has_caps
        ? 'unsupported'
        : 'unknown';
    const state = checkStateOf(w.preflight_requested_at, w.preflight_checked_at, now, {
      requestId: w.preflight_request_id,
      answeredId: w.preflight_answered_id,
    });
    computers.push({
      id: w.id,
      name: w.name,
      platform: w.platform ?? null,
      mine,
      canManage,
      ownerName: w.owner_name ?? '',
      cloudKind: w.cloud_provider === 'codespaces' ? 'codespaces' : w.cloud_provider === 'ssh' ? 'vps' : null,
      install: installOf(w.runner_install, w.runner_instance),
      connected: w.connected === true,
      lastSeenAt: iso(w.last_seen_at),
      pairedAt: iso(w.paired_at),
      runnerVersion: w.runner_version ?? null,
      preflight:
        checks && w.preflight_checked_at
          ? {
              checkedAt: iso(w.preflight_checked_at) as string,
              checks,
              answersRequestId: w.preflight_answered_id ?? null,
            }
          : null,
      preflightSupport: support,
      check: {
        state,
        requestedAt: iso(w.preflight_requested_at),
        requestId: w.preflight_request_id ?? null,
      },
      checksExpectedAt: checksExpectedAt(
        {
          connected: w.connected === true,
          connectedAt: w.connected_at ?? null,
          checkedAt: w.preflight_checked_at ?? null,
          requestedAt: w.preflight_requested_at ?? null,
        },
        support,
        state,
      ),
      agentsWorking: w.working ?? 0,
      agentCount: w.agent_count ?? 0,
      waiting: offline ? await waitingOn(ctx, who.orgId, w.id, canManage) : null,
    });
  }
  const phones = await one<{ n: number }>(
    ctx.pool,
    'SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id=$1',
    [who.userId],
  );
  return { computers, devices: { phones: phones?.n ?? 0, watches: 0 } };
}

async function waitingOn(ctx: Ctx, orgId: string, wsId: string, full: boolean): Promise<HealthWaiting> {
  const agents = await rows<{ id: string; name: string }>(
    ctx.pool,
    `SELECT a.id, a.name FROM agents a
      WHERE a.workstation_id = $1 AND a.org_id = $2 AND a.status <> 'retired' AND NOT a.is_builtin
      ORDER BY lower(a.name), a.id`,
    [wsId, orgId],
  );
  if (!full) return { agents, cards: [], places: [] };
  const cards = await rows<{ ref: string; title: string; project_name: string }>(
    ctx.pool,
    `SELECT c.ref, c.title, p.name AS project_name FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE c.claim_workstation_id = $1 AND c.claim_id IS NOT NULL AND c.org_id = $2
      ORDER BY c.ref LIMIT 50`,
    [wsId, orgId],
  );
  const orgProjects = new Map(
    (
      await rows<{ id: string; key: string }>(ctx.pool, 'SELECT id, key FROM projects WHERE org_id=$1', [
        orgId,
      ])
    ).map((p) => [p.id, p.key]),
  );
  const { places } = await placesOfComputer(ctx.pool, wsId);
  return {
    agents,
    cards: cards.map((c) => ({ ref: c.ref, title: c.title, projectName: c.project_name })),
    places: places
      .filter((p) => orgProjects.has(p.projectId))
      .map((p) => ({
        placeId: p.placeId,
        placeName: p.placeName,
        projectId: p.projectId,
        projectKey: orgProjects.get(p.projectId) as string,
        projectName: p.projectName,
        production: p.production,
        environments: p.environments,
      })),
  };
}
