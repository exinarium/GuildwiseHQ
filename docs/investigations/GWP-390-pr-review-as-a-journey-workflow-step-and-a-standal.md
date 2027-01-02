# GWP-390: PR review as a journey/workflow step, and a standalone "PR review" workflow with triggers

## Question

How do we (1) offer a "Review on GitHub" step in journeys and in workflows, and (2) run a standalone "PR review"
workflow per configured repository, with these triggers:

- a pull request is opened or updated;
- a merge lands on a chosen branch;
- a schedule;
- a manual run.

Webhooks should pick up changes within seconds. Polling stays as the fallback, every 5 minutes as today. The same
review must never start twice, and the daily automatic-review cap and the review queue must still apply. The review
stays advisory: it always posts as a COMMENT, never sets a status, and a step never fails because of its findings.

First design: the working branch at `69dbb5024`, before GWP-388 and GWP-389 landed. **Revised** at `cfd8efd59`, after
both landed. See "Revision after GWP-388 and GWP-389 landed" at the end. It records which assumptions held, and the
sections it changed are marked *(revised)*.

## Findings in the code

| Area | What is there today | Consequence for this card |
|---|---|---|
| `apps/server/src/commands/pr-only.ts` | Pick-up is polling only. `pollPrOnlyRepos` runs on every scheduler tick (15 s). `requestPrList` throttles each repository to one `repo.list_prs` per `PR_POLL_MS = 5 min` (`force` skips this, but a request already pending for 2 min is still honoured). `applyPrListResult` records **new** PRs (`PrReviewRecorded`, `not_reviewed`), only on `pr_only` repositories, only when opened after `pr_only_since`, and never for card branches. A **known** PR only gets a size update: head moves are not tracked. | Updated PRs are never seen today. Pick-up must compare the head (with the head of the last posted round, which GWP-388 stores). |
| `OpenChangeSchema.headSha` | Optional. The GitHub forge fills it (`headRefOid`, `apps/runner/src/forge/github.ts`). | The poll already gives the head we need for dedupe. |
| `apps/server/src/commands/pr-review-runs.ts` | `dispatchPrReviews` runs every tick. In one transaction per project it takes `prReviewQueue` and starts every `today` item with `startPrReviewRound(trigger:'auto')`. `triggerPrReview` is the manual path: spend owner only, it skips the cap and the concurrency limits, is never counted, and since GWP-388 passes `followUp: true` (a reviewed PR is reviewed again on its new commits only). | A recorded PR starts within about 15 s. The webhook path can therefore reuse the poll and dispatch path and still meet "within a minute". |
| `apps/server/src/commands/pr-review-rounds.ts` | `startPrReviewRound` is "the only place a review starts". It locks the `pr_reviews` row and refuses unless (`review_state='not_reviewed'` or `followUp` on a `reviewed` row) **and** `r.pr_only`. Under `trigger` it checks `mayStart` (auto, first round) or `manualReviewAction` (manual). A follow-up needs a posted previous round (`previousRound`) and a `pr-review-followup:1` workstation. The PR number and base come from the row; the runner reads the head itself. | It still only reviews pull requests on `pr_only` repositories, and it takes no explicit target. This card adds the range subject, relaxes the `pr_only` guard, and adds the trigger sources and the settings check. |
| `apps/server/src/commands/pr-review-cap.ts` | The cap counts `count(DISTINCT pr_review_id)` of runs with `trigger='auto'` for the day. The queue candidates are `listQueueCandidates` (PRs that are `not_reviewed`). | The candidate source must widen to follow-ups, merges, scheduled runs and step requests. The cap must keep counting every non-manual review. |
| `packages/shared/src/review/pr-review.ts` | `PR_REVIEW_TRIGGERS = ['auto','manual']`, stored on rounds and runs and used by the cap query. `PrReviewTriggerRequestSchema` is `{previousRunId?}`. `PrReviewRunPayloadSchema` has `prNumber` positive, `previous?` (follow-up) and **no range field**. `PrReviewPostPayloadSchema` has `target?: {kind:'commit', sha}` (a commit comment, `prNumber` 0). | Keep `trigger` as the **cap class** (auto/manual). Add a separate `source` and `pickup`, so the cap query does not change. The run payload needs a range target (revised). |
| `packages/shared/src/review/repo-settings.ts` (GWP-389) | `PrReviewRepoSettingsSchema`, `PR_REVIEW_REPO_SETTINGS_TODAY` (pullRequest and manual on, `pullRequestBranches: 'any'`), `effectivePrReviewRepoSettings`, `prBranchMatches(setting, base, main)`, `mergeBranchOf(setting, main)`. Server: `loadPrReviewRepoSettings(db, repoId)`, `loadPrReviewSettingsOfPr`, column `project_repos.pr_review_settings`, event `ProjectRepoPrReviewSettingsSet`. Nothing on the server calls `prBranchMatches` or reads `triggers` yet. | `triggerMatches` is this card's. The main branch is `project_repos.main_branch`. |
| `apps/server/src/review/advisory-post.ts`, `apps/runner/src/review/post.ts`, `review-poster.ts` (GWP-388) | `buildCommitRangePost` builds a commit-comment post; the runner posts and finds it by marker. The event is typed `'COMMENT'` only; `send` refuses a non-COMMENT review and any `/statuses`, `/check-runs` or `/commits/<sha>/status` URL. **`buildCommitRangePost` is not called by the server**: a round's end always builds `buildAdvisoryPost` from the `pr_reviews` row. The runner's checkout has no range mode. | Posting a range is ready; running and finishing a range round is this card's (revised). |
| `apps/server/src/webhook-relay/hub.ts`, `route.ts`, `packages/shared/src/relay` | The relay is a **pass-through to a runner**. `/relay/in/<token>` forwards the raw request to the runner that serves the integration. The server stores nothing of the content and checks no signatures; that is the runner's job. `RelayHub.onEvent` only handles membership changes, **not** GitHub events (the card's lead was wrong). Kinds: `whatsapp_cloud, form_webhook, webhook_in, calendar_push, generic`. The runner's `RelayDispatcher` routes by kind. `whatsapp/verify.ts` already verifies `x-hub-signature-256` (HMAC-SHA256), which is the same scheme GitHub uses. | A GitHub webhook can only enter through the relay as a new kind handled on the runner. The runner needs a way to tell the server "something happened on repo X". No such runner-to-server message exists yet. |
| `apps/server/src/scheduler/scheduler.ts` | `TICK_MS = 15 s`. Each pass runs `pollPrOnlyRepos`, then `dispatchPrReviews`, then `sweepStalePrReviewRuns`. | No new timer is needed. |
| `packages/shared/src/journeys/*`, `apps/server/src/journeys/*` | Journey steps are a discriminated union: `workflow`, `wait`, `gate`, `webhook_call`. Non-workflow steps run through `EXECUTORS` (`journeys/executors.ts`). `webhook_call` is the closest model: the executor appends `JourneyWebhookCallStarted`, a row is swept, and the result calls `advanceIn(..., 'done')` or `advanceIn(..., 'cancelled', null, 'failed')`. Handoffs match `on: done/failed/...` (GWP-67 D1). `journey_step_runs.card_id` links a workflow step to its card. | A new `pr_review` step kind fits D1 exactly, with outcomes `done` and `failed`. |
| `cards` | `cards.repo_id`, `base_branch`, `finalize_action` (`merge/pr/push_branch/none`), `finalize_result = {mergeCommit?, prUrl?, pushedBranch?}` (from `CardFinalized`). | "After a merge" in a journey means: the card of the previous workflow step, its repository and its merge commit or PR. |
| `packages/shared/src/workflows/schema.ts` | Stage kind `server` with `ServerStageConfigSchema = {action: enum(['test_deploy'])}`. It is picked up by a server pass (`testDeployPass`: cards `queued` in a server stage) and completed with `StageCompleted`. Finalize always routes to `done`, or to the post-finalize manual QA stages (`finalizeNext` in `qa-flow.ts`). | A card workflow can only review "on GitHub" after Finalize, because before that nothing is on GitHub. The manual QA route (finalize → `qa_steps`/`manual_qa` → done) is the precedent for a post-finalize stage. |
| Schedules (`events/schedule.ts`) | Generic automations: cron, manual, event and webhook triggers with create_card, integration and other actions. | Not used for the standalone workflow. GWP-389 already stores the repository's own triggers (`scheduleCron` preset), so the PR review workflow reads those. |

