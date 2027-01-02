/**
 * The words of the crew screens. The first group is as drawn on boards np-04, w-16 and w-17 (GW2-01-SPEC section 4);
 * the second group is not drawn and waits for the owner's confirmation. Change a word here, nowhere else.
 */

// ── drawn ──────────────────────────────────────────────────────────────────────────────────────────
export const ADAS_PICK = 'Ada’s pick';
export const OVER_PLAN_CHIP = 'More than your plan runs at once';
export const OVER_PLAN_SUMMARY = ' · more than your plan runs at once';
export const AI_PLAN_TITLE = 'Your AI plan';
export const AGENTS_AT_ONCE = (n: number) => `${n} agents at once`;
export const FITS_PLAN = (label: string) => `Fits your ${label} plan. No extra AI charge from Guildwise.`;
export const CREW_WANTS = (need: number) =>
  `This crew wants ${need}. With your plan they take turns, so it is slower, not more expensive.`;
export const DEVOPS_TITLE = (computer: string) => `DevOps, comes with ${computer}`;
export const DEVOPS_DOES = 'Looks after this computer: tools, test copies and releases.';
export const DEVOPS_NOTE = 'Hired automatically.';
export const crewSummaryText = (crewName: string, agents: number, devops: string) =>
  `${crewName}: ${agents} agents and ${devops}`;
export const EMPTY_TITLE = 'So far it is you and Ada';
export const EMPTY_TEXT =
  'You do not need to work out who to hire. Start a project and Ada proposes the team it needs, sized to your AI plan.';
export const EMPTY_ACTION = 'Start a project';
export const NO_AI_ROW = 'Sign in to your AI';
export const NO_COMPUTER_ROW = 'Connect this computer';
export const DO_THIS = 'Do this';

// ── not drawn: proposed, waiting for the owner ────────────────────────────────────────────────────────
export const HIRE_CREW = 'Hire a crew';
export const HIRE_THE_CREW = 'Hire the crew';
export const CREW_DIALOG_HELP = 'Pick a crew. Names, models and the computer are chosen for you.';
export const PICK_CREW_LABEL = 'Crew';
export const PROJECT_LABEL = 'Project';
export const ANY_PROJECT = 'Any project';
export const PICK_A_PROJECT = 'Pick a project';
export const SEATS_UNKNOWN_VALUE = 'Not known yet';
export const SEATS_UNKNOWN_TEXT =
  'Guildwise could not read how many agents your plan runs at once, so no warning is shown.';
export const FITS_AI_PLAN = 'Fits your AI plan. No extra AI charge from Guildwise.';
export const UNSANDBOXED_ACK = (computer: string) =>
  `I understand these agents run without a private space on ${computer}`;

// ── plan screen: people per role ──────────────────────────────────────────────────────────────────────
export const DOCS_SWITCH = 'Docs: a writer keeps the docs up to date';
export const BELOW_MINIMUM = 'Fewer than this workflow needs: ';
export const REUSED_ON_TEAM = (name: string) => `${name} (already on your team)`;
export const REUSED_EVERYWHERE = (name: string) => `${name} (works on every project)`;
export const ROLE_NEW = (names: readonly string[]) => `new: ${names.join(', ')}`;
export const CREW_COUNT_SUMMARY = (team: number, devops: string) =>
  `${team} ${team === 1 ? 'person' : 'people'} and ${devops}`;
