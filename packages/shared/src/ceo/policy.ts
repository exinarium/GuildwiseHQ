import { z } from 'zod';
import { InvolvementSchema } from './involvement-schema.ts';

/**
 * The CEO agent's authority (docs/design/ceo-agent-v2.md section 3): every management action belongs to a class, the
 * owner's policy gives each class a mode, and the SERVER (never the prompt) decides. `evaluatePolicy` is a pure
 * function: the gateway supplies the facts it looked up (evidence found, limit counters) and gets a verdict.
 */

export const CEO_ROLE_KEY = 'ceo';
export const CEO_DEPARTMENT = 'management';
/** The desk item that shows an owner one decision the CEO took on its own, to acknowledge or correct. */
export const CEO_DECISION_SUBKIND = 'ceo_decision';

export const CeoMode = z.enum(['decide', 'recommend', 'never']);
export type CeoMode = z.infer<typeof CeoMode>;

export const ACTION_CLASSES = [
  'desk.answer_question',
  'desk.triage',
  'desk.resolve_notice',
  'card.release',
  'card.release_backoff',
  'card.reassign',
  'card.move',
  'card.raise_model',
  'card.send_to_tester',
  'card.reprioritise',
  'card.cancel',
  'card.approve_step',
  'card.create_via_ba',
  'card.specify',
  'card.order',
  'ci.fix_card',
  'delivery.pin_bump',
  'backlog.manage',
  'pr.request_size_exception',
  'shift.stop',
  'agent.pause',
  'agent.resume',
  'agent.change_model',
  'agent.change_seniority',
  'agent.allow_list',
  'agent.move_workstation',
  'agent.hire',
  'agent.bench',
  'agent.retire',
  'agent.scale',
  'hr.apply_recommendation',
  'devops.request',
  'devops.ada_repair',
  'devops.approve',
  'delivery.approve_recipe',
  'deploy.release_test',
  'definition.approve',
  'card.finish_with_gap',
  'deploy.run',
  'order.invoke',
  'standing_order.propose',
  'standing_order.activate',
  'standing_order.retire',
  'message.agent',
  'consult.agent',
  'notify.owner',
  'memory.write',
  'document.file',
  'document.approve',
] as const;
export const ActionClass = z.enum(ACTION_CLASSES);
export type ActionClass = z.infer<typeof ActionClass>;

/** Staffing and model changes (formerly forced to `recommend` during the removed training period). */
export const STAFFING_CLASSES: readonly ActionClass[] = [
  'agent.hire',
  'agent.bench',
  'agent.retire',
  'agent.scale',
  'agent.change_model',
  'agent.change_seniority',
  'agent.allow_list',
  'agent.move_workstation',
];
export const isStaffingClass = (c: string): boolean => (STAFFING_CLASSES as readonly string[]).includes(c);

