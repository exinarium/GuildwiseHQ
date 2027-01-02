import {
  BUILDER_GUARDED_ROLES,
  BUILTIN_WORKFLOWS,
  DESIGN_REVIEW_CAPABILITY,
  DESIGN_REVIEW_STAGE,
  POST_AS_CAPABILITY,
  READONLY_DESIGN_CAPABILITY,
  STAND_INS,
} from '@aom/shared';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { platformPausedSql } from '../platform-team/pause.ts';
import {
  actsAsSql,
  decisionHoldSql,
  holdsAtStageSql,
  landedSql,
  orderRecheckDueSql,
} from './dependencies.ts';
import { projectHeldSql } from './project-hold.ts';
import { stackDispatchSql, stackExemptSql } from './stack.ts';

/** A runner that has not been heard from for this long counts as offline. */
export const ONLINE_WINDOW_MS = 45_000;

/**
 * A free group holder whose workstation has not been heard from for longer than this no longer holds the group's queued
 * build cards. Measured from `workstations.last_seen_at`: more than this releases, exactly this still holds.
 */
export const GROUP_HOLD_OFFLINE_GRACE_MS = 10 * 60_000;

/**
 * When a free holder's hold ends because its workstation `ws` is offline: last seen + the grace. NULL when the
 * workstation was never seen (then the hold never applies to a free holder).
 */
export const holdReleaseAtSql = (ws: string): string =>
  `(${ws}.last_seen_at + make_interval(secs => ${GROUP_HOLD_OFFLINE_GRACE_MS / 1000}))`;

/** What the candidate query needs to know about an agent (docs/ARCHITECTURE.md section 9.3). */
export interface AgentView {
  id: string;
  orgId: string;
  /** Where the agent may work: a project list, or null for any project of its organization. */
  allowedProjectIds: string[] | null;
  /** Projects it prefers inside that list (soft: ordering only). */
  focusProjectIds: string[];
  roleKey: string;
  senior: boolean;
  workstationId: string;
  capabilities: string[];
  riskTiers: string[];
}

export function agentView(a: Row, capabilities: string[]): AgentView {
  return {
    id: a.id,
    orgId: a.org_id,
    allowedProjectIds: a.allowed_project_ids ?? null,
    focusProjectIds: a.focus_project_ids ?? [],
    roleKey: a.role_key,
    senior: a.seniority === 'senior',
    workstationId: a.workstation_id,
    capabilities,
    riskTiers: a.permissions?.riskTiers ?? ['small', 'large'],
  };
}

/**
 * The role that works stage `st` of card `c`: the stage's claim role, except that a tests-only card's build stage
 * (`aom design --tests-only`, the change is only in E2E test files) is worked by the tester (BLOCKERS.md section 2).
 * A text compare, so a malformed flag can never break the query.
 */
export const stageRoleSql = (c: string, st: string): string =>
  `(CASE WHEN ${st}.claim_role = 'builder' AND ${c}.investigation->>'testsOnly' = 'true' THEN 'tester' ELSE ${st}.claim_role END)`;

/** A SQL text literal of a constant (role keys and workflow keys from shared code, never user input). */
const lit = (v: string): string => `'${v.replace(/'/g, "''")}'`;

/**
 * An active agent of role `role` (a SQL expression) may work card `c`'s project: the organization has one whose
 * allow-list is open or names the project. Org-wide agents count for every project.
 */
export const roleHiredSql = (role: string): string => `EXISTS (
            SELECT 1 FROM agents fa WHERE fa.org_id = c.org_id AND fa.status = 'active' AND fa.role_key = ${role}
               AND (fa.allowed_project_ids IS NULL OR c.project_id = ANY (fa.allowed_project_ids)))`;

const BUILTIN_KEYS_SQL = `ARRAY[${[...new Set(BUILTIN_WORKFLOWS.map((w) => w.key))].map(lit).join(',')}]::text[]`;

/** Card `c` runs a built-in workflow or a project variant of one: the stand-ins of `STAND_INS` apply to it. */
export const builtInDerivedSql = `EXISTS (SELECT 1 FROM workflow_versions sv WHERE sv.id = c.workflow_version_id
        AND (sv.key = ANY (${BUILTIN_KEYS_SQL}) OR sv.base_key = ANY (${BUILTIN_KEYS_SQL})))`;

