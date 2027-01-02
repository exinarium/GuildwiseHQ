/**
 * The starter "capacitor-web-game": every text file it writes (relative path → text). The native android/ and ios/
 * folders are made afterwards by the pinned Capacitor CLI. Nothing here runs at import.
 */
import type { CreateStep } from '../../catalogue.ts';
import { CONFIG_FILES } from './config.ts';
import { WEB_GAME_PLAYBOOK } from './docs.ts';
import { PROJECT_PLAYBOOK_PATH } from './pins.ts';
import { SCRIPT_FILES } from './scripts.ts';
import { SHELL_FILES } from './shell.ts';
import { STORE_CHECK_FILES } from './store-check.ts';
import { TEST_FILES } from './tests.ts';

export const CAPACITOR_WEB_GAME_FILES: Readonly<Record<string, string>> = {
  ...CONFIG_FILES,
  ...SHELL_FILES,
  ...SCRIPT_FILES,
  ...TEST_FILES,
  ...STORE_CHECK_FILES,
  [PROJECT_PLAYBOOK_PATH]: WEB_GAME_PLAYBOOK,
};

/** The files as write steps: .gitignore first (so nothing installed is ever committed), then the rest by path. */
export function webGameWriteSteps(): CreateStep[] {
  const paths = Object.keys(CAPACITOR_WEB_GAME_FILES).sort((a, b) =>
    a === '.gitignore' ? -1 : b === '.gitignore' ? 1 : a.localeCompare(b),
  );
  return paths.map((path) => ({ kind: 'write', path, text: CAPACITOR_WEB_GAME_FILES[path] as string }));
}

/** The Capacitor CLI runs with its telemetry off, every time. */
export const CAP_ENV = { CAP_TELEMETRY_DISABLED: '1', CI: '1' } as const;

export * from './pins.ts';
export { WEB_GAME_CSP } from './scripts.ts';
export { SHELL_SCRIPT_ORDER } from './shell.ts';
export * from './store-rules.ts';
