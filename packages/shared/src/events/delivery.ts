import { z } from 'zod';
import { defineEvent, Id } from './define.ts';
import { DeployActor, DeployOrigin, GateEvidenceSchema } from './delivery-types.ts';

/** Where a run's commit came from; optional on the events so stored ones still replay. */
const CommitSource = z.enum(['explicit', 'release', 'promoted', 'working-branch', 'rollback']);

/**
 * Delivery events (docs/design/ceo-front-door.md section 9, step 2). Audience `project`. A recipe's authorization is two
 * facts: `DeliveryRecipeApproved` (who approved which content hash) and `DeployGateSatisfied` (which gate, which evidence,
 * released by whom). Neither carries a secret value, a script's content or anything a deploy printed beyond a short tail.
 */
export const DeliveryMode = z.enum(['instructions', 'recipe']);

/** One repository of a run held by the CI gate, as the environment card and the Desk item show it. */
export const CiHoldRepoSchema = z.object({
  repoId: Id.nullable(),
  repoName: z.string().max(200),
  commit: z.string().max(64),
  role: z.enum(['deploy', 'submodule']),
  state: z.enum([
    'running',
    'passed',
    'failed',
    'error',
    'not_run',
    'not_checked',
    'awaiting_approval',
    'refused',
  ]),
  ciRunId: Id.nullable(),
  reason: z.string().max(500).nullable(),
});
export type CiHoldRepo = z.infer<typeof CiHoldRepoSchema>;

export const GateVerdictPayload = z.object({
  gate: z.unknown(),
  evidence: z.array(GateEvidenceSchema).max(50),
});

