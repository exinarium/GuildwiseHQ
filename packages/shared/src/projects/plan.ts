/**
 * The project plan (2.0 B4): what Ada drafts from one sentence, a picked starting point or an existing repository,
 * before anything is created. One typed structure shared by the runner (which drafts it), the server (which keeps the
 * draft) and the web app (which shows and edits it). A plan either passes `ProjectPlanSchema` whole or it is refused:
 * there is no half-filled plan.
 */
import { z } from 'zod';
import {
  CrewIdSchema,
  type CrewRole,
  PLAN_MAX_PER_ROLE,
  presetRoles,
  proposeCrew,
  raiseToProposal,
} from '../crews/index.ts';
import { scanReportForSecrets } from '../investigation/index.ts';
import { getBuiltinRole } from '../roles/builtin.ts';
import { remoteUrlError } from '../safe.ts';
import {
  builtWithOption,
  isStarterId,
  planCrewPreset,
  toolsForBuiltWith,
  workflowForPlan,
} from './plan-catalogue.ts';

/** Messages shown on the fields (the old new-project dialog's words). */
export const PLAN_NAME_REQUIRED = 'Name is required';
export const PLAN_KEY_INVALID = 'Key is 2-10 characters: A-Z and 0-9, starting with a letter';
export const PLAN_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;

/** The np-01 tiles, in order. */
export const PLAN_STARTING_POINTS = [
  'website',
  'online_shop',
  'phone_app',
  'web_app',
  'api',
  'automation',
  'research',
  'office_work',
] as const;
export type PlanStartingPoint = (typeof PLAN_STARTING_POINTS)[number];

/** The question Ada asks instead of guessing always starts with these words. */
export const PLAN_QUESTION_PREFIX = 'I need to know';
export const PlanQuestionSchema = z
  .string()
  .trim()
  .max(400)
  .refine((q) => q.startsWith(PLAN_QUESTION_PREFIX) && q.length > PLAN_QUESTION_PREFIX.length, {
    message: `a question must start with "${PLAN_QUESTION_PREFIX}"`,
  });

/** Shown when a starter id is not in the stack catalogue. */
export const PLAN_UNKNOWN_STARTER = 'That starting point is not in the stack catalogue.';

export const PlanSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sentence'), text: z.string().trim().min(3).max(500) }),
  z.strictObject({
    kind: z.literal('starting_point'),
    point: z.enum(PLAN_STARTING_POINTS),
    text: z.string().trim().max(500).optional(),
  }),
  /** An inspected repository (bring in existing code): the inspection is wired by the card that adds it. */
  z.strictObject({ kind: z.literal('repository'), inspectionId: z.uuid() }),
  /** A starter picked from the stack catalogue (B1): the plan is filled in from it by code, no model call. */
  z.strictObject({
    kind: z.literal('starter'),
    starterId: z.string().max(60).refine(isStarterId, { message: PLAN_UNKNOWN_STARTER }),
  }),
]);
export type PlanSource = z.infer<typeof PlanSourceSchema>;

/** Sources the server turns into a plan itself (no model call); every other kind goes to Ada. */
export const isDirectPlanSource = (
  s: PlanSource,
): s is Extract<PlanSource, { kind: 'repository' | 'starter' }> =>
  s.kind === 'repository' || s.kind === 'starter';

export const PlanExchangeSchema = z.strictObject({
  question: PlanQuestionSchema,
  answer: z.string().trim().min(1).max(500),
});
export type PlanExchange = z.infer<typeof PlanExchangeSchema>;

export const BuiltWithIdSchema = z.string().regex(/^[a-z0-9-]{2,40}$/);
const ChoiceSchema = z.strictObject({ id: BuiltWithIdSchema, reason: z.string().trim().min(1).max(300) });

export const PlanBuiltWithSchema = z.strictObject({
  /** Ada's pick (for a plan read from a repository: the stack found there); null when the repository was not recognised. */
  pick: ChoiceSchema.nullable(),
  /** Exactly two alternatives, or none when there is no pick; the reason says when to choose it. */
  alternatives: z.union([z.tuple([ChoiceSchema, ChoiceSchema]), z.tuple([])]),
  /** What the user settled on; starts as `pick.id`. Any Built with option ("I know what I want"). Empty: none yet. */
  chosen: z.union([BuiltWithIdSchema, z.literal('')]),
});

