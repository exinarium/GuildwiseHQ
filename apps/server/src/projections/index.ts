import type { Projector, ProjectorMap } from '../eventstore/types.ts';
import { agentUxProjectors } from './agent-ux.ts';
import { agentProjectors } from './agents.ts';
import { apiKeyProjectors } from './api-keys.ts';
import { appIntegrationProjectors } from './app-integrations.ts';
import { backlogProjectors } from './backlog.ts';
import { blogProjectors } from './blog.ts';
import { boardProjectors } from './board.ts';
import { bootstrapProjectors } from './bootstrap.ts';
import { capabilityProjectors } from './capabilities.ts';
import { cardProjectors, markLanded, releaseHeldDesigns } from './cards.ts';
import { catalogueProjectors } from './catalogue.ts';
import { ceoProjectors } from './ceo.ts';
import { ceoFrontDoorProjectors } from './ceo-front-door.ts';
import { ceoTopicProjectors } from './ceo-topics.ts';
import { chatProjectors } from './chats.ts';
import { codeV6Projectors } from './code-v6.ts';
import { commitAsProjectors } from './commit-as.ts';
import { consultationProjectors } from './consultations.ts';
import { costProjectors } from './costs.ts';
import { deliveryProjectors } from './delivery.ts';
import { dependencyDecisionProjectors } from './dependency-decisions.ts';
import { designApprovalProjectors } from './design-approval.ts';
import { designGateProjectors } from './design-gate.ts';
import { deskProjectors } from './desk.ts';
import { DESK_RELEASE_EVENTS, releaseDeskHolds } from './desk-attention.ts';
import { devopsProjectors } from './devops.ts';
import { discoveryProjectors } from './discovery.ts';
import { documentProjectors } from './documents.ts';
import { environmentProjectors } from './environment.ts';
import { feedProjectors } from './feeds.ts';
import { formProjectors } from './forms.ts';
import { governanceProjectors } from './governance.ts';
import { graphProjectors } from './graph.ts';
import { hygieneProjectors } from './hygiene.ts';
import { industryBundleProjectors } from './industry-bundles.ts';
import { intakeProjectors } from './intake.ts';
import { intakeBatchProjectors } from './intake-batch.ts';
import { interestRunProjectors } from './interest-runs.ts';
import { interestProjectors } from './interests.ts';
import { journeyWaitProjectors } from './journey-waits.ts';
import { journeyProjectors } from './journeys.ts';
import { ledgerProjectors } from './ledger.ts';
import { mergeCheckProjectors } from './merge-check.ts';
import { orgProjectors } from './orgs.ts';
import { outboundProjectors } from './outbound.ts';
import { ownerPendingProjectors } from './owner-pending.ts';
import { packProjectors } from './packs.ts';
import { phaseProjectors } from './phases.ts';
import { platformProjectors } from './platform.ts';
import { platformAuditProjectors } from './platform-audit.ts';
import { playbookProjectors } from './playbooks.ts';
import { postAsProjectors } from './post-as.ts';
import { prReplayProjectors } from './pr-replays.ts';
import { prReviewRunProjectors } from './pr-review-runs.ts';
import { prSizeCheckProjectors } from './pr-size-check.ts';
import { projectWorkflowProjectors } from './project-workflows.ts';
import { projectProjectors } from './projects.ts';
import { providerKeyProjectors } from './provider-keys.ts';
import { publicFormProjectors } from './public-forms.ts';
import { questionFlowProjectors } from './question-flow.ts';
import { relayProjectors } from './relay.ts';
import { releaseProjectors } from './release.ts';
import { releaseDocsPrepProjectors } from './release-docs-prep.ts';
import { releaseSigningProjectors } from './release-signing.ts';
import { repoProjectors } from './repo.ts';
import { reporterProjectors } from './reporter.ts';
import { researchProjectors } from './research.ts';
import { runProjectors } from './runs.ts';
import { scheduleProjectors } from './schedules.ts';
import { sessionProjectors } from './sessions.ts';
import { sharingProjectors } from './sharing.ts';
import { shiftProjectors } from './shifts.ts';
import { sizeExceptionProjectors } from './size-exception.ts';
import { socialPostProjectors } from './social-posts.ts';
import { storageProjectors } from './storage.ts';
import { subworkflowProjectors } from './subworkflows.ts';
import { testingProjectors } from './testing.ts';
import { threadProjectors } from './threads.ts';
import { trackRecordProjectors } from './track-record.ts';
import { userProjectors } from './users.ts';
import { vaultProjectors } from './vaults.ts';
import { videoPostProjectors } from './video-posts.ts';
import { workstationServingProjectors } from './workstation-serving.ts';
import { workstationProjectors } from './workstations.ts';

/**
 * Registry: later domains add one import and one `...register(...)` line below (docs/PLAN.md rule 3).
 * Projectors are deterministic functions of the event and prior projection state (use `e.createdAt`, never now()).
 */
