import { expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { runEmail } from '../support/env.ts';

// The setup page while "Start a test copy" waits for the computer's environment: the sentence names tool, version and
// computer, and its button opens the exact Desk item; a failed copy shows the failing step and its last lines.
const OWNER = {
  email: runEmail('testcopywaiter'),
  name: 'E2E Copy Waiter',
  password: 'testcopywaiter-password-12345',
};
const JOB_ID = '7a1f0c52-3b0e-4f62-9a55-0d6f8e2b1c10';
const DESK_ID = '4c9d7e21-8a3b-4d15-b6f0-2e5a9c3d7b44';
const NOW = '2027-01-02T10:00:00.000Z';
const TEXT = "Waiting for your yes: install Node.js 22.23.5 on Pieter's Mac";
const KEYS = ['project', 'repository', 'tools', 'starter', 'commit', 'testcopy', 'crew', 'handover'] as const;

const step = (key: (typeof KEYS)[number], i: number, over: Record<string, unknown> = {}) => ({
  key,
  position: i + 1,
  state: i < 5 ? 'done' : 'waiting',
  attempt: 1,
  title: key,
  subtitle: '',
  mono: false,
  notApplicable: false,
  canRetry: false,
  canSkip: false,
  updatedAt: NOW,
  ...over,
});

const jobWith = (testcopy: Record<string, unknown>, orgId: string) => ({
  id: JOB_ID,
  orgId,
  projectId: '0b7e3a44-1c52-4e9a-8d31-5f6a7b8c9d01',
  projectKey: 'WAIT',
  projectName: 'Waiting project',
  state: 'running',
  startedAt: NOW,
  doneCount: 5,
  computer: "Pieter's Mac",
  steps: KEYS.map((k, i) => step(k, i, k === 'testcopy' ? testcopy : {})),
});

test.describe.configure({ mode: 'serial' });
let orgId = '';
let page: Page;
test.beforeAll(async ({ browser }) => {
  await inviteAndAccept(undefined as never, OWNER);
  const api = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await api.get('/api/org')).json()).id as string;
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

const open = async (testcopy: Record<string, unknown>) => {
  await page.route(`**/api/bootstrap-jobs/${JOB_ID}`, (route) =>
    route.fulfill({ json: jobWith(testcopy, orgId) }),
  );
  await page.goto(`/new/${JOB_ID}`);
};
const overflows = () =>
  page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

for (const width of [375, 1280]) {
  test(`at ${width} px the waiting test copy names the tool and computer and its button opens that Desk item`, async () => {
    await page.setViewportSize({ width, height: 900 });
    await open({
      state: 'running',
      needsYou: { kind: 'desk', count: 1, deskItemId: DESK_ID, text: TEXT },
    });
    const row = page.getByTestId('bootstrap-step-testcopy');
    await expect(row).toHaveAttribute('data-state', 'running');
    await expect(page.getByTestId('bootstrap-waiting-testcopy')).toContainText(TEXT);
    await expect(row.getByTestId('bootstrap-error')).toHaveCount(0);
    const button = page.getByTestId('bootstrap-desk-item-testcopy');
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute('href', `/desk/${DESK_ID}`);
    expect(await overflows(), 'no sideways scrolling').toBe(false);
    await button.click();
    await expect(page).toHaveURL(new RegExp(`/desk/${DESK_ID}$`));
  });

  test(`at ${width} px a failed test copy shows the failing step and its last lines`, async () => {
    await page.setViewportSize({ width, height: 900 });
    await open({
      state: 'failed',
      canRetry: true,
      canSkip: true,
      error: {
        code: 'start_failed',
        title: 'The test copy did not start.',
        body: 'The dependency install failed.',
        output: {
          reason: 'Install the dependencies ended with exit 127',
          lines: ['sh: 1: npm: not found', 'exit 127'],
        },
      },
    });
    await expect(page.getByTestId('bootstrap-error')).toContainText(
      'Install the dependencies ended with exit 127',
    );
    const out = page.getByTestId('bootstrap-error-output');
    await expect(out).toContainText('sh: 1: npm: not found');
    await expect(page.getByTestId('bootstrap-retry-testcopy')).toBeVisible();
    expect(await overflows(), 'no sideways scrolling').toBe(false);
  });
}
