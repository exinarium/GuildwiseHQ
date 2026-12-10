# GWP-224 Blog post editor: keep unsaved edits when the post refetches

## Question

The writer's post editor (`apps/web/src/pages/platform/PlatformBlogPost.tsx`, function `Editor`) copies the
server post into every form field whenever `post.updatedAt` changes. Branded-cover composition (GWP-221/222)
moves `updated_at` while the writer is typing, and so do window-focus and socket-reconnect refetches, so typed
text is lost. How do we keep unsaved edits, tell the writer, keep the cover live, and leave the clean-form,
save and action paths as they are?

## Note on the source used

The design checkout of the working branch could not be read from this shift's sandbox. The design is based on
the 1.10.0 copy of the same file (identical form/reset structure: eleven `useState` fields plus a
`useEffect(..., [post.updatedAt])` that resets them all), the planner's notes on the current file (form state at
about lines 82-94, reset effect at about 95-109, an existing `dirty` flag at about 117-128 that compares the form
with `post`, `Callout` already imported, `useCoverState('blog', post.id)` for the cover) and the GWP-222 design.
Line numbers below are approximate; the builder matches them to the file as it is after GWP-222 lands.

## Findings

1. **The reset effect is the only cause.** `useEffect(() => { setTitle(post.title); ... setSocial(post.social) },
   [post.updatedAt])` runs on every new server revision, whoever made it. Nothing checks whether the form has
   unsaved edits.
2. **Where new revisions come from.**
   - `usePlatformPost` (`api/queries/blog.ts`): the query client has `refetchOnWindowFocus: true` (`main.tsx`),
     and socket reconnects invalidate queries. After GWP-222 it also polls while composition is queued/running.
   - `recordComposedCover` (server) appends an event, so `updatedAt` moves even though no text changed.
   - Every blog mutation (`useBlogMutation`: edit, publish, reject, unpublish, share) has a hook-level
     `onSuccess: () => qc.invalidateQueries({ queryKey: ['platform','blog'] })`. TanStack Query awaits a
     promise returned by the hook-level `onSuccess` before it runs the per-call `mutate(..., { onSuccess })`
     callbacks. So **the refetched post usually reaches the Editor before the per-call `onSuccess` of a save
     runs**. The design must recognise the echo of the writer's own save without relying on that order.
   - The cover mutations in `api/queries/cover.ts` (choose, regenerate, stock, brief) update the post/cover
     queries from inside the cover components, not from the Editor.
3. **Server save path.** `PATCH /api/platform/blog/posts/:id` → `revisePost` (`apps/server/src/commands/blog.ts`)
   does a shallow merge `{ ...stored, ...patch }` with no version check (last write wins). If the content is
   unchanged it returns without a new event, so `updatedAt` does not move. Because the merge is shallow, a
   `coverImage` in the patch replaces the stored `coverImage` object as a whole (see trap T1).
4. **UI kit.** `Callout` (`components/ui/Callout.tsx`, re-exported from `components/ui.tsx`) takes `tone`,
   `title`, `children` and an `actions` slot, which fits an inline notice with buttons. No modal is needed.
5. **Cover rendering already reads the server copy.** Cover preview and state (`CoverCandidates`,
   `NetworkImages`, `CoverBriefPanel`, `useCoverState`) take `post` (the latest query data) and their own
   queries, not the form state. They are not affected by the reset effect and must stay that way.

## Options

| | A. Freeze the whole form while dirty | B. Per-field three-way merge (recommended) | C. Server version check on save |
|---|---|---|---|
| Keeps typed text | yes | yes | n/a (save-time only) |
| Untouched fields follow the server | no: stale values stay in the form and a later save writes them back over newer server text | yes | n/a |
| Save clobbers server changes the writer never touched | yes, silently | no | refused with 409 |
| Save clobbers a field both sides changed | yes | yes, after the notice told the writer | refused |
| Size | smallest | small: one pure helper + effect change | server + shared + web, new error flow |