/**
 * The stand-in part of the role clause (shared `STAND_INS`): agent role `roleKey` takes stage `st` of a built-in
 * workflow as a stand-in while nobody of the stage role, its declared fallback or an earlier stand-in is on the project.
 * A tests-only build (stage role `tester` through stageRoleSql) gets no stand-in.
 */
export function standInSql(roleKey: string): string {
  const whens = Object.entries(STAND_INS).map(([stageRole, chain]) => {
    const alts = chain.map((role, i) => {
      const earlier = chain
        .slice(0, i)
        .map((r) => ` AND NOT ${roleHiredSql(lit(r))}`)
        .join('');
      return `(${roleKey} = ${lit(role)}${earlier})`;
    });
    return `WHEN ${lit(stageRole)} THEN (${alts.join(' OR ')})`;
  });
  return `(${stageRoleSql('c', 'st')} = st.claim_role AND NOT ${roleHiredSql('st.claim_role')}
        AND (st.fallback_role IS NULL OR NOT ${roleHiredSql('st.fallback_role')})
        AND (CASE st.claim_role ${whens.join(' ')} ELSE false END)
        AND ${builtInDerivedSql})`;
}

/** The agent who did card `c`'s latest pre-review (a stage of role `pre_reviewer`, whoever stood in for it), or NULL. */
export const lastPreReviewerSql = (c: string): string => `(SELECT s.agent_id FROM shifts s
    JOIN workflow_stages ps ON ps.workflow_version_id = ${c}.workflow_version_id AND ps.stage_id = s.stage
   WHERE s.card_id = ${c}.id AND s.kind = 'card' AND ps.claim_role = 'pre_reviewer'
     AND s.outcome IS DISTINCT FROM 'rejected'
   ORDER BY s.started_at DESC, s.id DESC LIMIT 1)`;

/**
 * Agent `agent` may take card `c` at stage `st` as far as the pre-review goes: the stage is not a reviewer stage, or the
 * agent did not do the card's latest pre-review, or no other reviewer who may take the stage is on the team.
 */
export const preReviewGuardSql = (agent: string): string => `(st.claim_role <> 'reviewer'
      OR (${agent})::uuid IS DISTINCT FROM ${lastPreReviewerSql('c')}
      OR NOT EXISTS (SELECT 1 FROM agents oa
            WHERE oa.org_id = c.org_id AND oa.status = 'active' AND oa.paused_at IS NULL AND NOT oa.is_devops
              AND oa.role_key = 'reviewer' AND oa.id <> ${agent} AND NOT (oa.id = ANY (c.excluded_agent_ids))
              AND (NOT st.senior_only OR oa.seniority = 'senior')
              AND (oa.allowed_project_ids IS NULL OR c.project_id = ANY (oa.allowed_project_ids))))`;

/**
 * How the eligibility clauses name the agent they test: the dispatcher binds one agent as query parameters
 * ($1..$8); the workability check (`queries/workability.ts`) tests every hired agent of a card's scope in one query,
 * so it names columns of `agents a` / `workstations ws` instead. Both build their clauses from `eligibility()` below,
 * so "could anyone ever take this card" can never drift from "can this agent take it now".
 */
export interface AgentRefs {
  id: string;
  orgId: string;
  /** The agent's allow-list as a uuid[] expression (NULL: any project). */
  allowedProjects: string;
  roleKey: string;
  senior: string;
  workstationId: string;
  capabilities: string;
  riskTiers: string;
}

/** The dispatcher's parameters, in the order `params()` binds them. */
export const PARAM_AGENT: AgentRefs = {
  id: '$1',
  orgId: '$2',
  allowedProjects: '$3',
  roleKey: '$4',
  senior: '$5',
  workstationId: '$6',
  capabilities: '$7',
  riskTiers: '$8',
};

/**
 * The conditions an agent must meet to take card `c` (aliases: `c` card, `p` project, `st` its workflow stage),
 * one named clause each. Hiring-level clauses say who could ever do the stage; placement clauses say where.
 */
