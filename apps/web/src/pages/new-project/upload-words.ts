/**
 * Every word of starting a project from a game made as a web page (APP-4 card 2, screens S3 and S4). The person does
 * not write code: the texts speak of "your game" and "where it is kept", never of the tools underneath.
 */

export const U_START_TITLE = 'Make it an app';
export const U_SHAPE_LEGEND = 'How should we make your games?';
export const U_PER_GAME = (n: number) => `Start ${n} projects`;
export const U_PER_GAME_LINE = 'One project for each game';
export const U_ONE_APP = 'It is one app';
export const U_ONE_APP_LINE = (n: number) => `One app that holds all ${n} games`;
export const U_TEXT_LABEL = 'Anything to add about your game? (you can leave this empty)';
export const U_DRAFT = 'Draft the plan';
export const U_NO_PAGE = 'Add a start page (index.html) to go on.';
export const U_LATER_GAMES = (i: number, n: number, title: string) =>
  `Game ${i} of ${n}: ${title}. The next game gets its own plan after you start this one.`;

export const U_YOUR_GAME = 'Your game';
export const U_KEPT_TITLE = 'Where your game is kept';
export const U_KEPT_HERE = (computer: string) => `On ${computer}`;
export const U_KEPT_HERE_LINE =
  'Kept safe on this computer. You can put it in your private GitHub later; nothing is lost.';
export const U_KEPT_GITHUB = 'In your private GitHub';
export const U_KEPT_GITHUB_LINE = 'Only you and the people you invite can see it.';
export const U_AGE_TITLE = 'For ages';
export const U_AGE_HINT = 'Pick the age the game is made for.';
export const U_AGES: Record<string, string> = {
  '5_under': '5 and under',
  '6_8': '6 to 8',
  '9_11': '9 to 11',
};
export const U_BUILT_WITH = 'Built with: Web game in an app shell · For: iPhone, iPad and Android';
export const U_NEXT_GAME = (title: string) => `Next: plan ${title}`;

/** The server's refusals for this flow, in plain words. */
export const U_ERRORS: Record<string, string> = {
  upload_changed:
    'Your game files changed since they were checked. Nothing was created. Check your game again.',
  upload_not_found: 'Your game files are no longer here. Add your game again.',
  age_band_needed: 'Pick the age the game is made for.',
  upload_used: 'Your game is already being made into a project. Start a new one to add files.',
  upload_game_started: 'A project was already started from this game.',
};