const domains: Array<Record<string, Projector>> = [
  userProjectors,
  orgProjectors,
  platformAuditProjectors,
  platformProjectors,
  blogProjectors,
  apiKeyProjectors,
  socialPostProjectors,
  videoPostProjectors,
  catalogueProjectors,
  workstationProjectors,
  workstationServingProjectors,
  projectProjectors,
  bootstrapProjectors,
  prReviewRunProjectors,
  prSizeCheckProjectors,
  sizeExceptionProjectors,
  consultationProjectors,
  prReplayProjectors,
  projectWorkflowProjectors,
  agentProjectors,
  cardProjectors,
  dependencyDecisionProjectors,
  subworkflowProjectors,
  journeyProjectors,
  journeyWaitProjectors,
  ownerPendingProjectors,
  shiftProjectors,
  costProjectors,
  providerKeyProjectors,
  threadProjectors,
  deskProjectors,
  ledgerProjectors,
  industryBundleProjectors,
  chatProjectors,
  vaultProjectors,
  graphProjectors,
  devopsProjectors,
  environmentProjectors,
  hygieneProjectors,
  sharingProjectors,
  testingProjectors,
  scheduleProjectors,
  feedProjectors,
  researchProjectors,
  intakeProjectors,
  intakeBatchProjectors,
  backlogProjectors,
  trackRecordProjectors,
  outboundProjectors,
  repoProjectors,
  releaseProjectors,
  releaseSigningProjectors,
  releaseDocsPrepProjectors,
  phaseProjectors,
  reporterProjectors,
  interestProjectors,
  interestRunProjectors,
  runProjectors,
  mergeCheckProjectors,
  commitAsProjectors,
  postAsProjectors,
  ceoProjectors,
  ceoFrontDoorProjectors,
  deliveryProjectors,
  ceoTopicProjectors,
  questionFlowProjectors,
  codeV6Projectors,
  designGateProjectors,
  designApprovalProjectors,
  sessionProjectors,
  discoveryProjectors,
  boardProjectors,
  documentProjectors,
  capabilityProjectors,
  packProjectors,
  playbookProjectors,
  governanceProjectors,
  agentUxProjectors,
  relayProjectors,
  storageProjectors,
  appIntegrationProjectors,
  formProjectors,
  publicFormProjectors,
];

/**
 * Events after which a held design may be released: every card event (a dependency done, cancelled, its dependencies
 * edited, the claim released) and the two merge events of the phase projector. The release runs last for its event.
 */
const RELEASES_HELD_DESIGNS = new Set([
  ...Object.keys(cardProjectors),
  ...Object.keys(dependencyDecisionProjectors),
  ...Object.keys(subworkflowProjectors),
  'CardFinalized',
  'CardMergeVerified',
  'ClaimReleased',
]);

/**
 * Events after which an open Desk item may no longer hold anything live: every card event (merged, done, cancelled, moved
 * past an approval step), the finalize and QA events, and the Desk events that raise or merge an item. The release runs
 * last for its event, after the card and testing projectors (`finalize_result`).
 */
const RELEASES_DESK_HOLDS = new Set([
  ...Object.keys(cardProjectors),
  ...Object.keys(subworkflowProjectors),
  ...Object.keys(testingProjectors),
  'CardMergeVerified',
  ...DESK_RELEASE_EVENTS,
]);

export function buildProjectors(): ProjectorMap {
  const map: ProjectorMap = {};
  for (const d of domains) {
    for (const [type, fn] of Object.entries(d)) {
      const list = map[type] ?? [];
      list.push(fn);
      map[type] = list;
    }
  }
  // Every event may land a card (done, cancelled, merged): stamp `landed_at` before the held designs are released.
  for (const type of Object.keys(map)) map[type]?.push((tx, e) => markLanded(tx, e));
  for (const type of RELEASES_HELD_DESIGNS) {
    const list = map[type] ?? [];
    list.push((tx, e) => releaseHeldDesigns(tx, e));
    map[type] = list;
  }
  for (const type of RELEASES_DESK_HOLDS) {
    const list = map[type] ?? [];
    list.push((tx, e) => releaseDeskHolds(tx, e));
    map[type] = list;
  }
  return map;
}

/**
 * Every table written by a projector; `projections:rebuild` truncates these (CASCADE) and replays all events.
 * Operational tables that reference them are saved and restored by the rebuild (see scripts/projections-rebuild.ts).
 */
