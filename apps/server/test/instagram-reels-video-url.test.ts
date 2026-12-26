import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ReelsCheck, VideoScript } from '@aom/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVideoDestinationClient } from '../src/video/destinations.ts';
import { type RenderFn, videoTick } from '../src/video/sweep.ts';
import type { YouTubeClient } from '../src/video/youtube.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { clearPlatformTeam, designatePlatformTeam } from './helpers/platform-team.ts';
import { ok } from './helpers/world.ts';

/**
 * Instagram Reels through the standard `video_url` route: the real destination client and the real worker against a mock
 * Meta (a stubbed `fetch`). The mock fetches the Reel through the signed link with the server's own route, the way Meta does.
 * Nothing leaves the process.
 */
type Req = { url: string; method: string; body: string };
type Status = { status_code: string; status?: string };

let reqs: Req[] = [];
/** What the mock answers to a container status poll: (container id, poll number of that container) */
let statusFor: (id: string, poll: number) => Status = () => ({ status_code: 'FINISHED' });
/** Runs on the first poll of every container, where the mock Meta fetches the signed link. */
let onFirstPoll: (c: Container) => Promise<void> = async () => {};
type Container = {
  id: string;
  videoUrl: string;
  polls: number;
  fetched: Array<{ status: number; bytes: number }>;
};
let containers: Container[] = [];

let t: TestApp;
let videoDir: string;
let sa: { id: string; cookie: string };
const api = (method: string, url: string, body?: unknown) =>
  t.req(method, url, { cookie: sa.cookie, ...(body !== undefined ? { body } : {}) });

const SHORT: VideoScript = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, '../../../packages/video/test/fixtures/agents-short.json'),
    'utf8',
  ),
);
const fakeRender: RenderFn = async (s, { outDir }) => {
  mkdirSync(outDir, { recursive: true });
  const f = (name: string, body: string) => {
    const p = join(outDir, name);
    writeFileSync(p, body);
    return p;
  };
  return {
    artifacts: {
      video: f('short.mp4', 'fake mp4 bytes'.repeat(100)),
      captionsVtt: f('captions.vtt', 'WEBVTT\n'),
      captionsSrt: f('captions.srt', '1\n'),
      thumb: null,
      script: f('script.json', JSON.stringify(s)),
      description: f('description.txt', s.meta.description),
      log: f('render.log', 'ok'),
    },
    durationSeconds: 45,
    bytes: 1400,
  };
};
const passedCheck = (): ReelsCheck => ({
  passed: true,
  checkedAt: new Date().toISOString(),
  failed: [],
  warnings: [],
  measured: { fps: 30 },
});
const tick = () =>
  videoTick(t.app.ctx, {
    render: fakeRender,
    sleep: async () => {},
    reelsCheck: async () => passedCheck(),
    reelsCopy: async (_src: string, out: string) => {
      writeFileSync(out, 'copy bytes'.repeat(50));
      return {
        file: out,
        bytes: 500,
        durationS: 45,
        videoKbps: 1400,
        passes: 1,
        sizeOk: true,
        audioVideoDeltaS: 0,
        warnings: [],
        check: passedCheck(),
      };
    },
  });
const share = async (id: string) =>
  (await q(`SELECT * FROM social_shares WHERE post_id=$1 AND network='instagram'`, [id]))[0] as Record<
    string,
    any
  >;
const due = (id: string) =>
  q(`UPDATE social_shares SET next_attempt_at = now() - interval '5 seconds' WHERE post_id=$1`, [id]);
const GRAPH_ID = /^\/v[\d.]+\/([^/]+)$/;

