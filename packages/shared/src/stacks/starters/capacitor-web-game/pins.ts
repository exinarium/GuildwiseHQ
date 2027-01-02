/** The exact versions the starter writes into package.json, with the registry date they were checked against. */
export interface WebGamePin {
  package: string;
  version: string;
  /** Publication date on the npm registry (YYYY-MM-DD). */
  publishedAt: string;
  role: 'dependency' | 'devDependency';
}

/** The day the pins were checked against the repository's minimum release age (one day). */
export const WEB_GAME_PINS_CHECKED = '2027-01-01';

/** pnpm's minimumReleaseAge in minutes, written into the project's pnpm-workspace.yaml. */
export const WEB_GAME_MIN_RELEASE_AGE_MINUTES = 1440;

export const WEB_GAME_PNPM_VERSION = '12.30.1';

/**
 * The Capacitor 9 CLI needs Node.js 24 or newer, so this starter pins its own Node.js (an LTS release, out since
 * 2026-11-30). It is written into .nvmrc and engines.node, which the runner reads to install it.
 */
export const WEB_GAME_NODE_VERSION = '24.23.0';
export const WEB_GAME_NODE_PUBLISHED = '2026-11-30';

export const CAPACITOR_WEB_GAME_PINS: readonly WebGamePin[] = [
  { package: '@capacitor/android', version: '9.2.1', publishedAt: '2026-12-22', role: 'dependency' },
  { package: '@capacitor/app', version: '9.0.3', publishedAt: '2026-12-21', role: 'dependency' },
  { package: '@capacitor/core', version: '9.2.1', publishedAt: '2026-12-22', role: 'dependency' },
  { package: '@capacitor/ios', version: '9.2.1', publishedAt: '2026-12-22', role: 'dependency' },
  { package: '@capacitor/preferences', version: '9.0.3', publishedAt: '2026-12-21', role: 'dependency' },
  { package: '@biomejs/biome', version: '2.6.6', publishedAt: '2026-11-06', role: 'devDependency' },
  { package: '@capacitor/cli', version: '9.2.1', publishedAt: '2026-12-22', role: 'devDependency' },
  { package: '@playwright/test', version: '1.65.0', publishedAt: '2026-11-05', role: 'devDependency' },
];

/** Where the builder playbook lives in this repository and in each project made from the starter. */
export const PLAYBOOK_PATH = 'docs/WEB-GAME-APP-PLAYBOOK.md';
export const PROJECT_PLAYBOOK_PATH = 'docs/PLAYBOOK.md';
