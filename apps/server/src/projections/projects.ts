import {
  type EventOf,
  LEGACY_CODE_V6_KEY,
  normalizeProjectPath,
  rangeChangeId,
  scrubRemoteUrl,
} from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { Projector } from '../eventstore/types.ts';

const PROJECT_COLUMNS: Record<string, string> = {
  name: 'name',
  workflowKey: 'workflow_key',
  branchPrefix: 'branch_prefix',
  workingBranch: 'working_branch',
  defaultCompletion: 'default_completion',
  removeFinishedBranches: 'remove_finished_branches',
  prBranchPrefix: 'pr_branch_prefix',
  subCategories: 'sub_categories',
  vaultFolder: 'vault_folder',
  architecturalGlobs: 'architectural_globs',
  e2eGlobs: 'e2e_globs',
};

/**
 * Removes every row that belongs to a project, in foreign-key order (the `ProjectDeleted` projector). Owned by the
 * project: its cards and everything hanging off them (sub-workflow links included), its threads, desk items, ledger
 * entries, consultations with their answerers, turns and refusals (the one case where a consultation is deleted),
 * schedules, feed and research rows, its merge-check queue, graphs, repositories, vault registration and members. Other rows that merely
 * point at its cards, Desk items or consultations are detached (a parent/worktree reference, a DevOps request, a
 * workstation hold, an intake mapping, a ledger entry's source Desk item, a consultation of another project).
 * Idempotent: a rebuild replays it after the events that created the rows.
 */