export const CLASS_LABEL: Record<ActionClass, string> = {
  'desk.answer_question': 'Answer agent questions',
  'desk.triage': 'Triage alerts',
  'desk.resolve_notice': 'Acknowledge cleared notices',
  'card.release': 'Release or re-queue a card',
  'card.release_backoff': 'End a card back-off',
  'card.reassign': 'Reassign a card',
  'card.move': 'Move a card to another stage',
  'card.raise_model': 'Raise the model or effort for one card',
  'card.send_to_tester': 'Send a card with a failed test back to the tester (E2E spec work)',
  'card.reprioritise': 'Change card priority',
  'card.cancel': 'Cancel a card',
  'card.approve_step': 'Approve or send back a card at an approval step',
  'card.create_via_ba': 'Ask the BA to draft cards',
  'card.specify': 'Specify a draft card (the BA completes what is missing)',
  'card.order': 'Set, change or remove the order between cards',
  'ci.fix_card': 'File a fix card for red CI on the working branch',
  'delivery.pin_bump': 'Move a submodule pin to the latest merge',
  'backlog.manage': 'Keep the project backlog: add, edit, flag, drop',
  'pr.request_size_exception': 'Ask the owner for a PR size exception',
  'shift.stop': 'Stop a shift or its running command',
  'agent.pause': 'Pause an agent',
  'agent.resume': 'Resume an agent',
  'agent.change_model': 'Change an agent model',
  'agent.change_seniority': 'Promote or demote an agent',
  'agent.allow_list': 'Change where an agent works',
  'agent.move_workstation': 'Move an agent to another workstation',
  'agent.hire': 'Hire an agent',
  'agent.bench': 'Bench an agent',
  'agent.retire': 'Retire (fire) an agent',
  'agent.scale': 'Scale a role up or down',
  'hr.apply_recommendation': 'Apply an HR recommendation',
  'devops.request': 'Ask DevOps (non-destructive)',
  'devops.ada_repair': 'Run a repair when DevOps is stuck, offline or the problem',
  'devops.approve': 'Approve DevOps actions',
  'delivery.approve_recipe': 'Approve or reject a delivery recipe change',
  'deploy.release_test': 'Release a waiting deploy to a test environment',
  'definition.approve': 'Approve or reject a new role',
  'card.finish_with_gap':
    'Finish a card without a requirement (a real device or a check that runs elsewhere)',
  'deploy.run': 'Run a deploy through a delivery recipe',
  'order.invoke': 'Start a full-power turn for an owner-authorized standing order',
  'standing_order.propose': 'Propose a standing order',
  'standing_order.activate': 'Activate a standing order',
  'standing_order.retire': 'Retire a ledger entry',
  'message.agent': 'Message an agent',
  'consult.agent': 'Ask an agent for advice (read-only consultation, no card)',
  'notify.owner': 'Notify the owner',
  'memory.write': 'Remember an owner rule',
  'document.file': "File a document in a project's knowledge (vault)",
  'document.approve': 'Approve documents the team files',
};

/** Owner-reserved: always `recommend` unless delegated per key. A delegation names the risk and is confirmed. */
export const OWNER_RESERVED_KEYS = [
  'completion_action',
  'manual_qa',
  'finalize_merge',
  'outbound',
  'production_deploy',
  'devops_destructive',
  'budget_paused',
  'definition_approval',
  'taste_rules',
  'vault_conflict',
  'repo_create',
  'mass_cancel',
  'working_branch',
  'release_publish',
] as const;
export const OwnerReservedKey = z.enum(OWNER_RESERVED_KEYS);
export type OwnerReservedKey = z.infer<typeof OwnerReservedKey>;

export const OWNER_RESERVED_LABEL: Record<OwnerReservedKey, string> = {
  completion_action: 'Setting or changing a card completion action',
  manual_qa: 'Passing, skipping or sending back manual QA',
  finalize_merge: 'Finalize, large merge and pull request approvals',
  outbound: 'Posting to outside systems (tickets, comments)',
  production_deploy: 'Production deploys',
  devops_destructive: 'DevOps actions that destroy or change production',
  budget_paused: 'Raising or overriding a budget',
  definition_approval: 'Approving new roles and workflows',
  taste_rules: 'Taste rules',
  vault_conflict: 'Resolving knowledge vault conflicts',
  repo_create: 'Creating repositories',
  mass_cancel: 'Cancelling more than 3 cards at once',
  working_branch: 'Choosing which branch a repository works on (answering working-branch questions)',
  release_publish: 'Approving a release (version, changelog, tag and release page)',
};

/** Never delegable, whatever the policy says. The CEO has no action for them; a request for one is refused. */
export const HARD_NEVER = [
  'ceo.policy',
  'ceo.settings',
  'org.members',
  'org.security',
  'billing',
  'secrets',
  'agent.widen_permissions',
  'mcp.grant',
  'project.delete',
  'devops.fire',
  'budget.raise',
  'budget.override',
] as const;
export const isHardNever = (c: string): boolean => (HARD_NEVER as readonly string[]).includes(c);

