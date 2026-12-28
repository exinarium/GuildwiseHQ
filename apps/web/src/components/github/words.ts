/** The words of the GitHub access questions (s-06-code "Settings: code hosting"). */
export const GITHUB_ACCESS_WORDS = {
  confirmLine: 'Choose where the team may work',
  confirmHint: 'Until you choose, Guildwise keeps to only repositories it creates, in your personal account.',
  skip: 'Skip for now',
  waiting: (computer: string) => `Getting your GitHub accounts from ${computer}…`,
} as const;
