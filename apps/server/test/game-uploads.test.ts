import { randomUUID } from 'node:crypto';
import { GAME_REFUSALS, GAME_UPLOAD_LIMITS, type GameRefusal } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BROKEN_GAME,
  EXAMPLE_GAME,
  gameZip,
  isPartRefusal,
  THREATS,
} from '../../../packages/shared/test/helpers/game-fixtures.ts';
import { makeZip } from '../../../packages/shared/test/helpers/zip.ts';
import { pruneGameUploads } from '../src/commands/game-uploads.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { createTestApp, ORIGIN, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';

let t: TestApp;
let owner: { id: string; cookie: string };
let admin: { id: string; cookie: string };
let member: { id: string; cookie: string };
let stranger: { id: string; cookie: string };
let orgId: string;
const qa = (sql: string, params?: unknown[]) => q(sql, params) as unknown as Promise<any[]>;

beforeAll(async () => {
  t = await createTestApp();
  owner = await t.userSession(uniqueEmail('owner'));
  orgId = await t.createOrg(owner.id, 'Game studio');
  admin = await t.userSession(uniqueEmail('admin'));
  await t.addOrgMember(orgId, admin.id, 'admin', owner.id);
  member = await t.userSession(uniqueEmail('member'));
  await t.addOrgMember(orgId, member.id, 'member', owner.id);
  stranger = await t.userSession(uniqueEmail('stranger'));
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

const as = (u: { cookie: string }, org = orgId) => ({ cookie: u.cookie, 'x-aom-org': org });

const create = (u: { cookie: string } = owner, org = orgId) =>
  t.req('POST', '/api/uploads', { cookie: u.cookie, body: {}, headers: { 'x-aom-org': org } });

const send = (id: string, name: string, bytes: Uint8Array, u: { cookie: string } = owner, path?: string) =>
  t.app.inject({
    method: 'POST',
    url: `/api/uploads/${id}/files?name=${encodeURIComponent(name)}${path ? `&path=${encodeURIComponent(path)}` : ''}`,
    headers: { origin: ORIGIN, 'content-type': 'application/octet-stream', ...as(u) },
    payload: Buffer.from(bytes),
  });

async function newUpload(): Promise<string> {
  const r = await create();
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

async function counts() {
  const [row] = await qa(
    `SELECT (SELECT count(*) FROM projects)::int AS projects, (SELECT count(*) FROM cards)::int AS cards,
            (SELECT count(*) FROM project_repos)::int AS repos, (SELECT count(*) FROM bootstrap_jobs)::int AS jobs,
            (SELECT count(*) FROM project_plan_drafts)::int AS drafts, (SELECT coalesce(max(seq),0)::text FROM events) AS seq`,
  );
  return row;
}

describe('game uploads', () => {
  it('reads the example game sent as folder files and as a zip, and creates nothing else', async () => {
    const before = await counts();
    const id = await newUpload();
    let last: any;
    for (const f of EXAMPLE_GAME) {
      const name = f.path.split('/').pop() as string;
      const r = await send(id, name, f.bytes, owner, `FarmMemory/${f.path}`);
      expect(r.statusCode, r.body).toBe(200);
      last = r.json();
    }
    expect(last.summary.games[0]).toMatchObject({ page: 'FarmMemory/index.html', title: 'Farm Memory' });
    expect(last.summary.totals.byGroup).toEqual({ page: 1, script: 1, style: 1, picture: 3, sound: 3 });
    expect(last.summary.notices).toEqual([]);
    expect(last.parts).toHaveLength(9);

    const zipId = await newUpload();
    const z = await send(zipId, 'farm.zip', gameZip(BROKEN_GAME));
    expect(z.statusCode, z.body).toBe(200);
    const sentences = z.json().summary.notices.map((n: { sentence: string }) => n.sentence);
    expect(sentences).toContain('"images/cow.png" is used by index.html but was not in your files.');
    expect(sentences.some((s: string) => s.startsWith('Loads Phaser from the internet'))).toBe(true);

    const got = await t.req('GET', `/api/uploads/${zipId}`, {
      cookie: owner.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(got.status).toBe(200);
    expect(got.body.summary).toEqual(z.json().summary);
    expect(await counts()).toEqual(before);
  });

  it.each(THREATS.filter((x) => isPartRefusal(x.code)).map((x) => [x.code, x] as const))(
    'refuses a %s file with its sentence and keeps nothing of it',
    async (code, x) => {
      const id = await newUpload();
      const r = await send(id, x.part.path, x.part.bytes);
      expect(r.statusCode).toBe(422);
      expect(r.json()).toMatchObject({
        error: { code: 'game_upload_refused', message: GAME_REFUSALS[code as GameRefusal].sentence({}) },
      });
      expect(await qa('SELECT 1 FROM game_upload_parts WHERE upload_id=$1', [id])).toHaveLength(0);
    },
  );

  it('lists a left-out file and keeps no bytes for it', async () => {
    const id = await newUpload();
    const r = await send(id, 'save.php', new TextEncoder().encode('<?php echo 1;'));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().summary.leftOut).toEqual([
      expect.objectContaining({ path: 'save.php', reason: 'server_code' }),
    ]);
    const [part] = await qa('SELECT data FROM game_upload_parts WHERE upload_id=$1', [id]);
    expect(part.data).toBeNull();
  });

  it('leaves out a name with a NUL in it with its sentence, as a loose file and inside a zip', async () => {
    const id = await newUpload();
    const loose = await send(id, 'a\u0000.html', new TextEncoder().encode('<p>x</p>'));
    expect(loose.statusCode, loose.body).toBe(200);
    const zip = makeZip([
      { name: 'index.html', data: '<title>x</title>' },
      { name: 'b\u0000.png', data: 'x' },
    ]);
    const r = await send(id, 'game.zip', zip);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().summary.leftOut).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'a�.html',
          reason: 'path_bad_characters',
          sentence: GAME_REFUSALS.path_bad_characters.sentence({ path: 'a�.html', ext: 'html' }),
        }),
        expect.objectContaining({ path: 'b�.png', reason: 'path_bad_characters' }),
      ]),
    );
    const parts = await qa('SELECT path FROM game_upload_parts WHERE upload_id=$1 ORDER BY n', [id]);
    expect(parts.map((p) => p.path)).toEqual(['a�.html', 'game.zip']);
  });

  it('answers 404 to anyone but the uploader, an Admin of the same organization included', async () => {
    const id = await newUpload();
    const bytes = EXAMPLE_GAME[0]?.bytes as Uint8Array;
    for (const other of [admin, member, stranger]) {
      const org = other === stranger ? stranger.id : orgId;
      const get = await t.req('GET', `/api/uploads/${id}`, {
        cookie: other.cookie,
        headers: { 'x-aom-org': org },
      });
      expect(get.status).toBe(404);
      const post = await send(id, 'index.html', bytes, other);
      expect(post.statusCode).toBe(other === stranger ? 403 : 404);
      const del = await t.req('DELETE', `/api/uploads/${id}`, {
        cookie: other.cookie,
        headers: { 'x-aom-org': org },
      });
      expect(del.status).toBe(404);
    }
    // the uploader in another organization of theirs does not see it either
    const own = await t.req('GET', `/api/uploads/${id}`, {
      cookie: owner.cookie,
      headers: { 'x-aom-org': owner.id },
    });
    expect(own.status).toBe(404);
    const mine = await t.req('GET', `/api/uploads/${id}`, {
      cookie: owner.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(mine.status).toBe(200);
    const unknown = await t.req('GET', `/api/uploads/${randomUUID()}`, {
      cookie: owner.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(unknown.status).toBe(404);
  });

  it('lets only the Owner and Admins start an upload', async () => {
    expect((await create(member)).status).toBe(403);
    expect((await create(admin)).status).toBe(201);
  });

  it('deletes an upload and its parts', async () => {
    const id = await newUpload();
    await send(id, 'index.html', EXAMPLE_GAME[0]?.bytes as Uint8Array);
    const del = await t.req('DELETE', `/api/uploads/${id}`, {
      cookie: owner.cookie,
      headers: { 'x-aom-org': orgId },
    });
    expect(del.status).toBe(204);
    expect(await qa('SELECT 1 FROM game_upload_parts WHERE upload_id=$1', [id])).toHaveLength(0);
  });

  it('keeps an upload and its parts over a projection rebuild', async () => {
    const id = await newUpload();
    await send(id, 'index.html', EXAMPLE_GAME[0]?.bytes as Uint8Array);
    const before = await qa('SELECT n, path, sha256, data FROM game_upload_parts WHERE upload_id=$1', [id]);
    await rebuildProjections(t.app.ctx.pool, t.app.ctx.store, t.clock.now());
    expect(await qa('SELECT 1 FROM game_uploads WHERE id=$1', [id])).toHaveLength(1);
    expect(await qa('SELECT n, path, sha256, data FROM game_upload_parts WHERE upload_id=$1', [id])).toEqual(
      before,
    );
  });

  it('keeps no more references over all files of one upload than the budget, and says so', async () => {
    const id = await newUpload();
    const limit = GAME_UPLOAD_LIMITS.maxCheckedRefs;
    const files = limit / 1000 + 1;
    let last: any;
    for (let p = 0; p < files; p++) {
      const page = Array.from({ length: 1000 }, (_, i) => `<img src=${p}-${i}.png>`).join('');
      const r = await send(
        id,
        `p${p}.html`,
        new TextEncoder().encode(page),
        owner,
        `${'f'.repeat(190)}/p${p}.html`,
      );
      expect(r.statusCode, r.body).toBe(200);
      last = r.json();
    }
    const parts = await qa('SELECT scan FROM game_upload_parts WHERE upload_id=$1 ORDER BY n', [id]);
    expect(parts).toHaveLength(files);
    const kept = parts.reduce((n, p) => n + p.scan.files[0].refs.length, 0);
    expect(kept).toBe(limit);
    expect(parts.at(-1).scan).toMatchObject({ refsCut: true, files: [{ refs: [] }] });
    // the stored references hold no folder
    expect(parts[0].scan.files[0].refs[0]).toBe('0-0.png');
    expect(last.summary.notices.some((n: { code: string }) => n.code === 'not_all_checked')).toBe(true);
  });

  it('keeps at most five unused uploads per person', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push(await newUpload());
      t.clock.advance(1000);
    }
    const left = await qa(
      'SELECT id FROM game_uploads WHERE user_id=$1 AND org_id=$2 AND project_id IS NULL',
      [owner.id, orgId],
    );
    expect(left).toHaveLength(5);
    expect(left.map((r) => r.id)).not.toContain(ids[0]);
  });

  // Last: moving the clock 15 days ends the sessions.
  it('removes an unused upload 14 days after its last file', async () => {
    const old = await newUpload();
    await send(old, 'index.html', EXAMPLE_GAME[0]?.bytes as Uint8Array);
    const used = await newUpload();
    await qa('UPDATE game_uploads SET project_id=$2 WHERE id=$1', [used, randomUUID()]);
    t.clock.advance(1 * 86_400_000);
    const recent = await newUpload();
    t.clock.advance(14 * 86_400_000 - 3_600_000);
    await pruneGameUploads(t.app.ctx);
    const left = (await qa('SELECT id FROM game_uploads WHERE id = ANY($1)', [[old, used, recent]])).map(
      (r) => r.id,
    );
    expect(left.sort()).toEqual([used, recent].sort());
    expect(await qa('SELECT 1 FROM game_upload_parts WHERE upload_id=$1', [old])).toHaveLength(0);
  });
});
