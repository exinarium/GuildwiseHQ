# GWP-222: Branded blog covers: show queued, running and failed composition states with 'Try again' on the post page

Design report, revised after GWP-221 landed. This is a UI-only change in `apps/web`. It uses the composition state and the 'Try again' action that GWP-221 added to the server and `packages/shared`.

## 0. Revision note

The first version was written before GWP-221 landed, and its file locations came from the code graph. This version was checked against the landed code on the working branch (base `72c6c0fb9`). Changes:

- **The state lives on the post, not on `CoverState`** (assumption 2). `BlogPost.composition` is a `BlogCompositionStatus` `{ state, error, retryAt }`. So the post query (`usePlatformPost`) polls, and `useCompositionSettled` is dropped.
- **There is no reason code** (assumption 3). `error` is free text that the server has already cut to one line of at most 480 characters. The page shows a fixed plain heading, the server line under it, and the automatic retry time.
- **'Try again' returns the post** (assumption 4). `POST /api/platform/blog/posts/:id/cover/compose/retry` returns `BlogPost`, not `CoverState`. It answers 409 `nothing_to_compose` when the post no longer needs composition.
- **Title saves need no change.** `useBlogMutation` already invalidates the whole `['platform','blog']` prefix, and that prefix covers the post query and the cover query.
- **The "show the picture only when composed" rule is dropped.** The server builds `coverImages` from `currentComposed`, which only returns the composed image for the current title and background. `composition` and `coverImages` come in the same response, so they cannot disagree.

Assumptions 1, 5 and 6 hold (section 5).

## 1. Question

The post page says "The branded picture is being made" for ever when composition never runs or fails. Using the composition state and the 'Try again' action from GWP-221, the page must:

1. show 'being made' only while composition is queued or running for the current title and background;
2. show a plain failed message with the reason and a 'Try again' button that re-queues; after the click, the page shows 'being made' again;
3. show the composed picture under 'Branded picture' when it exists, as now;
4. show no branded-picture progress for stock-only posts;
5. refresh without a page reload.

Constraints:

- use the server state only;
- keep the existing layout;
- keep the wording plain and short;
- add no server endpoints.

## 2. Findings (read from the landed source)

### 2.1 Server contract (GWP-221, landed)

`packages/shared/src/blog/schema.ts:140-155`:

```ts
export const BLOG_COMPOSITION_STATES = ['none', 'queued', 'running', 'failed', 'composed'] as const;
export const BlogCompositionStatusSchema = z.object({
  state: z.enum(BLOG_COMPOSITION_STATES),
  /** failed: why the last try failed; queued after a failed try: the last error. One line, at most 480 characters. */
  error: z.string().nullable(),
  /** failed: when it is tried again by itself. */
  retryAt: z.iso.datetime().nullable(),
});
```

`packages/shared/src/api/blog.ts:100-106` (`BlogPostSchema`): `composedCover`, `composedPending` (the old flag, `needsComposition`), and `composition: BlogCompositionStatusSchema.optional()` (platform views only).

`apps/server/src/commands/blog.ts:277-297`, `compositionStatus(r)`. The server computes the state on every read of the post:

| state | When |
|---|---|
| `composed` | `currentComposed(r)`: a composed image for the current title **and** generated background |
| `none` | `!needsComposition(r)`: no generated background (every stock-only post), or the post is rejected |
| `queued` | No job row, a job row for an older title or background, a `retry` row (its `error` holds the last failure), or a row after 'Try again' |
| `running` | The job row for the current title and background is running (a worker holds the lease) |
| `failed` | The 3rd try in a row failed (`status='failed'`). `error` holds the reason line and `retryAt` the automatic retry, in one hour. It stays failed until the job is claimed again. |

The same response also carries `coverImages` (`blog.ts:357`, built from `coverRefOf` → `currentComposed`). So the 'Branded picture' entry only appears when the composed image is current.

Retry route: `apps/server/src/routes/blog-platform.ts:130-140`, `POST /api/platform/blog/posts/:id/cover/compose/retry`, super admin only. It calls `retryComposition` (`video/composition-jobs.ts:365`). That sets the row to `status='retry', tries=0, not_before=NULL, error=NULL` unless the row is running. It then returns `getPost(...)`, a `BlogPost` with `composition.state` `queued` (or `running` if a worker held it). Errors: 404 `post_not_found`, and 409 `nothing_to_compose` (no generated background, or already composed).

Failure text: `failureLine` (`composition-jobs.ts:73`) removes control characters, collapses whitespace and cuts to 480 characters. The text is the worker's or renderer's message, for example a browser or upload error. It is one line, but it is technical, not written for the owner.

