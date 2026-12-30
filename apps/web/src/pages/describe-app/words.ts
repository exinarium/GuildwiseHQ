import { APP_DRAFT_LIMITS, CANNOT_DO_YET, type PlanFailure } from '@aom/shared';

/** The words of Describe an app. */
export const W = {
  askTitle: 'What should the app do?',
  askLead:
    'Say it like you would to a colleague. Guildwise drafts the form, the journey, who does what, and the cards. You change anything before it goes live.',
  ideaLabel: 'Your idea',
  tryLabel: 'Try:',
  template: 'Start from a template',
  draftIt: 'Draft the app',
  note: 'Guildwise asks before it guesses, and it never gets more authority than it was given.',
  button: 'Describe an app',
  draftsTitle: 'Your drafts',
  noComputer: 'No computer of yours is online. Connect one first.',
  subline: 'Generated from your description. Nothing is live yet.',
  needsAnswer: 'Needs your answer',
  tweak: 'Tweak',
  tweakHint: 'Change the draft with one more sentence.',
  openInDesigner: 'Open in designer',
  makeLive: 'Make it live',
  makeLiveNote:
    'Make it live also publishes the form, which gets a link people can open, and the journey can then be started.',
  sendsTo: 'Sends data to:',
  cannotDo: CANNOT_DO_YET,
  inDesigner: 'In the designer: change it there',
  live: 'Live',
  addStorage: 'Add a storage connection first',
  limits: APP_DRAFT_LIMITS,
} as const;

export const failureText = (f: PlanFailure | null, computer: string): string => {
  switch (f) {
    case 'offline':
      return `${computer} is offline. Your description is saved.`;
    case 'signed_out':
      return `The AI sign-in on ${computer} has expired.`;
    case 'bad_output':
      return 'The answer could not be used. Nothing was created.';
    case 'timeout':
      return 'Drafting took too long. Nothing was created.';
    case 'outdated':
      return `The Guildwise app on ${computer} is too old to draft an app. Update it first.`;
    case 'usage_limit':
      return 'The AI plan has reached its limit. Try again later.';
    case 'ada_paused':
      return 'Ada is paused. Resume her to draft.';
    default:
      return 'Drafting did not work. Nothing was created.';
  }
};
