import { randomUUID } from 'node:crypto';
import {
  type Actor,
  type CardChanges,
  type CardOrigin,
  type CompletionAction,
  type CreateCardRequest,
  canManageCard,
  cardRef,
  DEFAULT_CARD_PRIORITY,
  emptyFields,
  type FillableCard,
  getStage,
  isMockField,
  missingForSpecify,
  moveRefusal,
  type PatchCardRequest,
  parseCardFields,
  requiredMissing,
  resolveOutcome,
  type Stage,
  streamId,
  type WorkflowCardView,
  type WorkflowDefinition,
  workflowHasDesignStage,
  workflowHasIntegrationGuard,
  workflowSupportsInvestigationOnly,
  workflowUsesRepos,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleCard, loadVisibleProject, projectRole } from '../authz/scope.ts';
import { loadWorkflowById, resolveWorkflow, type WorkflowVersionRow } from '../catalogue/loader.ts';
import { lineageKey, resolveProjectCardWorkflow } from '../catalogue/project-workflows.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { dependencyStates } from '../dispatcher/dependencies.ts';
import { projectHiredRoles } from '../dispatcher/staffing.ts';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { assertOrder, currentPrerequisites, orderAuthor, orderNotes } from './card-order.ts';
import { needsRepoScoping, singleRepoDefault } from './card-repo.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { dependentsDecisionEvents, supersedeDecisionEvents } from './dependency-decisions.ts';
import { enqueueHousekeepingAfterFinalize } from './housekeeping.ts';
import { integrationTestsDefault, integrationTestsOf, testDeploySkipReason } from './integration-tests.ts';
import { openLoopAlerts } from './loop-breaker.ts';
import { NO_VAULT_MESSAGE, projectHasVault } from './vaults.ts';

/**
 * The workflow that runs a card of this type in this project (docs/design/restructure.md section 8.1, and
 * docs/design/architect-and-workflows.md 4.1 once a project enables more than one): the explicit `workflowKey` when
 * given, else the project's default for the type, else the cross-project workflow (a research card in a code
 * project), otherwise none. The card carries that workflow version from then on, so the board shows its columns
 * next to the project's own.
 */
export async function resolveCardWorkflow(
  db: Queryable,
  project: Row,
  cardType: string,
  workflowKey?: string,
): Promise<WorkflowVersionRow | null> {
  return resolveProjectCardWorkflow(db, project, cardType, workflowKey);
}

/**
 * The stage a `CardSpecified` moves the card into, and the outcome's resolved stage. With the card (its flags) a target
 * stage whose `when` does not hold is skipped, like every other outcome (`resolveOutcome`): a card without
 * "Investigate & design" goes from Spec straight to Build. Without a card the raw target of the outcome is returned.
 */
export function specifyTarget(
  def: WorkflowDefinition,
  card?: CardView,
): { from: string; to: string; stage: Stage } {
  const initial = getStage(def, def.initialStage) as Stage;
  const o =
    initial.outcomes.find((x) => x.event === 'CardSpecified') ??
    initial.outcomes.find((x) => x.kind === 'success');
  let to = initial.id;
  if (initial.kind === 'manual' && o) to = card ? resolveOutcome(def, card, initial.id, o.id).toStage : o.to;
  return { from: initial.id, to, stage: getStage(def, to) as Stage };
}

/** A card as the workflow engine and the required-field checks see it. */
export type CardView = FillableCard & WorkflowCardView;

/**
 * A card row as the workflow engine reads it (`when` on stages and outcomes): the raw columns plus the camelCase names
 * the workflows use (`docsNeeded`, `designNeeded`, `investigationOnly`, `riskTier`, ...), then `fields`.
 */
export function workflowView(c: Row): WorkflowCardView {
  // A card that has a QA document is in the manual QA flow: its QA stages are active (`when manualQa` / `qaAgent`).
  // The flags for a card that has not left Finalize are derived by `finalizeNext` (commands/qa-flow.ts).
  return {
    ...c,
    ...cardView(c),
    ...(c.qa ? { manualQa: true, qaAgent: true } : {}),
    // lean team: decided by the last review approval; `mergeReview` is only ever moved to by the server.
    ownerApproval: c.owner_approval_required === true,
    // code v7: decided at the design hand-off (project setting, card switch, high-risk paths).
    designGate: c.design_gate_required === true,
    // code v9: the design is with another architect for review (switch "Design approval" at "Ada decides").
    designReview: c.design_approval?.route === 'architect' && c.design_approval?.state === 'reviewing',
  };
}

export function cardView(c: Row): CardView {
  return {
    title: c.title,
    cardType: c.card_type,
    repoId: c.repo_id,
    completionAction: c.completion_action,
    docsNeeded: c.docs_needed,
    designNeeded: c.design_needed ?? false,
    investigationOnly: c.investigation_only ?? false,
    riskTier: c.risk_tier,
    priority: c.priority,
    fields: c.fields,
  };
}

/** True when mock-runtime fields may be used in this project: `AOM_MOCK_UI=true`, or a simulation organization. */
export async function mockFieldsAllowed(ctx: Ctx, db: Queryable, projectId: string): Promise<boolean> {
  if (ctx.config.mockUi) return true;
  const o = await one(
    db,
    'SELECT o.simulation FROM projects p JOIN organizations o ON o.id = p.org_id WHERE p.id=$1',
    [projectId],
  );
  return !!o?.simulation;
}

/** Mock-runtime fields are refused unless the server runs with `AOM_MOCK_UI=true` or the project's org is a simulation. */
export async function assertNoMockFields(
  ctx: Ctx,
  db: Queryable,
  projectId: string,
  fields: Record<string, unknown> | undefined,
) {
  if (ctx.config.mockUi || !fields) return;
  const used = Object.keys(fields).filter(
    (k) => isMockField(k) && fields[k] !== undefined && fields[k] !== null,
  );
  if (!used.length || (await mockFieldsAllowed(ctx, db, projectId))) return;
  throw unprocessable(
    'mock_fields_disabled',
    `mock runtime fields (${used.join(', ')}) are only available when the server runs with AOM_MOCK_UI=true or in a simulation organization`,
    { fields: used },
  );
}

async function assertRepoInProject(tx: Tx, projectId: string, repoId: string) {
  const r = await one(
    tx,
    'SELECT 1 FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
    [repoId, projectId],
  );
  if (!r) throw badRequest('invalid_repo', 'repository does not belong to this project');
}