/** The Authority tab's limit fields: one source for the schema range, the UI label and the refusal text. */
export const CEO_LIMIT_FIELDS = {
  maxHiresPerDay: { label: 'Hires per day', min: 0, max: 20, default: 2 },
  maxAgentsPerRolePerProject: { label: 'Agents per role per project', min: 1, max: 20, default: 3 },
  maxCeoHiredActive: { label: 'Active agents the CEO may have hired', min: 0, max: 50, default: 6 },
  maxActionsPerHour: { label: 'Actions per hour', min: 1, max: 500, default: 30 },
  maxMessagesPerAgentPerDay: { label: 'Messages per agent per day', min: 0, max: 50, default: 5 },
  maxActionsPerSubjectPerDay: {
    label: 'Actions per subject per day',
    min: 1,
    max: 200,
    default: 3,
    hint: 'A subject is one card, agent, project, desk item, backlog item, role, workstation, standing order, HR recommendation, shift or pull request. Actions you ask for in your own chat message do not count.',
  },
  maxWakesPerHour: { label: 'Wakes per hour', min: 1, max: 60, default: 12 },
  maxReroutesPerTask: {
    label: 'Re-routes per request',
    min: 0,
    max: 5,
    default: 2,
    hint: 'How many other ways Ada tries after the first one fails, before she reports to you.',
  },
  budgetHeadroom: {
    label: 'Budget headroom for hires (0.1 to 1)',
    min: 0.1,
    max: 1,
    step: 0.05,
    default: 0.9,
  },
} as const;
export type CeoLimitKey = keyof typeof CEO_LIMIT_FIELDS;

export const ceoLimitRange = (k: CeoLimitKey): string =>
  `${CEO_LIMIT_FIELDS[k].min} to ${CEO_LIMIT_FIELDS[k].max}`;
const rangeError = (k: CeoLimitKey): string => `${CEO_LIMIT_FIELDS[k].label} must be ${ceoLimitRange(k)}`;

const intLimit = (k: CeoLimitKey) => {
  const f = CEO_LIMIT_FIELDS[k];
  const error = rangeError(k);
  return z.number({ error }).int({ error }).min(f.min, { error }).max(f.max, { error }).default(f.default);
};

/** The subject kinds the per-subject daily limit counts (the field hint names each of them). */
export const CEO_COUNTED_SUBJECT_KINDS = [
  'card',
  'agent',
  'project',
  'desk',
  'backlog_item',
  'role',
  'workstation',
  'order',
  'hr',
  'shift',
  'pull_request',
] as const;

export const CeoLimitsSchema = z.object({
  maxHiresPerDay: intLimit('maxHiresPerDay'),
  maxAgentsPerRolePerProject: intLimit('maxAgentsPerRolePerProject'),
  maxCeoHiredActive: intLimit('maxCeoHiredActive'),
  maxActionsPerHour: intLimit('maxActionsPerHour'),
  maxMessagesPerAgentPerDay: intLimit('maxMessagesPerAgentPerDay'),
  maxActionsPerSubjectPerDay: intLimit('maxActionsPerSubjectPerDay'),
  maxWakesPerHour: intLimit('maxWakesPerHour'),
  maxReroutesPerTask: intLimit('maxReroutesPerTask'),
  /** A hire or model-up is allowed only while the forecast month spend stays under this share of the budget. */
  budgetHeadroom: z
    .number({ error: rangeError('budgetHeadroom') })
    .min(0.1, { error: rangeError('budgetHeadroom') })
    .max(1, { error: rangeError('budgetHeadroom') })
    .default(0.9),
});
export type CeoLimits = z.infer<typeof CeoLimitsSchema>;
export const DEFAULT_CEO_LIMITS: CeoLimits = CeoLimitsSchema.parse({});

/** The text a limit refusal carries: the setting by its UI label, its value, the use, and where to change it. */
export function ceoLimitText(k: CeoLimitKey, value: number, used?: { n: number; window: string }): string {
  return `"${CEO_LIMIT_FIELDS[k].label}" is ${value}${used ? ` (${used.n} used ${used.window})` : ''}; the owner can change it in CEO settings > Authority`;
}

