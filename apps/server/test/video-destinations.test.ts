import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HASHTAG_POOLS, type ReelsCheck, type VideoScript } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptSecret, signingKey } from '../src/auth/secrets.ts';
import { storeCoverAsset } from '../src/commands/blog-cover.ts';
import { slipVideoPost } from '../src/commands/video-posts.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import {
  DestinationError,
  type DestinationIO,
  type DestinationOutcome,
  type DestinationPayload,
  IG_PROCESSING_ATTEMPTS,
  type TikTokCreatorInfo,
  type TikTokTokens,
  type VideoDestinationClient,
} from '../src/video/destinations.ts';
import { signedMediaUrl } from '../src/video/media-url.ts';
import {
  cleanupReelsCopies,
  cleanupVideos,
  type RenderFn,
  videoTick,
  videoWatch,
} from '../src/video/sweep.ts';
import type { YouTubeClient } from '../src/video/youtube.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';
import { blogContent, CaptureMailer } from './helpers/blog.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { clearPlatformTeam, designatePlatformTeam } from './helpers/platform-team.ts';
import { coverImages } from './helpers/png.ts';
import { ok } from './helpers/world.ts';

type Step =
  | 'ok'
  | 'auth'
  | 'retry'
  | 'final'
  | 'processing'
  | 'igtransient'
  | 'igfile'
  | 'igcontainer'
  | 'igerror'
  | 'igfetch'
  | 'handed';

/** Every destination at once, scripted per network. Nothing here reaches a real network. */
class FakeDestinations implements VideoDestinationClient {
  payloads: DestinationPayload[] = [];
  script: Record<string, Step[]> = {};
  resumed: Array<Record<string, unknown>> = [];
  exchanges: Array<{ code: string; redirectUri: string }> = [];
  refreshes: string[] = [];
  creator: TikTokCreatorInfo = {
    nickname: 'Guildwise',
    username: 'guildwisehq',
    avatarUrl: 'https://p16.tiktokcdn.test/a.jpg',
    privacyLevelOptions: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'],
    commentDisabled: false,
    duetDisabled: true,
    stitchDisabled: false,
    maxVideoPostDurationSec: 600,
  };
  igError = false;
  /** Runs inside every publish call, before the scripted step (Meta fetching the signed address, for example). */
  onPublish: ((p: DestinationPayload, io: DestinationIO) => Promise<void>) | null = null;
  async publish(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome> {
    this.payloads.push(p);
    // the destination's own progress; the signed-address grant the worker issues for Instagram is not part of it
    const { igMedia: _grant, ...progress } = io.state;
    this.resumed.push(progress);
    if (this.onPublish) await this.onPublish(p, io);
    const step = this.script[p.network]?.shift() ?? 'ok';
    if (step === 'igerror') {
      // the container went to ERROR after Meta fetched the file: the file was refused
      const e = new DestinationError(
        'file',
        'Instagram could not process the video: ERROR Error: 2207026',
        'ig_container_error',
      );
      e.diagnosis = {
        at: '2026-12-09T14:00:00.000Z',
        stage: 'processing',
        httpStatus: 200,
        errorType: null,
        errorCode: null,
        message: null,
        debugInfo: null,
        fbtraceId: `trace-err-${this.payloads.filter((x) => x.network === p.network).length}`,
        body: null,
        container: { id: 'c-1', statusCode: 'ERROR', status: 'Error: 2207026' },
      };
      throw e;
    }
    if (step === 'igfetch')
      throw new DestinationError(
        'retry',
        'Instagram could not process the video: ERROR Error: 2207052',
        'ig_fetch_failed',
        IG_PROCESSING_ATTEMPTS,
      );
    if (step === 'handed') {
      // Meta has the address and is fetching/processing: the upload request answered, not published yet
      io.state.igUploaded = true;
      await io.save();
      return { done: false, retryInMs: 60_000, note: `${p.network} is still processing the video` };
    }
    if (step === 'auth') throw new DestinationError('auth', 'HTTP 401: token expired');
    if (step === 'retry') throw new DestinationError('retry', 'HTTP 503: try later');
    if (step === 'final') throw new DestinationError('final', 'HTTP 400: the video is not acceptable');
    if (step === 'igfile') {
      const e = new DestinationError(
        'file',
        'Instagram upload: HTTP 400: ProcessingFailedError',
        'ig_processing_failed',
      );
      e.diagnosis = {
        at: '2026-12-06T08:40:00.000Z',
        stage: 'upload',
        httpStatus: 400,
        errorType: 'ProcessingFailedError',
        errorCode: null,
        message: 'Request processing failed',
        debugInfo: { retriable: false },
        fbtraceId: `trace-${this.payloads.filter((x) => x.network === p.network).length}`,
        body: null,
        container: { id: 'c-1', statusCode: null, status: null },
      };
      throw e;
    }
    if (step === 'igcontainer') {
      const e = new DestinationError('final', 'Instagram container: HTTP 400: Invalid parameter');
      e.diagnosis = {
        at: '2026-12-08T08:40:00.000Z',
        stage: 'container',
        httpStatus: 400,
        errorType: 'OAuthException',
        errorCode: 100,
        message: 'Invalid parameter',
        debugInfo: null,
        fbtraceId: 'trace-container',
        body: null,
        container: null,
      };
      throw e;
    }
    if (step === 'igtransient')
      throw new DestinationError(
        'retry',
        'Instagram upload: HTTP 400: ProcessingFailedError',
        'ig_processing',
        IG_PROCESSING_ATTEMPTS,
      );
    if (step === 'processing') {
      io.state.stage = 'uploaded';
      await io.save();
      return { done: false, retryInMs: 60_000, note: `${p.network} is still processing the video` };
    }
    const n = this.payloads.filter((x) => x.network === p.network).length;
    return { done: true, externalId: `${p.network}-${n}`, url: `https://${p.network}.test/v/${n}` };
  }
  async tiktokCreatorInfo() {
    return this.creator;
  }
  async tiktokToken(
    grant: { code: string; redirectUri: string } | { refreshToken: string },
  ): Promise<TikTokTokens> {
    if ('code' in grant) this.exchanges.push(grant);
    else this.refreshes.push(grant.refreshToken);
    return {
      accessToken: `tt-access-${this.exchanges.length + this.refreshes.length}`,
      refreshToken: `tt-refresh-${this.exchanges.length + this.refreshes.length}`,
      expiresAt: new Date(Date.now() + 86_400_000),
      openId: 'open-id-1',
    };
  }
  revoked: string[] = [];
  async tiktokRevoke(accessToken: string) {
    this.revoked.push(accessToken);
  }
  async instagramAccount(accountId: string) {
    if (this.igError) throw new DestinationError('final', 'Graph error 100: no such account');
    return { username: `ig_${accountId}` };
  }
  reset() {
    this.payloads = [];
    this.script = {};
    this.resumed = [];
    this.exchanges = [];
    this.refreshes = [];
    this.revoked = [];
    this.igError = false;
    this.onPublish = null;
  }
}

/** Just enough YouTube to count as "connected": no test here uploads to it. */
const fakeYoutube = {
  accessToken: async () => 'access',
  channelMine: async () => ({ id: 'UC1', title: 'Guildwise HQ', verified: true }),
} as unknown as YouTubeClient;

const SHORT: VideoScript = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, '../../../packages/video/test/fixtures/agents-short.json'),
    'utf8',
  ),
);
const shortScript = (ref: string): VideoScript => ({ ...SHORT, kind: 'article', ref });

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

let t: TestApp;
let sa: { id: string; email: string; cookie: string };
let videoDir: string;
const dest = new FakeDestinations();
const mail = new CaptureMailer();
const api = (method: string, url: string, body?: unknown, cookie = sa.cookie) =>
  t.req(method, url, { cookie, ...(body !== undefined ? { body } : {}) });
const failedCheck = (): ReelsCheck => ({
  passed: false,
  checkedAt: new Date().toISOString(),
  failed: [
    { rule: 'edit_list', message: 'edit list present (vide, soun)', measured: 'vide, soun', limit: 'none' },
    { rule: 'frame_rate', message: 'frame rate 120 > 60', measured: '120', limit: '23-60' },
  ],
  warnings: [],
  measured: { fps: 120 },
});
const passedCheck = (): ReelsCheck => ({ ...failedCheck(), passed: true, failed: [] });
const reels = { calls: 0, next: failedCheck as () => ReelsCheck };
/** The strict Reels copy: no ffmpeg here, a small file is written where the real one would write it. */
const copy = { calls: 0, fail: false };
const tick = () =>
  videoTick(t.app.ctx, {
    render: fakeRender,
    reelsCopy: async (_src: string, out: string) => {
      copy.calls++;
      if (copy.fail) throw new Error('ffmpeg failed: boom');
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
    reelsCheck: async () => {
      reels.calls++;
      return reels.next();
    },
  });
const post = (id: string) => ok(api('GET', `/api/platform/video/posts/${id}`));
const submit = (ref: string, extra: Record<string, unknown> = {}) =>
  ok(
    api('POST', '/api/platform/video/posts', {
      kind: 'article',
      format: 'short',
      ref,
      script: shortScript(ref),
      ...extra,
    }),
    201,
  );
const sched = (id: string, body: Record<string, unknown> = {}) =>
  api('POST', `/api/platform/video/posts/${id}/schedule`, body);
const TIKTOK_PRIVATE = {
  privacy: 'SELF_ONLY',
  allowComment: true,
  allowDuet: false,
  allowStitch: false,
  commercial: { on: false, yourBrand: false, brandedContent: false },
  consent: true,
};
/** The slot of the post has come (without moving the clock, which would end the test session). */
const slotComes = async (id: string) => {
  await q(`UPDATE video_posts SET slot_at = now() - interval '5 seconds' WHERE id=$1`, [id]);
  await q(
    `UPDATE social_shares SET next_attempt_at = now() - interval '5 seconds' WHERE post_id=$1 AND status='pending'`,
    [id],
  );
};
const shares = async (id: string) =>
  (await q('SELECT * FROM social_shares WHERE post_id=$1 ORDER BY network', [id])) as Array<
    Record<string, any>
  >;
const share = async (id: string, network: string) => (await shares(id)).find((s) => s.network === network);
const shortSettings = (over: Record<string, unknown> = {}) =>
  ok(
    api('PATCH', '/api/platform/video/settings', {
      enabled: true,
      schedule: {
        short: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], renderLeadHours: 168 },
        long: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], renderLeadHours: 168 },
      },
      ...over,
    }),
  );

const clean = async () => {
  await q('DELETE FROM social_shares');
  await q('DELETE FROM video_renders');
  await q('DELETE FROM video_posts');
  await q(`UPDATE social_channels SET status='ok', alerted_at=NULL`);
  await q(`DELETE FROM platform_settings WHERE key LIKE 'video_alert:%' OR key='video_cleanup_at'`);
  t.clock.setOffset(0);
  mail.sent = [];
  dest.reset();
  reels.calls = 0;
  reels.next = failedCheck;
  copy.calls = 0;
  copy.fail = false;
  await shortSettings({ tiktokAudited: false });
};

