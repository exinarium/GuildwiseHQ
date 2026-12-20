# GWP-394: dogfood advisory PR review on GuildwiseHQ and Guildwise-Cloud pull requests

Design report. Base read: `development` at 69dbb5024. GWP-392 has not landed yet (see "Assumptions about unlanded dependencies").

## 1. The question

Can the existing PR-review machinery (the PR-only path) review pull requests on our own repositories, GuildwiseHQ and Guildwise-Cloud? Both are normal board repositories of project GWP. Board-built PRs should get their own card's acceptance criteria. If the existing machinery cannot do this, what is the smallest change that makes it possible? The constraints: advisory only, no new settings, no webhooks, and the board's Review stage stays as it is.

## 2. Findings

### 2.1 Where eligibility comes from

Everything is keyed on `project_repos.pr_only`:

| Step | Code | pr_only check |
|---|---|---|
| Ask the workstation for open PRs | `pr-only.ts` `requestPrList` / `pollPrOnlyRepos` | `r.pr_only OR SIZE_POLL_SQL` |
| Record PRs (`PrReviewRecorded`) | `pr-only.ts` `applyPrListResult` (l. 238-303) | needs `pr_only` and `pr_only_since`. **Skips every PR whose head is a card branch of the project (l. 244-250, 280)**. Skips PRs opened before `pr_only_since`. |
| Eligible list | `listReviewEligiblePrs` (l. 351) | `r.pr_only` |
| Dispatcher | `pr-review-runs.ts` `dispatchPrReviews` (l. 70) → `dispatchProject` → `prReviewQueue` (cap) → `startPrReviewRound` | projects with a `pr_only` repo |
| Start a round | `pr-review-rounds.ts` `startPrReviewRound` (l. 135) | `row.pr_only` |
| Reviewer gate | `review/reviewer-gate.ts` `reviewerGate` | `not_pr_only` otherwise, then needs a workstation that reports a reviewer token |
| Manual trigger / button | `review/manual-action.ts` | `prOnly` |
| Pull requests tab | `apps/web ProjectTabs.tsx` | shown when any repo is `prOnly` |

`pr_only` is an owner switch that already exists: Project settings → Repos → **PR-only review** (`setRepoPrOnly`, event `ProjectRepoPrOnlySet`). Turning it on for a repository that the board also builds changes nothing on the board. A grep shows no reader of `pr_only` outside the review, replay and size code. No card is created or blocked by it. Its UI text, "no card is started for them", refers to the recorded PRs and stays true.

So **switching review on for our two repositories needs no code: it is the existing owner switch**, plus a reviewer token on a workstation that holds the clones. The reviewer token is the existing DevOps step `guildwise-runner reviewer-token set <remote>`.

### 2.2 Do board-built PRs get `pr_reviews` rows? No.

`applyPrListResult` drops every open PR whose head branch equals a `cards.branch_name` of the project. A test pins this (`apps/server/test/pr-only-eligibility.test.ts`, "AC3 … card branches are left out"), and so does the USER-GUIDE (§4.3c: "neither are the pull requests that cards open: those keep going through the card's own review"). The reason was that card PRs already have the board's own review. This card asks for exactly that PR to get a second opinion.

There is a second fact: **GWP cards normally land with completion `merge`** (this card shows "Completion action: merge"). The runner then merges and pushes the working branch with no PR at all (`apps/runner/src/git/completion.ts` l. 240/302). A board-built PR exists only for a card whose completion is `pr`, which the owner sets with the existing per-card override (`completion.ts` `effectiveCompletion`). The runner opens that PR at finalize and stores `finalize_result.prUrl`.

The other PRs on our repos are:
- release PRs `development → main` (opened by "Open a pull request from the working branch to the main branch", head `development`)
- hand-made PRs.

These are not card branches and the existing path would already record them once PR-only is on. None of them is linked to one card, so their criteria section would say "no criteria".

### 2.3 The size check is safe for card PRs

`loadSizeContext` (`pr-size-check.ts` l. 97-130) marks card-branch PRs `excluded`. `prChain` ignores excluded PRs, so `verdictOf` returns `unknown/not_listed` for a card PR (or `inactive` when no budget is set). `evaluateRepoSizes` and `onPrReviewTimedOut` act only on `over` (send back) or on `within/inactive` with `needs_split` (clear). A recorded card PR is therefore never sent back as "Needs split" and never gets a split notice. The hard `size-budget` commit status already covers every open PR, card PRs included, and is unchanged.

### 2.4 Posting is advisory by construction

