import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  request,
  test,
} from '@playwright/test';
import {
  ATTACHMENT_ACCEPT,
  GAME_REFUSALS,
  GAME_UPLOAD_LIMITS,
  gameRefusalSentence,
} from '../../packages/shared/src/index.ts';
import {
  BROKEN_GAME,
  DISK_MARKER,
  EXAMPLE_GAME,
  EXAMPLE_HTML,
  type GameFile,
  gameZip,
  isPartRefusal,
  THREATS,
} from '../../packages/shared/test/helpers/game-fixtures.ts';
import { makeZip } from '../../packages/shared/test/helpers/zip.ts';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, ROOT, runEmail, shotPath } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { serverNow } from '../support/server-clock.ts';

// "I already have it as a web page" (APP-4 section 3 and screens S2/S3): an Owner picks the files of a game made as a web
// page on /new, the server reads them in memory and the page shows Found, Needs a look and Left out, and what comes next.
// Nothing is created yet. Desktop (1280 px) and phone (390 x 844) widths; an Admin of the same organization cannot see the
// upload; an unused upload goes after 14 days; the card attachment pickers offer only what the server accepts.
test.describe.configure({ mode: 'serial' });

const OWNER = { email: runEmail('gamer'), name: 'E2E Gamer', password: 'gamer-password-12345' };
const OTHER = { email: runEmail('gameadmin'), name: 'E2E Game Admin', password: 'gameadmin-password-12345' };
const DAY = 86_400_000;

let owner: APIRequestContext;
let other: APIRequestContext;
let orgId: string;
let desktop: Page;
let phone: Page;
let otherPage: Page;
const contexts: BrowserContext[] = [];
/** Rows of what this card must never create, counted before the first upload. */
let before: Record<string, number>;
/** The upload the example game zip made (used by the privacy checks). */
let gameUploadId = '';

const zipFile = (name: string, files: GameFile[], folder = '') => ({
  name,
  mimeType: 'application/zip',
  buffer: Buffer.from(gameZip(files, folder)),
});
const htmlFile = (f: GameFile) => ({ name: f.path, mimeType: 'text/html', buffer: Buffer.from(f.bytes) });

const created = async (): Promise<Record<string, number>> => {
  const n = async (sql: string) => Number((await q<{ n: string }>(sql, [orgId]))[0]?.n);
  return {
    projects: await n('SELECT count(*) n FROM projects WHERE org_id=$1'),
    cards: await n('SELECT count(*) n FROM cards c JOIN projects p ON p.id=c.project_id WHERE p.org_id=$1'),
    repos: await n(
      'SELECT count(*) n FROM project_repos r JOIN projects p ON p.id=r.project_id WHERE p.org_id=$1',
    ),
    drafts: await n('SELECT count(*) n FROM project_plan_drafts WHERE org_id=$1'),
    // any job sent to a computer of these two people (a build, a plan, a bootstrap)
    builds: Number(
      (
        await q<{ n: string }>(
          'SELECT count(*) n FROM runner_commands c JOIN workstations w ON w.id=c.workstation_id JOIN users u ON u.id=w.user_id WHERE u.email = ANY($1)',
          [[OWNER.email, OTHER.email]],
        )
      )[0]?.n,
    ),
  };
};

const noHorizontalScroll = (p: Page) =>
  p.evaluate(`document.documentElement.scrollWidth <= ${p.viewportSize()?.width ?? 390}`) as Promise<boolean>;

async function openDrop(p: Page) {
  await p.goto('/new');
  const tile = p.getByTestId('plan-tile-web-game');
  await expect(tile).toBeVisible();
  await expect(tile).toHaveText('I already have it as a web page');
  await tile.click();
  await expect(p.getByTestId('game-drop')).toBeVisible();
  await expect(p.getByRole('heading', { name: 'Drop your game here' })).toBeVisible();
}

