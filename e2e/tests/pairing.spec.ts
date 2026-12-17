import { expect, test } from '@playwright/test';
import { apiAs } from '../support/api.ts';
import { BASE_URL, MEMBER, paths } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';
import { expandWorkstation, openFromSettings } from '../support/ui.ts';

test.use({ storageState: undefined });

// AC2: the member generates a pairing code; `aom-runner pair` + `start` succeed; the workstation shows
// Connected with the toy repo listed.
test('AC2: pairing code, aom-runner pair + start, workstation Connected with the toy repo', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(MEMBER.email);
  await page.getByLabel('Password').fill(MEMBER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  // an organization with no project and setup open lands on the setup hub (no shell there): open the shell explicitly
  await page.waitForURL((u) => u.pathname !== '/login');
  await page.goto('/desk');
  await openFromSettings(page, 'workstations');

  await page
    .getByRole('button', { name: /pair with a code/i })
    .first()
    .click();
  await page.getByRole('button', { name: 'Generate pairing code' }).click();
  const code = (await page.getByTestId('pairing-code').innerText()).trim();
  expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  const out = pairRunner(BASE_URL, code, 'E2E Desktop');
  expect(out).toMatch(/pair/i);
  addRepoRoot(paths.repoRoot);
  startRunner();

  await page.keyboard.press('Escape');
  const card = page.getByTestId('workstation-E2E Desktop');
  await expect(card.getByTestId('connection-dot')).toHaveAttribute('data-connected', 'true');
  await expect(card.getByText('Connected')).toBeVisible();
  await expandWorkstation(card);
  await expect(card.getByText('mock')).toBeVisible();

  // The server lists only repos that match a project repo (ARCHITECTURE: workstation_repos), so the toy repo
  // shows once project TOY has it. Part of AC3 (project creation) lives here because it needs this workstation.
  await page.getByRole('link', { name: 'Projects' }).click();
  await page
    .getByRole('button', { name: /new project/i })
    .first()
    .click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Key').fill('TOY');
  await dlg.getByLabel('Name').first().fill('Toy project');
  await dlg.getByRole('button', { name: /create/i }).click();
  await expect(page.getByText('TOY').first()).toBeVisible();
  await page.getByRole('link', { name: 'Settings for TOY' }).click();
  const add = page.getByRole('form', { name: 'Add repository' });
  await add.getByLabel('Repository name').fill('toy');
  await add.getByLabel('Remote URL').fill(paths.origin);
  await add.getByRole('button', { name: /add/i }).click();
  await expect(page.getByTestId('repos')).toContainText('toy');

  // The Test step runs only when the project switched integration tests on (this runner announces no test environments,
  // so the tester works from the card's test plan as before): the specs that run cards through Test rely on it.
  const api = await apiAs(MEMBER.email, MEMBER.password);
  const toy = (
    (await (await api.get('/api/projects')).json()).projects as Array<{ id: string; key: string }>
  ).find((p) => p.key === 'TOY');
  expect(
    (
      await api.put(`/api/projects/${toy?.id}/integration-tests`, { data: { settings: { mode: 'local' } } })
    ).status(),
  ).toBe(200);

  await openFromSettings(page, 'workstations');
  await expandWorkstation(page.getByTestId('workstation-E2E Desktop'));
  await expect(page.getByTestId('workstation-E2E Desktop').getByTestId('workstation-repos')).toContainText(
    'toy',
  );
});
