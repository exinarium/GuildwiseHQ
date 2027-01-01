import { randomUUID } from 'node:crypto';
import {
  type ActionClass,
  type AgentChanges,
  agreementScores,
  type CeoPolicy,
  CeoPolicySchema,
  CEO_NAME_MAX,
  type CeoSettings,
  CeoSettingsSchema,
  CLASS_LABEL,
  clonePolicy,
  DEFAULT_CEO_POLICY,
  type GovernedRow,
  governedChanges,
  INVOLVEMENT_KIND_LABEL,
  INVOLVEMENT_KINDS,
  type Involvement,
  type InvolvementKind,
  involvementLoosening,
  isOrgManager,
  keepGovernedRows,
  OWNER_RESERVED_LABEL,
  PlainNameSchema,
  type RecommendationResponse,
  streamId,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { agentScope } from '../commands/agents.ts';
import { cardMessage, orgScope, userActor } from '../commands/common.ts';
import { unpublishDocument, vaultRemovalPossible } from '../commands/documents.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { ceoName } from '../push/ceo-name.ts';
import { loadCeo } from './state.ts';

export const isOrgOwner = async (db: Tx | Ctx['pool'], userId: string, orgId: string): Promise<boolean> =>
  (await orgRoleOf(db, userId, orgId)) === 'owner';

async function requireOwner(db: Ctx['pool'] | Tx, userId: string, orgId: string): Promise<void> {
  if (!(await isOrgOwner(db, userId, orgId))) throw forbidden('only the organization Owner can do this');
}

export async function pauseCeo(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  reason?: string,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const role = await orgRoleOf(tx, user.id, orgId);
    if (!isOrgManager({ orgRole: role }))
      throw forbidden(`only the Owner and Admins can pause ${await ceoName(tx, orgId)}`);
    const ceo = await loadCeo(tx, orgId);
    if (!ceo?.enabled) throw conflict('no_ceo', 'there is no CEO');
    if (ceo.paused) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.ceo(orgId),
          event: { type: 'CeoPaused', payload: { orgId, by: user.id, ...(reason ? { reason } : {}) } },
          actor: userActor(user.id),
          scope: orgScope(orgId),
        },
      ],
      { tx },
    );
  });
}

export async function resumeCeo(ctx: Ctx, user: AuthSession['user'], orgId: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const role = await orgRoleOf(tx, user.id, orgId);
    if (!isOrgManager({ orgRole: role }))
      throw forbidden(`only the Owner and Admins can resume ${await ceoName(tx, orgId)}`);
    const ceo = await loadCeo(tx, orgId);
    if (!ceo?.enabled) throw conflict('no_ceo', 'there is no CEO');
    if (!ceo.paused) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.ceo(orgId),
          event: { type: 'CeoResumed', payload: { orgId, by: user.id } },
          actor: userActor(user.id),
          scope: orgScope(orgId),
        },
      ],
      { tx },
    );
  });
  ctx.services.dispatcher.trigger();
}

export async function updateCeoSettings(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  patch: Partial<CeoSettings>,
): Promise<CeoSettings> {
  return withAppendTx(ctx.pool, async (tx) => {
    await requireOwner(tx, user.id, orgId);
    const ceo = await loadCeo(tx, orgId);
    if (!ceo?.enabled) throw conflict('no_ceo', 'there is no CEO');
    const merged = CeoSettingsSchema.parse({
      ...ceo.settings,
      ...patch,
      persona: { ...ceo.settings.persona, ...(patch.persona ?? {}) },
      models: { ...ceo.settings.models, ...(patch.models ?? {}) },
      notify: { ...ceo.settings.notify, ...(patch.notify ?? {}) },
    });
    await ctx.store.append(
      [
        {
          streamId: streamId.ceo(orgId),
          event: { type: 'CeoSettingsChanged', payload: { orgId, settings: merged, by: user.id } },
          actor: userActor(user.id),
          scope: orgScope(orgId),
        },
      ],
      { tx },
    );
    return merged;
  });
}

