/**
 * The words of the Team page and the hire sheet. The first group is as drawn on boards w-16 to w-18 and p-08
 * (GW2-01-SPEC section 4); the second group is not drawn and waits for the owner's confirmation. Change a word here,
 * nowhere else.
 */
export {
  DEVOPS_DOES,
  DEVOPS_NOTE,
  DO_THIS,
  EMPTY_ACTION,
  EMPTY_TEXT,
  EMPTY_TITLE,
  NO_AI_ROW,
  NO_COMPUTER_ROW,
  SEATS_UNKNOWN_TEXT,
  SEATS_UNKNOWN_VALUE,
} from '../crew/words.ts';

// ── drawn ──────────────────────────────────────────────────────────────────────────────────────────
export const TEAM_TITLE = 'Team';
export const TEAM_SUB = 'Your team: each agent with a role, limits and a log of everything it did.';
export const HIRE = 'Hire';
export const ADA_NOBODY = 'Ada suggests: nobody else yet';
export const adaFits = (project: string) =>
  `This crew fits ${project}. I will say when a card waits too long for someone.`;
export const ADA_TESTER = 'Ada suggests: a second tester';
export const HIRE_A_TESTER = 'Hire a tester';
export const CAPACITY_LABEL = 'AI PLAN CAPACITY';
export const seatsBusy = (busy: number, seats: number) => `${busy} of ${seats} seats busy`;
export const takeTurns = (agents: number, seats: number) => `${agents} agents take turns on ${seats} seats.`;
export const ADD_AI_ACCOUNT = 'Add an AI account';
export const FOR_MORE_AT_ONCE = ' for more at once.';
export const CEO_TITLE = 'Chief of staff';
export const CEO_DOES = 'Plans the week, routes work, decides what she is allowed to and asks you the rest.';
export const PLANNING = 'Planning the week';
export const VERBS: Record<string, string> = {
  ba: 'Writing',
  architect: 'Designing',
  builder: 'Building',
  reviewer: 'Reviewing',
  tester: 'Testing',
  writer: 'Writing',
};
export const waitingFor = (ref: string) => `Waiting for ${ref}`;
export const waitingOnYou = (ref: string) => `Waiting on you, ${ref}`;
export const FREE = 'Free';
export const SHEET_TITLE = 'Hire an agent';
export const ROLE = 'Role';
export const NAME = 'Name';
export const WORKS_ON = 'Works on';
export const ALL_PROJECTS = 'All projects';
export const MORE_SUMMARY = 'Model, effort, computer';
export const MORE_HINT =
  'Ada picks these: balanced model, on the least busy computer. Change them here if you want to.';
export const SHIELD =
  'A new agent may read and change code in its projects, inside the private space. It cannot merge, release, spend or install tools without you.';
export const NO_CHARGE = 'No extra charge. Shares your AI plan.';
export const CANCEL = 'Cancel';
export const joinedAs = (name: string, role: string) => `${name} joined as ${role}.`;

// ── not drawn: proposed, waiting for the owner ────────────────────────────────────────────────────────
export const MANAGE = 'Manage the team';
export const roomForMore = (n: number) => `Room for ${n} more at once. No extra AI charge from Guildwise.`;
export const AT_LIMIT = 'At the limit of your AI plan';
export const resetsAt = (t: string) => `Work goes on by itself when it resets at ${t}.`;
export const RESETS_UNKNOWN = 'Work goes on by itself when it resets.';
export const someLimited = (t: string) => `One AI account is at its limit until ${t}.`;
export const testerWait = (names: string) =>
  `Cards are waiting for ${names}. A junior tester would clear the queue.`;
export const YOUR_TESTERS = 'your testers';
export const FITS_PROJECTS =
  'This team fits your projects. I will say when a card waits too long for someone.';
export const OPEN_ON_DESK = 'Open on the Desk';
export const SUGGESTION_FAILED = 'Ada’s suggestion could not load.';
export const WORKING = 'Working';
export const workingOn = (ref: string) => `Working on ${ref}`;
export const PAUSED = 'Paused';
export const PAUSED_BY_ADA = 'Paused by Ada';
export const COMPUTER_OFFLINE = 'Computer offline';
export const NEEDS_COMPUTER = 'Needs a new computer';
export const ANY_PROJECT = 'Any project';
export const MORE_ROLES = 'More roles';
export const LOADING_TEAM = 'Loading the team';
export const NO_PROJECT_PICK = 'Pick at least one project, or allow any project';

// ── rename the CEO (owner only) ─────────────────────────────────────────────────────────────────────
export const RENAME = 'Rename';
export const renameTitle = (name: string) => `Rename ${name}`;
export const RENAME_TEXT =
  'New messages and texts use the new name. What was written before keeps the name it had.';
export const RENAME_LABEL = 'New name';
export const RENAME_SAVE = 'Save';
export const RENAME_CANCEL = 'Cancel';
