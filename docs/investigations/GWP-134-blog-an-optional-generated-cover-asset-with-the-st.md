# Blog: an optional generated cover asset, with the stock cover as the fallback everywhere

## Question

A blog post today always shows one of six stock pictures (`/blog/cover/<defaultKey>.png`) on the list card, the article
hero, `og:image`/`twitter:image`/JSON-LD, the RSS body and enclosure, and the social share `imageUrl`. How can a post carry
an optional generated cover (stored in three sizes, served from stable cacheable URLs) so that every one of those places uses
it when present and falls back to the stock cover otherwise, without changing how existing posts project or render?

This card builds the data model, the event, the asset store, the asset route and the single URL helper. It does not
generate images (that is a later card) and adds no editor UI.

## Findings

### Where the cover lives today

- `packages/shared/src/blog/schema.ts`: `BlogContentSchema.coverImage = { defaultKey: enum(BLOG_COVER_KEYS), alt }`.
  `ManualBlogContentSchema`, `ApiPatchPostSchema` (`.omit({slug}).partial()`), `BlogPostSchema`, `PublicBlogPostSchema`
  (`pick({coverImage})`), `BundlePostSchema` and `BlogEventContentSchema` all derive from it, so a new optional field
  on `coverImage` flows into every one of them without further type work.
- Projection (`apps/server/src/projections/blog.ts`): `blog_posts.content` is the whole `BlogContent` as jsonb, written
  by `BlogPostSubmitted`, `BlogPostImported` and `BlogPostRevised`. `blog_posts` is in `PROJECTION_TABLES` (truncated and
  replayed by `rebuildProjections`).
- `contentHash` is `sha256(title\nbody)`: the cover is not part of it.
- Writers of `content`:
  - `submitPost` / `revisePost` (`commands/blog.ts`), used by the agent API and the platform PATCH route.
    `revisePost` merges **shallowly** (`{...r.content, ...patch}`): a patch with `coverImage` replaces the whole object.
  - `createManualPost` / `updateManualPost` (`commands/blog-manual.ts`): `updateManualPost` rebuilds the whole content
    from the request (`manualContent`), so the cover object is rebuilt from `{defaultKey, alt}` on every save.
  - The platform editor (`apps/web/src/pages/platform/PlatformBlogPost.tsx:109`) sends `coverImage: {defaultKey, alt}`.
  - Consequence: without care, any save in the platform editor or any API PATCH of `coverImage` would silently drop a
    generated cover. The design carries it over (below).
- Cover URL builders (all by hand today):
  - `apps/server/src/blog/render.ts:137` `coverUrl(origin, key)`, used by `card` (:151), `postPage` (:216 hero, `og:image`,
    `twitter:image`, JSON-LD `image`), `RELEASE_COVER` (:269, release pages) and `rssFeed` (:430 body `<img>`,
    `<enclosure>`, `<media:content>`).
  - `apps/server/src/commands/social.ts` `loadShareable`: :409 (video cross-post, `c.coverKey`), :425 (release,
    `c.coverKey`), :440 (blog post, `coverImage.defaultKey`).
  - `apps/server/src/video/renders.ts` reads the stock cover folder on disk (not a URL): out of scope.
- Share networks: `SOCIAL_NETWORKS = facebook, linkedin, x, bluesky`. Instagram is a channel network
  (`SOCIAL_CHANNEL_NETWORKS`) used only for video; `loadShareable` never sees it today. The size mapping
  (Instagram 1080x1080, everything else 1200x630) is still implemented as one function so the later card can use it.
- "Mail body": the digest mail has no cover; the cover in mail clients is the RSS `content:encoded` body. Covered by
  `rssFeed`.
- Public serving: `routes/blog-public.ts:225-240` registers `/blog/cover/:file` only without the web build; in
  production `@fastify/static` (`wildcard: false`) serves the stock files and the not-found handler answers **index.html
  with 200** for any other GET outside `/api/`. So a path that matches no route would not be a 404 in production: the
  new route must catch the whole `/blog/cover/g/*` prefix itself.
- The page cache in `blog-public.ts` (`serve`) is keyed by a version built from `max(updated_at)` of published posts.
  A cover change must bump `blog_posts.updated_at`, or the cached list/article/RSS keeps the old image.
