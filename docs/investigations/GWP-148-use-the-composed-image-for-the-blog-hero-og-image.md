# Use the composed image for the blog hero, og:image and YouTube

> Revised after the generated-cover card and the composition card landed. Assumption A1 did not hold: the
> composition card ships only the template and `renderComposition()` in `packages/video`, with no server hand-over.
> Its design hands the server side to this card ("GWP-148 resolves the asset to a file and passes the path in").
> This card therefore also **produces** the composed image: a compose step in the render role of the video worker
> (section 6b). Everything else in the design stands. The changes are marked "(revised)".

## Question

The composition step makes three branded PNGs per blog post: 1200x630, 1080x1080 and 1280x720. How does a post record
them, and how do the blog page (hero, `og:image`, `twitter:image`), the link-card shares and the YouTube upload use
them? Posts without a composed image must keep rendering and publishing exactly as today, also after a full replay.
The 1080x1080 image is stored but not sent to Instagram yet. The owner must see which image goes to which network
before approving, in the app.

## Findings

### The generated-cover card built most of the plumbing (merged)

The generated-cover card is in the working branch. It added:

- `blog_cover_assets` (migration 3040): three PNG sizes per content-hash key (`1200x630`, `1080x1080`, `1280x720`).
  This is an operational table, not a projection, so a rebuild does not touch it.
- `commands/blog-cover.ts`: `storeCoverAsset(ctx, images)` checks the PNG signature, the IHDR, the exact size and
  the 5 MB cap, and returns the 64-hex key. It is idempotent. Also `readCoverAsset(ctx, key, size)`,
  `missingCoverAssets`, `assertCoverAssetsStored`, `setGeneratedCover` (`BlogPostCoverChosen` event),
  `keepGeneratedCover` and `sameGeneratedCover`.
- `blog/cover.ts`: `coverUrl(origin, cover, size = '1200x630')` is **the only builder of a cover URL** (a source-scan
  test enforces it). It gives `/blog/cover/g/<key>-<size>.png` when `cover.generated` is set, else today's
  `/blog/cover/<defaultKey>.png`. Also `socialCoverSize(network)` and `parseCoverAssetFile`.
- `render.ts` `card`, `postPage` (hero, `og:image`, `twitter:image`, JSON-LD), `rssFeed` and `social.ts`
  `loadShareable` all call `coverUrl`. Golden snapshots of the list, post, release, releases and RSS pages are
  committed and must stay unchanged.
- Route `GET /blog/cover/g/*`: it catches the whole prefix and returns 404 for anything that is not exactly
  `<64 hex>-<size>.png`. Responses use an `immutable` cache, `nosniff` and a sandbox CSP.

So the blog hero and `og:image` need only one more input to `coverUrl`.

### What the composition card delivers (revised: checked against the landed code)

- `packages/video/src/jobs.ts`: `renderComposition({ headline, kicker, background }, outDir)` returns
  `{ files: Record<'hero' | 'square' | 'video', string>, background: 'image' | 'plain', blockedRequests }`.
  The files are `<outDir>/composed-1200x630.png`, `composed-1080x1080.png` and `composed-1280x720.png`. They are
  Chromium screenshots with `deviceScaleFactor: 1` and `type: 'png'`, so they have exactly the viewport size and pass
  `coverImageProblem`. `compositionJobs()` is the pure part. Both are exported from `@aom/video`.
- `background` is a **local file path**: PNG, JPEG or WebP sniffed by its bytes, at most 15 MB, SVG refused. If it is
  missing or unusable, the composition uses the plain ink background.
- The headline is clamped to 90 graphemes and the kicker to 32, at a word boundary with an ellipsis.
- **No server code.** Nothing calls `renderComposition` outside its tests. The composition card's design says that
  this card resolves the generated cover asset to a file and passes it in, and that recording on the post is this
  card's job.
- **Chromium exists only in the video worker.** The Dockerfile installs it in the video worker image
  (`docker compose --profile video`), which is the same server bundle running `video-worker.ts` → `videoTick`. The API
  process has no browser. So the composition cannot run in a request handler. It has to run in the worker's render
  role, next to `renderNext`, which already renders the scene cards and `thumb.png` in process with the same
  `renderPngs`.

### Where `generated` sits, and why the composed image needs its own field

