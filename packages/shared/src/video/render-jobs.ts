import { z } from 'zod';
import { BLOG_COVER_ASSET } from '../blog/constants.ts';

/**
 * The render job API (core DESIGN R16, R19, R23): a remote render worker on a GPU machine claims renders over HTTPS with
 * its own revocable token and never touches the database. Routes: `apps/server/src/routes/render-jobs.ts`; the worker:
 * `apps/server/src/video/remote-worker.ts` (`video-worker --remote`).
 */

/** Every render worker token starts with this prefix (only its sha256 is stored). */
export const RENDER_WORKER_TOKEN_PREFIX = 'aomv_';
/** A remote claim holds the render this long; every heartbeat extends it by the same amount. */
export const RENDER_JOB_LEASE_MS = 10 * 60_000;
/** Signed input links are valid this long. */
export const RENDER_INPUT_URL_TTL_MS = 15 * 60_000;
/** Signed upload links are valid this long. */
export const RENDER_UPLOAD_URL_TTL_MS = 60 * 60_000;
/** The worker heartbeats this often while it renders. */
export const RENDER_HEARTBEAT_MS = 60_000;
/** The worker polls this often while there is nothing to do. */
export const RENDER_IDLE_POLL_MS = 15_000;

/** What a worker can encode with: NVENC on the GPU, or libx264 on the CPU. */
export const RENDER_WORKER_ENCODERS = ['nvenc', 'cpu'] as const;
export type RenderEncoder = (typeof RENDER_WORKER_ENCODERS)[number];
/** What a render used: `cpu_fallback` = NVENC failed during that render and it finished on the CPU. */
export const RENDER_USED_ENCODERS = ['nvenc', 'cpu', 'cpu_fallback'] as const;
export type RenderUsedEncoder = (typeof RENDER_USED_ENCODERS)[number];

/** The longest encoder reason stored and shown. */
const Reason = z.string().max(480);

export const RenderClaimRequestSchema = z.object({
  /** The worker's application version (the server refuses a worker older than itself: 409 worker_outdated). */
  version: z.string().max(60).nullable(),
  encoder: z.enum(RENDER_WORKER_ENCODERS),
  /** Why the worker is on the CPU (empty or absent on nvenc). */
  encoderReason: Reason.nullable().optional(),
});
export type RenderClaimRequest = z.infer<typeof RenderClaimRequestSchema>;

/** The artifact names a render may upload, in the order the worker sends them (the video last). */
export const RENDER_ARTIFACT_NAMES = [
  'captions.vtt',
  'captions.srt',
  'thumb.png',
  'thumb.jpg',
  'script.json',
  'description.txt',
  'render.log',
  'video.mp4',
  'short.mp4',
] as const;

export const RenderClaimResponseSchema = z.object({
  renderId: z.uuid(),
  attempt: z.number().int().min(1),
  leaseUntil: z.iso.datetime(),
  /** Server-relative signed link (path and query) to the script and render options; needs the bearer token too. */
  inputUrl: z.string().startsWith('/'),
  /** Server-relative signed upload link per artifact name. */
  uploadUrls: z.record(z.string(), z.string().startsWith('/')),
});
export type RenderClaimResponse = z.infer<typeof RenderClaimResponseSchema>;

/** What `GET <inputUrl>` returns: the script and the render options, nothing else. */
/** Only a generated cover's 16:9 picture, by its public path. */
export const THUMBNAIL_BACKGROUND_PATH_RE = /^\/blog\/cover\/g\/[0-9a-f]{64}-1280x720\.png$/;

export const ThumbnailBackgroundRefSchema = z.object({
  path: z.string().regex(THUMBNAIL_BACKGROUND_PATH_RE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1).max(BLOG_COVER_ASSET.maxBytes),
});
export type ThumbnailBackgroundRef = z.infer<typeof ThumbnailBackgroundRefSchema>;