### 2.2 Web today

| What | Where |
|---|---|
| Branded section | `apps/web/src/components/blog/NetworkImages.tsx`. `NetworkImages({ post })` (l.35). The 'being made' line is l.45-49, gated on `post.composedPending`. That flag is `needsComposition`, which stays true for ever when nothing composes, and that is the bug. `SOURCE_LABEL.composed = 'Branded picture'` (l.5). |
| Callers | `PlatformBlogPost.tsx:258` (`Editor`, post from `usePlatformPost(id)` l.62) and `PlatformBlogArticle.tsx:497` (`ArticleEditor({ post })`, rendered by `PlatformBlogPost` l.403 for hand-written articles, so it uses the same post query). |
| Post query | `apps/web/src/api/queries/blog.ts:104` `usePlatformPost(id)`. Key `['platform','blog','post', id]`. No `refetchInterval`. |
| Blog mutations | `blog.ts:112` `useBlogMutation`. `onSuccess` invalidates `['platform','blog']`, which covers the post key and `coverKey('blog', id)` = `['platform','blog','cover', id]`. `useEditPost` and `useUpdateManualPost` use it. |
| Cover queries | `apps/web/src/api/queries/cover.ts`. `useCoverState` polls on `pending` (image jobs) every `COVER_POLL_MS` = 3000. `useCoverMutation` does `setQueryData(coverKey)` and invalidates `postKey`. So choosing a background refetches the post and the post then says `queued`. |
| Existing test | `apps/web/src/test/network-images.test.tsx:66-69` `'says when the branded picture is being made'` uses `composedPending: true`. It has to change to the new state. |
| E2E | No spec references `network-images-pending`, 'being made' or `composedPending`. No E2E change is needed. |
| Help | `apps/web/src/help/articles/blog-and-digest.md`, section `{#platform-blog}`. |

## 3. Design

### 3.1 Query layer: `apps/web/src/api/queries/blog.ts`

1. **Poll the post while composition is pending.**

   ```ts
   import { COVER_POLL_MS } from './cover.ts';

   /** Read the post again while its branded picture is queued or being made (never otherwise). */
   export const compositionPending = (p?: BlogPost) =>
     p?.composition?.state === 'queued' || p?.composition?.state === 'running';

   export function usePlatformPost(id: string | undefined) {
     return useQuery({
       queryKey: ['platform', 'blog', 'post', id],
       enabled: !!id,
       queryFn: () => get(`/platform/blog/posts/${id}`, BlogPostSchema),
       refetchInterval: (q) => (compositionPending(q.state.data) ? COVER_POLL_MS : false),
     });
   }
   ```

   Do not poll in `failed`, `composed` or `none`. If importing from `cover.ts` makes an import cycle, move the constant to one side or repeat `3000` with a comment. When the poll sees `composed`, the same response carries the branded `coverImages`, so the picture appears without a reload.

   Note: the article editor keeps local form state that it initialises from `post`. Check that a refetched `post` object (same id) does not reset the fields being edited. The `useState(post?.x)` initialisers run once, so that should be fine. Check the `useEffect` on `post?.coverImage.alt` (`PlatformBlogArticle.tsx` about l.148): a poll returns the same alt, so nothing visible changes, but make sure an unsaved alt edit is not overwritten while polling. If it is, key the effect on `post?.id` and the saved alt only.

2. **'Try again' mutation.** Put it next to the other post actions:

   ```ts
   /** "Try again" for the branded picture: the server forgets the backoff and answers the post (queued again). */
   export const useRetryComposition = (id: string) => {
     const qc = useQueryClient();
     return useMutation({
       mutationFn: () => post(`/platform/blog/posts/${id}/cover/compose/retry`, undefined, BlogPostSchema),
       onSuccess: (p) => {
         qc.setQueryData(['platform', 'blog', 'post', id], p); // 'being made' at once, polling restarts
         return qc.invalidateQueries({ queryKey: ['platform', 'blog'] });
       },
       onError: () => qc.invalidateQueries({ queryKey: ['platform', 'blog', 'post', id] }), // 409: refresh to the real state
     });
   };
   ```

   (Wrapping `useBlogMutation` also works, but then the `setQueryData` that makes the change show at once is lost until the refetch. Either is acceptable.)

3. **Title and background edits: no change.** Title saves invalidate the `['platform','blog']` prefix (`useBlogMutation`). Cover actions invalidate `postKey` (`useCoverMutation`). In both cases the refetched post says `queued` straight away, because `compositionStatus` compares the job row's title and background with the current ones. Polling then starts through the predicate above.

