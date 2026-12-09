# GWP-188: Post-merge unit failures open one bug card per repository and suite; could-not-run raises a DevOps Desk item

Scope: requirements 4, 5 and 6 of GWP-169. GWP-187 (landed) builds the post-merge run (queue, runner job,
`test_suite_results` rows, setting, page) and leaves an empty hook, `onPostMergeRunFinished(ctx, outcome)`, in
`apps/server/src/commands/post-merge-suites.ts:70`. This card fills that hook. GWP-189 (images) feeds its build results
through the same path.

Revision note (after GWP-187 landed): §6 and §9 record the review of every assumption against the landed code. One did
not hold: `PostMergeRunOutcome` has no workstation fields, so this card adds them (§4.4.0). Smaller corrections from
the landed code are folded in where they apply (§4.4.0, §4.4.1 range query, §4.9).

## 1. Question

When a post-merge run finishes, how do we:

- turn each suite result into exactly one of these: nothing, one Desk item for DevOps (could not run), a new bug card,
  or a comment on the open bug card;
- give the bug card the context it needs (failing tests with capped assertion output, the commit range since the last
  green run, and the candidate cards with their changed paths);
- never have more than one open card per repository and suite;
- leave out the tests the owner listed as known environment-only failures?

## 2. Findings (current code, GWP-187 as landed)

