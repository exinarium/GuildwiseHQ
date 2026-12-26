import { expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q } from '../support/db.ts';
import { ADMIN, paths, REVMGR } from '../support/env.ts';

// "What the regression runs": a project that never set it gets the defaults (E2E on, Docker on, hosted/units/desktop off);
// the owner changes it and the change is recorded with who and when; a plain manager is refused.
test.describe.configure({ mode: 'serial' });

let projectId: string;
const url = () => `/api/projects/${projectId}/regression-scope`;
const events = async () =>
  Number(
    (
      await q<{ n: string }>(
        `SELECT count(*) AS n FROM events WHERE type='ProjectRegressionScopeSet' AND payload->>'projectId'=$1`,
        [projectId],
      )
    )[0]?.n,
  );

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const proj = await admin.post('/api/projects', { data: { key: 'RGS', name: 'Regression scope project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  const add = await admin.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
});

test('a project that never set it stores nothing and the panel shows the defaults', async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const row = (await q('SELECT regression_scope FROM projects WHERE id=$1', [projectId]))[0];
  expect(row).toMatchObject({ regression_scope: null });

  const page = await (await browser.newContext({ storageState: await admin.storageState() })).newPage();
  await page.goto(`/projects/${projectId}/settings`);
  await expect(page.getByRole('heading', { name: 'What the regression runs' })).toBeVisible();
  await expect(page.getByTestId('scope-e2e')).toBeChecked();
  await expect(page.getByTestId('scope-docker')).toBeChecked();
  await expect(page.getByTestId('scope-hosted')).not.toBeChecked();
  await expect(page.getByTestId('scope-units')).not.toBeChecked();
  await expect(page.getByTestId('scope-desktop')).not.toBeChecked();
  await expect(page.getByTestId('scope-save')).toBeDisabled();
});

test('the owner turns on unit suites and off Docker; it shows after reload with who changed it', async ({
  browser,
}) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const page = await (await browser.newContext({ storageState: await admin.storageState() })).newPage();
  await page.goto(`/projects/${projectId}/settings`);
  await page.getByTestId('scope-units').check();
  await page.getByTestId('scope-docker').uncheck();
  await page.getByTestId('scope-save').click();
  await expect.poll(events).toBe(1);

  await page.reload();
  await expect(page.getByTestId('scope-units')).toBeChecked();
  await expect(page.getByTestId('scope-docker')).not.toBeChecked();
  await expect(page.getByTestId('scope-e2e')).toBeChecked();
  await expect(page.getByTestId('scope-listed')).toContainText(`Last changed by ${ADMIN.name}`);

  const ev = (
    await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM events WHERE type='ProjectRegressionScopeSet' AND payload->>'projectId'=$1`,
      [projectId],
    )
  )[0];
  expect(JSON.stringify(ev?.payload)).toContain('"units":true');
});

test('an unknown value is rejected and records nothing', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const before = await events();
  const bad = await admin.put(url(), { data: { scope: { e2e: 'maybe' } } });
  expect(bad.status()).toBe(400);
  expect(await events()).toBe(before);
});

test('a manager sees a read-only panel and the PUT is refused with 403', async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, REVMGR).catch(() => undefined);
  await q(
    `INSERT INTO project_members (project_id, user_id, role, status, joined_at)
     SELECT $1, id, 'manager', 'active', now() FROM users WHERE email=$2
     ON CONFLICT DO NOTHING`,
    [projectId, REVMGR.email],
  );
  const other = await apiAs(REVMGR.email, REVMGR.password);
  const before = await events();
  const denied = await other.put(url(), {
    data: { scope: { e2e: true, e2eAreasOff: [], docker: true, hosted: false, units: false, desktop: true } },
  });
  expect(denied.status()).toBe(403);
  expect(await events()).toBe(before);

  const page = await (await browser.newContext({ storageState: await other.storageState() })).newPage();
  await page.goto(`/projects/${projectId}/settings`);
  await expect(page.getByTestId('scope-readonly')).toBeVisible();
  await expect(page.getByTestId('scope-units')).toBeDisabled();
});

test('a Playwright project name over 120 characters is refused with 422 area_name_too_long and records nothing', async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  const scope = (off: string[]) => ({
    scope: { e2e: true, e2eAreasOff: off, docker: true, hosted: false, units: false, desktop: true },
  });
  const before = await events();
  const tooLong = await admin.put(url(), { data: scope(['a'.repeat(121)]) });
  expect(tooLong.status(), await tooLong.text()).toBe(422);
  expect(await tooLong.text()).toContain('area_name_too_long');
  expect(await events()).toBe(before);

  // exactly 120 characters is not the length check's concern: with no listed areas it is refused as unknown instead
  const edge = await admin.put(url(), { data: scope(['a'.repeat(120)]) });
  expect(await edge.text()).not.toContain('area_name_too_long');
});
