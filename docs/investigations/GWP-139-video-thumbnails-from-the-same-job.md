# Video thumbnails from the same job

## Question

A long video post today gets a plain CSS thumbnail (`thumbnailHtml`, 1280x720 PNG) and the YouTube upload sets it with
`thumbnails.set`, after a `channels.list` check that skips the step when the channel is not phone-verified. How should
a video post get a **generated** thumbnail instead, built from the same image job and the same brand composition as the
blog covers, with:

- a title of at most 5 whole words (from the writer's brief),
- the plain template as the fallback whenever generation is off, missing or fails, without ever failing the render or
  the upload,
- the same image as the cover of the video's social posts that carry an image,
- one Desk notice (not one per video) when YouTube refuses custom thumbnails,
- no change for old posts (event-sourced rules)?

Owner update (Ada, 2026-12-08, authoritative over the card text): the channel is now verified. Drop the `channelMine`
pre-check in `sweep.ts` and call `thumbnails.set` directly. Only a real 403 `forbidden` raises one Desk notice per
channel, and that step is recorded as `skipped`, not `done`.

## Findings

### Where the thumbnail is made today

- `packages/video/src/render.ts:296-301` (`renderVideo`): for a long video, one `renderPngs([thumbnailJob(script, thumbPath)])`
  writes `<outDir>/thumb.png`. Shorts get no thumbnail (`artifacts.thumb = null`).
- `packages/video/src/jobs.ts:42-46`: `thumbnailJob` = `thumbnailHtml(script.title, KICKER[script.kind])` at `THUMB_SIZE`
  (1280x720). The composition card pins this HTML by hash, so the template path must stay byte-identical.
- Two callers render: the in-process worker (`apps/server/src/video/sweep.ts:290` `renderNext` → `defaultRender` →
  `renderScript`) and the remote GPU worker (`apps/server/src/video/remote-worker.ts:302` `runJob` → `renderScript`).
  The remote worker gets its input from `GET /api/render/jobs/:id/input` (`routes/render-jobs.ts:193-233`,
  `RenderJobInputSchema` in `packages/shared/src/video/render-jobs.ts:65`): `{renderId, attempt, script, options:{label, coverName?}}`.
  It uploads the artifacts named in `RENDER_ARTIFACT_NAMES` through signed links and `complete` maps each name to a key
  with `artifactKeyOf` (`commands/video-posts.ts:364-376`, `'thumb.png' → 'thumb'`).
- `apps/server/src/video/renders.ts` `coverImage(opts)` is **not** a social cover: it is the stock picture shown inside
  the video by an `image` scene of kind `cover`. The card's pointer to it for requirement 4 is a misread; it is untouched.
- `video_renders` and `social_shares` are operational tables (direct `UPDATE`s, not in `PROJECTION_TABLES`);
  `video_posts` is a projection.

### The YouTube step today

- `sweep.ts:683-692`: long video, `thumb` exists → `step('thumbnail', ...)`: `channelMine`; `verified === false` →
  warning "not phone-verified" and the step is marked **done** (the closure returns normally); else `setThumbnail`.
- `step()` (`sweep.ts:669-682`) turns a `YouTubeError` of kind `forbidden` into `steps[name] = 'skipped'` plus a warning,
  any other error retries the whole upload (finished steps stay done).
- `youtube.ts:142-151` `classify`: 403 → `retry` for quota reasons, `final` for `insufficientPermissions`, otherwise
  `forbidden`. `setThumbnail` (`:321`) always sends `content-type: image/png`.
- YouTube limits: `thumbnails.set` accepts JPEG or PNG up to **2 MB**.

### Generated covers and the image job (what exists, what is coming)

- On `development` (merged, GWP-134): `blog_cover_assets` (bytea) holds three PNGs per cover, `1200x630`, `1080x1080`,
  `1280x720`, under a content-hash key; a blog post points at one through `content.coverImage.generated.assetKey`
  (`BlogPostCoverChosen`); `readCoverAsset(ctx, key, size)`; public route `GET /blog/cover/g/<key>-<size>.png` serves
  any stored asset whatever the post status (decision recorded in that card). Each row also stores its `sha256`.
- Image job (GWP-144, queued): 3-4 **text-free backgrounds** per post, stored as cover assets, the first auto-picked
  as the post's `coverImage.generated`. Ledger (907c9556): writer posts and hand-written platform posts get a job.
- Composition (GWP-147, on its branch): `compositionHtml(size, {headline, kicker}, BackgroundImage | null)` with
  `size = 'video'` for 1280x720, `readBackground(file)` (sniffs PNG/JPEG/WebP, refuses anything else), `HEADLINE_MAX 90`,
  `KICKER_MAX 32`, and a `locked` `PngJob` (no JS, offline, every request aborted and counted); `renderPngs` returns
  `PngResult[]` with `blockedRequests`.
- Art-direction brief (GWP-140/141, not landed): an optional brief for blog posts and video posts. Nothing seen so far
  carries a short (5-word) title.
- Composed covers for blog pages (GWP-148, held): its design (§7) also proposed replacing the YouTube thumbnail of
  **article** videos with the blog post's composed 1280x720 at upload time. That overlaps this card; see "Overlap".

### Which posts reach which networks

- Video post kinds: `article` (`ref` = blog slug), `release` (`ref` = version), `tutorial` (`ref` = topic id or
  `lib:<slug>`).
- A long video's "social posts" are its optional **cross-post** (`social_posts` kind `video`, only for
  `kind = 'tutorial'`, `format = 'long'`, `createVideoCrossPost` in `video-posts.ts:2114`). It is shared by the blog
  share sweep (`commands/social.ts` `loadShareable`/`runShare`) to `facebook`, `linkedin`, `x`, `bluesky` with
  `imageUrl = /blog/cover/how-to.png` (via `coverUrl` on `development`).
