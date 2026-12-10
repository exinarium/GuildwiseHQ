import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, ROOT, SMTP_URL } from '../support/env.ts';
import { freshTotp } from '../support/totp.ts';

// The platform post editor keeps unsaved edits when the server copy of the post changes (a composed cover, a refocus).
test.describe.configure({ mode: 'serial' });

const RUN = randomBytes(3).toString('hex');
const ADMIN = {
  email: `refetch-${RUN}@e2e.test`,
  name: 'E2E Refetch',
  password: 'refetch-password-12345',
};
const sha = (b: string) => createHash('sha256').update(b).digest('hex');
const BG = sha(`e2e-refetch-bg-${RUN}`);
const postIds: string[] = [];
let platform: APIRequestContext;

async function insertPost(slug: string, generated: object | null) {
  const id = randomUUID();
  postIds.push(id);
  const title = `Refetch check ${slug}`;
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

/** Another writer, or the cover composer, changes the stored post. */
async function serverChange(id: string, patch: { summary?: string; title?: string }) {
  await q(
    `UPDATE blog_posts SET summary = COALESCE($2, summary), title = COALESCE($3, title),
       content = content || jsonb_strip_nulls(jsonb_build_object('summary', $2::text, 'title', $3::text)),
       updated_at = now() WHERE id = $1`,
    [id, patch.summary ?? null, patch.title ?? null],
  );
}
const refocus = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });

test('a refetch while the form is dirty keeps the typed text, shows the notice; Load the latest drops the edits', async ({
  browser,
}) => {
  const post = await insertPost(`e2e-refetch-${RUN}-a`, { assetKey: BG });
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  const body = page.getByTestId('blog-body-input');
  const summary = page.getByLabel('Summary');
  await expect(body).toBeVisible();
  await body.fill('My unsaved paragraph');

  const newSummary = 'A summary changed on the server while the writer was typing, long enough to be valid.';
  await serverChange(post.id, { summary: newSummary });
  await refocus(page);

  await expect(page.getByTestId('blog-updated-elsewhere')).toBeVisible();
  await expect(body).toHaveValue('My unsaved paragraph');
  await expect(summary).toHaveValue(newSummary);

  await page.getByTestId('blog-load-latest').click();
  await expect(page.getByTestId('blog-updated-elsewhere')).toHaveCount(0);
  await expect(body).toHaveValue(/Body text of the post\./);
  await ctx.close();
});

test('a refetch with a clean form updates the fields and shows no notice', async ({ browser }) => {
  const post = await insertPost(`e2e-refetch-${RUN}-b`, { assetKey: BG });
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  const title = page.getByTestId('blog-title');
  await expect(title).toHaveValue(post.title);
  await serverChange(post.id, { title: 'A new title from the server' });
  await refocus(page);
  await expect(title).toHaveValue('A new title from the server');
  await expect(page.getByTestId('blog-updated-elsewhere')).toHaveCount(0);
  await ctx.close();
});

test('saving leaves the form clean without a notice', async ({ browser }) => {
  const post = await insertPost(`e2e-refetch-${RUN}-c`, null);
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  const body = page.getByTestId('blog-body-input');
  await expect(body).toBeVisible();
  await body.fill('Saved paragraph, long enough. '.repeat(50));
  await page.getByTestId('blog-save').click();
  await expect(page.getByText('Saved', { exact: true }).first()).toBeVisible();
  await expect(page.getByTestId('blog-updated-elsewhere')).toHaveCount(0);
  await expect(body).toHaveValue(/Saved paragraph/);
  await ctx.close();
});