/** What was found in a repository (bring in existing code). Only set on a plan that came from one. */
export const PlanInspectionSchema = z.strictObject({
  repoName: z.string().max(200),
  /** False: no catalogue rule matched; nothing is guessed. */
  recognised: z.boolean(),
  /** The catalogue starter the rules named (null when none), for example Next.js. */
  starterId: z.string().max(60).nullable(),
  stacks: z.array(z.strictObject({ id: z.string().max(60), name: z.string().max(100) })).max(30),
  tools: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(60),
        name: z.string().max(100),
        state: z.enum(['present', 'missing']),
        version: z.string().max(60).optional(),
      }),
    )
    .max(60),
});
export type PlanInspection = z.infer<typeof PlanInspectionSchema>;

export const PlanRepoNameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
export const PlanRepositorySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new'), owner: z.string().max(100).nullable(), name: PlanRepoNameSchema }),
  z.strictObject({
    kind: z.literal('existing'),
    remote: z.string().min(1).max(300),
    name: z.string().min(1).max(200),
  }),
  z.strictObject({ kind: z.literal('local'), name: PlanRepoNameSchema }),
  /** A project with no code. */
  z.strictObject({ kind: z.literal('none') }),
]);
export type PlanRepository = z.infer<typeof PlanRepositorySchema>;

export const PlanToolSchema = z.strictObject({ id: z.string().min(1).max(60), install: z.boolean() });
export const PlanFirstCardSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500),
});
export type PlanFirstCard = z.infer<typeof PlanFirstCardSchema>;

export const PLAN_MAX_FIRST_CARDS = 8;

/** One role of the crew: how many people and why (one line). */
export const PlanCrewRoleSchema = z.strictObject({
  roleKey: z.string().regex(/^[a-z_]{2,40}$/),
  count: z.number().int().min(0).max(PLAN_MAX_PER_ROLE),
  reason: z.string().trim().min(1).max(200),
});
export type PlanCrewRole = z.infer<typeof PlanCrewRoleSchema>;

export const PlanCrewSchema = z.strictObject({
  /** Ada's shorthand, and the template for plans made before the counts. */
  preset: CrewIdSchema,
  reason: z.string().trim().min(1).max(300),
  /** People per role: the truth when present. The owner may go below the minimum (the plan warns). */
  roles: z.array(PlanCrewRoleSchema).max(20).optional(),
  /** Docs are on: the crew has a writer. Default off. */
  docs: z.boolean().optional(),
});
export type PlanCrew = z.infer<typeof PlanCrewSchema>;

const ProjectPlanShape = z.strictObject({
  version: z.literal(1),
  name: z.string().trim().min(1, PLAN_NAME_REQUIRED).max(120),
  key: z.string().regex(PLAN_KEY_PATTERN, PLAN_KEY_INVALID),
  builtWith: PlanBuiltWithSchema,
  repository: PlanRepositorySchema,
  crew: PlanCrewSchema,
  tools: z.array(PlanToolSchema).max(40),
  runsOn: z.strictObject({ workstationId: z.uuid() }),
  firstCards: z.array(PlanFirstCardSchema).min(1).max(PLAN_MAX_FIRST_CARDS),
  inspection: PlanInspectionSchema.optional(),
});
type PlanShape = z.infer<typeof ProjectPlanShape>;

/** Text fields of a plan, for the secret check. */
function planTexts(p: PlanShape): string[] {
  const out = [
    p.name,
    ...(p.builtWith.pick ? [p.builtWith.pick.reason] : []),
    ...p.builtWith.alternatives.map((a) => a.reason),
    p.crew.reason,
    ...(p.crew.roles ?? []).map((r) => r.reason),
  ];
  for (const c of p.firstCards) out.push(c.title, c.description);
  if (p.repository.kind === 'existing') out.push(p.repository.remote, p.repository.name);
  return out;
}

/** True when the text looks like it holds a password, token or key. */
export function planTextHasSecret(text: string): boolean {
  return scanReportForSecrets(text).length > 0;
}

