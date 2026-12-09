# GWP-195: Release social posts store an optional art-direction brief

## Question

Release drafts are social posts (`submitSocialPost`, `SocialPostContent` with `coverKey: 'release'`). Blog posts
(`submitPost` `opts.artDirection`) and video posts (`thumbnailBrief`) can already carry a checked art-direction brief, but
social posts cannot. A brief sent today is silently lost. The owner decided (ledger 7b1e6d02, c133df11) that core stores
an optional `artDirection` on release social posts. The Cloud release drafter (GWP-198) waits on this change.

How do we add it so that it is optional, checked with the shared rule, replay-safe, and leaves the release cover alone?

## Findings

- `apps/server/src/commands/social-posts.ts` `submitSocialPost(ctx, { kind, ref, content }, origin, status)` parses
  `content` with `SocialPostContentSchema` and appends `SocialPostSubmitted { postId, kind, ref, content, origin, status }`.
  It is idempotent per `(kind, ref)` under a pg advisory lock: an existing post comes back with `created: false`.
- `packages/shared/src/events/blog.ts` defines `SocialPostSubmitted` with a plain `z.object`. `PgEventStore.append` runs
  `DomainEventSchema.parse` and **stores the parsed payload**, so an undeclared key is stripped before it reaches the
  database. This is where a brief would really get lost. The key has to be declared on the event.
- `packages/shared/src/blog/social-post.ts` `SocialPostContentSchema` (also a plain `z.object`) strips unknown keys from
  `content`. `AnySocialPostContentSchema` (a union with the video content) is used by `SocialPostSubmitted`,
  `SocialPostRevised` and `SocialPostImported`.
- The projection `apps/server/src/projections/social-posts.ts` writes `social_posts` (migration `2720_social_posts.sql`).
  `SocialPostRevised` replaces the whole `content` column, so a brief kept inside `content` would be lost on the first
  edit unless every revise path carried it along.
- Read: `dto()` in `social-posts.ts` builds `SocialPost` (`packages/shared/src/api/blog.ts` `SocialPostSchema`). The web
  app parses responses with `SocialPostSchema` (`apps/web/src/api/queries/blog.ts`). Fastify has no response schema on
  these routes.
- Blog precedent (`commands/blog.ts` `submitPost`): `checked = opts.artDirection === undefined ? null :
  checkArtDirection(opts.artDirection)`. A failing brief is dropped. The reasons go to `ctx.log.warn` (reasons only, never
  the brief text), and the result carries `artDirectionDropped?: string[]`, which `routes/blog-api.ts` returns to the
  caller. The check runs only after the idempotent "existing" check, so a retry does not log anything.
- Video precedent (`commands/video-posts.ts` `submitVideoPost`): the brief sits **beside** the script in the event
  payload as an optional key (`...(thumbnail ? { thumbnail } : {})`, event key `thumbnail: VideoThumbnailSchema.optional()`).
  It is projected to its own nullable jsonb column (`3041_video_thumbnail_brief.sql`:
  `ALTER TABLE video_posts ADD COLUMN IF NOT EXISTS thumbnail_brief jsonb`). The read spreads it in only when it is present.
- Other `SocialPostSubmitted` emitters: the video cross-post (`video-posts.ts` around l.2169) does not send a brief and
  stays valid. `platform-audit.ts` reads only `title`/`postId`. The bundle export (`blog/bundle/export.ts`) lists the
  `social_posts` columns explicitly, so a new column is not exported ("a bundle never carries a brief", same as the blog).
- Cover: the release cover is fixed by `content.coverKey: z.literal('release')` and read by the share sweep and the
  public pages. `submitSocialPost` enqueues no image job.
- Cloud (`guildwise-cloud/server/src/blog-writer/release.ts` l.137) calls
  `submitSocialPost(ctx, { kind: 'release', ref, content: built.content }, { system: 'blog-writer' }, 'in_review')` and
  destructures `{ post, created }`. An extra optional input key and an extra optional result key do not affect it.

## Options

| | A: brief inside `content` | B: brief beside `content` (recommended) |
|---|---|---|
| Schema change | add `artDirection` to `SocialPostContentSchema` | add `artDirection` to the submit input and the event payload |
| Cover rule / content | content changes shape. `EditSocialPostRequestSchema`, the PATCH merge and the bundle all see it | `content` is untouched: cover, captions and export stay as they are |
| Survives a revise | only if every revise path keeps it | yes: `SocialPostRevised` never touches the brief column |
| Replay | optional key in content: fine | optional key on the event: fine |
| Precedent | none | video `thumbnail` (event key plus its own column) |

