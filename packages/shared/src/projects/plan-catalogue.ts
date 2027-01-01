/**
 * The one place the project plan reads the stack catalogue (B1) and the crews (B3) from. The plan never defines a
 * stack or a crew itself: it names them by id, and this file says which ids exist, what they are called, which tools
 * each needs, and which workflow a project built with it starts on.
 */

import { CREW_PRESETS, type CrewId, type CrewPreset } from '../crews/index.ts';
import { STARTERS, type StarterId } from '../stacks/catalogue.ts';
import { BUSINESS_WORKFLOW_KEY } from '../workflows/business.ts';

export interface BuiltWithTool {
  id: string;
  name: string;
}

/** One "Built with" choice: a code starter from the catalogue, or a project with no code. */
export interface BuiltWithOption {
  id: string;
  name: string;
  tag: string;
  why: string;
  whenNot: string;
  /** No code: no repository and nothing to install. */
  noCode: boolean;
  tools: readonly BuiltWithTool[];
  /** Workflow the project starts on; null = the server's default code workflow. */
  workflowKey: string | null;
}

/** Projects with no code (w-10 draws a research project as "No code · research"). */
export const NO_CODE_OPTIONS: readonly BuiltWithOption[] = [
  {
    id: 'no-code-research',
    name: 'No code · research',
    tag: 'Questions answered with sources',
    why: 'Research cards: each one asks a question and comes back with an answer and its sources.',
    whenNot: 'You want an app or a website people can use.',
    noCode: true,
    tools: [],
    workflowKey: 'research',
  },
  {
    id: 'no-code-feed',
    name: 'No code · digest',
    tag: 'A regular digest of what is new',
    why: 'Feed cards collect what is new on a subject and write it up on a schedule.',
    whenNot: 'You want an app or a website people can use.',
    noCode: true,
    tools: [],
    workflowKey: 'feed',
  },
  {
    id: 'no-code-office',
    name: 'No code · office work',
    tag: 'Emails, documents and follow-ups',
    why: 'Office work cards: enquiries, documents and reminders, each approved by you before it goes out.',
    whenNot: 'You want an app or a website people can use.',
    noCode: true,
    tools: [],
    workflowKey: BUSINESS_WORKFLOW_KEY.enquiry,
  },
];

const CODE_OPTIONS: readonly BuiltWithOption[] = STARTERS.map((s) => ({
  id: s.id,
  name: s.name,
  tag: s.tag,
  why: s.why,
  whenNot: s.whenNot,
  noCode: false,
  tools: s.tools.map((t) => ({ id: t.tool, name: t.name })),
  workflowKey: null,
}));

/** Every Built with choice, code starters first (in catalogue order), then the no-code options. */
export const BUILT_WITH_OPTIONS: readonly BuiltWithOption[] = [...CODE_OPTIONS, ...NO_CODE_OPTIONS];

/**
 * A game brought as a web page (APP-4 card 2): the uploaded files are the code, nothing is installed and no starter
 * runs. Found by `builtWithOption` but never listed, so it is only ever chosen for a plan from an upload.
 */
export const WEB_GAME_ID = 'web-game';
export const WEB_GAME_OPTION: BuiltWithOption = {
  id: WEB_GAME_ID,
  name: 'Web game in an app shell',
  tag: 'Your game as an app for iPhone, iPad and Android',
  why: 'Your game is already made as a web page; it is put in an app shell.',
  whenNot: 'You have no game made as a web page yet.',
  noCode: false,
  tools: [],
  workflowKey: null,
};

export function builtWithOption(id: string): BuiltWithOption | undefined {
  return BUILT_WITH_OPTIONS.find((o) => o.id === id) ?? (id === WEB_GAME_ID ? WEB_GAME_OPTION : undefined);
}

/** The tools a project built with `id` needs, in catalogue order. Unknown id: none. */
export function toolsForBuiltWith(id: string): readonly BuiltWithTool[] {
  return builtWithOption(id)?.tools ?? [];
}

export const isStarterId = (id: string): id is StarterId => STARTERS.some((s) => s.id === id);

export const PLAN_CREW_PRESETS: readonly CrewPreset[] = CREW_PRESETS;

export function planCrewPreset(id: string): CrewPreset | undefined {
  return CREW_PRESETS.find((c) => c.id === (id as CrewId));
}