- Of those, only **Bluesky** (external embed `thumb`, `uploadBlob`, max 1,000,000 bytes, `social-client.ts:117,134-152`)
  and **LinkedIn** (Images API upload, `:217-241`) send our image. Facebook and X post the link and show the linked
  page's own preview, which for a YouTube link is YouTube's thumbnail (the custom one once set). So "platforms that
  carry an image" = Bluesky and LinkedIn; Facebook and X stay unchanged and still show the same picture through YouTube.
- Shorts' destinations (Reels, TikTok, X, LinkedIn, Bluesky video uploads) carry no thumbnail (`uploadThumbnail: false`)
  and Shorts have no thumbnail at all: unchanged.

### Desk notices for video

- Video work is platform-level (`adminScope`, no org or project). `delivery/notices.ts` `raiseDeskNotice` needs an
  `orgId`/`projectId`, so it does not fit. The video sweep already uses `notifyPlatformDesk`
  (`platform-team/desk.ts`, `raiseOrCoalesce`: one open item per subject key, a repeat bumps a counter, no second item)
  with a mail fallback (`alertVideoOnce`) when no platform team is set (`sweep.ts:1266-1293`).
- `closeDeskNotice(ctx, subjectKey, ...)` (`delivery/notices.ts:95`) closes by subject key alone and handles items with
  no project; it works for platform desk items.

### Sizes

- A 1280x720 PNG of a photographic background is typically 1-2 MB, close to YouTube's 2 MB and over Bluesky's 1 MB (the
  Bluesky client silently drops a bigger thumb). A JPEG at quality ~85 is typically 150-400 KB. GWP-148's A3 flagged the
  same problem.

## Options

### Where the generated thumbnail is composed

