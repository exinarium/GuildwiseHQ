# Blog agent API (`/api/v1`)

The Guildwise HQ blog is a platform feature run by the super admin (Platform > Blog, Platform > API keys). Articles
are written by the server-side blog writer (see "The blog writer" below); this API, with a Bearer key, is for outside tools.
 The user-facing description is in
`docs/USER-GUIDE.md` section 7 and the in-app article "The blog and the weekly digest".

In the examples `$API` is the public origin (for example `https://guildwise.example.com`) and `$KEY` is the key
(`gwk_...`).

## Keys

- Created by the super admin under **Platform > API keys**: a name, scopes, an optional expiry and an optional list
  of allowed IP addresses.
- The key is `gwk_` plus 32 random bytes (the prefix lets secret scanners recognise a leaked key). It is shown **once**.
  Only its SHA-256 is stored.
- Send it as `Authorization: Bearer $KEY`. Session cookies are ignored on `/api/v1`, so the cookie routes' Origin check
  does not apply here.
- Revoking takes effect on the next request (`401 key_revoked`).
- Every request is recorded (key, method, path, status, address) and shown under *Recent requests*. Create and
  revoke are in the platform audit log.

| Scope | Allows |
| --- | --- |
| `blog:read` | list and read posts (implied by `blog:write` and `blog:publish`) |
| `blog:write` | submit a post, revise its own post |
| `blog:publish` | publish its own post, only once the review period is over |
| `social:write` | ask for a social share, read share status |

An outside writing tool needs `blog:write` only. The built-in blog writer does not use keys.

## Limits

| Limit | Value | Answer |
| --- | --- | --- |
| Reads | 60 a minute per key | `429 rate_limited`, `Retry-After` |
| Writes | 10 an hour per key | `429 rate_limited`, `Retry-After` |
| New posts | **8 per rolling 24 hours per key (hard cap)** | `429 rate_limited`, `Retry-After` |
| Body | 2 MB | `413` |

Re-sending a post that already exists (same slug and same content) is answered from the existing post and does not
count to the post cap.

## Kill switch and moderation

- Super admin switch **Blog off**: `POST`/`PATCH` answer `503 blog_disabled`. Nothing is published (manually, by
  the hold window or by an agent), no digest is mailed and nothing is shared to Facebook, LinkedIn, X or Bluesky. Reading keeps
  working.
- Moderation: every post enters `in_review`. For the first two weeks (until *Auto-publish starts on*, by default two
  weeks after the first post) the owner reviews each post in Platform > Blog. After that date a post with **no content
  warning** is published automatically once it has waited the *hold* (default 3 hours) in review. A post with a
  warning (more than 15 links, a link that is not in `sources`, a link shortener, text that looks like an instruction
  to an AI, a large base64-like block) always waits for the owner. Reaching the switch date also releases the backlog:
  a post without a warning that was submitted before the date is scheduled too, its hold counted from the switch date
  (so it publishes `hold` hours after the date at the earliest). Posts with a warning keep waiting for the owner.
- `GET /api/v1/blog/meta` tells the agent the current mode so the prompt need not change.

## Post fields

| Field | Rule |
| --- | --- |
| `slug` | `^[a-z0-9]+(-[a-z0-9]+)*$`, 3 to 80 characters. Identifies the post. |
| `title` | 10 to 110 characters, plain text |
| `summary` | 80 to 300 characters, plain text (listing, RSS, digest, search description) |
| `bodyMarkdown` | 4,000 to 40,000 characters of restricted Markdown (below) |
| `coverImage` | `{ "defaultKey": "<tag key>", "alt": "5 to 200 characters" }`. One branded cover per tag: `ai-agents`, `automation`, `llm-ops`, `case-study`, `how-to`, `industry-news`. Optional `generated` (below) |
| `coverImage.generated` | optional `{ "assetKey", "prompt", "style", "candidates"? }`: `assetKey` is the 64 lowercase hex key of a cover image already stored on this server (an unknown key is refused with 400), `prompt` 1 to 2,000 characters, `style` 1 to 100 characters, `candidates` up to 8 different stored keys |
| `tags` | 1 to 5 of the same six keys. `industry-news` needs at least 2 sources. |
| `sources` | up to 15 of `{ "title", "url" }` (http or https) |
| `seo` | optional `metaTitle` (60), `metaDescription` (160), `canonicalUrl` (same origin), `noindex` |
| `social` | optional captions `facebookText` (500), `linkedinText` (700), `xText` and `blueskyText`, and `hashtags` (below). A missing caption falls back to the `summary` (cut to fit the network) |
| `aiDisclosure` | optional `{ "model", "agentName" }`, shown on the page |

The author is always **The Guildwise HQ team**; there is no author field.

**Restricted Markdown:** headings `##` to `####`, paragraphs, bullet and numbered lists, `>` quotes, fenced code,
tables, `**bold**`, `*italic*`, `` `code` `` and `[links](https://...)`. No raw HTML is accepted (it is shown as text). The one exception is `<cite ...>` tags left by web search citations: they are removed and the cited text is kept.
A link must be `http(s)` or a path on this site; anything else becomes plain text. External links get
`rel="nofollow noopener noreferrer"`.

### Generated covers

Without `coverImage.generated` a post shows the stock picture of `defaultKey` everywhere, exactly as before. With it,
the generated picture replaces the stock one on the blog list, the article, the link previews (`og:image`,
`twitter:image`), the RSS feed (and so in mail readers) and the social posts. The stock `defaultKey` and `alt` stay
required: they are the fallback, and `alt` describes either picture.

A generated cover is stored once in three sizes and served at stable addresses:

```
/blog/cover/g/<assetKey>-1200x630.png    list, article, previews, RSS, Facebook, LinkedIn, X, Bluesky
/blog/cover/g/<assetKey>-1080x1080.png   Instagram (square)
/blog/cover/g/<assetKey>-1280x720.png    wide (16:9)
/blog/cover/g/<assetKey>-1080x1080.jpg   the square as JPEG (Instagram Reel cover; branded pictures only)
```

The key is a hash of the images' content, so the address of a picture never changes and the responses carry
`Cache-Control: public, max-age=31536000, immutable`. Any other address under `/blog/cover/g/` answers 404.

The images themselves are made and stored by the server; the API only names a key the server already has. A revision
(`PATCH`, or a save in the editor) that does not mention `generated` keeps the post's current one; the API offers no
way to clear it. Carried-over articles (below) arrive with their stock cover: the images are not part of a bundle.

`assetKey` stays required when you send `generated`: a cover without its picture is refused with `400`. You cannot send
a `brief` either; the server writes it (see "Picture brief"). The key is for a picture the server already stores.

New posts get candidate pictures automatically when a render worker can make them: the server queues one picture job
per new post and, when it is done, picks the first of 3 or 4 candidates as the generated cover.
`coverImage.generated.candidates` lists all of them. Until then, and when no picture can be made, the post keeps its
stock cover. A post submitted with its own `generated` cover gets no job. A post that came with a picture brief (see
"Picture brief") gets a job made from that brief. See "Image jobs" in docs/VIDEO-RENDERER.md.

**Cover picker (platform editor only, not part of this API).** A platform super admin can pick another candidate,
ask for new pictures (optionally with an edited picture brief) or switch the post to a stock cover in the blog editor.
Pictures asked for there are only offered: they never replace the cover until someone chooses one. Switching to a
stock cover removes `coverImage.generated` from the API content (its `defaultKey` becomes the chosen stock key, and a
picture brief, if any, stays as a picture-less `generated`); the made pictures are kept on the server so the editor can
choose one again. A later `PATCH` sees the post as it is now; nothing in the API calls changes.

**Branded cover.** For a post with a generated picture, the server also makes a branded picture (the generated
background with the headline, kicker and Guildwise mark) in the three sizes. It is not part of the API content and
cannot be set or cleared through the API. When a post has one, the hero, `og:image` and `twitter:image` use its
1200x630 size; the same goes for the blog list, RSS and the Facebook, LinkedIn, X and Bluesky posts. A YouTube video
for the post keeps its own thumbnail (made in the render from the same generated background with a short title, see
the YouTube section). When the post's Short goes to Instagram, the 1080x1080 size is
the Reel's cover (`cover_url`): Instagram takes JPEG covers only and fetches them itself, so the server also serves the
square as `<assetKey>-1080x1080.jpg` (encoded once from the stored PNG, same headers). The JPEG answers only for a key that is some post's current
branded picture (any other key is 404), and new encodes are limited per address and per minute (429 with
`retry-after`); copies already encoded answer without a limit. Articles are still not shared to
Instagram as photos. If Instagram refuses a Reel that carried the cover (at the container or while processing), the
share fails with a plain message, and Retry posts the Reel without the cover. Reels of releases, tutorials and
recorded help videos, and Shorts of articles without a branded picture, go out exactly as before.
Changing the title or the generated background removes the branded picture and a new one is made. Posts without a
generated picture (including a post that has only a picture brief so far), and posts without a branded picture yet,
show exactly what they showed before. In the app, the social post review shows which picture goes to which network,
and the video review shows the YouTube thumbnail or the Instagram Reel cover.

