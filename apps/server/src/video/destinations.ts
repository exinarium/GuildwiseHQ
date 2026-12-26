import { readFile } from 'node:fs/promises';
import type { BlueskyFacet, TikTokOptions, VideoDestination } from '@aom/shared';
import { oauth1Header } from '../blog/oauth1.ts';
import { GRAPH_VERSION, LINKEDIN_VERSION } from '../blog/social-client.ts';

/**
 * The only code that posts a rendered video to Facebook (Page Reels), Instagram (Reels), X, LinkedIn, Bluesky and TikTok.
 * The worker (`sweep.ts`) goes through `VideoDestinationClient`, so no test ever reaches a real network. Versions are
 * pinned on purpose (Graph and LinkedIn: `blog/social-client.ts`); review them every 6 to 12 months.
 *
 * One `publish` call walks the steps of a destination and keeps its progress in `io.state` (saved after every step that
 * must not be repeated: an upload session, a container, a media id, a publish id), so a retry resumes instead of
 * uploading or posting twice. A destination that needs time to process (TikTok, Instagram) answers `{done:false}` and the
 * worker calls again later.
 */

/**
 * `file`: the network refused this very file while processing it (Instagram `ProcessingFailedError`); sending the same bytes
 * again cannot help, only a new file does. Only Instagram produces it.
 */
export type DestinationErrorKind = 'auth' | 'retry' | 'final' | 'file';
export class DestinationError extends Error {
  constructor(
    readonly kind: DestinationErrorKind,
    message: string,
    readonly code?: string,
    /** A `retry` that is given up after this many attempts in all (else only the posting window bounds it). */
    readonly maxAttempts?: number,
  ) {
    super(message);
    this.name = 'DestinationError';
  }
  /** What Meta answered (Instagram), stored on the share; never holds a token. */
  diagnosis?: MetaDiagnosis;
}

export interface MetaDiagnosis {
  at: string;
  stage: 'container' | 'upload' | 'processing' | 'publish';
  httpStatus: number | null;
  errorType: string | null;
  errorCode: number | null;
  message: string | null;
  debugInfo: Record<string, unknown> | null;
  fbtraceId: string | null;
  body: string | null;
  container: { id: string; statusCode: string | null; status: string | null } | null;
}

export type ShortDestination = Exclude<VideoDestination, 'youtube'>;
export const SHORT_DESTINATIONS: readonly ShortDestination[] = [
  'facebook',
  'instagram',
  'x',
  'linkedin',
  'bluesky',
  'tiktok',
];

export interface DestinationPayload {
  network: ShortDestination;
  /** Page id, IG user id, organization id, handle, open_id. */
  accountId: string;
  /**
   * Facebook and Instagram: the Page access token. LinkedIn and TikTok: the access token. X: JSON
   * `{apiKey, apiSecret, accessToken, accessSecret}`. Bluesky: JSON `{handle, appPassword}`.
   */
  credentials: string;
  filePath: string;
  bytes: number;
  durationSeconds: number;
  /** The caption as posted (hashtags and limits applied, no link). */
  text: string;
  /** Bluesky tag facets of `text`. */
  facets: BlueskyFacet[];
  /** The video title (LinkedIn media title). */
  title: string;
  /** TikTok: what the owner chose, and the signed temporary URL TikTok pulls the file from. */
  tiktok?: { options: TikTokOptions; videoUrl: string };
  /**
   * Instagram: the public JPEG URL of the Reel's cover image (the article's composed square). Only set for an article
   * Short whose article has one; without it the container request is exactly the plain Reels request.
   */
  instagramCoverUrl?: string;
  /**
   * Instagram: the signed address (valid about 15 minutes) Meta fetches the Reel from (`video_url`). Only set while the
   * file still has to be handed to Meta; no file bytes are ever sent to Instagram.
   */
  instagramVideoUrl?: string;
  /** Instagram: when the signed address stops working (epoch ms). */
  instagramVideoUrlExpiresAt?: number;
}

export interface DestinationIO {
  /** Progress that survives a crash or a retry; `save()` persists it. */
  state: Record<string, unknown>;
  save(): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** The server clock (epoch ms). */
  now(): number;
}

export type DestinationOutcome =
  | { done: true; externalId: string; url: string | null }
  | { done: false; retryInMs: number; note: string };

export interface TikTokCreatorInfo {
  nickname: string;
  username: string;
  avatarUrl: string | null;
  privacyLevelOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoPostDurationSec: number | null;
}
export interface TikTokTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  openId: string;
}
export interface TikTokAppCreds {
  clientKey: string;
  clientSecret: string;
}

export interface VideoDestinationClient {
  publish(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome>;
  tiktokCreatorInfo(accessToken: string): Promise<TikTokCreatorInfo>;
  /** The authorization code (connect) or the refresh token (renewal) for a pair of tokens; TikTok may rotate the refresh token. */
  tiktokToken(
    grant: { code: string; redirectUri: string } | { refreshToken: string },
    app: TikTokAppCreds,
  ): Promise<TikTokTokens>;
  /** Revokes a TikTok access token (on disconnect); best effort. */
  tiktokRevoke(accessToken: string, app: TikTokAppCreds): Promise<void>;
  /** Checks an Instagram professional account id with its Page token; returns the username. */
  instagramAccount(accountId: string, accessToken: string): Promise<{ username: string }>;
}

// ---- http

interface Res {
  status: number;
  body: string;
  headers: Headers;
}
const MIN = 60_000;
async function http(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Res> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.text(), headers: res.headers };
  } catch (err) {
    throw new DestinationError('retry', `network error: ${(err as Error).message}`);
  }
}
const UPLOAD_TIMEOUT = 10 * MIN;
const json = <T>(r: Res): T => {
  try {
    return JSON.parse(r.body) as T;
  } catch {
    throw new DestinationError('retry', `HTTP ${r.status}: not JSON: ${r.body.slice(0, 120)}`);
  }
};

/** 401/403: the token (auth). 429 and 5xx: try later. Anything else is the video's or the request's fault (final). */
function classify(r: Res, what: string): DestinationError {
  const msg = `${what}: HTTP ${r.status}: ${r.body.slice(0, 300)}`;
  if (r.status === 401 || r.status === 403) return new DestinationError('auth', msg);
  if (r.status === 429 || r.status >= 500) return new DestinationError('retry', msg);
  return new DestinationError('final', msg);
}

/** Graph API errors come as 400 with `error.code`: 190 and the permission codes are the token, 4/17/32/613 a rate limit. */
function graphError(r: Res, what: string): DestinationError {
  try {
    const e = (JSON.parse(r.body) as { error?: { code?: number; message?: string } }).error;
    if (e?.code !== undefined) {
      const msg = `${what}: Graph error ${e.code}: ${(e.message ?? '').slice(0, 300)}`;
      if (e.code === 190 || e.code === 102 || e.code === 10 || (e.code >= 200 && e.code < 300))
        return new DestinationError('auth', msg, String(e.code));
      if ([1, 2, 4, 17, 32, 341, 613].includes(e.code))
        return new DestinationError('retry', msg, String(e.code));
      if (r.status >= 500) return new DestinationError('retry', msg, String(e.code));
      return new DestinationError('final', msg, String(e.code));
    }
  } catch {
    // not JSON: classified by status
  }
  return classify(r, what);
}

