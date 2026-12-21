# GWP-388 PR review output: advisory COMMENT-only reviews, "Worth a second look", neutral summary, follow-up rounds

Design report. Base commit `ae0393009`. Repository: GuildwiseHQ only.

## 1. The question

The PR reviewer must stay advisory. It must never approve, never request changes and never set a status. Each finding gets a
`secondOpinion` flag and a one-sentence reason. The review opens with a short, neutral summary: what the change does, what
was checked, "Worth a second look", then counts per kind. Ordinary findings follow, grouped by kind. A merged commit range
with no pull request is posted as a commit comment. When the reviewer runs again after new commits, it reviews only those
commits, marks fixed findings, does not post open ones again, and is idempotent on an unchanged head.

Out of scope here: how reviews are started by journeys, workflows, webhooks or polling (GWP-390), and per-repository
settings or REVIEW.md (GWP-389).

## 2. Findings (what the code does today)

| Area | Today | File |
|---|---|---|
| Review event | Hard-coded `event: 'COMMENT' as const` in two object literals (the first post and the 422 fallback). No other endpoint writes to GitHub. Nothing in the type system or at runtime *refuses* another event. | `apps/runner/src/review/review-poster.ts:84,107` |
| Status / check runs | The reviewer never calls `/statuses` or `/check-runs`. The only commit status in the product is the hard size check (`repo.commit_status`, GWP-211). That is a separate command and stays as it is. | `apps/runner/src/forge/*` |
| Finding shape | `ReviewerFindingSchema = {path, line, severity, title, body}`, `PrReviewFindingSchema` adds `anchored`. **No kind, no secondOpinion.** | `packages/shared/src/review/pr-review.ts:155-173` |
| Finding kinds | **Missing in this repo.** `grep` finds no `bloat`/`criteria`/`scope` kind anywhere in `apps` or `packages`. The "first slice" card this one depends on has not landed in `development`. `aom card facts` lists no dependency, so the card is not blocked. | n/a |
| Summary | The model writes 1–2 sentences. For a single reviewer, the server sends that sentence as the review body plus the marker. For a pair: `Automated review: N findings posted.` | `apps/server/src/commands/pr-review-runs.ts:180-220,419-424` |
| Finding text | `[severity] title`, then the body. Inline when anchored, otherwise in the review body. | same, `buildReviewPost` |
| Marker / idempotency | `prReviewMarker(runId)` = `<!-- review-run:<roundId> -->` at the end of the body. `findByMarker` reads `GET pulls/{n}/reviews?per_page=100` (one page only). | `pr-review.ts:268`, `post.ts`, `review-poster.ts:131` |
| Re-review of a PR | **Impossible today.** `startPrReviewRound` and `manualReviewAction` refuse every PR whose `review_state` is not `not_reviewed`. The poll never notices a new head on a reviewed PR; it only follows `changedLines`. | `pr-review-rounds.ts:135`, `review/manual-action.ts:21`, `pr-only.ts:262-277` |
| Diff | `git diff refs/review/base...HEAD` in the read-only checkout, fetched from `refs/pull/N/head`. | `run.ts:gitDiff`, `review-checkout.ts` |
| Redaction | `redactSecrets` covers **error texts only** (the host's answer, fetch errors). Posted summary and finding bodies are **not** redacted today. | `review-poster.ts` |
| Cap | `applyFindingsCap` sorts by severity, then by reviewer order. It runs once per run and again over the merged round. | `findings.ts`, `pr-review-runs.ts:557,387` |
| Read model | `PostedFindingDto` (`shared/review/marks.ts`), `HeldBackFindingDto` (`findings.ts`); web `PostedFindings.tsx`, `HeldBackFindings.tsx`. | |

### GitHub API facts (from the fine-grained token permission table, docs.github.com)

The reviewer token is documented as *Pull requests read+write, Contents read, Metadata read*
(`reviewer-token-cli.ts:50`). Every call below fits within it, so **no new credential and no wider scope** are needed:

| Call | Permission needed |
|---|---|
| `POST /repos/{o}/{r}/pulls/{n}/reviews` (today) | Pull requests: write |
| `GET /repos/{o}/{r}/pulls/{n}/comments` (map finding → comment id, read replies) | Pull requests: read |
| `PATCH /repos/{o}/{r}/pulls/comments/{id}` (mark an earlier finding fixed) | Pull requests: write |
| `POST /repos/{o}/{r}/pulls/{n}/comments/{id}/replies` (not used, see 4.6) | Pull requests: write |
| `POST /repos/{o}/{r}/commits/{sha}/comments` (commit comment) | **Contents: read** (GitHub quirk) |
| `GET /repos/{o}/{r}/commits/{sha}/comments` (idempotency for commit comments) | Metadata: read |
| `PATCH /repos/{o}/{r}/comments/{id}` (edit a commit comment) | Contents: **write**, so **never call it** |

Apps on "post as" use installation tokens with the app's permissions, which already include pull requests write.

## 3. Options and decisions

### 3.1 Finding kinds (the dependency is missing)
- **A. Block on the first-slice card.** There is no card ref to block on (facts: no dependencies, all merged), and nothing
  else in this card can start without kinds.
- **B. Add the kind enum here (recommended).** `REVIEW_FINDING_KINDS = ['defect','criteria','scope','bloat','test']`.
  The enum is optional on the wire and defaults to `defect`, so old events, the replay and the benchmark are unaffected. If
  the first slice lands first with the same enum, the builder reuses it and skips the duplicate. `criteria` only applies when
  acceptance criteria are given. PR-only reviews have none today, so the reviewer is told not to use it unless criteria are in
  the prompt.

### 3.2 Who decides `secondOpinion`
- Model only: cheap, but not deterministic, so AC2 cannot be tested.
- Path rules only: noisy, and blind to "unsure".
- **Both (recommended).** The model sets `secondOpinion`, `secondOpinionArea` and `secondOpinionReason`. The runner then
  applies a small **deterministic floor** for areas it can see structurally (migrations, large deletions, clear auth, money
  and secret paths), and fills in a templated one-sentence reason when the model flagged a finding but gave no reason. The
  floor never clears a flag the model set.

### 3.3 Summary rendering
The model supplies only "what the change does" (and the follow-up delta note). **Everything else is rendered
deterministically** by one pure shared function, so order, counts and neutrality can be tested and do not drift with the
model.

### 3.4 Follow-up round: who says "fixed"
- Diff heuristics (the finding's line was touched): wrong both ways.
- **The reviewer model (recommended).** The run gets the earlier *open* findings as `E1..En` and answers
  `resolved: [{ref, note}]`. Only refs it can map are accepted. The server records them as fixed. Duplicates of open
  findings among the new findings are dropped deterministically (`mergeFindings`-style similarity), so nothing is posted twice
  even when the model repeats itself.

### 3.5 Marking fixed visibly
- Reply on the thread: creates a notification each round, and needs its own idempotency marker.
- GraphQL `resolveReviewThread`: GraphQL client, and the thread may not be the reviewer's to resolve.
- **PATCH the original inline comment (recommended).** The title is struck through and a `Fixed in abc1234: <note>` line is
  added at the top. This is naturally idempotent (skip when already marked) and visible in the PR. Fixed findings that were in
  the review *body* (unanchored) cannot be edited without editing the old review. They are listed under "Closed since the last
  review" in the new summary, as are all fixed findings.

### 3.6 Idempotency on an unchanged head (two layers)
1. **Runner, before any cost:** the run payload carries `previous.headSha`. When `heads().headSha === previous.headSha`,
   `runPrReview` answers the new outcome `unchanged` without a checkout or model call.
2. **Poster, at post time:** besides the round marker, the body carries `<!-- review-head:<sha> -->`. `postPrReview` first looks
   for the round marker (today's resend case), then for the head marker. Either hit gives `alreadyPosted: true` and no new
   review. This reuses `findByMarker` as requirement 6 asks.

## 4. Design

### 4.1 Shared (`packages/shared/src/review/`)

**`pr-review.ts`**
```ts
export const REVIEW_FINDING_KINDS = ['defect', 'criteria', 'scope', 'bloat', 'test'] as const; // order = summary order
export const FindingKindSchema = z.enum(REVIEW_FINDING_KINDS);
export const SECOND_OPINION_AREAS = ['security','data','money','auth','concurrency','migration','large_deletion','unsure'] as const;
export const SecondOpinionAreaSchema = z.enum(SECOND_OPINION_AREAS);

export const ReviewerFindingSchema = z.object({
  path, line, severity, title, body,                       // unchanged
  kind: FindingKindSchema.default('defect'),
  secondOpinion: z.boolean().default(false),
  secondOpinionArea: SecondOpinionAreaSchema.nullable().default(null),
  secondOpinionReason: z.string().max(240).nullable().default(null), // one sentence
}).refine(f => !f.secondOpinion || (f.secondOpinionArea && f.secondOpinionReason), …);

export const ReviewerOutputSchema = z.object({
  summary: z.string().max(2000),
  findings: z.array(ReviewerFindingSchema).max(50),
  /** Follow-up only: earlier findings the new commits fix, by their prompt ref (E1..En). */
  resolved: z.array(z.object({ ref: z.string().regex(/^E\d{1,2}$/), note: z.string().max(300) })).max(50).default([]),
});
```
`prepareOutput` in `run.ts` normalises before validation: an unknown kind becomes `defect`, an unknown area with
`secondOpinion: true` becomes `unsure`, a missing reason is filled from `SECOND_OPINION_REASON[area]`, and the reason is
trimmed to its first sentence. A finding is never dropped.

New **`summary.ts`** (pure, exported from the index):
```ts
export const SECOND_OPINION_REASON: Record<SecondOpinionArea, string>; // e.g. migration: 'Changes a database migration, which is hard to undo.'
export const reviewHeadMarker = (sha: string) => `<!-- review-head:${sha} -->`;
export const reviewFindingMarker = (findingId: string) => `<!-- review-finding:${findingId} -->`;
export function blobUrl(remoteUrlNormalized: string, sha: string, path: string, line: number | null): string | null; // GitHub only, via parseRemote
export function renderReviewSummary(input: {
  whatItDoes: string;                // model summary, first 2 sentences, headings/praise not filtered by regex (instructions do that)
  checked: readonly string[];        // default ['defects','scope','bloat','tests']; GWP-389 will vary it
  followUp?: { sinceSha: string; newCommits: number | null; closed: Array<{title; path; line}>; stillOpen: number; rewritten: boolean };
  findings: Array<{ findingId; kind; severity; title; path; line; anchored; body; secondOpinion; secondOpinionReason; url: string | null }>;
  roundMarker: string; headMarker: string;
}): string;
export function findingCommentBody(f, opts: { findingId }): string; // `**[high · defect] title**` + (second look line) + body + finding marker
export function fixedCommentBody(original: string, sha: string, note: string): string; // idempotent: returns original when already marked
```
The rendered summary has this layout (exact wording is the builder's; the order is the contract):
```
**What this change does:** <1–2 sentences>
**Checked:** defects, scope, bloat, tests.
**Since the last review** (follow-up only): 2 new commits since `abc1234`. 1 earlier finding closed, 2 still open.

#### Worth a second look
- [`src/db/migrate.ts:42`](blob-url) **Title** (defect, high): Changes a database migration, which is hard to undo.
  (or one line: "Nothing needs a second look.")

**Findings by kind:** defect 2 · criteria 0 · scope 1 · bloat 0 · test 1

#### Defect
- [`path:line`](url) **Title** (high)            <- anchored: one line, full text is the inline comment
- `path`: **Title** (medium), then the full body   <- unanchored: full text here
#### Scope … #### Bloat … #### Test …            <- empty kinds omitted

#### Closed since the last review (follow-up only)
- ~~Title~~ (`path:line`): note

<!-- review-run:<roundId> -->
<!-- review-head:<headSha> -->
```
Second-opinion findings appear **only** in the "Worth a second look" section, with their full text inline or in the body as
usual, and are counted in their kind. Counts are posted findings (held-back findings stay out of the post, as today). No praise
and no verdict: the template has no such words. The instructions forbid them in `whatItDoes`, and the renderer cuts it to 400
characters on a sentence boundary and strips markdown headings.

**`findings.ts`**: `applyFindingsCap` keeps the same cap. The sort becomes severity desc, **then `secondOpinion` first**, then
reviewer order. A tie-break only, so a high defect is never displaced by a low "unsure" finding. `HeldBackFindingDtoSchema` gains
`kind`, `secondOpinion` and `secondOpinionReason` (optional on read).

**Wire changes** (`pr-review.ts`, all additive and optional, so an old runner or server ignores or never sends them):
- `PrReviewRunPayloadSchema` gains:
  - `previous?: { roundId, headSha, findings: [{ findingId, ref:'E1'.., path, line, kind, severity, title, body, commentId: number|null }] (max 50) }`
  - `range?: { branch: GitRef, baseSha, headSha }` (commit-range run; GWP-390 sends it, this card only makes the runner able to take it).
  - Gate `previous`/`range` behind a new capability `pr-review-followup:1` so the server never sends them to an old runner.
- `PrReviewRunResultSchema`:
  - `completed` gains `resolved: [{findingId, note}]` (mapped from refs by the runner) and `followUp?: { sinceSha, rewritten: boolean }`.
  - New outcome `{ outcome: 'unchanged', headSha, durationMs }`.
- `PrReviewPostPayloadSchema`:
  - Findings carry `kind`, `secondOpinion` and `secondOpinionReason` inside `ReviewFindingSchema` (also optional). The
    finding comment body is already rendered by the server, so the runner does not need them to post; they are there for tests
    and logs.
  - `headMarker` is required for a `pr-review-followup:1` runner.
  - `fixed: [{ findingId, commentId: number, sha, note }]` (max 50).
  - `target?: { kind: 'commit', sha }`: commit-range posting. When present the poster posts a commit comment on `sha` and
    never touches `/pulls`. `spec.prNumber` is ignored for it. Because `ReviewerRunSpecSchema` is strict with a positive
    `prNumber`, the builder either relaxes `spec` to optional when `target.kind === 'commit'` (a refine) or introduces a
    `PostSpec` union. Pick the union if it stays under ~40 lines.
- `PrReviewPostResultSchema` ok gains `comments?: [{ findingId, commentId }]` and `fixedMarked?: string[]`.
- `PrReviewRunCompleted` event findings gain the optional fields. A new event `PrReviewRunUnchanged`.
  `PrReviewPosted` gains optional `comments` and `fixedFindingIds`. New run state `unchanged` and round state `unchanged`
  are added to the enums.

### 4.2 Runner (`apps/runner/src/review/`)

**`review-poster.ts`: the one GitHub writer**
- `type ReviewEvent = 'COMMENT'` and an exported pure `buildReviewRequest(...)` returning `{ commit_id?, event: ReviewEvent, body, comments }`.
  Both the first request and the 422 fallback go through it. There is no parameter for the event.
- In `send`: a runtime guard for any URL ending `/reviews`. When `body.event !== 'COMMENT'`, throw `ReviewPostError('rejected', 'only comment reviews are posted')` **before** `fetch`.
  A second guard refuses any URL matching `/statuses/` or `/check-runs`. Together they make APPROVE, REQUEST_CHANGES and statuses impossible, not just unused.
- **Redaction:** every outgoing text field (`body`, `comments[].body`, PATCH body, commit-comment body) passes through
  `redactSecrets` in one helper (`outText`) right before `JSON.stringify`. This closes today's gap (see section 2) and covers every posted text.
- New methods (same token, headers, redaction and error mapping as `post`):
  - `listReviewComments(target): Promise<Array<{ id, body, in_reply_to_id, user, html_url }>>`, paged through `Link` with at most 10 pages of 100.
  - `markFixed(target, commentId, sha, note)`: GET the comment, skip it when it is already marked, else PATCH with `fixedCommentBody`.
  - `postCommitComment(target, body)` and `findCommitCommentByMarker(target, marker)`.
  - `findByMarker` gets the same paging (more rounds mean more reviews on a PR).

**`post.ts` `postPrReview`**
1. If `target.kind === 'commit'`: `findCommitCommentByMarker(round marker)` or the head marker, else `postCommitComment`. Done.
2. Else `findByMarker(roundMarker)`, then `findByMarker(headMarker)`. A hit means `alreadyPosted: true`, and steps 4–5 still run (they are idempotent), so a resend after a crash finishes the fixed marks.
3. Else `post` (unchanged single POST, COMMENT).
4. `listReviewComments`, then map `reviewFindingMarker(id)` to the comment id and return `comments`.
5. For each `fixed` entry: `markFixed`. A failure here is logged and reported in `fixedMarked` and **does not fail the post** (the summary already lists the closed findings).

**`run.ts` `runPrReview`**
- After `heads()`: if `payload.previous && heads.headSha === payload.previous.headSha`, return `{ outcome: 'unchanged' }` (no checkout, no model).
- Follow-up: after the checkout, run `git merge-base --is-ancestor <previous.headSha> HEAD` in the checkout.
  `refs/pull/N/head` holds the old head whenever it is an ancestor. Then:
  - When it is an ancestor, the **model diff** is `previous.headSha..HEAD` (written to `pr.diff`, with `changedLines` from the same range for the cap).
    **Anchors stay computed from the full `base...HEAD` diff**, because GitHub accepts inline comments on any line of the PR diff.
  - When it is not (force-push or rebase): full review, `followUp.rewritten = true`. The summary says the history was rewritten and the whole change was reviewed again. Duplicate suppression (4.3) still prevents re-posting open findings.
- Thread context: a new dep `thread?: (payload) => Promise<ThreadEntry[]>`. Production is `listReviewComments` filtered to replies (`in_reply_to_id` ∈ previous comment ids), at most 50 replies of 1,000 characters each. The runner writes `previous-review.md` into the scratch dir: the earlier open findings as `E1..En`, each followed by its replies, all inside `<untrusted>` (the authors' replies are data, not instructions).
- Commit range (`payload.range`): `createReviewCheckout` gains a `range` mode. It fetches `+refs/heads/<branch>` instead of `refs/pull/N/head`, checks that `headSha` is reachable from the fetched tip (`merge-base --is-ancestor`), pins the base, and the diff is `base..head`. GWP-390 starts such runs; here only the runner path and its unit test.
- Map `resolved[].ref` to `findingId`. Unknown refs are dropped with a log line.
- Deterministic second-opinion floor `applySecondOpinionFloor(findings, numstat)`, a new pure function in `packages/shared/src/review/second-opinion.ts` so the server can test it too:
  - `migration`: the path matches `(^|/)migrations?/` or `\.sql$` or `schema\.prisma$`.
  - `large_deletion`: the finding's file has at least 200 removed lines in the reviewed range and removes more lines than it adds.
  - `auth`: a path segment matches `auth|login|logout|session|oauth|sso|permission|rbac|acl|password`.
  - `money`: `billing|payment|invoice|pricing|refund|stripe|wallet|payout`.
  - `security`: `secret|crypto|csrf|sanitiz|redact|sandbox|token`.
  - Only sets the flag when the model did not, with `SECOND_OPINION_REASON[area]`. `data` and `concurrency` are model-only (no reliable path signal); the instructions name them.

**`instructions.ts`**
- `renderReviewerInstructions`: extends the JSON example with `kind`, `secondOpinion`, `secondOpinionArea` and `secondOpinionReason`. Rules:
  - The kinds and their meaning; `criteria` only when criteria are given.
  - Set `secondOpinion` when unsure, or when the finding touches one of the eight areas.
  - The reason is one sentence naming the area or saying what is uncertain.
  - The "Do not guess" line changes to: *if you are not sure, report it with `secondOpinion: true`, area `unsure`*. This is a deliberate behaviour change: unsure findings are now surfaced, not dropped. It is the owner's direction.
  - The summary is neutral: what the change does, no praise, no verdict.
- `renderReviewerPrompt`: an optional follow-up block. It names the range reviewed, points to `previous-review.md`, and asks for `resolved` refs of findings the new commits fix and not to report open earlier findings again.
- Keep the old example parseable: the benchmark (`review-benchmark/*`) and replay parse with `parseReviewerOutput`. The new fields default, so they keep working. Run their unit tests.

**`pr-review-commands.ts`**: wire `thread` (a `GitHubReviewPoster` with the same actor and token resolution as `post`) and announce `pr-review-followup:1`.

### 4.3 Server (`apps/server/src/`)

**Migration `<next>_pr_review_followup.sql`** (next free number after 3056 at build time; projection tables, no FKs, as in the siblings):
```sql
ALTER TABLE pr_review_findings
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'defect',
  ADD COLUMN IF NOT EXISTS second_opinion boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS second_opinion_area text,
  ADD COLUMN IF NOT EXISTS second_opinion_reason text,
  ADD COLUMN IF NOT EXISTS comment_id bigint,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixed')),
  ADD COLUMN IF NOT EXISTS fixed_round_id uuid,
  ADD COLUMN IF NOT EXISTS fixed_at timestamptz,
  ADD COLUMN IF NOT EXISTS fixed_note text;
ALTER TABLE pr_review_rounds
  ADD COLUMN IF NOT EXISTS head_sha text,
  ADD COLUMN IF NOT EXISTS follow_up_of_round_id uuid,
  ADD COLUMN IF NOT EXISTS since_sha text,
  ADD COLUMN IF NOT EXISTS closed_count int;
```
Check the existing CHECK constraints on `pr_review_runs.state` and `pr_review_rounds.state` (migrations 2920/2961) and extend them for `unchanged`.

**`commands/pr-review-rounds.ts` `startPrReviewRound`**
- New input `followUp?: boolean`. Eligibility becomes: `not_reviewed`, **or** `reviewed` with `followUp` and no running round.
- When the PR has a posted round:
  - Load its `head_sha` and every posted finding of the PR with `status='open'` (all rounds, `disposition='posted'`, ordered by round then rank, max 50).
  - Assign refs `E1..En` and put them in `payload.previous`. Only for a workstation with `pr-review-followup:1`; an older runner gets a full review as today.
- `review/manual-action.ts`: new kind `review_again` when `reviewState === 'reviewed'`, the PR is open and there is no running round. The web trigger button shows "Review new commits".
- The automatic "PR updated" trigger is GWP-390. This card only makes a follow-up round *possible* and testable (by hand and by `startPrReviewRound({followUp:true})`).

**`commands/pr-review-runs.ts`**
- `applyPrReviewRunResult`:
  - On `unchanged`: emit `PrReviewRunUnchanged`. The projection sets run and round to `unchanged` and puts `review_state` back to `reviewed`. Nothing is posted. Do not count it against the daily cap; check `pr-review-cap.ts`, which counts rounds by trigger.
  - On `completed`: store the new finding fields.
- `mergeAndPostRound`:
  1. After `mergeFindings`, drop new findings that duplicate an **open earlier** finding: same path, line within `DUPLICATE_LINE_WINDOW` and title similarity, reusing `merge.ts` helpers. They get `disposition 'merged'` and `merged_into` the earlier id, so they are never posted again (AC5).
  2. `applyFindingsCap` as today.
  3. `resolved` from the run(s) becomes `fixed` entries, but only for findings that are open and belong to this PR. Each carries the stored `comment_id` when the finding was inline; findings without one appear only in the summary.
  4. Summary via `renderReviewSummary`, with `followUp` when `previous` was sent.
  5. Each finding body via `findingCommentBody`, with `url` from `blobUrl(remote, headSha, path, line)`.
  6. `headMarker = reviewHeadMarker(headSha)`.
  7. The pair's neutral line (`Automated review: …`) goes away: with a pair the "what it does" is the first reviewer's sentence. Blind marking hides who wrote findings, not the summary sentence. If that is a concern, use the first-sorted reviewer's sentence; record it in the PR.
- `buildReviewPost`: the title prefix `[severity]` moves into `findingCommentBody` as `[severity · kind]`.
- `applyPrReviewPostResult`: `PrReviewPosted` carries `comments` and `fixedFindingIds`. The projection stores `comment_id`, and sets `status='fixed'`, `fixed_round_id`, `fixed_at` and `fixed_note` on the fixed findings. Fixed is recorded when the post succeeded, even if the PATCH mark failed: the summary already says so.
- Read model:
  - `listPrReviews.lastRun` gains `secondOpinionCount`, `closedCount` and `followUp: { sinceSha } | null`.
  - `PostedFindingDto` gains `kind`, `secondOpinion`, `secondOpinionReason`, `status` and `fixedAt`.
  - The posted-findings query returns open and fixed findings of **all** rounds of the PR (today: the latest round). Order: second opinion first, then kind order, then rank.

### 4.4 Web (`apps/web/src/components/pull-requests/`)
- `PostedFindings.tsx`:
  - A "Worth a second look" group first, each item with its reason.
  - Then groups by kind in the fixed order.
  - Fixed findings shown struck through with "Fixed" and the round date. They are still markable (useful or noise), so nothing changes in `FindingMark`.
- `HeldBackFindings.tsx`: shows a kind label and a second-look label.
- `PullRequestsPage.tsx`:
  - The last-run line shows "N to look at twice" and, for a follow-up, "M earlier findings closed".
  - The state `unchanged` reads "No new commits since the last review".
- Tests: extend `pr-finding-mark.test.tsx` and `pr-review-held-back.test.tsx`.

### 4.5 What stays as it is
Findings cap (1 per 100 lines, 1–5), the daily automatic cap, blind marking, the size check and its commit status, the
replay and benchmark paths (offline, never posted), and token handling.

### 4.6 Risks
- **Size.** Shared, runner, server, migration and web: about 900–1,300 changed lines with tests. Risk tier is already large.
  If the builder must cut, the commit-range *run* checkout (`range`) can move to GWP-390. The commit-comment *posting* stays here (AC4).
- **Prompt change.** Changing "leave out unsure findings" to "flag them" raises volume. The cap still bounds posted findings, and the "second opinion first" tie-break keeps high defects in. Note it in the PR so the owner can re-run the seeded benchmark (GWP-319) if wanted.
- **Model-reported `resolved`** may be wrong. The visible mark carries the reviewer's note and the commit, so a human can see why. The earlier finding stays in the read model as fixed with its note.
- **Incremental diff after a merge of the base branch into the PR.** `prev..head` then includes the base-branch changes, which is noise but safe. The rewritten-history fallback covers force-pushes.
- **Head-marker idempotency is per head.** A deliberate "review again on the same head" is refused by design (AC6). The manual action must not offer `review_again` when the last posted round's head equals the PR's known head. The server does not know the head before the run, so the runner's `unchanged` answer is the gate.
- **Old runner, new server:** all new fields are optional and gated by `pr-review-followup:1`. A new runner with an old server gets no `previous`, so it does full reviews as today.
- **`findByMarker` paging:** today it reads only the first 100 reviews. Add paging, or a long-lived PR loses idempotency.

## 5. Acceptance criteria → design

| AC | Where |
|---|---|
| No APPROVE/REQUEST_CHANGES; no status or check run | `ReviewEvent = 'COMMENT'` type, `buildReviewRequest`, runtime guard in `send` (refuses other events and `/statuses`, `/check-runs`). Test: every kind × severity × secondOpinion × anchored/unanchored × 422-fallback mix; assert every captured `/reviews` request has `event: 'COMMENT'`; no captured URL hits statuses or check-runs; a forced non-COMMENT body throws before fetch. |
| secondOpinion with a one-sentence reason | Schema refine, `prepareOutput` normalisation, `applySecondOpinionFloor`, instructions. Tests per area: each of the 8 areas from model output with and without a reason; the floor for migration, large_deletion, auth, money, security paths; never clears a model flag; reason is one sentence. |
| Summary order and counts | `renderReviewSummary`. Test: what it does → checked → Worth a second look (every second-opinion finding with reason and link) → counts per kind → groups defect, criteria, scope, bloat, test; the "Nothing needs a second look." line; empty kinds omitted. |
| Commit comment for a commit range without a PR | `target.kind='commit'` → `postCommitComment` on head sha, same renderer. Test: fetch mock asserts `POST commits/{sha}/comments`, body equals the renderer output, no `/pulls` call; a resend finds the marker and posts nothing. |
| Follow-up round | `previous` payload, incremental diff, `resolved` mapping, duplicate suppression, `fixed` PATCH, follow-up summary. Runner tests (git fixture plus fetch mock): the diff file holds only the new commits; the `rewritten` fallback; `markFixed` PATCHes once and skips when already marked. Server test: open earlier finding plus duplicate new finding → merged, not posted; resolved → `fixed` stored and the summary states "N earlier findings closed". |
| No duplicate on unchanged head | `unchanged` outcome before checkout, plus the head marker in `postPrReview`. Tests: the run with the same head makes no prepare or adapter call; the post with an existing head-marker review makes no POST. Server: `unchanged` stores no post and the state is back to `reviewed`. |
| Secrets redacted in every posted text | `outText` in the poster for every body. Test: a registered secret in the summary, an inline body, the fallback body, the PATCH body and the commit comment is replaced in every captured request. |

Server integration test (asked in the test plan): a run result with second-opinion and fixed findings is stored and returned by
the read model (`listPrReviews`, posted findings, held back). These are server unit tests with the existing test DB harness,
like the other `pr-review-*` server tests. No E2E suites.

## 6. Notes for sibling cards
- **GWP-389** (settings, REVIEW.md): `checked`, the kinds to post and the per-kind cap all plug into `renderReviewSummary` and `applyFindingsCap`, and REVIEW.md into `renderReviewerPrompt`. Build on the enums added here.
- **GWP-390** (step, workflow, triggers): starts commit-range runs with `range` and posts them with `target.kind='commit'`. It also starts follow-up rounds automatically through `startPrReviewRound({ followUp: true })` when the poll or webhook sees a new head on a reviewed PR (today the poll ignores head changes; `OpenChange.headSha` is already in the list).
