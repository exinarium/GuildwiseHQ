import { z } from 'zod';
import { ArtDirectionSchema } from '../blog/art-direction.ts';
import { BLOG_COVER_ASSET_KEY_RE, BLOG_COVER_KEYS } from '../blog/constants.ts';
import { IsoTime } from './common.ts';

/**
 * The cover picker of the platform blog editor and the video review (super admin only): the generated pictures of a
 * post, the one in use, the requests for new pictures and their status. No internal id, job error or model name.
 */

export const COVER_REQUEST_STATUSES = ['queued', 'generating', 'ready', 'failed'] as const;
export type CoverRequestStatus = (typeof COVER_REQUEST_STATUSES)[number];
/** Candidates the panel lists at most (the ones in use and parked first, then the newest requests). */
export const COVER_PANEL_MAX = 16;
/** Requests the panel lists at most (newest first). */
export const COVER_REQUESTS_MAX = 10;

export const CoverCandidateSchema = z.object({
  /** Sent back on choose; never shown as text. */
  assetKey: z.string().regex(BLOG_COVER_ASSET_KEY_RE),
  previewUrl: z.string(),
});
export type CoverCandidate = z.infer<typeof CoverCandidateSchema>;

export const CoverRequestSchema = z.object({
  status: z.enum(COVER_REQUEST_STATUSES),
  requestedAt: IsoTime,
  finishedAt: IsoTime.nullable(),
  /** The brief of a request made from the panel (Try again sends it again); null for automatic requests. */
  brief: ArtDirectionSchema.nullable(),
  /** Pictures this request added (ready only). */
  added: z.number().int(),
});
export type CoverRequest = z.infer<typeof CoverRequestSchema>;

export const CoverInUseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('generated'), assetKey: z.string() }),
  /** Blog: a stock cover key; video: 'template' (the plain thumbnail). */
  z.object({ kind: z.literal('stock'), key: z.string() }),
]);

export const CoverStateSchema = z.object({
  inUse: CoverInUseSchema,
  /** Blog: the post's stock cover key; video: 'template'. */
  stockKey: z.string(),
  /** Blog: the cover description; video: null (thumbnails have no alt text). */
  alt: z.string().nullable(),
  /** The brief the Regenerate dialog starts from, or null. */
  brief: ArtDirectionSchema.nullable(),
  candidates: z.array(CoverCandidateSchema).max(COVER_PANEL_MAX),
  /** Newest first. */
  requests: z.array(CoverRequestSchema).max(COVER_REQUESTS_MAX),
  /** A request is queued or generating. */
  pending: z.boolean(),
  /** Video only: the title of the article whose pictures these are. */
  sharedWith: z.string().nullable(),
  /** Video only: the choice waits for a new render (the preview on screen still shows the old thumbnail). */
  rerenderNeeded: z.boolean(),
});
export type CoverState = z.infer<typeof CoverStateSchema>;

export const ChooseCoverRequestSchema = z.strictObject({
  assetKey: z.string().regex(BLOG_COVER_ASSET_KEY_RE),
});
export type ChooseCoverRequest = z.infer<typeof ChooseCoverRequestSchema>;

/** `brief` absent: the current brief (or one made from the post). The server checks it with `checkArtDirection`. */
export const RegenerateCoverRequestSchema = z.strictObject({
  brief: z.record(z.string(), z.unknown()).optional(),
});
export type RegenerateCoverRequest = z.infer<typeof RegenerateCoverRequestSchema>;

/**
 * "Suggest a picture": the hosted writer's answer, as the article editor reads it. The hosted contract also sends
 * `run` and `message`; the editor reads only `brief`. `null`: no usable suggestion.
 */
export const CoverBriefSuggestionSchema = z.object({ brief: ArtDirectionSchema.nullable() });
export type CoverBriefSuggestion = z.infer<typeof CoverBriefSuggestionSchema>;

/** Saves a picture brief on a hand-written article (the server checks it with the shared filter). */
export const SaveCoverBriefRequestSchema = z.strictObject({ brief: z.record(z.string(), z.unknown()) });
export type SaveCoverBriefRequest = z.infer<typeof SaveCoverBriefRequestSchema>;

/** Blog: the stock cover to use. */
export const StockCoverRequestSchema = z.strictObject({ key: z.enum(BLOG_COVER_KEYS) });
export type StockCoverRequest = z.infer<typeof StockCoverRequestSchema>;

/** Video: the plain template thumbnail (no body fields). */
export const TemplateThumbnailRequestSchema = z.strictObject({});