/** An upstream-provided URL is only followed when it is https and on a host the network is known to use. */
function trustedUrl(raw: string, allowed: (host: string) => boolean, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DestinationError('final', `${what}: the address ${raw.slice(0, 80)} is not a URL`);
  }
  if (u.protocol !== 'https:' || !allowed(u.hostname.toLowerCase()))
    throw new DestinationError('final', `${what}: refusing to use the address on ${u.hostname}`);
  return u.toString();
}
const hostIs = (suffixes: string[]) => (h: string) => suffixes.some((s) => h === s || h.endsWith(`.${s}`));

/**
 * The last request of a destination (the one that makes the post public) is not repeated blindly. The marker is saved
 * before it is sent and stays when the answer is lost (a network error or a 5xx): the next attempt must first find out
 * whether the post exists (`ambiguousFinal`). A refusal (4xx) clears it: nothing was posted.
 */
async function finalCall(io: DestinationIO, send: () => Promise<Res>): Promise<Res> {
  io.state.finalAttemptAt = new Date(io.now()).toISOString();
  await io.save();
  const r = await send();
  if (r.status < 500) delete io.state.finalAttemptAt;
  return r;
}
const mayBePosted = (what: string): DestinationError =>
  new DestinationError(
    'final',
    `${what} did not answer to the last request, so the video may already be posted: check the account, then retry`,
    'ambiguous_final',
  );

const chunks = (buf: Buffer, size: number): Buffer[] => {
  const out: Buffer[] = [];
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, i + size));
  return out.length ? out : [Buffer.alloc(0)];
};
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const RUPLOAD = 'https://rupload.facebook.com';

// ---- Meta: chunked resumable upload and diagnosis

/**
 * Chunk size of Facebook's resumable video-upload. Instagram does not take chunks (it treats the first one as the whole
 * file), so Instagram has Meta fetch the file from a signed address instead (`video_url`).
 */
export const META_CHUNK = 4 * 1024 * 1024;
/** Resumes from Meta's reported offset allowed per chunk before the upload is given up. */
export const META_RESUMES_PER_CHUNK = 3;
const DIAGNOSIS_BODY_MAX = 8000;

/**
 * Removes the token (and any other secret passed, such as the signed video address), `access_token=...` and
 * `OAuth`/`Bearer` values from any text Meta sent back.
 */
