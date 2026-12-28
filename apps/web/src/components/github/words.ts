/** The words of the GitHub access questions and their summary (s-06-code "Settings: code hosting"). */
export const GITHUB_ACCESS_WORDS = {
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
