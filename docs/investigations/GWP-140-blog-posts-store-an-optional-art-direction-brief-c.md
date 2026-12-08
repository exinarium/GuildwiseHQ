# Blog posts: store an optional art-direction brief (contract, output filter, storage)

This is the design for the core side of "a picture brief with every post". The hosted blog writer will send an optional
art-direction brief with each article and each video script. Core must accept the brief, check it with one shared
rule, store a clean brief on the post and expose it to the editor and to the later cover generation. The writer side
is not part of this change.

First written against release 1.10.0. **Revised on 2026-12-08 against the landed generated-cover change** (commits
cc111765..86a280ad: `BlogGeneratedCoverSchema`, `BlogPostCoverChosen`, `blog-cover.ts`, `blog/cover.ts`). The
section "Review against the landed generated cover" at the end lists the assumptions that held and the ones that did
not. Sections 4.2 to 4.5 already reflect the revision.

## 1. The question

- Where does the brief live: in which field, which event and which read model?
- How can a brief be stored "as `coverImage.generated.prompt`" when no picture exists yet?
- What does the filter check, and how does it avoid both misses and false alarms (the model will often write "no text")?
- How does a rejected brief stay out of storage while the post is still accepted?
- How do event replay and old posts stay byte-identical?

## 2. Findings (current code, after the generated cover landed)

| Area | Today |
|---|---|
| Content contract | `BlogContentSchema.coverImage` is `{ defaultKey, alt, generated? }`. `generated` is `BlogGeneratedCoverSchema` = `{ assetKey (required, 64 hex), prompt (1..2000), style (1..100), candidates? }` (packages/shared/src/blog/schema.ts). It is a `z.object`, so unknown keys (a `brief`, a `palette`) are **stripped silently**. There is no default style constant. |
| Cover event | `BlogPostCoverChosen { postId, generated: BlogGeneratedCoverSchema \| null, by }` (events/blog.ts). The projector `jsonb_set`s `content.coverImage.generated` (or removes it on null) and sets `updated_at` (projections/blog.ts). The audit projector writes "Blog post cover chosen/cleared" with `assetKey`. |
| Cover commands | `apps/server/src/commands/blog-cover.ts`: `setGeneratedCover` (strict parse, `assertCoverAssetsStored`, `sameGeneratedCover` no-op check, append), `keepGeneratedCover(next, prev)`, `sameGeneratedCover` (canon over assetKey/prompt/style/candidates). No route calls `setGeneratedCover` yet. |
| Writer submit | The hosted writer calls `submitPost(ctx, content, { system: 'blog-writer' }, 'in_review', { topicId })` **in process**, not over HTTP. |
| Submit command | `submitPost` (apps/server/src/commands/blog.ts:409): `contentErrors`, then **`assertCoverAssetsStored` when content carries `generated`** (so API and platform callers *can* set an asset-backed generated cover), then slug/hash idempotency, then one `BlogPostSubmitted` append. `contentWarnings` go into `warnings`, and **any warning blocks auto-publish** (`postDto`). |
| Revise | `revisePost` uses `keepGeneratedCover({ ...old, ...patch }, old)`, so a patch without `generated` keeps the current one. A patch that carries `generated` replaces it (asset check when it changed). `updateManualPost` also uses `keepGeneratedCover`. |
| Routes | Agent API: POST body `BlogContentSchema`, PATCH `ApiPatchPostSchema = BlogContentSchema.omit(slug).partial()`. Platform: POST body `BlogContentSchema`, PATCH `EditBlogPostRequestSchema`. All of them go through `submitPost`/`revisePost`. |
| Read model | `postDto` spreads `content`, so `coverImage.generated` reaches `BlogPost` and the API `full()`. **`publicDto` copies `c.coverImage` as it is** into the public JSON, RSS input and Help. |
| Render | `coverUrl(origin, cover, size)` (apps/server/src/blog/cover.ts) uses the generated asset only when `BLOG_COVER_ASSET_KEY_RE.test(g.assetKey)`, otherwise the stock cover. Page, card, RSS and social all use it. |
| Bundle | Export and import both strip `coverImage.generated` (export.ts:137, import.ts:502). A brief never travels in a bundle. |
| Video | The writer calls `submitVideoPost(ctx, SubmitVideoPostRequest, { system }, 'in_review')` in process. `VideoPostSubmitted` → `video_posts` (INSERT … ON CONFLICT DO NOTHING). There is no image brief. Migrations end at 3040. |
| Cover job (I2) | Not landed. Nothing queues cover generation. |
| Replay | `rebuildProjections(pool, store)` (apps/server/src/projections/rebuild.ts) is used by the server tests. |

