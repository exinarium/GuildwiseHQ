import type { InvolvementKind, InvolvementLevel } from './involvement-schema.ts';

/**
 * Every screen word of the involvement levels (GW2-07 sections 1, 2, 4.1, 7.2, 8.2 and 13) in one place, for Settings > Ada
 * and the setup. Words marked `not drawn` are not in the boards and wait for the owner's wording. Type-only imports: the
 * schema file reads its labels from here, so this file must not import it at run time.
 */

export const INVOLVEMENT_QUESTION = 'How involved do you want to be?';
export const INVOLVEMENT_QUESTION_SUB = 'You can change this at any time in Settings > Ada.';
export const INVOLVEMENT_PAGE_TITLE = 'Ada';
export const INVOLVEMENT_PAGE_SUB = 'What Ada does on her own, what she asks you first, and her limits.';

export const INVOLVEMENT_LEVEL_WORDS: Record<
  InvolvementLevel,
  { title: string; line: string; help: string }
> = {
  hands_off: {
    title: 'Hands-off',
    line: 'Ada and the team decide everything except what only you can do. You get a daily report and can undo.',
    help: "You say what to build and when it goes live. Ada answers the team's questions, approves designs, finishes and merges work, fixes broken tests and handles your computers' requests. Each morning her report lists what she decided for you, and you can correct anything.",
  },
  check_ins: {
    title: 'Check-ins',
    line: 'Like hands-off, but Ada asks you first about the kinds of decision you pick.',
    help: "Pick what still comes to you, for example production releases, new roles or the design of large and risky cards. Everything else runs like hands-off and shows in Ada's daily report.",
  },
  hands_on: {
    title: 'Hands-on',
    line: 'Guildwise asks you as it does today. Ada handles only what you have already let her handle.',
    help: 'Nothing changes from how Guildwise works now. Use the switches below or Settings > Ada to hand single things over.',
  },
};

/** An organization without a stored level reads as Hands-on (GW2-07 7.3). */
export const INVOLVEMENT_EXISTING_ORG_LINE = 'This is how Guildwise has worked for you so far.';

export const INVOLVEMENT_VALUE_WORDS = { ada: 'Ada decides', owner: 'Ask me' } as const;
export const INVOLVEMENT_CHANGED_BY_YOU = 'Changed by you';

export const INVOLVEMENT_KIND_WORDS: Record<InvolvementKind, { label: string; line: string }> = {
  design_approval: {
    label: 'Design approval',
    line: 'Designs the design gate stops: large cards and cards that touch sign-in, permissions, secrets, data or billing.',
  },
  finish_without: {
    label: 'Finish without a requirement',
    line: 'A card is done except for a requirement that cannot be met. Finish it anyway, or keep it open.',
  },
  budget_extension: {
    label: 'More attempts for a stuck card',
    line: 'A card used its build and review budget and Ada already gave it 3 extensions.',
  },
  environment_problem: {
    label: 'Environment problems',
    line: 'A broken test database, a full disk, a missing tool: mark it fixed or send DevOps.',
  },
  card_cancel: {
    label: 'Cancel a card',
    line: 'Stop a card that is no longer needed. Cancelling more than 3 at once stays yours.',
  },
  hiring: {
    label: 'Hiring and new roles',
    line: 'New roles and ways of working, and letting a team member go. Ada already hires within her limits at every level.',
  },
  devops_outside: {
    label: 'DevOps work outside the private space',
    line: "What DevOps asks to do on your computers outside the agents' private space. Each computer's safety settings still apply.",
  },
  recipe_approval: {
    label: 'Release steps (recipes)',
    line: 'New or changed release steps and test containers that need the internet.',
  },
  release_test: {
    label: 'Release to test',
    line: 'Put a finished version on a test or staging site.',
  },
  release_production: {
    label: 'Release to production',
    line: 'Put a version on your live site, or publish a release (version, change list, tag).',
  },
  // not drawn: the proposal of GW2-07 section 2, adopted with the owner's answer to open question 3.
  sensitive_code: {
    label: 'Changes to sensitive code',
    line: 'Merging a card that touches sign-in, permissions, secrets, data or billing (owner approval for high-risk cards).',
  },
};

export const INVOLVEMENT_KINDS_TITLE = 'What comes to you';
export const INVOLVEMENT_KINDS_SUB =
  'Ada asks you first about "Ask me". Everything else is in her daily report.';