function redact(t: string, ...secrets: Array<string | undefined>): string {
  let out = t;
  for (const s of secrets) if (s) out = out.split(s).join('[redacted]');
  return out
    .replace(/https?:\/\/[^\s"']*\/api\/public\/video-media\/[^\s"']*/g, '[redacted]')
    .replace(/(access_token=)[^&"'\s]+/gi, '$1[redacted]')
    .replace(/\b(OAuth|Bearer)\s+[A-Za-z0-9._\-|]+/g, '$1 [redacted]');
}
function redactDeep(v: unknown, secrets: Array<string | undefined>): unknown {
  if (typeof v === 'string') return redact(v, ...secrets);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, secrets));
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, secrets)]));
  return v;
}
function parseObj(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

interface ContainerStatus {
  statusCode?: string;
  status?: string;
  bytes?: number;
}

/** Instagram: the container's status and how many bytes Meta has of the upload; null when the query fails. */
async function igContainerStatus(container: string, token: string): Promise<ContainerStatus | null> {
  const r = await http(
    `${GRAPH}/${container}?fields=status_code,status,video_status&access_token=${encodeURIComponent(token)}`,
  ).catch(() => null);
  if (!r || r.status >= 300) return null;
  const j = parseObj(r.body);
  if (!j) return null;
  const up = (j.video_status as { uploading_phase?: Record<string, unknown> } | undefined)?.uploading_phase;
  return {
    statusCode: str(j.status_code),
    status: str(j.status),
    bytes: num(up?.bytes_transferred) ?? undefined,
  };
}

/** Facebook: bytes Meta has of the reel (Meta spells the field with one r; both are read). */
async function fbBytesReported(id: string, token: string): Promise<number | null> {
  const r = await http(`${GRAPH}/${id}?fields=status&access_token=${encodeURIComponent(token)}`).catch(
    () => null,
  );
  if (!r || r.status >= 300) return null;
  const up = (parseObj(r.body)?.status as { uploading_phase?: Record<string, unknown> } | undefined)
    ?.uploading_phase;
  return num(up?.bytes_transfered) ?? num(up?.bytes_transferred);
}

function metaDiagnosis(
  stage: MetaDiagnosis['stage'],
  r: Res | null,
  secret: string | Array<string | undefined>,
  containerId: string | null,
  st: ContainerStatus | null,
  at: string,
): MetaDiagnosis {
  const secrets = Array.isArray(secret) ? secret : [secret];
  const body = r ? parseObj(r.body) : null;
  const dbg =
    body?.debug_info && typeof body.debug_info === 'object'
      ? (body.debug_info as Record<string, unknown>)
      : null;
  const err = body?.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : null;
  let message = str(err?.message) ?? null;
  const dm = str(dbg?.message);
  if (dm) {
    const inner = parseObj(dm)?.error as { message?: unknown } | undefined;
    const innerMsg = str(inner?.message);
    if (!message) message = innerMsg ?? dm;
    else if (innerMsg) message = innerMsg;
  }
  const red = (t: string | null | undefined) => (t ? redact(t, ...secrets) : null);
  return {
    at,
    stage,
    httpStatus: r?.status ?? null,
    errorType: red(str(dbg?.type) ?? str(err?.type)),
    errorCode: num(err?.code),
    message: red(message),
    debugInfo: dbg ? (redactDeep(dbg, secrets) as Record<string, unknown>) : null,
    fbtraceId: red(str(err?.fbtrace_id) ?? r?.headers.get('x-fb-trace-id') ?? null),
    body: r ? redact(r.body, ...secrets).slice(0, DIAGNOSIS_BODY_MAX) : null,
    container: containerId
      ? { id: containerId, statusCode: red(st?.statusCode), status: red(st?.status) }
      : null,
  };
}

interface RuploadOpts {
  url: string;
  token: string;
  buf: Buffer;
  chunk: number;
  /** Saved progress (0 for a fresh session). */
  startAt: number;
  /** Meta's view of the bytes received; null when it cannot tell. */
  reported(): Promise<number | null>;
  onProgress(offset: number): Promise<void>;
  /** Network-specific mapping of a refused request; must throw. */
  fail(r: Res): Promise<never>;
  what: string;
}

const bodyOffset = (r: Res): number | null => {
  const j = parseObj(r.body);
  if (!j) return null;
  return num(j.offset) ?? num(j.file_offset) ?? num(j.bytes_transferred) ?? num(j.bytes_transfered);
};
const debugType = (r: Res): string | null => {
  const d = parseObj(r.body)?.debug_info as { type?: unknown } | undefined;
  return str(d?.type) ?? null;
};

/** Meta's resumable upload: POST each chunk with its offset and the total size, and follow the offset Meta reports. */
async function ruploadChunked(o: RuploadOpts): Promise<void> {
  const size = o.buf.length;
  let offset = o.startAt;
  if (offset > 0) {
    const got = await o.reported();
    offset = Math.min(Math.max(got ?? offset, 0), size);
  }
  const resumes = new Map<number, number>();
  while (offset < size || size === 0) {
    const part = o.buf.subarray(offset, Math.min(offset + o.chunk, size));
    const expected = offset + part.length;
    const r = await http(
      o.url,
      {
        method: 'POST',
        headers: {
          authorization: `OAuth ${o.token}`,
          offset: String(offset),
          file_size: String(size),
          'content-type': 'application/octet-stream',
        },
        body: part as unknown as RequestInit['body'],
      },
      UPLOAD_TIMEOUT,
    );
    const offsetError = r.status >= 300 && /offset/i.test(debugType(r) ?? '');
    if (r.status >= 300 && !offsetError) return o.fail(r);
    if (r.status < 300 && parseObj(r.body)?.success === false) return o.fail(r);
    let got = offsetError ? null : bodyOffset(r);
    if (got === null && (offsetError || !(o.startAt === 0 && offset === 0 && expected === size)))
      got = await o.reported();
    if (got === null) {
      if (offsetError) return o.fail(r);
      got = expected; // not reported: trust success:true
    }
    if (!Number.isInteger(got) || got < 0 || got > size)
      throw new DestinationError(
        'final',
        `${o.what}: Meta reported an invalid offset (${got}) for ${size} bytes`,
        'upload_offset',
      );
    if (got !== expected) {
      const n = (resumes.get(expected) ?? 0) + 1;
      resumes.set(expected, n);
      if (n > META_RESUMES_PER_CHUNK)
        throw new DestinationError(
          'final',
          `${o.what}: Meta kept reporting offset ${got} instead of ${expected} after ${META_RESUMES_PER_CHUNK} resumes`,
          'upload_offset',
        );
    }
    offset = got;
    await o.onProgress(offset);
    if (size === 0) break;
  }
}

// ---- Facebook Page Reels

async function postToFacebook(
  p: DestinationPayload,
  io: DestinationIO,
  chunk: number,
): Promise<DestinationOutcome> {
  const s = io.state;
  const token = p.credentials;
  if (!str(s.fbVideoId)) {
    const r = await http(`${GRAPH}/${encodeURIComponent(p.accountId)}/video_reels`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ upload_phase: 'start', access_token: token }),
    });
    if (r.status >= 300) throw graphError(r, 'Facebook reel start');
    const id = str(json<{ video_id?: string }>(r).video_id);
    if (!id) throw new DestinationError('final', 'Facebook gave no video id for the reel');
    s.fbVideoId = id;
    await io.save();
  }
  const id = s.fbVideoId as string;
  if (!s.fbUploaded) {
    const buf = await readFile(p.filePath);
    await ruploadChunked({
      url: `${RUPLOAD}/video-upload/${GRAPH_VERSION}/${id}`,
      token,
      buf,
      chunk,
      startAt: typeof s.fbOffset === 'number' ? s.fbOffset : 0,
      reported: () => fbBytesReported(id, token),
      onProgress: async (offset) => {
        s.fbOffset = offset;
        await io.save();
      },
      fail: async (r) => {
        throw graphError(r, 'Facebook reel upload');
      },
      what: 'Facebook reel upload',
    });
    delete s.fbOffset;
    s.fbUploaded = true;
    await io.save();
  }
  // the file is processed after the upload: wait (briefly) until Facebook says it is ready, then publish
  for (let i = 0; i < 6; i++) {
    const r = await http(`${GRAPH}/${id}?fields=status&access_token=${encodeURIComponent(token)}`).catch(
      () => null,
    );
    if (!r || r.status >= 300) break;
    const st = json<{ status?: { video_status?: string; uploading_phase?: { status?: string } } }>(r).status;
    if (st?.video_status === 'ready' || st?.uploading_phase?.status === 'complete') break;
    if (st?.video_status === 'error')
      throw new DestinationError('final', 'Facebook could not process the video');
    await io.sleep(5_000);
  }
  if (s.finalAttemptAt) {
    // the last request did not finish: is the reel published?
    const chk = await http(`${GRAPH}/${id}?fields=published&access_token=${encodeURIComponent(token)}`).catch(
      () => null,
    );
    if (!chk || chk.status >= 300) throw mayBePosted('Facebook');
    if (json<{ published?: boolean }>(chk).published === true)
      return { done: true, externalId: id, url: `https://www.facebook.com/reel/${id}` };
    delete s.finalAttemptAt;
  }
  const r = await finalCall(io, () =>
    http(`${GRAPH}/${encodeURIComponent(p.accountId)}/video_reels`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        video_id: id,
        upload_phase: 'finish',
        video_state: 'PUBLISHED',
        description: p.text,
        access_token: token,
      }),
    }),
  );
  if (r.status >= 300) throw graphError(r, 'Facebook reel publish');
  return { done: true, externalId: id, url: `https://www.facebook.com/reel/${id}` };
}

// ---- Instagram Reels

/**
 * Attempts in all (the first and three retries, with the worker's back-off of 1, 5 and 30 minutes) for a failure Instagram
 * reports before it has a file (the container call: Graph error 100, `is_transient`), before the share is marked failed.
 */
export const IG_PROCESSING_ATTEMPTS = 4;

/**
 * Instagram's own way of failing: the hosted-file upload answers `400 {"debug_info":{"type":"ProcessingFailedError"}}` (no
 * `error.code`): that is the file being refused, kind `file`, never sent again unchanged (unless the message says Meta
 * could not fetch it: `retry`, `ig_fetch_failed`). The container call sometimes answers Graph error 100 "Unsupported post request. Object with ID ...
 * does not exist" for an account id that works the rest of the time; Graph also flags some errors `is_transient`. These come
 * before any file is sent, so they are retried (bounded by `IG_PROCESSING_ATTEMPTS`). Everything else keeps the general rules: the token and permissions are `auth`, other refusals
 * (invalid media by spec included) stay `final`.
 */
function instagramError(r: Res, what: string, ...secrets: Array<string | undefined>): DestinationError {
  const e = instagramErrorRaw(r, what);
  e.message = redact(e.message, ...secrets);
  return e;
}

/**
 * Meta could not get our file (the hosted-file fetch), as opposed to Meta refusing the file: subcodes 2207052 (could not
 * be fetched), 2207003 (download timed out), 2207020 (media expired) or the same in words. Retried with a new container
 * and a new address; never the file fallback.
 */