beforeAll(async () => {
  videoDir = mkdtempSync(join(tmpdir(), 'video-dest-'));
  t = await createTestApp({
    env: {
      AOM_VIDEO_DIR: videoDir,
      AOM_YOUTUBE_CLIENT_ID: 'cid',
      AOM_YOUTUBE_CLIENT_SECRET: 'csecret',
      AOM_TIKTOK_CLIENT_KEY: 'tt-key',
      AOM_TIKTOK_CLIENT_SECRET: 'tt-secret',
    },
  });
  t.app.ctx.youtube = fakeYoutube;
  t.app.ctx.videoDestinations = dest;
  t.app.ctx.mailer = mail;
  sa = await t.superAdminSession();
  await shortSettings();
  await ok(
    api('PUT', '/api/platform/social/channels/youtube', { refreshToken: '1//0g-refresh-token-value' }),
  );
  for (const [n, id] of [
    ['facebook', 'page-1'],
    ['linkedin', '5515715'],
    ['instagram', 'ig-17841'],
  ] as const)
    await ok(
      api('PUT', `/api/platform/social/channels/${n}`, {
        accountId: id,
        accountName: n,
        accessToken: `${n}-secret-token-0123456789`,
      }),
    );
  await ok(
    api('PUT', '/api/platform/social/channels/x', {
      apiKey: 'key12345',
      apiSecret: 'sssss12345',
      accessToken: 'atoken-12345',
      accessSecret: 'asecret',
      accountName: 'X',
    }),
  );
  await ok(
    api('PUT', '/api/platform/social/channels/bluesky', {
      handle: 'gw.bsky.social',
      appPassword: 'abcd-efgh-ijkl',
    }),
  );
  await q(
    `INSERT INTO social_channels (network, account_id, account_name, access_token, refresh_token, expires_at, status, connected_by, connected_at)
     VALUES ('tiktok','open-id-1','@guildwisehq',$1,$2,$3,'ok',$4,now())`,
    [
      await encryptSecret(t.app.ctx, 'tt-access-0'),
      await encryptSecret(t.app.ctx, 'tt-refresh-0'),
      new Date(Date.now() + 86_400_000),
      sa.id,
    ],
  );
});
afterAll(async () => {
  rmSync(videoDir, { recursive: true, force: true });
  await t.close();
  await closeAdminPool();
});
beforeEach(clean);

describe('channels', () => {
  it('lists Instagram and TikTok as channels but keeps them out of the blog networks', async () => {
    const { SOCIAL_NETWORKS, SOCIAL_CHANNEL_NETWORKS } = await import('@aom/shared');
    expect(SOCIAL_NETWORKS as readonly string[]).not.toContain('instagram');
    expect(SOCIAL_NETWORKS as readonly string[]).not.toContain('tiktok');
    expect(SOCIAL_CHANNEL_NETWORKS as readonly string[]).toEqual(
      expect.arrayContaining(['instagram', 'tiktok']),
    );
    const list = await ok(api('GET', '/api/platform/social/channels'));
    const ig = list.channels.find((c: { network: string }) => c.network === 'instagram');
    expect(ig).toMatchObject({ connected: true, status: 'ok' });
    const row = (await q(`SELECT * FROM social_channels WHERE network='instagram'`))[0];
    expect(row?.access_token).not.toContain('secret-token');
  });

  it('checks the Instagram account with Instagram and refuses a pasted TikTok token', async () => {
    dest.igError = true;
    const bad = await api('PUT', '/api/platform/social/channels/instagram', {
      accountId: 'nope',
      accountName: '',
      accessToken: 'token-token-token-1',
    });
    expect([bad.status, bad.body.error.code]).toEqual([400, 'bad_credentials']);
    const tt = await api('PUT', '/api/platform/social/channels/tiktok', {
      accountId: 'x',
      accountName: '',
      accessToken: 'token-token-token-1',
    });
    expect([tt.status, tt.body.error.code]).toEqual([400, 'use_oauth']);
  });

  it('the blog sweep never creates a share for Instagram or TikTok', async () => {
    const { socialTick } = await import('../src/commands/social.ts');
    await socialTick(t.app.ctx);
    const nets = (await q(`SELECT DISTINCT network FROM social_shares WHERE source <> 'video'`)).map(
      (r) => r.network,
    );
    expect(nets).not.toContain('instagram');
    expect(nets).not.toContain('tiktok');
  });
});