export const CeoPolicySchema = z.object({
  version: z.number().int().min(0).default(1),
  // Stored policies may still carry the retired `delayMinutes` (cooling-off); zod strips the unknown key on parse.
  classes: z.record(z.string(), z.object({ mode: CeoMode })),
  /** Desk item key (`kind:subkind`, `kind:*`) -> mode. */
  desk: z.record(z.string(), CeoMode),
  delegated: z.array(OwnerReservedKey).default([]),
  minConfidence: z.number().min(0).max(1).default(0.75),
  limits: CeoLimitsSchema.default(DEFAULT_CEO_LIMITS),
  /** How involved the owner wants to be (GW2-07). Absent (an existing organization) reads as Hands-on. */
  involvement: InvolvementSchema.optional(),
});
export type CeoPolicy = z.infer<typeof CeoPolicySchema>;

const decide = { mode: 'decide' as const };
const recommend = { mode: 'recommend' as const };

/** The policy once the training period is over (v2 section 3.1). */
export const DEFAULT_CEO_POLICY: CeoPolicy = {
  version: 1,
  classes: {
    'desk.answer_question': decide,
    'desk.triage': decide,
    'desk.resolve_notice': decide,
    'card.release': decide,
    'card.release_backoff': decide,
    'card.reassign': decide,
    'card.move': decide,
    'card.raise_model': decide,
    'card.send_to_tester': decide,
    'card.reprioritise': decide,
    'card.cancel': recommend,
    'card.approve_step': recommend,
    'card.create_via_ba': decide,
    'card.specify': decide,
    'card.order': recommend,
    'ci.fix_card': decide,
    'delivery.pin_bump': decide,
    'backlog.manage': decide,
    'pr.request_size_exception': decide,
    'shift.stop': decide,
    'agent.pause': decide,
    'agent.resume': decide,
    'agent.change_model': decide,
    'agent.change_seniority': decide,
    'agent.allow_list': decide,
    'agent.move_workstation': recommend,
    'agent.hire': decide,
    'agent.bench': decide,
    'agent.retire': recommend,
    'agent.scale': decide,
    'hr.apply_recommendation': decide,
    'devops.request': decide,
    // Owner's Card 71: Ada's own repair is hers to decide at Hands-off only (the level row in involvement.ts).
    'devops.ada_repair': recommend,
    'devops.approve': recommend,
    'delivery.approve_recipe': recommend,
    'deploy.release_test': recommend,
    'definition.approve': recommend,
    'card.finish_with_gap': recommend,
    'deploy.run': decide,
    'order.invoke': decide,
    'standing_order.propose': decide,
    'standing_order.activate': recommend,
    'standing_order.retire': recommend,
    'message.agent': decide,
    'consult.agent': decide,
    'notify.owner': decide,
    'memory.write': decide,
    'document.file': decide,
    'document.approve': recommend,
  },
  desk: {
    'question:*': 'decide',
    'alert:*': 'decide',
    'approval:*': 'recommend',
    'approval:ship_release': 'recommend',
    'escalation:*': 'recommend',
    // Loops and parks: the CEO already has the context, so it releases them without asking (owner decision 22 Oct).
    'escalation:loop_parked': 'decide',
    'escalation:repeat_question': 'decide',
    'escalation:stop_loss': 'decide',
    'escalation:loop_backoff': 'decide',
    'escalation:repeat_loop': 'decide',
    'question:repeat_loop': 'decide',
    'question:stop_loss': 'decide',
    'question:tester_loop': 'decide',
    'question:repeat_question': 'decide',
    'alert:loop_backoff': 'decide',
    'alert:loop_parked': 'decide',
    'alert:manual_qa': 'recommend',
    'alert:outbound': 'recommend',
    'alert:large_merge': 'recommend',
    'alert:budget_paused': 'recommend',
    'alert:vault_conflict': 'recommend',
    'alert:repo_create': 'recommend',
    'alert:standing_order': 'recommend',
    'alert:ceo_recommendation': 'recommend',
    // The Owner's own buttons: a recipe waiting for his approval, a release waiting in the queue.
    'alert:recipe_approval': 'recommend',
    'alert:deploy_release': 'recommend',
    'question:manual_qa': 'recommend',
    'question:unmapped_ticket': 'recommend',
  },
  // Working-branch questions are routine; the CEO decides them (and each decision shows on the desk for review).
  delegated: ['working_branch'],
  minConfidence: 0.75,
  limits: DEFAULT_CEO_LIMITS,
};

