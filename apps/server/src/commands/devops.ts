import { createHash, randomUUID } from 'node:crypto';
import {
  asDevopsRequestKind,
  blockedSwitch,
  type CreateDevOpsRequest,
  closestByTier,
  DEFAULT_AVATAR_STYLE,
  DESK_SUBKIND,
  DEVOPS_OUTCOME_APPROVAL,
  DEVOPS_OUTCOME_DONE,
  DEVOPS_OUTCOME_NOT_NEEDED,
  DEVOPS_REQUEST_OPEN,
  DEVOPS_ROLE_KEY,
  DEVOPS_SWITCH_LABEL,
  type DevOpsAccess,
  DevOpsAccessSchema,
  type DevOpsRequestContext,
  type DevOpsRequestDetail,
  type DevOpsRequestDto,
  type DevOpsRequestKind,
  type DevOpsRequester,
  type DevOpsRequestOrigin,
  type DevOpsRuntimeRefusal,
  DevopsApprovalDataSchema,
  DevopsDoneDataSchema,
  DevopsNotNeededDataSchema,
  type DevopsSwitch,
  devopsHomeRuntimeProblem,
  devopsSwitchOn,
  devopsWorkProblem,
  findModelOption,
  type HygieneSpec,
  isDestructiveDevopsRequest,
  isDevopsQuestion,
  isKnownChoice,
  isOrgManager,
  localCommandOk,
  modelChoicesFor,
  type PatchDevOpsAccessRequest,
  type RepairRequest,
  RepairRequestSchema,
  type RunnerToServerOf,
  type RuntimeEnvironment,
  type RuntimeExtras,
  type RuntimeInfo,
  randomAvatarSeed,
  streamId,
  WRITE_PLACES_NOTE,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleCard, loadVisibleProject } from '../authz/scope.ts';
import { loadRole } from '../catalogue/loader.ts';
import { startColleagueStep } from '../consultations/chain.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { APPEND_LOCK_ID, type Tx, withAppendTx } from '../db/tx.ts';
import { COMPUTER_REMOVED, computerRemovedMessage } from '../delivery/computer-removed.ts';
import { closeDeskItemIn, raiseDeskItem } from '../desk-port.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { DESK_VISIBLE } from '../queries/desk.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import { agentActor, orgScope, SYSTEM_ACTOR, userActor, userScope } from './common.ts';
import { conflictResult, conflictSetAsideAlert } from './conflict-result.ts';
import { openItemForSubject } from './desk-coalesce.ts';
import { cardThreadNote } from './devops-ada.ts';
import { cancelDevopsRequestIn } from './devops-cancel.ts';
import { refusedWorkKind, refusedWorkOf, runtimeRefusalText, runtimeReopenText } from './devops-refusal.ts';
import {
  autoApprovalEvents,
  devopsQuestionEvents,
  isCardMergeConflictApproval,
  projectWaivesMergeApproval,
  requestProject,
} from './devops-routing.ts';
import { hygieneReportEvents } from './hygiene.ts';
import type { ReportResult, WsRef } from './shifts.ts';
import { afterAccessChangedIn, deliver } from './workstation-setup.ts';

const DEVOPS_NAMES = [
  'Atlas',
  'Forge',
  'Anvil',
  'Bolt',
  'Cog',
  'Dynamo',
  'Ratchet',
  'Sprocket',
  'Torque',
  'Wrench',
  'Gantry',
  'Lathe',
  'Piston',
  'Rivet',
  'Spindle',
];

/** First unused DevOps name in the org (retired agents keep their names; numbered variants when the list runs out). */
async function devopsName(db: Queryable, orgId: string, taken: Set<string> = new Set()): Promise<string> {
  // The append lock serialises name choice with every other writer (re-entrant within this transaction).
  await db.query('SELECT pg_advisory_xact_lock($1)', [APPEND_LOCK_ID]);
  const used = new Set(
    (await rows<{ n: string }>(db, 'SELECT lower(name) AS n FROM agents WHERE org_id=$1', [orgId])).map(
      (r) => r.n,
    ),
  );
  for (let round = 1; ; round++) {
    for (const base of DEVOPS_NAMES) {
      const name = round === 1 ? base : `${base} ${round}`;
      const key = name.toLowerCase();
      if (!used.has(key) && !taken.has(key)) {
        taken.add(key);
        return name;
      }
    }
  }
}

/**
 * `AgentHired{isDevops:true}` for one organization on one workstation (docs/ARCHITECTURE.md section 16.2, section 24
 * item 16): one DevOps engineer per organization and workstation, free (it does not count against the limits) and not
 * extendable (owner decisions 15 and 15a). The runtime is the role default; the first `hello` re-points it to an
 * available runtime DevOps may use when the default is missing on that workstation (`alignDevopsRuntime`). Null when the engineer
 * already exists or the role is unavailable.
 */
export async function devopsHireEvent(
  tx: Tx,
  userId: string,
  orgId: string,
  workstationId: string,
  taken?: Set<string>,
): Promise<AppendInput | null> {
  // Office work only: no shell and no files, so a DevOps engineer could never run there.
  if (await one(tx, `SELECT 1 FROM workstations WHERE id=$1 AND mode='office'`, [workstationId])) return null;
  const role = await loadRole(tx, orgId, DEVOPS_ROLE_KEY);
  if (!role) return null;
  if (
    await one(
      tx,
      `SELECT 1 FROM agents WHERE org_id=$1 AND workstation_id=$2 AND is_devops AND status='active'`,
      [orgId, workstationId],
    )
  )
    return null;
  const agentId = randomUUID();
  const dm = role.definition.defaultModel;
  return {
    streamId: streamId.agent(agentId),
    event: {
      type: 'AgentHired',
      payload: {
        agentId,
        orgId,
        hiredByUserId: userId,
        workstationId,
        name: await devopsName(tx, orgId, taken),
        roleKey: role.key,
        roleVersion: role.version,
        seniority: 'senior',
        runtime: dm.runtime,
        model: dm.model,
        effort: dm.effort,
        skills: role.definition.skills,
        permissions: role.definition.permissions,
        capacity: 1,
        isDevops: true,
        avatarSeed: randomAvatarSeed(),
        avatarStyle: DEFAULT_AVATAR_STYLE,
      },
    },
    actor: SYSTEM_ACTOR,
    scope: orgScope(orgId),
  };
}

/** The DevOps engineers a user's active workstation needs: one for each organization they are an active member of (and it works for). */
export async function devopsHireEvents(
  tx: Tx,
  userId: string,
  workstationId: string,
  simulationOrgId?: string,
  /** R9: only these organizations (the ones the workstation works for); absent = every one. */
  onlyOrgIds?: readonly string[],
): Promise<AppendInput[]> {
  // A simulated workstation serves its simulation organization only; a real one never serves a simulation organization.
  const orgs = await rows<{ org_id: string }>(
    tx,
    `SELECT om.org_id FROM org_members om JOIN organizations o ON o.id = om.org_id
      WHERE om.user_id=$1 AND om.status='active' AND o.status IN ('trial','active')
        AND ($2::uuid IS NULL AND NOT o.simulation OR om.org_id = $2::uuid) ORDER BY om.joined_at`,
    [userId, simulationOrgId ?? null],
  );
  const out: AppendInput[] = [];
  for (const o of orgs) {
    if (onlyOrgIds && !onlyOrgIds.includes(o.org_id)) continue;
    const ev = await devopsHireEvent(tx, userId, o.org_id, workstationId);
    if (ev) out.push(ev);
  }
  return out;
}

/** The user joined an organization (or started one): their active workstations get its DevOps engineer. */
export async function hireDevopsForOrgIn(
  ctx: Pick<Ctx, 'store'>,
  tx: Tx,
  userId: string,
  orgId: string,
): Promise<number> {
  const stations = await rows<{ id: string }>(
    tx,
    `SELECT w.id FROM workstations w WHERE w.user_id=$1 AND w.status='active'
        AND ${wsServesOrgSql('w', '$2::uuid')} ORDER BY w.paired_at`,
    [userId, orgId],
  );
  const events: AppendInput[] = [];
  const taken = new Set<string>();
  for (const w of stations) {
    const ev = await devopsHireEvent(tx, userId, orgId, w.id, taken);
    if (ev) events.push(ev);
  }
  if (events.length) await ctx.store.append(events, { tx });
  return events.length;
}

/** What `alignDevopsRuntime` reads of a runtime the runner reports (`RuntimeInfo`); only `id` and `available` are required. */
export type AlignRuntime = Pick<RuntimeInfo, 'id' | 'available'> &
  Partial<Pick<RuntimeInfo, 'version' | 'auth' | 'usage' | 'accounts' | 'models' | 'providers' | 'backends'>>;

/** `version` values a runner reports when the runtime's binary does not run (missing, broken) or is blocked. */
const NOT_RUNNING = new Set(['unknown', 'blocked']);

/**
 * The runtime is installed and runs but is paused for a while: its sign-in expired or its usage limit was hit (on the
 * main account or on an account). A runtime the report lacks, whose binary does not run, or that is unavailable for any
 * other reason is not paused. A paused runtime never moves the DevOps engineer.
 */
export function runtimePaused(r: AlignRuntime | undefined): boolean {
  if (!r || r.available) return false;
  if (r.version !== undefined && NOT_RUNNING.has(r.version)) return false;
  return (
    r.auth === 'expired' ||
    r.usage === 'limited' ||
    (r.accounts ?? []).some((x) => x.login === 'expired' || x.usage === 'limited')
  );
}

/**
 * The model (and effort) the DevOps engineer gets on `next`: its own when `next` knows it, else the option of `next`
 * closest to its model's size (medium when unknown, the DevOps role default), else its own (nothing to choose from).
 * The effort is kept when the new model offers it, else `medium` when offered, else the model's first level, else none.
 */
export function devopsModelOn(
  next: AlignRuntime,
  cur: { runtime: string; model: string; effort: string | null },
): { model: string; effort: string | null } {
  const extras: RuntimeExtras = {
    ...(next.backends ? { backends: next.backends } : {}),
    ...(next.models ? { models: { [next.id]: next.models } } : {}),
  };
  if (isKnownChoice({ runtime: next.id, model: cur.model }, next.providers, extras))
    return { model: cur.model, effort: cur.effort };
  const options = modelChoicesFor([next.id], next.providers, extras).flatMap((g) => g.models);
  const tier = findModelOption({ runtime: cur.runtime, model: cur.model })?.tier ?? 'medium';
  const pick = closestByTier(options, tier) ?? options[0];
  if (!pick) return { model: cur.model, effort: cur.effort };
  const lv = pick.effortLevels;
  const effort =
    cur.effort && lv.includes(cur.effort) ? cur.effort : lv.includes('medium') ? 'medium' : (lv[0] ?? null);
  return { model: pick.id, effort };
}