export const RenderJobInputSchema = z.object({
  renderId: z.uuid(),
  attempt: z.number().int().min(1),
  /** The video script (validated again by the worker's renderer). */
  script: z.unknown(),
  options: z.object({
    label: z.string().max(200),
    coverName: z.string().max(120).nullable().optional(),
    /** The background of the generated thumbnail. Absent: the plain template, as before. */
    thumbnailBackground: ThumbnailBackgroundRefSchema.nullable().optional(),
  }),
});
export type RenderJobInput = z.infer<typeof RenderJobInputSchema>;

export const RenderHeartbeatRequestSchema = z.object({
  attempt: z.number().int().min(1),
  encoder: z.enum(RENDER_WORKER_ENCODERS).optional(),
  encoderReason: Reason.nullable().optional(),
});
export type RenderHeartbeatRequest = z.infer<typeof RenderHeartbeatRequestSchema>;

export const RenderCompleteRequestSchema = z.object({
  attempt: z.number().int().min(1),
  bytes: z.number().int().min(0),
  artifacts: z.record(
    z.string(),
    z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(0) }),
  ),
  /** What this render used (`cpu_fallback` when NVENC failed during it). */
  encoder: z.enum(RENDER_USED_ENCODERS).optional(),
  /** Why NVENC failed, with `cpu_fallback`. */
  encoderReason: Reason.nullable().optional(),
});
export type RenderCompleteRequest = z.infer<typeof RenderCompleteRequestSchema>;

export const RenderFailRequestSchema = z.object({
  attempt: z.number().int().min(1),
  message: z.string().max(480),
});
export type RenderFailRequest = z.infer<typeof RenderFailRequestSchema>;

/** One render worker as the Render workers card and the video status show it. */
export const RenderWorkerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  lastSeenAt: z.iso.datetime().nullable(),
  lastIp: z.string().nullable(),
  version: z.string().nullable(),
  encoder: z.enum(RENDER_WORKER_ENCODERS).nullable(),
  encoderReason: z.string().nullable(),
  /** A warning badge: the worker renders on the CPU (no NVENC, or it fell back at run time). */
  warning: z.boolean(),
});
export type RenderWorker = z.infer<typeof RenderWorkerSchema>;

export const RenderWorkerListSchema = z.object({ workers: z.array(RenderWorkerSchema) });
export type RenderWorkerList = z.infer<typeof RenderWorkerListSchema>;

export const AddRenderWorkerRequestSchema = z.object({ name: z.string().trim().min(1).max(80) });
export type AddRenderWorkerRequest = z.infer<typeof AddRenderWorkerRequestSchema>;

/** The answer to adding a worker: the token, shown once and never again. */
export const AddRenderWorkerResponseSchema = z.object({ worker: RenderWorkerSchema, token: z.string() });
export type AddRenderWorkerResponse = z.infer<typeof AddRenderWorkerResponseSchema>;

/** The health entry of a render worker in the video status (`renderWorkers`). */
export const RenderWorkerHealthSchema = z.object({
  name: z.string(),
  encoder: z.enum(RENDER_WORKER_ENCODERS).nullable(),
  reason: z.string().nullable(),
  lastSeen: z.iso.datetime().nullable(),
  warning: z.boolean(),
});
export type RenderWorkerHealth = z.infer<typeof RenderWorkerHealthSchema>;

// ---- Image jobs (generated cover backgrounds): a queue of their own, never a kind of video render. Routes:
// `apps/server/src/routes/image-jobs.ts`; the database side: `apps/server/src/video/image-jobs.ts`.