export function eligibility(A: AgentRefs) {
  // Cards without a repo (research, feed) work on a vault: when the card's project has a registered vault the agent's
  // workstation must hold a clone of it (docs/ARCHITECTURE.md section 9.3, M3). The vault applicable to a card is its
  // project's vault, or the organization vault (only for workstations of its Owner and Admins, decision 12).
  const vaultOfCard = `(v.project_id = c.project_id
         OR (v.project_id IS NULL AND v.org_id = c.org_id AND v.kind = 'org'
             AND EXISTS (SELECT 1 FROM workstations w JOIN org_members om ON om.user_id = w.user_id
                          AND om.org_id = v.org_id AND om.status = 'active' AND om.role IN ('owner','admin')
                          WHERE w.id = ${A.workstationId})))`;
  return {
    // (An agent whose list is restricted still works an interest it is the assigned agent of.)
    // The agent's organization, then where its manager allowed it, then who may see the project: the user who owns the
    // agent's workstation must be an active member of the card's project (the Owner and Admins hold a row in every
    // project of their organization; a guest holds one only in the projects shared with them).
    scope: `c.org_id = ${A.orgId}
      AND (${A.allowedProjects}::uuid[] IS NULL OR c.project_id = ANY (${A.allowedProjects}::uuid[])
           OR (p.kind = 'interest' AND EXISTS (SELECT 1 FROM jsonb_each_text(c.preferred_agents) pa
                                                WHERE pa.value = (${A.id}::uuid)::text)))
      AND EXISTS (SELECT 1 FROM workstations aw JOIN project_members apm ON apm.user_id = aw.user_id
                   WHERE aw.id = ${A.workstationId} AND apm.project_id = c.project_id AND apm.status = 'active')`,
    // A stage with a `fallback_role` (the QA steps: tester, else BA) is also taken by the fallback role while the
    // organization has no active agent of the stage's own role that may work the project. After that, on a built-in
    // workflow, a stand-in (shared STAND_INS: the BA plans, the reviewer tests, the builder writes the docs) while
    // nobody earlier in the chain is on the project. Evaluated at claim time, never stored: a role hired later takes over.
    role: `st.kind = 'agent' AND (${stageRoleSql('c', 'st')} = ${A.roleKey}
      OR (st.fallback_role = ${A.roleKey} AND NOT ${roleHiredSql('st.claim_role')})
      OR ${standInSql(A.roleKey)})`,
    senior: `(NOT st.senior_only OR ${A.senior})`,
    // The review guard: nobody reviews their own work, and a second approval comes from someone else. The list is filled
    // when review is requested (projections/cards.ts) and may still be set when a card goes back to a build stage (a
    // rebase conflict): a build stage never reads it, so a builder is never kept from a card because they worked it before.
    reviewGuard: `(st.claim_role = 'builder' OR NOT (${A.id} = ANY (c.excluded_agent_ids)))`,
    // The builder of a card never reviews or tests it (a stand-in could otherwise be its builder). The tester who wrote a
    // tests-only change still works every tester stage of that card (its build in rework, QA steps, Test, smoke runs).
    builderGuard: `(${stageRoleSql('c', 'st')} NOT IN (${BUILDER_GUARDED_ROLES.map(lit).join(',')})
      OR (${stageRoleSql('c', 'st')} = 'tester' AND c.investigation->>'testsOnly' = 'true')
      OR NOT EXISTS (SELECT 1 FROM shifts bs JOIN workflow_stages bps
                      ON bps.workflow_version_id = c.workflow_version_id AND bps.stage_id = bs.stage
                     WHERE bs.card_id = c.id AND bs.kind = 'card' AND bs.agent_id = ${A.id} AND bps.claim_role = 'builder'
                       AND bs.outcome IS DISTINCT FROM 'rejected'))`,
    // The final review is a second pair of eyes: the agent who did the card's latest pre-review does not take the review
    // while another reviewer who may take it exists. With one reviewer on the team the same person does both (the card
    // carries a note, dispatcher/claim.ts), so the card never stalls. Evaluated at claim time, never stored.
    preReviewGuard: preReviewGuardSql(A.id),
    tier: `(c.risk_tier IS NULL OR c.risk_tier = ANY (${A.riskTiers}))`,
    caps: `c.required_capabilities <@ ${A.capabilities}`,
    home: `(c.home_workstation_id IS NULL OR c.home_workstation_id = ${A.workstationId})`,
    repo: `(c.repo_id IS NULL OR EXISTS (
        SELECT 1 FROM workstation_repos wr
         WHERE wr.workstation_id = ${A.workstationId} AND wr.project_repo_id = c.repo_id))`,
    // The DevOps engineer prepares the toolchain of a project on a workstation before any build work (migration 1370):
    // while that is not done, ALL agent cards of the project wait on that workstation (D3; the DevOps engineer's own
    // stages are the one exception, they are how the environment gets fixed). A project without a row is not gated.
    env: `(c.repo_id IS NULL OR st.claim_role = 'devops' OR NOT EXISTS (
        SELECT 1 FROM project_environments pe
         WHERE pe.project_id = c.project_id AND pe.workstation_id = ${A.workstationId} AND pe.state <> 'ready'))`,
    // A stage with `environment: 'project'` (the tester's integration tests, code v4) waits until the environment the
    // server started for the card's commit is healthy on this agent's workstation (docs/design/run-and-integration-tests.md
    // D9). No wait when the project does not run local environments, the card opted out, it is a suite or regression
    // card (they use a target URL), or the workstation's runner cannot provision (an older runner: the tester works as before).
    //
    // lean team (`st.env_strict`): the environment was prepared by the server-run Test deploy stage before this one, so the
    // escapes above do not apply. The tester starts only on a healthy environment of the card, after the server recorded
    // that none applies (`test_deploy_state = 'skipped'`), or when the project works without one (S1b's
    // `test_without_environment`). Suite and regression cards test a target and are not part of the card flow.
    envReady: `((st.environment <> 'project' OR COALESCE(st.env_strict, false)
      OR p.test_without_environment
      OR (c.card_type = 'regression' AND c.origin IN ('full_suite','regression'))
      OR p.integration_tests->>'mode' IS DISTINCT FROM 'local'
      OR COALESCE((c.fields->>'integrationTests')::boolean, true) = false
      OR NOT EXISTS (SELECT 1 FROM workstation_capabilities wc
                      WHERE wc.workstation_id = ${A.workstationId} AND 'runs:3' = ANY (wc.capabilities))
      OR EXISTS (SELECT 1 FROM run_environments re
                  WHERE re.card_id = c.id AND re.purpose = 'test' AND re.verdict_at IS NULL AND re.state = 'healthy'
                    AND re.workstation_id = ${A.workstationId}))
      AND (NOT COALESCE(st.env_strict, false)
        OR p.test_without_environment
        OR (c.card_type = 'regression' AND c.origin IN ('full_suite','regression'))
        OR c.test_deploy_state = 'skipped'
        OR EXISTS (SELECT 1 FROM run_environments re
                    WHERE re.card_id = c.id AND re.purpose = 'test' AND re.verdict_at IS NULL AND re.state = 'healthy'
                      AND re.workstation_id = ${A.workstationId})))`,
    // While a project's code is moving to a git host, no new shift is claimed: running cards finish their step, waiting
    // cards pause until the move is moved or failed (nobody re-creates anything).
    moveHold: `NOT EXISTS (SELECT 1 FROM repo_moves rm
        WHERE rm.project_id = c.project_id AND rm.status IN ('waiting_for_team','moving'))`,
    // Office work only (no files, no shell): such a workstation takes only cards with no repository, no worktree, no
    // environment and no required capability (the business prepare stage). Code work is never dispatched there.
    office: `(NOT EXISTS (SELECT 1 FROM workstations ow WHERE ow.id = ${A.workstationId} AND ow.mode = 'office')
      OR (c.repo_id IS NULL AND c.worktree_card_id IS NULL AND st.environment = 'none' AND c.required_capabilities = '{}'))`,
    // An office-only workstation holds no vault clone (no git, no files): its office cards work from the brief alone.
    vault: `(c.repo_id IS NOT NULL OR EXISTS (SELECT 1 FROM workstations ow WHERE ow.id = ${A.workstationId} AND ow.mode = 'office')
      OR NOT EXISTS (SELECT 1 FROM vaults v WHERE ${vaultOfCard}) OR EXISTS (
        SELECT 1 FROM vaults v JOIN workstation_vaults wv ON wv.vault_id = v.id AND wv.workstation_id = ${A.workstationId}
         WHERE ${vaultOfCard}))`,
    worktree: `(c.worktree_card_id IS NULL OR EXISTS (
        SELECT 1 FROM cards pc WHERE pc.id = c.worktree_card_id AND pc.home_workstation_id = ${A.workstationId}))`,
  };
}
export type EligibilityPart = keyof ReturnType<typeof eligibility>;

