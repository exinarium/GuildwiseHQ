# Blog branded cover: clear on API cover edits, guard recordComposedCover, never serve a stale composed cover

Follow-up to the branded (composed) blog cover work. Server only (`apps/server`). No new event type, no new clear
reason, no migration.

## The question

A post's composed cover has the post title and the generated background baked into its pixels. Three gaps let an
out-of-date composed image show as the blog hero, og:image, link-card share image or Instagram Reel cover until the
next video worker tick makes a new one:

1. `revisePost` clears the composed cover in the same batch when the **title** changes, but not when an API patch
   changes the **generated cover key** (`setGeneratedCover` and the stock picker already do).
2. `recordComposedCover` checks the title and background the image was made for, but has no expected-version guard,
   and it stores the PNGs before any check (a refusal leaves unused assets).
3. `coverRefOf` (and `postDto.composedCover`) return whatever `cover_composed` holds, without comparing its
   `title`/`backgroundKey` with the post.

## Findings

### Where the composed cover is written

| Path | File | Clears composed? |
| --- | --- | --- |
| `setGeneratedCover` | `commands/blog-cover.ts:188-241` | yes, `background_changed`, same batch, when the key changes |
| stock picker | `commands/cover-picker.ts:185-216` | yes, `background_changed`, same batch |
| `revisePost` (API and platform) | `commands/blog.ts:544-595` | title only (`composedClearedByTitle`) |
| manual article revise | `commands/blog-manual.ts:108-162` | title only (`composedClearedByTitle`) |
| `recordComposedCover` | `commands/blog-cover.ts:248-286` | writes it; only caller is `composeNext` |
| `clearComposedCover` | `commands/blog-cover.ts:289-307` | explicit clear |

Through `revisePost` the key can change only from one picture to another: `keepGeneratedCover` keeps the current
generated cover when the patch does not name one, and `coverFromInput` validates a named one. A manual revise keeps
the generated cover too (`keepGeneratedCover(..., old)`), so it cannot change the key today. The helper below still
covers both so the rule lives in one place.

### Where the composed cover is read

Every reader goes through `coverRefOf(r)` in `commands/blog.ts:231`, except one raw read:

| Reader | File | Row columns it has |
| --- | --- | --- |
| `postDto` `coverImages`, `squareImageUrl` | `commands/blog.ts:300,302` | full row (`SELECT_POST`) |
| `postDto.composedCover` (**raw `cover_composed`**) | `commands/blog.ts:301` | full row |
| `publicCoverOf` → `publicDto` → page hero, og:image, twitter:image, RSS, public JSON | `commands/blog.ts:377-381`, `blog/render.ts:216,226,430` | full row |
| `loadShareable` (Facebook, LinkedIn, X, Bluesky link cards) | `commands/social.ts:451` | `SELECT *` |
| `instagramCoverKey` (Reel cover at container time) | `video/instagram-cover.ts:48-49` | **`content, cover_composed` only, no `title`** |
| `instagramCoverKeys` (video post list DTO, `video-posts.ts:481`) | `video/instagram-cover.ts:80-86` | **`slug, content, cover_composed` only, no `title`** |
| `isCurrentComposedKey` (public JPEG copy allow-list) | `video/instagram-cover.ts:63-71` | SQL on `cover_composed->>'assetKey'` only |

YouTube: by ledger decision fa2fd9a1 the YouTube thumbnail of every video post is the render's own thumbnail (built
from the generated background, at most 5 title words); the composed cover is never sent to YouTube
(`imageForNetwork(..., 'youtube')` returns `source: 'video'`, and `video-youtube.test.ts:483` checks it). So the
"YouTube cover" acceptance item is already met and stays met; only the Instagram Reel cover reads the composed image.

**Trap:** the two Instagram queries do not select `title`. Once `coverRefOf` compares titles, those rows would never
match and every Instagram cover would silently disappear. They must select `title` as well.

### The version source (open question from planning)

`blog_posts` has no version column (`migrations/1450_blog.sql`). Two candidates:

| | Event stream version of `blog-<postId>` | `blog_posts.updated_at` |
| --- | --- | --- |
| Exactness | integer, +1 for every event on the post's stream | timestamp from `ctx.clock`; two events in the same millisecond (or a frozen test clock) look equal |
| Coverage | every post event: submitted, revised, published, rejected, unpublished, cover chosen, stock chosen, composed, cover regeneration requested | only events whose projector sets `updated_at` |
| Atomic guard | the event store already enforces `expectedVersion` per stream inside the append lock (`eventstore/pg-event-store.ts:83-87`, `ConcurrencyError`) | would need a hand-written check under `withAppendTx` |
| Schema change | none (`events` has `UNIQUE (stream_id, stream_version)`, an index lookup) | none |