`BlogGeneratedCoverSchema` is `{ assetKey, prompt, style, candidates? }`: a raw picture from the image model (the
image-job card, still in design), with no overlay. The composition puts the headline, kicker and brand mark on top of a
background. So a post can have:

| state | what the page shows today | after this card |
| --- | --- | --- |
| nothing | stock cover | stock cover (byte-identical) |
| `generated` only (raw background) | raw background | raw background until the worker has composed, then composed |
| `composed` (current) | raw background | **composed image** |

The composed image must not overwrite `generated`. The background is needed to compose again after a title change.

### Where the composed image should be stored

| Option | For | Against |
| --- | --- | --- |
| A. Inside `content.coverImage.composed` (like `generated`) | One jsonb, flows into every content schema | Server-owned data in the API input: agents could PATCH it, and every revision path (`revisePost` shallow merge, `updateManualPost` rebuild, zod stripping of event payloads) silently drops it unless carried over. That is the same trap the generated-cover card patched with `keepGeneratedCover` |
| **B. New nullable projection column `blog_posts.cover_composed jsonb`, written only by a new event** | Revisions can never drop it. It never reaches the agent API input. Replay is safe (old logs have no such event, so the column stays NULL) | One merge point when building the cover reference (one helper) |
| C. Overwrite `coverImage.generated` with the composed key | No new field | Loses the background, mixes two meanings, and makes "composed" undetectable for YouTube |

**Choice: B.**

### Networks and where they are published

- Link-card shares (`social.ts` `loadShareable` → `ctx.social.post`) go to `facebook`, `linkedin`, `x` and
  `bluesky`. They get `imageUrl` at 1200x630.
- YouTube does not go through the share sweep. Video posts upload in `video/sweep.ts` `runUpload`. The thumbnail step
  is at `sweep.ts:683-692`: only `format === 'long'`, using the render artifact `thumb`, through
  `ctx.youtube.setThumbnail(token, videoId, filePath)` (`youtube.ts`, a raw `image/png` body). `destinations.ts` has
  no YouTube thumbnail code.
- A blog post reaches YouTube through its article video: `video_posts.kind = 'article'`, `ref = blog_posts.slug`.
- Instagram is video only (Reels, `destinations.ts` `postToInstagram`). This card keeps it that way.
- YouTube `thumbnails.set` accepts at most **2 MB**. `storeCoverAsset` allows 5 MB, so an oversized 1280x720 PNG falls
  back to the render's thumbnail, with a warning. The plain-background composition and the stock-style illustrations
  are far below that (the stock covers are 36-56 KB). Only a photographic generated background could come near it.

### Approval screens

- Blog post review: `apps/web/src/pages/platform/PlatformBlogPost.tsx` (`Editor`, "Approve and publish") for writer
  posts, and `PlatformBlogArticle.tsx` (`ArticleEditor`) for hand-written ones. The platform DTO is `postDto`
  (`commands/blog.ts`). The agent API picks its fields explicitly (`routes/blog-api.ts`), so a new DTO field does not
  leak there.
- Video post review: `apps/web/src/components/video/VideoReview.tsx` shows the render's `thumb.png`.

## Recommendation and design

### 0. Order

Both dependencies have merged. The migration is the next free number (3041 or later at build time).

### 1. Shared (`packages/shared`)

`src/blog/schema.ts` (next to `BlogGeneratedCoverSchema`):

```ts
/** The branded image of a post: the composition of a background (or the plain brand background) with its title. */
export const BlogComposedCoverSchema = z.object({
  /** Cover asset (three PNGs in blog_cover_assets). */
  assetKey: CoverAssetKey,
  /** The background under the overlay (the generated cover's key); null: the plain brand background. */
  backgroundKey: CoverAssetKey.nullable(),
  /** The post title the headline was made from: a later title change removes the image. */
  title: z.string().min(1).max(BLOG_LIMITS.titleMax),
});
export type BlogComposedCover = z.infer<typeof BlogComposedCoverSchema>;
```

`src/events/blog.ts`: append (never edit existing events):

```ts
/** The branded (composed) image of a post was recorded, or removed (`null`). */
defineEvent('BlogPostCoverComposed', z.object({
  postId: Id,
  composed: BlogComposedCoverSchema.nullable(),
  /** Why it was removed; absent when recorded. (revised: background_changed added) */
  reason: z.enum(['title_changed', 'background_changed', 'removed']).optional(),
  by: BlogOriginSchema,
})),
```

