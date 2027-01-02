import { createHash, randomUUID } from 'node:crypto';
import {
  askMeKindOf,
  type CeoActionMode,
  type CeoActionName,
  type CeoInverse,
  type CeoPolicy,
  type CeoRpc,
  ceoLimitText,
  deskMode,
  evaluatePolicy,
  GO_WITH_REASON,
  involvementOf,
  OWNER_ONLY_LABEL,
  type OwnerOnly,
  ownerOnlyOf,
  type PolicyVerdict,
  RECOMMENDABLE_CHOICES,
  type RecommendationOwnerOnlyFacts,
  streamId,
} from '@aom/shared';
import { orgOwnerId } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { agentActor, orgScope } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { subjectProjectPaused } from '../dispatcher/project-hold.ts';
import { HttpError } from '../errors.ts';
import { withActingAgent } from '../eventstore/acting.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { ceoBy } from './actions.ts';
import { correctedSituation, defaultSituation, recordDecisionIn, refsOf } from './decision-memory.ts';
import { ceoDecisionItemEvents, REVIEWED_CLASSES } from './decisions.ts';
import { designHoldsKeptForAda } from './design-hold.ts';
import type { CeoState } from './state.ts';
import type { ActionDef, ActionEnv, Executed, Prepared } from './types.ts';

type ActRpc = Extract<CeoRpc, { op: 'act' }>;

/**
 * A call from a woken shift that the owner-only floor covers (a wake, not an accepted recommendation, not forced). Owner
 * turns and order turns keep their own paths.
 */
export const wokenCall = (o: CallOrigin, opts: { force?: boolean } = {}): boolean =>
  originKind(o) === 'wake' && !o.acceptedFrom && !opts.force;

/** The refusal text of an owner-only call. */
export const ownerOnlyReason = (cat: OwnerOnly): string =>
  `always the owner's: ${OWNER_ONLY_LABEL[cat]}. Tell the owner with \`aom ceo notify --kind needs_you\`; do not retry it another way`;

/** The owner-only category of a prepared call (the Desk item comes from the server's own row). */
export function ownerOnlyOfPrepared(env: ActionEnv, cls: string, prepared: Prepared): OwnerOnly | null {
  const item = prepared.data?.item as { kind?: string; subkind?: string | null; data?: unknown } | undefined;
  return ownerOnlyOf({
    cls,
    reservedKey: prepared.reservedKey ?? null,
    item:
      prepared.subjectKind === 'desk' && typeof item?.kind === 'string'
        ? { kind: item.kind, subkind: item.subkind ?? null, data: item.data }
        : null,
    production: prepared.production === true,
    devopsProduction: prepared.devopsProduction === true,
    targetsSelf:
      prepared.targetsSelf === true || (!!prepared.targetAgentId && prepared.targetAgentId === env.agentId),
    secretRead: prepared.secretRead === true,
  });
}

/** The organization Owner as the principal whose rights the CEO borrows. */
export async function ownerPrincipal(ctx: Ctx, orgId: string): Promise<AuthSession['user']> {
  const id = await orgOwnerId(ctx.pool, orgId);
  const u = await one(ctx.pool, 'SELECT id, email, display_name FROM users WHERE id=$1', [id]);
  return { id, email: u?.email ?? '', displayName: u?.display_name ?? 'Owner' } as AuthSession['user'];
}

const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );

/** The provenance of a call; a call without one is a chat call (the owner) when it has a thread, else a wake. */
export const originKind = (o: CallOrigin): 'owner' | 'order' | 'wake' =>
  o.kind ?? (o.chatThreadId ? 'owner' : 'wake');

/** The owner's own chat message (a `ceo_turns` owner row, set by the server): exempt from the per-subject daily limit. */
export const ownerRequested = (o: CallOrigin): boolean =>
  originKind(o) === 'owner' && !!o.turnId && !o.order && !o.untrusted && !o.acceptedFrom;

export const defaultKey = (scopeId: string, action: string, params: unknown): string =>
  createHash('sha256')
    .update(`${scopeId}|${action}|${canon(params)}`)
    .digest('hex')
    .slice(0, 40);

export interface EngineResult {
  status: 'executed' | 'recommended' | 'refused' | 'dry_run' | 'duplicate';
  message: string;
  actionId?: string;
  mode?: CeoActionMode;
  deskItemId?: string;
  wouldBe?: CeoActionMode;
  result?: unknown;
}

/** Where a call comes from: a wake shift (outside text may have caused it) or the owner's chat. */
export interface CallOrigin {
  /** Where the call comes from (docs/design/ceo-front-door.md section 3): decided by the server from its own records. */
  kind?: 'owner' | 'order' | 'wake' | undefined;
  scopeId: string;
  batchId?: string | undefined;
  chatThreadId?: string | undefined;
  /** The owner or order turn (`ceo_turns`) the call belongs to. */
  turnId?: string | undefined;
  /** An order turn: the Owner-authorized standing order it enforces, its pinned wording and what it covers. */
  order?: { entryId: string; versionHash: string; covers: string[] } | undefined;
  untrusted: boolean;
  /** A wake batch holding a message from an organization API key (`ceo_wakes.reason = 'operator_message'`). */
  fromKey?: boolean | undefined;
  /** That batch only holds `intent: chat` messages: Ada answers and changes nothing. */
  keyChatOnly?: boolean | undefined;
  /** An owner turn typed in the Guildwise app on the owner's phone: Ada answers and changes nothing. */
  phoneChatOnly?: boolean | undefined;
  /** An owner-pressed Accept: the policy was the owner's own decision. */
  acceptedFrom?: string | undefined;
}

