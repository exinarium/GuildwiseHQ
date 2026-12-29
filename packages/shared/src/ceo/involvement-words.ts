import { DEFAULT_CEO_NAME, withCeoName } from './ceo-name.ts';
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
    line: "What DevOps asks to do on your computers outside your team's private space. Each computer's safety settings still apply.",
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
  noCeo: 'Ada is being set up.',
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
  governed: 'Set by your involvement level',
  governedLink: 'Go to the switch',
  resetKeepsGoverned: "Rows set by your involvement level keep the level's value.",
  savedAdaDecides: (label: string) => `Saved. Ada now decides: ${label}.`,
  savedAskMe: (label: string) => `Saved. Ada now asks you first: ${label}.`,
  savedGoWithOn: 'Saved. Ada now goes with her recommendations.',
  savedGoWithOff: 'Saved. Ada now waits for you on her recommendations.',
  savedLevel: (level: string) => `Saved. You are on ${level}.`,
  undo: 'Undo',
} as const;

/**
 * The words of "How involved do you want to be?" (GW2-07 section 1, boards inv-01 and inv-02). One object for the web
 * page, the desktop app, the terminal installer and Settings > Ada, so the words cannot drift. Level titles and kind
 * labels are read from the objects above, never copied.
 */
export const INVOLVEMENT_WORDS = {
  question: 'How involved do you want to be?',
  subline: 'You can change this at any time in Settings > Ada.',
  mostStartHere: 'Most people start here',
  levels: {
    hands_off: {
      title: INVOLVEMENT_LEVEL_WORDS.hands_off.title,
      line: 'Ada and the team decide everything except what only you can do. You get a daily report and can undo.',
      help: "You say what to build and when it goes live. Ada answers the team's questions, approves designs, finishes and merges work, fixes broken tests and handles your computers' requests. Each morning her report lists what she decided for you, and you can correct anything.",
    },
    check_ins: {
      title: INVOLVEMENT_LEVEL_WORDS.check_ins.title,
      line: 'Like hands-off, but Ada asks you first about the kinds of decision you pick.',
      help: "Pick what still comes to you, for example production releases, new roles or the design of large and risky cards. Everything else runs like hands-off and shows in Ada's daily report.",
    },
    hands_on: {
      title: INVOLVEMENT_LEVEL_WORDS.hands_on.title,
      line: 'Guildwise asks you as it does today. Ada handles only what you have already let her handle.',
      help: 'Nothing changes from how Guildwise works now. Use the switches below or Settings > Ada to hand single things over.',
    },
  } satisfies Record<InvolvementLevel, { title: string; line: string; help: string }>,
  asksYouAbout: 'Ada asks you about:',
  nothingAsked: 'Nothing: Ada decides everything except what is always yours.',
  change: 'Change what comes to you',
  ada: 'Ada',
  askMe: 'Ask me',
  goWithRecommendations: 'Go with your recommendations',
  goWithRecommendationsLine: 'Ada follows her own recommendation when a decision has one, and reports it.',
  neverAsked: 'Never asked at Check-ins: CI, tests, pins, rebases and merges.',
  alwaysYours: 'Always yours',
  alwaysYoursNote: 'whatever you choose',
  alwaysYoursLines: [
    'Secrets, sign-ins and provider keys',
    'Billing and budgets',
    'Who is in your organization and what they may do',
    'This choice itself',
    'Deleting projects or data',
    'Releases to your live site, unless you hand them to Ada',
  ],
  continue: 'Continue',
  done: 'Done',
  /** Undrawn (not on the boards). */
  notNow: 'Not now',
  /** Undrawn. */
  saving: 'Saving',
  /** Undrawn. */
  failed: 'Could not save your choice. Try again.',
  /** One short line per kind for the setup sheet (inv-02); `sensitive_code` is undrawn. */
  kindLines: {
    design_approval: 'Designs for large and risky cards.',
    finish_without: 'Finish anyway, or keep the card open.',
    budget_extension: 'More attempts for a card that used its budget.',
    environment_problem: 'Broken test setups: mark fixed or send DevOps.',
    card_cancel: 'Stop a card that is no longer needed.',
    hiring: 'New roles and hiring.',
    devops_outside: 'DevOps work outside a card.',
    recipe_approval: 'Steps of a release recipe.',
    release_test: 'Releases to your test environment.',
    release_production: 'Releases to your live site.',
    sensitive_code: 'Changes to sign-in, permissions, secrets, data or billing.',
  } satisfies Record<InvolvementKind, string>,
  /** GW2-07 8.1, boards inv-01 and inv-01s: the DevOps-requests offer on the computer being set up. */
  devopsOffer: {
    /** inv-01; `computer` is "this PC" on Windows, else "this computer". */
    callout: (levelTitle: string, computer: string): string =>
      `Because you chose ${levelTitle}, DevOps on ${computer} starts what the website asks without asking you, inside the private space and within ${computer}'s safety settings.`,
    /** 8.1: the note on row 2 in the 12-settings preview. */
    because: (levelTitle: string): string => `Because you chose ${levelTitle}`,
    auto: 'Start without asking',
    ask: 'Ask me first',
    /** inv-01s. */
    strictNote:
      'This computer is set to Strict, so DevOps still asks you here before working outside the private space. Ada can only recommend. Change it in Safety settings.',
    strictSub: "The stricter of the organization's choice and this computer's safety settings always wins.",
    /** Undrawn: shown when the owner chose "Ask me first" in the preview. */
    closed: (computer: string): string => `DevOps on ${computer} asks you first.`,
    /** Undrawn: the window ended before the answer arrived. */
    tooLate: (computer: string): string =>
      `DevOps on ${computer} still asks you first. Change it in Safety settings with your approval passkey.`,
    /** Undrawn (terminal). */
    terminalChoice: '1) Start without asking  2) Ask me first',
  },
  /** The line shown once a level is stored (the question is never asked again). */
  setLine: (level: InvolvementLevel, orgName: string, ceoName: string = DEFAULT_CEO_NAME): string =>
    `Involvement: ${INVOLVEMENT_LEVEL_WORDS[level].title} (set for ${orgName}). ${withCeoName('Change in Settings > Ada.', ceoName)}`,
  kindLabel: Object.fromEntries(
    Object.entries(INVOLVEMENT_KIND_WORDS).map(([k, v]) => [k, v.label]),
  ) as Record<InvolvementKind, string>,
};