**Choice: the event stream version of `blogStream(postId)`.** It is exact, it is what the event store already
guards, and it needs no migration.

Cost: events on the stream that do not change the title or background (publish, summary edit, cover regeneration
request) also make an in-flight composition stale. That costs one wasted render, then the next tick composes again.
There is no retry storm: `videoTick` calls `composeNext` once per tick (`video/sweep.ts:1819-1822`), and a stale
refusal returns `true` without touching the failure counter (`video/compose.ts:101`).

### composeNext today

`composeNext` already catches `HttpError` with code `stale_cover`, returns `true` and does not call
`rememberFailure`, so the post is not backed off and stays in `COMPOSE_CANDIDATES_SQL` (its `cover_composed` is
unchanged or null). Reusing the same `stale_cover` code for the version refusal gives "recompose on a later tick" for
free. `COMPOSE_CANDIDATES_SQL` and `needsComposition` already select posts whose composed title or background differ,
so a stale-but-not-cleared composed cover is recomposed on the next tick. No change is needed there.

### The E2E spec

`e2e/tests/blog-composed-cover.spec.ts` seeds a post titled `Composed cover check <slug>` whose `cover_composed` has
`title: 'x'`. After this change that composed cover is stale by definition, so the first test (og:image uses the
composed key) would fail, and so would the JPEG test if `isCurrentComposedKey` gets the match. The seed must use the
post's real title. This is recorded for the tester (`aom e2e-change`); the builder does not touch it.

## Options compared

**Clearing on API cover edits.** (a) Append the `background_changed` clear in `revisePost` only. (b) Generalise
`composedClearedByTitle` into one helper that returns at most one clear event for a revision (title first, otherwise
background), and use it in `revisePost` and the manual revise. **(b)**: one rule, one event, both revise paths.

**Version guard.** (a) Pre-check only. (b) `expectedVersion` on the append only. (c) Both: a pre-check before storing
the PNGs (no orphan assets in the common case) and `expectedVersion` on the append (closes the race between check and
append). **(c)**.

**Read-time match.** (a) Patch each reader. (b) One helper `currentComposed(r)` used by `coverRefOf` and
`postDto.composedCover`, plus the matching SQL predicate where a reader filters in SQL. **(b)**.

## Recommendation and design

### 1. `apps/server/src/commands/blog.ts`

**New helper `currentComposed`** (next to `coverRefOf`):

```ts
/** The post's composed cover when it was made from the post's current title and background; null otherwise. */
export function currentComposed(r: Row): BlogComposedCover | null {
  const c = r.cover_composed as BlogComposedCover | null | undefined;
  if (!c) return null;
  const background = (r.content as BlogContent).coverImage?.generated?.assetKey ?? null;
  return c.title === r.title && c.backgroundKey === background ? c : null;
}
```

The comparison is the same as `recordComposedCover`'s (`?? null` on both sides).

**`coverRefOf`** uses it:

```ts
export function coverRefOf(r: Row): BlogContent['coverImage'] & { composed?: { assetKey: string } } {
  const c = (r.content as BlogContent).coverImage;
  const k = currentComposed(r)?.assetKey;
  return k ? { ...c, composed: { assetKey: k } } : c; // no (current) composed image: the very same object as before
}
```

**`postDto`**: `composedCover: currentComposed(r)` instead of the raw column. `composedPending: needsComposition(r)`
stays (it is already true for a stale one).

**`needsComposition`** stays as it is (its SQL twin is tested for agreement). It may be rewritten as
`!!g?.assetKey && r.status !== 'rejected' && !currentComposed(r)`, which is equivalent; optional.

**Replace `composedClearedByTitle` with `composedClearedByRevision`:**

