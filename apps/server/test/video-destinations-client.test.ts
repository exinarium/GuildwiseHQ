import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createVideoDestinationClient,
  DestinationError,
  type DestinationIO,
  type DestinationPayload,
  IG_PROCESSING_ATTEMPTS,
} from '../src/video/destinations.ts';

/**
 * The real destination client against a scripted `fetch`: the order of the calls, the URLs, headers and bodies each
 * network documents, and how errors are classified. Nothing leaves the process.
 */
type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[] = [];
type Reply = { status?: number; json?: unknown; headers?: Record<string, string>; text?: string };
// biome-ignore lint/suspicious/noExplicitAny: a scripted answer per test
let router: (c: Call) => any;
let dir: string;
let file: string;

const headersOf = (h: ConstructorParameters<typeof Headers>[0] | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => {
    out[k] = v;
  });
  return out;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dest-client-'));
  file = join(dir, 'short.mp4');
  writeFileSync(file, Buffer.alloc(200 * 1024, 7));
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: headersOf(init.headers),
      body: init.body,
    };
    calls.push(call);
    const r = router(call);
    if (r?.throw) throw new Error('socket hang up');
    if (!r) return new Response('unexpected call', { status: 599 });
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), {
      status: r.status ?? 200,
      headers: r.headers ?? {},
    });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  calls = [];
});

const client = createVideoDestinationClient();
const io = (state: Record<string, unknown> = {}): DestinationIO & { saved: number } => {
  const o = {
    state,
    saved: 0,
    async save() {
      o.saved++;
    },
    async sleep() {},
    now: () => Date.now(),
  };
  return o;
};
/** The signed address Meta fetches an Instagram Reel from (hosted-file upload). */
const IG_VIDEO_URL =
  'https://aom.test/api/public/video-media/s/7f0c2a52-3a8e-4f0e-9a51-1d2b3c4d5e6f/AAAAAAAAAAAAAAAAAAAAAA/1800000000/sig-abc/video.mp4';
const payload = (
  network: DestinationPayload['network'],
  over: Partial<DestinationPayload> = {},
): DestinationPayload => ({
  network,
  accountId: 'acct-1',
  credentials: 'the-token',
  filePath: file,
  bytes: 200 * 1024,
  durationSeconds: 45,
  text: 'Caption #ai',
  facets: [],
  title: 'A title',
  ...(network === 'instagram' ? { instagramVideoUrl: IG_VIDEO_URL } : {}),
  ...over,
});
const path = (c: Call) => new URL(c.url).pathname;

describe('Facebook Page Reels', () => {
  it('start, binary upload to rupload with the file size, finish PUBLISHED with the caption', async () => {
    router = (c) => {
      if (c.url.includes('/video_reels') && String(c.body).includes('upload_phase=start'))
        return { json: { video_id: 'v1', upload_url: 'u' } };
      if (c.url.startsWith('https://rupload.facebook.com/video-upload/')) return { json: { success: true } };
      if (c.url.includes('/v1?fields=status')) return { json: { status: { video_status: 'ready' } } };
      if (c.url.includes('/video_reels')) return { json: { success: true } };
      return undefined;
    };
    const out = await client.publish(payload('facebook'), io());
    expect(out).toEqual({ done: true, externalId: 'v1', url: 'https://www.facebook.com/reel/v1' });
    const up = calls.find((c) => c.url.startsWith('https://rupload.facebook.com'));
    expect(up?.url).toBe('https://rupload.facebook.com/video-upload/v26.0/v1');
    expect(up?.headers).toMatchObject({
      authorization: 'OAuth the-token',
      offset: '0',
      file_size: String(200 * 1024),
    });
    const fin = calls.at(-1);
    expect(path(fin as Call)).toBe('/v26.0/acct-1/video_reels');
    const form = new URLSearchParams(String(fin?.body));
    expect(Object.fromEntries(form)).toMatchObject({
      video_id: 'v1',
      upload_phase: 'finish',
      video_state: 'PUBLISHED',
      description: 'Caption #ai',
    });
  });

  it('resumes: a saved video id and upload are not repeated', async () => {
    router = (c) =>
      c.url.includes('/video_reels')
        ? { json: { success: true } }
        : { json: { status: { video_status: 'ready' } } };
    await client.publish(payload('facebook'), io({ fbVideoId: 'v9', fbUploaded: true }));
    expect(calls.some((c) => c.url.startsWith('https://rupload'))).toBe(false);
  });

  it('classifies Graph errors: 190 is the token, 613 a rate limit, 100 final', async () => {
    for (const [code, kind] of [
      [190, 'auth'],
      [613, 'retry'],
      [100, 'final'],
    ] as const) {
      router = () => ({ status: 400, json: { error: { code, message: 'x' } } });
      await expect(client.publish(payload('facebook'), io())).rejects.toMatchObject({ kind });
    }
    router = () => ({ status: 503, text: 'down' });
    await expect(client.publish(payload('facebook'), io())).rejects.toMatchObject({ kind: 'retry' });
  });
});