### 3.2 Component: `apps/web/src/components/blog/NetworkImages.tsx`

Replace the `post.composedPending &&` line with a switch on `post.composition?.state`. Keep the panel, the headings and the picture sections as they are. The composed picture itself still comes from `coverImages` (`source: 'composed'` → 'Branded picture'), as now.

```tsx
export function NetworkImages({ post, onRetry, retrying, retryError }: {
  post: BlogPost;
  onRetry?: () => void;
  retrying?: boolean;
  retryError?: string | null;
}) {
  ...
  const comp = post.composition;
  ...
  {(comp?.state === 'queued' || comp?.state === 'running') && (
    <p className="text-muted" data-testid="network-images-pending">
      The branded picture is being made. Until then the picture below is used.
    </p>
  )}
  {comp?.state === 'failed' && (
    <div role="status" data-testid="network-images-failed" className="...">
      <p className="text-fg">The branded picture could not be made. Until then the picture below is used.</p>
      {comp.error && <p className="text-muted truncate" title={comp.error}>Reason: {comp.error}</p>}
      {comp.retryAt && <p className="text-muted">It is tried again by itself at {formatTime(comp.retryAt)}.</p>}
      {onRetry && <Button onClick={onRetry} disabled={retrying}>Try again</Button>}
      {retryError && <ErrorBox ...>{retryError}</ErrorBox>}
    </div>
  )}
  // 'composed', 'none', or no field: no progress line (the Branded picture shows through coverImages when composed)
```

Rules:

- Remove every use of `composedPending` in the web, because it is the browser-visible "needs composition" flag that causes the spin. Leave the field in the shared schema; the server owns it.
- Show the server's `error` line as it is (one line, cut by CSS with the full text in `title`) under the fixed plain heading. Do not invent reason codes: the server sends none.
- For the retry time, use the date or time helper the blog pages already use. If there is none, use `new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })`.
- Use the project's existing `Button` and `ErrorBox` components (`../ui.tsx`, look at what `CoverCandidates.tsx` imports), and use `errorMessage(err)` for the retry error.
- `onRetry` is optional, so the component still renders anywhere without it (tests, read-only views).

### 3.3 Pages

In both `Editor` (`PlatformBlogPost.tsx`) and `ArticleEditor` (`PlatformBlogArticle.tsx`):

```tsx
const retry = useRetryComposition(post.id);           // ArticleEditor: post?.id ?? '' and only when post exists
<NetworkImages post={post} onRetry={() => retry.mutate()} retrying={retry.isPending}
               retryError={retry.isError ? errorMessage(retry.error) : null} />
```

On a 409 (`nothing_to_compose`), the `onError` refetch brings the real state (usually `composed` or `none`) and the failed block goes away. Hiding the error box when the refetched state is no longer `failed` is enough.

The video `ThumbnailPicker` and `VideoReview` stay unchanged. The video post DTO has no `composition`.

### 3.4 Copy (plain and short)

| Where | Text |
|---|---|
| queued / running (existing) | The branded picture is being made. Until then the picture below is used. |
| failed heading | The branded picture could not be made. Until then the picture below is used. |
| failed reason | Reason: `<server error line>` |
| failed retry time | It is tried again by itself at `<time>`. |
| button | Try again |

### 3.5 Docs

In `apps/web/src/help/articles/blog-and-digest.md`, section `{#platform-blog}`, add two sentences:

> After you choose a generated background, the branded picture (the title and the Guildwise mark over the background) is made; while that happens the post page says it is being made. If it cannot be made, the page says why and offers 'Try again'; otherwise it is tried again by itself after an hour.

## 4. Options compared

| Option | Verdict |
|---|---|
| **A. Read `post.composition` from the post query; poll the post query while queued or running; retry by setting the returned post** | **Chosen.** This is where GWP-221 put the state. The images and the state come in one response, so they cannot disagree, and there is no new query key. |
| B. Copy the state into `CoverState` | Not possible without a server change, and none is allowed here. |
| C. A separate `GET .../composition` query | Not allowed (new endpoint), and not needed. |
| D. Work out the state in the browser (`composedPending`, cover fields) | Forbidden. It is today's bug. |

## 5. Assumptions about GWP-221: check against the landed code