const E = eligibility(PARAM_AGENT);

/**
 * A reservation (card affinity, group builder) only holds a card for an agent that may take it: the card's risk tier is
 * one of the agent's tiers and, at a review stage, the agent did not build or already review it. Otherwise nobody could
 * claim it: a large card reserved for a junior (small only) waited until the reservation expired while every free
 * builder was turned away.
 */
export const reserveHolderCanTake = (a: string): string =>
  `(st.claim_role = 'builder' OR NOT (${a}.id = ANY (c.excluded_agent_ids)))
   AND ${preReviewGuardSql(`${a}.id`)}
   AND (c.risk_tier IS NULL OR c.risk_tier = ANY (ARRAY(SELECT jsonb_array_elements_text(
         COALESCE(${a}.permissions->'riskTiers', '["small","large"]'::jsonb)))))`;

/**
 * Card affinity in force on card `c` at `now`: valid, and its agent is active, unpaused and may take the card. The
 * affinity clause then decides alone who claims the card (it is more specific than a group reservation).
 */
export const affinityInForceSql = (now: string): string =>
  `(c.affinity_agent_id IS NOT NULL AND c.affinity_until IS NOT NULL AND c.affinity_until > ${now}
    AND EXISTS (SELECT 1 FROM agents aa WHERE aa.id = c.affinity_agent_id AND aa.status = 'active'
                 AND aa.paused_at IS NULL AND ${reserveHolderCanTake('aa')}))`;