- Binary storage precedent: hand-written article images are bytes in Postgres (`blog_images`, migration 2860, no
  foreign key, not a projection table, served by `/blog/media/:file` via `readBlogImage` with `nosniff` and
  `content-security-policy: default-src 'none'; sandbox`).
- Bundle carry-over (`blog/bundle/export.ts`, `import.ts`): posts travel as `content` jsonb; asset bytes would not.
- Audit: every blog event has an entry in `projections/platform-audit.ts`.

### Release posts (planner's open point)

Releases carry `coverKey: 'release'` (and video cross-posts `coverKey: 'how-to'`), not `coverImage`. Decision: they also
go through `coverUrl`, passing `{ defaultKey: c.coverKey }` with no `generated`. The output is byte-identical
(`<origin>/blog/cover/release.png`) and the rule "only `coverUrl` builds a cover URL" holds without exceptions.

## Options

### Where the generated cover is stored in the post

| Option | For | Against |
| --- | --- | --- |
| **A. Inside `content.coverImage.generated` (jsonb), set by content events and by a new cover event** | Matches requirement 1 literally; every derived schema and DTO picks it up; the API round-trips it; one source of truth per post | Revisions must carry it over, or a save drops it |
| B. Separate column `blog_posts.cover_generated`, merged into the DTO on read | Revisions can never drop it | Two places to read; API-supplied value needs translating into the cover event; every DTO builder must merge |

**Choice: A**, with an explicit carry-over helper used by both revision paths. The event payload always carries the full
resulting content, so replay needs no merge logic.

### Event shape

| Option | For | Against |
| --- | --- | --- |
| **New `BlogPostCoverChosen { postId, generated: object \| null, by }`** | One event for chosen and cleared; old events untouched; clear audit line | One more projector |
| Optional field on `BlogPostRevised` | No new event | A cover change would look like a text revision (resubmit, warnings, hash); clearing would be a content rewrite |

**Choice: the new event.** `generated: null` clears.

### Asset storage

| Option | For | Against |
| --- | --- | --- |
| **Postgres table `blog_cover_assets` (bytea), like `blog_images`** | Nothing from the URL ever touches the file system; backed up with the database; same pattern as article images; works in every deployment | A migration; bytes in the DB (three PNGs of roughly 100-500 KB per asset, fine at blog volume) |
| Files under a data directory | No migration | Needs a writable volume in every deployment; path construction from a key (even validated) is exactly what the security review will probe |

**Choice: the table.** The table is operational (not a projection, no foreign key), so `rebuildProjections` never
touches it, exactly like `blog_images`.

### Asset key

Content hash, computed by the server: `assetKey = sha256hex(sha256hex(png1200x630) + "\n" + sha256hex(png1080x1080) + "\n" + sha256hex(png1280x720))`,
64 lowercase hex characters. Same bytes give the same key (idempotent store), different bytes give a different URL, so
`immutable` caching is safe.

### Public visibility of assets

Assets are served to anyone who has the key, whatever the post's status. Keys are 256-bit content hashes that only
appear in platform/API responses until the post is published, so they are not guessable, and binding the bytes to a
post status would contradict `immutable` caching. Recorded here so the security review sees it was a decision.

## Recommendation and design

### 1. Shared constants and schema (`packages/shared`)

`src/blog/constants.ts`:

```ts
/** Sizes of a generated cover: social/OG card, square (Instagram), 16:9 (video, wide). */
export const BLOG_COVER_SIZES = ['1200x630', '1080x1080', '1280x720'] as const;
export type BlogCoverSize = (typeof BLOG_COVER_SIZES)[number];
/** A generated cover's key: the server's sha256 (hex) over its three PNGs. */
export const BLOG_COVER_ASSET_KEY_RE = /^[0-9a-f]{64}$/;
/** The file part of a generated cover URL: `<assetKey>-<size>.png`. */
export const BLOG_COVER_ASSET_FILE_RE = /^([0-9a-f]{64})-(1200x630|1080x1080|1280x720)\.png$/;
export const BLOG_COVER_ASSET = { maxBytes: 5 * 1024 * 1024, candidatesMax: 8 } as const;
```

`src/blog/schema.ts`:

```ts
const CoverAssetKey = z.string().regex(BLOG_COVER_ASSET_KEY_RE, 'a cover asset key is 64 lowercase hex characters');
export const BlogGeneratedCoverSchema = z.object({
  assetKey: CoverAssetKey,
  prompt: z.string().trim().min(1).max(2000),
  style: z.string().trim().min(1).max(100),
  candidates: z.array(CoverAssetKey).max(BLOG_COVER_ASSET.candidatesMax)
    .refine((l) => new Set(l).size === l.length, 'duplicate candidate').optional(),
});
export type BlogGeneratedCover = z.infer<typeof BlogGeneratedCoverSchema>;

coverImage: z.object({
  defaultKey: z.enum(BLOG_COVER_KEYS),
  alt: z.string().min(5).max(200),
  /** Optional generated cover; absent: the stock cover of `defaultKey` everywhere. */
  generated: BlogGeneratedCoverSchema.optional(),
}),
```

Export the new names from the package index. `ManualBlogContentSchema`, `ApiPatchPostSchema`, `BlogPostSchema`,
`PublicBlogPostSchema`, `PublicBlogPostFullSchema`, `BundlePostSchema` and `BlogEventContentSchema` inherit the field;
no edit needed in `api/blog.ts` beyond confirming the types (requirement 1). Do **not** add `generated` to
`ManualPostRequestSchema.coverImage` (api/blog.ts:198): there is no cover UI in this card, and the carry-over keeps an
existing one.

### 2. Event (`packages/shared/src/events/blog.ts`)

Append to `blogEvents` (never edit existing ones):

```ts
/** A generated cover was chosen for the post (`generated`), or cleared (`null`: the stock cover again). */
defineEvent('BlogPostCoverChosen', z.object({
  postId: Id,
  generated: BlogGeneratedCoverSchema.nullable(),
  by: BlogOriginSchema,
})),
```

### 3. Projection (`apps/server/src/projections/blog.ts`)

```ts
BlogPostCoverChosen: async (tx, e) => {
  const p = (e.event as EventOf<'BlogPostCoverChosen'>).payload;
  await exec(tx,
    `UPDATE blog_posts SET
       content = CASE WHEN $2::jsonb IS NULL THEN content #- '{coverImage,generated}'
                      ELSE jsonb_set(content, '{coverImage,generated}', $2::jsonb, true) END,
       updated_at = $3
     WHERE id = $1`,
    [p.postId, p.generated ? JSON.stringify(p.generated) : null, e.createdAt]);
},
```

`updated_at` must move: it is the version of the public page cache. The existing projectors are untouched, so a replay
of an old log produces the same rows. Add a `BlogPostCoverChosen` entry in `projections/platform-audit.ts`
("Blog post cover chosen: <title>" / "Blog post cover cleared: <title>", details `{ postId, assetKey | null }`).

### 4. Storage and commands (new `apps/server/src/commands/blog-cover.ts`)

```ts
export type CoverImages = Record<BlogCoverSize, Buffer>;

/** Stores the three PNGs of one generated cover; returns its key. Idempotent (same bytes, same key). */
export async function storeCoverAsset(ctx: Ctx, images: CoverImages, by: { userId?: string } = {}): Promise<string>;
/** The PNG of one size, or null. Only called with a key and size that passed BLOG_COVER_ASSET_FILE_RE. */
export async function readCoverAsset(ctx: Ctx, assetKey: string, size: BlogCoverSize): Promise<Buffer | null>;
/** Keys (of the chosen cover and its candidates) that are not stored in all three sizes. */
export async function missingCoverAssets(ctx: Ctx | Queryable, keys: string[]): Promise<string[]>;
/** Choose (object) or clear (null) the generated cover of a post: appends BlogPostCoverChosen. */
export async function setGeneratedCover(ctx: Ctx, postId: string, generated: BlogGeneratedCover | null, by: Origin): Promise<BlogPost>;
/** A revision that does not mention `generated` keeps the post's current one. */
export function keepGeneratedCover(next: BlogContent, prev: BlogContent): BlogContent;
```

`storeCoverAsset` rules (each size): a Buffer, 1 byte to `BLOG_COVER_ASSET.maxBytes`; PNG signature
`89 50 4E 47 0D 0A 1A 0A`; bytes 12-15 are `IHDR`; width (uint32 BE at 16) and height (at 20) equal the size. Anything
else: `badRequest('invalid_cover_image', '<size>: <reason>')`. Compute the key as above and insert the three rows in one
transaction with `ON CONFLICT (asset_key, size) DO NOTHING`. No file system, no user path anywhere.