Making `SocialPostContentSchema` `.strict()` is rejected. It would make old events that carry any stray key fail to
parse, break the shallow merge in `reviseSocialPost`, and turn a dropped key into a hard failure, which goes against
"never fails the post".

## Recommendation and design (option B)

### API (core function, no route change)

```ts
// apps/server/src/commands/social-posts.ts
export async function submitSocialPost(
  ctx: Ctx,
  input: {
    kind: SocialPostKind;
    ref: string;
    content: SocialPostContent;
    /** Optional art-direction brief, same field and shape as submitPost opts.artDirection; checked leniently. */
    artDirection?: unknown;
  },
  origin: Origin,
  status: 'draft' | 'in_review',
): Promise<{ post: SocialPost; created: boolean; artDirectionDropped?: string[] }>
```

- The field name is `artDirection` and the value is a raw object checked with `checkArtDirection`, exactly like
  `submitPost`'s `opts.artDirection`. Cloud sends `{ kind, ref, content, artDirection: brief }`. It sits in `input` (next
  to `{kind, ref, content}`, as the card asks), not in a fifth parameter.
- The "warning" is `artDirectionDropped: string[]` (the `issues` from `checkArtDirection`), the same mechanism and name as
  the blog. It does not touch content warnings.

Body, inside the lock, after the `existing` early return (so an idempotent retry never checks, logs or warns, as in the blog):

```ts
const checked = input.artDirection === undefined ? null : checkArtDirection(input.artDirection);
const brief = checked?.brief ?? null;
// payload: { postId, kind, ref, content, origin, status, ...(brief ? { artDirection: brief } : {}) }
const dropped = checked && checked.issues.length ? checked.issues : null;
if (dropped) ctx.log.warn({ postId, issues: dropped }, 'art direction dropped'); // reasons only, never the brief
return { post, created: true, ...(dropped ? { artDirectionDropped: dropped } : {}) };
```

`checkArtDirection` is imported from `@aom/shared`. No second filter is written.

### Event (replay-safe)

`packages/shared/src/events/blog.ts`, `SocialPostSubmitted`:

```ts
/** The checked art-direction brief (release drafts). Absent on every older post and on video cross-posts. */
artDirection: ArtDirectionSchema.optional(),
```

Import `ArtDirectionSchema` from `../blog/art-direction.ts` (that file imports nothing from events, so there is no
cycle). Old events without the key parse unchanged. A stored brief has already passed the schema, and its transform
(whitespace collapse) is idempotent, so parsing it again gives the same value. `SocialPostRevised` and
`SocialPostImported` are not changed.

### Storage

New migration `apps/server/migrations/3044_social_post_art_direction.sql` (pick the next free number when building):

```sql
-- The art-direction brief of a release post (projection of SocialPostSubmitted.artDirection). NULL: no brief.
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS art_direction jsonb;
```

Projection `SocialPostSubmitted`: add `art_direction` to the INSERT with
`p.artDirection ? JSON.stringify(p.artDirection) : null`. The other handlers stay as they are, so a revision or a
review/approve/reject keeps the brief. Existing rows get NULL, which is correct because their events carry no brief. No
backfill is needed, and a projection rebuild gives the same result.

### Read

- `packages/shared/src/api/blog.ts` `SocialPostSchema`: add `artDirection: ArtDirectionSchema.optional()` (import from
  `../blog/art-direction.ts` or the shared barrel, whichever the file already uses).
- `dto()`: `...(r.art_direction ? { artDirection: r.art_direction as ArtDirection } : {})`. A post without a brief gives
  exactly today's object (no new key), and so do `getSocialPost`, `listReleases` and the platform routes. This follows the
  video read.

### Not changed (on purpose)

- `SocialPostContentSchema` / `AnySocialPostContentSchema`: unchanged, so `coverKey: 'release'` and therefore the cover
  stay as they are (GWP-134). No image job is enqueued.
- `POST /api/platform/social/posts` ("write by hand"): no brief in the body. Only the drafter sends one, and there is no
  UI for it. This can be added later if the owner wants it.
- `reviseSocialPost`: does not edit the brief (the card does not ask for it). The brief stays as submitted.
- Bundle export/import: no brief (same rule as blog posts). `SocialPostImported` has no brief.
- Video cross-post emitter: no change.

### Docs

`docs/BLOG-API.md` "Release announcements", paragraph "For a hosting business's drafter": document
`submitSocialPost(ctx, { kind, ref, content, artDirection? }, origin, status)`. The brief follows the same rule as
"Picture brief". A bad brief never fails the post and is reported in `artDirectionDropped`. It is stored and returned on
the post as `artDirection`, and it does not change the release cover.