`src/api/blog.ts`:

- `PublicBlogPostSchema.coverImage`: allow an optional `composed: { assetKey }`. Only `assetKey` is public. The public
  JSON of posts without it is unchanged.
- `BlogPostSchema` (platform view): add `coverImages: z.array(NetworkImageSchema).optional()`,
  `composedCover: BlogComposedCoverSchema.nullable().optional()` and (revised)
  `composedPending: z.boolean().optional()`. `composedPending` is true when a branded picture is expected but not
  made yet (see 6b).

```ts
export const COVER_TARGETS = ['blog', 'facebook', 'linkedin', 'x', 'bluesky', 'youtube', 'instagram'] as const;
export const NetworkImageSchema = z.object({
  target: z.enum(COVER_TARGETS),
  /** composed | generated | stock: a picture of ours; video: the network gets the video's own picture (or none). */
  source: z.enum(['composed', 'generated', 'stock', 'video']),
  size: z.enum(BLOG_COVER_SIZES).nullable(),
  /** Same-origin path of the picture, null for `video`. */
  url: z.string().nullable(),
});
```

### 2. Migration (`apps/server/migrations/<next>_blog_cover_composed.sql`)

```sql
-- The branded (composed) image of a post. Written only by BlogPostCoverComposed; NULL for every post before it existed.
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS cover_composed jsonb;
```

`blog_posts` is already in `PROJECTION_TABLES`. A rebuild truncates it, and the new events fill the column again.

### 3. Projection (`apps/server/src/projections/blog.ts`) and audit

```ts
BlogPostCoverComposed: async (tx, e) => {
  const p = (e.event as EventOf<'BlogPostCoverComposed'>).payload;
  await exec(tx, `UPDATE blog_posts SET cover_composed=$2::jsonb, updated_at=$3 WHERE id=$1`,
    [p.postId, p.composed ? JSON.stringify(p.composed) : null, e.createdAt]);
},
```

`updated_at` must move: it is the version key of the public page cache (`blog-public.ts` `serve`). No existing
projector changes. Check that the `BlogPostSubmitted`/`BlogPostImported` inserts name their columns, so
`cover_composed` defaults to NULL. Audit (`projections/platform-audit.ts`): "Blog post image made: <title>" or "Blog
post image removed (title changed / picture changed): <title>", with details `{ postId, assetKey | null }`.

### 4. The cover reference and the per-network choice (`apps/server/src/blog/cover.ts`)

```ts
export interface CoverRef {
  defaultKey: string;
  generated?: { assetKey: string } | undefined;
  composed?: { assetKey: string } | undefined;   // new
}

/** composed > generated > stock. The stock branch stays character-for-character today's URL. */
export function coverUrl(origin: string, cover: CoverRef, size: BlogCoverSize = '1200x630'): string {
  const key = [cover.composed?.assetKey, cover.generated?.assetKey].find((k) => k && BLOG_COVER_ASSET_KEY_RE.test(k));
  return key ? `${origin}/blog/cover/g/${key}-${size}.png` : `${origin}/blog/cover/${cover.defaultKey}.png`;
}

export type CoverTarget = (typeof COVER_TARGETS)[number];
/**
 * THE choice of picture per network. Used by the share sweep (social.ts), the YouTube upload (sweep.ts) and the
 * approval screens (DTOs), so what the owner sees is what is sent.
 */
export function imageForNetwork(origin: string, cover: CoverRef, target: CoverTarget): NetworkImage {
  const ok = (k?: string) => !!k && BLOG_COVER_ASSET_KEY_RE.test(k);
  const src = ok(cover.composed?.assetKey) ? 'composed' : ok(cover.generated?.assetKey) ? 'generated' : 'stock';
  switch (target) {
    case 'youtube':   // only the branded image replaces the video's own thumbnail (a raw background never does)
      return src === 'composed'
        ? { target, source: 'composed', size: '1280x720', url: coverUrl(origin, cover, '1280x720') }
        : { target, source: 'video', size: null, url: null };
    case 'instagram': // video only; the 1080x1080 image is stored and shown, not sent (the Instagram card changes this)
      return { target, source: 'video', size: null, url: null };
    default:          // blog page, facebook, linkedin, x, bluesky
      return { target, source: src, size: '1200x630', url: coverUrl(origin, cover, '1200x630') };
  }
}
```