/**
 * After `hello` and `runtimes.report`: a DevOps agent whose runtime the workstation lacks, or whose runtime DevOps may not use
 * (`devopsHomeRuntimeProblem`), moves to an available runtime the shared DevOps rule accepts (not the mock first). When no
 * available runtime is accepted, an agent whose runtime is present stays and one whose runtime is missing moves to the first
 * available runtime as before, so the runner's DevOps runtime refusal still reaches the requests. A runtime that is only
 * paused (`runtimePaused`: its sign-in expired or its usage limit was hit) counts as present: the engineer waits for it. A
 * move sets a model the new runtime knows (`devopsModelOn`), never the old runtime's model name.
 */
export async function alignDevopsRuntime(
  ctx: Ctx,
  workstationId: string,
  runtimes: readonly AlignRuntime[],
): Promise<void> {
  const list = await rows(
    ctx.pool,
    `SELECT a.id, a.org_id, a.runtime, a.model, a.effort, w.model_override AS ws_model_override
       FROM agents a JOIN workstations w ON w.id = a.workstation_id
      WHERE a.workstation_id=$1 AND a.is_devops AND a.status='active'`,
    [workstationId],
  );
  const available = runtimes.filter((r) => r.available);
  if (available.length === 0) return;
  // GWP-650: with the version the runner reported (Codex runs DevOps only on its proven versions; unreadable is refused)
  const envOf = (id: string): RuntimeEnvironment => ({
    runtimeVersion: runtimes.find((r) => r.id === id)?.version ?? null,
  });
  const accepted = (id: string): boolean => devopsHomeRuntimeProblem(id, envOf(id)) === null;
  const fits = available.filter((r) => accepted(r.id));
  for (const a of list) {
    // A paused runtime (sign-in expired, usage limit) counts as here: it comes back, and the engineer waits for it.
    const here =
      available.some((r) => r.id === a.runtime) || runtimePaused(runtimes.find((r) => r.id === a.runtime));
    // Stays: its runtime is here and DevOps may use it, or nothing here is accepted (no move between refused runtimes).
    if (here && (accepted(a.runtime) || fits.length === 0)) continue;
    const pool = fits.length > 0 ? fits : available;
    const next = pool.find((r) => r.id !== 'mock') ?? pool[0];
    if (!next || next.id === a.runtime) continue;
    // The model names are runtime specific: the new runtime gets one it knows.
    const curEffort = a.effort == null ? null : String(a.effort);
    const { model, effort } = devopsModelOn(next, {
      runtime: String(a.runtime),
      model: String(a.model ?? ''),
      effort: curEffort,
    });
    const eff = effectiveAgentRow({ runtime: next.id, model, ws_model_override: a.ws_model_override });
    // One transaction: the runtime never changes without the requests it can now do reopened.
    await withAppendTx(ctx.pool, async (tx) => {
      await ctx.store.append(
        [
          {
            streamId: streamId.agent(a.id),
            event: {
              type: 'AgentChanged',
              payload: {
                agentId: a.id,
                changes: {
                  runtime: next.id,
                  ...(model !== a.model ? { model } : {}),
                  ...(effort !== curEffort ? { effort } : {}),
                },
              },
            },
            actor: SYSTEM_ACTOR,
            scope: orgScope(a.org_id),
          },
          ...(await runtimeReopenEvents(tx, a.id, eff.runtime, eff.model, envOf(eff.runtime))),
        ],
        { tx },
      );
    });
  }
}

/**
 * The DevOps engineer `agentId` now runs on `runtime`/`model` (effective, after the workstation's switch). Every request
 * of that engineer closed for another runtime (GWP-562), never reopened this way before, that Retry would allow and whose
 * work the new runtime can do is queued again, with one line on its thread and one on its card. The marker the reopen
 * leaves is never cleared, so a later change reopens it no more; a request the new runtime still cannot do keeps no
 * marker and waits for a change that can.
 */