/**
 * The card affinity lets `agent` claim card `c` at `now`: no affinity is in force, or `agent` holds it. While it is in
 * force it decides alone who claims the card, ahead of the group reservation (affinityInForceSql exempts the card from
 * the group clause), so the two clauses can never hold one card for two different agents.
 */
export const affinityAllowsSql = (agent: string, now: string): string =>
  `(NOT ${affinityInForceSql(now)} OR c.affinity_agent_id = ${agent})`;

/**
 * The group reservation that holds build card `c` (stage `st`) for its holder at `now`: a `FROM`/`WHERE` body naming the
 * reservation `g`, its holder `ga` and the holder's workstation `gws`. It holds while it is valid, the holder is active,
 * unpaused and may take the card, and the holder is either building a card of the same group (whatever its workstation's
 * state) or free (no open claim) with its workstation seen within `GROUP_HOLD_OFFLINE_GRACE_MS`. A holder busy outside
 * the group, or free on a workstation not seen for longer than the grace (or never), does not hold it. Shared by the
 * candidate query, the claim's hand-over guard, the cloud tick and the board's reservation notice, so they never disagree.
 */
export const groupHoldSql = (now: string): string => `card_groups g
  JOIN agents ga ON ga.id = g.builder_agent_id AND ga.status = 'active' AND ga.paused_at IS NULL
  LEFT JOIN workstations gws ON gws.id = ga.workstation_id
 WHERE g.project_id = c.project_id AND g.group_id = c.group_id AND g.until > ${now}
   AND ${reserveHolderCanTake('ga')}
   AND (EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id AND hc.claim_id IS NOT NULL
                 AND hc.id <> c.id AND hc.project_id = c.project_id AND hc.group_id = c.group_id)
        OR (NOT EXISTS (SELECT 1 FROM cards hc WHERE hc.claimed_by_agent_id = ga.id AND hc.claim_id IS NOT NULL
                         AND hc.id <> c.id)
            AND ${holdReleaseAtSql('gws')} >= ${now}))`;

