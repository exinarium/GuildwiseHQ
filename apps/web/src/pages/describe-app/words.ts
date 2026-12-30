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
  answered: 'Answered',
  change: 'Change',
  copyLink: 'Copy link',
  copied: 'Copied',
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
  liveSubline: 'The form is published and the journey can be started.',
  discard: 'Discard draft',
  discardAsk: 'Discard this draft? Nothing was made live, so nothing else is removed.',
  answerRefused: 'That answer was not accepted',
  addStorage: 'Add a storage connection first',
  limits: APP_DRAFT_LIMITS,
} as const;

const FIELD_TYPES: Record<string, string> = {
  short_text: 'Short text',
  long_text: 'Long text',
  number: 'Number',
  date: 'Date',
  dropdown: 'Dropdown',
  radio: 'Choose one',
  checkbox: 'Tick boxes',
  file: 'File',
  email: 'Email',
  phone: 'Phone',
};
const STEP_KINDS: Record<string, string> = {
  workflow: 'Workflow',
  wait: 'Wait',
  gate: 'Approval',
  webhook_call: 'Web hook',
  pr_review: 'PR review',
};
const DRAFT_STATES: Record<string, string> = {
  drafting: 'Drafting',
  question: 'Needs your answer',
  ready: 'Draft',
  failed: 'Failed',
  live: 'Live',
};
const words = (t: string) => {
  const w = t.replace(/_/g, ' ');
  return w.charAt(0).toUpperCase() + w.slice(1);
};
export const fieldTypeWord = (t: string): string => FIELD_TYPES[t] ?? words(t);
export const stepKindWord = (k: string): string => STEP_KINDS[k] ?? words(k);
export const draftStateWord = (s: string): string => DRAFT_STATES[s] ?? words(s);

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
