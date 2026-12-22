import { expect, test } from '@playwright/test';
import { ADMIN } from '../support/env.ts';

test('the org gateway form notes a removed /v1 and says the token is optional', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => u.pathname !== '/login');

  await page.goto('/settings/providers');
  await page.getByTestId('org-provider-set-gateway').click();
  const url = page.getByTestId('org-set-field-gateway-baseUrl');
  const note = page.getByTestId('org-set-gateway-v1-note');
  await url.fill('http://localhost:8080');
  await expect(note).toHaveCount(0);
  for (const typed of ['http://localhost:8080/v1', 'http://localhost:8080/v1/', 'http://localhost:8080/V1']) {
    await url.fill(typed);
    await expect(note).toContainText(/\/v1 was removed/);
  }
  await url.fill('https://host/proxy/anthropic');
  await expect(note).toHaveCount(0);
  await expect(page.getByRole('dialog')).toContainText(/optional/i);
});