`loadShareable` uses `imageForNetwork(...).url` instead of `socialCoverSize`, so the Instagram rule lives in one
place. Delete `socialCoverSize` if nothing else uses it.

`apps/server/src/commands/blog.ts`:

```ts
/** The cover of a post row as every reader needs it: content.coverImage plus the composed image (column). */
export function coverRefOf(r: Row): BlogContent['coverImage'] & { composed?: { assetKey: string } } {
  const c = (r.content as BlogContent).coverImage;
  const k = (r.cover_composed as BlogComposedCover | null)?.assetKey;
  return k ? { ...c, composed: { assetKey: k } } : c;   // posts without one: the very same object as today
}
```

- `publicDto`: `coverImage: coverRefOf(r)`. List cards, the hero, `og:image`, `twitter:image`, JSON-LD and the RSS
  `<img>`/enclosure then all use the composed 1200x630 through `coverUrl`. The list card and RSS follow the hero, so
  one post never shows two different pictures. `render.ts` needs **no change** (it already passes
  `post.coverImage`).
- `postDto`: add `composedCover: r.cover_composed ?? null`,
  `coverImages: COVER_TARGETS.map((t) => imageForNetwork('', coverRefOf(r), t))` and
  `composedPending: needsComposition(r)` (6b). The origin is empty, so the URLs are same-origin paths for the web
  app.

### 5. Share sweep (`apps/server/src/commands/social.ts`)

Blog branch of `loadShareable`:

```ts
imageUrl: imageForNetwork(origin, coverRefOf(post), network).url as string,  // share networks always get a URL
```

The release and video cross-post branches keep `coverUrl(origin, { defaultKey: c.coverKey }, ...)`. `runShare` and
the social client are unchanged.

### 6. Recording and removing the composed image (`apps/server/src/commands/blog-cover.ts`)

```ts
/**
 * Records the branded image of a post: stores the three PNGs and appends BlogPostCoverComposed. Refuses a composition
 * of a title or background the post no longer has (they changed while the image was made).
 */
export async function recordComposedCover(
  ctx: Ctx,
  postId: string,
  images: CoverImages,
  meta: { backgroundKey: string | null; title: string },
  by: Origin,
): Promise<BlogPost>;
/** Removes it (the post falls back to the generated or stock cover). */
export async function clearComposedCover(
  ctx: Ctx, postId: string, reason: 'title_changed' | 'background_changed' | 'removed', by: Origin,
): Promise<BlogPost>;
```

Rules for `recordComposedCover`:

1. The post exists (404 `post_not_found`).
2. `storeCoverAsset(ctx, images)` validates all three sizes and returns the key.
3. `BlogComposedCoverSchema.parse({ assetKey, backgroundKey, title })` (400 with field paths).
4. `meta.title !== row.title` or `meta.backgroundKey !== (generated?.assetKey ?? null)` → 409 `stale_cover`. The
   worker composes again on its next pass. (revised: the background check was added.)
5. No event when the stored value is equal (same `assetKey`, `backgroundKey` and `title`).
6. Append `BlogPostCoverComposed` on `blogStream(postId)` with the actor and scope used by `setGeneratedCover`.

There is **no HTTP route** for recording. The only caller is the compose step (6b).

**A title change removes the image.** The headline is baked into the pixels. In `revisePost` (`blog.ts`) and
`updateManualPost` (`blog-manual.ts`): when the new `content.title !== r.title` and `r.cover_composed` is set, append
in **the same `ctx.store.append([...])` batch**, after `BlogPostRevised`:
`{ type: 'BlogPostCoverComposed', payload: { postId, composed: null, reason: 'title_changed', by } }`. A stale headline
therefore never reaches a public page or a network. The worker composes again with the new title (6b).

**(revised) A background change removes the image too.** In `setGeneratedCover`: when the chosen value changes its
`assetKey` (or is cleared) and `r.cover_composed` is set, append `BlogPostCoverComposed{null, 'background_changed'}`
in the same batch, after `BlogPostCoverChosen`. A change of only `prompt`/`style`/`candidates` with the same
`assetKey` keeps the image.

### 6b. Producing the composed image (revised: new, replaces the assumed hand-over)

New module `apps/server/src/video/compose.ts`, run by the video worker's render role.

**Which posts are composed.** Only posts that have a generated background and no current composed image:

```ts
/** A post that should get a (new) branded picture: it has a generated background, and no composed image of its
 *  current title and background. Posts without a generated cover (all existing posts) are never composed. */
export function needsComposition(r: Row): boolean {
  const g = (r.content as BlogContent).coverImage?.generated;
  if (!g || r.status === 'rejected') return false;
  const c = r.cover_composed as BlogComposedCover | null;
  return !c || c.title !== r.title || c.backgroundKey !== g.assetKey;
}
```

The SQL of the next candidate mirrors it, oldest `updated_at` first, `LIMIT 1`:
`content->'coverImage'->'generated' IS NOT NULL AND status <> 'rejected' AND (cover_composed IS NULL OR
cover_composed->>'title' IS DISTINCT FROM title OR cover_composed->>'backgroundKey' IS DISTINCT FROM
content->'coverImage'->'generated'->>'assetKey')`. Use the JS function as the single source of the rule in tests,
and assert in a unit test that the SQL and the function agree on a table of rows.

Rationale: requirement 4 says existing posts keep their cover exactly. Today no post has a generated cover (the image
job is still in design), so nothing is composed until the image job (or the editor card) sets one. A post that only
has a stock cover is never composed (no plain-background compositions are made automatically).

**The step.**

```ts
export type ComposeFn = typeof renderComposition;  // from @aom/video, loaded on first use like the render

/** Composes the next post that needs it. Returns true when one was handled (made, stale or failed). */
export async function composeNext(ctx: Ctx, deps: { compose?: ComposeFn } = {}): Promise<boolean> {
  const r = /* next candidate (query above), skipping keys in the failure backoff */;
  if (!r) return false;
  const g = (r.content as BlogContent).coverImage!.generated!;
  const dir = await mkdtemp(join(tmpdir(), 'compose-'));
  try {
    const bg = await readCoverAsset(ctx, g.assetKey, '1280x720');  // largest landscape size of the background
    const bgFile = bg ? join(dir, 'background.png') : null;
    if (bg && bgFile) await writeFile(bgFile, bg);
    const out = await (deps.compose ?? (await loadCompose()))(
      { headline: r.title, kicker: 'New article', background: bgFile },
      dir,
    );
    if (out.blockedRequests) ctx.log.warn({ postId: r.id, blocked: out.blockedRequests }, 'composition: requests refused');
    const images: CoverImages = {
      '1200x630': await readFile(out.files.hero),
      '1080x1080': await readFile(out.files.square),
      '1280x720': await readFile(out.files.video),
    };
    await recordComposedCover(ctx, r.id, images, { backgroundKey: g.assetKey, title: r.title }, {});
  } catch (err) {
    if (isConflict(err, 'stale_cover')) return true;      // changed meanwhile: picked up again next pass
    rememberFailure(r.id, r.title, g.assetKey);           // in-process backoff: 3 tries, then wait 1 hour
    ctx.log.warn({ err, postId: r.id }, 'composition failed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return true;
}
```

- Map `hero` → `1200x630`, `square` → `1080x1080`, `video` → `1280x720` explicitly (do not rely on the key order).
- If the background asset is missing (`bg` null), skip with a warning and back off. Do not compose on the plain
  background, because the post has no picture to brand.
- The headline is the full post title. `renderComposition` clamps it to 90 graphemes for the pixels. The stored
  `title` is the full title, so the staleness check compares like with like.
- The failure backoff is in-process (a `Map` of `postId|title|backgroundKey` → `{ tries, nextAt }`). It is not
  persisted, so a restart tries again. That is acceptable for an idempotent, cheap step, and it needs no new table.
- The `by` origin is `{}` (no user, no key), so `recordComposedCover` appends with `SYSTEM_ACTOR`, as `setGeneratedCover` does. Do not widen
  `BlogOriginSchema.system` (it is the literal `'blog-writer'`, an existing event schema), and do not invent a user.

**Where it runs.** In `videoTick` (`sweep.ts`), inside the render role (`doRender`), **before** the
`videoActive` check. The blog picture does not depend on a YouTube channel. Run one `composeNext` per tick, wrapped
in `.catch` so it can never stop renders:

```ts
if (doRender) await composeNext(ctx, deps).catch((err) => ctx.log.error({ err }, 'composition step failed'));
```