/** The owner gives the CEO another name (`agents.name`). Texts written before keep the name they had. */
export async function renameCeo(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  rawName: string,
): Promise<{ name: string }> {
  return withAppendTx(ctx.pool, async (tx) => {
    await requireOwner(tx, user.id, orgId);
    const ceo = await loadCeo(tx, orgId);
    if (!ceo?.enabled || !ceo.agentId) throw conflict('no_ceo', 'there is no CEO');
    const name = rawName.trim();
    if (!name) throw badRequest('invalid_name', 'The name cannot be empty.');
    if (name.length > CEO_NAME_MAX)
      throw badRequest('invalid_name', `The name can have at most ${CEO_NAME_MAX} characters.`);
    if (!PlainNameSchema.safeParse(name).success)
      throw badRequest('invalid_name', 'The name cannot contain control characters.');
    const cur = await one(tx, 'SELECT name FROM agents WHERE id=$1 FOR UPDATE', [ceo.agentId]);
    if (!cur) throw conflict('no_ceo', 'there is no CEO');
    if (cur.name === name) return { name };
    const taken = await one(
      tx,
      'SELECT 1 AS x FROM agents WHERE org_id=$1 AND id<>$2 AND lower(name)=lower($3)',
      [orgId, ceo.agentId, name],
    );
    if (taken)
      throw conflict(
        'name_taken',
        `the name '${name}' is already used in this organization (retired agents keep their names)`,
      );
    await ctx.store.append(
      [
        {
          streamId: streamId.ceo(orgId),
          event: {
            type: 'CeoRenamed',
            payload: { orgId, agentId: ceo.agentId, name, previousName: String(cur.name), by: user.id },
          },
          actor: userActor(user.id),
          scope: orgScope(orgId),
        },
      ],
      { tx },
    );
    return { name };
  });
}

const involvementLabel = (k: string): string =>
  k === 'go_with_recommendations'
    ? 'go with your recommendations'
    : k.startsWith('level:')
      ? `level ${k.slice(6).replace('_', '-')}`
      : (INVOLVEMENT_KIND_LABEL[k as InvolvementKind] ?? k);

const POLICY_DELEGATION_RISK =
  'Delegating an owner-reserved matter lets the CEO decide it without asking you.';

/** The one place a new CEO policy version is appended (audit, versioning and history stay on one path). */
export async function appendPolicyVersion(
  ctx: Ctx,
  tx: Tx,
  orgId: string,
  previousVersion: number,
  next: CeoPolicy,
  by: string,
  opts: { note?: string; confirmedDelegation?: CeoPolicy['delegated']; confirmedInvolvement?: string[] } = {},
): Promise<void> {
  await ctx.store.append(
    [
      {
        streamId: streamId.ceo(orgId),
        event: {
          type: 'CeoPolicyChanged',
          payload: {
            orgId,
            version: next.version,
            previousVersion,
            policy: next,
            by,
            ...(opts.note ? { note: opts.note } : {}),
            ...(opts.confirmedDelegation?.length ? { confirmedDelegation: opts.confirmedDelegation } : {}),
            ...(opts.confirmedInvolvement?.length ? { confirmedInvolvement: opts.confirmedInvolvement } : {}),
          },
        },
        actor: userActor(by),
        scope: orgScope(orgId),
      },
    ],
    { tx },
  );
}

/**
 * Whether the saved involvement block counts as answered. A new organization's block stays unanswered (`chosen: false`)
 * until the Owner changes the level, a kind or "Go with your recommendations" (for example in Settings > Ada); that
 * closes the setup question, so no later setup answer overwrites it. A save never reopens the question.
 */
export function involvementChosenOnSave(
  stored: Involvement | undefined,
  next: Pick<Involvement, 'level' | 'kinds' | 'goWithRecommendations'>,
): boolean {
  if (stored?.chosen !== false) return true;
  return (
    next.level !== stored.level ||
    next.goWithRecommendations !== stored.goWithRecommendations ||
    INVOLVEMENT_KINDS.some((k) => next.kinds[k] !== stored.kinds[k])
  );
}

