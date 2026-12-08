# GWP-149: Send the 1080x1080 composed image to Instagram (Reel cover of the article's Short)

> Revised after GWP-148 landed (assumption review, 2026-12-08). Changed: 4.2 (where the composed key is read), 4.6
> (DTO follows GWP-148's `youtubeThumbnailUrl` pattern), 4.7 (placement beside GWP-148's YouTube figure), new 4.9
> (GWP-148's blog review copy and comments that say the square is "not posted"), section 6 (results of the check).
> Everything else is as designed.

## 1. The question

The composition (GWP-147, landed) renders a 1080x1080 square of every article's composed image. GWP-148 (landed)
records the composed image on the article and uses the 1200x630 and 1280x720 sizes. This card sends the square to
Instagram. Posts without a composed image must publish to Instagram exactly as today.

The card assumed that some post is published to Instagram as a still image. That is not true today:

- Instagram is only a **video** destination. The Shorts you schedule go out as Reels
  (`apps/server/src/video/destinations.ts` `postToInstagram`: `media_type=REELS`, `upload_type=resumable`, chunked
  rupload). `SocialPanel.tsx` says so: "YouTube, Instagram and TikTok are only for the videos and Shorts you schedule".
- Article shares (`apps/server/src/commands/social.ts` `createMissingShares` / `socialTick`) go to Facebook, LinkedIn, X
  and Bluesky only.

**Owner decision (2026-12-08, ledger 661268ef):** option B. *No new Instagram post: the square becomes the cover of the
Reel of the article's Short. The Reels tab shows only its centre strip (headline cut); the feed shows the whole
square.*

## 2. Findings

### 2.1 What Meta needs for a Reel cover (IG User Media reference)

- `cover_url` on the container call (`POST /{ig-user-id}/media`, `media_type=REELS`). It is accepted together with
  `upload_type=resumable`, so the GWP-110 upload path stays as it is: the cover is one more form field on the container
  call. The video bytes still go through `ruploadChunked`.
- **JPEG only**, at most 8 MB, sRGB. Meta's content-publishing guide: "JPEG is the only image format supported".
  Third-party reports say a PNG is refused with a format error (36001/2207005). The composed images are PNG, so a JPEG
  copy is needed.
- Meta **fetches the URL itself** ("the image must be on a public server").
- Not 9:16: Meta uses the centre 9:16 strip for the Reels tab and the centre 1:1 square for the feed share
  (`share_to_feed=true` is already sent). The owner accepted this.
- `cover_url` wins over `thumb_offset`; we send no `thumb_offset` today.

### 2.2 What the code has (after GWP-147 and GWP-148)

- `blog_cover_assets` (migration 3040): operational table, PNG bytes per `(asset_key, size)`, sizes `1200x630`,
  `1080x1080`, `1280x720`. It is not in the event log and is not a projection. GWP-148's `recordComposedCover` stores
  the three composed sizes here under their own content-hash key (`storeCoverAsset`).
- The composed image of a post is the jsonb column **`blog_posts.cover_composed`** (migration
  `3041_blog_cover_composed.sql`, `BlogComposedCover` = `{ assetKey, backgroundKey, title, ... }`), written only by the
  event `BlogPostCoverComposed` (projection `projections/blog.ts`). It is NOT inside `content.coverImage`. Every reader
  goes through `coverRefOf(row)` in `commands/blog.ts`, which returns `content.coverImage` plus
  `composed: { assetKey }` when the column is set. A title change clears it (`composedClearedByTitle`).
- `GET /blog/cover/g/<64hex>-<size>.png` (`routes/blog-public.ts` ~296): public, content-addressed, `immutable`,
  nosniff, `default-src 'none'; sandbox`. The file name is parsed only by `parseCoverAssetFile` (regex
  `BLOG_COVER_ASSET_FILE_RE` in `packages/shared/src/blog/constants.ts`).
- `blog/cover.ts`: `CoverRef` (with `composed`), `coverUrl()`, `socialCoverSize('instagram') === '1080x1080'`,
  `imageForNetwork(origin, cover, target)` ("THE choice of picture per network"; its `instagram` case returns
  `source: 'video'` with the comment "the square image is made and stored, not sent"), and `squareImageUrl()`
  ("stored, shown to the owner, not posted anywhere yet").
- `video/compose.ts` `youtubeThumbnail(ctx, post, renderThumb)`: the per-post pattern this card mirrors (reads
  `SELECT content, cover_composed FROM blog_posts WHERE slug=$1`, then `coverRefOf`, then `readCoverAsset`).
- `commands/video-posts.ts` `brandedThumbnails(ctx, ps)` (~574): the batch pattern for the DTO list (long article videos
  -> `youtubeThumbnailUrl`, spread into the DTO only when present). `VideoReview.tsx` (~315) shows it as
  `<figure data-testid="video-youtube-thumbnail">`.
- `apps/web/src/components/blog/NetworkImages.tsx` (blog review screen, GWP-148): the Instagram section says "Gets the
  video only. The square picture is ready but not posted yet." and shows `post.squareImageUrl`.
- `packages/video` `renderComposition` writes `composed-1080x1080.png` (Chromium screenshot, PNG only).
- The signed temporary URL for TikTok (`video/media-url.ts`) shows how the server serves bytes that a network pulls.
- Video share state lives in `social_shares.detail` (operational: `dest`, `igFallback`, `fileRejection`,
  `metaDiagnosis`). An owner retry (`video-posts.ts` ~1545) drops only `dest` (and `igFallback` after a failed
  transcode). Other keys survive.
- An article video has `kind='article'` and `ref=<blog slug>`; its Short has `format='short'` (unique
  `(kind, ref, format)`). `VIDEO_KINDS = ['article', 'release', 'tutorial']`; only `article` refs a `blog_posts` row,
  and only `blog_posts` rows are composed. Long videos cannot go to Instagram (schedule schema: "long videos go to
  YouTube only").
- No PNG or JPEG library is in the server or the lockfile. Chromium exists only in the render worker. The publisher's
  ffmpeg is a minimal build, so PNG decode and MJPEG encode in it are not guaranteed.

## 3. Options compared

### 3.1 Where the JPEG comes from

| Option | For | Against |
|---|---|---|
| **J1. Server encodes on request (pure JS: `pngjs` decode + `jpeg-js` encode), served at `/blog/cover/g/<key>-1080x1080.jpg`** | Self-contained in this card. Runs in every deployment and in unit tests (no binaries). Public, content-addressed and immutable like the PNG, with no expiry window for Meta. Shows nothing new: the same pixels are already public as PNG. | Two small pure-JS dependencies. About 0.1 to 0.3 s CPU per encode, so an in-memory cache is needed. |
| J2. Chromium also screenshots the square as JPEG at composition time | Best quality, single encode, no dependency. | Changes GWP-148's worker hand-over and storage (a 4th file, a size the `blog_cover_assets` CHECK refuses), plus a backfill for squares composed before this card. |
| J3. Publish worker converts with ffmpeg | No new npm dependency. | Its ffmpeg is a minimal build (PNG decoder, MJPEG encoder and image2 muxer are not guaranteed). A cloud-repo change. |

**Choice: J1.** If the security review refuses the new dependencies, fall back to J2 (section 7).

### 3.2 Which URL Meta fetches

| Option | Choice |
|---|---|
| Signed temporary URL like TikTok's (`/api/public/video-media/...`) | No. A 2-hour expiry is a risk if Meta fetches the cover late in processing, and a signature adds nothing because the image is already public as PNG. |
| **Public content-addressed `.jpg` beside the `.png`** | **Yes.** |

### 3.3 When Instagram refuses

Meta cannot tell us reliably whether the cover or the video caused a container or processing error. Rule:

- The share fails as today: `failed`, `SocialShareFailed`, never `sent`, and the Meta diagnosis is kept.
- If a cover was sent and the failure is a non-auth, non-retry error at stage `container` or `processing`, the cover
  is marked `refused`. The message says in plain words that the owner's **Retry** posts the Reel without the cover.
- Upload-stage `file` errors (`ProcessingFailedError` on the video bytes) do not touch the cover. The Reels-file logic
  stays exactly as it is.

## 4. Design

### 4.1 Data model (no new events, no event changes)

- `social_shares.detail.igCover` (operational, Instagram video shares only):
  ```ts
  type IgCover = { assetKey: string; status: 'sent' | 'refused'; at: string; error: string | null };
  ```
  It is written when a new container is about to be made with a cover. An owner retry keeps it, because the retry
  SQL drops only `dest`.
- Projections and events are unchanged. Old posts and shares have no `igCover`, so they render and replay as today.

### 4.2 New module `apps/server/src/video/instagram-cover.ts` (revised: GWP-148's column)

The composed key is read in ONE place. Add to `blog/cover.ts` (beside `squareImageUrl`, which should use it too):

```ts
/** The composed (branded) image's asset key, or null. THE reader of a post's composed key. */
export const composedKeyOf = (cover: CoverRef): string | null =>
  validKey(cover.composed?.assetKey) ? (cover.composed?.assetKey as string) : null;
```

```ts
// video/instagram-cover.ts
/** The composed square of the article behind an article Short, or null (then the Reel goes out exactly as today). */
export async function instagramCoverKey(ctx: Ctx, post: Row): Promise<string | null> {
  if (post.kind !== 'article' || post.format !== 'short' || isLibraryRef(post.ref)) return null;
  const b = await one(ctx.pool, 'SELECT content, cover_composed FROM blog_posts WHERE slug=$1', [post.ref]);
  const key = b ? composedKeyOf(coverRefOf(b)) : null;
  if (!key) return null;
  const has = await one(ctx.pool,
    `SELECT 1 FROM blog_cover_assets WHERE asset_key=$1 AND size='1080x1080'`, [key]);
  return has ? key : null;
}
/** Batch form for the DTO list: Map<videoPostId, assetKey> (article Shorts only), like brandedThumbnails. */
export async function instagramCoverKeys(ctx: Ctx, posts: Row[]): Promise<Map<string, string>>;
export const instagramCoverJpegUrl = (origin: string, key: string) => `${origin}/blog/cover/g/${key}-1080x1080.jpg`;
export const instagramCoverPreviewPath = (key: string) => `/blog/cover/g/${key}-1080x1080.png`;
export function readIgCover(detail: unknown): IgCover | undefined; // zod-parsed, like readIgFallback
```

- `instagramCoverKeys`: filter `kind === 'article' && format === 'short' && !library`, then
  `SELECT slug, content, cover_composed FROM blog_posts WHERE cover_composed IS NOT NULL AND slug = ANY($1::text[])`
  (the same query shape as `brandedThumbnails`), then `composedKeyOf(coverRefOf(b))`, then one
  `SELECT asset_key FROM blog_cover_assets WHERE size='1080x1080' AND asset_key = ANY($1::text[])`.
- Do not route this through `imageForNetwork(…, 'instagram')`: that target means "what the network gets as a picture of
  its own", and Instagram still gets the video (see 4.9).

### 4.3 JPEG route (`routes/blog-public.ts`, the existing `/blog/cover/g/*` handler)

- Extend the handler rather than adding a second wildcard. Add a separate parser,
  `parseCoverJpegFile(file)` with `^([0-9a-f]{64})-1080x1080\.jpg$`, in `blog/cover.ts`. Only the square gets a
  JPEG. Every other `.jpg` answers 404, and the PNG branch stays byte-for-byte the same. Suggested shape: try
  `parseCoverAssetFile` first exactly as today; only if it returns null try `parseCoverJpegFile`; otherwise 404.
- Bytes: `readCoverAsset(ctx, key, '1080x1080')`, then `pngToJpeg(png)` in a new `blog/cover-jpeg.ts`:
  ```ts
  import { PNG } from 'pngjs';
  import jpeg from 'jpeg-js';
  export function pngToJpeg(png: Buffer, quality = 90): Buffer {
    const img = PNG.sync.read(png); // RGBA 8-bit; the composition is opaque
    if (img.width !== 1080 || img.height !== 1080) throw new Error('unexpected cover size');
    return jpeg.encode({ data: img.data, width: img.width, height: img.height }, quality).data;
  }
  ```
  Use a small LRU of 4 entries keyed by asset key, so repeated fetches by Meta or crawlers encode once. If the
  encode throws, log it and answer 404 (never a 500 with details).
- Headers as for the PNG: `public, max-age=31536000, immutable`, `etag "<key>-1080x1080-jpg"`, nosniff,
  `default-src 'none'; sandbox`, `inline`, `image/jpeg`.
- Dependencies (`apps/server`): `aom devops install pnpm add jpeg-js pngjs` and `add @types/pngjs --dev` (filter
  `@aom/server`). Both are pure JS with no install scripts. jpeg-js 0.4.4 has its decoder advisories fixed, and we
  only encode our own content-addressed bytes. Commit `package.json` and the lockfile. (The test helper
  `apps/server/test/helpers/png.ts` makes small PNGs; a 1080x1080 test PNG can be built the same way or with `pngjs`.)

### 4.4 `destinations.ts` `postToInstagram` (the only change in the Reels path)

- `DestinationPayload` gets `instagramCoverUrl?: string` (Instagram only).
- Container body: add `cover_url` **only when it is set**:
  ```ts
  const form = new URLSearchParams({ media_type: 'REELS', upload_type: 'resumable', caption: p.text,
    share_to_feed: 'true', access_token: token });
  if (p.instagramCoverUrl) form.set('cover_url', p.instagramCoverUrl);
  ```
  Without it the request is identical to today's (same keys, same order).
- Nothing else changes: upload, status polling, publish, `instagramError`, `metaDiagnosis`.

### 4.5 `sweep.ts` `runDestination` (Instagram branch)

Before building the payload, and only when `network === 'instagram'` and **no container exists yet**
(`!state.igContainer`):

```ts
const key = await (deps.instagramCoverKey ?? instagramCoverKey)(ctx, post);
const prev = readIgCover(detail);
const useCover = key && !(prev?.status === 'refused' && prev.assetKey === key);
if (useCover) detail.igCover = { assetKey: key, status: 'sent', at: now.toISOString(), error: null };
// payload: ...(useCover ? { instagramCoverUrl: instagramCoverJpegUrl(ctx.config.publicOrigin, key) } : {})
```

- When a container already exists, the cover in it is whatever was recorded. Do not recompute it.
- `detail.igCover` is persisted by the first `save()` or by the final `setShare` (they already write `detail`).
- In the `catch`, after the existing `metaDiagnosis` handling and before the generic `fail`: if
  `detail.igCover?.status === 'sent'` and `kind` is `final` and `diag?.stage` is `container` or `processing`, then
  set `detail.igCover = { ...igCover, status: 'refused', error: message }` and use this message:
  `Instagram did not post the Reel with its cover image: <meta message or error>. Use Retry to post it without the
  cover image.` (cut to 480). Keep `fail(..., alert=true)` as for other final Instagram errors. The `file` branch,
  the `auth` branch and the `retry` back-off stay as they are.
- Because `fail()` writes only `status`/`error` when no rejection is given, write `detail` (with `igCover` and
  `metaDiagnosis`) in that path too, e.g. `setShare('detail=$4::jsonb', ...)` before `fail`. Check that
  `metaDiagnosis` is persisted the same way it is today.
- On success the share is `sent` as today and `detail.igCover.status` stays `sent`.
- GWP-148 also edited `sweep.ts` (the YouTube thumbnail via `youtubeThumbnail`); leave that path alone.

### 4.6 Shared schema and DTO (`packages/shared/src/video/post.ts`, `commands/video-posts.ts`) (revised: GWP-148 pattern)

- `VideoPostSchema`: `instagramCoverUrl: z.string().nullable().optional()` beside GWP-148's `youtubeThumbnailUrl`, with
  the same doc-comment style. The value is the preview PNG path (`instagramCoverPreviewPath(key)`). In `toDtos`, call
  `instagramCoverKeys(ctx, ps)` next to `brandedThumbnails` and spread it only when present
  (`...(covers.has(p.id) ? { instagramCoverUrl: … } : {})`), so every other video's JSON is unchanged. `getVideoPost`
  goes through `toDtos`, so no separate single lookup is needed.
- `VideoShareSchema`: `cover: z.object({ status: z.enum(['sent', 'refused']), error: z.string().nullable() }).nullish()`.
  It comes from `readIgCover(s.detail)` for Instagram shares only (spread only when present).
- Both are optional, so old clients and payloads stay valid.

### 4.7 Approval screen (`apps/web/src/components/video/VideoReview.tsx`) (revised: placement)

- Next to GWP-148's `video-youtube-thumbnail` figure (~315), with the same markup style. A post never has both (that one
  is for long videos, this one for Shorts):
  ```tsx
  {post.instagramCoverUrl && SQUARE_PREVIEW_RE.test(post.instagramCoverUrl) && (
    <figure className="mt-2 flex items-center gap-3" data-testid="video-instagram-cover">
      <img src={post.instagramCoverUrl} alt="The article's branded picture, the Instagram Reel cover"
           width={108} height={108} className="rounded-card border border-border" />
      <figcaption className="text-sm text-muted">Instagram Reel cover: the article's branded picture. The feed
        shows the whole square; the Reels tab shows its centre strip.</figcaption>
    </figure>
  )}
  ```
  `SQUARE_PREVIEW_RE = /^\/blog\/cover\/g\/[0-9a-f]{64}-1080x1080\.png$/` (defence in depth).
- In the share list (`video-shares`), for Instagram: `cover image: sent`, or
  `posted without the cover image (Instagram refused it)` when `refused` (the error is already shown).
- Without `instagramCoverUrl` nothing is rendered, so the screen is exactly as today.

### 4.8 Docs

- `docs/BLOG-API.md` (Instagram / YouTube section): one paragraph on the Reel cover, the `.jpg` route, and the retry
  without the cover.

### 4.9 GWP-148 text that this card makes untrue (new)

GWP-148 tells the owner the square is "not posted". After this card it is the cover of the article's Short on
Instagram, so update the wording (no behaviour change):

- `apps/web/src/components/blog/NetworkImages.tsx`, Instagram section: keep "Gets the video only." when there is no
  square. When `post.squareImageUrl` is set, replace " The square picture is ready but not posted yet." with
  " When the article's Short goes to Instagram, this square picture is the Reel's cover." Update
  `apps/web/src/test/network-images.test.tsx` if it asserts the old sentence.
- `apps/server/src/blog/cover.ts`: the comments on the `instagram` case of `imageForNetwork` ("the square image is made
  and stored, not sent") and on `squareImageUrl` ("not posted anywhere yet") now say the square is used as the Reel
  cover of the article's Short (see `video/instagram-cover.ts`). Keep `imageForNetwork('instagram')` returning
  `source: 'video'`: Instagram still gets the video, so `coverImages` on the blog DTO stays unchanged.

## 5. Acceptance criteria mapping

| Criterion | Design | Test |
|---|---|---|
| Publishing a post with a composed image to Instagram sends the 1080x1080 image | 4.2, 4.3, 4.4, 4.5 | `video-destinations.test.ts`: the container body has `cover_url` when set. `video-sweep` test with a fake `videoDestinations`: an article Short whose article has `cover_composed` (record it via `recordComposedCover`, as `blog-composed-cover.test.ts` does) gets `instagramCoverUrl = <origin>/blog/cover/g/<key>-1080x1080.jpg` and `detail.igCover.status='sent'`. Route test: `.jpg` answers 200 `image/jpeg`, starts with `FFD8`, decodes (jpeg-js) to 1080x1080. Unknown key and `-1200x630.jpg` answer 404. The `.png` is unchanged. |
| A post without a composed image is published exactly as before | 4.4 (field only when set), 4.5 (null key, no change) | Destination test: the body without a cover equals today's params exactly. Sweep tests: a release Short, an article Short without a composed image (and one whose composed image was cleared by a title change), and a library post have payloads without the key, and their `detail` has no `igCover`. Existing Instagram tests pass unchanged. |
| The approval screen shows the 1080x1080 image for Instagram | 4.6, 4.7 | Web test (`video-panel.test.tsx`, next to GWP-148's YouTube thumbnail test): the image and caption show when `instagramCoverUrl` is set and are absent otherwise; a bad `src` is not rendered. DTO test: absent for long, release, library and no-composed posts. |
| A failed upload shows a plain-language error and does not mark the post published | 4.5 catch rule | Fake client throws `DestinationError('final', ...)` with diagnosis stage `container`: the share is `failed`, not `sent`, `SocialShareFailed` is appended, the error has the plain sentence, `cover.status='refused'`, and the Meta diagnosis is kept. Owner retry, then a payload without `instagramCoverUrl`. An upload `file` error with a cover leaves `igCover` `sent` and follows the existing rejection path. |
| Security review clean | 4.3 headers, parser and LRU; no URL input reaches SQL other than as a validated 64-hex parameter; the JPEG holds the same pixels as the already-public PNG; the img `src` is validated | Route tests for path traversal and odd names (`../`, uppercase hex, `.JPG`, extra suffix) answer 404. |

## 6. Assumptions about GWP-148, checked against the landed code (2026-12-08)

1. **Holds.** Composed images are PNGs in `blog_cover_assets` under their own content-hash key
   (`recordComposedCover` -> `storeCoverAsset`), read by `readCoverAsset`, served by `/blog/cover/g/<key>-<size>.png`.
2. **Did not hold.** The composed image is not inside `content.coverImage`; it is the jsonb column
   `blog_posts.cover_composed`, set by the new event `BlogPostCoverComposed` and read through `coverRefOf(row)`.
   Changed: 4.2 (`composedKeyOf(coverRefOf(row))`, query selects `cover_composed`), 4.6 (batch query like
   `brandedThumbnails`).
3. **Holds.** Only `blog_posts` rows are composed; among video kinds only `article` refs a blog post.
4. **Holds in substance, with copy to update.** GWP-148 does not change `postToInstagram`, creates no Instagram shares
   for articles and shows no Instagram image on the video review screen (it shows the YouTube thumbnail there, which
   4.6/4.7 now mirror). It does show the square on the blog review screen with the text "not posted yet", and
   `cover.ts` comments say the same; 4.9 updates that wording. Nothing is duplicated, nothing is dropped.

## 7. Risks

- **Meta refuses a 1:1 cover or crops it badly.** The owner accepted the centre strip in the Reels tab. The devbox
  check confirms the feed shows the full square.
- **Wrongly blaming the cover.** A container or processing error unrelated to the cover marks it refused, and the
  retry goes without it. This is acceptable: the post is never marked published, the message is honest, and a new
  composed image (new key) is tried again.
- **Late fetch by Meta.** The URL does not expire (public, immutable), so there is no TTL risk.
- **Composed image cleared after the container was made** (title change). The `.jpg` URL is content-addressed and the
  asset rows are never deleted, so Meta can still fetch it; the next new container uses the new key or none.
- **CPU on the public `.jpg` route.** Only existing keys reach the encoder, plus a 4-entry LRU and `immutable`
  (CDN-cached).
- **Dependency review** (`jpeg-js`, `pngjs`). If refused, fall back to J2: an optional `type: 'jpeg'` on `PngJob`
  in `packages/video/src/browser.ts` (Playwright `screenshot({ type: 'jpeg', quality: 90 })`), a JPEG of the square
  in composeNext, and a derived-JPEG table.

## 8. Test plan

- Unit tests as in section 5 (server: destinations, sweep, route, DTO; web: VideoReview, NetworkImages). Integration
  and E2E suites are left to the testers.
- Devbox: an article with a composed image and its Short scheduled to a test Instagram account. Check that the Reel's
  cover in the feed is the square and that the Reels tab shows its centre strip. Then a Short of a release: no cover,
  as before.

## 9. Out of scope

- Photo posts of articles on Instagram (owner chose B).
- A 9:16 composition size.
- Covers for releases and tutorials.
