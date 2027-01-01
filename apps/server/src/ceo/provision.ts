import { randomUUID } from 'node:crypto';
import {
  type Actor,
  CEO_ROLE_KEY,
  DEFAULT_AVATAR_STYLE,
  DEFAULT_CEO_POLICY,
  DEFAULT_CEO_SETTINGS,
  NEW_ORG_INVOLVEMENT,
  randomAvatarSeed,
  streamId,
} from '@aom/shared';
import { loadRole } from '../catalogue/loader.ts';
import { sandboxGate, suggestNames } from '../commands/agents.ts';
import { orgScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';

/**
 * The built-in CEO (docs/design/ceo-front-door.md section 2): one free CEO agent per organization, created in the same
 * append as the organization (and by the `ceo-builtin` data migration for organizations that predate it). There is no
 * appoint, dismiss or training period; Pause stays as an emergency stop.
 */

/** The Owner's most recently seen active workstation that may serve the organization, or null. */
async function ownerWorkstation(db: Queryable, orgId: string, ownerId: string): Promise<string | null> {
  const w = await one<{ id: string }>(
    db,
    `SELECT w.id FROM workstations w
      WHERE w.user_id=$1 AND w.status='active' AND ${wsServesOrgSql('w', '$2::uuid')}
      ORDER BY w.last_seen_at DESC NULLS LAST, w.paired_at DESC, w.id LIMIT 1`,
    [ownerId, orgId],
  );
  return w?.id ?? null;
}

/**
 * The events that give an org its built-in CEO; [] when it has one (active or paused) or the role is missing. A CEO that
 * was retired (the old Disable) is replaced by a new one: the old agent keeps its history. Append them after the events
 * that create the organization and its Owner. `simulation` organizations never take a real workstation.
 */
export async function ceoProvisionEvents(
  tx: Queryable,
  ctx: Pick<Ctx, 'pool'>,
  orgId: string,
  ownerId: string,
  opts: { simulation?: boolean; newOrg?: boolean } = {},
): Promise<AppendInput[]> {
  if (
    await one(tx, `SELECT 1 FROM agents WHERE org_id=$1 AND role_key=$2 AND status <> 'retired'`, [
      orgId,
      CEO_ROLE_KEY,
    ])
  )
    return [];
  const role = await loadRole(tx, orgId, CEO_ROLE_KEY);
  if (!role) return [];
  const agentId = randomUUID();
  const dm = role.definition.defaultModel;
  const name = (await suggestNames(ctx, orgId, undefined, 1))[0] || 'Chief';
  const workstationId = opts.simulation ? null : await ownerWorkstation(tx, orgId, ownerId);
  return [
    {
      streamId: streamId.agent(agentId),
      event: {
        type: 'AgentHired',
        payload: {
          agentId,
          orgId,
          allowedProjectIds: null,
          hiredByUserId: ownerId,
          workstationId,
          name,
          roleKey: role.key,
          roleVersion: role.version,
          seniority: 'senior',
          runtime: dm.runtime,
          model: dm.model,
          effort: dm.effort,
          skills: role.definition.skills,
          permissions: role.definition.permissions,
          capacity: 1,
          isDevops: false,
          isBuiltin: true,
          avatarSeed: randomAvatarSeed(),
          avatarStyle: DEFAULT_AVATAR_STYLE,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(orgId),
    },
    {
      streamId: streamId.ceo(orgId),
      event: {
        type: 'CeoEnabled',
        payload: {
          orgId,
          agentId,
          by: ownerId,
          policy: opts.newOrg
            ? { ...DEFAULT_CEO_POLICY, involvement: { ...NEW_ORG_INVOLVEMENT, chosen: false } }
            : DEFAULT_CEO_POLICY,
          settings: DEFAULT_CEO_SETTINGS,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(orgId),
    },
  ];
}

interface CeoAgentRow {
  id: string;
  org_id: string;
  runtime: string;
  model: string;
}

const rehome = (
  a: CeoAgentRow,
  workstationId: string | null,
  extra: { fromWorkstationId?: string | null; reason?: 'computer_removed' } = {},
  actor: Actor = SYSTEM_ACTOR,
): AppendInput => ({
  streamId: streamId.agent(a.id),
  event: {
    type: 'AgentRehomed',
    payload: {
      agentId: a.id,
      workstationId,
      ...(extra.fromWorkstationId ? { fromWorkstationId: extra.fromWorkstationId } : {}),
      runtime: a.runtime,
      model: a.model,
      ...(extra.reason ? { reason: extra.reason } : {}),
    },
  },
  actor,
  scope: orgScope(a.org_id),
});

/**
 * The Owner paired a workstation: the CEOs of the organizations they own that have no home yet, or whose home computer
 * is gone (unlinked), are bound to it, in the same append as `WorkstationPaired`. A home that is only offline is kept (no
 * failover). A simulated workstation serves its simulation organization only, and only binds a CEO with no home.
 */
export async function ceoBindEvents(
  tx: Queryable,
  ownerId: string,
  workstationId: string,
  simulationOrgId?: string,
): Promise<AppendInput[]> {
  const list = await rows<CeoAgentRow & { workstation_id: string | null }>(
    tx,
    `SELECT a.id, a.org_id, a.runtime, a.model, a.workstation_id FROM agents a JOIN organizations o ON o.id = a.org_id
      WHERE o.owner_user_id=$1 AND a.role_key=$2 AND a.status='active'
        AND (a.workstation_id IS NULL
             OR ($3::uuid IS NULL AND a.workstation_id <> $4::uuid AND NOT EXISTS (
                   SELECT 1 FROM workstations hw WHERE hw.id = a.workstation_id AND hw.status = 'active')))
        AND (CASE WHEN $3::uuid IS NULL THEN NOT o.simulation ELSE o.id = $3::uuid END)`,
    [ownerId, CEO_ROLE_KEY, simulationOrgId ?? null, workstationId],
  );
  return list.map((a) => rehome(a, workstationId, { fromWorkstationId: a.workstation_id }));
}

/**
 * The CEO's home computer is gone (unlinked, retired, or found removed at start): it moves to the Owner's only other
 * active computer that serves the organization, else it has no home (`reason: 'computer_removed'`) until the Owner
 * chooses or adds one. A computer where a move by hand would first ask the Owner to accept running without a sandbox (or
 * that refuses the CEO for any other reason) is never chosen automatically. Simulation organizations and simulated
 * computers keep their rule (the CEO keeps pointing at the old computer). `agentIds` picks the CEOs explicitly (retire,
 * the start-up repair); otherwise the CEOs whose home is `workstationId`.
 */
export async function ceoHomeLostEvents(
  tx: Queryable,
  ctx: Pick<Ctx, 'clock'>,
  workstationId: string,
  actor: Actor,
  opts: { agentIds?: string[] } = {},
): Promise<AppendInput[]> {
  const ceos = await rows<CeoAgentRow & { owner_user_id: string }>(
    tx,
    `SELECT a.id, a.org_id, a.runtime, a.model, o.owner_user_id
       FROM agents a JOIN organizations o ON o.id = a.org_id
       LEFT JOIN workstations w ON w.id = $1::uuid
      WHERE a.role_key = $2 AND a.status <> 'retired' AND NOT o.simulation AND w.simulation_org_id IS NULL
        AND (CASE WHEN $3::uuid[] IS NULL THEN a.workstation_id = $1::uuid ELSE a.id = ANY($3::uuid[]) END)
      ORDER BY a.id`,
    [workstationId, CEO_ROLE_KEY, opts.agentIds ?? null],
  );
  const out: AppendInput[] = [];
  for (const a of ceos) {
    const candidates = await rows<{ id: string }>(
      tx,
      `SELECT w.id FROM workstations w
        WHERE w.user_id = $1 AND w.status = 'active' AND w.id <> $2::uuid AND w.simulation_org_id IS NULL
          AND ${wsServesOrgSql('w', '$3::uuid')}
        LIMIT 2`,
      [a.owner_user_id, workstationId, a.org_id],
    );
    let target: string | null = candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
    if (target) {
      try {
        // no acknowledgement: a computer that would ask for one (or refuses the CEO) is left for the Owner to choose
        await sandboxGate(ctx as Ctx, tx, a.owner_user_id, target, a.runtime, false, {
          roleKey: CEO_ROLE_KEY,
          model: a.model,
        });
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        target = null;
      }
    }
    out.push(
      rehome(
        a,
        target,
        { fromWorkstationId: workstationId, ...(target ? {} : { reason: 'computer_removed' as const }) },
        actor,
      ),
    );
  }
  return out;
}

/**
 * Ownership moved: full power belongs to the Owner, so the CEO leaves the old Owner's workstation and is bound to the new
 * Owner's (or to none until their next pairing). Append after `OrgOwnershipTransferred`.
 */
export async function ceoOwnerChangeEvents(
  tx: Queryable,
  orgId: string,
  newOwnerId: string,
): Promise<AppendInput[]> {
  // The Owner's marks on standing orders were his; the new Owner marks them again (front door section 3.4).
  const marked = await rows(
    tx,
    `SELECT entry_id FROM standing_order_authority
      WHERE org_id=$1 AND version_hash IS NOT NULL AND voided_at IS NULL AND revoked_at IS NULL`,
    [orgId],
  );
  const voids: AppendInput[] = marked.map((m) => ({
    streamId: streamId.ledger(m.entry_id),
    event: {
      type: 'StandingOrderAuthorityVoided',
      payload: { entryId: m.entry_id, reason: 'owner_changed' },
    },
    actor: SYSTEM_ACTOR,
    scope: orgScope(orgId),
  }));
  // Messages the former Owner queued (while his workstation was offline) were sent with HIS authority: they must not run
  // with full power on the new Owner's machine. They are dropped here, and `startCeoTurn` re-checks the author as well.
  const queued = await rows(tx, `SELECT id, thread_id FROM ceo_turns WHERE org_id=$1 AND status='queued'`, [
    orgId,
  ]);
  const drops: AppendInput[] = queued.map((t) => ({
    streamId: streamId.ceo(orgId),
    event: {
      type: 'CeoTurnFinished',
      payload: {
        turnId: t.id,
        orgId,
        threadId: t.thread_id,
        status: 'dropped' as const,
        error: 'the organization changed owner before this message was sent',
      },
    },
    actor: SYSTEM_ACTOR,
    scope: orgScope(orgId),
  }));
  const a = await one<CeoAgentRow & { workstation_id: string | null }>(
    tx,
    `SELECT id, org_id, runtime, model, workstation_id FROM agents WHERE org_id=$1 AND role_key=$2 AND status <> 'retired'`,
    [orgId, CEO_ROLE_KEY],
  );
  if (!a) return [...voids, ...drops];
  const next = await ownerWorkstation(tx, orgId, newOwnerId);
  if (next === a.workstation_id) return [...voids, ...drops];
  return [...voids, ...drops, rehome(a, next, { fromWorkstationId: a.workstation_id })];
}