export const deliveryEvents = [
  /** `projects.delivery_mode`: `instructions` (the prose DevOps request of a phase follow-up) or `recipe`. */
  defineEvent(
    'DeliveryModeSet',
    z.object({
      projectId: Id,
      orgId: Id,
      mode: DeliveryMode,
      by: Id.nullable().default(null),
      reason: z.string().max(300).optional(),
    }),
  ),
  /** The workstation inspected `delivery/` of the project vault: its content hash, the parsed recipe and the lint. */
  defineEvent(
    'DeliveryRecipeObserved',
    z.object({
      recipeId: Id,
      orgId: Id,
      projectId: Id,
      vaultId: z.string().max(64),
      path: z.string().max(200),
      vaultCommit: z.string().max(64).nullable().default(null),
      hash: z.string().length(64),
      present: z.boolean().default(true),
      recipe: z.unknown().nullable().default(null),
      lint: z.array(z.unknown()).max(100).default([]),
      fileCount: z.number().int().nonnegative().default(0),
      /** The bundle listing (path, mode, content hash): the diff against the approved version is made from it. */
      files: z
        .array(
          z.object({
            path: z.string().max(300),
            mode: z.enum(['755', '644']),
            sha256: z.string().length(64),
          }),
        )
        .max(500)
        .default([]),
      workstationId: Id.optional(),
      /** The guided setup in `delivery/setup.json` (when valid) and the environments whose script differs from what it compiles to. */
      setup: z.unknown().optional(),
      handEdited: z.array(z.string().max(40)).max(12).optional(),
    }),
  ),
  /** What was observed differs from what the Owner approved: runs are refused until it is approved again. */
  defineEvent(
    'DeliveryRecipeDrifted',
    z.object({
      recipeId: Id,
      orgId: Id,
      projectId: Id,
      hash: z.string().length(64),
      approvedHash: z.string().length(64),
    }),
  ),
  /**
   * An operator cleared the delivery setup of a project ("reset for new environments"): the observed recipe, the guided setup
   * and the approval are forgotten by the read model; this event and the earlier ones keep the history. `hash` and `hashes` are
   * the contents that were observed or approved (they can differ), ignored when they are observed again (the vault files stay as
   * they were; a different save starts fresh).
   */
  defineEvent(
    'DeliveryRecipeReset',
    z.object({
      recipeId: Id,
      orgId: Id,
      projectId: Id,
      hash: z.string().length(64).nullable(),
      /** Every content hash to ignore (observed and approved). Absent in older events: then `hash` is the only one. */
      hashes: z.array(z.string().length(64)).max(4).optional(),
      reason: z.string().max(200),
    }),
  ),
  /** An operator reset cleared what the project's places looked like: the stored checks of its machines are forgotten. */
  defineEvent('DeployProbesCleared', z.object({ projectId: Id, reason: z.string().max(200) })),
  defineEvent(
    'DeliveryRecipeApproved',
    z.object({
      recipeId: Id,
      orgId: Id,
      projectId: Id,
      version: z.number().int().positive(),
      hash: z.string().length(64),
      vaultCommit: z.string().max(64).nullable().default(null),
      by: Id,
      /** Set when Ada decided it under the owner's "recipe approval" switch. */
      byAgentId: Id.optional(),
    }),
  ),
  defineEvent(
    'DeliveryRecipeRejected',
    z.object({
      recipeId: Id,
      orgId: Id,
      projectId: Id,
      hash: z.string().length(64),
      by: Id,
      byAgentId: Id.optional(),
      reason: z.string().max(500).optional(),
    }),
  ),
  defineEvent(
    'GatePresetSet',
    z.object({
      orgId: Id,
      name: z.string().min(1).max(60),
      gate: z.unknown(),
      by: Id,
    }),
  ),
  defineEvent('GatePresetRemoved', z.object({ orgId: Id, name: z.string().min(1).max(60), by: Id })),
  /** "The standard rule for this project (or repository)": which preset applies to `production` (or every) environment. */
  defineEvent(
    'GateBindingSet',
    z.object({
      bindingId: Id,
      orgId: Id,
      projectId: Id.nullable().default(null),
      repoId: Id.nullable().default(null),
      envMatch: z.enum(['production', '*']),
      preset: z.string().min(1).max(60).nullable(),
      by: Id,
    }),
  ),
  /** A request for one run of one environment on one target (also a refused one: the attempt is audited). */
  defineEvent(
    'DeployRunRequested',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      recipeId: Id,
      env: z.string().max(40),
      targetId: Id.nullable().default(null),
      targetName: z.string().max(80),
      workstationId: Id.nullable().default(null),
      hash: z.string().length(64),
      vaultCommit: z.string().max(64).nullable().default(null),
      commit: z.string().max(64).nullable().default(null),
      trigger: z.string().max(20),
      requestedBy: DeployActor,
      origin: DeployOrigin.default({ untrusted: false }),
      trial: z.boolean().default(false),
      dryRun: z.boolean().default(false),
      releasedBy: z.enum(['owner', 'ceo', 'auto']),
      phaseFollowupId: Id.optional(),
      commitSource: CommitSource.optional(),
      commitSourceDetail: z.string().max(200).optional(),
    }),
  ),
  /** The gate's requirements held and someone (or a rule) released the run: the durable `deploy.exec` follows. */
  defineEvent(
    'DeployGateSatisfied',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(40),
      gate: z.unknown(),
      evidence: z.array(GateEvidenceSchema).max(50),
      releasedBy: DeployActor,
      recipeHash: z.string().length(64),
    }),
  ),
  /** The gate holds but the recipe does not let this requester release: the run waits in the release queue. */
  defineEvent(
    'DeployRunQueued',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(40),
      waitingFor: z.enum(['owner', 'ceo']),
    }),
  ),
  /**
   * Every other requirement holds, but CI has not passed yet for every covered repository going into the run: the run
   * waits (`pending`) or is blocked (`failing`) until it does. Appended again only when the snapshot changes.
   */
  defineEvent(
    'DeployRunCiWaiting',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(40),
      state: z.enum(['pending', 'failing']),
      repos: z.array(CiHoldRepoSchema).max(50),
    }),
  ),
  defineEvent(
    'DeployRunStarted',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      workstationId: Id,
      commandId: z.string().max(64).optional(),
    }),
  ),
  defineEvent(
    'DeployRunFinished',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(40),
      outcome: z.enum(['succeeded', 'failed', 'refused']),
      health: z
        .object({ ok: z.boolean(), detail: z.string().max(300).optional() })
        .nullable()
        .default(null),
      smoke: z
        .object({ ok: z.boolean(), detail: z.string().max(300).optional() })
        .nullable()
        .default(null),
      url: z.string().max(500).optional(),
      deployedCommit: z.string().max(64).nullable().default(null),
      summary: z.string().max(500).default(''),
      logTail: z.string().max(6000).default(''),
      exitCode: z.number().int().nullable().default(null),
    }),
  ),
  /** Refused before anything ran: unapproved or changed recipe, an unsatisfied gate, a hash mismatch... */
  defineEvent(
    'DeployRunRefused',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(40),
      reason: z.string().max(60),
      detail: z.string().max(500).default(''),
      missing: z.array(z.string().max(200)).max(30).default([]),
      /** What was asked for, so a refusal is a complete audit row on its own (it never takes the environment's open slot). */
      request: z
        .object({
          recipeId: Id.nullable().default(null),
          targetId: Id.nullable().default(null),
          targetName: z.string().max(80).default(''),
          hash: z.string().max(64).default(''),
          commit: z.string().max(64).nullable().default(null),
          trigger: z.string().max(20).default('on_request'),
          requestedBy: DeployActor,
          origin: DeployOrigin.default({ untrusted: false }),
          trial: z.boolean().default(false),
          /** The request only checks (AOM_DEPLOY_DRY_RUN=1): a refused Try is still a dry run. */
          dryRun: z.boolean().default(false),
          releasedBy: z.enum(['owner', 'ceo', 'auto']).default('owner'),
          phaseFollowupId: Id.optional(),
          commitSource: CommitSource.optional(),
          commitSourceDetail: z.string().max(200).optional(),
        })
        .optional(),
    }),
  ),
  /** The Owner (or an Admin) cancelled a release that was still waiting. */
  defineEvent(
    'DeployRunCancelled',
    z.object({ runId: Id, orgId: Id, projectId: Id, by: Id.nullable().default(null) }),
  ),
  /** A value was sealed for the recipe's secret NAME on a workstation. Names only. */
  defineEvent(
    'DeploySecretSet',
    z.object({ projectId: Id, orgId: Id.optional(), workstationId: Id, name: z.string().max(64), by: Id }),
  ),
  /** The workstation read `delivery/ci/<slug>.yml` of the project vault (a repository's CI checks): its sha256, the parsed definition and the lint. */
  defineEvent(
    'CiDefinitionObserved',
    z.object({
      definitionId: Id,
      orgId: Id,
      projectId: Id,
      path: z.string().max(300),
      repo: z.string().max(400),
      present: z.boolean(),
      sha256: z.string().length(64).nullable(),
      vaultCommit: z.string().max(64).nullable().default(null),
      definition: z.unknown().nullable().default(null),
      parseError: z.string().max(1000).optional(),
      lint: z.array(z.unknown()).max(100).default([]),
      workstationId: Id.optional(),
    }),
  ),
  /** The Owner approved one exact sha256 of a CI checks file (null: approved its removal). */
  defineEvent(
    'CiDefinitionApproved',
    z.object({
      definitionId: Id,
      orgId: Id,
      projectId: Id,
      path: z.string().max(300),
      sha256: z.string().length(64).nullable(),
      vaultCommit: z.string().max(64).nullable().default(null),
      by: Id,
    }),
  ),
  defineEvent(
    'CiDefinitionSaveRequested',
    z.object({
      projectId: Id,
      orgId: Id,
      path: z.string().max(300),
      repo: z.string().max(400),
      sha256: z.string().length(64).nullable(),
      commandId: Id,
      by: Id,
      importedFrom: z.object({ source: z.string().max(40), commit: z.string().max(64) }).optional(),
    }),
  ),
  defineEvent(
    'CiDefinitionSaveResult',
    z.object({
      projectId: Id,
      orgId: Id,
      path: z.string().max(300),
      commandId: Id,
      ok: z.boolean(),
      error: z.string().max(500).nullable().default(null),
      vaultCommit: z.string().max(64).nullable().default(null),
    }),
  ),
  /** The Owner let a CI job have one named secret. Names only, never a value. */
  defineEvent(
    'CiSecretGranted',
    z.object({
      projectId: Id,
      orgId: Id,
      path: z.string().max(300),
      job: z.string().max(60),
      secret: z.string().max(64),
      by: Id,
    }),
  ),
  defineEvent(
    'CiSecretGrantRevoked',
    z.object({
      projectId: Id,
      orgId: Id,
      path: z.string().max(300),
      job: z.string().max(60),
      secret: z.string().max(64),
      by: Id,
    }),
  ),
  /** A CI run of one repository's approved CI checks on one exact commit was sent to a workstation. */
  defineEvent(
    'CiRunRequested',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      repoId: Id.nullable(),
      repoName: z.string().max(400),
      path: z.string().max(300),
      commit: z.string().max(64),
      sha256: z.string().length(64),
      vaultCommit: z.string().max(64).nullable().default(null),
      trigger: z.enum(['manual', 'auto']),
      workstationId: Id,
      commandId: Id,
      by: Id.nullable().default(null),
      deadlineAt: z.string(),
      /** The run's own time budget (jobs + start-up), counted from when the workstation starts it; null on older runs. */
      runBudgetMs: z.number().int().nonnegative().nullable().default(null),
    }),
  ),
  /** The workstation took the CI run out of its CI queue and started it: the deadline now counts from here. */
  defineEvent(
    'CiRunStarted',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      workstationId: Id,
      /** Started + the run's own budget; null: an older run without a budget keeps its deadline. */
      deadlineAt: z.string().nullable().default(null),
    }),
  ),
  /** The answer of a CI run (or the server's own `error` when no answer came in time). Log tails are masked by the runner. */
  defineEvent(
    'CiRunFinished',
    z.object({
      runId: Id,
      orgId: Id,
      projectId: Id,
      outcome: z.enum(['passed', 'failed', 'error']),
      error: z.string().max(500).nullable().default(null),
      jobs: z.array(z.unknown()).max(20).default([]),
      durationMs: z.number().int().nonnegative().nullable().default(null),
      workstationId: Id.nullable().default(null),
    }),
  ),
  /** Run CI now for an environment: the runs it asked for (fresh runs, or running ones it joined). */
  defineEvent(
    'CiManualCheckRequested',
    z.object({
      checkId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(64),
      commit: z.string().max(64),
      targets: z
        .array(z.object({ repoId: Id, commit: z.string().max(64), ciRunId: Id }))
        .max(50)
        .default([]),
      by: Id,
    }),
  ),
  /** Every run of a manual check finished (or none could start). */
  defineEvent(
    'CiManualCheckSettled',
    z.object({
      checkId: Id,
      orgId: Id,
      projectId: Id,
      verdict: z.enum(['passed', 'failed', 'error']),
    }),
  ),
  /** A failing streak of an environment began (the first failing CI hold since CI last passed). */
  defineEvent(
    'CiStreakOpened',
    z.object({
      streakId: Id,
      orgId: Id,
      projectId: Id,
      env: z.string().max(64),
      deskItemId: Id.nullable().default(null),
      /** Live fix cards of a streak that ended because its held deploy was dropped, carried to this one. */
      carriedFixCards: z
        .array(z.object({ cardId: Id, repoId: Id.nullable() }))
        .max(50)
        .default([]),
    }),
  ),
  /** The streak's Desk item was raised again (an acknowledged item while CI still fails). */
  defineEvent(
    'CiStreakDeskItemChanged',
    z.object({ streakId: Id, orgId: Id, projectId: Id, deskItemId: Id }),
  ),
  defineEvent(
    'CiStreakClosed',
    z.object({ streakId: Id, orgId: Id, projectId: Id, reason: z.enum(['passed', 'hold_gone']) }),
  ),
  /** The fix card(s) of a failing streak. */
  defineEvent(
    'CiFixCardsCreated',
    z.object({
      orgId: Id,
      projectId: Id,
      env: z.string().max(64),
      streakId: Id,
      cards: z
        .array(z.object({ cardId: Id, ref: z.string().max(40), repoId: Id.nullable() }))
        .min(1)
        .max(50),
      by: Id,
    }),
  ),
];