/** Who a card command acts as, and where the card comes from: the BA's intake chat creates cards as `intake`. */
/**
 * Only people choose how a card lands (#52): an agent that names a completion action is refused, never silently
 * ignored, so the message teaches it. System actors (spawned cards) and people are unaffected.
 */
export function assertActorMaySetCompletionAction(
  actor: AppendInput['actor'] | undefined,
  completionAction: unknown,
): void {
  if (actor?.kind === 'agent' && completionAction !== undefined)
    throw badRequest(
      'completion_action_not_allowed',
      "agents may not set the completion action: the project's default applies to every card you create or update. Leave completionAction out; if this card needs a different landing, ask the manager to change it on the card page.",
    );
}

export interface CardActing {
  origin?: CardOrigin;
  actor?: AppendInput['actor'];
  /** The card that causes this one (a sub-workflow child): `parent_card_id`. */
  parentCardId?: string;
  /** The text came from outside (an API key): the written fields are marked in `card_untrusted` in the same transaction. */
  outside?: OutsideMark;
  /**
   * An API key route already decided with `keyMayChangeCard` that its key may change this card (card access 'all'):
   * the operator then needs only to be an active member of the card's project, not its owner.
   */
  keyMayChange?: boolean;
}

/** The card the user may change: `loadManageable`, or any visible card when a key route vouched for it. */
const changeableCard = async (tx: Tx, user: AuthSession['user'], idOrRef: string, acting: CardActing) =>
  acting.keyMayChange
    ? (await loadVisibleCard(tx, user.id, idOrRef)).card
    : loadManageable(tx, user, idOrRef);

/** Which card text an outside writer set. A mark is only ever widened, never removed. */
export interface OutsideMark {
  source: 'api_key' | 'public_form';
  /** Absent when the key cannot be found any more (the label then says only "API key"). */
  keyId?: string;
  fields: string[];
  title: boolean;
}

async function markOutside(tx: Tx, orgId: string, cardId: string, m: OutsideMark): Promise<void> {
  if (m.fields.length === 0 && !m.title) return;
  await tx.query(
    `INSERT INTO card_untrusted (card_id, org_id, source, key_id, fields, title, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (card_id) DO UPDATE SET
       fields = ARRAY(SELECT DISTINCT unnest(card_untrusted.fields || EXCLUDED.fields) ORDER BY 1),
       title = card_untrusted.title OR EXCLUDED.title,
       key_id = COALESCE(card_untrusted.key_id, EXCLUDED.key_id)`,
    [cardId, orgId, m.source, m.keyId ?? null, m.fields, m.title],
  );
}

/**
 * The Investigate & design flags of a new card: `designNeeded` defaults to the project's design step setting (off unless
 * the project opted in) and only exists in a workflow that has the stage; `investigationOnly` forces `designNeeded`.
 */
export function architectFlags(
  def: WorkflowDefinition,
  project: Row,
  req: { designNeeded?: boolean; investigationOnly?: boolean },
  /** Nobody on the project is an architect: no design (investigation-only cards still wait for one). */
  hasArchitect = true,
): { designNeeded: boolean; investigationOnly: boolean } {
  const hasStage = workflowHasDesignStage(def);
  const investigationOnly = req.investigationOnly ?? false;
  if (investigationOnly) {
    if (!hasStage || !workflowSupportsInvestigationOnly(def))
      throw badRequest(
        'investigation_not_supported',
        `workflow '${def.key}' has no Investigate & design stage, so a card cannot be investigation-only`,
      );
    if (req.designNeeded === false)
      throw badRequest(
        'investigation_needs_design',
        'an investigation-only card always runs Investigate & design: designNeeded cannot be false',
      );
    return { designNeeded: true, investigationOnly: true };
  }
  if (req.designNeeded === true && !hasStage)
    throw badRequest('design_not_supported', `workflow '${def.key}' has no Investigate & design stage`);
  if (!hasArchitect) return { designNeeded: false, investigationOnly: false };
  return {
    designNeeded: hasStage
      ? (req.designNeeded ?? def.defaults?.designNeeded ?? project.design_step === true)
      : false,
    investigationOnly: false,
  };
}

export async function createCard(
  ctx: Ctx,
  user: AuthSession['user'],
  req: CreateCardRequest,
  acting: CardActing = {},
): Promise<{ cardId: string; missing?: string[]; scoping?: { queued: boolean; text: string } }> {
  return withAppendTx(ctx.pool, async (tx) => {
    const created = await createCardIn(ctx, tx, user, req, acting);
    // "Not sure which repository": the card has none and the project has several; the BA finds out (a `spec_card` task).
    if (req.findRepo && req.specify && created.missing?.includes('repoId')) {
      const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [created.cardId])) as Row;
      if (await needsRepoScoping(tx, card)) {
        const { completeDraft } = await import('./ba-intake.ts');
        const scoping = await completeDraft(ctx, tx, card.org_id, user, created.cardId, created.missing);
        return { ...created, scoping };
      }
    }
    return created;
  });
}