describe('posting at the slot', () => {
  it('creates a share per destination due at the slot, posts nothing before it and everything at it', async () => {
    const p = await submit('slot-timing');
    const s = await ok(
      sched(p.id, {
        destinations: ['facebook', 'instagram', 'x', 'linkedin', 'bluesky'],
        captions: { x: { text: 'Own X words', tags: ['agents'] } },
      }),
    );
    await tick();
    const rows0 = await shares(p.id);
    expect(rows0.map((r) => [r.network, r.status]).sort()).toEqual([
      ['bluesky', 'pending'],
      ['facebook', 'pending'],
      ['instagram', 'pending'],
      ['linkedin', 'pending'],
      ['x', 'pending'],
    ]);
    for (const r of rows0) expect(new Date(r.next_attempt_at).toISOString()).toBe(s.slotAt);
    await tick();
    expect(dest.payloads).toHaveLength(0); // the slot has not come
    expect((await post(p.id)).phase).toBe('rendered');

    await slotComes(p.id);
    await tick();
    await tick();
    expect(dest.payloads.map((x) => x.network).sort()).toEqual([
      'bluesky',
      'facebook',
      'instagram',
      'linkedin',
      'x',
    ]);
    const d = await post(p.id);
    expect(d.phase).toBe('published');
    expect(d.shares.map((x: { status: string }) => x.status)).toEqual(Array(5).fill('sent'));
    // the owner's X caption, no link; the others start from the defaults; nobody got a link
    const x = dest.payloads.find((a) => a.network === 'x');
    expect(x?.text).toContain('Own X words');
    for (const pl of dest.payloads) expect(pl.text).not.toMatch(/https?:\/\//);
    expect(dest.payloads.find((a) => a.network === 'facebook')?.text).toContain(SHORT.meta.title);
    // every destination sent: the MP4 goes (YouTube is not a destination here; the slot is not 6 h past, so verify via force)
    await q(`UPDATE video_posts SET slot_at = slot_at - interval '7 hours' WHERE id=$1`, [p.id]);
    expect(await cleanupVideos(t.app.ctx, { force: true })).toBe(1);
    expect((await post(p.id)).render.files).not.toContain('video');
  });

  it('a default caption carries the hashtag pools in force: the settings override the built-in ones, empty is off', async () => {
    try {
      await q(
        `INSERT INTO platform_settings (key, value, updated_at) VALUES
           ('blog_writer_hashtags_standing', '[]'::jsonb, now()),
           ('blog_writer_hashtags_popular', '["OwnersPick"]'::jsonb, now())`,
      );
      const status = await ok(api('GET', '/api/platform/video/status'));
      expect(status.hashtagPools).toEqual({ standing: [], popular: ['OwnersPick'] });
      const p = await submit('pools-override');
      await ok(sched(p.id, { mode: 'now', destinations: ['instagram'] }));
      await tick();
      await tick();
      const text = dest.payloads.find((x) => x.network === 'instagram')?.text ?? '';
      const tagLine = text.split('\n').at(-1) ?? '';
      expect(tagLine).toContain('#OwnersPick');
      for (const t of HASHTAG_POOLS.standing) expect(tagLine).not.toContain(`#${t}`);
      expect(tagLine.split(' ').length).toBeLessThanOrEqual(5);
    } finally {
      await q(`DELETE FROM platform_settings WHERE key LIKE 'blog_writer_hashtags_%'`);
    }
  });

  it('"publish now" posts as soon as the file exists', async () => {
    const p = await submit('publish-now');
    await ok(sched(p.id, { mode: 'now', destinations: ['facebook'] }));
    await tick();
    await tick();
    expect(dest.payloads.map((x) => x.network)).toEqual(['facebook']);
    expect((await share(p.id, 'facebook'))?.status).toBe('sent');
  });

  it("the caption chain: schedule edit over the drafter's submit caption over the default; unscheduling drops the edits", async () => {
    const p = await submit('captions-chain', {
      captions: {
        facebook: { text: 'Drafter Facebook', tags: ['ai'] },
        bluesky: { text: 'Drafter Bluesky', tags: [] },
      },
    });
    expect(p.captions).toMatchObject({ facebook: { text: 'Drafter Facebook' } });
    await ok(
      sched(p.id, {
        mode: 'now',
        destinations: ['facebook', 'bluesky', 'x'],
        captions: { bluesky: { text: 'Owner Bluesky', tags: [] } },
      }),
    );
    await tick();
    await tick();
    const text = (n: string) => dest.payloads.find((x) => x.network === n)?.text;
    expect(text('facebook')).toContain('Drafter Facebook');
    expect(text('bluesky')).toBe('Owner Bluesky');
    expect(text('x')).toContain(SHORT.meta.title);
    // a rebuild from the events gives the same captions and options
    const cols = 'id, captions, submit_captions, destination_options, destinations, slot_at';
    const before = await q(`SELECT ${cols} FROM video_posts WHERE id=$1`, [p.id]);
    await rebuildProjections(t.app.ctx.pool, t.app.ctx.store);
    expect(await q(`SELECT ${cols} FROM video_posts WHERE id=$1`, [p.id])).toEqual(before);
  });

  it("unscheduling clears the schedule edits and the TikTok options; the drafter's captions stay", async () => {
    const p = await submit('unschedule-clears', { captions: { x: { text: 'Drafter X', tags: [] } } });
    await ok(
      sched(p.id, {
        destinations: ['x', 'tiktok'],
        captions: { x: { text: 'Owner X', tags: [] } },
        destinationOptions: { tiktok: TIKTOK_PRIVATE },
      }),
    );
    await ok(api('POST', `/api/platform/video/posts/${p.id}/unschedule`, {}));
    const back = await post(p.id);
    expect(back.status).toBe('in_review');
    expect(back.destinationOptions).toBeNull();
    expect(back.destinations).toEqual([]);
    expect(back.captions).toEqual({ x: { text: 'Drafter X', tags: [] } });
    // scheduling again without fresh TikTok consent is refused
    const again = await sched(p.id, { destinations: ['x', 'tiktok'] });
    expect([again.status, again.body.error.code]).toEqual([400, 'tiktok_options_required']);
    const rebuilt = await q('SELECT destination_options FROM video_posts WHERE id=$1', [p.id]);
    await rebuildProjections(t.app.ctx.pool, t.app.ctx.store);
    expect(await q('SELECT destination_options FROM video_posts WHERE id=$1', [p.id])).toEqual(rebuilt);
  });

  it('moving a post moves the destinations that wait for the slot', async () => {
    const p = await submit('move-follows');
    const s = await ok(sched(p.id, { destinations: ['facebook'] }));
    await tick();
    const list = await ok(api('GET', '/api/platform/video/slots?format=short&count=20'));
    const other = list.slots.find(
      (x: { free: boolean; at: string }) => x.free && Date.parse(x.at) > Date.parse(s.slotAt) + 86_400_000,
    );
    await ok(api('POST', `/api/platform/video/posts/${p.id}/move`, { slotAt: other.at }));
    expect(new Date((await share(p.id, 'facebook'))?.next_attempt_at).toISOString()).toBe(other.at);
  });
});

describe('errors', () => {
  const setup = async (ref: string, destinations: string[]) => {
    const p = await submit(ref);
    const s = await ok(sched(p.id, { destinations, mode: 'now' }));
    await tick();
    return { p, s };
  };

  it('an auth error pauses the channel (needs_reconnect), mails once and posts after the reconnect', async () => {
    dest.script.x = ['auth'];
    const { p } = await setup('auth-error', ['x']);
    await tick();
    expect((await share(p.id, 'x'))?.status).toBe('pending');
    expect((await share(p.id, 'x'))?.error).toMatch(/token expired/);
    expect((await q(`SELECT status FROM social_channels WHERE network='x'`))[0]?.status).toBe(
      'needs_reconnect',
    );
    expect(mail.sent.filter((m) => /Posting videos to X/.test(m.subject))).toHaveLength(1);
    await tick(); // paused: not tried again
    expect(dest.payloads).toHaveLength(1);
    await ok(
      api('PUT', '/api/platform/social/channels/x', {
        apiKey: 'key12345',
        apiSecret: 'sssss12345',
        accessToken: 'atoken-new-1',
        accessSecret: 'asecret',
        accountName: 'X',
      }),
    );
    await tick();
    expect((await share(p.id, 'x'))?.status).toBe('sent');
  });

  it('a rate limit or 5xx backs off and retries; it gives up 6 hours after the slot with an alert', async () => {
    dest.script.linkedin = ['retry'];
    const { p, s } = await setup('retry-then-ok', ['linkedin']);
    await tick();
    const r1 = await share(p.id, 'linkedin');
    expect([r1?.status, r1?.attempts]).toEqual(['pending', 1]);
    expect(Date.parse(r1?.next_attempt_at) - Date.now()).toBeGreaterThan(30_000);
    await tick();
    expect(dest.payloads).toHaveLength(1); // the back-off holds
    t.clock.advance(61_000);
    await tick();
    expect((await share(p.id, 'linkedin'))?.status).toBe('sent');

    // a destination that never recovers: back-off up to slot + 6 h, then failed + an alert
    dest.script.bluesky = Array(30).fill('retry');
    const q2 = await submit('retry-forever');
    const s2 = await ok(sched(q2.id, { destinations: ['bluesky'], mode: 'now' }));
    await tick();
    for (let i = 0; i < 12; i++) {
      t.clock.advance(3_600_000);
      await tick();
      if ((await share(q2.id, 'bluesky'))?.status === 'failed') break;
    }
    const f = await share(q2.id, 'bluesky');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/gave up 6 hours after the slot/);
    expect(mail.sent.filter((m) => /Posting videos to Bluesky/.test(m.subject))).toHaveLength(1);
    expect(s.id).toBe(p.id);
    expect(s2.id).toBe(q2.id);
  });

  it('a transient Instagram failure before the file is sent is retried with back-off, then posted', async () => {
    dest.script.instagram = ['igtransient', 'igtransient'];
    const { p } = await setup('ig-retry-ok', ['instagram']);
    await tick();
    const r1 = await share(p.id, 'instagram');
    expect([r1?.status, r1?.attempts]).toEqual(['pending', 1]);
    expect(r1?.error).toMatch(/ProcessingFailedError/);
    t.clock.advance(61_000);
    await tick();
    const r2 = await share(p.id, 'instagram');
    expect([r2?.status, r2?.attempts]).toEqual(['pending', 2]);
    const wait = Date.parse(r2?.next_attempt_at) - t.clock.now().getTime();
    expect(wait).toBeGreaterThan(4 * 60_000); // the back-off grows: 1 minute, then 5
    expect(wait).toBeLessThanOrEqual(5 * 60_000);
    t.clock.advance(5 * 60_000 + 1000);
    await tick();
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
    expect(dest.payloads.filter((x) => x.network === 'instagram')).toHaveLength(3);
  });

  it('a transient Instagram failure gives up after its number of attempts, with an alert', async () => {
    dest.script.instagram = Array(10).fill('igtransient');
    const { p } = await setup('ig-retry-exhausted', ['instagram']);
    await tick();
    for (let i = 0; i < 10 && (await share(p.id, 'instagram'))?.status !== 'failed'; i++) {
      t.clock.advance(31 * 60_000);
      await tick();
    }
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(
      new RegExp(`gave up after ${IG_PROCESSING_ATTEMPTS} attempts: Instagram upload`),
    );
    expect(dest.payloads.filter((x) => x.network === 'instagram')).toHaveLength(IG_PROCESSING_ATTEMPTS);
    expect(mail.sent.filter((m) => /Posting videos to Instagram/.test(m.subject))).toHaveLength(1);
  });

  const igPosts = () => dest.payloads.filter((x) => x.network === 'instagram').length;
  const igDetail = async (id: string) => (await share(id, 'instagram'))?.detail?.fileRejection;
  const checkedEvents = async (id: string) =>
    q(`SELECT payload FROM events WHERE stream_id=$1 AND type='VideoFileChecked' ORDER BY seq`, [
      `video-${id}`,
    ]);

  it('Instagram refusing the file (ProcessingFailedError) is not retried: it is checked once and needs a re-render', async () => {
    dest.script.instagram = Array(10).fill('igfile');
    dest.script.bluesky = ['retry', 'ok'];
    const { p } = await setup('ig-file', ['instagram', 'bluesky']);
    expect(igPosts()).toBe(1);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/needs a new render: edit list present \(vide, soun\); frame rate 120 > 60/);
    expect(await igDetail(p.id)).toMatchObject({
      kind: 'needs_rerender',
      rejections: 1,
      check: { passed: false },
    });
    expect(reels.calls).toBe(1);
    expect(mail.sent.filter((m) => /Posting videos to Instagram/.test(m.subject))).toHaveLength(1);
    // N later ticks: no further Instagram call and no further check
    for (let i = 0; i < 10; i++) {
      t.clock.advance(31 * 60_000);
      await tick();
    }
    expect(igPosts()).toBe(1);
    expect(reels.calls).toBe(1);
    // even a share put back to pending some other way is not sent with the same file
    await q(
      `UPDATE social_shares SET status='pending', next_attempt_at=NULL WHERE post_id=$1 AND network='instagram'`,
      [p.id],
    );
    await tick();
    expect(igPosts()).toBe(1);
    expect((await share(p.id, 'instagram'))?.status).toBe('failed');
    t.clock.setOffset(0); // the session ends when the clock moves on
    // the other destination of the post still retries and posts as before
    expect((await share(p.id, 'bluesky'))?.status).toBe('sent');
    expect(dest.payloads.filter((x) => x.network === 'bluesky')).toHaveLength(2);
    // the result is in the post's event stream and on the DTO
    const ev = await checkedEvents(p.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.payload).toMatchObject({
      network: 'instagram',
      passed: false,
      outcome: 'needs_rerender',
      failed: [{ rule: 'edit_list' }, { rule: 'frame_rate', message: 'frame rate 120 > 60' }],
    });
    const dto = await post(p.id);
    const ig = dto.shares.find((x: { network: string }) => x.network === 'instagram');
    expect(ig).toMatchObject({ status: 'failed', fileRejection: 'needs_rerender' });
    expect(ig.reelsCheck.failed.map((x: { message: string }) => x.message)).toEqual([
      'edit list present (vide, soun)',
      'frame rate 120 > 60',
    ]);
    const bs = dto.shares.find((x: { network: string }) => x.network === 'bluesky');
    expect(bs).toMatchObject({ fileRejection: null, reelsCheck: null });
  });

  it('a manual retry of the same refused file is a 409; after a re-render the new file is checked and posted', async () => {
    dest.script.instagram = ['igfile'];
    const { p } = await setup('ig-rerender', ['instagram']);
    expect((await share(p.id, 'instagram'))?.status).toBe('failed');
    const retry = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect([retry.status, retry.body.error.code]).toEqual([409, 'needs_rerender']);
    expect(retry.body.error.message).toMatch(/new render/);
    expect(retry.body.error.message).toMatch(/Render again and retry/);
    expect(igPosts()).toBe(1);
    // one action: the share stays failed (marked) until the new file exists
    const first = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/rerender`);
    expect(first.status).toBe(200);
    const marked = await share(p.id, 'instagram');
    expect(marked?.status).toBe('failed');
    expect(marked?.detail?.rerender).toBeTruthy();
    const again = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/rerender`);
    expect([again.status, again.body.error.code]).toEqual([409, 'render_in_progress']);
    const audit = await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='VideoRetryRequested'`, [
      `video-${p.id}`,
    ]);
    expect(audit.map((x) => x.payload.what)).toEqual(['rerender']);
    t.clock.advance(5_000);
    reels.next = passedCheck;
    await tick(); // renders again
    await tick();
    await tick();
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
    expect(igPosts()).toBe(2);
    expect((await checkedEvents(p.id)).map((e) => e.payload.outcome)).toEqual([
      'needs_rerender',
      'preflight_ok',
    ]);
    // the new file is the second revision's
    expect(dest.payloads.filter((x) => x.network === 'instagram').at(-1)?.filePath).toContain(`/${p.id}/2/`);
  });

  it('a re-rendered file that still fails the Reels check is not sent to Instagram', async () => {
    dest.script.instagram = ['igfile'];
    const { p } = await setup('ig-rerender-bad', ['instagram']);
    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/rerender`));
    t.clock.advance(5_000);
    await tick();
    await tick();
    expect(igPosts()).toBe(1);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/new video file does not meet/);
    expect(await igDetail(p.id)).toMatchObject({ kind: 'needs_rerender', rejections: 0 });
    // and a retry of that new file is refused too
    const retry = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect(retry.status).toBe(409);
  });

  const igFiles = () => dest.payloads.filter((x) => x.network === 'instagram').map((x) => x.filePath);

  it('a file that meets every rule is sent again as a strict Reels copy, once; only Instagram gets the copy', async () => {
    reels.next = passedCheck;
    dest.script.instagram = ['igfile', 'ok'];
    const { p } = await setup('ig-copy-ok', ['instagram', 'bluesky']);
    await tick();
    expect(copy.calls).toBe(1);
    expect(igPosts()).toBe(2);
    const files = igFiles();
    expect(files[0]).toMatch(/\/short\.mp4$/);
    expect(files[1]).toMatch(/\/instagram-reels\.mp4$/);
    for (const x of dest.payloads.filter((y) => y.network === 'bluesky'))
      expect(x.filePath).toMatch(/\/short\.mp4$/);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('sent');
    expect(f?.detail?.igFallback).toMatchObject({ status: 'accepted', file: null });
    expect(existsSync(files[1] as string)).toBe(false); // the copy is removed once Instagram took it
    expect((await checkedEvents(p.id)).map((e) => e.payload.outcome)).toEqual(['reels_copy']);
    const ig = (await post(p.id)).shares.find((x: { network: string }) => x.network === 'instagram');
    expect(ig.reelsCopy).toMatchObject({ status: 'accepted', bytes: 500 });
  });

  it('when Instagram refuses the copy too: failed with both errors, no third attempt, a mail with the download, 409 on retry', async () => {
    reels.next = passedCheck;
    dest.script.instagram = Array(10).fill('igfile');
    const { p } = await setup('ig-copy-refused', ['instagram']);
    for (let i = 0; i < 3; i++) await tick();
    expect(copy.calls).toBe(1);
    expect(igPosts()).toBe(2);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/refused the original and the Reels copy: original: .*; copy: /);
    expect(f?.detail?.igFallback).toMatchObject({
      status: 'refused',
      original: {
        error: expect.stringContaining('ProcessingFailedError'),
        diagnosis: { fbtraceId: 'trace-1', errorType: 'ProcessingFailedError' },
      },
      copy: {
        error: expect.stringContaining('ProcessingFailedError'),
        diagnosis: { fbtraceId: 'trace-2', errorType: 'ProcessingFailedError' },
      },
    });
    expect(mail.sent.some((m) => /by hand/.test(JSON.stringify(m)))).toBe(true);
    const dl = await api('GET', `/api/platform/video/posts/${p.id}/shares/instagram/reels-copy.mp4`);
    expect(dl.status).toBe(200);
    const retry = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect([retry.status, retry.body.error.code]).toEqual([409, 'needs_rerender']);
    expect(retry.body.error.message).toMatch(/Reels copy/);
    // the worker removes the copy when the post is no longer approved
    await q(`UPDATE video_posts SET status='rejected' WHERE id=$1`, [p.id]);
    await tick();
    expect(existsSync(igFiles()[1] as string)).toBe(false);
  });

  describe('with a platform team designated', () => {
    beforeAll(async () => {
      const owner = await t.userSession(`plt-${randomUUID().slice(0, 8)}@example.test`, 'admin');
      const proj = await ok<any>(
        api('POST', '/api/projects', { key: 'PLT', name: 'Platform' }, owner.cookie),
        201,
      );
      await designatePlatformTeam(t, owner.id, proj.project.id);
    });
    afterAll(async () => {
      await clearPlatformTeam(t);
    });
    const refuseBoth = async (ref: string) => {
      reels.next = passedCheck;
      dest.script.instagram = Array(10).fill('igfile');
      const { p } = await setup(ref, ['instagram']);
      for (let i = 0; i < 3; i++) await tick();
      return p;
    };
    const deskItems = (id: string) =>
      q(`SELECT * FROM desk_items WHERE subject_key=$1`, [`video-ig-manual:${id}`]) as Promise<
        Array<Record<string, any>>
      >;

    it('a refused copy raises one Desk item with the download, and stores it on the share', async () => {
      const p = await refuseBoth('ig-desk');
      const items = await deskItems(p.id);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ subkind: 'video_manual_post', status: 'open' });
      expect(items[0]?.data).toMatchObject({
        postId: p.id,
        network: 'instagram',
        downloadPath: `/api/platform/video/posts/${p.id}/shares/instagram/reels-copy.mp4`,
      });
      expect(JSON.stringify(items[0])).not.toContain('instagram-secret-token');
      const f = await share(p.id, 'instagram');
      expect(f?.detail?.igFallback?.deskItemId).toBe(items[0]?.id);
      expect(f?.detail?.igFallback?.file).toMatch(/instagram-reels\.mp4$/);
      expect(mail.sent.some((m) => /by hand/.test(JSON.stringify(m)))).toBe(false);
    });

    it('the copy is removed once the Desk item is resolved, and kept while it is open', async () => {
      const p = await refuseBoth('ig-desk-clean');
      const file = (await share(p.id, 'instagram'))?.detail?.igFallback?.file as string;
      const full = join(videoDir, file);
      expect(existsSync(full)).toBe(true);
      expect(await cleanupReelsCopies(t.app.ctx)).toBe(0);
      expect(existsSync(full)).toBe(true);
      await q(`UPDATE desk_items SET status='dismissed' WHERE subject_key=$1`, [`video-ig-manual:${p.id}`]);
      expect(await cleanupReelsCopies(t.app.ctx)).toBe(1);
      expect(existsSync(full)).toBe(false);
      expect((await share(p.id, 'instagram'))?.detail?.igFallback).toMatchObject({ file: null });
      const dl = await api('GET', `/api/platform/video/posts/${p.id}/shares/instagram/reels-copy.mp4`);
      expect(dl.status).toBe(404);
    });
  });

  describe('cleanupReelsCopies', () => {
    /** A share holding a copy on disk, in the given state. */
    const withCopy = async (ref: string, status: string, fbStatus: string) => {
      reels.next = passedCheck;
      dest.script.instagram = ['igfile', 'igfile'];
      const { p } = await setup(ref, ['instagram']);
      const f = await share(p.id, 'instagram');
      const file = f?.detail?.igFallback?.file as string;
      expect(existsSync(join(videoDir, file))).toBe(true);
      await q(
        `UPDATE social_shares SET status=$2, detail = jsonb_set(detail, '{igFallback,status}', to_jsonb($3::text))
          WHERE post_id=$1 AND network='instagram'`,
        [p.id, status, fbStatus],
      );
      return { p, full: join(videoDir, file) };
    };

    it('removes the copy of a sent share', async () => {
      const { full } = await withCopy('ig-clean-sent', 'sent', 'made');
      expect(await cleanupReelsCopies(t.app.ctx)).toBe(1);
      expect(existsSync(full)).toBe(false);
    });

    it('keeps a copy that is about to be sent (pending, made), and removes it when the post is superseded or purged', async () => {
      const { p, full } = await withCopy('ig-clean-pending', 'pending', 'made');
      expect(await cleanupReelsCopies(t.app.ctx)).toBe(0);
      expect(existsSync(full)).toBe(true);
      await q(`UPDATE video_renders SET purged_at=now() WHERE post_id=$1`, [p.id]);
      expect(await cleanupReelsCopies(t.app.ctx)).toBe(1);
      expect(existsSync(full)).toBe(false);
    });

    it("removes the copy when the render is no longer the post's current one", async () => {
      const { p, full } = await withCopy('ig-clean-superseded', 'pending', 'made');
      await q(`UPDATE video_posts SET revision = revision + 1, approved_render_id = NULL WHERE id=$1`, [
        p.id,
      ]);
      expect(await cleanupReelsCopies(t.app.ctx)).toBe(1);
      expect(existsSync(full)).toBe(false);
    });
  });

  describe('the Reels copy download', () => {
    it('is a video/mp4 for a super admin, 404 once the file is gone, and refused to anyone else', async () => {
      reels.next = passedCheck;
      dest.script.instagram = Array(10).fill('igfile');
      const { p } = await setup('ig-dl', ['instagram']);
      for (let i = 0; i < 3; i++) await tick();
      const url = `/api/platform/video/posts/${p.id}/shares/instagram/reels-copy.mp4`;
      const dl = await api('GET', url);
      expect(dl.status).toBe(200);
      expect(String(dl.headers['content-type'] ?? '')).toMatch(/video\/mp4/);
      expect([401, 403, 404]).toContain((await t.req('GET', url)).status);
      const other = await t.userSession(`dl-${randomUUID().slice(0, 8)}@example.test`, 'admin');
      expect([401, 403, 404]).toContain((await api('GET', url, undefined, other.cookie)).status);
      rmSync(join(videoDir, (await share(p.id, 'instagram'))?.detail?.igFallback?.file), { force: true });
      expect((await api('GET', url)).status).toBe(404);
    });
  });

  it('no Reels copy for any other error', async () => {
    reels.next = passedCheck;
    for (const [i, step] of (['final', 'retry', 'igtransient', 'auth'] as const).entries()) {
      dest.script.instagram = [step];
      await setup(`ig-no-copy-${i}`, ['instagram']);
    }
    expect(copy.calls).toBe(0);
  });

  it('a copy that cannot be made fails the share; a retry makes it again, once', async () => {
    reels.next = passedCheck;
    copy.fail = true;
    dest.script.instagram = ['igfile', 'igfile'];
    const { p } = await setup('ig-copy-fails', ['instagram']);
    expect(copy.calls).toBe(1);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/Reels copy could not be made: ffmpeg failed: boom/);
    expect(f?.detail?.igFallback).toMatchObject({ status: 'transcode_failed' });
    copy.fail = false;
    const retry = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect(retry.status).toBe(200);
    await tick();
    expect(copy.calls).toBe(2);
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
    expect(igFiles().at(-1)).toMatch(/\/instagram-reels\.mp4$/);
  });

  it('a file refused twice before the copy existed can be retried as it is', async () => {
    reels.next = passedCheck;
    copy.fail = true;
    dest.script.instagram = ['igfile'];
    const { p } = await setup('ig-legacy', ['instagram']);
    const f = await share(p.id, 'instagram');
    await q(
      `UPDATE social_shares SET detail = jsonb_set(detail - 'igFallback', '{fileRejection,rejections}', '2')
        WHERE post_id=$1 AND network='instagram'`,
      [p.id],
    );
    expect(f?.status).toBe('failed');
    const retry = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect(retry.status).toBe(200);
    await tick();
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
    expect(igFiles().at(-1)).toMatch(/\/short\.mp4$/);
  });

  describe('a share that failed after the Reels copy was made', () => {
    const retryIg = (id: string) => api('POST', `/api/platform/video/posts/${id}/shares/instagram/retry`);
    const retryEvents = async (id: string) =>
      (
        await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='VideoRetryRequested' ORDER BY seq`, [
          `video-${id}`,
        ])
      ).map((e) => e.payload.what);

    it('a non-file final error on the copy: the retry is accepted, audited and sends the same copy', async () => {
      reels.next = passedCheck;
      dest.script.instagram = ['igfile', 'final'];
      const { p } = await setup('ig-made-final', ['instagram']);
      await tick(); // the copy is sent and refused with a final (non-file) error
      const f = await share(p.id, 'instagram');
      expect(f?.status).toBe('failed');
      expect(f?.detail?.igFallback).toMatchObject({ status: 'made' });
      expect(f?.detail?.fileRejection).toMatchObject({ kind: 'rejected_compliant' });
      const dto = (await post(p.id)).shares.find((x: { network: string }) => x.network === 'instagram');
      expect(dto.reelsCopy).toMatchObject({ status: 'made', downloadable: true });
      const r = await retryIg(p.id);
      expect(r.status).toBe(200);
      expect(await retryEvents(p.id)).toEqual(['upload']);
      await tick();
      const s = await share(p.id, 'instagram');
      expect(s?.status).toBe('sent');
      expect(s?.detail?.igFallback).toMatchObject({ status: 'accepted' });
      expect(copy.calls).toBe(1);
      expect(igFiles().map((x) => x?.split('/').at(-1))).toEqual([
        'short.mp4',
        'instagram-reels.mp4',
        'instagram-reels.mp4',
      ]);
    });

    it('the copy is gone: the retry makes it again and sends it, never the refused original', async () => {
      reels.next = passedCheck;
      dest.script.instagram = ['igfile', 'final'];
      const { p } = await setup('ig-made-gone', ['instagram']);
      await tick();
      const f = await share(p.id, 'instagram');
      expect(f?.status).toBe('failed');
      rmSync(join(videoDir, f?.detail?.igFallback?.file), { force: true });
      const r = await retryIg(p.id);
      expect(r.status).toBe(200);
      await tick();
      const s = await share(p.id, 'instagram');
      expect(s?.status).toBe('sent');
      expect(copy.calls).toBe(2);
      expect(
        igFiles()
          .slice(1)
          .every((x) => /\/instagram-reels\.mp4$/.test(x as string)),
      ).toBe(true);
      expect(igFiles()).toHaveLength(3);
      expect(s?.detail?.igFallback).toMatchObject({ status: 'accepted', file: null });
    });

    it('the copy is gone and cannot be made again: failed, transcode_failed, and the original is not sent', async () => {
      reels.next = passedCheck;
      dest.script.instagram = ['igfile', 'final'];
      const { p } = await setup('ig-made-gone-fail', ['instagram']);
      await tick();
      rmSync(join(videoDir, (await share(p.id, 'instagram'))?.detail?.igFallback?.file), { force: true });
      expect((await retryIg(p.id)).status).toBe(200);
      copy.fail = true;
      await tick();
      const s = await share(p.id, 'instagram');
      expect(s?.status).toBe('failed');
      expect(s?.error).toMatch(/Reels copy was gone and could not be made again: ffmpeg failed: boom/);
      expect(s?.detail?.igFallback).toMatchObject({ status: 'transcode_failed', file: null });
      expect(s?.detail?.fileRejection).toMatchObject({ kind: 'rejected_compliant' });
      expect(igFiles()).toHaveLength(2);
    });

    it('the deadline passed right after the copy was made: the retry is accepted and sends the copy', async () => {
      reels.next = passedCheck;
      dest.script.instagram = ['retry', 'igfile'];
      const { p } = await setup('ig-made-deadline', ['instagram']);
      expect((await share(p.id, 'instagram'))?.status).toBe('pending');
      // the window has 30 seconds left: the copy is made, but there is no time to send it
      await q(
        `UPDATE social_shares SET created_at = now() - interval '5 hours 59 minutes 30 seconds',
                next_attempt_at = now() - interval '5 seconds'
          WHERE post_id=$1 AND network='instagram'`,
        [p.id],
      );
      await tick();
      const f = await share(p.id, 'instagram');
      expect(f?.status).toBe('failed');
      expect(f?.error).toMatch(/gave up 6 hours after the slot/);
      expect(f?.detail?.igFallback).toMatchObject({ status: 'made' });
      expect((await retryIg(p.id)).status).toBe(200);
      await tick();
      expect((await share(p.id, 'instagram'))?.status).toBe('sent');
      expect(copy.calls).toBe(1);
      expect(igFiles().at(-1)).toMatch(/\/instagram-reels\.mp4$/);
    });

    it('Instagram refusing the copy file itself still needs a new render', async () => {
      reels.next = passedCheck;
      dest.script.instagram = ['igfile', 'igfile'];
      const { p } = await setup('ig-made-refused', ['instagram']);
      await tick();
      expect((await share(p.id, 'instagram'))?.detail?.igFallback).toMatchObject({ status: 'refused' });
      const r = await retryIg(p.id);
      expect([r.status, r.body.error.code]).toEqual([409, 'needs_rerender']);
      expect(await retryEvents(p.id)).toEqual([]);
    });
  });

  it('a check that cannot run fails the share without a retry', async () => {
    dest.script.instagram = ['igfile', 'igfile'];
    reels.next = () => {
      throw new Error('no ffmpeg');
    };
    const { p } = await setup('ig-check-fails', ['instagram']);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/could not be checked.*no ffmpeg/);
    expect(await igDetail(p.id)).toMatchObject({ kind: 'check_failed' });
    t.clock.advance(31 * 60_000);
    await tick();
    expect(igPosts()).toBe(1);
  });

  it('a share whose file could not be checked can be re-rendered, and is posted again with the new file', async () => {
    dest.script.instagram = ['igfile'];
    reels.next = () => {
      throw new Error('no ffmpeg');
    };
    const { p } = await setup('ig-check-rerender', ['instagram']);
    expect(await igDetail(p.id)).toMatchObject({ kind: 'check_failed' });
    const retry = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect([retry.status, retry.body.error.code]).toEqual([409, 'needs_rerender']);
    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/rerender`));
    expect((await share(p.id, 'instagram'))?.status).toBe('failed');
    expect((await share(p.id, 'instagram'))?.detail?.rerender).toBeTruthy();
    t.clock.advance(5_000);
    reels.next = passedCheck;
    await tick();
    await tick();
    await tick();
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
    expect(igPosts()).toBe(2);
  });

  it('retrying a failed Instagram share that was not a file rejection works as before', async () => {
    dest.script.instagram = ['final'];
    const { p } = await setup('ig-plain-retry', ['instagram']);
    expect((await share(p.id, 'instagram'))?.status).toBe('failed');
    const r = await api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`);
    expect(r.status).toBe(200);
    await tick();
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
    // YouTube's upload retry is not affected by the Instagram guard
    const up = await api('POST', `/api/platform/video/posts/${p.id}/retry-upload`);
    expect([up.status, up.body.error?.code]).toEqual([409, 'not_failed']);
  });

  it('an Instagram error that cannot succeed on retry stays final at once', async () => {
    dest.script.instagram = ['final'];
    const { p } = await setup('ig-final', ['instagram']);
    await tick();
    const f = await share(p.id, 'instagram');
    expect([f?.status, f?.error]).toEqual(['failed', 'HTTP 400: the video is not acceptable']);
    expect(dest.payloads.filter((x) => x.network === 'instagram')).toHaveLength(1);
  });

  it('a processing destination is polled again later without counting as a failure', async () => {
    dest.script.instagram = ['processing'];
    const { p } = await setup('processing', ['instagram']);
    await tick();
    const mid = await share(p.id, 'instagram');
    expect([mid?.status, mid?.attempts]).toEqual(['pending', 0]);
    expect(mid?.detail.dest).toEqual({ stage: 'uploaded' });
    t.clock.advance(61_000);
    await tick();
    expect(dest.resumed.at(-1)).toEqual({ stage: 'uploaded' }); // resumed, not started again
    expect((await share(p.id, 'instagram'))?.status).toBe('sent');
  });

  it('partial: one destination fails for good, the others are sent; the retry route posts the failed one', async () => {
    dest.script.facebook = ['final'];
    const { p } = await setup('partial', ['facebook', 'x']);
    await tick();
    await tick();
    let d = await post(p.id);
    expect(d.phase).toBe('partial');
    expect(d.shares.find((x: { network: string }) => x.network === 'facebook')).toMatchObject({
      status: 'failed',
    });
    // a failed destination keeps the MP4 (no purge while one is failed)
    await q(`UPDATE video_posts SET slot_at = slot_at - interval '7 hours' WHERE id=$1`, [p.id]);
    expect(await cleanupVideos(t.app.ctx, { force: true })).toBe(0);
    // not for a member, not for a destination that is not failed
    const member = await t.userSession('member-retry@example.com');
    expect(
      (await api('POST', `/api/platform/video/posts/${p.id}/shares/facebook/retry`, undefined, member.cookie))
        .status,
    ).toBe(404);
    const notFailed = await api('POST', `/api/platform/video/posts/${p.id}/shares/x/retry`);
    expect([notFailed.status, notFailed.body.error.code]).toEqual([409, 'not_failed']);
    const noDest = await api('POST', `/api/platform/video/posts/${p.id}/shares/bluesky/retry`);
    expect(noDest.status).toBe(404);
    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/facebook/retry`));
    await tick();
    d = await post(p.id);
    expect(d.shares.map((x: { status: string }) => x.status)).toEqual(['sent', 'sent']);
    expect(d.phase).toBe('published');
  });

  it('a retry of a destination whose MP4 was cleaned up renders the same revision again', async () => {
    dest.script.facebook = ['final'];
    const { p } = await setup('retry-rerender', ['facebook']);
    await tick();
    await q(`UPDATE video_renders SET artifacts = artifacts - 'video', purged_at = now() WHERE post_id=$1`, [
      p.id,
    ]);
    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/facebook/retry`));
    expect((await q('SELECT status FROM video_renders WHERE post_id=$1', [p.id]))[0]?.status).toBe('queued');
    await tick();
    await tick();
    expect((await share(p.id, 'facebook'))?.status).toBe('sent');
  });

  it('waits for a missing video file ("waiting for the video file") and then posts', async () => {
    const { p } = await setup('waiting-file', ['facebook']);
    // back to "not posted yet" (the first tick already posted it)
    await q(
      `UPDATE social_shares SET status='pending', next_attempt_at=now(), external_id=NULL, url=NULL WHERE post_id=$1`,
      [p.id],
    );
    const render = (await q('SELECT artifacts FROM video_renders WHERE post_id=$1', [p.id]))[0] as {
      artifacts: { video: string };
    };
    const file = join(videoDir, render.artifacts.video);
    const bytes = readFileSync(file);
    rmSync(file);
    await tick();
    expect((await share(p.id, 'facebook'))?.error).toBe('waiting for the video file');
    writeFileSync(file, bytes);
    t.clock.advance(61_000);
    await tick();
    expect((await share(p.id, 'facebook'))?.status).toBe('sent');
  });
});

describe("the Instagram Reel cover (the article's composed square)", () => {
  const setup = async (ref: string, destinations: string[]) => {
    const p = await submit(ref);
    await ok(sched(p.id, { destinations, mode: 'now' }));
    await tick();
    return p;
  };
  /** A published article whose composed image is stored; returns the asset key. */
  const composedArticle = async (slug: string, colour = 11): Promise<string> => {
    const key = await storeCoverAsset(t.app.ctx, coverImages([colour, 20, 30]));
    await q(
      `INSERT INTO blog_posts (id, slug, content, title, summary, status, content_hash, created_at, updated_at, cover_composed)
       VALUES ($1, $2, $3, 'An article', 'A summary', 'published', 'h', now(), now(), $4)`,
      [
        randomUUID(),
        slug,
        JSON.stringify(blogContent(slug)),
        JSON.stringify({ assetKey: key, backgroundKey: null, title: 'An article' }),
      ],
    );
    return key;
  };
  const igPayloads = () => dest.payloads.filter((x) => x.network === 'instagram');
  beforeEach(async () => {
    await q(`DELETE FROM blog_posts WHERE slug LIKE 'igc-%'`);
  });

  it('an article Short whose article has a composed square sends its JPEG as the cover; the approval screen shows it', async () => {
    const key = await composedArticle('igc-sent');
    const p = await setup('igc-sent', ['instagram', 'facebook']);
    const ig = igPayloads();
    expect(ig).toHaveLength(1);
    expect(ig[0]?.instagramCoverUrl).toBe(
      `${t.app.ctx.config.publicOrigin}/blog/cover/g/${key}-1080x1080.jpg`,
    );
    // only Instagram gets a cover
    expect(dest.payloads.find((x) => x.network === 'facebook')).not.toHaveProperty('instagramCoverUrl');
    const s = await share(p.id, 'instagram');
    expect(s?.status).toBe('sent');
    expect(s?.detail.igCover).toMatchObject({ assetKey: key, status: 'sent', error: null });
    const dto = await post(p.id);
    expect(dto.instagramCoverUrl).toBe(`/blog/cover/g/${key}-1080x1080.png`);
    expect(dto.shares.find((x: { network: string }) => x.network === 'instagram')?.cover).toEqual({
      status: 'sent',
      error: null,
    });
    expect(dto.shares.find((x: { network: string }) => x.network === 'facebook')).not.toHaveProperty('cover');
    // the JPEG Meta fetches is served
    const jpg = await t.app.inject({ method: 'GET', url: `/blog/cover/g/${key}-1080x1080.jpg` });
    expect([jpg.statusCode, jpg.headers['content-type']]).toEqual([200, 'image/jpeg']);
  });

  it('a Short without a composed image (or of another kind) is posted to Instagram exactly as before', async () => {
    // no article row at all, and an article whose composed image is gone (title change)
    const a = await setup('igc-none', ['instagram']);
    await composedArticle('igc-cleared');
    await q(`UPDATE blog_posts SET cover_composed = NULL WHERE slug='igc-cleared'`);
    const b = await setup('igc-cleared', ['instagram']);
    const rel = await ok(
      api('POST', '/api/platform/video/posts', {
        kind: 'release',
        format: 'short',
        ref: 'igc-release',
        script: { ...shortScript('igc-release'), kind: 'release' },
      }),
      201,
    );
    await composedArticle('igc-release');
    await ok(sched(rel.id, { destinations: ['instagram'], mode: 'now' }));
    await tick();
    expect(igPayloads()).toHaveLength(3);
    for (const x of igPayloads()) expect(x).not.toHaveProperty('instagramCoverUrl');
    for (const id of [a.id, b.id, rel.id]) {
      const s = await share(id, 'instagram');
      expect(s?.status).toBe('sent');
      expect(s?.detail).not.toHaveProperty('igCover');
      const dto = await post(id);
      expect(dto).not.toHaveProperty('instagramCoverUrl');
      expect(dto.shares[0]).not.toHaveProperty('cover');
    }
  });

  it('a Reel refused with its cover fails in plain words, never sent; Retry posts it without the cover', async () => {
    await composedArticle('igc-refused');
    dest.script.instagram = ['igcontainer'];
    const p = await setup('igc-refused', ['instagram']);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.external_id ?? null).toBeNull();
    expect(f?.error).toBe(
      'Instagram did not post the Reel with its cover image: Instagram container: HTTP 400: Invalid parameter. Use Retry to post it without the cover image.',
    );
    expect(f?.detail.igCover).toMatchObject({ status: 'refused', error: f?.error });
    expect(f?.detail.metaDiagnosis).toMatchObject({ stage: 'container', fbtraceId: 'trace-container' });
    const failed = await q(
      `SELECT payload FROM events WHERE type='SocialShareFailed' AND payload->>'postId'=$1`,
      [p.id],
    );
    expect(failed).toHaveLength(1);
    expect((await post(p.id)).shares[0]?.cover).toMatchObject({ status: 'refused' });

    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/instagram/retry`));
    await tick();
    expect(igPayloads()).toHaveLength(2);
    expect(igPayloads()[1]).not.toHaveProperty('instagramCoverUrl');
    const s = await share(p.id, 'instagram');
    expect(s?.status).toBe('sent');
    expect(s?.detail.igCover?.status).toBe('refused');
  });

  it('an error that is not about the container (a final error without a diagnosis) keeps the usual message', async () => {
    await composedArticle('igc-plain');
    dest.script.instagram = ['final'];
    const p = await setup('igc-plain', ['instagram']);
    const f = await share(p.id, 'instagram');
    expect([f?.status, f?.error]).toEqual(['failed', 'HTTP 400: the video is not acceptable']);
    expect(f?.detail.igCover?.status).toBe('sent');
  });

  it('a container ERROR while the Reel carries its cover is the cover refused, not the file: no Reels copy', async () => {
    await composedArticle('igc-error');
    dest.script.instagram = ['igerror'];
    const p = await setup('igc-error', ['instagram']);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(
      /^Instagram did not post the Reel with its cover image: .*Use Retry to post it without/,
    );
    expect(f?.detail.igCover).toMatchObject({ status: 'refused' });
    expect(f?.detail.metaDiagnosis).toMatchObject({ stage: 'processing' });
    expect(f?.detail).not.toHaveProperty('igFallback');
    expect(f?.detail?.dest?.igMedia).toBeUndefined();
    expect(copy.calls).toBe(0);
    expect(reels.calls).toBe(0);
  });
});