**Option B.** Keep the server copy the form was last synced with (`prev`). When a new server copy (`next`)
arrives, per field: if the form value still equals `prev` (the writer did not touch it) take `next`; otherwise
keep the form value. If any field was kept, show the notice. Then `prev = next`.

A consequence that keeps the existing code simple: after every merge, `prev` is the current `post`. So the
existing `dirty` flag (form compared with `post`) stays correct and needs no new state.

## Recommendation

Option B on the client. For requirement 5 choose **(a): keep the existing save path; last write wins remains**.
Reasons:
- With B, a save only overwrites the fields the writer edited. Untouched fields already hold the newest server
  values, so the only overwrite is a field that both the writer and someone else changed. The notice has already
  told the writer about that, and the writer chose to keep editing.
- The real source of refetches (composition) never changes text fields, so a true text conflict needs two
  people editing the same post at once. That is rare for the platform blog, which super admins edit.
- (b) would need an additive `expectedUpdatedAt` on `EditBlogPostRequest`, a 409 path in `revisePost`, and a new
  error/confirm flow in the web app. That is more than size S, for a case B already makes rare.
- The builder records in the card result: "Requirement 5: (a) existing save path kept. Last write wins remains
  for a field that both the writer and the server changed. Untouched fields follow the server, so they are never
  written back stale."

## Design

### Files

| File | Change |
|---|---|
| `apps/web/src/pages/platform/blogPostForm.ts` (new) | Pure helpers: `PostForm` type, `formFromPost`, `sameField`, `isFormDirty`, `mergeForm`. Move `sourcesToText`/`textToSources` here only if that keeps imports simple (they can stay in the page). |
| `apps/web/src/pages/platform/PlatformBlogPost.tsx` | `Editor`: refs for the last synced copy and an in-flight save; reset effect becomes a merge; notice Callout with 'Load the latest' and 'Keep editing'; `save` records what it sent; the `dirty` flag uses `isFormDirty`. |
| `apps/web/src/test/blog-post-refetch.test.tsx` (new) | Editor tests (see the test plan). |
| `apps/web/src/test/blog-post-form.test.ts` (new, optional) | Unit tests of `mergeForm`/`isFormDirty`. |

There are no server, shared or API changes. Do not touch `useBlogMutation`, the cover hooks or the GWP-222
composition code.

### Data model (client only)

```ts
// blogPostForm.ts
export type PostForm = {
  title: string; summary: string; body: string; tags: string[];
  cover: string;            // coverImage.defaultKey (stock key select) — protected like text
  alt: string; sources: string;
  metaTitle: string; metaDesc: string; noindex: boolean;
  social: SocialCaptions;
};
export const formFromPost = (p: BlogPost): PostForm => ({
  title: p.title, summary: p.summary, body: p.bodyMarkdown, tags: p.tags,
  cover: p.coverImage.defaultKey, alt: p.coverImage.alt, sources: sourcesToText(p),
  metaTitle: p.seo.metaTitle ?? '', metaDesc: p.seo.metaDescription ?? '', noindex: !!p.seo.noindex,
  social: p.social,
});
const norm = (k: keyof PostForm, v: PostForm[keyof PostForm]) =>
  k === 'tags' ? [...(v as string[])].sort()
  : k === 'social' ? cleanSocial(v as SocialCaptions)      // empty captions/hashtags = absent
  : v;
export const sameField = <K extends keyof PostForm>(k: K, a: PostForm[K], b: PostForm[K]) =>
  JSON.stringify(norm(k, a)) === JSON.stringify(norm(k, b));
export const isFormDirty = (form: PostForm, base: PostForm) =>
  (Object.keys(base) as (keyof PostForm)[]).some((k) => !sameField(k, form[k], base[k]));
/** Fields the writer left as they were in `base` take `next`; edited fields keep the form value. */
export function mergeForm(form: PostForm, base: PostForm, next: PostForm): { form: PostForm; kept: (keyof PostForm)[] } {
  const out = { ...next }; const kept: (keyof PostForm)[] = [];
  for (const k of Object.keys(next) as (keyof PostForm)[])
    if (!sameField(k, form[k], base[k])) { (out as Record<string, unknown>)[k] = form[k]; kept.push(k); }
  return { form: out, kept };
}
```

