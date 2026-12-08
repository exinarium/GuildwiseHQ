# GWP-138 Editor: choose, regenerate or replace the generated cover — design

Revision 2 (2026-12-08): this revision was checked against the generated-cover, image-job, art-direction and
video-thumbnail work, which has now landed on the working branch. "What changed in revision 2" at the end lists every
change and the reason for it.

## The question

How do we give the platform super admin one cover picker, on the blog post editor and on the video post review, that:

- shows the generated candidates and marks the one in use
- offers "Use this one", "Regenerate" (with an optional brief edit), "Use a stock cover instead" and, after a failure,
  "Try again"
- shows the generation status (queued, generating, ready, failed) without a reload
- keeps alt text editable and required

It must stay event-sourced and replay-safe. Old posts must look and behave exactly as today. It must reuse the cover
model, asset storage and URL helper (`blog/cover.ts`), the image job queue (`video/image-jobs.ts`), the art-direction
brief (`blog/art-direction.ts`) and the video thumbnail background (`video/thumbnail.ts`). It must not build a second
generator or a second resolver.

## Findings (code read on the working branch)

### Editor and pages

| Area | What is there today |
|---|---|
| `apps/web/src/pages/platform/PlatformBlogPost.tsx` | `PlatformBlogPost` sends manual posts to `ArticleEditor` (`PlatformBlogArticle.tsx`) and writer posts to `Editor`. `Editor` keeps `cover`/`alt` in form state (l.78-79) and resets **every** field when `post.updatedAt` changes (effect ending l.101). It saves `coverImage: { defaultKey: cover, alt }` (l.110). It shows `NetworkImages` (the picture each network gets, from `post.coverImages`) at l.210. The stock `Select` is at l.255-261, followed by "Cover description" with no client-side check. |
| `PlatformBlogArticle.tsx` (manual posts) | It has no cover or alt field and never sends `coverImage`. It shows `NetworkImages` (l.419). |
| `apps/server/src/commands/blog-manual.ts:41-50` | `manualContent()` sets `defaultKey = req.coverImage?.defaultKey ?? tags[0]` and `alt = req.coverImage?.alt ?? title`. `updateManualPost` wraps it in `keepGeneratedCover(..., old)` (l.120), which keeps `generated` but **not** `defaultKey`. So every save of a manual post without `coverImage` resets the stock key to the first tag. |
| `packages/shared/src/blog/schema.ts` | `coverImage = { defaultKey: enum(BLOG_COVER_KEYS), alt: 5..200, generated?: BlogStoredCover }`. The server answers 400 on alt shorter than 5. The web client shows no message for it. |
| `apps/server/src/auth/guards.ts` | `requireSuperAdmin` answers **404** (not 403) to anyone who is not a super admin, and to signed-out users. Every non-GET call also needs 2FA and a recent step-up. All of `blog-platform.ts` and `video-platform.ts` use it. |
| `apps/web/src/api/queries/blog.ts:103` | `usePlatformPost` does not poll. Blog mutations invalidate the whole `['platform','blog']` key. |
| `apps/web/src/api/queries/video.ts` | `useVideoPost`/`useVideoList` poll every 10 s. |
| `components/video/VideoReview.tsx:294` | The `<video poster>` is the render's `thumb` artifact (generated JPEG or template PNG, see GWP-139). There is no thumbnail choice. |
| Docs | User guide §7.7 covers the blog (`docs/USER-GUIDE.md:2115`). The in-app help for `/platform/blog/:id` is at `apps/web/src/help/page-help-content.ts:2105`. |

### Generated covers (landed)

- `BlogGeneratedCoverSchema` is the input shape: `{ assetKey: hex64, prompt ≤2000, style ≤100, candidates?: hex64[] ≤ BLOG_COVER_ASSET.candidatesMax (8), unique }`.
  `BlogStoredCoverSchema` is the stored shape: the same fields, but `assetKey` is optional and `brief?: ArtDirection` is added.
  **A stored cover can be "brief only": no picture yet, and the stock cover is used.**
- `BlogPostCoverChosen { postId, generated: BlogStoredCover | null, by: Origin }`. Its projector sets or removes
  `content.coverImage.generated` and bumps `updated_at`.
- `commands/blog-cover.ts`:
  - `setGeneratedCover(ctx, postId, generated | null, by: Origin)` parses strictly, keeps the brief the post already has,
    refuses images that are not stored (`assertCoverAssetsStored`), does nothing when the cover is unchanged
    (`sameGeneratedCover`), and in the same batch appends `BlogPostCoverComposed(null, 'background_changed')` when the
    background changes.
  - `coverBriefEntry(postId, brief, by, current)` is the `BlogPostCoverChosen` entry that stores a checked brief.
  - Also in this file: `storeCoverAsset`, `readCoverAsset`, `missingCoverAssets`, `keepGeneratedCover` and
    `coverFromInput`.
- Branded image: `blog_posts.cover_composed` (`BlogPostCoverComposed`). The compose sweep (`video/compose.ts`) composes
  only posts whose `generated.assetKey` is set ("stock-only posts are never composed").