## Options compared

### O1. How a GitHub webhook reaches the review

| | A. **Relay kind `github_webhook`: the runner turns the delivery into a wake-up hint, and the server polls that repository now** (recommended) | B. Runner parses the delivery and the server trusts its fields (PR number, head, range) | C. A server-side hook endpoint that parses GitHub JSON |
|---|---|---|---|
| Reuses the existing relay | yes | yes | no (the card says "through the existing webhook relay") |
| A forged or replayed delivery can cause | one throttled poll, nothing else | a review of a range chosen by the sender | the same as B |
| Dedupe between webhook and poll | by construction: both go through the one list result, plus a unique pick-up key | needs a key that matches across two different sources | same as B |
| Latency | hint → forced `repo.list_prs` (1–3 s) → recorded → started right away | slightly faster | similar |
| New credentials | none. An optional signing secret for the delivery is held on the runner (not a GitHub credential) | same | a secret on the server |

**Decision: A.** The webhook is only a "look now" signal. The content of every review still comes from the
workstation's own GitHub read (the same as polling today). This also keeps the relay's promise that the server never
sees a provider body.

### O2. Polling when webhooks work

Keep the 5-minute poll **always on**, unchanged. It is the fallback by construction: when deliveries stop, nothing has
to notice before the poll covers the gap. The card asks to keep today's interval, so this adds no cost. The web panel
shows the last webhook delivery per repository, so the owner can see when deliveries stop.

### O3. One queue for every trigger

| | A. **A `pr_review_requests` table: one row per requested review, with a unique dedupe key; the dispatcher starts rows in queue order under the cap** (recommended) | B. Keep the `not_reviewed` PR rows as the only queue and add flags for follow-ups, merges and steps |
|---|---|---|
| Dedupe webhook + poll + manual double-click | one `UNIQUE (dedupe_key)` + `ON CONFLICT DO NOTHING` | spread over several state checks |
| Follow-ups, merges, schedule, step requests | the same row type | each needs its own candidate query |
| Cap and queue order | one place (`prReviewQueue` reads requests) | several |
| Change to existing code | `listQueueCandidates` → requests (PR subjects still pass `mayStart`) | smaller at first, harder later |

**Decision: A.**

### O4. "Review on GitHub" in a card workflow

| | A. **A `server` stage with `action: 'pr_review'`, allowed only as the target of Finalize's `finalized` outcome (the same route manual QA uses)** (recommended) | B. Before Finalize | C. Only through an automation (schedule) action |
|---|---|---|---|
| Something on GitHub to review | yes: the PR (finalize `pr`) or the merge commit (finalize `merge`) | no: the card branch is not pushed, so a commit comment cannot be posted | yes |
| "Can be added to a workflow" (AC2) | yes, in the Workflow builder | yes, but it always fails | not in the workflow |
| Risk | `finalizeNext` gets one more allowed target. Done is reached after the review posts or fails (never blocked by findings) | — | lowest |

**Decision: A.** This is the only placement where the review has a target. It needs finalize routing to be extended
with care. See Risks.

### O5. Where a commit-range review lives *(revised, new)*

GWP-388 left no subject row for ranges: `pr_review_rounds.pr_review_id` is `NOT NULL`, and findings, the round end, the
post builder, the cap (`count(DISTINCT pr_review_id)`) and the page all key on a `pr_reviews` row.