describe('Instagram Reels', () => {
  it('resumable container, binary upload, status poll, media_publish', async () => {
    let polls = 0;
    router = (c) => {
      if (path(c).endsWith('/ig-1/media')) return { json: { id: 'c1' } };
      if (c.url.startsWith('https://rupload.facebook.com/ig-api-upload/v26.0/c1'))
        return { json: { success: true } };
      if (c.url.includes('/c1?fields=status_code'))
        return { json: { status_code: ++polls < 2 ? 'IN_PROGRESS' : 'FINISHED' } };
      if (path(c).endsWith('/ig-1/media_publish')) return { json: { id: 'm1' } };
      if (c.url.includes('/m1?fields=permalink'))
        return { json: { permalink: 'https://www.instagram.com/reel/abc/' } };
      return undefined;
    };
    const out = await client.publish(payload('instagram', { accountId: 'ig-1' }), io());
    expect(out).toEqual({ done: true, externalId: 'm1', url: 'https://www.instagram.com/reel/abc/' });
    const create = new URLSearchParams(String(calls[0]?.body));
    expect(Object.fromEntries(create)).toMatchObject({
      media_type: 'REELS',
      upload_type: 'resumable',
      caption: 'Caption #ai',
    });
  });

  it('a Reel cover goes on the container as cover_url; without one the container form is exactly the plain Reels form', async () => {
    const publishes = () => {
      router = (c) => {
        if (path(c).endsWith('/ig-1/media')) return { json: { id: 'c1' } };
        if (c.url.startsWith('https://rupload.facebook.com/ig-api-upload/v26.0/c1'))
          return { json: { success: true } };
        if (c.url.includes('/c1?fields=status_code')) return { json: { status_code: 'FINISHED' } };
        if (path(c).endsWith('/ig-1/media_publish')) return { json: { id: 'm1' } };
        if (c.url.includes('/m1?fields=permalink'))
          return { json: { permalink: 'https://www.instagram.com/reel/abc/' } };
        return undefined;
      };
    };
    publishes();
    await client.publish(payload('instagram', { accountId: 'ig-1' }), io());
    expect([...new URLSearchParams(String(calls[0]?.body)).entries()]).toEqual([
      ['media_type', 'REELS'],
      ['upload_type', 'resumable'],
      ['caption', 'Caption #ai'],
      ['share_to_feed', 'true'],
      ['access_token', 'the-token'],
    ]);
    calls = [];

    const cover = `https://guildwise.example/blog/cover/g/${'ab'.repeat(32)}-1080x1080.jpg`;
    publishes();
    const out = await client.publish(
      payload('instagram', { accountId: 'ig-1', instagramCoverUrl: cover }),
      io(),
    );
    expect(out).toMatchObject({ done: true, externalId: 'm1' });
    expect([...new URLSearchParams(String(calls[0]?.body)).entries()]).toEqual([
      ['media_type', 'REELS'],
      ['upload_type', 'resumable'],
      ['caption', 'Caption #ai'],
      ['share_to_feed', 'true'],
      ['access_token', 'the-token'],
      ['cover_url', cover],
    ]);
    // the video still goes through the hosted-file upload; the cover is only a URL Meta fetches
    expect(calls.some((c) => c.url.startsWith('https://rupload.facebook.com/ig-api-upload/v26.0/c1'))).toBe(
      true,
    );
    expect(calls.filter((c) => c.body !== undefined && String(c.body).includes('cover_url'))).toHaveLength(1);
  });

  it('a container refused while it carries a cover is a container-stage failure (nothing published)', async () => {
    router = (c) =>
      path(c).endsWith('/ig-1/media')
        ? {
            status: 400,
            json: { error: { code: 100, message: 'Invalid parameter', error_subcode: 2207005 } },
          }
        : undefined;
    const cover = `https://guildwise.example/blog/cover/g/${'ab'.repeat(32)}-1080x1080.jpg`;
    const err = await client
      .publish(payload('instagram', { accountId: 'ig-1', instagramCoverUrl: cover }), io())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DestinationError);
    expect(err).toMatchObject({ kind: 'final', diagnosis: { stage: 'container' } });
    expect(calls.some((c) => c.url.includes('media_publish'))).toBe(false);
  });

  it('still processing after the polls: comes back later; a dead container starts over next time', async () => {
    router = (c) => {
      if (path(c).endsWith('/media')) return { json: { id: 'c2' } };
      if (c.url.startsWith('https://rupload')) return { json: { success: true } };
      return { json: { status_code: 'IN_PROGRESS' } };
    };
    const state = io();
    expect(await client.publish(payload('instagram'), state)).toMatchObject({ done: false });
    expect(state.state.igContainer).toBe('c2');
    router = () => ({ json: { status_code: 'ERROR', status: 'bad codec' } });
    // a container ERROR is the file refused: kind file starts the smaller Reels copy
    await expect(client.publish(payload('instagram'), state)).rejects.toMatchObject({
      kind: 'file',
      code: 'ig_container_error',
    });
    expect(state.state.igContainer).toBeUndefined();
  });

  it('a container ERROR because Meta could not fetch the file is retried with a new container; EXPIRED stays final', async () => {
    for (const status of [
      'Error: 2207052',
      'Media could not be fetched from the URI',
      'The media download has timed out',
    ]) {
      router = () => ({ json: { status_code: 'ERROR', status } });
      const state = io({ igContainer: 'c1', igUploaded: true });
      const err = await client.publish(payload('instagram'), state).catch((e) => e);
      expect(err).toMatchObject({
        kind: 'retry',
        code: 'ig_fetch_failed',
        maxAttempts: IG_PROCESSING_ATTEMPTS,
        diagnosis: { stage: 'processing' },
      });
      expect(state.state.igContainer).toBeUndefined();
      expect(state.state.igUploaded).toBeUndefined();
    }
    router = () => ({ json: { status_code: 'EXPIRED' } });
    await expect(
      client.publish(payload('instagram'), io({ igContainer: 'c1', igUploaded: true })),
    ).rejects.toMatchObject({ kind: 'final' });
  });

  it('a ProcessingFailedError on the upload is its own failure kind (the file); no retry, nothing is published', async () => {
    let containers = 0;
    router = (c) => {
      if (path(c).endsWith('/ig-1/media')) return { json: { id: `c${++containers}` } };
      if (c.url.startsWith('https://rupload.facebook.com/ig-api-upload/'))
        return {
          status: 400,
          json: {
            debug_info: {
              retriable: false,
              type: 'ProcessingFailedError',
              message: 'Request processing failed',
            },
          },
        };
      return undefined;
    };
    const state = io();
    const err = await client.publish(payload('instagram', { accountId: 'ig-1' }), state).catch((e) => e);
    expect(err).toBeInstanceOf(DestinationError);
    expect(err).toMatchObject({ kind: 'file', code: 'ig_processing_failed' });
    expect(err.maxAttempts).toBeUndefined();
    expect(err.message).toMatch(/Instagram upload: HTTP 400: .*ProcessingFailedError/);
    expect(state.state.igContainer).toBeUndefined(); // the container is dropped
    expect(calls.some((c) => c.url.includes('media_publish'))).toBe(false);
    expect(calls.filter((c) => c.url.startsWith('https://rupload'))).toHaveLength(1);
  });

  it('a timeout or a 5xx from Instagram is still a transient failure, not a file failure', async () => {
    router = (c) =>
      path(c).endsWith('/ig-1/media') ? { status: 503, json: { error: { message: 'down' } } } : undefined;
    const err = await client.publish(payload('instagram', { accountId: 'ig-1' }), io()).catch((e) => e);
    expect(err).toMatchObject({ kind: 'retry' });
    expect(err.kind).not.toBe('file');
  });

  it("classifies Instagram's errors: the transient Graph 100 is retried, the token is auth, other refusals stay final", async () => {
    const container = (status: number, json: unknown) => {
      router = (c) => (path(c).endsWith('/media') ? { status, json } : undefined);
      return client.publish(payload('instagram'), io());
    };
    await expect(
      container(400, {
        error: {
          code: 100,
          message:
            "Unsupported post request. Object with ID '1784' does not exist, cannot be loaded due to missing permissions, or does not support this operation",
        },
      }),
    ).rejects.toMatchObject({ kind: 'retry', maxAttempts: IG_PROCESSING_ATTEMPTS });
    await expect(
      container(400, { error: { code: 36000, message: 'x', is_transient: true } }),
    ).rejects.toMatchObject({ kind: 'retry', maxAttempts: IG_PROCESSING_ATTEMPTS });
    // a rate limit keeps its own rule: retried within the posting window, not counted as processing
    const rate = await container(400, { error: { code: 4, message: 'x' } }).catch((e) => e);
    expect(rate).toMatchObject({ kind: 'retry' });
    expect(rate.maxAttempts).toBeUndefined();
    // final: an invalid parameter (the media does not meet the spec) and an unknown refusal
    const invalid = await container(400, {
      error: { code: 100, message: 'The video file you selected is in a format that we do not support.' },
    }).catch((e) => e);
    expect(invalid).toMatchObject({ kind: 'final' });
    expect(invalid.maxAttempts).toBeUndefined();
    await expect(
      container(400, { error: { code: 9004, message: 'media type not supported' } }),
    ).rejects.toMatchObject({
      kind: 'final',
    });
    // the token and permissions: auth, never retried as processing
    const auth = await container(400, { error: { code: 190, message: 'expired', is_transient: true } }).catch(
      (e) => e,
    );
    expect(auth).toMatchObject({ kind: 'auth' });
    await expect(container(400, { error: { code: 10, message: 'no permission' } })).rejects.toMatchObject({
      kind: 'auth',
    });
    // a 400 upload that is not ProcessingFailedError keeps the general rule (final)
    router = (c) => {
      if (path(c).endsWith('/media')) return { json: { id: 'c9' } };
      if (c.url.startsWith('https://rupload'))
        return { status: 400, json: { debug_info: { type: 'InvalidVideo' } } };
      return undefined;
    };
    await expect(client.publish(payload('instagram'), io())).rejects.toMatchObject({ kind: 'final' });
  });

  it('Facebook keeps its rules: Graph 100 stays final there', async () => {
    router = () => ({
      status: 400,
      json: { error: { code: 100, message: 'Unsupported post request. Object with ID does not exist' } },
    });
    const err = await client.publish(payload('facebook'), io()).catch((e) => e);
    expect(err).toMatchObject({ kind: 'final' });
    expect(err.maxAttempts).toBeUndefined();
  });

  it('checks an account id', async () => {
    router = () => ({ json: { username: 'guildwise' } });
    expect(await client.instagramAccount('ig-1', 'tok')).toEqual({ username: 'guildwise' });
    router = () => ({ status: 400, json: { error: { code: 190, message: 'bad' } } });
    await expect(client.instagramAccount('ig-1', 'tok')).rejects.toBeInstanceOf(DestinationError);
  });
});

