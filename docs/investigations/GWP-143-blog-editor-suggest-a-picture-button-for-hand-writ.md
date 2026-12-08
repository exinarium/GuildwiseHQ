# Blog editor: "Suggest a picture" for hand-written articles

Design for the editor side of "a picture brief with every post". A person writing an article by hand presses
**Suggest a picture**. The hosted blog writer reads the saved article and returns an art-direction brief: what the
picture shows, the idea behind it, the feeling and the layout. The editor shows it in plain words. **Save to the
article** stores it on the post's `coverImage.generated` and asks the render worker for new cover pictures made from it.

**Revision 2 (assumption review, 2026-12-08).** This revision checks the design against the landed code: GWP-140
(storage and filter), GWP-142 (the hosted writer route, on the hosted repository's `development`), and the work that
landed with them: image jobs (I2, GWP-144), the cover picker, and `keepGeneratedCover`. Assumptions 1 and 3 held.
Assumptions 2, 4, 5, 6 and 7 did not. The section "Assumption review" at the end lists each one. The main changes are:

- **Save** stores the brief with the landed `coverBriefEntry` helper and queues new pictures with the landed
  `enqueueCoverRegeneration` (I2 exists, so requirement 2 now asks for a cover job). If pictures are already being made,
  the brief is still stored and no second job is queued. The route answers with the cover picker's `CoverState`.
- **No `updateManualPost` change**: `keepGeneratedCover` already keeps the generated cover on every Save draft.
- **The writer's answers**: the result type is parsed with the core's own small schema (the hosted one is in
  `@guildwise/cloud-shared`, which the core cannot import). Two new 429 codes mean "try again tomorrow".
- **No run-kind change** in the core: the hosted writer sends brief runs as `manual`, so the writer panel already
  parses.

Read at: GuildwiseHQ `development` at `fda0a679` (this checkout), and the hosted repository's `origin/development` at
`9246258` (GWP-142 merged). The hosted repository is read-only here.

## 1. The questions

1. Where does the request go? The writer runs only in the hosted service, and the core must never import from it.
2. Who may ask for a brief and save it?
3. How does the brief reach the post without breaking event replay, and without a normal **Save draft** wiping it?
   How does saving queue a cover job, now that I2 exists?
4. How does the editor show working, done, monthly limit reached and writer not available, with no codes, ids or
   technical errors?
5. What does a self-hosted (open-source) build show?

## 2. Findings

| Area | Today (landed code) |
|---|---|
| Who edits hand-written posts | `ArticleEditor` (`apps/web/src/pages/platform/PlatformBlogArticle.tsx:105`) is used by `/platform/blog/new` and by `PlatformBlogPost` for every post with `originKind === 'manual'`. **Every** route in `blogPlatformRoutes` uses `requireSuperAdmin` (`apps/server/src/auth/guards.ts:63`). It answers 404 to everyone else and requires step-up for non-GET calls. So "may edit this post" means **super admin + the post exists** (+ `origin_kind = 'manual'` on the manual routes, `blog-manual.ts:112`). There is no separate editor role. |
| The writer route (GWP-142) | Hosted only: `guildwise-cloud/server/src/routes/blog-writer.ts`, `POST /api/platform/blog/writer/brief` with body `{ postId: uuid }`. It uses `requireSuperAdmin` and has a transport limit of 10 calls a minute. `suggestBrief` (`server/src/blog-writer/brief.ts`) reads **any** post by id (`getPost`; 404 `post_not_found`), not only manual posts, and never writes the post. It answers `200 { run, brief: ArtDirection \| null, message: string \| null }`. A filtered or unusable answer is `200` with `brief: null` and a plain `message`. Refusals: `409` with `no_api_key`, `blog_disabled`, `price_unknown` (basic refusals, technical text), `already_running`, `cap_reached` (plain `CAP_MESSAGE`); `429` with `busy`, `brief_post_limit` (5 per post a day) and `brief_daily_limit` (30 a day), plus the transport limit. The result type `SuggestCoverBriefResultSchema` is in `@guildwise/cloud-shared/src/blog-brief.ts`, which the core cannot import. The hosted web has **no** suggester component and no extension slot for it, so GWP-142's section 4.9 sketch was not built. |
| Writer runs in the core | `BlogWriterRunSchema.kind` is still `['scheduled','manual','release','video']` (`packages/shared/src/api/blog.ts:330`). The hosted `runDto` sends a brief run as `'manual'` ("the core does not know the kind yet", `server/src/blog-writer/runs.ts:21-23`), and the hosted writer panel labels it "picture brief" by its slot. `GET /api/platform/blog/writer` therefore parses with the core's `BlogWriterSchema` as it is (`capUsd`, `spentMonthUsd`, `keyConfigured`, `blogEnabled`). |
| Art-direction contract (GWP-140) | `@aom/shared` exports `ArtDirectionSchema`, `type ArtDirection`, `ART_DIRECTION_LIMITS`, `artDirectionIssues`, `checkArtDirection(raw) → { brief \| null, issues }` and `artDirectionPrompt(brief)` (`packages/shared/src/blog/art-direction.ts`). |
| Stored cover | `BlogContent.coverImage.generated` is `BlogStoredCoverSchema`: `{ assetKey?, prompt, style, candidates?, brief? }` (`packages/shared/src/blog/schema.ts`). `BlogPost` extends `BlogContent`, so the platform read model exposes `post.coverImage.generated?.brief` and `.prompt`. `publicCover` (`apps/server/src/commands/blog.ts:367`) drops a picture-less cover and never shows `brief` publicly. |
| Brief event (GWP-140) | `coverBriefEntry(postId, brief, by: Origin, current?)` (`apps/server/src/commands/blog-cover.ts:175`) returns a full append item: event **`BlogPostCoverChosen`** `{ postId, generated, by }`. Without a picture, `generated = { prompt: artDirectionPrompt(brief), style: BLOG_COVER_STYLE_DEFAULT, brief }`. With a picture (`current.assetKey`), it keeps the picture and its `prompt`/`candidates` and replaces only `brief`. `sameGeneratedCover(a, b)` compares two covers whatever the key order. |
| Image jobs (I2) and the cover picker | `createManualPost` queues a cover job for every new hand-written post (`enqueueCoverJob`, `blog-manual.ts:101`; ledger decision for GWP-144). A finished automatic job picks its first picture, so most saved hand-written posts soon have `generated.assetKey`. `POST /api/platform/blog/posts/:id/cover/regenerate { brief? }` (`requestCoverRegeneration`, `apps/server/src/commands/cover-picker.ts:246`) checks the brief with `checkEditedBrief`, which gives a plain `400 brief_not_allowed`. It then queues an editor job (`enqueueCoverRegeneration`), which answers **`409 already_generating` while a job is open, and in that case nothing is stored**. It appends `CoverRegenerationRequested` + `coverBriefEntry`. Editor jobs' pictures are offered in the picker, never picked automatically. The web picker (`CoverCandidates`, `apps/web/src/api/queries/cover.ts`) shows only when the post has pictures or requests (`hasCoverPicker`). It polls while a job is pending. |
| Manual save | `updateManualPost` already runs `keepGeneratedCover(manualContent(...), old)` before `contentHash` and the no-op compare (`blog-manual.ts:126-137`). A Save draft keeps `coverImage.generated`, and a Save draft with no change appends nothing. `ManualPostRequestSchema.coverImage` has no `generated`, so the browser cannot write a brief through the article save. |
| Web errors | `ApiError` has `status`, `code`, `message` (`apps/web/src/api/client.ts`). This feature maps codes to its own text and never shows `e.message`. |
| Docs | User guide: `docs/USER-GUIDE.md`, "Your own articles". Page help: `apps/web/src/help/page-help-content.ts`, entries `/platform/blog/new` and `/platform/blog/:id`. API: `docs/BLOG-API.md` (it already describes the cover picker routes). |
| Tests | Web: `apps/web/src/test/blog-manual.test.tsx`, `cover-candidates.test.tsx` (stubs `fetch`). Server: `apps/server/test/blog-manual.test.ts` and `cover-picker.test.ts`, which already covers regenerate with a brief, `already_generating`, the filtered-brief cases and the non-super-admin 404. Extension slots are tested by setting and deleting `ext.X` (`video-panel.test.tsx`). |

## 3. Options

### 3.1 How the request reaches the writer

| Option | For | Against |
|---|---|---|
| **A. The editor calls the writer route (GWP-142) directly, by URL, from a core hook. The button shows only when the build has the writer (`ext.PlatformBlogWriter`).** (recommended, unchanged) | Same pattern as `useBlogWriter` / `useWriteNow`. No core proxy and no new extension point. The writer route already enforces the cap, the limits and run recording (GWP-142). Only this repository changes. | Core web knows one more hosted URL (as it already does for the writer). |
| B. A core proxy route plus a server extension hook | The core owns the permission check. | The check is identical on both sides (super admin). Two repositories change for one button. |
| C. A web extension slot (`CoverBriefSuggester`) built in the hosted web (GWP-142 §4.9 sketch) | The hosted service owns the button. | Not built by GWP-142. It would split the feature across repositories and need a hosted card. The hosted repository pins an older core, so the slot would wait for a core bump as well. |

**Choice: A.** There is no core proxy. The post check happens at the writer route (it reads the post by id; 404 for an
unknown id) and again at the core save route (manual-only).

### 3.2 What the writer request carries

GWP-142 chose `{ postId }`: the writer reads the saved title, summary and body. The editor therefore saves unsaved
changes first, as **Publish** already does.

### 3.3 How the brief is saved, and the cover job (revised)

| Option | For | Against |
|---|---|---|
| **A. A manual-post route `PUT /api/platform/blog/manual/:id/cover-brief { brief }`. It stores the brief with `coverBriefEntry` and queues an editor job with `enqueueCoverRegeneration`. When a job is already open, the brief is still stored and no job is queued. It answers `CoverState`.** (recommended) | Saving always stores the brief (acceptance 1). It queues pictures when it can (requirement 2). It is built only from landed helpers, with one small command. The article fields are not touched, so no `BlogPostRevised`. The answer feeds the cover picker directly. | One more route. |
| B. Reuse `POST .../cover/regenerate { brief }` as it is | No server change. | **Nothing is stored while a job is open (`409 already_generating`)**. Every new hand-written post starts with an automatic job, so the first Save after writing often fails, and it always fails while no render worker is online. |
| C. Store only, with no job | Simple. | Breaks requirement 2 ("if I2 exists, saving queues a cover job"). |

**Choice: A.**

### 3.4 Cap state in the editor

Unchanged. Read `GET /api/platform/blog/writer` (core `BlogWriterSchema`) once when the build has the writer. Show "The
writer's budget this month: $1.20 of $10.00". Disable the button only when the key is missing, the blog is off, or
spend ≥ cap. The real decision is the writer's answer (`409 cap_reached`); GWP-142 uses a brief-sized estimate.

## 4. Design

### 4.1 Shared (`packages/shared/src/api/blog.ts`)

```ts
import { ArtDirectionSchema } from '../blog/art-direction.ts';

/**
 * "Suggest a picture": the hosted writer's answer, as the article editor reads it. The hosted contract
 * (`SuggestCoverBriefResultSchema` in the hosted shared package) also sends `run` and `message`. The editor
 * reads only `brief`, so a change in the hosted run kinds cannot break it. `null`: no usable suggestion.
 */
export const CoverBriefSuggestionSchema = z.object({ brief: ArtDirectionSchema.nullable() });
export type CoverBriefSuggestion = z.infer<typeof CoverBriefSuggestionSchema>;

/** Saves a picture brief on a hand-written article (the server checks it with the shared filter). */
export const SaveCoverBriefRequestSchema = z.strictObject({ brief: z.record(z.string(), z.unknown()) });
export type SaveCoverBriefRequest = z.infer<typeof SaveCoverBriefRequestSchema>;
```

- Use a different name from the hosted `SuggestCoverBriefResultSchema`, so the two packages do not export two
  different schemas under one name.
- The body uses `z.record(...)` like `RegenerateCoverRequestSchema`, so a bad brief gets the plain
  `400 brief_not_allowed` from `checkEditedBrief`, not a validation dump.
- **Do not** change `BlogWriterRunSchema.kind`. The hosted writer sends brief runs as `manual` on purpose (revised
  assumption 6).

### 4.2 Server (core)

New command, `apps/server/src/commands/blog-manual.ts`:

```ts
/**
 * Stores a picture brief on a hand-written article and asks for new cover pictures made from it. When pictures are
 * already being made, the brief is still stored and no second request is queued. Super admin is checked by the route.
 */
export async function saveManualCoverBrief(
  ctx: Ctx, user: AuthSession['user'], postId: string, raw: Record<string, unknown>,
): Promise<CoverState> {
  const r = await getPostRow(ctx, 'id', postId);
  if (!r || r.origin_kind !== 'manual') throw notFound('post not found', 'post_not_found');
  const brief = checkEditedBrief(raw);                    // cover-picker.ts: plain 400 brief_not_allowed
  const content = r.content as BlogContent;
  const current = content.coverImage?.generated;
  const entry = coverBriefEntry(postId, brief, { userId: user.id }, current);
  const changed = !sameGeneratedCover(current, entry.event.payload.generated);
  let queued = false;
  try {
    await enqueueCoverRegeneration(ctx, postId, editorImageBrief(content, null, null, brief));
    queued = true;
  } catch (e) {
    if (!(e instanceof HttpError && e.code === 'already_generating')) throw e;
  }
  const entries = [
    ...(queued ? [regenerationRequested(postId, brief, user.id)] : []),  // CoverRegenerationRequested, as the picker
    ...(changed ? [entry] : []),
  ];
  if (entries.length) await ctx.store.append(entries);
  return blogCoverState(ctx, postId);
}
```

- `checkEditedBrief`, `blogCoverState` (cover-picker.ts), `coverBriefEntry`, `sameGeneratedCover` (blog-cover.ts),
  `enqueueCoverRegeneration`, `editorImageBrief` (video/image-jobs.ts) are all landed. Check the real name of the error
  code property on `HttpError` before writing the catch. Importing cover-picker.ts from blog-manual.ts creates no cycle
  (cover-picker does not import blog-manual).
- `regenerationRequested`: build the same `CoverRegenerationRequested` entry as `requestCoverRegeneration` does
  (`subject: { kind: 'blog', id }`, `blogPostId`, `brief`, `by`). A small local builder, or extract one in
  cover-picker.ts and use it in both places. Do not change `requestCoverRegeneration`'s behaviour.
- Order: queue the job first, then append, as `requestCoverRegeneration` does.
- Log nothing with the brief text. `checkEditedBrief` throws with the matched term in the message; that goes to the
  caller only, and the editor does not show it (4.3).
- **When the post already has a picture**: `coverBriefEntry` keeps the picture, its `prompt` and its `candidates`, and
  replaces `brief`. `prompt` keeps describing the picture in use. When a picture made from the new brief is chosen in
  the picker, `chooseCover` writes its prompt (`artDirectionPrompt(brief)`, from the job). A post without a picture gets
  `prompt = artDirectionPrompt(brief)` straight away. This is the landed storage model; acceptance 1 is mapped onto it
  in section 5.
- **No `updateManualPost` change.** `keepGeneratedCover` is already there (revised assumption 4). Add only the
  regression tests (section 5).

`apps/server/src/routes/blog-platform.ts`, next to the other manual routes:

```ts
app.put(
  '/api/platform/blog/manual/:id/cover-brief',
  { schema: { params: IdParamsSchema, body: SaveCoverBriefRequestSchema } },
  async (req) => {
    const s = await requireSuperAdmin(ctx, req);
    return saveManualCoverBrief(ctx, s.user, req.params.id, req.body.brief);
  },
);
```

No migration, no new event type, and no change to `BlogPostSubmitted`/`BlogPostRevised`, public JSON or HTML.

### 4.3 Web (core)

`apps/web/src/api/queries/blog.ts`:

```ts
/** The hosted writer's state, read once by the article editor for its budget line (no polling). */
export function useWriterBudget(enabled: boolean) {
  return useQuery({
    queryKey: ['platform', 'blog', 'writer'],
    enabled,
    queryFn: () => get('/platform/blog/writer', BlogWriterSchema),
    staleTime: 30_000,
    retry: false,
  });
}
/** "Suggest a picture": the hosted writer reads the saved article and answers with a brief (seconds). */
export function useSuggestCoverBrief(postId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post('/platform/blog/writer/brief', { postId }, CoverBriefSuggestionSchema),
    onSettled: () => qc.invalidateQueries({ queryKey: ['platform', 'blog', 'writer'] }),
  });
}
```

`apps/web/src/api/queries/cover.ts`, next to the picker mutations. It uses the same `useCoverMutation`, which sets the
cover state and refreshes the post:

```ts
export const useSaveCoverBrief = (id: string) =>
  useCoverMutation('blog', id, (brief: ArtDirection) =>
    put(`/platform/blog/manual/${id}/cover-brief`, { brief }, CoverStateSchema),
  );
```

New component `apps/web/src/components/blog/CoverBriefPanel.tsx`, rendered by `ArticleEditor` under the **Write**
panel:

```tsx
<CoverBriefPanel post={post} savedBrief={coverState.data?.brief ?? post?.coverImage.generated?.brief ?? null}
  pending={!!coverState.data?.pending} prepare={async () => (dirty ? save() : post ?? null)} />
```

`prepare` saves unsaved changes first, as **Publish** does. If that save fails, the field errors show as today and no
request is sent. Both **Suggest a picture** and **Save to the article** call `prepare` first.

What it shows (all text is React text nodes; nothing is rendered as HTML or Markdown):

- **Heading** "Cover picture".
- **Saved brief** (when there is one), `data-testid="cover-brief-saved"`: four labelled lines, leaving out absent
  fields. Use the picker's labels: "What the picture shows" (`subject`), "Visual idea" (`visualMetaphor`), "Mood"
  (`mood`), "Layout notes" (`compositionNotes`). Below them: "Kept with the article. New cover pictures are made from
  it."
- **The button** `data-testid="cover-brief-suggest"`, only when `hasBlogWriter()`. Its label is "Suggest a picture",
  or "Suggest another" when a brief is saved or shown. It is disabled while working, while saving, when there is no
  saved post yet (hint: "Save the draft first to get a picture suggestion."), and when the budget state says the
  writer cannot run.
- **Budget line** `data-testid="cover-brief-budget"`, when the writer state has loaded: "The writer's budget this
  month: $1.20 of $10.00."
- **Status** `data-testid="cover-brief-status"`, with `role="status"` (`role="alert"` for problems):

| State | When | Text |
|---|---|---|
| working | suggest pending | "Reading the article and thinking of a picture. This takes a few seconds." (button `loading`) |
| done | `brief` returned | the suggestion card (below) |
| no suggestion | `200` with `brief: null` | "The writer could not suggest a picture for this article. Try again, or add more to the text first." |
| limit reached | `409 cap_reached`, or `spentMonthUsd >= capUsd` before asking | "The writer has used its budget for this month. Picture suggestions start again next month, or when the limit is raised under Platform > Blog > Writer." (button disabled in the second case) |
| today's limit | `429 brief_post_limit` or `brief_daily_limit` | "The writer has made as many picture suggestions as it may today. Try again tomorrow." |
| busy | `409 already_running`, `429 busy`, any other `429` | "The writer is busy right now. Try again in a minute." |
| not available | any other error (404, 5xx, network, `no_api_key`, `blog_disabled`, `price_unknown`), or the writer state shows `!keyConfigured` / `!blogEnabled` | "Picture suggestions are not available right now." |

  Put the mapping in a pure exported function:
  ```ts
  export type BriefProblem = 'limit' | 'today' | 'busy' | 'unavailable';
  export function briefProblem(e: unknown): BriefProblem {
    if (e instanceof ApiError) {
      if (e.code === 'cap_reached') return 'limit';
      if (e.code === 'brief_post_limit' || e.code === 'brief_daily_limit') return 'today';
      if (e.status === 429 || e.code === 'already_running') return 'busy';
    }
    return 'unavailable';
  }
  ```
  Never show `e.message` or the `200` `message`. Some messages are plain (the hosted constants), but the basic
  refusals carry key names and the core does not own the hosted wording.
- **Suggestion card** `data-testid="cover-brief-suggestion"`: the same four labelled lines, plus **Save to the article**
  (`cover-brief-save`, primary) with the hint "New cover pictures are made from it. Choose one under Cover when they
  are ready.", and **Discard** (`cover-brief-discard`).
  - On success: toast "Picture brief saved", the card closes, and the saved brief shows the new text. The picker
    appears or updates through `useCoverMutation`.
  - Save errors: `400 brief_not_allowed` → "This suggestion cannot be used for a cover. Ask for a new one."; anything
    else → "The picture brief could not be saved. Try again." The card stays open on errors.
  - Nothing is stored when the writer refused, because the save route is called only when the person presses Save.
  - The suggestion lives in component state only, so it is lost on reload until saved. That is intended.

`hasBlogWriter()`: a one-line helper next to the component, `() => !!ext.PlatformBlogWriter`, with a comment that the
hosted build adds the writer panel and the writer routes together (the same signal `PlatformBlog.tsx` uses). On a
self-hosted build there is no button, no budget query and no writer call. A saved brief is still shown. With neither a
writer nor a saved brief, the panel renders nothing, so the self-hosted editor looks exactly as today.

`ArticleEditor` changes: render `CoverBriefPanel` and pass `savedBrief`, `pending` and `prepare`. Nothing else in the
editor changes; the cover picker stays as it is.

### 4.4 Event and read model

- Save = up to two entries on `blogStream(postId)`, in one append: `CoverRegenerationRequested` (only when a job was
  queued) and `BlogPostCoverChosen` from `coverBriefEntry` (only when the stored cover changes). Both are existing,
  replay-safe event types.
- The read model already exposes `post.coverImage.generated.prompt` / `.brief`. Public JSON, HTML, RSS and social use
  `generated` only with an `assetKey` and never show `brief` (`publicCover`). A post that only gains a brief therefore
  renders byte-identically.

### 4.5 Docs (docs needed: yes)

The card context says yes and the acceptance criteria require docs. The unticked box is an oversight.

- `docs/USER-GUIDE.md`, "Your own articles": add: "On the hosted service, **Suggest a picture** (under the text, after
  the first save) asks the blog writer for a short description of a cover picture for your article: what it shows,
  the idea, the mood and the layout. It never asks for words, logos or people, and the colours come from your brand.
  Press **Save to the article** to keep it: new cover pictures are then made from it, and you choose one under
  **Cover** when they are ready. Press **Discard** to drop it. Each suggestion counts toward the writer's monthly
  budget, which is shown under the button. There is also a daily limit. When the budget is used up, suggestions start
  again next month."