`cleanSocial` is exported from the page today. Either import it from there or move it into `blogPostForm.ts`
and re-export it from the page so existing imports keep working. If `@aom/shared` `SocialCaptions` has gained
fields in 1.12, `norm` uses whatever `cleanSocial` covers. If the existing `dirty` flag already normalises in
a particular way, align `norm` with it rather than adding a second definition.

### Editor changes (sketch)

Keep the eleven `useState` fields and the JSX inputs as they are (smallest diff). Add:

```ts
const formNow: PostForm = { title, summary, body, tags, cover, alt, sources, metaTitle, metaDesc, noindex, social };
const formRef = useRef(formNow); formRef.current = formNow;
const applyForm = (f: PostForm) => { setTitle(f.title); setSummary(f.summary); /* ...all eleven */ };

// the server copy the form was last synced with
const syncedRef = useRef({ version: post.updatedAt, form: formFromPost(post) });
// set while a save is in flight: what was sent, and the version the server answered with
const savingRef = useRef<{ sent: PostForm; savedVersion?: string } | null>(null);
const [changedElsewhere, setChangedElsewhere] = useState(false);

// biome-ignore lint/correctness/useExhaustiveDependencies: merge when the stored revision changes
useEffect(() => {
  const prev = syncedRef.current;
  if (prev.version === post.updatedAt) return;
  const next = formFromPost(post);
  const cur = formRef.current;
  syncedRef.current = { version: post.updatedAt, form: next };
  const saving = savingRef.current;
  if (saving) {
    // echo of the writer's own save: saved fields take the stored (normalised) value, text typed since stays
    applyForm(mergeForm(cur, saving.sent, next).form);
    setChangedElsewhere(false);
    if (saving.savedVersion === post.updatedAt) savingRef.current = null;
    return;
  }
  if (!isFormDirty(cur, prev.form)) { applyForm(next); setChangedElsewhere(false); return; } // today's behaviour
  applyForm(mergeForm(cur, prev.form, next).form);   // keep edits, untouched fields follow the server
  setChangedElsewhere(true);
}, [post.updatedAt]);

const save = () => {
  const sent = formRef.current;
  savingRef.current = { sent };
  edit.mutate(payloadFrom(sent), {
    onSuccess: (saved) => {
      toast.success('Saved');
      setChangedElsewhere(false);
      if (syncedRef.current.version === saved.updatedAt) savingRef.current = null; // refetch already merged
      else if (savingRef.current) savingRef.current.savedVersion = saved.updatedAt; // effect clears it
    },
    onError: () => { savingRef.current = null; },
  });
};

const loadLatest = () => { applyForm(formFromPost(post)); syncedRef.current = { version: post.updatedAt, form: formFromPost(post) }; setChangedElsewhere(false); };
```

How the echo is recognised does not depend on whether the refetch or `onSuccess` comes first:
- Refetch first (the usual TanStack order): the effect sees `savingRef` set and merges against `sent`. Then
  `onSuccess` sees `syncedRef.version === saved.updatedAt` and clears the ref.
- `onSuccess` first: it records `savedVersion`, and the effect clears the ref when that version arrives.
- `revisePost` with unchanged content returns the same `updatedAt`. `onSuccess` sees the versions are equal
  and clears the ref. No effect runs and the form stays as typed, as today.

Leftover case: a cover revision that arrives during the short time a save is in flight is merged against
`sent`. That loses no text. The notice is just not shown for that one revision, which is acceptable.

The `mutationFn` returns `BlogPostSchema`, so `saved` is a `BlogPost`. If the current `useEditPost` types its
data differently, read `updatedAt` from whatever it returns. The fallback is to clear `savingRef` in
`onSettled` (a missed echo then shows a false notice but loses nothing).

`payloadFrom(sent)` is today's `save` body built from the `sent` object instead of the individual states.