| Option | For | Against |
| --- | --- | --- |
| **A. In the render, on the render worker (in `renderVideo`'s thumbnail step), from the background asset** | Chromium is already there (the publisher image has none); one place for both worker kinds; the result is an ordinary render artifact, so preview, upload, retries, storage policy and the review poster all work unchanged; the 5-word title is the video's own | The remote worker must fetch the background |
| B. At upload time, pick a stored composed 1280x720 asset of the blog post (GWP-148 §7) | No render change | Only article videos; the headline is the full blog title, not 5 words; no template fallback in the render; the review poster shows a different picture than YouTube; the publisher has no Chromium to compose anything new |
| C. A new image-job step that composes the thumbnail on the GPU worker | Reuses the job queue | Couples the video to the image queue timing; a second artifact path; GWP-144 is not built for it |

**Choice: A.** The image job ("the same job") supplies the background; the composition (GWP-147) puts the 5-word title
and the brand mark on it inside the render.

### How the background reaches the worker

| Option | For | Against |
| --- | --- | --- |
| **A. In-process: read `blog_cover_assets` and write a file. Remote: the input carries `{path, sha256, bytes}` of the public asset URL; the worker downloads it, checks size and hash** | No new route; the path is pinned by a regex in the shared schema; hash-checked | One small download helper in the worker |
| B. Base64 bytes in the input JSON | No download | Up to ~7 MB of JSON per claim; memory |
| C. A new signed route under `/api/render/jobs/:id/...` | Authenticated | A new route for data that is already public by key |

**Choice: A.**

### File format of the generated thumbnail

| Option | For | Against |
| --- | --- | --- |
| PNG `thumb.png` with a size gate (fallback over 2 MB) | No new artifact name | Often over Bluesky's 1 MB (the social cover would silently disappear); sometimes over 2 MB (no generated thumbnail at all) |
| **JPEG `thumb.jpg` (quality 85) for the generated thumbnail; the template stays `thumb.png`** | Well under both limits; the file name itself records the source (no new field); the template path is byte-identical | One new artifact name, one MIME mapping, `setThumbnail` picks the type by extension |

**Choice: JPEG.** The artifact **key** stays `thumb`, so every reader that goes by key (upload, preview route, review
poster, storage policy) is unchanged.

### Where the short title comes from

| Option | For | Against |
| --- | --- | --- |
| **A. New optional `thumbnailTitle` on the video script (writer-supplied, 1-5 words, ≤ 40 characters), plus a whole-word fallback** | The writer already sends the script; optional field, old scripts parse; the review editor keeps it (`VideoReview.tsx:153` spreads the script) | One more field in the Blog API contract |
| B. A field of the art-direction brief (GWP-140) | One brief | Not landed, no short title in it so far |
| C. Cut the title to 5 words only | No contract change | Not "shortened by the writer's brief" |

**Choice: A**, read through one function so a later brief field can be added in front of it.

### The Desk notice

| Option | For | Against |
| --- | --- | --- |
| `delivery/notices.ts` `upsertDeskNotice` | Named in the card | Needs an org and a project; video is platform-level |
| **`notifyPlatformDesk` (subject key per channel) + `closeDeskNotice` on success; mail once when no platform team** | The pattern the video sweep already uses; coalesces repeats into one item | A repeat bumps the item's counter (still one item) |

## Recommendation and design

### Overview

```
render (worker)                                   upload (publish role)                share sweep
-------------------------------------------      -------------------------------      -------------------------------
background? (article: blog post's generated  ->  thumbnails.set(thumb.jpg|png)   ->   video cross-post on Bluesky /
 1280x720 asset; later: the video's own)          403 forbidden -> skipped +           LinkedIn: imageFile = the
compose 'video' size, 5-word title -> thumb.jpg   one Desk notice per channel;         uploaded render's thumb.jpg
any failure -> thumbnailHtml -> thumb.png         success -> close the notice          (else how-to, as today)
```

### 1. `packages/shared`

`src/video/schema.ts`, in `VideoScriptSchema` (after `title`):

```ts
/** Up to 5 whole words for the generated thumbnail (the writer's short title). Absent: derived from `title`. */
thumbnailTitle: text(40)
  .refine((s) => s.trim().split(/\s+/u).filter(Boolean).length <= THUMBNAIL_TITLE_MAX_WORDS, 'at most 5 words')
  .optional(),
```

with `export const THUMBNAIL_TITLE_MAX_WORDS = 5;` next to `VIDEO_LIMITS`. Optional, so every stored script and every
old event still parses (zod objects are not strict). No event changes.

`src/video/render-jobs.ts`:

```ts
/** Only a generated cover's 16:9 picture, by its public path. */
export const THUMBNAIL_BACKGROUND_PATH_RE = /^\/blog\/cover\/g\/[0-9a-f]{64}-1280x720\.png$/;

export const RenderJobInputSchema = z.object({
  ...
  options: z.object({
    label: z.string().max(200),
    coverName: z.string().max(120).nullable().optional(),
    /** The background of the generated thumbnail. Absent: the plain template, as before. */
    thumbnailBackground: z
      .object({
        path: z.string().regex(THUMBNAIL_BACKGROUND_PATH_RE),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: z.number().int().min(1).max(BLOG_COVER_ASSET.maxBytes),
      })
      .nullable()
      .optional(),
  }),
});
```

`RENDER_ARTIFACT_NAMES`: add `'thumb.jpg'` right after `'thumb.png'` (before the videos, which go last).

### 2. `packages/video`

`src/browser.ts` (on top of GWP-147's `locked` job): two optional fields on `PngJob`, used by the locked branch
(the unlocked branch is not touched, so scenes and the template stay byte-identical):

```ts
/** Image type of the screenshot; default png. */
format?: 'png' | 'jpeg';
/** JPEG quality (1-100), with format 'jpeg'. */
quality?: number;
/** Playwright timeout for loading and the screenshot (ms). Default: Playwright's own. */
timeoutMs?: number;
```

`page.setDefaultTimeout(job.timeoutMs)` when set; `page.screenshot({ path, type: job.format ?? 'png', ...(job.format === 'jpeg' ? { quality: job.quality ?? 85 } : {}) })`.

New `src/thumbnail.ts` (exported from the index):

```ts
export const THUMB_MAX_BYTES = 1_000_000; // Bluesky's blob limit; YouTube takes 2 MB
export const THUMB_COMPOSE_TIMEOUT_MS = 30_000;
const STOP = new Set(['a','an','and','as','at','by','for','from','in','into','of','on','or','the','to','with','your','our','how']);

/** At most 5 whole words: the writer's short title, else the title when short enough, else its first words. */
export function thumbnailTitle(script: Pick<VideoScript, 'title' | 'thumbnailTitle'>): string {
  const words = (s: string) => s.replace(/\s+/gu, ' ').trim().split(' ').filter(Boolean);
  const brief = script.thumbnailTitle && words(script.thumbnailTitle);
  if (brief && brief.length >= 1 && brief.length <= THUMBNAIL_TITLE_MAX_WORDS) return brief.join(' ');
  const all = words(script.title);
  if (all.length <= THUMBNAIL_TITLE_MAX_WORDS) return all.join(' ');
  const head = all.slice(0, THUMBNAIL_TITLE_MAX_WORDS);
  while (head.length > 1 && STOP.has((head.at(-1) as string).toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''))) head.pop();
  return head.join(' ').replace(/[\s,;:.\-–—]+$/u, '');
}

export type ThumbnailSource = 'generated' | 'template';

/**
 * The long video's thumbnail: the composition of `background` with the short title (thumb.jpg), or, when there is no
 * usable background or anything about the composition fails, the plain template exactly as before (thumb.png).
 * Never throws for the generated part; a failing template fails the render as it does today.
 */
export async function renderThumbnail(
  script: VideoScript,
  outDir: string,
  opts: { background?: string | null; log: (l: string) => void; renderPngs?: typeof renderPngs },
): Promise<{ file: string; source: ThumbnailSource }>;
```

Inside `renderThumbnail`:

1. `bg = readBackground(opts.background)`; `null` → template (`log('thumbnail: template (no background)')`).
2. One job `{ html: compositionHtml('video', { headline: thumbnailTitle(script), kicker: KICKER[script.kind] }, bg),
   width: 1280, height: 720, out: join(outDir, 'thumb.jpg'), locked: true, format: 'jpeg', quality: 85,
   timeoutMs: THUMB_COMPOSE_TIMEOUT_MS }`.
3. `try { const [r] = await render([job]); check(r) } catch (e) { reason = e.message }`. `check` refuses: blocked
   requests > 0, file missing or empty, more than `THUMB_MAX_BYTES`, not a JPEG of exactly 1280x720 (`jpegSize(buf)`
   below).
4. On a refusal: `rmSync(thumb.jpg, {force:true})`, `log('thumbnail: template (<reason>)')`, then
   `render([thumbnailJob(script, join(outDir, 'thumb.png'))])` exactly as today.
5. On success: `log('thumbnail: generated')`.

```ts
/** Width and height of a baseline or progressive JPEG (SOF0/1/2), or null. */
export function jpegSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1] as number;
    const len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xc2) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}
```

`src/render.ts`: `RenderOptions` gets `thumbnailBackground?: string | null` (a local file). The thumbnail step becomes:

```ts
let thumbPath: string | null = null;
if (!short) {
  opts.onStep?.('thumbnail');
  thumbPath = (await renderThumbnail(script, out, { background: opts.thumbnailBackground, log })).file;
}
...
thumb: thumbPath,
```

Without `thumbnailBackground` the step makes the same single `renderPngs([thumbnailJob(...)])` call as today, so the
GWP-147 hash pin and every existing render test stay green.

### 3. Server: choosing the background (`apps/server/src/video/thumbnail.ts`, new)

```ts
export interface ThumbnailBackgroundRef { assetKey: string; sha256: string; bytes: number; path: string }

/**
 * The background of a video post's generated thumbnail, or null (the template). One place, so the image-job wiring can
 * add the video post's own generated cover in front of the article's when it lands.
 * Order: (1) [when it exists] the video post's own generated cover; (2) an article video: its blog post's
 * coverImage.generated; (3) none.
 */
export async function thumbnailBackgroundFor(ctx: Ctx, post: Row): Promise<ThumbnailBackgroundRef | null> {
  // (see 6: if the image-job card adds an on/off switch, read it here)
  if (post.format !== 'long') return null;
  if (post.kind === 'article' && typeof post.ref === 'string') {
    const b = await one(ctx.pool, `SELECT content->'coverImage'->'generated'->>'assetKey' AS k FROM blog_posts WHERE slug=$1`, [post.ref]);
    const k = b?.k;
    if (typeof k === 'string' && BLOG_COVER_ASSET_KEY_RE.test(k)) {
      const a = await one(ctx.pool, `SELECT sha256, bytes FROM blog_cover_assets WHERE asset_key=$1 AND size='1280x720'`, [k]);
      if (a) return { assetKey: k, sha256: a.sha256, bytes: Number(a.bytes), path: `/blog/cover/g/${k}-1280x720.png` };
    }
  }
  return null;
}

/** In-process render: writes the background bytes next to the render (null when anything is off). */
export async function writeThumbnailBackground(ctx: Ctx, ref: ThumbnailBackgroundRef, file: string): Promise<string | null>;
```

Wiring:

- `sweep.ts` `RenderFn` opts and `defaultRender`: pass `thumbnailBackground` through to `renderScript`.
  `renderNext`: after `mkdir(outDir)`, `const bg = await thumbnailBackgroundFor(ctx, post).catch(() => null)`;
  `bgFile = bg ? await writeThumbnailBackground(ctx, bg, join(outDir, '.thumb-background')) : null` (verify the sha256
  of the bytes read; any error → null and a log line); pass it; `rm` the file in `finally`. It is not an artifact name,
  so it is never recorded or uploaded.
- `routes/render-jobs.ts` input route: `options.thumbnailBackground = await thumbnailBackgroundFor(...)` (`path`,
  `sha256`, `bytes` only) or omit it.
- `remote-worker.ts` `runJob`: after `mkdir(outDir)`, if `input.options.thumbnailBackground` →
  `fetchBackground(ref, join(outDir, '.thumb-background'))`: `this.resolve(ref.path)` (same origin), `GET` **without**
  the bearer header (a public asset), stop reading past `ref.bytes` or 5 MB, compare length and sha256; any failure →
  `this.log('render worker: thumbnail background: <reason>; the plain thumbnail is used')` and null. Pass the file as
  `thumbnailBackground` to the render function (`RemoteRenderFn` opts get the optional field). Remove it in `finally`.
  An older worker ignores the unknown option (zod strips it) and renders the template; the server refuses outdated
  workers anyway.
- `commands/video-posts.ts` `ARTIFACT_NAMES`: add `'thumb.jpg': 'thumb'`. `routes/video-platform.ts` `TYPES`: add
  `jpg: 'image/jpeg'`. The review poster keeps requesting `thumb.png`: the route maps the name to the key `thumb` and
  serves the real file with its real type, so the web app needs no change.
- A helper `thumbnailSourceOf(artifacts): 'generated' | 'template' | null` (`.jpg` → generated) in `video/thumbnail.ts`,
  used by the social cover and in tests. No database field records the source: the artifact name is the record.

### 4. YouTube upload (`sweep.ts`, `youtube.ts`)

`youtube.ts` `setThumbnail`: `content-type` by extension (`.jpg`/`.jpeg` → `image/jpeg`, else `image/png`).

`sweep.ts` thumbnail step (replaces `:683-692`):

```ts
const thumb = artifactPath(ctx, artifacts, 'thumb');
if (post.format === 'long' && thumb && existsSync(thumb))
  await step('thumbnail', async () => {
    try {
      await call((t) => ctx.youtube.setThumbnail(t, videoId, thumb));
    } catch (err) {
      // a 403 the channel may not do (custom thumbnails need a verified channel): one Desk notice per channel; step()
      // records the step as skipped with the warning
      if (err instanceof YouTubeError && err.kind === 'forbidden')
        await raiseThumbnailNotice(ctx, ch).catch((e) => ctx.log.error({ err: e }, 'thumbnail notice failed'));
      throw err;
    }
    await closeThumbnailNotice(ctx, ch).catch((e) => ctx.log.error({ err: e }, 'thumbnail notice close failed'));
  });
```

No `channelMine` call any more in the upload. `channelMine` stays for connecting the channel (`commands/social.ts:125`).

In `video/thumbnail.ts`:

```ts
export const thumbnailNoticeKey = (channelId: string) => `youtube-thumbnail-unverified:${channelId}`;
export const THUMBNAIL_NOTICE = {
  title: 'Your YouTube channel is not verified',
  body: 'Your YouTube channel is not verified, so custom thumbnails are skipped. Verify it at youtube.com/verify with a phone code.',
};

export async function raiseThumbnailNotice(ctx: Ctx, ch: Row): Promise<void> {
  const key = thumbnailNoticeKey(String(ch.account_id ?? 'youtube'));
  const raised = await notifyPlatformDesk(ctx, {
    subjectKey: key, kind: 'alert', subkind: 'video_thumbnail_unverified', ...THUMBNAIL_NOTICE,
    data: { network: 'youtube', verifyUrl: 'https://www.youtube.com/verify' },
  });
  if (!raised) await alertVideoOnce(ctx, key, THUMBNAIL_NOTICE.title, THUMBNAIL_NOTICE.body); // no platform team: one mail
}

export async function closeThumbnailNotice(ctx: Ctx, ch: Row): Promise<void> {
  await closeDeskNotice(ctx, thumbnailNoticeKey(String(ch.account_id ?? 'youtube')), undefined,
    'A custom thumbnail was set, so the channel is verified now.');
}
```

A second refusal while the item is open coalesces into it (`DeskItemRepeated`, the item's counter), never a second
item. After a success closes it, a later refusal opens a new one (the channel lost its verification again). The
existing step semantics stay: a forbidden step is `skipped` with the warning text from YouTube; the upload itself is
`sent`.

Note `closeDeskNotice` costs one indexed query per successful thumbnail; it appends nothing when no item is open.

### 5. Social cover of the video's cross-post

`blog/social-client.ts` `SharePayload`: add `imageFile?: string` ("a local picture used instead of fetching
`imageUrl`; Bluesky and LinkedIn only"). Bluesky and LinkedIn read the bytes from the file when it is set (Bluesky:
`content-type` by extension; size limit as today), else fetch `imageUrl` as today. Facebook and X ignore it.

`commands/social.ts` `loadShareable`, video branch: `imageFile = await crossPostThumbnail(ctx, c.videoPostId)` where
`crossPostThumbnail` (in `video/thumbnail.ts`) finds the render the YouTube upload used (the same rule as `runUpload`:
`approved_render_id`, else the post's revision; extract `uploadRenderOf(ctx, post)` from `runUpload` and use it in
both), and returns its `thumb` path only when `thumbnailSourceOf(artifacts) === 'generated'` and the file exists.
Otherwise `undefined`: the cross-post keeps the stock `how-to` cover exactly as today. `imageUrl` is unchanged in every
case. `Shareable` gets `imageFile?: string` and `runShare` passes it on.

So: a cross-post of a video with a generated thumbnail shows the very same JPEG on Bluesky and LinkedIn as on YouTube;
Facebook and X show the YouTube link preview (YouTube's copy of the same thumbnail); cross-posts of videos with the
template thumbnail, and every old one, are byte-for-byte unchanged.

### 6. Switch (requirement 2, "generation is off")

Generation is "off" when no background exists (the image job is off, failed, or has not finished). The background comes
from the post's image job; GWP-144 owns whether the job runs. Add no new setting unless the image-job card adds one;
if it does (for example `videoSettings().images` or a config flag), read it in `thumbnailBackgroundFor` (one line).
The render never waits for an image job: whatever exists
when the render starts is used.

### 7. Event sourcing

- No new events. One new optional field (`thumbnailTitle`) in the video script, which old events and rows do not have.
- `video_renders.artifacts` (operational) gains a possible `thumb` path ending in `.jpg`; the template keeps `.png`.
- Old posts: no background was resolved for them at render time, so they rendered `thumb.png` from the unchanged
  template; a re-render of an old article video whose blog post now has a generated cover **will** get the generated
  thumbnail (that is the feature), but replaying events never re-renders anything.

### 8. Docs (Docs needed: yes)

- `apps/web/src/help/articles/blog-and-digest.md` (in-app help, item 9 *Videos (YouTube)*): add "**Thumbnails.** A
  video gets a thumbnail made from its article's generated picture with a short title (at most five words) and the
  Guildwise mark. When there is no generated picture, or making it fails, the plain branded thumbnail is used, as
  before; the video is never held up by its thumbnail. The same picture is used for the video's post on Bluesky and
  LinkedIn. YouTube only takes custom thumbnails from a verified channel: if yours is not verified, the Desk shows one
  notice. Open youtube.com/verify, confirm with the code YouTube sends to your phone, and the next upload sets the
  thumbnail; the notice then closes by itself." Regenerate the assistant pack if the project's check asks for it.
- `docs/BLOG-API.md`: the script field `thumbnailTitle` (optional, at most 5 words, 40 characters) in the video script
  contract; the YouTube step text at ~:597 ("skipped with a warning when the channel is not verified") becomes "a 403
  is skipped with a warning and one Desk notice per channel".
- `docs/VIDEO-RENDERER.md`: the thumbnail step (generated `thumb.jpg` from the background and the short title, the
  fallback `thumb.png`, the log lines, the background in the remote input).

### Overlap with the composed-image card (GWP-148, held, same group)

GWP-148's design §7 changes the YouTube thumbnail of article videos at upload time to the blog post's composed
1280x720 (full blog title). With this card, the YouTube thumbnail is the render's thumbnail (5-word title, same
background). The two must not both ship. Recommendation: this card owns the YouTube thumbnail of video posts; GWP-148
drops its §7 (`youtubeThumbnail`, the `setThumbnail` signature change) and its `VideoReview` thumbnail note, and keeps
the blog hero, `og:image` and link-card shares. Asked as a non-blocking question so the owner can confirm.

## Acceptance criteria → design → tests

| Criterion | Design | Test (where) |
| --- | --- | --- |
| Image job returns a 1280x720 image → uploaded with `thumbnails.set` | §2 `renderThumbnail`, §3 background, §4 upload | `packages/video/test/thumbnail.test.ts`: with a fake `renderPngs` that writes a valid 1280x720 JPEG, `renderThumbnail` returns `thumb.jpg`/`generated` and the job is the locked `compositionHtml('video', …)`. `apps/server/test/video-youtube.test.ts`: article video whose blog post has a generated cover (store three test PNGs with `storeCoverAsset`, `setGeneratedCover`); the fake render (`helpers/render.ts`) records the `thumbnailBackground` option and writes `thumb.jpg`; after the tick, `yt.thumbs` has one entry whose path ends in `thumb.jpg` |
| Image job fails or generation is off → template produced and uploaded, render/upload succeed | §2 fallback steps 1-4 | Package: no background, unreadable background (SVG bytes, empty file), fake render throwing on the locked job, blocked request > 0, wrong size (1280x721), over `THUMB_MAX_BYTES`: each gives `thumb.png`/`template`, the template job HTML equals `thumbnailJob(script, …).html`, and `thumb.jpg` is gone. Server: article without a generated cover → `setThumbnail` gets `thumb.png`; the remote worker with a background whose sha256 does not match → renders without it (`remote-worker` test with fake fetch) |
| Title > 5 words → brief's short title of at most 5 whole words | §1 schema, §2 `thumbnailTitle` | Package table test: brief used; brief absent and title ≤ 5 words → title; 9-word title → first words, trailing stop word dropped, no partial word (every output word is a word of the input); schema refuses a 6-word `thumbnailTitle` and accepts its absence |
| Image-carrying social posts use the same image; others unchanged | §5 | `apps/server/test/social*.test.ts` (or a new `video-thumbnail-cover.test.ts`): a tutorial with a render whose `thumb` is `thumb.jpg`, YouTube share sent, approved cross-post → the fake `ctx.social` gets `imageFile` = that path for `bluesky` and `linkedin`, `imageUrl` unchanged; with a `thumb.png` render → no `imageFile` (payload deep-equals today's). `social-client` unit: Bluesky and LinkedIn upload the file bytes when `imageFile` is set and never fetch `imageUrl` then |
| Repeated 403 → exactly one open Desk notice; a later success closes it | §4 | `video-youtube.test.ts` (replaces the "not phone-verified" test at :418): platform team set; fake `setThumbnail` throws `new YouTubeError('forbidden', 'HTTP 403 forbidden')`; two videos uploaded → both `sent`, step `skipped`, one open `desk_items` row with the subject key and the youtube.com/verify body; no `channelMine` call during uploads; then the fake succeeds on a third video → the item is resolved. No platform team → one mail, once |
| Replay: pre-change events give the same projections and rendered posts | §7 | `apps/server/test/video-thumbnail-replay.test.ts`: append pre-change `VideoPost*` events (scripts without `thumbnailTitle`) and a cross-post; snapshot `video_posts`, `social_posts`; `rebuildProjections`; rows equal. `thumbnailJob` HTML for those scripts equals the pinned hash; `loadShareable` payload for the cross-post equals today's (`imageUrl` how-to, no `imageFile`). A script with `thumbnailTitle` survives a rebuild unchanged |
| Docs, no terminal step, no internal ids | §8 | Review; the help text names only youtube.com/verify and the Desk |
| UAT: one real video shows the generated thumbnail | all | Manual (owner, after the image job and composition have landed): an article whose blog post has a generated cover, schedule its video, check YouTube and one Bluesky or LinkedIn cross-post of a tutorial (tutorials only get a generated thumbnail once their own image job exists, see A2) |

Unit suites to run: `packages/video` (pure tests; the Chromium tests skip without a browser), `packages/shared`,
`apps/server` video-youtube*, video-rerender, remote-worker*, render-jobs*, social*, the new files. No E2E spec changes.

## Security notes

- The worker downloads only a path that matches `^/blog/cover/g/[0-9a-f]{64}-1280x720\.png$`, resolved against its own
  server origin (`resolve` refuses other origins), without its bearer token, capped by size, checked by sha256; the
  bytes are then sniffed by `readBackground` (PNG/JPEG/WebP only, never SVG).
- The composition renders in GWP-147's locked context (no JS, offline, CSP); a blocked request makes the render fall
  back to the template.
- The title goes through `clampText` and `esc` inside `compositionHtml`; `thumbnailTitle` is also length-limited by the
  schema.
- `imageFile` is set only by server code from `artifactPath` (confined to the video directory); it is never read from a
  request.
- The Desk notice text is static; YouTube's error text stays in the upload warning (already truncated to 300 chars).

## Risks

- **Tutorials have no generated background yet.** Only article videos get one through their blog post. Cross-posts
  exist only for tutorials, so requirement 4 shows on real posts only once tutorial videos get their own image job
  (A2). The code path is complete and tested with fixtures.
- **Stale background**: the background is read when the render starts. A cover chosen later reaches the video on its
  next render only (by design: the owner approved what they previewed).
- **JPEG vs. pinned PNG**: only the generated thumbnail is JPEG; the template stays PNG and byte-identical.
- **A 403 for another reason** (for example the video belongs to another channel) also raises the notice. The owner
  update asks exactly for "a real 403 forbidden"; the warning keeps YouTube's own text for diagnosis.
- **GWP-148 overlap** (above): must be settled before GWP-148 is built.

## Assumptions about unlanded dependencies

| # | Assumption | Dependency | If wrong |
| --- | --- | --- | --- |
| A1 | The image job stores its text-free backgrounds as GWP-134 cover assets (three sizes incl. a 1280x720 PNG in `blog_cover_assets`) and records the picked one as the blog post's `content.coverImage.generated.assetKey` | GWP-144 | Change only `thumbnailBackgroundFor` to read where the job records it; if the stored 16:9 picture already carries text, skip the composition and use it directly as `thumb` (still JPEG-converted or size-gated) |
| A2 | Video posts (tutorials, releases) may later get their own image job and generated cover, recorded on the video post; where is not known yet | GWP-144 (and GWP-140/141 for the brief) | Add one lookup in front of the article lookup in `thumbnailBackgroundFor`; until then those kinds keep the template |
| A3 | GWP-147 lands as on its branch: `compositionHtml(size, {headline, kicker}, BackgroundImage \| null)` with size `'video'` = 1280x720, `readBackground`, `KICKER`-style kicker, `PngJob.locked`, `renderPngs` returning `PngResult[]` with `blockedRequests`, and the thumbnail HTML hash pin | GWP-147 | Adjust the imports and names in `thumbnail.ts`; if `renderPngs` keeps returning `void`, drop the blocked-request check |
| A4 | GWP-147 does not itself switch `thumbnailJob` or the YouTube upload to the composition | GWP-147 | Remove the duplicate; this card's fallback rules still apply |
| A5 | No art-direction brief field carries a short title; the writer sends `thumbnailTitle` in the script | GWP-140 / GWP-141 | Read the brief's field first in `thumbnailTitle()`, keep the script field as the second source |
| A6 | Whether the image job may run is GWP-144's switch; this card adds no separate "generation on/off" setting | GWP-144 | Read its switch in `thumbnailBackgroundFor` |
