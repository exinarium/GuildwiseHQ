import { z } from 'zod';
import { AgentDtoSchema } from '../api/agents.ts';

export * from './devops-name.ts';

/**
 * The three preset crews (GW2-01-SPEC section 5): the one definition the server, the web app and the terminal read.
 * The words are the screen words of the 2.0 design set.
 */

export const CREW_IDS = ['solo', 'product', 'full'] as const;
export const CrewIdSchema = z.enum(CREW_IDS);
export type CrewId = z.infer<typeof CrewIdSchema>;

export type CrewRoleKey = 'ba' | 'architect' | 'builder' | 'reviewer' | 'tester' | 'writer';

export interface CrewSlot {
  /** Stable within the preset ('builder2'). */
  slot: string;
  /** A built-in role. */
  roleKey: CrewRoleKey;
  seniority: 'junior' | 'senior';
  /** The name drawn on the boards; used when free in the org, else the next free pool name. */
  name: string;
  initials: string;
  /** Screen words. */
  title: string;
  /** One sentence, screen words. */
  does: string;
}

export interface CrewPreset {
  id: CrewId;
  name: string;
  /** "When to use" (screen words). */
  whenToUse: string;
  /** Shown after `whenToUse` only while the crew is over the plan. */
  overNote?: string;
  /** How many of the crew run at once. */
  seatNeed: number;
  adasPick: boolean;
  slots: readonly CrewSlot[];
}

/** Title and does line of each role of a crew, and of the DevOps engineer that comes with the computer. */
export const CREW_ROLE_LINES = {
  ba: { title: 'Business analyst', does: 'Turns what you say into cards with clear acceptance checks.' },
  architect: {
    title: 'Architect',
    does: 'Chooses how it is built and splits big work into small cards.',
  },
  builder: { title: 'Builder', does: 'Writes the code for one card at a time.' },
  builder2: { title: 'Senior builder', does: 'Takes the harder cards.' },
  reviewer: { title: 'Reviewer', does: 'Reads every change and pushes back.' },
  tester: { title: 'Tester', does: 'Runs the app for real in a browser before you see it.' },
  writer: { title: 'Writer', does: 'Docs, release notes and posts.' },
  devops: {
    title: 'DevOps, comes with {computer}',
    does: 'Looks after this computer: tools, test copies and releases.',
    note: 'Hired automatically.',
  },
} as const;

const L = CREW_ROLE_LINES;

const BA: CrewSlot = {
  slot: 'ba',
  roleKey: 'ba',
  seniority: 'senior',
  name: 'Margaret',
  initials: 'M',
  ...L.ba,
};
const ARCHITECT: CrewSlot = {
  slot: 'architect',
  roleKey: 'architect',
  seniority: 'senior',
  name: 'Olga',
  initials: 'O',
  ...L.architect,
};
const BUILDER: CrewSlot = {
  slot: 'builder',
  roleKey: 'builder',
  seniority: 'junior',
  name: 'Linus',
  initials: 'L',
  ...L.builder,
};
const BUILDER2: CrewSlot = {
  slot: 'builder2',
  roleKey: 'builder',
  seniority: 'senior',
  name: 'Grace',
  initials: 'Gr',
  ...L.builder2,
};
const REVIEWER: CrewSlot = {
  slot: 'reviewer',
  roleKey: 'reviewer',
  seniority: 'senior',
  name: 'Edsger',
  initials: 'E',
  ...L.reviewer,
};
const TESTER: CrewSlot = {
  slot: 'tester',
  roleKey: 'tester',
  seniority: 'junior',
  name: 'Barbara',
  initials: 'B',
  ...L.tester,
};
const WRITER: CrewSlot = {
  slot: 'writer',
  roleKey: 'writer',
  seniority: 'junior',
  name: 'Hopper',
  initials: 'H',
  ...L.writer,
};

export const CREW_PRESETS: readonly CrewPreset[] = [
  {
    id: 'solo',
    name: 'Solo builder',
    whenToUse: 'One builder and a reviewer. For small sites and scripts.',
    seatNeed: 1,
    adasPick: false,
    slots: [BA, BUILDER, REVIEWER],
  },
  {
    id: 'product',
    name: 'Product crew',
    whenToUse: 'Spec, design, build, review, test. The default for an app people will pay for.',
    seatNeed: 3,
    adasPick: true,
    slots: [BA, ARCHITECT, BUILDER, REVIEWER, TESTER],
  },
  {
    id: 'full',
    name: 'Full crew',
    whenToUse: 'Adds a second builder and a writer.',
    overNote: 'Needs more AI capacity than you have connected.',
    seatNeed: 5,
    adasPick: false,
    slots: [BA, ARCHITECT, BUILDER, BUILDER2, REVIEWER, TESTER, WRITER],
  },
];

export const crewPreset = (id: CrewId): CrewPreset => {
  const p = CREW_PRESETS.find((c) => c.id === id);
  if (!p) throw new Error(`unknown crew '${id}'`);
  return p;
};

/** `POST /api/crews/hire`. */
export const HireCrewRequestSchema = z.object({
  crewId: CrewIdSchema,
  /** The project the crew is for: each agent is hired for it and allowed on it only. Omitted: org-wide (Owner and Admins only). */
  projectId: z.uuid().optional(),
  /** Default: the caller's own active computer, connected first. */
  workstationId: z.uuid().optional(),
  acknowledgeUnsandboxed: z.boolean().optional(),
});
export type HireCrewRequest = z.infer<typeof HireCrewRequestSchema>;

export const HireCrewResponseSchema = z.object({
  crewId: CrewIdSchema,
  workstationId: z.uuid(),
  /** In slot order. */
  agents: z.array(AgentDtoSchema),
});
export type HireCrewResponse = z.infer<typeof HireCrewResponseSchema>;

// ── AI plan seats ────────────────────────────────────────────────────────────────────────────────────

/** The AI plan seats as the screens need them. */
export type AiSeats =
  | { state: 'waiting' }
  | { state: 'none' }
  | { state: 'unknown' }
  | { state: 'known'; seats: number; label: string };

export type SeatCheck = 'fits' | 'over' | 'unknown';

/** `over` only when the seat count is known and smaller than the crew's need; never a warning on a guess. */
export function seatCheck(crew: CrewPreset, seats: AiSeats): SeatCheck {
  if (seats.state !== 'known') return 'unknown';
  return crew.seatNeed > seats.seats ? 'over' : 'fits';
}

export * from './capacity.ts';
export * from './staffing.ts';
export * from './sizing.ts';