| | A. **A range subject row in `pr_reviews` (`subject_kind = 'commit_range'`)** (recommended) | B. Rounds without a subject (`pr_review_id` nullable, plus `pr_review_rounds.request_id`) |
|---|---|---|
| Rounds, runs, findings, cap, sweep | unchanged; they keep keying on `pr_review_id` | every query that joins `pr_reviews` needs a null branch |
| Places that must now filter on the kind | the PR list, the "closed" sweep of the list result, `mayStart`/size checks, `manualReviewAction` | none, but many more changes elsewhere |
| Page | range reviews can be shown in their own "Merges" group | needs a new read path |

**Decision: A.** It is the smaller change and keeps one round pipeline. The trap is the filter: every query that treats
`pr_reviews` as "open pull requests" must add `subject_kind = 'pull_request'` (see Risks).

## Recommendation and design

### 1. Shared (`packages/shared/src/review/`)

New `review/triggers.ts`, exported from `review/index.ts`:

```ts
/** Where a review request came from (shown on the PR page; not the cap class). */
export const PR_REVIEW_SOURCES = ['pr_opened', 'pr_updated', 'merge', 'schedule', 'manual', 'journey_step', 'workflow_step'] as const;
export type PrReviewSource = (typeof PR_REVIEW_SOURCES)[number];
/** How it was picked up: a webhook hint, the 5-minute poll, or neither (a person, a step, a schedule). */
export const PrReviewPickupSchema = z.enum(['webhook', 'poll', 'direct']);
/** Cap class: every source except a person's manual run counts toward the daily cap. */
export const capClassOf = (s: PrReviewSource): PrReviewTrigger => (s === 'manual' ? 'manual' : 'auto');

/** What a request reviews. */
export const PrReviewTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pull_request'), prNumber: z.number().int().positive(), headSha: Sha40 }),
  /** A merge (or a scheduled range) on `branch`: base..head; the merge's PR when the git host links one. */
  z.object({ kind: z.literal('commit_range'), branch: GitRefSchema, baseSha: Sha40.nullable(), headSha: Sha40,
             mergedPr: z.number().int().positive().nullable() }),   // baseSha null: the first parent of head (runner resolves)
]);

/** The one dedupe rule (card: repository + PR/commit range + head). */
export function reviewDedupeKey(repoId: string, t: PrReviewTarget): string {
  return t.kind === 'pull_request' ? `${repoId}:pr:${t.prNumber}:${t.headSha}`
                                   : `${repoId}:range:${t.branch}:${t.headSha}`;   // a later poll's wider base..head with the same head is the same review
}

/** Does this event start anything under these settings? Pure; one test table per trigger. (revised: GWP-389 names) */
export function triggerMatches(
  s: PrReviewRepoSettings,               // effectivePrReviewRepoSettings(stored), GWP-389
  ev: { source: PrReviewSource; baseBranch?: string; branch?: string },
  mainBranch: string | null,             // project_repos.main_branch ?? the project's working branch
): boolean {
  switch (ev.source) {
    case 'pr_opened': case 'pr_updated':
      if (!s.triggers.pullRequest) return false;
      if (s.pullRequestBranches === 'default' && mainBranch === null) return false;
      return prBranchMatches(s.pullRequestBranches, ev.baseBranch!, mainBranch ?? '');
    case 'merge':    return s.triggers.merge && mainBranch !== null && ev.branch === mergeBranchOf(s.mergeBranch, mainBranch);
    case 'schedule': return s.triggers.schedule && !!s.scheduleCron;
    case 'manual':   return s.triggers.manual;
    case 'journey_step': case 'workflow_step': return true;   // the step is the explicit request; settings still give kinds/caps/model
  }
}
```

(`'default'` with no known main branch matches nothing, for pull requests and for merges.)

`pr-review.ts` changes:
- `PrReviewDtoSchema.lastRun` gets `source: PrReviewSourceSchema.optional()` and `pickup: PrReviewPickupSchema.optional()`.
  The PR page shows "Opened (webhook)", "Updated (poll)" and so on.
- `PrReviewTriggerRequestSchema` is unchanged. A manual run on a reviewed PR is already a follow-up (`triggerPrReview`
  passes `followUp: true`, GWP-388).
- *(revised)* `PrReviewRunPayloadSchema` gets
  `range: z.object({ branch: GitRefSchema, baseSha: Sha40.nullable(), headSha: Sha40 }).strict().optional()`, and
  `prNumber` becomes `z.number().int().nonnegative()` with a refine: `prNumber === 0` exactly when `range` is set. It
  is sent only to runners that announce the new `PR_REVIEW_RANGE_CAPABILITY = 'pr-review-range:1'` (the payload is
  strict, so an older runner would refuse it). `ReviewerRunSpecSchema.prNumber` gets the same widening (or the runner
  builds its spec with the range instead of a PR number; the builder picks the smaller change).
- `OpenChangeSchema` is unchanged. `RepoListPrsResultSchema` (ok branch) gets
  `branches: z.array(z.object({ name: GitRefSchema, headSha: Sha40, mergedPr: z.number().int().positive().nullable() })).max(10).optional()`.
- `RepoListPrsPayloadSchema` gets `branches: z.array(GitRefSchema).max(10).optional()`. It is sent only to runners
  that announce the new capability `PR_LIST_CAPABILITY_2 = 'pr-list:2'`. The schema is not strict, so an older runner
  ignores the field. An older runner still lists PRs, but its merges are not detected by polling.
- Relay: `RELAY_KINDS` gets `'github_webhook'`. Protocol (`protocol/runner.ts`) gets a runner-to-server message:

```ts
export const RelayForgeHintSchema = msg('relay.forge_hint', {
  integrationId: z.uuid(),
  provider: z.literal('github'),
  event: z.enum(['pull_request', 'push', 'ping']),
  /** `owner/name` exactly as the delivery says; the server maps it, never trusts it for content. */
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
  /** push only: the branch (refs/heads/ stripped). */
  branch: GitRefSchema.optional(),
  deliveryId: z.string().max(80).optional(),
});
```

Announce `RELAY_FORGE_HINT_FEATURE = 'relay-forge-hint:1'` in `welcome.features` (the same pattern as `RELAY_FEATURE`).
The runner sends hints only to a server that announces it.