export const clonePolicy = (p: CeoPolicy): CeoPolicy => JSON.parse(JSON.stringify(p)) as CeoPolicy;

/** The mode the policy gives a desk item (most specific key wins: `kind:subkind`, then `kind:*`). */
export function deskMode(policy: CeoPolicy, kind: string, subkind: string | null | undefined): CeoMode {
  if (subkind) {
    const exact = policy.desk[`${kind}:${subkind}`];
    if (exact) return exact;
  }
  return policy.desk[`${kind}:*`] ?? 'recommend';
}

/** The reserved key a desk item belongs to (so a delegation of that key lifts the reservation). */
export function reservedKeyOfDesk(kind: string, subkind: string | null | undefined): OwnerReservedKey | null {
  switch (subkind) {
    case 'manual_qa':
      return 'manual_qa';
    case 'large_merge':
    case 'requirement_gap':
    case 'finalize_failed':
      return 'finalize_merge';
    case 'outbound':
      return 'outbound';
    case 'budget_paused':
      return 'budget_paused';
    case 'definition':
      return 'definition_approval';
    case 'vault_conflict':
      return 'vault_conflict';
    case 'repo_create':
      return 'repo_create';
    case 'working_branch':
      return 'working_branch';
    case 'ship_release':
    case 'release_failed':
      return 'release_publish';
    case 'devops':
      return kind === 'approval' ? 'devops_destructive' : null;
    default:
      return null;
  }
}

/** Where the call comes from (docs/design/ceo-front-door.md section 6.2). The server derives it, never the runner or the model. */
export interface PolicyOrigin {
  kind: 'owner' | 'order' | 'wake';
  /** `order` turns: the owner-reserved keys the authorization covers. */
  covers?: readonly string[];
}

export interface PolicyInput {
  /** Absent: a wake. */
  origin?: PolicyOrigin | undefined;
  confidence: number;
  /** The wake that led to the action was triggered by outside text (card, mail, ticket, agent output). */
  untrustedOrigin?: boolean;
  /** The reserved key the subject belongs to (if any). */
  reservedKey?: OwnerReservedKey | null;
  /**
   * The action comes from a message of an organization API key: a reserved key is always a recommendation (a
   * delegation to Ada or an order's `covers` is never a delegation to a key).
   */
  keyOrigin?: boolean;
  /** The class demands cited evidence (desk answers) and the gateway found none that exists. */
  evidenceMissing?: boolean;
  /** Desk mode for the item the action is about (answers, triage). */
  deskMode?: CeoMode | undefined;
  /** A limit of the policy is reached (text for the reason). */
  limitReached?: string | undefined;
  /** "Go with your recommendations" applies to this call (the engine sets it; off for owner turns, force and recommendOnly). */
  goWithRecommendations?: boolean | undefined;
  /** The action cannot be undone (no inverse): never lifted (GW2-07 4.3). */
  irreversible?: boolean | undefined;
  /** A switch at "Ask me" keeps this for the owner: never lifted (the text names the switch). */
  ownerKeeps?: string | null | undefined;
  /** The owner corrected this kind of decision and the call does not cite the correction: never lifted (text for the reason). */
  correctedUncited?: string | null | undefined;
}

export interface PolicyVerdict {
  verdict: 'allow' | 'recommend' | 'deny';
  reason: string;
  cause?:
    | 'mode'
    | 'reserved'
    | 'confidence'
    | 'evidence'
    | 'limit'
    | 'untrusted'
    | 'desk'
    | 'never'
    | 'owner_only';
  /** An owner turn: this recommendation is an inline confirmation card in the chat, answered by the Owner's session. */
  inline?: boolean;
  /** The recommendation cause "Go with your recommendations" lifted (the decision is taken for the owner). */
  lifted?: 'mode' | 'desk' | 'confidence' | 'evidence';
}