export const igFetchFailed = (t: string): boolean =>
  /\b2207052\b|\b2207003\b|\b2207020\b|could not be fetched|(?:download|fetch)\w*\s+(?:has\s+)?(?:failed|timed out)/i.test(
    t,
  );
function instagramErrorRaw(r: Res, what: string): DestinationError {
  let body: {
    debug_info?: { type?: string; message?: string };
    error?: { code?: number; message?: string; is_transient?: boolean };
  } | null = null;
  try {
    body = JSON.parse(r.body);
  } catch {
    // not JSON: the general rules
  }
  const processing = (msg: string, code: string) =>
    new DestinationError('retry', msg, code, IG_PROCESSING_ATTEMPTS);
  if (body?.debug_info?.type === 'ProcessingFailedError' && igFetchFailed(body.debug_info.message ?? ''))
    return processing(`${what}: HTTP ${r.status}: ${r.body.slice(0, 300)}`, 'ig_fetch_failed');
  if (body?.debug_info?.type === 'ProcessingFailedError')
    return new DestinationError(
      'file',
      `${what}: HTTP ${r.status}: ${r.body.slice(0, 300)}`,
      'ig_processing_failed',
    );
  const e = body?.error;
  const general = graphError(r, what);
  // the token, permissions, rate limits and 5xx keep their own handling; only what would be final is looked at again
  if (general.kind !== 'final' || !e) return general;
  if (
    e.is_transient === true ||
    (e.code === 100 && /unsupported (?:post|get) request|does not exist/i.test(e.message ?? ''))
  )
    return processing(general.message, String(e.code ?? 'ig_transient'));
  return general;
}

/** The Reels container form; `cover_url` is added only when the post has a cover image. */
function instagramContainerForm(p: DestinationPayload, token: string, videoUrl: string): URLSearchParams {
  const form = new URLSearchParams({
    media_type: 'REELS',
    video_url: videoUrl,
    caption: p.text,
    share_to_feed: 'true',
    access_token: token,
  });
  if (p.instagramCoverUrl) form.set('cover_url', p.instagramCoverUrl);
  return form;
}

/** Marks a container made through the standard `video_url` route. */
export const IG_ROUTE = 'video_url';

/** The Meta subcode in a container status text ("Error: Media upload has failed with error code 2207052"). */
export const igStatusSubcode = (t: string | undefined): number | null => {
  const m = /\b(2207\d{3})\b/.exec(t ?? '');
  return m ? Number(m[1]) : null;
};

/**
 * Drops a container made by an earlier route (the resumable upload, the 1.11.0 chunks): it is never polled or published;
 * the next call makes a new one. A container whose publish request may have gone out (finalAttemptAt) or was published
 * is kept, so nothing is posted twice. Returns true when the state changed.
 */
export function dropLegacyInstagramContainer(s: Record<string, unknown>): boolean {
  let changed = false;
  if (s.igOffset !== undefined) {
    delete s.igOffset;
    changed = true;
  }
  if (str(s.igContainer) && s.igRoute !== IG_ROUTE && !s.finalAttemptAt && !s.igPublished) {
    delete s.igContainer;
    delete s.igUploaded;
    changed = true;
  }
  return changed;
}

