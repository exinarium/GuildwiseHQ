/**
 * Every word of "I already have it as a web page" on `/new` (docs/investigations/APP-4 section 10, screens S1 to S3),
 * kept in one place for a person who does not write code. The refusal sentences come from the server (@aom/shared).
 */

export const G_TILE = 'I already have it as a web page';
export const G_TILE_LINE = 'A game or page you made, as one HTML file, a folder or a zip.';

export const G_DROP_TITLE = 'Drop your game here';
export const G_DROP_LEAD =
  'One HTML file, a folder, or a zip. Pictures, sounds, scripts and styles are all fine. Up to 20 MB per file.';
export const G_CHOOSE_FILES = 'Choose files';
export const G_CHOOSE_FOLDER = 'Choose a folder';
export const G_PHONE_HELP =
  'On iPhone: in Files, press and hold the folder, tap Compress, then pick the zip.';
export const G_LOOKING = 'Looking at your files…';
export const G_NOTHING_KEPT = 'None of these files could be kept.';
export const G_TRY_AGAIN = 'Try again';
export const G_BACK = 'Back';
export const G_STATE = {
  waiting: 'Waiting',
  sending: 'Sending…',
  done: 'Done',
  refused: 'Not kept',
} as const;

export const G_FROM = (page: string) => `from ${page}`;
export const G_GAMES = (n: number) => `We found ${n} games`;
export const G_FOUND = 'Found';
export const G_NEEDS_LOOK = 'Needs a look';
export const G_LEFT_OUT = 'Left out';
export const G_NOTHING_FOUND = 'No files were kept yet.';
export const G_SAVES = 'Remembers progress on the device';
export const G_SYSTEM_FILES = (n: number) => `${n} system ${n === 1 ? 'file' : 'files'} your computer adds`;
export const G_GROUP_WORDS: Record<string, [string, string]> = {
  picture: ['picture', 'pictures'],
  sound: ['sound', 'sounds'],
  script: ['script', 'scripts'],
  style: ['style sheet', 'style sheets'],
  page: ['page', 'pages'],
  data: ['data file', 'data files'],
  font: ['font', 'fonts'],
  video: ['video', 'videos'],
};
export const G_NEXT_TITLE = 'What comes next';
export const G_NEXT =
  'Nothing has been created yet. Next, Guildwise will turn these files into a project and an app for iPhone, iPad and Android. That step is coming soon. Your files are kept privately for 14 days; only you can see them.';
export const G_ADD_MORE = 'Add more files';
export const G_START_OVER = 'Start over';
