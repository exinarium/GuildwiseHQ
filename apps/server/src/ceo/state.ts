import {
  applyInvolvement,
  type CeoPolicy,
  CeoPolicySchema,
  type CeoSettings,
  CeoSettingsSchema,
  type CeoTraining,
  CeoTrainingSchema,
  DEFAULT_CEO_POLICY,
  DEFAULT_CEO_SETTINGS,
} from '@aom/shared';
import { one, type Queryable } from '../db/sql.ts';
import { mainUsable } from '../dispatcher/accounts.ts';
import { DEFAULT_CEO_NAME } from '../push/ceo-name.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';

export const ONLINE_WINDOW_MS = 45_000;
/** The runner announces `ceo:1` in its hello when it can run a CEO shift. */
export const CEO_CAPABILITY = 'ceo:1';

export interface CeoState {
  orgId: string;
  agentId: string | null;
  enabled: boolean;
  paused: boolean;
  pausedReason: string | null;
  settings: CeoSettings;
  /** The owner's stored policy. */
  policy: CeoPolicy;
  /** The policy with the involvement level and switches applied (what the CEO may decide). */
  effectivePolicy: CeoPolicy;
  /** Set on the action environment only: the owner's stored policy, where `policy` is the effective one. */
  storedPolicy?: CeoPolicy;
  policyVersion: number;
  training: CeoTraining;
  chatThreadId: string | null;
  reportDay: string | null;
  enabledAt: Date;
}

/** Action classes added after an organization's policy was saved take their default (not the blanket `recommend`). */
export function withNewClasses(p: CeoPolicy): CeoPolicy {
  const missing = Object.entries(DEFAULT_CEO_POLICY.classes).filter(([k]) => !(k in p.classes));
  return missing.length ? { ...p, classes: { ...Object.fromEntries(missing), ...p.classes } } : p;
}

export function parseSettings(raw: unknown): CeoSettings {
  const r = CeoSettingsSchema.safeParse(raw);
  return r.success ? r.data : DEFAULT_CEO_SETTINGS;
}

/** The CEO of an organization (also a disabled one), or undefined when it never had one. */
export async function loadCeo(db: Queryable, orgId: string): Promise<CeoState | undefined> {
  const r = await one(db, 'SELECT * FROM ceo_settings WHERE org_id=$1', [orgId]);
  if (!r) return undefined;
  const policy = withNewClasses(CeoPolicySchema.parse(r.policy));
  return {
    orgId,
    agentId: r.agent_id ?? null,
    enabled: r.enabled,
    paused: r.paused,
    pausedReason: r.paused_reason ?? null,
    settings: parseSettings(r.settings),
    policy,
    effectivePolicy: applyInvolvement(policy),
    policyVersion: r.policy_version,
    training: CeoTrainingSchema.parse(r.training),
    chatThreadId: r.chat_thread_id ?? null,
    reportDay: r.report_day ?? null,
    enabledAt: new Date(r.enabled_at),
  };
}

/** An enabled, unpaused CEO with an active agent: the one who looks at held items and urgent signals. */
export async function ceoActive(db: Queryable, orgId: string): Promise<CeoState | undefined> {
  const c = await loadCeo(db, orgId);
  if (!c || !c.enabled || c.paused || !c.agentId) return undefined;
  const a = await one(db, `SELECT 1 FROM agents WHERE id=$1 AND status='active' AND paused_at IS NULL`, [
    c.agentId,
  ]);
  return a ? c : undefined;
}

/**
 * Where the CEO lives, as the Owner should hear it: `removed` when its computer was unlinked or retired (never called
 * offline), `none` when it never had one. `choices` counts the Owner's active computers that serve the organization.
 */
export interface CeoHome {
  state: 'online' | 'offline' | 'removed' | 'none';
  workstationId: string | null;
  name: string | null;
  removedName: string | null;
  choices: number;
}

export async function ceoHome(db: Queryable, agentId: string, now: Date): Promise<CeoHome | null> {
  const a = await one(
    db,
    `SELECT a.org_id, a.workstation_id, ws.name AS ws_name, ws.status AS ws_status, ws.connected, ws.last_seen_at,
            (SELECT count(*)::int FROM workstations w WHERE w.user_id = o.owner_user_id AND w.status = 'active'
                AND w.simulation_org_id IS NULL AND ${wsServesOrgSql('w', 'a.org_id')}) AS choices,
            (SELECT e.payload FROM events e WHERE e.stream_id = 'agent-' || a.id::text AND e.type = 'AgentRehomed'
              ORDER BY e.seq DESC LIMIT 1) AS last_move
       FROM agents a JOIN organizations o ON o.id = a.org_id LEFT JOIN workstations ws ON ws.id = a.workstation_id
      WHERE a.id = $1`,
    [agentId],
  );
  if (!a) return null;
  const choices = Number(a.choices ?? 0);
  if (a.workstation_id && a.ws_status === 'active') {
    const since = new Date(now.getTime() - ONLINE_WINDOW_MS);
    const online = !!a.connected && !!a.last_seen_at && new Date(a.last_seen_at) >= since;
    return {
      state: online ? 'online' : 'offline',
      workstationId: a.workstation_id,
      name: a.ws_name ?? null,
      removedName: null,
      choices,
    };
  }
  if (a.workstation_id)
    return { state: 'removed', workstationId: null, name: null, removedName: a.ws_name ?? null, choices };
  const last = a.last_move as { reason?: string; fromWorkstationId?: string | null } | null;
  if (last?.reason === 'computer_removed') {
    const from = last.fromWorkstationId
      ? await one(db, 'SELECT name FROM workstations WHERE id=$1', [last.fromWorkstationId])
      : null;
    return { state: 'removed', workstationId: null, name: null, removedName: from?.name ?? null, choices };
  }
  return { state: 'none', workstationId: null, name: null, removedName: null, choices };
}

