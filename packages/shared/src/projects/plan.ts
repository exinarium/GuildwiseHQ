/**
 * The project plan (2.0 B4): what Ada drafts from one sentence, a picked starting point or an existing repository,
 * before anything is created. One typed structure shared by the runner (which drafts it), the server (which keeps the
 * draft) and the web app (which shows and edits it). A plan either passes `ProjectPlanSchema` whole or it is refused:
 * there is no half-filled plan.
 */
import { z } from 'zod';
import { PLAN_AGE_BANDS } from '../bootstrap/upload.ts';
import { CrewIdSchema } from '../crews/index.ts';
import { scanReportForSecrets } from '../investigation/index.ts';
import { remoteUrlError } from '../safe.ts';
import {
  builtWithOption,
  isStarterId,
  planCrewPreset,
  toolsForBuiltWith,
  WEB_GAME_ID,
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
  /**
   * A checked web-game upload (APP-4 card 2). `shape` is the several-games choice; `game` is the game of a
   * "one project per game" plan, null for one app. Ada plans from the code-made facts, never from the files.
   */
  z.strictObject({
    kind: z.literal('upload'),
    uploadId: z.uuid(),
    shape: z.enum(['one_app', 'per_game']),
    game: z.number().int().min(0).max(19).nullable(),
    text: z.string().trim().max(500).optional(),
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

/** The plan of a project started from a web-game upload. */
export const PlanUploadSchema = z.strictObject({
  uploadId: z.uuid(),
  game: z.number().int().min(0).max(19).nullable(),
  ageBand: z.enum(PLAN_AGE_BANDS).nullable(),
});
export type PlanUpload = z.infer<typeof PlanUploadSchema>;

const ProjectPlanShape = z.strictObject({
  version: z.literal(1),
  name: z.string().trim().min(1, PLAN_NAME_REQUIRED).max(120),
  key: z.string().regex(PLAN_KEY_PATTERN, PLAN_KEY_INVALID),
  builtWith: PlanBuiltWithSchema,
  repository: PlanRepositorySchema,
  crew: z.strictObject({ preset: CrewIdSchema, reason: z.string().trim().min(1).max(300) }),
  tools: z.array(PlanToolSchema).max(40),
  runsOn: z.strictObject({ workstationId: z.uuid() }),
  firstCards: z.array(PlanFirstCardSchema).min(1).max(PLAN_MAX_FIRST_CARDS),
  inspection: PlanInspectionSchema.optional(),
  upload: PlanUploadSchema.optional(),
});
type PlanShape = z.infer<typeof ProjectPlanShape>;

/** Text fields of a plan, for the secret check. */
function planTexts(p: PlanShape): string[] {
  const out = [
    p.name,
    ...(p.builtWith.pick ? [p.builtWith.pick.reason] : []),
    ...p.builtWith.alternatives.map((a) => a.reason),
    p.crew.reason,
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
  if (p.upload) {
    // A game from an upload: the files are the code; kept on this computer or in a private GitHub, nothing to install.
    if (bw.chosen !== WEB_GAME_ID || bw.pick?.id !== WEB_GAME_ID || bw.alternatives.length !== 0)
      issue(['builtWith'], 'a game from an upload is built with the web game option');
    if (p.repository.kind !== 'local' && p.repository.kind !== 'new')
      issue(['repository'], 'a game is kept on this computer or in a private GitHub');
    if (p.tools.length !== 0) issue(['tools'], 'a game from an upload installs no tools');
    if (!planCrewPreset(p.crew.preset)) issue(['crew', 'preset'], 'unknown crew');
    if (planTexts(p).some(planTextHasSecret)) issue([], 'Remove the password or key from the text.');
    return;
  }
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
    crew: z.strictObject({ preset: z.string().max(40), reason: z.string().trim().min(1).max(300) }),
    firstCards: z.array(PlanFirstCardSchema).min(1).max(PLAN_MAX_FIRST_CARDS),
  }),
  z.strictObject({ kind: z.literal('question'), question: PlanQuestionSchema }),
  /** For a game from an upload: no stack and no keeping place to pick. */
  z.strictObject({
    kind: z.literal('upload_plan'),
    name: z.string().trim().min(1).max(120),
    key: z.string().max(10),
    crew: z.strictObject({ preset: z.string().max(40), reason: z.string().trim().min(1).max(300) }),
    firstCards: z.array(PlanFirstCardSchema).min(1).max(PLAN_MAX_FIRST_CARDS),
  }),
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
    crew: answer.crew,
    tools: chosen.tools.map((t) => ({ id: t.id, install: true })),
    runsOn: { workstationId: facts.workstationId },
    firstCards: answer.firstCards,
  };
  const parsed = ProjectPlanSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((i) => i.message).join('; ') };
  return { ok: true, plan: parsed.data };
}