const inflight = new Set<string>();

/** How many valid evidence ids the call cites (ledger entries, active owner memories). */
export async function evidenceFound(ctx: Ctx, orgId: string, ids: string[]): Promise<number> {
  let n = 0;
  for (const raw of ids) {
    const [kind, id] = raw.split(':');
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) continue;
    if (kind === 'ledger') {
      const r = await one(
        ctx.pool,
        // An entry an API key wrote is outside content: it is never evidence.
        `SELECT 1 FROM ledger_entries l WHERE l.id=$1 AND l.outside IS NULL
            AND (l.org_id=$2 OR l.project_id IN (SELECT id FROM projects WHERE org_id=$2))`,
        [id, orgId],
      );
      if (r) n++;
    } else if (kind === 'memory') {
      const r = await one(
        ctx.pool,
        `SELECT 1 FROM ceo_memories WHERE id=$1 AND org_id=$2 AND status='active' AND kind <> 'decision'`,
        [id, orgId],
      );
      if (r) n++;
    }
  }
  return n;
}

const situationOf = (cls: string, p: Prepared): string | undefined =>
  p.situation ?? defaultSituation(cls, p.subjectKind, p.subjectId);

async function genericLimit(
  env: ActionEnv,
  cls: string,
  prepared: Prepared,
  origin: CallOrigin,
): Promise<string | undefined> {
  const lim = env.ceo.policy.limits;
  const hourAgo = new Date(env.now.getTime() - 3_600_000);
  const dayAgo = new Date(env.now.getTime() - 86_400_000);
  const perHour = await one<{ n: string }>(
    env.ctx.pool,
    `SELECT count(*)::text AS n FROM ceo_actions WHERE org_id=$1 AND mode='decided' AND created_at > $2`,
    [env.orgId, hourAgo],
  );
  if (Number(perHour?.n ?? 0) >= lim.maxActionsPerHour)
    return ceoLimitText('maxActionsPerHour', lim.maxActionsPerHour, {
      n: Number(perHour?.n ?? 0),
      window: 'in the last hour',
    });
  if (prepared.subjectId) {
    if (!ownerRequested(origin) && !prepared.boundedBySubject) {
      const per = await one<{ n: string }>(
        env.ctx.pool,
        `SELECT count(*)::text AS n FROM ceo_actions WHERE org_id=$1 AND mode='decided' AND subject_kind=$2 AND subject_id=$3 AND created_at > $4
           AND NOT EXISTS (SELECT 1 FROM ceo_turns t WHERE t.id = ceo_actions.turn_id AND t.mode = 'owner')`,
        [env.orgId, prepared.subjectKind, prepared.subjectId, dayAgo],
      );
      if (Number(per?.n ?? 0) >= lim.maxActionsPerSubjectPerDay)
        return ceoLimitText('maxActionsPerSubjectPerDay', lim.maxActionsPerSubjectPerDay, {
          n: Number(per?.n ?? 0),
          window: `on ${prepared.subjectLabel} in the last 24 hours`,
        });
    }
    const undone = await one(
      env.ctx.pool,
      `SELECT 1 FROM ceo_actions WHERE org_id=$1 AND class=$2 AND subject_kind=$3 AND subject_id=$4 AND status='undone' AND undone_at > $5`,
      [env.orgId, cls, prepared.subjectKind, prepared.subjectId, dayAgo],
    );
    if (undone) return 'the owner undid this kind of action on this subject in the last day';
  }
  // The owner corrected this same decision (same class, same situation): Ada recommends it, the owner decides.
  const situation = situationOf(cls, prepared);
  if (situation && !ownerRequested(origin)) {
    const corrected = await correctedSituation(env.ctx.pool, env.orgId, cls, situation);
    if (corrected) {
      const rule = corrected.rule.replace(/\s+/g, ' ').trim();
      return `the owner corrected this same decision on ${corrected.at.toISOString().slice(0, 10)} ("${rule.length > 160 ? `${rule.slice(0, 159)}…` : rule}"): recommend it, do not decide it again`;
    }
  }
  return undefined;
}

