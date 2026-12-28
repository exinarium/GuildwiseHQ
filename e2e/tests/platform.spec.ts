import { expect, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { ADMIN, BASE_URL, BIZORG, NEWORG, SUPER } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { freshTotp } from '../support/totp.ts';

test.describe.configure({ mode: 'serial' });

let secret = '';

test('the platform administrator is held at the two-factor setup, then lands in the platform area', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(SUPER.email);
  await page.getByLabel('Password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  // no work shell: the setup comes first
  await page.getByLabel('Your password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Continue' }).click();
  secret = (await page.locator('code').first().innerText()).trim();
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  await page.getByTestId('totp-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Turn on two-factor login' }).click();

  const codes = page.getByTestId('recovery-codes');
  await expect(codes).toBeVisible();
  expect(await codes.locator('li').count()).toBe(10);
  await page.getByLabel('I saved my recovery codes somewhere safe').check();
  await page.getByRole('button', { name: 'Done' }).click();

  await expect(page).toHaveURL(/\/platform/);
  await expect(page.getByTestId('platform-shell')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Organizations' })).toBeVisible();
  // the platform account never sees a work shell
  await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
});

test('signing in again needs a code; a wrong one is refused', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(SUPER.email);
  await page.getByLabel('Password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByTestId('login-code').fill('000000');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await page.getByTestId('login-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/platform/);
});