describe('TikTok', () => {
  it('refuses to schedule without options, and a public post while the app is not audited', async () => {
    const p = await submit('tt-refuse');
    const none = await sched(p.id, { destinations: ['tiktok'] });
    expect([none.status, none.body.error.code]).toEqual([400, 'tiktok_options_required']);
    // the schedule's own destinations include TikTok by default: omitting `destinations` is refused too
    await ok(
      api('PATCH', '/api/platform/video/settings', {
        schedule: { short: { destinations: ['youtube', 'tiktok'] } },
      }),
    );
    const dflt = await sched(p.id, {});
    expect([dflt.status, dflt.body.error.code]).toEqual([400, 'tiktok_options_required']);
    await ok(
      api('PATCH', '/api/platform/video/settings', { schedule: { short: { destinations: ['youtube'] } } }),
    );
    const pub = await sched(p.id, {
      destinations: ['tiktok'],
      destinationOptions: { tiktok: { ...TIKTOK_PRIVATE, privacy: 'PUBLIC_TO_EVERYONE' } },
    });
    expect([pub.status, pub.body.error.code]).toEqual([400, 'tiktok_not_audited']);
    const noConsent = await sched(p.id, {
      destinations: ['tiktok'],
      destinationOptions: { tiktok: { ...TIKTOK_PRIVATE, consent: false } },
    });
    expect(noConsent.status).toBe(400);
  });

  it('posts SELF_ONLY with the signed media URL and the chosen toggles; a public post once audited', async () => {
    const p = await submit('tt-private');
    await ok(
      sched(p.id, { mode: 'now', destinations: ['tiktok'], destinationOptions: { tiktok: TIKTOK_PRIVATE } }),
    );
    await tick();
    await tick();
    const pl = dest.payloads[0];
    expect(pl?.tiktok?.options).toMatchObject({ privacy: 'SELF_ONLY', allowComment: true });
    expect(pl?.tiktok?.videoUrl).toMatch(
      /^http:\/\/aom\.test\/api\/public\/video-media\/[0-9a-f-]{36}\/\d+\/[\w-]+\/video\.mp4$/,
    );
    expect(pl?.text).not.toMatch(/https?:\/\//);
    expect(pl?.credentials).toBe('tt-access-0');
    expect((await share(p.id, 'tiktok'))?.status).toBe('sent');

    await ok(api('PATCH', '/api/platform/video/settings', { tiktokAudited: true }));
    const p2 = await submit('tt-public');
    await ok(
      sched(p2.id, {
        mode: 'now',
        destinations: ['tiktok'],
        destinationOptions: { tiktok: { ...TIKTOK_PRIVATE, privacy: 'PUBLIC_TO_EVERYONE' } },
      }),
    );
    await tick();
    await tick();
    expect((await share(p2.id, 'tiktok'))?.status).toBe('sent');
  });

  it('the worker itself refuses a TikTok post without options or with a public choice while unaudited', async () => {
    const p = await submit('tt-worker-refuse');
    await ok(
      sched(p.id, { mode: 'now', destinations: ['tiktok'], destinationOptions: { tiktok: TIKTOK_PRIVATE } }),
    );
    await q('UPDATE video_posts SET destination_options = NULL WHERE id=$1', [p.id]);
    await tick();
    await tick();
    const f = await share(p.id, 'tiktok');
    expect(f?.status).toBe('failed');
    expect(f?.error).toMatch(/options the owner chose/);
    expect(dest.payloads).toHaveLength(0);
    expect(mail.sent.filter((m) => /Posting videos to TikTok/.test(m.subject))).toHaveLength(1);

    const p2 = await submit('tt-worker-public');
    await ok(
      sched(p2.id, { mode: 'now', destinations: ['tiktok'], destinationOptions: { tiktok: TIKTOK_PRIVATE } }),
    );
    await q(
      `UPDATE video_posts SET destination_options = jsonb_set(destination_options, '{tiktok,privacy}', '"PUBLIC_TO_EVERYONE"') WHERE id=$1`,
      [p2.id],
    );
    await tick();
    await tick();
    expect((await share(p2.id, 'tiktok'))?.error).toMatch(/not passed its audit/);
    expect(dest.payloads).toHaveLength(0);
  });

  it('renews the access token before it ends and stores the rotated refresh token', async () => {
    await q(`UPDATE social_channels SET expires_at = now() + interval '5 minutes' WHERE network='tiktok'`);
    const p = await submit('tt-refresh');
    await ok(
      sched(p.id, { mode: 'now', destinations: ['tiktok'], destinationOptions: { tiktok: TIKTOK_PRIVATE } }),
    );
    await tick();
    await tick();
    expect(dest.refreshes).toEqual(['tt-refresh-0']);
    expect(dest.payloads[0]?.credentials).toBe('tt-access-1');
    const { decryptSecret } = await import('../src/auth/secrets.ts');
    const row = (await q(`SELECT refresh_token FROM social_channels WHERE network='tiktok'`))[0];
    expect(await decryptSecret(t.app.ctx, row?.refresh_token)).toBe('tt-refresh-1');
  });

  it('creator-info has the shape the web reads; 404 not connected; 400 not configured; unaudited offers only SELF_ONLY', async () => {
    const c = await ok(api('GET', '/api/platform/social/tiktok/creator-info'));
    expect(c).toEqual({
      nickname: 'Guildwise',
      username: 'guildwisehq',
      avatarUrl: 'https://p16.tiktokcdn.test/a.jpg',
      privacyLevelOptions: ['SELF_ONLY'],
      commentDisabled: false,
      duetDisabled: true,
      stitchDisabled: false,
      maxVideoPostDurationSec: 600,
      canPost: true,
      audited: false,
    });
    await ok(api('PATCH', '/api/platform/video/settings', { tiktokAudited: true }));
    expect((await ok(api('GET', '/api/platform/social/tiktok/creator-info'))).privacyLevelOptions).toEqual([
      'PUBLIC_TO_EVERYONE',
      'MUTUAL_FOLLOW_FRIENDS',
      'SELF_ONLY',
    ]);
    const member = await t.userSession('member-creator@example.com');
    expect(
      (await api('GET', '/api/platform/social/tiktok/creator-info', undefined, member.cookie)).status,
    ).toBe(404);
    const saved = (await q(`SELECT * FROM social_channels WHERE network='tiktok'`))[0];
    await q(`DELETE FROM social_channels WHERE network='tiktok'`);
    expect((await api('GET', '/api/platform/social/tiktok/creator-info')).status).toBe(404);
    await q(
      `INSERT INTO social_channels (network, account_id, account_name, access_token, refresh_token, expires_at, status, connected_by, connected_at)
       VALUES ('tiktok',$1,$2,$3,$4,$5,'ok',$6,now())`,
      [
        saved?.account_id,
        saved?.account_name,
        saved?.access_token,
        saved?.refresh_token,
        saved?.expires_at,
        saved?.connected_by,
      ],
    );
  });

  it('connect redirects to TikTok with a server-side state; the callback stores encrypted tokens; a bad state is refused', async () => {
    const r = await api('POST', '/api/platform/social/tiktok/connect');
    expect(r.status).toBe(200);
    const loc = new URL(r.body.url);
    expect(loc.origin + loc.pathname).toBe('https://www.tiktok.com/v2/auth/authorize/');
    expect(loc.searchParams.get('client_key')).toBe('tt-key');
    expect(loc.searchParams.get('scope')).toBe('user.info.basic,video.publish');
    expect(loc.searchParams.get('redirect_uri')).toBe('http://aom.test/api/platform/social/tiktok/callback');
    const state = loc.searchParams.get('state') as string;
    await q(`DELETE FROM social_channels WHERE network='tiktok'`);
    const cb = await api('GET', `/api/platform/social/tiktok/callback?code=abc&state=${state}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toContain('tiktok=connected');
    expect(dest.exchanges).toEqual([
      { code: 'abc', redirectUri: 'http://aom.test/api/platform/social/tiktok/callback' },
    ]);
    const row = (await q(`SELECT * FROM social_channels WHERE network='tiktok'`))[0];
    expect(row).toMatchObject({ account_id: 'open-id-1', account_name: '@guildwisehq', status: 'ok' });
    expect(row?.access_token).not.toContain('tt-access');
    // the state is single-use
    const again = await api('GET', `/api/platform/social/tiktok/callback?code=abc&state=${state}`);
    expect(again.headers.location).toContain('tiktok=error');
    const forged = await api('GET', '/api/platform/social/tiktok/callback?code=abc&state=forged');
    expect(forged.headers.location).toContain('tiktok=error');
    const member = await t.userSession('member-tt@example.com');
    expect((await api('POST', '/api/platform/social/tiktok/connect', undefined, member.cookie)).status).toBe(
      404,
    );
  });
});

describe('the TikTok state is bound to the session and its step-up (R5 follow-up)', () => {
  const state = async () =>
    new URL((await ok<any>(api('POST', '/api/platform/social/tiktok/connect'))).url).searchParams.get(
      'state',
    ) as string;
  const callback = (st: string, cookie = sa.cookie) =>
    api('GET', `/api/platform/social/tiktok/callback?code=abc&state=${st}`, undefined, cookie);

  it('another session of the same super admin cannot finish it', async () => {
    const { createSession, SESSION_COOKIE } = await import('../src/auth/sessions.ts');
    const other = await createSession(t.app.ctx, sa.id, {}, 'password_totp');
    const cb = await callback(await state(), `${SESSION_COOKIE}=${other.token}`);
    expect(cb.headers.location).toContain('tiktok=error');
    expect(new URL(cb.headers.location).searchParams.get('message')).toMatch(/not started from this session/);
  });

  it('a state without a step-up proof, or with one already stale when it was made, is refused', async () => {
    const { lookupSession } = await import('../src/auth/sessions.ts');
    const s = await lookupSession(t.app.ctx, sa.cookie.split('=')[1] as string);
    const now = t.clock.now();
    const put = (name: string, value: Record<string, unknown>) =>
      q(`INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1,$2::jsonb,$3,$4)`, [
        `tiktok_oauth_state:${name}`,
        JSON.stringify(value),
        sa.id,
        now,
      ]);
    const base = { userId: sa.id, sessionId: s?.sessionId, at: now.toISOString() };
    await put('noproof', { ...base, stepUpAt: null });
    await put('staleproof', {
      ...base,
      stepUpAt: new Date(now.getTime() - (t.app.ctx.config.stepUpWindowSec + 1) * 1000).toISOString(),
    });
    await put('legacy', { userId: sa.id, at: now.toISOString() });
    for (const st of ['noproof', 'staleproof', 'legacy'])
      expect((await callback(st)).headers.location, st).toContain('tiktok=error');
    // the same session with its fresh proof still connects
    expect((await callback(await state())).headers.location).toContain('tiktok=connected');
  });
});

describe('the signed media URL', () => {
  const ready = async (ref: string) => {
    const p = await submit(ref);
    await ok(sched(p.id, { mode: 'now', destinations: ['facebook'] }));
    await tick();
    const render = (await q('SELECT id FROM video_renders WHERE post_id=$1', [p.id]))[0];
    const url = new URL(await signedMediaUrl(t.app.ctx, render?.id));
    return { p, id: render?.id as string, path: url.pathname };
  };

  it('serves the MP4 with Range, no-store and noindex; HEAD works; no redirects', async () => {
    const { path } = await ready('media-ok');
    const full = await t.req('GET', path);
    expect(full.status).toBe(200);
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.headers['x-robots-tag']).toMatch(/noindex/);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['content-type']).toBe('video/mp4');
    const part = await t.req('GET', path, { headers: { range: 'bytes=0-9' } });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toMatch(/^bytes 0-9\/1400$/);
    const head = await t.req('HEAD', path);
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe('1400');
  });

  it('is 404 for a bad signature, an expired link, a link that lives too long, a purged render and an unscheduled post', async () => {
    const { p, id, path } = await ready('media-404');
    const parts = path.split('/');
    const bad = [...parts];
    bad[5] = `${parts[5]?.slice(0, -1)}${parts[5]?.endsWith('A') ? 'B' : 'A'}`;
    expect((await t.req('GET', bad.join('/'))).status).toBe(404);
    const other = [...parts];
    other[4] = String(Number(parts[4]) + 1);
    expect((await t.req('GET', other.join('/'))).status).toBe(404); // another exp, same signature
    // a correctly signed link that would live 3 hours is refused
    const exp = Math.floor(Date.now() / 1000) + 3 * 3600;
    const { createHmac } = await import('node:crypto');
    const sig = createHmac('sha256', await signingKey(t.app.ctx, 'video-media'))
      .update(`video-media|${id}|${exp}`)
      .digest('base64url');
    expect((await t.req('GET', `/api/public/video-media/${id}/${exp}/${sig}/video.mp4`)).status).toBe(404);
    // expired
    t.clock.advance(3 * 3600_000);
    expect((await t.req('GET', path)).status).toBe(404);
    t.clock.setOffset(0);
    expect((await t.req('GET', path)).status).toBe(200);
    // purged
    await q(`UPDATE video_renders SET purged_at = now() WHERE id=$1`, [id]);
    expect((await t.req('GET', path)).status).toBe(404);
    await q(`UPDATE video_renders SET purged_at = NULL WHERE id=$1`, [id]);
    // not approved any more
    await q(`UPDATE video_posts SET status='in_review' WHERE id=$1`, [p.id]);
    expect((await t.req('GET', path)).status).toBe(404);
  });
});

describe('the signed Instagram address (Meta fetches the Reel itself)', () => {
  const igPayloads = () => dest.payloads.filter((x) => x.network === 'instagram');
  const urlPath = (u: string | undefined) => new URL(u as string).pathname;
  const start = async (ref: string, destinations = ['instagram']) => {
    const p = await submit(ref);
    await ok(sched(p.id, { mode: 'now', destinations }));
    await tick();
    return p;
  };
  const due = (id: string) =>
    q(`UPDATE social_shares SET next_attempt_at = now() - interval '5 seconds' WHERE post_id=$1`, [id]);
  const sign = async (postId: string, grant: string, exp: number) => {
    return createHmac('sha256', await signingKey(t.app.ctx, 'video-media'))
      .update(`video-media|share|${postId}|instagram|${grant}|${exp}`)
      .digest('base64url');
  };

  it('serves that one file while Meta fetches it (Range, HEAD, no-store, noindex), with the grant on record first', async () => {
    const seen: Array<{ status: number; grant: unknown }> = [];
    dest.onPublish = async (pl, io) => {
      if (pl.network !== 'instagram' || !pl.instagramVideoUrl) return;
      seen.push({
        status: (await t.req('GET', urlPath(pl.instagramVideoUrl))).status,
        grant: (io.state.igMedia as { grant?: string } | undefined)?.grant,
      });
    };
    dest.script.instagram = ['handed', 'processing'];
    const p = await start('igm-serve', ['instagram', 'facebook']);
    const url = igPayloads()[0]?.instagramVideoUrl;
    expect(url).toMatch(
      new RegExp(
        `^https?://[^/]+/api/public/video-media/s/${p.id}/[A-Za-z0-9_-]{22}/\\d+/[A-Za-z0-9_-]{43}/video\\.mp4$`,
      ),
    );
    expect(seen).toEqual([{ status: 200, grant: urlPath(url).split('/')[6] }]);
    // no other destination gets an Instagram address
    expect(dest.payloads.find((x) => x.network === 'facebook')).not.toHaveProperty('instagramVideoUrl');
    const s = await share(p.id, 'instagram');
    expect(s?.detail?.dest?.igMedia).toMatchObject({
      file: 'original',
      exp: Number(urlPath(url).split('/')[7]),
    });
    const path = urlPath(url);
    const full = await t.req('GET', path);
    expect(full.status).toBe(200);
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.headers['x-robots-tag']).toMatch(/noindex/);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(full.headers['content-length']).toBe('1400');
    const part = await t.req('GET', path, { headers: { range: 'bytes=0-9' } });
    expect(part.status).toBe(206);
    expect((await t.req('HEAD', path)).status).toBe(200);
    // still processing: the address is kept and no new one is issued
    await due(p.id);
    await tick();
    expect(igPayloads()).toHaveLength(2);
    expect(igPayloads()[1]).not.toHaveProperty('instagramVideoUrl');
    expect((await t.req('GET', path)).status).toBe(200);
  });

  it('is 403 for a tampered signature, another exp or grant, an expired link and one that lives too long; 404 when malformed', async () => {
    dest.script.instagram = ['handed'];
    const p = await start('igm-403');
    const path = urlPath(igPayloads()[0]?.instagramVideoUrl);
    const parts = path.split('/');
    const [grant, exp, sig] = [parts[6] as string, Number(parts[7]), parts[8] as string];
    const at = (g: string, e: number | string, s: string) =>
      t.req('GET', `/api/public/video-media/s/${p.id}/${g}/${e}/${s}/video.mp4`).then((r) => r.status);
    expect(await at(grant, exp, sig)).toBe(200);
    expect(await at(grant, exp, `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`)).toBe(403);
    expect(await at(grant, exp + 1, sig)).toBe(403);
    expect(await at(`${grant.slice(0, -1)}${grant.endsWith('A') ? 'B' : 'A'}`, exp, sig)).toBe(403);
    // another post id with the same signature
    expect(
      (await t.req('GET', `/api/public/video-media/s/${randomUUID()}/${grant}/${exp}/${sig}/video.mp4`))
        .status,
    ).toBe(403);
    // correctly signed, but for another grant than the one on record
    const other = 'B'.repeat(22);
    expect(await at(other, exp, await sign(p.id, other, exp))).toBe(403);
    // correctly signed with the grant on record, but living 30 minutes: refused
    const far = Math.floor(Date.now() / 1000) + 30 * 60;
    expect(await at(grant, far, await sign(p.id, grant, far))).toBe(403);
    // the render link's signature does not open a share path
    const renderSig = createHmac('sha256', await signingKey(t.app.ctx, 'video-media'))
      .update(`video-media|${p.id}|${exp}`)
      .digest('base64url');
    expect(await at(grant, exp, renderSig)).toBe(403);
    // malformed and other paths: 404, nothing listed
    for (const bad of [
      `/api/public/video-media/s/${p.id}/${grant}/${exp}/${sig}/other.mp4`,
      `/api/public/video-media/s/${p.id}/../${grant}/${exp}/${sig}/video.mp4`,
      `/api/public/video-media/s/not-a-uuid/${grant}/${exp}/${sig}/video.mp4`,
      `/api/public/video-media/s/${p.id}/short/${exp}/${sig}/video.mp4`,
      `/api/public/video-media/s/${p.id}/${grant}/${exp}/`,
      `/api/public/video-media/s/${p.id}/`,
      '/api/public/video-media/s/',
      '/api/public/video-media/',
    ])
      expect((await t.req('GET', bad)).status, bad).toBe(404);
    // expired: about 15 minutes after it was issued
    t.clock.advance(16 * 60_000);
    expect(await at(grant, exp, sig)).toBe(403);
    t.clock.setOffset(0);
    expect(await at(grant, exp, sig)).toBe(200);
  });

  it('stops working once the share is sent or failed, and a new attempt gets a new address', async () => {
    dest.script.instagram = ['handed', 'ok'];
    const p = await start('igm-end');
    const path = urlPath(igPayloads()[0]?.instagramVideoUrl);
    expect((await t.req('GET', path)).status).toBe(200);
    // a share that ended (failed) serves nothing, even with the grant still stored
    await q(`UPDATE social_shares SET status='failed' WHERE post_id=$1 AND network='instagram'`, [p.id]);
    expect((await t.req('GET', path)).status).toBe(403);
    await q(`UPDATE social_shares SET status='pending' WHERE post_id=$1 AND network='instagram'`, [p.id]);
    expect((await t.req('GET', path)).status).toBe(200);
    await due(p.id);
    await tick();
    const s = await share(p.id, 'instagram');
    expect(s?.status).toBe('sent');
    expect(s?.detail?.dest?.igMedia).toBeUndefined();
    expect((await t.req('GET', path)).status).toBe(403);

    // a failure before the hand-over revokes the address; the retry gets a new one
    dest.script.instagram = ['retry', 'igfetch', 'final'];
    const q2 = await start('igm-retry');
    const first = urlPath(igPayloads().at(-1)?.instagramVideoUrl);
    expect((await share(q2.id, 'instagram'))?.detail?.dest?.igMedia).toBeUndefined();
    expect((await t.req('GET', first)).status).toBe(403);
    await due(q2.id);
    await tick();
    const second = urlPath(igPayloads().at(-1)?.instagramVideoUrl);
    expect(second).not.toBe(first);
    expect((await t.req('GET', second)).status).toBe(403);
    await due(q2.id);
    await tick();
    const third = urlPath(igPayloads().at(-1)?.instagramVideoUrl);
    expect(new Set([first, second, third]).size).toBe(3);
    const f = await share(q2.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.detail?.dest?.igMedia).toBeUndefined();
    expect((await t.req('GET', third)).status).toBe(403);
  });

  for (const step of ['igfile', 'igerror'] as const) {
    it(`${step === 'igfile' ? 'a ProcessingFailedError' : 'a container ERROR'}: one Reels copy, sent once through a new address that serves the copy`, async () => {
      reels.next = passedCheck;
      dest.script.instagram = [step, 'ok'];
      const fetched: Array<{ path: string; status: number; length: string | undefined }> = [];
      dest.onPublish = async (pl) => {
        if (pl.network !== 'instagram' || !pl.instagramVideoUrl) return;
        const r = await t.req('GET', urlPath(pl.instagramVideoUrl));
        fetched.push({
          path: urlPath(pl.instagramVideoUrl),
          status: r.status,
          length: r.headers['content-length'] as string | undefined,
        });
      };
      const p = await start(`igm-copy-${step}`);
      expect(copy.calls).toBe(1);
      expect(igPayloads()).toHaveLength(2);
      expect(fetched.map((f) => [f.status, f.length])).toEqual([
        [200, '1400'], // the original
        [200, '500'], // the strict Reels copy
      ]);
      expect(fetched[1]?.path).not.toBe(fetched[0]?.path);
      expect((await t.req('GET', fetched[0]?.path as string)).status).toBe(403);
      expect((await t.req('GET', fetched[1]?.path as string)).status).toBe(403);
      const s = await share(p.id, 'instagram');
      expect(s?.status).toBe('sent');
      expect(s?.detail?.igFallback).toMatchObject({ status: 'accepted' });
    });
  }

  it('a container ERROR on the copy as well: no third attempt, both diagnoses kept, the owner is told with the download', async () => {
    reels.next = passedCheck;
    dest.script.instagram = Array(5).fill('igerror');
    const p = await start('igm-copy-twice');
    for (let i = 0; i < 3; i++) await tick();
    expect(copy.calls).toBe(1);
    expect(igPayloads()).toHaveLength(2);
    const f = await share(p.id, 'instagram');
    expect(f?.status).toBe('failed');
    expect(f?.detail?.igFallback).toMatchObject({
      status: 'refused',
      original: { diagnosis: { stage: 'processing', fbtraceId: 'trace-err-1' } },
      copy: { diagnosis: { stage: 'processing', fbtraceId: 'trace-err-2' } },
    });
    expect(mail.sent.some((m) => /by hand/.test(JSON.stringify(m)))).toBe(true);
    expect(
      (await api('GET', `/api/platform/video/posts/${p.id}/shares/instagram/reels-copy.mp4`)).status,
    ).toBe(200);
    expect(f?.detail?.dest?.igMedia).toBeUndefined();
  });
});

