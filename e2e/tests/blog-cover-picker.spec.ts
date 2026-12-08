import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { type APIRequestContext, expect, request, test } from '@playwright/test';
import { q } from '../support/db.ts';
import { BASE_URL, DATABASE_URL, ROOT, SMTP_URL } from '../support/env.ts';
import { freshTotp } from '../support/totp.ts';

// The cover picker of the platform blog editor: choose a generated cover, switch to a stock cover and back,
// make new covers with an edited brief and watch the status without a reload, alt text required.
test.describe.configure({ mode: 'serial' });

const RUN = randomBytes(3).toString('hex');
const ADMIN = { email: `picker-${RUN}@e2e.test`, name: 'E2E Picker', password: 'picker-password-12345' };
const PARA =
  'AI agents work best when each one has a narrow job, a clear definition of done and a person who can see what they are doing. ';
const BRIEF = {
  subject: 'A lighthouse above a calm sea',
  visualMetaphor: 'A steady beam guiding small boats',
  mood: 'calm, hopeful',
  compositionNotes: 'Wide shot, horizon on the lower third',
};
const SIZES = ['1200x630', '1080x1080', '1280x720'] as const;
let n = 0;
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function content(slug: string) {
  return {
    slug,
    title: `How teams use agents well: ${slug}`,
    summary:
      'A practical look at how small teams give AI agents narrow jobs, review their work and keep a person in charge of the result.',
    bodyMarkdown: `## Why it matters\n\n${PARA.repeat(12)}\n\n## What to do\n\n- Give each agent one job\n- Review the output\n\n${PARA.repeat(12)}\n\n[Docs](https://example.com/docs)`,
    coverImage: { defaultKey: 'ai-agents', alt: 'Abstract agents at work' },
    tags: ['ai-agents'],
    sources: [{ title: 'Docs', url: 'https://example.com/docs' }],
    seo: {},
    social: {
      facebookText: 'New on the blog',
      linkedinText: 'New on the blog: agents',
      xText: 'New on the blog: agents #AI',
      blueskyText: 'New on the blog: agents',
    },
    aiDisclosure: { model: 'test-model', agentName: 'Writer' },
  };
}

function crc32(buf: Buffer) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function pngChunk(type: string, data: Buffer) {
  const t = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(t));
  return Buffer.concat([len, t, c]);
}
function png(w: number, h: number, shade: number) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = shade % 256;
    row[2 + x * 3] = (x * 255) / w;
    row[3 + x * 3] = 180;
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

let platform: APIRequestContext;
let shadeBase = 10;

async function writerKey(): Promise<APIRequestContext> {
  const secret = `gwk_${randomBytes(32).toString('base64url')}`;
  await q(
    `INSERT INTO blog_api_keys (id, name, prefix, key_hash, scopes, ip_allow_list, created_at)
     VALUES ($1, $2, $3, $4, $5, '{}', now())`,
    [
      randomUUID(),
      `e2e cover picker ${RUN}`,
      secret.slice(0, 8),
      sha256(secret),
      ['blog:read', 'blog:write'],
    ],
  );
  return request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { authorization: `Bearer ${secret}` } });
}