- `blog/cover.ts`: `coverUrl(origin, cover, size)` picks composed, then generated, then stock. `imageForNetwork` and
  `squareImageUrl` decide the picture for card, hero, og:image and the social networks. The platform DTO's
  `coverImages` comes from `imageForNetwork('', coverRefOf(r), t)`.

### Image jobs (GWP-144, landed)

- Table `image_jobs` (operational, not a projection) has `subject_kind CHECK IN ('blog_post')` only. Its statuses are
  `queued | running | done | failed | expired`. Other columns: `brief jsonb` (`ImageBrief`: prompt, style, stylePrompt,
  negativePrompt, source), `result jsonb {assetKeys, picked}`, `error` and timestamps. A unique partial index allows
  **one open (queued/running) job per post**.
- `enqueueCoverJob(ctx, postId)` is the only enqueue. It takes no brief, **refuses a post that already has a picture**,
  and never throws (it returns null).
- `imageBriefFor(content)` uses the post's own prompt only when it has no picture; otherwise it derives the brief from
  the title, summary and tags.
- `completeImageJob` stores the candidates, sets `done`, and **auto-picks the first candidate** through
  `setGeneratedCover` whenever the post has no `generated.assetKey`.
- Enqueue records no event ("No new events").
- Jobs provide no alt text.

### Art-direction brief (GWP-140, landed)

- `ArtDirectionSchema` is `{ subject 3..160, visualMetaphor? ≤160, mood? ≤80, compositionNotes? ≤240 }`. Every field
  is plain text with no control or bidi characters, no `<>`, no links and no prompt-injection phrases.
- `checkArtDirection(raw)` also filters out requests for text, logos or people, and returns readable `issues`.
- `artDirectionPrompt(brief)` builds the prompt.
- A blog post stores its brief at `content.coverImage.generated.brief`. A video post stores an optional
  `thumbnail_brief` (`VideoThumbnailSchema { prompt, brief }`), exposed as `thumbnailImage.generated`. **No job reads
  the video brief.**

### Video thumbnails (GWP-139, landed)

- The thumbnail is composed **inside the video render**: for a long `article` video, the background is the linked
  blog post's `generated.assetKey` (its 1280x720 asset), with a title of up to 5 words. If that fails, or for any other
  video, it is the plain template. The result is the render's `thumb` artifact (`.jpg` generated, `.png` template),
  sent to YouTube and the Bluesky/LinkedIn cross-post.
- `thumbnailBackgroundFor(ctx, post)` is "one place, so a video post's own generated cover can be added in front of the
  article's".
- There is **no thumbnail setter, no thumbnail event, no per-video candidates and no video image job**.
- Ledger fa2fd9a1: GWP-139 owns the YouTube thumbnail of every video post.
- Renders of a post in review are made on request (`previewVideoPost`) or at scheduling (`ensureFinalRender`, which
  reuses an unpurged preview of the **same revision**). An approved post cannot be edited (`already_approved`).

## Options compared

### A. Where the candidate and status data comes from

| Option | For | Against |
|---|---|---|
| A1. Embed candidates and status in `BlogPost`/`VideoPost` DTOs | One query | Bloats the platform list. Polling the post refetches the editor and, through the `updatedAt` reset, wipes unsaved edits. |
| **A2. A separate "cover state" read endpoint per post** | Poll only this small query while a request is pending. Old posts answer "nothing" and the UI shows today's dropdown. | One more GET route per kind |

**Chosen: A2.**

### B. Keeping candidates when the user switches to stock

`BlogPostCoverChosen(null)` drops `generated` and, with it, the `candidates` and the brief.

| Option | For | Against |
|---|---|---|
| B1. Rely only on `image_jobs` results | No schema change | Loses candidates that did not come from a job (writer-supplied, imported). `image_jobs` is operational, so a cleanup would lose the list. |
| B2. A new `cover_candidates` projection table | Complete | New table plus a projector for every event that carries asset keys |
| **B3. New event `BlogPostStockCoverChosen`. Its projector moves the generated cover into a new nullable column `blog_posts.cover_parked`, keeps the brief in content, and sets `defaultKey`.** Candidates are the union of `generated`, `cover_parked` and the job results. | Small, replay-safe (derived from events only). Old rows keep `cover_parked = NULL`. | One column |

**Chosen: B3.** "Choose" writes the known candidates (capped at 8) into `generated.candidates`.

### C. Cover actions in a form with unsaved edits

Every cover action changes `blog_posts.updated_at`. Choose and stock change the cover, and Regenerate with an edited
brief stores the brief (GWP-140 keeps the brief on the post). The `Editor` resets all fields when `updatedAt` changes.

| Option | For | Against |
|---|---|---|
| C1. Stage the choice in the form until "Save changes" | No reset problem | Breaks "after a reload the same candidate is still marked" unless the user saves; mixes cover events into `BlogPostRevised` |
| C2. Change the reset effect to skip dirty forms | — | Changes today's editor behaviour for every post |
| **C3. Cover actions act at once. While the form has unsaved changes, all of them (choose, stock, regenerate, try again) are disabled, with the visible text "Save your changes first to change the cover".** | Simple, testable, no data loss | One extra click when the form is dirty |