/**
 * The one agent a reservation keeps card `c` (stage `st`) for at `now`, or NULL: the card affinity's agent while
 * affinityInForceSql holds, else (a grouped card at a build stage) the group's holder while groupHoldSql holds.
 * These are exactly the agents the candidate query's affinity and group clauses let through: with a holder only it may
 * claim, without one those two clauses refuse nobody. The board's workability reads it (queries/workability.ts).
 * Change it together with those two clauses.
 */
export const holdHolderSql = (now: string): string => `(CASE
  WHEN ${affinityInForceSql(now)} THEN c.affinity_agent_id
  WHEN c.group_id IS NOT NULL AND ${stageRoleSql('c', 'st')} = 'builder'
    THEN (SELECT ga.id FROM ${groupHoldSql(now)} LIMIT 1)
  END)`;

/**
 * The builder who most recently worked card `c` at a build stage (its card shifts; a shift the runner turned away does
 * not count), else its original builder (a bug card inherits it). Ordering only: it never makes anyone eligible.
 */
export const previousBuilderSql = (c: string): string => `COALESCE((
  SELECT s.agent_id FROM shifts s
    JOIN workflow_stages ps ON ps.workflow_version_id = ${c}.workflow_version_id AND ps.stage_id = s.stage
   WHERE s.card_id = ${c}.id AND s.kind = 'card' AND ps.claim_role = 'builder'
     AND s.outcome IS DISTINCT FROM 'rejected'
   ORDER BY s.started_at DESC, s.id DESC LIMIT 1), ${c}.original_builder_agent_id)`;