export async function createCardIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  req: CreateCardRequest,
  acting: CardActing = {},
): Promise<{ cardId: string; ref: string; missing?: string[] }> {
  const actor = acting.actor ?? userActor(user.id);
  assertActorMaySetCompletionAction(acting.actor, req.completionAction);
  const project = await loadVisibleProject(tx, user.id, req.projectId);
  if (project.status !== 'active') throw conflict('project_archived', 'project is archived');
  const projectWf = await resolveWorkflow(tx, project.org_id, project.workflow_key);
  if (!projectWf) throw badRequest('unknown_workflow', `workflow '${project.workflow_key}' is not available`);
  const wf = await resolveCardWorkflow(tx, project, req.cardType, req.workflowKey);
  if (!wf) {
    throw badRequest(
      'invalid_card_type',
      `card type '${req.cardType}' is not allowed in workflow '${projectWf.definition.key}'`,
    );
  }
  const def = wf.definition;
  await assertNoMockFields(ctx, tx, project.id, req.fields);
  if (req.interestId) {
    // A research card in a project that cites an interest: the interest must be visible to the user.
    const interest = await one(
      tx,
      `SELECT 1 AS x FROM interests i JOIN project_members pm ON pm.project_id = i.project_id
        AND pm.user_id = $2 AND pm.status = 'active' WHERE i.id = $1`,
      [req.interestId, user.id],
    );
    if (!interest) throw notFound('interest not found');
  }
  const parsed = parseCardFields(def.fieldSet, { ...emptyFields(def.fieldSet), ...req.fields });
  if (!parsed.success) throw badRequest('invalid_fields', 'card fields are invalid', parsed.error.issues);
  await assertVaultReportPath(tx, project.id, parsed.data);
  // Integration tests (backlog #59): the card follows the project's integration test setting (Environments > Test copies) unless it was told otherwise.
  if (workflowHasIntegrationGuard(def) && parsed.data.integrationTests === undefined)
    parsed.data.integrationTests = await integrationTestsDefault(tx, project.id);

  let repoId = req.repoId;
  // A card whose workflow works in the vault (research in a code project) never takes a repository.
  if (!workflowUsesRepos(def)) repoId = undefined;
  else if (repoId) await assertRepoInProject(tx, project.id, repoId);
  else repoId = await singleRepoDefault(tx, project.id, def);
  // No completion action named: the card inherits the project's default (resolved when it is used), so only a
  // deliberate override is stored on the card.
  const completionAction: CompletionAction | undefined = req.completionAction;
  const dependencies = req.dependencies ?? [];
  await assertOrder(tx, { projectId: project.id, next: dependencies });
  const dependencyKinds = req.dependencyKinds ?? {};
  assertKindsWithin(dependencyKinds, dependencies);

  const number = Number(
    (await one(tx, 'SELECT next_card_number FROM projects WHERE id=$1 FOR UPDATE', [project.id]))
      ?.next_card_number,
  );
  const cardId = randomUUID();
  const hasArchitect = (await projectHiredRoles(tx, project.org_id, project.id)).has('architect');
  const { designNeeded, investigationOnly } = architectFlags(def, project, req, hasArchitect);
  const view: CardView = {
    title: req.title,
    cardType: req.cardType,
    repoId: repoId ?? null,
    completionAction: completionAction ?? null,
    docsNeeded: req.docsNeeded ?? false,
    designNeeded,
    investigationOnly,
    riskTier: null,
    priority: req.priority ?? DEFAULT_CARD_PRIORITY,
    fields: parsed.data,
  };
  const target = specifyTarget(def, view);
  const scope = projectScope(project.org_id, project.id);
  const events: AppendInput[] = [
    {
      streamId: streamId.card(cardId),
      event: {
        type: 'CardCreated',
        payload: {
          cardId,
          projectId: project.id,
          number,
          ref: cardRef(project.key, number),
          title: req.title,
          cardType: req.cardType,
          workflowVersionId: wf.id,
          stage: def.initialStage,
          status: 'draft',
          fields: parsed.data,
          ownerUserId: user.id,
          ...(req.interestId ? { interestId: req.interestId } : {}),
          origin: acting.origin ?? 'manual',
          ...(acting.parentCardId ? { parentCardId: acting.parentCardId } : {}),
          scheduled: false,
          repoId,
          priority: req.priority ?? DEFAULT_CARD_PRIORITY,
          priorityScale: 2,
          docsNeeded: req.docsNeeded ?? false,
          designNeeded,
          investigationOnly,
          ...(req.mergeMainFirst !== undefined && req.mergeMainFirst !== null
            ? { mergeMainFirst: req.mergeMainFirst }
            : {}),
          completionAction,
          dependencies,
          ...(Object.keys(dependencyKinds).length ? { dependencyKinds } : {}),
          requiredCapabilities: [],
        },
      },
      actor,
      scope,
    },
  ];
  let missing: string[] | undefined;
  if (req.specify) {
    missing = missingForSpecify(def, view);
    if (missing.length === 0) {
      missing = undefined;
      events.push({
        streamId: streamId.card(cardId),
        event: { type: 'CardSpecified', payload: { cardId, fromStage: target.from, toStage: target.to } },
        actor,
        scope,
      });
    }
  }
  await ctx.store.append(events, { tx });
  if (acting.outside) await markOutside(tx, project.org_id, cardId, acting.outside);
  return { cardId, ref: cardRef(project.key, number), missing };
}

export async function loadManageable(tx: Tx, user: AuthSession['user'], idOrRef: string) {
  const { card, role } = await loadVisibleCard(tx, user.id, idOrRef);
  if (!canManageCard({ userId: user.id, projectRole: role, cardOwnerUserId: card.owner_user_id })) {
    throw forbidden('only the card owner or the project owner can do this');
  }
  return card;
}

/** A dependency kind may only name a card that is (or becomes) a dependency of the card. */
function assertKindsWithin(kinds: Record<string, unknown>, dependencies: string[]): void {
  const stray = Object.keys(kinds).filter((id) => !dependencies.includes(id));
  if (stray.length)
    throw badRequest(
      'invalid_dependency',
      'dependencyKinds names a card that is not a dependency of this card',
    );
}

/**
 * What may change on which card. Heavy edits (title, fields, repository, flags, dependencies) need a draft or a queued,
 * unclaimed card. Light keys do not (#54): `priority` and `completionAction` change on any open card, claimed or not;
 * the risk tier changes on any open card. A pending merge (finalize awaiting approval or running) already captured the
 * completion action and the risk tier, so those two wait until it is settled. A done card still takes a priority
 * (it is the priority the card gets if it is reopened); a cancelled card takes nothing.
 */
export function editRefusal(card: Row, patch: PatchCardRequest): { code: string; message: string } | null {
  const {
    riskTier,
    reason: _reason,
    priority: _priority,
    completionAction,
    integrationTests,
    ...rest
  } = patch;
  const edits = Object.entries(rest).some(([, v]) => v !== undefined);
  if (
    card.status === 'cancelled' ||
    (card.status === 'done' &&
      (edits || riskTier !== undefined || completionAction !== undefined || integrationTests !== undefined))
  )
    return { code: 'card_closed', message: `card is ${card.status}` };
  if (edits) {
    if (card.claim_id || card.status === 'claimed')
      return {
        code: 'card_claimed',
        message: `${card.ref} is being worked on right now: release the claim (or wait for the shift to end) before editing it`,
      };
    if (card.status !== 'draft' && card.status !== 'queued')
      return {
        code: 'card_not_editable',
        message: `${card.ref} is ${card.status}: only a draft or a queued, unclaimed card can be edited`,
      };
  }
  const pending =
    card.finalize_state === 'awaiting_approval' ||
    card.finalize_state === 'checking' ||
    card.finalize_state === 'running';
  if (riskTier !== undefined && pending)
    return {
      code: 'finalize_pending',
      message: `${card.ref} has a merge pending: settle it before changing the risk tier`,
    };
  if (completionAction !== undefined && completionAction !== card.completion_action && pending)
    return {
      code: 'finalize_pending',
      message: `${card.ref} is being finalised with the completion action it had when the finalise was requested: settle it first; the new action applies to the next finalise`,
    };
  return null;
}