export async function runtimeReopenEvents(
  tx: Tx,
  agentId: string,
  runtime: string,
  model: string,
  /** What the workstation reported about `runtime` (its version), when the caller has it; the runner still decides. */
  env: RuntimeEnvironment = {},
): Promise<AppendInput[]> {
  const list = await rows(
    tx,
    `SELECT r.*, a.status AS agent_status, w.status AS workstation_status,
            (SELECT e.id FROM run_environments e WHERE e.devops_request_id = r.id LIMIT 1) AS env_id
       FROM devops_requests r
       JOIN agents a ON a.id = r.devops_agent_id
       JOIN workstations w ON w.id = r.workstation_id
      WHERE r.devops_agent_id = $1 AND r.status = 'failed'
        AND r.context ? 'runtimeRefusal'
        AND NOT (r.context ? 'runtimeReopened')
        AND r.context->'runtimeRefusal'->>'runtime' IS DISTINCT FROM $2
      ORDER BY r.created_at
      FOR UPDATE OF r`,
    [agentId, runtime],
  );
  const out: AppendInput[] = [];
  for (const req of list) {
    if (retryBlockedReason(req)) continue;
    if (devopsWorkProblem(runtime, model, refusedWorkKind(req), env)) continue;
    const card = req.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [req.card_id]) : null;
    if (card && (card.status === 'done' || card.status === 'cancelled')) continue;
    const from = String((req.context as { runtimeRefusal: { runtime: string } }).runtimeRefusal.runtime);
    const attempt = Number(req.attempt ?? 1) + 1;
    const text = runtimeReopenText(from, runtime, refusedWorkOf(req), attempt);
    out.push(
      {
        streamId: streamId.thread(req.id),
        event: {
          type: 'DevOpsRequestReopened',
          payload: { requestId: req.id, attempt, agentId, fromRuntime: from, toRuntime: runtime },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(req.org_id),
      },
      threadMessage(req.thread_id, req.org_id, { kind: 'system' }, 'system', text, { runtimeReopened: true }),
      ...cardThreadNote(card, text, { devopsRequestId: req.id, runtimeReopened: true }),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------- requests

export function threadMessage(
  threadId: string,
  orgId: string,
  author: { kind: 'user'; userId: string } | { kind: 'agent'; agentId: string } | { kind: 'system' },
  kind: 'comment' | 'system' | 'answer' | 'question' | 'handoff',
  body: string,
  data: Record<string, unknown> = {},
): AppendInput {
  return {
    streamId: streamId.thread(threadId),
    event: {
      type: 'ThreadMessagePosted',
      payload: {
        threadId,
        messageId: randomUUID(),
        authorKind: author.kind,
        authorUserId: author.kind === 'user' ? author.userId : undefined,
        authorAgentId: author.kind === 'agent' ? author.agentId : undefined,
        kind,
        body,
        data,
      },
    },
    actor:
      author.kind === 'user'
        ? userActor(author.userId)
        : author.kind === 'agent'
          ? agentActor(author.agentId)
          : SYSTEM_ACTOR,
    scope: orgScope(orgId),
  };
}

/**
 * The DevOps engineer of `orgId` on the workstation, else (a guest's machine) its oldest active engineer. `strict`
 * (1.10.0, R18-D: every agent- or system-started request): only `orgId`'s own engineer, never another organization's.
 */
export async function devopsAgentOn(
  db: Queryable,
  workstationId: string,
  orgId: string | null,
  opts: { strict?: boolean } = {},
): Promise<{ id: string; org_id: string; name: string } | undefined> {
  return one<{ id: string; org_id: string; name: string }>(
    db,
    `SELECT a.id, a.org_id, a.name FROM agents a JOIN organizations o ON o.id = a.org_id
      WHERE a.workstation_id=$1 AND a.is_devops AND a.status='active'
        AND ($3::boolean IS NOT TRUE OR a.org_id = $2::uuid)
      ORDER BY (a.org_id = $2::uuid) DESC NULLS LAST, (o.status IN ('trial','active')) DESC, a.hired_at, a.id LIMIT 1`,
    [workstationId, orgId, opts.strict === true],
  );
}

/**
 * GWP-597: the repair action a requester names on a DevOps request (`{ action, params }`), checked against the fixed
 * catalogue. Absent: undefined; invalid: the refusal text (nothing is filed).
 */
export function parseRequestedRepair(
  raw: unknown,
): { request: RepairRequest } | { error: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  const r = RepairRequestSchema.safeParse(
    raw && typeof raw === 'object' && !('params' in raw) ? { ...raw, params: {} } : raw,
  );
  if (!r.success)
    return {
      error: `invalid repair: ${r.error.issues.map((i) => `${i.path.join('.') || 'action'}: ${i.message}`).join('; ')}`,
    };
  if (r.data.action === 'list') return { error: 'invalid repair: list is not a repair' };
  return { request: r.data };
}

/** Creates the request, its thread and the first message. `tx` must be an append transaction. */
export async function createDevOpsRequestIn(
  ctx: Ctx,
  tx: Tx,
  input: {
    workstationId: string;
    summary: string;
    requestedBy: DevOpsRequester;
    cardId?: string;
    hygiene?: HygieneSpec;
    /** The organization the request is for: its DevOps engineer on this workstation works it (else the oldest one). */
    orgId?: string | null;
    /** 1.10.0 (R18-D): only `orgId`'s own engineer takes it; none is a `no_devops_agent` conflict, never a fallback. */
    strictOrg?: boolean;
    origin?: DevOpsRequestOrigin;
    context?: DevOpsRequestContext;
    /**
     * p3 card 4: a CEO request that repeats the job of an earlier one (`aom ceo devops --again`, checked in the CEO action).
     * Used only with `origin: 'ceo'`.
     */
    repeatOf?: { id: string; jobRef: string; summary: string };
    /** The environment problem this request is about (an answered environment question withdraws it by this key). */
    problemKey?: string;
    /** GWP-597: a repair action the requester named for the card (validated with RepairRequestSchema by the caller). */
    repair?: RepairRequest;
  },
): Promise<{ requestId: string; threadId: string }> {
  const ws = await one(tx, `SELECT id, user_id FROM workstations WHERE id=$1 AND status='active'`, [
    input.workstationId,
  ]);
  if (!ws) throw notFound('computer not found');
  const agent = await devopsAgentOn(tx, input.workstationId, input.orgId ?? null, {
    strict: input.strictOrg === true,
  });
  if (!agent)
    throw conflict(
      'no_devops_agent',
      input.strictOrg
        ? 'this computer has no DevOps engineer for this organization'
        : 'this computer has no DevOps engineer',
    );
  const requestId = randomUUID();
  const author: Parameters<typeof threadMessage>[2] =
    input.requestedBy.kind === 'user'
      ? { kind: 'user', userId: input.requestedBy.id as string }
      : input.requestedBy.kind === 'agent'
        ? { kind: 'agent', agentId: input.requestedBy.id as string }
        : { kind: 'system' };
  await ctx.store.append(
    [
      {
        streamId: streamId.thread(requestId),
        event: {
          type: 'DevOpsRequested',
          payload: {
            requestId,
            workstationId: input.workstationId,
            devopsAgentId: agent.id,
            threadId: requestId,
            requestedBy: input.requestedBy,
            cardId: input.cardId,
            summary: input.summary,
            ...(input.hygiene ? { hygiene: input.hygiene } : {}),
            ...(input.origin ? { origin: input.origin } : {}),
            ...(input.context ? { context: input.context } : {}),
            // p3 card 4: the job a CEO request runs (its own, or the repeated one's); never set for other origins
            ...(input.origin === 'ceo' ? { jobRef: input.repeatOf?.jobRef ?? requestId } : {}),
            ...(input.problemKey ? { problemKey: input.problemKey } : {}),
            ...(input.repair && input.cardId ? { repair: input.repair } : {}),
          },
        },
        actor:
          input.requestedBy.kind === 'user'
            ? userActor(input.requestedBy.id as string)
            : input.requestedBy.kind === 'agent'
              ? agentActor(input.requestedBy.id as string)
              : SYSTEM_ACTOR,
        scope: orgScope(agent.org_id),
      },
      threadMessage(requestId, agent.org_id, author, 'comment', input.summary),
      // p3 card 4 (S1): the Owner sees that this request runs an earlier job (a system line: out of the runner's key)
      ...(input.origin === 'ceo' && input.repeatOf
        ? [
            threadMessage(
              requestId,
              agent.org_id,
              { kind: 'system' },
              'system',
              `Declared a repeat of request ${input.repeatOf.id.slice(0, 8)}: ${input.repeatOf.summary.replace(/\s+/g, ' ').slice(0, 200)}. If this workstation remembers your yes, that approved job runs as approved.`,
              { repeatOf: input.repeatOf.id },
            ),
          ]
        : []),
    ],
    { tx },
  );
  return { requestId, threadId: requestId };
}

/**
 * Every id a caller names in the request context must be something this user may see; anything else is a plain 404
 * (ids of other organizations or projects never leak their existence).
 */
async function assertContextVisible(
  tx: Tx,
  userId: string,
  c: DevOpsRequestContext | undefined,
): Promise<void> {
  if (!c) return;
  if (c.workstationId) {
    const w = await one(tx, `SELECT 1 FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`, [
      c.workstationId,
      userId,
    ]);
    if (!w) throw notFound('computer not found');
  }
  if (c.projectId) await loadVisibleProject(tx, userId, c.projectId, { allowInterest: true });
  if (c.cardId) await loadVisibleCard(tx, userId, c.cardId);
  if (c.repoId) {
    const r = await one<{ project_id: string }>(tx, 'SELECT project_id FROM project_repos WHERE id=$1', [
      c.repoId,
    ]);
    if (!r) throw notFound('repository not found');
    try {
      await loadVisibleProject(tx, userId, r.project_id, { allowInterest: true });
    } catch {
      throw notFound('repository not found');
    }
  }
  if (c.deskItemId) {
    const d = await one(tx, `SELECT 1 FROM desk_items d WHERE d.id=$2 AND ${DESK_VISIBLE}`, [
      userId,
      c.deskItemId,
    ]);
    if (!d) throw notFound('desk item not found');
  }
}

export async function createDevOpsRequest(
  ctx: Ctx,
  user: AuthSession['user'],
  org: { id: string },
  req: CreateDevOpsRequest,
): Promise<string> {
  // a bootstrap request names a failed step; only the Start the project page files it (one open request per step)
  if (req.context?.requestKind === 'bootstrap')
    throw badRequest('bootstrap_kind', 'bootstrap requests are asked from the Start the project page');
  return withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(tx, `SELECT user_id FROM workstations WHERE id=$1 AND status='active'`, [
      req.workstationId,
    ]);
    if (!ws || ws.user_id !== user.id) {
      // an unpaired computer that still deploys a place of this person: say what to do instead of a bare 404
      const lost = await one(
        tx,
        `SELECT t.name FROM deploy_targets t JOIN workstations w ON w.id = t.workstation_id
          WHERE t.workstation_id=$1 AND w.user_id=$2 AND w.status <> 'active' AND t.removed_at IS NULL
            AND ($3::uuid IS NULL OR t.project_id = $3::uuid)
          ORDER BY lower(t.name) LIMIT 1`,
        [req.workstationId, user.id, req.context?.projectId ?? null],
      );
      if (lost) throw conflict(COMPUTER_REMOVED, computerRemovedMessage(lost.name));
      throw notFound('computer not found');
    }
    const card = req.cardId ? (await loadVisibleCard(tx, user.id, req.cardId)).card : undefined;
    await assertContextVisible(tx, user.id, req.context);
    const { requestId } = await createDevOpsRequestIn(ctx, tx, {
      orgId: card?.org_id ?? org.id,
      workstationId: req.workstationId,
      summary: req.summary,
      requestedBy: { kind: 'user', id: user.id, name: user.displayName },
      cardId: req.cardId,
      ...(req.origin ? { origin: req.origin } : {}),
      ...(req.context ? { context: req.context } : {}),
    });
    return requestId;
  });
}

const REQUEST_SQL = `SELECT r.*, w.name AS workstation_name, a.name AS agent_name, c.ref AS card_ref,
   a.status AS agent_status, w.status AS workstation_status,
   (SELECT e.id FROM run_environments e WHERE e.devops_request_id = r.id LIMIT 1) AS env_id
   FROM devops_requests r JOIN workstations w ON w.id = r.workstation_id
   JOIN agents a ON a.id = r.devops_agent_id LEFT JOIN cards c ON c.id = r.card_id`;

/** Requests the user may see: on their own workstations, or in organizations they own or administer (G-Q8). */
const VISIBLE_SQL = `(w.user_id = $1 OR EXISTS (SELECT 1 FROM org_members om WHERE om.user_id = $1 AND om.org_id = r.org_id
   AND om.status = 'active' AND om.role IN ('owner','admin')))`;

/** Why a failed or cancelled request cannot be retried from here (null: it can). */
export function retryBlockedReason(r: Row): string | null {
  if (r.origin === 'conflict')
    return 'The card starts its own attempts at a merge conflict; use the card page.';
  if (r.hygiene) return 'Hygiene runs are scheduled; use "Run hygiene now" on the workstation.';
  if (r.env_id) return 'Use "Try again" on the run environment.';
  if (r.agent_status && r.agent_status !== 'active')
    return 'The DevOps engineer of this request is retired; ask again from the workstation page.';
  if (r.workstation_status && r.workstation_status !== 'active')
    return 'This workstation is not active; ask again from the workstation page.';
  return null;
}

/** The kinds the DevOps shift may not close as no longer needed (null: it may; a bootstrap step may have passed meanwhile). */
const NOT_NEEDED_LABEL: Record<DevOpsRequestKind, string | null> = {
  run: null,
  recipe: null,
  run_scan: 'scan',
  deploy_scan: 'scan',
  bootstrap: null,
};

/**
 * Why a request may not be closed as "no longer needed" by the DevOps shift itself: the kinds Retry refuses (conflict,
 * hygiene, run environment) and the read-only scans. Null: it may close.
 */
export function notNeededRefusal(r: Row, requestKind: string | undefined, hasEnv: boolean): string | null {
  const known = asDevopsRequestKind(requestKind);
  const kind =
    r.origin === 'conflict'
      ? 'merge conflict'
      : r.hygiene
        ? 'hygiene run'
        : hasEnv
          ? 'run environment'
          : known
            ? NOT_NEEDED_LABEL[known]
            : null;
  if (!kind) return null;
  return `This request cannot be closed as no longer needed (${kind}); finish it with \`aom devops-done\` instead.`;
}

/** Whether the runner of the workstation reports this request as held for a local yes right now. */
function isHeld(ctx: Ctx, r: Row): boolean {
  const items = ctx.services.runners.get(r.workstation_id)?.heldItems ?? [];
  return items.some((h) => h.requestId === r.id || (r.shift_id && h.shiftId === r.shift_id));
}

// The viewer is always someone who may act: VISIBLE_SQL is the same set as the rights to cancel and retry.
function toRequestDto(r: Row, held = false): DevOpsRequestDto {
  const ap = r.approval as {
    deskItemId: string;
    action: string;
    reason: string;
    commands: string[];
    resolution: 'approved' | 'rejected' | 'cancelled' | null;
    managerApproved?: boolean;
    workstationUserAgreed?: boolean;
  } | null;
  return {
    id: r.id,
    workstationId: r.workstation_id,
    workstationName: r.workstation_name,
    devopsAgentId: r.devops_agent_id,
    devopsAgentName: r.agent_name,
    threadId: r.thread_id,
    requestedBy: { kind: r.requested_by_kind, id: r.requested_by_id, name: r.requested_by_name ?? undefined },
    cardId: r.card_id,
    cardRef: r.card_ref,
    summary: r.summary,
    status: r.status,
    approval: ap
      ? {
          deskItemId: ap.deskItemId,
          action: ap.action,
          reason: ap.reason,
          commands: ap.commands ?? [],
          resolution: ap.resolution ?? null,
          ...(ap.managerApproved ? { managerApproved: true } : {}),
          ...(ap.workstationUserAgreed ? { workstationUserAgreed: true } : {}),
        }
      : null,
    resultSummary: r.result_summary,
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at) as string,
    attempt: r.attempt ?? 1,
    cancelled:
      r.status === 'cancelled' && r.cancelled_at
        ? {
            byName: r.cancelled_by_name ?? 'someone',
            at: iso(r.cancelled_at) as string,
            source: r.cancel_source ?? 'workstation',
            reason: r.cancel_reason ?? null,
          }
        : null,
    closedByAda: r.ada_closed_at
      ? {
          at: iso(r.ada_closed_at) as string,
          outcome: r.ada_close_outcome,
          note: r.ada_close_note ?? '',
          byName: r.ada_close_by_name ?? 'Ada',
        }
      : null,
    ...(Array.isArray(r.ada_repairs) && r.ada_repairs.length
      ? {
          repairs: (r.ada_repairs as Array<Record<string, unknown>>).map((x) => ({
            ref: String(x.ref),
            at: iso(x.at as string) as string,
            action: String(x.action),
            ground: x.ground as 'stuck' | 'offline' | 'devops_problem',
            why: String(x.why ?? ''),
            ...(x.decision ? { decision: x.decision as 'done' } : {}),
            ...(x.report ? { report: String(x.report) } : {}),
          })),
        }
      : {}),
    held,
    // Queued and next to start, but its workstation is at its shift limit (absent otherwise, never null).
    ...(r.status === 'queued' && r.wait_reason === 'shift_limit' && r.wait_since
      ? { wait: { reason: 'shift_limit' as const, since: iso(r.wait_since) as string } }
      : {}),
    actions: {
      cancel: (DEVOPS_REQUEST_OPEN as readonly string[]).includes(r.status),
      retry: (r.status === 'failed' || r.status === 'cancelled') && retryBlockedReason(r) === null,
      retryBlocked: r.status === 'failed' || r.status === 'cancelled' ? retryBlockedReason(r) : null,
    },
  };
}