const CANDIDATES_SQL = (cardFilter: string) => `
SELECT c.id, c.stage, c.project_id, c.model_override,
       CASE WHEN st.claim_role = 'builder' THEN ${previousBuilderSql('c')} END AS prev_builder_id
FROM cards c
JOIN projects p          ON p.id = c.project_id AND p.status = 'active'
JOIN organizations po   ON po.id = c.org_id AND po.status IN ('trial','active')
JOIN workflow_stages st  ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
WHERE c.status = 'queued'
  AND c.claim_id IS NULL
  AND ${E.scope}
  AND ${E.role}
  AND ${E.senior}
  AND ${E.reviewGuard}
  AND ${E.builderGuard}
  AND ${E.preReviewGuard}
  AND ${E.tier}
  AND ${E.caps}
  AND ${E.home}
  AND ${E.repo}
  AND ${E.env}
  AND ${E.moveHold}
  AND ${E.office}
  AND ${E.vault}
  AND ${E.worktree}
  AND ${E.envReady}
  AND NOT EXISTS (SELECT 1 FROM suite_jobs sj WHERE sj.card_id = c.id AND sj.status IN ('waiting','running'))
  AND (p.max_concurrent_shifts IS NULL OR (SELECT count(*) FROM cards pc
        WHERE pc.project_id = c.project_id AND pc.claim_id IS NOT NULL) < p.max_concurrent_shifts)
  AND (c.retry_after IS NULL OR c.retry_after <= $9::timestamptz)
  -- Card affinity (a waiting question was converted, or review findings went back to the builder): while it is valid
  -- only that agent may claim the card. It ends at its expiry, when the card moves on, or when the agent is gone.
  -- holdHolderSql mirrors this clause and the group clause below for the board: change both together.
  AND ${affinityAllowsSql('$1', '$9::timestamptz')}
  -- Group reservation (lean team): the group's builder (the last one to claim one of its cards at a build stage) keeps its
  -- queued build cards, a hard clause, while the reservation is valid, the builder is active, unpaused and may take the
  -- card, and the builder is building a card of the same group, or is free with its workstation seen within the last
  -- 10 minutes (groupHoldSql). A builder busy outside the group, or free and offline longer, holds nothing: any builder the other clauses allow may claim the card, and that claim moves the reservation (claim.ts).
  -- A card affinity in force decides alone. Review, test and the other roles are not held back.
  -- The affinity holder is exempt only for the card it holds the affinity on; everyone else is still held back.
  -- holdHolderSql mirrors this clause and the affinity clause above for the board: change both together.
  AND (c.group_id IS NULL OR ${stageRoleSql('c', 'st')} IS DISTINCT FROM 'builder'
       OR ${affinityInForceSql('$9::timestamptz')}
       OR NOT EXISTS (SELECT 1 FROM ${groupHoldSql('$9::timestamptz')} AND g.builder_agent_id <> $1))
  -- A project over its monthly budget or paused by an Owner/Admin starts nothing new (running shifts finish):
  -- dispatcher/project-hold.ts. This one query also guards the claim (isCandidate), so a claim for a paused project is refused.
  AND NOT ${projectHeldSql('p', '$9')}
  -- A scope the platform team paused (project, workflow, stage, workstation) starts nothing new; the platform project never.
  AND NOT ${platformPausedSql('c', '$6')}
  AND NOT EXISTS (
        SELECT 1 FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id
         WHERE d.card_id = c.id
           -- Order is a hard rule (Lean Team v3): at every stage except planning and design a card waits for its dependencies
           -- to have LANDED (done, cancelled or finalized with a merge: dependencies.ts). The design stage waits only while
           -- it would have to cut a card branch (no worktree yet), as before; the exception below keeps it going read-only.
           -- dependencyHoldsStage (dependencies.ts) mirrors this rule for the board's verdict: change both together.
           -- An 'only the order' dependency holds only at Finalize (holdsAtStageSql): the card is built ahead.
           AND c.stage <> 'planning'
           AND ${holdsAtStageSql('d', 'c')}
           AND (c.stage NOT LIKE 'investigate%'
                OR (c.repo_id IS NOT NULL AND c.worktree_path IS NULL AND c.worktree_card_id IS NULL))
           AND NOT ${landedSql('dc')}
           -- Build ahead on 'needs the code' (stack.ts): a card is built on the branch of a dependency that passed review.
           AND NOT ${stackExemptSql('dc', 'c', '$6')}
           -- Except the architect's design stage (backlog #80): it may start without a card branch, in a read-only
           -- checkout of the working branch, on a runner that can do that. An investigation-only card has no later
           -- Build to carry its report, so it still waits.
           AND NOT (c.stage LIKE 'investigate%' AND st.claim_role = 'architect' AND c.investigation_only IS NOT TRUE
                    AND c.repo_id IS NOT NULL AND c.worktree_path IS NULL AND c.worktree_card_id IS NULL
                    AND EXISTS (SELECT 1 FROM workstation_capabilities wc
                                 WHERE wc.workstation_id = $6 AND '${READONLY_DESIGN_CAPABILITY}' = ANY (wc.capabilities))))
  -- A card whose dependency was cancelled waits at every stage until Ada or the owner decides how it goes on, and while
  -- its branch is rebuilt without that card's commit (dependency_decisions; dependencies.ts decisionHoldSql).
  AND NOT ${decisionHoldSql('c')}
  -- A card built on another card's branch (build ahead) never goes to Finalize, and works only while it is up to date
  -- with that card's reviewed head (dispatcher/stack.ts).
  AND ${stackDispatchSql('c')}
  -- A card verified before an 'only the order' dependency landed goes back for its re-check (order-gate.ts), never to the merge.
  AND NOT (c.stage = 'finalize' AND ${orderRecheckDueSql('c')})
  -- A design review (code v9) goes only to runners whose CLI can report it (an older one has no aom design-review).
  AND (c.stage <> '${DESIGN_REVIEW_STAGE}' OR EXISTS (SELECT 1 FROM workstation_capabilities wc
                                     WHERE wc.workstation_id = $6 AND '${DESIGN_REVIEW_CAPABILITY}' = ANY (wc.capabilities)))
  -- A project that posts as an app goes only to runners that understand post-as (an older one would commit as the owner).
  AND (p.post_as IS NULL OR EXISTS (SELECT 1 FROM workstation_capabilities wc
                                     WHERE wc.workstation_id = $6 AND '${POST_AS_CAPABILITY}' = ANY (wc.capabilities)))
  -- A design held until its dependencies land (assumption review pending) waits for all its 'needs the code' ones.
  AND NOT (COALESCE(c.design_review->>'state', '') = 'waiting' AND EXISTS (
        SELECT 1 FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id
         WHERE d.card_id = c.id AND ${actsAsSql('d', 'c')} = 'code' AND NOT ${landedSql('dc')}))
  ${cardFilter}
ORDER BY
  -- 0. cards this agent holds affinity to resume before any new work
  (c.affinity_agent_id = $1 AND c.affinity_until > $9::timestamptz) DESC,
  -- 0b. the next card of the group this agent builds (one sticky session moves from card to card in order)
  (c.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM card_groups g WHERE g.project_id = c.project_id
     AND g.group_id = c.group_id AND g.builder_agent_id = $1 AND g.until > $9::timestamptz)) DESC,
  -- 1. scheduled work first: schedules, interest scans and an on-demand "Research this" (they are scheduled cards)
  c.scheduled DESC,
  -- 2. the card this agent built last (it came back to a build stage), then other rework
  CASE
    WHEN st.claim_role = 'builder' AND ${previousBuilderSql('c')} = $1 THEN 0
    WHEN c.is_rework_or_bug THEN 1
    ELSE 2
  END,
  -- 2b. the assumption review goes to the architect who made the design, when that one is free
  COALESCE(c.design_review->>'agentId' = ($1::uuid)::text, false) DESC,
  -- 3. the agent's focus projects: a soft preference, ahead of the ranking
  (c.project_id = ANY ($10::uuid[])) DESC,
  -- 4. an interest's preferred agent sorts ahead (a soft preference: no claim window, any allowed agent takes the run)
  (c.preferred_agents IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_each_text(c.preferred_agents) pa
                                               WHERE pa.value = ($1::uuid)::text)) DESC,
  -- 5. the organization's ranking of its projects (1 = most important); interests are not ranked
  p.rank ASC NULLS LAST,
  c.priority ASC,
  c.queued_at ASC,
  c.created_at ASC
LIMIT 5`;