async function postToInstagram(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome> {
  const s = io.state;
  const token = p.credentials;
  const secrets = [token, p.instagramVideoUrl];
  const at = () => new Date(io.now()).toISOString();
  if (dropLegacyInstagramContainer(s)) await io.save();
  if (!str(s.igContainer)) {
    const videoUrl = p.instagramVideoUrl;
    if (!videoUrl)
      throw new DestinationError('final', 'Instagram: no address for Meta to fetch the video from');
    const r = await http(`${GRAPH}/${encodeURIComponent(p.accountId)}/media`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: instagramContainerForm(p, token, videoUrl),
    });
    if (r.status >= 300) {
      const err = instagramError(r, 'Instagram container', ...secrets);
      err.diagnosis = metaDiagnosis('container', r, secrets, null, null, at());
      throw err;
    }
    const id = str(json<{ id?: string }>(r).id);
    if (!id) throw new DestinationError('final', 'Instagram gave no container id');
    // Meta has the link from now on: igUploaded keeps the worker from revoking it while Meta fetches
    s.igContainer = id;
    s.igRoute = IG_ROUTE;
    s.igUploaded = true;
    if (p.instagramVideoUrlExpiresAt) s.igLinkExpiresAt = p.instagramVideoUrlExpiresAt;
    s.igContainerAt = at();
    await io.save();
  }
  const container = s.igContainer as string;
  if (!s.igPublished) {
    // processing takes up to a few minutes: look about every 10 seconds for ~2 minutes, then come back later
    let code = '';
    for (let i = 0; i < 12; i++) {
      const r = await http(
        `${GRAPH}/${container}?fields=status_code,status&access_token=${encodeURIComponent(token)}`,
      );
      if (r.status >= 300) throw graphError(r, 'Instagram status');
      const j = json<{ status_code?: string; status?: string }>(r);
      code = j.status_code ?? '';
      if (code === 'FINISHED' || code === 'PUBLISHED') break;
      if (code === 'ERROR' || code === 'EXPIRED') {
        // the container is dead: the next attempt (a retry) starts a new one
        const linkExpiresAt = Number(s.igLinkExpiresAt) || 0;
        delete s.igContainer;
        delete s.igUploaded;
        delete s.igRoute;
        delete s.igLinkExpiresAt;
        delete s.igContainerAt;
        await io.save();
        const subcode = igStatusSubcode(j.status);
        const fetchFailed =
          igFetchFailed(j.status ?? '') || [2207052, 2207003, 2207020].includes(subcode ?? 0);
        const linkExpired = code === 'ERROR' && fetchFailed && linkExpiresAt > 0 && io.now() >= linkExpiresAt;
        const text = `${code} ${j.status ?? ''}`.trim();
        // EXPIRED: not published within 24 h, not the file's fault. ERROR: Meta could not fetch the file (retried with a
        // new container and a new link; an expired link says so) or refused it (kind `file`: the Reels copy is tried once)
        let err: DestinationError;
        if (code === 'EXPIRED')
          err = new DestinationError(
            'final',
            redact(`Instagram could not process the video: ${text}`, ...secrets),
          );
        else if (linkExpired)
          err = new DestinationError(
            'retry',
            redact(
              `Instagram could not fetch the video: the signed link expired before Meta fetched it (${text})`,
              ...secrets,
            ),
            'ig_link_expired',
            IG_PROCESSING_ATTEMPTS,
          );
        else if (fetchFailed)
          err = new DestinationError(
            'retry',
            redact(`Instagram could not process the video: ${text}`, ...secrets),
            'ig_fetch_failed',
            IG_PROCESSING_ATTEMPTS,
          );
        else
          err = new DestinationError(
            'file',
            redact(`Instagram could not process the video: ${text}`, ...secrets),
            'ig_container_error',
          );
        const diagnosis = metaDiagnosis(
          'processing',
          r,
          secrets,
          container,
          { statusCode: code, status: j.status },
          at(),
        );
        diagnosis.errorCode ??= subcode;
        if (linkExpired) diagnosis.errorType = 'link_expired';
        err.diagnosis = diagnosis;
        throw err;
      }
      await io.sleep(10_000);
    }
    if (code !== 'FINISHED' && code !== 'PUBLISHED')
      return { done: false, retryInMs: MIN, note: 'Instagram is still processing the video' };
    let mediaId: string | undefined;
    if (code === 'PUBLISHED') {
      // the container was published already (a lost answer, a crashed worker): never publish it again, find the media
      const recent = await http(
        `${GRAPH}/${encodeURIComponent(p.accountId)}/media?fields=id&limit=1&access_token=${encodeURIComponent(token)}`,
      ).catch(() => null);
      mediaId =
        recent && recent.status < 300
          ? str(json<{ data?: Array<{ id?: string }> }>(recent).data?.[0]?.id)
          : undefined;
      if (!mediaId) throw mayBePosted('Instagram');
    } else {
      delete s.finalAttemptAt; // FINISHED: the container is not published, a lost answer did not publish it
      const r = await finalCall(io, () =>
        http(`${GRAPH}/${encodeURIComponent(p.accountId)}/media_publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ creation_id: container, access_token: token }),
        }),
      );
      if (r.status >= 300) {
        const err = graphError(r, 'Instagram publish');
        err.message = redact(err.message, token);
        err.diagnosis = metaDiagnosis(
          'publish',
          r,
          token,
          container,
          await igContainerStatus(container, token),
          at(),
        );
        throw err;
      }
      mediaId = str(json<{ id?: string }>(r).id);
      if (!mediaId) throw new DestinationError('final', 'Instagram gave no media id');
    }
    s.igPublished = mediaId;
    await io.save();
  }
  const mediaId = s.igPublished as string;
  let url: string | null = null;
  const pl = await http(
    `${GRAPH}/${mediaId}?fields=permalink&access_token=${encodeURIComponent(token)}`,
  ).catch(() => null);
  if (pl && pl.status < 300) url = str(json<{ permalink?: string }>(pl).permalink) ?? null;
  return { done: true, externalId: mediaId, url };
}

// ---- X (OAuth 1.0a user context; see docs/BLOG-API.md for what is and is not verified)

const X_API = 'https://api.x.com';
const X_CHUNK = 4 * 1024 * 1024;

async function postToX(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome> {
  let c: { apiKey: string; apiSecret: string; accessToken: string; accessSecret: string };
  try {
    c = JSON.parse(p.credentials);
    if (!c.apiKey || !c.apiSecret || !c.accessToken || !c.accessSecret) throw new Error('incomplete');
  } catch {
    throw new DestinationError('auth', 'the stored X credentials are incomplete; paste them again');
  }
  const sign = (method: string, url: string, params?: Record<string, string>) =>
    oauth1Header({
      method,
      url,
      consumerKey: c.apiKey,
      consumerSecret: c.apiSecret,
      token: c.accessToken,
      tokenSecret: c.accessSecret,
      ...(params ? { params } : {}),
    });
  /**
   * A 401/403 from a v2 MEDIA endpoint fails this Short only ('final'): it must not pause the X channel, because the
   * articles share the same keys and post through /2/tweets, which checks them itself. The tweet call keeps the plain
   * classification (a refused key there is a real reconnect).
   */
  const xError = (r: Res, what: string, media = true): DestinationError => {
    if (r.status === 402)
      return new DestinationError('auth', `${what}: HTTP 402: the X API credits are used up`);
    // X refuses a repeated text with a 403 that is about the content, not about the keys
    if (r.status === 403 && /duplicate/i.test(r.body))
      return new DestinationError(
        'final',
        `${what}: X refused the post as duplicate content (the same text was posted before): ${r.body.slice(0, 120)}`,
      );
    if (media && (r.status === 401 || r.status === 403))
      return new DestinationError(
        'final',
        `${what}: HTTP ${r.status}: X refused the video upload with the OAuth 1.0a keys (articles are not affected). Check the app has Read and write and the access token was generated after that; otherwise X wants an OAuth 2.0 user token with the media.write scope (see docs/BLOG-API.md, X setup). ${r.body.slice(0, 160)}`,
      );
    return classify(r, what);
  };
  const s = io.state;
  if (!str(s.xMediaId)) {
    const buf = await readFile(p.filePath);
    const initUrl = `${X_API}/2/media/upload/initialize`;
    const init = await http(initUrl, {
      method: 'POST',
      headers: { authorization: sign('POST', initUrl), 'content-type': 'application/json' },
      body: JSON.stringify({
        media_type: 'video/mp4',
        total_bytes: buf.length,
        media_category: 'tweet_video',
      }),
    });
    if (init.status >= 300) throw xError(init, 'X media initialize');
    const id = str(json<{ data?: { id?: string } }>(init).data?.id);
    if (!id) throw new DestinationError('final', 'X gave no media id');
    s.xMediaId = id;
    await io.save();
    const appendUrl = `${X_API}/2/media/upload/${id}/append`;
    let i = 0;
    for (const part of chunks(buf, X_CHUNK)) {
      const form = new FormData();
      form.set('segment_index', String(i));
      form.set('media', new Blob([new Uint8Array(part)]), 'chunk');
      // a multipart body adds no signed parameters
      const r = await http(
        appendUrl,
        { method: 'POST', headers: { authorization: sign('POST', appendUrl) }, body: form },
        UPLOAD_TIMEOUT,
      );
      if (r.status >= 300) throw xError(r, `X media append ${i}`);
      i++;
    }
    const finUrl = `${X_API}/2/media/upload/${id}/finalize`;
    const fin = await http(finUrl, { method: 'POST', headers: { authorization: sign('POST', finUrl) } });
    if (fin.status >= 300) throw xError(fin, 'X media finalize');
    s.xProcessing = json<{ data?: { processing_info?: unknown } }>(fin).data?.processing_info ?? null;
    s.xUploaded = true;
    await io.save();
  }
  const mediaId = s.xMediaId as string;
  // wait for X to process the video (processing_info), up to ~2 minutes, then come back
  if (s.xProcessing) {
    const statusUrl = `${X_API}/2/media/upload`;
    for (let i = 0; i < 12; i++) {
      const q = { command: 'STATUS', media_id: mediaId };
      const r = await http(`${statusUrl}?command=STATUS&media_id=${encodeURIComponent(mediaId)}`, {
        headers: { authorization: sign('GET', statusUrl, q) },
      });
      if (r.status >= 300) throw xError(r, 'X media status');
      const info = json<{
        data?: {
          processing_info?: { state?: string; error?: { message?: string }; check_after_secs?: number };
        };
      }>(r).data?.processing_info;
      if (!info || info.state === 'succeeded') break;
      if (info.state === 'failed')
        throw new DestinationError(
          'final',
          `X could not process the video: ${info.error?.message ?? 'failed'}`,
        );
      await io.sleep(Math.min(Math.max(info.check_after_secs ?? 5, 2), 15) * 1000);
      if (i === 11) return { done: false, retryInMs: 2 * MIN, note: 'X is still processing the video' };
    }
  }
  const tweetUrl = `${X_API}/2/tweets`;
  if (s.finalAttemptAt) throw mayBePosted('X'); // no way to look the tweet up: never repost blindly
  const r = await finalCall(io, () =>
    http(tweetUrl, {
      method: 'POST',
      headers: { authorization: sign('POST', tweetUrl), 'content-type': 'application/json' },
      body: JSON.stringify({ text: p.text, media: { media_ids: [mediaId] } }),
    }),
  );
  if (r.status >= 300) throw xError(r, 'X post', false);
  const id = str(json<{ data?: { id?: string } }>(r).data?.id);
  if (!id) throw new DestinationError('final', 'no post id in the answer');
  return { done: true, externalId: id, url: `https://x.com/i/web/status/${id}` };
}

// ---- LinkedIn organization video

const LI = 'https://api.linkedin.com/rest';

async function postToLinkedIn(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome> {
  const headers = {
    authorization: `Bearer ${p.credentials}`,
    'linkedin-version': LINKEDIN_VERSION,
    'x-restli-protocol-version': '2.0.0',
    'content-type': 'application/json',
  };
  const owner = `urn:li:organization:${p.accountId}`;
  const s = io.state;
  if (!str(s.liVideo)) {
    const buf = await readFile(p.filePath);
    if (buf.length < 75 * 1024 || buf.length > 500 * 1024 * 1024)
      throw new DestinationError('final', 'LinkedIn takes videos of 75 KB to 500 MB');
    const init = await http(`${LI}/videos?action=initializeUpload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        initializeUploadRequest: {
          owner,
          fileSizeBytes: buf.length,
          uploadCaptions: false,
          uploadThumbnail: false,
        },
      }),
    });
    if (init.status >= 300) throw classify(init, 'LinkedIn video initialize');
    const v = json<{
      value?: {
        video?: string;
        uploadToken?: string;
        uploadInstructions?: Array<{ uploadUrl: string; firstByte: number; lastByte: number }>;
      };
    }>(init).value;
    if (!v?.video || !v.uploadInstructions?.length)
      throw new DestinationError('final', 'LinkedIn gave no upload instructions');
    const etags: string[] = [];
    for (const part of v.uploadInstructions) {
      if (
        !Number.isInteger(part.firstByte) ||
        !Number.isInteger(part.lastByte) ||
        part.firstByte < 0 ||
        part.lastByte < part.firstByte ||
        part.lastByte >= buf.length
      )
        throw new DestinationError('final', 'LinkedIn sent an upload range outside the file');
      const r = await http(
        trustedUrl(part.uploadUrl, hostIs(['licdn.com', 'linkedin.com']), 'LinkedIn upload'),
        {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: buf.subarray(part.firstByte, part.lastByte + 1),
        },
        UPLOAD_TIMEOUT,
      );
      if (r.status >= 300) throw classify(r, 'LinkedIn video part');
      const tag = r.headers.get('etag');
      if (!tag) throw new DestinationError('final', 'LinkedIn returned no ETag for an uploaded part');
      etags.push(tag.replace(/^"|"$/g, ''));
    }
    const fin = await http(`${LI}/videos?action=finalizeUpload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        finalizeUploadRequest: { video: v.video, uploadToken: v.uploadToken ?? '', uploadedPartIds: etags },
      }),
    });
    if (fin.status >= 300) throw classify(fin, 'LinkedIn video finalize');
    s.liVideo = v.video;
    await io.save();
  }
  const video = s.liVideo as string;
  // wait until LinkedIn has the video (AVAILABLE), ~2 minutes, then come back
  let status = '';
  for (let i = 0; i < 12; i++) {
    const r = await http(`${LI}/videos/${encodeURIComponent(video)}`, { headers });
    if (r.status >= 300) throw classify(r, 'LinkedIn video status');
    const j = json<{ status?: string; processingFailureReason?: string }>(r);
    status = j.status ?? '';
    if (status === 'AVAILABLE') break;
    if (status === 'PROCESSING_FAILED')
      throw new DestinationError(
        'final',
        `LinkedIn could not process the video: ${j.processingFailureReason ?? 'failed'}`,
      );
    await io.sleep(10_000);
  }
  if (status !== 'AVAILABLE')
    return { done: false, retryInMs: 2 * MIN, note: 'LinkedIn is still processing the video' };
  if (s.finalAttemptAt) throw mayBePosted('LinkedIn');
  const r = await finalCall(io, () =>
    http(`${LI}/posts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        author: owner,
        commentary: p.text,
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        content: { media: { title: p.title.slice(0, 200), id: video } },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      }),
    }),
  );
  if (r.status >= 300) throw classify(r, 'LinkedIn post');
  const id = r.headers.get('x-restli-id') ?? '';
  if (!id) throw new DestinationError('final', 'no post id in the answer');
  return { done: true, externalId: id, url: `https://www.linkedin.com/feed/update/${id}` };
}

// ---- Bluesky video

const BSKY = 'https://bsky.social/xrpc';
const BSKY_VIDEO = 'https://video.bsky.app/xrpc';

async function postToBluesky(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome> {
  let c: { handle: string; appPassword: string };
  try {
    c = JSON.parse(p.credentials);
    if (!c.handle || !c.appPassword) throw new Error('incomplete');
  } catch {
    throw new DestinationError('auth', 'the stored Bluesky credentials are incomplete; paste them again');
  }
  const handle = c.handle.replace(/^@/, '');
  const login = await http(`${BSKY}/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: handle, password: c.appPassword }),
  });
  if (login.status === 400 || login.status === 401)
    throw new DestinationError('auth', `HTTP ${login.status}: login refused`);
  if (login.status >= 300) throw classify(login, 'Bluesky login');
  const session = json<{
    accessJwt?: string;
    did?: string;
    didDoc?: { service?: Array<{ id?: string; serviceEndpoint?: string }> };
  }>(login);
  if (!session.accessJwt || !session.did) throw new DestinationError('final', 'no session in the answer');
  const pds = session.didDoc?.service?.find((x) => x.id?.endsWith('#atproto_pds'))?.serviceEndpoint;
  const pdsUrl = trustedUrl(
    pds ?? 'https://bsky.social',
    hostIs(['bsky.social', 'bsky.network']),
    'Bluesky server',
  ).replace(/\/$/, '');
  const pdsHost = new URL(pdsUrl).host;
  const auth = { authorization: `Bearer ${session.accessJwt}` };
  const serviceAuth = async (aud: string, lxm: string): Promise<string> => {
    const exp = Math.floor(io.now() / 1000) + 30 * 60;
    const r = await http(
      `${pdsUrl}/xrpc/com.atproto.server.getServiceAuth?aud=${encodeURIComponent(aud)}&lxm=${encodeURIComponent(lxm)}&exp=${exp}`,
      { headers: auth },
    );
    if (r.status === 400 || r.status === 401 || r.status === 403)
      throw new DestinationError(
        'auth',
        `Bluesky refused a service token (${lxm}). An app password may not be allowed to create one; HTTP ${r.status}: ${r.body.slice(0, 160)}`,
      );
    if (r.status >= 300) throw classify(r, 'Bluesky service auth');
    const token = str(json<{ token?: string }>(r).token);
    if (!token) throw new DestinationError('final', 'Bluesky gave no service token');
    return token;
  };
  const s = io.state;
  if (!s.bskyBlob) {
    // the daily quota, before any upload
    const limitsToken = await serviceAuth('did:web:video.bsky.app', 'app.bsky.video.getUploadLimits');
    const lim = await http(`${BSKY_VIDEO}/app.bsky.video.getUploadLimits`, {
      headers: { authorization: `Bearer ${limitsToken}` },
    });
    if (lim.status >= 300) throw classify(lim, 'Bluesky upload limits');
    const l = json<{
      canUpload?: boolean;
      remainingDailyVideos?: number;
      remainingDailyBytes?: number;
      message?: string;
    }>(lim);
    if (l.canUpload === false || (l.remainingDailyBytes !== undefined && l.remainingDailyBytes < p.bytes))
      throw new DestinationError(
        'retry',
        `Bluesky's daily video quota is used (${l.remainingDailyVideos ?? 0} videos, ${l.remainingDailyBytes ?? 0} bytes left): ${l.message ?? 'try again later'}`,
      );
    if (!str(s.bskyJob)) {
      const token = await serviceAuth(`did:web:${pdsHost}`, 'com.atproto.repo.uploadBlob');
      const buf = await readFile(p.filePath);
      const up = await http(
        `${BSKY_VIDEO}/app.bsky.video.uploadVideo?did=${encodeURIComponent(session.did)}&name=video.mp4`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'video/mp4' },
          body: buf,
        },
        UPLOAD_TIMEOUT,
      );
      // 409 already_exists carries the job of an identical earlier upload
      const j = json<{
        jobId?: string;
        jobStatus?: { jobId?: string; blob?: unknown };
        error?: string;
        message?: string;
      }>(up);
      const jobId = str(j.jobId) ?? str(j.jobStatus?.jobId);
      if (up.status >= 300 && !jobId) throw classify(up, 'Bluesky video upload');
      if (!jobId) throw new DestinationError('final', 'Bluesky gave no job id');
      s.bskyJob = jobId;
      if (j.jobStatus?.blob) s.bskyBlob = j.jobStatus.blob;
      await io.save();
    }
    for (let i = 0; i < 18 && !s.bskyBlob; i++) {
      const r = await http(
        `${BSKY_VIDEO}/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(s.bskyJob as string)}`,
      );
      if (r.status >= 300) throw classify(r, 'Bluesky job status');
      const st = json<{ jobStatus?: { state?: string; blob?: unknown; error?: string; message?: string } }>(
        r,
      ).jobStatus;
      if (st?.state === 'JOB_STATE_COMPLETED' && st.blob) {
        s.bskyBlob = st.blob;
        await io.save();
        break;
      }
      if (st?.state === 'JOB_STATE_FAILED')
        throw new DestinationError(
          'final',
          `Bluesky could not process the video: ${st.error ?? st.message ?? 'failed'}`,
        );
      await io.sleep(10_000);
    }
    if (!s.bskyBlob)
      return { done: false, retryInMs: 2 * MIN, note: 'Bluesky is still processing the video' };
  }
  if (s.finalAttemptAt) throw mayBePosted('Bluesky');
  const r = await finalCall(io, () =>
    http(`${BSKY}/com.atproto.repo.createRecord`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: session.did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: p.text,
          createdAt: new Date(io.now()).toISOString(),
          facets: p.facets,
          embed: { $type: 'app.bsky.embed.video', video: s.bskyBlob, alt: p.title.slice(0, 300) },
        },
      }),
    }),
  );
  if (r.status >= 300) throw classify(r, 'Bluesky post');
  const uri = str(json<{ uri?: string }>(r).uri);
  const rkey = uri?.split('/').pop();
  if (!uri || !rkey) throw new DestinationError('final', 'no post uri in the answer');
  return { done: true, externalId: uri, url: `https://bsky.app/profile/${handle}/post/${rkey}` };
}