const start = async (ref: string) => {
  const p = (await ok(
    api('POST', '/api/platform/video/posts', {
      kind: 'article',
      format: 'short',
      ref,
      script: { ...SHORT, kind: 'article', ref },
    }),
    201,
  )) as { id: string };
  await ok(
    api('POST', `/api/platform/video/posts/${p.id}/schedule`, { mode: 'now', destinations: ['instagram'] }),
  );
  return p;
};
/** Ticks until the share has reached one of the statuses (or the ticks run out). */
const run = async (id: string, until: string[], max = 6) => {
  for (let i = 0; i < max; i++) {
    await tick();
    if (until.includes((await share(id))?.status)) break;
  }
  return share(id);
};
const publishes = () => reqs.filter((r) => r.url.includes('/media_publish'));
const creates = () =>
  reqs.filter((r) => r.method === 'POST' && /\/ig-17841\/media$/.test(new URL(r.url).pathname));

beforeAll(async () => {
  videoDir = mkdtempSync(join(tmpdir(), 'ig-video-url-'));
  t = await createTestApp({
    env: { AOM_VIDEO_DIR: videoDir, AOM_YOUTUBE_CLIENT_ID: 'cid', AOM_YOUTUBE_CLIENT_SECRET: 'csecret' },
  });
  t.app.ctx.youtube = {
    accessToken: async () => 'access',
    channelMine: async () => ({ id: 'UC1', title: 'Guildwise HQ', verified: true }),
  } as unknown as YouTubeClient;
  // the real client publishes; only the account lookup of the channel setup is answered locally
  t.app.ctx.videoDestinations = {
    ...createVideoDestinationClient(),
    instagramAccount: async () => ({ username: 'ig_test' }),
  };
  sa = await t.superAdminSession();
  await ok(
    api('PATCH', '/api/platform/video/settings', {
      enabled: true,
      schedule: {
        short: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], renderLeadHours: 168 },
        long: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], renderLeadHours: 168 },
      },
    }),
  );
  await ok(
    api('PUT', '/api/platform/social/channels/youtube', { refreshToken: '1//0g-refresh-token-value' }),
  );
  await ok(
    api('PUT', '/api/platform/social/channels/instagram', {
      accountId: 'ig-17841',
      accountName: 'instagram',
      accessToken: 'instagram-secret-token-0123456789',
    }),
  );
  const owner = await t.userSession(`igv-${randomUUID().slice(0, 8)}@example.test`, 'admin');
  const proj = await ok<any>(
    t.req('POST', '/api/projects', { cookie: owner.cookie, body: { key: 'IGV', name: 'Platform' } }),
    201,
  );
  await designatePlatformTeam(t, owner.id, proj.project.id);
});
afterAll(async () => {
  await clearPlatformTeam(t);
  rmSync(videoDir, { recursive: true, force: true });
  await t.close();
  await closeAdminPool();
});

