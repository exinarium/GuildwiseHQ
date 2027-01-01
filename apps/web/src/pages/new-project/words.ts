/**
 * Every word on the new-project plan screen (`/new`). The drawn words come from boards np-01 to np-05, p-10 and p-11
 * and the prototype, as written. The words for states the boards do not draw (the question, the failures, the field
 * messages) are kept together at the end so they can be changed in one place.
 */
import type { PlanFailure, PlanStartingPoint } from '@aom/shared';
import { DEFAULT_CEO_NAME, PLAN_KEY_INVALID, PLAN_NAME_REQUIRED, withCeoName } from '@aom/shared';

// ---------------------------------------------------------------- drawn (np-01 / p-10)
export const W_TITLE = 'What do you want to build?';
export const W_LEAD =
  'One sentence is enough. Ada, your chief of staff, drafts the plan: what it is built with, who works on it and what they need. You check it before anything starts.';
export const W_SAMPLE =
  'A booking site for my dog-grooming salon, with text reminders and a deposit at booking.';
export const W_DRAFT = 'Draft the plan';
export const W_START_FROM = 'Or start from';
export const W_TILES: Record<PlanStartingPoint, string> = {
  website: 'A website',
  online_shop: 'An online shop',
  phone_app: 'A phone app',
  web_app: 'A web app',
  api: 'An API',
  automation: 'An automation',
  research: 'Research, no code',
  office_work: 'Office work, no code',
};

// ---------------------------------------------------------------- drawn (np-02 to np-05 / p-11)
export const W_SAVE_CLOSE = 'Save and close';
export const W_PLAN_FOR = (name: string) => `Here is the plan for ${name}`;
export const W_EDIT = 'Edit';
export const W_BUILT_WITH = 'Built with';
export const W_CODE_LIVES = 'Code lives in';
export const W_TEAM = 'Team';
export const W_TOOLS = (computer: string) => `Tools to install on ${computer}`;
export const W_WHERE = 'Where it runs';
export const W_CHANGE = 'Change';
export const W_CLOSE = 'Close';
export const W_ADAS_PICK = 'Ada’s pick';
export const W_KNOW_WHAT = 'I know what I want';
export const W_FIRST_CARDS = 'First cards';
export const W_CARDS_HINT = (analyst: string) =>
  `${analyst} writes these out in full and asks you when something is unclear.`;
export const W_START = 'Start the project';
export const W_START_HINT = 'About 3 minutes. You can keep using this computer.';
export const W_ITEMS = (names: string, n: number) => `${names} · ${n} items`;
export const W_TRUSTED = 'Trusted list';
/** `devops`: the computer's DevOps engineer by name, or "the DevOps engineer" (`devopsNameOr`). */
export const W_TOOLS_HINT = (computer: string, devops: string) =>
  `Installed inside the agents’ private space on ${computer}, not on your own account. Later, when an agent needs something else, ${devops} asks you on the Desk.`;
export const W_RUNS_SUMMARY = (computer: string) =>
  `A test copy on ${computer} now. A live site when you are ready.`;
export const W_RUNS_DETAIL = (devops: string) =>
  `Every card gets its own test copy, so you can click through the change before you approve it. Going live is a separate decision: ${devops} will offer two or three places to host it with their costs, when the first version is ready.`;
export const W_REPO_NEW_SUMMARY = (path: string) => `New private repository, ${path}`;
export const W_REPO_LOCAL_SUMMARY = (computer: string) => `On ${computer} for now`;
export const W_REPO_EXISTING_SUMMARY = 'An existing repository';
export const W_REPO_NEW = 'A new private repository';
export const W_REPO_NEW_LINE = 'Created for you on GitHub, with the starter app as its first commit.';
export const W_REPO_EXISTING = 'A repository I already have';
export const W_REPO_EXISTING_LINE = 'Pick from the ones you shared with Guildwise.';
export const W_REPO_LOCAL = (computer: string) => `Keep it on ${computer} for now`;
export const W_REPO_LOCAL_LINE = 'No GitHub needed. Move it there later with its history.';