// ---- TikTok (Content Posting API, Direct Post, PULL_FROM_URL)

const TT = 'https://open.tiktokapis.com';

interface TtEnvelope<T> {
  data?: T;
  error?: { code?: string; message?: string };
}
/** TikTok answers `error.code` `ok` on success; the codes it uses for the other cases decide what happens next. */
function ttError(r: Res, what: string): DestinationError {
  let code = '';
  let message = '';
  try {
    const e = (JSON.parse(r.body) as TtEnvelope<unknown>).error;
    code = e?.code ?? '';
    message = e?.message ?? '';
  } catch {
    // not JSON
  }
  const msg = `${what}: ${code || `HTTP ${r.status}`}${message ? `: ${message.slice(0, 200)}` : ''}`;
  switch (code) {
    case 'access_token_invalid':
    case 'scope_not_authorized':
    case 'access_token_expired':
      return new DestinationError('auth', msg, code);
    case 'rate_limit_exceeded':
    case 'internal_error':
    case 'server_error':
      return new DestinationError('retry', msg, code);
    case 'unaudited_client_can_only_post_to_private_accounts':
      return new DestinationError(
        'final',
        `${msg}. The TikTok app has not passed its audit: only private (SELF_ONLY) posts are allowed.`,
        code,
      );
    case 'url_ownership_unverified':
      return new DestinationError(
        'final',
        `${msg}. Verify the guildwisehq.com domain (and the video URL prefix) in the TikTok developer portal.`,
        code,
      );
    case 'privacy_level_option_mismatch':
    case 'spam_risk_too_many_posts':
    case 'spam_risk_user_banned_from_posting':
    case 'reached_active_user_cap':
      return new DestinationError('final', msg, code);
    default:
      return classify(r, what.slice(0, 60));
  }
}