**Chosen: C3.** In addition, `save()` must send `defaultKey` from the server's cover state, so that a save never undoes
a stock switch.

### D. The video thumbnail (GWP-139 provides no setter or candidates)

| Option | For | Against |
|---|---|---|
| D1. The video panel controls the article's cover | No video event | Choosing a thumbnail silently changes the blog cover; does not fit non-article videos |
| D2. A per-video image job and per-video candidates | Independent pictures | A second generation path (`image_jobs` is blog-only, the job API and worker would change). The card forbids that. |
| **D3. The video picks from its article's candidates ("the same job"). New event `VideoThumbnailChosen` plus a nullable column `video_posts.thumbnail_choice`, read first by `thumbnailBackgroundFor` (the hook GWP-139 left for this). Regenerate asks for new pictures for the article. Its jobs never auto-pick, so the article's cover stays.** | Reuses the job, assets and render composition. Old videos keep `NULL` and render as today. | Only long article videos get the panel. A choice takes effect at the next render. |

**Chosen: D3.**

## Recommendation and design

### 1. Shared types (`packages/shared`)

New file `packages/shared/src/api/cover.ts`, exported from the package index:

```ts
export const COVER_REQUEST_STATUSES = ['queued', 'generating', 'ready', 'failed'] as const;
/** Candidates the panel lists at most (newest first after the ones in use and parked). */
export const COVER_PANEL_MAX = 16;

export const CoverCandidateSchema = z.object({
  assetKey: z.string().regex(BLOG_COVER_ASSET_KEY_RE),   // sent back on choose; never shown as text
  previewUrl: z.string(),                                 // coverUrl('', {defaultKey, generated:{assetKey}}, size)
});
export const CoverRequestSchema = z.object({
  status: z.enum(COVER_REQUEST_STATUSES),
  requestedAt: IsoTime,
  finishedAt: IsoTime.nullable(),
  /** The brief of a request made from the panel (Try again re-sends it); null for automatic jobs. */
  brief: ArtDirectionSchema.nullable(),
  added: z.number().int(),   // candidates this request added (ready only)
});
export const CoverStateSchema = z.object({
  inUse: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('generated'), assetKey: z.string() }),
    z.object({ kind: z.literal('stock'), key: z.string() }),   // blog: a BLOG_COVER_KEYS key; video: 'template'
  ]),
  stockKey: z.string(),              // blog: coverImage.defaultKey; video: 'template'
  alt: z.string().nullable(),        // blog: coverImage.alt; video: null (thumbnails have no alt)
  brief: ArtDirectionSchema.nullable(),   // Regenerate prefill (see 4.3)
  candidates: z.array(CoverCandidateSchema).max(COVER_PANEL_MAX),
  requests: z.array(CoverRequestSchema).max(10),   // newest first
  pending: z.boolean(),              // a request is queued or generating
  /** Video only: the title of the article whose pictures these are (shown as "Pictures shared with ..."). */
  sharedWith: z.string().nullable(),
  /** Video only: the choice waits for a new render (the current preview still shows the old thumbnail). */
  rerenderNeeded: z.boolean(),
});
export const ChooseCoverRequestSchema = z.strictObject({ assetKey: z.string().regex(BLOG_COVER_ASSET_KEY_RE) });
/** brief absent: the current brief (or the derived one). The server runs checkArtDirection on it. */
export const RegenerateCoverRequestSchema = z.strictObject({ brief: z.record(z.string(), z.unknown()).optional() });
export const StockCoverRequestSchema = z.strictObject({ key: z.enum(BLOG_COVER_KEYS) });   // blog; video body {}
```

There is no `briefMax` and no free-text brief: the brief is GWP-140's `ArtDirection`, with its limits and filter.
There is no `suggestedAlt`, because jobs provide none. `BlogPostSchema` and `VideoPostSchema` do not change. No
internal id (job id, worker, model) and no job `error` text appear in any DTO.

### 2. Events and migration

All new, all optional where they extend anything:

- **`BlogPostStockCoverChosen { postId: Id, key: enum(BLOG_COVER_KEYS), keep: BlogStoredCoverSchema.nullable(), by: BlogOriginSchema }`**
  in `events/blog.ts`. `keep` is the brief-only cover that stays in content (`{ prompt: artDirectionPrompt(brief),
  style, brief }` without `assetKey`/`candidates`), or null when the post has no brief. It is computed by the command
  and carried in the payload, so the projector does no prompt building and stays replay-stable. Projector in
  `projections/blog.ts`:

  ```sql
  UPDATE blog_posts
     SET cover_parked = CASE WHEN content->'coverImage'->'generated' ? 'assetKey'
                             THEN content->'coverImage'->'generated' ELSE cover_parked END,
         content = jsonb_set(
                     CASE WHEN $3::jsonb IS NULL THEN content #- '{coverImage,generated}'
                          ELSE jsonb_set(content, '{coverImage,generated}', $3::jsonb, true) END,
                     '{coverImage,defaultKey}', to_jsonb($2::text)),
         updated_at = $4
   WHERE id = $1
  ```

  The command appends it **in the same batch** as `BlogPostCoverComposed { composed: null, reason: 'background_changed' }`
  when `cover_composed` is set. Otherwise `coverUrl` would keep serving the old branded image. A stock post is never
  composed again.
