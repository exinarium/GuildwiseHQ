import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { signingKey } from '../auth/secrets.ts';
import { artifactPath } from '../commands/video-posts.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { forbidden, notFound } from '../errors.ts';
import { readIgFallback } from './file-rejection.ts';
import { sendRangedFile } from './serve.ts';

/**
 * The signed temporary media URL: TikTok pulls the video from a URL we serve (`PULL_FROM_URL`).
 *   GET /api/public/video-media/:renderId/:exp/:sig/video.mp4
 * `sig` = base64url(HMAC-SHA256(key derived from AOM_SECRET_KEY, "video-media|<renderId>|<exp>")), `exp` = unix seconds,
 * at most 2 hours ahead. 404 (never a redirect, never a hint why) when the signature is wrong or the link expired, the
 * render is purged, or its post is not approved. Range, no-store, noindex, every fetch logged.
 */

export const MEDIA_URL_MAX_TTL_S = 2 * 3600;
const PURPOSE = 'video-media';

async function signature(ctx: Ctx, renderId: string, exp: number): Promise<string> {
  return createHmac('sha256', await signingKey(ctx, PURPOSE))
    .update(`video-media|${renderId}|${exp}`)
    .digest('base64url');
}

/** A link valid for `ttlSeconds` (default 90 minutes; TikTok downloads within the hour). */
export async function signedMediaUrl(ctx: Ctx, renderId: string, ttlSeconds = 90 * 60): Promise<string> {
  const ttl = Math.min(ttlSeconds, MEDIA_URL_MAX_TTL_S);
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + ttl;
  return `${ctx.config.publicOrigin}/api/public/video-media/${renderId}/${exp}/${await signature(ctx, renderId, exp)}/video.mp4`;
}