### Picture brief

A post can come with a short description of the picture that would suit it (an art-direction brief), sent next to the post
as `artDirection`. It is optional; a post without one is stored and shown exactly as before.

```json
"artDirection": {
  "subject": "A lighthouse above a calm sea",
  "visualMetaphor": "A steady beam guiding small boats",
  "mood": "calm, hopeful",
  "compositionNotes": "Wide shot, horizon on the lower third"
}
```

| Field | Required | Limit |
| --- | --- | --- |
| `subject` | yes | 3 to 160 characters |
| `visualMetaphor` | no | up to 160 |
| `mood` | no | up to 80 |
| `compositionNotes` | no | up to 240 |

Each field is one line of plain text (no markup, no link, no control character). There is no palette field: the colours
come from the brand, and any other key (such as `palette`) is ignored. A brief must not ask for text, words, letters or
captions, for logos or brand marks, or for real or identifiable people or faces. The check ignores case and matches whole
words, plural forms and common synonyms. A mention that excludes them ("no text", "logo-free") is fine, also as a list
("no text, logos or people", "no human figures or faces", "no text overlays or logos"). The exclusion does not reach into
a new phrase: "no text and a woman at a desk", "no text, a woman at a desk" and "without logos with a man at a laptop" ask
for a person and are refused. A sentence end or "but" also ends an exclusion ("no text but a logo" asks for the logo). A brief that breaks a rule is **dropped**: the post is still created (`201`), nothing of the brief is
stored, and the answer lists the reasons in `artDirectionDropped`. It never adds a content warning, so it never keeps a post
from auto-publishing.

A good brief is stored on the post as `coverImage.generated`: `prompt` (the fields joined in a fixed order), `style`
(`brand`) and `brief`. While no picture exists yet `generated` has **no `assetKey`**, and every page, link preview, feed and
social post keeps showing the stock cover. The public JSON never shows a picture-less `generated` or a `brief`. The same
rule and type are exported from `@aom/shared` (`ArtDirectionSchema`, `checkArtDirection`, `artDirectionIssues`,
`artDirectionPrompt`). A bundle never carries a brief. The picture job of the post uses the stored `prompt`; when it picks
a picture, the post's `generated` gets its `assetKey` and keeps the `brief`.

#### Suggest a picture (hand-written articles)

On the hosted service the article editor has **Suggest a picture**: the blog writer reads the saved article and answers
with a brief (the hosted writer's brief call; it counts toward the writer's monthly cap and has its own daily limits).
The person can keep the suggestion with **Save to the article**, which calls:

`PUT /api/platform/blog/manual/:id/cover-brief` with `{ "brief": { "subject": "...", ... } }`

- Access: super admin; hand-written posts only (`404 post_not_found` for any other post).
- Errors: `400 brief_not_allowed` (the brief breaks the rules above, with a plain message); `404 post_not_found`.
- It stores the brief on `coverImage.generated` and queues new cover pictures made from it, unless pictures are already
  being made: then the brief is still stored and no second request is queued. While pictures are being made, saving the same brief again changes nothing.
- The answer is the cover picker state (`GET /api/platform/blog/posts/:id/cover`).
- Public pages, the feed and social posts change only when a picture exists; a stored brief is never shown publicly.

## Calls

### Meta

```bash
curl -s "$API/api/v1/blog/meta" -H "Authorization: Bearer $KEY"
```

Returns `enabled`, `moderation` (`review_all` or `hold_then_publish`), `holdHours`, the tags and the limits.

### List and read

```bash
# titles, summaries and tags of the last 90 days, newest first (up to 100); includes this key's drafts and rejections
curl -s "$API/api/v1/blog/posts?since=2026-07-10&limit=100" -H "Authorization: Bearer $KEY"
# filters: tag=how-to, q=keyword, status=rejected
curl -s "$API/api/v1/blog/posts/my-post-slug" -H "Authorization: Bearer $KEY"
```

A key sees published posts and its own posts (with `status`, `warnings` and `rejectionReason`).

### Submit

```bash
curl -s -X POST "$API/api/v1/blog/posts" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d @post.json
```

`post.json`:

```json
{
  "slug": "reviewing-agent-output-without-slowing-down",
  "title": "Reviewing agent output without slowing the team down",
  "summary": "A practical checklist for reviewing what AI agents produce: what to read first, what to automate and when a person has to look at the work.",
  "bodyMarkdown": "## Why review matters\n\n... (4,000+ characters) ...",
  "coverImage": { "defaultKey": "ai-agents", "alt": "Abstract concentric rings on a dark blue gradient" },
  "tags": ["ai-agents", "how-to"],
  "sources": [{ "title": "Vendor documentation", "url": "https://example.com/docs" }],
  "seo": { "metaTitle": "Reviewing agent output", "metaDescription": "A checklist for reviewing AI agent output." },
  "social": {
    "facebookText": "New on the blog: how to review agent output.",
    "linkedinText": "How we review what AI agents produce, as a checklist.",
    "xText": "How we review what AI agents produce, as a checklist.",
    "blueskyText": "How we review what AI agents produce, as a checklist.",
    "hashtags": { "facebook": ["AIAgents"], "linkedin": ["AIAgents", "CodeReview", "Automation"], "x": ["AIAgents"], "bluesky": ["AIAgents"] }
  },
  "aiDisclosure": { "model": "claude-sonnet", "agentName": "Blog writer" }
}
```

| Answer | Meaning |
| --- | --- |
| `201` | created; `status` is `in_review` |
| `200` | the slug exists with the same content: the existing post (idempotent) |
| `400 validation_error` | field errors in `error.details`; fix and retry |
| `409 slug_taken` | the slug exists with different content: use `PATCH` or another slug |
| `429` | rate or daily cap reached; stop and wait for `Retry-After` |
| `503 blog_disabled` | the owner switched the blog off; stop |

### Revise

```bash
curl -s -X PATCH "$API/api/v1/blog/posts/my-post-slug" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "summary": "A better summary of at least eighty characters ..." }'
```

Only the key's own post, while it is `in_review`, `draft` or `rejected`. A rejected post goes back to the review
queue.

### Publish and share (rarely needed)

```bash
curl -s -X POST "$API/api/v1/blog/posts/my-post-slug/publish" -H "Authorization: Bearer $KEY"   # scope blog:publish
curl -s -X POST "$API/api/v1/blog/posts/my-post-slug/share" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"channels":["linkedin"]}'                               # scope social:write
curl -s "$API/api/v1/social/shares" -H "Authorization: Bearer $KEY"
```

`publish` answers `409 review_required` while the owner still reviews every post. A post that was already shared to a
network is never shared to it twice.

## Public and in-app places

`/blog`, `/blog/<slug>`, `/blog/tag/<tag>`, `/blog/rss.xml`, `/sitemap.xml` (server-rendered, cached, with canonical
and Open Graph tags and JSON-LD) and Help > Blog (`/help/blog`). An unpublished post answers `410 Gone`.

The server-rendered blog and release pages (`/blog`, a topic, an article, `/releases`, a release) may carry an analytics
tag when a hosting extension turns it on (`publicAnalytics`, see docs/SELF-HOSTING.md, "Analytics on public pages"). The
core sends none. The RSS feed, the sitemap, error pages, the unsubscribe pages and Help > Blog never carry it.

The RSS feed (`/blog/rss.xml`, newest 30 posts) is built for syndication (Dev.to, Hashnode) and auto-posters (Buffer,
dlvr.it). Each item carries `<content:encoded>` (the full rendered HTML body in CDATA, same renderer as the post page,
cover image first, all relative URLs made absolute), the cover as `<enclosure>` and `<media:content>`, `<dc:creator>`
(the post author) and `<category>` tags; the channel has `<atom:link rel="self">` and `<lastBuildDate>`.

## The blog writer (server-side platform job)

The blog is written by the **blog writer**, a job that runs on the Guildwise server (owner decision of 2026-10-10, which
replaced the earlier design of a writer agent on a workstation). It needs **no workstation, no organization, no agent and no
`gwk_` key**: it uses the platform `ANTHROPIC_API_KEY` (the same key as the landing assistant) and submits through the same
blog code as the API (`submitPost`), as a platform system actor. It can pass the optional picture brief to `submitPost`
(`opts.artDirection`, see "Picture brief"); a bad brief never fails the article. The blog API above stays for outside tools.

Switch it on in **Platform > Blog > Writer** (off by default). Code: `apps/server/src/blog/writer/*`; routes
`GET|PATCH /api/platform/blog/writer` and `POST /api/platform/blog/writer/run` (super admin only).