- **`CoverRegenerationRequested { subject: { kind: 'blog' | 'video', id: Id }, blogPostId: Id, brief: ArtDirectionSchema.nullable(), by: Id }`**
  in a shared events file (or `events/blog.ts`), on stream `blog-<id>` or `video-<id>` of the subject. It is an audit
  record with no read-model projection (the job row is operational). Add a platform-audit entry like the one for
  `BlogPostCoverChosen` (`projections/platform-audit.ts:398`).
- **`VideoThumbnailChosen { postId: Id, choice: { assetKey: hex64 } | { template: true }, by: Id }`** in
  `events/video.ts`. Projector: `UPDATE video_posts SET thumbnail_choice=$2::jsonb, updated_at=$3 WHERE id=$1 AND status <> 'approved'`.
  Add a platform-audit entry.
- Choose (blog) reuses `BlogPostCoverChosen` through `setGeneratedCover`. A stored brief edited in the Regenerate dialog
  reuses `BlogPostCoverChosen` through `coverBriefEntry` (its existing meaning).

Migration `apps/server/migrations/3043_cover_picker.sql`:

```sql
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS cover_parked jsonb;
ALTER TABLE video_posts ADD COLUMN IF NOT EXISTS thumbnail_choice jsonb;
```

There is no backfill. Old rows stay NULL, so a replay gives identical projections. Check that a projection rebuild
resets both columns (they are part of the projection tables). The `image_jobs` CHECK stays `'blog_post'` only.

### 3. Server: commands

New `apps/server/src/commands/cover-picker.ts`, for both kinds, so the union and mapping exist once.

**`blogCoverState(ctx, postId)`**

- Reads the post row. An unknown id answers 404 `post_not_found`.
- Builds the candidates as a de-duplicated union, in order of first appearance, keeping only keys that are present:
  1. `generated.assetKey` and `.candidates`
  2. `cover_parked.assetKey` and `.candidates`
  3. `image_jobs.result.assetKeys` of the post's jobs, newest job first
- Drops keys reported by `missingCoverAssets` and caps the list at `COVER_PANEL_MAX`.
- Builds `previewUrl` with `coverUrl('', { defaultKey, generated: { assetKey } }, '1200x630')` and never builds it by
  hand.
- Sets `inUse` to generated when `generated.assetKey` is set, else to stock `defaultKey`.
- Builds `requests` from the newest 10 `image_jobs` of the post. The job `error` text is **never** read into the DTO.

  | `image_jobs.status` | Shown as |
  |---|---|
  | `queued` (also after a failed attempt or a refused-weights wait) | `queued` |
  | `running` | `generating` |
  | `done` | `ready` |
  | `failed`, `expired` | `failed` |

- `pending` is true while any job is queued or running.
- `brief` comes from 4.3, and `sharedWith` is null.

**`chooseCover(ctx, by, postId, assetKey)`**

- The key must be among the state's candidates; otherwise 400 `unknown_candidate` ("That picture is not one of this
  post's covers.").
- Calls `setGeneratedCover(ctx, postId, { assetKey, prompt, style, candidates }, { userId: by })`.
  - `candidates` is `[assetKey, ...others]` in union order, sliced to `BLOG_COVER_ASSET.candidatesMax`.
  - `prompt`/`style` come from the job whose result holds the key (`image_jobs.brief.prompt/style`), else from
    `generated`/`cover_parked`, else `artDirectionPrompt(brief)`/`BLOG_COVER_STYLE_DEFAULT`.
  - `setGeneratedCover` already keeps the brief, clears the branded image and skips a no-op.
- Returns the state.

**`chooseStockCover(ctx, by, postId, key)`**

- When the post already uses that stock key with no `generated.assetKey`, nothing happens.
- Otherwise it appends `BlogPostStockCoverChosen` (plus the composed clear, see section 2) and returns the state.

**`requestCoverRegeneration(ctx, by, subject, rawBrief?)`**

- For a video subject, the target is the article's blog post (see 3b).
- When `rawBrief` is given, it runs `checkArtDirection`. If there are issues, it answers 400 `brief_not_allowed` with
  plain messages: "A picture cannot show text, logos or people: remove "<term>" from <field>." or "<field> is not valid
  plain text." `brief` is the result.
- It builds the job brief with a new `editorImageBrief(content, parked, lastJob, brief?)` in `video/image-jobs.ts`:
  1. the edited brief, giving `artDirectionPrompt`
  2. else the stored brief (`generated.brief ?? cover_parked.brief`)
  3. else the newest job's `brief.prompt`
  4. else `imageBriefFor(content)` (derived)

  The result is `IMAGE_BRAND_STYLE` plus `source: 'editor'` and `art: brief | null`. `ImageBrief.source` gains
  `'editor'`, and `art?` is a new optional field.