export const INVOLVEMENT_GO_WITH = {
  title: 'Go with your recommendations',
  line: 'When Ada would only suggest something, she does it instead of waiting for you. Everything she does this way is in her daily report, where you can correct it.',
  // not drawn
  confirmTitle: "Go with Ada's recommendations?",
  confirmExtra: 'She never does this for what can\'t be undone or what you set to "Ask me".',
  confirmLabel: 'Turn on',
} as const;

export const INVOLVEMENT_ALWAYS_YOURS_TITLE = 'Always yours';
export const INVOLVEMENT_ALWAYS_YOURS_SUB = 'No level or switch can hand these to Ada.';
/** The rows drawn on board inv-03. The sixth line of section 1 is shown by "Release to production". */
export const INVOLVEMENT_ALWAYS_YOURS: readonly string[] = [
  'Secrets, sign-ins and provider keys',
  'Billing and budgets',
  'Who is in your organization and what they may do',
  'This choice itself',
  'Deleting projects or data',
];
export const INVOLVEMENT_ALWAYS_YOURS_ROW = 'Always yours';
export const INVOLVEMENT_RELEASE_LINE = 'Releases to your live site, unless you hand them to Ada';

export const INVOLVEMENT_TEAM_NOTE =
  'Never asked at Hands-off and Check-ins: red CI, flaky tests, pin bumps, rebases and merges into the working branch. The team handles them; Ada\'s daily report lists them under "Handled by the team".';

export const INVOLVEMENT_GLOSSARY = {
  level: 'how much comes to you: Hands-off, Check-ins or Hands-on.',
  whatComesToYou: 'the kinds of decision you can keep ("Ask me") or leave to Ada ("Ada decides").',
  goWith: "Ada acts on what she would have suggested, except what can't be undone and what you keep.",
  decidedForYou: "the part of Ada's daily report that lists what she decided in your place.",
  handledByTheTeam:
    'the part of the report that lists CI, test and merge problems the team fixed without asking you.',
  alwaysYours: 'things no level or switch can hand to Ada.',
} as const;

/** The level-change sheet (GW2-07 7.2, board inv-05). */
export const INVOLVEMENT_SHEET = {
  title: (level: string) => `Change to ${level}?`,
  handsOnLine: 'Guildwise will ask you as it does today.', // not drawn
  nowAsk: 'These now ask you:',
  nowAskExtra: 'Red CI, flaky tests, pin bumps, rebases and merges', // not drawn
  nowDecides: 'Ada will decide these without asking you:', // not drawn
  goWithOn: '"Go with your recommendations" turns on.', // not drawn
  releaseStays: 'Release to production stays yours.', // not drawn
  stay: 'These stay as you set them:',
  keep: 'You handed these to Ada yourself. Keep them?',
  closing: "Ada's past decisions and the rules you taught her stay as they are.",
  confirm: (level: string) => `Change to ${level}`,
  cancel: 'Cancel',
} as const;

/** Words not drawn in GW2-07 (section 5.8 of the build design). */
export const INVOLVEMENT_EXTRA = {
  readOnly: 'Only the owner can change how involved you are. You can read it here.',
  memberTitle: "Ada's settings are for owners and admins",
  memberLine: 'Ask the owner if something Ada does needs to change.',
  memberBack: 'Back to Settings',
  noCeo: 'Your CEO is being set up.',
  switchConfirmTitle: 'Let Ada decide this on her own?',
  switchConfirmLine:
    'From now on Ada decides this without asking you. Each decision is in her daily report, where you can correct it.',
  switchConfirm: 'Let Ada decide',
  back: 'Back',
  handToAda: 'Hand to Ada...',
  changeHandOver: 'Change...',
  seeWhatAdaDid: 'See what Ada did',
  authorityPointer: 'How much comes to you, and what Ada decides for you, is set in Settings > Ada.',
  authorityLink: 'Open Settings > Ada',
  savedAdaDecides: (label: string) => `Saved. Ada now decides: ${label}.`,
  savedAskMe: (label: string) => `Saved. Ada now asks you first: ${label}.`,
  savedGoWithOn: 'Saved. Ada now goes with her recommendations.',
  savedGoWithOff: 'Saved. Ada now waits for you on her recommendations.',
  savedLevel: (level: string) => `Saved. You are on ${level}.`,
  undo: 'Undo',
} as const;
