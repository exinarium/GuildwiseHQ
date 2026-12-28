import type { DeskDecision } from '@aom/shared';

/**
 * Desk words. The drawn ones are verbatim from board w-08 and the prototype; the rest are not drawn on any board and are
 * pending the owner's confirmation.
 */
export const DESK_WORDS = {
  // drawn (w-04 to w-08, p-02, p-03, prototype)
  sub: 'Decisions that are yours. Everything else, the team handles.',
  subPhone: 'Decisions that are yours.',
  waiting: (n: number) => `${n} waiting`,
  all: (n: number) => `All ${n}`,
  emptyTitle: 'Nothing needs you',
  emptyNoProject: 'Decisions from your team will appear here once a project is running.',
  emptyPhone: 'The team is working. New decisions reach your phone.',
  emptyDesk: 'The team is working. New decisions reach your Desk.',
  seeWhatYouDecided: 'See what you decided',
  history: 'History',
  historyTitle: 'What you decided',
  historyEmpty: 'Nothing yet.',
  // not drawn: pending owner confirmation
  noRecommendation: 'Ada has no recommendation for this one.',
  /** A step that waits for an approval on a computer, when nobody recommends a choice. */
  holdNoRecommendation: 'Nobody recommends a choice for this step.',
  holdWhatItDoes: (what: string, card: string | null, computer: string | null): string =>
    `What it does: ${what}${card ? ` for ${card}` : ''}${computer ? ` on ${computer}` : ''}.`,
  holdNothingRuns: (computer: string | null): string =>
    `Nothing runs until you approve it on ${computer ?? 'the computer'}.`,
  previous: 'Previous',
  next: 'Next',
  showMore: 'Show more',
  systemAsker: 'Guildwise',
  /** The decision via Ada: who decided when the name is not known, and the link to the owner's message. */
  ownerFallback: 'the owner',
  viaAdaMessage: 'Open the message',
  /** The decision from the owner's watch: the watch it came from. */
  fromWatch: (deviceLabel: string): string => `on ${deviceLabel}`,
} as const;

/** Not drawn: pending owner confirmation. An answered question shows its answer instead. */
export const DECISION_WORDS: Record<Exclude<DeskDecision, 'answered'>, string> = {
  approved: 'Approved',
  rejected: 'Not now',
  acknowledged: 'Noted',
  dismissed: 'Dismissed',
};