async function ttPost<T>(token: string, path: string, body: unknown, what: string): Promise<T> {
  const r = await http(`${TT}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body),
  });
  let env: TtEnvelope<T> = {};
  try {
    env = JSON.parse(r.body) as TtEnvelope<T>;
  } catch {
    // handled below
  }
  if (r.status >= 300 || (env.error?.code && env.error.code !== 'ok')) throw ttError(r, what);
  return env.data as T;
}

async function tiktokCreatorInfo(token: string): Promise<TikTokCreatorInfo> {
  const d = await ttPost<{
    creator_avatar_url?: string;
    creator_username?: string;
    creator_nickname?: string;
    privacy_level_options?: string[];
    comment_disabled?: boolean;
    duet_disabled?: boolean;
    stitch_disabled?: boolean;
    max_video_post_duration_sec?: number;
  }>(token, '/v2/post/publish/creator_info/query/', {}, 'TikTok creator info');
  return {
    nickname: d.creator_nickname ?? '',
    username: d.creator_username ?? '',
    avatarUrl: d.creator_avatar_url ?? null,
    privacyLevelOptions: d.privacy_level_options ?? [],
    commentDisabled: !!d.comment_disabled,
    duetDisabled: !!d.duet_disabled,
    stitchDisabled: !!d.stitch_disabled,
    maxVideoPostDurationSec:
      typeof d.max_video_post_duration_sec === 'number' ? d.max_video_post_duration_sec : null,
  };
}

async function postToTikTok(p: DestinationPayload, io: DestinationIO): Promise<DestinationOutcome> {
  const tt = p.tiktok;
  if (!tt) throw new DestinationError('final', 'TikTok needs the options the owner chose when scheduling');
  const token = p.credentials;
  const s = io.state;
  if (!str(s.ttPublishId)) {
    // TikTok wants fresh creator info for every post: never send a privacy level it does not offer, never a too long video
    const info = await tiktokCreatorInfo(token);
    if (!info.privacyLevelOptions.includes(tt.options.privacy))
      throw new DestinationError(
        'final',
        `TikTok does not offer "${tt.options.privacy}" for this account now (it offers ${info.privacyLevelOptions.join(', ') || 'nothing'}): schedule the video again`,
        'privacy_level_option_mismatch',
      );
    if (!(p.durationSeconds > 0))
      throw new DestinationError(
        'final',
        'the length of the video is unknown, so it cannot be checked against what TikTok allows',
      );
    if (info.maxVideoPostDurationSec !== null && p.durationSeconds > info.maxVideoPostDurationSec)
      throw new DestinationError(
        'final',
        `the video is ${Math.round(p.durationSeconds)} s; this TikTok account may post ${info.maxVideoPostDurationSec} s at most`,
      );
    const o = tt.options;
    const d = await ttPost<{ publish_id?: string }>(
      token,
      '/v2/post/publish/video/init/',
      {
        post_info: {
          title: p.text,
          privacy_level: o.privacy,
          disable_comment: !o.allowComment || info.commentDisabled,
          disable_duet: !o.allowDuet || info.duetDisabled,
          disable_stitch: !o.allowStitch || info.stitchDisabled,
          brand_organic_toggle: o.commercial.on && o.commercial.yourBrand,
          brand_content_toggle: o.commercial.on && o.commercial.brandedContent,
        },
        source_info: { source: 'PULL_FROM_URL', video_url: tt.videoUrl },
      },
      'TikTok init',
    );
    const id = str(d.publish_id);
    if (!id) throw new DestinationError('final', 'TikTok gave no publish id');
    s.ttPublishId = id;
    await io.save();
  }
  const publishId = s.ttPublishId as string;
  for (let i = 0; i < 6; i++) {
    const d = await ttPost<{
      status?: string;
      fail_reason?: string;
      publicaly_available_post_id?: Array<string | number>;
    }>(token, '/v2/post/publish/status/fetch/', { publish_id: publishId }, 'TikTok status');
    if (d.status === 'PUBLISH_COMPLETE') {
      const post = d.publicaly_available_post_id?.[0];
      return {
        done: true,
        externalId: post !== undefined ? String(post) : publishId,
        url: post !== undefined ? `https://www.tiktok.com/video/${post}` : null,
      };
    }
    if (d.status === 'FAILED') {
      const why = d.fail_reason ?? 'failed';
      // the pull failed or TikTok had a problem: a new attempt starts a new publish
      delete s.ttPublishId;
      await io.save();
      if (why === 'auth_removed') throw new DestinationError('auth', `TikTok: ${why}`, why);
      if (why === 'internal' || why === 'video_pull_failed')
        throw new DestinationError('retry', `TikTok could not take the video (${why})`, why);
      throw new DestinationError('final', `TikTok rejected the video: ${why}`, why);
    }
    await io.sleep(10_000);
  }
  // public posts are checked by TikTok first (minutes to hours): keep the publish id and look again later
  return { done: false, retryInMs: 3 * MIN, note: 'TikTok is still processing the video' };
}