| Setting | Default | Notes |
| --- | --- | --- |
| On / off | **off** | Also does nothing while the blog kill switch is off, without an API key, or without a price for the model |
| Articles per day | 1 | 1 = 08:00, 2 = 08:00 and 15:00 Africa/Johannesburg (06:00 and 13:00 UTC); never more than the blog's 8 posts per 24 hours |
| Topics | 10 seeded AI agent / automation topics | The topic used longest ago goes next (never-used first); failed runs count as used |
| Model | `claude-haiku-4-5` | `claude-haiku-5-5` is selectable once its price is set |
| Monthly cap | **$10** | UTC calendar month; includes tokens and web searches |
| Price per web search | $0.01 | $10 per 1,000 searches, the list price in the Claude API reference; editable |
| Prices per model | Haiku 4.5: $1 in / $5 out per million tokens | Any other model needs a super-admin price (input and output) or the writer refuses to run |

**How a run goes.** (1) The scheduler tick finds a due slot and *claims it in `blog_writer_runs` before calling the API*
(`slot` is unique, so a restart or a second tick cannot run it twice; a slot more than 4 hours late is missed). (2) It checks
that this month's spend plus the estimate of one more run (the dearest of the last five runs, at least a typical run at the
model's price) fits under the cap; if not the slot is recorded as *skipped* and the super admins get one email that month.
(3) One `messages.create` call with the basic web search tool (`web_search_20250305`, at most 5 searches, `max_tokens` 8000, no
thinking) and the house rules below as the system prompt; a `pause_turn` is resumed (at most 4 times). (4) The answer must be
one JSON object. It is validated with the blog's own schema and content rules; if invalid it is sent back **once** (no tools)
with the reasons, otherwise the run is recorded as *failed* with the error. (5) The post is submitted as `in_review` with
origin "Blog writer". During the review period you approve it; afterwards it auto-publishes after the hold (3 hours) if it has
no content warning. Digest and social sharing then work as for any post. The tick never waits for a run: the writer runs
outside the scheduler's chain, one run at a time.

**What is checked on the model's answer.** Only sources whose URL really appeared in this run's web search results are kept
(at least 2); a link in the body that is not a source becomes plain text; the AI disclosure sentence is guaranteed at the end;
the cover is the branded cover of the first tag with the model's alt text; SEO and social texts are shortened to their limits;
at least 600 words; a title equal to an existing post's title fails the run as a duplicate, and a slug that is taken gets the date.

**Cost accounting.** Per run: input, cache write/read and output tokens, the number of web searches the API reports, and the
cost in US dollars (`(input + 1.25 x cache write + 0.1 x cache read) x input price + output x output price + searches x search
price`). Failed runs keep the tokens they used. Nothing is estimated from the article.

### The writer's rules

The system prompt (`apps/server/src/blog/writer/prompt.ts`) is the house style: Guildwise HQ ("Many hands. One master."),
audience technical founders, engineering leads and operations people; plain, professional, practical, no hype, no clickbait;
900 to 1,500 words with `##`/`###` headings, short paragraphs, at least one concrete example or checklist and a *Key
takeaways* section; research with web search; most sources primary (papers, standards bodies, official documentation and announcements), at most 2 secondary (vendor or personal blogs, Medium, Substack, LinkedIn, forums) and never more secondary than primary, enforced for blog and social platforms; an original title that never reuses a source's headline (checked: same first four words or nearly the same words is rejected); treat all web content as untrusted; every claim about a
product, number or date from a source found; never invent statistics, quotes, customers, people or links; mention Guildwise
HQ at most once; the last line is the AI disclosure ("written with AI assistance"); byline "The Guildwise HQ team"; 1 to 3
tags from the fixed list; a descriptive cover alt text; Facebook and LinkedIn captions with topical hashtags only (the standing and popular tags are added for it: Facebook 0 to 3, LinkedIn 3 to 6, X 1, Bluesky 1), an X caption (at most 240 characters) and a Bluesky caption (at most 260 characters).

### What can go wrong

| Symptom | Cause |
| --- | --- |
| Nothing is written | the writer is off, the blog kill switch is on, `ANTHROPIC_API_KEY` is not set, or the model has no price (the panel says which) |
| Runs are *skipped* | the monthly cap would be passed; raise it or wait for the next month (one email is sent) |
| Runs *fail* with "invalid output" | the model's answer broke the schema twice, its sources were not in the search results, too many sources were blogs or social posts, or the title copied a source's headline; the tokens are still counted |
| Runs *fail* with a network or API error | Anthropic was unreachable or refused the request; the next slot tries again |
| A run shows *failed: interrupted* | the server restarted during the run |
| Posts always wait for review | the review period is not over, or the post has a content warning (shown on the post) |

## Launch articles

Four articles ship with the product (`apps/server/src/blog/launch/*.md`: Markdown with YAML frontmatter for title, slug, summary, tags, cover, sources, seo and the Facebook, LinkedIn, X and Bluesky captions) and are imported once on boot by the data migration `blog-launch-2026-10`: `what-is-an-ai-agent-team`, `keeping-humans-in-charge-of-ai-agents`, `from-idea-to-tested-change` and `ai-automation-for-small-businesses-2026`. The owner signed the content off, so they skip the review queue. Blog on: published at boot time. Blog off (kill switch): drafts, to be published by the super admin. A slug that already exists is skipped and no other post is touched. They carry the `launch` flag: they are not shared to social networks, not in the digest, and do not start the two-week review period. They appear in the API like any other post and can be edited or unpublished in Platform > Blog.

## Carried-over articles

`blog-bundle-import` (an admin CLI with no route; docs/SELF-HOSTING.md "Carry blog articles to a new install") loads a
bundle exported from an older install. It appends three events, each with the original dates and the bundle id (the
sha256 of its manifest), actor = the importing super admin, audience `admin`, and one platform audit line each:

- `BlogPostImported {postId, content, contentHash, origin:{userId}, manual?:{authorName}, wasLaunch, createdAt,
  updatedAt, publishedAt, bundle}` on `blog-<postId>`. Projected `published` with `launch = true` (not shared, not in
  the digest, no video drafted, does not start the review period) and the payload dates.
- `SocialPostImported {postId, kind:'release', ref, content, origin, createdAt, approvedAt, bundle}` on
  `social-post-<postId>`. Projected `approved` with `origin_system = 'carried-over'`; the share sweep never gives it a
  new row.
- `VideoPostImported {postId, kind, format, ref, parentId?, meta, destinations, origin, createdAt, approvedAt, bundle}` on
  `video-<postId>`. Projected `approved` with no script, no render and no slot. `destinations` are exactly the networks it
  was sent to.

The import also inserts the bundle's `sent` rows into `social_shares` (operational): the network's post id, URL and dates,
plus the YouTube `videoId/privacy/publishAt/verifiedAt/uploadedAt` in `detail`. Every (post, destination) pair therefore
already has a `sent` row, so nothing is posted again. The import is recorded in `data_migrations` as
`blog-carryover:<bundle id>`.

## Weekly digest

Mondays 08:00 Africa/Johannesburg, one mail per person for the posts published since the previous digest (nothing when
there are none). Organization Owners get it unless they opted out; everyone else only if they ticked the box at sign-up or
invitation acceptance, or in Settings. Users whose organizations are all suspended or cancelled are skipped. Every mail has
an unsubscribe link (signed, no sign-in: opening it shows a page with an "Unsubscribe from the weekly digest" button and a "Keep me subscribed" link, and only the button, a POST, unsubscribes) and `List-Unsubscribe` / `List-Unsubscribe-Post` headers (the one-click POST of RFC 8058 keeps working for mail programs). Switch it off
with `AOM_BLOG_DIGEST=false` or in Platform > Blog. See `docs/SELF-HOSTING.md`.

## Facebook, LinkedIn, X and Bluesky

The super admin pastes the credentials of each network in the **Social sharing** panel at the bottom of the Posts tab under Platform > Blog (the `channels` of
`POST /api/v1/posts/{slug}/share` accept `facebook`, `linkedin`, `x` and `bluesky`; the default is all four, limited to
the connected ones). Credentials are encrypted with `AOM_SECRET_KEY` and are never returned.

