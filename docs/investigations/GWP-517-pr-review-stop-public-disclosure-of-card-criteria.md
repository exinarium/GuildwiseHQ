# GWP-517: PR review must not publish card criteria for fork pull requests on public repositories

## The question

The PR reviewer links a pull request to a card and sends that card's title, context, requirements and acceptance
criteria to the reviewer (GWP-392). The reviewer's assessment then puts the criteria into the review comment it
publishes. On a public repository anyone can open a pull request from a fork and choose its title and head branch. Can
such a pull request make the reviewer publish a card's private text? If so, where should the cut go, and where does the
server get "this is a fork" and "the repository is public" from?

## Findings

### 1. Card text reaches a published review through one place only

- `apps/server/src/commands/pr-review-rounds.ts` `startPrReviewRound` is the only place a `pr_review.run` payload gets a
  `workItem` (`grep workItem apps/server/src` finds one producer). It calls `reviewWorkItemFor(tx, projectId, {url,
  title, headBranch})` when the picked workstation has `pr-review-intent:1` and the subject is not a commit range.
  Automatic rounds, manual rounds and follow-up rounds all go through this function. Commit-range rounds never get a work
  item. The 20-PR replay (`pr-replays.ts`) builds no work item.
- `apps/server/src/review/work-item.ts` `reviewWorkItemFor` runs one query over the project's cards and lets
  `pickWorkItemCard` choose, in this order:
  1. a card whose `branch_name` equals the pull request's head branch exactly,
  2. a card whose finalize `prUrl` equals the pull request url,
  3. a card whose ref or ticket key is a token in the title or the head branch.
  `workItemFromCard` then copies the card title, `Context:`, `Requirements:` and the criteria into the work item.
- The runner (`apps/runner/src/review/run.ts`) uses `payload.workItem` as is. When there is none, it falls back to a
  linked issue from the PR's own `closingIssuesReferences`, limited to the same repository (`github.ts`
  `changeIntent` / `sameRepoIssue`). On a public repository that issue is already public, so this path discloses
  nothing new and is out of scope.
- `buildAssessment` copies `workItem.criteria` into the assessment, and the server's advisory post renders it as the
  "Does it do what was asked?" section (`pr-review-advisory-post.test.ts`). Without a work item the assessment has
  `workItem: null` and no criteria, and the reviewer never sees card text, so neither its summary nor its findings can
  quote it.

**Conclusion:** if the server sends no `workItem` for an untrusted pull request, no card text can reach the published
review. The runner prompt needs no change.

### 2. Every one of the three match rules can be triggered from a fork

- Rule 3 (ref token): the attacker writes `GWP-123` in the title or branch.
- Rule 1 (exact branch): card branches have a fixed, guessable form (`guildwise/gwp-517-…`), and they are public once a
  card PR exists on a public repository. A fork can push a branch with the same name. GitHub reports the fork's
  `headRefName` without the owner prefix, so it equals the card's `branch_name`.
- Rule 2 (PR url): a fork PR can never have the url of a card's own PR. It is harmless, but it does not need to run for a
  fork either.

So the cut must come **before the query**, not inside `pickWorkItemCard`. It must skip all three rules.

### 3. Fork status: known for GitHub, but unknown is stored as `false`

- `apps/runner/src/forge/github.ts` `listOpenChanges` asks `gh pr list` for `isCrossRepository` and sets
  `OpenChange.crossRepo` only when it is a boolean. `listOpenChanges` exists only on the GitHub forge. GitLab, Bitbucket
  and Azure answer `unsupported`, so PR-only review is GitHub-only today and the other forges need no change.
- The server stores the value in `pr_open_changes.cross_repo` (migration 2970) through `writeOpenChangeSnapshot`
  (`pr-size-check.ts`), keyed by `(project_repo_id, change_id)`. The column is `NOT NULL DEFAULT false`, and the writer
  does `c.crossRepo ?? false`. "Unknown" therefore becomes "not a fork", which is the opposite of the card's rule.
- The table is operational, refreshed on every poll (webhook pick-ups force a poll too), and restored on a projection
  rebuild (`rebuild.ts`). A pull request's row is present from its first poll until it closes. On a complete list a
  closed PR's row is deleted, and a closed PR gets no round.
- The other reader, the size chain (`loadSizeContext`, `pr-size-status.ts`), uses `Boolean(c.cross_repo)`. NULL keeps
  its behaviour (false).

### 4. Repository visibility: the server does not know it

- `project_repos` has no visibility column. `repo_requests.visibility` and `local_repos.visibility` cover only
  repositories created through the product, not imported ones, so they cannot be trusted.