**Dirty flag.** Keep the existing `dirty` flag but compute it as `isFormDirty(formNow, formFromPost(post))`
(memoise `formFromPost(post)` on `post.updatedAt`). Because every merge sets the synced copy to the current
`post`, this is the same as comparing with `syncedRef`. Whatever the flag drives today (for example a hint or
the Save button) keeps working.

**Notice.** Render it at the top of the Edit panel (or just under `<ErrorBox error={anyError} />`) when
`changedElsewhere && dirty`. Hide it automatically once the form is clean.

```tsx
<Callout
  tone="info"
  role="status"
  title="This post changed while you were editing"
  data-testid="blog-updated-elsewhere"
  actions={<>
    <Button size="sm" onClick={loadLatest} data-testid="blog-load-latest">Load the latest</Button>
    <Button size="sm" variant="ghost" onClick={() => setChangedElsewhere(false)}>Keep editing</Button>
  </>}
>
  Your unsaved changes are kept. Load the latest to drop them and show the saved version. Saving keeps your
  version of the fields you changed.
</Callout>
```

Use whichever `Button` size/variant props exist in `ui.tsx`. The wording is plain and does not say who made the
change, because it may be the cover composer, another tab or the writer's own cover action.

**Cover (requirement 3).** Do not route any cover prop through the form or the refs. `CoverCandidates`,
`NetworkImages` (GWP-222 `post.composition`), `CoverBriefPanel` and `useCoverState` keep reading `post` and
their own queries. The only cover values in the form are the writer-editable `cover` (stock key select) and
`alt`, and they are merged like text. If the writer did not touch them, they follow the server, so a stock
cover chosen through `useStockCover` still shows.

**Actions.** Publish, unpublish, reject and share keep their code as it is. With a clean form their refetch
resets the form as today (requirement 4). With a dirty form the refetch is a server change like any other: the
edits are kept and the notice shows. They are not dropped silently, which follows the "no silent loss in any
path" constraint. The same applies to cover choose/regenerate made while dirty: the cover updates live, the
text stays, and the notice shows.

### Traps

- **T1. Do not save a stale `coverImage`.** `revisePost` merges shallowly, so the `coverImage` in the PATCH
  replaces the stored one. If the current save builds `coverImage` as `{ ...post.coverImage, defaultKey, alt }`
  (likely after GWP-134/221, to keep generated/composed fields), the spread must stay on the **live `post`
  prop**, never on `syncedRef`/`sent`/a snapshot. Otherwise a save could write back an older composed cover.
  Do not change what the save sends beyond reading the form values from `sent`.
- **T2.** The merge effect must read the form through `formRef`, or through state captured in the same render.
  Read it once per run and apply it once.
- **T3.** Compare fields after normalisation (`sameField`). Raw comparison makes `social` with empty strings,
  or tags in a different order, count as dirty, and the notice then shows on a clean form.
- **T4.** Do not gate `usePlatformPost` refetching (for example `refetchOnWindowFocus: false` while dirty).
  That would hold back cover updates and break requirement 3.