function auditEvent(
  env: ActionEnv,
  origin: CallOrigin,
  def: ActionDef,
  rpc: Pick<ActRpc, 'action' | 'reason' | 'confidence' | 'evidence'> & { params: Record<string, unknown> },
  prepared: Prepared,
  mode: CeoActionMode,
  verdict: PolicyVerdict,
  key: string,
  extra: { result?: Record<string, unknown>; inverse?: CeoInverse | undefined; actionId?: string } = {},
): AppendInput {
  return {
    streamId: streamId.ceo(env.orgId),
    event: {
      type: 'CeoActionTaken',
      payload: {
        actionId: extra.actionId ?? env.actionId,
        orgId: env.orgId,
        class: def.cls,
        action: rpc.action,
        mode,
        subjectKind: prepared.subjectKind,
        subjectId: prepared.subjectId,
        subjectLabel: prepared.subjectLabel,
        params: rpc.params,
        reason: rpc.reason,
        confidence: rpc.confidence,
        evidence: rpc.evidence,
        policyVersion: env.ceo.policyVersion,
        verdictReason: verdict.reason,
        ...(verdict.cause ? { cause: verdict.cause } : {}),
        ...(origin.batchId ? { wakeBatchId: origin.batchId } : {}),
        ...(origin.chatThreadId ? { chatThreadId: origin.chatThreadId } : {}),
        ...(origin.acceptedFrom ? { acceptedFrom: origin.acceptedFrom } : {}),
        ...(origin.order
          ? { order: { entryId: origin.order.entryId, versionHash: origin.order.versionHash } }
          : {}),
        ...(origin.turnId ? { turnId: origin.turnId } : {}),
        origin: { untrusted: origin.untrusted, eventIds: [] },
        ...(extra.inverse ? { inverse: extra.inverse } : {}),
        idemKey: key,
        result: extra.result ?? {},
      },
    },
    actor: agentActor(env.agentId),
    scope: orgScope(env.orgId),
  };
}

/** The desk mode the owner's stored policy gives the item an action is about (undefined when it is not a Desk item). */
async function storedDeskMode(
  env: ActionEnv,
  stored: CeoPolicy,
  prepared: Prepared,
): Promise<Prepared['deskMode']> {
  const item = prepared.data?.item as { kind?: string; subkind?: string | null } | undefined;
  if (prepared.subjectKind !== 'desk' || !item?.kind) return prepared.deskMode;
  void env;
  return deskMode(stored, item.kind, item.subkind ?? null);
}

/**
 * "Go with your recommendations" must not repeat what the owner corrected: when an active correction exists for this
 * class and the call cites none of them (`memory:<id>`), the call stays a recommendation. Returns the text for the reason.
 */
async function correctionNotCited(env: ActionEnv, cls: string, evidence: string[]): Promise<string | null> {
  const rows = await env.ctx.pool.query(
    `SELECT id FROM ceo_memories WHERE org_id=$1 AND kind='correction' AND status='active' AND scope=$2
     ORDER BY created_at DESC LIMIT 20`,
    [env.orgId, `class:${cls}`],
  );
  const ids = rows.rows.map((r: { id: string }) => r.id);
  if (!ids.length) return null;
  const cited = evidence.some((e) => ids.some((id: string) => e.includes(id)));
  return cited ? null : `memory:${ids[0]}`;
}

/** The record of a decision taken for the owner because of the involvement settings (read by the daily report). */
function involvementDecisionEvent(
  env: ActionEnv,
  stored: CeoPolicy,
  def: ActionDef,
  params: unknown,
  prepared: Prepared,
  reason: string,
  executed: Executed,
  override: { basis?: 'go_with_recommendations' | 'policy' | 'handover'; why?: string; matter?: string } = {},
): AppendInput {
  const inv = prepared.involvement;
  const cardId = prepared.subjectKind === 'card' ? prepared.subjectId : inv?.change?.cardId;
  return {
    streamId: streamId.ceo(env.orgId),
    event: {
      type: 'InvolvementDecisionTaken',
      payload: {
        decisionId: randomUUID(),
        orgId: env.orgId,
        ...(cardId ? { cardId } : {}),
        section: 'decided',
        matter: (override.matter ?? inv?.matter ?? `section3:${def.cls}`).slice(0, 80),
        basis: override.basis ?? inv?.basis ?? 'level',
        level: involvementOf(stored).level,
        what: def.describe(params, prepared).slice(0, 300),
        why: (override.why ?? reason).slice(0, 1000),
        subject: {
          kind: prepared.subjectKind.slice(0, 40),
          id: prepared.subjectId.slice(0, 100),
          label: prepared.subjectLabel.slice(0, 300),
        },
        actionId: env.actionId,
        ...(inv?.change ? { change: inv.change } : {}),
        reversible: !!executed.inverse,
      },
    },
    actor: agentActor(env.agentId),
    scope: orgScope(env.orgId),
  };
}

/** A refusal of an action that opted in: its own key, so a retry after the cause clears is not a duplicate. */
function refusalAudit(
  env: ActionEnv,
  origin: CallOrigin,
  def: ActionDef,
  rpc: Pick<ActRpc, 'action' | 'reason' | 'confidence' | 'evidence'> & { params: Record<string, unknown> },
  prepared: Prepared,
  reason: string,
  key: string,
): AppendInput {
  return auditEvent(
    env,
    origin,
    def,
    rpc,
    prepared,
    'refused',
    { verdict: 'deny', reason },
    `${key}:refused:${env.actionId}`,
  );
}

export function makeEnv(
  ctx: Ctx,
  ceo: CeoState,
  agent: { id: string; name: string },
  owner: AuthSession['user'],
  origin: CallOrigin,
): ActionEnv {
  return {
    ctx,
    orgId: ceo.orgId,
    // The engine and the actions read `ceo.policy`: they see the effective policy (involvement applied).
    ceo: { ...ceo, policy: ceo.effectivePolicy, storedPolicy: ceo.policy },
    agentId: agent.id,
    agentName: agent.name,
    owner,
    actionId: randomUUID(),
    now: ctx.clock.now(),
    evidence: [],
    batchId: origin.batchId,
    chatThreadId: origin.chatThreadId,
    originKind: originKind(origin),
    untrusted: origin.untrusted,
    turnId: origin.turnId,
    acceptedFrom: origin.acceptedFrom,
  };
}