/** Requests on the user's own workstations (newest first): the machine's user answers for them. */
export async function listDevOpsRequests(
  ctx: Ctx,
  userId: string,
  filter: { workstationId?: string; status?: string; cardId?: string } = {},
): Promise<DevOpsRequestDto[]> {
  const r = await rows(
    ctx.pool,
    `${REQUEST_SQL} WHERE ${VISIBLE_SQL} AND ($2::uuid IS NULL OR r.workstation_id = $2) AND ($3::text IS NULL OR r.status = $3)
      AND ($4::uuid IS NULL OR r.card_id = $4
           OR EXISTS (SELECT 1 FROM cards pc WHERE pc.id = $4 AND pc.parked_request_id = r.id))
      ORDER BY r.created_at DESC, r.id DESC LIMIT 200`,
    [userId, filter.workstationId ?? null, filter.status ?? null, filter.cardId ?? null],
  );
  return r.map((x) => toRequestDto(x, isHeld(ctx, x)));
}

export async function getDevOpsRequest(ctx: Ctx, userId: string, id: string): Promise<DevOpsRequestDetail> {
  const r = await one(ctx.pool, `${REQUEST_SQL} WHERE r.id = $1 AND ${VISIBLE_SQL.replaceAll('$1', '$2')}`, [
    id,
    userId,
  ]);
  if (!r) throw notFound('request not found');
  const messages = await rows(
    ctx.pool,
    `SELECT m.*, u.display_name AS user_name, a.name AS agent_name FROM thread_messages m
       LEFT JOIN users u ON u.id = m.author_user_id LEFT JOIN agents a ON a.id = m.author_agent_id
      WHERE m.thread_id = $1 ORDER BY m.created_at, m.event_seq`,
    [r.thread_id],
  );
  const changes = await rows(
    ctx.pool,
    'SELECT * FROM environment_changes WHERE request_id=$1 ORDER BY created_at, id',
    [id],
  );
  return {
    request: toRequestDto(r, isHeld(ctx, r)),
    messages: messages.map((m) => ({
      id: m.id,
      authorKind: m.author_kind,
      authorName: m.user_name ?? m.agent_name ?? 'system',
      kind: m.kind,
      body: m.body,
      data: m.data ?? {},
      createdAt: iso(m.created_at) as string,
    })),
    changes: changes.map((c) => ({
      id: c.id,
      summary: c.summary,
      commands: c.commands,
      createdAt: iso(c.created_at) as string,
    })),
  };
}

// ------------------------------------------------------------------------------------------ access

export async function patchDevOpsAccess(
  ctx: Ctx,
  user: AuthSession['user'],
  workstationId: string,
  patch: PatchDevOpsAccessRequest,
): Promise<DevOpsAccess> {
  return withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(
      tx,
      `SELECT user_id, devops_access FROM workstations WHERE id=$1 AND status='active'`,
      [workstationId],
    );
    if (!ws || ws.user_id !== user.id) throw notFound('computer not found');
    // 1.10.0: the runner has no root path any more (no sudo grant, no stored sudo password).
    if (patch.sudo === true)
      throw badRequest(
        'sudo_removed',
        'sudo for the DevOps engineer was removed: setup installs the baseline once, DevOps installs stack tools in the home folder of the Guildwise app, and other system packages are installed by the computer’s owner',
      );
    const access = DevOpsAccessSchema.parse({ ...(ws.devops_access ?? {}), ...patch, sudo: false });
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(workstationId),
          event: { type: 'DevOpsAccessChanged', payload: { workstationId, access, changedBy: user.id } },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
    // Check that the ticked rights are real on the machine, and retry environments that waited for them.
    await afterAccessChangedIn(ctx, tx, workstationId, access);
    await resumeBlockedDevopsIn(ctx, tx, workstationId, access);
    return access;
  }).then((access) => {
    deliver(ctx, [workstationId]);
    ctx.services.dispatcher.trigger();
    return access;
  });
}

/**
 * UAT 1.10.0 finding 3: the workstation's own runner reports the local "may install tools" choice (the installer's
 * screen, `guildwise-runner devops install on|off`, Approvals on this computer). The person at the machine decided it,
 * so the workstation's "Install packages and tools" switch follows; requests that waited for it resume.
 */
export async function applyLocalInstallChoice(
  ctx: Ctx,
  workstationId: string,
  on: boolean,
): Promise<boolean> {
  const changed = await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(
      tx,
      `SELECT user_id, devops_access FROM workstations WHERE id=$1 AND status='active' FOR UPDATE`,
      [workstationId],
    );
    if (!ws) return false;
    const before = DevOpsAccessSchema.parse(ws.devops_access ?? {});
    if (before.allowInstall === on) return false;
    const access = DevOpsAccessSchema.parse({ ...before, allowInstall: on, sudo: false });
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(workstationId),
          event: {
            type: 'DevOpsAccessChanged',
            payload: { workstationId, access, changedBy: ws.user_id as string },
          },
          actor: { kind: 'runner', id: workstationId },
          scope: userScope(ws.user_id as string),
        },
      ],
      { tx },
    );
    await afterAccessChangedIn(ctx, tx, workstationId, access);
    await resumeBlockedDevopsIn(ctx, tx, workstationId, access);
    return true;
  });
  if (changed) {
    deliver(ctx, [workstationId]);
    ctx.services.dispatcher.trigger();
  }
  return changed;
}

/**
 * Requests of this workstation that wait for a switch (UAT 1.10.0 finding 3) resume once that switch is on: the request
 * goes back to the queue (never as an approval: REVIEW B1), its Desk item is closed, and the thread says why.
 */
export async function resumeBlockedDevopsIn(
  ctx: Ctx,
  tx: Tx,
  workstationId: string,
  access: DevOpsAccess,
  opts: { exceptRequestId?: string; answeredDeskItemId?: string } = {},
): Promise<void> {
  const waiting = await rows(
    tx,
    `SELECT r.id, r.org_id, r.thread_id, r.approval, w.user_id AS ws_user_id
       FROM devops_requests r JOIN workstations w ON w.id = r.workstation_id
      WHERE r.workstation_id=$1 AND r.status='needs_approval' AND r.approval->>'blockedBy' IS NOT NULL
        AND r.approval->>'resolution' IS NULL
      FOR UPDATE OF r`,
    [workstationId],
  );
  // the items the resumed requests leave, settled once every resume is applied (a request that did not resume keeps it)
  const left = new Map<string, { wsUserId: string; note: string }>();
  for (const r of waiting) {
    if (r.id === opts.exceptRequestId) continue;
    const ap = r.approval as { deskItemId: string; blockedBy: DevopsSwitch; alwaysPath?: string };
    // gate-fixes-5: a paths request resumes only when ITS folder is allowed now, never because another one is
    if (!devopsSwitchOn(access, ap.blockedBy, ap.alwaysPath)) continue;
    // Rework 1 (REVIEW B1): a re-queue, NOT an approval. Nobody saw the action or the commands the agent named, so the
    // next shift gets no "the manager approved" text; it works within its now wider access and asks again if needed.
    const note = `"${DEVOPS_SWITCH_LABEL[ap.blockedBy]}" was turned on for this computer; the request is back in the queue. Nothing it asked for was approved: anything outside the access still needs your yes.`;
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(r.id as string),
          event: {
            type: 'DevOpsRequestRequeued',
            payload: { requestId: r.id as string, reason: 'switch_on' },
          },
          actor: SYSTEM_ACTOR,
          scope: orgScope(r.org_id as string),
        },
        threadMessage(r.thread_id as string, r.org_id as string, { kind: 'system' }, 'system', note),
      ],
      { tx },
    );
    if (ap.deskItemId && !left.has(ap.deskItemId))
      left.set(ap.deskItemId, { wsUserId: r.ws_user_id as string, note });
  }
  for (const [deskItemId, { wsUserId, note }] of left) {
    // the item being answered is closed by its answerer, once, with the answer
    if (deskItemId === opts.answeredDeskItemId) continue;
    await settleSwitchItem(ctx, tx, deskItemId, { userId: wsUserId }, note);
  }
}

/** The Desk text of a request blocked by a switch: which switch, where to turn it on, and the local route. */
export function blockedText(
  sw: DevopsSwitch,
  workstationName: string,
  agentName: string,
  command: string | null,
  ask?: {
    command: string;
    alwaysOffered: boolean;
    alwaysPath?: string;
    onceOffered?: false;
    /** gate-fixes-5 (S2): the folder the outer box opens for writing on a yes. */
    grantFolder?: string;
    /** gate-fixes-5 (req 4): the runner's reason "Always" is not offered. */
    alwaysRefusal?: string;
  },
): { title: string; body: string } {
  const label = DEVOPS_SWITCH_LABEL[sw];
  // gate-fixes-1 F3: the runner opens Docker for a boxed request only through the switch (never for one command)
  if (ask && ask.onceOffered === false && sw === 'allowDocker')
    return {
      title: `DevOps wants Docker; Docker is off for ${workstationName}`,
      body: [
        `${agentName} wants to run this on ${workstationName}:`,
        ask.command,
        `Docker is off for ${workstationName}. Turn it on to let this request use Docker through the Guildwise app's gatekeeper.`,
        'Turn on Docker turns "Docker" on for this computer; the request then continues by itself. A single command cannot be allowed: Docker access is the whole gatekeeper, not one command.',
        'If you do not want this, press Cancel (or Reject) here.',
      ].join('\n\n'),
    };
  // runner-authority-fixes T10: the guard refused this exact command; the owner allows it once or always
  if (ask) {
    const off = {
      allowInstall: 'installs are off',
      allowDocker: 'Docker is off',
      allowedPaths: 'writing there is off',
    }[sw];
    return {
      title: `DevOps wants to run ${ask.command}; ${off} on this computer`,
      body: [
        `${agentName} wants to run this on ${workstationName}:`,
        ask.command,
        `"${label}" is off for this computer, so the Guildwise app stopped it.`,
        sw === 'allowedPaths' && ask.grantFolder
          ? `Allow once opens ${ask.grantFolder} for writing for this request (created if missing): anything DevOps runs in that request can write there.${ask.alwaysOffered ? ` Always opens it for every DevOps request on this computer.` : ''}`
          : ask.alwaysOffered
            ? `Allow once runs exactly this command for this request. Always allow also turns "${label}" on${ask.alwaysPath ? ` for ${ask.alwaysPath}` : ''} for this computer.`
            : 'Allow once runs exactly this command for this request.',
        ...(ask.alwaysOffered
          ? []
          : [
              ask.alwaysRefusal
                ? `It cannot be allowed always: ${ask.alwaysRefusal}.`
                : 'It cannot be allowed always: the folder is, or holds, something sensitive (the home folder, credentials or settings).',
            ]),
        'Your yes never opens the card folders, the approval settings, secrets or protected branches.',
        'If you do not want this, press Cancel (or Reject) here.',
      ].join('\n\n'),
    };
  }
  return {
    title: `DevOps is waiting: "${label}" is off on ${workstationName}`,
    body: [
      `${agentName} needs "${label}" for this request, and that switch is off for the computer ${workstationName}. The request waits (nothing is retried) and continues by itself once the switch is on.`,
      `Turn it on: Computers page, ${workstationName}, DevOps engineer, tick "${label}".`,
      ...(command && sw === 'allowInstall'
        ? [
            'Or on the computer itself: paste the command shown with this item, or use Approvals on this computer.',
          ]
        : []),
      'If you do not want this, press Cancel (or Reject) here.',
    ].join('\n\n'),
  };
}