- It enqueues through a new `enqueueCoverRegeneration(ctx, postId, brief)` next to `enqueueCoverJob`: the same
  `INSERT ... ON CONFLICT ... DO NOTHING`, but no "already has a picture" refusal. When no row is inserted it throws
  409 `already_generating` ("New covers are already being made. Wait for them to finish."), which also protects the
  single local GPU from repeated clicks.
- Then, in one `store.append`, it adds `CoverRegenerationRequested`, plus for a blog subject with an edited brief
  `coverBriefEntry(postId, brief, by, generated)` so the brief stays on the post (GWP-140).
  - If the job insert succeeds but the append fails, the job still runs. That is acceptable: the job table is
    operational, and the audit record is only missing in that case.
- Returns the state.

**`completeImageJob` change (`video/image-jobs.ts`).** It does not auto-pick when `brief.source === 'editor'`. New
pictures from the panel are offered and the user chooses: they never replace a cover the user picked, or a stock cover
they switched to.

**Manual-post trap (`blog-manual.ts`).** In `manualContent()`, when `req.coverImage` is absent and `old` has
`generated` or `cover_parked`, keep `old.coverImage.defaultKey` and `old.coverImage.alt`. Otherwise today's rule
applies. Pass `old` (and the `cover_parked` column) in from `updateManualPost`. Posts that never used the picker behave
byte for byte as today.

#### 3b. Video (`cover-picker.ts`, plus a small change in `video/thumbnail.ts`)