export async function deleteProjectRows(tx: Tx, projectId: string): Promise<void> {
  const P = [projectId];
  const cards = 'SELECT id FROM cards WHERE project_id=$1';
  const desk = `SELECT id FROM desk_items WHERE project_id=$1 OR card_id IN (${cards})`;
  const threads = `SELECT id FROM threads WHERE kind <> 'intake' AND (project_id=$1 OR card_id IN (${cards}))`;
  // Detach what points at the doomed cards from elsewhere.
  await exec(
    tx,
    `UPDATE cards SET parent_card_id = NULL WHERE project_id <> $1 AND parent_card_id IN (${cards})`,
    P,
  );
  await exec(
    tx,
    `UPDATE cards SET worktree_card_id = NULL WHERE project_id <> $1 AND worktree_card_id IN (${cards})`,
    P,
  );
  await exec(tx, `UPDATE devops_requests SET card_id = NULL WHERE card_id IN (${cards})`, P);
  // A workstation hold belongs to the workstation (its Desk item carries no card): keep it, without the project.
  await exec(
    tx,
    `UPDATE workstation_holds SET card_id = NULL, project_id = NULL
      WHERE project_id=$1 OR card_id IN (${cards})`,
    P,
  );
  // Consultations (migrations 3070, 3072): the project's own go with their answerers, turns and refusals; one of
  // another project (or of none) only loses its pointers into this project, nested ones included.
  const consults = 'SELECT id FROM consultations WHERE project_id=$1';
  await exec(tx, `UPDATE consultations SET parent_id = NULL WHERE parent_id IN (${consults})`, P);
  for (const [col, doomed] of [
    ['card_id', cards],
    ['asker_card_id', cards],
    ['desk_item_id', desk],
    ['escalated_desk_item_id', desk],
  ] as const) {
    await exec(
      tx,
      `UPDATE consultations SET ${col} = NULL
        WHERE ${col} IN (${doomed}) AND project_id IS DISTINCT FROM $1::uuid`,
      P,
    );
  }
  for (const t of ['consultation_answerers', 'consultation_turns', 'consultation_refusals'])
    await exec(tx, `DELETE FROM ${t} WHERE consultation_id IN (${consults})`, P);
  await exec(tx, 'DELETE FROM consultations WHERE project_id=$1', P);
  // Run environments and plans of the project (migrations 1890, 1900).
  await exec(tx, 'DELETE FROM backlog_items WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM backlog_item_cards WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM run_environments WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM run_plans WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM post_merge_suite_bugs WHERE project_id=$1', P);
  // The merge-check queue of the project (migration 3071; no foreign keys).
  for (const t of [
    'merge_check_entries',
    'merge_check_batches',
    'merge_check_base_results',
    'merge_check_lanes',
  ])
    await exec(tx, `DELETE FROM ${t} WHERE project_id=$1`, P);
  await exec(tx, 'DELETE FROM setup_proposals WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM run_plan_consents WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM delivery_setup_drafts WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM deploy_probes WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM deploy_target_connections WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM deploy_target_keys WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM deploy_ops WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM deploy_target_moves WHERE project_id=$1', P);
  await exec(tx, 'UPDATE intakes SET mapped_project_id = NULL WHERE mapped_project_id=$1', P);
  // A ledger entry the project does not own (`IS NOT TRUE`: an organization entry has no card, and NULL IN (...) is
  // NULL) keeps its row and loses only its links into the project.
  const notOwnedLedger = `(project_id IS NOT DISTINCT FROM $1::uuid OR card_id IN (${cards})) IS NOT TRUE`;
  await exec(
    tx,
    `UPDATE ledger_entries SET superseded_by = NULL
      WHERE superseded_by IN (SELECT id FROM ledger_entries WHERE project_id=$1 OR card_id IN (${cards}))
        AND ${notOwnedLedger}`,
    P,
  );
  // Phases, their follow-ups, deploy targets and the BA tasks (the follow-ups' DevOps requests belong to workstations).
  const phases = 'SELECT id FROM phases WHERE project_id=$1';
  await exec(
    tx,
    `DELETE FROM shifts WHERE ba_task_id IN (SELECT id FROM ba_tasks WHERE project_id=$1 OR phase_id IN (${phases}))`,
    P,
  );
  await exec(tx, `DELETE FROM ba_tasks WHERE project_id=$1 OR phase_id IN (${phases})`, P);
  await exec(tx, `DELETE FROM phase_followups WHERE phase_id IN (${phases})`, P);
  await exec(
    tx,
    `UPDATE cards SET phase_id = NULL, phase_assignment = NULL WHERE phase_id IN (${phases})`,
    P,
  );
  // Rows hanging off the cards.
  await exec(
    tx,
    `DELETE FROM card_dependencies WHERE card_id IN (${cards}) OR depends_on_card_id IN (${cards})`,
    P,
  );
  await exec(
    tx,
    `DELETE FROM dependency_decisions
      WHERE card_id IN (${cards}) OR cancelled_card_id IN (${cards}) OR via_card_id IN (${cards})
         OR replacement_card_id IN (${cards})`,
    P,
  );
  // A sub-workflow run links two cards (possibly of two projects) and has no nullable key: the link goes when either
  // side does (archiving the project already ended its children and released their parents).
  await exec(
    tx,
    `DELETE FROM subworkflow_runs
      WHERE parent_card_id IN (${cards}) OR child_card_id IN (${cards}) OR child_project_id=$1`,
    P,
  );
  await exec(tx, `DELETE FROM card_blockers WHERE card_id IN (${cards}) OR desk_item_id IN (${desk})`, P);
  await exec(
    tx,
    `DELETE FROM card_attachment_data WHERE id IN (SELECT id FROM card_attachments WHERE card_id IN (${cards}))`,
    P,
  );
  for (const t of [
    'card_handoffs',
    'card_attachments',
    'card_transitions',
    'card_activity',
    'test_runs',
    'test_suite_results',
    'intake_cards',
    'agent_card_stats',
    'agent_review_log',
    'digest_items',
    'research_publications',
    'outbound_drafts',
  ]) {
    await exec(tx, `DELETE FROM ${t} WHERE card_id IN (${cards})`, P);
  }
  await exec(tx, 'DELETE FROM shifts WHERE card_id IN (SELECT id FROM cards WHERE project_id=$1)', P);
  await exec(tx, `DELETE FROM thread_messages WHERE thread_id IN (${threads})`, P);
  await exec(tx, `DELETE FROM chat_archives WHERE thread_id IN (${threads})`, P);
  await exec(tx, `DELETE FROM chat_reads WHERE thread_id IN (${threads})`, P);
  await exec(tx, `DELETE FROM threads WHERE id IN (${threads})`, P);
  // An entry of another project (or of the organization) recorded from one of this project's Desk items stays,
  // without the link; the project's own entries go.
  await exec(
    tx,
    `UPDATE ledger_entries SET source_desk_item_id = NULL
      WHERE source_desk_item_id IN (${desk}) AND ${notOwnedLedger}`,
    P,
  );
  await exec(tx, `DELETE FROM ledger_entries WHERE project_id=$1 OR card_id IN (${cards})`, P);
  await exec(tx, `DELETE FROM desk_items WHERE id IN (${desk})`, P);
  // Journeys of the project, in foreign-key order (step runs point at its cards).
  const instances = 'SELECT id FROM journey_instances WHERE project_id=$1';
  await exec(tx, 'DELETE FROM journey_waits WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM owner_pending_timers WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM journey_webhook_calls WHERE project_id=$1', P);
  await exec(
    tx,
    `DELETE FROM journey_hook_calls WHERE trigger_id IN (SELECT id FROM journey_hook_triggers WHERE project_id=$1)
       OR instance_id IN (${instances})`,
    P,
  );
  await exec(tx, 'DELETE FROM journey_hook_triggers WHERE project_id=$1', P);
  await exec(
    tx,
    `DELETE FROM journey_step_runs WHERE instance_id IN (${instances}) OR card_id IN (${cards})`,
    P,
  );
  await exec(tx, 'DELETE FROM journey_instances WHERE project_id=$1', P);
  await exec(
    tx,
    'DELETE FROM journey_record_refs WHERE record_id IN (SELECT id FROM journey_records WHERE project_id=$1)',
    P,
  );
  await exec(tx, 'DELETE FROM journey_records WHERE project_id=$1', P);
  await exec(
    tx,
    'DELETE FROM journey_versions WHERE journey_id IN (SELECT id FROM journeys WHERE project_id=$1)',
    P,
  );
  await exec(tx, 'DELETE FROM journeys WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM cards WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM phases WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM ba_signals WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM hygiene_findings WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM deploy_targets WHERE project_id=$1', P);
  // The interest this project backs goes with it (its run log and deliveries too); an interest of the first model
  // only loses the link.
  await exec(
    tx,
    'DELETE FROM interest_runs WHERE interest_id IN (SELECT id FROM interests WHERE project_id=$1)',
    P,
  );
  await exec(
    tx,
    'DELETE FROM interest_deliveries WHERE interest_id IN (SELECT id FROM interests WHERE project_id=$1)',
    P,
  );
  await exec(tx, 'DELETE FROM interests WHERE project_id=$1', P);
  await exec(
    tx,
    `UPDATE interests SET legacy_feed_project_id = NULL, scan = NULL, legacy_schedule_id = NULL
      WHERE legacy_feed_project_id=$1`,
    P,
  );
  await exec(
    tx,
    'UPDATE interests SET legacy_research_project_id = NULL WHERE legacy_research_project_id=$1',
    P,
  );
  await exec(tx, 'DELETE FROM taste_seeds WHERE project_id=$1', P);
  // Project-level rows.
  for (const t of [
    'feed_seen',
    'transcripts',
    'repo_requests',
    'release_ships',
    'release_proposals',
    'schedules',
    'project_graphs',
  ]) {
    await exec(tx, `DELETE FROM ${t} WHERE project_id=$1`, P);
  }
  await exec(
    tx,
    'DELETE FROM workstation_repos WHERE project_repo_id IN (SELECT id FROM project_repos WHERE project_id=$1)',
    P,
  );
  await exec(
    tx,
    'DELETE FROM workstation_broken_repos WHERE project_repo_id IN (SELECT id FROM project_repos WHERE project_id=$1)',
    P,
  );
  await exec(tx, 'DELETE FROM repo_pr_requests WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM repo_moves WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM project_repos WHERE project_id=$1', P);
  await exec(
    tx,
    'DELETE FROM workstation_vaults WHERE vault_id IN (SELECT id FROM vaults WHERE project_id=$1)',
    P,
  );
  await exec(tx, 'DELETE FROM vaults WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM project_members WHERE project_id=$1', P);
  // Agents belong to the organization and stay. The project leaves their allow-lists and focus. An agent that was
  // allowed on this project only ends with an EMPTY allow-list: benched until the manager reassigns it (owner
  // decision, 2026-10-07). `hired_for_project_id` keeps the id as history.
  await exec(
    tx,
    `UPDATE agents SET
       allowed_project_ids = array_remove(allowed_project_ids, $1::uuid),
       focus_project_ids = array_remove(focus_project_ids, $1::uuid)
     WHERE $1::uuid = ANY(allowed_project_ids) OR $1::uuid = ANY(focus_project_ids)`,
    P,
  );
  // The enabled workflows and the project's own workflow variants (its cards, which pinned them, are gone above).
  await exec(tx, 'DELETE FROM project_workflows WHERE project_id=$1', P);
  await exec(
    tx,
    'DELETE FROM workflow_stages WHERE workflow_version_id IN (SELECT id FROM workflow_versions WHERE project_id=$1)',
    P,
  );
  await exec(tx, 'DELETE FROM workflow_versions WHERE project_id=$1', P);
  await exec(tx, 'DELETE FROM projects WHERE id=$1', P);
}