// ---------------------------------------------------------------------------------------- shared switch item (A12.3)

/**
 * The subject of the Desk item of a request blocked by a switch: one item per (workstation, switch, folder). A paths
 * request with no folder to name (neither `alwaysPath` nor `grantFolder`) has only "Allow once" for its own command, so
 * its key is the request and nothing else attaches to it.
 */
export function switchSubjectKey(
  workstationId: string,
  sw: DevopsSwitch,
  o: { alwaysPath?: string | undefined; grantFolder?: string | undefined; requestId: string },
): string {
  let folder = '-';
  if (sw === 'allowedPaths') {
    const raw = (o.alwaysPath ?? o.grantFolder ?? '').trim().replace(/\/+$/, '');
    folder = raw || o.requestId;
    if (folder.length > 120) folder = createHash('sha256').update(folder).digest('hex').slice(0, 16);
  }
  return `devops_switch:${workstationId}:${sw}:${folder}`;
}

/** The requests attached to the switch item `$1` (its primary included): waiting on a switch, not answered. */
const ATTACHED = `r.approval->>'deskItemId' = $1 AND r.status='needs_approval'
  AND r.approval->>'blockedBy' IS NOT NULL AND r.approval->>'resolution' IS NULL`;

/** The requests that wait on this switch item, oldest first, apart from `exceptRequestId`. */
async function requestsOnItem(tx: Tx, deskItemId: string, exceptRequestId: string): Promise<Row[]> {
  return rows(
    tx,
    `SELECT r.* FROM devops_requests r
      WHERE ${ATTACHED} AND r.id <> $2
      ORDER BY r.created_at, r.id FOR UPDATE OF r`,
    [deskItemId, exceptRequestId],
  );
}

/**
 * Works a switch item's count out again from the requests still attached (its primary included), minus `leaving`
 * (requests whose leave is not applied yet). Up: DeskItemRepeated; down: DeskItemRecounted; never below 1. Returns the
 * number attached (0: the caller closes the item).
 */
export async function recountSwitchItem(
  ctx: Ctx,
  tx: Tx,
  deskItemId: string,
  leaving: readonly string[] = [],
): Promise<number> {
  const item = await one(
    tx,
    `SELECT org_id, repeat_count, data FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`,
    [deskItemId],
  );
  if (!(item?.data as { devopsSwitch?: string } | null | undefined)?.devopsSwitch) return 0;
  const counted = await one(
    tx,
    `SELECT count(*)::int AS n FROM devops_requests r WHERE ${ATTACHED} AND NOT (r.id::text = ANY($2::text[]))`,
    [deskItemId, [...leaving]],
  );
  const n = Number(counted?.n ?? 0);
  const current = Number(item?.repeat_count ?? 1);
  if (n === 0 || n === current) return n;
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event:
          n > current
            ? { type: 'DeskItemRepeated' as const, payload: { deskItemId, count: n } }
            : { type: 'DeskItemRecounted' as const, payload: { deskItemId, count: n } },
        actor: SYSTEM_ACTOR,
        scope: orgScope(item?.org_id as string),
      },
    ],
    { tx },
  );
  return n;
}

/**
 * Requests left a switch item without answering it (resumed, failed, withdrawn, retired): recount; nobody left: close;
 * the primary left: hand the item to the oldest waiting request, then close; else keep it open with the new count.
 */
export async function settleSwitchItem(
  ctx: Ctx,
  tx: Tx,
  deskItemId: string,
  by: { userId: string },
  note: string,
  leaving: readonly string[] = [],
): Promise<'closed' | 'kept'> {
  const item = await one(tx, `SELECT data FROM desk_items WHERE id=$1 AND status='open'`, [deskItemId]);
  if (!item) return 'closed';
  const primary = (item.data as { requestId?: string } | null)?.requestId;
  const n = await recountSwitchItem(ctx, tx, deskItemId, leaving);
  if (n === 0) {
    await closeDeskItemIn(ctx, tx, deskItemId, by, 'acknowledged', note);
    return 'closed';
  }
  const primaryStays =
    !!primary &&
    !leaving.includes(primary) &&
    !!(await one(tx, `SELECT 1 FROM devops_requests r WHERE ${ATTACHED} AND r.id=$2`, [deskItemId, primary]));
  if (primaryStays) return 'kept';
  await handOverSwitchItem(ctx, tx, deskItemId, primary ?? '');
  await closeDeskItemIn(ctx, tx, deskItemId, by, 'acknowledged', note);
  return 'closed';
}

/** After requests of this workstation were failed (retire, unpair, serving off): settle each of its open switch items. */
export async function settleSwitchItemsOn(
  ctx: Ctx,
  tx: Tx,
  workstationId: string,
  by: { userId: string },
  note: string,
): Promise<void> {
  const items = await rows(
    tx,
    `SELECT id FROM desk_items
      WHERE status='open' AND kind='approval' AND subkind='devops'
        AND data->>'workstationId' = $1 AND data ? 'devopsSwitch'
      ORDER BY created_at, id`,
    [workstationId],
  );
  for (const it of items) await settleSwitchItem(ctx, tx, it.id as string, by, note);
}

/**
 * "Allow once" or a rejection answered the item's primary request: the item closes with that answer, so the next request
 * that waits on the same switch gets a fresh item of its own (its own exact command and buttons); the rest follow it.
 * Returns the new item id, or null when nobody else waits.
 */
export async function handOverSwitchItem(
  ctx: Ctx,
  tx: Tx,
  deskItemId: string,
  answeredRequestId: string,
): Promise<string | null> {
  const waiting = await requestsOnItem(tx, deskItemId, answeredRequestId);
  if (!waiting.length) return null;
  const old = await one(
    tx,
    'SELECT org_id, data, subject_key, addressee_user_id FROM desk_items WHERE id=$1',
    [deskItemId],
  );
  if (!old?.data?.devopsSwitch) return null;
  const next = waiting[0] as Row;
  const d = old.data as Record<string, any>;
  const sw = d.devopsSwitch as DevopsSwitch;
  const ap = next.approval as {
    commands?: string[];
    onceOffered?: boolean;
    alwaysPath?: string;
  };
  const agentRow = await one(tx, 'SELECT name FROM agents WHERE id=$1', [next.devops_agent_id]);
  const exact = ap.commands?.[0];
  const onceOffered = !!exact && ap.onceOffered !== false;
  const alwaysPath = ap.alwaysPath;
  const grantFolder = d.grantFolder as string | undefined; // same subject key, so the same folder
  const text = blockedText(
    sw,
    String(d.workstationName ?? 'this computer'),
    String(agentRow?.name ?? 'The DevOps engineer'),
    (d.command as string | undefined) ?? null,
    exact
      ? {
          command: (ap.commands?.length ?? 0) > 1 ? (ap.commands as string[]).join('\n') : exact,
          alwaysOffered: sw !== 'allowedPaths' || !!alwaysPath,
          ...(alwaysPath ? { alwaysPath } : {}),
          ...(onceOffered ? {} : { onceOffered: false as const }),
          ...(grantFolder ? { grantFolder } : {}),
          ...(!alwaysPath && d.alwaysRefusal ? { alwaysRefusal: d.alwaysRefusal as string } : {}),
        }
      : undefined,
  );
  const { deskItemId: newId } = await raiseDeskItem(ctx, tx, {
    kind: 'approval',
    subkind: 'devops',
    subjectKey: old.subject_key as string,
    title: text.title,
    body: text.body,
    pinned: true,
    blocking: true,
    orgId: old.org_id as string,
    routeToUserId: old.addressee_user_id as string,
    context: { requestId: next.id, workstationId: d.workstationId, blockedBy: sw },
    data: (() => {
      const { exactCommand: _stale, ...rest } = d;
      return {
        ...rest,
        requestId: next.id,
        devopsRequestId: next.id,
        allowOnce: onceOffered,
        allowAlways: sw !== 'allowedPaths' || !!alwaysPath,
        ...(alwaysPath ? { alwaysPath } : {}),
        ...(exact ? { exactCommand: exact } : {}),
      };
    })(),
  });
  const events: AppendInput[] = waiting.map((w) => ({
    streamId: streamId.thread(w.id as string),
    event: {
      type: 'DevOpsApprovalItemMoved' as const,
      payload: { requestId: w.id as string, deskItemId: newId },
    },
    actor: SYSTEM_ACTOR,
    scope: orgScope(w.org_id as string),
  }));
  await ctx.store.append(events, { tx });
  await recountSwitchItem(ctx, tx, newId);
  return newId;
}

/**
 * What becomes of a Desk item when `requestId` leaves it without an answer: 'close' for an item of its own, for a shared
 * switch item nobody else waits on, or for a shared item it was the primary of (handed to the next request first);
 * 'keep' when other requests still wait on a shared item it is only attached to.
 */
export async function switchItemOnLeave(
  ctx: Ctx,
  tx: Tx,
  deskItemId: string,
  requestId: string,
): Promise<'close' | 'keep'> {
  const item = await one(tx, `SELECT data FROM desk_items WHERE id=$1 AND status='open'`, [deskItemId]);
  const data = item?.data as { devopsSwitch?: string; requestId?: string } | null | undefined;
  if (!data?.devopsSwitch) return 'close';
  const others = await requestsOnItem(tx, deskItemId, requestId);
  if (!others.length) return 'close';
  if (data.requestId !== requestId) {
    // the leave itself is appended by the caller afterwards, so it is counted out here
    await recountSwitchItem(ctx, tx, deskItemId, [requestId]);
    return 'keep';
  }
  await handOverSwitchItem(ctx, tx, deskItemId, requestId);
  return 'close';
}

/**
 * A request that waits on a switch item leaves it without an answer (cancelled, failed, removed): the item stays open
 * while other requests still wait on it, goes to the next one when the leaving request was its primary, and closes when
 * nobody else waits.
 */
export async function releaseSwitchItem(
  ctx: Ctx,
  tx: Tx,
  requestId: string,
  by: { userId: string },
  note: string,
): Promise<void> {
  const r = await one(tx, 'SELECT approval FROM devops_requests WHERE id=$1', [requestId]);
  const deskItemId = (r?.approval as { deskItemId?: string } | null)?.deskItemId;
  if (!deskItemId) return;
  await settleSwitchItem(ctx, tx, deskItemId, by, note, [requestId]);
}