## Files

| File | Change |
|---|---|
| `packages/shared/src/events/blog.ts` | `SocialPostSubmitted.artDirection: ArtDirectionSchema.optional()` |
| `packages/shared/src/api/blog.ts` | `SocialPostSchema.artDirection: ArtDirectionSchema.optional()` |
| `apps/server/migrations/3044_social_post_art_direction.sql` | new nullable `art_direction jsonb` column |
| `apps/server/src/projections/social-posts.ts` | write `art_direction` on `SocialPostSubmitted` |
| `apps/server/src/commands/social-posts.ts` | `input.artDirection`, check, payload key, log, `artDirectionDropped`, `dto()` |
| `docs/BLOG-API.md` | drafter paragraph |
| `apps/server/test/social-release.test.ts` (or a new `social-art-direction.test.ts`) | server tests below |
| `packages/shared/test/…` (event/schema test) | shared test below |

About 60 to 100 changed lines plus tests. Not large.

## Tests (builder)

Server (DB-backed vitest, same harness as `social-release.test.ts` / `blog-art-direction.test.ts`). Use releases that no
other test in the file submits, because there is one post per release.

1. Valid brief: `submitSocialPost(ctx, { kind: 'release', ref, content, artDirection: brief }, { system: 'blog-writer' },
   'in_review')` gives `created: true`, no `artDirectionDropped`, and `post.artDirection` equal to the brief.
   `getSocialPost` returns the same brief. The stream's `SocialPostSubmitted` payload carries `artDirection` equal to the
   brief.
2. Rejected brief, e.g. `{ ...brief, subject: 'A woman at a desk' }` (clearly a person, so GWP-196 will not flip it) and a
   schema failure (`{ subject: 'x' }`, too short): the post is created, `artDirectionDropped` names the reason (matches
   `/art direction asks for person/` and `/art direction is not valid/`), there is no `artDirection` on the read, and no
   key on the event.
3. No brief (and `artDirection: undefined`): the result has exactly the keys `{ post, created }`, there is no
   `artDirection` key on the post, and the event payload has no `artDirection` key.
4. Replay: with one post submitted without a brief and one with a brief, snapshot `social_posts` (include `art_direction`),
   run `rebuildProjections`, and the snapshot is equal. Also add `art_direction` to the existing "rebuilds social_posts
   from the events" snapshot.
5. Brief survives an edit: `reviseSocialPost` (title change), then read, and the brief is unchanged.
6. Cover: a post with a brief keeps `content.coverKey === 'release'`. Optionally, there are no `image_jobs` rows for it.
7. Idempotent retry: a second submit of the same release with a different or invalid brief returns `created: false`,
   the original brief, and no `artDirectionDropped`.
8. Strips extra keys inside the brief (`palette`) and cleans spacing, as in the blog test.

Shared (`packages/shared/test`): `DomainEventSchema` (or the `SocialPostSubmitted` schema) parse keeps `artDirection` on
a payload that has one and accepts a payload without one. `SocialPostSchema` keeps `artDirection`.

Run the core unit suite. There is no E2E change.

## Acceptance criteria to design

| Criterion | Where |
|---|---|
| Valid brief stored and read back | command check plus payload key, projection column, `dto()` / `SocialPostSchema` (test 1) |
| Event carries the brief; replay rebuilds it | event schema key, projection INSERT (tests 1, 4) |
| Rejected brief: post created, no brief, warning with reason | `checkArtDirection` issues to `artDirectionDropped` (test 2) |
| No brief: same as today | optional input, conditional payload/result/read keys (test 3) |
| Old posts/events load without a brief | optional event key, nullable column, no backfill (test 4 with a pre-existing no-brief post) |
| Release post with brief keeps the stock 'release' cover | `content` untouched (test 6) |
| Field name and shape match the blog brief | `artDirection`, raw object to `checkArtDirection`, `artDirectionDropped` (API section) |

## Risks

- **Event schema strictness.** If `ArtDirectionSchema`'s plain-text rule is ever tightened, appending is checked again,
  but only for new events. GWP-196 changes only the filter (`artDirectionIssues`), not the schema, so stored events are
  unaffected.
- **Migration number clash** with a parallel card: use the next free prefix at build time (duplicate prefixes already
  exist and run in name order).
- **GWP-198 (Cloud)** needs the merge commit of this card to bump its `core` submodule. It is in the same group, and the
  builder moves on to it after this card merges.