Add `compose?: ComposeFn` to `SweepDeps`, so tests pass a fake that writes three tiny valid PNGs (the generated-cover
card's test PNG helper). Load `renderComposition` lazily, like `defaultRender`, so the API process never imports
Playwright.

If the owner runs no video worker, nothing is composed, and posts keep their generated or stock cover. The approval
panel says so through `composedPending` (section 8). This is the deployment the composition card assumed: Chromium
is only in the video worker image.

### 7. YouTube thumbnail (`apps/server/src/video/sweep.ts`, `youtube.ts`)

`youtube.ts`: widen the client method without breaking the test fakes (they ignore the third argument):

```ts
setThumbnail(accessToken: string, videoId: string, image: string | Uint8Array): Promise<void>;
// body: typeof image === 'string' ? new Uint8Array(await readFile(image)) : image
```

New helper (in `video/compose.ts` or `video/sweep.ts`):

```ts
export const YOUTUBE_THUMB_MAX_BYTES = 2 * 1024 * 1024; // thumbnails.set limit
/**
 * The thumbnail a long video gets: an article's branded 1280x720 image when its blog post has one (and it is within
 * YouTube's limit), else the render's own thumb.png, exactly as before.
 */
export async function youtubeThumbnail(ctx: Ctx, post: Row, renderThumb: string | null):
  Promise<{ image: string | Buffer; source: 'composed' | 'video'; warning?: string } | null> {
  if (post.kind === 'article') {
    const r = await one(ctx.pool, 'SELECT content, cover_composed FROM blog_posts WHERE slug=$1', [post.ref]);
    const pick = r && imageForNetwork('', coverRefOf(r), 'youtube');
    if (pick?.source === 'composed') {
      const data = await readCoverAsset(ctx, (r.cover_composed as BlogComposedCover).assetKey, '1280x720');
      if (data && data.length <= YOUTUBE_THUMB_MAX_BYTES) return { image: data, source: 'composed' };
      const warning = data ? 'thumbnail: the branded image is over 2 MB, the video\'s own thumbnail was used'
                           : 'thumbnail: the branded image was not found, the video\'s own thumbnail was used';
      if (renderThumb && existsSync(renderThumb)) return { image: renderThumb, source: 'video', warning };
      return null;
    }
  }
  return renderThumb && existsSync(renderThumb) ? { image: renderThumb, source: 'video' } : null;
}
```

In `runUpload` (`sweep.ts:683`), replace the condition and keep `step`, `channelMine` and the verified check exactly
as they are:

```ts
const thumb = artifactPath(ctx, artifacts, 'thumb');
const pick = post.format === 'long' ? await youtubeThumbnail(ctx, post, thumb) : null;
if (pick) {
  if (pick.warning) warn(pick.warning);
  await step('thumbnail', async () => { /* unchanged channelMine/verified check */
    await call((t) => ctx.youtube.setThumbnail(t, videoId, pick.image));
  });
}
```

For every non-article video, and for articles without a composed image, `pick.image` is the same `thumb` path as
today, so the calls are identical. Shorts still get no thumbnail. `destinations.ts` is **not touched**.

### 8. Approval screens (web)

- New `apps/web/src/components/blog/NetworkImages.tsx`: takes `post.coverImages` and renders a small grid ("Pictures per
  network"). One row per group:
  - "Blog page and link previews: Facebook, LinkedIn, X, Bluesky": `<img src={url}>` at 1200x630 and a label for the
    source ("Branded picture", "Generated picture", "Standard picture").
  - "YouTube thumbnail (the article's video)": the 1280x720 `<img>`, or "The video's own thumbnail".
  - "Instagram": "Gets the video only. The square picture is ready but not posted yet." If `composedCover` is set,
    also show the 1080x1080 image. Add a `square` entry to the DTO (`imageForNetwork`-style helper in `cover.ts`
    using `coverUrl(..., '1080x1080')`) so the DTO stays the only source of URLs.
  - (revised) When `composedPending` is true: "The branded picture is being made. Until then the picture above is
    used." The text does not say how; it shows no ids or worker names.
  - No ids, keys or file names are shown. The `alt` of each `<img>` is the cover description (`coverImage.alt`).
- Show it in `PlatformBlogPost.tsx` `Editor`, visible **before** "Approve and publish" (every status). Show the same
  component in `PlatformBlogArticle.tsx` `ArticleEditor` when the post exists.
- `VideoReview.tsx`: for an article video whose blog post has a composed image, show "YouTube thumbnail: the article's
  branded picture" with the image. Add an optional `youtubeThumbnailUrl?: string | null` to the `VideoPost` DTO, filled
  in the list/get builders of `video-posts.ts` with one batched query
  `SELECT slug, content, cover_composed FROM blog_posts WHERE slug = ANY($1)` for the article refs, through
  `imageForNetwork('', coverRefOf(r), 'youtube').url`. Absent for all other posts, so their JSON stays unchanged.

### 9. Docs

Add one line in `docs/ARCHITECTURE.md` (blog model): the `BlogPostCoverComposed` event, the `cover_composed` column,
and `imageForNetwork` as the per-network choice. (revised) Add to `docs/VIDEO-RENDERER.md` "Composed images": the
render role of the video worker composes posts that have a generated cover, and composes again after a title or
picture change.

### Data flow

```
generated cover set (image job / editor) --> needsComposition --> video worker render role: composeNext
   readCoverAsset(bg, 1280x720) -> temp file -> renderComposition -> 3 PNGs
   --recordComposedCover--> storeCoverAsset --> blog_cover_assets
                       \--> BlogPostCoverComposed --> blog_posts.cover_composed (+updated_at)
title change (revisePost / updateManualPost)  --> BlogPostCoverComposed{null, title_changed}      --> composed again
background change (setGeneratedCover)         --> BlogPostCoverComposed{null, background_changed} --> composed again
coverRefOf(row) --> coverUrl / imageForNetwork
   blog pages (publicDto): hero, og:image, twitter:image, JSON-LD, list card, RSS  -> 1200x630
   social.ts loadShareable: facebook/linkedin/x/bluesky                             -> 1200x630
   sweep.ts runUpload (article video, long): thumbnails.set                         -> 1280x720 bytes (<= 2 MB)
   instagram                                                                        -> nothing new (video only)
   postDto.coverImages / composedPending / VideoPost.youtubeThumbnailUrl -> approval screens
```

## Acceptance criteria mapping

| Criterion | Design | Test |
| --- | --- | --- |
| A post with a composed image shows the 1200x630 image as hero and in `og:image` | `coverRefOf` in `publicDto`, `coverUrl` precedence | Server render test: record a composed cover (test PNG helper), GET `/blog/<slug>`: hero `<img class="cover" src=".../blog/cover/g/<key>-1200x630.png">`, `og:image`, `twitter:image` and JSON-LD `image` equal it. The asset route serves the PNG. The page cache shows the new image (updated_at bump) |
| YouTube gets the 1280x720 thumbnail (fake client) | `youtubeThumbnail` + `setThumbnail(bytes)` | `video-youtube.test.ts`: make the fake record the third argument. An article video of a post with a composed image → `setThumbnail` gets a Buffer equal to the stored 1280x720 PNG. Over 2 MB → the render thumb path plus a warning. A Short → no call. A post without one → the `thumb.png` path, as before |
| 1080x1080 not sent to Instagram; Instagram unchanged | `imageForNetwork('instagram')` → `video`; `destinations.ts` untouched | Unit: `imageForNetwork` table test (all targets × composed/generated/stock). Existing Instagram suites unchanged and green. `git diff` shows no change in `destinations.ts` |
| Existing posts render and publish the same; replay gives the same projections | Column NULL by default; no existing projector or event changed; `coverRefOf` returns the same object when NULL; `needsComposition` false without a generated cover | The golden snapshots (`blog-cover-golden`) pass **unchanged**. Social payload test for a post without one: same `imageUrl`. YouTube test above. (revised) `composeNext` with a fake compose on a database of stock-only posts: returns false, no event. Replay test: writer, manual and imported posts; snapshot `blog_posts`; `rebuildProjections`; rows equal. Then record a composed cover, change the title, rebuild, and the rows are still equal |
| The approval screen shows the image per network | `postDto.coverImages`, `NetworkImages`, `VideoReview` thumbnail | Web tests: `PlatformBlogPost` with composed `coverImages` shows the three groups with the right `src`; without it, "Standard picture" and "The video's own thumbnail"; with `composedPending`, the "being made" text; no key or id text in the DOM. `VideoReview` shows the thumbnail only when `youtubeThumbnailUrl` is set |
| Security review clean | See below | Reviewer |

Further tests:

- Shared: `BlogComposedCoverSchema` accepts a valid value and refuses a bad key, an uppercase key or an empty title.
  The event round-trips through the event registry.
- Server: `recordComposedCover` stores and records; it is idempotent (no second event); it refuses a stale title and
  a stale background (409) and wrong-size PNGs. `clearComposedCover`. The title change in `revisePost` and
  `updateManualPost` appends the clear event in the same batch, and a revision without a title change keeps the
  image. (revised) `setGeneratedCover` with a new key clears; with the same key and a new prompt keeps.
- (revised) `composeNext` with a fake `compose`: a post with a generated cover gets a composed image whose stored
  sizes match; the fake receives the full title, `'New article'` and a background file holding the 1280x720 bytes;
  the temp dir is removed (also on failure); a failing fake backs off (no tight retry loop); a title change between
  render and record gives no event and the post is composed again on the next call. `videoTick` calls it in the
  render role even with no channel, and not in the publish role. `needsComposition` and the candidate SQL agree on a
  table of rows.
- The source-scan test (only `blog/cover.ts` builds cover URLs) stays green.
- Browser composition itself is not run in agent shells (no Chromium). The devbox check covers one real composition.

## Security notes (for the review)

- No new HTTP route that writes. `recordComposedCover` is internal, and every key is a server-computed sha256 checked
  against `^[0-9a-f]{64}$` before any URL is built (`coverUrl`, `imageForNetwork`) or any query is run
  (`readCoverAsset`).
- (revised) The title reaches the composition page as text. The template HTML-escapes it and renders offline with
  JavaScript off (the composition card's XSS and lockdown tests). The background is written by the server from a
  stored, validated PNG into a fresh `mkdtemp` directory under the OS temp dir. No path comes from a request.
- All HTML output goes through the existing `esc`. The web app renders URLs only in `<img src>` built by the server
  from validated keys.
- The YouTube body comes from the database, not from a path. File paths (`thumb`) stay as today.
- The public JSON exposes only `coverImage.composed.assetKey`. `backgroundKey` and `title` stay in the platform DTO.
- Assets are public to anyone with the key, as decided in the generated-cover card.

## Risks

- **Stale headline**: handled by removing the image on a title change. The worker composes again.
- **No video worker**: nothing is composed. Posts keep their generated or stock cover, and the panel says the branded
  picture is pending.
- **PNG over YouTube's 2 MB**: the render thumbnail is used, with a visible warning.
- **Overlap with "Video thumbnails from the same job"** (same group): that card may change the render's `thumb.png`.
  This card picks the composed 1280x720 at upload time for article videos, so the two do not fight.
- **In-app Help > Blog** still shows the stock cover by `defaultKey`. Out of scope.
- **Page cache**: the projector bumps `updated_at` for both record and clear.

## Assumptions about the dependencies (checked against the landed code)

| # | Assumption | Status |
| --- | --- | --- |
| A1 | The composition card hands the three composed PNGs to the server at one point and does not record them on the post | **Did not hold.** It records nothing (holds), but it has no server hand-over at all: `renderComposition` is only in `packages/video`, and its design gives the server side to this card. Chromium is only in the video worker. Revised: this card adds `composeNext` in the worker's render role (6b), `recordComposedCover` takes buffers only, and a background change also clears the image |
| A2 | The outputs are exactly 1200x630, 1080x1080 and 1280x720 PNGs that pass `storeCoverAsset` | Holds: PNG screenshots at the viewport size with `deviceScaleFactor: 1`. The keys are `hero`/`square`/`video`, mapped explicitly |
| A3 | The 1280x720 PNG is normally under 2 MB | Holds for the plain and illustration backgrounds (tens of KB). Only photographic backgrounds could come near it; the fallback and the warning stay |
| A4 | The composition can be run again for a post after a title change | Holds: `renderComposition` is stateless. With A1 revised, this card's worker step composes again automatically |
| A5 | The generated-cover card merged as designed (`coverUrl`, `CoverRef`, `blog_cover_assets`, `storeCoverAsset`, `readCoverAsset`, `missingCoverAssets`, migration 3040, golden snapshots) | Holds |
| A6 | A background chosen by the image job is in `coverImage.generated` (raw, no overlay), and the composed image is separate | Holds: `BlogGeneratedCoverSchema` is `{ assetKey, prompt, style, candidates }`, and the composition card writes nothing to it |