/** The rules every plan (Ada's and each edit) must pass beyond its shape. */
export function planRules(p: PlanShape, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  const bw = p.builtWith;
  const insp = p.inspection;
  // An inspected repository no catalogue rule named has no pick; the user may still
  // choose any stack themselves under "I know what I want".
  if (!bw.pick && (!insp || bw.alternatives.length > 0)) issue(['builtWith', 'pick'], 'a stack is needed');
  if (bw.pick && bw.alternatives.length !== 2)
    issue(['builtWith', 'alternatives'], 'two alternatives needed');
  const ids = bw.pick ? [bw.pick.id, ...bw.alternatives.map((a) => a.id)] : [];
  ids.forEach((id, i) => {
    if (!builtWithOption(id))
      issue(
        ['builtWith', i === 0 ? 'pick' : 'alternatives', ...(i === 0 ? [] : [i - 1]), 'id'],
        'unknown stack',
      );
  });
  if (new Set(ids).size !== ids.length) issue(['builtWith', 'alternatives'], 'the alternatives must differ');
  const chosen = builtWithOption(bw.chosen);
  const noStack = bw.chosen === '' && !!insp;
  if (!chosen && !noStack) issue(['builtWith', 'chosen'], 'unknown stack');
  if (noStack && p.repository.kind === 'none') issue(['repository'], 'a repository is needed');
  if (chosen && chosen.noCode !== (p.repository.kind === 'none'))
    issue(
      ['repository'],
      chosen.noCode ? 'a project with no code has no repository' : 'a repository is needed',
    );
  if (p.repository.kind === 'existing') {
    const err = remoteUrlError(p.repository.remote, false);
    if (err || /\/\/[^/@]*@/.test(p.repository.remote))
      issue(['repository', 'remote'], err ?? 'no sign-in in the address');
  }
  const fromRepo = !!insp && bw.chosen === (insp.starterId ?? '');
  const want = fromRepo ? insp.tools.map((t) => t.id) : toolsForBuiltWith(bw.chosen).map((t) => t.id);
  if (p.tools.length !== want.length || p.tools.some((t, i) => t.id !== want[i]))
    issue(['tools'], 'the tools do not match the stack');
  if (!planCrewPreset(p.crew.preset)) issue(['crew', 'preset'], 'unknown crew');
  const roleKeys = (p.crew.roles ?? []).map((r) => r.roleKey);
  roleKeys.forEach((k, i) => {
    if (!getBuiltinRole(k) || k === 'devops' || k === 'ceo')
      issue(['crew', 'roles', i, 'roleKey'], 'unknown role');
  });
  if (new Set(roleKeys).size !== roleKeys.length) issue(['crew', 'roles'], 'each role once');
  if (planTexts(p).some(planTextHasSecret)) issue([], 'Remove the password or key from the text.');
}

export const ProjectPlanSchema = ProjectPlanShape.superRefine(planRules);
export type ProjectPlan = z.infer<typeof ProjectPlanSchema>;

/** What the model writes after `===PLAN-JSON===`: only what needs judgement. Code fills in the rest. */
export const AdaPlanAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('plan'),
    name: z.string().trim().min(1).max(120),
    key: z.string().max(10),
    builtWith: z.strictObject({ pick: ChoiceSchema, alternatives: z.tuple([ChoiceSchema, ChoiceSchema]) }),
    /** Ignored for a no-code stack. */
    repository: z.enum(['new', 'local']),
    crew: z.strictObject({
      preset: z.string().max(40),
      reason: z.string().trim().min(1).max(300),
      /** Only to raise counts above the server's proposal; a lower count is raised back. */
      roles: z.array(PlanCrewRoleSchema).max(20).optional(),
      docs: z.boolean().optional(),
    }),
    firstCards: z.array(PlanFirstCardSchema).min(1).max(PLAN_MAX_FIRST_CARDS),
  }),
  z.strictObject({ kind: z.literal('question'), question: PlanQuestionSchema }),
]);
export type AdaPlanAnswer = z.infer<typeof AdaPlanAnswerSchema>;
export type AdaPlanProposal = Extract<AdaPlanAnswer, { kind: 'plan' }>;

/** Facts the server knows and the model must not invent. */
export const PlanFactsSchema = z.strictObject({
  workstationId: z.uuid(),
  computerName: z.string().max(80),
  /** Where a new repository goes (the default repository owner), if known. */
  repoOwner: z.string().max(100).nullable(),
  /** Keys already used by the organization's projects. */
  takenKeys: z.array(z.string().max(10)).max(1000),
  /** How many agents the AI plan runs at once, if known. */
  seats: z.number().int().positive().nullable(),
});
export type PlanFacts = z.infer<typeof PlanFactsSchema>;

/** A repository name from a project name: lower case, words joined by '-'. */
export function repoSlug(name: string): string {
  const s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'project';
}

/** A key from a project name, as the old dialog derives it: the letters and digits, upper case, at most 10. */
export function keyFromName(name: string): string {
  const k = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const start = k.replace(/^[0-9]+/, '');
  return start.slice(0, 10);
}