| Area | What exists | Consequence |
| --- | --- | --- |
| Hook | `onPostMergeRunFinished(_ctx, _o)` (`post-merge-suites.ts:70`), empty. Called from `finishAndNext` (`:318-322`) **after** the run's transaction committed, awaited, inside `.catch(log.warn)`; and from `dispatchWaiting` (`:211-213`) for `no_workstation`, fire-and-forget (`void … .catch`) while the caller's transaction is still open. `PostMergeRunOutcome` (`:50-64`) = `runId, orgId, projectId, repoId, repoName, branch, commit (ran), cardId (newest), cardIds, runError {reason, kind} \| null, suites[]`. Built by `postMergeRunOutcome(db, runId)` (`:445`) from `post_merge_runs r.*`. | One entry point. Failures here never touch the finalize or the queue. No workstation in the outcome (§4.4.0). |
| Per-suite verdict | Runner `PostMergeRuns.runSuite` (`apps/runner/src/checks/post-merge.ts:220-308`) classifies with the GWP-164 split: `environmentProblem(cap, files, l)` / `v.noRun` / `v.unfinished` / non-verdict status → `could_not_run` (reason = `env.text` or `v.summary`), else `failed` / `passed`. `PostMergeSuiteResultSchema` (`packages/shared/src/runs/post-merge.ts`) = `{name, outcome, reason, passed, failed, skipped, durationMs, failing: [{file, name}] (≤50), outputTail}`. | The server does **not** classify again; it reads `outcome`. This is the "reuse GWP-164" constraint. No `cmd`/`cwd` in the result: the server resolves them from the suite settings (§4.4.0). |
| Failing test names | `failingTests(output, max)` (`apps/runner/src/checks/units.ts:177`) → `{file, name}` (vitest `FAIL file > a > b`, jest `●` blocks, file-only → name `''`). Only caller: `post-merge.ts:300`, which prefixes the suite `cwd`. | **Assertion output is missing.** Extend `failingTests` in place (§4.1). |
| Event schema | `PostMergeRunFinished.suites` reuses `PostMergeSuiteResultSchema` (`packages/shared/src/events/run.ts:189`). | New optional fields on the schema flow through the event, the `post_merge_runs.suites` jsonb and the outcome without further changes. |
| Recorded results | Projection `PostMergeRunFinished` (`apps/server/src/projections/runs.ts:146-198`): `post_merge_runs` gets `status, ran_commit, reason, reason_kind, suites (jsonb), finished_at`; for `done` runs, one `test_suite_results` row per suite with `card_id = run.card_id`, `kind 'unit'`, `commit = ranCommit`, `outcome`, `post_merge_run_id`, `failures` = labels (`file > name`, or the bare `file` when name is `''`; a `failed` suite without a named test gets its `reason` as the only entry). | Range and candidate queries can rely on these; the structured `post_merge_runs.suites` is the better source for the known-only check (§4.4.1). |
| Bug-card spawn | `spawnCardEvent` (`commands/spawn.ts`). `origin` is a narrow union `'test_failure' \| 'full_suite' \| 'regression'`. `priority` always comes from `from.priority`. Shared `CardOrigin` enum (`packages/shared/src/cards/types.ts:110`). `cards.origin` has no DB CHECK. | Add `post_merge_suite` to both, plus an optional `priority` override. No migration for the origin. |
| `code-bugfix` workflow | `packages/shared/src/workflows/builtin/code-bugfix.ts`: build (`worktree: 'reuse'`) → review → **done**, with `effect: 'resume_parent'` on approve. It has **no finalize stage**. Its only users are bug children of a failed feature test (`tester-loop.ts:43`), which work on the parent's branch (`worktreeCardId`), and the parent's finalize lands the fix. | A standalone `code-bugfix` card would get its own branch (`claim.ts:187-215`), be reviewed, go to done, and **its fix would never be merged into development**. See decision D1. |
| Suite bug cards today | `suiteOutcomeEvents` (`commands/testing.ts:130-372`) spawns E2E bug cards with `workflowKey: project.workflow_key`, dedupes with `openSuiteBug` over the `suite_run_bugs` projection (migration 2890). "Open" = `status NOT IN ('done','cancelled') AND merged_into_working_at IS NULL`. | The same dedupe pattern and the same definition of "open". There is no `dropped` card status: "done, cancelled or dropped" maps to `done`, `cancelled`, or the fix already merged. |
| Environment Desk items | `DESK_SUBKIND.environmentProblem` (`packages/shared/src/testing/index.ts:68`). `environmentQuestionAnswered` (`commands/env-questions.ts:183`): option `ENV_OPTION_DEVOPS` files **one** DevOps request on `data.workstationId` with `problemKey = subject_key`; any other answer withdraws open requests with that key. Routing (`escalation.ts:187`) sends environment problems to the desk; the CEO may not answer them (`ceo/actions.ts:136`). | Reuse this subkind and its options. No new answer code apart from a small body addition. |
| Answerable kinds | `answerDeskItem` (`commands/desk.ts:124`) only answers `question` and `escalation`. `lockItem` (`desk.ts:~85-90`) LEFT JOINs the card and checks `projectRole` on `item.project_id`, so a card-less project item is answerable. | The Desk item is `DeskItemCreated{kind:'escalation', subkind: environment_problem}`, no `cardId` needed. |
| Changed paths of a card | `card_diffs.paths` (jsonb, the last handoff's changed paths; `commands/shifts.ts:1133`). | Source for each candidate card's changed paths. |
| Settings pattern | GWP-187 `setPostMergeUnits` + `PUT /api/projects/:id/post-merge-units` (`routes/projects.ts:495`), `GET /api/projects/:id/post-merge-runs` (`:510`), `PostMergeUnitsPanel` on `pages/ProjectSettings.tsx` with `canChange`. | The known-failures list follows the same shape and lives in the same panel. |

## 3. Options

### D1. Which workflow the bug card runs

- **A. `code-bugfix` as written in the card.** Rejected. It has no finalize stage, so the fix is reviewed and then
  dropped on the card branch. Making it land would mean adding a finalize stage to `code-bugfix`, which would merge
  the parent's branch early for every existing bug child.
- **B. The project's code workflow (`projects.workflow_key`, as `suiteOutcomeEvents` does), entered at stage `build`,
  `status: 'queued'`, `cardType: 'bug'`, priority High, completion action `merge`.** **Chosen.** It has its own branch,
  review, test and finalize, so the fix lands on the base branch the same way every other card's does.
- **C. A new built-in `code-postmerge-fix` workflow.** Rejected. It duplicates `code`.

Read the card's and ACs' "workflow code-bugfix" as "a bug card that goes straight to Build". The tests assert
`card_type = 'bug'`, `origin = 'post_merge_suite'`, `stage = 'build'`, `priority = 3` and the project's workflow.
Keep the choice in one constant, `POST_MERGE_BUG_WORKFLOW = 'project'`, with a comment.

### D2. Where the per-card failing set lives

- **A. A projection table `post_merge_suite_bugs`, written by two card-stream events.** **Chosen.** Indexed lookup by
  (project, repo, suite), survives a rebuild, follows the `suite_run_bugs` precedent.
- B. `cards.fields.postMergeSuite`. Rejected: a JSON query over all cards, and fields are agent-editable.

### D3. Desk item for a suite that could not run

- **A. `environment_problem` escalation with the standard options; the owner's "Let DevOps fix it" files the DevOps
  request.** **Chosen.**
- B. File a DevOps request directly. Rejected: bypasses the owner-decides rule and fails without a DevOps engineer.
- C. A plain alert. Rejected: cannot be answered, so no DevOps action.

### D4. Known environment-only failures

- **A. A project column `post_merge_known_failures jsonb` plus an event and a route (the GWP-187 setting pattern).**
  **Chosen.**
- B. Inside `projects.integration_tests`. Rejected: other editors, large schema.

## 4. Design

### 4.1 Runner: assertion output (`apps/runner/src/checks/units.ts`, `checks/post-merge.ts`)

Extend `failingTests(output, max)` (`units.ts:177`) in place to return `{ file, name, message }`:

- **vitest** (default non-TTY reporter). Every `FAIL  [|proj| ]<file> > a > b` header is followed by the error block, up
  to the next line made only of `⎯` (or the next `FAIL` header). `message` = that block, ANSI stripped, leading and
  trailing blank lines removed, at most 40 lines and `POST_MERGE_MESSAGE_MAX = 1500` chars (cut with `…`). A file-level
  error gives `name: ''`.
- **jest**. `FAIL <file>` followed by `● a › b` blocks. The name is `a > b`, the message runs to the next `●` or `FAIL`.
- Keep the existing dedupe (a named test replaces the bare file entry). Keep the first non-empty message.

In `post-merge.ts:300`, pass `message` through `redactSecrets` and onto the result; set the suite's `environment` from
`env?.environment` (already returned by `environmentProblem`, `run.ts:417`) in the could-not-run branch (`:282-290`).

In `packages/shared/src/runs/post-merge.ts`:
`PostMergeFailingTestSchema` gains `message: z.string().max(POST_MERGE_MESSAGE_MAX).optional()`;
`PostMergeSuiteResultSchema` gains `environment: z.string().max(100).nullable().optional()`. Both optional, so an older
runner and stored rows stay valid. The event schema reuses these, so nothing else changes on the wire.

Unit tests: real vitest and jest output fixtures (one assertion diff, one thrown error, an import error, a workspace
`|server|` prefix, two failing tests in one file). Cap checks. A secret in the message is redacted.

### 4.2 Shared (`packages/shared`)

- `cards/types.ts`: `CardOrigin` gains `'post_merge_suite'`.
- `runs/post-merge.ts`:

  ```ts
  export const POST_MERGE_MESSAGE_MAX = 1500;
  export const POST_MERGE_KNOWN_FAILURES_MAX = 50;
  export const KnownEnvFailureSchema = z.object({
    id: z.uuid(),
    repoId: z.uuid().nullable(),                  // null: every repository of the project
    suite: z.string().trim().min(1).max(60),      // matched case-insensitively
    file: z.string().trim().min(1).max(300),      // repository-relative test file
    test: z.string().trim().max(300).default(''), // '' = every test of that file
    environment: z.string().trim().min(1).max(80),
    reason: z.string().trim().min(1).max(300),
  });
  export type KnownEnvFailure = z.infer<typeof KnownEnvFailureSchema>;
  export const KnownEnvFailuresSchema = z.array(KnownEnvFailureSchema).max(POST_MERGE_KNOWN_FAILURES_MAX);

  export const failureKey = (f: { file: string; name: string }) => `${normFile(f.file)} > ${normName(f.name)}`;
  export const postMergeFingerprint = (repoId: string, suite: string, f: { file: string; name: string }) =>
    `${repoId}\u0000${suite.trim().toLowerCase()}\u0000${failureKey(f)}`;
  export function knownFailureOf(list: readonly KnownEnvFailure[], repoId: string, suite: string,
                                 f: { file: string; name: string }): KnownEnvFailure | undefined;
  /** Parses a `test_suite_results.failures` label back: split on the first ' > '; a bare label is the file. */
  export function parseFailingLabel(label: string): { file: string; name: string };
  ```

  `normFile`: posix separators, no leading `./`, no trailing `/`. `normName`: whitespace collapsed, trimmed, ≤ 300.
  `knownFailureOf` matches: `repoId` null or equal; suite equal ignoring case; file equal after `normFile`;
  `test === ''` or equal after `normName`. Note that `failingTestLabel` (landed) prints the bare file for name `''`;
  keep it for display, use `failureKey` for identity.
- `events/project.ts`: `ProjectPostMergeKnownFailuresSet { projectId, entries: KnownEnvFailure[], by }`.
- `events/run.ts` (card stream):
  - `PostMergeSuiteBugOpened { cardId, projectId, repoId, suite, runId, commit, failing: {file,name}[] }`;
  - `PostMergeSuiteBugUpdated { cardId, runId, commit, state: 'failing'|'green', failing: {file,name}[], seen: {file,name}[], newFailures: {file,name}[] }`.
- `api/projects.ts` / `runs/post-merge.ts`:
  - project detail: `postMergeKnownFailures: KnownEnvFailure[]`;
  - `SetPostMergeKnownFailuresRequestSchema { entries }` (server assigns `id` to entries without one; the
    `(repoId, lower(suite), file, test)` combination must be unique);
  - `PostMergeRepoSchema.latest.suites[].failing` changes from `z.array(z.string())` to
    `z.array(z.object({ label: z.string(), known: z.string().nullable() }))` (known = the reason), and each suite gains
    `known: z.number()`.

### 4.3 Data model (migration `apps/server/migrations/3045_post_merge_suite_bugs.sql`)

`3044` is used twice already (`3044_post_merge_units.sql`, `3044_social_post_art_direction.sql`); take `3045`, or the
next free number at build time.

```sql
-- Tests that always fail in a known environment: reported as known, never open or extend a bug card.
ALTER TABLE projects ADD COLUMN post_merge_known_failures jsonb NOT NULL DEFAULT '[]'::jsonb;

-- The bug card a post-merge run opened for one repository and suite, and the failing set recorded on it.
-- Projection of PostMergeSuiteBugOpened / PostMergeSuiteBugUpdated. No foreign keys (a rebuild truncates cards).
CREATE TABLE post_merge_suite_bugs (
  card_id     uuid PRIMARY KEY,
  project_id  uuid NOT NULL,
  repo_id     uuid NOT NULL,
  suite       text NOT NULL,
  suite_key   text NOT NULL,                 -- lower(btrim(suite))
  failing     jsonb NOT NULL DEFAULT '[]',   -- the latest failing set [{file,name}]
  seen        jsonb NOT NULL DEFAULT '[]',   -- every failing test ever recorded on the card (union)
  state       text NOT NULL CHECK (state IN ('failing','green')),
  last_run_id uuid,
  last_commit text,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE INDEX post_merge_suite_bugs_key ON post_merge_suite_bugs (project_id, repo_id, suite_key);
```

Projection (`projections/runs.ts`, next to `PostMergeRunFinished`):

- `Opened`: insert with `state = 'failing'`, `failing = seen = payload.failing`.
- `Updated`: plain write of `failing`, `seen` (computed in code, sent in the payload), `state`, `last_run_id`,
  `last_commit`, `updated_at`.
- `ProjectPostMergeKnownFailuresSet`: `UPDATE projects SET post_merge_known_failures = $2`.

Add `post_merge_suite_bugs` to the projection table list (`projections/index.ts`, near `suite_run_bugs`) and to the
project-deletion cleanup, the same way as `suite_run_bugs`.

### 4.4 Server: the hook (`apps/server/src/commands/post-merge-suites.ts`)

#### 4.4.0 Changes to the landed GWP-187 code (revised)

- `PostMergeRunOutcome` gains `workstationId: string | null` and `workstationName: string | null`.
  `postMergeRunOutcome` (`:445`) selects them: `LEFT JOIN workstations w ON w.id = r.workstation_id`, `w.name AS
  workstation_name`; `workstationId: r.workstation_id ?? null`. `post_merge_runs.workstation_id` is set on dispatch, so
  every run that reached a workstation has it; `no_workstation` runs have null (and need no Desk item). When it is null
  for a could-not-run item, the item is created without the `env-devops` option. Extend the existing
  `post-merge-queue.test.ts` outcome assertion with the workstation.
- The suite result carries no `cmd`/`cwd`. The hook resolves them once per run:
  `unitSuites(integrationTestsOf(project), o.repoId)` matched by name (case-insensitive), and passes a generic record
  `{ name, outcome, failing, reason, environment, cmd, cwd }` into `judgeSuite`. A suite no longer in the settings gets
  `cmd: null` and the context leaves the command line out.
- The `no_workstation` call in `dispatchWaiting` (`:211-213`) runs fire-and-forget while the caller's transaction is
  still open (its outcome is read through that uncommitted transaction). `runErrorNotice` must return for
  `no_workstation` **before any database access**, as §4.6 says; do not move that call.

```ts
export async function onPostMergeRunFinished(ctx: Ctx, o: PostMergeRunOutcome): Promise<void> {
  if (o.runError) return runErrorNotice(ctx, o);                 // 4.6, returns at once for transient kinds
  const specs = await suiteSpecs(ctx.pool, o);                    // cmd/cwd per suite name, known list
  for (const s of o.suites) {
    try { await judgeSuite(ctx, o, toJudged(s, specs)); }         // one transaction per suite
    catch (err) { ctx.log.warn({ err, runId: o.runId, suite: s.name }, 'post-merge suite outcome not applied'); }
  }
}
```

`judgeSuite(ctx, o, s)` runs in one `withAppendTx`:

1. `SELECT pg_advisory_xact_lock(hashtext('post-merge-bug:' || projectId || ':' || repoId || ':' || lower(suite)))`.
   (Distinct from GWP-187's `post-merge:<repo>:<branch>` lock.) Serialises two runs of the same repository and suite
   (for example on `development` and `main`).
2. Load `projects.post_merge_known_failures`. Then:
   - `failing = s.failing`;
   - `outcome === 'failed'` with `failing.length === 0`: one synthetic entry `{file: '', name: '', message: s.reason ??
     tail of s.outputTail}`, fingerprint "the suite failed without naming a test";
   - `known = failing.filter(f => knownFailureOf(...))`; `effective = failing − known`.
3. Load the open card: `SELECT b.*, c.id, c.ref, c.org_id, c.project_id FROM post_merge_suite_bugs b JOIN cards c ON
   c.id = b.card_id WHERE b.project_id=$1 AND b.repo_id=$2 AND b.suite_key=$3 AND c.status NOT IN ('done','cancelled')
   AND c.merged_into_working_at IS NULL ORDER BY c.created_at LIMIT 1 FOR UPDATE OF b`.
   If `open.last_run_id === o.runId`, stop (idempotent).
4. Decide:

| `s.outcome` | effective | open card | Action |
| --- | --- | --- | --- |
| `could_not_run` | – | any | `couldNotRunNotice` (4.5). The card is not touched. |
| `passed`, or `failed` with every failure known | empty | none | Resolve the open could-not-run Desk item of this suite, if any (4.5). Nothing else. |
| same | empty | open, `state='failing'` | Comment `suite green again at <sha10>` (exact wording below), plus `PostMergeSuiteBugUpdated{state:'green', failing:[]}`. **Do not close.** |
| same | empty | open, `state='green'` | Nothing. |
| `failed` | non-empty | none | **Open a new card** (4.4.1) plus `PostMergeSuiteBugOpened`. |
| `failed` | non-empty | open | Comment (4.4.2) plus `PostMergeSuiteBugUpdated{state:'failing', failing: effective, seen: seen ∪ effective, newFailures}`. **No new card.** |

`newFailures` = tests in `effective` whose `failureKey` is not in `open.seen`. A verdict (passed or failed) also
resolves an open could-not-run Desk item of this suite.

#### 4.4.1 The new bug card

`spawnCardEvent(tx, {...})` with `from` = the run's newest merged card (`o.cardId`):

- `title`: `Post-merge: unit suite "<suite>" fails in <repo>: <first label>` plus ` (+N more)`; ≤ 300 chars.
- `cardType: 'bug'`, `origin: 'post_merge_suite'`, `workflowKey: project.workflow_key` (D1), `stage: 'build'`,
  `status: 'queued'`, `priority: 3`, `completionAction: 'merge'`, `riskTier: null`. No `parentCardId`, no
  `worktreeCardId`.
- `fields` (every field the code workflow's `build` stage requires, `BUILD_REQUIRED` in `code-v6.ts:3`):
  - `context`: from `postMergeBugContext(...)`, a pure function, unit-tested:

    ```markdown
    The full unit suite "<suite>" of <repo> fails on <branch> after the merge of <cardRef> (post-merge run <runId8> on <workstationName>).

    - Command: `<cmd joined>` in `<cwd>`            (left out when the suite is no longer configured)
    - Commit: <ranCommit>
    - Range: <greenCommit>..<ranCommit> (since the last green post-merge run of this suite, <date>)
      | or: "no earlier green post-merge run of this suite on <branch>"

    ## Failing tests (<n>)
    - `<file>` > <name>
      ```
      <message, ≤ 1500 chars>
      ```
    … at most 20 with output; then names only up to 50; then "+K more".

    ## Candidate causes: cards merged into <branch> in this range (<m>)
    - <REF> <title>: <k> changed paths: `a`, `b`, … (+N more)   (≤ 30 paths per card, ≤ 20 cards, newest first)

    ## Known environment-only failures, not part of this card (<j>)   (only when j > 0)
    - `<file>` > <name>: <reason>
    ```

    Cap the whole context at 20,000 chars; when the cap cuts, drop the oldest candidates first, then the messages
    after the tenth.
  - `requirements`: `Make the unit suite "<suite>" of <repo> green on <branch>. Fix the code when it is wrong. Change a
    test only when it is stale against an intended change, and say in the handoff which test and which change (card
    or commit) it follows. Do not skip, delete or loosen a failing test to make it pass.`
  - `acceptanceCriteria`: `["Every failing test listed in the context passes", "The whole suite \"<suite>\" passes
    with \`<cmd>\` on the card branch", "The handoff says, per failing test, whether the code or the test was wrong,
    and for a stale test which change it follows"]`.
  - `affectedAreas`: the failing test files, then the union of the candidates' changed paths (≤ 30).
  - `constraints`: `Keep the change to what makes the suite green. Do not add tests to the known environment-only
    list; that is the owner's call.`
  - `testPlan`: `Run the whole suite: \`<cmd>\` in \`<cwd>\` (not only the related tests).`
  - `postMergeSuite: { repoId, suite, runId }` (informative only).
- **Range and candidates** (`postMergeRange(tx, o, suite, knownList)`), revised to the landed tables:
  - Last green: read earlier finished runs from `post_merge_runs` (same project, `repo_id`, `branch`, `status='done'`,
    `requested_at` before the current run's, newest first, ≤ 50) and look at the suite's entry in the structured
    `suites` jsonb (parse with `PostMergeSuiteResultSchema`, match the name case-insensitively). The first run whose
    entry is `passed`, or `failed` with a non-empty `failing` list that is entirely known, is the last green run; its
    `ran_commit` starts the range. A run without an entry for the suite, or with `could_not_run`, is skipped (neither
    green nor red). Reading `suites` instead of `test_suite_results.failures` avoids re-parsing labels (a bare file label
    and a `reason` fallback look alike there). `test_suite_results` stays the per-card record; it is not needed here.
  - Candidates: `card_ids` of every `post_merge_runs` row for this project, repository and branch with `requested_at`
    after the green run's (or all, when there is none) up to and including the current run, any status. Deduplicate,
    newest first, ≤ 20. Join `cards` (ref, title) and `card_diffs.paths`.
- After the `CardCreated`: `PostMergeSuiteBugOpened` and a system `cardMessage` on the new card ("Opened by the
  post-merge run <runId8> at <sha10>."). Then `ctx.services.dispatcher.trigger()` after the commit.

#### 4.4.2 The comment on the open card (`postMergeComment(...)`, a pure function, unit-tested)

```
Post-merge run at <sha10> (<branch>, after <cardRef>): unit suite "<suite>" still fails, <n> failing test(s).

New failures (not on this card before):
- NEW `<file>` > <name>
  <message, at most 600 chars>
Still failing:
- `<file>` > <name>
No longer failing:
- `<file>` > <name>
Known environment-only failures ignored: <j>
```

Leave out "New failures" when there are none. Each list ≤ 30 entries, then "+N more". Message data:
`{ postMergeRunId, commit, newFailures: n }`.

Green comment (exact text):
`suite green again at <sha10> (post-merge run <runId8>, unit suite "<suite>", <branch>). This card stays open: finish or cancel it as usual.`

### 4.5 Server: the could-not-run Desk item (`couldNotRunNotice`)

- `subjectKey = 'post-merge-env:' + projectId + ':' + repoId + ':' + lower(suite)`.
- If an **open** item has that subject key: append `DeskItemRepeated { count + 1, note: 'again at <sha10>: <reason ≤ 300>' }`.
  No second item.
- Otherwise append:

  ```ts
  DeskItemCreated {
    kind: 'escalation', subkind: DESK_SUBKIND.environmentProblem, subjectKey,
    title: `${repoName}: unit suite "${suite}" could not run after a merge on ${o.workstationName ?? 'a workstation'}`.slice(0, 280),
    body: `The post-merge unit run could not get a result from "${suite}" (${cmd}) at ${sha10} on ${branch}: ${reason}.
           ${environment ? `It needed ${environment}. ` : ''}This is a problem on the workstation, not in the code, so no bug card was opened.
           Let DevOps fix it, or fix it yourself and say what you did. The next merge runs the suite again.`,
    options: [{ id: ENV_OPTION_FIXED, label: 'It is fixed' }, ...(devops ? [{ id: ENV_OPTION_DEVOPS, label: 'Let DevOps fix it' }] : [])],
    blocking: false, pinned: false, projectId, affectedCardIds: [],
    askedBy: { kind: 'system' },
    data: { postMerge: { runId, repoId, suite, commit }, workstationId: o.workstationId, problemKey: subjectKey,
            ...(problem ? { target: problem.target, signature: problem.signature } : {}) },
  }
  ```

  - `devops = o.workstationId ? await devopsAgentOn(tx, o.workstationId, orgId, { strict: true }) : false`.
  - `problem = environmentProblemOf(reason, o.workstationId)`: the shared GWP-164 signature, kept on the item.
- `environmentQuestionAnswered` (`env-questions.ts:199-212`): when `item.data?.postMerge` is set, add `item.body`
  (≤ 4000 chars) to the request `summary`. Nothing else changes.
- Auto-resolve: when a later run gives this suite a verdict, append `DeskItemResolved { resolution: 'acknowledged',
  note: 'The suite ran again at <sha10>.', by: { kind: 'system' } }` on the open item with that subject key (pattern
  of `syncEnvironmentNotice`, `workstation-setup.ts:603-624`).

### 4.6 Server: a run that did not run at all (`runErrorNotice`)

`o.runError.kind` (landed values: `no_workstation`, `never_picked_up`, `timed_out`, `interrupted`, `checkout`,
`runner_error`):

- `checkout` or `runner_error`: one environment Desk item as in 4.5, with suite `*` (subject
  `post-merge-env:<p>:<repo>:*`) and title `<repo>: the unit suites could not run after a merge`.
- `no_workstation`, `never_picked_up`, `timed_out`, `interrupted`: return at once, no database access (§4.4.0).

### 4.7 Server: spawn and origin (`commands/spawn.ts`)

```ts
origin: 'test_failure' | 'full_suite' | 'regression' | 'post_merge_suite';
/** Overrides `from.priority` (1 = most urgent … 9). */
priority?: number;
...
priority: input.priority ?? from.priority,
```

Leave `PARENT_LINK_ORIGINS` (`spec-card.ts:442`), `ceo/wakes.ts:310` and the dispatcher suite-card filters unchanged.

### 4.8 Server: the known-failures setting

- `commands/projects.ts`: `setPostMergeKnownFailures(ctx, user, org, projectId, entries)`. Copy the permission check
  of `setPostMergeUnits` / `setFullSuite` (project Owner, or org Owner/Admin, else `forbidden`). Parse
  `KnownEnvFailuresSchema`; fresh uuid for entries without `id`; reject duplicates (`badRequest('duplicate_known_failure')`);
  reject a `repoId` not in the project; no-op when unchanged; append `ProjectPostMergeKnownFailuresSet`.
- Route `PUT /api/projects/:id/post-merge-known-failures` in `routes/projects.ts`, next to `/post-merge-units`
  (`:495`). Returns the project detail.
- Project detail query: `postMergeKnownFailures: p.post_merge_known_failures ?? []`.
- `postMergeRunsOf` (`post-merge-suites.ts:480`): load the project's list; each suite's `failing` becomes
  `{ label: failingTestLabel(t), known: knownFailureOf(list, repo.id, s.name, t)?.reason ?? null }`, `suite.known`
  counts them, and the verdict leaves out known failures: pass suites with every failure known to
  `postMergeVerdict` as `passed` (do it in the caller, keep `postMergeVerdict` unchanged); the panel says "green apart
  from N known failures".

### 4.9 Web (`apps/web`)

- `components/PostMergeUnitsPanel.tsx` (on `pages/ProjectSettings.tsx`): add "Known environment-only failures"
  (`data-testid="post-merge-known-failures"`): table of entries (repository select with "all repositories", suite,
  test file, test (empty = whole file), environment, reason); Add, Remove, Save
  (`useSetPostMergeKnownFailures(id)` in `api/queries/projects.ts`, a copy of `useSetPostMergeUnits`); help line:
  "These tests are shown as known in the post-merge result and never open or extend a bug card."; read-only unless
  `canChange`.
- The failing list (`PostMergeUnitsPanel.tsx:62-64`) now maps `{label, known}`: a known one is greyed with a `known`
  badge and the reason as title (`data-testid="post-merge-known-<n>"`).
- Update the existing `apps/web/src/test/post-merge-units-panel.test.tsx` fixtures to the new `failing` shape.
- New web unit test `post-merge-known-failures.test.tsx`: non-admin read-only with no Save; admin adds an entry and
  Save sends the right body; a known failure renders its badge, and a repository whose only failures are known shows
  green.

### 4.10 Docs

- `docs/ARCHITECTURE.md` finalize/checks sections: could-not-run → one environment Desk item per repository and suite
  (repeats count, auto-resolved, DevOps only through the owner's "Let DevOps fix it"); failing tests → one bug card per
  repository and suite (project workflow, at Build, High), deduped by repository + suite + file + test name, comments
  for later runs, "suite green again" without closing; the known-failures list; event table rows for the three new
  events; the new table.
- `docs/USER-GUIDE.md` project settings and `apps/web/src/help/articles/testing-and-finalization.md`: the same, for the
  owner. Regenerate the assistant pack after the article changes.
- `docs/RUNNER.md`: `failingTests` also carries the capped, redacted assertion output.

## 5. Acceptance criteria → design → tests

All server tests go in a new `apps/server/test/post-merge-bugs.test.ts`. Seed a project with one repository and one
unit suite, insert `post_merge_runs` rows (with `suites` jsonb and `workstation_id`) directly or through the helpers in
`post-merge-queue.test.ts`, and call `onPostMergeRunFinished(ctx, outcome)` with built outcomes.

| AC | Design | Test |
| --- | --- | --- |
| A failing test opens exactly one bug card with the full context | 4.4 row "failed / none", 4.4.1 | Earlier green run G (commit g) with card A, then run R (commit r) with cards B and C (`card_diffs.paths` seeded); suite failed with 2 tests, one message of 5,000 chars. Exactly one card: `card_type='bug'`, `origin='post_merge_suite'`, `stage='build'`, `status='queued'`, `priority=3`, project workflow, `completion_action='merge'`. Context contains the suite, both labels, the message cut to ≤ 1500, `r`, `g..r`, B and C with paths, **not** A. One `post_merge_suite_bugs` row `state='failing'`. Pure `postMergeBugContext` tests: caps and the "no earlier green run" line. |
| Same failures again: no new card, one comment | 4.4.2 | R2 same failures: card count unchanged; one new thread message with R2's commit and no "NEW". Same R2 again adds nothing. |
| Extra failing test: comment marks it new, failing set stored, no new card | 4.4.2, `seen` | R3 = old 2 + X: no new card; `NEW` before X only; row `failing` has 3, `seen` contains X. |
| Green run: "suite green again at <commit>", card not closed | 4.4 rows "passed" | R4 passed: comment contains `suite green again at <sha10>`; status unchanged; `state='green'`. R5 passed: no second comment. |
| Could not run: one DevOps Desk item, no card, no stacking | 4.5, 4.6 | `could_not_run` with a test-service reason: no card; one `desk_items` row (`kind='escalation'`, `subkind='environment_problem'`, subject `post-merge-env:...`, `data.workstationId` = the run's workstation, `env-devops` option when a DevOps agent exists, absent when the outcome's workstation is null). Second run: still one item, `repeat_count = 2`. Later passed run resolves it. Answering `env-devops` files one DevOps request whose summary contains the body. `runError.kind='checkout'` → one item with suite `*`; `never_picked_up` / `no_workstation` → none. |
| Known environment-only failure: shown as known, never opens or extends | 4.2, 4.4 step 2, 4.8 | List `{suite, file:'test/installer.test.ts', test:'', reason:'needs systemd'}`. Run failing only there → no card; `post-merge-runs` marks it `known`, verdict `passed`. With an open card, known + listed failure → comment lists only the listed one, "Known environment-only failures ignored: 1", `seen` lacks the known test. A known-only run counts as green for the next card's range. |
| After done/cancelled/merged, a new failure opens a new card | 4.4 step 3 | `status='cancelled'` → next failing run opens a new card; same for `done` and `merged_into_working_at` set. |
| Fingerprint = repository + suite + file + test name | 4.2 | Shared test: equal for `./a.test.ts` vs `a.test.ts`, extra spaces in the name, suite case; differs when repo, suite, file or name differs. |
| Owner/Admin only for the list | 4.8 | Member 403; project owner and org admin 200; duplicate 400; event appended once, not for no change. Web test as in 4.9. |
| Never blocks a merge | GWP-187 hook is after the commit, caught | `judgeSuite` throws for one suite: other suites still handled, run row unchanged. |
| Outcome carries the workstation | 4.4.0 | `post-merge-queue.test.ts`: `postMergeRunOutcome` includes `workstationId` and `workstationName` of the dispatched run. |

Runner: the `failingTests` message tests (4.1) and `post-merge.ts` passing `message` / `environment`. Shared:
`KnownEnvFailuresSchema`, `knownFailureOf`, `parseFailingLabel`.

Before handoff, run the full unit suites of apps/server, apps/runner, apps/web and packages/shared. The devbox check is
for after release.

## 6. Assumptions about GWP-187, checked against the landed code

| # | Assumption | Result |
| --- | --- | --- |
| 1 | Hook called once per done/not_run run, after commit, outside the run transaction, errors caught | **Holds** for every real run (`finishAndNext`, `:305-322`). Caveat: the `no_workstation` path (`dispatchWaiting :211-213`) calls it fire-and-forget inside the caller's open transaction; the design does nothing for that kind, so `runErrorNotice` returns before any DB access (§4.4.0). Per-suite own transactions stand. |
| 2 | `PostMergeRunOutcome` carries `workstationId` and `workstationName` | **Did not hold.** Neither field exists. This card adds them in `postMergeRunOutcome` from `post_merge_runs.workstation_id` joined to `workstations` (§4.4.0). |
| 3 | Suite result has `outcome ∈ passed/failed/could_not_run` (GWP-164 split on the runner), `failing[{file,name}]` ≤ 50, `reason`, `outputTail`; failed may have an empty list | **Holds** (`post-merge.ts:282-302`, `runs/post-merge.ts`). |
| 4 | `failingTests` in `checks/units.ts` exists and can be extended in place; the schema change (`failing[].message`, `environment`) is made in this card | **Holds** (`units.ts:177`, one caller). The event schema reuses `PostMergeSuiteResultSchema`, so the new optional fields flow through. |
| 5 | Post-merge `test_suite_results` rows carry `post_merge_run_id`, `outcome`, `commit`, failures as `file > name`; `post_merge_runs` has `card_ids`, `requested_at`, `ran_commit`, `branch`, `repo_id` | **Holds** (migration 3044, `projections/runs.ts:146-198`). Detail: a nameless failure's label is the bare file, and a failed suite with no named test stores its `reason`. The range query therefore reads the structured `post_merge_runs.suites` (§4.4.1). |
| 6 | `GET /api/projects/:id/post-merge-runs` and `PostMergeUnitsPanel` exist; this card changes `suites[].failing` to `{label, known}[]` | **Holds** (`routes/projects.ts:510`, `PostMergeUnitsPanel.tsx`, on `ProjectSettings.tsx`). Also update `post-merge-units-panel.test.tsx`. |
| 7 | GWP-187's migration is 3044; this card takes the next free number | **Holds**: `3044_post_merge_units.sql` (3044 is used twice); take `3045`. |

## 7. Risks and traps

- **Workflow choice (D1).** The spec says `code-bugfix`; this design uses the project's code workflow, because
  `code-bugfix` cannot land a fix. One constant controls it.
- **One open card per repository and suite** rests on the advisory lock in `judgeSuite` plus the "open" query.
  Projections are synchronous in `withAppendTx`. Keep `FOR UPDATE OF b` and the lock inside the transaction.
- **Several suites failing in one run** each open their own card in their own transaction (`spawnCardEvent` takes
  `next_card_number` under the project row lock). Do not batch them without the `numberOffset` counter
  (`testing.ts:242`).
- **Size of context and comments.** Messages capped on the runner (1500) and again on the server; the context at
  20,000 chars. Messages are redacted on the runner.
- **Test names with dynamic parts** give new fingerprints each run; they still land on the same open card.
- **Missing workstation** (old runs, or a run that never reached one): the Desk item is still created, without the
  "Let DevOps fix it" option.
- **GWP-189 (images)** calls the same `judgeSuite` with the image as the suite (`image:<name>`, `failing = [{ file:
  <Dockerfile path>, name: 'build', message }]`). Keep `judgeSuite` generic over
  `{ name, outcome, failing, reason, environment, cmd, cwd }` and do not let it read unit-suite settings.
- Scope: about 700–900 changed lines. The card is marked large.

## 8. E2E

No existing E2E spec changes (none reference the post-merge panel). The tester may add a spec for the known-failures
editor.

## 9. Review summary

Reviewed against `23a59178`. Assumptions 1, 3, 4, 5, 6 and 7 hold (with the details noted in §6). Assumption 2 did not:
the builder adds `workstationId`/`workstationName` to `PostMergeRunOutcome` in this card. Folded-in corrections: the
suite's `cmd`/`cwd` come from the suite settings, not the result; the last-green range reads `post_merge_runs.suites`;
`runErrorNotice` returns before any DB access for transient kinds; migration `3045`; update the existing panel test.