/** Picks files with "Choose files" and waits for the summary (S3); returns the upload id from the address. */
async function chooseAndSummarize(p: Page, files: Parameters<Page['setInputFiles']>[1]): Promise<string> {
  await p.getByTestId('game-file-input').setInputFiles(files);
  await expect(p.getByTestId('game-summary')).toBeVisible({ timeout: 30_000 });
  const id = new URL(p.url()).searchParams.get('upload');
  expect(id, 'the summary keeps ?upload=<id>').toMatch(/^[0-9a-f-]{36}$/);
  return id as string;
}

async function expectExampleGame(p: Page) {
  await expect(p.getByTestId('game-title').getByRole('heading', { level: 1 })).toHaveText('Farm Memory');
  await expect(p.getByTestId('game-title')).toContainText('from index.html');
  const found = p.getByTestId('game-found');
  await expect(found.getByRole('heading', { name: 'Found' })).toBeVisible();
  for (const part of ['3 pictures', '3 sounds', '1 script', '1 style sheet', '1 page'])
    await expect(found).toContainText(part);
  await expect(found).toContainText('Remembers progress on the device');
  // nothing wrongly under Needs a look or Left out
  await expect(p.getByTestId('game-needs-look')).toHaveCount(0);
  await expect(p.getByTestId('game-left-out')).toHaveCount(0);
  await expectNext(p);
}