/**
 * Changes to the Investigate & design flags of an existing card: only until the investigation has happened (the card is
 * still in its first stage or in the investigate stage), and `investigationOnly` always implies `designNeeded`.
 */
function patchArchitectFlags(
  card: Row,
  def: WorkflowDefinition | undefined,
  patch: PatchCardRequest,
  /** Nobody on the project is an architect: a card that is not investigation-only gets no design. */
  hasArchitect = true,
): Pick<CardChanges, 'designNeeded' | 'investigationOnly' | 'mergeMainFirst'> {
  const out: Pick<CardChanges, 'designNeeded' | 'investigationOnly' | 'mergeMainFirst'> = {};
  if (patch.mergeMainFirst !== undefined && patch.mergeMainFirst !== (card.merge_main_first ?? null))
    out.mergeMainFirst = patch.mergeMainFirst;
  if (patch.designNeeded === undefined && patch.investigationOnly === undefined) return out;
  if (!def || !workflowHasDesignStage(def))
    throw badRequest('design_not_supported', "this card's workflow has no Investigate & design stage");
  const wf0 = getStage(def, def.initialStage);
  if (card.stage !== wf0?.id && !String(card.stage).startsWith('investigate'))
    throw conflict(
      'design_locked',
      `${card.ref} is past the Investigate & design stage: it can no longer be switched`,
    );
  let design: boolean = patch.designNeeded ?? card.design_needed;
  const only: boolean = patch.investigationOnly ?? card.investigation_only;
  if (only) {
    if (!workflowSupportsInvestigationOnly(def))
      throw badRequest(
        'investigation_not_supported',
        "this card's workflow cannot hold investigation-only cards",
      );
    if (patch.designNeeded === false)
      throw badRequest(
        'investigation_needs_design',
        'an investigation-only card always runs Investigate & design: designNeeded cannot be false',
      );
    design = true;
  } else if (!hasArchitect) design = false;
  if (design !== card.design_needed) out.designNeeded = design;
  if (only !== card.investigation_only) out.investigationOnly = only;
  return out;
}

export async function patchCard(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  patch: PatchCardRequest,
  acting: CardActing = {},
): Promise<string> {
  return withAppendTx(ctx.pool, async (tx) => {
    const card = await changeableCard(tx, user, idOrRef, acting);
    if (patch.riskTier !== undefined && !patch.reason)
      throw unprocessable('reason_required', 'a reason is required to override the risk tier');
    const refusal = editRefusal(card, patch);
    if (refusal) throw conflict(refusal.code, refusal.message);
    return patchCardIn(ctx, tx, user, idOrRef, patch, acting);
  });
}

export async function patchCardIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  idOrRef: string,
  patch: PatchCardRequest,
  acting: CardActing = {},
): Promise<string> {
  const card = await changeableCard(tx, user, idOrRef, acting);
  if (card.status === 'cancelled' || card.status === 'done') {
    const closed = editRefusal(card, patch);
    if (closed) throw conflict(closed.code, closed.message);
  }
  assertActorMaySetCompletionAction(acting.actor, patch.completionAction);
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  const changes: CardChanges = {};
  if (patch.title !== undefined && patch.title !== card.title) changes.title = patch.title;
  if (patch.priority !== undefined && patch.priority !== card.priority) changes.priority = patch.priority;
  if (patch.docsNeeded !== undefined && patch.docsNeeded !== card.docs_needed)
    changes.docsNeeded = patch.docsNeeded;
  if (patch.completionAction !== undefined && patch.completionAction !== card.completion_action) {
    changes.completionAction = patch.completionAction;
  }
  if (
    patch.designNeeded !== undefined ||
    patch.investigationOnly !== undefined ||
    patch.mergeMainFirst !== undefined
  ) {
    const hasArchitect = (await projectHiredRoles(tx, card.org_id, card.project_id)).has('architect');
    const flags = patchArchitectFlags(card, wf?.definition, patch, hasArchitect);
    Object.assign(changes, flags);
  }
  if (patch.repoId !== undefined && patch.repoId !== card.repo_id) {
    // Once the card has a worktree or a branch, its repository is where the work is: a change would orphan them.
    if (card.worktree_path || card.branch_name)
      throw conflict(
        'repo_locked',
        `${card.ref} already has a branch or a worktree in its current repository, and moving the card would leave them behind on the computer: cancel this card and create a new one in the right repository`,
      );
    if (patch.repoId) await assertRepoInProject(tx, card.project_id, patch.repoId);
    changes.repoId = patch.repoId;
  }
  // An override sticks even when it names the tier the diff computed: from now on the diff cannot change it.
  if (
    patch.riskTier !== undefined &&
    (patch.riskTier !== card.risk_tier || (patch.riskTier !== null && !card.risk_tier_overridden))
  ) {
    changes.riskTier = patch.riskTier;
    changes.riskTierOverridden = patch.riskTier !== null;
  }
  if (patch.fields !== undefined) {
    await assertNoMockFields(ctx, tx, card.project_id, patch.fields);
    // A field sent as null is removed from the card.
    const merged: Record<string, unknown> = { ...card.fields };
    for (const [k, v] of Object.entries(patch.fields)) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    const parsed = parseCardFields(wf?.definition.fieldSet ?? 'code', merged);
    if (!parsed.success) throw badRequest('invalid_fields', 'card fields are invalid', parsed.error.issues);
    // Only a path that is new on this card is checked: a card that already has one can still be edited.
    if ((parsed.data as Record<string, unknown>).reportPath !== (card.fields as Row | null)?.reportPath)
      await assertVaultReportPath(tx, card.project_id, parsed.data);
    changes.fields = parsed.data;
  }
  if (patch.dependencies !== undefined) {
    await assertOrder(tx, {
      projectId: card.project_id,
      card: { id: card.id, ref: card.ref, status: card.status },
      next: patch.dependencies,
    });
    changes.dependencies = patch.dependencies;
  }
  if (patch.dependencyKinds !== undefined) {
    const set = patch.dependencies ?? (await currentPrerequisites(tx, card.id));
    assertKindsWithin(patch.dependencyKinds, set);
    if (Object.keys(patch.dependencyKinds).length) changes.dependencyKinds = patch.dependencyKinds;
  }
  if (patch.integrationTests !== undefined) {
    const current = (changes.fields ?? card.fields ?? {}) as Record<string, unknown>;
    if (current.integrationTests !== patch.integrationTests) {
      // A light key like the priority (any open card), but only until the Test stage has started: after that the
      // environment, the shift and the suite results exist.
      const stages = wf?.definition.stages ?? [];
      const testAt = stages.findIndex((s) => s.id === 'test');
      const at = stages.findIndex((s) => s.id === card.stage);
      if (testAt >= 0 && at >= testAt)
        throw conflict('test_started', `${card.ref} has reached its Test stage: the choice is made`);
      changes.fields = { ...current, integrationTests: patch.integrationTests };
    }
  }
  if (Object.keys(changes).length === 0) return card.id as string;
  // An order that changes shows in both card threads, whoever sets it.
  const orderThread = changes.dependencies
    ? (
        await orderNotes(
          tx,
          card,
          await currentPrerequisites(tx, card.id),
          changes.dependencies,
          await orderAuthor(tx, user, acting.actor),
          undefined,
          changes.dependencyKinds,
        )
      ).notes
    : [];
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardUpdated',
          payload: {
            cardId: card.id,
            changes,
            ...(changes.riskTier !== undefined && patch.reason ? { reason: patch.reason } : {}),
          },
        },
        actor: acting.actor ?? userActor(user.id),
        scope: projectScope(card.org_id, card.project_id),
      },
      ...orderThread,
      // A cancelled card removed from the dependencies: its open decision is no longer needed.
      ...(changes.dependencies
        ? await supersedeDecisionEvents(
            tx,
            { cardId: card.id, keep: changes.dependencies },
            'edited',
            acting.actor ?? userActor(user.id),
            { kind: 'user', userId: user.id },
          )
        : []),
    ],
    { tx },
  );
  if (acting.outside) {
    // Only what actually changed is outside text now: a field sent with its current value stays as it was.
    const before = (card.fields ?? {}) as Record<string, unknown>;
    const after = (changes.fields ?? {}) as Record<string, unknown>;
    const fields = changes.fields
      ? acting.outside.fields.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      : [];
    await markOutside(tx, card.org_id, card.id, {
      ...acting.outside,
      fields,
      title: acting.outside.title && changes.title !== undefined,
    });
  }
  return card.id as string;
}

