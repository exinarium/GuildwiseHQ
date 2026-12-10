import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, ROOT, SMTP_URL } from '../support/env.ts';
import { freshTotp } from '../support/totp.ts';

// The post page of the platform blog shows the branded picture's state from the server: being made while queued or
// running, a failed block with the reason and "Try again" (back to being made after the click), nothing for a stock post.
test.describe.configure({ mode: 'serial' });

const RUN = randomBytes(3).toString('hex');
const ADMIN = {
  email: `compstate-${RUN}@e2e.test`,
  name: 'E2E Composition',
  password: 'compstate-password-12345',
};
const sha = (b: string) => createHash('sha256').update(b).digest('hex');
const BG = sha(`e2e-state-bg-${RUN}`);
const postIds: string[] = [];
let platform: APIRequestContext;

async function insertPost(slug: string, generated: object | null) {
  const id = randomUUID();
  postIds.push(id);
  const title = `Composition state check ${slug}`;
  const content = {
    slug,
    title,
    summary: 'A short summary for the composition state end to end check, long enough to be valid.',
    bodyMarkdown: 'Body text of the post. '.repeat(20),
    coverImage: { defaultKey: 'automation', alt: 'Cover alt text', ...(generated ? { generated } : {}) },
    tags: ['automation'],
    sources: [],
    seo: {},
    social: {},
    aiDisclosure: {},
  };
  await q(
    `INSERT INTO blog_posts (id, slug, content, title, summary, tags, status, content_hash, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,'{automation}','draft',$6, now(), '2000-01-01')`,
    [id, slug, JSON.stringify(content), title, content.summary, sha(slug)],
  );
  return { id, title };
}

test.beforeAll(async () => {
  await q(
    `INSERT INTO blog_cover_assets (asset_key, size, bytes, sha256, data, created_at)
     VALUES ($1, '1280x720', 1, $2, '\\x00', now()) ON CONFLICT DO NOTHING`,
    [BG, sha('x')],
  );
  execFileSync(
    'node',
    [
      join(ROOT, 'apps/server/dist/superadmin-create.mjs'),
      '--email',
      ADMIN.email,
      '--name',
      ADMIN.name,
      '--password',
      ADMIN.password,
    ],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL, AOM_PUBLIC_ORIGIN: BASE_URL, AOM_SMTP_URL: SMTP_URL },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  platform = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const login = await platform.post('/api/auth/login', {
    data: { email: ADMIN.email, password: ADMIN.password },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  const setup = await platform.post('/api/auth/2fa/setup', { data: { password: ADMIN.password } });
  const { secret } = (await setup.json()) as { secret: string };
  const enable = await platform.post('/api/auth/2fa/enable', { data: { code: await freshTotp(secret) } });
  expect(enable.ok(), await enable.text()).toBeTruthy();
});

test.afterAll(async () => {
  await q('DELETE FROM composition_jobs WHERE post_id = ANY($1)', [postIds]);
  await q('DELETE FROM blog_posts WHERE id = ANY($1)', [postIds]);
  await q('DELETE FROM blog_cover_assets WHERE asset_key = $1', [BG]);
  await platform?.dispose();
});

test('queued shows being made; failed shows the reason and Try again, which goes back to being made', async ({
  browser,
}) => {
  const post = await insertPost(`e2e-state-${RUN}-a`, { assetKey: BG });
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  await expect(page.getByTestId('network-images')).toBeVisible();
  await expect(page.getByTestId('network-images-pending')).toBeVisible();
  await expect(page.getByTestId('network-images-failed')).toHaveCount(0);

  // a failed job for the current title and background (backoff reached)
  await q(
    `INSERT INTO composition_jobs (post_id, job_id, title, background_key, stream_version, status, attempt, tries,
       not_before, error, updated_at, finished_at)
     VALUES ($1, $2, $3, $4, 1, 'failed', 3, 0, now() + interval '1 hour', 'e2e: browser did not start', now(), now())`,
    [post.id, randomUUID(), post.title, BG],
  );
  // the page refreshes by itself... or on reload when the post was not being polled
  await page.reload();
  const failed = page.getByTestId('network-images-failed');
  await expect(failed).toBeVisible();
  await expect(failed).toContainText('could not be made');
  await expect(failed).toContainText('e2e: browser did not start');
  await expect(page.getByTestId('network-images-pending')).toHaveCount(0);

  await failed.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByTestId('network-images-pending')).toBeVisible();
  await expect(page.getByTestId('network-images-failed')).toHaveCount(0);
  await ctx.close();
});

test('a stock-only post shows no branded-picture progress', async ({ browser }) => {
  const post = await insertPost(`e2e-state-${RUN}-b`, null);
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  await expect(page.getByTestId('network-images')).toBeVisible();
  await expect(page.getByTestId('network-images-pending')).toHaveCount(0);
  await expect(page.getByTestId('network-images-failed')).toHaveCount(0);
  await ctx.close();
});
