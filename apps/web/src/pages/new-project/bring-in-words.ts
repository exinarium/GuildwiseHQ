/**
 * Every word of "bring in existing code" on `/new`, kept in one place. "A repository I already have" is drawn on np-01;
 * the rest is proposed from the drawn vocabulary (the owner was asked to confirm it), so a change is one edit here.
 */
import { type InspectFailure, sentenceStart } from '@aom/shared';

export const B_TILE = 'I already have code';
export const B_PICKER_TITLE = 'Which repository?';
/** `devops`: the computer's DevOps engineer by name, or "the DevOps engineer" (`devopsNameOr`); so for every B_ text. */
export const B_PICKER_LEAD = (computer: string, devops: string) =>
  `${sentenceStart(devops)} reads it on ${computer}. Nothing is changed and nothing is installed until you start the project.`;
export const B_HAVE = 'A repository I already have';
export const B_ON_COMPUTER = (computer: string) => `On ${computer}`;
export const B_PASTE = 'Paste its address';
export const B_ADDRESS_PLACEHOLDER = 'https://github.com/your-name/your-repository';
export const B_READ = 'Read it';
export const B_NOTHING_TO_LIST =
  'No repositories to show yet. Paste the address of one, or connect your code first.';
export const B_BACK = 'Back';
export const B_TRY_AGAIN = 'Try again';
export const B_OPEN_CODE_HOSTING = 'Open Settings, Code hosting';

export const B_WAITING = (repo: string, devops: string) => `${sentenceStart(devops)} is reading ${repo}`;
export const B_STEP_GET = 'Get the code';
export const B_STEP_WORK_OUT = 'Work out what it is built with';
export const B_STEP_TOOLS = (computer: string) => `Check which tools are on ${computer}`;

export const B_NOT_RECOGNISED = (devops: string) =>
  `${sentenceStart(devops)} did not recognise what this is built with. Nothing is guessed: choose it yourself, or start and let the team find out.`;
export const B_NOT_RECOGNISED_SHORT = 'Not recognised';
export const B_FOUND = 'Found in your repository';
export const B_INSTALLED = 'Installed';
export const B_MISSING = 'Not installed';

export const B_FAILED = (repo: string, devops: string) => `${sentenceStart(devops)} could not read ${repo}`;

export function failureLine(
  code: InspectFailure,
  computer: string,
  message: string | null,
  devops: string,
): string {
  switch (code) {
    case 'not_found':
      return `The repository does not exist, or ${computer} cannot see it. Check the address.`;
    case 'no_access':
      return `${computer} has no access to this repository. Connect your code, or ask its owner for access.`;
    case 'outside_limit':
      return 'This repository is outside where the team may work. Change that in Settings, Code hosting.';
    case 'empty':
      return 'The repository is empty, so there is nothing to read yet.';
    case 'no_local_clone':
      return `That folder is no longer on ${computer}.`;
    case 'offline':
      return `${computer} is offline. ${sentenceStart(devops)} reads the repository there, so it has to be on.`;
    case 'outdated':
      return `The Guildwise app on ${computer} is too old for this. It updates itself; try again in a few minutes.`;
    case 'bad_answer':
      return message ?? `Something went wrong on ${computer}. Nothing was changed.`;
    default:
      return 'Getting the code stopped before it finished. Nothing was changed.';
  }
}
export const B_FROM_REPO = (repo: string) => `Read from ${repo}`;