/** A claim holds an image job this long; every heartbeat extends it (never past IMAGE_JOB_ATTEMPT_MAX_MS from the claim). */
export const IMAGE_JOB_LEASE_MS = 2 * 60_000;
/** The worker heartbeats this often while it works on an image job (4 beats per lease). */
export const IMAGE_HEARTBEAT_MS = 30_000;
/** Hard limit of one attempt, from its claim: after this, heartbeats are refused and the attempt times out. */
export const IMAGE_JOB_ATTEMPT_MAX_MS = 6 * 60_000;
/** Attempts per job (one retry); after the last one the job has failed for good and the stock cover stays. */
export const IMAGE_JOB_MAX_ATTEMPTS = 2;
/** A failed attempt waits this long before the job may be claimed again. */
export const IMAGE_JOB_RETRY_WAIT_MS = 60_000;
/** A job nobody claims within this time expires (no worker: the post keeps its stock cover; log line only). */
export const IMAGE_JOB_QUEUE_TTL_MS = 24 * 3_600_000;
/** After a weight refusal the job waits this long (the attempt does not count). */
export const IMAGE_WEIGHTS_WAIT_MS = 15 * 60_000;
/** Upload links of one claim are valid this long (longer than an attempt can run). */
export const IMAGE_UPLOAD_URL_TTL_MS = 10 * 60_000;
/** Candidates per job: the job asks for `default`; complete accepts min..(the job's count). */
export const IMAGE_JOB_CANDIDATES = { min: 3, max: 4, default: 4 } as const;
/** Final job failures in a row that raise one Desk item. */
export const IMAGE_JOB_FAILURE_STREAK = 3;
/** A candidate file: c<n>-<size>.png, n = 1..4 (c1 is the auto-picked one). */
export const IMAGE_CANDIDATE_FILE_RE = /^c([1-4])-(1200x630|1080x1080|1280x720)\.png$/;

export const ImageClaimRequestSchema = z.object({
  /** The worker's application version (an outdated worker gets 409 worker_outdated, as for video). */
  version: z.string().max(60).nullable(),
});
export type ImageClaimRequest = z.infer<typeof ImageClaimRequestSchema>;

export const ImageJobInputSchema = z.object({
  /** What to show (no text in the picture). Built by the server. */
  prompt: z.string().min(1).max(2000),
  /** Style name stored on the post ('brand'). */
  style: z.string().min(1).max(100),
  /** The style words the worker appends to the prompt. */
  stylePrompt: z.string().max(600),
  /** For models that take one (SDXL); FLUX schnell ignores it. */
  negativePrompt: z.string().max(600),
  candidates: z.number().int().min(IMAGE_JOB_CANDIDATES.min).max(IMAGE_JOB_CANDIDATES.max),
  /** The PNG sizes each candidate is uploaded in (BLOG_COVER_SIZES). */
  sizes: z.array(z.string()),
});
export type ImageJobInput = z.infer<typeof ImageJobInputSchema>;

export const ImageClaimResponseSchema = z.object({
  jobId: z.uuid(),
  attempt: z.number().int().min(1),
  leaseUntil: z.iso.datetime(),
  heartbeatMs: z.number().int(),
  input: ImageJobInputSchema,
  /** Server-relative signed upload link per candidate file name (c1-1200x630.png ...). */
  uploadUrls: z.record(z.string(), z.string().startsWith('/')),
});
export type ImageClaimResponse = z.infer<typeof ImageClaimResponseSchema>;

export const ImageHeartbeatRequestSchema = z.object({ attempt: z.number().int().min(1) });
export type ImageHeartbeatRequest = z.infer<typeof ImageHeartbeatRequestSchema>;

export const ImageCompleteRequestSchema = z.object({
  attempt: z.number().int().min(1),
  files: z.record(
    z.string(),
    z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(1) }),
  ),
});
export type ImageCompleteRequest = z.infer<typeof ImageCompleteRequestSchema>;

export const IMAGE_FAIL_REASONS = ['error', 'weights_refused'] as const;
export type ImageFailReason = (typeof IMAGE_FAIL_REASONS)[number];

export const ImageFailRequestSchema = z
  .object({
    attempt: z.number().int().min(1),
    message: z.string().max(480),
    reason: z.enum(IMAGE_FAIL_REASONS).default('error'),
    /** With weights_refused: which weight file and which approved version did not match. Plain names, no paths. */
    weights: z
      .object({
        file: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
        version: z.string().regex(/^[A-Za-z0-9._+-]{1,60}$/),
      })
      .optional(),
  })
  .refine((b) => b.reason !== 'weights_refused' || b.weights, {
    message: 'weights is required with weights_refused',
    path: ['weights'],
  });
export type ImageFailRequest = z.infer<typeof ImageFailRequestSchema>;

/** Desk subkinds of image jobs (platform organisation desk). */
export const IMAGE_DESK_SUBKIND = {
  failing: 'image_jobs_failing',
  weightsRefused: 'image_weights_refused',
} as const;