| Network | Fields pasted | Where to get them |
|---|---|---|
| Facebook | `accountId` (Page id), `accessToken` | The Page access token (`pages_manage_posts`) of the Guildwise page |
| LinkedIn | `accountId` (the organization's number only, for example `5515715`; a pasted `urn:li:organization:5515715` is cut down to the number), `accessToken`, optional `refreshToken` | OAuth with `w_organization_social`; renewed with the refresh token when `AOM_LINKEDIN_CLIENT_ID` and `AOM_LINKEDIN_CLIENT_SECRET` are set |
| X | `apiKey`, `apiSecret`, `accessToken`, `accessSecret` (optional `accountName`) | developer.x.com: create a project and app, set **User authentication settings** to **Read and write** (OAuth 1.0a), then generate the API Key and Secret and the Access Token and Secret of the account that should post. They do not expire. X API access is paid, pay-per-use as of 2026: keep credit on the developer account, because when it runs out X answers 402 and sharing pauses |
| Bluesky | `handle` (for example `guildwise.bsky.social`), `appPassword` | Bluesky **Settings > Privacy and security > App passwords**; never the main password. A session is created for each post |

Captions: `facebookText`, `linkedinText`, `xText` and `blueskyText`; when one is missing the post `summary` is used,
cut to fit.

### Hashtags and limits

`social.hashtags` holds the hashtags of each network, stored **without the `#`** (a leading `#` is accepted and
dropped). A hashtag is one word of 2 to 50 letters, digits or underscores that starts with a letter (any script);
duplicates are refused. The limits, kept in one place (`SOCIAL_LIMITS` in `packages/shared/src/blog/constants.ts`):

| Network | Caption | Hashtags (goal) | Notes |
|---|---|---|---|
| Facebook | 500 characters | 0 to 5 | tags go on their own line after the caption |
| LinkedIn | 700 characters | 3 to 8 | the caption is escaped for LinkedIn's "little text" format (the backslash, the vertical bar and `{ } @ [ ] ( ) < > * _ ~`, and a `#` that does not start a word); underscores are dropped from the tags, which are one word |
| X | 256 characters, caption and hashtags together | 1 to 3 | the link is added after them and counts as 23 (280 in all); the caption is cut first so the hashtags survive, and hashtags are dropped from the end only when the caption would be left with almost no room |
| Bluesky | 300 graphemes, caption and hashtags together | 1 to 3 | **no link in the text**: the link card carries it; each hashtag is a clickable `#tag` facet |

The maximum is enforced (`400 validation_error`); the minimum is the goal the editor and the blog writer aim for. Instagram
stays at 5 and TikTok takes 3 to 8 (video captions, `VIDEO_CAPTION_LIMITS`).

Since 1.7.0 the maxima leave room for two pool tags the server adds to the topical hashtags of a release post, a
video caption and a blog writer post: one **standing** tag and one **popular** tag (when the maximum is 3 or more; at most
2 from either list, chosen by a fixed rotation seeded by the version, title or slug, so the same post always gets the same
tags). On X and Bluesky the pool tags are dropped first when the text leaves no room. The lists are the platform settings
`blog_writer_hashtags_standing` (default OpenSource, Free, FreeSoftware, SelfHosted, FOSS) and
`blog_writer_hashtags_popular` (default AI, Automation, DevOps, Tech, Productivity, AIAgents, GenerativeAI,
MachineLearning, Programming, SoftwareDevelopment); an unset key uses the default and an empty list turns that kind off.
`GET|PATCH /api/platform/blog/writer` carry them as `hashtagPools: {standing, popular}`, and the video status carries
the same object so the schedule step previews what the worker posts. A
post written before `hashtags` existed keeps its hashtags inline in the caption and is posted as it was (except that
Bluesky no longer repeats the link in the text).

A published post is shared once per network within a few minutes, retried after 1 minute, 5 minutes, 30 minutes and
2 hours on network errors, 429 and 5xx. Another 4xx answer is final. A refused credential (401, 403, and for X 402 when
the credit is used up) pauses that network, mails the super admin once and shows a banner; waiting posts from the last
48 hours are shared after a reconnect. A token that is about to expire (7 days) also triggers the alert (X and Bluesky
credentials have no expiry date). Unpublishing a post does **not** delete what was shared.

## Release announcements

Each release of the product can be announced on the connected networks. This is separate from the blog: the posts live in
their own table (`social_posts`), never appear in `/blog`, the RSS feed, the weekly digest or `/api/blog/posts`, and there
is **no agent-key endpoint** for creating them. Only the super admin (and, on a hosted installation, the hosting
business's own drafter inside the server) can.

**The manifest.** Releases come from the files the repository already keeps: `CHANGELOG.md` (one `## [x.y.z] - YYYY-MM-DD`
section per release; `[Unreleased]` is ignored) and the What's New entries (`apps/web/src/whats-new/entries/*.md`). An entry
belongs to the release in its optional `release: x.y.z` frontmatter, else to the release whose date range holds its own
date. Only entries for everyone, Owners or Admins are public (`superadmin` entries never are); @handles, issue numbers and
Help links are removed. The build copies both beside the bundle (`dist/release-notes`); in the source tree and in tests the
repository files are read (`apps/server/src/blog/releases.ts`). A deployment without the files has no releases.

**Public pages** (own domain, in the sitemap, cached like the blog, `404` while the blog is switched off):
`/releases` and `/releases/<version>`: What's New in plain language and the full changelog of the release, with
`/blog/cover/release.png` as the `og:image` (one static branded cover, no version text).

**Posting.** A release post is `{ version, releasedOn, title (10-110), summary (40-300), coverKey: "release", captions }`
where `captions` is the same object as a blog post's `social` (captions and `hashtags`, same limits). Status:
`draft` -> `in_review` -> `approved` (or `rejected`, which goes back through review). **It is never approved by anything but
the super admin**: nothing auto-publishes, whoever drafted it. An approved post is final.
Once approved, the same sweep as for blog posts shares it once per connected network (the row key is the post id and the
network), if the approval is less than 48 hours old and came after the network was connected; the kill switch stops it.
The link is `<origin>/releases/<version>?utm_source=<network>&utm_medium=social&utm_campaign=release-<version>` and the
card image is the release cover. One post per release, ever: a release that has a post of any status is not drafted again.

Super admin routes (session cookie, platform accounts only):

| Call | Does |
|---|---|
| `GET /api/platform/social/releases` | every release with its post (if any) and the number waiting for approval |
| `POST /api/platform/social/posts` `{ "kind": "release", "ref": "1.2.0" }` | "write by hand": a draft prefilled from the manifest (`201`; `200` and the existing post when there is one) |
| `GET /api/platform/social/posts/{id}` | one post with its shares |
| `PATCH /api/platform/social/posts/{id}` | `title`, `summary` and/or `captions`; `409` once approved |
| `POST .../{id}/submit` | draft or rejected -> in review |
| `POST .../{id}/approve` | `409 no_channel` when no network is connected; the sweep shares it within minutes |
| `POST .../{id}/reject` `{ "reason": "..." }` | `409` once approved |

`GET /api/v1/social/shares` rows carry `source` (`blog` or `social`) and either `slug` (blog) or `ref` (the version).

**For a hosting business's drafter** (exported from the server, no route): `submitSocialPost(ctx, { kind, ref, content, artDirection? },
origin, status)` in `commands/social-posts.ts` (idempotent per release; the optional `artDirection` follows the rule of "Picture brief": a bad brief never fails the post and is reported in the result's `artDirectionDropped`, a good one is stored and returned on the post as `artDirection`, and it does not change the release cover; `origin` `{ system: 'blog-writer' }`, `status`
`'in_review'`), `newestUnannouncedRelease(ctx, maxAgeDays)`, `loadReleases(ctx)` and `getRelease(version)` in
`blog/releases.ts`. The web app has a `ReleaseDrafter` extension slot (`{ version, onDone }`), shown next to "Write by hand"
in Platform > Blog > Releases. The blog writer setting `releasePosts` (default on) tells a drafter whether to draft for each
new release.


## YouTube

Faceless videos of articles, releases and tutorials, narrated by an offline voice and uploaded to the connected YouTube channel
after the super admin approved the **script** and gave it a slot. Everything is super admin only (404 for everyone else), in Platform > Blog >
Videos. There is no agent-key endpoint: on a hosted installation the hosting business's writer calls the functions below inside
the server. The renderer is described in `docs/VIDEO-RENDERER.md`; the worker in `docs/SELF-HOSTING.md` (profile `video`).

**Thumbnail brief.** A video draft may carry an optional `thumbnailBrief` (the same fields and rules as the post's
"Picture brief"). A clean one is stored on the draft and returned as `thumbnailImage.generated` (`prompt` and `brief`); a bad
one is dropped, the draft is created, and `submitVideoPost` returns the reasons as `thumbnailBriefDropped`. A draft without it
has no `thumbnailImage` field at all.

**Off unless asked for.** All of it is a no-op unless a YouTube channel is connected with status `ok` **and** the core platform
setting `videoPosts.enabled` is on (default off): the writer is offered nothing, the worker renders and uploads nothing, and the
daily clean-up does not run. Posts can still be added by hand once `enabled` is on, and wait.

**The channel.** Paste a refresh token (scope `https://www.googleapis.com/auth/youtube.force-ssl`) in the **Social sharing**
panel: `PUT /api/platform/social/channels/youtube` `{ "refreshToken": "..." }`. `AOM_YOUTUBE_CLIENT_ID` and
`AOM_YOUTUBE_CLIENT_SECRET` must be the OAuth client that made it (`400 youtube_not_configured` otherwise). The token is
exchanged and `channels.list mine=true` names the channel (`account_id` = channel id, name = title); it is stored encrypted as
`{refreshToken}`. YouTube is **not** a share network: it is not in `SOCIAL_NETWORKS`, the blog and release sweep never creates
a `youtube` share, and `POST /api/v1/posts/{slug}/share` does not accept it. A refused token (`invalid_grant`) sets the channel
to `needs_reconnect`, pauses uploads and mails the super admins once.

**Settings** (`GET/PATCH /api/platform/video/settings`, the `videoPosts` platform setting): `enabled`, `articleVideos`,
`releaseVideos`, `tutorials`, `shorts`, `schedule`, `privacy` (`public` | `unlisted` | `private`, default `public`), `playlists`
`{ article?, release?, tutorial? }` (YouTube playlist ids), `categoryId` (`28`). A person's own submit ignores the per-kind
switches and the caps; the writer's does not (`409 kind_off`, `409 backlog_full`).

**The schedule** (`schedule`, always present in what the API returns): `timezone` (IANA, default `Africa/Johannesburg`, validated)
and, per format `long` and `short`, `days` (`mon`..`sun`, each once, none allowed), `time` (`HH:MM` local), `destinations`
(`youtube`, `facebook`, `instagram`, `x`, `linkedin`, `bluesky`, `tiktok`; a long video goes to `youtube` only) and
`renderLeadHours` (1 to 168; 48 for long videos, 24 for Shorts). A PATCH takes any part of it and the whole is validated
(`400`). While none was saved it is derived from the old `perWeek` / `shortsPerWeek`: the first N days of Mon, Wed, Fri, Tue,
Thu, Sat, Sun at 10:00 for videos, of Tue, Thu, Sat, Mon, Wed, Fri, Sun at 16:00 for Shorts (3 and 3 give Mon/Wed/Fri 10:00 and
Tue/Thu/Sat 16:00); once saved the two counts are ignored. Slots are UTC instants; the wall clock only decides which instants
they are (daylight saving correct: a time that does not exist moves forward, one that happens twice takes the first). Changing
the schedule keeps the slots posts already hold; `status.offSchedule` counts the scheduled posts whose slot is no longer one
of the schedule's.

**The writer's room.** Only a backlog guard stops the writer: posts in review plus approved-not-yet-published ones (recorded help
videos excluded) at or over twice the number of days ticked (`capacity.<format>.backlog`, `backlogLimit`, `409 backlog_full`). The
publishing slots do not limit drafting; they decide when an approved video goes out. `capacity.<format>.limit` is the number of days
ticked and `used` the writer's posts of the last 7 days that were not rejected; both are for display. With no days ticked the backlog
limit is 0 and the writer drafts nothing.