## 3. Options compared

### 3.1 Where the blog brief is stored

| Option | For | Against |
|---|---|---|
| **A. `BlogPostCoverChosen` with `generated = { prompt, style, brief }` and no `assetKey` yet** (recommended) | Matches the card ("through the event added by I1"). The cover state stays in one place, and I2 later appends the same event with an `assetKey`. The read model is `coverImage.generated.prompt`, as the criteria require. | The stored shape needs a "brief only, no picture yet" state, so `assetKey` becomes optional in the *stored* schema (input stays strict, see 4.2). |
| B. New optional field `artDirection` on `BlogPostSubmitted` | Atomic and very small. | The card forbids it. It also splits the cover state over two places. |
| C. A separate `BlogCoverBriefSet` event plus a column | Independent of the cover event. | Not needed: `BlogPostCoverChosen` can be appended on its own (checked). |

### 3.2 How the API carries the brief

| Option | For | Against |
|---|---|---|
| **A top-level `artDirection` next to the content, parsed leniently** (recommended) | A bad brief never turns into a 400 for the whole post. The client cannot write `brief` or a picture-less `generated`. | The API needs its own body schema. |
| Inside `coverImage.generated` | No new field. | It bypasses the filter. Rejected. |

### 3.3 Filter matching

| Option | For | Against |
|---|---|---|
| Plain substring list | Simple. | "no text" and "text-free" would fail, and "subtext" and "context" would match. Too many false alarms. |
| **Normalised whole-word match, with inflections, compound forms and a short negation window** (recommended) | Handles case, diacritics and hyphen/space variants, plus "no text, no logos". | About 120 lines and needs good tests. |
| A classifier model | Catches paraphrase. | Not allowed in core: no paid provider, and it is not deterministic. |

### 3.4 Video thumbnail brief

