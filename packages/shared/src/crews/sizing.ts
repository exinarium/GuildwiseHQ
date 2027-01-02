import { getBuiltinRole } from '../roles/builtin.ts';
import type { WorkflowCardView } from '../workflows/resolve.ts';
import type { WorkflowDefinition } from '../workflows/schema.ts';
import { simulatePath } from '../workflows/simulate.ts';
import type { AiSeats, CrewPreset } from './index.ts';
import { roleWord, switchCombinations, workflowSwitches } from './staffing.ts';

/**
 * How many people each role of a new project gets: the minimum the project workflow needs, the proposal the plan
 * starts from, and how many of them can work at the same time. The plan, the setup and Ada's hiring checks read it
 * from here.
 */

/** Plan schema cap per role (not Ada's limit). */
export const PLAN_MAX_PER_ROLE = 5;
/** Roles that get a second person when two or more first cards can run side by side. */
export const PLAN_PARALLEL_ROLES: readonly string[] = ['builder', 'researcher'];
/** A card waits this long for a role whose people are all busy (with room to spare): add one. */
export const GROW_WAIT_MINUTES = 30;
/** One reviewer holds this many cards ... */
export const GROW_HOLD_CARDS = 2;
/** ... for this long: add one. */
export const GROW_HOLD_MINUTES = 15;
/** A person already in the organization is reused for a new project while their busy share is below this. */
export const REUSE_MAX_BUSY_SHARE = 0.5;

export interface CrewRole {
  roleKey: string;
  count: number;
  reason: string;
}

export interface CrewSizingInput {
  workflow: Pick<WorkflowDefinition, 'stages' | 'initialStage'> & { defaults?: { designNeeded?: boolean } };
  docs: boolean;
  /** First cards that can run side by side (plan first cards have no order yet: all of them). */
  parallelFirstCards: number;
}

/** The order roles are listed in. Roles not named here follow in first-seen order. */
export const CREW_ROLE_ORDER: readonly string[] = [
  'ba',
  'planner',
  'architect',
  'builder',
  'researcher',
  'pre_reviewer',
  'reviewer',
  'checker',
  'tester',
  'writer',
  'scout',
  'curator',
];

/** Switches fixed while the minimum is worked out; every other switch takes both values. */
const FIXED_SWITCHES = (docs: boolean): Record<string, boolean> => ({
  docsNeeded: docs,
  designReview: false,
  investigationOnly: false,
});

const REASONS: Readonly<Record<string, string>> = {
  ba: 'Turns what you say into cards and closes each one.',
  planner: 'Looks at each card first and plans the work.',
  architect: 'Designs each card before it is built.',
  builder: 'Builds one card at a time.',
  researcher: 'Researches one question at a time.',
  pre_reviewer: 'Checks each change first for the basics.',
  reviewer: 'Reviews each change after the pre-review: a second pair of eyes.',
  checker: 'Checks the facts and sources of each answer.',
  tester: 'Runs each change in a browser before you see it.',
  writer: 'Writes the docs, because docs are on.',
  scout: 'Finds what is new on the subject.',
  curator: 'Picks the best of it and writes it up.',
};

const PARALLEL_REASONS: Readonly<Record<string, (n: number) => string>> = {
  builder: (n) => `Your ${n} first cards can be built side by side.`,
  researcher: (n) => `Your ${n} first questions can be researched side by side.`,
};

const sortRoles = (roles: CrewRole[]): CrewRole[] => {
  const rank = (k: string) => {
    const i = CREW_ROLE_ORDER.indexOf(k);
    return i < 0 ? CREW_ROLE_ORDER.length : i;
  };
  return roles
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r.roleKey) - rank(b.r.roleKey) || a.i - b.i)
    .map((x) => x.r);
};

/** One line saying why a role is on the crew, for `count` people. */
export function roleReason(roleKey: string, count: number, stageLabels: readonly string[] = []): string {
  if (count >= 2 && PARALLEL_REASONS[roleKey]) return PARALLEL_REASONS[roleKey](count);
  if (REASONS[roleKey]) return REASONS[roleKey];
  if (stageLabels.length > 0) return `Does the ${stageLabels.join(' and ')} step.`;
  return `Does the ${roleWord(roleKey)} work.`;
}

/**
 * The roles the workflow needs, one person each, with the reason, in CREW_ROLE_ORDER: the own role of every agent
 * stage that is active on some path (no stand-ins), never DevOps (hired with the computer), always the BA (files and
 * closes every card).
 */
export function crewMinimum(i: Pick<CrewSizingInput, 'workflow' | 'docs'>): CrewRole[] {
  const def = i.workflow;
  const fixed = FIXED_SWITCHES(i.docs);
  const defaults: Record<string, boolean> = {};
  if (typeof def.defaults?.designNeeded === 'boolean') defaults.designNeeded = def.defaults.designNeeded;
  const free = workflowSwitches(def).filter((f) => !(f in fixed) && !(f in defaults));
  const labels = new Map<string, string[]>();
  const seen: string[] = [];
  for (const combo of switchCombinations(free)) {
    const card = { ...defaults, ...combo, ...fixed } as WorkflowCardView;
    for (const step of simulatePath(def, card).steps) {
      if (step.skipped) continue;
      const stage = def.stages.find((s) => s.id === step.stageId);
      if (!stage || stage.kind !== 'agent' || !stage.claimRole || stage.claimRole === 'devops') continue;
      if (!seen.includes(stage.claimRole)) seen.push(stage.claimRole);
      const l = labels.get(stage.claimRole) ?? [];
      if (!l.includes(stage.label)) l.push(stage.label);
      labels.set(stage.claimRole, l);
    }
  }
  if (!seen.includes('ba')) seen.unshift('ba');
  return sortRoles(
    seen.map((roleKey) => ({ roleKey, count: 1, reason: roleReason(roleKey, 1, labels.get(roleKey)) })),
  );
}

