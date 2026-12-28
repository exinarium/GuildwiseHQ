import type { GitHubAccessRefusal } from '@aom/shared';
import { WAIT_WORDS } from '../health/words.ts';

/** Why a computer did not take a GitHub access change, in plain words (never the computer's own error text). */
const ACCESS_REFUSED: Record<GitHubAccessRefusal, (computer: string) => string> = {
  not_connected: (c) => `GitHub is not connected on ${c}. Connect it again, then try again.`,
  unknown_owner: (c) => `${c} cannot create repositories in that account. Choose another one.`,
  unreadable: (c) => `${c} could not read its GitHub settings, so it changed nothing.`,
  unsupported: (c) => `${c} needs a newer Guildwise to change GitHub access.`,
  other: (c) => WAIT_WORDS.notTaken(c),
};

/** The words of the GitHub access questions and their summary (s-06-code "Settings: code hosting"). */
export const GITHUB_ACCESS_WORDS = {
  accessRefused: (computer: string, code: GitHubAccessRefusal) => ACCESS_REFUSED[code](computer),
  confirmLine: 'Choose where the team may work',
  confirmHint: 'Until you choose, Guildwise keeps to only repositories it creates, in your personal account.',
  skip: 'Skip for now',
  waiting: (computer: string) => `Getting your GitHub accounts from ${computer}…`,
  keepsTo: 'Guildwise keeps to',
  newRepos: 'New repositories',
  newReposValue: (owner: string) => `Private, in ${owner}`,
  commitsAs: 'Commits appear as',
  keys: 'Keys',
  keysNone: 'None.',
  change: 'Change',
  signedIn: (computer: string) => `Signed in on ${computer} with GitHub’s own sign-in tool.`,
} as const;