/** A card report path `vault:...` needs a knowledge vault for the project (the runner refuses the report otherwise). */
async function assertVaultReportPath(db: Queryable, projectId: string, fields: unknown): Promise<void> {
  const p = (fields as { reportPath?: unknown } | null | undefined)?.reportPath;
  if (typeof p === 'string' && p.trim().startsWith('vault:') && !(await projectHasVault(db, projectId)))
    throw badRequest(
      'no_vault',
      `the report path '${p.trim()}' needs a knowledge vault. ${NO_VAULT_MESSAGE}`,
    );
}

export async function specifyCard(ctx: Ctx, user: AuthSession['user'], idOrRef: string): Promise<string> {
  return withAppendTx(ctx.pool, (tx) => specifyCardIn(ctx, tx, user, idOrRef));
}

export async function specifyCardIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  idOrRef: string,
  acting: CardActing = {},
): Promise<string> {
  const card = await loadManageable(tx, user, idOrRef);
  if (card.status !== 'draft') throw conflict('not_draft', 'only draft cards can be specified');
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  if (!wf) throw conflict('unknown_workflow', 'card workflow is missing');
  const target = specifyTarget(wf.definition, cardView(card));
  const missing = missingForSpecify(wf.definition, cardView(card));
  if (missing.length) {
    throw unprocessable('missing_fields', `missing required fields: ${missing.join(', ')}`, { missing });
  }
  await assertVaultReportPath(tx, card.project_id, card.fields);
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardSpecified',
          payload: { cardId: card.id, fromStage: card.stage, toStage: target.to },
        },
        actor: acting.actor ?? userActor(user.id),
        scope: projectScope(card.org_id, card.project_id),
      },
    ],
    { tx },
  );
  return card.id as string;
}

export async function commentOnCard(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  body: string,
  data: Record<string, unknown> = {},
) {
  return withAppendTx(ctx.pool, async (tx) => {
    const { card } = await loadVisibleCard(tx, user.id, idOrRef);
    const msg = cardMessage(card, { kind: 'user', userId: user.id }, 'comment', body, data);
    await ctx.store.append([msg], { tx });
    return { cardId: card.id as string, messageId: (msg.event.payload as { messageId: string }).messageId };
  });
}

export function releaseEvents(card: Row, actorUserId: string, reason: 'manual'): AppendInput[] {
  if (!card.claim_id) return [];
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'ClaimReleased',
        payload: { cardId: card.id, claimId: card.claim_id, agentId: card.claimed_by_agent_id, reason },
      },
      actor: userActor(actorUserId),
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}

/**
 * A card put into the Test stage by a person (a manual move, a reopen) skips the server-run Test deploy stage, which is
 * what normally leaves it ready for the tester (`cards.test_deploy_state`; the dispatcher's `envReady` offers a card in
 * an `envStrict` stage only when that is `skipped` or the card has a healthy environment). So the move does what Test
 * deploy would have done:
 * - nothing to start (integration tests off, remote target, opted-out card, suite card): the same `TestDeployResolved`
 *   with result `skipped` that the stage appends, right after the move;
 * - an environment is needed: the card is routed through the Test deploy stage instead (it starts the environment for
 *   the card's commit and moves on to Test when it is healthy). Duplicating the start here would be a second path to keep right.
 * Any other target stage is returned unchanged.
 */
async function testDeployRouting(
  tx: Tx,
  card: Row,
  def: WorkflowDefinition,
  stage: { id: string; kind: string; envStrict?: boolean },
): Promise<{ toStage: string; after: AppendInput[]; note?: string }> {
  const deploy = def.stages.find((s) => s.kind === 'server' && s.server?.action === 'test_deploy');
  if (stage.kind !== 'agent' || !stage.envStrict || !deploy) return { toStage: stage.id, after: [] };
  const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
  const skip = testDeploySkipReason(card, project, integrationTestsOf(project));
  if (!skip)
    return { toStage: deploy.id, after: [], note: `${deploy.label} starts the test environment first` };
  return {
    toStage: stage.id,
    after: [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'TestDeployResolved',
          payload: {
            cardId: card.id,
            result: 'skipped',
            reason: skip,
            ...(card.head_sha ? { sha: card.head_sha } : {}),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(card.org_id, card.project_id),
      },
    ],
  };
}