const governedLabel = (r: GovernedRow): string =>
  r.kind === 'class'
    ? (CLASS_LABEL[r.key as ActionClass] ?? r.key)
    : r.kind === 'reserved'
      ? OWNER_RESERVED_LABEL[r.key]
      : r.key;

/** The owner saves the policy: a new version, validated; delegations need the explicit confirmation. */
export async function updateCeoPolicy(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  policy: unknown,
  opts: { confirmDelegation?: boolean; note?: string } = {},
): Promise<CeoPolicy> {
  return withAppendTx(ctx.pool, async (tx) => {
    await requireOwner(tx, user.id, orgId);
    const ceo = await loadCeo(tx, orgId);
    if (!ceo?.enabled) throw conflict('no_ceo', 'there is no CEO');
    const parsed = CeoPolicySchema.safeParse(policy);
    if (!parsed.success)
      throw badRequest(
        'invalid_policy',
        parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '),
      );
    // A client that sends no involvement block keeps the stored one (it never silently drops the owner's level).
    const sent = parsed.data.involvement;
    const next = {
      ...parsed.data,
      ...(sent
        ? { involvement: { ...sent, chosen: involvementChosenOnSave(ceo.policy.involvement, sent) } }
        : ceo.policy.involvement
          ? { involvement: ceo.policy.involvement }
          : {}),
      version: ceo.policyVersion + 1,
    };
    const changed = governedChanges(ceo.policy, next);
    if (changed.length)
      throw conflict(
        'involvement_governed',
        `These are set by your involvement level and change only in Settings > Ada: ${changed.map(governedLabel).join(', ')}.`,
      );
    const loosened = involvementLoosening(ceo.policy, next);
    if (loosened.length && !opts.confirmDelegation)
      throw conflict(
        'involvement_unconfirmed',
        `Giving ${await ceoName(tx, orgId)} more freedom needs your confirmation: ${loosened.map(involvementLabel).join(', ')}.`,
      );
    const added = next.delegated.filter((k) => !ceo.policy.delegated.includes(k));
    if (added.length && !opts.confirmDelegation)
      throw conflict(
        'delegation_unconfirmed',
        `${POLICY_DELEGATION_RISK} Confirm to delegate: ${added.join(', ')}.`,
      );
    await appendPolicyVersion(ctx, tx, orgId, ceo.policyVersion, next, user.id, {
      note: opts.note,
      confirmedDelegation: added,
      confirmedInvolvement: loosened,
    });
    return next;
  });
}

/**
 * The owner's reset: the defaults as a new version. The reset's own confirmation confirms the delegations it restores;
 * `confirmDelegation: false` refuses them as a plain update would.
 */
export async function resetCeoPolicy(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  opts: { confirmDelegation?: boolean } = {},
): Promise<CeoPolicy> {
  // Choosing a level is the reset of the involvement block: a reset keeps it (GW2-07 8.2).
  // Rows the level or a switch sets keep their stored value, so the reset never changes what Ada does for them.
  const stored = (await loadCeo(ctx.pool, orgId))?.policy;
  const defaults = clonePolicy(DEFAULT_CEO_POLICY);
  if (stored?.involvement) defaults.involvement = stored.involvement;
  const next = stored ? keepGovernedRows(defaults, stored) : defaults;
  return updateCeoPolicy(ctx, user, orgId, next, {
    note: 'reset to defaults',
    confirmDelegation: opts.confirmDelegation !== false,
  });
}

/** Agreement scores of the training observations (class, agreed, total). */
export async function trainingScores(db: Ctx['pool'] | Tx, orgId: string) {
  const r = await rows<{ class: string; response: RecommendationResponse }>(
    db,
    `SELECT class, response FROM ceo_actions WHERE org_id=$1 AND mode='recommended' AND response IS NOT NULL`,
    [orgId],
  );
  return agreementScores(r);
}