describe('X', () => {
  const creds = JSON.stringify({ apiKey: 'k', apiSecret: 's', accessToken: 't', accessSecret: 'ts' });
  it('initialize, append chunks, finalize, then the tweet with the media id (OAuth 1.0a, no link)', async () => {
    router = (c) => {
      if (path(c) === '/2/media/upload/initialize') return { json: { data: { id: 'mid' } } };
      if (path(c) === '/2/media/upload/mid/append') return { json: {} };
      if (path(c) === '/2/media/upload/mid/finalize') return { json: { data: { id: 'mid' } } };
      if (path(c) === '/2/tweets') return { json: { data: { id: 'tw1' } } };
      return undefined;
    };
    const out = await client.publish(payload('x', { credentials: creds, text: 'Words #ai' }), io());
    expect(out).toEqual({ done: true, externalId: 'tw1', url: 'https://x.com/i/web/status/tw1' });
    const init = calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      media_type: 'video/mp4',
      total_bytes: 200 * 1024,
      media_category: 'tweet_video',
    });
    expect(init?.headers.authorization).toMatch(/^OAuth .*oauth_signature=/);
    const tweet = calls.at(-1);
    expect(JSON.parse(String(tweet?.body))).toEqual({ text: 'Words #ai', media: { media_ids: ['mid'] } });
  });

  it('waits for processing and explains a refused OAuth 1.0a call (the OAuth 2 note)', async () => {
    let n = 0;
    router = (c) => {
      if (path(c) === '/2/media/upload/initialize') return { json: { data: { id: 'mid' } } };
      if (path(c).endsWith('/append')) return { json: {} };
      if (path(c).endsWith('/finalize'))
        return { json: { data: { id: 'mid', processing_info: { state: 'pending', check_after_secs: 1 } } } };
      if (path(c) === '/2/media/upload')
        return { json: { data: { processing_info: { state: ++n < 2 ? 'in_progress' : 'succeeded' } } } };
      if (path(c) === '/2/tweets') return { json: { data: { id: 'tw2' } } };
      return undefined;
    };
    expect((await client.publish(payload('x', { credentials: creds }), io())).done).toBe(true);
    // a refused media call fails the Short only (final), never pauses the channel the articles use
    router = () => ({ status: 403, text: 'forbidden' });
    await expect(client.publish(payload('x', { credentials: creds }), io())).rejects.toMatchObject({
      kind: 'final',
      message: expect.stringMatching(/articles are not affected.*media\.write scope/),
    });
    // a refused tweet call (after a good upload) is a real key problem: reconnect
    router = (c) => {
      if (path(c) === '/2/media/upload/initialize') return { json: { data: { id: 'mid' } } };
      if (path(c).endsWith('/append')) return { json: {} };
      if (path(c).endsWith('/finalize')) return { json: { data: { id: 'mid' } } };
      if (path(c) === '/2/tweets') return { status: 401, text: 'Unauthorized' };
      return undefined;
    };
    await expect(client.publish(payload('x', { credentials: creds }), io())).rejects.toMatchObject({
      kind: 'auth',
    });
    router = () => ({ status: 402, text: 'credits' });
    await expect(client.publish(payload('x', { credentials: creds }), io())).rejects.toMatchObject({
      kind: 'auth',
    });
  });
});