beforeEach(async () => {
  await q('DELETE FROM social_shares');
  await q('DELETE FROM video_renders');
  await q('DELETE FROM video_posts');
  await q(`UPDATE social_channels SET status='ok', alerted_at=NULL`);
  t.clock.setOffset(0);
  reqs = [];
  containers = [];
  statusFor = () => ({ status_code: 'FINISHED' });
  onFirstPoll = async (c) => {
    // Meta fetches the Reel from the signed link, with the server's own route
    const r = await t.req('GET', new URL(c.videoUrl).pathname);
    c.fetched.push({ status: r.status, bytes: Number(r.headers['content-length'] ?? 0) });
  };
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const body = init.body ? String(init.body) : '';
    reqs.push({ url, method, body });
    const u = new URL(url);
    if (u.host !== 'graph.facebook.com') return new Response('unexpected host', { status: 599 });
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (method === 'POST' && u.pathname.endsWith('/ig-17841/media')) {
      const c: Container = {
        id: `ig-container-${containers.length + 1}`,
        videoUrl: new URLSearchParams(body).get('video_url') ?? '',
        polls: 0,
        fetched: [],
      };
      containers.push(c);
      return json({ id: c.id });
    }
    if (method === 'POST' && u.pathname.endsWith('/media_publish')) return json({ id: 'ig-media-1' });
    const id = GRAPH_ID.exec(u.pathname)?.[1] ?? '';
    if (u.searchParams.get('fields')?.startsWith('status_code')) {
      const c = containers.find((x) => x.id === id);
      if (!c) return new Response('{}', { status: 404 });
      if (c.polls === 0) await onFirstPoll(c);
      c.polls++;
      return json(statusFor(id, c.polls));
    }
    if (u.searchParams.get('fields') === 'permalink')
      return json({ permalink: 'https://www.instagram.com/reel/abc/' });
    return new Response('{}', { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const noResumable = () => {
  expect(reqs.some((r) => /rupload\.facebook\.com|ig-api-upload/.test(r.url))).toBe(false);
  expect(reqs.some((r) => r.body.includes('upload_type'))).toBe(false);
};

describe('Instagram Reels through video_url, against a mock Meta', () => {
  it('publishes end to end: one container with the signed link, polls until FINISHED, then media_publish once', async () => {
    let seq = 0;
    statusFor = () => ({ status_code: ++seq < 4 ? 'IN_PROGRESS' : 'FINISHED' });
    const p = await start('igv-happy');
    const s = await run(p.id, ['sent', 'failed']);
    expect([s.status, s.external_id]).toEqual(['sent', 'ig-media-1']);
    expect(creates()).toHaveLength(1);
    const form = new URLSearchParams(creates()[0]?.body);
    expect(form.get('media_type')).toBe('REELS');
    expect(form.get('video_url')).toMatch(
      new RegExp(
        `^https?://[^/]+/api/public/video-media/s/${p.id}/[A-Za-z0-9_-]{22}/\\d+/[A-Za-z0-9_-]{43}/video\\.mp4$`,
      ),
    );
    expect(form.has('upload_type')).toBe(false);
    // the mock fetched the file through the signed link and the server accepted it
    expect(containers[0]?.fetched).toEqual([{ status: 200, bytes: 1400 }]);
    expect(containers[0]?.videoUrl).toBe(form.get('video_url'));
    // media_publish came after the FINISHED poll, once
    expect(publishes()).toHaveLength(1);
    expect(containers[0]?.polls).toBe(4);
    const publishAt = reqs.findIndex((r) => r.url.includes('/media_publish'));
    expect(reqs.slice(0, publishAt).filter((r) => r.url.includes('status_code'))).toHaveLength(4);
    noResumable();
    // the link stops working once the post is out
    expect((await t.req('GET', new URL(form.get('video_url') as string).pathname)).status).not.toBe(200);
  });

  it('keeps polling across worker calls while IN_PROGRESS: one container, one link, no early publish', async () => {
    statusFor = () => ({ status_code: 'IN_PROGRESS' });
    const p = await start('igv-poll');
    const waiting = await run(p.id, ['sent', 'failed'], 3);
    expect(waiting.status).toBe('pending');
    expect(publishes()).toHaveLength(0);
    statusFor = () => ({ status_code: 'FINISHED' });
    await due(p.id);
    const s = await run(p.id, ['sent', 'failed']);
    expect([s.status, s.external_id]).toEqual(['sent', 'ig-media-1']);
    expect(creates()).toHaveLength(1);
    expect(publishes()).toHaveLength(1);
    noResumable();
  });

  it('a container that never leaves IN_PROGRESS ends failed at the 12 hour bound, never published', async () => {
    statusFor = () => ({ status_code: 'IN_PROGRESS' });
    const p = await start('igv-never');
    expect((await run(p.id, ['sent', 'failed'], 3)).status).toBe('pending');
    t.clock.advance(13 * 3600_000);
    await due(p.id);
    const s = await run(p.id, ['sent', 'failed'], 2);
    expect(s.status).toBe('failed');
    expect(s.error).toMatch(/still processing/);
    expect(publishes()).toHaveLength(0);
  });

  it('a container ERROR stores Meta text and code, the strict copy goes through video_url once, then the Desk item', async () => {
    statusFor = () => ({
      status_code: 'ERROR',
      status: 'Error: Media upload has failed with error code 2207026',
    });
    const p = await start('igv-error');
    const s = await run(p.id, ['failed'], 8);
    expect(s.status).toBe('failed');
    expect(publishes()).toHaveLength(0);
    // the original and the copy: two containers, two different signed links, each fetched once through the route
    expect(containers.map((c) => c.id)).toEqual(['ig-container-1', 'ig-container-2']);
    expect(containers[0]?.videoUrl).not.toBe(containers[1]?.videoUrl);
    expect(containers[0]?.fetched).toEqual([{ status: 200, bytes: 1400 }]);
    expect(containers[1]?.fetched).toEqual([{ status: 200, bytes: 500 }]);
    expect(s.detail?.igFallback).toMatchObject({
      status: 'refused',
      original: {
        diagnosis: {
          stage: 'processing',
          errorCode: 2207026,
          container: { id: 'ig-container-1', statusCode: 'ERROR' },
        },
      },
      copy: { diagnosis: { errorCode: 2207026, container: { id: 'ig-container-2' } } },
    });
    expect(JSON.stringify(s.detail)).not.toContain('instagram-secret-token');
    expect(JSON.stringify(s.detail)).not.toMatch(/video-media\/s\/[^"]*\/video\.mp4/);
    const items = (await q(`SELECT * FROM desk_items WHERE subject_key=$1`, [
      `video-ig-manual:${p.id}`,
    ])) as Array<Record<string, any>>;
    expect(items).toHaveLength(1);
    expect(items[0]?.data).toMatchObject({
      downloadPath: `/api/platform/video/posts/${p.id}/shares/instagram/reels-copy.mp4`,
    });
    noResumable();
  });

  it('a link that expired before Meta fetched it fails with a stored "link expired" reason, never published', async () => {
    onFirstPoll = async (c) => {
      t.clock.advance(16 * 60_000); // past the 15 minute link
      const r = await t.req('GET', new URL(c.videoUrl).pathname);
      c.fetched.push({ status: r.status, bytes: 0 });
    };
    statusFor = () => ({
      status_code: 'ERROR',
      status: 'Error: Media upload has failed with error code 2207052',
    });
    const p = await start('igv-expired');
    let s = await run(p.id, ['pending', 'failed'], 4);
    expect(s.status).toBe('pending');
    expect(s.error).toMatch(/link expired/);
    expect(s.detail?.metaDiagnosis).toMatchObject({
      errorType: 'link_expired',
      errorCode: 2207052,
      container: { id: expect.stringMatching(/^ig-container-/) },
    });
    expect(containers[0]?.fetched[0]?.status).not.toBe(200);
    expect(publishes()).toHaveLength(0);
    // run the attempts out: each one has a new container and a new link
    for (let i = 0; i < 6 && s.status !== 'failed'; i++) {
      await due(p.id);
      await tick();
      s = await share(p.id);
    }
    expect(s.status).toBe('failed');
    expect(s.error).toMatch(/gave up after 4 attempts.*link expired/);
    expect(containers).toHaveLength(4);
    expect(new Set(containers.map((c) => c.videoUrl)).size).toBe(4);
    expect(publishes()).toHaveLength(0);
    noResumable();
  });

  it('a container saved by the earlier resumable route is never polled or published: a new container is made', async () => {
    const p = await start('igv-legacy');
    await q(
      `UPDATE social_shares SET detail = jsonb_set(COALESCE(detail,'{}'::jsonb), '{dest}', '{"igContainer":"legacy-c","igUploaded":true}'::jsonb) WHERE post_id=$1 AND network='instagram'`,
      [p.id],
    );
    const s = await run(p.id, ['sent', 'failed']);
    expect([s.status, s.external_id]).toEqual(['sent', 'ig-media-1']);
    expect(reqs.some((r) => r.url.includes('legacy-c') || r.body.includes('legacy-c'))).toBe(false);
    expect(creates()).toHaveLength(1);
    expect(containers[0]?.fetched).toEqual([{ status: 200, bytes: 1400 }]);
    noResumable();
  });
});