```ts
/**
 * The event that removes a post's branded image when a revision changes what is baked into it (the title, or the
 * generated background under it), to append in the same batch as the revision. At most one event; none when both stay
 * or the post has no branded image.
 */
export function composedClearedByRevision(r: Row, next: BlogContent, by: Origin) {
  if (!r.cover_composed) return [];
  const prevKey = (r.content as BlogContent).coverImage?.generated?.assetKey ?? null;
  const nextKey = next.coverImage?.generated?.assetKey ?? null;
  const reason =
    next.title !== r.title ? ('title_changed' as const)
    : nextKey !== prevKey ? ('background_changed' as const)
    : null;
  if (!reason) return [];
  return [{
    streamId: blogStream(r.id),
    event: { type: 'BlogPostCoverComposed' as const, payload: { postId: r.id as string, composed: null, reason, by } },
    actor: by.userId ? userActor(by.userId) : SYSTEM_ACTOR,
    scope: adminScope,
  }];
}
```

Call sites: `revisePost` (`blog.ts:592`) `...composedClearedByRevision(r, content, by)`, and the manual revise
(`blog-manual.ts:160`) `...composedClearedByRevision(r, content, { userId: user.id })`. `composedClearedByTitle` has no
other caller and is removed. `'background_changed'` is already a valid reason in the event schema and projector
(`setGeneratedCover` uses it), so no shared schema change.

**New helper `blogStreamVersion`:**

```ts
/** The current version of a post's event stream (0: no events). */
export async function blogStreamVersion(db: Queryable, postId: string): Promise<number> {
  const r = await one<{ v: number }>(
    db,
    'SELECT COALESCE(max(stream_version), 0)::int AS v FROM events WHERE stream_id = $1',
    [blogStream(postId)],
  );
  return r?.v ?? 0;
}
```

(Use whatever pool/tx type `one` already takes in this file.)

### 2. `apps/server/src/commands/blog-cover.ts` — `recordComposedCover`