/** What a manual move needs from its caller beyond the user: who the move is attributed to (default: the user). */
export interface MoveOptions {
  /** The actor of the events, e.g. the CEO agent acting for the user. */
  actor?: Actor;
  /** The name shown in the notes ("moved by <name>"); default the user's display name. */
  by?: string;
}

export interface MoveResult {
  cardId: string;
  /** Set when the move is accepted but nothing will run in the target stage yet (its dependencies have not landed). */
  notice?: string;
}

/** Moves a card (see `moveCardWithNotice`); returns the card id. Signature kept for the callers that only need that. */
export async function moveCard(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  toStage: string,
  reason: string,
  opts: MoveOptions = {},
): Promise<string> {
  return (await moveCardWithNotice(ctx, user, idOrRef, toStage, reason, opts)).cardId;
}

/**
 * A manual move (owner/manager). The card's open blockers (questions, stop-loss, loop-park, repeat items: anything that
 * holds it) are dismissed with the note "moved by <who>" through `DeskItemResolved` events, and `CardMovedByManager`
 * clears `blocked_since`, the back-off and the blockers that are left (an answer's "keep parked" and items that block
 * other cards too). A target stage whose dependencies have not landed is still accepted; the result carries a notice,
 * because the dispatcher starts nothing there until they land.
 */
export async function moveCardWithNotice(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  toStage: string,
  reason: string,
  opts: MoveOptions = {},
): Promise<MoveResult> {
  return withAppendTx(ctx.pool, async (tx) => {
    const card = await loadManageable(tx, user, idOrRef);
    return moveCardIn(ctx, tx, user, card, toStage, reason, opts);
  });
}

/**
 * The body of a manual move (see `moveCardWithNotice`) in the caller's transaction, with no permission check: the caller
 * has loaded `card` (under its lock) and decided the move is allowed.
 */
export async function moveCardIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  card: Row,
  toStage: string,
  reason: string,
  opts: MoveOptions = {},
): Promise<MoveResult> {
  {
    if (['done', 'cancelled'].includes(card.status)) throw conflict('card_closed', `card is ${card.status}`);
    const wf = await loadWorkflowById(tx, card.workflow_version_id);
    const stage = wf ? getStage(wf.definition, toStage) : undefined;
    if (!wf || !stage)
      throw badRequest('unknown_stage', `stage '${toStage}' does not exist in this card's workflow`);
    const refusal = moveRefusal(wf.definition, stage);
    if (refusal) throw badRequest(refusal.code, refusal.message);
    const missing = stage.kind === 'agent' ? requiredMissing(cardView(card), stage) : [];
    if (missing.length)
      throw unprocessable('missing_fields', `missing required fields: ${missing.join(', ')}`, { missing });
    const status = stage.kind === 'manual' ? 'draft' : 'queued';
    const routed = await testDeployRouting(tx, card, wf.definition, stage);
    const actor = opts.actor ?? userActor(user.id);
    const by = opts.by ?? user.displayName;
    const resolvedBy =
      actor.kind === 'agent' && actor.id
        ? { kind: 'agent' as const, agentId: actor.id }
        : actor.kind === 'user'
          ? { kind: 'user' as const, userId: user.id }
          : { kind: 'system' as const };
    const scope = projectScope(card.org_id, card.project_id);
    // Moving a card out of manual QA closes the person's desk item.
    const approval = card.approval as { deskItemId?: string | null; stageId?: string; state?: string } | null;
    const qa =
      card.stage === 'qa_steps' || card.stage === 'manual_qa'
        ? (card.qa as { deskItemId?: string | null } | null)
        : approval?.state === 'open' && approval.stageId === card.stage
          ? approval
          : null;
    const qaItem = qa?.deskItemId
      ? await one(tx, 'SELECT status FROM desk_items WHERE id=$1', [qa.deskItemId])
      : undefined;
    const qaOpen = qaItem?.status === 'open' && qa?.deskItemId ? qa.deskItemId : null;
    // Every other open item that holds only this card is dismissed; one that holds other cards too stays open for them
    // (the projection drops this card's blocker row).
    const blockers = await rows(
      tx,
      `SELECT d.id FROM card_blockers b JOIN desk_items d ON d.id = b.desk_item_id
        WHERE b.card_id=$1 AND d.status='open' AND d.id IS DISTINCT FROM $2::uuid
          AND NOT EXISTS (SELECT 1 FROM unnest(d.affected_card_ids) x WHERE x <> $1::uuid)
        ORDER BY d.created_at`,
      [card.id, qaOpen],
    );
    const dismiss = (deskItemId: string, note: string): AppendInput => ({
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemResolved' as const,
        payload: { deskItemId, resolution: 'dismissed' as const, note, by: resolvedBy },
      },
      actor,
      scope,
    });
    const events: AppendInput[] = [
      ...(qaOpen ? [dismiss(qaOpen, `Moved to ${toStage} by ${by}`)] : []),
      ...blockers.map((b) => dismiss(b.id as string, `moved by ${by}`)),
      ...releaseEvents(card, user.id, 'manual'),
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardMovedByManager',
          payload: {
            cardId: card.id,
            fromStage: card.stage,
            toStage: routed.toStage,
            status,
            reason,
            clearsBlockers: true,
          },
        },
        actor,
        scope,
      },
      ...routed.after,
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `Moved from ${card.stage} to ${toStage} by ${by}: ${reason}${routed.toStage !== toStage ? ` (${routed.note})` : ''}`,
      ),
    ];
    await ctx.store.append(events, { tx });
    // The dependency gate holds every stage but planning and design: say so instead of leaving the card looking stuck.
    let notice: string | undefined = routed.note
      ? `The card went to ${routed.toStage} first: ${routed.note}, then it moves on to ${stage.label}.`
      : undefined;
    if (stage.kind === 'agent' && toStage !== 'planning' && !toStage.startsWith('investigate')) {
      // Only what holds the target stage: an 'only the order' dependency holds only Finalize (where it acts as one).
      const unlanded = (await dependencyStates(tx, card.id)).filter(
        (d) => !d.landed && (d.actsAs === 'code' || toStage === 'finalize'),
      );
      if (unlanded.length)
        notice = `The card moved, but nothing will run in ${stage.label} until ${unlanded.map((d) => d.ref).join(', ')} ${unlanded.length === 1 ? 'has' : 'have'} landed.`;
    }
    return { cardId: card.id as string, ...(notice ? { notice } : {}) };
  }
}

