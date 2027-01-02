/**
 * Every sentence of the Game files part and of Add files (S5), for a person who does not write code: it speaks of your
 * game and your files, never of how the team keeps them (a test scans this file for such words).
 */
import type {
  GameFileAddKind,
  GameFileNotAdded,
  GameFileVersionKind,
  GameFileVersionState,
} from '@aom/shared';

export const GF_TITLE = 'Game files';
export const GF_LEAD = 'The files of your game, newest first.';
export const GF_KIND: Record<GameFileVersionKind, string> = {
  first: 'First upload',
  replace: 'A newer version of the whole game',
  add: 'Extra pictures and sounds',
};
export const GF_FILES = (n: number) => (n === 1 ? '1 file' : `${n} files`);
export const GF_STATE: Record<GameFileVersionState, string> = {
  adding: 'Being added',
  added: 'Added',
  not_added: 'Could not be added',
};
export const GF_REASON: Record<GameFileNotAdded, string> = {
  files_changed: 'Your files changed on the way. Add them again.',
  files_gone: 'Your files were no longer here. Add them again.',
  stopped: 'The team stopped adding these files.',
  failed: 'Something went wrong while adding your files. Add them again.',
};
export const GF_SEE_WORK = "See the team's work";
export const GF_ADD = 'Add files';
export const GF_BUSY = 'Your last files are still being added.';

export const GF_DIALOG_TITLE = 'Add files';
export const GF_CHOOSE = 'What are you adding?';
export const GF_CHOICE: Record<GameFileAddKind, { title: string; line: string }> = {
  replace: {
    title: 'A newer version of the whole game',
    line: 'All the files of the game. Files that are not in it any more are taken out.',
  },
  add: { title: 'Extra pictures and sounds', line: 'Only new or changed files. Nothing is taken out.' },
};
export const GF_NEXT = 'Next';
export const GF_LOOKING = 'Looking at your files…';
export const GF_NEW = (n: number) => `New (${n})`;
export const GF_CHANGED = (n: number) => `Changed (${n})`;
export const GF_REMOVED = (n: number) => `Taken out (${n})`;
export const GF_SAME = (n: number) =>
  n === 1 ? '1 file is the same as before.' : `${n} files are the same as before.`;
export const GF_MORE = (n: number) => `and ${n} more`;
export const GF_NOTHING = 'Nothing new: these are the same files as last time. Nothing was sent.';
export const GF_SEND = 'Send to the team';
export const GF_CANCEL = 'Cancel';
export const GF_CLOSE = 'Close';
export const GF_DONE = 'Sent. The team is adding your files.';
export const GF_CHANGED_MEANWHILE = 'Your game changed since this list was made. Look at the list again.';
export const GF_FAILED = 'Your files could not be sent. Try again.';