/** A render worker of this spec's own takes the open image job of `postId` and brings 3 new pictures. */
async function bringPictures(postId: string): Promise<string> {
  const jobs = await q<{ id: string }>(
    `SELECT id FROM image_jobs WHERE subject_kind='blog_post' AND subject_id=$1
       AND status IN ('queued','running') ORDER BY created_at DESC`,
    [postId],
  );
  expect(jobs, 'an open image job').toHaveLength(1);
  const job = jobs[0] as { id: string };
  await q(
    `UPDATE image_jobs SET created_at = '2000-01-01'::timestamptz - ($2 || ' seconds')::interval WHERE id=$1`,
    [job.id, String(++n)],
  );
  const token = `aomv_${randomBytes(32).toString('base64url')}`;
  const workerId = randomUUID();
  await q(`INSERT INTO render_workers (id, name, token_hash, created_at) VALUES ($1, $2, $3, now())`, [
    workerId,
    `e2e cover picker ${RUN} ${n}`,
    sha256(token),
  ]);
  const w = await request.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { authorization: `Bearer ${token}` },
  });
  try {
    const claim = await w.post('/api/render/image-jobs/claim', { data: { version: '999.0.0' } });
    expect(claim.status(), await claim.text()).toBe(200);
    const c = await claim.json();
    expect(c.jobId).toBe(job.id);
    const files: Record<string, { sha256: string; size: number }> = {};
    for (let i = 1; i <= 3; i++) {
      for (const size of SIZES) {
        const [wd, ht] = size.split('x').map(Number) as [number, number];
        shadeBase += 17;
        const body = png(wd, ht, shadeBase);
        const name = `c${i}-${size}.png`;
        const put = await w.put(c.uploadUrls[name], {
          data: body,
          headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': sha256(body) },
        });
        expect(put.ok(), `${name}: ${await put.text()}`).toBeTruthy();
        files[name] = { sha256: sha256(body), size: body.length };
      }
    }
    const done = await w.post(`/api/render/image-jobs/${c.jobId}/complete`, {
      data: { attempt: c.attempt, files },
    });
    expect(done.ok(), await done.text()).toBeTruthy();
    return job.id;
  } finally {
    await q(`UPDATE render_workers SET revoked_at = now() WHERE id = $1`, [workerId]);
    await w.dispose();
  }
}

const coverOf = async (id: string) =>
  (await (await platform.get(`/api/platform/blog/posts/${id}/cover`)).json()) as {
    candidates: { assetKey: string }[];
    inUse: { kind: string; assetKey?: string };
    requests: { status: string }[];
    pending: boolean;
  };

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
  await q(`UPDATE blog_api_keys SET revoked_at = now() WHERE name = $1`, [`e2e cover picker ${RUN}`]);
  await platform?.dispose();
});

