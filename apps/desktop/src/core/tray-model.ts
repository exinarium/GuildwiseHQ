import type { ServiceState } from './service.ts';
import { WORDS } from './words.ts';

export type TrayAction = 'open' | 'start' | 'stop' | 'update' | 'quit';

export interface TrayItem {
  label: string;
  action?: TrayAction;
  enabled: boolean;
  separator?: boolean;
}

export interface TrayModel {
  icon: 'running' | 'stopped' | 'failed' | 'not-installed';
  tooltip: string;
  items: TrayItem[];
}

export function stateWords(s: ServiceState): string {
  switch (s.state) {
    case 'running':
    case 'connecting':
      return WORDS.running;
    case 'stopped':
      return WORDS.stopped;
    case 'failed':
      return WORDS.failed;
    case 'not-installed':
      return WORDS.notInstalled;
  }
}

/** The tray (Windows, Linux) or menu bar (macOS) item: state, Open, Start or Stop, Restart to update when ready, Quit. */
export function trayModel(s: ServiceState, updateReady = false): TrayModel {
  const words = stateWords(s);
  const icon = s.state === 'connecting' ? 'running' : s.state;
  const runs = s.state === 'running' || s.state === 'connecting';
  return {
    icon,
    tooltip: `Guildwise: ${words}`,
    items: [
      { label: words, enabled: false },
      { label: WORDS.open, action: 'open', enabled: true },
      runs
        ? { label: WORDS.stop, action: 'stop', enabled: true }
        : { label: WORDS.start, action: 'start', enabled: s.state !== 'not-installed' },
      { label: '', enabled: false, separator: true },
      ...(updateReady ? [{ label: WORDS.restartToUpdate, action: 'update' as const, enabled: true }] : []),
      { label: WORDS.quit, action: 'quit', enabled: true },
    ],
  };
}