/**
 * Puts a done or cancelled card back to work in an agent or manual stage of its pinned workflow (owner/manager only,
 * like a move). The card keeps its branch and worktree record and the earlier finalize result (a PR url stays in the
 * history); the next shift reuses the branch and a later `pr` finalize reuses the open pull request. Open cards that
 * depend on it are held again by the dependency gate; the ones that already started get a note.
 */
export async function reopenCard(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  toStage: string,
  reason: string,
) {
  return withAppendTx(ctx.pool, async (tx) => {
    const card = await loadManageable(tx, user, idOrRef);
    if (!['done', 'cancelled'].includes(card.status))
      throw conflict(
        'not_closed',
        `only a done or cancelled card can be reopened (this one is ${card.status})`,
      );
    const wf = await loadWorkflowById(tx, card.workflow_version_id);
    // GWP-214: `code-bugfix` is retired. Its cards share their parent's branch and cannot be reopened on their own.
    if (wf && lineageKey(wf.definition) === 'code-bugfix')
      throw conflict(
        'retired_workflow',
        `${card.ref} ran on the retired code-bugfix workflow and shares ${card.parent_card_id ? "its parent's" : "another card's"} branch: reopen the card it belongs to instead`,
      );
    const stage = wf ? getStage(wf.definition, toStage) : undefined;
    if (!wf || !stage)
      throw badRequest('unknown_stage', `stage '${toStage}' does not exist in this card's workflow`);
    if (stage.kind !== 'agent' && stage.kind !== 'manual')
      throw badRequest('invalid_stage', 'a card is reopened into a work stage (an agent or manual stage)');
    const missing = stage.kind === 'agent' ? requiredMissing(cardView(card), stage) : [];
    if (missing.length)
      throw unprocessable('missing_fields', `missing required fields: ${missing.join(', ')}`, { missing });
    const status = stage.kind === 'manual' ? 'draft' : 'queued';
    const routed = await testDeployRouting(tx, card, wf.definition, stage);
    const earlier = (card.finalize_result ?? {}) as { prUrl?: string; pushedBranch?: string };
    const earlierNote = earlier.prUrl
      ? ` An earlier pull request exists: ${earlier.prUrl} (finalizing again reuses it while it is open).`
      : earlier.pushedBranch
        ? ` The branch ${earlier.pushedBranch} was pushed earlier.`
        : '';
    const scope = projectScope(card.org_id, card.project_id);
    const events: AppendInput[] = [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardReopened',
          payload: {
            cardId: card.id,
            fromStage: card.stage,
            fromStatus: card.status,
            toStage: routed.toStage,
            status,
            reason,
            by: user.id,
          },
        },
        actor: userActor(user.id),
        scope,
      },
      ...routed.after,
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `Reopened by ${user.displayName} into ${stage.label}: ${reason}. The card branch${card.branch_name ? ` ${card.branch_name}` : ''} is kept and the next shift continues on it.${earlierNote}`,
      ),
    ];
    const dependents = await rows(
      tx,
      `SELECT c.* FROM card_dependencies d JOIN cards c ON c.id = d.card_id
        WHERE d.depends_on_card_id = $1 AND c.status NOT IN ('done','cancelled')`,
      [card.id],
    );
    for (const dep of dependents) {
      const started = dep.claim_id || dep.worktree_path || dep.rework_round > 0;
      if (started)
        events.push(
          cardMessage(
            dep,
            { kind: 'system' },
            'system',
            `${card.ref} (a card this one depends on) was reopened by ${user.displayName}: ${reason}. Its work may change; check the result again before you finish.`,
          ),
        );
    }
    // A reopened cancelled card: the decisions its dependent cards waited for are no longer needed.
    if (card.status === 'cancelled')
      events.push(
        ...(await supersedeDecisionEvents(tx, { cancelledCardId: card.id }, 'reopened', userActor(user.id), {
          kind: 'user',
          userId: user.id,
        })),
      );
    // A published research note is superseded by the reopen (the projector marks it); the manager is told what stays.
    const published = await one(
      tx,
      'SELECT 1 FROM research_publications WHERE card_id=$1 AND superseded_at IS NULL LIMIT 1',
      [card.id],
    );
    if (published)
      events.push(
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          `The earlier research note stays in the vault, marked as superseded in the Research tab, until the new one is published.`,
        ),
      );
    await ctx.store.append(events, { tx });
    return card.id as string;
  });
}

export async function releaseCard(ctx: Ctx, user: AuthSession['user'], idOrRef: string, reason?: string) {
  return withAppendTx(ctx.pool, async (tx) => {
    const card = await loadManageable(tx, user, idOrRef);
    if (!card.claim_id) throw conflict('not_claimed', 'card is not claimed');
    await ctx.store.append(
      [
        ...releaseEvents(card, user.id, 'manual'),
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          `Claim released by ${user.displayName}${reason ? `: ${reason}` : ''}`,
        ),
      ],
      { tx },
    );
    return card.id as string;
  });
}

/** Releases the loop breaker's back-off by hand: the card is dispatchable at once (docs/design/phases.md B0). */
export async function releaseBackoff(ctx: Ctx, user: AuthSession['user'], idOrRef: string, reason?: string) {
  return withAppendTx(ctx.pool, async (tx) => {
    const card = await loadManageable(tx, user, idOrRef);
    if (!card.retry_after || !card.retry_episode_id)
      throw conflict('not_backing_off', 'card is not in back-off');
    const scope = projectScope(card.org_id, card.project_id);
    const events: AppendInput[] = [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardRetryReleased',
          payload: { cardId: card.id, episodeId: card.retry_episode_id, releasedBy: user.id, reason },
        },
        actor: userActor(user.id),
        scope,
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `Back-off released by ${user.displayName}${reason ? `: ${reason}` : ''}; the card can be dispatched again.`,
      ),
    ];
    for (const deskItemId of await openLoopAlerts(tx, card.id))
      events.push({
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemResolved',
          payload: {
            deskItemId,
            resolution: 'acknowledged',
            note: 'The manager released the back-off.',
            by: { kind: 'user', userId: user.id },
          },
        },
        actor: userActor(user.id),
        scope,
      });
    await ctx.store.append(events, { tx });
    return card.id as string;
  });
}