/** `key` if free, else the first free `KEY2`..`KEY9` (shortened to stay at 10 characters). Null: none free or invalid. */
export function freeKey(key: string, taken: readonly string[]): string | null {
  if (!PLAN_KEY_PATTERN.test(key)) return null;
  const used = new Set(taken.map((k) => k.toUpperCase()));
  if (!used.has(key)) return key;
  for (let n = 2; n <= 9; n++) {
    const k = `${key.slice(0, 9)}${n}`;
    if (!used.has(k)) return k;
  }
  return null;
}

/** The crew with its counts: Ada's roles (or the preset's) raised to the server's proposal for the workflow. */
function sizedCrew<C extends { preset: string; reason: string; roles?: CrewRole[]; docs?: boolean }>(
  crew: C,
  builtWithId: string,
  firstCards: number,
): C & { roles: CrewRole[]; docs: boolean } {
  const docs = crew.docs ?? false;
  const wf = workflowForPlan(builtWithId);
  const preset = planCrewPreset(crew.preset);
  const ada = crew.roles ?? (preset ? presetRoles(preset) : undefined);
  const roles = wf
    ? raiseToProposal(ada, proposeCrew({ workflow: wf, docs, parallelFirstCards: firstCards }))
    : (ada ?? []);
  return { ...crew, roles, docs };
}

/**
 * Sizes Ada's plan on the server (a runner from before the counts sends only a preset): the roles are raised to the
 * proposal for the plan's workflow, never below. A plan that already has counts is kept as it is (the owner may have
 * set them) unless `ada` says they are Ada's, which are raised too. Idempotent.
 */
export function sizePlanCrew(plan: ProjectPlan, opts: { ada?: boolean } = {}): ProjectPlan {
  if (plan.crew.roles && !opts.ada) return plan;
  return { ...plan, crew: sizedCrew(plan.crew, plan.builtWith.chosen, plan.firstCards.length) };
}

/** The counts a plan staffs: its roles, else (a plan from before the counts) its preset's. */
export function planCrewRoles(plan: Pick<ProjectPlan, 'crew'>): CrewRole[] {
  if (plan.crew.roles) return plan.crew.roles;
  const preset = planCrewPreset(plan.crew.preset);
  return preset ? presetRoles(preset) : [];
}

export type CompletePlanResult = { ok: true; plan: ProjectPlan } | { ok: false; reason: string };

/** Turns Ada's answer into a whole plan with the facts filled in by code. Any failure: `{ ok: false }`, never a part. */
export function completePlan(answer: AdaPlanProposal, facts: PlanFacts): CompletePlanResult {
  const chosen = builtWithOption(answer.builtWith.pick.id);
  if (!chosen) return { ok: false, reason: 'unknown stack' };
  const key = freeKey(answer.key.trim().toUpperCase(), facts.takenKeys);
  if (!key) return { ok: false, reason: 'no valid free key' };
  const name = answer.name.trim();
  const repository: PlanRepository = chosen.noCode
    ? { kind: 'none' }
    : answer.repository === 'local'
      ? { kind: 'local', name: repoSlug(name) }
      : { kind: 'new', owner: facts.repoOwner, name: repoSlug(name) };
  const candidate = {
    version: 1 as const,
    name,
    key,
    builtWith: { ...answer.builtWith, chosen: chosen.id },
    repository,
    crew: sizedCrew(answer.crew, chosen.id, answer.firstCards.length),
    tools: chosen.tools.map((t) => ({ id: t.id, install: true })),
    runsOn: { workstationId: facts.workstationId },
    firstCards: answer.firstCards,
  };
  const parsed = ProjectPlanSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((i) => i.message).join('; ') };
  return { ok: true, plan: parsed.data };
}

/**
 * Changes the Built with choice and keeps the rest consistent: the tools follow the stack, and the repository switches
 * to or from "none" when the stack has no code.
 */
export function withBuiltWith(
  plan: ProjectPlan,
  id: string,
  facts?: { repoOwner: string | null },
): ProjectPlan {
  const opt = builtWithOption(id);
  if (!opt) return plan;
  const keepInstall = new Map(plan.tools.map((t) => [t.id, t.install]));
  const insp = plan.inspection;
  let repository = plan.repository;
  if (opt.noCode) repository = { kind: 'none' };
  else if (repository.kind === 'none')
    repository = { kind: 'new', owner: facts?.repoOwner ?? null, name: repoSlug(plan.name) };
  return {
    ...plan,
    builtWith: { ...plan.builtWith, chosen: id },
    tools:
      insp && insp.starterId === id
        ? insp.tools.map((t) => ({ id: t.id, install: keepInstall.get(t.id) ?? t.state === 'missing' }))
        : opt.tools.map((t) => ({ id: t.id, install: keepInstall.get(t.id) ?? true })),
    repository,
  };
}