async function expectNext(p: Page) {
  const next = p.getByTestId('game-next');
  await expect(next.getByRole('heading', { name: 'What comes next' })).toBeVisible();
  await expect(next).toContainText('Nothing has been created yet.');
  await expect(next).toContainText('an app for iPhone, iPad and Android');
  await expect(next).toContainText('only you can see them');
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OWNER);
  owner = await apiAs(OWNER.email, OWNER.password);
  orgId = (await (await owner.get('/api/org')).json()).id as string;
  // a second person in the same organization, with the Admin role
  await deleteMailFor(OTHER.email);
  const inv = await owner.post('/api/org/invitations', { data: { email: OTHER.email, role: 'admin' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const mail = await waitForMail(OTHER.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1] as string;
  expect(token).toBeTruthy();
  other = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  const acc = await other.post(`/api/invitations/${token}/accept`, {
    data: { displayName: OTHER.name, password: OTHER.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  expect((await (await other.get('/api/org')).json()).id).toBe(orgId);

  const make = async (o: Parameters<typeof browser.newContext>[0], state: APIRequestContext) => {
    const c = await browser.newContext({ ...o, storageState: await state.storageState() });
    contexts.push(c);
    return c.newPage();
  };
  desktop = await make({ viewport: { width: 1280, height: 900 } }, owner);
  phone = await make({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, owner);
  otherPage = await make({ viewport: { width: 1280, height: 900 } }, other);
  before = await created();
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  await pool.end();
});

test('S2 at desktop width: the tile sits beside the other starting points and opens the drop screen', async () => {
  await desktop.goto('/new');
  const tiles = desktop.getByTestId('plan-tiles');
  await expect(tiles.getByTestId('plan-tile-web-game')).toBeVisible();
  await expect(tiles.getByTestId('plan-tile-existing-code')).toBeVisible();
  await openDrop(desktop);
  await expect(desktop.getByTestId('game-choose-files')).toBeVisible();
  await expect(desktop.getByTestId('game-choose-folder')).toBeVisible();
  await expect(desktop.getByTestId('game-phone-help')).toBeHidden();
  // the file picker offers pages, zips and the game's own kinds
  const accept = (await desktop.getByTestId('game-file-input').getAttribute('accept')) ?? '';
  for (const a of ['.html', '.zip']) expect(accept.split(',')).toContain(a);
  await desktop.screenshot({ path: shotPath('game-upload-S2-desktop.png'), fullPage: true });
  // Back returns to the first screen and nothing was made
  await desktop.getByTestId('game-back').click();
  await expect(desktop.getByTestId('plan-describe')).toBeVisible();
  expect(await q('SELECT 1 FROM game_uploads WHERE org_id=$1', [orgId])).toHaveLength(0);
});

test('the example game zip (pictures and sound) gives the right summary at desktop width', async () => {
  await openDrop(desktop);
  gameUploadId = await chooseAndSummarize(desktop, zipFile('farm-memory.zip', EXAMPLE_GAME));
  await expectExampleGame(desktop);
  await desktop.screenshot({ path: shotPath('game-upload-S3-desktop.png'), fullPage: true });
  // a reload comes back to the same summary
  await desktop.reload();
  await expect(desktop.getByTestId('game-summary')).toBeVisible();
  await expectExampleGame(desktop);
  // kept as one private upload of this person, with the zip as one part
  const [row] = await q<{ user_id: string; project_id: string | null; n: string }>(
    'SELECT u.user_id, u.project_id, (SELECT count(*) FROM game_upload_parts p WHERE p.upload_id=u.id) n FROM game_uploads u WHERE u.id=$1',
    [gameUploadId],
  );
  expect(row?.project_id).toBeNull();
  expect(Number(row?.n)).toBe(1);
  const me = (await (await owner.get('/api/auth/me')).json()) as any;
  expect(row?.user_id).toBe(me.user?.id ?? me.id);
});

test('the example HTML file alone gives its own summary at desktop width', async () => {
  await openDrop(desktop);
  await chooseAndSummarize(desktop, htmlFile(EXAMPLE_HTML));
  await expect(desktop.getByTestId('game-title').getByRole('heading', { level: 1 })).toHaveText(
    'Tap the Star',
  );
  await expect(desktop.getByTestId('game-title')).toContainText('from tap-the-star.html');
  await expect(desktop.getByTestId('game-found')).toContainText('1 page');
  await expect(desktop.getByTestId('game-needs-look')).toHaveCount(0);
  await expect(desktop.getByTestId('game-left-out')).toHaveCount(0);
  await expectNext(desktop);
});

test('a folder goes through the same reader and gives the same summary as the zip', async () => {
  const dir = join(E2E_DIR, 'game-upload-folder', 'farm-memory');
  rmSync(dirname(dir), { recursive: true, force: true });
  for (const f of EXAMPLE_GAME) {
    mkdirSync(dirname(join(dir, f.path)), { recursive: true });
    writeFileSync(join(dir, f.path), f.bytes);
  }
  await openDrop(desktop);
  await desktop.getByTestId('game-folder-input').setInputFiles(dir);
  await expect(desktop.getByTestId('game-summary')).toBeVisible({ timeout: 30_000 });
  await expect(desktop.getByTestId('game-title').getByRole('heading', { level: 1 })).toHaveText(
    'Farm Memory',
  );
  await expect(desktop.getByTestId('game-title')).toContainText('from farm-memory/index.html');
  for (const part of ['3 pictures', '3 sounds', '1 script', '1 style sheet', '1 page'])
    await expect(desktop.getByTestId('game-found')).toContainText(part);
  await expect(desktop.getByTestId('game-needs-look')).toHaveCount(0);
  const id = new URL(desktop.url()).searchParams.get('upload');
  // one part per file, each stored under its checked relative path (a string, never a path on disk)
  const parts = await q<{ path: string }>(
    'SELECT path FROM game_upload_parts WHERE upload_id=$1 ORDER BY n',
    [id],
  );
  expect(parts.map((p) => p.path).sort()).toEqual(EXAMPLE_GAME.map((f) => `farm-memory/${f.path}`).sort());
});

test('a game with a missing picture and a library from the internet names both under Needs a look', async () => {
  await openDrop(desktop);
  // a Photoshop file too, so Left out shows as well
  const files = [...BROKEN_GAME, { path: 'art/cover.psd', bytes: new TextEncoder().encode('8BPS') }];
  await chooseAndSummarize(desktop, zipFile('farm-broken.zip', files));
  const look = desktop.getByTestId('game-needs-look');
  await expect(look.getByRole('heading', { name: 'Needs a look' })).toBeVisible();
  await expect(look).toContainText('"images/cow.png" is used by index.html but was not in your files.');
  await expect(look).toContainText(
    'Loads Phaser from the internet; we will put it inside the app so it works offline.',
  );
  await expect(look.getByRole('listitem')).toHaveCount(2);
  await expect(desktop.getByTestId('game-found')).toContainText('2 pictures');
  const left = desktop.getByTestId('game-left-out');
  await expect(left).toContainText('Left out (1)');
  await left.locator('summary').click();
  await expect(left).toContainText('art/cover.psd');
  await expectNext(desktop);
  await desktop.screenshot({ path: shotPath('game-upload-S3-desktop-needs-a-look.png'), fullPage: true });
});

test('a threat file is refused with its own sentence in the browser, and nothing is kept', async () => {
  await openDrop(desktop);
  const overlap = THREATS.find((t) => t.code === 'zip_overlap');
  await desktop.getByTestId('game-file-input').setInputFiles({
    name: 'game.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(overlap!.part.bytes),
  });
  const row = desktop.getByTestId('game-file-row');
  await expect(row).toHaveAttribute('data-state', 'refused');
  await expect(row).toContainText('Not kept');
  await expect(row).toContainText(gameRefusalSentence('zip_overlap'));
  await expect(desktop.getByTestId('game-nothing-kept')).toContainText('None of these files could be kept.');
  await expect(desktop.getByTestId('game-summary')).toHaveCount(0);
  // a .git folder inside a zip: another sentence
  await desktop.getByTestId('game-try-again').click();
  const git = THREATS.find((t) => t.code === 'git_folder');
  await desktop.getByTestId('game-file-input').setInputFiles({
    name: 'game.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(git!.part.bytes),
  });
  await expect(desktop.getByTestId('game-file-row')).toContainText(gameRefusalSentence('git_folder'));
  await desktop.screenshot({ path: shotPath('game-upload-S2-desktop-refused.png'), fullPage: true });
});

test('every threat and limit example is refused with its own sentence by the server, and nothing lands on disk', async () => {
  const sentences = new Map<string, string>();
  for (const t of THREATS) {
    const up = await owner.post('/api/uploads', { data: {} });
    expect(up.status(), await up.text()).toBe(201);
    const id = (await up.json()).id as string;
    const res = await owner.post(`/api/uploads/${id}/files?name=${encodeURIComponent(t.part.path)}`, {
      headers: { 'content-type': 'application/octet-stream' },
      data: Buffer.from(t.part.bytes),
    });
    const body = await res.json();
    let sentence: string;
    if (isPartRefusal(t.code)) {
      expect(res.status(), `${t.code}: ${JSON.stringify(body)}`).toBe(422);
      expect(body.error.details?.reason, t.code).toBe(t.code);
      sentence = body.error.message;
      expect(sentence).toBe(gameRefusalSentence(t.code));
      // nothing of a refused part is kept
      expect(await q('SELECT 1 FROM game_upload_parts WHERE upload_id=$1', [id])).toHaveLength(0);
    } else {
      expect(res.status(), `${t.code}: ${JSON.stringify(body)}`).toBe(200);
      const left = (body.summary.leftOut as any[]).find((l) => l.reason === t.code);
      expect(left, `${t.code} under Left out: ${JSON.stringify(body.summary.leftOut)}`).toBeTruthy();
      sentence = String(left.sentence).replace(/^"[^"]*" /, '');
      // a refused file is never in the Found list
      expect((body.summary.files as any[]).map((f) => f.path)).not.toContain(t.leftOut);
    }
    expect(sentence.length, t.code).toBeGreaterThan(10);
    sentences.set(t.code, sentence);
  }
  // one distinct sentence per reason
  expect(new Set(sentences.values()).size).toBe(THREATS.length);
  expect([...sentences.keys()].sort()).toEqual(THREATS.map((t) => t.code).sort());
  // the size limits the fixtures cannot reach without 20 MB files have their own sentences too
  for (const code of ['file_too_large', 'upload_too_large', 'expanded_too_large', 'entry_too_large'] as const)
    expect(GAME_REFUSALS[code].sentence({ path: 'x' })).not.toBe('');

  // a file over 20 MB: the browser says so before sending, the server refuses it too
  const big = Buffer.alloc(GAME_UPLOAD_LIMITS.maxFileBytes + 1, 0x61);
  const up = await owner.post('/api/uploads', { data: {} });
  const id = (await up.json()).id as string;
  const res = await owner.post(`/api/uploads/${id}/files?name=big.txt`, {
    headers: { 'content-type': 'application/octet-stream' },
    data: big,
  });
  expect(res.status()).toBe(422);
  expect((await res.json()).error.message).toBe(gameRefusalSentence('file_too_large'));

  // nothing was written under a name from the upload (../../<marker>.txt, /tmp/<marker>.txt)
  const hits: string[] = [];
  const scan = (d: string, depth: number) => {
    if (depth < 0 || !existsSync(d)) return;
    let list: import('node:fs').Dirent[] = [];
    try {
      list = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (e.name.includes(DISK_MARKER)) hits.push(join(d, e.name));
      if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') scan(join(d, e.name), depth - 1);
    }
  };
  for (const d of [ROOT, join(ROOT, 'apps/server'), E2E_DIR, tmpdir(), '/tmp']) scan(d, 3);
  for (const f of [
    `/tmp/${DISK_MARKER}.txt`,
    join(ROOT, '..', `${DISK_MARKER}.txt`),
    join(ROOT, '..', '..', `${DISK_MARKER}.txt`),
    join(ROOT, 'apps', `${DISK_MARKER}.txt`),
  ])
    if (existsSync(f)) hits.push(f);
  expect(hits).toEqual([]);
});

test('a zip naming more than 20,000 files says it only checked the first 20,000, and the page stays quick', async () => {
  // 25 pages of 1,000 picture tags each: more references than one upload keeps
  const pages = Array.from({ length: 25 }, (_, p) => ({
    name: `level${p}/index.html`,
    data: `<!doctype html><html><head><title>Level ${p}</title></head><body>${Array.from(
      { length: 1000 },
      (_, i) => `<img src="p${p}-${i}.png">`,
    ).join('')}</body></html>`,
  }));
  await openDrop(desktop);
  const started = Date.now();
  await desktop.getByTestId('game-file-input').setInputFiles({
    name: 'many-levels.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(makeZip(pages)),
  });
  await expect(desktop.getByTestId('game-summary')).toBeVisible({ timeout: 30_000 });
  const look = desktop.getByTestId('game-needs-look');
  await expect(look).toContainText(
    `Your files name more than ${GAME_UPLOAD_LIMITS.maxCheckedRefs} other files or web addresses, so we only checked the first ${GAME_UPLOAD_LIMITS.maxCheckedRefs}.`,
  );
  await expect(look).toContainText('more files are used by the game but were not in your files.');
  await expect(desktop.getByTestId('game-title')).toContainText('We found 25 games');
  const took = Date.now() - started;
  expect(took, `upload to summary took ${took} ms`).toBeLessThan(20_000);
  // the page answers at once after the summary (no long task holds it)
  const t0 = Date.now();
  await desktop.evaluate(() => document.body.getBoundingClientRect());
  expect(Date.now() - t0).toBeLessThan(2_000);
  await desktop.getByTestId('game-start-over').click();
  await expect(desktop.getByTestId('plan-describe')).toBeVisible();
});

test('S2 and S3 at phone width (390 x 844): choose a zip, then an HTML file', async () => {
  await openDrop(phone);
  expect(await noHorizontalScroll(phone)).toBe(true);
  await expect(phone.getByTestId('game-choose-files')).toBeVisible();
  await phone.screenshot({ path: shotPath('game-upload-S2-phone.png'), fullPage: true });
  // a phone cannot pick a folder: the button is hidden and the help says how to make a zip
  // (soft: the rest of the phone flow is still checked when this fails)
  await expect.soft(phone.getByTestId('game-choose-folder')).toBeHidden({ timeout: 5_000 });
  await expect(phone.getByTestId('game-phone-help')).toHaveText(
    'On iPhone: in Files, press and hold the folder, tap Compress, then pick the zip.',
  );
  // the chooser opens from a tap
  const chooser = phone.waitForEvent('filechooser');
  await phone.getByTestId('game-choose-files').tap();
  const fc = await chooser;
  expect(fc.isMultiple()).toBe(true);
  await fc.setFiles(zipFile('farm-memory.zip', EXAMPLE_GAME));
  await expect(phone.getByTestId('game-summary')).toBeVisible({ timeout: 30_000 });
  await expectExampleGame(phone);
  expect(await noHorizontalScroll(phone)).toBe(true);
  await phone.screenshot({ path: shotPath('game-upload-S3-phone.png'), fullPage: true });

  // the broken game on the phone as well
  await phone.getByTestId('game-start-over').tap();
  await openDrop(phone);
  await chooseAndSummarize(phone, zipFile('farm-broken.zip', BROKEN_GAME));
  await expect(phone.getByTestId('game-needs-look')).toContainText('"images/cow.png" is used by index.html');
  await expect(phone.getByTestId('game-needs-look')).toContainText('Loads Phaser from the internet');
  expect(await noHorizontalScroll(phone)).toBe(true);
  await phone.screenshot({ path: shotPath('game-upload-S3-phone-needs-a-look.png'), fullPage: true });

  // an HTML file alone
  await phone.getByTestId('game-start-over').tap();
  await openDrop(phone);
  await chooseAndSummarize(phone, htmlFile(EXAMPLE_HTML));
  await expect(phone.getByTestId('game-title').getByRole('heading', { level: 1 })).toHaveText('Tap the Star');
  await expectNext(phone);
  expect(await noHorizontalScroll(phone)).toBe(true);
});

test('only the uploader can fetch or use the upload: an Admin of the same organization gets a 404', async () => {
  // the owner still has it (the five newest unused uploads are kept; make a fresh one so it is certainly there)
  const up = await owner.post('/api/uploads', { data: {} });
  gameUploadId = (await up.json()).id as string;
  const add = await owner.post(`/api/uploads/${gameUploadId}/files?name=farm-memory.zip`, {
    headers: { 'content-type': 'application/octet-stream' },
    data: Buffer.from(gameZip(EXAMPLE_GAME)),
  });
  expect(add.status(), await add.text()).toBe(200);
  expect((await owner.get(`/api/uploads/${gameUploadId}`)).status()).toBe(200);

  const missing = await owner.get('/api/uploads/00000000-0000-4000-8000-000000000000');
  expect(missing.status()).toBe(404);
  const missingBody = await missing.json();

  const get = await other.get(`/api/uploads/${gameUploadId}`);
  expect(get.status()).toBe(404);
  // the same answer as for an upload that does not exist
  expect(await get.json()).toEqual(missingBody);
  const post = await other.post(`/api/uploads/${gameUploadId}/files?name=extra.html`, {
    headers: { 'content-type': 'application/octet-stream' },
    data: Buffer.from(EXAMPLE_HTML.bytes),
  });
  expect(post.status()).toBe(404);
  const del = await other.delete(`/api/uploads/${gameUploadId}`);
  expect(del.status()).toBe(404);
  // a signed-out visitor gets nothing either
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });
  expect([401, 403]).toContain((await anon.get(`/api/uploads/${gameUploadId}`)).status());
  await anon.dispose();
  // the upload is untouched
  const parts = await q('SELECT 1 FROM game_upload_parts WHERE upload_id=$1', [gameUploadId]);
  expect(parts).toHaveLength(1);
  expect((await owner.get(`/api/uploads/${gameUploadId}`)).status()).toBe(200);

  // in the browser the Admin's link shows no summary
  await otherPage.goto(`/new?upload=${gameUploadId}`);
  await expect(
    otherPage
      .getByRole('alert')
      .or(otherPage.getByText(/not found/i))
      .first(),
  ).toBeVisible();
  await expect(otherPage.getByTestId('game-summary')).toHaveCount(0);
  await expect(otherPage.getByText('Farm Memory')).toHaveCount(0);
});

test('an unused upload is removed 14 days after its last file; a newer one and one used by a project stay', async () => {
  const now = await serverNow();
  const make = async () => {
    const r = await owner.post('/api/uploads', { data: {} });
    return (await r.json()).id as string;
  };
  const old = await make();
  const recent = await make();
  const used = await make();
  const at = (days: number) => new Date(now.getTime() - days * DAY);
  await q('UPDATE game_uploads SET updated_at=$2 WHERE id=$1', [old, at(14.1)]);
  await q('UPDATE game_uploads SET updated_at=$2 WHERE id=$1', [recent, at(13.9)]);
  // a later card sets project_id when a project is made from the upload
  await q('UPDATE game_uploads SET updated_at=$2, project_id=$3 WHERE id=$1', [
    used,
    at(30),
    '00000000-0000-4000-8000-000000000001',
  ]);
  // the test clock endpoint runs the server's housekeeping now (advances nothing)
  await serverNow();
  const left = (
    await q<{ id: string }>('SELECT id FROM game_uploads WHERE id = ANY($1)', [[old, recent, used]])
  ).map((r) => r.id);
  expect(left.sort()).toEqual([recent, used].sort());
  expect((await owner.get(`/api/uploads/${old}`)).status()).toBe(404);
  await q('DELETE FROM game_uploads WHERE id=$1', [used]);
});

test('nothing was created: no project, card, repository, plan draft or build for this organization', async () => {
  expect(await created()).toEqual(before);
});

test('the card attachment pickers offer exactly what the server accepts: no audio or video', async () => {
  const proj = await owner.post('/api/projects', { data: { key: 'GUP', name: 'Game upload pickers' } });
  expect(proj.status(), await proj.text()).toBe(201);
  const projectId = ((await proj.json()).project?.id ?? (await proj.json()).id) as string;
  const check = (accept: string | null) => {
    expect(accept).toBe(ATTACHMENT_ACCEPT);
    expect(accept).not.toMatch(/audio\/|video\//);
    expect(accept).not.toContain('/*');
    for (const a of ['.png', '.pdf', '.zip', '.txt', 'image/jpeg']) expect(accept?.split(',')).toContain(a);
    for (const a of ['.mp3', '.mp4', '.wav', '.mov']) expect(accept?.split(',')).not.toContain(a);
  };
  // the New card form
  await desktop.goto('/cards/new?project=GUP');
  check(await desktop.getByTestId('new-card-file-input').getAttribute('accept'));
  // the attachments of a card
  const card = await owner.post('/api/cards', {
    data: { projectId, title: 'Picker check', cardType: 'feature', specify: false },
  });
  expect(card.status(), await card.text()).toBe(201);
  const ref = (await card.json()).card.ref as string;
  await desktop.goto(`/cards/${ref}`);
  check(await desktop.getByTestId('attachment-input').first().getAttribute('accept'));
  // the server takes a picture and still refuses a sound file as a card attachment (the picker matches it)
  const cardId = (await card.json()).card.id as string;
  const send = (name: string, data: Buffer) =>
    owner.post(`/api/cards/${cardId}/attachments?name=${encodeURIComponent(name)}`, {
      headers: { 'content-type': 'application/octet-stream' },
      data,
    });
  const png = await send('cow.png', Buffer.from(EXAMPLE_GAME.find((f) => f.path.endsWith('.png'))!.bytes));
  expect(png.status(), await png.text()).toBe(201);
  const mp3 = await send('moo.mp3', Buffer.from(EXAMPLE_GAME.find((f) => f.path.endsWith('.mp3'))!.bytes));
  expect(mp3.status(), await mp3.text()).toBeGreaterThanOrEqual(400);
});