test('invites a new organization, the invitee starts it, and the platform suspends and reactivates it', async ({
  page,
  browser,
}) => {
  await deleteMailFor(NEWORG.email);
  await page.goto('/login');
  await page.getByLabel('Email').fill(SUPER.email);
  await page.getByLabel('Password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByTestId('login-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/platform/);

  await page.getByTestId('platform-nav-invitations').click();
  await page.getByLabel('Owner email').fill(NEWORG.email);
  await page.getByLabel('Organization name').fill(NEWORG.org);
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByTestId('platform-invitations').getByText(NEWORG.email)).toBeVisible();

  const mail = await waitForMail(NEWORG.email);
  const link = /https?:\/\/\S+\/invite\/[A-Za-z0-9_-]+/.exec(mail.text)?.[0];
  expect(link, mail.text).toBeTruthy();

  const ownerCtx = await browser.newContext();
  const op = await ownerCtx.newPage();
  await op.goto(link as string);
  await expect(op.getByRole('heading', { name: /Start your organization/ })).toBeVisible();
  await op.getByLabel('Your name').fill(NEWORG.name);
  await op.getByLabel('Password', { exact: true }).fill(NEWORG.password);
  await op.getByLabel('Confirm password').fill(NEWORG.password);
  await op.getByRole('button', { name: /start|create|continue|accept/i }).click();
  // a new organization with no project lands on the setup hub (no shell there): open the shell explicitly
  await expect(op).toHaveURL(/\/start$/);
  await op.goto('/desk');
  await expect(op.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(op.getByTestId('org-label')).toContainText(NEWORG.org);

  // the platform sees the organization (metadata only), suspends it with a reason
  await page.getByTestId('platform-nav-orgs').click();
  await page.getByRole('link', { name: NEWORG.org }).click();
  await expect(page.getByTestId('platform-org-overview')).toContainText(NEWORG.email);
  await page.getByRole('button', { name: 'Suspend' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Suspend' })).toBeDisabled();
  await dialog.getByLabel(/Reason/).fill('Unpaid invoice');
  await dialog.getByRole('button', { name: 'Suspend' }).click();
  await expect(page.getByRole('button', { name: 'Reactivate' })).toBeVisible();

  // the Owner still signs in and sees why
  await op.reload();
  await expect(op.getByTestId('org-banners')).toBeVisible();

  await page.getByRole('button', { name: 'Reactivate' }).click();
  await page
    .getByRole('dialog')
    .getByLabel(/Reason/)
    .fill('Paid');
  await page.getByRole('dialog').getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByRole('button', { name: 'Suspend' }).first()).toBeVisible();

  // everything above is in the audit log
  await page.getByTestId('platform-nav-audit').click();
  await expect(page.getByTestId('platform-audit')).toContainText('Unpaid invoice');
  await ownerCtx.close();
});

test('an invitee starts an organization with the Business view as default: delivery surfaces tucked away, the server refuses nothing', async ({
  page,
  browser,
}) => {
  await deleteMailFor(BIZORG.email);
  await page.goto('/login');
  await page.getByLabel('Email').fill(SUPER.email);
  await page.getByLabel('Password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByTestId('login-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/platform/);
  await page.getByTestId('platform-nav-invitations').click();
  await page.getByLabel('Owner email').fill(BIZORG.email);
  await page.getByLabel('Organization name').fill(BIZORG.org);
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByTestId('platform-invitations').getByText(BIZORG.email)).toBeVisible();

  const mail = await waitForMail(BIZORG.email);
  const link = /https?:\/\/\S+\/invite\/[A-Za-z0-9_-]+/.exec(mail.text)?.[0];
  expect(link, mail.text).toBeTruthy();

  const ctx = await browser.newContext();
  const op = await ctx.newPage();
  await op.goto(link as string);
  await expect(op.getByRole('heading', { name: /Start your organization/ })).toBeVisible();
  // The Software view is the default; the invitee picks Business as the organization default
  await expect(op.getByTestId('org-mode-dev')).toBeChecked();
  await op.getByTestId('org-mode-business').click();
  await op.getByLabel('Your name').fill(BIZORG.name);
  await op.getByLabel('Password', { exact: true }).fill(BIZORG.password);
  await op.getByLabel('Confirm password').fill(BIZORG.password);
  await op.getByRole('button', { name: /start|create|continue|accept/i }).click();
  await expect(op).toHaveURL(/\/start$/);
  await op.goto('/desk');
  await expect(op.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(op.getByTestId('org-label')).toContainText(BIZORG.org);

  const org = await (await op.request.get('/api/org')).json();
  expect(org.mode).toBe('business');
  const [created] = await q<{ payload: { mode?: string } }>(
    `SELECT payload FROM events WHERE type='OrganizationCreated' AND payload->>'orgId'=$1`,
    [org.id],
  );
  expect(created?.payload.mode).toBe('business');

  // no Releases entry (Settings > More pages); the top bar has no Ask button, the palette keeps Ask for technical help; direct URLs show a gentle note, not "not available"
  await op.goto('/settings/more');
  await expect(op.getByTestId('more-pages')).toBeVisible();
  await expect(op.getByTestId('settings-link-releases')).toHaveCount(0);
  await expect(op.getByTestId('ask-devops-button')).toHaveCount(0);
  await op.keyboard.press('Control+k');
  await expect(op.getByTestId('command-palette').getByText('Ask for technical help...')).toBeVisible();
  await op.keyboard.press('Escape');
  for (const url of ['/delivery/releases', '/deploys']) {
    await op.goto(url);
    await expect(op.getByTestId('not-available-business')).toContainText(
      'Switch to Software view to see this',
    );
  }

  // the server refuses nothing because of the view: a pack by git URL gets past the view (it may fail on the URL
  // itself, never with the retired `business_mode` code); hires and repositories: business-mode spec
  const pack = await op.request.post('/api/packs', {
    headers: { origin: BASE_URL },
    data: { url: 'https://github.com/acme/skills.git', ref: 'v1' },
  });
  expect((await pack.json().catch(() => ({})))?.error?.code).not.toBe('business_mode');
  await ctx.close();
});

async function beatWorker(role: 'render' | 'publish', version: string | null): Promise<void> {
  // far in the future: the server clock may be ahead of this machine's (the test clock other specs advance), and a
  // beat older than the stale limit would show the worker offline instead of outdated
  const value = JSON.stringify({ at: '2099-01-01T00:00:00.000Z', version });
  await q(
    `INSERT INTO platform_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [`video_worker_${role}`, value],
  );
}

test('the Videos tab shows each video worker version and flags an older or unversioned worker as outdated', async ({
  page,
}) => {
  const server = (
    await q<{ v: string | null }>(
      `SELECT value->>'version' AS v FROM platform_settings WHERE key='server_version'`,
    )
  )[0]?.v;
  expect(server, 'the server records its version at boot').toBeTruthy();
  await page.goto('/login');
  await page.getByLabel('Email').fill(SUPER.email);
  await page.getByLabel('Password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByTestId('login-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/platform/);

  try {
    // older render worker, publish worker without a version (a build from before version reporting)
    await beatWorker('render', '0.0.1');
    await beatWorker('publish', null);
    await page.goto('/platform/blog?tab=videos');
    const strip = page.getByTestId('video-strip');
    await expect(strip.getByTestId('strip-worker-outdated')).toHaveCount(2);
    await expect(strip.getByTestId('strip-worker-version')).toContainText('v0.0.1');
    await expect(strip.getByTestId('strip-worker-outdated').first()).toContainText(`server v${server}`);
    const callout = page.getByTestId('video-worker-outdated');
    await expect(callout).toBeVisible();
    await expect(callout).toContainText('0.0.1');
    await expect(callout).toContainText(server as string);

    // an equal and a newer worker: no flag
    await beatWorker('render', server as string);
    await beatWorker('publish', '999.0.0');
    await page.reload();
    await expect(strip.getByTestId('strip-worker-version').first()).toBeVisible();
    await expect(strip.getByTestId('strip-worker-outdated')).toHaveCount(0);
    await expect(page.getByTestId('video-worker-outdated')).toHaveCount(0);
  } finally {
    await q(`DELETE FROM platform_settings WHERE key IN ('video_worker_render','video_worker_publish')`);
  }
});

test('the operator edits an AI plan row; users see the new number on the plans page, others are refused', async ({
  page,
  browser,
}) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(SUPER.email);
  await page.getByLabel('Password').fill(SUPER.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByTestId('login-code').fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/platform/);

  try {
    await page.goto('/platform/ai-plans');
    await expect(page.getByRole('heading', { name: 'AI plans' })).toBeVisible();
    const row = page.getByTestId('ai-plan-row-claude_max_5x');
    await expect(row.getByLabel('Agents at once: Claude Max 5x')).toHaveValue('3');
    await row.getByLabel('Agents at once: Claude Max 5x').fill('0');
    await expect(row.getByRole('alert')).toContainText('Enter a whole number from 1 to 50.');
    await expect(row.getByRole('button', { name: 'Save' })).toBeDisabled();
    await row.getByLabel('Agents at once: Claude Max 5x').fill('6');
    await row.getByRole('button', { name: 'Save' }).click();
    await page.reload();
    await expect(
      page.getByTestId('ai-plan-row-claude_max_5x').getByLabel('Agents at once: Claude Max 5x'),
    ).toHaveValue('6');

    // an organization member sees the new number after a refresh, and may not edit the table
    const adminCtx = await browser.newContext();
    const member = adminCtx.pages()[0] ?? (await adminCtx.newPage());
    await member.goto('/login');
    await member.getByLabel('Email').fill(ADMIN.email);
    await member.getByLabel('Password').fill(ADMIN.password);
    await member.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(member).not.toHaveURL(/\/login/);
    await member.goto('/ai/plans');
    await expect(member.getByRole('heading', { name: 'What each plan allows' })).toBeVisible();
    await expect(member.getByTestId('plans-claude')).toContainText('Claude Max 5x');
    await expect(
      member.getByTestId('plans-claude').getByRole('row', { name: /Claude Max 5x/ }),
    ).toContainText('6');
    await expect(member.getByTestId('plans-claude')).toContainText(
      'Read the terms of Claude before agents use a personal plan.',
    );
    const refused = await member.request.put('/api/platform/ai-plans/claude_max_5x', {
      data: { agentsAtOnce: 9 },
    });
    expect(refused.status()).toBeGreaterThanOrEqual(401);
    expect(refused.status()).toBeLessThan(500);
    await adminCtx.close();
  } finally {
    await page.goto('/platform/ai-plans');
    const reset = page
      .getByTestId('ai-plan-row-claude_max_5x')
      .getByRole('button', { name: 'Reset to default' });
    if (await reset.isEnabled()) await reset.click();
    await expect(
      page.getByTestId('ai-plan-row-claude_max_5x').getByLabel('Agents at once: Claude Max 5x'),
    ).toHaveValue('3');
  }
});