const params = (a: AgentView, now: Date) => [
  a.id,
  a.orgId,
  a.allowedProjectIds,
  a.roleKey,
  a.senior,
  a.workstationId,
  a.capabilities,
  a.riskTiers,
  now,
  a.focusProjectIds,
];

/** Claimable cards for `agent` in priority order (limit 5). A card in loop-breaker back-off is skipped until it expires. */
export async function candidateCards(
  db: Queryable,
  agent: AgentView,
  now: Date = new Date(),
  /**
   * Projects whose tickets must not be offered to this agent now (their Claude account is out and the project does not
   * fall back to main), and/or the only projects that may be (when the main account is out, only projects on their own
   * account can run). Keeps the 5-card window from filling with cards that cannot start.
   */
  accounts?: { excludeProjectIds?: string[]; onlyProjectIds?: string[] },
): Promise<
  Array<{
    id: string;
    stage: string;
    project_id: string;
    prev_builder_id: string | null;
    model_override?: { model: string; runtime?: string } | null;
  }>
> {
  const extra: unknown[] = [];
  let filter = '';
  if (accounts?.excludeProjectIds?.length) {
    extra.push(accounts.excludeProjectIds);
    filter += ` AND NOT (c.project_id = ANY ($${10 + extra.length}::uuid[]))`;
  }
  if (accounts?.onlyProjectIds) {
    extra.push(accounts.onlyProjectIds);
    filter += ` AND c.project_id = ANY ($${10 + extra.length}::uuid[])`;
  }
  return rows(db, CANDIDATES_SQL(filter), [...params(agent, now), ...extra]);
}

/** Is this specific card currently claimable by this agent? (used inside the claim transaction) */
export async function isCandidate(
  db: Queryable,
  agent: AgentView,
  cardId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const r = await one(db, CANDIDATES_SQL('AND c.id = $11'), [...params(agent, now), cardId]);
  return !!r;
}