// ---------------------------------------------------------------- waiting (prototype)
export const W_DRAFTING = 'Ada is drafting the plan';
export const W_STEP_READ = 'Reading what you asked for';
export const W_STEP_CHECK = (computer: string) => `Checking what ${computer} can run`;
export const W_STEP_CHOOSE = 'Choosing a stack and a team that fits your AI plan';

// ---------------------------------------------------------------- not drawn (kept together)
export const W_STARTER_TILE = 'Start from a stack';
export const W_STARTER_TITLE = 'Which stack?';
export const W_STARTER_LEAD =
  'Pick one from the catalogue. The plan is filled in from it, and you can change any part of it before anything starts.';
export const W_FROM_STARTER = (name: string) => `Started from ${name}`;
export const W_ANSWER_LABEL = 'Your answer';
export const W_TRY_AGAIN = 'Try again';
export const W_CANNOT_REACH = (computer: string, ceoName: string = DEFAULT_CEO_NAME) =>
  `${ceoName} could not reach ${computer}.`;
export const W_CANNOT_DRAFT = 'Ada could not draft the plan.';
export const W_ADA_PAUSED = 'Ada is paused.';

export function failureWords(
  code: PlanFailure,
  computer: string,
  offlineSince: string | null,
  ceoName: string = DEFAULT_CEO_NAME,
): { headline: string; line: string } {
  const cannotDraft = withCeoName(W_CANNOT_DRAFT, ceoName);
  switch (code) {
    case 'offline':
      return {
        headline: W_CANNOT_REACH(computer, ceoName),
        line: offlineSince
          ? `${computer} is offline since ${new Date(offlineSince).toLocaleString()}. Your sentence is saved.`
          : `${computer} is offline. Your sentence is saved.`,
      };
    case 'outdated':
      return {
        headline: W_CANNOT_REACH(computer, ceoName),
        line: `The Guildwise app on ${computer} needs an update first.`,
      };
    case 'signed_out':
      return { headline: cannotDraft, line: `The AI sign-in on ${computer} has expired.` };
    case 'usage_limit':
      return { headline: cannotDraft, line: 'Your AI plan has reached its limit for now.' };
    case 'bad_output':
      return { headline: cannotDraft, line: 'Her answer was not a complete plan, so nothing is shown.' };
    case 'ada_paused':
      return {
        headline: withCeoName(W_ADA_PAUSED, ceoName),
        line: 'Start her again on the Team page, then try again.',
      };
    default:
      return { headline: cannotDraft, line: `Something went wrong on ${computer}. Nothing was created.` };
  }
}

export const W_NAME = 'Project name';
export const W_KEY = 'Key';
export const W_NAME_REQUIRED = PLAN_NAME_REQUIRED;
export const W_KEY_INVALID = PLAN_KEY_INVALID;
export const W_KEY_TAKEN = 'This key is already used by another project.';
export const W_NO_REPO = 'No repository needed';
export const W_NOTHING_TO_INSTALL = 'Nothing to install';
export const W_SECRET = 'Remove the password or key from the text.';
export const W_REPO_ADDRESS = 'Repository address';
export const W_CARD_TITLE = 'Title';
export const W_CARD_DESCRIPTION = 'Description';
export const W_ADD_CARD = 'Add a card';
export const W_REMOVE_CARD = 'Remove';
export const W_THIS_COMPUTER = 'this computer';
export const W_DISCARD = 'Throw away this plan';

// ---------------------------------------------------------------- Projects empty state (w-11)
export const W_EMPTY_TITLE = 'No projects yet';
export const W_EMPTY_LINE =
  'Describe what you want in a sentence. Ada picks what it is built with, hires the team and installs the tools.';
export const W_EMPTY_ACTION = 'Start your first project';

// ---------------------------------------------------------------- the old form, and a Member on /new
export const W_FILL_FORM = 'Fill in the form yourself';
export const W_MEMBER_TITLE = 'Starting a project is for Owners and Admins';
export const W_MEMBER_LINE = 'Ask an Owner or Admin of the organization to start one.';