describe('LinkedIn', () => {
  it('initializeUpload as the organization, PUT the part, finalize with the ETag, wait for AVAILABLE, post with media', async () => {
    router = (c) => {
      if (c.url.endsWith('/rest/videos?action=initializeUpload'))
        return {
          json: {
            value: {
              video: 'urn:li:video:V1',
              uploadToken: 'tok',
              uploadInstructions: [
                {
                  uploadUrl: 'https://www.linkedin.com/dms-uploads/V1/x',
                  firstByte: 0,
                  lastByte: 200 * 1024 - 1,
                },
              ],
            },
          },
        };
      if (c.url === 'https://www.linkedin.com/dms-uploads/V1/x') return { headers: { etag: '"abc123"' } };
      if (c.url.endsWith('/rest/videos?action=finalizeUpload')) return {};
      if (c.url.includes('/rest/videos/urn%3Ali%3Avideo%3AV1')) return { json: { status: 'AVAILABLE' } };
      if (c.url.endsWith('/rest/posts')) return { headers: { 'x-restli-id': 'urn:li:share:9' } };
      return undefined;
    };
    const out = await client.publish(payload('linkedin', { accountId: '5515715' }), io());
    expect(out.done && out.externalId).toBe('urn:li:share:9');
    const init = calls[0];
    expect(init?.headers['linkedin-version']).toBe('202610');
    expect(JSON.parse(String(init?.body)).initializeUploadRequest).toMatchObject({
      owner: 'urn:li:organization:5515715',
      fileSizeBytes: 200 * 1024,
    });
    const fin = calls.find((c) => c.url.endsWith('finalizeUpload'));
    expect(JSON.parse(String(fin?.body)).finalizeUploadRequest).toEqual({
      video: 'urn:li:video:V1',
      uploadToken: 'tok',
      uploadedPartIds: ['abc123'],
    });
    const posted = JSON.parse(String(calls.at(-1)?.body));
    expect(posted).toMatchObject({
      author: 'urn:li:organization:5515715',
      content: { media: { id: 'urn:li:video:V1' } },
      lifecycleState: 'PUBLISHED',
    });
  });
});

describe('Bluesky', () => {
  const creds = JSON.stringify({ handle: 'gw.bsky.social', appPassword: 'abcd-efgh' });
  it('limits preflight, service auth for the PDS, uploadVideo, job status, post with an embed.video', async () => {
    const blob = { $type: 'blob', ref: { $link: 'bafy' }, mimeType: 'video/mp4', size: 1 };
    router = (c) => {
      if (path(c).endsWith('createSession'))
        return {
          json: {
            accessJwt: 'jwt',
            did: 'did:plc:me',
            didDoc: { service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.bsky.network' }] },
          },
        };
      if (path(c).endsWith('getServiceAuth'))
        return { json: { token: `svc-${new URL(c.url).searchParams.get('lxm')}` } };
      if (path(c).endsWith('getUploadLimits'))
        return { json: { canUpload: true, remainingDailyVideos: 9, remainingDailyBytes: 1e9 } };
      if (path(c).endsWith('uploadVideo')) return { json: { jobId: 'job1', state: 'JOB_STATE_CREATED' } };
      if (path(c).endsWith('getJobStatus'))
        return { json: { jobStatus: { jobId: 'job1', state: 'JOB_STATE_COMPLETED', blob } } };
      if (path(c).endsWith('createRecord')) return { json: { uri: 'at://did:plc:me/app.bsky.feed.post/3k' } };
      return undefined;
    };
    const out = await client.publish(payload('bluesky', { credentials: creds, text: 'Words #ai' }), io());
    expect(out).toEqual({
      done: true,
      externalId: 'at://did:plc:me/app.bsky.feed.post/3k',
      url: 'https://bsky.app/profile/gw.bsky.social/post/3k',
    });
    const auths = calls
      .filter((c) => path(c).endsWith('getServiceAuth'))
      .map((c) => Object.fromEntries(new URL(c.url).searchParams));
    expect(auths[0]).toMatchObject({ aud: 'did:web:video.bsky.app', lxm: 'app.bsky.video.getUploadLimits' });
    expect(auths[1]).toMatchObject({ aud: 'did:web:pds.bsky.network', lxm: 'com.atproto.repo.uploadBlob' });
    const up = calls.find((c) => path(c).endsWith('uploadVideo'));
    expect(up?.url).toContain('did=did%3Aplc%3Ame');
    expect(up?.headers).toMatchObject({
      authorization: 'Bearer svc-com.atproto.repo.uploadBlob',
      'content-type': 'video/mp4',
    });
    const rec = JSON.parse(String(calls.at(-1)?.body));
    expect(rec.record.embed).toMatchObject({ $type: 'app.bsky.embed.video', video: blob });
  });

  it('the daily quota is a retry later, not a failure; a refused login is auth', async () => {
    router = (c) => {
      if (path(c).endsWith('createSession')) return { json: { accessJwt: 'jwt', did: 'did:plc:me' } };
      if (path(c).endsWith('getServiceAuth')) return { json: { token: 't' } };
      return {
        json: { canUpload: false, remainingDailyVideos: 0, remainingDailyBytes: 0, message: 'daily limit' },
      };
    };
    await expect(client.publish(payload('bluesky', { credentials: creds }), io())).rejects.toMatchObject({
      kind: 'retry',
    });
    router = () => ({ status: 401, text: 'no' });
    await expect(client.publish(payload('bluesky', { credentials: creds }), io())).rejects.toMatchObject({
      kind: 'auth',
    });
  });
});

describe('TikTok', () => {
  const options = {
    privacy: 'SELF_ONLY' as const,
    allowComment: true,
    allowDuet: true,
    allowStitch: false,
    commercial: { on: true, yourBrand: true, brandedContent: false },
    consent: true as const,
  };
  const tt = { options, videoUrl: 'https://aom.test/api/public/video-media/r/1/s/video.mp4' };
  const creator = {
    data: {
      creator_username: 'gw',
      creator_nickname: 'GW',
      privacy_level_options: ['SELF_ONLY'],
      duet_disabled: true,
      max_video_post_duration_sec: 600,
    },
    error: { code: 'ok' },
  };

  it('creator info, init PULL_FROM_URL with the toggles, status until PUBLISH_COMPLETE', async () => {
    router = (c) => {
      if (path(c) === '/v2/post/publish/creator_info/query/') return { json: creator };
      if (path(c) === '/v2/post/publish/video/init/')
        return { json: { data: { publish_id: 'p1' }, error: { code: 'ok' } } };
      if (path(c) === '/v2/post/publish/status/fetch/')
        return {
          json: {
            data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [123] },
            error: { code: 'ok' },
          },
        };
      return undefined;
    };
    const out = await client.publish(payload('tiktok', { tiktok: tt }), io());
    expect(out).toMatchObject({ done: true, externalId: '123' });
    const init = JSON.parse(String(calls.find((c) => path(c).endsWith('/init/'))?.body));
    expect(init.source_info).toEqual({ source: 'PULL_FROM_URL', video_url: tt.videoUrl });
    expect(init.post_info).toMatchObject({
      title: 'Caption #ai',
      privacy_level: 'SELF_ONLY',
      disable_comment: false,
      disable_duet: true, // the creator disabled duets
      disable_stitch: true,
      brand_organic_toggle: true,
      brand_content_toggle: false,
    });
    expect(calls[0]?.headers.authorization).toBe('Bearer the-token');
  });

  it('never sends a privacy level the creator does not offer, or a video longer than allowed', async () => {
    router = () => ({ json: creator });
    await expect(
      client.publish(
        payload('tiktok', { tiktok: { ...tt, options: { ...options, privacy: 'PUBLIC_TO_EVERYONE' } } }),
        io(),
      ),
    ).rejects.toMatchObject({ kind: 'final', code: 'privacy_level_option_mismatch' });
    expect(calls.some((c) => path(c).endsWith('/init/'))).toBe(false);
    await expect(
      client.publish(payload('tiktok', { tiktok: tt, durationSeconds: 700 }), io()),
    ).rejects.toMatchObject({ kind: 'final' });
    await expect(client.publish(payload('tiktok'), io())).rejects.toMatchObject({ kind: 'final' });
  });

  it('still processing keeps the publish id; FAILED fail reasons map to retry, final and auth', async () => {
    router = (c) => {
      if (path(c).endsWith('creator_info/query/')) return { json: creator };
      if (path(c).endsWith('/init/')) return { json: { data: { publish_id: 'p2' }, error: { code: 'ok' } } };
      return { json: { data: { status: 'PROCESSING_DOWNLOAD' }, error: { code: 'ok' } } };
    };
    const st = io();
    expect(await client.publish(payload('tiktok', { tiktok: tt }), st)).toMatchObject({ done: false });
    expect(st.state.ttPublishId).toBe('p2');
    for (const [reason, kind] of [
      ['video_pull_failed', 'retry'],
      ['spam_risk_too_many_posts', 'final'],
      ['auth_removed', 'auth'],
    ] as const) {
      router = () => ({ json: { data: { status: 'FAILED', fail_reason: reason }, error: { code: 'ok' } } });
      await expect(
        client.publish(payload('tiktok', { tiktok: tt }), io({ ttPublishId: 'p2' })),
      ).rejects.toMatchObject({ kind });
    }
  });

  it('classifies the init error codes', async () => {
    const initError = (code: string, status = 403) => {
      router = (c) =>
        path(c).endsWith('creator_info/query/')
          ? { json: creator }
          : { status, json: { error: { code, message: 'm' } } };
    };
    for (const [code, kind, status] of [
      ['unaudited_client_can_only_post_to_private_accounts', 'final', 403],
      ['url_ownership_unverified', 'final', 403],
      ['access_token_invalid', 'auth', 401],
      ['rate_limit_exceeded', 'retry', 429],
    ] as const) {
      initError(code, status);
      await expect(client.publish(payload('tiktok', { tiktok: tt }), io())).rejects.toMatchObject({
        kind,
        code,
      });
    }
  });

  it('exchanges a code and refreshes a token (form-encoded, rotated refresh token returned)', async () => {
    router = () => ({ json: { access_token: 'a', refresh_token: 'r2', expires_in: 86400, open_id: 'o1' } });
    const t1 = await client.tiktokToken(
      { code: 'c', redirectUri: 'https://aom.test/cb' },
      { clientKey: 'k', clientSecret: 's' },
    );
    expect(t1).toMatchObject({ accessToken: 'a', refreshToken: 'r2', openId: 'o1' });
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]?.body)))).toMatchObject({
      grant_type: 'authorization_code',
      code: 'c',
      redirect_uri: 'https://aom.test/cb',
      client_key: 'k',
    });
    await client.tiktokToken({ refreshToken: 'r1' }, { clientKey: 'k', clientSecret: 's' });
    expect(Object.fromEntries(new URLSearchParams(String(calls[1]?.body)))).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'r1',
    });
    router = () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'expired' } });
    await expect(
      client.tiktokToken({ refreshToken: 'dead' }, { clientKey: 'k', clientSecret: 's' }),
    ).rejects.toMatchObject({ kind: 'auth' });
  });
});

