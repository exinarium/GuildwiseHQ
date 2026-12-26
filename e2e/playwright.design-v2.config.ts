import { defineConfig, devices } from '@playwright/test';

/**
 * The 2.0 design prototype (docs/design/v2/GW2-prototype.html) opened over file:// with every non-file request aborted.
 * `pnpm exec playwright test -c playwright.design-v2.config.ts` (from e2e/). No app, no server, no network.
 */
export default defineConfig({
  testDir: './tests',
  testMatch: 'design-v2-prototype.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'] },
  projects: [{ name: 'design-v2-prototype' }],
});