export const PROJECTION_TABLES = [
  'users',
  'organizations',
  'org_members',
  'platform_audit_log',
  'platform_pauses',
  'platform_blocklist',
  'sign_ins',
  'invitations',
  'blog_posts',
  'blog_topics',
  'social_posts',
  'video_posts',
  'video_topics',
  'render_workers',
  'workstations',
  // the owner's limit and window per local model endpoint (migration 3061): only ever written by WorkstationEndpointSettingsSet
  'workstation_endpoint_settings',
  'workstation_passkeys',
  'workstation_org_serving',
  'projects',
  'project_provider_accounts',
  'project_repos',
  'pr_reviews',
  'pr_review_rounds',
  'pr_review_runs',
  'pr_review_findings',
  'pr_review_finding_marks',
  'pr_split_notices',
  'pr_replays',
  'pr_replay_prs',
  'pr_replay_finding_views',
  'project_members',
  'project_workflows',
  'workflow_versions',
  'workflow_stages',
  'role_definitions',
  'role_extensions',
  'departments',
  'agents',
  'ceo_settings',
  'ceo_actions',
  'involvement_decisions',
  // the daily report's "Finished with a gap" (migration 3070): written by RequirementGapAccepted
  'card_gap_finishes',
  'ceo_tasks',
  // who does an owner's request (migration 3072): written by CeoDelegationStarted / CeoDelegationEnded
  'ceo_delegations',
  'ceo_memories',
  'ceo_turns',
  'ceo_permission_asks',
  'ceo_offboard_jobs',
  'ceo_repeats',
  'ceo_corrections',
  'ceo_compensations',
  'ceo_topic_candidates',
  'standing_order_authority',
  'cards',
  'card_dependencies',
  // a cancelled dependency's decision (migration 3074)
  'dependency_decisions',
  'card_groups',
  'subworkflow_runs',
  'journeys',
  'journey_versions',
  'journey_records',
  'journey_record_refs',
  'journey_instances',
  'journey_step_runs',
  'journey_waits',
  'form_submission_openings',
  'journey_webhook_calls',
  'journey_messages',
  'journey_hook_triggers',
  'owner_pending_timers',
  'pr_size_exceptions',
  'bootstrap_jobs',
  'bootstrap_steps',
  'card_handoffs',
  'card_transitions',
  'card_activity',
  'card_attachments',
  'shifts',
  'shift_costs',
  'org_providers',
  'org_model_prices',
  'threads',
  'chat_archives',
  'chat_reads',
  'thread_messages',
  'desk_items',
  'card_blockers',
  'ledger_entries',
  'ledger_entry_versions',
  'org_rule_packs',
  'org_industry_bundles',
  'vaults',
  'project_graphs',
  'shift_context_metrics',
  'org_graph_links',
  'devops_requests',
  'devops_parks',
  'run_plans',
  'setup_proposals',
  'run_plan_consents',
  'delivery_setup_drafts',
  'deploy_probes',
  'deploy_target_connections',
  'deploy_target_keys',
  'deploy_ops',
  'deploy_target_moves',
  'repo_clones',
  'project_environments',
  'environment_changes',
  'test_runs',
  'card_test_gaps',
  'suite_run_bugs',
  'regression_loops',
  'test_suite_results',
  'schedules',
  'schedule_runs',
  'schedule_attempts',
  'schedule_issues',
  'digest_items',
  'feed_seen',
  'research_publications',
  'interest_runs',
  'interest_deliveries',
  'intakes',
  'intake_cards',
  'intake_batches',
  'intake_batch_items',
  'backlog_items',
  'backlog_item_cards',
  'backlog_triage_verdicts',
  'relay_integrations',
  'storage_connections',
  'org_app_integrations',
  'org_app_integration_workstations',
  'forms',
  'form_versions',
  'form_publications',
  'form_client_links',
  'form_start_targets',
  'agent_card_stats',
  'agent_review_log',
  'agent_stats_daily',
  'hr_applied',
  'outbound_drafts',
  'repo_requests',
  'repo_moves',
  'release_proposals',
  'release_ships',
  'release_artefacts',
  'release_signatures',
  'release_docs_prep_runs',
  'release_docs_prep_repos',
  'release_docs_prep_steps',
  'release_docs_prep_tasks',
  'deploy_targets',
  'phases',
  'phase_followups',
  'ba_tasks',
  'ba_signals',
  'hygiene_findings',
  'interests',
  'taste_seeds',
  'delivery_recipes',
  'ci_definitions',
  'ci_secret_grants',
  'ci_runs',
  'post_merge_runs',
  'merge_check_entries',
  'merge_check_batches',
  'merge_check_base_results',
  'merge_check_lanes',
  'suite_jobs',
  'card_test_runs',
  'regression_catalogs',
  'post_merge_suite_bugs',
  'ci_streaks',
  'ci_fix_cards',
  'ci_manual_checks',
  'gate_presets',
  'gate_bindings',
  'deploy_runs',
  'thread_participants',
  'session_turns',
  'discovery_questions',
  'discovery_notes',
  'discovery_proposals',
  'board_notes',
  'board_rounds',
  'board_disagreements',
  'board_scores',
  'board_decisions',
  'board_rooms',
  'documents',
  'document_versions',
  'capability_index',
  'capability_index_status',
  'packs',
  'pack_workstation_state',
  'pack_assignments',
  'pack_agent_grants',
  'agent_playbook_grants',
  'playbook_run_requests',
  'agent_mention_policy',
  'card_mentions',
  'org_follow_up',
  'desk_follow_ups',
  'desk_snoozes',
  'delegate_grants',
  'delegate_exclusions',
  'role_pack_offers',
  'project_capability_index',
  'project_capability_status',
  'capability_reviews',
  'agent_action_gates',
  'gated_actions',
  'offboarding_purges',
  'consultations',
  'consultation_answerers',
  'consultation_turns',
  'consultation_refusals',
];