/** The only causes the switch lifts. `reserved`, `untrusted`, `limit` and `never` are never lifted. */
export const LIFTABLE_CAUSES = ['mode', 'desk', 'confidence', 'evidence'] as const;
type LiftableCause = (typeof LIFTABLE_CAUSES)[number];
const isLiftable = (c: PolicyVerdict['cause']): c is LiftableCause =>
  !!c && (LIFTABLE_CAUSES as readonly string[]).includes(c);

/**
 * Causes that an owner turn turns into an inline confirmation (the owner is in the conversation). `evidence` and `limit` are
 * guards for a CEO acting alone (cite a ledger entry, no more than N actions an hour); with the Owner present they ask him
 * instead of refusing (docs/investigations/ceo-full-power.md). `untrusted` is a wake's: an owner turn is never untrusted.
 */
const INLINE_CAUSES: ReadonlyArray<NonNullable<PolicyVerdict['cause']>> = [
  'mode',
  'reserved',
  'confidence',
  'desk',
  'evidence',
  'limit',
];

const UNTRUSTED_RECOMMEND: readonly string[] = [
  'agent.hire',
  'agent.scale',
  'agent.change_model',
  'agent.change_seniority',
  'agent.allow_list',
  'agent.move_workstation',
  'standing_order.propose',
  'standing_order.activate',
  'standing_order.retire',
  'memory.write',
  'deploy.run',
  'order.invoke',
];

export const GO_WITH_REASON = 'You asked me to go with my recommendations';

export function evaluatePolicy(policy: CeoPolicy, cls: string, input: PolicyInput): PolicyVerdict {
  let v = evaluateBase(policy, cls, input);
  if (
    input.goWithRecommendations &&
    input.origin?.kind !== 'owner' &&
    v.verdict === 'recommend' &&
    isLiftable(v.cause)
  ) {
    const blocker = input.irreversible
      ? "this can't be undone"
      : input.ownerKeeps
        ? `you keep '${input.ownerKeeps}'`
        : input.correctedUncited
          ? `you corrected this kind of decision (${input.correctedUncited}), cite it to act`
          : null;
    if (blocker) {
      v = { ...v, reason: `${v.reason}; go with your recommendations does not apply: ${blocker}` };
    } else {
      const w = evaluateBase(policy, cls, input, new Set(LIFTABLE_CAUSES));
      v = w.verdict === 'allow' ? { verdict: 'allow', reason: GO_WITH_REASON, lifted: v.cause } : w;
    }
  }
  if (
    input.origin?.kind === 'owner' &&
    v.verdict === 'recommend' &&
    v.cause &&
    INLINE_CAUSES.includes(v.cause)
  )
    return { ...v, inline: true };
  return v;
}