describe('review fixes', () => {
  it('two concurrent slips of one post move it once and alert once', async () => {
    const p = await submit('double-slip');
    const s = await ok(sched(p.id, {}));
    // the slot is 20 minutes away and the post is not rendered
    await q(`UPDATE video_posts SET slot_at = now() + interval '20 minutes' WHERE id=$1`, [p.id]);
    await q(`DELETE FROM video_renders WHERE post_id=$1`, [p.id]);
    const [a, b] = await Promise.all([videoWatch(t.app.ctx), videoWatch(t.app.ctx)]);
    expect(a.slipped + b.slipped).toBe(1);
    expect(mail.sent.filter((m) => /missed its slot/.test(m.subject))).toHaveLength(1);
    const events = await q(
      `SELECT count(*)::int AS n FROM events WHERE stream_id=$1 AND type='VideoPostScheduled' AND payload->>'reason'='slipped'`,
      [`video-${p.id}`],
    );
    expect(events[0]?.n).toBe(1);
    // slipping again right away does nothing: the new slot is not due
    expect(await slipVideoPost(t.app.ctx, p.id)).toBeNull();
    expect(s.id).toBe(p.id);
  });

  it('a TikTok post of a re-flowed schedule keeps its options (the move events carry none)', async () => {
    const p = await submit('options-kept');
    const s = await ok(
      sched(p.id, { destinations: ['tiktok'], destinationOptions: { tiktok: TIKTOK_PRIVATE } }),
    );
    const list = await ok(api('GET', '/api/platform/video/slots?format=short&count=20'));
    const other = list.slots.find(
      (x: { free: boolean; at: string }) => x.free && Date.parse(x.at) > Date.parse(s.slotAt) + 86_400_000,
    );
    await ok(api('POST', `/api/platform/video/posts/${p.id}/move`, { slotAt: other.at }));
    expect((await post(p.id)).destinationOptions?.tiktok?.privacy).toBe('SELF_ONLY');
  });

  it('re-flow does not move posts that are on a slot of the schedule (no compacting of gaps)', async () => {
    const a = await submit('rf-a');
    const b = await submit('rf-b');
    const sa1 = await ok(sched(a.id, { destinations: ['facebook'] }));
    const list = await ok(api('GET', '/api/platform/video/slots?format=short&count=30'));
    const later = list.slots.find(
      (x: { free: boolean; at: string }) =>
        x.free && Date.parse(x.at) > Date.parse(sa1.slotAt) + 3 * 86_400_000,
    );
    await ok(sched(b.id, { destinations: ['facebook'], slotAt: later.at }));
    await ok(api('PATCH', '/api/platform/video/settings', { schedule: { short: { renderLeadHours: 1 } } }));
    const out = await ok(api('POST', '/api/platform/video/reflow'));
    expect(out.moved).toBe(0);
    expect((await post(b.id)).slotAt).toBe(later.at);
  });

  it('move uses the normal minimum lead time', async () => {
    const p = await submit('move-lead');
    await ok(sched(p.id, { destinations: ['facebook'] }));
    const soon = (await ok(api('GET', '/api/platform/video/slots?format=short&count=20'))).slots.find(
      (x: { free: boolean; at: string }) =>
        x.free && Date.parse(x.at) > Date.now() && Date.parse(x.at) < Date.now() + 3_300_000,
    );
    if (soon) {
      const r = await api('POST', `/api/platform/video/posts/${p.id}/move`, { slotAt: soon.at });
      expect([r.status, r.body.error.code]).toEqual([409, 'slot_too_soon']);
    }
  });
});