// ------------------------------------------------------------------------------------------------- undo

async function pre(
  tx: Tx | Ctx['pool'],
  orgId: string,
  name: string,
  pc: Record<string, unknown>,
  params: Record<string, any>,
): Promise<string | undefined> {
  if (name === 'resume-agent' || name === 'pause-agent') {
    const a = await one(tx, 'SELECT paused_at, status FROM agents WHERE id=$1 AND org_id=$2', [
      params.agent,
      orgId,
    ]);
    if (!a || a.status === 'retired') return 'the agent is gone';
    if ((pc.paused === true) !== !!a.paused_at)
      return pc.paused ? 'the agent is no longer paused' : 'the agent has been paused since';
  }
  if (name === 'priority') {
    const c = await one(tx, 'SELECT priority FROM cards WHERE id=$1 AND org_id=$2', [params.card, orgId]);
    if (!c) return 'the card is gone';
    if (c.priority !== pc.priority) return `the priority was changed again (it is ${c.priority} now)`;
  }
  if (name === 'depend-restore') {
    const c = await one(tx, 'SELECT status FROM cards WHERE id=$1 AND org_id=$2', [params.card, orgId]);
    if (!c) return 'the card is gone';
    if (c.status === 'done' || c.status === 'cancelled') return 'the card is closed';
    const now = (
      await rows(tx, 'SELECT depends_on_card_id AS id FROM card_dependencies WHERE card_id=$1', [params.card])
    ).map((r) => r.id as string);
    const expected = (pc.dependencies ?? []) as string[];
    if (now.length !== expected.length || !expected.every((id) => now.includes(id)))
      return 'the order of the card was changed again since';
    // An undo recorded with the kinds also checks that no kind changed since (an older record has none).
    const expectedKinds = pc.kinds as Record<string, string> | undefined;
    if (expectedKinds) {
      const kinds = new Map(
        (
          await rows(tx, 'SELECT depends_on_card_id AS id, kind FROM card_dependencies WHERE card_id=$1', [
            params.card,
          ])
        ).map((r) => [r.id as string, r.kind as string]),
      );
      if (Object.entries(expectedKinds).some(([id, k]) => kinds.has(id) && kinds.get(id) !== k))
        return 'the order of the card was changed again since';
    }
  }
  if (name === 'model' || name === 'seniority') {
    const a = await one(tx, 'SELECT model, seniority, status FROM agents WHERE id=$1 AND org_id=$2', [
      params.agent,
      orgId,
    ]);
    if (!a || a.status === 'retired') return 'the agent is gone';
    if (pc.model !== undefined && a.model !== pc.model)
      return `the model was changed again (it is ${a.model} now)`;
    if (pc.seniority !== undefined && a.seniority !== pc.seniority)
      return `the seniority was changed again (it is ${a.seniority} now)`;
  }
  if (name === 'unhire') {
    const a = await one(tx, 'SELECT status FROM agents WHERE id=$1 AND org_id=$2', [params.agent, orgId]);
    if (!a || a.status === 'retired') return 'the agent is gone already';
  }
  if (name === 'reopen-card') {
    const c = await one(tx, 'SELECT status FROM cards WHERE id=$1 AND org_id=$2', [params.card, orgId]);
    if (c?.status !== 'cancelled') return 'the card is not cancelled any more';
  }
  if (name === 'cancel-draft') {
    const c = await one(tx, 'SELECT status, claim_id FROM cards WHERE id=$1 AND org_id=$2', [
      params.card,
      orgId,
    ]);
    if (!c || ['done', 'cancelled'].includes(c.status)) return 'the card is closed already';
    if (c.claim_id) return 'an agent has started on the card';
  }
  if (name === 'backlog-reopen') {
    const b = await one(tx, 'SELECT status FROM backlog_items WHERE id=$1 AND org_id=$2', [
      params.item,
      orgId,
    ]);
    if (b?.status !== 'dropped') return 'the item is not dropped any more';
  }
  if (name === 'dismiss-item') {
    const d = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 AND org_id=$2', [params.item, orgId]);
    if (d?.status !== 'open') return 'the owner already decided it';
  }
  return undefined;
}