function evaluateBase(
  policy: CeoPolicy,
  cls: string,
  input: PolicyInput,
  skip: ReadonlySet<string> = new Set(),
): PolicyVerdict {
  if (isHardNever(cls))
    return {
      verdict: 'deny',
      reason: `${cls} is never delegated to the CEO: it stays an owner-only action in the Guildwise UI (it changes who can act, what is spent or what is secret). Tell the owner where to do it; this is not a permission problem on this machine.`,
      cause: 'never',
    };
  if (!(ACTION_CLASSES as readonly string[]).includes(cls))
    return {
      verdict: 'deny',
      reason: `unknown action class ${cls}: the CEO has no action for it. Tell the owner to do it in the UI.`,
      cause: 'never',
    };
  const mode = policy.classes[cls]?.mode ?? 'recommend';
  if (mode === 'never')
    return {
      verdict: 'deny',
      reason:
        'the owner set this action to never in the CEO policy (Settings, CEO, Policy). Only he can change that: say what you wanted and why, or let him do it in the UI',
      cause: 'never',
    };
  if (input.deskMode === 'never')
    return {
      verdict: 'deny',
      reason:
        'the owner set this kind of item to never in the CEO policy (Settings, CEO, Policy). Only he can change that: say what you wanted and why, or let him do it in the UI',
      cause: 'never',
    };
  if (mode === 'recommend' && !skip.has('mode'))
    return {
      verdict: 'recommend',
      reason: 'the policy gives this action as a recommendation',
      cause: 'mode',
    };
  if (input.deskMode === 'recommend' && !skip.has('desk'))
    return {
      verdict: 'recommend',
      reason: 'the policy asks for a recommendation on this kind of item',
      cause: 'desk',
    };
  // An order turn may act on the owner-reserved keys its authorization covers (the owner ticked them when he marked it).
  const coveredByOrder =
    input.origin?.kind === 'order' &&
    !!input.reservedKey &&
    !!input.origin.covers?.includes(input.reservedKey);
  if (
    input.reservedKey &&
    (input.keyOrigin || (!coveredByOrder && !policy.delegated.includes(input.reservedKey)))
  )
    return {
      verdict: 'recommend',
      reason: `owner-reserved: ${OWNER_RESERVED_LABEL[input.reservedKey]}`,
      cause: 'reserved',
    };
  if (input.untrustedOrigin && UNTRUSTED_RECOMMEND.includes(cls))
    return {
      verdict: 'recommend',
      reason: 'triggered by outside text: recommended, not decided',
      cause: 'untrusted',
    };
  if (input.confidence < policy.minConfidence && !skip.has('confidence'))
    return {
      verdict: 'recommend',
      reason: `confidence ${input.confidence.toFixed(2)} is below the threshold ${policy.minConfidence.toFixed(2)}`,
      cause: 'confidence',
    };
  if (input.evidenceMissing && !skip.has('evidence'))
    return {
      verdict: 'recommend',
      reason: 'no cited ledger entry or owner rule backs this decision',
      cause: 'evidence',
    };
  if (input.limitReached)
    return { verdict: 'recommend', reason: `limit reached: ${input.limitReached}`, cause: 'limit' };
  return { verdict: 'allow', reason: 'within the CEO policy' };
}

/** Delegating an owner-reserved key needs the owner's confirmation; the policy editor calls this. */
export function withDelegation(policy: CeoPolicy, key: OwnerReservedKey, on: boolean): CeoPolicy {
  const next = clonePolicy(policy);
  const set = new Set(next.delegated);
  if (on) set.add(key);
  else set.delete(key);
  next.delegated = [...set];
  return next;
}

/** `--agent` and `--to` (the names the other agent actions use) are aliases of `--agent-id` and `--target-workstation-id`. */
const moveAliases = (v: unknown): unknown => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const { agent, to, ...rest } = v as Record<string, unknown>;
  return {
    ...rest,
    ...(agent === undefined ? {} : rest.agentId === undefined ? { agentId: agent } : { agent }),
    ...(to === undefined
      ? {}
      : rest.targetWorkstationId === undefined
        ? { targetWorkstationId: to }
        : { to }),
  };
};

/** `aom ceo act move-workstation --agent <name|id> --to <name|id>` (also `--agent-id` and `--target-workstation-id`). */
export const MoveWorkstationParamsSchema = z.preprocess(
  moveAliases,
  z
    .object({
      agentId: z.string().trim().min(1).max(120),
      targetWorkstationId: z.string().trim().min(1).max(120),
    })
    .strict(),
) as z.ZodType<{ agentId: string; targetWorkstationId: string }>;
export type MoveWorkstationParams = z.infer<typeof MoveWorkstationParamsSchema>;

/** `aom ceo act move-agents-off --from <name|id> --to <name|id>`: the offline or removed workstation and the target. */
export const MoveAgentsOffParamsSchema = z
  .object({
    from: z.string().trim().min(1).max(120),
    to: z.string().trim().min(1).max(120),
  })
  .strict();
export type MoveAgentsOffParams = z.infer<typeof MoveAgentsOffParamsSchema>;
