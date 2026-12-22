import {
  INVOLVEMENT_KIND_LABEL,
  INVOLVEMENT_LABEL,
  type InvolvementKind,
  type InvolvementLevel,
} from './involvement-schema.ts';

/**
 * The words of "How involved do you want to be?" (GW2-07 section 1, boards inv-01 and inv-02). One object for the web
 * page, the desktop app, the terminal installer and Settings > Ada, so the words cannot drift. Level titles and kind
 * labels are read from the schema file, never copied.
 */
export const INVOLVEMENT_WORDS = {
  question: 'How involved do you want to be?',
  subline: 'You can change this at any time in Settings > Ada.',
  mostStartHere: 'Most people start here',
  levels: {
    hands_off: {
      title: INVOLVEMENT_LABEL.hands_off,
      line: 'Ada and the team decide everything except what only you can do. You get a daily report and can undo.',
      help: "You say what to build and when it goes live. Ada answers the team's questions, approves designs, finishes and merges work, fixes broken tests and handles your computers' requests. Each morning her report lists what she decided for you, and you can correct anything.",
    },
    check_ins: {
      title: INVOLVEMENT_LABEL.check_ins,
      line: 'Like hands-off, but Ada asks you first about the kinds of decision you pick.',
      help: "Pick what still comes to you, for example production releases, new roles or the design of large and risky cards. Everything else runs like hands-off and shows in Ada's daily report.",
    },
    hands_on: {
      title: INVOLVEMENT_LABEL.hands_on,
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
  /** The line shown once a level is stored (the question is never asked again). */
  setLine: (level: InvolvementLevel, orgName: string): string =>
    `Involvement: ${INVOLVEMENT_LABEL[level]} (set for ${orgName}). Change in Settings > Ada.`,
  kindLabel: INVOLVEMENT_KIND_LABEL,
};