export const projectProjectors: Record<string, Projector> = {
  ProjectCreated: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectCreated'>).payload;
    await exec(
      tx,
      `INSERT INTO projects (id, org_id, key, name, workflow_key, branch_prefix,
         working_branch, sub_categories, vault_folder, created_at, created_by, started_as, kind, vault_dir, rank)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$5,$12,$13,
         CASE WHEN $12 = 'interest' THEN NULL
              ELSE (SELECT COALESCE(max(rank), 0) + 1 FROM projects WHERE org_id = $2 AND kind = 'project') END)`,
      [
        p.projectId,
        p.orgId,
        p.key,
        p.name,
        p.workflowKey,
        p.branchPrefix,
        p.workingBranch,
        p.subCategories,
        p.vaultFolder,
        e.createdAt,
        p.createdByUserId ?? p.orgId,
        p.kind ?? 'project',
        p.vaultDir ?? null,
      ],
    );
    // Legacy alias (workflows/legacy.ts): a project created on the old `lean team` key had the automatic full suite off.
    if (p.workflowKey === LEGACY_CODE_V6_KEY)
      await exec(tx, 'UPDATE projects SET full_suite_after_finalize=false WHERE id=$1', [p.projectId]);
    if (p.createdByUserId) {
      // Organizations: the creator is an Owner or Admin; every active Owner and Admin gets an organization grant.
      await exec(
        tx,
        `INSERT INTO project_members (project_id, user_id, role, status, joined_at, direct, org_grant)
         SELECT $1, om.user_id, 'owner', 'active', $3, false, true FROM org_members om
          WHERE om.org_id = $2 AND om.status = 'active' AND om.role IN ('owner','admin')`,
        [p.projectId, p.orgId, e.createdAt],
      );
    } else {
      // Legacy event (before organizations): the user whose id is `orgId` created and owns it.
      await exec(
        tx,
        `INSERT INTO project_members (project_id, user_id, role, status, joined_at)
         VALUES ($1,$2,'owner','active',$3)`,
        [p.projectId, p.orgId, e.createdAt],
      );
    }
    // People added with the project (an interest created by a Member or a guest is private to them and the org's Owner and Admins).
    for (const m of p.members ?? []) {
      await exec(
        tx,
        `INSERT INTO project_members (project_id, user_id, role, status, invited_by, invited_at, joined_at, direct, org_grant)
         VALUES ($1,$2,$3,'active',$4,$5,$5,true,false)
         ON CONFLICT (project_id, user_id) DO UPDATE SET direct = true`,
        [p.projectId, m.userId, m.role, p.createdByUserId ?? p.orgId, e.createdAt],
      );
    }
  },
  ProjectKindChanged: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectKindChanged'>).payload;
    // An interest's project is not ranked; a project that becomes visible goes to the bottom.
    await exec(
      tx,
      `UPDATE projects SET kind=$2, vault_dir=COALESCE($3, vault_dir),
              rank = CASE WHEN $2 = 'interest' THEN NULL
                          ELSE COALESCE(rank, (SELECT COALESCE(max(r.rank), 0) + 1 FROM projects r
                                                WHERE r.org_id = projects.org_id AND r.kind = 'project')) END
        WHERE id=$1`,
      [p.projectId, p.kind, p.vaultDir ?? null],
    );
  },
  ProjectsRanked: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectsRanked'>).payload;
    await exec(
      tx,
      `UPDATE projects SET rank = o.pos::int
         FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, pos)
        WHERE projects.id = o.id AND projects.org_id = $1 AND projects.kind = 'project'`,
      [p.orgId, p.projectIds],
    );
  },
  ProjectVaultDirSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectVaultDirSet'>).payload;
    await exec(tx, 'UPDATE projects SET vault_dir=$2 WHERE id=$1', [p.projectId, p.vaultDir]);
  },
  ProjectUpdated: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectUpdated'>).payload;
    const sets: string[] = [];
    const params: unknown[] = [p.projectId];
    for (const [k, v] of Object.entries(p.changes)) {
      const col = PROJECT_COLUMNS[k];
      if (!col || v === undefined) continue;
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    }
    if (sets.length) await exec(tx, `UPDATE projects SET ${sets.join(', ')} WHERE id=$1`, params);
  },
  ProjectConverted: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectConverted'>).payload;
    await exec(
      tx,
      `UPDATE projects SET workflow_key=$2, converted_at=$3, converted_by=$4, pending_conversion=NULL WHERE id=$1`,
      [p.projectId, p.toWorkflowKey, e.createdAt, p.by],
    );
  },
  ProjectConversionRequested: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectConversionRequested'>).payload;
    await exec(tx, 'UPDATE projects SET pending_conversion=$2 WHERE id=$1', [
      p.projectId,
      JSON.stringify({
        conversionId: p.conversionId,
        toWorkflowKey: p.toWorkflowKey,
        cardDecisions: p.cardDecisions,
        repoRequestIds: p.repoRequestIds,
        ...(p.note ? { note: p.note } : {}),
        by: p.by,
      }),
    ]);
  },
  ProjectConversionCancelled: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectConversionCancelled'>).payload;
    await exec(
      tx,
      `UPDATE projects SET pending_conversion=NULL WHERE id=$1 AND pending_conversion->>'conversionId' = $2`,
      [p.projectId, p.conversionId],
    );
  },
  ProjectMergePolicyChanged: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectMergePolicyChanged'>).payload;
    await exec(
      tx,
      `UPDATE projects SET merge_large_without_approval=$2, merge_large_changed_by=$3, merge_large_changed_at=$4
        WHERE id=$1`,
      [p.projectId, p.mergeLargeWithoutApproval, p.changedBy, e.createdAt],
    );
  },
  ProjectHighRiskApprovalChanged: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectHighRiskApprovalChanged'>).payload;
    await exec(
      tx,
      `UPDATE projects SET owner_approval_high_risk=$2, owner_approval_high_risk_changed_by=$3,
              owner_approval_high_risk_changed_at=$4
        WHERE id=$1`,
      [p.projectId, p.required, p.changedBy, e.createdAt],
    );
  },
  ProjectArchitectSettingsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectArchitectSettingsSet'>).payload;
    await exec(
      tx,
      `UPDATE projects SET design_step=$2, merge_main_first=$3, investigation_path=$4, investigation_location=$5
        WHERE id=$1`,
      [p.projectId, p.designStep, p.mergeMainFirst, p.investigationPath, p.investigationLocation],
    );
  },

  ProjectPolicySet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectPolicySet'>).payload;
    await exec(
      tx,
      `UPDATE projects SET decisions_project_only=COALESCE($2, decisions_project_only),
              test_without_environment=COALESCE($3, test_without_environment) WHERE id=$1`,
      [p.projectId, p.decisionsProjectOnly ?? null, p.testWithoutEnvironment ?? null],
    );
  },
  ProjectRegressionScopeSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRegressionScopeSet'>).payload;
    await exec(
      tx,
      `UPDATE projects SET regression_scope=$2::jsonb, regression_scope_changed_by=$3, regression_scope_changed_at=$4
        WHERE id=$1`,
      [p.projectId, JSON.stringify(p.scope), p.by, e.createdAt],
    );
  },
  RegressionCatalogListed: async (tx, e) => {
    const p = (e.event as EventOf<'RegressionCatalogListed'>).payload;
    await exec(
      tx,
      `INSERT INTO regression_catalogs (project_id, repo_id, commit, source, areas, listed_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)
       ON CONFLICT (project_id, repo_id) DO UPDATE SET commit=EXCLUDED.commit, source=EXCLUDED.source,
         areas=EXCLUDED.areas, listed_at=EXCLUDED.listed_at`,
      [
        p.projectId,
        p.repoId,
        p.catalog.commit,
        p.catalog.source,
        JSON.stringify({ areas: p.catalog.areas, warnings: p.catalog.warnings ?? [] }),
        p.catalog.listedAt,
      ],
    );
  },
  ProjectFullSuiteSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectFullSuiteSet'>).payload;
    await exec(tx, 'UPDATE projects SET full_suite_after_finalize=$2 WHERE id=$1', [p.projectId, p.enabled]);
  },
  ProjectMergeCheckSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectMergeCheckSet'>).payload;
    await exec(tx, 'UPDATE projects SET merge_check_enabled=$2 WHERE id=$1', [p.projectId, p.enabled]);
  },
  ProjectPostMergeUnitsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectPostMergeUnitsSet'>).payload;
    await exec(tx, 'UPDATE projects SET post_merge_units=$2 WHERE id=$1', [p.projectId, p.enabled]);
  },
  ProjectPostMergeKnownFailuresSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectPostMergeKnownFailuresSet'>).payload;
    await exec(tx, 'UPDATE projects SET post_merge_known_failures=$2::jsonb WHERE id=$1', [
      p.projectId,
      JSON.stringify(p.entries),
    ]);
  },
  ProjectRegressionLoopSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRegressionLoopSet'>).payload;
    await exec(tx, 'UPDATE projects SET regression_loop=$2 WHERE id=$1', [p.projectId, p.enabled]);
  },
  ProjectReviewTargetsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectReviewTargetsSet'>).payload;
    await exec(
      tx,
      `UPDATE projects SET review_precision_target=$2, review_effort_target_hours=$3, review_targets_replay_id=$4,
              review_targets_set_at=$5, review_targets_set_by=$6 WHERE id=$1`,
      [p.projectId, p.precisionTarget, p.effortTargetHoursPerWeek, p.replayId, p.at, p.by],
    );
  },
  ProjectClaudeAccountSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectClaudeAccountSet'>).payload;
    await exec(tx, 'UPDATE projects SET claude_account_key=$2, claude_account_fallback=$3 WHERE id=$1', [
      p.projectId,
      p.accountKey,
      p.fallbackToMain,
    ]);
  },
  // S-A: one row per (project, scope); the main account (null) is no row, so the table only holds choices
  ProjectProviderAccountSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectProviderAccountSet'>).payload;
    if (p.accountKey === null)
      await exec(tx, 'DELETE FROM project_provider_accounts WHERE project_id=$1 AND scope=$2', [
        p.projectId,
        p.scope,
      ]);
    else
      await exec(
        tx,
        `INSERT INTO project_provider_accounts (project_id, scope, account_key, fallback_to_main, updated_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (project_id, scope) DO UPDATE
           SET account_key = EXCLUDED.account_key, fallback_to_main = EXCLUDED.fallback_to_main, updated_at = EXCLUDED.updated_at`,
        [p.projectId, p.scope, p.accountKey, p.fallbackToMain, e.createdAt],
      );
  },
  ProjectReviewSettingsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectReviewSettingsSet'>).payload;
    await exec(tx, 'UPDATE projects SET size_budget=$2, size_unit=$3, risk_map=$4::jsonb WHERE id=$1', [
      p.projectId,
      p.sizeBudget,
      p.sizeUnit,
      p.riskMap ? JSON.stringify(p.riskMap) : null,
    ]);
  },
  ProjectManualQaSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectManualQaSet'>).payload;
    await exec(tx, 'UPDATE projects SET manual_qa=$2 WHERE id=$1', [p.projectId, p.enabled]);
  },
  ProjectTestServicesSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectTestServicesSet'>).payload;
    await exec(tx, 'UPDATE projects SET test_services=$2::jsonb WHERE id=$1', [
      p.projectId,
      JSON.stringify(p.services),
    ]);
  },
  ProjectSecondReviewerSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectSecondReviewerSet'>).payload;
    await exec(tx, 'UPDATE projects SET pr_review_second_reviewer=$2 WHERE id=$1', [p.projectId, p.enabled]);
  },
  ProjectRepoPrReviewSettingsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoPrReviewSettingsSet'>).payload;
    // the first time the pull request or merge trigger is on, pick-up starts from now: older pull requests are not reviewed
    const triggers = (p.settings as { triggers?: { pullRequest?: unknown; merge?: unknown } } | null)
      ?.triggers;
    const on = triggers?.pullRequest === true || triggers?.merge === true;
    await exec(
      tx,
      `UPDATE project_repos SET pr_review_settings=$3::jsonb,
              pr_review_since = CASE WHEN $4 THEN COALESCE(pr_review_since, $5) ELSE NULL END
        WHERE id=$2 AND project_id=$1`,
      [p.projectId, p.repoId, p.settings === null ? null : JSON.stringify(p.settings), on, e.createdAt],
    );
  },
  ProjectPrReviewCapSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectPrReviewCapSet'>).payload;
    await exec(tx, 'UPDATE projects SET pr_review_daily_cap=$2 WHERE id=$1', [p.projectId, p.cap]);
  },
  ProjectConcurrencyCapSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectConcurrencyCapSet'>).payload;
    await exec(tx, 'UPDATE projects SET max_concurrent_shifts=$2 WHERE id=$1', [p.projectId, p.cap]);
  },
  ProjectPaused: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectPaused'>).payload;
    await exec(
      tx,
      'UPDATE projects SET paused_at=$2, paused_by=$3, pause_reason=$4 WHERE id=$1 AND paused_at IS NULL',
      [p.projectId, e.createdAt, p.by, p.reason?.trim() || null],
    );
  },
  ProjectResumed: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectResumed'>).payload;
    await exec(tx, 'UPDATE projects SET paused_at=NULL, paused_by=NULL, pause_reason=NULL WHERE id=$1', [
      p.projectId,
    ]);
  },
  ProjectCrewApproved: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectCrewApproved'>).payload;
    await exec(tx, 'UPDATE projects SET approved_crew=$2::jsonb WHERE id=$1', [
      p.projectId,
      JSON.stringify({ roles: p.roles, reusedAgentIds: p.reusedAgentIds, hiredAgentIds: p.hiredAgentIds }),
    ]);
  },
  ProjectMcpServersSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectMcpServersSet'>).payload;
    await exec(tx, 'UPDATE projects SET mcp_servers=$2::text[] WHERE id=$1', [p.projectId, p.servers]);
  },
  ProjectReferenceReposSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectReferenceReposSet'>).payload;
    await exec(tx, 'UPDATE projects SET reference_repo_ids=$2::uuid[] WHERE id=$1', [p.projectId, p.repoIds]);
    // events from before workstation clones could be picked carry no list: it stays as it was ([])
    if (p.workstationRepos)
      await exec(tx, 'UPDATE projects SET reference_workstation_repos=$2::jsonb WHERE id=$1', [
        p.projectId,
        JSON.stringify(p.workstationRepos),
      ]);
  },
  ProjectRepoAdded: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoAdded'>).payload;
    await exec(
      tx,
      `INSERT INTO project_repos (id, project_id, name, remote_url, remote_url_normalized, working_branch, forge_kind, project_path, access_method, main_branch, local_workstation_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (project_id, remote_url_normalized) DO UPDATE
         SET removed_at = NULL, name = EXCLUDED.name, remote_url = EXCLUDED.remote_url,
             working_branch = EXCLUDED.working_branch, forge_kind = EXCLUDED.forge_kind,
             project_path = EXCLUDED.project_path, access_method = EXCLUDED.access_method,
             main_branch = EXCLUDED.main_branch, local_workstation_id = EXCLUDED.local_workstation_id`,
      [
        p.repoId,
        p.projectId,
        p.name,
        scrubRemoteUrl(p.remoteUrl),
        p.remoteUrlNormalized,
        p.workingBranch ?? null,
        p.forge ?? null,
        normalizeProjectPath(p.projectPath),
        p.accessMethod ?? null,
        p.mainBranch ?? null,
        p.localWorkstationId ?? null,
      ],
    );
  },
  ProjectRepoAccessSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoAccessSet'>).payload;
    await exec(tx, 'UPDATE project_repos SET access_method=$2 WHERE id=$1', [p.repoId, p.accessMethod]);
  },
  ProjectRepoPrOnlySet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoPrOnlySet'>).payload;
    await exec(
      tx,
      'UPDATE project_repos SET pr_only=$2, pr_only_since=CASE WHEN $2 THEN $3::timestamptz ELSE NULL END WHERE id=$1',
      [p.repoId, p.prOnly, p.at],
    );
  },
  PrReviewRecorded: async (tx, e) => {
    const p = (e.event as EventOf<'PrReviewRecorded'>).payload;
    await exec(
      tx,
      `INSERT INTO pr_reviews (id, project_id, project_repo_id, change_id, url, title, author, head_branch, base_branch,
                               opened_at, recorded_at, review_state, changed_lines)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (project_repo_id, change_id) DO NOTHING`,
      [
        p.prReviewId,
        p.projectId,
        p.repoId,
        p.changeId,
        p.url,
        p.title,
        p.author,
        p.headBranch,
        p.baseBranch,
        p.openedAt,
        e.createdAt,
        p.state,
        p.changedLines ?? null,
      ],
    );
  },
  PrReviewRangeRecorded: async (tx, e) => {
    const p = (e.event as EventOf<'PrReviewRangeRecorded'>).payload;
    await exec(
      tx,
      `INSERT INTO pr_reviews (id, project_id, project_repo_id, change_id, url, title, author, head_branch, base_branch,
                               opened_at, recorded_at, review_state, changed_lines, subject_kind, range_base_sha,
                               range_head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$7,$8,$9,'not_reviewed',NULL,'commit_range',$10,$11)
       ON CONFLICT (project_repo_id, change_id) DO NOTHING`,
      [
        p.prReviewId,
        p.projectId,
        p.repoId,
        rangeChangeId(p.branch, p.headSha),
        p.url,
        p.title,
        p.branch,
        p.at,
        e.createdAt,
        p.baseSha,
        p.headSha,
      ],
    );
  },
  PrReviewSizeChanged: async (tx, e) => {
    const p = (e.event as EventOf<'PrReviewSizeChanged'>).payload;
    await exec(tx, 'UPDATE pr_reviews SET changed_lines=$2 WHERE id=$1', [p.prReviewId, p.changedLines]);
  },
  PrReviewClosed: async (tx, e) => {
    const p = (e.event as EventOf<'PrReviewClosed'>).payload;
    await exec(tx, 'UPDATE pr_reviews SET closed_at=$2 WHERE id=$1 AND closed_at IS NULL', [
      p.prReviewId,
      e.createdAt,
    ]);
  },
  ProjectRepoMainBranchSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoMainBranchSet'>).payload;
    await exec(tx, 'UPDATE project_repos SET main_branch=$2 WHERE id=$1', [p.repoId, p.mainBranch]);
  },
  ProjectRepoComponentRulesSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoComponentRulesSet'>).payload;
    await exec(tx, 'UPDATE project_repos SET component_rules=$2::jsonb WHERE id=$1', [
      p.repoId,
      JSON.stringify(p.rules),
    ]);
  },
  ProjectRepoWorkingBranchCreated: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoWorkingBranchCreated'>).payload;
    await exec(
      tx,
      `UPDATE project_repos SET working_branch_created_at=$2, working_branch_created_from=$3,
              working_branch_created_pushed=$4,
              known_branches = CASE WHEN known_branches ? $5::text THEN known_branches
                                    ELSE known_branches || to_jsonb($5::text) END
        WHERE id=$1`,
      [p.repoId, e.createdAt, p.from, p.pushed, p.workingBranch],
    );
  },
  ProjectRepoBranchesObserved: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoBranchesObserved'>).payload;
    await exec(tx, 'UPDATE project_repos SET known_branches=$2::jsonb, known_branches_at=$3 WHERE id=$1', [
      p.repoId,
      JSON.stringify(p.branches),
      e.createdAt,
    ]);
  },
  ProjectRepoPathSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoPathSet'>).payload;
    await exec(tx, 'UPDATE project_repos SET project_path=$2 WHERE id=$1', [
      p.repoId,
      normalizeProjectPath(p.projectPath),
    ]);
  },
  ProjectRepoForgeSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoForgeSet'>).payload;
    await exec(tx, 'UPDATE project_repos SET forge_kind=$2 WHERE id=$1', [p.repoId, p.forge]);
  },
  ProjectRepoRemoved: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoRemoved'>).payload;
    await exec(tx, 'UPDATE project_repos SET removed_at=$2 WHERE id=$1', [p.repoId, e.createdAt]);
  },
  ProjectArchived: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectArchived'>).payload;
    await exec(tx, `UPDATE projects SET status='archived' WHERE id=$1`, [p.projectId]);
  },
  ProjectRestored: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRestored'>).payload;
    await exec(tx, `UPDATE projects SET status='active' WHERE id=$1`, [p.projectId]);
  },
  ProjectDeleted: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectDeleted'>).payload;
    await deleteProjectRows(tx, p.projectId);
  },
};