export async function verifyMediaSignature(
  ctx: Ctx,
  renderId: string,
  exp: number,
  sig: string,
): Promise<boolean> {
  const now = Math.floor(ctx.clock.now().getTime() / 1000);
  if (!Number.isInteger(exp) || exp <= now || exp > now + MEDIA_URL_MAX_TTL_S) return false;
  const want = Buffer.from(await signature(ctx, renderId, exp));
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * The share-scoped link: Instagram fetches the Reel itself (`file_url`).
 *   GET /api/public/video-media/s/:postId/:grant/:exp/:sig/video.mp4
 * `sig` = base64url(HMAC-SHA256(the same key, "video-media|share|<postId>|instagram|<grant>|<exp>")); `grant` is 16 random
 * bytes, new on every issue and stored on the share (`detail.dest.igMedia`), so a link is never reused and is revoked by
 * removing the grant or ending the share. `exp` is at most 15 minutes ahead. The file served is taken from the stored grant
 * only (the original render or the strict Reels copy), never from the URL. 404 for a malformed link or a missing file, 403
 * for a wrong, expired or revoked one.
 */
export const SHARE_MEDIA_TTL_S = 15 * 60;
export type ShareMediaNetwork = 'instagram';

export interface ShareMediaGrant {
  /** 16 random bytes, base64url (22 characters). */
  grant: string;
  /** Unix seconds. */
  exp: number;
  /** Which file the grant serves: the render's video or the strict Reels copy (`detail.igFallback.file`). */
  file: 'original' | 'copy';
  renderId: string;
}

async function shareSignature(
  ctx: Ctx,
  postId: string,
  network: ShareMediaNetwork,
  grant: string,
  exp: number,
): Promise<string> {
  // the "share" literal keeps these messages apart from the render link's "video-media|<renderId>|<exp>"
  return createHmac('sha256', await signingKey(ctx, PURPOSE))
    .update(`video-media|share|${postId}|${network}|${grant}|${exp}`)
    .digest('base64url');
}

/** A new link (and grant) for one share's file, valid `SHARE_MEDIA_TTL_S`. The caller stores the grant on the share. */
export async function issueShareMediaUrl(
  ctx: Ctx,
  postId: string,
  network: ShareMediaNetwork,
  renderId: string,
  file: ShareMediaGrant['file'],
): Promise<{ url: string; grant: ShareMediaGrant }> {
  const grant = randomBytes(16).toString('base64url');
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + SHARE_MEDIA_TTL_S;
  const sig = await shareSignature(ctx, postId, network, grant, exp);
  return {
    url: `${ctx.config.publicOrigin}/api/public/video-media/s/${postId}/${grant}/${exp}/${sig}/video.mp4`,
    grant: { grant, exp, file, renderId },
  };
}

export async function verifyShareMediaSignature(
  ctx: Ctx,
  postId: string,
  network: ShareMediaNetwork,
  grant: string,
  exp: number,
  sig: string,
): Promise<boolean> {
  const now = Math.floor(ctx.clock.now().getTime() / 1000);
  if (!Number.isInteger(exp) || exp <= now || exp > now + SHARE_MEDIA_TTL_S) return false;
  const want = Buffer.from(await shareSignature(ctx, postId, network, grant, exp));
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The grant stored on a share's destination state, when it is well formed. */
export function readShareMediaGrant(dest: unknown): ShareMediaGrant | undefined {
  const g = (dest as { igMedia?: Partial<ShareMediaGrant> } | null | undefined)?.igMedia;
  if (
    !g ||
    typeof g.grant !== 'string' ||
    typeof g.exp !== 'number' ||
    typeof g.renderId !== 'string' ||
    (g.file !== 'original' && g.file !== 'copy')
  )
    return undefined;
  return { grant: g.grant, exp: g.exp, file: g.file, renderId: g.renderId };
}

export function videoMediaRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    fastify.get(
      '/api/public/video-media/s/:postId/:grant/:exp/:sig/video.mp4',
      async (
        req: import('fastify').FastifyRequest<{
          Params: { postId: string; grant: string; exp: string; sig: string };
        }>,
        reply: import('fastify').FastifyReply,
      ) => {
        const { postId, grant, exp, sig } = req.params;
        const network: ShareMediaNetwork = 'instagram';
        // a served fetch is logged at info; a refused one (anyone can probe the route) only at debug; never the signature
        const log = (outcome: string) =>
          ctx.log[outcome === 'served' ? 'info' : 'debug'](
            {
              postId,
              network,
              grant,
              outcome,
              ip: req.ip,
              ua: req.headers['user-agent'],
              range: req.headers.range,
            },
            'video share media fetch',
          );
        reply.header('x-robots-tag', 'noindex, nofollow');
        reply.header('cache-control', 'no-store');
        const miss = (why: string) => {
          log(why);
          return notFound('not found');
        };
        const deny = (why: string) => {
          log(why);
          return forbidden('forbidden');
        };
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId) ||
          !/^[A-Za-z0-9_-]{22}$/.test(grant) ||
          !/^\d{1,12}$/.test(exp) ||
          !/^[A-Za-z0-9_-]{43}$/.test(sig)
        )
          throw miss('malformed');
        if (!(await verifyShareMediaSignature(ctx, postId, network, grant, Number(exp), sig)))
          throw deny('bad signature or expired');
        const s = await one(
          ctx.pool,
          `SELECT s.status, s.detail, p.status AS post_status, p.revision AS post_revision, p.approved_render_id
             FROM social_shares s JOIN video_posts p ON p.id = s.post_id
            WHERE s.post_id = $1 AND s.network = $2 AND s.source = 'video'`,
          [postId, network],
        );
        const detail = (s?.detail ?? {}) as Record<string, unknown>;
        const g = readShareMediaGrant(detail.dest);
        if (
          !s ||
          (s.status !== 'pending' && s.status !== 'posting') ||
          !g ||
          g.grant !== grant ||
          g.exp !== Number(exp)
        )
          throw deny('revoked');
        let file: string | null = null;
        if (g.file === 'copy') {
          const fb = readIgFallback(detail);
          if (fb?.status === 'made' && fb.file && fb.artifact.renderId === g.renderId)
            file = artifactPath(ctx, { copy: fb.file }, 'copy');
        } else {
          const r = await one(
            ctx.pool,
            `SELECT artifacts, status, purged_at, library, revision FROM video_renders WHERE id = $1 AND post_id = $2`,
            [g.renderId, postId],
          );
          if (
            r &&
            !r.library &&
            r.status === 'rendered' &&
            !r.purged_at &&
            s.post_status === 'approved' &&
            (s.approved_render_id === g.renderId || (!s.approved_render_id && r.revision === s.post_revision))
          )
            file = artifactPath(ctx, r.artifacts ?? {}, 'video');
        }
        if (!file || !existsSync(file)) throw miss('file missing');
        log('served');
        return sendRangedFile(req, reply, file, 'video/mp4');
      },
    );
    const handler = async (
      req: import('fastify').FastifyRequest<{ Params: { renderId: string; exp: string; sig: string } }>,
      reply: import('fastify').FastifyReply,
    ) => {
      const { renderId, exp, sig } = req.params;
      // a served fetch is logged at info; a refused one (anyone can probe the route) only at debug
      const log = (outcome: string) =>
        ctx.log[outcome === 'served' ? 'info' : 'debug'](
          { renderId, outcome, ip: req.ip, ua: req.headers['user-agent'], range: req.headers.range },
          'video media fetch',
        );
      reply.header('x-robots-tag', 'noindex, nofollow');
      reply.header('cache-control', 'no-store');
      const miss = (why: string) => {
        log(why);
        return notFound('not found');
      };
      if (
        !/^[0-9a-f-]{36}$/i.test(renderId) ||
        !/^\d{1,12}$/.test(exp) ||
        !/^[A-Za-z0-9_-]{20,64}$/.test(sig)
      )
        throw miss('malformed');
      if (!(await verifyMediaSignature(ctx, renderId, Number(exp), sig)))
        throw miss('bad signature or expired');
      const r = await one(
        ctx.pool,
        `SELECT r.artifacts, r.status, r.purged_at, r.library, r.revision, p.status AS post_status, p.revision AS post_revision,
                p.approved_render_id
           FROM video_renders r JOIN video_posts p ON p.id = r.post_id WHERE r.id = $1`,
        [renderId],
      );
      if (
        !r ||
        r.library ||
        r.status !== 'rendered' ||
        r.purged_at ||
        r.post_status !== 'approved' ||
        !(r.approved_render_id === renderId || (!r.approved_render_id && r.revision === r.post_revision))
      )
        throw miss('not available');
      const file = artifactPath(ctx, r.artifacts ?? {}, 'video');
      if (!file || !existsSync(file)) throw miss('file missing');
      log('served');
      return sendRangedFile(req, reply, file, 'video/mp4');
    };
    fastify.get('/api/public/video-media/:renderId/:exp/:sig/video.mp4', handler);
  };
}
