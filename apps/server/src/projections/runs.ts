import { type EventOf, IntegrationTestsSchema } from '@aom/shared';
import { exec, one } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

/** Run settings (Environments > Your app) (migration 1880) and run plans (migration 1890). `run_environments` is operational, not projected. */
export const runProjectors: Record<string, Projector> = {
  ProjectRunSettingsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRunSettingsSet'>).payload;
    await exec(tx, 'UPDATE projects SET run_instructions=$2, run_settings=$3::jsonb WHERE id=$1', [
      p.projectId,
      p.runInstructions,
      JSON.stringify(p.settings),
    ]);
    // The whole list: a repository not named has no instructions.
    await exec(tx, `UPDATE project_repos SET run_instructions='' WHERE project_id=$1`, [p.projectId]);
    for (const r of p.repoInstructions)
      await exec(tx, 'UPDATE project_repos SET run_instructions=$3 WHERE id=$2 AND project_id=$1', [
        p.projectId,
        r.repoId,
        r.runInstructions,
      ]);
  },
  ProjectIntegrationTestsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectIntegrationTestsSet'>).payload;
    await exec(tx, 'UPDATE projects SET integration_tests=$2::jsonb WHERE id=$1', [
      p.projectId,
      JSON.stringify(p.settings),
    ]);
  },
  IntegrationSuitesProposed: async (tx, e) => {
    const p = (e.event as EventOf<'IntegrationSuitesProposed'>).payload;
    const row = await one<{ integration_tests: unknown }>(
      tx,
      'SELECT integration_tests FROM projects WHERE id=$1',
      [p.projectId],
    );
    const settings = IntegrationTestsSchema.parse(row?.integration_tests ?? {});
    const known = new Set(settings.suites.map((s) => s.name.toLowerCase()));
    const added = p.suites
      .filter((s) => !known.has(s.name.toLowerCase()))
      .map((s) => ({ ...s, confirmed: false }));
    const fits = settings.suites.length + added.length <= 30;
    // Repositories whose checks were proposed (also those dropped as duplicates): the runner looks only once. Replay-safe:
    // an event without check suites changes nothing here.
    const detected = [...new Set(p.suites.filter((s) => s.kind === 'check').map((s) => s.repoId))];
    const newlyDetected = detected.filter((r) => !settings.checkDetection.includes(r));
    // The same for unit suites (their own marker: the checks' one already marks most repositories).
    const unitRepos = [...new Set(p.suites.filter((s) => s.kind === 'unit').map((s) => s.repoId))];
    const newUnitRepos = unitRepos.filter((r) => !settings.unitDetection.includes(r));
    const take = fits ? added : [];
    if (take.length === 0 && newlyDetected.length === 0 && newUnitRepos.length === 0) return;
    await exec(tx, 'UPDATE projects SET integration_tests=$2::jsonb WHERE id=$1', [
      p.projectId,
      JSON.stringify({
        ...settings,
        suites: [...settings.suites, ...take],
        checkDetection: [...settings.checkDetection, ...newlyDetected].slice(0, 100),
        unitDetection: [...settings.unitDetection, ...newUnitRepos].slice(0, 100),
      }),
    ]);
  },
  TestSuiteReported: async (tx, e) => {
    const p = (e.event as EventOf<'TestSuiteReported'>).payload;
    await exec(
      tx,
      `INSERT INTO test_suite_results (id, org_id, project_id, card_id, shift_id, agent_id, suite, kind, env_mode, env_id,
          deploy_target_id, commit, status, passed, failed, skipped, duration_ms, attempts, failures, attachment_id,
          note, event_seq, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb,
          $19, $20, $21, $22)`,
      [
        e.scope.orgId,
        e.scope.projectId,
        p.cardId,
        p.shiftId,
        p.testerAgentId,
        p.suite,
        p.kind,
        p.envMode,
        p.envId,
        p.deployTargetId,
        p.commit,
        p.status,
        p.passed,
        p.failed,
        p.skipped,
        p.durationMs,
        p.attempts,
        JSON.stringify(p.failures),
        p.attachmentId,
        p.note,
        e.seq.toString(),
        e.createdAt,
      ],
    );
  },
  PostMergeRunQueued: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeRunQueued'>).payload;
    await exec(
      tx,
      `INSERT INTO post_merge_runs (id, org_id, project_id, repo_id, branch, card_id, card_ids, commit, status,
          workstation_id, requested_at, event_seq, skip_suites)
       VALUES ($1,$2,$3,$4,$5,$6,ARRAY[$6]::uuid[],$7,'waiting',$8,$9,$10,$11::text[]) ON CONFLICT (id) DO NOTHING`,
      [
        p.runId,
        p.orgId,
        p.projectId,
        p.repoId,
        p.branch,
        p.cardId,
        p.commit,
        p.workstationHint,
        p.requestedAt,
        e.seq.toString(),
        p.skipSuites ?? null,
      ],
    );
  },
  PostMergeRunCoalesced: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeRunCoalesced'>).payload;
    await exec(
      tx,
      `UPDATE post_merge_runs SET card_id=$2, commit=$3, workstation_id=COALESCE($4, workstation_id),
          card_ids=array_append(card_ids, $2::uuid), event_seq=$5, skip_suites=$6::text[]
        WHERE id=$1 AND status='waiting'`,
      [p.runId, p.cardId, p.commit, p.workstationHint, e.seq.toString(), p.skipSuites ?? null],
    );
  },
  PostMergeRunDispatched: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeRunDispatched'>).payload;
    await exec(
      tx,
      `UPDATE post_merge_runs SET status='running', workstation_id=$2, command_id=$3, run_budget_ms=$4, deadline_at=$5,
          dispatched_at=$6, event_seq=$7
        WHERE id=$1`,
      [p.runId, p.workstationId, p.commandId, p.runBudgetMs, p.deadlineAt, p.at, e.seq.toString()],
    );
  },
  PostMergeRunStarted: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeRunStarted'>).payload;
    await exec(
      tx,
      `UPDATE post_merge_runs SET started_at=$2, deadline_at=$3, event_seq=$4 WHERE id=$1 AND status='running'`,
      [p.runId, p.at, p.deadlineAt, e.seq.toString()],
    );
  },
  PostMergeRunDeadlineMoved: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeRunDeadlineMoved'>).payload;
    await exec(
      tx,
      `UPDATE post_merge_runs SET deadline_at=$2, event_seq=$3 WHERE id=$1 AND status='running'`,
      [p.runId, p.deadlineAt, e.seq.toString()],
    );
  },
  PostMergeRunFinished: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeRunFinished'>).payload;
    const run = await one(tx, 'SELECT * FROM post_merge_runs WHERE id=$1', [p.runId]);
    if (!run) return;
    await exec(
      tx,
      `UPDATE post_merge_runs SET status=$2, ran_commit=$3, reason=$4, reason_kind=$5, suites=$6::jsonb, finished_at=$7,
          event_seq=$8, images=$9::jsonb
        WHERE id=$1`,
      [
        p.runId,
        p.status,
        p.ranCommit,
        p.reason,
        p.reasonKind,
        JSON.stringify(p.suites),
        p.at,
        e.seq.toString(),
        JSON.stringify(p.images ?? []),
      ],
    );
    if (p.status !== 'done') return;
    for (const s of p.suites) {
      const failures = s.failing
        .slice(0, 50)
        .map((t) => (t.name ? `${t.file} > ${t.name}` : t.file).slice(0, 300));
      if (s.outcome === 'failed' && failures.length === 0 && s.reason) failures.push(s.reason.slice(0, 300));
      await exec(
        tx,
        `INSERT INTO test_suite_results (id, org_id, project_id, card_id, shift_id, agent_id, suite, kind, commit, status,
            passed, failed, skipped, duration_ms, attempts, failures, note, post_merge_run_id, outcome, event_seq, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, NULL, NULL, $4, 'unit', $5, $6, $7, $8, $9, $10, 1, $11::jsonb, $12, $13,
            $14, $15, $16)`,
        [
          run.org_id,
          run.project_id,
          run.card_id,
          s.name,
          p.ranCommit,
          s.outcome === 'could_not_run' ? 'skipped' : s.outcome,
          s.passed,
          s.failed,
          s.skipped,
          s.durationMs,
          JSON.stringify(failures),
          s.outcome === 'could_not_run' ? `could not run: ${s.reason ?? 'unknown'}`.slice(0, 500) : null,
          p.runId,
          s.outcome,
          e.seq.toString(),
          e.createdAt,
        ],
      );
    }
    for (const im of p.images ?? []) {
      if (im.outcome === 'skipped') continue;
      const failures = im.failing
        .slice(0, 50)
        .map((t) => (t.name ? `${t.file} > ${t.name}` : t.file).slice(0, 300));
      if (im.outcome === 'failed' && failures.length === 0 && im.reason)
        failures.push(im.reason.slice(0, 300));
      await exec(
        tx,
        `INSERT INTO test_suite_results (id, org_id, project_id, card_id, shift_id, agent_id, suite, kind, commit, status,
            passed, failed, skipped, duration_ms, attempts, failures, note, post_merge_run_id, outcome, event_seq, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, NULL, NULL, $4, 'image', $5, $6, $7, $8, 0, $9, 1, $10::jsonb, $11, $12,
            $13, $14, $15)`,
        [
          run.org_id,
          run.project_id,
          run.card_id,
          im.name,
          p.ranCommit,
          im.outcome === 'could_not_run' ? 'skipped' : im.outcome,
          im.outcome === 'passed' ? 1 : 0,
          im.outcome === 'failed' ? 1 : 0,
          im.durationMs,
          JSON.stringify(failures),
          im.outcome === 'could_not_run' ? `could not run: ${im.reason ?? 'unknown'}`.slice(0, 500) : null,
          p.runId,
          im.outcome,
          e.seq.toString(),
          e.createdAt,
        ],
      );
    }
  },
  PostMergeSuiteBugOpened: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeSuiteBugOpened'>).payload;
    const failing = JSON.stringify(p.failing);
    await exec(
      tx,
      `INSERT INTO post_merge_suite_bugs (card_id, project_id, repo_id, suite, suite_key, failing, seen, state,
          last_run_id, last_commit, created_at, updated_at)
       VALUES ($1, $2, $3, $4, lower(btrim($4)), $5::jsonb, $5::jsonb, 'failing', $6, $7, $8, $8)
       ON CONFLICT (card_id) DO NOTHING`,
      [p.cardId, p.projectId, p.repoId, p.suite, failing, p.runId, p.commit, e.createdAt],
    );
  },
  PostMergeSuiteBugUpdated: async (tx, e) => {
    const p = (e.event as EventOf<'PostMergeSuiteBugUpdated'>).payload;
    await exec(
      tx,
      `UPDATE post_merge_suite_bugs SET failing=$2::jsonb, seen=$3::jsonb, state=$4, last_run_id=$5, last_commit=$6,
          updated_at=$7 WHERE card_id=$1`,
      [p.cardId, JSON.stringify(p.failing), JSON.stringify(p.seen), p.state, p.runId, p.commit, e.createdAt],
    );
  },
  RunPlanSaved: async (tx, e) => {
    const p = (e.event as EventOf<'RunPlanSaved'>).payload;
    const req = p.requestId
      ? await one<{ devops_agent_id: string }>(
          tx,
          'SELECT devops_agent_id FROM devops_requests WHERE id=$1',
          [p.requestId],
        )
      : undefined;
    // One live plan per (project, workstation); workstation null is the project-wide plan.
    await exec(
      tx,
      `UPDATE run_plans SET status='superseded' WHERE project_id=$1 AND workstation_id IS NOT DISTINCT FROM $2::uuid AND status <> 'superseded'`,
      [p.projectId, p.workstationId],
    );
    await exec(
      tx,
      `INSERT INTO run_plans (id, org_id, project_id, workstation_id, version, status, plan, fingerprint,
                              devops_request_id, saved_by_agent_id, created_at, build_hash, settings_hash,
                              source, saved_by, proposal_id)
       VALUES ($1,$2,$3,$4,$5,'active',$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        p.planId,
        e.scope.orgId,
        p.projectId,
        p.workstationId,
        p.version,
        JSON.stringify(p.plan),
        p.fingerprint,
        p.requestId,
        req?.devops_agent_id ?? null,
        e.createdAt,
        p.buildHash ?? null,
        p.settingsHash ?? null,
        p.source ?? 'devops',
        p.savedBy ?? null,
        p.proposalId ?? null,
      ],
    );
  },
  RunPlanMarkedStale: async (tx, e) => {
    const p = (e.event as EventOf<'RunPlanMarkedStale'>).payload;
    await exec(tx, `UPDATE run_plans SET status='stale' WHERE id=$1 AND status='active'`, [p.planId]);
  },
  RunPlanFailureNoted: async (tx, e) => {
    const p = (e.event as EventOf<'RunPlanFailureNoted'>).payload;
    await exec(tx, `UPDATE run_plans SET last_failure=$2::jsonb WHERE id=$1 AND status <> 'superseded'`, [
      p.planId,
      JSON.stringify({ reason: p.reason, at: e.createdAt.toISOString() }),
    ]);
  },
  RunPlanFailureCleared: async (tx, e) => {
    const p = (e.event as EventOf<'RunPlanFailureCleared'>).payload;
    await exec(tx, `UPDATE run_plans SET last_failure=NULL WHERE id=$1`, [p.planId]);
  },
  RunPlanConsentGiven: async (tx, e) => {
    const p = (e.event as EventOf<'RunPlanConsentGiven'>).payload;
    await exec(
      tx,
      `INSERT INTO run_plan_consents (plan_id, workstation_id, project_id, allowed_by, allowed_at) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (plan_id, workstation_id) DO NOTHING`,
      [p.planId, p.workstationId, p.projectId, p.by, e.createdAt],
    );
  },
  RunPlanDiscarded: async (tx, e) => {
    const p = (e.event as EventOf<'RunPlanDiscarded'>).payload;
    await exec(tx, `UPDATE run_plans SET status='superseded' WHERE id=$1`, [p.planId]);
  },
  SetupProposalSubmitted: async (tx, e) => {
    const p = (e.event as EventOf<'SetupProposalSubmitted'>).payload;
    // A newer proposal replaces the older open one of the same area.
    await exec(
      tx,
      `UPDATE setup_proposals SET status='superseded', resolved_at=$3 WHERE project_id=$1 AND area=$2 AND status='open'`,
      [p.projectId, p.area, e.createdAt],
    );
    await exec(
      tx,
      `INSERT INTO setup_proposals (id, org_id, project_id, area, request_id, workstation_id, proposal, status, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'open',$8)`,
      [
        p.proposalId,
        e.scope.orgId,
        p.projectId,
        p.area,
        p.requestId,
        p.workstationId,
        JSON.stringify(p.proposal),
        e.createdAt,
      ],
    );
  },
  SetupProposalAnswered: async (tx, e) => {
    const p = (e.event as EventOf<'SetupProposalAnswered'>).payload;
    await exec(tx, `UPDATE setup_proposals SET proposal=$2::jsonb WHERE id=$1 AND status='open'`, [
      p.proposalId,
      JSON.stringify(p.proposal),
    ]);
  },
  SetupProposalResolved: async (tx, e) => {
    const p = (e.event as EventOf<'SetupProposalResolved'>).payload;
    await exec(
      tx,
      `UPDATE setup_proposals SET status=$2, resolved_at=$3, resolved_by=$4 WHERE id=$1 AND status='open'`,
      [p.proposalId, p.outcome, e.createdAt, p.by],
    );
  },
};