describe('an ambiguous last request is never repeated blindly', () => {
  const xCreds = JSON.stringify({ apiKey: 'k', apiSecret: 's', accessToken: 't', accessSecret: 'ts' });
  const blueskyCreds = JSON.stringify({ handle: 'gw.bsky.social', appPassword: 'abcd-efgh' });
  const xRouter = (tweet: () => unknown) => (c: Call) => {
    if (path(c) === '/2/media/upload/initialize') return { json: { data: { id: 'mid' } } };
    if (path(c).endsWith('/append') || path(c).endsWith('/finalize'))
      return { json: { data: { id: 'mid' } } };
    if (path(c) === '/2/tweets') return tweet();
    return undefined;
  };

  it('X: a 5xx or a dropped connection on the tweet is retried later but never reposted; the owner decides', async () => {
    for (const lost of [{ status: 503, text: 'down' }, { throw: true }]) {
      calls = [];
      router = xRouter(() => lost);
      const st = io();
      await expect(client.publish(payload('x', { credentials: xCreds }), st)).rejects.toMatchObject({
        kind: 'retry',
      });
      expect(st.state.finalAttemptAt).toBeTruthy();
      expect(st.saved).toBeGreaterThan(0);
      const before = calls.length;
      router = xRouter(() => ({ json: { data: { id: 'tw-dup' } } }));
      await expect(client.publish(payload('x', { credentials: xCreds }), st)).rejects.toMatchObject({
        kind: 'final',
        code: 'ambiguous_final',
        message: expect.stringMatching(/may already be posted/),
      });
      expect(calls).toHaveLength(before); // nothing was sent
    }
  });

  it('X: a refused tweet (4xx) clears the marker; a duplicate-content 403 is final, not an authentication error', async () => {
    router = xRouter(() => ({
      status: 403,
      text: 'You are not allowed to create a Tweet with duplicate content.',
    }));
    const st = io();
    await expect(client.publish(payload('x', { credentials: xCreds }), st)).rejects.toMatchObject({
      kind: 'final',
    });
    expect(st.state.finalAttemptAt).toBeUndefined();
    router = xRouter(() => ({ status: 429, text: 'slow down' }));
    await expect(client.publish(payload('x', { credentials: xCreds }), io(st.state))).rejects.toMatchObject({
      kind: 'retry',
    });
  });

  it('LinkedIn and Bluesky: the same rule', async () => {
    const li = (post: () => unknown) => (c: Call) => {
      if (c.url.endsWith('/rest/videos/urn%3Ali%3Avideo%3AV1')) return { json: { status: 'AVAILABLE' } };
      if (c.url.endsWith('/rest/posts')) return post();
      return undefined;
    };
    router = li(() => ({ status: 502, text: 'bad gateway' }));
    const st = io({ liVideo: 'urn:li:video:V1' });
    await expect(client.publish(payload('linkedin'), st)).rejects.toMatchObject({ kind: 'retry' });
    router = li(() => ({ headers: { 'x-restli-id': 'urn:li:share:2' } }));
    calls = [];
    await expect(client.publish(payload('linkedin'), st)).rejects.toMatchObject({ code: 'ambiguous_final' });
    expect(calls.some((c) => c.url.endsWith('/rest/posts'))).toBe(false);

    const bsky = (record: () => unknown) => (c: Call) => {
      if (path(c).endsWith('createSession')) return { json: { accessJwt: 'jwt', did: 'did:plc:me' } };
      if (path(c).endsWith('createRecord')) return record();
      return undefined;
    };
    router = bsky(() => ({ throw: true }));
    const bs = io({ bskyBlob: { ref: 'x' } });
    await expect(client.publish(payload('bluesky', { credentials: blueskyCreds }), bs)).rejects.toMatchObject(
      { kind: 'retry' },
    );
    router = bsky(() => ({ json: { uri: 'at://x/app.bsky.feed.post/1' } }));
    calls = [];
    await expect(client.publish(payload('bluesky', { credentials: blueskyCreds }), bs)).rejects.toMatchObject(
      { code: 'ambiguous_final' },
    );
    expect(calls.some((c) => path(c).endsWith('createRecord'))).toBe(false);
  });

  it('Facebook: after a lost finish the reel is looked up; published is done, not published is sent again', async () => {
    const fb = (published: boolean, finish: () => unknown) => (c: Call) => {
      if (c.url.includes('/v1?fields=published')) return { json: { published } };
      if (c.url.includes('/v1?fields=status')) return { json: { status: { video_status: 'ready' } } };
      if (c.url.endsWith('/video_reels')) return finish();
      return undefined;
    };
    const st = io({ fbVideoId: 'v1', fbUploaded: true });
    router = fb(false, () => ({ status: 500, text: 'oops' }));
    await expect(client.publish(payload('facebook'), st)).rejects.toMatchObject({ kind: 'retry' });
    router = fb(true, () => ({ json: { success: true } }));
    calls = [];
    expect(await client.publish(payload('facebook'), st)).toMatchObject({ done: true, externalId: 'v1' });
    expect(calls.some((c) => c.url.endsWith('/video_reels'))).toBe(false);

    const again = io({ fbVideoId: 'v1', fbUploaded: true, finalAttemptAt: '2026-10-29T10:00:00.000Z' });
    router = fb(false, () => ({ json: { success: true } }));
    calls = [];
    expect(await client.publish(payload('facebook'), again)).toMatchObject({ done: true });
    expect(calls.some((c) => c.url.endsWith('/video_reels'))).toBe(true);
    // a lookup that fails is "may already be posted"
    router = () => ({ status: 500, text: 'x' });
    await expect(
      client.publish(payload('facebook'), io({ fbVideoId: 'v1', fbUploaded: true, finalAttemptAt: 'x' })),
    ).rejects.toMatchObject({ code: 'ambiguous_final' });
  });

  it('Instagram: a container that reads PUBLISHED is never published again; FINISHED after a lost answer is', async () => {
    const ig = (code: string) => (c: Call) => {
      if (c.url.includes('/c1?fields=status_code')) return { json: { status_code: code } };
      if (path(c).endsWith('/ig-1/media_publish')) return { json: { id: 'm-new' } };
      if (c.url.includes('/ig-1/media?fields=id')) return { json: { data: [{ id: 'm-existing' }] } };
      if (c.url.includes('?fields=permalink'))
        return { json: { permalink: 'https://www.instagram.com/reel/z/' } };
      return undefined;
    };
    const base = { igContainer: 'c1', igUploaded: true, finalAttemptAt: '2026-10-29T10:00:00.000Z' };
    router = ig('PUBLISHED');
    expect(await client.publish(payload('instagram', { accountId: 'ig-1' }), io({ ...base }))).toMatchObject({
      done: true,
      externalId: 'm-existing',
    });
    expect(calls.some((c) => c.url.endsWith('/media_publish'))).toBe(false);
    calls = [];
    router = ig('FINISHED');
    expect(await client.publish(payload('instagram', { accountId: 'ig-1' }), io({ ...base }))).toMatchObject({
      externalId: 'm-new',
    });
    expect(calls.some((c) => c.url.endsWith('/media_publish'))).toBe(true);
    // PUBLISHED and no way to find the media: do not guess
    router = (c) =>
      c.url.includes('status_code') ? { json: { status_code: 'PUBLISHED' } } : { status: 500, text: 'x' };
    await expect(
      client.publish(payload('instagram', { accountId: 'ig-1' }), io({ ...base })),
    ).rejects.toMatchObject({
      code: 'ambiguous_final',
    });
  });
});