Journey step (`journeys/steps-wait.ts`, added to `JourneyStepSchema`):

```ts
export const JourneyPrReviewStepSchema = z.object({
  ...StepBase,
  kind: z.literal('pr_review'),        // label in the designer: "Review on GitHub"
  /** What to review. previous_card: the change of the card the last workflow step ended with (its PR, or its merge
   *  commit against the first parent). branch: the latest merge on `branch` of `repoId` (head^1..head). */
  source: z.discriminatedUnion('from', [
    z.object({ from: z.literal('previous_card') }),
    z.object({ from: z.literal('branch'), repoId: z.uuid().nullable(), branch: GitRefSchema.nullable() }),
  ]).default({ from: 'previous_card' }),
});
```

- `steps-validate.ts`: `branch` needs `repoId` and `branch` (a template may hold nulls; validation refuses them).
  `previous_card` needs a `workflow` step that can reach this step. Handoff `on` values offered: `done` and `failed`
  (the same as `webhook_call`, GWP-67 D1). `server_step_cycle` covers loops.

Workflow stage (`workflows/schema.ts`):
- `ServerStageConfigSchema.action` becomes `z.enum(['test_deploy', 'pr_review'])`.
- `workflows/validate.ts`: a `pr_review` stage is valid only as the `to` of the `finalize` stage's `finalized`
  outcome. Its outcomes are `posted` (success) and `not_posted` (failure). Both must lead to `done`, or to the QA
  stages when they exist (it never blocks).
- `CardFinalized.toStage` (`events/card.ts`): widen the enum to also accept a `pr_review` stage id. Use
  `z.string().min(1)` (lenient: old events still parse).

### 2. Server

**Migration** `apps/server/migrations/<next free>_pr_review_triggers.sql` *(revised)*. `3057` is taken by GWP-388's
`3057_pr_review_followup.sql`, and the highest number on the branch is now `3060`, so use `3061` or the next free
number at build time.

```sql
-- One row per requested review (any trigger). The unique key is the dedupe rule: repository + PR/range + head.
CREATE TABLE IF NOT EXISTS pr_review_requests (
  id            uuid PRIMARY KEY,
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  project_repo_id uuid NOT NULL REFERENCES project_repos(id) ON DELETE CASCADE,
  pr_review_id  uuid REFERENCES pr_reviews(id) ON DELETE CASCADE,   -- the subject row (a PR, or a range subject, see O5)
  dedupe_key    text NOT NULL UNIQUE,
  source        text NOT NULL,             -- PR_REVIEW_SOURCES
  pickup        text NOT NULL,             -- webhook | poll | direct
  cap_class     text NOT NULL,             -- auto | manual (cap)
  follow_up     boolean NOT NULL DEFAULT false,
  target        jsonb NOT NULL,            -- PrReviewTarget
  state         text NOT NULL DEFAULT 'queued',  -- queued | started | skipped | posted | failed
  reason        text,                      -- skipped/failed: why (shown; never secret)
  round_id      uuid,
  journey_instance_id uuid, journey_visit int, card_id uuid,  -- the step that waits for it, if any
  requested_at  timestamptz NOT NULL, started_at timestamptz, ended_at timestamptz
);
CREATE INDEX IF NOT EXISTS pr_review_requests_queued ON pr_review_requests (project_id, requested_at) WHERE state='queued';
CREATE INDEX IF NOT EXISTS pr_review_requests_round ON pr_review_requests (round_id);
-- (revised) A range subject: a merged or scheduled commit range reviewed like a pull request (O5).
ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS subject_kind text NOT NULL DEFAULT 'pull_request'
  CHECK (subject_kind IN ('pull_request', 'commit_range'));
ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS range_base_sha text;   -- null: first parent of head
ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS range_head_sha text;
-- The branch heads seen by the merge trigger and the schedule.
CREATE TABLE IF NOT EXISTS pr_review_branch_heads (
  project_repo_id uuid NOT NULL REFERENCES project_repos(id) ON DELETE CASCADE,
  branch text NOT NULL, head_sha text NOT NULL, seen_at timestamptz NOT NULL,
  last_scheduled_head text, last_scheduled_at timestamptz,
  PRIMARY KEY (project_repo_id, branch)
);
-- When the PR trigger was turned on for a non-PR-only repository (older PRs are not reviewed); webhook health.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_since timestamptz;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS pr_review_webhook_at timestamptz;
ALTER TABLE pr_review_rounds ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE pr_review_rounds ADD COLUMN IF NOT EXISTS pickup text;
```

*(revised)* `pr_reviews.head_sha` and the `PrReviewHeadSeen` event from the first design are dropped.
GWP-388 stores the head of every round (`pr_review_rounds.head_sha`, read by `previousRound`), and the unique
dedupe key stops a second request for the same head. Together they cover "a head move after a posted round".