- The runner reads `isPrivate` for repository pickers (`github.ts` `FIELDS`), but `repo.list_prs` does not report it.
  Note that GitHub's `isPrivate` is also true for **internal** (enterprise) repositories. `gh repo view --json
  visibility` returns `PUBLIC` / `PRIVATE` / `INTERNAL`.

## Options

| | Where the facts come from | Effect | Verdict |
|---|---|---|---|
| A | Never link cards for any `crossRepo !== false` PR, ignore visibility | Simple, no runner change | Breaks AC4: fork PRs on private repositories lose their criteria |
| B | `crossRepo` from `pr_open_changes` (made tri-state) + base visibility reported by the runner on each `repo.list_prs` answer, stored on `pr_review_polls` | Facts from provider metadata only, refreshed every poll, unknown = untrusted | **Recommended** |
| C | Carry `crossRepo` / visibility on `PrReviewRecorded` and project them onto `pr_reviews` | Facts frozen at first sight; needs event + projection + rebuild work; visibility can change later (private to public is the dangerous move) | Rejected: more code, staler |
| D | Let the runner drop `workItem` when it sees a fork | The card text has already left the server; the runner is the wrong trust boundary | Rejected |

## Recommendation (option B)

### The rule

```ts
/** May a pull request be linked to a card (and its text sent to the reviewer)? Provider facts only. */
export function mayLinkCard(pr: { crossRepo: boolean | null; visibility: RepoVisibility | null }): boolean {
  if (pr.crossRepo === false) return true; // a branch of the repository itself: today's behaviour
  return pr.crossRepo === true && pr.visibility === 'private'; // a fork on a private repository
}
```

| cross_repo | visibility | linked? | why |
|---|---|---|---|
| false | any (incl. unknown) | yes | same-repository branch; pushing it needs write access (AC3) |
| true | private | yes | private fork; the reader already has repository access (AC4) |
| true | public / internal / unknown | **no** | public fork, or treated as one (AC1, AC2) |
| unknown (NULL / no row) | any | **no** | unknown fork status is treated as a fork |

How this reads the constraint "unknown → treat as a public fork": an unknown fork status counts as a fork, and an unknown
visibility counts as public. A same-repository PR on a public repository keeps today's behaviour (requirement 3), so an
unknown visibility does not change the result for a same-repository PR. This matters for the rollout: workstations that
have not updated yet do not report visibility, and same-repository card PRs on them keep their criteria. Only fork PRs
on private repositories wait for the runner update.

`internal` counts as not private. That is the conservative choice: an internal repository is readable by the whole
enterprise, not only by the people with access to the repository. If the owner wants internal treated as private, that
is a one-word change.

### Changes

**packages/shared/src/review/pr-review.ts**
- `export const RepoVisibilitySchema = z.enum(['public', 'private', 'internal']); export type RepoVisibility`.
- `RepoListPrsResultSchema` ok branch: `visibility: RepoVisibilitySchema.optional()` with a doc comment ("the base
  repository's visibility as the git host reports it; absent when it could not be read"). The object is not strict, so
  older servers and older runners stay compatible. No capability is needed.

**apps/runner/src/forge/types.ts, github.ts, list-prs.ts**
- `Forge.repoVisibility?(repo: RemoteRepo): Promise<RepoVisibility | null>` (optional, like `branchHead`).
- GitHub: `gh repo view <fullName> --json visibility --jq .visibility` through the same `this.gh(..., repo.fullName)`
  wrapper. Lower-case the result and validate it with the schema. Anything else, or a non-zero exit, returns null.
- `listOpenPrs`: after `listOpenChanges` succeeds, `const visibility = await hit.forge.repoVisibility?.(hit.repo).catch(()
  => null)`, and add `...(visibility ? { visibility } : {})` to the answer. A failed read never fails the list. Keep the
  call outside `listOpenChanges`, so `forge-list-prs-size.test.ts` (which checks `calls[0]`) is unaffected.

**apps/server/migrations/3067_pr_review_fork_trust.sql** (next free number; check for a collision at build time)
```sql
-- GWP-517: the fork status and the base repository visibility decide whether a pull request may be linked to a card.
-- NULL means unknown (treated as a public fork). Existing rows are reset to unknown: the next poll rewrites them.
ALTER TABLE pr_open_changes ALTER COLUMN cross_repo DROP NOT NULL;
ALTER TABLE pr_open_changes ALTER COLUMN cross_repo DROP DEFAULT;
UPDATE pr_open_changes SET cross_repo = NULL;
ALTER TABLE pr_review_polls ADD COLUMN IF NOT EXISTS repo_visibility text
  CHECK (repo_visibility IN ('public','private','internal'));