`setGeneratedCover`: parse `generated` with `BlogGeneratedCoverSchema` (400 `validation_error` with field paths);
post must exist (404 `post_not_found`); `missingCoverAssets([assetKey, ...candidates])` must be empty (400
`validation_error`, field `coverImage.generated.assetKey` / `candidates`, message "no stored cover image has this
key"); no-op (no event) when the stored value already equals the request (`null` and absent are equal); else append
`BlogPostCoverChosen` on `blogStream(postId)` with actor/scope as `revisePost` does. Return `getPost`.

`keepGeneratedCover`: `next.coverImage.generated ? next : prev.coverImage.generated ? {...next, coverImage: {...next.coverImage, generated: prev.coverImage.generated}} : next`.

Wiring in existing commands (minimal, behaviour unchanged for posts without `generated`):

- `submitPost` (`commands/blog.ts`): after `contentErrors`, if `content.coverImage.generated` is set, check
  `missingCoverAssets` and refuse as above. No query when absent.
- `revisePost`: `const content = keepGeneratedCover({...r.content, ...patch}, r.content)`; then, if `generated` differs
  from the stored one, check `missingCoverAssets`. The idempotency check stays as it is.
- `updateManualPost` (`commands/blog-manual.ts`): `const content = keepGeneratedCover(manualContent(req, slug), old)`.
  `manualContent` and its `defaultKey` default (first tag) are not changed.

No new HTTP endpoint for choosing or clearing in this card: `setGeneratedCover` and `storeCoverAsset` are the functions
the image-generation card and a later picker UI call. The API can still set `generated` through content (requirement
"round-trips"). Clearing through the API is not offered (a PATCH that omits `generated` keeps it); say so in the docs.

### 5. Migration (`apps/server/migrations/<next free number>_blog_cover_assets.sql`, 3040 at the time of writing)

```sql
-- Generated blog covers (three PNG sizes per content-hash key). Operational: not a projection, no foreign key,
-- untouched by a projection rebuild (like blog_images).
CREATE TABLE IF NOT EXISTS blog_cover_assets (
  asset_key  text NOT NULL CHECK (asset_key ~ '^[0-9a-f]{64}$'),
  size       text NOT NULL CHECK (size IN ('1200x630', '1080x1080', '1280x720')),
  bytes      integer NOT NULL,
  sha256     text NOT NULL,
  data       bytea NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (asset_key, size)
);
```

Do not add it to `PROJECTION_TABLES` or `SAVED` (no FK, so the cascade guard ignores it).

### 6. The URL helper (new `apps/server/src/blog/cover.ts`)

```ts
export interface CoverRef { defaultKey: string; generated?: { assetKey: string } | undefined }

/** The one place that builds a cover URL: the generated asset of `size` when there is one, else the stock cover. */
export function coverUrl(origin: string, cover: CoverRef, size: BlogCoverSize = '1200x630'): string {
  const g = cover.generated;
  return g && BLOG_COVER_ASSET_KEY_RE.test(g.assetKey)
    ? `${origin}/blog/cover/g/${g.assetKey}-${size}.png`
    : `${origin}/blog/cover/${cover.defaultKey}.png`;
}
/** Instagram is square; every other network gets the 1200x630 card. */
export const socialCoverSize = (n: SocialChannelNetwork): BlogCoverSize => (n === 'instagram' ? '1080x1080' : '1200x630');
/** `<key>-<size>.png` -> parts, or null. The only parser of an asset file name. */
export function parseCoverAssetFile(file: string): { assetKey: string; size: BlogCoverSize } | null;
```

The card's `coverUrl(post, size)` takes `origin` too, because every caller has it and the module stays pure. The stock
branch is character-for-character today's string.

Callers:

| Site | Change |
| --- | --- |
| `render.ts` `card` | `coverUrl(origin, p.coverImage)` |
| `render.ts` `postPage` | `const image = coverUrl(origin, post.coverImage)` (hero, `og:image`, `twitter:image`, JSON-LD all use `image`) |
| `render.ts` `RELEASE_COVER` | `coverUrl(origin, { defaultKey: 'release' })` |
| `render.ts` `rssFeed` | `p.coverImage?.defaultKey ? coverUrl(origin, p.coverImage) : ''` (keep the guard) |
| `social.ts` :409 video | `coverUrl(origin, { defaultKey: c.coverKey }, socialCoverSize(network))` |
| `social.ts` :425 release | same with the release `coverKey` |
| `social.ts` :440 blog post | `coverUrl(origin, content.coverImage, socialCoverSize(network))` |

Delete the private `coverUrl` in `render.ts`. `video/renders.ts` stays as is (file path, not a URL).

### 7. Asset route (`apps/server/src/routes/blog-public.ts`)

Registered **always** (outside the `if (!ctx.config.serveWeb)` block), next to `/blog/cover/:file`:

```ts
// Generated covers: content-addressed PNGs from blog_cover_assets. The whole prefix is caught here, so a path that
// is not exactly <64 hex>-<size>.png answers 404 (never the SPA). Nothing from the URL reaches the file system.
app.get('/blog/cover/g/*', async (req, reply) => {
  const m = parseCoverAssetFile((req.params as { '*': string })['*'] ?? '');
  if (!m) return reply.code(404).send();
  const data = await readCoverAsset(ctx, m.assetKey, m.size);
  if (!data) return reply.code(404).send();
  return reply
    .header('cache-control', 'public, max-age=31536000, immutable')
    .header('etag', `"${m.assetKey}-${m.size}"`)
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('content-disposition', 'inline')
    .type('image/png')
    .send(data);
});
```

Do not put a zod regex on the param: a schema failure answers 400, the acceptance wants 404. The wildcard receives the
decoded rest of the path, so `..%2f..`, `%2e%2e%2f`, `//etc/passwd`, extra segments and query tricks all fail the
anchored regex. `readCoverAsset` is one parameterised primary-key lookup.

### 8. Bundle carry-over (`blog/bundle/export.ts`, `import.ts`)

Asset bytes are not in a bundle. Export: drop `content.coverImage.generated` from each post and add a `record` finding
"generated cover not carried over; the stock cover is used". Import: drop it again before `BlogPostImported` (a bundle
from a newer install). Posts without it are unchanged, so `blog-bundle.test.ts` stays green as is.

### 9. Docs

- `docs/BLOG-API.md`: in the field table, `coverImage` gains optional `generated: { assetKey, prompt, style,
  candidates? }` with the rules (64 hex key of an image already stored on the server, otherwise 400; prompt 1-2000;
  style 1-100; at most 8 unique candidates). A short "Generated covers" subsection: what it does (replaces the stock
  picture on the list, article, preview cards, RSS and social posts; Instagram uses the square size), the URL pattern
  `/blog/cover/g/<assetKey>-<1200x630|1080x1080|1280x720>.png` with `Cache-Control: public, max-age=31536000,
  immutable`, that a revision which does not mention `generated` keeps it, and that leaving it out on a new post gives
  exactly today's behaviour. Keep the existing example; optionally add a second example with `generated`.
- `docs/ARCHITECTURE.md` (blog model paragraph ~2363 and rendering ~2365): the new event, the operational table, the
  route, and `blog/cover.ts` as the only cover URL builder.

### Data flow summary

```
storeCoverAsset(bytes x3) --> blog_cover_assets (key = sha256 over the three PNG hashes)
setGeneratedCover(post, {assetKey,...}|null) --> BlogPostCoverChosen --> blog_posts.content.coverImage.generated (+updated_at)
API submit/revise with coverImage.generated --> BlogPostSubmitted/Revised content (assets checked first)
render/social --> coverUrl(origin, coverImage, size) --> /blog/cover/g/<key>-<size>.png | /blog/cover/<defaultKey>.png
GET /blog/cover/g/* --> parseCoverAssetFile --> readCoverAsset --> image/png, immutable | 404
```

## Acceptance criteria mapping

| Criterion | Design | Test |
| --- | --- | --- |
| Replay: existing posts project and render byte-identical | No existing projector or event changes; `coverUrl` stock branch is today's string; the field is optional everywhere | **First commit, before any source change**: golden test rendering `listPage`, `postPage`, `rssFeed`, `releasePage` for fixture posts without `generated`, and the social payloads (blog, release) captured through the existing fake client, written with `toMatchFileSnapshot` under `test/__snapshots__/`. Must pass unchanged after the work. Plus a DB replay test: create posts (writer, manual, imported), snapshot `blog_posts`, `rebuildProjections`, compare rows |
| Generated cover on card, hero, og:image, RSS/mail (1200x630), social (Instagram 1080x1080, others 1200x630) | `coverUrl` at every site; `socialCoverSize` | Render tests with `generated` set; social test asserts the URL per network; unit test of `socialCoverSize('instagram')` |
| Clearing falls back everywhere; replay reproduces both states | `BlogPostCoverChosen{generated:null}` projector removes the key | Server test: store asset, `setGeneratedCover`, assert public `/blog`, `/blog/:slug`, `/blog/rss.xml` and share payload; clear and assert stock; `rebuildProjections` after each and compare rows; page cache invalidated (updated_at bump) |
| Asset route: 200 PNG + immutable cache; 404 for unknown key, unknown size, traversal; never outside the store | Wildcard route + anchored regex + DB lookup only | Route test: seeded asset 200, `content-type: image/png`, `cache-control` contains `immutable` and `max-age=31536000`; 404 for unknown key, `-999x999`, `-1200x630.jpg`, uppercase hex, `../x`, `..%2f..%2fetc%2fpasswd`, `%2e%2e%2f`, `//etc/passwd`, `/blog/cover/g/a/b.png`; run once with `serveWeb` behaviour in mind (the route is outside the `!serveWeb` block) |
| API without `generated` works as today; invalid `generated` rejected clearly | Schema optional; zod messages; `missingCoverAssets` | Blog API tests: create/patch without it unchanged; with a stored key round-trips (GET returns it); missing assetKey, bad hex, duplicate candidates, unknown key all 400 with the field path; a later PATCH of `coverImage: {defaultKey, alt}` keeps `generated` |
| `coverUrl` is the only builder | `blog/cover.ts` | Source-scan test (reads the `.ts` files under `apps/server/src` with `node:fs`): no file in `apps/server/src` except `blog/cover.ts` contains `` /blog/cover/${ `` or `'/blog/cover/' +` |
| Docs | §9 | Review |
| Security review clean | No FS, strict regex, PNG validation, size cap, nosniff + sandbox CSP, unguessable keys | Reviewer |

Shared unit tests (`packages/shared`): `BlogContentSchema` accepts no `generated` and a valid one; rejects missing
`assetKey`, a 63-char or uppercase key, a non-hex key, empty prompt, 9 candidates, duplicate candidates. Server unit:
`coverUrl` stock vs each of the three sizes; `parseCoverAssetFile` table test; `storeCoverAsset` refuses wrong size,
non-PNG, empty, oversized, and is idempotent (same key twice, one row per size). Test PNGs: a small helper that writes a
real PNG of the right dimensions with `node:zlib` (solid colour) so no fixture binaries are committed.

Existing suites stay unchanged and green: `blog-rss`, `blog-social`, `blog-bundle`, `blog-launch`,
`releases-index-render`, `blog-public` (stock route test :81-85), `social-release`, `blog-manual`, `blog`.

## Risks

- **Dropping a generated cover on save** (platform editor, manual article editor, API PATCH): mitigated by
  `keepGeneratedCover` in `revisePost` and `updateManualPost`; tested.
- **Stale public pages** after a cover change: mitigated by bumping `updated_at` in the projector (the cache version).
- **Production 200 for unmatched paths** (SPA fallback): mitigated by the wildcard route on the whole prefix.
- **Zod param validation returns 400**: do not use a schema regex on the route param.
- **Unknown asset keys in content** (broken images): refused at submit/revise/choose; bundle import strips them.
- **Public exposure of `prompt`/`candidates`** in the public JSON (`/api/blog/posts`) and the agent API: accepted; the
  prompt is derived from the published article and candidates are unguessable keys of brand images. If the owner wants
  them hidden, strip them in `publicDto` later; the renderer only needs `assetKey`.
- **Database size**: three PNGs per asset plus up to 8 candidates per post; acceptable at blog volume. Garbage collection
  of unused candidates is a follow-up, not this card.
- Release posts keep the stock path through `coverUrl`; `video/renders.ts` still reads the stock folder (out of scope).