export const UPLOAD_PLAN_PICK_REASON = 'Your game is already made as a web page; it is put in an app shell.';

/** The first card of a project started from an uploaded web game, in the words the person sees. */
export const WEB_GAME_FIRST_CARD: PlanFirstCard = {
  title: 'Turn the game into an app',
  description: 'Put your game in an app for iPhone, iPad and Android. Your game files stay as you made them.',
};

/** Added by code to the text of that card when the project is created, for the builder only. */
export const WEB_GAME_SHELL_NOTE =
  'For the builder: this project started from uploaded game files; game/ holds them exactly as uploaded. First run `aom starter add capacitor-web-game`: the runner adds the app shell beside game/ and commits it, and it never changes game/. It keeps README.md as uploaded, so first add the store notice from store-check/rules.json (report.notice) to README.md; the check looks for it there. Then follow docs/PLAYBOOK.md, which the add writes.';

/**
 * The title and text each first card is created with. For a project started from an upload, the web-game card (else
 * the first card) also carries the builder note.
 */
export function firstCardIntakes(
  cards: readonly PlanFirstCard[],
  fromUpload: boolean,
): { title: string; text: string }[] {
  const out = cards.map((c) => ({ title: c.title, text: c.description }));
  if (!fromUpload || out.length === 0) return out;
  const title = WEB_GAME_FIRST_CARD.title.toLowerCase();
  const i = Math.max(
    0,
    out.findIndex((c) => c.title.trim().toLowerCase() === title),
  );
  const card = out[i] as { title: string; text: string };
  card.text = card.text ? `${card.text}\n\n${WEB_GAME_SHELL_NOTE}` : WEB_GAME_SHELL_NOTE;
  return out;
}

/** The first cards with the web-game card first (added when no card has its title). */
export function withWebGameFirstCard(cards: readonly PlanFirstCard[]): PlanFirstCard[] {
  const title = WEB_GAME_FIRST_CARD.title.toLowerCase();
  const i = cards.findIndex((c) => c.title.trim().toLowerCase() === title);
  if (i === 0) return [...cards];
  if (i > 0) return [cards[i] as PlanFirstCard, ...cards.slice(0, i), ...cards.slice(i + 1)];
  return [WEB_GAME_FIRST_CARD, ...cards].slice(0, PLAN_MAX_FIRST_CARDS);
}

/** Ada's answer for a game from an upload, completed by code: built with the web game option, kept on this computer. */
export function completeUploadPlan(
  answer: Extract<AdaPlanAnswer, { kind: 'upload_plan' }>,
  facts: PlanFacts,
  upload: { uploadId: string; game: number | null },
): CompletePlanResult {
  const key = freeKey(answer.key.trim().toUpperCase(), facts.takenKeys);
  if (!key) return { ok: false, reason: 'no valid free key' };
  const name = answer.name.trim();
  const candidate = {
    version: 1 as const,
    name,
    key,
    builtWith: {
      pick: { id: WEB_GAME_ID, reason: UPLOAD_PLAN_PICK_REASON },
      alternatives: [] as [],
      chosen: WEB_GAME_ID,
    },
    repository: { kind: 'local' as const, name: repoSlug(name) },
    crew: answer.crew,
    tools: [],
    runsOn: { workstationId: facts.workstationId },
    firstCards: withWebGameFirstCard(answer.firstCards),
    upload: { uploadId: upload.uploadId, game: upload.game, ageBand: null },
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