- **Eligible video** (otherwise the GET answers an empty state and every POST answers 400 `no_thumbnail_choice`, "This
  video has no picture to choose."): `format = 'long'`, `kind = 'article'`, not a library video, and `ref` is the slug
  of an existing blog post.
- **`videoThumbnailState(ctx, videoPostId)`**
  - `candidates` and `requests` are the article's (the union and job mapping above), with `previewUrl` at
    `'1280x720'`.
  - `inUse`:
    - `thumbnail_choice.assetKey` when that key has a stored 1280x720 asset
    - else `{ kind: 'stock', key: 'template' }` when `thumbnail_choice.template`
    - else the article's `generated.assetKey`, because GWP-139 uses that today
    - else template
  - `stockKey: 'template'`, `alt: null`
  - `brief`: the video's `thumbnailImage.generated.brief`, else the article's prefill
  - `sharedWith`: the article's title
  - `rerenderNeeded`: true when `thumbnail_choice` is set, the current revision has no usable render (none, failed
    or purged), and an earlier revision has one. Because a choice after a render moves the post to a new revision (see
    below), this simply means "the preview on screen is older than the choice".
- **`chooseThumbnail(ctx, by, videoPostId, assetKey)` and `chooseTemplateThumbnail(...)`**
  - Run under `withLock(ctx, 'video-post-edit:<id>')`, the same lock as edits and approval.
  - Approved post: 409 `already_approved` ("A scheduled video cannot change its thumbnail.").
  - `unknown_candidate` as for blog.
  - No-op when unchanged.
  - Append `VideoThumbnailChosen`. **If a render of the current revision exists and is not failed or purged**, append
    in the same batch a `VideoPostRevised` with the unchanged `script`/`meta`, `revision + 1` and `rerender: true`. That
    is the existing way to say "this revision needs a new render", and it keeps `ensureFinalRender` from reusing a
    preview that carries the old thumbnail. Check `VIDEO_POST_LIMITS.maxRenders` the way `reviseLocked` does (409
    `render_limit`).
- **Regenerate** for a video: `requestCoverRegeneration` with `subject = { kind: 'video', id }` targets the article's
  `blog_post` job. An edited brief is **not** stored on the article: it goes into the job (`art`) and the audit event
  only, and Try again re-sends it from `requests[0].brief`.
- **`thumbnailBackgroundFor`** (`video/thumbnail.ts`): before the article lookup, read `post.thumbnail_choice`.
  - `{ template: true }` gives null (the template).
  - `{ assetKey }` with a stored 1280x720 asset gives that asset, in the same shape as today.
  - Otherwise, today's code.
- The render, upload, cross-post and Desk notice code of GWP-139 stays unchanged.

### 4. Server: routes

In `apps/server/src/routes/blog-platform.ts`, each route starts with `await requireSuperAdmin(ctx, req)`:

```
GET  /api/platform/blog/posts/:id/cover              -> CoverState
POST /api/platform/blog/posts/:id/cover/choose        { assetKey }  -> CoverState
POST /api/platform/blog/posts/:id/cover/regenerate    { brief? }    -> CoverState (202)
POST /api/platform/blog/posts/:id/cover/stock         { key }       -> CoverState
```

In `apps/server/src/routes/video-platform.ts`, the same four routes sit under `/api/platform/video/posts/:id/thumbnail`
(`stock` body `{}` means the plain template thumbnail).

4.1 **Access.** `requireSuperAdmin` answers **404** to everyone else, as every existing platform route does. The
card's "403" criterion is met in intent, and the constraint says "exactly as today's blog editor". Server tests assert
404 for a member and for a signed-out user, and that POSTs need step-up. Do not add a 403 path.

4.2 **Validation.** The zod schemas from section 1 (`strictObject`). The brief goes through `checkArtDirection`
(`ArtDirectionSchema` plus the text/logo/person filter). It is stored and passed to the job as plain data, never
interpolated into HTML, SQL or a shell, and never logged (only the issue reasons, as `submitPost` does). The web renders
it as React text only.

4.3 **Current brief (Regenerate prefill)**, the first one present wins:
- Blog: `generated.brief`, then `cover_parked.brief`, then null.
- Video: `thumbnail_brief.brief`, then the article's prefill.

A null prefill opens the dialog with empty fields. Leaving them empty sends `{}`, and the server uses the job brief
order from section 3.

### 5. Web

**`apps/web/src/api/queries/cover.ts`** (new)

- `useCoverState(target, id, enabled)` uses `refetchInterval: (q) => (q.state.data?.pending ? 3000 : false)`.
- Mutations: `useChooseCover`, `useRegenerateCover` and `useStockCover`.
- `target` is `'blog' | 'video'`, mapping to `/platform/blog/posts/:id/cover` or
  `/platform/video/posts/:id/thumbnail`.
- On success, put the returned state into the cover key and invalidate only the post key
  (`['platform','blog','post',id]` / `['platform','video','post',id]`), so `NetworkImages`, `coverImage` and
  `updatedAt` refresh. Do not invalidate the whole `['platform','blog']` key.

**`apps/web/src/components/blog/CoverCandidates.tsx`** (new, presentational, no data fetching):

```ts
props: {
  noun: 'cover' | 'thumbnail';
  state: CoverState;
  stock: { options: { value: string; label: string }[]; label: string }; // blog: BLOG_COVER_KEYS; video: one option
  onChoose(assetKey: string): void; onRegenerate(brief?: ArtDirectionInput): void; onStock(key: string): void;
  busy?: 'choose' | 'regenerate' | 'stock' | null;
  lockedReason?: string;   // disables every action and shows the text
  alt?: { value: string; onChange(v: string): void; error?: string };  // blog only
}
```

- **Candidates list.** A `<ul aria-label="Generated covers">`.
  - Each `<li role="group" aria-label="Cover option 2 of 4, in use">` holds `<img src={previewUrl} alt="">`
    (decorative; the group carries the label) and one button.
  - Not in use: the button reads "Use this one", with `aria-label="Use cover option 2 of 4"`.
  - In use: the button stays in the DOM as "In use", with `aria-pressed="true"` and `aria-disabled="true"`, plus a check
    icon and a visible "In use" badge (text, not colour only). It stays focusable.
  - After a successful choice, focus moves to that candidate's button.
  - For video, the noun is "Thumbnail option ...", and a line reads "Pictures shared with the article "<title>"."
- **Status line.** `<p role="status" aria-live="polite">` with fixed texts:

  | Status | Text |
  |---|---|
  | queued | "Waiting to start making new covers." |
  | generating | "Making new covers. This can take a few minutes." |
  | ready | "New covers are ready. Choose one to use it." |
  | failed | "We could not make new covers this time." |

  Failed also shows a **Try again** button, which calls `onRegenerate(requests[0].brief ?? undefined)` without the
  dialog. Nothing from the server's error is shown. While a request is pending, the existing candidates stay
  selectable.
  For video, when `rerenderNeeded` is true, add: "The preview still shows the old thumbnail. Make a new preview to see
  the new one."
- **Regenerate.** A button opens a `Dialog` titled "Make new covers" with four fields, prefilled from `state.brief`
  and with counters from `ART_DIRECTION_LIMITS`:
  - "What the picture shows" (subject)
  - "Visual idea" (visual metaphor, optional)
  - "Mood" (optional)
  - "Layout notes" (optional)

  A hint reads "Pictures never contain text, logos or people." The buttons are Cancel and "Make new covers".
  - Unchanged fields send `{}`. Changed fields send `{ brief }`. A brief with any field filled needs a subject (3 or
    more characters).
  - A 400 or 409 from the server shows the server's plain message inside the dialog.
- **Stock.**
  - Blog: a `Select` labelled "Stock cover" and a button "Use a stock cover instead".
  - Video: only the button "Use the plain thumbnail instead".
  - When `inUse.kind === 'stock'`, the stock entry shows "In use" the same way.
- **Alt.** When `alt` is given, a `TextInput` labelled "Cover description (alt text)", `required`, with `aria-invalid`
  and `aria-describedby` pointing to the error text.

**`PlatformBlogPost.tsx` `Editor`**

- `const cover = useCoverState('blog', post.id)`, and
  `hasPicker = !!cover.data && (cover.data.candidates.length > 0 || cover.data.requests.length > 0)`.
- `!hasPicker`: render exactly today's `Select` and "Cover description" (the AC "old posts exactly as today").
- `hasPicker`: render `<CoverCandidates ...>` in place of the `Select`.
  - `lockedReason` is set while the form is dirty (compare each form field with `post`).
  - `save()` sends `coverImage: { defaultKey: hasPicker ? cover.data.stockKey : cover, alt }`.
- **Alt required on both paths.**
  - `save()` and **Approve and publish** first check `alt.trim().length >= 5`. If the check fails, they call no server,
    show "Describe the cover in at least 5 characters (it is read aloud to people who cannot see it).", and move focus
    to the field.
  - Publish checks the stored `post.coverImage.alt`.

**`PlatformBlogArticle.tsx` `ArticleEditor`** (manual posts get jobs too, ledger 907c9556)

- For a saved post with `hasPicker`: show the same `CoverCandidates` with an alt field, and send
  `coverImage: { defaultKey: stockKey, alt }` in the `ManualPostRequest`.
- Without the picker nothing changes, and no `coverImage` is sent.

**`components/video/VideoReview.tsx`**

- For an eligible post, a "Thumbnail" section under the render: `useCoverState('video', post.id)` and
  `CoverCandidates noun="thumbnail"` with no `alt`.
- Hidden when there are no candidates and no requests.
- `lockedReason` is set while `changed` is true, and for an approved post ("A scheduled video cannot change its
  thumbnail.").
- The `<video poster>` stays the render's `thumb` (it is what YouTube gets). `PlatformVideo.tsx` needs no change beyond
  what the tests render.

**Mocks.** If `apps/web/src/mocks/handlers.ts` serves the platform blog and video posts, add the cover and thumbnail
handlers there (empty state for the existing mock posts).

### 6. Docs (Docs needed)

- `docs/USER-GUIDE.md` §7.7: a new bullet, "Covers and thumbnails", in plain words:
  - where the panel is and what "In use" means
  - "Use this one"
  - "Make new covers" with an optional description (what the picture shows, idea, mood, layout; never text, logos or
    people), that it takes a few minutes and the page updates by itself, and that new covers do not replace the one in
    use until you choose one
  - "Try again"
  - "Use a stock cover instead", and that the made covers are kept
  - that the cover description is required
  - for a video of an article, the thumbnail is chosen from the article's pictures and is used from the next render
- `apps/web/src/help/page-help-content.ts` `/platform/blog/:id`: add a "Cover" control entry. Add a matching
  "Thumbnail" entry on the video review page help if there is one.
- `docs/BLOG-API.md`: a short "Platform: cover picker" note listing the routes (super admin, step-up). The agent API
  does not change.
- No user text mentions models, workers, jobs or ids.

## Mapping acceptance criteria to the design

| Acceptance criterion | Design |
|---|---|
| Candidates shown, in-use marked by text | §5 CoverCandidates ("In use" badge and `aria-pressed`) |
| "Use this one" persists across reload | §3 `chooseCover` → `setGeneratedCover` → `BlogPostCoverChosen`; GET reads the projection |
| Card, hero, og:image and next social post use the choice | Only `setGeneratedCover` and `coverUrl`/`imageForNetwork` are used. The branded image is cleared and re-composed from the new background by the existing sweep. Server test: after choose, `coverImages`/og:image/social URL carry the new key (generated, then composed) |
| Regenerate with optional brief; queued → generating → ready/failed live; old candidates stay | §3 `requestCoverRegeneration` (ArtDirection, `checkArtDirection`), §4.3 prefill, §5 dialog and polling while `pending`; editor jobs never auto-pick |
| Failed: plain message and Try again, no internals | §3 fixed mapping (`failed`/`expired` → failed; `error` never read into the DTO); §5 fixed texts |
| Stock switch keeps candidates | §2 `BlogPostStockCoverChosen` and `cover_parked`, composed cleared; §3 union |
| Video page: same panel, same component | §3b, §4 video routes, §5 `VideoReview` uses `CoverCandidates` |
| Alt required, save/publish blocked with a message | §5 alt guard (blog editor and article editor) |
| Old posts unchanged; replay identical | `!hasPicker` renders today's UI; new nullable columns, new events only; `manualContent` and `thumbnailBackgroundFor` unchanged for rows without the new data; replay test |
| Non-super-admin rejected, server tests | §4.1 (404 by `requireSuperAdmin`) |
| Web tests for every action and state, on both pages | Test plan below |
| Keyboard and screen reader | §5 native buttons, group labels "Cover option i of n[, in use]", `role="status"` `aria-live` |
| Help section | §6 |

## Test plan for the builder

**Server** (`apps/server/test/cover-picker.test.ts`, `video-thumbnail-picker.test.ts`; they need the test Postgres,
so testers run them if the sandbox cannot):

- GET, choose, regenerate (with and without a brief) and stock, success paths, for blog and video
- 404 for a member who is not a super admin and for a signed-out user; POSTs need step-up
- 404 for an unknown post or video
- 400:
  - unknown candidate
  - a brief failing `ArtDirectionSchema` (subject too short or too long, control characters, a link)
  - a brief asking for text, a logo or a person
  - a non-eligible video (short, release, library)
- 409:
  - while a job is queued or running
  - choosing a thumbnail on an approved video
- The events appended:
  - `CoverRegenerationRequested`
  - `BlogPostCoverChosen` with the brief when it was edited
  - `BlogPostStockCoverChosen` with `BlogPostCoverComposed(null)` when a branded image existed
  - `VideoThumbnailChosen`, plus `VideoPostRevised` with `rerender: true` only when the current revision had a render
- Status mapping for each `image_jobs` status, including `expired`. The `error` text never appears in the response.
- `completeImageJob` for an editor job does not auto-pick (a stock post stays stock; a chosen cover stays chosen). An
  automatic job still auto-picks as before.
- Choose: `coverImages`, the article og:image and the social image URL use the chosen key, and the branded image is
  cleared.
- Stock: `defaultKey` changes, `generated` keeps only the brief, the candidates are still listed, and choosing again
  works.
- A manual post saved after a stock switch keeps the stock key and alt.
- `thumbnailBackgroundFor`: a template choice gives null, a key choice gives that asset, and no choice behaves as
  before.
- Replay: build a log with pre-change posts and videos, with and without the new events, then run
  `rebuildProjections`. The `blog_posts` and `video_posts` rows must be identical. Pre-change rows have
  `cover_parked IS NULL`, `thumbnail_choice IS NULL` and byte-equal content.

**Web** (`apps/web/src/test/cover-candidates.test.tsx`, plus cases in the blog editor, manual article and video review
tests):

- renders the candidates with the "In use" text and `aria-pressed`
- labels "Cover option 2 of 3, in use"
- Use this one → POST choose, and focus stays on the candidate
- Regenerate unchanged → body `{}`; edited → `{ brief }`
- Try again → the last brief
- Use stock → POST stock with the selected key
- each status text in `role=status`
- polling on while pending and off when not (fake timers, count the fetches)
- every action disabled with the hint while the form is dirty
- empty or short alt → save and publish blocked with the message, no request sent
- a post without candidates shows today's `Select` only
- keyboard: tab to each candidate button and press Enter or Space
- the same action and status cases on `VideoReview`, including the "shared with" line, the template button and the
  re-render hint

Typecheck and lint for apps/web, apps/server and packages/shared.

## Risks

- **Lost edits.** The editor resets on `updatedAt`. Handled by C3 (every action locked while dirty) and by sending the
  server's `stockKey` on save.
- **Manual post saves reset the stock key.** Handled in §3 with a guard that only applies to posts that used the
  picker.
- **GPU abuse or double clicks.** One open job per post (the unique index), so a second request gets 409.
- **Untrusted brief.** GWP-140's schema and filter, strict request schemas, text-only rendering, never logged.
- **Video renders.** A thumbnail choice after a preview costs a new render (counted against `maxRenders`). The panel
  says so, and approved videos are refused.
- **Shared pictures.** Regenerate on a video asks for new pictures for its article. They appear on both pages, and
  neither cover changes until the user chooses.
- **GWP-148 / GWP-149** read the same `coverUrl`/`imageForNetwork`. The picker never builds a public URL itself.

## What changed in revision 2

Each point is checked against the landed code:

1. **Generated covers.**
   - `setGeneratedCover` is `(ctx, postId, generated | null, by: Origin)`. It already takes `candidates`, keeps the
     brief, refuses unstored images, skips no-ops and clears the branded image when the background changes.
   - The stored cover can be brief only (no `assetKey`).
   - A branded image (`cover_composed`) wins in `coverUrl`.

   As a result:
   - the union and `inUse` skip covers without a picture
   - `BlogPostStockCoverChosen` now carries `keep` (the brief-only cover) so the brief stays on the post
   - the stock command clears the branded image in the same batch
   - the choose call uses the real signature, with candidates capped at 8
2. **Image jobs.**
   - The only enqueue (`enqueueCoverJob(ctx, postId)`) takes no brief and refuses posts that have a picture.
   - Jobs are blog-only, with statuses including `expired`.
   - Completion auto-picks the first candidate.
   - Enqueue records no event.

   As a result:
   - new `enqueueCoverRegeneration` and `editorImageBrief` next to it, with `source: 'editor'`
   - editor jobs never auto-pick
   - 409 comes from the unique index
   - `expired` maps to failed
   - `CoverRegenerationRequested` stays as the audit event
3. **Video thumbnails.**
   - GWP-139 provides no setter, no event and no per-video candidates.
   - The thumbnail is composed inside the render from the article's background.

   As a result:
   - new `VideoThumbnailChosen` and `video_posts.thumbnail_choice`, read first by `thumbnailBackgroundFor`
   - candidates and requests are the article's; Regenerate asks for pictures for the article
   - only long article videos get the panel
   - a choice after a render appends `VideoPostRevised` (`rerender: true`)
   - approved videos are refused
   - the review poster stays the render's thumbnail
4. **Art-direction brief.**
   - GWP-140's brief is a structured `ArtDirection` with its own limits and a content filter, and it is stored on the
     post.

   As a result:
   - there is no free-text brief or `briefMax: 500`
   - the dialog edits the four fields
   - the server runs `checkArtDirection`
   - an edited blog brief is stored through `coverBriefEntry`
   - Regenerate is locked while the form is dirty, like choose and stock
5. **Suggested alt text.**
   - Jobs provide no alt text.

   As a result, `suggestedAlt` and the alt prefill step are removed.