async function tiktokToken(
  grant: { code: string; redirectUri: string } | { refreshToken: string },
  app: TikTokAppCreds,
): Promise<TikTokTokens> {
  const body = new URLSearchParams({ client_key: app.clientKey, client_secret: app.clientSecret });
  if ('code' in grant) {
    body.set('code', grant.code);
    body.set('grant_type', 'authorization_code');
    body.set('redirect_uri', grant.redirectUri);
  } else {
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', grant.refreshToken);
  }
  const r = await http(`${TT}/v2/oauth/token/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cache-control': 'no-cache' },
    body,
  });
  const j = json<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    open_id?: string;
    error?: string;
    error_description?: string;
  }>(r);
  if (r.status >= 300 || j.error || !j.access_token || !j.refresh_token) {
    const msg = `TikTok token: ${j.error ?? `HTTP ${r.status}`}${j.error_description ? `: ${j.error_description.slice(0, 200)}` : ''}`;
    // invalid_grant / invalid_request on a refresh: the refresh token is dead, reconnect
    if (j.error === 'invalid_grant' || r.status === 400 || r.status === 401)
      throw new DestinationError('auth', msg);
    throw classify(r, 'TikTok token');
  }
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token,
    expiresAt: new Date(Date.now() + (j.expires_in ?? 86_400) * 1000),
    openId: j.open_id ?? '',
  };
}

async function tiktokRevoke(accessToken: string, app: TikTokAppCreds): Promise<void> {
  await http(`${TT}/v2/oauth/revoke/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cache-control': 'no-cache' },
    body: new URLSearchParams({
      client_key: app.clientKey,
      client_secret: app.clientSecret,
      token: accessToken,
    }),
  });
}

// ---- Instagram account check

async function instagramAccount(accountId: string, accessToken: string): Promise<{ username: string }> {
  const r = await http(
    `${GRAPH}/${encodeURIComponent(accountId)}?fields=username&access_token=${encodeURIComponent(accessToken)}`,
  );
  if (r.status >= 300) throw graphError(r, 'Instagram account');
  const username = str(json<{ username?: string }>(r).username);
  if (!username)
    throw new DestinationError('final', 'Instagram did not return a username for this account id');
  return { username };
}

/** The real thing. */
export function createVideoDestinationClient(opts: { metaChunkBytes?: number } = {}): VideoDestinationClient {
  const chunk = opts.metaChunkBytes && opts.metaChunkBytes > 0 ? opts.metaChunkBytes : META_CHUNK;
  return {
    publish(p, io) {
      switch (p.network) {
        case 'facebook':
          return postToFacebook(p, io, chunk);
        case 'instagram':
          return postToInstagram(p, io);
        case 'x':
          return postToX(p, io);
        case 'linkedin':
          return postToLinkedIn(p, io);
        case 'bluesky':
          return postToBluesky(p, io);
        case 'tiktok':
          return postToTikTok(p, io);
      }
    },
    tiktokCreatorInfo,
    tiktokToken,
    tiktokRevoke,
    instagramAccount,
  };
}