describe('a destination with saved progress has started', () => {
  const started = async (ref: string, network = 'x') => {
    dest.script[network] = ['processing'];
    const p = await submit(ref);
    const s = await ok(sched(p.id, { mode: 'now', destinations: [network] }));
    await tick();
    await tick();
    return { p, s };
  };

  it('unschedule, move and slip are refused while a pending share holds progress (no duplicate on reschedule)', async () => {
    const { p } = await started('progress-pending');
    const sh = await share(p.id, 'x');
    expect([sh?.status, sh?.detail.dest]).toEqual(['pending', { stage: 'uploaded' }]);
    const un = await api('POST', `/api/platform/video/posts/${p.id}/unschedule`, {});
    expect([un.status, un.body.error.code]).toEqual([409, 'already_started']);
    expect((await share(p.id, 'x'))?.detail.dest).toEqual({ stage: 'uploaded' }); // the share was not deleted
    // a Move would lose the progress too (mode "now" cannot move; a slotted post is checked through the same test)
    await q(
      `UPDATE video_posts SET publish_mode='slot', slot_at = now() + interval '10 minutes' WHERE id=$1`,
      [p.id],
    );
    const list = await ok(api('GET', '/api/platform/video/slots?format=short&count=20'));
    const free = list.slots.find(
      (x: { free: boolean; at: string }) => x.free && Date.parse(x.at) > Date.now() + 86_400_000,
    );
    const mv = await api('POST', `/api/platform/video/posts/${p.id}/move`, { slotAt: free.at });
    expect([mv.status, mv.body.error.code]).toEqual([409, 'already_started']);
    // not slipped either
    expect(await slipVideoPost(t.app.ctx, p.id)).toBeNull();
    // and a re-flow leaves it
    await ok(
      api('PATCH', '/api/platform/video/settings', {
        schedule: { short: { days: ['mon'], renderLeadHours: 1 } },
      }),
    );
    expect((await ok(api('POST', '/api/platform/video/reflow'))).moved).toBe(0);
  });

  it('the same after the stale-posting reset', async () => {
    const { p } = await started('progress-stale');
    await q(
      `UPDATE social_shares SET status='posting', updated_at = now() - interval '2 hours' WHERE post_id=$1`,
      [p.id],
    );
    await tick(); // the stale claim goes back to pending
    const un = await api('POST', `/api/platform/video/posts/${p.id}/unschedule`, {});
    expect([un.status, un.body.error.code]).toEqual([409, 'already_started']);
  });

  it('an unscheduled post whose share had no progress still goes back to review', async () => {
    const p = await submit('no-progress');
    await ok(sched(p.id, { destinations: ['x'] }));
    await tick();
    expect((await share(p.id, 'x'))?.status).toBe('pending');
    expect((await ok(api('POST', `/api/platform/video/posts/${p.id}/unschedule`, {}))).status).toBe(
      'in_review',
    );
  });

  it("a retry keeps TikTok's publish id and drops the saved progress of the others", async () => {
    const p = await submit('retry-progress');
    await ok(
      sched(p.id, {
        mode: 'now',
        destinations: ['tiktok', 'facebook'],
        destinationOptions: { tiktok: TIKTOK_PRIVATE },
      }),
    );
    await tick();
    await q(
      `UPDATE social_shares SET status='failed', detail = '{"dest":{"ttPublishId":"p-old","finalAttemptAt":"x"}}'::jsonb WHERE post_id=$1 AND network='tiktok'`,
      [p.id],
    );
    await q(
      `UPDATE social_shares SET status='failed', detail = '{"dest":{"fbVideoId":"v1"}}'::jsonb WHERE post_id=$1 AND network='facebook'`,
      [p.id],
    );
    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/tiktok/retry`));
    await ok(api('POST', `/api/platform/video/posts/${p.id}/shares/facebook/retry`));
    expect((await share(p.id, 'tiktok'))?.detail.dest).toEqual({ ttPublishId: 'p-old' }); // the ambiguity marker is cleared
    expect((await share(p.id, 'facebook'))?.detail.dest).toBeUndefined();
  });
});

describe('TikTok token, state and disconnect', () => {
  it('two renewals at once spend the refresh token once', async () => {
    const { freshTiktokToken } = await import('../src/commands/tiktok.ts');
    await q(`UPDATE social_channels SET expires_at = now() + interval '1 minute' WHERE network='tiktok'`);
    const row = (await q(`SELECT * FROM social_channels WHERE network='tiktok'`))[0];
    const [a, b] = await Promise.all([
      freshTiktokToken(t.app.ctx, row as never),
      freshTiktokToken(t.app.ctx, row as never),
    ]);
    expect(dest.refreshes).toHaveLength(1);
    expect(a).toBe(b);
    expect((await q(`SELECT status FROM social_channels WHERE network='tiktok'`))[0]?.status).toBe('ok');
  });

  it('a callback state works once, also when two callbacks arrive together; old states are purged', async () => {
    const loc = new URL((await api('POST', '/api/platform/social/tiktok/connect')).body.url);
    const state = loc.searchParams.get('state') as string;
    const [x, y] = await Promise.all([
      api('GET', `/api/platform/social/tiktok/callback?code=a&state=${state}`),
      api('GET', `/api/platform/social/tiktok/callback?code=b&state=${state}`),
    ]);
    const results = [x.headers.location, y.headers.location].map((l) =>
      new URL(l).searchParams.get('tiktok'),
    );
    expect(results.sort()).toEqual(['connected', 'error']);
    expect(dest.exchanges).toHaveLength(1);
    // a state nobody came back with is removed by the next connect
    await q(
      `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ('tiktok_oauth_state:old','{}'::jsonb,NULL, now() - interval '1 hour')`,
    );
    await api('POST', '/api/platform/social/tiktok/connect');
    expect(await q(`SELECT 1 FROM platform_settings WHERE key='tiktok_oauth_state:old'`)).toHaveLength(0);
  });

  it('disconnecting TikTok revokes the token', async () => {
    const saved = (await q(`SELECT * FROM social_channels WHERE network='tiktok'`))[0];
    await ok(api('DELETE', '/api/platform/social/channels/tiktok'));
    expect(dest.revoked).toHaveLength(1);
    await q(
      `INSERT INTO social_channels (network, account_id, account_name, access_token, refresh_token, expires_at, status, connected_by, connected_at)
       VALUES ('tiktok',$1,$2,$3,$4,$5,'ok',$6,now())`,
      [
        saved?.account_id,
        saved?.account_name,
        saved?.access_token,
        saved?.refresh_token,
        saved?.expires_at,
        saved?.connected_by,
      ],
    );
  });
});

describe('captions', () => {
  it("an empty schedule caption falls through to the drafter's; a link typed into an X or TikTok caption is taken out", async () => {
    const p = await submit('caption-fallthrough', {
      captions: {
        facebook: { text: 'Drafter Facebook', tags: [] },
        x: { text: 'Own words https://evil.example.com/x and www.spam.test more', tags: [] },
      },
    });
    await ok(
      sched(p.id, {
        mode: 'now',
        destinations: ['facebook', 'x'],
        captions: { facebook: { text: '   ', tags: [] } },
      }),
    );
    await tick();
    await tick();
    const text = (n: string) => dest.payloads.find((x) => x.network === n)?.text;
    expect(text('facebook')).toBe('Drafter Facebook');
    expect(text('x')).toBe('Own words and more');
  });
});
