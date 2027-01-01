import { getBuiltinRole } from '../roles/builtin.ts';
import type { WorkflowCardView } from '../workflows/resolve.ts';
import type { Stage, WorkflowDefinition } from '../workflows/schema.ts';
import { simulatePath } from '../workflows/simulate.ts';
import type { CrewPreset } from './index.ts';

/**
 * Who takes a workflow step when nobody of its own role is on the project: one rule, evaluated when the step is
 * claimed and never stored, so a role hired later takes over on the next card. The dispatcher's role clause
 * (apps/server/src/dispatcher/candidates.ts), the board's workability verdict, the Desk notice and the plan screen
 * line all read it from here.
 */

/**
 * Who stands in for a stage role that nobody on the project has, in order, after the stage's declared `fallbackRole`.
 * Built-in workflows and their variants only; a custom workflow keeps its own declared fallback alone.
 */
export const STAND_INS: Readonly<Record<string, readonly string[]>> = {
  planner: ['architect', 'ba'],
  pre_reviewer: ['reviewer'],
  tester: ['reviewer'],
  writer: ['builder'],
  researcher: ['architect', 'ba'],
  checker: ['reviewer'],
  scout: ['ba'],
  curator: ['ba'],
  front_desk: ['ba'],
  follow_up_assistant: ['ba'],
  compliance_officer: ['ba'],
  operations_analyst: ['ba'],
};

/**
 * Stages of this role are skipped (not stood in) when nobody of the role is on the project: the card fields that turn
 * them on are read as false (the design and its review).
 */
export const SKIPPED_WITHOUT: Readonly<Record<string, readonly string[]>> = {
  architect: ['designNeeded', 'designReview'],
};

/** Stage roles whose worker must not be the card's builder. */
export const BUILDER_GUARDED_ROLES = ['reviewer', 'pre_reviewer', 'tester', 'checker'] as const;

export interface Taker {
  /** The role that takes the step. */
  role: string;
  /** `own`: the stage role; `fallback`: the stage's declared fallbackRole; `stand_in`: from STAND_INS. */
  via: 'own' | 'fallback' | 'stand_in';
  /** A stand-in works the shift as the stage role; null otherwise. */
  actsAs: string | null;
}

/** The stage's claim role, its declared fallback, then its stand-ins (built-in-derived workflows only), deduplicated. */
export function claimChain(
  stage: Pick<Stage, 'claimRole' | 'fallbackRole'>,
  builtInDerived: boolean,
): Taker[] {
  const own = stage.claimRole;
  if (!own) return [];
  const chain: Taker[] = [{ role: own, via: 'own', actsAs: null }];
  if (stage.fallbackRole && stage.fallbackRole !== own)
    chain.push({ role: stage.fallbackRole, via: 'fallback', actsAs: null });
  if (builtInDerived) {
    for (const role of STAND_INS[own] ?? []) {
      if (chain.some((t) => t.role === role)) continue;
      chain.push({ role, via: 'stand_in', actsAs: own });
    }
  }
  return chain;
}

/** The first role of the chain that is hired on the project, or null when nobody can take the step. */
export function whoTakes(
  stage: Pick<Stage, 'claimRole' | 'fallbackRole'>,
  hired: ReadonlySet<string>,
  builtInDerived: boolean,
): Taker | null {
  return claimChain(stage, builtInDerived).find((t) => hired.has(t.role)) ?? null;
}

/**
 * The role an agent of role `agentRole` works a claimed step as: the stage role when the agent holds it as a stand-in
 * (STAND_INS), else null (its own role, or the stage's declared fallback, which keeps working as itself). A tests-only
 * build (worked by the tester as its own role) never has an acting role.
 */
export function actingRoleFor(
  stage: Pick<Stage, 'claimRole' | 'fallbackRole'>,
  agentRole: string,
  testsOnlyBuild = false,
): string | null {
  if (testsOnlyBuild) return null;
  return claimChain(stage, true).find((t) => t.role === agentRole)?.actsAs ?? null;
}

/** A design step can run: an architect is on the project. */
export const designStepPossible = (hired: ReadonlySet<string>): boolean => hired.has('architect');

export interface CoverageGap {
  switches: Record<string, boolean>;
  stageId: string;
  role: string;
  /** `nobody`: no role of the chain is hired; `builder`: a guarded step would go to the builder. */
  problem: 'nobody' | 'builder';
}

export interface CrewCoverage {
  /** Steps on some path that nobody of the crew can take. */
  gaps: CoverageGap[];
  /** Stage role -> the role standing in for it (via STAND_INS), in first-seen order. */
  standIns: Array<{ stageRole: string; takerRole: string; declaredFallback: string | null }>;
  /** Stage ids skipped because nobody of their role is on the project. */
  skipped: Array<{ stageId: string; role: string }>;
}

/** The boolean switches (`when` fields) of a workflow's stages, in first-seen order. */
export function workflowSwitches(def: Pick<WorkflowDefinition, 'stages'>): string[] {
  const out: string[] = [];
  for (const s of def.stages) {
    if (s.when && typeof s.when.equals === 'boolean' && !out.includes(s.when.field)) out.push(s.when.field);
  }
  return out;
}

