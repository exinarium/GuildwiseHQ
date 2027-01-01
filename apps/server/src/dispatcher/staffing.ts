import {
  designStepPossible,
  getStage,
  resolveOutcome,
  SKIPPED_WITHOUT,
  skipInactive,
  streamId,
  type WorkflowCardView,
  type WorkflowDefinition,
  workabilityNobodyText,
} from '@aom/shared';
import { loadRole, loadWorkflowById } from '../catalogue/loader.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { closeDeskNotice, upsertDeskNotice } from '../delivery/notices.ts';
import { eligibility } from './candidates.ts';

/**
 * Small crews (a project without some role a workflow step needs): the stand-ins themselves are in the dispatcher's role
 * clause (candidates.ts, shared STAND_INS). This pass does the rest, every dispatcher tick and at startup:
 * - a card queued at a design stage of a project with no architect skips the design (investigation-only cards never);
 * - one Desk notice per project while a card waits for a role nobody on the project has, closed when none does.
 */

export const UNSTAFFED_STEP_SUBKIND = 'unstaffed_step';
export const unstaffedStepKey = (projectId: string): string => `unstaffed_step:${projectId}`;

/** The roles of the active agents that may work the project (org-wide agents count for every project). */
export async function projectHiredRoles(
  db: Queryable,
  orgId: string,
  projectId: string,
): Promise<Set<string>> {
  const r = await rows(
    db,
    `SELECT DISTINCT role_key FROM agents WHERE org_id=$1 AND status='active'
        AND (allowed_project_ids IS NULL OR $2::uuid = ANY (allowed_project_ids))`,
    [orgId, projectId],
  );
  return new Set(r.map((x) => x.role_key as string));
}

/**
 * The design decision at the move into the design stage, with the project's crew as it is now (never stored): without
 * an architect a card skips the design; with one hired since a card was filed without one, the card gets the design the
 * project's default gives it. Returns the designNeeded the move should use, or null to keep the card's own.
 * Investigation-only cards are never changed.
 */
export async function designNeededAtMove(
  db: Queryable,
  card: Row,
  def: WorkflowDefinition,
  project: Row | null | undefined,
  view: WorkflowCardView,
  outcomeId: string,
): Promise<boolean | null> {
  if (card.investigation_only === true) return null;
  const entersDesign = (designNeeded: boolean): boolean => {
    try {
      const to = resolveOutcome(def, { ...view, designNeeded }, card.stage, outcomeId).toStage;
      return getStage(def, to)?.when?.field === 'designNeeded';
    } catch {
      return false;
    }
  };
  // Only the move that decides: with the design on, the card would enter the design stage now.
  if (!entersDesign(true)) return null;
  const hasArchitect = designStepPossible(await projectHiredRoles(db, card.org_id, card.project_id));
  if (!hasArchitect) return card.design_needed === true ? false : null;
  if (card.design_needed === true) return null;
  // Filed while nobody of the project was an architect (no architect who may work it was on the team then).
  const filedWithout = await rows(
    db,
    `SELECT 1 FROM agents WHERE org_id=$1 AND role_key='architect' AND hired_at <= $3
        AND (retired_at IS NULL OR retired_at > $3)
        AND (allowed_project_ids IS NULL OR $2::uuid = ANY (allowed_project_ids)) LIMIT 1`,
    [card.org_id, card.project_id, card.created_at],
  );
  if (filedWithout.length > 0) return null;
  const wanted = def.defaults?.designNeeded ?? project?.design_step === true;
  return wanted ? true : null;
}

const roleClause = (): string =>
  eligibility({
    id: 'a.id',
    orgId: 'a.org_id',
    allowedProjects: 'a.allowed_project_ids',
    roleKey: 'a.role_key',
    senior: 'true',
    workstationId: 'a.workstation_id',
    capabilities: 'ARRAY[]::text[]',
    riskTiers: 'ARRAY[]::text[]',
  }).role;

/** Queued cards at an agent stage that no active agent of the project may take by role (own, fallback or stand-in). */
const unstaffedSql = (): string => `
SELECT c.id, c.ref, c.org_id, c.project_id, p.key AS project_key, c.stage, st.claim_role,
       (CASE WHEN st.claim_role = 'builder' AND c.investigation->>'testsOnly' = 'true' THEN 'tester' ELSE st.claim_role END) AS role
  FROM cards c
  JOIN projects p ON p.id = c.project_id AND p.status = 'active'
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
 WHERE c.status = 'queued' AND c.claim_id IS NULL AND st.kind = 'agent'
   AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.org_id = c.org_id AND a.status = 'active'
                    AND (a.allowed_project_ids IS NULL OR c.project_id = ANY (a.allowed_project_ids))
                    AND ${roleClause()})
 ORDER BY c.project_id, c.queued_at NULLS LAST, c.created_at`;

/** Design stages (`when` a field of SKIPPED_WITHOUT) of cards queued in a project that has nobody of the stage role. */
const SKIPPABLE_SQL = `
SELECT c.*
  FROM cards c
  JOIN projects p ON p.id = c.project_id AND p.status = 'active'
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
 WHERE c.status = 'queued' AND c.claim_id IS NULL AND st.kind = 'agent' AND st.claim_role = ANY ($1::text[])
   AND c.investigation_only IS NOT TRUE
   AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.org_id = c.org_id AND a.status = 'active' AND a.role_key = st.claim_role
                    AND (a.allowed_project_ids IS NULL OR c.project_id = ANY (a.allowed_project_ids)))`;