// ---------------------------------------------------------------------------------------- approval

/**
 * An Owner or Admin of the request's organization, or the workstation's own user, answers a DevOps approval. Called by
 * the M3 endpoint and by the M2 desk resolve for `subkind 'devops'` (see desk-port.ts).
 *
 * G-Q8 (two parties): the approver must be an Owner/Admin, and the workstation's own user must be that approver or
 * agree. When they are different people the request waits until both said yes; either one rejecting ends it. The desk
 * item stays open until the second answer.
 */
export async function resolveDevOpsApproval(
  ctx: Ctx,
  user: AuthSession['user'],
  requestId: string,
  resolution: 'approved' | 'rejected',
  note?: string,
  scope?: 'once' | 'always',
  involvement?: { level: string; kind: string },
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await resolveDevOpsApprovalIn(ctx, tx, user, requestId, resolution, note, scope, involvement);
    if (r.final)
      await closeDeskItemIn(
        ctx,
        tx,
        r.deskItemId,
        { userId: user.id },
        resolution,
        note,
        r.always ? { scope: 'always' } : undefined,
      );
  });
  ctx.services.dispatcher.trigger();
}

/**
 * Same inside the caller's append transaction (the desk resolve path). `final` is false when only one of the two
 * parties has said yes so far (the desk item must stay open).
 */
export async function resolveDevOpsApprovalIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  requestId: string,
  resolution: 'approved' | 'rejected',
  note?: string,
  scope?: 'once' | 'always',
  involvement?: { level: string; kind: string },
): Promise<{ deskItemId: string; final: boolean; always: boolean }> {
  const r = await one(
    tx,
    `SELECT r.*, w.user_id AS ws_user_id FROM devops_requests r JOIN workstations w ON w.id = r.workstation_id
      WHERE r.id=$1 FOR UPDATE OF r`,
    [requestId],
  );
  if (!r) throw notFound('request not found');
  const isWsUser = r.ws_user_id === user.id;
  const isManager = isOrgManager({ orgRole: await orgRoleOf(tx, user.id, r.org_id) });
  if (!isWsUser && !isManager) throw notFound('request not found');
  const ap = r.approval as {
    deskItemId: string;
    resolution: string | null;
    managerApproved?: boolean;
    workstationUserAgreed?: boolean;
  } | null;
  if (r.status !== 'needs_approval' || !ap || ap.resolution)
    throw conflict('not_awaiting_approval', 'this request is not waiting for approval');
  if ((ap as { question?: boolean }).question)
    throw conflict('is_question', 'the DevOps engineer asked a question: answer it on the desk');
  // runner-authority-fixes T10 (D5): a request blocked by a switch is allowed once (the exact command, for this request:
  // the guard lifts only the switch rules for it) or always (the switch is turned on as well). "Always" is offered for
  // paths only for the folder the runner said may be allowed for good.
  const blockedBy = (ap as { blockedBy?: DevopsSwitch }).blockedBy;
  const alwaysPath = (ap as { alwaysPath?: string }).alwaysPath;
  // gate-fixes-1 R3-S1: where only the switch helps, a yes must turn it on ("once", or no scope, opens nothing); a
  // rejection still passes
  if (
    resolution === 'approved' &&
    scope !== 'always' &&
    (ap as { onceOffered?: boolean }).onceOffered === false
  )
    throw conflict(
      'once_not_offered',
      'this request can only continue with the switch turned on (Turn on Docker): allowing a single command cannot open it',
    );
  if (scope === 'always' && !blockedBy)
    throw conflict('always_not_offered', 'only a request blocked by a switch can be allowed always');
  if (scope === 'always' && blockedBy === 'allowedPaths' && !alwaysPath)
    throw conflict(
      'always_not_offered',
      'this folder can only be allowed once (it is, or holds, a sensitive folder such as the home folder, credentials or settings)',
    );

  const message = (text: string, data?: Record<string, unknown>) =>
    threadMessage(r.thread_id, r.org_id, { kind: 'user', userId: user.id }, 'answer', text, data);
  if (resolution === 'approved') {
    const managerOk = ap.managerApproved === true || isManager;
    const wsOk = ap.workstationUserAgreed === true || isWsUser;
    if (!(managerOk && wsOk)) {
      // Only one party so far: record it and wait for the other.
      const party = isManager ? 'manager' : 'workstation_user';
      const already = party === 'manager' ? ap.managerApproved : ap.workstationUserAgreed;
      if (already)
        throw conflict('already_agreed', 'you already approved this; waiting for the other person');
      await ctx.store.append(
        [
          {
            streamId: streamId.thread(requestId),
            event: {
              type: 'DevOpsApprovalAgreed',
              payload: {
                requestId,
                deskItemId: ap.deskItemId,
                party,
                by: user.id,
                ...(scope === 'always' && blockedBy ? { always: true } : {}),
              },
            },
            actor: userActor(user.id),
            scope: orgScope(r.org_id),
          },
          message(
            party === 'manager'
              ? `Approved by an Owner/Admin${note ? `: ${note}` : ''}. Waiting for the person whose computer it is to agree, because it is their machine.`
              : `The person whose computer it is agrees${note ? `: ${note}` : ''}. Waiting for an Owner or Admin to approve.`,
            { agreed: party },
          ),
        ],
        { tx },
      );
      return { deskItemId: ap.deskItemId, final: false, always: false };
    }
  }
  // T10: "Always allow": the switch goes on for this workstation only when every required approver chose it (G-Q8): a
  // party that agreed earlier with "once" makes the result "Allow once"
  const apAlways = ap as { managerAlways?: boolean; workstationUserAlways?: boolean };
  const earlierOnce =
    (ap.managerApproved === true && !isManager && apAlways.managerAlways !== true) ||
    (ap.workstationUserAgreed === true && !isWsUser && apAlways.workstationUserAlways !== true);
  // true only when the switch goes on in this answer ("Always" took effect)
  let always = false;
  if (resolution === 'approved' && scope === 'always' && blockedBy && !earlierOnce) {
    const wsRow = await one(tx, 'SELECT devops_access FROM workstations WHERE id=$1 FOR UPDATE', [
      r.workstation_id,
    ]);
    const before = DevOpsAccessSchema.parse(wsRow?.devops_access ?? {});
    const access = DevOpsAccessSchema.parse({
      ...before,
      ...(blockedBy === 'allowInstall' ? { allowInstall: true } : {}),
      ...(blockedBy === 'allowDocker' ? { allowDocker: true } : {}),
      ...(blockedBy === 'allowedPaths' && alwaysPath
        ? { allowedPaths: [...new Set([...before.allowedPaths, alwaysPath])] }
        : {}),
      sudo: false,
    });
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(r.workstation_id),
          event: {
            type: 'DevOpsAccessChanged',
            payload: { workstationId: r.workstation_id, access, changedBy: user.id },
          },
          actor: userActor(user.id),
          scope: userScope(r.ws_user_id),
        },
      ],
      { tx },
    );
    await afterAccessChangedIn(ctx, tx, r.workstation_id, access);
    // A12.3: the other requests that wait on the switch just turned on go on too (the answered one is approved below)
    await resumeBlockedDevopsIn(ctx, tx, r.workstation_id, access, {
      exceptRequestId: requestId,
      answeredDeskItemId: ap.deskItemId,
    });
    always = true;
  }
  await ctx.store.append(
    [
      {
        streamId: streamId.thread(requestId),
        event: {
          type: 'DevOpsApprovalResolved',
          payload: {
            requestId,
            deskItemId: ap.deskItemId,
            resolution,
            resolvedBy: user.id,
            note,
            ...(involvement ? { involvement } : {}),
          },
        },
        actor: userActor(user.id),
        scope: orgScope(r.org_id),
      },
      message(
        `${involvement ? `${resolution === 'approved' ? 'Approved' : 'Rejected'} by Ada: your involvement level is ${involvement.level.replace('_', '-')} (DevOps work outside the private space: Ada decides)` : resolution === 'approved' ? 'Approved' : 'Rejected'}${note ? `: ${note}` : ''}`,
        { resolution, ...(involvement ? { involvement } : {}) },
      ),
      // The card's thread says it too, so the owner sees afterwards why nobody asked (requirement 6).
      ...(involvement && r.card_id
        ? await (async () => {
            const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [r.card_id]);
            const cmds = ((ap as { commands?: string[] }).commands ?? []).slice(0, 10);
            return cardThreadNote(
              card,
              `DevOps outside the private space ${resolution === 'approved' ? 'approved' : 'rejected'} by Ada: your involvement level is ${involvement.level.replace('_', '-')}.${cmds.length ? ` Commands: ${cmds.join('; ').slice(0, 500)}` : ''}`,
              { devopsRequestId: requestId, involvement },
            );
          })()
        : []),
    ],
    { tx },
  );
  // A12.3: the answered request was the primary of a shared switch item: the next one gets its own item
  if (blockedBy) await handOverSwitchItem(ctx, tx, ap.deskItemId, requestId);
  return { deskItemId: ap.deskItemId, final: true, always };
}

// ------------------------------------------------------------------------- reports of a DevOps shift

/** Terminal and non-terminal reports of a `devops` shift (`aom devops-done`, `aom devops-approval`, `aom comment`). */
/**
 * gate-fixes-3 (AC4, N1): every reported command equals (whitespace-normalized) one the request's resolved approval
 * approved. False for an empty list or no approved approval.
 */
export function repeatsApprovedCommands(approval: unknown, commands: readonly string[]): boolean {
  const ap = approval as { resolution?: unknown; commands?: unknown } | null | undefined;
  if (!ap || ap.resolution !== 'approved' || !Array.isArray(ap.commands)) return false;
  const norm = (c: string): string => c.trim().replace(/\s+/g, ' ');
  const approved = new Set(ap.commands.map((c) => norm(String(c))));
  const named = commands.map(norm).filter(Boolean);
  return named.length > 0 && named.every((c) => approved.has(c));
}