describe('addresses the networks hand back', () => {
  it('LinkedIn: only https on LinkedIn hosts, and a byte range inside the file', async () => {
    const init =
      (uploadUrl: string, firstByte = 0, lastByte = 200 * 1024 - 1) =>
      (c: Call) =>
        c.url.endsWith('initializeUpload')
          ? {
              json: {
                value: {
                  video: 'urn:li:video:V1',
                  uploadToken: 't',
                  uploadInstructions: [{ uploadUrl, firstByte, lastByte }],
                },
              },
            }
          : undefined;
    for (const bad of [
      'https://evil.example.com/x',
      'http://www.linkedin.com/x',
      'not a url',
      'https://licdn.com.evil.io/x',
    ]) {
      router = init(bad);
      await expect(client.publish(payload('linkedin'), io())).rejects.toMatchObject({ kind: 'final' });
      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    }
    router = init('https://www.linkedin.com/dms-uploads/x', 0, 10 * 1024 * 1024);
    await expect(client.publish(payload('linkedin'), io())).rejects.toMatchObject({
      kind: 'final',
      message: expect.stringMatching(/range/),
    });
  });

  it('Bluesky: the PDS from the DID document must be a Bluesky host; a malformed one is a clear error, not a crash', async () => {
    const creds = JSON.stringify({ handle: 'gw.bsky.social', appPassword: 'abcd-efgh' });
    for (const pds of ['https://pds.evil.example.com', 'http://bsky.social', 'garbage']) {
      router = (c) =>
        path(c).endsWith('createSession')
          ? {
              json: {
                accessJwt: 'j',
                did: 'did:plc:me',
                didDoc: { service: [{ id: '#atproto_pds', serviceEndpoint: pds }] },
              },
            }
          : undefined;
      calls = [];
      await expect(client.publish(payload('bluesky', { credentials: creds }), io())).rejects.toMatchObject({
        kind: 'final',
      });
      expect(calls).toHaveLength(1); // only the login
    }
  });
});

