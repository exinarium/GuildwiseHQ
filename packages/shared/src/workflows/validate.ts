import { fieldCatalogue } from '../cards/fields.ts';
import { isBusinessRoleKey } from '../roles/business.ts';
import { type RoleDefinition, roleClaimsStage } from '../roles/schema.ts';

import { type Stage, WorkflowDefinitionSchema } from './schema.ts';

export type IssueCode =
  // rule 1
  | 'invalid_schema'
  | 'duplicate_stage_id'
  | 'duplicate_outcome_id'
  | 'missing_initial_stage'
  | 'business_role_worktree'
  // rule 2
  | 'no_terminal_stage'
  | 'terminal_has_outcomes'
  | 'no_outcomes'
  | 'no_success_outcome'
  | 'outcome_guard_gap'
  // rule 3
  | 'agent_stage_without_role'
  | 'unknown_role'
  | 'role_cannot_claim_stage'
  | 'role_not_senior'
  // rule 4
  | 'unknown_outcome_target'
  // rule 5
  | 'unreachable_stage'
  // rule 6
  | 'no_path_to_terminal'
  | 'failure_no_path_to_terminal'
  // rule 7
  | 'unknown_required_field'
  // rule 8
  | 'invalid_effect'
  // rule 9
  | 'when_field_not_boolean'
  // rule 10 (sub-workflow stages; target-dependent checks live in subworkflow.ts)
  | 'subworkflow_missing_config'
  | 'subworkflow_config_misplaced'
  | 'subworkflow_has_role'
  | 'subworkflow_no_failed_route'
  | 'subworkflow_duplicate_mapping'
  | 'subworkflow_unknown_field'
  | 'subworkflow_field_out_in_continue'
  | 'subworkflow_unknown_target'
  | 'subworkflow_target_not_approved'
  | 'subworkflow_target_not_enabled'
  | 'subworkflow_cross_org'
  | 'subworkflow_cycle'
  | 'subworkflow_too_deep'
  | 'subworkflow_unknown_card_type'
  | 'subworkflow_field_type'
  | 'subworkflow_required_unmapped'
  // rule 11 (human stages)
  | 'human_missing_config'
  | 'human_config_misplaced'
  | 'human_has_role'
  | 'fallback_role_misplaced'
  | 'unknown_fallback_role'
  // rule 12 (what a person's step offers)
  | 'approval_missing_approver'
  | 'approver_misplaced'
  | 'human_outcomes'
  | 'approval_send_back_target'
  // rule 13 (environment stages)
  | 'environment_misplaced'
  | 'environment_role_no_shell'
  // rule 14 (server stages and lean team flags)
  | 'server_missing_config'
  | 'server_config_misplaced'
  | 'server_has_role'
  | 'env_strict_misplaced'
  | 'evidence_misplaced'
  // rule 15 (the 'Review on GitHub' server stage)
  | 'pr_review_not_after_finalize'
  | 'pr_review_outcomes'
  // custom workflows only
  | 'not_custom'
  | 'invalid_key'
  | 'builtin_key'
  | 'invalid_field_set'
  | 'invalid_card_type'
  | 'unknown_department'
  | 'manual_stage_not_initial'
  | 'role_not_claimable'
  | 'unsupported_custom_event'
  // project variants only
  | 'variant_base_not_allowed'
  | 'variant_base_mismatch'
  | 'variant_invalid_insertion'
  | 'variant_definition_mismatch'
  // warnings
  | 'missing_done_criteria'
  | 'too_many_stages';

export interface ValidationIssue {
  severity: 'error' | 'warning';
  /** Rule number from docs/ARCHITECTURE.md section 6.6 (0 for warnings). */
  rule: number;
  code: IssueCode;
  message: string;
  stageId?: string;
  outcomeId?: string;
}

/** Above this a workflow is hard to read on the board (the built-in `code` v9 has 17 stages). */
const MAX_STAGES_WARNING = 17;

/**
 * Validates a workflow definition (draft save and again before approval). Returns errors and warnings;
 * an empty array means the definition is valid and clean. `roleCatalogue` should contain the active roles
 * (built-in + org) that may be named by `claimRole`.
 */