| # | Assumption | Result | Evidence |
|---|---|---|---|
| 1 | The server computes a composition state per post (none, queued, running, failed, composed) for the current title and background | **Holds** (the field is called `state`, not `status`) | `schema.ts:145-155`, `blog.ts:277` |
| 2 | The state is `CoverState.composition`, polled by `useCoverState` | **Wrong**: it is `BlogPost.composition` | `api/blog.ts:106`, `blog.ts:361`. The design now polls `usePlatformPost` and drops `useCompositionSettled` (3.1). |
| 3 | `failed` covers backoff reached and the final failed job, with a stable reason code and an optional message | **Partly wrong**: `failed` covers both cases, but there is no code, only a one-line free-text `error` (plus `retryAt`) | `schema.ts:148-153`, `composition-jobs.ts:73`. The page shows a fixed heading, the server line and the retry time (3.2). |
| 4 | A 'Try again' POST under the blog cover routes clears the backoff, re-queues and returns `CoverState` with `queued` | **Partly wrong**: the route exists and re-queues, but it returns `BlogPost` (`queued`); 409 `nothing_to_compose` | `blog-platform.ts:130-140`, `composition-jobs.ts:365`. The mutation sets the post query data (3.1.2). |
| 5 | After a title or background change the server answers queued at once | **Holds** | `compositionStatus` compares the job row's title and background with the current ones, and `currentComposed` drops a stale composed image; `composedClearedByRevision` (`blog.ts:302`) |
| 6 | Composed image URLs stay on the post DTO; composition is null for video targets | **Holds** | `coverImages` (`blog.ts:357`); the video post DTO has no `composition` |

## 6. Acceptance criteria → design

| AC | Design |
|---|---|
| Queued or running → 'being made' | 3.2: `queued`/`running` show the existing line. 3.1.1: the post query polls every 3 s in these states. |
| Failed → message + 'Try again'; the click re-queues and 'being made' shows again | 3.2 failed block. 3.1.2 `useRetryComposition` puts the returned post (`queued`) in the cache, so the line shows at once and polling restarts. |
| Composed → picture under 'Branded picture' without a reload | The poll (3.1.1) gets `composed` together with `coverImages` that hold the composed entry ('Branded picture'). |
| Title or background change → 'being made'; never the old picture as current | The mutations already refetch the post (3.1.3). The server answers `queued`, and `coverImages` no longer hold the old composed image (`currentComposed`). |
| Stock-only → no 'being made' | The server answers `none`, and the switch shows nothing. |

## 7. Tests (`apps/web/src/test/`)

In `network-images.test.tsx` (follow its `post({...})` factory):

1. `composition: { state: 'queued', error: null, retryAt: null }` → `network-images-pending` shows 'being made'; no 'Try again'.
2. `running` → same as queued.
3. `failed` with `error: 'browser launch failed'` and a `retryAt` → shows "could not be made", the reason line and the retry time. Clicking 'Try again' calls `onRetry` once. With `retrying` the button is disabled.
4. `failed` with `error: null` → heading and button, no reason line.
5. `composed` with a composed `coverImages` entry → 'Branded picture' with its image; no pending or failed block.
6. `none`, and `composition` absent, with `composedPending: true` left on the post → no pending block, no failed block, no 'Try again'. This proves the old flag is no longer read.
7. Rerender from `composed` (composed image) to `queued` (stock `coverImages`) → the 'being made' line shows and 'Branded picture' is gone.
8. Replace the old `composedPending` test with the new state tests.

Query level (a new small test, or in `blog.test.tsx`):

9. `compositionPending` is true for `queued`/`running` and false for `failed`/`composed`/`none`/undefined.
10. `useRetryComposition`, with mocked `fetch`/`post`, POSTs to `/platform/blog/posts/<id>/cover/compose/retry` and writes the returned post into `['platform','blog','post',id]`.

Optional: on the post page, a failed post plus a click on 'Try again' shows 'being made' (with MSW or a mocked client, as the other page tests do).

Run: the web unit tests for these files, then typecheck and lint.

Manual (DevBox, after release): stop the render worker past three failed tries, or force a render error. Check the failed block and 'Try again'. Start the worker, click 'Try again', and watch 'being made' turn into the branded picture without a reload.

## 8. Risks

- **Technical reason text.** The server's `error` is a worker message, not owner wording. It is shown as "Reason: …", cut to one line under a plain heading. Mapping known messages to plain words would need server codes; that is a possible follow-up on the server.
- **Polling resets form state.** Polling refetches the post every 3 s while it is queued or running, on a page that also holds edit forms. See the check in 3.1.1.
- **No render worker online.** The state stays `queued` and the page says 'being made' honestly; a "no worker online" hint is outside this card.
- **Polling load.** One GET every 3 s only while queued or running, on one open page.

## 9. Size

Small: `blog.ts` (polling and the retry hook), `NetworkImages.tsx`, two pages (prop threading), the help paragraph and tests. About 120-180 changed lines. Not large.