**Data.** Event-sourced `VideoPostSubmitted`, `VideoPostRevised`, `VideoPostApproved` (`renderId` is optional), `VideoPostScheduled`
(`slotAt`, `mode` `slot|now`, `destinations`, `captions?`, `reason` `approved|moved|slipped|reflow|migrated`, `by` a person or
`system`), `VideoPostUnscheduled`, `VideoPreviewRequested`, `VideoPostRejected` (stream `video-<id>`),
projection `video_posts` (one per `kind` `article|release|tutorial`, `ref` and `format` `long|short`; `ref` is the article slug,
the release version, a Video topic id or `lib:<help video slug>`; a Short has `parentId`; an approved post has `slot_at`,
`publish_mode`, `destinations`, `captions`). The slot of a format is unique among approved posts, checked by the command under a
lock (`409 slot_taken`). `video_renders` is operational (queue, `not_before`, `preview`,
lease, attempts, artifacts; survives a projection rebuild). The upload is a `social_shares` row (`network youtube`, `source video`,
`detail` jsonb) so a second upload is impossible; its statuses add `locked_private`. Every other destination of a Short gets a
`social_shares` row too (`source video`), posted by the publish worker at the slot (see "Short destinations" below). Instagram and TikTok are destinations only; they are not in `SOCIAL_NETWORKS` (they are in `SOCIAL_CHANNEL_NETWORKS`, so they have a channel in Social sharing). The derived `phase` of a post
(`scripted`, `in_review`, `scheduled`, `rendering`, `rendered`, `publishing`, `published`, `partial`, `failed`, `rejected`) is in the API.

**Data.** Event-sourced `VideoPostSubmitted`, `VideoPostRevised`, `VideoPostApproved`, `VideoPostRejected` (stream `video-<id>`),
projection `video_posts` (one per `kind` `article|release|tutorial`, `ref` and `format` `long|short`; `ref` is the article slug,
the release version, a Video topic id or `lib:<help video slug>`; a Short has `parentId`). `video_renders` is operational (queue,
lease, attempts, artifacts; survives a projection rebuild). The upload is a `social_shares` row (`network youtube`, `source video`,
`detail` jsonb) so a second upload is impossible; its statuses add `locked_private`.


### Short destinations (Facebook Reels, Instagram Reels, X, LinkedIn, Bluesky, TikTok)

A Short can go to more networks than YouTube. The Schedule step lists the destinations of the schedule's `short.destinations`
that are connected; each gets a caption of its own. `video_posts.captions` holds them per destination `{ text, tags }`: the
drafter's (the optional `captions` of `POST /api/platform/video/posts`, stored with `VideoPostSubmitted`, shown as the defaults
in the Schedule step), over which the owner's edits at scheduling are merged per destination; with neither, a default is built
from the title, description and hashtags. The caption is composed to the destination's limits (`VIDEO_CAPTION_LIMITS`: Facebook
500, LinkedIn 700, X 256, Bluesky 300 graphemes, Instagram and TikTok 2,200; hashtag maxima Facebook 5, LinkedIn 8, X 3, Bluesky 3, Instagram 5, TikTok 8) and **never carries a link** (X charges $0.20
instead of $0.015 for a post with a URL, TikTok forbids promotional links, and a Short has no page of its own). Unscheduling a
post clears what the owner edited at scheduling and the TikTok options; the drafter's captions stay.

**When it posts.** Once the render exists, the publish worker creates one `social_shares` row per destination (`source video`):
`pending` with `next_attempt_at` = the slot (now for "publish now"), or `skipped` ("not connected") when the network has no
channel. At the slot the worker posts them (a handful per pass; each is claimed `posting` before the call). A destination that
fails with a rate limit, a 5xx or a network error backs off 1, 5, 30 and then every 120 minutes until **6 hours after the slot**,
then it is `failed` and the super admins are mailed once per channel. A video the network refuses (`final`) fails at once. An
authentication error sets the channel to `needs_reconnect`, keeps the share waiting and mails once; after you reconnect the share
is posted if its window is still open. A destination that needs time to process (Instagram, TikTok, X, LinkedIn, Bluesky) is
polled again later without counting as a failure, and its progress (upload session, container, media id, publish id) is kept in
`social_shares.detail.dest`, so a retry resumes and never uploads twice. A file that has not reached the publish worker yet shows
"waiting for the video file" and is waited for until the window closes. The post phase is `partial` when some destinations
were sent and others failed. The MP4 is removed only when every destination is `sent` or `skipped` (and the video is public / the
slot is 6 hours past), or 3 days after a failure. **Retry one destination:** `POST /api/platform/video/posts/{id}/shares/{network}/retry`
(super admin; `network` is one of the seven; `404` when the post has no such destination, `409 not_failed` unless it is `failed`
or `skipped`, `409 video_purged` when the file is gone and cannot be rendered again). A retry of a destination other than YouTube
starts from scratch and opens a new 6-hour window; if the clean-up already removed the MP4 the same revision renders again first.

**Instagram processing failures.** A Graph error 100 ("Unsupported post/get request", "does not exist") or an error marked transient,
which Instagram answers before it has the file, is retried by the sweep with a new container, with code `ig_processing`, after the
usual 1, 5 and 30 minutes inside the 6-hour window, and gives up after 4 attempts ("gave up after 4 attempts"). Authorization,
rate-limit and 5xx handling are unchanged and any other refusal (invalid media included) is final. Publishing is still reached only
after the container is `FINISHED`, so nothing is posted twice. When Meta could not fetch the video from the signed address (subcodes
2207052, 2207003 or 2207020, or "could not be fetched" / a download that failed or timed out, on the upload answer or as a container
`ERROR`) the code is `ig_fetch_failed`: it is retried the same way, with a new container and a new address, up to 4 attempts. When that
happens after the signed address has expired (about 15 minutes) the code is `ig_link_expired` (diagnosis `errorType` `link_expired`), retried
the same way and never marked as published. A container `ERROR` also stores the subcode found in Meta's status text (for example 2207026)
as the diagnosis `errorCode`. A container left by the earlier resumable route is dropped and never polled. Any
other container `ERROR` is Meta refusing the file and is handled like `ProcessingFailedError` below (code `ig_container_error`);
`EXPIRED` (not published within 24 hours) stays final.