describe('small checks', () => {
  it('TikTok refuses a video whose length is unknown', async () => {
    router = () => ({
      json: {
        data: { privacy_level_options: ['SELF_ONLY'], max_video_post_duration_sec: 600 },
        error: { code: 'ok' },
      },
    });
    const opts = {
      privacy: 'SELF_ONLY' as const,
      allowComment: false,
      allowDuet: false,
      allowStitch: false,
      commercial: { on: false, yourBrand: false, brandedContent: false },
      consent: true as const,
    };
    await expect(
      client.publish(
        payload('tiktok', { durationSeconds: 0, tiktok: { options: opts, videoUrl: 'https://aom.test/x' } }),
        io(),
      ),
    ).rejects.toMatchObject({ kind: 'final', message: expect.stringMatching(/unknown/) });
  });

  it('revokes a TikTok token with the app credentials', async () => {
    router = () => ({ json: {} });
    await client.tiktokRevoke('tok', { clientKey: 'k', clientSecret: 's' });
    expect(calls[0]?.url).toBe('https://open.tiktokapis.com/v2/oauth/revoke/');
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]?.body)))).toEqual({
      client_key: 'k',
      client_secret: 's',
      token: 'tok',
    });
  });
});

describe('Meta chunked upload and diagnosis', () => {
  const MB = 1024 * 1024;
  let big: string;
  beforeAll(() => {
    big = join(dir, 'big.mp4');
    writeFileSync(big, Buffer.alloc(15 * MB, 3));
  });
  let five: string;
  beforeAll(() => {
    five = join(dir, 'five.mp4');
    writeFileSync(five, Buffer.alloc(5 * MB, 4));
  });
  const ruploads = () => calls.filter((c) => c.url.startsWith('https://rupload.facebook.com/'));
  const igUploads = () =>
    calls.filter((c) => c.url.startsWith('https://rupload.facebook.com/ig-api-upload/'));
  let containers = 0;
  const igRouter = () => (c: Call) => {
    if (path(c).endsWith('/ig-1/media')) return { json: { id: `c${++containers}` } };
    if (c.url.startsWith('https://rupload'))
      return { json: { success: true, message: 'Upload successful.' } };
    if (/\/c\d+\?fields=status_code,status/.test(c.url)) return { json: { status_code: 'FINISHED' } };
    if (path(c).endsWith('/ig-1/media_publish')) return { json: { id: 'm1' } };
    if (c.url.includes('/m1?fields=permalink')) return { json: { permalink: 'https://i/r' } };
    return undefined;
  };
  const igPayload = (filePath = big, bytes = 15 * MB) =>
    payload('instagram', { accountId: 'ig-1', filePath, bytes });
  /** Fails on a second upload request into one container, on any body, and on any non-zero offset. */
  const expectOneHostedUploadPerContainer = () => {
    const ups = ruploads();
    expect(ups.length).toBeGreaterThan(0);
    const perContainer = new Map<string, number>();
    for (const u of ups) {
      expect(u.url).toMatch(/^https:\/\/rupload\.facebook\.com\/ig-api-upload\/v26\.0\/c\d+$/);
      perContainer.set(u.url, (perContainer.get(u.url) ?? 0) + 1);
      expect(u.method).toBe('POST');
      expect(u.headers.file_url).toBe(IG_VIDEO_URL);
      expect(u.headers.authorization).toBe('OAuth the-token');
      expect(u.body ?? null).toBeNull();
      expect(u.headers.offset ?? '0').toBe('0');
      expect(u.headers.file_size).toBeUndefined();
    }
    for (const n of perContainer.values()) expect(n).toBe(1);
  };

  for (const [label, size] of [
    ['5 MB', 5],
    ['15 MB', 15],
  ] as const) {
    it(`Instagram: a ${label} Reel is one hosted-file request (file_url, no body, no offset), never chunks`, async () => {
      router = igRouter();
      const state = io();
      const out = await client.publish(igPayload(size === 5 ? five : big, size * MB), state);
      expect(out).toMatchObject({ done: true, externalId: 'm1' });
      expect(ruploads()).toHaveLength(1);
      expectOneHostedUploadPerContainer();
      expect(calls.some((c) => c.url.includes('/video-upload/'))).toBe(false);
      expect(state.state.igUploaded).toBe(true);
      expect(state.state.igOffset).toBeUndefined();
    });
  }

  it('Instagram: no signed address means nothing is sent to Meta', async () => {
    router = igRouter();
    const err = await client
      .publish(payload('instagram', { accountId: 'ig-1', instagramVideoUrl: undefined }), io())
      .catch((e) => e);
    expect(err).toMatchObject({ kind: 'final' });
    expect(ruploads()).toHaveLength(0);
  });

  it('Instagram: a share left mid-upload by the chunked upload starts a new container with one hosted-file request', async () => {
    router = igRouter();
    const state = io({ igContainer: 'old', igOffset: 4 * MB });
    const out = await client.publish(igPayload(), state);
    expect(out).toMatchObject({ done: true });
    expect(calls.some((c) => c.url.includes('/old'))).toBe(false);
    expect(ruploads()).toHaveLength(1);
    expectOneHostedUploadPerContainer();
    expect(state.state.igOffset).toBeUndefined();
  });

  it('Instagram: a lost answer on the upload drops the container; the next attempt makes a new one', async () => {
    let lost = true;
    const base = igRouter();
    router = (c) => {
      if (c.url.startsWith('https://rupload') && lost) {
        lost = false;
        return { throw: true };
      }
      return base(c);
    };
    const state = io();
    const err = await client.publish(igPayload(), state).catch((e) => e);
    expect(err).toMatchObject({ kind: 'retry' });
    expect(err.message).not.toContain(IG_VIDEO_URL);
    expect(state.state.igContainer).toBeUndefined();
    expect(await client.publish(igPayload(), state)).toMatchObject({ done: true });
    expect(ruploads()).toHaveLength(2);
    expectOneHostedUploadPerContainer();
  });

  it('the one-request check fails on a second upload request or a non-zero offset', () => {
    const fake = (headers: Record<string, string>): Call => ({
      url: 'https://rupload.facebook.com/ig-api-upload/v26.0/c1',
      method: 'POST',
      headers: { authorization: 'OAuth the-token', file_url: IG_VIDEO_URL, ...headers },
      body: undefined,
    });
    calls = [fake({}), fake({})];
    expect(() => expectOneHostedUploadPerContainer()).toThrow();
    calls = [fake({ offset: String(4 * MB) })];
    expect(() => expectOneHostedUploadPerContainer()).toThrow();
    calls = [fake({})];
    expect(() => expectOneHostedUploadPerContainer()).not.toThrow();
  });

  it('Instagram: a ProcessingFailedError saying Meta could not fetch the file is retried, not a file refusal', async () => {
    router = (c) => {
      if (path(c).endsWith('/ig-1/media')) return { json: { id: 'c1' } };
      if (c.url.startsWith('https://rupload'))
        return {
          status: 400,
          json: {
            debug_info: {
              retriable: true,
              type: 'ProcessingFailedError',
              message: `Media could not be fetched from ${IG_VIDEO_URL}`,
            },
          },
        };
      return undefined;
    };
    const state = io();
    const err = await client.publish(igPayload(), state).catch((e) => e);
    expect(err).toMatchObject({
      kind: 'retry',
      code: 'ig_fetch_failed',
      maxAttempts: IG_PROCESSING_ATTEMPTS,
    });
    expect(err.message).not.toContain(IG_VIDEO_URL);
    expect(JSON.stringify(err.diagnosis)).not.toContain(IG_VIDEO_URL);
    expect(JSON.stringify(err.diagnosis)).not.toContain('sig-abc');
    expect(state.state.igContainer).toBeUndefined();
    expect(ruploads()).toHaveLength(1);
  });

  it('Facebook: a 15 MB reel is chunked with the offsets (one-r spelling of the reported bytes)', async () => {
    const ups = () => calls.filter((c) => c.url.startsWith('https://rupload.facebook.com/video-upload/'));
    router = (c) => {
      if (c.url.includes('/video_reels') && String(c.body).includes('upload_phase=start'))
        return { json: { video_id: 'v1' } };
      if (c.url.startsWith('https://rupload')) return { json: { success: true } };
      if (c.url.includes('/v1?fields=status')) {
        const sent = ups().reduce(
          (n, u) => Math.max(n, Number(u.headers.offset) + (u.body as Buffer).length),
          0,
        );
        return { json: { status: { video_status: 'ready', uploading_phase: { bytes_transfered: sent } } } };
      }
      if (c.url.includes('/video_reels')) return { json: { success: true } };
      return undefined;
    };
    const out = await client.publish(payload('facebook', { filePath: big, bytes: 15 * MB }), io());
    expect(out).toMatchObject({ done: true });
    expect(ups().map((u) => u.headers.offset)).toEqual([
      '0',
      String(4 * MB),
      String(8 * MB),
      String(12 * MB),
    ]);
    for (const u of ups()) expect(u.headers.file_size).toBe(String(15 * MB));
  });

  it('a smaller chunk size can be given to the client (Facebook); Instagram stays one hosted-file request', async () => {
    const small = createVideoDestinationClient({ metaChunkBytes: 100 * 1024 });
    router = (c) => {
      if (c.url.includes('/video_reels') && String(c.body).includes('upload_phase=start'))
        return { json: { video_id: 'v1' } };
      if (c.url.startsWith('https://rupload')) return { json: { success: true } };
      if (c.url.includes('/v1?fields=status')) return { json: { status: { video_status: 'ready' } } };
      if (c.url.includes('/video_reels')) return { json: { success: true } };
      return undefined;
    };
    await small.publish(payload('facebook'), io());
    expect(calls.filter((c) => c.url.includes('/video-upload/'))).toHaveLength(2);
    calls = [];
    router = igRouter();
    await small.publish(payload('instagram', { accountId: 'ig-1' }), io());
    expect(igUploads()).toHaveLength(1);
    expectOneHostedUploadPerContainer();
  });

  it("Instagram: a ProcessingFailedError stores Meta's answer and the container status, never the token", async () => {
    router = (c) => {
      if (path(c).endsWith('/ig-1/media')) return { json: { id: 'c1' } };
      if (c.url.startsWith('https://rupload.facebook.com/ig-api-upload/'))
        return {
          status: 400,
          headers: { 'x-fb-trace-id': 'trace-9' },
          json: {
            debug_info: {
              retriable: false,
              type: 'ProcessingFailedError',
              message: JSON.stringify({
                success: false,
                error: { message: 'bad https://graph.facebook.com/c1?access_token=the-token' },
              }),
            },
            echo: 'OAuth the-token',
          },
        };
      if (c.url.includes('/c1?fields=status_code,status'))
        return { json: { status_code: 'ERROR', status: 'Error: 2207026' } };
      return undefined;
    };
    const state = io();
    const err = await client.publish(igPayload(), state).catch((e) => e);
    expect(err).toMatchObject({ kind: 'file', code: 'ig_processing_failed' });
    expect(err.diagnosis).toMatchObject({
      stage: 'upload',
      httpStatus: 400,
      errorType: 'ProcessingFailedError',
      fbtraceId: 'trace-9',
      container: { id: 'c1', statusCode: 'ERROR', status: 'Error: 2207026' },
    });
    expect(err.diagnosis.body).toContain('ProcessingFailedError');
    expect(JSON.stringify(err.diagnosis)).not.toContain('the-token');
    expect(err.message).not.toContain('the-token');
    expect(state.state.igContainer).toBeUndefined();
  });

  it('Instagram: a processing ERROR and a publish error also carry a diagnosis', async () => {
    router = () => ({ json: { status_code: 'ERROR', status: 'bad codec' } });
    const e1 = await client
      .publish(payload('instagram'), io({ igContainer: 'c1', igUploaded: true }))
      .catch((e) => e);
    expect(e1.diagnosis).toMatchObject({
      stage: 'processing',
      container: { statusCode: 'ERROR', status: 'bad codec' },
    });
    router = (c) => {
      if (c.url.includes('/c1?fields=status_code'))
        return { json: { status_code: 'FINISHED', status: 'ok' } };
      if (path(c).endsWith('/ig-1/media_publish'))
        return { status: 400, json: { error: { code: 100, message: 'nope', fbtrace_id: 'ft' } } };
      return undefined;
    };
    const e2 = await client
      .publish(payload('instagram', { accountId: 'ig-1' }), io({ igContainer: 'c1', igUploaded: true }))
      .catch((e) => e);
    expect(e2.diagnosis).toMatchObject({ stage: 'publish', errorCode: 100, fbtraceId: 'ft' });
  });
});