/** Creates the recommendation for an action that was not (or may not be) decided: a desk item the owner can accept. */
async function recommendEvents(
  env: ActionEnv,
  def: ActionDef,
  rpc: ActRpc,
  prepared: Prepared,
  verdict: PolicyVerdict,
  key: string,
  origin: CallOrigin,
): Promise<{ events: AppendInput[]; deskItemId?: string; duplicate?: string }> {
  const open = prepared.recommendKey
    ? await one(
        env.ctx.pool,
        `SELECT d.id FROM desk_items d WHERE d.org_id=$1 AND d.subkind='ceo_recommendation' AND d.status='open'
            AND d.data->>'class'=$2 AND d.data->>'recommendKey'=$3`,
        [env.orgId, def.cls, prepared.recommendKey],
      )
    : prepared.subjectId
      ? await one(
          env.ctx.pool,
          `SELECT d.id FROM desk_items d WHERE d.org_id=$1 AND d.subkind='ceo_recommendation' AND d.status='open'
            AND d.data->>'class'=$2 AND d.data->>'subjectId'=$3`,
          [env.orgId, def.cls, prepared.subjectId],
        )
      : undefined;
  if (open) return { events: [], duplicate: open.id };
  const deskItemId = randomUUID();
  const sentence = def.describe(rpc.params, prepared);
  const events: AppendInput[] = [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'approval',
          subkind: 'ceo_recommendation',
          title: `${env.agentName} recommends: ${sentence}`.slice(0, 280),
          body: `${rpc.reason}\n\nConfidence ${Math.round(rpc.confidence * 100)}%. ${verdict.reason}.`,
          options: [
            { id: 'accept', label: 'Do it' },
            { id: 'reject', label: 'Not now' },
          ],
          recommendation: 'accept',
          blocking: false,
          pinned: false,
          affectedCardIds: [],
          askedBy: ceoBy(env),
          data: {
            actionId: env.actionId,
            class: def.cls,
            action: rpc.action,
            params: rpc.params,
            subjectId: prepared.subjectId,
            ...(prepared.recommendKey ? { recommendKey: prepared.recommendKey } : {}),
            // The owner-only floor of the prepared call, from the server's own rows: the owner's word reads it.
            ownerOnlyFacts: {
              category: ownerOnlyOfPrepared(env, def.cls, prepared),
              reservedKey: prepared.reservedKey ?? null,
              devopsProduction: prepared.devopsProduction === true,
            } satisfies RecommendationOwnerOnlyFacts,
            // An owner turn: the chat shows this as an inline Approve / No card (answered by the Owner's session).
            ...(origin.turnId && originKind(origin) === 'owner' ? { inlineTurnId: origin.turnId } : {}),
          },
        },
      },
      actor: agentActor(env.agentId),
      scope: orgScope(env.orgId),
    },
    {
      streamId: streamId.ceo(env.orgId),
      event: {
        type: 'CeoRecommendationMade',
        payload: {
          actionId: env.actionId,
          orgId: env.orgId,
          class: def.cls,
          deskItemId,
          onExistingItem: false,
          reason: rpc.reason,
          confidence: rpc.confidence,
          action: rpc.action,
          params: rpc.params,
        },
      },
      actor: agentActor(env.agentId),
      scope: orgScope(env.orgId),
    },
  ];
  void key;
  void origin;
  return { events, deskItemId };
}

/**
 * A decision the owner would otherwise have been asked about (a question the CEO answered, a delegated owner-reserved
 * matter, a cancellation, a firing...) goes on the desk as an informational item to acknowledge or correct. Nothing is
 * raised when the owner accepted the recommendation themselves.
 */
async function reviewEvents(
  env: ActionEnv,
  def: ActionDef,
  rpc: ActRpc,
  prepared: Prepared,
  executed: Executed,
  origin: CallOrigin,
): Promise<AppendInput[]> {
  if (origin.acceptedFrom) return [];
  if (!REVIEWED_CLASSES.has(def.cls) && !prepared.reservedKey) return [];
  const ctx = env.ctx;
  let projectId: string | null = null;
  let cardId: string | null = null;
  let question = prepared.subjectLabel;
  let questionItemId: string | undefined;
  if (prepared.subjectKind === 'desk') {
    const it = prepared.data?.item as
      | { id: string; project_id?: string; card_id?: string; title?: string }
      | undefined;
    projectId = it?.project_id ?? null;
    cardId = it?.card_id ?? null;
    question = it?.title ?? question;
    questionItemId = it?.id;
    // An action that left the item open (an annotation, a note) is not a decision on it: the owner still decides.
    if (it?.id) {
      const now = await one(ctx.pool, 'SELECT status FROM desk_items WHERE id=$1', [it.id]);
      if (now?.status === 'open') return [];
    }
  } else if (prepared.subjectKind === 'card') {
    const c = await one(ctx.pool, 'SELECT id, project_id FROM cards WHERE id=$1', [prepared.subjectId]);
    projectId = c?.project_id ?? null;
    cardId = c?.id ?? null;
  }
  const answer = (executed.result as { answer?: string }).answer;
  return ceoDecisionItemEvents({
    orgId: env.orgId,
    projectId,
    cardId,
    ceoAgentId: env.agentId,
    ceoName: env.agentName,
    cls: def.cls,
    source: 'act',
    actionId: env.actionId,
    question,
    ...(questionItemId ? { questionItemId } : {}),
    decision: answer ?? def.describe(rpc.params, prepared),
    reason: rpc.reason,
    confidence: rpc.confidence,
  });
}

