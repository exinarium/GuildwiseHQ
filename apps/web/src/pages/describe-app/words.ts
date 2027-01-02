import {
  APP_DRAFT_LIMITS,
  type AppDraftNames,
  approverName,
  CANNOT_DO_YET,
  type JourneyStep,
  type PlanFailure,
} from '@aom/shared';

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
    'Make it live publishes the form and gives you a link people can open. When the journey starts with this form, everyone who fills it in starts the journey.',
  sendsTo: 'Sends data to:',
  cannotDo: CANNOT_DO_YET,
  inDesigner: 'In the designer: change it there',
  live: 'Live',
  liveSubline: 'The form is published and the journey can be started.',
  liveSublineStarts: 'The form is published. Everyone who fills it in starts the journey.',
  liveStartsNote:
    'Each filled-in form starts one run of the journey. The person who fills it in sees only the thank-you text, never the state of the journey.',
  discard: 'Discard draft',
  discardAsk: 'Discard this draft? Nothing was made live, so nothing else is removed.',
  answerRefused: 'That answer was not accepted',
  addStorage: 'Add a storage connection first',
  notChosen: 'Not chosen yet',
  noAddress: 'Address not given yet',
  /** The CEO drafts the app: the name is the one the organization gave its CEO. */
  drafting: (name: string, computer: string) => `${name} is drafting on ${computer}…`,
  asks: (name: string) => `${name} asks:`,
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

const UNIT_WORDS: Record<string, [string, string]> = {
  minutes: ['minute', 'minutes'],
  hours: ['hour', 'hours'],
  days: ['day', 'days'],
  weeks: ['week', 'weeks'],
};
/** "1 day", "2 days", "3 hours". */
export const durationWords = (d: { amount: number; unit: string }): string => {
  const [one, many] = UNIT_WORDS[d.unit] ?? [d.unit, d.unit];
  return `${d.amount} ${d.amount === 1 ? one : many}`;
};

/** The small second line of a journey step: who approves, how long it waits, which workflow, or the address. */
export const stepLine = (s: JourneyStep, names: Pick<AppDraftNames, 'members' | 'workflows'>): string => {
  if (s.kind === 'gate') return approverName(s.approver, names.members);
  if (s.kind === 'wait') {
    if (s.waitFor?.kind === 'form')
      return s.duration ? `Waits for the form, up to ${durationWords(s.duration)}` : 'Waits for the form';
    return s.duration ? `Waits ${durationWords(s.duration)}` : 'Waits until the condition is met';
  }
  if (s.kind === 'workflow')
    return (s.workflowKey && names.workflows.find((w) => w.key === s.workflowKey)?.name) || W.notChosen;
  if (s.kind === 'webhook_call') return s.url ? `${W.sendsTo} ${s.url}` : W.noAddress;
  return stepKindWord(s.kind);
};

export const failureText = (f: PlanFailure | null, computer: string, ceoName: string): string => {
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
      return `${ceoName} is paused. Start ${ceoName} again on the Team page, then try again.`;
    default:
      return 'Drafting did not work. Nothing was created.';
  }
};