export async function applyDevopsReport(
  ctx: Ctx,
  tx: Tx,
  ws: WsRef,
  msg: RunnerToServerOf<'shift.report'>,
  shift: Row,
): Promise<ReportResult> {
  const req = await one(tx, 'SELECT * FROM devops_requests WHERE shift_id=$1 FOR UPDATE', [shift.id]);
  if (!req) return { accepted: false, error: 'this shift has no open DevOps request' };
  const report = msg.report;
  const scope = orgScope(req.org_id);
  const agent = { kind: 'agent' as const, agentId: shift.agent_id as string };

  if (report.kind === 'comment') {
    await ctx.store.append([threadMessage(req.thread_id, req.org_id, agent, 'comment', report.note)], { tx });
    return { accepted: true };
  }
  if (report.kind !== 'outcome') {
    return {
      accepted: false,
      error: `questions are not available in a DevOps shift; ask for approval with \`aom ${DEVOPS_OUTCOME_APPROVAL.replace('_', '-')}\` instead`,
    };
  }
  if (req.status !== 'running') {
    return {
      accepted: false,
      error: 'already reported: exactly one terminal report is accepted per shift (409)',
    };
  }

  if (report.outcomeId === DEVOPS_OUTCOME_DONE) {
    const data = DevopsDoneDataSchema.safeParse(report.data);
    if (!data.success) return { accepted: false, error: `invalid devops-done data: ${data.error.message}` };
    // GWP-164: the runner's measurement of what happened to a conflict resolution decides the status and wording
    const move = data.data.conflictMove;
    const result = conflictResult(data.data.summary, move);
    const alert: AppendInput[] = [];
    if (move && move.status !== 'applied') {
      const card = req.card_id
        ? await one<{ project_id: string; ref: string | null }>(
            tx,
            'SELECT project_id, ref FROM cards WHERE id=$1',
            [req.card_id],
          )
        : undefined;
      const projectId =
        card?.project_id ?? ((req.context ?? {}) as { projectId?: string }).projectId ?? undefined;
      const text = conflictSetAsideAlert(move, card?.ref ?? move.branch);
      const deskItemId = randomUUID();
      alert.push({
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: DESK_SUBKIND.conflictSetAside,
            title: text.title,
            body: text.body,
            options: [],
            blocking: false,
            pinned: true,
            ...(projectId ? { projectId } : {}),
            ...(req.card_id ? { cardId: req.card_id } : {}),
            affectedCardIds: req.card_id ? [req.card_id] : [],
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      });
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(ws.id),
          event: {
            type: 'EnvironmentChanged',
            payload: {
              changeId: randomUUID(),
              requestId: req.id,
              workstationId: ws.id,
              summary: result.summary,
              commands: data.data.commands,
            },
          },
          actor: agentActor(shift.agent_id),
          scope,
        },
        ...(data.data.hygiene
          ? await hygieneReportEvents(ctx, tx, req, shift.agent_id as string, data.data.hygiene)
          : []),
        threadMessage(
          req.thread_id,
          req.org_id,
          agent,
          'handoff',
          `${result.summary}${data.data.commands.length ? `\n\nCommands:\n${data.data.commands.map((c) => `- ${c}`).join('\n')}` : ''}`,
          { commands: data.data.commands },
        ),
        {
          streamId: streamId.thread(req.id),
          event: {
            type: 'DevOpsRequestCompleted',
            payload: {
              requestId: req.id,
              status: result.status,
              summary: result.summary,
              ...(move ? { conflictMove: move } : {}),
            },
          },
          actor: agentActor(shift.agent_id),
          scope,
        },
        ...alert,
      ],
      { tx },
    );
    return { accepted: true };
  }

  if (report.outcomeId === DEVOPS_OUTCOME_NOT_NEEDED) {
    const data = DevopsNotNeededDataSchema.safeParse(report.data);
    if (!data.success)
      return { accepted: false, error: `invalid devops-not-needed data: ${data.error.message}` };
    const kind = ((req.context ?? {}) as { requestKind?: string }).requestKind;
    const env = await one(tx, 'SELECT id FROM run_environments WHERE devops_request_id=$1 LIMIT 1', [req.id]);
    const why = notNeededRefusal(req, kind, env !== null && env !== undefined);
    if (why) return { accepted: false, error: why };
    const agentRow = await one(tx, 'SELECT name FROM agents WHERE id=$1', [shift.agent_id]);
    await cancelDevopsRequestIn(
      ctx,
      tx,
      req,
      { kind: 'system', name: String(agentRow?.name ?? 'The DevOps engineer') },
      'devops',
      {
        reason: 'no_longer_needed',
        note: data.data.checked.replace(/\s+/g, ' ').trim(),
        keepShiftId: shift.id,
      },
    );
    return { accepted: true };
  }

  if (report.outcomeId === DEVOPS_OUTCOME_APPROVAL) {
    const data = DevopsApprovalDataSchema.safeParse(report.data);
    if (!data.success)
      return { accepted: false, error: `invalid devops-approval data: ${data.error.message}` };
    const project = req.card_id
      ? await one<{ project_id: string }>(tx, 'SELECT project_id FROM cards WHERE id=$1', [req.card_id])
      : undefined;
    // A question (not an approval): the normal escalation chain, the answer resumes the request.
    if (isDevopsQuestion(data.data.action)) {
      const agentRow = await one(tx, 'SELECT * FROM agents WHERE id=$1', [shift.agent_id]);
      if (!agentRow) return { accepted: false, error: 'agent not found' };
      const q = await devopsQuestionEvents(
        ctx,
        tx,
        req as never,
        ws,
        agentRow,
        data.data,
        await requestProject(tx, req as never),
      );
      await ctx.store.append(
        [
          ...q.events,
          threadMessage(
            req.thread_id,
            req.org_id,
            agent,
            'question',
            `${data.data.action}\n\n${data.data.reason}`,
            { deskItemId: q.deskItemId },
          ),
        ],
        { tx },
      );
      // GWP-615: a question routed to a colleague is asked as a linked read-only consultation when it can be (the same
      // colleague step as a card question); else today's question shift carries it.
      if (q.route.level === 'peer' && q.route.routedAgentId && req.card_id)
        await startColleagueStep(ctx, tx, {
          orgId: req.org_id,
          projectId: project?.project_id ?? null,
          cardId: req.card_id,
          deskItemId: q.deskItemId,
          askerAgentId: agentRow.id,
          colleagueAgentId: q.route.routedAgentId,
          question: data.data.action.replace(/^\s*question:\s*/i, '').trim() || data.data.action,
          routing: q.route.reason ?? null,
        });
      return { accepted: true };
    }
    // gate-fixes-3 (AC4): a repeat of commands that are ALL approved already for this request changes nothing (the yes was
    // given; approving again cannot change why a command failed): no Desk item, no event. Covers older runners. A switch
    // the runner's own guard confirmed (`blockedBy`) still asks: turning the switch on is a real answer.
    if (!data.data.blockedBy && repeatsApprovedCommands(req.approval, data.data.commands))
      return {
        accepted: false,
        error: `already approved: run it; if it failed, report the error (an approval cannot change why it failed). ${WRITE_PLACES_NOTE}`,
      };
    // A merge-conflict resolution in the card's own worktree of a project that does not require approval for merges.
    if (req.card_id && isCardMergeConflictApproval(data.data)) {
      const proj = await requestProject(tx, req as never);
      if (projectWaivesMergeApproval(proj)) {
        await ctx.store.append(
          [
            ...autoApprovalEvents(req as never, shift.agent_id as string, data.data),
            threadMessage(
              req.thread_id,
              req.org_id,
              { kind: 'system' },
              'system',
              `Auto-approved: the project does not require approval for merges.\n\n${data.data.action}`,
            ),
          ],
          { tx },
        );
        return { accepted: true };
      }
    }
    // UAT 1.10.0 finding 3: blocked by a workstation switch (Install off, ...): ONE item that names the switch and where to
    // turn it on; the request waits for the switch (an approval cannot help while it is off) instead of looping.
    const wsRow = await one(tx, 'SELECT name, devops_access FROM workstations WHERE id=$1', [ws.id]);
    const access = DevOpsAccessSchema.parse(wsRow?.devops_access ?? {});
    // Rework 1 (B1): the "Allow once / Always allow" item is for at most one command, shown in full; more than one is an
    // ordinary approval that lists every command
    // gate-fixes-1 R3-S2: where only the switch helps (`onceOffered: false`), the switch item is raised whatever the number
    // of commands (they are only context there)
    const switchOnly = data.data.onceOffered === false && data.data.blockedBy === 'allowDocker';
    // There the destructive-words check of `blockedSwitch` does not apply (`docker run --rm` is the usual form): the yes
    // turns the switch on and approves no command at all, so nothing can hide behind it.
    const sw = switchOnly
      ? devopsSwitchOn(access, 'allowDocker')
        ? null
        : 'allowDocker'
      : data.data.commands.length <= 1
        ? blockedSwitch(access, data.data)
        : null;
    if (sw) {
      const agentRow = await one(tx, 'SELECT name FROM agents WHERE id=$1', [shift.agent_id]);
      const cli = ctx.services.runners.get(ws.id)?.local?.cli;
      const command = cli && localCommandOk(`${cli} devops install on`) ? `${cli} devops install on` : null;
      // T10: the exact command the guard refused, and whether "Always allow" may be offered (paths: the runner's folder)
      const exact = data.data.commands[0];
      const alwaysPath = sw === 'allowedPaths' ? data.data.alwaysPath : undefined;
      const alwaysOffered = sw !== 'allowedPaths' || !!alwaysPath;
      const grantFolder = sw === 'allowedPaths' ? data.data.grantFolder : undefined;
      const alwaysRefusal = sw === 'allowedPaths' && !alwaysPath ? data.data.alwaysRefusal : undefined;
      const onceOffered = !(switchOnly && sw === 'allowDocker');
      const text = blockedText(
        sw,
        String(wsRow?.name ?? 'this computer'),
        String(agentRow?.name ?? 'The DevOps engineer'),
        command,
        exact
          ? {
              command: data.data.commands.length > 1 ? data.data.commands.join('\n') : exact,
              alwaysOffered,
              ...(alwaysPath ? { alwaysPath } : {}),
              ...(onceOffered ? {} : { onceOffered: false as const }),
              ...(grantFolder ? { grantFolder } : {}),
              ...(alwaysRefusal ? { alwaysRefusal } : {}),
            }
          : undefined,
      );
      // A12.3: one item per (workstation, switch, folder); a later request for the same thing attaches to it
      const subjectKey = switchSubjectKey(ws.id, sw, { alwaysPath, grantFolder, requestId: req.id });
      const openItem = await openItemForSubject(tx, req.org_id, subjectKey);
      // the other requests already waiting on the open item (for the thread text; the count is worked out after attach)
      const others = openItem ? (await requestsOnItem(tx, openItem.id as string, req.id)).length : 0;
      const { deskItemId } = openItem
        ? { deskItemId: openItem.id as string }
        : await raiseDeskItem(ctx, tx, {
            kind: 'approval',
            subkind: 'devops',
            subjectKey,
            title: text.title,
            body: text.body,
            pinned: true,
            blocking: true,
            orgId: req.org_id,
            projectId: project?.project_id ?? null,
            cardId: req.card_id,
            routeToUserId: ws.userId,
            context: { requestId: req.id, workstationId: ws.id, blockedBy: sw },
            data: {
              devopsSwitch: sw,
              switchLabel: DEVOPS_SWITCH_LABEL[sw],
              workstationId: ws.id,
              workstationName: String(wsRow?.name ?? ''),
              requestId: req.id,
              devopsRequestId: req.id,
              ...(exact ? { exactCommand: exact } : {}),
              allowOnce: onceOffered,
              allowAlways: alwaysOffered,
              ...(alwaysPath ? { alwaysPath } : {}),
              ...(grantFolder ? { grantFolder } : {}),
              ...(alwaysRefusal ? { alwaysRefusal } : {}),
              ...(command && sw === 'allowInstall' ? { command, stepKind: 'devops.install' } : {}),
            },
          });
      await ctx.store.append(
        [
          {
            streamId: streamId.thread(req.id),
            event: {
              type: 'DevOpsApprovalNeeded',
              payload: {
                requestId: req.id,
                deskItemId,
                action: data.data.action,
                reason: data.data.reason,
                // gate-fixes-1 F3: a switch-only yes turns the switch on and approves no command (a second, hidden one
                // named beside the docker command must never ride along)
                commands: onceOffered ? data.data.commands : [],
                blockedBy: sw,
                ...(alwaysPath ? { alwaysPath } : {}),
                ...(onceOffered ? {} : { onceOffered: false as const }),
              },
            },
            actor: agentActor(shift.agent_id),
            scope,
          },
          threadMessage(
            req.thread_id,
            req.org_id,
            agent,
            'question',
            openItem
              ? `Waits for "${DEVOPS_SWITCH_LABEL[sw]}" on ${String(wsRow?.name ?? 'this workstation')}, like ${others} other request(s); one Desk item covers them all.\n\n${data.data.reason}`
              : `${text.title}\n\n${data.data.reason}`,
            {
              deskItemId,
              blockedBy: sw,
            },
          ),
        ],
        { tx },
      );
      if (openItem) await recountSwitchItem(ctx, tx, openItem.id as string);
      return { accepted: true };
    }
    const { deskItemId } = await raiseDeskItem(ctx, tx, {
      kind: 'approval',
      subkind: 'devops',
      title: `DevOps needs approval: ${data.data.action}`,
      body: data.data.reason,
      pinned: true,
      blocking: true,
      orgId: req.org_id,
      projectId: project?.project_id ?? null,
      cardId: req.card_id,
      routeToUserId: ws.userId,
      context: { requestId: req.id, workstationId: ws.id, commands: data.data.commands },
      data: {
        devopsRequestId: req.id,
        destructive: isDestructiveDevopsRequest({
          action: data.data.action,
          reason: data.data.reason,
          commands: data.data.commands,
        }),
      },
    });
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(req.id),
          event: {
            type: 'DevOpsApprovalNeeded',
            payload: {
              requestId: req.id,
              deskItemId,
              action: data.data.action,
              reason: data.data.reason,
              commands: data.data.commands,
            },
          },
          actor: agentActor(shift.agent_id),
          scope,
        },
        threadMessage(
          req.thread_id,
          req.org_id,
          agent,
          'question',
          `Needs approval: ${data.data.action}\n\n${data.data.reason}`,
          { commands: data.data.commands, deskItemId },
        ),
      ],
      { tx },
    );
    return { accepted: true };
  }

  return {
    accepted: false,
    error: `outcome '${report.outcomeId}' is not available in a DevOps shift (allowed: ${DEVOPS_OUTCOME_DONE}, ${DEVOPS_OUTCOME_APPROVAL}, ${DEVOPS_OUTCOME_NOT_NEEDED})`,
  };
}