/**
 * The gateway for `aom ceo act` (docs/design/ceo-agent-v2.md section 4.2). Order: idempotency, validation, what the
 * subject is, evidence, limits, the policy verdict, then dry run / refuse / recommend / execute. The action runs inside
 * `withActingAgent`, so its events carry the CEO as actor and the action id as causation; the audit event follows.
 */
export async function runAction(
  env: ActionEnv,
  rpc: ActRpc,
  origin: CallOrigin,
  opts: { force?: boolean; recommendOnly?: boolean } = {},
): Promise<EngineResult> {
  const { ctx } = env;
  // Loaded at the call: the action modules import the engine (actions.ts -> design-hold -> signals -> operator ->
  // engine), so a static import would put the registry inside that cycle and build it before the lists exist.
  const { ACTIONS } = await import('./registry.ts');
  const def = ACTIONS[rpc.action as CeoActionName];
  if (!def)
    return {
      status: 'refused',
      message: `the action '${rpc.action}' is not available (yet). Recommend it to the owner instead.`,
    };
  const key = rpc.key ?? defaultKey(origin.scopeId, rpc.action, rpc.params);
  const prior = await one(
    ctx.pool,
    'SELECT id, status, mode, result, desk_item_id FROM ceo_actions WHERE org_id=$1 AND idem_key=$2',
    [env.orgId, key],
  );
  if (prior)
    return {
      status: 'duplicate',
      actionId: prior.id,
      mode: prior.mode,
      ...(prior.desk_item_id ? { deskItemId: prior.desk_item_id } : {}),
      message: `This call was already handled (${prior.status}).`,
      result: prior.result,
    };
  const lockKey = `${env.orgId}|${key}`;
  if (inflight.has(lockKey))
    return { status: 'duplicate', message: 'The same call is being handled right now.' };
  inflight.add(lockKey);
  let callCtx:
    | { call: ActRpc & { params: Record<string, unknown> }; prepared: Prepared | undefined }
    | undefined;
  try {
    const parsed = def.schema.safeParse(rpc.params);
    if (!parsed.success)
      return {
        status: 'refused',
        message: `invalid parameters for ${rpc.action}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'params'} ${i.message}`).join('; ')}`,
      };
    const params = parsed.data as Record<string, unknown>;
    const call = { ...rpc, params };
    env.evidence = rpc.evidence;
    env.confidence = rpc.confidence;
    env.reason = rpc.reason;
    callCtx = { call, prepared: undefined };
    const prepared = await def.prepare(env, params);
    // `call.params` is the same object: the audit event and a recommendation carry what prepare pinned.
    if (prepared.pinParams) Object.assign(params, prepared.pinParams);
    callCtx.prepared = prepared;
    const eff: ActionDef = prepared.classOverride ? { ...def, cls: prepared.classOverride } : def;
    // The owner-only floor: a woken CEO never does these, whatever the policy, a delegation or any text says, and each
    // attempt is recorded. An attempt on herself is checked before the action's own refusal, so it is recorded too.
    const woken = wokenCall(origin, opts);
    const floor = async (): Promise<EngineResult | null> => {
      const cat = ownerOnlyOfPrepared(env, eff.cls, prepared);
      if (!cat) return null;
      const verdict: PolicyVerdict = { verdict: 'deny', reason: ownerOnlyReason(cat), cause: 'owner_only' };
      if (rpc.dryRun)
        return {
          status: 'dry_run',
          wouldBe: 'refused',
          message: `Dry run: this would be refused. ${verdict.reason}.`,
        };
      await ctx.store.append([
        auditEvent(env, origin, eff, call, prepared, 'refused', verdict, key, { result: { ownerOnly: cat } }),
      ]);
      return {
        status: 'refused',
        mode: 'refused',
        actionId: env.actionId,
        message: `Refused: ${verdict.reason}.`,
      };
    };
    if (woken && prepared.refuse && prepared.targetsSelf) {
      const refused = await floor();
      if (refused) return refused;
    }
    if (prepared.refuse) {
      if (def.auditRefusals && !rpc.dryRun)
        await ctx.store.append([refusalAudit(env, origin, def, call, prepared, prepared.refuse, key)]);
      return {
        status: 'refused',
        message: prepared.refuse,
        ...(def.auditRefusals && !rpc.dryRun ? { mode: 'refused' as const, actionId: env.actionId } : {}),
      };
    }
    // A project an Owner or Admin paused is benched: the CEO takes no action on its cards, desk items or the project itself
    // (a recommendation the owner accepts is refused too: resume the project first).
    if (await subjectProjectPaused(ctx.pool, prepared.subjectKind, prepared.subjectId))
      return {
        status: 'refused',
        message: 'this project is paused by an Owner or Admin: take no action on it until it is resumed.',
      };
    if (woken) {
      const refused = await floor();
      if (refused) return refused;
    }

    const evidence =
      eff.cls === 'desk.answer_question' || prepared.needsEvidence
        ? await evidenceFound(ctx, env.orgId, rpc.evidence)
        : 1;
    const limit = prepared.limitReached ?? (await genericLimit(env, eff.cls, prepared, origin));
    const policyInput = (mode: Prepared['deskMode']) => ({
      origin: {
        kind: originKind(origin),
        ...(origin.order ? { covers: origin.order.covers } : {}),
      },
      confidence: rpc.confidence,
      // An order the wake's scope pre-filter already bounds is not "triggered by outside text".
      // A message from an API key never counts as bounded: it stays outside text whatever an order says.
      untrustedOrigin: origin.untrusted && !(prepared.trustedByScope && !origin.fromKey),
      keyOrigin: origin.fromKey === true,
      reservedKey: prepared.reservedKey ?? null,
      evidenceMissing: !!prepared.needsEvidence && evidence === 0,
      deskMode: mode,
      limitReached: limit,
    });
    const stored0 = env.ceo.storedPolicy ?? env.ceo.policy;
    const goWith =
      !opts.force &&
      !opts.recommendOnly &&
      originKind(origin) !== 'owner' &&
      involvementOf(stored0).goWithRecommendations;
    const undoable =
      typeof def.undoable === 'function' ? def.undoable(params as never, prepared) : def.undoable === true;
    const item0 = prepared.data?.item as
      | { kind?: string; subkind?: string | null; held_for?: string | null; triage?: string }
      | undefined;
    const heldForAda = !!item0?.held_for && item0.triage === 'pending';
    const ownerKeeps = goWith
      ? (prepared.ownerKeeps ??
        (heldForAda
          ? null
          : askMeKindOf(
              stored0,
              eff.cls,
              item0?.kind ? { kind: item0.kind, subkind: item0.subkind ?? null } : null,
            )))
      : null;
    const correctedUncited = goWith ? await correctionNotCited(env, eff.cls, rpc.evidence) : null;
    const verdict: PolicyVerdict = opts.force
      ? { verdict: 'allow', reason: 'the owner accepted this recommendation' }
      : opts.recommendOnly
        ? { verdict: 'recommend', reason: 'raised by the CEO as a recommendation', cause: 'mode' }
        : evaluatePolicy(env.ceo.policy, eff.cls, {
            ...policyInput(prepared.deskMode),
            goWithRecommendations: goWith,
            irreversible: !undoable,
            ownerKeeps,
            correctedUncited,
          });
    const wouldBe: CeoActionMode =
      verdict.verdict === 'allow' ? 'decided' : verdict.verdict === 'recommend' ? 'recommended' : 'refused';
    if (rpc.dryRun)
      return {
        status: 'dry_run',
        wouldBe,
        message: `Dry run: this would be ${wouldBe}. ${verdict.reason}. Effect: ${def.describe(params, prepared)}`,
      };

    if (verdict.verdict === 'deny') {
      await ctx.store.append([auditEvent(env, origin, eff, call, prepared, 'refused', verdict, key)]);
      return {
        status: 'refused',
        mode: 'refused',
        actionId: env.actionId,
        message: `Refused: ${verdict.reason}.`,
      };
    }

    // A design approval at hands-off is Ada's decision: it never becomes a recommendation on the owner's Desk.
    if (verdict.verdict === 'recommend' && prepared.noRecommendation) {
      await ctx.store.append([auditEvent(env, origin, eff, call, prepared, 'refused', verdict, key)]);
      return {
        status: 'refused',
        mode: 'refused',
        actionId: env.actionId,
        message: `Refused: ${prepared.noRecommendation}.`,
      };
    }

    if (verdict.verdict === 'recommend' && def.recommend) {
      const own = await def.recommend(env, params, prepared, verdict);
      await ctx.store.append([
        auditEvent(env, origin, eff, call, prepared, 'recommended', verdict, key),
        ...own.events,
      ]);
      return { status: 'recommended', mode: 'recommended', actionId: env.actionId, message: own.message };
    }

    if (verdict.verdict === 'recommend') {
      const rec = await recommendEvents(env, eff, call, prepared, verdict, key, origin);
      const inline = verdict.inline === true && !!origin.turnId;
      if (rec.duplicate)
        return {
          status: 'recommended',
          deskItemId: rec.duplicate,
          message: `The owner already has a recommendation for this on the desk (${verdict.reason}).`,
        };
      await ctx.store.append([
        auditEvent(env, origin, eff, call, prepared, 'recommended', verdict, key),
        ...rec.events,
      ]);
      return {
        status: 'recommended',
        mode: 'recommended',
        actionId: env.actionId,
        ...(rec.deskItemId ? { deskItemId: rec.deskItemId } : {}),
        message: inline
          ? `Needs the owner's confirmation: ${verdict.reason}. The chat shows him an Approve / No card; tell him what you are asking and wait for his answer. Do not retry it another way.`
          : `Recommended to the owner instead of done: ${verdict.reason}. This is a normal result; do not retry it another way.`,
      };
    }

    // allow: execute with the CEO as the actor, then audit.
    const executed = await withActingAgent({ agentId: env.agentId, actionId: env.actionId }, () =>
      def.execute(env, params, prepared),
    );
    // A decision the owner's stored policy would only have recommended is a decision taken because of the involvement
    // level, a switch or "go with your recommendations": record what, why and the change for the daily report.
    const stored = env.ceo.storedPolicy;
    const heldBack =
      !opts.force &&
      !!stored &&
      stored !== env.ceo.policy &&
      evaluatePolicy(stored, eff.cls, policyInput(await storedDeskMode(env, stored, prepared))).verdict !==
        'allow';
    const lifted = !!verdict.lifted;
    if (lifted && !executed.inverse)
      console.warn(`ceo action ${rpc.action} was lifted as undoable but returned no inverse`);
    const storedState = stored ?? env.ceo.policy;
    // The owner accepted (or corrected and redid) this call: it is the owner's decision, not one taken for them.
    const ownerTook = opts.force === true || !!origin.acceptedFrom;
    const decisionEvents = ownerTook
      ? []
      : lifted
        ? [
            involvementDecisionEvent(env, storedState, def, params, prepared, rpc.reason, executed, {
              basis: 'go_with_recommendations',
              why: `${GO_WITH_REASON}. ${rpc.reason}`,
              matter: prepared.involvement?.matter ?? `class:${eff.cls}`,
            }),
          ]
        : stored && (prepared.involvement || heldBack)
          ? [involvementDecisionEvent(env, stored, def, params, prepared, rpc.reason, executed)]
          : [];
    const reviewList = lifted ? [] : await reviewEvents(env, eff, call, prepared, executed, origin);
    // Ada's own decision is also her memory: the audit row and the memory row commit together.
    const memorize = !origin.acceptedFrom && !opts.force && !ownerRequested(origin);
    await withAppendTx(ctx.pool, async (tx) => {
      await ctx.store.append(
        [
          auditEvent(env, origin, eff, call, prepared, 'decided', verdict, key, {
            result: executed.result,
            inverse: executed.inverse,
          }),
          ...decisionEvents,
          ...reviewList,
        ],
        { tx },
      );
      if (memorize)
        await recordDecisionIn(ctx, tx, {
          orgId: env.orgId,
          ceoAgentId: env.agentId,
          cls: eff.cls,
          actionId: env.actionId,
          what: def.describe(params, prepared),
          reason: rpc.reason,
          subjectKind: prepared.subjectKind,
          subjectId: prepared.subjectId,
          subjectLabel: prepared.subjectLabel,
          situation: situationOf(eff.cls, prepared),
          refs: [
            ...refsOf(executed.result),
            ...(prepared.subjectKind === 'card' && prepared.subjectId ? [prepared.subjectId] : []),
          ],
          level: involvementOf(env.ceo.storedPolicy ?? env.ceo.policy).level,
        });
    });
    return {
      status: 'executed',
      mode: 'decided',
      actionId: env.actionId,
      message: executed.message,
      result: executed.result,
    };
  } catch (err) {
    if (err instanceof HttpError) {
      if (def.auditRefusals && !rpc.dryRun && callCtx?.prepared) {
        const eff: ActionDef = callCtx.prepared.classOverride
          ? { ...def, cls: callCtx.prepared.classOverride }
          : def;
        await ctx.store.append([
          refusalAudit(env, origin, eff, callCtx.call, callCtx.prepared, err.message, key),
        ]);
        return { status: 'refused', mode: 'refused', actionId: env.actionId, message: err.message };
      }
      return { status: 'refused', message: err.message };
    }
    throw err;
  } finally {
    inflight.delete(lockKey);
  }
}