export interface Reachable {
  ok: boolean;
  /** Why not, as a code (the offline notice words a removed computer differently from an offline one). */
  code?:
    | 'no_ceo'
    | 'inactive'
    | 'no_home'
    | 'removed'
    | 'not_serving'
    | 'offline'
    | 'runtime'
    | 'sandbox'
    | 'old_app';
  /** Why not (shown on the Overview and in the offline notice). */
  reason?: string;
  workstationId?: string;
  workstationName?: string;
}

/**
 * Can a CEO shift run right now? The CEO's workstation is connected, its runtime available (login not expired), its OS
 * sandbox not unavailable, and the runner announces `ceo:1`. Routing only holds items for a CEO that can look at them.
 */
export async function ceoReachable(db: Queryable, orgId: string, now: Date): Promise<Reachable> {
  const c = await loadCeo(db, orgId);
  if (!c || !c.enabled || !c.agentId) return { ok: false, code: 'no_ceo', reason: 'no CEO' };
  const row = await one(
    db,
    `SELECT a.runtime, a.model, a.status AS agent_status, a.name AS ceo_name, ws.id AS ws_id, ws.name AS ws_name, ws.status AS ws_status, ws.connected,
            ws.last_seen_at, ws.runtimes, ws.model_override AS ws_model_override,
            COALESCE((SELECT $4 = ANY(cap.capabilities) FROM workstation_capabilities cap WHERE cap.workstation_id = ws.id), false) AS capable,
            (${wsServesOrgSql('ws', 'a.org_id')}) AS serves
       FROM agents a LEFT JOIN workstations ws ON ws.id = a.workstation_id
      WHERE a.id=$1 AND a.org_id=$2 AND $3::timestamptz IS NOT NULL`,
    [c.agentId, orgId, now, CEO_CAPABILITY],
  );
  // The workstation's switch (GWP-462) decides the runtime the CEO runs on, so a no-Claude workstation can host it.
  const a = row ? effectiveAgentRow(row as typeof row & { runtime: string; model: string }) : row;
  const name = (typeof row?.ceo_name === 'string' && row.ceo_name.trim()) || DEFAULT_CEO_NAME;
  if (!a || a.agent_status !== 'active')
    return { ok: false, code: 'inactive', reason: `${name} is not active` };
  if (!a.ws_id || a.ws_status !== 'active') {
    const home = await ceoHome(db, c.agentId, now);
    if (home?.state === 'removed')
      return {
        ok: false,
        code: 'removed',
        reason: `${home.removedName ?? 'the computer'}, the computer ${name} ran on, was removed`,
      };
    return { ok: false, code: 'no_home', reason: `${name} has no computer yet` };
  }
  const base = { workstationId: a.ws_id as string, workstationName: a.ws_name as string };
  if (!a.serves)
    return {
      ok: false,
      code: 'not_serving',
      reason: `${a.ws_name} does not work for the organization`,
      ...base,
    };
  const since = new Date(now.getTime() - ONLINE_WINDOW_MS);
  if (!a.connected || !a.last_seen_at || new Date(a.last_seen_at) < since)
    return { ok: false, code: 'offline', reason: `${a.ws_name} is offline`, ...base };
  const rt = (a.runtimes as Array<{ id: string; available: boolean; sandbox?: string }> | null)?.find(
    (x) => x.id === a.runtime,
  );
  // The CEO always runs on the workstation's main Claude account.
  if (!rt || !mainUsable(a.runtimes, a.runtime, now, a.model))
    return {
      ok: false,
      code: 'runtime',
      reason: `the ${a.runtime} runtime on ${a.ws_name} is not available (sign-in?)`,
      ...base,
    };
  if (rt.sandbox === 'unavailable')
    return { ok: false, code: 'sandbox', reason: `${a.ws_name} cannot give agents a private space`, ...base };
  if (!a.capable)
    return {
      ok: false,
      code: 'old_app',
      reason: `the Guildwise app on ${a.ws_name} is too old for ${name}: update it`,
      ...base,
    };
  return { ok: true, ...base };
}