export interface UndoResult {
  kind: 'inverse' | 'compensating';
  message: string;
}

/** Inverses that run through the ordinary commands (each in its own transaction); the audit follows. */
async function runInverse(
  ctx: Ctx,
  user: AuthSession['user'],
  inv: { action: string; params: Record<string, any> },
): Promise<string> {
  const { cancelCard, dismissInto, patchCard, reopenCard, restoreCardOrder } = await import(
    './undo-commands.ts'
  );
  const { fireAgent, patchAgent, setAgentAllowedProjects } = await import('../commands/agents.ts');
  const p = inv.params;
  const unhire = async (agentId: string) => {
    const worked = await one(
      ctx.pool,
      `SELECT 1 FROM shifts WHERE agent_id=$1 AND status='ended' AND kind <> 'chat' LIMIT 1`,
      [agentId],
    );
    if (worked) {
      await setAgentAllowedProjects(ctx, user, agentId, []);
      return 'benched (it had already worked)';
    }
    await fireAgent(ctx, user, agentId);
    return 'retired (it had not worked yet)';
  };
  switch (inv.action) {
    case 'priority':
      await patchCard(ctx, user, p.card, { priority: p.to });
      return 'The priority is back.';
    case 'depend-restore':
      await restoreCardOrder(ctx, user, p.card, p.dependencies, p.kinds);
      return 'The order is back.';
    case 'model':
      await patchAgent(ctx, user, p.agent, { model: p.to, ...(p.effort ? { effort: p.effort } : {}) });
      return 'The model is back.';
    case 'seniority':
      await patchAgent(ctx, user, p.agent, { seniority: p.to });
      return 'The seniority is back.';
    case 'allow-restore':
      await setAgentAllowedProjects(ctx, user, p.agent, p.projectIds);
      return 'The agent works where it did before.';
    case 'unhire':
      return `The hire was ${await unhire(p.agent)}.`;
    case 'scale-undo': {
      for (const id of (p.hired ?? []) as string[]) await unhire(id);
      for (const r of (p.reduced ?? []) as Array<{ agent: string; prev: string[] | null }>)
        await setAgentAllowedProjects(ctx, user, r.agent, r.prev);
      return 'The team is as it was.';
    }
    case 'reopen-card':
      await reopenCard(ctx, user, p.card, p.stage, 'undo of the CEO cancelling this card');
      return 'The card is open again.';
    case 'cancel-draft':
      await cancelCard(ctx, user, p.card, 'undo of the CEO request');
      return 'The draft is cancelled.';
    case 'dismiss-item':
      await dismissInto(ctx, user, p.item);
      return 'The proposal is withdrawn.';
    case 'backlog-reopen': {
      const { reopenBacklogItem } = await import('../commands/backlog.ts');
      await reopenBacklogItem(ctx, user, p.item, 'The owner undid the CEO dropping it.');
      return 'The item is back on the backlog.';
    }
    default:
      throw conflict('not_reversible', `no undo for ${inv.action}`);
  }
}

const OUTSIDE_TX = new Set([
  'backlog-reopen',
  'priority',
  'depend-restore',
  'model',
  'seniority',
  'allow-restore',
  'unhire',
  'scale-undo',
  'reopen-card',
  'cancel-draft',
  'dismiss-item',
]);

/**
 * Undo (docs/design/ceo-agent-v2.md section 3.5): checks that the precondition still holds, runs the stored inverse as the
 * Owner, appends `CeoActionUndone`. A desk answer is compensating: it re-opens the question when no card it released has
 * been taken since; otherwise the answer stays and a correction goes on the card and the owner's desk.
 */