/** Every combination of the switches, all off first. */
export function switchCombinations(fields: readonly string[]): Array<Record<string, boolean>> {
  const out: Array<Record<string, boolean>> = [];
  for (let mask = 0; mask < 1 << fields.length; mask++) {
    const combo: Record<string, boolean> = {};
    fields.forEach((f, i) => {
      combo[f] = (mask & (1 << i)) !== 0;
    });
    out.push(combo);
  }
  return out;
}

/**
 * The card a step sees once the skip rule applied: without the role a skipped stage needs (the architect), its field is
 * false. Investigation-only cards are never changed (they have no Build to go on to).
 */
export function staffedCardView<T extends WorkflowCardView>(card: T, hired: ReadonlySet<string>): T {
  if (card.investigationOnly === true) return card;
  let out = card;
  for (const [role, fields] of Object.entries(SKIPPED_WITHOUT)) {
    if (hired.has(role)) continue;
    for (const field of fields) if (out[field] !== false) out = { ...out, [field]: false };
  }
  return out;
}

/**
 * Walks every path of `def` for every combination of its switches, with the skip rule applied, and says who takes each
 * agent step for a project whose hired roles are `hired`.
 */
export function crewCoverage(def: WorkflowDefinition, hired: ReadonlySet<string>): CrewCoverage {
  const gaps: CoverageGap[] = [];
  const standIns: CrewCoverage['standIns'] = [];
  const skipped: CrewCoverage['skipped'] = [];
  for (const switches of switchCombinations(workflowSwitches(def))) {
    const card = staffedCardView({ ...switches, investigationOnly: false } as WorkflowCardView, hired);
    const walk = simulatePath(def, card);
    for (const step of walk.steps) {
      const stage = def.stages.find((s) => s.id === step.stageId);
      if (!stage || stage.kind !== 'agent' || !stage.claimRole) continue;
      if (step.skipped) {
        const forced = stage.when && SKIPPED_WITHOUT[stage.claimRole]?.includes(stage.when.field);
        if (forced && switches[stage.when!.field] === true && !skipped.some((s) => s.stageId === stage.id))
          skipped.push({ stageId: stage.id, role: stage.claimRole });
        continue;
      }
      const taker = whoTakes(stage, hired, true);
      if (!taker) {
        gaps.push({ switches, stageId: stage.id, role: stage.claimRole, problem: 'nobody' });
        continue;
      }
      if ((BUILDER_GUARDED_ROLES as readonly string[]).includes(stage.claimRole) && taker.role === 'builder')
        gaps.push({ switches, stageId: stage.id, role: stage.claimRole, problem: 'builder' });
      if (taker.via === 'stand_in' && !standIns.some((s) => s.stageRole === stage.claimRole))
        standIns.push({
          stageRole: stage.claimRole,
          takerRole: taker.role,
          declaredFallback: stage.fallbackRole ?? null,
        });
    }
  }
  return { gaps, standIns, skipped };
}

/** Short role words for the plan line. */
const ROLE_WORDS: Readonly<Record<string, string>> = {
  ba: 'the BA',
  architect: 'architect',
  builder: 'builder',
  reviewer: 'reviewer',
  tester: 'tester',
  writer: 'writer',
};

/** What a stand-in does, in plan-line words. */
const STAND_IN_DOES: Readonly<Record<string, string>> = {
  planner: 'plans',
  tester: 'also tests',
  pre_reviewer: 'also pre-reviews',
  writer: 'writes the docs',
  researcher: 'researches',
  checker: 'checks the facts',
  scout: 'scouts',
  curator: 'curates',
};

export const roleWord = (role: string): string =>
  ROLE_WORDS[role] ?? (getBuiltinRole(role)?.name ?? role.replace(/_/g, ' ')).toLowerCase();

const takerWord = (role: string): string => (role === 'ba' ? 'the BA' : `the ${roleWord(role)}`);

const orList = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`;
const andList = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

/**
 * One line for the plan screen: what the crew leaves out or covers with a stand-in on workflow `def`, or null when the
 * crew needs nothing beyond the workflow's declared fallbacks.
 */
export function crewCoverageLine(
  crew: Pick<CrewPreset, 'name' | 'slots'>,
  def: WorkflowDefinition,
): string | null {
  const hired = new Set(crew.slots.map((s) => s.roleKey as string));
  const cov = crewCoverage(def, hired);
  if (cov.standIns.length === 0 && cov.skipped.length === 0) return null;
  const missing: string[] = [];
  const add = (role: string) => {
    const w = role === 'ba' ? 'BA' : roleWord(role);
    if (!missing.includes(w)) missing.push(w);
  };
  for (const s of cov.skipped) add(s.role);
  for (const s of cov.standIns)
    add(s.declaredFallback && !hired.has(s.declaredFallback) ? s.declaredFallback : s.stageRole);
  const actions = cov.standIns.map(
    (s) =>
      `${takerWord(s.takerRole)} ${STAND_IN_DOES[s.stageRole] ?? `does the ${roleWord(s.stageRole)} step`}`,
  );
  const parts: string[] = [];
  if (cov.skipped.length > 0) parts.push('no design step');
  if (actions.length > 0) parts.push(andList(actions));
  return `${crew.name}: no ${orList(missing)}, so ${parts.join('; ')}.`;
}

/** "a" or "an" before a word. */
export const withArticle = (word: string): string => `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`;