- `apps/web/src/help/page-help-content.ts`: a "Suggest a picture" control on `/platform/blog/new` ("save the draft
  first") and on `/platform/blog/:id`.
- `docs/BLOG-API.md`, next to the manual routes and the cover picker: `PUT /api/platform/blog/manual/:id/cover-brief
  { brief }`. Document:
  - access: super admin, manual posts only;
  - errors: `400 brief_not_allowed`, `404 post_not_found`;
  - what it does: stores the brief on `coverImage.generated`, and queues new pictures unless some are already being
    made;
  - the answer: the cover picker state;
  - public pages: nothing changes until a picture exists.

  Add one line in "The blog writer" section pointing at the hosted brief call.
- `CHANGELOG.md`, next release: "Hand-written articles: Suggest a picture asks the blog writer for a cover picture
  description that you can keep with the article; new cover pictures are made from it (hosted service)."

## 5. Acceptance criteria → design → tests

| Criterion | Design | Tests |
|---|---|---|
| On a hand-written post, "Suggest a picture" shows a brief; saving stores it as `coverImage.generated.prompt` | 4.3 button → writer route → suggestion card → `PUT .../cover-brief` → 4.2 command → `coverBriefEntry` + editor job | **Web** (new `cover-brief.test.tsx`; set `ext.PlatformBlogWriter` in the test and delete it in `afterEach`): click → `POST /platform/blog/writer/brief` with `{ postId }` → the four lines show → Save → `PUT /platform/blog/manual/<id>/cover-brief` with exactly the brief. A dirty editor saves the draft first (`PUT /manual/<id>` before the writer call). **Server** (`blog-manual.test.ts`): on a manual post **without a picture**, `generated.prompt === artDirectionPrompt(brief)` and `.brief` deep-equals it; one `image_jobs` row with `source: 'editor'` and `art` = the brief; one `CoverRegenerationRequested`. On a post **with a picture**, `assetKey`/`candidates`/`prompt` are unchanged, `brief` is the new one, and a job is queued. While a job is open (for example the automatic one of a new post), the brief is still stored, there is no second job and no `CoverRegenerationRequested`, and the answer is 200. Saving the same brief again, with a job open, appends nothing. |
| Posts where the button was never used are unchanged and render exactly as today | No event without a save; `keepGeneratedCover` (landed); `publicCover` | Server: Save draft with no change on a post **with** a saved brief → no new event, and the brief is still there; Save draft with an edited title → the brief is kept. A manual post without a brief: post JSON and `postPage`/`publicDto` are unchanged by this card (no server path touches it). Web: with `ext.PlatformBlogWriter` unset and no saved brief, there is no `cover-brief-*` element and no `/platform/blog/writer` call. |
| When the writer cap is reached, a plain-language message and nothing is stored | 4.3 `briefProblem`; the save route is called only by Save | Web: the writer answers `409 cap_reached` with a technical message → the limit text shows, the message does not appear in the page, and there is no `cover-brief` PUT. Budget `spentMonthUsd >= capUsd` → button disabled, limit text. Unit test of `briefProblem` for `cap_reached`, `brief_post_limit`, `brief_daily_limit`, `busy`, `already_running`, a bare 429, `no_api_key`, 404, 500 and a `TypeError`. Also: the working state, and `brief: null` → "could not suggest". |
| A user who cannot edit the post cannot request or save a brief | Save: `requireSuperAdmin` + manual-only. Request: GWP-142's route (`requireSuperAdmin`) | Server: an org owner → `404` on `PUT .../cover-brief`, with no event and no job. Super admin on a writer post (`origin_kind = 'writer'`) → `404 post_not_found`. Unknown id → 404. A brief asking for text, a logo or a person (e.g. `subject: 'A smiling developer at a desk'`) → `400 brief_not_allowed`, with no event and no job. HTML, a field over the limit, or a missing `subject` → the same 400. The writer-side checks are GWP-142's tests. |
| No step needs a terminal or internal ids; docs written | Only buttons and plain text; the post id travels inside the request and is never shown | Web: no status text contains a code, an id or "ANTHROPIC". Docs: 4.5. |

UAT (testers):

1. On the hosted service, open a hand-written post and press Suggest a picture.
2. Save the suggestion and reload: the brief is still shown, and the Cover picker shows new pictures being made.
3. Check that Platform > Blog > Writer lists the run as a "picture brief" with its cost.

The hosted service gets this panel when its core pin moves past this change. That pin bump is a hosted-repository
step, not part of this card.

## 6. Risks

- **The hosted contract changes** (URL, body, codes). Everything that depends on it is in `useSuggestCoverBrief`,
  `CoverBriefSuggestionSchema` and `briefProblem`. Adjust only those three.
- **A writer post through the writer route**: GWP-142 accepts any post id from a super admin. This card shows the
  button only on hand-written posts, and saving is manual-only. That is not a permission gap, because a super admin
  may edit every post.
- **Pictures never come** (no render worker online): the brief is still stored, and the picker shows "Waiting to start
  making new covers." That is the existing picker behaviour.
- **`prompt` lags the brief while a picture is in use** (landed storage model, 4.2). A tester reading
  `generated.prompt` right after saving on a post that has a picture sees the picture's prompt. The brief is in
  `generated.brief`, and the prompt follows when a new picture is chosen.
- **Using `ext.PlatformBlogWriter` as the "writer exists" signal** couples two things. It is the existing convention.

## 7. Out of scope

- The writer call itself: its prompt, cost, limits and run label (GWP-142).
- The brief on writer posts and video drafts (GWP-140, GWP-141).
- The cover picker and image jobs (landed).
- The brand palette (I4).
- Removing a saved brief, and editing the suggestion before saving. Editing is possible afterwards through the
  picker's "Make new covers".
- Adding `brief` to the core's writer run kinds.
- The hosted core pin bump.

## Assumption review (revision 2)

| # | Assumption | Result | What changed |
|---|---|---|---|
| 1 | GWP-140 exports `ArtDirectionSchema`, `ArtDirection`, `checkArtDirection`, `artDirectionPrompt` from `@aom/shared` | **Holds** | None. The save uses the picker's `checkEditedBrief`, which is built on `ArtDirectionSchema` + `artDirectionIssues` and gives plain messages. |
| 2 | A cover event with helper `coverBriefEvent`, projecting `{ prompt, style, brief }` without `assetKey` | **Revised** | The helper is `coverBriefEntry(postId, brief, by, current?)`, and it returns the full append item for `BlogPostCoverChosen`. With a picture it keeps `assetKey`, `candidates` and `prompt`. |
| 3 | `BlogPost` exposes `coverImage.generated.brief` and `.prompt` | **Holds** | None. |
| 4 | `updateManualPost` does not keep `generated` yet | **Revised** | `keepGeneratedCover` is already in `updateManualPost`. The change is dropped; only the regression tests stay. |
| 5 | `POST /api/platform/blog/writer/brief { postId }`, super admin, manual only, `200 { brief \| null, run }`, 409 codes, 429 for repeats | **Revised** | URL, body, guard and 200 shape hold. The differences: any post id is accepted (not manual-only); the answer also carries `message`; the result schema is in the hosted shared package; `429 brief_post_limit` / `brief_daily_limit` mean "try tomorrow", and `429 busy` is added. The changes are the core `CoverBriefSuggestionSchema` (only `brief`) and a new `today` state in `briefProblem`. |
| 6 | GWP-142 adds its run kind to `BlogWriterRunSchema.kind` | **Revised** | It did not. The hosted writer sends brief runs as `manual`, so the core already parses them. This card changes nothing there. |
| 7 | No cover-job queue (I2) yet | **Revised** | I2 has landed (`enqueueCoverRegeneration`, editor jobs, the cover picker). Save now queues an editor job, and it stores the brief even while a job is open. It answers `CoverState`. |
| 8 | GWP-134 is the source of `coverImage.generated` | Holds | `BlogStoredCoverSchema` has an optional `assetKey`. |