```
The reset only costs criteria on rounds that start before the next poll (minutes). It also removes any `false` that an
old runner stored for "unknown".

**apps/server/src/commands/pr-size-check.ts** `writeOpenChangeSnapshot`: write `c.crossRepo ?? null`, not `?? false`.
`loadSizeContext` / `pr-size-status.ts` keep `Boolean(c.cross_repo)`, so the size chain does not change.

**apps/server/src/commands/pr-only.ts** `applyPrListResult`: the ok-path `UPDATE pr_review_polls SET state='ok', …` also
sets `repo_visibility=$4` (`r.visibility ?? null`). Always overwrite: a failed read must not keep an old 'private'.
`requestPrList`'s upsert does not touch the column, which is correct.

**apps/server/src/review/work-item.ts**
- Add `mayLinkCard` (above) and export it.
- `reviewWorkItemFor`'s `pr` argument gains **required** `crossRepo: boolean | null` and `visibility: RepoVisibility |
  null`. First statement: `if (!mayLinkCard(pr)) { log?.('card link skipped: fork pull request or unknown fork
  status'); return undefined; }`. The guard is inside the function, so any future caller cannot forget it, and it runs
  before the SQL query (finding 2). The log line must not contain the title, the branch or a card ref.

**apps/server/src/commands/pr-review-rounds.ts** `startPrReviewRound`
- Row query: add `oc.cross_repo, poll.repo_visibility` with
  `LEFT JOIN pr_open_changes oc ON oc.project_repo_id = pr.project_repo_id AND oc.change_id = pr.change_id` and
  `LEFT JOIN pr_review_polls poll ON poll.project_repo_id = pr.project_repo_id`. Keep `FOR UPDATE OF pr`: Postgres
  allows it with outer joins because only `pr` is locked.
- Pass `crossRepo: typeof row.cross_repo === 'boolean' ? row.cross_repo : null` and a validated `visibility` (parse
  with `RepoVisibilitySchema.safeParse`, else null) into `reviewWorkItemFor`. Nothing else changes: the run still goes
  out, with `prBody` and the normal code review, just without `workItem` (AC2).

**Docs:** add a short "Fork pull requests" note to the GWP-392 report's confidentiality point, or to the PR review
section of the docs that describe card linking, if the builder finds one. This is optional.

### Risks

- **Rollout:** until a workstation runs the new runner, `visibility` is unknown. Same-repository PRs are unaffected;
  fork PRs on private repositories lose criteria until the update. This is the safe direction.
- **Stale facts:** `pr_open_changes` and `repo_visibility` are as fresh as the last poll. Fork status never changes for
  a PR. Visibility changing from public to private after a poll only delays criteria. Private to public before the next
  poll is a window of at most one poll interval, and only for fork PRs that were already open on a private repository
  (whose authors already had access).
- **Manual round on a PR whose open-list row is missing** (an incomplete list over 200 PRs): the row is NULL, so no card
  link. This is safe.
- **No other caller:** `reviewWorkItemFor` has one caller. `pickWorkItemCard` / `workItemFromCard` are pure and are only
  used by it and by tests.
- **Size:** about 60 to 90 product lines plus tests across shared, runner and server. Medium, not large.

## Acceptance criteria → design → tests

| AC | Design | Test |
|---|---|---|
| 1. Fork PR on a public repo naming a card ref: published review has no card text | `mayLinkCard` false, so `reviewWorkItemFor` returns before the query and the payload has no `workItem` | DB test: poll with `crossRepo: true, visibility: 'public'`, title `"<card.ref> fix"` → dispatch → `payload.workItem` undefined and `JSON.stringify(payload)` contains none of the card title, context, requirements or criteria. Same with head branch `fix/<card.ref lower>`, and with head = `CARD_BRANCH` exactly (rule 1). Published body: complete the round with the runner result for a run without a work item (assessment `workItem: null`, no criteria) and assert the `pr_review.post` body has no card criteria and no "Does it do what was asked?" criteria list |
| 2. That PR still gets a normal code review | Only `workItem` is left out; the run, the findings and the post are unchanged | Same DB test: a `pr_review.run` command is queued with `prNumber`, `title`, `baseRef`; the round posts its findings |
| 3. Same-repo PR keeps card-linked review | `crossRepo === false` → linked (any visibility) | Existing test at `pr-review-card-prs.test.ts:138` keeps passing (fixture `crossRepo: false`); add `visibility: 'public'` + title ref → `workItem.criteria` equals `CRITERIA`; and same-repo with visibility absent → still linked |
| 4. Private repo unaffected | `crossRepo: true` + `private` → linked; `crossRepo: false` → linked | DB test: fork + `visibility: 'private'` + title ref → `workItem` present with criteria |
| 5. Tests for fork/public, same-repo/public, private (+ unknown) | — | Pure truth-table test of `mayLinkCard` (all 12 combinations of true/false/null × public/private/internal/null) in `pr-review-kinds.test.ts`. DB cases above plus: fork + visibility absent → none; `crossRepo` absent + `private` → none; `crossRepo` absent + no visibility → none. Server: `writeOpenChangeSnapshot` stores NULL for a missing `crossRepo`, and `applyPrListResult` stores and overwrites `repo_visibility`. Runner (`forge-list-prs.test.ts`): `listOpenPrs` adds `visibility` from `repoVisibility`; a failing or odd value leaves it out and the list still succeeds; GitHub `repoVisibility` maps `PUBLIC`/`PRIVATE`/`INTERNAL`, and a bad exit gives null |

The DB tests need the test database (127.0.0.1:5433), like the rest of `pr-review-card-prs.test.ts`. They are server
unit-suite tests, not E2E. The `poll()` helper in that file needs two optional parameters, `crossRepo` (default `false`,
so the existing tests do not change) and `visibility` (default absent). No E2E spec changes.