/** The server's proposal: the minimum plus a second builder (or researcher) when 2+ first cards run side by side. */
export function proposeCrew(i: CrewSizingInput): CrewRole[] {
  const n = Math.max(1, Math.min(2, Math.floor(i.parallelFirstCards)));
  return crewMinimum(i).map((r) =>
    PLAN_PARALLEL_ROLES.includes(r.roleKey) && n > r.count
      ? { roleKey: r.roleKey, count: n, reason: roleReason(r.roleKey, i.parallelFirstCards) }
      : r,
  );
}

const clampCount = (n: number): number => Math.max(0, Math.min(PLAN_MAX_PER_ROLE, Math.floor(n)));

/**
 * Ada's roles raised to the proposal: never below it, built-in roles only (unknown ones dropped), counts capped at
 * PLAN_MAX_PER_ROLE. Extra roles Ada names stay with her count and reason.
 */
export function raiseToProposal(
  ada: readonly CrewRole[] | undefined,
  proposal: readonly CrewRole[],
): CrewRole[] {
  const out: CrewRole[] = proposal.map((p) => ({ ...p }));
  for (const a of ada ?? []) {
    if (!getBuiltinRole(a.roleKey) || a.roleKey === 'devops' || a.roleKey === 'ceo') continue;
    const count = clampCount(a.count);
    const reason = a.reason.trim();
    const have = out.find((r) => r.roleKey === a.roleKey);
    if (!have) {
      if (count > 0) out.push({ roleKey: a.roleKey, count, reason: reason || roleReason(a.roleKey, count) });
      continue;
    }
    if (count > have.count) {
      have.count = count;
      have.reason = reason || roleReason(a.roleKey, count);
    }
  }
  return sortRoles(out);
}

/** Roles below the minimum (the owner may go below it; the plan shows a warning). */
export function belowMinimum(
  roles: readonly Pick<CrewRole, 'roleKey' | 'count'>[],
  min: readonly Pick<CrewRole, 'roleKey' | 'count'>[],
): Array<{ roleKey: string; min: number; have: number }> {
  const out: Array<{ roleKey: string; min: number; have: number }> = [];
  for (const m of min) {
    const have = roles.find((r) => r.roleKey === m.roleKey)?.count ?? 0;
    if (have < m.count) out.push({ roleKey: m.roleKey, min: m.count, have });
  }
  return out;
}

/** A preset as counts per role, in slot order: the template for plans made before counts existed. */
export function presetRoles(p: Pick<CrewPreset, 'slots'>): CrewRole[] {
  const out: CrewRole[] = [];
  for (const s of p.slots) {
    const have = out.find((r) => r.roleKey === s.roleKey);
    if (have) {
      have.count += 1;
      have.reason = roleReason(s.roleKey, have.count);
    } else out.push({ roleKey: s.roleKey, count: 1, reason: roleReason(s.roleKey, 1) });
  }
  return out;
}

/** People on a crew of counts. */
export const crewTeamSize = (roles: readonly Pick<CrewRole, 'count'>[]): number =>
  roles.reduce((n, r) => n + Math.max(0, r.count), 0);

export interface CrewCapacity {
  /** `fits`: all can work at once; `turns`: the team is bigger than that; `unknown`: neither limit is known. */
  state: 'fits' | 'turns' | 'unknown';
  /** How many can work at the same time; null when not known. */
  atOnce: number | null;
  team: number;
}

/**
 * How many of a team can work at the same time: the smaller of the known AI plan seats and the computer's shift
 * limit (`runnerSlots`, null = not known or unlimited).
 */
export function crewCapacity(team: number, seats: AiSeats, runnerSlots: number | null): CrewCapacity {
  const limits: number[] = [];
  if (seats.state === 'known') limits.push(seats.seats);
  if (runnerSlots !== null && runnerSlots > 0) limits.push(runnerSlots);
  if (limits.length === 0) return { state: 'unknown', atOnce: null, team };
  const atOnce = Math.min(...limits);
  return { state: team > atOnce ? 'turns' : 'fits', atOnce, team };
}

/** "N people can work at the same time on <computer> and your AI plan." */
export const CAN_WORK_AT_ONCE = (n: number, computer: string): string =>
  `${n} ${n === 1 ? 'person' : 'people'} can work at the same time on ${computer} and your AI plan.`;

/** "Your team has N people, so they take turns. It is slower, not more expensive." */
export const TAKE_TURNS = (team: number): string =>
  `Your team has ${team} people, so they take turns. It is slower, not more expensive.`;

/** Workability line when the pre-reviewer is kept off the final review while the other reviewers are busy. */
export const OTHER_REVIEWER_WAIT =
  'Waits for the other reviewer: the pre-reviewer does not do the final review.';

/** Card note when one reviewer does both the pre-review and the final review. */
export const SAME_REVIEWER_NOTE =
  'Pre-review and review done by the same person: only one reviewer on the team.';