/**
 * A card queued at a design stage in a project with no architect goes on to the next stage the skip rules give, with
 * `designNeeded` off. Cards only move forward: nothing they passed runs again. Returns the number moved.
 */
export async function skipUnstaffedDesign(ctx: Ctx): Promise<number> {
  const candidates = await rows(ctx.pool, SKIPPABLE_SQL, [Object.keys(SKIPPED_WITHOUT)]);
  let moved = 0;
  for (const c of candidates) {
    const done = await withAppendTx(ctx.pool, async (tx) => {
      const card = (await rows(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [c.id]))[0];
      if (!card || card.status !== 'queued' || card.claim_id || card.stage !== c.stage) return false;
      const wf = await loadWorkflowById(tx, card.workflow_version_id);
      const stage = wf ? getStage(wf.definition, card.stage) : undefined;
      if (!wf || !stage?.claimRole || !stage.when) return false;
      const fields = SKIPPED_WITHOUT[stage.claimRole] ?? [];
      if (!fields.includes(stage.when.field)) return false;
      if (designStepPossible(await projectHiredRoles(tx, card.org_id, card.project_id))) return false;
      const changes: Record<string, boolean> = {};
      for (const f of fields) if (f === 'designNeeded' && card.design_needed !== false) changes[f] = false;
      const view = {
        ...(card.fields ?? {}),
        docsNeeded: card.docs_needed ?? false,
        designNeeded: false,
        designReview: false,
        investigationOnly: false,
      };
      const toStage = skipInactive(wf.definition, view, card.stage);
      if (toStage === card.stage || getStage(wf.definition, toStage)?.kind !== 'agent') return false;
      const scope = projectScope(card.org_id, card.project_id);
      await ctx.store.append(
        [
          ...(Object.keys(changes).length
            ? [
                {
                  streamId: streamId.card(card.id),
                  event: { type: 'CardUpdated' as const, payload: { cardId: card.id, changes } },
                  actor: SYSTEM_ACTOR,
                  scope,
                },
              ]
            : []),
          {
            streamId: streamId.card(card.id),
            event: {
              type: 'CardMovedByManager' as const,
              payload: {
                cardId: card.id,
                fromStage: card.stage,
                toStage,
                status: 'queued' as const,
                reason: 'No architect on this team, so no design step',
                clearsBlockers: false,
              },
            },
            actor: SYSTEM_ACTOR,
            scope,
          },
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            `No architect on this team, so no design step: moved from ${card.stage} to ${toStage}.`,
          ),
        ],
        { tx },
      );
      return true;
    });
    if (done) moved++;
  }
  return moved;
}

/** Role display names, "a or b" style, lower case. */
const orList = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;

/**
 * One Desk notice per project while a card waits for a role nobody on the project has. The title names only the
 * roles (no counts), so it stays the same while the same roles wait: no repeat items. Closed when no card waits.
 */
export async function refreshUnstaffedNotices(ctx: Ctx): Promise<void> {
  const waiting = await rows(ctx.pool, unstaffedSql());
  const byProject = new Map<string, Row[]>();
  for (const w of waiting) {
    const list = byProject.get(w.project_id) ?? [];
    list.push(w);
    byProject.set(w.project_id, list);
  }
  for (const [projectId, cards] of byProject) {
    const first = cards[0] as Row;
    const roleKeys = [...new Set(cards.map((c) => c.role as string))].sort();
    const names: string[] = [];
    for (const k of roleKeys)
      names.push(((await loadRole(ctx.pool, first.org_id, k))?.definition.name ?? k).toLowerCase());
    const hireRole = roleKeys[0] as string;
    const hireUrl = `/agents?hire=${encodeURIComponent(hireRole)}&projectId=${projectId}`;
    await upsertDeskNotice(ctx, {
      orgId: first.org_id,
      projectId,
      subkind: UNSTAFFED_STEP_SUBKIND,
      subjectKey: unstaffedStepKey(projectId),
      title: `${first.project_key}: ${workabilityNobodyText(orList(names))}`,
      body: `Cards of ${first.project_key} wait at a step that nobody on this team can take (${orList(names)}). Hire one and they go on by themselves: ${hireUrl}`,
      data: { projectId, roles: roleKeys, hire: { roleKey: hireRole }, hireUrl },
    });
  }
  const open = await rows(
    ctx.pool,
    `SELECT subject_key, project_id FROM desk_items WHERE subject_key LIKE 'unstaffed_step:%' AND status='open'`,
  );
  for (const o of open) if (!byProject.has(o.project_id)) await closeDeskNotice(ctx, o.subject_key);
}

/** The dispatcher's staffing pass: design skips first (they leave nothing waiting), then the Desk notices. */
export async function staffingPass(ctx: Ctx): Promise<number> {
  const moved = await skipUnstaffedDesign(ctx);
  await refreshUnstaffedNotices(ctx);
  return moved;
}