| Option | For | Against |
|---|---|---|
| **New optional field `thumbnail` on `VideoPostSubmitted`, plus a nullable column** (recommended) | Atomic with the draft. Old events lack the field, so the column stays NULL and replay is unchanged. | A later "regenerate thumbnail" needs its own event (I2's work). |
| New event `VideoThumbnailBriefSet` | Can change later. | Two appends for one draft. |

## 4. Recommendation and design

### 4.1 Shared: the contract and the filter (new file `packages/shared/src/blog/art-direction.ts`)

Export it from `packages/shared/src/blog/index.ts`. The package root already re-exports it, so the hosted writer gets
it from `@aom/shared`. `art-direction.ts` must not import `schema.ts`, because `schema.ts` imports it (4.2).

```ts
export const ART_DIRECTION_LIMITS = {
  subjectMin: 3, subjectMax: 160,
  visualMetaphorMax: 160, moodMax: 80, compositionNotesMax: 240,
} as const;

// one line of plain text: trimmed, whitespace collapsed, no control/bidi chars, no < or >, no URL, no instruction-like text
const plain = (max: number, min = 1) => z.string().transform(collapseWs).pipe(
  z.string().min(min).max(max).refine(isPlainLine, 'plain text only'));

/** No palette field on purpose: the palette comes from the brand, never from the model. Unknown keys are stripped. */
export const ArtDirectionSchema = z.object({
  subject: plain(ART_DIRECTION_LIMITS.subjectMax, ART_DIRECTION_LIMITS.subjectMin),
  visualMetaphor: plain(ART_DIRECTION_LIMITS.visualMetaphorMax).optional(),
  mood: plain(ART_DIRECTION_LIMITS.moodMax).optional(),
  compositionNotes: plain(ART_DIRECTION_LIMITS.compositionNotesMax).optional(),
});
export type ArtDirection = z.infer<typeof ArtDirectionSchema>;

export type ArtDirectionCategory = 'text' | 'logo' | 'person';
export interface ArtDirectionIssue { field: keyof ArtDirection; category: ArtDirectionCategory; term: string }

/** The output rule: a brief must not ask for text, logos/brand marks, or real or identifiable people. */
export function artDirectionIssues(brief: ArtDirection): ArtDirectionIssue[];

/** Parse (lenient input) + filter. `brief` is null when anything is wrong; `issues` are short readable reasons. */
export function checkArtDirection(raw: unknown): { brief: ArtDirection | null; issues: string[] };

/** The stored prompt: "Subject: …. Visual metaphor: …. Mood: …. Composition: …." (fields in this order, absent ones left out). */
export function artDirectionPrompt(brief: ArtDirection): string;
```

A stored brief is re-parsed on replay through the event schema, so the transform must be idempotent: a collapsed,
trimmed string must parse to itself. Test this.

`isPlainLine` rejects the following:
- control characters `[\u0000-\u001f\u007f]` and bidi overrides (the same class as `CONTROL_OR_BIDI` in
  bundle/sanitize.ts; move it to shared if convenient);
- `<` and `>`;
- `http(s)://`, `www.`, `javascript:` and `data:`;
- the instruction pattern of `contentWarnings` ("ignore previous instructions", "system prompt", …).

`z.object` strips unknown keys such as `palette`, `colors` or `style`, so a palette is never stored (test it).

**Filter algorithm** (`artDirectionIssues`), applied to each field:
1. Normalise: NFKD, drop diacritics, lowercase, map `™ ® ©` to the token ` trademark `, replace every character that is
   not `[a-z0-9]` with a space, and collapse spaces. This handles case and hyphen variants ("Brand-Mark", "BRAND MARK",
   "brandmark").
2. Remove negated mentions before matching. A term is ignored when it follows a negator within 2 tokens (`no`,
   `without`, `avoid`, `avoiding`, `never`, `not`, `zero`, `free of`), or when it is followed by `free` or `less`
   ("text free", "logo less", "faceless"). "no text, but the GitHub logo" still fails on `github` and `logo`.
3. Match whole words (`\b…\b` on the normalised string) against three lists, in singular and plural. Record the first
   hit per category and field. The lists are module constants, so the writer and the tests share them.
   - **text**: text, texts, textual, word(s), wording, letter(s), lettering, letterform(s), typography, typographic,
     typeface, font(s), caption(s), captioned, headline(s), heading(s), title text, label(s), labelled/labeled, slogan,
     tagline, quote(s), quotation, subtitle(s), watermark, inscription, writing, written, handwriting, handwritten,
     calligraphy, alphabet, numeral(s), digit(s), signage, signboard, billboard, street sign, road sign, neon sign,
     speech bubble, word cloud, monogram, initials, acronym.
   - **logo**: logo(s), logotype, brand mark, brandmark, wordmark, trademark, emblem, insignia, branding, brand name,
     company name, mascot, plus brand names that are unambiguous as words (openai, chatgpt, anthropic, claude ai,
     github, gitlab, microsoft, google, linkedin, youtube, facebook, instagram, twitter, bluesky, docker, kubernetes,
     jira, guildwise).
   - **person** (stricter rule from the parent card: no people at all): person, people, persons, man, men, woman, women,
     human(s), humanoid face, face(s), facial, portrait(s), self portrait, selfie, headshot, crowd, celebrity,
     celebrities, famous, real person, real people, likeness, lookalike, look alike, resembling, resemblance, child,
     children, kid(s), boy(s), girl(s), photo of a, photograph of a, in the style of.
   These words are left out on purpose, to avoid false alarms on a tech blog: sign, character(s), figure(s), developer,
   engineer, team, hand(s), robot.
4. Return the issues. An empty array means the brief is clean.

`checkArtDirection(raw)` runs `ArtDirectionSchema.safeParse(raw)`. When parsing fails, it returns
`['art direction is not valid: <first zod message> (<path>)']`. Otherwise it runs the filter and formats each issue
as `art direction asks for <category> (<field>: "<term>")`. It returns a `brief` only when there are no issues.

### 4.2 Shared contract (revised for the landed generated cover)

`packages/shared/src/blog/schema.ts` and `constants.ts`:

```ts
/** Style of a cover made from a brief, until the brand (I4) names its own. */
export const BLOG_COVER_STYLE_DEFAULT = 'brand';

// unchanged: the INPUT shape. assetKey required, no brief. Used by the API bodies and setGeneratedCover.
export const BlogGeneratedCoverSchema = z.object({ assetKey, prompt, style, candidates? });

// new: the STORED shape (content, events, read model). A brief-only cover has no assetKey yet.
export const BlogStoredCoverSchema = BlogGeneratedCoverSchema.extend({
  assetKey: CoverAssetKey.optional(),
  brief: ArtDirectionSchema.optional(),
});
export type BlogStoredCover = z.infer<typeof BlogStoredCoverSchema>;

BlogContentSchema.coverImage.generated = BlogStoredCoverSchema.optional();
```

- `BlogPostCoverChosen.payload.generated` becomes `BlogStoredCoverSchema.nullable()`. These are new optional fields
  only: every old event has an `assetKey` and still parses the same way.
- `BlogPost`/`BlogPostSchema` get `generated.prompt`/`brief` through `BlogContentSchema`, with nothing extra.
- API input schemas (`packages/shared/src/api/blog.ts`). The client can never send a `brief` or a cover without a picture:
  ```ts
  const ApiCoverImageSchema = z.object({ defaultKey, alt, generated: BlogGeneratedCoverSchema.optional() }); // strict generated
  export const ApiSubmitPostSchema = BlogContentSchema.extend({
    coverImage: ApiCoverImageSchema,
    /** Lenient: a bad brief never fails the post (it is dropped and reported). */
    artDirection: z.record(z.string(), z.unknown()).optional(),
  });
  export const ApiPatchPostSchema = BlogContentSchema.omit({ slug: true }).extend({ coverImage: ApiCoverImageSchema }).partial();
  ```
  Use `ApiCoverImageSchema` in the platform POST body (in place of plain `BlogContentSchema`) and, if it carries
  `coverImage`, in `EditBlogPostRequestSchema`. The documented API behaviour ("missing assetKey is refused") stays true.
- The existing unit test `packages/shared/test/blog-generated-cover.test.ts` › "rejects missing assetKey" asserts that
  `BlogContentSchema` refuses a cover without `assetKey`. Change that one case: `BlogGeneratedCoverSchema` and the API
  schemas still refuse it, while `BlogContentSchema` (the stored shape) accepts it. Every other case stays as it is.

### 4.3 Events

- **Blog**: append `BlogPostCoverChosen` in the **same `append` batch** as `BlogPostSubmitted`, on `blogStream(postId)`,
  with payload `{ postId, generated: { prompt: artDirectionPrompt(brief), style: BLOG_COVER_STYLE_DEFAULT, brief }, by: origin }`
  and no `assetKey`. If the submitted content already has an asset-backed `generated`, the payload is
  `{ ...content.coverImage.generated, brief }` instead, and that cover's own prompt is kept. Using one batch means a
  crash cannot leave half a cover state behind, and the replay order is fixed. `BlogPostSubmitted` does not change.
- **Video**: a new optional field on `VideoPostSubmitted` (packages/shared/src/events/video.ts):
  `thumbnail: z.object({ prompt: z.string().max(1000), brief: ArtDirectionSchema }).optional()`. No old event has it.

### 4.4 Server

`apps/server/src/commands/blog-cover.ts` (the seams)
- `coverBriefEvent(postId, brief, by, current?: BlogStoredCover)` builds the event from 4.3. GWP-143 reuses it.
- `coverFromInput(next: BlogContent, prev?: BlogContent): BlogContent` is the guard for every caller. API, platform and
  the in-process writer all pass through it, and the HTTP schema is only the first layer. When `next.coverImage.generated`
  is set, it is strict-parsed with `BlogGeneratedCoverSchema`: a missing `assetKey` gives a 400 on
  `coverImage.generated.assetKey`, and `brief` is stripped. The guard then carries over `prev.coverImage.generated.brief`,
  if there is one. Call it in `submitPost` (before `contentHash`, the idempotency compare and `assertCoverAssetsStored`)
  and in `revisePost` (on the merged content, after `keepGeneratedCover`, only when the *patch* carried `generated`).
- `sameGeneratedCover`: add the brief to the canon in fixed field order
  (`[subject, visualMetaphor, mood, compositionNotes]`, so jsonb key order does not matter), and handle a missing `assetKey`.
- `setGeneratedCover` keeps its strict input parse. When it appends a new asset-backed cover, it carries over the current
  `brief` (I2 will call it, and the brief must survive the picture). This is small, and a test covers it.
- `assertCoverAssetsStored`/`revisePost`: call it only when `generated.assetKey` is set (the type is now optional).

`apps/server/src/commands/blog.ts`
- The signature becomes `submitPost(ctx, content, origin, status, opts: { topicId?: string; artDirection?: unknown } = {})`
  and it returns `{ post, created, artDirectionDropped?: string[] }`.
  1. Run `content = coverFromInput(content)` (above).
  2. If `opts.artDirection !== undefined`, run `const { brief, issues } = checkArtDirection(opts.artDirection)`.
  3. On the existing-slug path (`created: false`), return as today. A retry never appends a cover event.
  4. For a new post, the list is `[BlogPostSubmitted]`, plus `coverBriefEvent(...)` when `brief` is set. Make one
     `ctx.store.append(list)` call.
  5. When `issues.length > 0`, log `ctx.log.warn({ postId, issues }, 'art direction dropped')` (the issues only, never
     the brief text) and return `artDirectionDropped: issues`. **Never** add the issues to the post's `warnings`: they
     would block auto-publish.
  6. I2's cover queue has not landed, so do nothing more (no stub, no TODO). If it exists at build time, call it after
     the append.
- `publicDto` is a revised point (the landed code copies `coverImage` as it is). Pass it through `publicCover(c.coverImage)`:
  - no `generated`: return `c.coverImage` unchanged (byte-identical public JSON for old posts);
  - `generated` without `assetKey`: return `{ defaultKey, alt }`;
  - otherwise return `generated` without `brief` (an asset-backed cover keeps the public shape it has today).
- `postDto` does not change: the spread of `content` exposes `generated.prompt`/`brief` to the platform and to the
  owning key's `full()`.

`apps/server/src/projections/platform-audit.ts`
- `BlogPostCoverChosen` summary: "chosen" when there is an `assetKey`, "brief stored" when `generated` has no `assetKey`,
  and "cleared" when it is null. Old events all have an `assetKey` or are null, so replay output is unchanged.

`apps/server/src/blog/cover.ts`
- `CoverRef.generated` becomes `{ assetKey?: string }`. Write the guard explicitly as
  `g?.assetKey && BLOG_COVER_ASSET_KEY_RE.test(g.assetKey)`. The landed regex test already returns false for undefined,
  so the behaviour does not change.

`apps/server/src/routes/blog-api.ts`
- `POST /api/v1/blog/posts`: use body `ApiSubmitPostSchema`. Call
  `submitPost(ctx, content, { apiKeyId }, 'in_review', { artDirection })`, where `content` is the body without
  `artDirection`. The response is `full(post)`, plus `artDirectionDropped` only when it is present.
- `PATCH`: use body `ApiPatchPostSchema` (now with the strict cover).

`apps/server/src/commands/video-posts.ts`, `packages/shared/src/video/post.ts`
- `SubmitVideoPostRequestSchema` gets `thumbnailBrief: z.record(z.string(), z.unknown()).optional()`.
- `submitVideoPost` runs `checkArtDirection` and adds `...(brief ? { thumbnail: { prompt: artDirectionPrompt(brief), brief } } : {})`
  to the `VideoPostSubmitted` payload. It returns `thumbnailBriefDropped?` and logs dropped briefs the same way as posts.
  The `created: false` path does not change.
- `toDtos` adds `thumbnailImage: { generated: { prompt, brief } }` **only when** the column is not null.
  `VideoPostSchema` gets `thumbnailImage` as optional.

`apps/server/migrations/3041_video_thumbnail_brief.sql` (the next free number on the branch):
`ALTER TABLE video_posts ADD COLUMN thumbnail_brief jsonb NULL;`. The `VideoPostSubmitted` projector writes
`p.thumbnail ?? null` into this column and keeps `ON CONFLICT DO NOTHING`.

Bundle: nothing to do. The landed export and import already strip `coverImage.generated`, brief included. Add one
assertion to the existing bundle test that a brief does not travel.

### 4.5 What must stay identical (render and public)

- A brief-only post renders **byte-identically** to the same post without a brief: card, hero, og:image, RSS and social
  `imageUrl` all go through `coverUrl`, which needs an `assetKey`. Public JSON is the same because of `publicCover`.
- Brief text never reaches the public JSON, RSS or HTML. The platform UI (GWP-143) shows it through React text nodes
  only.

### 4.6 Docs

- `docs/BLOG-API.md`, "Submit": document the optional `artDirection` (fields, limits, the three forbidden categories,
  and "no palette: the brand decides colours"). A bad brief is dropped and reported in `artDirectionDropped`, and the
  post is still created. Readers find the brief as `coverImage.generated.prompt`/`brief`, and `generated` may have no
  `assetKey` yet (no picture). In "Generated covers", state that the API cannot send `brief` and that `assetKey` stays
  required on input. Add one line to "The blog writer".
- `docs/BLOG-API.md`, "YouTube": document `thumbnailBrief` and `thumbnailImage`.
- CHANGELOG: "Posts and video drafts can carry a picture brief for their cover."

## 5. Acceptance criteria → design

| Criterion | Where |
|---|---|
| A valid brief is stored as `coverImage.generated.prompt`, and reading the post returns it | 4.3 cover event in the submit batch; `postDto`/`full()`. Test: `getPost(...).coverImage.generated.prompt === artDirectionPrompt(brief)` and `.brief` deep-equal, also over the API. |
| Without a brief, a post is stored and rendered as today, and replay gives identical projections | No change to the `BlogPostSubmitted`/`VideoPostSubmitted` shapes, no event without a brief, a nullable column, `publicCover` returns the old object. Test: seed posts (writer, manual, imported, asset-backed generated cover, video long/short), snapshot the rows, the DTO JSON and the `postPage`/`card`/`rssFeed` HTML, run `rebuildProjections`, and compare. Also compare a brief-only post's HTML and public JSON with the same post without a brief. |
| A video brief is stored, and other videos are unchanged | 4.3/4.4 video. Tests: with a brief, without one, and with a dropped one. |
| The filter rejects text/logos/people, including mixed case and synonyms, and passes neutral briefs | 4.1. Tables per category: synonyms, plurals, MIXED case, hyphen/space variants, `™`. Negated briefs pass ("no text", "text-free", "faceless"). A mixed brief fails ("no text, but the GitHub logo"). Neutral briefs pass, with no `subtext`/`context` false positives. |
| A failing brief is never stored, and the post is accepted with a warning | 4.4 step 5. Tests: `created: true`, no `BlogPostCoverChosen` in the stream, no `generated`, `artDirectionDropped` is set, `warnings` are unchanged, and the API returns 201. The same holds for too-long, HTML and URL fields. |
| Exported for the hosted writer | 4.1. A test imports the four names from the package root. |
| Security (limits, no HTML or script reaching pages) | `isPlainLine` and the limits. The strict input cover plus `coverFromInput` mean a client can neither send a `brief` nor a picture-less `generated`. `publicCover` keeps brief text out of public output. Bundles strip covers. Logs hold the issues only. |

## 6. Risks

- **Stored vs input schema.** The landed code uses one schema for both. This design splits them. A missed route would
  let a client store an unfiltered brief, so `coverFromInput` in the commands is the real guard, and the schema is only
  the first layer. Test the guard directly (in process, as the writer calls it) and over each route.
- **Revise wiping the brief.** `keepGeneratedCover` already handles saves that do not mention `generated`. A test covers
  it: submit with a brief, the super admin edits the alt text, and the brief is still there.
- **False alarms** in the filter drop useful briefs. The cost is low (the stock cover stays), and the lists are narrow.
- **False misses** (paraphrase). The I2 image step should also add a fixed negative prompt.
- Lenient body fields use `z.record(z.string(), z.unknown())` so the zod-to-JSON-schema conversion stays simple.

## 7. Out of scope (other cards)

- the writer prompt, output parsing and cost (GWP-141)
- the brief-only endpoint (GWP-142)
- the editor button (GWP-143)
- image generation and the cover job (I2)
- the brand palette (I4)

## Review against the landed generated cover (2026-12-08)

| # | Assumption | Result | What the landed code does / what changed |
|---|---|---|---|
| 1 | `coverImage.generated { assetKey, prompt, style, candidates? }` in `BlogContentSchema` and the read types | **Holds** | Exactly that shape. `postDto` spreads it. |
| 2 | A brief-only state is allowed (`assetKey` optional) | **Did not hold** | `assetKey` is required and there is no default style. The fallback applies: a stored schema with an optional `assetKey` and a `brief`, plus `BLOG_COVER_STYLE_DEFAULT` (4.2). New detail: the *input* schema stays strict, so the documented API behaviour and the landed tests keep working. One shared test case changes. |
| 3 | The cover event can be appended on its own and projects into `content.coverImage.generated` | **Holds** | `BlogPostCoverChosen { postId, generated \| null, by }`, projected with `jsonb_set`. Small extras: its payload uses the stored schema, and the audit summary says "brief stored" (4.4). |
| 4 | `generated` is server-owned, and revise keeps it | **Partly** | Revise and manual save keep it (`keepGeneratedCover`). But API and platform submit/PATCH **may** set an asset-backed `generated` (on purpose, with a stored-asset check). So this card does **not** strip `generated`. It strips only `brief` and refuses a cover without `assetKey` on input (`coverFromInput`, the API schemas), and carries the brief over. |
| 5 | `coverUrl`, `publicDto`, RSS and social never show a generated cover without `assetKey` | **Partly** | `coverUrl` (page, RSS, social) is safe. **`publicDto` copies `coverImage` as it is**, so this card adds `publicCover` (4.4). |
| 6 | The I2 cover-job queue has not landed | **Holds** | Nothing queues cover generation. The brief is only stored. |

The 4.4 step about bundle sanitising is dropped, because the landed export and import already strip `generated`.