- **T5.** `ArticleEditor` (`PlatformBlogArticle.tsx`, manual posts) and `ReleasesPanel` `PostEditor` use the
  same pattern or a similar one (`ReleasesPanel.tsx` has a `[post.updatedAt]` reset). They are out of scope for
  this card. If `ArticleEditor` resets on `updatedAt` after GWP-222 (it now shows composition and is polled
  too), note it in the handoff as a follow-up. The helpers in `blogPostForm.ts` are generic enough to reuse
  there later.

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| Type in body, cover composes (new `updatedAt`): text stays, cover shows, notice appears | Effect dirty branch: `mergeForm` keeps `body`, `setChangedElsewhere(true)`. Cover components read live `post`. |
| Title, summary, tags, alt, sources, SEO, social kept the same way | `mergeForm` covers every `PostForm` field, normalised by `sameField`. |
| 'Load the latest' replaces every field, form clean, notice gone | `loadLatest` → `applyForm(formFromPost(post))`, flag cleared. `dirty` is then false. |
| Clean form + server change updates fields, no notice | Effect clean branch: `applyForm(next)`, flag false (today's behaviour). |
| Focus/reconnect refetch with newer `updatedAt` keeps edits | Same effect: it does not care why the query refetched. |
| Cover state live while dirty | No cover prop goes through form state (requirement 3, T4). |
| After save/action, the form shows the saved copy, is clean, no stale notice | Save: echo branch merges against `sent` and clears the flag. Clean-form actions: clean branch. |
| Result states the requirement 5 choice | (a), wording given in the Recommendation. |
| Tests cover dirty/clean refetch, notice, Load the latest, live cover while dirty; suite passes | Test plan below. |

## Test plan (builder)

New `apps/web/src/test/blog-post-refetch.test.tsx`, following the `blog.test.tsx` pattern (stubbed `fetch`, a
`post()` fixture with `updatedAt: '2026-10-10T08:00:00.000Z'`, a `QueryClient` with `retry: false`). Render the
page at `/platform/blog/:id`. Keep a mutable `serverPost` that the GET handler returns. To simulate a refetch,
change `serverPost` (new `updatedAt`, plus a new composition state or text) and call
`qc.invalidateQueries({ queryKey: ['platform','blog','post', id] })` inside `act`. You can also use
`qc.setQueryData` directly, which is fast and does not depend on fetch.

1. Dirty refetch: type into `blog-body-input` and the title, then refetch with a new `updatedAt`. The typed values
   stay, `blog-updated-elsewhere` is visible, and an untouched field that the server changed (for example the
   summary) shows the server value.
2. Clean refetch: refetch with a new `updatedAt` and a new title. The input shows the new title, and there is no
   notice.
3. Load the latest: from case 1, click `blog-load-latest`. Every field shows the server copy and the notice is gone.
4. Live cover while dirty: type in the body, then refetch twice with `composition.state` `queued` → `running`, and
   then with `composed` plus composed cover URLs. The `NetworkImages` text/picture follows each state (use
   GWP-222's test ids). The body keeps the typed text.
5. Save: type, then click `blog-save`. The PATCH handler returns the post with a new `updatedAt` and a normalised
   field (for example trimmed sources), and the GET returns the same. Afterwards the inputs show the saved
   values, there is no notice, and the form is clean (if the `dirty` flag shows anything, assert on it).
6. Optional: unit tests of `mergeForm`/`isFormDirty`: untouched field takes next, edited field kept, tags order
   and empty social captions not counted as dirty.

Run the full web unit suite (`pnpm -C apps/web test` or the repo's equivalent). The integration and E2E suites
are left to the testers. No existing E2E spec needs changing.

## Assumptions about unlanded dependencies

- **GWP-222 (and landed GWP-221):** the post carries `composition { state, error, retryAt }`. `usePlatformPost`
  polls while it is queued/running. `NetworkImages` and the other cover components read `post`, which is the
  latest query data, passed from `Editor`. If GWP-222 instead puts any cover value into the Editor's form state,
  that value must be taken out of the merge and read from `post` directly.
- **GWP-222** does not change `useBlogMutation`/`useEditPost`, and the save still invalidates
  `['platform','blog']`. The save mutation resolves with a `BlogPost` that has `updatedAt`. If not, clear
  `savingRef` in `onSettled` (the fallback described above).
- **The current Editor** still has the per-field `useState`s, the `[post.updatedAt]` reset effect and a `dirty`
  flag that compares with `post`, as the planner described. If the form state has become one object or a
  reducer, apply the same merge to that object. The design does not change.
- **Composition writes** (`recordComposedCover`, retry) change only cover/composition data and `updatedAt`, never
  the text fields. If they did change text, it still works: untouched fields follow the server and edited ones
  are kept.

## Out of scope / follow-ups

- The same protection for `ArticleEditor` (manual posts) and the release `PostEditor`, if they reset on
  `updatedAt`.
- A server-side version check on save (requirement 5 option b), if concurrent editing by several admins becomes
  common.
- Publishing while the form has unsaved edits publishes the stored copy, not the edits (unchanged behaviour). A
  hint next to Publish could be a later improvement.