test('choose a candidate, switch to stock and back, make new covers with an edited brief, alt required', async ({
  browser,
}) => {
  const key = await writerKey();
  const slug = `picker-${RUN}-1`;
  const res = await key.post('/api/v1/blog/posts', { data: { ...content(slug), artDirection: BRIEF } });
  expect(res.status(), await res.text()).toBe(201);
  const post = await res.json();
  await bringPictures(post.id);
  const first = await coverOf(post.id);
  expect(first.candidates).toHaveLength(3);
  const firstKey = first.inUse.assetKey as string;
  const target = (first.candidates[1] as { assetKey: string }).assetKey;
  expect(target).not.toBe(firstKey);

  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  await expect(page.getByTestId('blog-post-editor')).toBeVisible();

  // AC1: every candidate as a labelled group; the one in use has a text marker, not only colour
  const inUseIndex = first.candidates.findIndex((c) => c.assetKey === firstKey) + 1;
  await expect(page.getByRole('group', { name: `Cover option ${inUseIndex} of 3, in use` })).toBeVisible();
  await expect(page.getByRole('group', { name: /^Cover option \d of 3$/ })).toHaveCount(2);
  await expect(
    page
      .getByRole('group', { name: `Cover option ${inUseIndex} of 3, in use` })
      .getByText('In use')
      .first(),
  ).toBeVisible();

  // AC2: Use this one by keyboard, then it is still in use after a reload
  const useBtn = page.getByRole('button', { name: 'Use cover option 2 of 3' });
  await useBtn.focus();
  await page.keyboard.press('Enter');
  // the chosen picture moves to the front of the list and is marked in use
  await expect.poll(async () => (await coverOf(post.id)).inUse.assetKey).toBe(target);
  await expect(page.getByRole('group', { name: 'Cover option 1 of 3, in use' })).toBeVisible();
  await expect(page.getByRole('button', { name: `Use cover option 2 of 3` })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('group', { name: 'Cover option 1 of 3, in use' })).toBeVisible();
  expect((await coverOf(post.id)).inUse.assetKey).toBe(target);

  // AC3: published, the article and og:image use the chosen picture
  const pub = await platform.post(`/api/platform/blog/posts/${post.id}/publish`);
  expect(pub.ok(), await pub.text()).toBeTruthy();
  const anon = await request.newContext({ baseURL: BASE_URL });
  const html = await (await anon.get(`/blog/${slug}`)).text();
  expect(html).toContain(`/blog/cover/g/${target}-1200x630.png`);
  expect(html).not.toContain(`/blog/cover/g/${firstKey}-1200x630.png`);
  const og = html.match(/<meta[^>]+property="og:image"[^>]+>/)?.[0] ?? '';
  expect(og).toContain(target);

  // AC6: stock cover instead; candidates kept; choose one again
  await page.getByRole('button', { name: 'Use a stock cover instead' }).click();
  await expect(page.getByText(/In use: stock cover/)).toBeVisible();
  await expect(page.getByRole('group', { name: /^Cover option \d of 3$/ })).toHaveCount(3);
  const stock = await coverOf(post.id);
  expect(stock.inUse.kind).toBe('stock');
  expect(stock.candidates).toHaveLength(3);
  expect(await (await anon.get(`/blog/${slug}`)).text()).not.toContain(
    `/blog/cover/g/${target}-1200x630.png`,
  );
  const third = (first.candidates[2] as { assetKey: string }).assetKey;
  const thirdAt = stock.candidates.findIndex((c) => c.assetKey === third) + 1;
  await page.getByRole('button', { name: `Use cover option ${thirdAt} of 3` }).click();
  await expect.poll(async () => (await coverOf(post.id)).inUse.assetKey).toBe(third);
  await expect(page.getByRole('group', { name: 'Cover option 1 of 3, in use' })).toBeVisible();

  // AC4: make new covers after editing the brief: queued, then ready without a reload
  await page.getByRole('button', { name: 'Make new covers' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByLabel('What the picture shows')).toHaveValue(BRIEF.subject);
  await dlg.getByLabel('What the picture shows').fill('A paper boat on a quiet pond at dawn');
  await dlg.getByRole('button', { name: 'Make new covers' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: /Waiting to start|Making new covers/ }),
  ).toBeVisible();
  const job = await q<{ brief: { prompt: string } }>(
    `SELECT brief FROM image_jobs WHERE subject_kind='blog_post' AND subject_id=$1 AND status IN ('queued','running')`,
    [post.id],
  );
  expect(job).toHaveLength(1);
  expect(job[0]?.brief.prompt).toContain('paper boat');
  await bringPictures(post.id);
  await expect(page.getByRole('status').filter({ hasText: 'New covers are ready' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole('group', { name: /^Cover option \d of 6/ })).toHaveCount(6);
  // earlier covers stay selectable; the owner's earlier choice stays in use (an editor job never picks by itself)
  expect((await coverOf(post.id)).inUse.assetKey).toBe(
    (first.candidates[2] as { assetKey: string }).assetKey,
  );

  // AC8: alt text is required
  const alt = page.getByLabel('Cover description (alt text)');
  await alt.fill('');
  await page.getByTestId('blog-save').click();
  await expect(page.getByText(/at least 5|description/i).first()).toBeVisible();
  const after = await (await platform.get(`/api/platform/blog/posts/${post.id}`)).json();
  expect(after.coverImage.alt).not.toBe('');

  // AC10: not a platform admin: the routes are refused
  for (const method of ['GET', 'POST'] as const) {
    const r = await anon.fetch(
      `/api/platform/blog/posts/${post.id}/cover${method === 'POST' ? '/stock' : ''}`,
      {
        method,
        data: method === 'POST' ? { key: 'ai-agents' } : undefined,
        headers: { Origin: BASE_URL },
      },
    );
    expect([401, 403, 404]).toContain(r.status());
  }
  await anon.dispose();
  await ctx.close();
  await key.dispose();
});

test('a post without generated pictures keeps the stock dropdown and no picker', async ({ browser }) => {
  const key = await writerKey();
  const res = await key.post('/api/v1/blog/posts', { data: content(`picker-${RUN}-old`) });
  expect(res.status(), await res.text()).toBe(201);
  const post = await res.json();
  // an old post: no job, no candidates
  await q(`DELETE FROM image_jobs WHERE subject_kind='blog_post' AND subject_id=$1`, [post.id]);
  const ctx = await browser.newContext({ storageState: await platform.storageState() });
  const page = await ctx.newPage();
  await page.goto(`/platform/blog/${post.id}`);
  await expect(page.getByTestId('blog-post-editor')).toBeVisible();
  await expect(page.getByRole('group', { name: /^Cover option/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Make new covers' })).toHaveCount(0);
  await ctx.close();
  await key.dispose();
});