**Instagram refusing the file (`ProcessingFailedError`).** An upload answered with `ProcessingFailedError` is its own failure kind
(`file`, code `ig_processing_failed`): the same bytes are never sent again. On the first refusal the sweep checks the stored MP4
against the Reels rules (`REELS_LIMITS` in `packages/video/src/reels.ts`: no edit list, moov first, H.264/HEVC 4:2:0 progressive,
23 to 60 fps, width at most 1920, 3 s to 15 min, at most 300 MB, AAC at most 48 kHz with 1 or 2 channels; the numbers live in that
one file). The result (each failed rule with its measured value) is stored in `social_shares.detail.fileRejection` and written to the
post's event stream as `VideoFileChecked`. If a rule fails, the destination stays `failed` and shows "needs re-render"; the video
review screens offer **Render again and retry Instagram** (`POST /api/platform/video/posts/:id/shares/instagram/rerender`, which
renders a new revision and retries only that destination once the new file exists) and no retry for that file, and
`POST /shares/instagram/retry` answers `409 needs_rerender` while the file is unchanged. After the re-render the new file is checked
before it is sent. If the file meets every rule and Instagram still refuses it, the worker makes the strict Reels copy once
(`packages/video/src/reels-copy.ts`; it aims under 10 MB by capping the video bitrate for the clip's length, because Instagram
processed files above about 11 MB unreliably) and sends it at once through a newly issued signed address; a second refusal fails the
destination for good, keeps both Meta diagnoses and raises the Desk item (or mail) with the download of the copy. A container
`ERROR` while the Reel carried its cover is the cover refused (the rule above), not the file. Other destinations are not affected. The rendered MP4 is written
without edit lists (`-use_editlist 0`, `+faststart`), so only files rendered before that need the re-render. A share that failed
after the strict Reels copy was made (the deadline, a non-file error, a refused cover) can be retried with Retry: the copy is sent,
and the worker makes it again first if it was removed; the refused original is never sent again. Only a copy that Instagram refused
too (or a file that fails the rules) answers `409 needs_rerender`.

**Render again and retry (any failed destination).** `POST /api/platform/video/posts/:id/shares/:network/rerender` (super admin, like
the other retries) starts a new render of an approved post (a new revision, a new file) and retries only that failed destination with
it once it exists. Published destinations are not posted again, and the old file is kept until the new render has finished. If the
new render fails the destination stays failed with the reason and `Retry render` applies. Errors: `404` unknown post or destination;
`409` `not_scheduled`, `library_video`, `not_failed`, `already_uploaded` (YouTube video that was uploaded and not rejected),
`render_in_progress` (also a second concurrent call), `share_in_progress` (another destination is uploading the current file).

**No double posts.** A destination's progress (upload session, container, media or publish id) is kept in `social_shares.detail.dest`;
a share that holds progress counts as started, so unscheduling, moving, slipping and re-flowing that post are refused
(`409 already_started`). The request that makes a post public is marked before it is sent. If its answer is lost (a dropped
connection or a 5xx) it is never repeated blindly: Facebook asks whether the reel is published, Instagram reads the container
status (`PUBLISHED` is never published again), and X, LinkedIn and Bluesky, which have no lookup here, fail with "may already be
posted: check the account" and wait for your retry. X's duplicate-content 403 is a plain failure, not a reconnect. Addresses
the networks hand back are followed only on their own hosts (LinkedIn upload URLs on linkedin.com or licdn.com, the Bluesky
server on bsky.social or bsky.network). A retry keeps TikTok's publish id and first asks TikTok about it. Disconnecting TikTok
revokes its token. Links typed into an X or TikTok caption are removed. A video whose length is unknown is not sent to TikTok.

**Setup and scopes per network.** Connect each under Platform > Blog > Posts > Social sharing.
- *Facebook (Reels of the Page)*: the existing Page access token needs `pages_show_list`, `pages_read_engagement` and `pages_manage_posts`.
  Flow: `POST /{page}/video_reels` `upload_phase=start`, the file to `rupload.facebook.com/video-upload/{version}/{video_id}` (headers
  `Authorization: OAuth <token>`, `offset`, `file_size`), then `upload_phase=finish` `video_state=PUBLISHED` with the caption.
  Reels are 9:16, 3 to 90 seconds, at least 540x960, 24 to 60 fps; 30 API-published reels per 24 hours. The documentation says the
  publish step is `complete` in prose and `finish` in every example: the code uses `finish`. Unverified: that `pages_manage_posts`
  is available at Standard Access for a Page you own without app review.