`apps/runner/src/review/review-poster.ts` `GitHubReviewPoster.post` hard-codes `event: 'COMMENT'` in both the inline and the 422 fallback request. There is no other event path. The server's `buildReviewPost` payload has no event field. Runner tests already assert COMMENT: `apps/runner/test/review-poster.test.ts`, `pr-review-post.test.ts`. The PR-review path appends only project-stream `PrReview*` events. It never touches a card, shift or transition (header comment of `pr-review-runs.ts`, confirmed by reading). The board's Review stage (reviewer shift, `aom review approve/changes`) shares no code with it (ledger dfdd8f3b, GWP-315).

### 2.5 Other things the live run will meet

- **Reviewer token even when posting as an app.** The server gate needs `workstation_repos.reviewer_token = true`, and `prepareReviewerRun` refuses with `reviewer_token_missing` without a saved token. This holds even when the repository posts as a GitHub App, where `GitHubReviewPoster.tokenFor` uses the app token instead. Plan to save a reviewer token for both repos either way. The app (if used) needs *Pull requests: write*.
- **PRs opened before the switch are not picked up** (`pr_only_since`). Turn PR-only on before the dogfood PRs open.
- **Release PRs and size budget.** With PR-only on, a release PR (`development → main`) is recorded and auto-reviewed. If GWP has a size budget set, it will be over budget and get **Needs split** plus a split notice posted on it. This is not a card PR, so it is not excluded. That is existing behaviour, but it would be new noise on our repos. The owner should know before switching (runbook step 3).
- **Timeouts.** The run limit is `PR_REVIEW_TIMEOUT_MS` (10 min). GuildwiseHQ has about 6,000 files, and GWP-392 adds repository searches for duplicate logic. A timeout is plausible. It is not retried by itself; the owner re-runs it. Fix only on evidence (see §6).
- **Daily cap.** Default 20 per project per day. Manual "Review now" goes past it and is not counted. Unchanged.
- **Second reviewer (Opus).** It cannot be switched on without a recorded 20-PR replay on a PR-only repo. Leave it off for the dogfood. Unchanged.

## 3. Options

| | Option | Code | Meets "board-built PR with its own card's criteria"? | Risk |
|---|---|---|---|---|
| A | Owner switches PR-only on, nothing else. Dogfood on release / hand-made PRs. | none | No. Card PRs are skipped; release PRs have no single card. Only a hand-made PR with a card ref in title or branch would link, through the GWP-392 linker. | AC2 met only by a staged PR, not a board-built one. |
| **B** | **A + record card-branch PRs on PR-only repos (drop the skip) + exact branch-name card link** | ~5 lines of product code, tests, docs | Yes | Reverses a documented rule, but only on repos where the owner switched PR-only on. Pure PR-only repos (no cards) behave exactly as before. |
| C | New "review card PRs" flag or a separate eligibility path for non-PR-only repos | new column or event, UI | Yes | A new setting (forbidden), and duplicates eligibility logic. |

**Recommendation: B.** It is the smallest change that makes board-built PRs eligible, and it uses only the existing switch, dispatcher, cap, gate, manual trigger and poster.

## 4. Design

### 4.1 Server: record card-branch PRs (`apps/server/src/commands/pr-only.ts`)

In `applyPrListResult`:
- Remove `if (cardBranches.has(c.head)) continue;` (l. 280).
- Remove the now unused `cardBranches` query (l. 244-250).
- Update the header comment (l. 181-186) and the file's top comment: "records each pull request opened since PR-only was turned on, card PRs included (an advisory second opinion next to the card's own review)".

Do **not** touch `loadSizeContext`: it keeps its own card-branch set, so card PRs stay excluded from size chains and send-back (§2.3).

Nothing else in eligibility changes: `listReviewEligiblePrs`, `prReviewQueue`, `mayStart`, `startPrReviewRound`, `reviewerGate`, `manualReviewAction`, the cap and spend-owner rules all stay as they are. A card PR is then a normal `not_reviewed` row: listed, queued in the daily window, dispatched once, or started by hand.

Optional small hygiene: the `PrReviewRecorded` payload needs no new field. The card is resolved at run start (4.2), so the event schema does not change and nothing is replayed.

### 4.2 Server: link a card PR to its own card (in the GWP-392 linker)

GWP-392 puts the linked card into `payload.workItem` at round start. Its rules are: match on PR url, else a card ref or ticket key in the title or branch, same project. Add one rule **first**: an exact match `SELECT … FROM cards WHERE project_id=$1 AND branch_name=$2 ORDER BY created_at DESC LIMIT 1` with `pr_reviews.head_branch`. Reasons:

- Card branch names are `guildwise/gwp-392-…`, with a lowercase ref. A ref regex may miss them.
- The url match depends on `finalize_result.prUrl` having arrived before the round starts. The PR list poll can, rarely, see the PR first.