// ---- Composition jobs (branded blog covers): the headline, kicker and brand mark over a post's generated background,
// made by a render worker with a browser. One row per post (the claim, the lease and the backoff). Routes:
// `apps/server/src/routes/composition-jobs.ts`; the database side: `apps/server/src/video/composition-jobs.ts`.

/** A claim holds a composition job this long; every heartbeat extends it (never past COMPOSITION_JOB_ATTEMPT_MAX_MS). */
export const COMPOSITION_JOB_LEASE_MS = 2 * 60_000;
/** The worker heartbeats this often while it composes (4 beats per lease). */
export const COMPOSITION_HEARTBEAT_MS = 30_000;
/** Hard limit of one attempt, from its claim: after this, heartbeats are refused and the attempt times out. */
export const COMPOSITION_JOB_ATTEMPT_MAX_MS = 6 * 60_000;
/** The background link and the upload links of one claim are valid this long. */
export const COMPOSITION_URL_TTL_MS = 10 * 60_000;
/** Failed tries in a row for one title and background before composition waits COMPOSITION_BACKOFF_MS. */
export const COMPOSITION_MAX_TRIES = 3;
/** The wait after COMPOSITION_MAX_TRIES failures in a row. */
export const COMPOSITION_BACKOFF_MS = 3_600_000;
/** Every composition upload lives under this path, and nothing else does (the edge gives it a larger body limit). */
export const COMPOSITION_UPLOAD_PREFIX = '/api/render/composition-uploads/';
/** A composed file: composed-<size>.png, one per cover size. */
export const COMPOSITION_FILE_RE = /^composed-(1200x630|1080x1080|1280x720)\.png$/;
/** The file name of one composed size. */
export const compositionFileName = (size: string) => `composed-${size}.png`;

export const CompositionClaimRequestSchema = z.object({
  /** The worker's application version (an outdated worker gets 409 worker_outdated, as for video and images). */
  version: z.string().max(60).nullable(),
});
export type CompositionClaimRequest = z.infer<typeof CompositionClaimRequestSchema>;

export const CompositionJobInputSchema = z.object({
  /** The post title, in full. */
  headline: z.string().min(1).max(200),
  /** The line above the headline ('New article'). */
  kicker: z.string().min(1).max(60),
  /** The post's event stream version at claim time (informational: the server records with its own copy). */
  streamVersion: z.number().int().min(0),
  background: z.object({
    /** Server-relative signed GET link of the 1280x720 background, bound to this job and attempt. */
    url: z.string().startsWith('/'),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().min(1).max(BLOG_COVER_ASSET.maxBytes),
  }),
  /** The PNG sizes to upload (BLOG_COVER_SIZES). */
  sizes: z.array(z.string()),
});
export type CompositionJobInput = z.infer<typeof CompositionJobInputSchema>;

export const CompositionClaimResponseSchema = z.object({
  jobId: z.uuid(),
  attempt: z.number().int().min(1),
  leaseUntil: z.iso.datetime(),
  heartbeatMs: z.number().int(),
  input: CompositionJobInputSchema,
  /** Server-relative signed upload link per file name (composed-1200x630.png ...). */
  uploadUrls: z.record(z.string(), z.string().startsWith('/')),
});
export type CompositionClaimResponse = z.infer<typeof CompositionClaimResponseSchema>;

export const CompositionHeartbeatRequestSchema = z.object({ attempt: z.number().int().min(1) });
export type CompositionHeartbeatRequest = z.infer<typeof CompositionHeartbeatRequestSchema>;

export const CompositionCompleteRequestSchema = z.object({
  attempt: z.number().int().min(1),
  files: z.record(
    z.string(),
    z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(1) }),
  ),
});
export type CompositionCompleteRequest = z.infer<typeof CompositionCompleteRequestSchema>;

export const CompositionFailRequestSchema = z.object({
  attempt: z.number().int().min(1),
  message: z.string().max(480),
});
export type CompositionFailRequest = z.infer<typeof CompositionFailRequestSchema>;