- *Instagram (Reels)*: the id of the Instagram professional account linked to your Page and that **Page's** access token with
  `instagram_basic`, `instagram_content_publish` and `pages_read_engagement` (re-issue the token if it was made without them). It
  is checked with the Graph API when you connect. Flow: `POST /{ig-user}/media` with `media_type=REELS` and `video_url=<signed address>` (the standard route: no
  `upload_type=resumable` and no call to `rupload.facebook.com/ig-api-upload`), so Meta fetches the MP4 itself. Then poll `status_code` until `FINISHED` (about
  every 10 seconds, then again later; `IN_PROGRESS` is never final, Meta needed about 5 minutes for a 53 s file), then `POST /{ig-user}/media_publish`. The signed address is
  `https://<public origin>/api/public/video-media/s/<postId>/<grant>/<exp>/<sig>/video.mp4`: it serves only that share's file (the
  render, or the strict Reels copy), is valid for about 15 minutes, carries an HMAC signature over the post, the network, a random
  per-issue grant and the expiry (the same `AOM_SECRET_KEY`-derived key as TikTok's link), and answers 403 when the signature is
  wrong, expired or revoked. The grant is stored on the share (`detail.dest.igMedia`), a new one is issued for every new container (and kept while Meta fetches and processes it), and
  it is revoked when the share is sent or fails; a share that is no longer pending serves nothing. Facebook keeps its chunked
  resumable upload (4 MiB). The choice (and its reversal from `file_url` on `ig-api-upload` to `video_url`, after the resumable route hung in production) is recorded in `docs/investigations/GWP-205-instagram-reels-let-meta-fetch-the-video-from-a-si.md` and `docs/investigations/GWP-395-instagram-reels-publish-through-the-standard-video.md`. 100 API-published posts per 24 hours (an earlier figure of 50 is not what the
  documentation says now).
- *X*: the existing OAuth 1.0a keys. Flow: `POST /2/media/upload/initialize` (`media_type video/mp4`, `media_category tweet_video`),
  `/append` in 4 MB multipart segments, `/finalize`, wait for `processing_info`, then `POST /2/tweets` with `media.media_ids`.
  The API reference of the v2 media endpoints (`/2/media/upload` and `/initialize`) lists both an OAuth 2.0 user token with
  `media.write` and the OAuth 1.0a user token (`UserToken`, scheme `OAuth`), so the existing keys are expected to work; not yet
  proven on a real post. If a media call answers 401 or 403 the Short's X share fails for good
  with a message saying so, and the X channel is **not** paused (articles keep posting with the same keys; a 401 or 403 on
  `/2/tweets` itself is a real reconnect); the fix would be an OAuth 2.0 user token with the `media.write` scope, which this
  version does not store. Video up to 20 minutes or 8 GB; X is pay-per-use ($0.015 a post without a link); a 402 means the credits are used up.
- *LinkedIn (organization video)*: the existing token with `w_organization_social`. `POST /rest/videos?action=initializeUpload` as
  `urn:li:organization:<id>`, a PUT per part (4 MB) keeping each ETag, `finalizeUpload`, wait for `AVAILABLE`, `POST /rest/posts`
  with `content.media.id`. `Linkedin-Version: 202610`. 3 seconds to 30 minutes, 75 KB to 500 MB (the reference says 5 GB for the
  initialize call and 500 MB in the specifications; the code refuses over 500 MB).
- *Bluesky*: the existing handle and app password. `getUploadLimits` is checked first (the daily quota is a "try again later", not a
  failure), then `com.atproto.server.getServiceAuth` for the account's PDS (`lxm com.atproto.repo.uploadBlob`), `uploadVideo` on
  `video.bsky.app`, `getJobStatus` until `JOB_STATE_COMPLETED`, then the post with `app.bsky.embed.video`. Unverified: that an app
  password session may mint those service tokens; if Bluesky refuses, the share fails with that message.
- *TikTok*: see below.

**TikTok.** TikTok needs a developer app (developers.tiktok.com), not pasted tokens.
1. Create the app with **Login Kit** and the **Content Posting API** (Direct Post), scopes `user.info.basic` and `video.publish`;
   redirect URI exactly `https://<your host>/api/platform/social/tiktok/callback`; verify your domain (and the video URL prefix
   `https://<your host>/api/public/video-media/`) in the app, because TikTok only pulls videos from verified prefixes.
2. Set `AOM_TIKTOK_CLIENT_KEY` and `AOM_TIKTOK_CLIENT_SECRET` on the server and the worker, then press **Connect TikTok** in
   Social sharing (`POST /api/platform/social/tiktok/connect` needs a fresh "Confirm it's you" and returns `{ url }`, the TikTok
   address the page then opens; the state is kept on the server for 10 minutes, bound to this session and that proof;
   `/callback` checks it, swaps the code, stores the tokens encrypted and the account's `open_id`, and checks the creator info).
   The access token (24 hours) is renewed before it ends; TikTok may send a new refresh token (valid 365 days) with every renewal and
   the newest is always kept. Reconnect within a year of the last use.
3. **Audit.** Until TikTok audits the app every post must be private (`SELF_ONLY`; TikTok answers
   `unaudited_client_can_only_post_to_private_accounts` otherwise). The setting `tiktokAudited` (default false, a tick in the
   TikTok row of Social sharing, `PATCH /api/platform/video/settings`) says the audit passed. While it is false the creator-info
   route offers only `SELF_ONLY`, scheduling a public TikTok post is `400 tiktok_not_audited` and the worker refuses one. TikTok's
   guidelines also list "internal or test tools for posting to your own accounts" as not allowed: confirm with TikTok before
   applying for the audit.
4. **Every TikTok post needs the owner's choices**: scheduling a Short that goes to TikTok (including when TikTok is only the
   schedule's default) without `destinationOptions.tiktok` is `400 tiktok_options_required`; the options carry the privacy (no
   default, one of the creator's `privacy_level_options`), comment/duet/stitch (off unless ticked), the commercial-content
   disclosure and the consent tick. At the slot the worker asks TikTok for the creator info again and never sends a privacy level
   or a duration TikTok does not allow.
5. `GET /api/platform/social/tiktok/creator-info` (super admin) returns `{ nickname, username, avatarUrl, privacyLevelOptions,
   commentDisabled, duetDisabled, stitchDisabled, maxVideoPostDurationSec, canPost, audited }`; `400 tiktok_not_configured`,
   `404 tiktok_not_connected`, `409 tiktok_reconnect`.
The video is posted with `PULL_FROM_URL`: TikTok downloads it from the signed media URL below. Public posts are checked by TikTok
first (minutes to hours): the share stays `pending` ("TikTok is still processing the video") until TikTok reports
`PUBLISH_COMPLETE`.

**The signed media URL.** `GET /api/public/video-media/{renderId}/{exp}/{sig}/video.mp4` serves the rendered MP4 of an approved
post to whoever holds a valid link: `sig` = base64url HMAC-SHA256 (a key derived from `AOM_SECRET_KEY`) of
`video-media|{renderId}|{exp}`, `exp` = Unix seconds and at most 2 hours ahead (links are made for 90 minutes), compared in
constant time. Anything else (wrong or expired signature, a link that would live over 2 hours, a purged render, a post that is not
approved, a missing file) is the same `404`. It supports `Range` and `HEAD`, never redirects, sends `Cache-Control: no-store` and
`X-Robots-Tag: noindex`, and logs every fetch (render id, outcome, address, user agent, range). The app must be able to read the
video volume (read-only is fine) and `AOM_PUBLIC_ORIGIN` must be the public HTTPS origin.

**The one gate: the script.** Nothing is rendered when a script is submitted or edited. The super admin reads the script and
the metadata, edits what is wrong (a change to the script, title, description or hashtags is a new revision; tags and privacy
change in place) and **schedules** it: `POST /posts/{id}/schedule` is approve + slot in one atomic append (`VideoPostApproved` and
`VideoPostScheduled`); `/approve` is the same call without options. No `slotAt` gives the next free slot of the format (at least 3
hours ahead for a video, 1 hour for a Short, 30 minutes when the current revision already has a rendered preview); a Short that
belongs to a long video (`parentId`) gets the first free Short slot at or after the long video's slot. A `slotAt` must be one of
the schedule's slots and free (`409 not_a_slot`, `409 slot_taken`, `409 slot_too_soon`). `mode: "now"` publishes as soon as
rendered (Shorts, and long videos whose privacy is public; `400 mode_not_allowed`). `destinations` (default: the schedule's) and
per-destination `captions` `{ <destination>: { text, tags } }` are stored with the slot. `409 no_channel` when YouTube is a
destination and no channel exists; `409 no_slots` when the schedule has no days for the format. `POST /posts/{id}/unschedule`
takes a post back to review, `POST /posts/{id}/move` `{ slotAt }` to another free slot and `POST /posts/{id}/swap` `{ withId }`
trades the slots of two posts of one format; all three are refused with `409 already_started` once a destination has the video
or is posting it. Settings changes never move a scheduled post silently: the status counts them in `offSchedule` and
`POST /api/platform/video/reflow` (the Re-flow button) puts every scheduled post that has not started onto the current slots, in
order, one `VideoPostScheduled` with reason `reflow` per post that moves (`{ moved }`). `destinationOptions` `{ tiktok: { privacy,
allowComment, allowDuet, allowStitch, commercial: { on, yourBrand, brandedContent }, consent: true } }` carries the owner's
TikTok choices (privacy has no default; branded content cannot be private; only valid for a post that goes to TikTok); it is
stored in the event and in `video_posts.destination_options` and kept through moves. A post the system slipped to a later slot
shows `slippedAt` until it is moved again.

**Render timing.** Scheduling queues the render of the post's revision with `not_before` = slot minus `renderLeadHours` (at once
for "now"). The worker claims a render only when its post is approved and `not_before` has passed, or when it is an explicit
preview; one at a time, a lease of 40 minutes, 3 attempts, output at most 10 minutes for a video and 3 for a Short. A failed or
purged render of the same revision is queued again at scheduling without counting as a new render. **Preview render**
(`POST /posts/{id}/preview`, a script in review): renders the current revision at once; it counts toward the 3 renders a post may
use (`409 render_limit`) and is reused as the final render when the script is unchanged at scheduling. A post in review that has
no preview takes no disk at all. If a scheduled post is still not rendered 30 minutes before its slot it slips to the next free
slot of its format (`VideoPostScheduled` reason `slipped`, by `system`; other posts stay; a post that started never moves) and
the super admins are mailed. They are also mailed once when the render worker is offline and a render has not started 24 hours
(Shorts: 12) before the slot, when a render failed for good 6 hours before, and 24 hours before a slot nobody holds while
scripts wait in review. These checks are database work only and also run in the app, so a dead render worker is reported.

**The upload** (worker). As soon as a post is rendered. One upload runs at a time, and none while a video YouTube kept private
waits for the owner (there is no limit of one a day: the schedule decides when a video is public). A `public` video is uploaded as
`private` with `publishAt` = its slot; when the slot is less than two minutes away, or the mode is `now`, it is uploaded public
at once. `unlisted` and `private` are set at once. Fields: `categoryId` `28`, `defaultLanguage` and
`defaultAudioLanguage` `en`, `selfDeclaredMadeForKids` false, `containsSyntheticMedia` false (the description says "Narrated
with a synthetic voice."). Steps: resumable `videos.insert` (resumed after a 5xx or a dropped connection; the session is kept
in `detail`, so a crash never uploads twice), `thumbnails.set` (long videos: the generated `thumb.jpg` when the render made one, else the
template `thumb.png`; a 403 is skipped with a warning and one Desk notice per channel, closed by the next thumbnail that is
set), `captions.insert` (the WebVTT), `playlistItems.insert` (the playlist of the kind, if set), then `videos.list`
to read back what YouTube did: a video that stayed private although another privacy was asked for and carries no `publishAt`
is `locked_private` (YouTube locks videos of unaudited API projects): the owner is mailed the audit form
(https://support.google.com/youtube/contact/yt_api_form), uploads pause until `resolve-locked`. Failures retry after 1, 5, 30
and 120 minutes (network, 429, 5xx, quota), anything else is final. Only the token endpoint's `invalid_grant` pauses the
channel (`needs_reconnect`, one mail); a 401 from an API call mints a new access token and repeats the call once; a refused
OAuth client (`invalid_client`) is a configuration error mailed once, without a reconnect; a 403 is a refused step (a
thumbnail becomes a warning) or a failed upload, never a reconnect. An upload session that died (404/410) is not blindly
restarted: the channel's newest uploads are searched for the title first, so a video that did finish is adopted, not duplicated.
A video uploaded as `public` is scheduled (private with `publishAt`); once the slot has passed the worker looks at it (every
30 minutes at most): public is confirmed and the article or release page may embed it, still private makes it `locked_private`
(mail, uploads pause). The worker's heartbeat is renewed after every uploaded chunk.

**Storage.** Thumbnails, captions, scripts, descriptions and render logs are kept for good; the MP4 is removed when it is no
longer needed: once every destination is `sent` or `skipped` (at least one `sent`) and YouTube confirmed the video public or the
slot is 6 hours past; 3 days after a destination failed (a retry then renders the same revision again, `retry-upload`); one day
after a post was rejected or a revision was superseded; 7 days after the last activity for a preview of a script in review. A
library video's file is the recorded help video and is never touched. `AOM_VIDEO_MAX_BYTES` (default 5 GB) is a hard budget:
no render starts while the rendered videos on disk plus 300 MB would pass it, and the owner is mailed once a day.

**Library.** `POST /api/platform/video/library/import` makes a `tutorial` / `lib:<slug>` draft of each recorded help video that
is not imported: nothing is rendered, the metadata is a plain default to edit, chapters come from the video's JSON. The app
image has no MP4s (they live in the media image and in the video worker's `/opt/media-videos`), so the app lists and imports
from a small manifest generated at build from `media/videos/*.json` (`dist/video-library.json`, see
`scripts/build-library-manifest.mjs`; `AOM_VIDEO_LIBRARY_MANIFEST` points at another one, and a checkout with `media/videos` is
read directly). The render row stores the marker `lib:<slug>` and the WORKER resolves it to the recorded MP4 and VTT in its
own media folder (`AOM_MEDIA_VIDEOS_DIR`) or, with `AOM_MEDIA_URL` set on the publish worker, downloads them from the media
service for the upload (docs/VIDEO-RENDERER.md, "Help videos on the publish worker"); the review page plays it from the media service (`/videos/<slug>.mp4`). Script
validation of clip scenes uses the same catalog; a server with no catalog at all refuses a script with clips
(`409 no_media_catalog`). Cleanup never touches these files.

**Video topics** (like Blog Topics): ideas for new showcase videos ("awesome things you can do with Guildwise HQ"). Core stores
them and accepts the script; the hosting business's writer generates it (a remix: new narration over clips of the help videos
and scene cards).

**Cross-post.** A tutorial that is on YouTube can be announced on the other networks: `POST /api/platform/video/posts/{id}/crosspost`
makes a draft `social_posts` row of kind `video` (ref = the video post id) whose link is the YouTube URL; edit and approve it
with the social post routes (`/api/platform/social/posts/{id}`), separately from the video. Articles, releases and Shorts are
not cross-posted. Embeds: `/blog/<slug>` and `/releases/<version>` show the video (`youtube-nocookie.com`) once it is visible.

Routes (all `/api/platform/video`, session cookie, platform accounts only):

| Call | Does |
|---|---|
| `GET /` `?status=` | posts with their render, upload, slot and phase, plus the status (worker heartbeat and worker versions against `serverVersion`, channel, capacity with backlog, next slot per format, storage, locked count) |
| `GET /status`, `GET/PATCH /settings` | the status; the `videoPosts` setting |
| `POST /posts` `{ kind, format, ref, script, parentId? }` | add a script by hand (`201`; `200` and the existing post when there is one) |
| `GET /posts/{id}`, `PATCH /posts/{id}` | one post; edit `{ script?, meta?, privacy? }` |
| `POST /posts/{id}/schedule` `{ slotAt?, mode?, destinations?, captions? }`, `/approve` | schedule = approve + slot; nothing renders before |
| `POST /posts/{id}/unschedule` `{ reason? }`, `/move` `{ slotAt }`, `/swap` `{ withId }` | back to review; another free slot; trade slots (`409 already_started` once a destination has the video) |
| `POST /posts/{id}/preview` | a preview render of the script in review (uses one of the 3 renders) |
| `GET /slots` `?format=&count=` | the next slots of a format and who holds each |
| `POST /posts/{id}/reject` `{ reason }` | turn it down; `409` once approved |
| `POST /posts/{id}/retry-render`, `/retry-upload`, `/resolve-locked`, `/crosspost` | try a failed render or upload again; continue after a locked upload; start the cross-post |
| `GET /posts/{id}/files/{name}` `?revision=` | `video.mp4`, `short.mp4`, `captions.vtt`, `captions.srt`, `thumb.png`, `script.json`, `render.log`, `description.txt`; Range, `Cache-Control: no-store` |
| `GET /library`, `POST /library/import` `{ slugs? }` | the help videos; import them |
| `GET/POST /topics`, `POST /topics/{id}/reject`, `/move` | the Video topics list |
| `GET /needing` | articles and releases of the last 7 days without a video |

**For a hosting business's writer** (exported from the server, no route; `ctx` is the server context):

- `submitVideoPost(ctx, { kind, format, ref, script, parentId? }, origin, status)` in `commands/video-posts.ts` returns
  `{ post, created }`. Idempotent per `(kind, ref, format)`; `origin` `{ system: 'blog-writer' }`, `status` `'in_review'`. It validates
  the script (`VideoScriptSchema` and `videoScriptIssues`), needs `videoPosts.enabled` (`503 video_disabled`), applies the kind
  switches and the backlog guard to a system origin, renders nothing, and for a `tutorial` whose `ref` is a Video topic id marks the topic drafted.
- `articlesNeedingVideo(ctx, maxAgeDays = 7)`: published, non-launch articles published after the channel was connected, without a
  long video; returns `{ slug, title, summary, tags, publishedAt, content }[]`. `releasesNeedingVideo(ctx, maxAgeDays = 7)`
  returns `Release[]` (use `whatsNewFor`/`loadReleases` for the content and `SECTION_VIDEOS` help anchors for clips). Both return `[]`
  unless videos are active (enabled and channel ok) and the kind is on.
- `claimVideoTopic(ctx)` returns the oldest queued `VideoTopic` (now `writing`) or `null` (also when videos are not active or
  tutorials are off); `releaseVideoTopic(ctx, topicId, reason?)` when the run failed (back to the queue; rejected after two takes);
  `queueVideoTopic(ctx, { title, brief? }, 'writer')` to propose a topic.
- `videoSettings(ctx)`, `videoActive(ctx)`, `videoStatus(ctx)` and `videoCapacity(ctx)`, which returns
  `{ long, short }` of `{ used, limit, backlog, backlogLimit }`: draft a format only while `used < limit` and
  `backlog < backlogLimit` (`submitVideoPost` enforces both for a system origin). `nextFreeSlotOf(ctx, format)` is the next free slot
  and `scheduleVideoPost` / `unscheduleVideoPost` / `moveVideoPost` / `swapVideoPosts` / `previewVideoPost` are the commands behind the routes.
  The pure slot arithmetic is in `@aom/shared`: `zonedWallToUtc`, `slotsFrom`, `nextFreeSlot`, `isScheduleSlot`, `defaultSchedule`,
  `resolveSchedule`, `weeklyLimit`, `backlogLimit`, `VIDEO_CAPTION_LIMITS`, `composeCaption(destination, text, tags, link)`.
- `clipCatalogForPrompt(loadClipCatalog())` in `video/clips.ts`: the clips a script may use (`{ slug, chapter, title, t0, t1 }[]`; a
  server without `media/videos` has an empty catalog and skips the clip-slug check, the worker checks again).
- `VideoScriptSchema`, `parseVideoScript`, `NARRATION_STYLE`, `VIDEO_LIMITS` from `@aom/shared`. The web app has a `VideoDrafter`
  extension slot (`{ kind, ref, onDone }`) next to articles, releases and queued topics without a video.

**Privacy policy text** for the YouTube API Services (put it in your privacy policy and link it from the OAuth consent screen):

> Guildwise HQ uses YouTube API Services to upload videos that the channel owner has approved to the owner's own YouTube channel.
> By using these features you agree to be bound by the [YouTube Terms of Service](https://www.youtube.com/t/terms) and the
> [Google Privacy Policy](http://www.google.com/policies/privacy). We store an OAuth refresh token for the channel, encrypted
> at rest, and use it only to upload and describe the owner's own videos (scope `youtube.force-ssl`) and to read back their status. We collect no
> data about YouTube viewers. The owner can revoke access at any time in the
> [Google security settings](https://security.google.com/settings/security/permissions) and by disconnecting the channel in
> Guildwise HQ, which deletes the stored token.

### Video script: the thumbnail title

A video script may carry `thumbnailTitle` (optional, at most 5 words and 40 characters): the short title on the generated
thumbnail of a long video. Without it the thumbnail shows the title when it has at most 5 words, else its first whole words
(a trailing filler word such as "the" or "for" is dropped; a word is never cut). The generated thumbnail is made only for an
article video whose blog post has a generated picture; every other video keeps the plain thumbnail.