New required parameter `expectedVersion: number` (the post's stream version the image was composed from). The
signature becomes `recordComposedCover(ctx, postId, images, meta, by, expectedVersion)`. Order of work:

1. `getPostRow`; not found → `notFound` (as today).
2. Validate `meta` before storing anything:
   `BlogComposedCoverSchema.omit({ assetKey: true }).safeParse(meta)` → `badRequest('validation_error', ...)`.
3. `const current = await blogStreamVersion(ctx.pool, postId)`; if `current !== expectedVersion` →
   `conflict('stale_cover', 'the post changed while the image was made')`. Nothing stored.
4. Title/background check (existing) → `conflict('stale_cover', ...)`. Nothing stored.
5. `storeCoverAsset(ctx, images)` (image checks → 400 `invalid_cover_image`, as today).
6. Same-value no-op (existing).
7. `ctx.store.append([{ ...as today, expectedVersion: current }])`. Catch `ConcurrencyError` (from
   `eventstore/types.ts`) and rethrow as `conflict('stale_cover', ...)`. Only in this narrow race can the stored PNGs
   be left unused; assets are content-addressed and harmless, so that is acceptable.

Update the doc comment: refuses (409 `stale_cover`) an image made from an older version of the post, or for a title
or background the post no longer has.

### 3. `apps/server/src/video/compose.ts` — `composeNext`

Read the stream version with the candidate row, in the same statement, so the version is exactly the one that row
reflects:

```ts
export const COMPOSE_CANDIDATES_SQL = `SELECT p.*,
    (SELECT COALESCE(max(e.stream_version), 0)::int FROM events e WHERE e.stream_id = 'blog-' || p.id::text)
      AS stream_version
  FROM blog_posts p
  WHERE p.content->'coverImage'->'generated'->>'assetKey' IS NOT NULL
    AND p.status <> 'rejected'
    AND (p.cover_composed IS NULL
      OR p.cover_composed->>'title' IS DISTINCT FROM p.title
      OR p.cover_composed->>'backgroundKey' IS DISTINCT FROM p.content->'coverImage'->'generated'->>'assetKey')
  ORDER BY p.updated_at, p.id`;
```

(`'blog-'` must match `blogStream`; say so in a comment.) Then
`recordComposedCover(ctx, r.id, images, { backgroundKey: assetKey, title: r.title }, {}, r.stream_version as number)`.
The `catch` already treats `stale_cover` as handled without `rememberFailure`: keep it, and update its comment
("changed meanwhile (title, picture or any other change): composed again on a later tick"). Nothing in
`video/sweep.ts` changes.

### 4. `apps/server/src/video/instagram-cover.ts`

- `instagramCoverKey`: `SELECT title, content, cover_composed FROM blog_posts WHERE slug=$1`.
- `instagramCoverKeys`: `SELECT slug, title, content, cover_composed FROM blog_posts ...`.
- `isCurrentComposedKey`: add the same match, so the public JPEG copy answers only for a composed square that is
  current:
  `... WHERE cover_composed->>'assetKey' = $1 AND cover_composed->>'title' = title AND cover_composed->>'backgroundKey' IS NOT DISTINCT FROM content->'coverImage'->'generated'->>'assetKey' LIMIT 1`.
  This is defence in depth: the Reel cover key already comes from `instagramCoverKey`.

`social.ts` (`SELECT *`) and `cover-picker.ts` need no change. The picker's `composed: !!r.cover_composed` and the
stock-pick clear correctly look at the raw column (they clear whatever is stored).

### Data model and API

No migration, no new event, no new reason. `BlogPost.composedCover` keeps its type; it is now `null` when the stored
image is stale. No route changes; `recordComposedCover` is internal.

## Acceptance criteria → design

| Criterion | Design |
| --- | --- |
| API revise changing the generated key leaves no composed cover after that call | §1 `composedClearedByRevision` in the `revisePost` batch (`background_changed`) |
| API revise changing neither key nor title keeps it | §1 helper returns `[]` |
| `recordComposedCover` with an older version → conflict, nothing stored; current version records | §2 steps 3 and 7; pre-check before `storeCoverAsset` |
| A stale refusal does not fail or stop the worker; recomposed later with current title/background | §3 existing `stale_cover` branch (no backoff); candidate SQL still selects the post |
| Title or backgroundKey differs → DTO, page hero/og:image, shares, Instagram cover use the fallback | §1 `currentComposed` in `coverRefOf` and `postDto.composedCover`; §4 queries select `title`; YouTube never used the composed cover (ledger fa2fd9a1) |
| Both match → composed cover used everywhere as today | `currentComposed` returns the stored value; no mass invalidation |

## Tests (unit suite, `apps/server/test`)

`blog-composed-cover.test.ts`:

- Revise through the API key path (or `by: { apiKeyId }`) with a new `coverImage.generated.assetKey` (store a second
  asset first): `cover_composed` is null right after the call; the last two events are `BlogPostRevised`,
  `BlogPostCoverComposed {composed: null, reason: 'background_changed'}`. Title and key changed together → exactly one
  clear event (`title_changed`). A summary-only revise keeps it (existing test).
- `recordComposedCover` with `expectedVersion` one lower than `blogStreamVersion` → 409 `stale_cover`, no
  `BlogPostCoverComposed` event, and no `blog_cover_assets` row for the image's key (`coverAssetKey(images)`); with the
  current version it records.
- `composeNext` race: a `ComposeFn` that, while composing, appends an unrelated change (e.g. `revisePost` with a new
  summary, which keeps title and background) → no composed cover recorded, `composeNext` returned `true`; the next
  `composeNext` records it with the current title and background (proves no backoff was counted).
- Stale read: record a composed cover, then make it stale directly in SQL (`UPDATE blog_posts SET title=...` or change
  `content` generated key without the projector). Check: `getPost(...).composedCover` is null and `coverImages` /
  `squareImageUrl` show the generated cover; the public page's og:image and hero use the generated key; one share via
  `socialTick` gets the generated URL; `instagramCoverKey` returns null. Then restore the matching title: all show the
  composed key again.
- Update existing calls to pass the version, e.g. `await blogStreamVersion(t.app.ctx.pool, post.id)`.

`video-youtube.test.ts:487` and any other direct `recordComposedCover` call: pass the current version. The "candidate
query and needsComposition agree" test keeps passing (it compares ids only).

Builder runs the server unit suite only. The E2E spec `e2e/tests/blog-composed-cover.spec.ts` is for the tester: its
seed must use the post's real title in `cover_composed.title` (recorded as an E2E change).

## Risks

- **Instagram covers vanish** if the `title` column is not added to the two Instagram queries. Covered by the
  Instagram assertion in the stale-read test (it also needs a matching case that still returns the key).
- **Extra renders**: any event on the post stream during a composition (publish, summary edit) wastes one render.
  Bounded at one per tick; acceptable.
- **Signature change** of `recordComposedCover` (new required argument): TypeScript finds every caller.
- **Existing data**: posts whose stored composed cover still matches keep it; a stored cover that does not match is
  hidden immediately and recomposed on the next tick (it would have been anyway).