If GWP-392 already does an exact branch match, this step is a no-op. Where the function lives is decided by GWP-392 (expected: the code that builds the `pr_review.run` payload in or next to `startPrReviewRound`). Keep the change inside that function.

### 4.3 Runner, web, poster: no change

- Poster stays COMMENT-only.
- The Pull requests tab and the "Review now" button already appear for PR-only repos.
- Guildwise-Cloud needs no code. Its CLAUDE.md is read as context by GWP-392.

### 4.4 Docs (`docs/USER-GUIDE.md` §4.3c)

- Line 948: replace "…and neither are the pull requests that cards open: those keep going through the card's own review" with: "Pull requests that cards open (cards whose completion is *Open a pull request*) are recorded too. Their review is an advisory second opinion, posted as a comment, next to the card's own Review stage, which it never changes. The review reads that card's acceptance criteria. Card pull requests are not part of a size stack and are never sent back as Needs split."
- Add one line: "PR-only review can be switched on for a repository the board also builds. Cards keep being built as before; only the open pull requests are recorded and reviewed."

Leave the 20-PR replay text alone: card PRs stay out of the replay, which is a separate query in `queries/pr-replays.ts`.

### 4.5 Tests (apps/server, Postgres on 127.0.0.1:5433; run only the touched and listed files)

Change the existing test:
- `pr-only-eligibility.test.ts` "AC3": the card-branch PR `12` is now recorded. Expect `rows` to have 2 entries and `listReviewEligiblePrs` to return `['11','12']`. Keep "old PRs are left out" and the closing part. Rename the test to say card PRs are recorded.

New file `apps/server/test/pr-review-card-prs.test.ts` (createWorld + fake runner with `PR_LIST_CAPABILITY`, `PR_REVIEW_CAPABILITY` and the GWP-392 capability; reviewer token fact as in `pr-review-runs.test.ts`):
1. **Normal board repo, review on, card PR eligible and dispatched once within the cap.**
   - Setup: a card with `branch_name='guildwise/x-1'`, then PR-only on, then the list answer has PR `21` on that head. Expect it to be recorded `not_reviewed` and listed eligible.
   - Set the daily cap to 1 and add a second non-card PR → the queue has one `today` and one `later`.
   - The scheduler pass sends exactly one `pr_review.run` for the card PR. A second pass sends none (`mayStart`).
2. **The card's own criteria.** The `pr_review.run` payload's `workItem` names that card (ref, title, criteria), linked by branch even when the title has no ref and `finalize_result` has no `prUrl`.
3. **The board is untouched.** Record the card's `stage`, `status` and its stream's event count. After the run result and the post result, they are unchanged. No card is created.
4. **Size check leaves card PRs alone.** The project has a size budget and the card PR is over it. Expect it to stay `not_reviewed`, with no `PrReviewNeedsSplit` and no `pr_split_notices` row.
5. **Manual trigger.** `triggerPrReview` on the card PR as the owner starts a round marked `manual`, and it does not count toward `autoReviewsUsed`.

Unchanged, must pass:
- `pr-only-regression.test.ts`: a non-PR-only repo is never asked and records nothing.
- `pr-only-setting.test.ts`, `pr-review-daily-cap.test.ts`, `pr-review-trigger-cap.test.ts`, `pr-review-trigger-permissions.test.ts`, `pr-review-manual-trigger.test.ts`, `pr-review-second-reviewer-switch.test.ts`, `pr-review-pair-merge.test.ts`, `pr-review-runs.test.ts`, `pr-size-check.test.ts`.
- Runner: `review-poster.test.ts` and `pr-review-post.test.ts` (COMMENT).

No E2E spec changes.

## 5. Live check (after merge and deploy: an owner and DevOps runbook)

The builder cannot run this. It needs GWP-392 and this card deployed on the server that hosts the GWP board, and the runner updated. Every step is an owner or DevOps action through existing controls. The builder changes no config and no tokens.

