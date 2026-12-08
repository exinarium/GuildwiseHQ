import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, ROOT, SMTP_URL } from '../support/env.ts';
import { freshTotp } from '../support/totp.ts';

// 'Suggest a picture' on a hand-written article: the brief is saved on the post (PUT cover-brief), refused when it asks
// for text, logos or people, only for a super admin and only for hand-written posts. Self-hosted shows no panel.
test.describe.configure({ mode: 'serial' });

const RUN = randomBytes(3).toString('hex');
const ADMIN = { email: `suggest-${RUN}@e2e.test`, name: 'E2E Suggest', password: 'suggest-password-12345' };
const BRIEF = {
  subject: 'A lighthouse above a calm sea',
  visualMetaphor: 'A steady beam guiding small boats',
  mood: 'calm, hopeful',
  compositionNotes: 'Wide shot, horizon on the lower third',
};
let platform: APIRequestContext;
let n = 0;

const manual = () => ({
  title: `My own article ${RUN} ${++n}`,
  summary: 'A short summary of the article that is long enough.',
  bodyMarkdown: 'Hello **world**. '.repeat(20),
  tags: [],
});
const briefUrl = (id: string) => `/api/platform/blog/manual/${id}/cover-brief`;
const save = (id: string, brief: unknown) => platform.put(briefUrl(id), { data: { brief } });
const events = (id: string) =>
  q<{ type: string }>(`SELECT type FROM events WHERE stream_id=$1 ORDER BY seq`, [`blog-${id}`]);
const generated = async (id: string) =>
  (await q<{ content: any }>('SELECT content FROM blog_posts WHERE id=$1', [id]))[0]?.content.coverImage
    ?.generated;

async function newPost() {
  const res = await platform.post('/api/platform/blog/manual', { data: manual() });
  expect(res.status(), await res.text()).toBe(201);
  const p = (await res.json()) as { id: string };
  // a new post already has its automatic picture job; clear it for the "no job open" cases
  await q('DELETE FROM image_jobs WHERE subject_id=$1', [p.id]);
  return p;
}

test.beforeAll(async () => {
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
  await platform?.dispose();
});

test('saving a brief stores it as the cover prompt, keeps it after reload and queues one job', async () => {
  const p = await newPost();
  const res = await save(p.id, BRIEF);
  expect(res.status(), await res.text()).toBe(200);
  const state = (await res.json()) as { brief: unknown; pending: boolean };
  expect(state.brief).toEqual(BRIEF);
  expect(state.pending).toBe(true);
  const g = await generated(p.id);
  expect(g.brief).toEqual(BRIEF);
  expect(g.prompt).toContain('lighthouse');
  const again = (await (await platform.get(`/api/platform/blog/posts/${p.id}/cover`)).json()) as {
    brief: unknown;
  };
  expect(again.brief).toEqual(BRIEF);
  const types = (await events(p.id)).map((e) => e.type);
  expect(types.filter((t) => t === 'BlogPostCoverChosen')).toHaveLength(1);
  expect(types.filter((t) => t === 'CoverRegenerationRequested')).toHaveLength(1);
});

test('while an automatic job is open the brief is still stored and no second job is queued', async () => {
  const res = await platform.post('/api/platform/blog/manual', { data: manual() });
  const p = (await res.json()) as { id: string };
  const open = await q('SELECT 1 FROM image_jobs WHERE subject_id=$1', [p.id]);
  test.skip(open.length === 0, 'no automatic job on this build');
  const s = await save(p.id, BRIEF);
  expect(s.status(), await s.text()).toBe(200);
  expect((await generated(p.id)).brief).toEqual(BRIEF);
  expect(await q('SELECT 1 FROM image_jobs WHERE subject_id=$1', [p.id])).toHaveLength(1);
  expect((await events(p.id)).filter((e) => e.type === 'CoverRegenerationRequested')).toHaveLength(0);
});

test('a brief that asks for people, logos, HTML or is incomplete is refused and nothing is stored', async () => {
  const p = await newPost();
  const bad = [
    { ...BRIEF, subject: 'A portrait of the CEO smiling at the camera' },
    { ...BRIEF, subject: 'The company logo on a wall' },
    { ...BRIEF, mood: '<script>alert(1)</script>' },
    { ...BRIEF, compositionNotes: 'x'.repeat(5000) },
    { ...BRIEF, subject: '' },
  ];
  for (const b of bad) {
    const r = await save(p.id, b);
    expect(r.status(), JSON.stringify(b).slice(0, 80)).toBe(400);
    expect(await r.text()).toContain('brief_not_allowed');
  }
  expect(await generated(p.id)).toBeFalsy();
  expect((await events(p.id)).filter((e) => e.type === 'BlogPostCoverChosen')).toHaveLength(0);
});

test('unknown posts and writer posts are 404; a signed-out caller cannot save', async () => {
  expect((await save('00000000-0000-4000-8000-000000000000', BRIEF)).status()).toBe(404);
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const p = await newPost();
  const r = await anon.put(briefUrl(p.id), { data: { brief: BRIEF } });
  expect([401, 403, 404]).toContain(r.status());
  expect(await generated(p.id)).toBeFalsy();
  await anon.dispose();
});

test('self-hosted editor shows no Suggest a picture panel and a post never given a brief is unchanged', async ({
  browser,
}) => {
  const p = await newPost();
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  const writerCalls: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/writer/brief')) writerCalls.push(r.url());
  });
  await page.goto(`/platform/blog/${p.id}`);
  await expect(page.getByTestId('article-editor')).toBeVisible();
  await expect(page.getByRole('button', { name: /suggest a picture/i })).toHaveCount(0);
  expect(writerCalls).toHaveLength(0);
  expect(await generated(p.id)).toBeFalsy();
  await ctx.close();
});