/** `aom ceo recommend --item`: advice put on an existing desk item (no decision, no policy needed). */
export async function recommendOnItem(
  env: ActionEnv,
  rpc: Extract<CeoRpc, { op: 'recommend' }>,
  origin: CallOrigin,
): Promise<EngineResult> {
  const { ctx } = env;
  const item = await one(ctx.pool, `SELECT d.* FROM desk_items d WHERE d.id=$1 AND d.org_id=$2`, [
    rpc.item,
    env.orgId,
  ]);
  if (!item) return { status: 'refused', message: 'that desk item does not exist' };
  if (item.status !== 'open') return { status: 'refused', message: `this item is already ${item.status}` };
  // A recommendation passes a held item to the owner: a design approval held for Ada at hands-off is hers to decide.
  if ((await designHoldsKeptForAda(ctx.pool, [item.id as string])).size > 0)
    return {
      status: 'refused',
      message: 'at hands-off you decide designs: approve or send back with approve-step',
    };
  const choiceIds = (RECOMMENDABLE_CHOICES[item.subkind ?? ''] ?? []).map((c) => c.id as string);
  if (
    rpc.option &&
    !(item.options as Array<{ id: string }>).some((o) => o.id === rpc.option) &&
    !choiceIds.includes(rpc.option)
  )
    return {
      status: 'refused',
      message: `option ${rpc.option} is not one of the item's options${choiceIds.length ? ` (choices: ${choiceIds.join(', ')})` : ''}`,
    };
  if (!rpc.option && !rpc.text) return { status: 'refused', message: 'give --option or --text' };
  const key =
    rpc.key ??
    defaultKey(origin.scopeId, 'recommend', { item: rpc.item, option: rpc.option, text: rpc.text });
  const prior = await one(ctx.pool, 'SELECT id FROM ceo_actions WHERE org_id=$1 AND idem_key=$2', [
    env.orgId,
    key,
  ]);
  if (prior)
    return { status: 'duplicate', actionId: prior.id, message: 'This recommendation was already made.' };
  const cls = item.kind === 'question' || item.kind === 'escalation' ? 'desk.answer_question' : 'desk.triage';
  // The owner-only floor: a woken CEO does not put an owner-only matter on the owner's Desk as her recommendation.
  if (wokenCall(origin)) {
    const cat = ownerOnlyOf({
      cls,
      item: { kind: String(item.kind), subkind: item.subkind ?? null, data: item.data ?? null },
    });
    if (cat) {
      const reason = ownerOnlyReason(cat);
      await ctx.store.append([
        {
          streamId: streamId.ceo(env.orgId),
          event: {
            type: 'CeoActionTaken',
            payload: {
              actionId: env.actionId,
              orgId: env.orgId,
              class: cls,
              action: 'recommend',
              mode: 'refused',
              subjectKind: 'desk',
              subjectId: item.id,
              subjectLabel: String(item.title).replace(/\s+/g, ' ').slice(0, 120),
              params: { option: rpc.option ?? null, text: rpc.text ?? null },
              reason: rpc.reason,
              confidence: rpc.confidence,
              evidence: rpc.evidence,
              policyVersion: env.ceo.policyVersion,
              verdictReason: reason,
              cause: 'owner_only',
              ...(origin.batchId ? { wakeBatchId: origin.batchId } : {}),
              origin: { untrusted: origin.untrusted, eventIds: [] },
              idemKey: key,
              result: { ownerOnly: cat },
            },
          },
          actor: agentActor(env.agentId),
          scope: orgScope(env.orgId),
        },
      ]);
      return { status: 'refused', mode: 'refused', actionId: env.actionId, message: `Refused: ${reason}.` };
    }
  }
  // "Go with your recommendations": an answer Ada would only advise on is taken for the owner when the policy lets it
  // (the dry run writes nothing, so nothing is duplicated when it would still be a recommendation).
  if (
    cls === 'desk.answer_question' &&
    originKind(origin) !== 'owner' &&
    involvementOf(env.ceo.storedPolicy ?? env.ceo.policy).goWithRecommendations
  ) {
    const call = {
      op: 'act' as const,
      action: 'answer',
      params: { item: rpc.item, ...(rpc.option ? { option: rpc.option } : { text: rpc.text }) },
      reason: rpc.reason,
      confidence: rpc.confidence,
      evidence: rpc.evidence,
      key: `${key}:go-with`,
    } as unknown as ActRpc;
    const dry = await runAction(env, { ...call, dryRun: true }, origin);
    if (dry.status === 'dry_run' && dry.wouldBe === 'decided') {
      const done = await runAction(env, { ...call, dryRun: false }, origin);
      if (done.status === 'executed')
        return { ...done, message: 'Go with your recommendations is on: answered for the owner.' };
    }
  }
  const events: AppendInput[] = [];
  if (item.triage === 'pending')
    events.push({
      streamId: streamId.desk(item.id),
      event: {
        type: 'DeskItemTriaged',
        payload: {
          deskItemId: item.id,
          outcome: 'passed',
          note: `${env.agentName} recommends an answer`,
          by: ceoBy(env),
        },
      },
      actor: agentActor(env.agentId),
      scope: item.project_id
        ? { orgId: env.orgId, projectId: item.project_id, audience: 'project' }
        : orgScope(env.orgId),
    });
  const label = String(item.title).replace(/\s+/g, ' ').slice(0, 120);
  events.push(
    {
      streamId: streamId.ceo(env.orgId),
      event: {
        type: 'CeoActionTaken',
        payload: {
          actionId: env.actionId,
          orgId: env.orgId,
          class: cls,
          action: 'recommend',
          mode: 'recommended',
          subjectKind: 'desk',
          subjectId: item.id,
          subjectLabel: label,
          params: { option: rpc.option ?? null, text: rpc.text ?? null },
          reason: rpc.reason,
          confidence: rpc.confidence,
          evidence: rpc.evidence,
          policyVersion: env.ceo.policyVersion,
          verdictReason: 'advice on an item the owner decides',
          ...(origin.batchId ? { wakeBatchId: origin.batchId } : {}),
          ...(origin.chatThreadId ? { chatThreadId: origin.chatThreadId } : {}),
          origin: { untrusted: origin.untrusted, eventIds: [] },
          idemKey: key,
          result: {},
        },
      },
      actor: agentActor(env.agentId),
      scope: orgScope(env.orgId),
    },
    {
      streamId: streamId.ceo(env.orgId),
      event: {
        type: 'CeoRecommendationMade',
        payload: {
          actionId: env.actionId,
          orgId: env.orgId,
          class: cls,
          deskItemId: item.id,
          onExistingItem: true,
          ...(rpc.option ? { option: rpc.option } : {}),
          ...(rpc.text ? { text: rpc.text } : {}),
          reason: rpc.reason,
          confidence: rpc.confidence,
        },
      },
      actor: agentActor(env.agentId),
      scope: orgScope(env.orgId),
    },
  );
  await ctx.store.append(events);
  return {
    status: 'recommended',
    mode: 'recommended',
    actionId: env.actionId,
    deskItemId: item.id,
    message: 'Your recommendation is on the item; the owner decides.',
  };
}