/**
 * A DevOps shift ended or was rejected without a terminal report: `rejected`/`lost`/`stopped` shifts go back to the
 * queue, anything else (crash, timeout, no report) fails the request with the runner's last text.
 */
export function devopsShiftEndEvents(
  req: Row,
  outcome: 'rejected' | 'lost' | 'stopped' | 'no_report' | 'crashed' | 'timeout' | 'reported',
  orgId: string,
  finalText?: string,
  refusedLocally = false,
  /** A20: the request waits in a park: the thread gets this one message (`''`: none, a probe was refused again). */
  parkedMessage?: string,
  /** GWP-562: refused for the workstation's DevOps runtime: closed as failed with the reason, never re-queued. */
  runtimeRefused?: { refusal: DevOpsRuntimeRefusal; card?: Row | null },
): AppendInput[] {
  if (req.status !== 'running') return [];
  if (runtimeRefused) {
    const { refusal, card } = runtimeRefused;
    const text = runtimeRefusalText(refusal).slice(0, 2000);
    return [
      {
        streamId: streamId.thread(req.id),
        event: {
          type: 'DevOpsRequestCompleted',
          payload: { requestId: req.id, status: 'failed', summary: text, refusal },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(orgId),
      },
      threadMessage(req.thread_id, orgId, { kind: 'system' }, 'system', text, { runtimeRefusal: refusal }),
      ...cardThreadNote(card, text, { devopsRequestId: req.id, runtimeRefusal: refusal }),
    ];
  }
  // REVIEW S1: refused at the workstation (a local no, or no answer in 24 h) ends the request; a re-queue held it again
  const requeue = !refusedLocally && (outcome === 'rejected' || outcome === 'lost' || outcome === 'stopped');
  const text = refusedLocally
    ? `Refused on the computer: ${finalText || 'the person at the computer said no'}. The request is closed; press Retry on the request if it is still needed.`
    : requeue
      ? `The DevOps shift did not complete (${outcome}); the request is back in the queue.`
      : `The DevOps shift ended without a report (${outcome}).${finalText ? `\n\n${finalText}` : ''}`;
  return [
    {
      streamId: streamId.thread(req.id),
      event: requeue
        ? { type: 'DevOpsRequestRequeued', payload: { requestId: req.id, reason: outcome } }
        : {
            type: 'DevOpsRequestCompleted',
            payload: { requestId: req.id, status: 'failed', summary: text.slice(0, 2000) },
          },
      actor: SYSTEM_ACTOR,
      scope: orgScope(orgId),
    },
    ...(parkedMessage === undefined
      ? [threadMessage(req.thread_id, orgId, { kind: 'system' }, 'system', text)]
      : parkedMessage
        ? [threadMessage(req.thread_id, orgId, { kind: 'system' }, 'system', parkedMessage)]
        : []),
  ];
}

/** `ShiftEnded` for a DevOps shift plus the request consequences (requeue or fail) when no report was applied. */
export async function endDevopsShift(
  tx: Queryable,
  shift: Row,
  outcome: 'rejected' | 'lost' | 'stopped' | 'no_report' | 'crashed' | 'timeout' | 'reported',
  extra: {
    durationMs?: number;
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    exitCode?: number | null;
    finalText?: string;
    guardViolations?: { rule: string; detail: string }[];
    /** REVIEW S1: the person at the workstation refused the held shift (the request ends, it is not re-queued). */
    refusedLocally?: boolean;
    /** A20: the work is parked (grant or box setup missing): one thread message at the start, none later. */
    parkedMessage?: string;
    /** GWP-562: the runner refused the shift for its DevOps runtime (the request is closed, not re-queued). */
    runtimeRefused?: { runtime: string; why: string };
  } = {},
): Promise<AppendInput[]> {
  const req = await runningRequestOfShift(tx, shift.id);
  const refused =
    req && req.status === 'running' && extra.runtimeRefused
      ? {
          refusal: {
            runtime: extra.runtimeRefused.runtime.slice(0, 60) || 'unknown',
            what: refusedWorkOf(req),
            why: extra.runtimeRefused.why.slice(0, 2000),
          },
          card: req.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [req.card_id]) : null,
        }
      : undefined;
  const events: AppendInput[] = [
    {
      streamId: streamId.shift(shift.id),
      event: {
        type: 'ShiftEnded',
        payload: {
          shiftId: shift.id,
          agentId: shift.agent_id,
          outcome,
          durationMs: extra.durationMs ?? 0,
          usage: extra.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          exitCode: extra.exitCode,
          guardViolations: extra.guardViolations ?? [],
        },
      },
      actor: { kind: 'runner', id: shift.workstation_id },
      scope: orgScope(shift.org_id),
    },
  ];
  if (req)
    events.push(
      ...devopsShiftEndEvents(
        req,
        outcome,
        shift.org_id,
        extra.finalText,
        extra.refusedLocally,
        extra.parkedMessage,
        refused,
      ),
    );
  events.push(...cardFenceNotice(shift, extra.guardViolations ?? []));
  return events;
}

/**
 * uat-runner-fixes-3 Rework 2 (R2-S1): the runner refused what a DevOps shift changed in a card worktree but could not undo
 * all of it. The violation alone reached nobody who can act, so the organization gets one alert with the runner's account
 * (worktree, what changed, what was not reverted, where the refused work is kept). It has no addressee, so every member of
 * the organization sees it on the Desk (not only its owners): it names folders and refs, never a secret
 * (runner-authority-fixes, nit N4). Also raised when the shift was put back on a usage limit or an expired login (T9).
 */
export function cardFenceNotice(shift: Row, violations: { rule: string; detail: string }[]): AppendInput[] {
  const v = violations.find((x) => x.rule === 'devops_card_worktree' && /NOT fully reverted/.test(x.detail));
  if (!v) return [];
  const deskItemId = randomUUID();
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.devopsCardWorktree,
          title: 'DevOps changed a card worktree: check it by hand',
          body: `The DevOps engineer changed a card's working folder, which it never may. The Guildwise app undid what it could, but not everything: please look at the folder named below before the card goes on.\n\n${v.detail.slice(0, 3000)}`,
          options: [],
          blocking: false,
          pinned: true,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          data: { shiftId: shift.id, workstationId: shift.workstation_id },
        },
      },
      actor: { kind: 'runner', id: shift.workstation_id },
      scope: orgScope(shift.org_id),
    },
  ];
}

/** The DevOps request a shift is working (if it still is). */
export const runningRequestOfShift = (db: Queryable, shiftId: string) =>
  one(db, `SELECT * FROM devops_requests WHERE shift_id=$1 AND status='running'`, [shiftId]);

/**
 * Whoever becomes a member of an organization (an invitation, the CLI, a migration) gets that organization's DevOps
 * engineer on each of their active workstations (owner decision 15). Idempotent: the accept flows hire synchronously,
 * this covers every other path and a retry after a crash.
 */
export function registerDevopsMembershipHook(ctx: Ctx): () => void {
  return ctx.store.subscribe(async (e) => {
    try {
      if (e.event.type !== 'OrgMemberAdded') return;
      const p = e.event.payload;
      await withAppendTx(ctx.pool, (tx) => hireDevopsForOrgIn(ctx, tx, p.userId, p.orgId));
    } catch (err) {
      ctx.log.warn(
        {
          err,
          orgId: e.event.type === 'OrgMemberAdded' ? e.event.payload.orgId : undefined,
          userId: e.event.type === 'OrgMemberAdded' ? e.event.payload.userId : undefined,
        },
        'devops membership hook failed',
      );
    }
  });
}