/**
 * Cancels one open card inside the caller's transaction: releases its claim, appends `CardCancelled` (and, for a bug
 * child, puts a waiting parent back in the Test queue unless it is cancelled too), and queues the removal of its
 * worktree (the branch is kept). Returns the workstation to deliver the queued command to.
 */
export async function cancelCardIn(
  ctx: Ctx,
  tx: Tx,
  user: { id: string; displayName: string },
  card: Row,
  reason: string,
  opts: {
    cause?: 'project_archived' | 'project_converted' | 'split';
    alsoCancelling?: ReadonlySet<string>;
    /** `cause: 'split'`: the cards that replace this one. */
    childCardIds?: string[];
    /** Who cancels, when it is not the user (the BA that split the card). */
    actor?: AppendInput['actor'];
    /** The thread note, when "Cancelled by <user>: <reason>" does not fit. */
    note?: string;
    /** The caller sends the waiting parent on itself (back to the tester): do not put it back in the Test queue here. */
    keepParentWaiting?: boolean;
  } = {},
): Promise<string | undefined> {
  // A cancelled bug child will never pass review: the parent waiting on it goes back to the Test queue
  // (unless another bug child of the same parent is still open).
  // Legacy drain (GWP-214): a child still open on the retired code-bugfix workflow puts its waiting parent back in Test.
  const resume: AppendInput[] = [];
  if (
    card.parent_card_id &&
    card.origin === 'test_failure' &&
    !opts.keepParentWaiting &&
    !opts.alsoCancelling?.has(card.parent_card_id)
  ) {
    const parent = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [card.parent_card_id]);
    const open = await one(
      tx,
      `SELECT 1 FROM cards WHERE parent_card_id=$1 AND origin='test_failure' AND id<>$2
          AND status NOT IN ('done','cancelled') LIMIT 1`,
      [card.parent_card_id, card.id],
    );
    if (parent && parent.status === 'waiting' && !open) {
      resume.push(
        {
          streamId: streamId.card(parent.id),
          event: {
            type: 'ChildCardResolved',
            payload: { cardId: parent.id, childCardId: card.id, toStage: 'test' },
          },
          actor: userActor(user.id),
          scope: projectScope(parent.org_id, parent.project_id),
        },
        cardMessage(
          parent,
          { kind: 'system' },
          'system',
          `${card.ref} (${card.title}) was cancelled: ${parent.ref} is back in the Test queue.`,
        ),
      );
    }
  }
  // Cards that depend on this one wait for Ada's (or the owner's) decision; appended before the cancellation so the
  // dispatcher and the held designs never see the dependency as landed without it.
  const dependents = await dependentsDecisionEvents(ctx, tx, card, opts);
  await ctx.store.append(
    [
      ...releaseEvents(card, user.id, 'manual'),
      ...dependents,
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardCancelled',
          payload: {
            cardId: card.id,
            reason,
            ...(opts.cause ? { cause: opts.cause } : {}),
            ...(opts.childCardIds?.length ? { childCardIds: opts.childCardIds } : {}),
          },
        },
        actor: opts.actor ?? userActor(user.id),
        scope: projectScope(card.org_id, card.project_id),
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        opts.note ?? `Cancelled by ${user.displayName}: ${reason}`,
      ),
      ...resume,
    ],
    { tx },
  );
  // A card that ends without a merge gives its worktree back (the branch is kept and listed in the phase report).
  if (card.worktree_path && card.home_workstation_id && !card.worktree_card_id) {
    await enqueueRunnerCommand(tx, card.home_workstation_id, 'worktree.remove', {
      repoId: card.repo_id ?? undefined,
      path: card.worktree_path,
      branchName: card.branch_name ?? undefined,
      deleteBranch: false,
    });
    return card.home_workstation_id as string;
  }
  return undefined;
}

/**
 * The open sub-workflow children of a waiting card that `user` may cancel (their own project role decides, like any
 * cancel), nested children included. Children the user may not manage are left alone.
 */
async function cancellableChildren(
  tx: Tx,
  user: AuthSession['user'],
  parentId: string,
  seen = new Set<string>(),
): Promise<Row[]> {
  const out: Row[] = [];
  const kids = await rows(
    tx,
    `SELECT ch.* FROM subworkflow_runs r JOIN cards ch ON ch.id = r.child_card_id
      WHERE r.parent_card_id=$1 AND r.status='open' AND ch.status NOT IN ('done','cancelled')
      ORDER BY r.started_at FOR UPDATE OF ch`,
    [parentId],
  );
  for (const ch of kids) {
    if (seen.has(ch.id)) continue;
    seen.add(ch.id);
    const role = await projectRole(tx, user.id, ch.project_id);
    if (!canManageCard({ userId: user.id, projectRole: role, cardOwnerUserId: ch.owner_user_id })) continue;
    out.push(ch, ...(await cancellableChildren(tx, user, ch.id, seen)));
  }
  return out;
}

export async function cancelCard(
  ctx: Ctx,
  user: AuthSession['user'],
  idOrRef: string,
  reason: string,
  opts: { alsoCancelChildren?: boolean } = {},
) {
  const workstations = new Set<string>();
  const cancelled: string[] = [];
  const id = await withAppendTx(ctx.pool, async (tx) => {
    const card = await loadManageable(tx, user, idOrRef);
    if (['done', 'cancelled'].includes(card.status))
      throw conflict('card_closed', `card is already ${card.status}`);
    // Read the children first: once the parent is cancelled nothing links them to it but the run rows.
    const children =
      opts.alsoCancelChildren && card.status === 'waiting'
        ? await cancellableChildren(tx, user, card.id)
        : [];
    const ws = await cancelCardIn(ctx, tx, user, card, reason);
    if (ws) workstations.add(ws);
    cancelled.push(card.id as string, ...children.map((c) => c.id as string));
    for (const child of children) {
      const w = await cancelCardIn(
        ctx,
        tx,
        user,
        child,
        `Cancelled together with ${card.ref} (${card.title}): ${reason}`,
      );
      if (w) workstations.add(w);
    }
    return card.id as string;
  });
  for (const w of workstations) await ctx.services.gateway.deliverPending(w);
  // Routine housekeeping after the cancel (queued after the worktree.remove): finished-branch cleanup and sync.
  for (const c of cancelled) await enqueueHousekeepingAfterFinalize(ctx, c);
  return id;
}