1. **Deploy and update.** GWP-392 and GWP-394 are on the server, and the workstation's runner reports `pr-review:1` and the GWP-392 capability (Settings → Workstations).
2. **Reviewer tokens** (DevOps, on the workstation that holds both clones): `guildwise-runner reviewer-token set https://github.com/exinarium/GuildwiseHQ` and the same for `https://github.com/exinarium/guildwise-cloud`. Use a fine-grained token limited to these two repos with *Pull requests: read and write*, *Contents: read* and *Metadata: read*. If GWP posts as a GitHub App, the app also needs *Pull requests: write*; the reviewer token is still required for the gate (§2.5).
3. **Size budget check.** If GWP has a size budget, a release PR opened while PR-only is on will get Needs split and a notice. Either avoid opening a release PR during the dogfood or accept the notice. Record it as a finding (§6) if it is unwanted.
4. **Switch on.** Project settings → Repos → tick **PR-only review** for GuildwiseHQ and Guildwise-Cloud. Expect "0 pull requests waiting", a recent "Last checked" and **Reviewer token present**.
5. **Make one board-built PR per repository.** Pick one small upcoming card per repository and set its completion to **Open a pull request** before it reaches finalize. When it finishes, the runner opens the PR. Within about 5 min it shows on the **Pull requests** tab as Not reviewed and queued Today. Let the dispatcher run it, or press **Review now**.
6. **Verify on GitHub.**
   - One review in state *Commented*. Never *Approved* or *Changes requested*.
   - The body contains the **Does it do what was asked?** section with that card's acceptance criteria, each met / not met / unclear.
   - Findings are labelled with their kind.
   - The run marker is present.
   - The card's board stages are unaffected.
7. **Record on this card** (comment): for each repo the PR link, the review link (`lastRun.reviewUrl` on the Pull requests tab), the round and run ids, and the findings with their kinds. Read it together with the GWP-393 benchmark report.

## 6. Failures from the first real runs: what is in scope

The card lists these. Handle each by fixing it in this card's scope if it is small, otherwise filing a bug card linked from this card.

| Symptom | Where | Likely fix |
|---|---|---|
| Blocked "reviewer token missing" although the app posts | gate / `prepareReviewerRun` | Save the reviewer token (owner). A code change to accept the app identity would be a new card. |
| `rejected 403/404` on post | `GitHubReviewPoster.send` | Token or app permission (owner). No code. |
| `rejected 422` twice | poster fallback | Body too long or a bad `commit_id`. Check BODY_LIMIT and the GWP-392 section size in `buildReviewPost`. |
| Duplicate review after a reconnect | `findByMarker` | Marker missing from the GWP-392 body, so the marker must stay last in `summary`. |
| Timed out (10 min) | `PR_REVIEW_TIMEOUT_MS` | Re-run once. If it repeats on GuildwiseHQ, file a card with the phase timings. Do not raise the constant in this card without evidence. |
| Not dispatched | `prReviewQueue` blocked reason | runner_outdated or workstation_offline: owner or DevOps. |

## 7. Acceptance criteria mapping

| AC | Design |
|---|---|
| One real PR on each repo reviewed and posted as COMMENT, links recorded | §4.1 makes card PRs eligible; §5 runbook; recorded on the card after deploy |
| Posted review has the criteria section with the PR's card criteria and kinds | GWP-392 output; §4.2 links the card PR to its own card; checked in §5 step 6 |
| Never approves or blocks; board Review stage unchanged | §2.4 (COMMENT hard-coded, no card events); test 3 in §4.5 |
| Existing PR-only flow (eligibility, cap, second reviewer, manual trigger) works and its tests pass | §4.1 changes only the card-branch skip; list of unchanged tests in §4.5 |
| Every failure fixed or filed | §6 |

## 8. Risks and sequencing

- **The live ACs can only be verified after merge and deploy.** The code part (§4) can be built, reviewed and merged on its own. AC1, AC2 and AC5 need the owner to deploy and run §5. Recommendation: merge the code part, then verify the live part through a follow-up check that records on this card, or the BA keeps this card's live criteria open until the owner reports. A non-blocking question was raised for the owner.
- **Changed product rule.** Card PRs on PR-only repos are now reviewed. This is intended, and on our repos it is the dogfood. On a repo that is purely PR-only (no cards), behaviour is identical.
- **Overlap with GWP-388** (post path, COMMENT-only, follow-up rounds): no file overlap with §4.1. §4.2 sits in GWP-392's linker.
- **Size:** small. About 5 product lines, plus about 10 in the linker, about 200 test lines and docs. No `risk large`.

## 9. Assumptions about unlanded dependencies (GWP-392)

1. GWP-392 does not change the eligibility path (`applyPrListResult` card-branch skip, `pr_only` checks). If it does, re-apply §4.1 on top of its version.
2. GWP-392 resolves the linked card on the server at round start and sends it as `payload.workItem` (title, description, acceptance criteria), only to runners with its capability. If the card is resolved elsewhere (for example at record time or on the runner), §4.2's branch match goes into that place instead.
3. The criteria section, file classification, leaner-version note and finding kinds are rendered by the server in `buildReviewPost`. The post payload and `GitHubReviewPoster` stay COMMENT-only and keep the marker at the end of the summary. If GWP-392 moves rendering to the runner, the poster tests must still assert COMMENT and the marker.
4. The GWP-392 per-kind cap (defect = findingsCap, others min(2, cap)) and the `kind` column apply to card PRs exactly as to other PRs. Nothing here depends on the numbers.