A range subject row: `change_id = 'range:<branch>:<headSha>'` (unique per repository through `pr_reviews_repo_change`),
`head_branch = base_branch = <branch>`, `url` = the commit URL of the head, `title` = "Merge into <branch>:
abc1234..def5678" (or "Scheduled review of <branch>: …"), `opened_at = recorded_at = now`, `review_state =
'not_reviewed'`, `closed_at` null. It is recorded by a new lenient event `PrReviewRangeRecorded {prReviewId, projectId,
repoId, branch, baseSha|null, headSha, mergedPr|null, at}` projected into `pr_reviews`.

The request table is a **projection** of events, so it survives a projection rebuild. Events (lenient,
`events/project.ts` or the existing PR review events file): `PrReviewRequested {requestId, projectId, repoId,
prReviewId?, dedupeKey, source, pickup, capClass, followUp, target, journey?, cardId?, at}`,
`PrReviewRequestStarted {requestId, roundId}`, `PrReviewRequestEnded {requestId, state, reason?}`, and
`PrReviewRangeRecorded` (above). Branch heads and `pr_review_webhook_at` are operational state (the same kind as
`pr_review_polls`), written directly. Add the new projected tables and columns to the projection rebuild list.

**One entry point**, `apps/server/src/review/requests.ts`:

```ts
/** Records a request unless the same review (dedupe key) was already requested. Inside the caller's transaction. */
export async function requestReview(ctx, tx, input: {
  projectId; repoId; prReviewId?: string; target: PrReviewTarget; source: PrReviewSource; pickup: PrReviewPickup;
  followUp?: boolean; journey?: { instanceId; visit }; cardId?: string;
}): Promise<{ requestId: string; created: boolean }>;
```

- `INSERT ... ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`. Only the caller that inserted appends
  `PrReviewRequested`. A conflict returns the existing id, so a step can wait on it.
- Settings: `triggerMatches(effectivePrReviewRepoSettings(await loadPrReviewRepoSettings(tx, repoId)), ...)` is
  checked **before** the insert, for every source except the steps. A trigger that is off, or a branch that does not
  match, starts nothing (AC7).
- *(revised)* A `commit_range` target with `mergedPr` set, when a `pr_reviews` pull request row exists for that PR,
  reviews the PR (the request's `pr_review_id` is the PR row, followUp when it was reviewed). Otherwise
  `requestReview` records the range subject (`PrReviewRangeRecorded`, same transaction) and links the request to it.

**Starting a request** *(revised: the round start takes no explicit target)*. `startPrReviewRound` takes only
`prReviewId` and reads the PR number and base from the row. The runner reads the head itself. So the request's target
is carried by the subject row:
- **Pull request**: no change to the call. Pass `followUp: request.follow_up`. The head that is reviewed is the PR's
  head at checkout time. If it moved after the request, the round reviews the newer head. The next poll then makes a
  `pr_updated` request for that head, which GWP-388's runner answers as `unchanged` (no model call, no post). That is
  harmless and needs no extra code. On the request's end, record the round's `head_sha`.
- **Range subject**: `startPrReviewRound` reads `subject_kind`. For `commit_range` it skips `mayStart` and
  `manualReviewAction` (they are pull-request rules). It requires `pr-review-range:1` on the picked workstation and
  sends `prNumber: 0` with `range: {branch, baseSha: range_base_sha, headSha: range_head_sha}`. It does not send a
  `workItem`, unless the step's card is known (then it sends the card as intent, the same as a PR made for a card).
- **The `pr_only` guard**: today `startPrReviewRound` refuses `!r.pr_only`. Replace it with "the repository is
  configured for PR review": `pr_only`, **or** stored settings with `triggers.pullRequest` or `triggers.merge`, **or**
  the subject is a range subject (a step or schedule asked for it explicitly). Keep a small pure helper for this and
  share it with the poll SQL (`PR_REVIEW_POLL_SQL`).
- **Round end** (`pr-review-runs.ts` near the `buildAdvisoryPost` call): when the subject is a range, call GWP-388's
  `buildCommitRangePost` with the range spec (`baseRef = branch`) instead of `buildAdvisoryPost`. It posts a commit
  comment on the head. No inline comments, no fixed marks. Everything else (findings, cap, summary, `kinds` from
  settings, house rules) is unchanged.

**Dispatch.** `dispatchPrReviews` and `prReviewQueue` read queued requests instead of `listQueueCandidates`.
Requests that reference a PR subject still pass `mayStart` (size check, exceptions); range subjects do not. The order
is unchanged (`compareQueue`: opened day, size, time). For a request, "opened" is `requested_at`, except a `pr_opened`
request, which uses the PR's `opened_at`. The cap counts `cap_class='auto'`. The queue's `used` keeps using the runs'
`trigger`. Starting a request calls `startPrReviewRound` with `trigger = capClassOf(source)` and `followUp` (see
above). It then appends `PrReviewRequestStarted`. A round's end (`endRound`, the post result,
`sweepStalePrReviewRuns`, and the `unchanged` outcome) appends `PrReviewRequestEnded` for every request with that
`round_id` (`unchanged` ends as `posted` with reason `unchanged`: nothing new to say, not a failure). A queued request
whose PR closes ends as `skipped: 'closed'`. A follow-up start that answers `not_eligible` because no round was ever
posted ends as `skipped` and, if the PR is still `not_reviewed`, the original `pr_opened` request covers it.

**Starting immediately.** `dispatchProjectNow(ctx, projectId)` runs the same per-project transaction outside the tick.
It is called after a webhook-driven list result is applied, after a step or manual request, and after a schedule fires.
This takes worst-case latency from about 15 s to about 2 s. The tick stays as the safety net.

**Poll result** (`applyPrListResult`):
- A repository is "configured" when `pr_only` is on, or when its stored settings have `triggers.pullRequest` or
  `triggers.merge` on. Widen the poll SQL in `requestPrList` and `pollPrOnlyRepos`: `(r.pr_only OR ${SIZE_POLL_SQL} OR
  ${PR_REVIEW_POLL_SQL})`. `PR_REVIEW_POLL_SQL` is a JSONB test on `pr_review_settings`.
- New PR: the same rules as today (opened after `pr_only_since` or `pr_review_since`, not a card branch). Then record
  it, and call `requestReview(source: 'pr_opened', pickup, target: {pull_request, prNumber, headSha})`. This needs the
  `prReviewId` that the event just created, in the same transaction.
- *(revised)* Known open PR whose `headSha` differs from the head of its last posted round (`previousRound(...)`,
  GWP-388): `requestReview(source: 'pr_updated', followUp: true, target: {pull_request, headSha})`. The dedupe key
  makes repeated polls of the same head a no-op. A known PR that has never been reviewed and moves before its first
  round only updates its queued request's target. Do not add a second request: replace the queued row's key and
  target in place.
- *(revised)* Every query in the list result that treats `pr_reviews` as open pull requests (the "no longer listed →
  closed" pass, the size updates, the PR list) filters `subject_kind = 'pull_request'`. Otherwise the next poll closes
  every range subject.
- `pickup` is `webhook` when the request id of this list was raised by a hint (store `reason` on `pr_review_polls`).
  Otherwise it is `poll`.
- `branches` (`pr-list:2` runners): for each configured merge branch, compare with `pr_review_branch_heads`. On the
  first sight, store the head and review nothing. If the head is different, store the new head and call
  `requestReview(source: 'merge', target: {commit_range, branch, baseSha: prev, headSha: new, mergedPr})`. When
  `mergedPr` is set and a `pr_reviews` row exists for it, the request reviews that PR (posted as a PR review). Otherwise
  it is a range subject (a commit comment on the head).

**Webhook hint** (`apps/server/src/review/forge-hints.ts`, wired in the runner gateway's message switch):
1. The workstation must currently serve `integrationId` (`hub.isServed` plus the serving map) and must belong to the
   integration's organization. Otherwise drop it and log ids only.
2. Map `github.com/<repo>` (normalized the same way as `remote_url_normalized`) to the configured, not-removed
   `project_repos` of that organization.
3. Set `pr_review_webhook_at = now`. Then call `requestPrList(ctx, repoId, { force: true, reason: 'webhook' })`.
   Add a hint throttle of one forced list per repository per 10 s (in memory), plus today's pending guard. `ping`
   only updates `pr_review_webhook_at`. A `push` to a branch that is not a merge branch does nothing.
4. Requests the list for this repository on the workstation that sent the hint when it holds the clone; otherwise
   the usual choice.

**Schedule.** In the scheduler pass (after `pollPrOnlyRepos`), `fireDuePrReviewSchedules`: for each repository whose
settings have `triggers.schedule` and a cron that is due (use the cron helper of `fireDueSchedules`, in the org's
reporting zone, keyed by `last_scheduled_at`), read the merge branch head from `pr_review_branch_heads`. If it moved
since `last_scheduled_head`, request `source: 'schedule'`, target `commit_range(last_scheduled_head ?? null ..
head)` (null base: the first parent, resolved by the runner). If it did not move, do nothing (record "no new commits").

**Manual.** `triggerPrReview` keeps its route and its `followUp: true` (GWP-388). It now refuses with 409
`trigger_off` ("Manual reviews are turned off for this repository") when `triggers.manual` is off. It creates a request
with `source: 'manual'`, `pickup: 'direct'` and `capClass: 'manual'`, and starts it at once (today it skips the cap and
concurrency). `manualActionOf` hides the button when the trigger is off.

**Journey step executor** (`apps/server/src/journeys/pr-review-step.ts`, registered in `EXECUTORS.pr_review`):
- Resolves the target in the step's transaction:
  - `previous_card`: the latest `journey_step_runs` of this instance with a `card_id` → `cards` (`repo_id`,
    `finalize_action`, `finalize_result`).
    - `merge` with `mergeCommit`: `commit_range(branch = base_branch, baseSha = null (first parent), headSha =
      mergeCommit, mergedPr: null)`.
    - `pr` with `prUrl`: parse the number and get `pull_request` at the head that the PR row or the list gives.
    - Anything else: fail with "the previous card did not merge or open a pull request".
  - `branch`: `commit_range(null..head)` of `pr_review_branch_heads`, or a fresh list.
- `requestReview(source: 'journey_step', pickup: 'direct', journey: {instanceId, visit})`. Then append
  `JourneyPrReviewStarted {requestId}` and leave the run `waiting`, as `webhook_call` does.
- On `PrReviewRequestEnded`, a hook in `review/requests.ts` calls `advanceIn(..., 'done')` for `posted`, including
  `alreadyPosted` and `unchanged`, whatever the findings. For `failed` or `skipped` it calls
  `advanceIn(..., 'cancelled', null, 'failed')` with the reason shown on the instance. A request that already existed
  (dedupe) still links the step, and a request that already ended advances at once.
- Not ready (no reviewer token, no workstation, or no `pr-review-range:1` workstation for a range): stays queued and
  blocked, exactly like a PR (visible on the queue page). It does **not** fail the step. A runner failure, a timeout or
  a post failure fails it with the reason (AC2).

**Workflow stage pass** (`apps/server/src/review/workflow-stage.ts`, run next to `testDeployPass`): cards that are
`queued` in a `server` stage with `pr_review` resolve their target exactly like `previous_card`, from the card itself.
They request `source: 'workflow_step'`, and on request end append `StageCompleted` with outcome `posted` or
`not_posted`, plus a card message with the review link or the reason. `finalizeNext` (`qa-flow.ts`) accepts a
`pr_review` stage as the `finalized` target and sets `toStage` to it. QA still comes after it when the definition
routes `posted` → QA.

### 3. Runner

- **`apps/runner/src/relay/github.ts`**: the `github_webhook` handler.
  - Only `POST`. If a signing secret is stored for the integration (`secrets/relay-github.json`, sealed like the
    WhatsApp store and set with `guildwise-runner relay github-secret <integration-id>`), verify
    `x-hub-signature-256` with `whatsapp/verify.ts` `verifySignature` (move it to `relay/hmac.ts`). With a secret, a
    missing signature gets 401 and a bad one 403. Without a secret, accept and note `unsigned` in the log.
  - Read only `x-github-event`, `x-github-delivery`, `repository.full_name` and, for `push`, `ref`. Answer `202` at
    once.
  - `setImmediate` → send `relay.forge_hint`. Never log or store the body. Events other than `pull_request`, `push` and
    `ping` get 202 and are ignored.
  - Register the handler in `runner.ts` next to the WhatsApp handler, and allow the kind in `relay/config.ts`.
- **`repo.list_prs`** (`forge/list-prs.ts`, `forge/github.ts`): when `payload.branches` is set, also return, for each
  branch, `headSha` (`GET /repos/{o}/{r}/branches/{b}` → `commit.sha`) and `mergedPr` (`GET
  /repos/{o}/{r}/commits/{sha}/pulls`, the PR whose `merge_commit_sha === sha`, else null). Use the same login as the
  list. Announce `pr-list:2`. A failure for one branch leaves that branch out; it never fails the list.
- **Review run of a range** *(revised: GWP-388 designed it but did not build it)*. Announce `pr-review-range:1`.
  - `createReviewCheckout` gains a `range` mode. It fetches `+refs/heads/<branch>` instead of `refs/pull/N/head`, and
    checks that `headSha` is reachable from the fetched tip (`git merge-base --is-ancestor`); otherwise it fails with
    `head_moved`. It resolves a null `baseSha` as `git rev-parse <headSha>^1`, pins the base, and diffs `base..head`.
    The numstat for the cap comes from the same range.
  - `runPrReview` treats a range like a first round: no `previous`, no PR body fetch. The intent comes from `workItem`
    when it is sent, or else only from the commit messages in the range.
  - The post is GWP-388's commit-comment path (`target: {kind:'commit'}`), which is already built and tested.

### 4. Web

- **Journey designer** (`JourneyDesigner.tsx` palette, `StepEditor.tsx`, `StepSettings.tsx`, `lib/journeys.ts`): add a
  "Review on GitHub" step. Its settings offer: "Review the change of the previous card", or "Review the latest merge on
  a branch" (a repository select of the project's GitHub repositories, plus a branch). Help line: "Posts a comment
  review. Findings never stop the journey; it continues on 'failed' only when the review could not run or post."
  Offer `done` and `failed` handoffs.
- **Workflow builder**: a "Review on GitHub" server stage that can be inserted after Finalize. Its validation message
  says it must follow Finalize.
- **Repository review settings panel** (GWP-389's `PrReviewRepoSettingsPanel`), a "Pick-up" block:
  - The webhook URL setup. Link to Relay integrations with kind "GitHub webhook", and the steps: content type JSON,
    events "Pull requests" and "Pushes", and the optional secret through the runner command.
  - "Last webhook delivery: <time> / never". If there was none in the last 24 h, add "Polling every 5 minutes covers
    it."
  - The last poll time (existing `prReview.checkedAt`).
- **Pull requests page**: `lastRun.source`/`pickup` as a small label. Queue items show their source. Range subjects
  appear in their own "Merges" group and in the queue as "Merge into main: abc1234..def5678" *(revised: they are
  `pr_reviews` rows with `subject_kind = 'commit_range'`, so the list query returns them with the kind)*.
- **Docs**: in `docs/USER-GUIDE.md`, the PR review section covers triggers, the webhook setup, the polling fallback,
  the step, and the fact that "it never blocks". `docs/RUNNER.md` covers the relay kind and the secret command.

### 5. Advisory guarantees (unchanged code paths, asserted by tests)

- Posting is GWP-388's poster (confirmed at `cfd8efd59`: the event is typed `'COMMENT'` only, `send` refuses a
  non-COMMENT review and any `/statuses`, `/check-runs` or `/commits/<sha>/status` URL before `fetch`). This card adds
  no post, status or check call. A test asserts that no new runner command type writes a status.
- A step's outcome never depends on finding counts. `PrReviewRequestEnded.state` is `posted`/`failed`/`skipped` only.

## Acceptance criteria → design → tests

| AC | Design | Tests |
|---|---|---|
| Journey step after a merge posts on the merged change (PR review if from a PR, else commit comment) | Journey executor, `previous_card` → range subject + `mergedPr` from the runner, or the PR target; range round end → `buildCommitRangePost` | server `journey-pr-review-step.test.ts`: card finalized `merge` → request with range and `mergedPr: null` → range subject → run payload has `range` and `prNumber: 0` → (mocked) result → post payload has `target.kind = 'commit'` → instance advances `done`. A `mergedPr` case reviews the PR. Runner: range checkout (reachable head, null base → first parent, unreachable head → `head_moved`). |
| Step usable in a workflow and a journey; succeeds whatever the findings; fails with a reason only when it cannot run or post | `JourneyPrReviewStepSchema`, server stage `pr_review`, request end → `done`/`failed` | shared: schema and validation (`previous_card`, `branch` needs repo and branch, stage must follow Finalize). Server: 0 and 7 findings → `done`; post `forbidden` → `failed` with reason; runner `model_error` → `failed`; not ready → still waiting. Workflow: card finalize → `pr_review` stage → `StageCompleted posted` → done. |
| Webhook: new PR reviewed within a minute | relay kind → hint → forced list → `pr_opened` request → `dispatchProjectNow` | runner `relay-github.test.ts` (signature ok/missing/bad, unsigned, ignored events, hint sent, body never logged). Server `pr-review-webhook.test.ts`: a hint forces `repo.list_prs` with no 5-minute wait; the result starts a round in the same pass with `pickup=webhook`; unknown repo, unserved integration and other org are dropped. E2E is the tester's (test repo with a webhook). |
| Without a webhook, polling picks it up within 5 minutes | unchanged poll (`PR_POLL_MS`) | `pr-review-triggers.test.ts`: advance the clock 5 min → list → request `pickup=poll` → started. |
| Webhook + poll for the same head → one review | `pr_review_requests.dedupe_key UNIQUE` | Hint list and poll list with the same head (both orders) → one request, one round. A manual double request → one. A range with the same head and different bases → one. |
| New commits start a follow-up; merge, schedule and manual each start a review | `pr_updated` (follow-up through GWP-388's `followUp`), branch heads, schedule pass, manual | One test each: `pr_updated` → `startPrReviewRound` called with `followUp: true`, payload has `previous`; merge head move → range request; first sight → none; cron due → range since last scheduled head, none when unchanged; manual → `capClass manual`. A poll after a range subject exists does not close it. |
| Triggers and branches not enabled start nothing | `triggerMatches` before insert | shared table test for `triggerMatches` (each trigger on/off, PR base in/out of branches incl. `'default'` with and without a main branch, merge on another branch). Server: PR on a non-matching base → recorded, no request; manual off → 409 `trigger_off`. |
| Tests for each trigger, plus webhook vs polling | as above | as above |
| Daily cap and queue apply (req. 5) | requests in `prReviewQueue`, `cap_class` | cap 1: two `pr_opened` requests → one today, one later; a step request counts; a manual one does not. |

## Risks

- **Large and cross-cutting** (shared, server, runner, web; a new table and queue source; after the revision also the
  range run path). I recommend splitting it in two, with one builder working them in order:
  - (a) the trigger engine: requests, dedupe, webhook relay kind and hint, follow-up on update, merge and range
    subjects (with the runner's range checkout), schedule, manual gate, queue/cap;
  - (b) the "Review on GitHub" step for journeys and card workflows.
  - (b) needs (a). If it is not split, build in that order.
- **Queue source swap**: `listQueueCandidates` → requests. Existing not-yet-reviewed PRs at deploy time need a request.
  The migration test or a one-off on first poll must create one `pr_opened` request per `not_reviewed` open PR that has
  no request yet (`pickup=poll`). Otherwise those PRs are never reviewed.
- **Range subjects in `pr_reviews`** *(revised)*. Every reader that means "a pull request" must filter
  `subject_kind = 'pull_request'`: the list result's closed pass and size updates, `mayStart`, size status and
  exceptions, `manualReviewAction`, the replay set, and owner-pending. Grep for `FROM pr_reviews` and decide for each
  one. A missed filter either closes range subjects on the next poll or offers PR actions on a range.
- **Finalize routing** for the workflow stage: `CardFinalized.toStage` is widened. Check the projector and the board
  handle a non-QA post-finalize stage. Use the manual QA flow as the model. The card's "done" moves to after the review
  ends, which is at most the review timeout plus the post wait.
- **Reviews on merged PRs**: GitHub accepts a COMMENT review on a closed PR. If it answers 422, the poster falls back to
  a commit comment on the merge commit (GWP-388's path).
- **Unsigned webhooks** only cause throttled polls (the hint carries no content that is used). The docs recommend the
  secret.
- **Branch moves that are not merges** (a force-push or a direct push) count as "a merge into the branch" for the merge
  trigger. That is acceptable: it is advisory, and the user guide says so.

## Not in scope

Other git hosts, a public GitHub App, required statuses, changes to the review output (GWP-388), and the settings UI
fields themselves (GWP-389). This card adds only the Pick-up block.

## Revision after GWP-388 and GWP-389 landed

Checked against `cfd8efd59` (development with both merged). Files read: `packages/shared/src/review/repo-settings.ts`,
`pr-review.ts`, `reviewer-run.ts`; `apps/server/src/review/repo-settings.ts`, `advisory-post.ts`;
`apps/server/src/commands/pr-review-rounds.ts`, `pr-review-runs.ts`, `pr-only.ts`, `pr-review-repo-settings.ts`;
migrations `2900`, `2961`, `3057_pr_review_followup`, `3059_pr_review_repo_settings`;
`apps/runner/src/review/run.ts`, `post.ts`, `review-poster.ts`; and the GWP-388 report.

| # | Assumption | Verdict | Evidence |
|---|---|---|---|
| 1 | GWP-388 offers a follow-up round start: incremental, `unchanged` on the same head, idempotent per head | **Holds** | `startPrReviewRound({followUp})` on a `reviewed` row with a posted previous round (`previousRound`, sends `previous` to `pr-review-followup:1` runners); the runner answers `unchanged` when the head did not move (`run.ts:309`); the head marker makes the post idempotent. Manual runs already pass `followUp: true`. Note: a follow-up also needs the `pr_only` guard relaxed, see #3. |
| 2 | GWP-388 reviews and posts a commit range on a subject row that rounds can reference | **Does not hold** | Only the post side landed: `PrReviewPostPayloadSchema.target {kind:'commit'}`, `buildCommitRangePost` (called only by tests) and the runner's `postCommitComment`. The run payload has no `range`, the checkout has no range mode, and `pr_reviews` has no range subject (`pr_review_rounds.pr_review_id` is `NOT NULL`). **Change:** O5 (range subject in `pr_reviews` with `subject_kind`), `PrReviewRangeRecorded`, a run payload `range` behind `pr-review-range:1`, the runner's range checkout, and the round end calls `buildCommitRangePost` for a range. The first design's fallback (a nullable `pr_review_id` plus a `request_id` link on rounds) was rejected because every round, finding, cap and post query keys on `pr_review_id`. |
| 3 | GWP-388's round start takes an explicit target | **Does not hold** | `startPrReviewRound(ctx, tx, {projectId, prReviewId, trigger, requestedBy, enforceConcurrency, expectedPreviousRunId?, followUp?})`: the PR number and base come from the row, and the runner reads the head. It also still refuses repositories that are not `pr_only`. **Change:** the target is carried by the subject row (a PR row as it is; a range subject row for ranges). A PR head that moved between the request and the start is reviewed at the newer head, and the later `pr_updated` for it ends `unchanged`. The `pr_only` guard becomes "configured for PR review", shared with the poll SQL. |
| 4 | GWP-389 names and fields | **Holds** | All the names exist as assumed. Two differences are only names: the merge-branch helper is `mergeBranchOf` (not `resolveMergeBranch`), and the main branch is `project_repos.main_branch`, which can be null. `triggerMatches` takes `mainBranch: string \| null`. Nothing on the server reads `triggers` or calls `prBranchMatches` yet, so this card is the first reader. |
| 5 | GWP-389's "today" defaults apply to repositories without settings | **Holds** | `PR_REVIEW_REPO_SETTINGS_TODAY` = `pullRequest` and `manual` on, `merge`/`schedule` off, `pullRequestBranches: 'any'`, and `effectivePrReviewRepoSettings(null)` returns it. An invalid stored value also parses to null, which gives the same defaults. |
| 6 | GWP-388's poster enforces COMMENT and never sets a status or check | **Holds** | `review-poster.ts`: `type ReviewEvent = 'COMMENT'`, and `send` refuses a non-COMMENT `/reviews` write and any `/statuses`, `/check-runs` or `/commits/<sha>/status` URL. |

Other small updates from the landed code: the migration number (`3057` is taken, so use the next free number, `3061`
or later); `pr_reviews.head_sha` and `PrReviewHeadSeen` are dropped (rounds store their head now); and `unchanged`
counts as `posted` for a waiting step.
