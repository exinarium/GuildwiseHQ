import type { SetupHome, SetupState } from '../../lib/service-home.ts';

export const SETUP_LIVES_IN_WORDS = {
  title: { code: 'Code hosting', ai: 'AI accounts' } satisfies Record<SetupHome, string>,
  badge: {
    connected: 'Connected',
    not_connected: 'Not connected',
    attention: 'Needs attention',
    unknown: 'Not reported yet',
  } satisfies Record<SetupState, string>,
  open: { code: 'Open Code hosting', ai: 'Open AI accounts' } satisfies Record<SetupHome, string>,
};

/** The one status line of a block. */
export function setupLine(state: SetupState, names: string[]): string {
  if (state === 'attention') return `Needs attention: ${names.join(', ')}.`;
  if (state === 'connected') return `Connected: ${names.join(', ')}.`;
  if (state === 'not_connected') return 'Not connected.';
  return 'Not reported yet.';
}

export const livesIn = (home: SetupHome): string =>
  `Set up, changed and disconnected in Settings, ${SETUP_LIVES_IN_WORDS.title[home]}.`;