export function validateWorkflow(
  input: unknown,
  roleCatalogue: readonly RoleDefinition[],
): ValidationIssue[] {
  const parsed = WorkflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => ({
      severity: 'error' as const,
      rule: 1,
      code: 'invalid_schema' as const,
      message: `${i.path.join('.') || '(root)'}: ${i.message}`,
    }));
  }
  const def = parsed.data;
  const issues: ValidationIssue[] = [];
  const err = (rule: number, code: IssueCode, message: string, stageId?: string, outcomeId?: string) =>
    issues.push({ severity: 'error', rule, code, message, stageId, outcomeId });
  const warn = (code: IssueCode, message: string, stageId?: string) =>
    issues.push({ severity: 'warning', rule: 0, code, message, stageId });

  const byId = new Map<string, Stage>();

  // Rule 1: unique stage ids, unique outcome ids per stage, initialStage exists.
  for (const s of def.stages) {
    if (byId.has(s.id)) err(1, 'duplicate_stage_id', `stage id '${s.id}' is used more than once`, s.id);
    else byId.set(s.id, s);
    const seen = new Set<string>();
    for (const o of s.outcomes) {
      if (seen.has(o.id))
        err(1, 'duplicate_outcome_id', `outcome id '${o.id}' repeats in stage '${s.id}'`, s.id, o.id);
      seen.add(o.id);
    }
  }
  if (!byId.has(def.initialStage)) {
    err(1, 'missing_initial_stage', `initialStage '${def.initialStage}' is not a stage`);
  }

  // Rule 2: terminal stages and outcomes.
  if (!def.stages.some((s) => s.kind === 'terminal'))
    err(2, 'no_terminal_stage', 'the workflow has no terminal stage');
  for (const s of def.stages) {
    if (s.kind === 'terminal') {
      if (s.outcomes.length > 0)
        err(2, 'terminal_has_outcomes', `terminal stage '${s.id}' must have no outcomes`, s.id);
      continue;
    }
    if (s.outcomes.length === 0) err(2, 'no_outcomes', `stage '${s.id}' has no outcomes`, s.id);
    else if (!s.outcomes.some((o) => o.kind === 'success')) {
      err(2, 'no_success_outcome', `stage '${s.id}' has no success outcome`, s.id);
    } else {
      const gap = guardGap(s);
      if (gap) err(2, 'outcome_guard_gap', `stage '${s.id}' has no success outcome when ${gap}`, s.id);
    }
  }

  // Rule 3: agent stages need a claimable role (with a senior level when seniorOnly).
  for (const s of def.stages) {
    if (s.kind !== 'agent') continue;
    if (!s.claimRole) {
      err(3, 'agent_stage_without_role', `agent stage '${s.id}' needs a claimRole`, s.id);
      continue;
    }
    const role = roleCatalogue.find((r) => r.key === s.claimRole);
    if (!role) {
      err(3, 'unknown_role', `stage '${s.id}' names unknown role '${s.claimRole}'`, s.id);
      continue;
    }
    // A project variant's inherited stages accept the roles that claim the base workflow's stage.
    if (
      !roleClaimsStage(role, def.key, s.id) &&
      !(def.extends && roleClaimsStage(role, def.extends.key, s.id))
    ) {
      err(3, 'role_cannot_claim_stage', `role '${role.key}' cannot claim stage '${def.key}.${s.id}'`, s.id);
    }
    if (isBusinessRoleKey(role.key) && s.worktree !== 'none') {
      err(
        3,
        'business_role_worktree',
        `stage '${s.id}': ${role.name} works without a repository; set the step to use no worktree`,
        s.id,
      );
    }
    if (s.seniorOnly && !role.seniorityLevels.includes('senior')) {
      err(
        3,
        'role_not_senior',
        `stage '${s.id}' is senior-only but role '${role.key}' has no senior level`,
        s.id,
      );
    }
  }

  // Rule 4: outcome targets exist.
  for (const s of def.stages) {
    for (const o of s.outcomes) {
      if (!byId.has(o.to))
        err(
          4,
          'unknown_outcome_target',
          `outcome '${s.id}.${o.id}' targets unknown stage '${o.to}'`,
          s.id,
          o.id,
        );
    }
  }

  // Graph edges: outcome targets plus `when`-skip edges (a skipped target continues via its first success outcome).
  const edges = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    const set = edges.get(from) ?? new Set<string>();
    set.add(to);
    edges.set(from, set);
  };
  for (const s of def.stages) {
    for (const o of s.outcomes) {
      if (!byId.has(o.to)) continue;
      addEdge(s.id, o.to);
      let t = byId.get(o.to);
      const hops = new Set<string>();
      while (t?.when && !hops.has(t.id)) {
        hops.add(t.id);
        const successes = t.outcomes.filter((x) => x.kind === 'success');
        // Guarded success outcomes: any of them may be the one followed, so all become edges.
        const followed = successes.some((x) => x.when) ? successes : successes.slice(0, 1);
        const next = followed[0];
        if (!next || !byId.has(next.to)) break;
        for (const f of followed) if (byId.has(f.to)) addEdge(s.id, f.to);
        t = byId.get(next.to);
      }
    }
  }
  const reach = (starts: string[]): Set<string> => {
    const seen = new Set<string>(starts);
    const queue = [...starts];
    while (queue.length) {
      const cur = queue.shift() as string;
      for (const n of edges.get(cur) ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          queue.push(n);
        }
      }
    }
    return seen;
  };

  // Rule 5: every stage reachable from initialStage.
  if (byId.has(def.initialStage)) {
    const reachable = reach([def.initialStage]);
    for (const s of def.stages) {
      if (!reachable.has(s.id))
        err(5, 'unreachable_stage', `stage '${s.id}' is not reachable from '${def.initialStage}'`, s.id);
    }
  }

  // Rule 6: every stage reaches a terminal; so does every failure outcome's target.
  const terminals = new Set(def.stages.filter((s) => s.kind === 'terminal').map((s) => s.id));
  if (terminals.size > 0) {
    const reachesTerminal = (id: string) => {
      const r = reach([id]);
      for (const t of terminals) if (r.has(t)) return true;
      return false;
    };
    for (const s of def.stages) {
      if (!reachesTerminal(s.id))
        err(6, 'no_path_to_terminal', `stage '${s.id}' cannot reach a terminal stage`, s.id);
      for (const o of s.outcomes) {
        if (o.kind === 'failure' && byId.has(o.to) && !reachesTerminal(o.to)) {
          err(
            6,
            'failure_no_path_to_terminal',
            `failure outcome '${s.id}.${o.id}' leads to a stage that cannot reach a terminal`,
            s.id,
            o.id,
          );
        }
      }
    }
  }

  // Rule 7: requiredFields reference known field keys.
  const catalogue = fieldCatalogue(def.fieldSet, def.customFields);
  for (const s of def.stages) {
    for (const f of s.requiredFields) {
      if (!catalogue[f])
        err(7, 'unknown_required_field', `stage '${s.id}' requires unknown field '${f}'`, s.id);
    }
  }

  // Rule 8: effect constraints.
  for (const s of def.stages) {
    for (const o of s.outcomes) {
      if (o.effect === 'spawn_bug_child' && o.to !== s.id) {
        err(8, 'invalid_effect', `'${s.id}.${o.id}': spawn_bug_child must target the same stage`, s.id, o.id);
      }
      // The card ends at the terminal stage, directly or through guarded steps that may be skipped (manual QA).
      if (o.effect === 'finalize' && !terminals.has(o.to) && !byId.get(o.to)?.when) {
        err(8, 'invalid_effect', `'${s.id}.${o.id}': finalize must target a terminal stage`, s.id, o.id);
      }
      if (o.effect === 'resume_parent' && !def.cardTypes.includes('bug')) {
        err(8, 'invalid_effect', `'${s.id}.${o.id}': resume_parent requires 'bug' in cardTypes`, s.id, o.id);
      }
    }
  }

  // Rule 9: when.field must be a boolean field.
  for (const s of def.stages) {
    if (!s.when) continue;
    const meta = catalogue[s.when.field];
    if (meta?.kind !== 'boolean') {
      err(
        9,
        'when_field_not_boolean',
        `stage '${s.id}': when.field '${s.when.field}' is not a boolean field`,
        s.id,
      );
    }
  }

  // Rule 9 (cont.): outcome guards (Outcome.when) follow the same rule.
  for (const s of def.stages) {
    for (const o of s.outcomes) {
      if (!o.when) continue;
      const meta = catalogue[o.when.field];
      if (meta?.kind !== 'boolean' || typeof o.when.equals !== 'boolean') {
        err(
          9,
          'when_field_not_boolean',
          `outcome '${s.id}.${o.id}': when.field '${o.when.field}' is not a boolean field compared with true or false`,
          s.id,
          o.id,
        );
      }
    }
  }

  // Rule 10: sub-workflow stages (target-independent part; see validateSubworkflowTargets for the rest).
  for (const s of def.stages) {
    const cfg = s.subworkflow;
    if (s.kind !== 'subworkflow') {
      if (cfg)
        err(
          10,
          'subworkflow_config_misplaced',
          `stage '${s.id}' is not a sub-workflow stage but has a subworkflow block`,
          s.id,
        );
      continue;
    }
    if (!cfg) {
      err(10, 'subworkflow_missing_config', `sub-workflow stage '${s.id}' needs a subworkflow block`, s.id);
      continue;
    }
    if (s.claimRole)
      err(
        10,
        'subworkflow_has_role',
        `sub-workflow stage '${s.id}' is run by the server: it takes no claimRole`,
        s.id,
      );
    const seenTo = new Set<string>();
    for (const m of cfg.fieldsIn) {
      if (seenTo.has(m.to))
        err(
          10,
          'subworkflow_duplicate_mapping',
          `stage '${s.id}' fills child field '${m.to}' more than once`,
          s.id,
        );
      seenTo.add(m.to);
      if ('field' in m.from && !catalogue[m.from.field])
        err(
          10,
          'subworkflow_unknown_field',
          `stage '${s.id}' reads unknown field '${m.from.field}' of this card`,
          s.id,
        );
    }
    if (cfg.mode === 'continue' && cfg.fieldsOut.length > 0)
      err(
        10,
        'subworkflow_field_out_in_continue',
        `stage '${s.id}' continues at once: it cannot copy fields back from the child`,
        s.id,
      );
    for (const m of cfg.fieldsOut) {
      if (!catalogue[m.to])
        err(
          10,
          'subworkflow_unknown_field',
          `stage '${s.id}' writes unknown field '${m.to}' of this card`,
          s.id,
        );
    }
    if (
      cfg.mode === 'wait' &&
      cfg.onFailure === 'fail' &&
      s.outcomes.length > 0 &&
      !s.outcomes.some((o) => o.kind === 'failure')
    )
      err(
        10,
        'subworkflow_no_failed_route',
        `sub-workflow stage '${s.id}' needs a failure route for a cancelled child`,
        s.id,
      );
  }

  // Rule 11: human stages (a person completes them; built-in workflows only) and fallback roles of agent stages.
  for (const s of def.stages) {
    if (s.kind !== 'human') {
      if (s.human)
        err(11, 'human_config_misplaced', `stage '${s.id}' is not a human stage but has a human block`, s.id);
    } else if (!s.human) {
      err(11, 'human_missing_config', `human stage '${s.id}' needs a human block`, s.id);
    } else if (s.claimRole) {
      err(
        11,
        'human_has_role',
        `human stage '${s.id}' is completed by a person: it takes no claimRole`,
        s.id,
      );
    }
    if (s.fallbackRole !== undefined) {
      if (s.kind !== 'agent') {
        err(11, 'fallback_role_misplaced', `stage '${s.id}': only agent stages have a fallbackRole`, s.id);
      } else if (!roleCatalogue.some((r) => r.key === s.fallbackRole)) {
        err(
          11,
          'unknown_fallback_role',
          `stage '${s.id}' names unknown fallback role '${s.fallbackRole}'`,
          s.id,
        );
      }
    }
  }

  // Rule 12: a person's step offers fixed outcomes. Approval: `approve` (success) and `send_back` (failure, rework) with an
  // approver; QA: `pass` and `send_back`, `skip` optional. A send back goes to a step that leads here.
  const leadsTo = (from: string, target: string): boolean => {
    const seen = new Set<string>();
    const walk = (id: string): boolean => {
      if (id === target) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return (byId.get(id)?.outcomes ?? []).some((o) => walk(o.to));
    };
    return walk(from);
  };
  for (const s of def.stages) {
    if (s.kind !== 'human' || !s.human) continue;
    const h = s.human;
    const approval = h.purpose === 'approval';
    if (approval && !h.approver)
      err(12, 'approval_missing_approver', `approval step '${s.id}' needs an approver`, s.id);
    if (!approval && h.approver)
      err(12, 'approver_misplaced', `step '${s.id}' is not an approval step: it takes no approver`, s.id);
    const allowed = approval ? ['approve', 'send_back'] : ['pass', 'skip', 'send_back'];
    const forward = approval ? 'approve' : 'pass';
    for (const o of s.outcomes)
      if (!allowed.includes(o.id))
        err(
          12,
          'human_outcomes',
          `'${s.id}.${o.id}': this step offers ${allowed.map((a) => `'${a}'`).join(', ')} only`,
          s.id,
          o.id,
        );
    const fwd = s.outcomes.find((o) => o.id === forward);
    const back = s.outcomes.find((o) => o.id === 'send_back');
    if (!fwd || fwd.kind !== 'success')
      err(12, 'human_outcomes', `step '${s.id}' needs a success outcome '${forward}'`, s.id);
    if (!back || back.kind !== 'failure' || !back.rework)
      err(
        12,
        'human_outcomes',
        `step '${s.id}' needs a failure outcome 'send_back' that counts as rework`,
        s.id,
      );
    if (back) {
      const target = byId.get(back.to);
      if (
        !target ||
        back.to === s.id ||
        (target.kind !== 'agent' && target.kind !== 'manual') ||
        !leadsTo(back.to, s.id)
      )
        err(
          12,
          'approval_send_back_target',
          `'${s.id}.send_back' must go to an earlier agent step that leads to '${s.id}'`,
          s.id,
          back.id,
        );
    }
  }

  // Rule 13: a stage that runs against the project's environment is an agent stage worked by a role with a shell
  // (it starts commands that talk to the running app). The role is checked when it is known.
  for (const s of def.stages) {
    if (s.environment !== 'project') continue;
    // A server stage (the test deploy) starts the environment; the agent stage after it uses it.
    if (s.kind === 'server') continue;
    if (s.kind !== 'agent') {
      err(13, 'environment_misplaced', `stage '${s.id}': only agent stages can need an environment`, s.id);
      continue;
    }
    const role = roleCatalogue.find((r) => r.key === s.claimRole);
    if (role && !role.permissions.allowedTools.includes('shell'))
      err(
        13,
        'environment_role_no_shell',
        `stage '${s.id}' needs a running environment but role '${role.key}' has no shell to test it with`,
        s.id,
      );
  }

  // Rule 14: a server stage is run by the server (no role, a `server` block); the lean team flags sit on the right stages.
  for (const s of def.stages) {
    if (s.kind !== 'server') {
      if (s.server)
        err(
          14,
          'server_config_misplaced',
          `stage '${s.id}' is not a server stage but has a server block`,
          s.id,
        );
    } else if (!s.server) {
      err(14, 'server_missing_config', `server stage '${s.id}' needs a server block`, s.id);
    } else if (s.claimRole) {
      err(14, 'server_has_role', `server stage '${s.id}' is run by the server: it takes no claimRole`, s.id);
    }
    if (s.envStrict && s.environment !== 'project')
      err(14, 'env_strict_misplaced', `stage '${s.id}': envStrict needs environment 'project'`, s.id);
    if (s.requireBuildEvidence && s.kind !== 'agent')
      err(14, 'evidence_misplaced', `stage '${s.id}': only agent stages can require build evidence`, s.id);
  }

  // Rule 15: a 'Review on GitHub' server stage reviews the finished change, so it follows Finalize: it is entered only
  // from Finalize's `finalized` outcome, and it offers the outcomes `posted` and `not_posted`.
  for (const s of def.stages) {
    if (s.kind !== 'server' || s.server?.action !== 'pr_review') continue;
    const entries = def.stages.flatMap((from) =>
      from.outcomes.filter((o) => o.to === s.id && from.id !== s.id).map((o) => ({ from: from.id, o: o.id })),
    );
    if (entries.some((e) => e.from !== 'finalize' || e.o !== 'finalized'))
      err(
        15,
        'pr_review_not_after_finalize',
        `stage '${s.id}': Review on GitHub must follow Finalize (entered only from its 'finalized' outcome)`,
        s.id,
      );
    const ids = new Set(s.outcomes.map((o) => o.id));
    if (!ids.has('posted') || !ids.has('not_posted'))
      err(
        15,
        'pr_review_outcomes',
        `stage '${s.id}': Review on GitHub needs the outcomes 'posted' and 'not_posted'`,
        s.id,
      );
  }

  // Warnings.
  for (const s of def.stages) {
    if (s.kind !== 'terminal' && s.doneCriteria.trim() === '') {
      warn('missing_done_criteria', `stage '${s.id}' has no doneCriteria`, s.id);
    }
  }
  if (def.stages.length > MAX_STAGES_WARNING) {
    warn('too_many_stages', `the workflow has ${def.stages.length} stages (more than ${MAX_STAGES_WARNING})`);
  }

  return issues;
}

/**
 * Rule 2 with outcome guards: for every combination of values of the boolean guard fields used by the stage's success
 * outcomes, at least one success outcome must be allowed. Returns a description of the first uncovered combination,
 * or null. A stage without guarded success outcomes is covered as soon as it has a success outcome.
 */
function guardGap(stage: Stage): string | null {
  const successes = stage.outcomes.filter((o) => o.kind === 'success');
  const fields = [...new Set(successes.flatMap((o) => (o.when ? [o.when.field] : [])))];
  if (fields.length === 0 || fields.length > 8) return null;
  for (let mask = 0; mask < 1 << fields.length; mask++) {
    const values = new Map(fields.map((f, i) => [f, Boolean(mask & (1 << i))]));
    const covered = successes.some((o) => !o.when || values.get(o.when.field) === o.when.equals);
    if (!covered) return fields.map((f) => `${f}=${values.get(f)}`).join(', ');
  }
  return null;
}

export const hasErrors = (issues: readonly ValidationIssue[]): boolean =>
  issues.some((i) => i.severity === 'error');