export async function undoCeoAction(
  ctx: Ctx,
  user: AuthSession['user'],
  orgId: string,
  actionId: string,
): Promise<UndoResult> {
  const a = await one(ctx.pool, 'SELECT * FROM ceo_actions WHERE id=$1 AND org_id=$2', [actionId, orgId]);
  if (!a) throw notFound('action not found');
  await requireOwner(ctx.pool, user.id, orgId);
  if (a.status === 'undone') throw conflict('already_undone', 'this action was already undone');
  if (a.status !== 'done' || !a.inverse)
    throw conflict(
      'not_reversible',
      'this action cannot be undone (it is not reversible, or it was only a recommendation)',
    );
  const inv = a.inverse as {
    kind: 'inverse' | 'compensating';
    action: string;
    params: Record<string, any>;
    preconditions: Record<string, unknown>;
    label: string;
  };
  let kind: 'inverse' | 'compensating' = inv.kind;
  let message = inv.label || 'Undone.';
  let withdrawn: string | undefined;
  const audit = (): AppendInput => ({
    streamId: streamId.ceo(orgId),
    event: { type: 'CeoActionUndone', payload: { actionId, orgId, by: user.id, kind } },
    actor: userActor(user.id),
    scope: orgScope(orgId),
  });
  if (OUTSIDE_TX.has(inv.action)) {
    const why = await pre(ctx.pool, orgId, inv.action, inv.preconditions, inv.params);
    if (why) throw conflict('stale', `cannot undo: ${why}`);
    message = await runInverse(ctx, user, inv);
    await withAppendTx(ctx.pool, async (tx) => {
      const cur = await one(tx, 'SELECT status FROM ceo_actions WHERE id=$1 FOR UPDATE', [actionId]);
      if (cur?.status === 'done') await ctx.store.append([audit()], { tx });
    });
  } else {
    await withAppendTx(ctx.pool, async (tx) => {
      const cur = await one(tx, 'SELECT status FROM ceo_actions WHERE id=$1 FOR UPDATE', [actionId]);
      if (cur?.status !== 'done') throw conflict('already_undone', 'this action was already undone');
      const why = await pre(tx, orgId, inv.action, inv.preconditions, inv.params);
      if (why) throw conflict('stale', `cannot undo: ${why}`);
      const events: AppendInput[] = [];
      if (inv.action === 'resume-agent' || inv.action === 'pause-agent') {
        const ag = await one(tx, 'SELECT * FROM agents WHERE id=$1', [inv.params.agent]);
        events.push({
          streamId: streamId.agent(inv.params.agent),
          event:
            inv.action === 'resume-agent'
              ? {
                  type: 'AgentResumed' as const,
                  payload: { agentId: inv.params.agent, by: user.id, viaCeo: false },
                }
              : {
                  type: 'AgentPaused' as const,
                  payload: { agentId: inv.params.agent, by: user.id, reason: 'undo', viaCeo: false },
                },
          actor: userActor(user.id),
          scope: agentScope(ag ?? { org_id: orgId }),
        });
      } else if (inv.action === 'reopen-question') {
        const item = await one(tx, 'SELECT * FROM desk_items WHERE id=$1', [inv.params.item]);
        if (!item || item.status !== 'answered')
          throw conflict('stale', 'cannot undo: the question is not answered any more');
        const cardIds: string[] = inv.params.unblocked ?? [];
        const cards = cardIds.length
          ? await rows(tx, 'SELECT * FROM cards WHERE id = ANY($1::uuid[])', [cardIds])
          : [];
        const untouched = cards.every((c) => c.status === 'queued' && !c.claim_id);
        if (untouched) {
          events.push({
            streamId: streamId.desk(item.id),
            event: {
              type: 'QuestionReopened' as const,
              payload: {
                deskItemId: item.id,
                by: { kind: 'user' as const, id: user.id },
                note: 'The owner undid the CEO answer.',
                blockedCardIds: cardIds,
              },
            },
            actor: userActor(user.id),
            scope: item.project_id
              ? { orgId, projectId: item.project_id, audience: 'project' as const }
              : orgScope(orgId),
          });
          message = 'The question is open again on your desk; the cards wait for your answer.';
        } else {
          kind = 'compensating';
          for (const c of cards)
            events.push(
              cardMessage(
                c,
                { kind: 'system' },
                'system',
                `The owner undid the CEO's answer to "${String(item.title).slice(0, 120)}": do not rely on it. Ask the owner if it matters for your work.`,
              ),
            );
          const noticeId = randomUUID();
          events.push({
            streamId: streamId.desk(noticeId),
            event: {
              type: 'DeskItemCreated' as const,
              payload: {
                deskItemId: noticeId,
                kind: 'alert' as const,
                subkind: 'ceo_notice',
                title: 'You undid a CEO answer, but work had already started',
                body: `Question: ${item.title}\n\nThe CEO answered: ${item.answer}\n\nA correction was posted on the cards. Tell the agents what you want instead.`,
                options: [],
                blocking: false,
                pinned: false,
                affectedCardIds: cardIds,
                askedBy: { kind: 'system' as const },
              },
            },
            actor: { kind: 'system' as const, id: null },
            scope: orgScope(orgId),
          });
          message = 'Work had already started: a correction was posted on the cards and on your desk.';
        }
      } else if (inv.action === 'unapprove-doc' || inv.action === 'unreject-doc') {
        const d = await one(tx, 'SELECT * FROM documents WHERE id=$1 AND org_id=$2 FOR UPDATE', [
          inv.params.doc,
          orgId,
        ]);
        if (!d) throw conflict('stale', 'cannot undo: the document is gone');
        if (d.approval_ceo_action_id !== actionId)
          throw conflict('stale', 'cannot undo: the document was decided again since');
        const scope = d.project_id
          ? { orgId, projectId: d.project_id as string, audience: 'project' as const }
          : orgScope(orgId);
        if (inv.action === 'unapprove-doc') {
          if (
            d.approval !== 'approved' ||
            d.status !== 'approved' ||
            d.approved_version !== inv.params.version
          )
            throw conflict('stale', `cannot undo: the document is ${d.approval ?? d.status} now`);
          if (!(await vaultRemovalPossible(tx, d)))
            throw conflict(
              'runner_too_old',
              'cannot undo: the Guildwise app on the computer that writes this vault must be updated to remove files',
            );
          events.push({
            streamId: streamId.document(d.id),
            event: {
              type: 'DocumentCeoApprovalUndone' as const,
              payload: { docId: d.id, actionId, by: user.id, version: d.approved_version },
            },
            actor: userActor(user.id),
            scope,
          });
          withdrawn = d.id as string;
          message = 'The document is out of the vault and waits for your approval again.';
        } else {
          if (d.approval !== 'rejected')
            throw conflict('stale', `cannot undo: the document is ${d.approval ?? d.status} now`);
          events.push({
            streamId: streamId.document(d.id),
            event: {
              type: 'DocumentCeoRejectionUndone' as const,
              payload: { docId: d.id, actionId, by: user.id },
            },
            actor: userActor(user.id),
            scope,
          });
          message = 'The document waits for your approval again.';
        }
      } else throw conflict('not_reversible', `no undo for ${inv.action}`);
      events.push(audit());
      await ctx.store.append(events, { tx });
    });
  }
  // The database said so first; the vault copy follows (retried by the scheduler while no workstation takes it).
  if (withdrawn)
    await unpublishDocument(ctx, withdrawn).catch((err) =>
      ctx.log.warn({ err, docId: withdrawn }, 'document vault removal failed'),
    );
  ctx.services.dispatcher.trigger();
  const { onUndo } = await import('./learning.ts');
  await onUndo(ctx, orgId, user.id, a as Row).catch((err) =>
    ctx.log.error({ err }, 'ceo undo learning failed'),
  );
  return { kind, message };
}

export type { AgentChanges };
