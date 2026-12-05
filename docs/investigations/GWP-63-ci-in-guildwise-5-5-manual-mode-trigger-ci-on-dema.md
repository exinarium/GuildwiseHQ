# CI in Guildwise 5/5: run CI on demand and create one card to fix failing CI

Part 5 of 5 of "CI in Guildwise". Parts 1/5 (CI checks per repository), 2/5 (import), 3/5 (run CI on a commit in the
runner sandbox and record the results) and 4/5 (the `checksPassed: 'ci'` gate, automatic runs, the "UAT is blocked"
Desk item) have landed. This part adds the manual side:

- **Run CI now** from the environment card and from the open "UAT is blocked" Desk item;
- **Create a card to fix CI**, one card per failing streak, which then becomes **Open fix card**;
- a comment on that card after each later manual run;
- the fix card named when the Desk item closes with "CI passes again";
- the end-to-end user guide section.

> **Revision (after 3/5 and 4/5 landed).** This report was first written before 3/5 and 4/5 merged. It has been checked
> against the merged code (base `58636df2`). Assumptions 2, 5 and 7 hold. Assumptions 1, 3, 4 and 6 did not hold and the
> design below has been changed for them. The section **Assumption review** at the end lists what changed and why.
> In short:
> - 4/5 has no "run CI for an environment" function: CI is only asked for from inside `requestDeployRun`. This card adds
>   `requestEnvCi` to 4/5's `ci-gate.ts`, built only from 4/5's exported pieces and a behaviour-neutral extraction from
>   `previewDeployCommit`.
> - 4/5 has no streak record. Its "streak" is the open `ci_blocked:<project>:<env>` Desk item, and an Owner can
>   Acknowledge that item (it is then raised again as a new item). This card adds a small `ci_streaks` projection driven
>   from 4/5's `refreshCiBlockNotice`.
> - The Desk item's data is `{ projectId, env, runId, repos }` (no `streakId`). It is raised with `upsertDeskNotice`.
> - There is no per-run results page: links use 4/5's `ciResultLink(projectKey, repoName)`. Log tails are `string[]`.

## The question

How do we let the Owner or a manager run CI for an environment on demand and turn a failing streak into exactly one
normal draft card, without:

- building a second runner, commit resolver or gate path next to automatic mode;
- ever duplicating the card;
- leaking secrets into the card;
- pausing card work or merges?

## Findings

### What exists on `development` now (read at 58636df2)

- **Commit resolution.** `resolveDeployCommit` (`apps/server/src/delivery/runs.ts:303`) is the only place that decides
  the commit a deploy builds. `previewDeployCommit` (`runs.ts:1217`) answers "the commit a deploy of `env` would build
  right now" without creating anything. It resolves the recipe environment, the first active target, the deploying
  workstation, `envRepo`, `effectiveGates` and the live role, then calls `resolveDeployCommit`. It returns the sha but
  not the workstation or repository row that the CI pieces need.
- **The CI gate (4/5, `apps/server/src/delivery/ci-gate.ts`).** It exports these pieces:
  - `gatesRequireCi(gates)`;
  - `ensureCiCommitSet(ctx, { projectId, repo, commit, workstationId })`, which reads and caches the submodule pins of a
    commit (`commit_submodule_pins`);
  - `collectCiFacts(db, { projectId, repo, commit })`, which gives the repositories going into the deploy (the deployed
    repository plus each pinned project repository) with their newest result for the approved CI checks;
  - `ciRequestsFor(facts, …)`, `afterCiHold`, `ciSnapshot` and `refreshCiBlockNotice`;
  - `reconcileCiHolds(ctx, projectId)`, which re-checks every `waiting_ci` run of a project (serialized per project).
    A pass releases the SAME held commit; a fail updates the hold and the Desk item.
  - **There is no function that asks for CI of an environment without a deploy.** The composition (resolve → pins →
    facts → `requestCiRuns` with `trigger: 'auto'`) is inline in `requestDeployRunNow` (`runs.ts:895-1045`) and in
    `afterCiHold`.
- **Settling (4/5).** Every finished CI run (`finishRun` in `ci-runs.ts`, including the stale-run sweep) calls
  `onCiRunFinished` → `reconcileCiHolds` → `refreshCiBlockNotice` per environment. A merge re-asks a held working-branch
  deploy at the new tip (`runCiRecheck` in `triggers.ts`), and `sweepCiHolds` re-checks once a minute.
- **The hold.** A held deploy is a `deploy_runs` row with `status='waiting_ci'`, a `ci` jsonb snapshot
  (`{ state, repos: CiHoldRepo[] }`, each repo with `repoId`, `repoName`, `commit`, `role`, `state`, `ciRunId`, `reason`)
  and `ci_state` (`pending` / `failing`).
- **The Desk item (4/5).** `CI_BLOCKED_SUBKIND = 'ci_blocked'` and `ciBlockedKey(projectId, env)` are exported from
  `ci-gate.ts`. The web has a copy of the constant in `components/desk/CiBlockedBlock.tsx`. `refreshCiBlockNotice`
  raises or updates the item with `upsertDeskNotice` while the newest hold is `failing`. It keeps the item while a newer
  commit is being checked (`pending`). When nothing waits any more, it closes the item with
  `closeDeskNotice(ctx, key, undefined, CI_PASSES_AGAIN | CI_HOLD_GONE)`. The item's data is
  `{ projectId, env, runId, repos: [{ repoId, repoName, commit, ciRunId, state, link, jobs }] }`.
  - **There is no streak record.** The open Desk item is the streak. It is a generic project alert, so the Desk shows
    **Acknowledge** to the project owner (`Desk.tsx`, generic alert branch). An acknowledged item closes while the hold
    still fails, and the next re-check raises a new item with a new id.
- **Desk notices.** `closeDeskNotice(ctx, subjectKey, byUserId?, note?)` already takes a note (4/5 added it). The note is
  stored as the item's answer.
- **CI runs (3/5, `ci-runs.ts`).** `requestCiRun(ctx, { projectId, repoId, commit, trigger: 'manual' | 'auto', force?, by })`
  joins a running run for the same key (`in_flight`), reuses a passed or failed result unless `force`, and otherwise
  starts a new run (`started`). There is no `queued` state: a run is `running` from the moment it is asked for.
  `requestCiRuns` is the batch form. A `failed` result is never asked for again automatically ("the Owner runs it again
  by hand", `ciRequestsFor`).
- **Results.** `ci_runs.jobs` holds `CiJobResult[]` (`packages/shared/src/delivery/ci-run.ts`) with these fields:
  - `name`, `status` (`passed` / `failed` / `timed_out` / `error` / `skipped`), `durationMs`, `summary`;
  - `failingStep: { index, name, command } | null` and `steps[]`;
  - `logTail: string[]`, masked on the runner. Every byte goes through `redactSecrets`, and granted secret values are
    registered with `registerSecret` (`apps/runner/src/ci/secrets.ts:122`), so they are masked as literals;
  - `logPath`, the full masked log, which stays on the workstation.
  There is no page for one run. 4/5 links to the repository's CI section of the Environments page with
  `ciResultLink(projectKey, repoName)`.
- **Environment status DTO.** `EnvironmentStatusDto` (`packages/shared/src/delivery/environments.ts`) has
  `ci: { runId, state, commit, repos } | null`, which is set only while a deploy is held. It comes from
  `GET /projects/:id/environments/status` (`useEnvStatus(projectId)` on the web). `EnvironmentCard.tsx` renders
  `<CiHoldBanner env ci={status?.ci} />` (`components/environments/CiHoldBanner.tsx`).
- **Who may act on a Desk item.** `canAnswerItem` (`apps/server/src/queries/desk.ts`) has no line for `ci_blocked`, so it
  falls to "project owner only". The precedent for "Owner or manager" is `manual_qa`:
  `isProjectMember(role) || isOrgManager({ orgRole })`.
- **Creating a card.** `createCardIn(ctx, tx, user, req, acting)` (`commands/cards.ts:245`) creates a user-made **draft**
  inside the caller's transaction. `spawnCardEvent` makes system children that go straight to work, which is not wanted
  here. `cardMessage(card, author, kind, body, data)` (`commands/common.ts:32`) builds a thread message.
- **Masking.** `maskSecrets` (`packages/shared/src/platform/sanitize.ts:34`) masks tokens and credentials and keeps paths
  readable. 4/5's Desk item uses `maskText`, which also shortens paths and hides ids and e-mail addresses.
- **User guide.** `docs/USER-GUIDE.md` §4.27 has the "CI checks" text and 4/5's gate text. The contents list holds `###`
  headings only, so a `####` subsection under 4.27 does not renumber 4.28 and later.

## Options compared

### A. Where the manual trigger runs

| Option | Same path as automatic | Effort | Verdict |
| --- | --- | --- | --- |
| A1. A new `requestEnvCi` in 4/5's `ci-gate.ts`, composed only of 4/5's exported pieces (`ensureCiCommitSet`, `collectCiFacts`, `requestCiRuns`, `reconcileCiHolds`) and a target resolution extracted from `previewDeployCommit` | Yes: one resolver (`resolveDeployCommit`), one runner request, and settling through 4/5's `onCiRunFinished` → `reconcileCiHolds` | Small–medium | **Chosen** |
| A2. Refactor `requestDeployRunNow` so its CI block becomes a function and call that | Same path, but it touches the deploy request (locks, refusals, holds) of a card that has just merged | Medium, risky | Rejected |
| A3. Start a deploy request so automatic mode kicks in | Same path, but it deploys on a pass that nobody asked for | Small | Rejected |

### B. Where the streak and the fix-card link live

| Option | Survives an acknowledged Desk item | Idempotent | Verdict |
| --- | --- | --- | --- |
| B1. A new `ci_streaks` projection opened and closed from 4/5's `refreshCiBlockNotice`, plus `ci_fix_cards (streak_id, card_id, repo_id)`, guarded by a lock on the streak row | Yes | Yes | **Chosen** |
| B2. Use the open Desk item's id as the streak id | No: Acknowledge closes the item, the next re-check raises a new one, and the link is lost (a second fix card becomes possible) | Yes while the item lives | Rejected |
| B3. Store the link in the Desk item `data` | No (same reason; 4/5 also rewrites `data` on every update) | Weak | Rejected |

### C. Fresh runs or reuse on a manual trigger

Automatic mode keeps an earlier result when the commit did not change, and never asks for a `failed` result again. A
manual press is made to check again: after a flaky failure, after the Owner approved changed CI checks, or "after all
the cards finished". So the manual trigger asks for **fresh runs** of every covered repository (`force: true`). 3/5
already joins a run that is still running for the same repository and commit (`in_flight`) instead of starting a second
one.

## Design

### 1. Shared (`packages/shared`)

New file `src/delivery/ci-manual.ts`, exported from `delivery/index.ts`. It is kept apart from `ci.ts`, `ci-run.ts`,
`gate.ts` and `recipe.ts`.

```ts
/** Run CI now / create the fix card: the project's owner or manager, or an Owner or Admin of the organization. */
export const canRunCiManually = (role: ProjectRole, orgRole: OrgRole | null): boolean =>
  isProjectMember(role) || isOrgManager({ orgRole });

export const CiFixSplitSchema = z.enum(['one', 'per_repo']);
export const RunCiNowResponseSchema = z.object({
  checkId: z.uuid(),
  alreadyRunning: z.boolean(),
  commit: z.string(),                       // the deploy commit checked
  heldDeploy: z.boolean(),                  // true: the commit of the held deploy (what deploys on a pass)
  targets: z.array(z.object({ repoName: z.string(), commit: z.string(), shortSha: z.string(),
    state: z.enum(['started', 'joined', 'refused']), reason: z.string().nullable() })),
  notChecked: z.array(z.string()),          // repositories in the deploy without approved CI checks
});
export const CreateCiFixCardRequestSchema = z.object({ split: CiFixSplitSchema.default('one') });
export const CiFixCardsResponseSchema = z.object({
  created: z.boolean(),                     // false: the streak already had its card(s); nothing was created
  cards: z.array(z.object({ id: z.uuid(), ref: z.string(), repoName: z.string().nullable() })),
});
/** Beside EnvironmentStatusDto.ci (4/5), which is null when no deploy is held. */
export const EnvCiManualDtoSchema = z.object({
  requiresCi: z.boolean(),                  // the environment's gate has checksPassed: 'ci'
  canRunCi: z.boolean(),                    // canRunCiManually for this viewer
  manualCheck: z.object({ checkId: z.uuid(), by: z.string(), at: z.string(), settled: z.boolean(),
    verdict: z.enum(['passed', 'failed', 'error']).nullable() }).nullable(),   // the newest one
  streak: z.object({ id: z.uuid(), since: z.string() }).nullable(),            // the open failing streak
  fixCards: z.array(z.object({ id: z.uuid(), ref: z.string(), title: z.string(), status: z.string(),
    repoName: z.string().nullable() })),
});

/** The facts one fix card or comment is written from (built by the server from 3/5's results). */
export interface CiFailureFacts {
  projectKey: string; env: string; envLabel: string; workingBranch: string | null;
  since: string | null;                     // when the streak started (ISO)
  repos: Array<{
    repoId: string; repoName: string; commit: string; shortSha: string;
    resultLink: string;                     // 4/5's ciResultLink(projectKey, repoName)
    error: string | null;                   // the run could not run at all (ci_runs.error / refused reason)
    jobs: Array<{ name: string; status: string; durationMs: number | null; summary: string;
                  failedStep: { index: number; name: string } | null; logTail: string[] }>;
  }>;                                       // failing repositories only, in deploy order (deployed repo first)
}

export function ciFixCardDraft(f: CiFailureFacts, only?: string /* repoId */): {
  title: string;
  fields: { context: string; requirements: string; acceptanceCriteria: string[]; constraints: string; testPlan: string };
};
export function ciFailureComment(f: CiFailureFacts, opts: { only?: string; by: string; at: string }): string;
export function ciPassesAgainNote(fixRefs: string[]): string;   // 'CI passes again' | 'CI passes again. Fix card: GWP-1.' | '… Fix cards: GWP-1, GWP-2.'
export function ciExcerpt(logTail: string[]): string;           // stripAnsi -> maskSecrets per line -> last 40 lines, at most 4000 chars
```

`ciPassesAgainNote([])` must return exactly 4/5's `CI_PASSES_AGAIN` text (`'CI passes again'`), so nothing changes when
there is no fix card. Move the constant to shared (`CI_PASSES_AGAIN`) and re-export it from `ci-gate.ts` so 4/5's tests
keep passing.

Rules of `ciFixCardDraft` (pure, deterministic, tested):

- **Title.** One repository: `Fix failing CI: acme/web (3f2a1c9)`. Several: `Fix failing CI: acme/hosting, acme/core`
  (at most 3 names, then `and N more`, at most 300 characters).
- **Context** (markdown):
  - One line: "CI fails for <envLabel>, so deploys to it are blocked. Failing since <since>."
  - Then per failing repository: `### <repo> on <shortSha>`. If the run could not run at all, add "CI could not run:
    <masked error>". Then each job whose status is `failed`, `timed_out` or `error`, with its summary, its failing step
    ("step 4 'Run tests'"), its duration, a `[Full results](<resultLink>)` link and the masked excerpt in a fenced block.
    The fence is longer than any run of backticks in the excerpt.
  - Then one line "Passed: lint, build" for that repository's passing jobs.
  - The whole context is at most 20 000 characters. If it is longer, the remaining jobs become "N more failing jobs:
    see the full results".
- **Requirements.** "Make the CI checks pass for <repos> on the working branch (<branch>). Fix the cause in the code,
  tests or build; do not remove or weaken the approved CI checks (a change to them needs the Owner's approval
  again)."
- **acceptanceCriteria.** Exactly `["CI passes for <repos> on the working branch"]`, plus one line per failing job:
  `"<repo>: job <name> passes"`.
- **Constraints.** "Card work and merges continue while <envLabel> is blocked. When this card has merged, press Run CI
  now on the <envLabel> card (or wait for the next automatic check)."
- **testPlan.** The failing steps' commands are not copied (only the names): "Run the failing jobs' steps locally (see
  the CI checks on the Environments page)".

`ciExcerpt` is called on every log line, even though the runner already masks (defence in depth). No step command,
secret name, grant or environment value is copied into the card.

### 2. Server (`apps/server`)

#### 2.1 `requestEnvCi`: the one CI-for-an-environment entry point (assumption 1, revised)

4/5 has no such function, so this card adds one **in 4/5's module** `src/delivery/ci-gate.ts`. It does not copy the
resolver. It composes what 4/5 and 3/5 already export:

```ts
export async function requestEnvCi(ctx: Ctx, p: {
  projectId: string; env: string; trigger: 'manual' | 'auto'; force: boolean; by: string | null;
}): Promise<{ commit: string; heldDeploy: boolean; facts: CiGateFacts; answers: Array<{ repoId: string; commit: string; answer: CiRunAnswer }> }>
```

1. **Which commit.** The commit the next deploy of the environment would use:
   - **A deploy is held** (newest non-trial `deploy_runs` row of the environment with `status='waiting_ci'`): its
     `commit` and `workstation_id`. 4/5 releases exactly that commit on a pass ("the commit that passed CI is the
     commit that deploys"), and it re-asks a held working-branch deploy at the new tip on every merge (`runCiRecheck`).
     So this is the working-branch head in the normal case.
   - **Nothing is held**: the resolution of `previewDeployCommit`. Extract its body into an exported
     `resolveEnvDeployTarget(ctx, projectId, { env, target?, commit? })` in `runs.ts`. It returns
     `{ project, env, target, ws, repo, gates, live, resolved }`, and `previewDeployCommit` becomes a thin wrapper that
     maps `resolved` to its DTO. This is a pure extraction with no behaviour change; the existing preview tests cover it.
     `resolveDeployCommit` stays the only resolver.
2. **The gate must ask for CI.** If `!gatesRequireCi(gates)`, return 409 `ci_not_required`: "<env> does not wait for CI
   checks".
3. **The repositories.** `ensureCiCommitSet(ctx, { projectId, repo, commit, workstationId })`, then
   `collectCiFacts(ctx.pool, { projectId, repo, commit, notReadReason })`. If the facts are not known, return 409
   `commit_unresolved` with 4/5's reason (for example the workstation is offline).
4. **The runs.** Every covered repository that is not awaiting approval and has a full sha gets a request:
   `requestCiRuns(ctx, targets.map(t => ({ projectId, repoId, commit, trigger: p.trigger, force: p.force, by: p.by })))`.
   With `force`, 3/5 joins a running run (`in_flight`) or starts a fresh one. If no repository is covered, return 409
   `ci_not_covered`: "No repository in this deploy has approved CI checks".
5. **Show it at once.** Call `reconcileCiHolds(ctx, projectId)`. The held run's snapshot then shows the fresh runs as
   `running`, the banner says "Waiting for CI checks", and the Desk item stays open (4/5 keeps it while a hold is
   `pending`).

Settling is 4/5's own path and does not change: each finished run → `onCiRunFinished` → `reconcileCiHolds` →
`refreshCiBlockNotice` updates the hold, releases the deploy on a pass, and updates or closes the Desk item.

**With no held deploy**, a manual run records results only. They count for the next deploy, because `collectCiFacts`
reads the newest result. No Desk item and no streak are opened: automatic mode would not open them without a deploy
either. The environment card shows the manual check's verdict from `ciManual.manualCheck` (2.5).

#### 2.2 `ci-manual.ts`: routes and the manual check

New file `src/delivery/ci-manual.ts`.

**Permission.** This is the one helper both routes use:

```ts
async function ciActorOrThrow(ctx, user, projectId): Promise<Row> {
  const p = await loadVisibleProject(ctx.pool, user.id, projectId);    // 404 for non-members
  const orgRole = await orgRoleOf(ctx.pool, user.id, p.org_id);
  if (!canRunCiManually(p.my_role, orgRole))
    throw forbidden('only the project owner or a manager runs CI by hand or creates the fix card');
  if (p.status !== 'active') throw conflict('project_archived', 'this project is archived');
  return p;
}
```

These are session routes only. Agents and runners have no route to them.

**`runCiNow(ctx, user, projectId, env)`.**

1. `ciActorOrThrow`.
2. In one transaction, take `pg_advisory_xact_lock(hashtext('ci_manual:'||projectId||':'||env))`. If an unsettled
   `ci_manual_checks` row exists for (project, env), return it with `alreadyRunning: true` and ask for nothing.
3. `requestEnvCi(ctx, { projectId, env, trigger: 'manual', force: true, by: user.id })`.
4. Append `CiManualCheckRequested { orgId, projectId, env, checkId, commit, targets: [{ repoId, commit, ciRunId }], by }`
   (audience project), recording only the targets that got a run (`started` or `in_flight`). The projection writes
   `ci_manual_checks`. If no target got a run (every request was refused), append `CiManualCheckSettled` at once with
   `verdict: 'error'`.
5. Return 202 with `RunCiNowResponse`. `refused` targets carry 3/5's message, for example "no computer of the project can
   run CI checks …".

**Settling a manual check.** Add one lazy-imported call at the end of 3/5's `onCiRunFinished`, after `reconcileCiHolds`:
`settleManualChecks(ctx, projectId)`. For each unsettled check of the project whose runs are all finished:

- append `CiManualCheckSettled { checkId, verdict }`. The verdict is `passed` if every run passed, `error` if none failed
  but one ended in an error, else `failed`;
- if the verdict is not `passed`, the environment has an open streak (2.3), and that streak has live fix cards, post
  **one comment per fix card**: `cardMessage(card, { kind: 'system' }, 'comment', ciFailureComment(facts, { only:
  card.repoId ?? undefined, by, at }), { ciCheckId, streakId })`.
  - The comment starts "Run CI now by <name> on <date>: still failing".
  - A per-repository card only gets its own repository's failures. If that repository now passes, the comment says
    "<repo> passes now; the remaining failures are tracked on <other refs>".
- **An automatic settle posts no comment.** Commenting on every merge would be noise; the Desk item already shows the
  latest state.

#### 2.3 The failing streak (assumption 3, revised)

4/5 has no streak record, and its Desk item can be acknowledged and raised again, so this card adds a small projection
driven from 4/5's `refreshCiBlockNotice`. This is the only change to that function besides the close note:

- **Failing branch** (a hold is `failing`, just before or after `upsertDeskNotice`): `ensureCiStreak(ctx, { orgId,
  projectId, env, deskItemId })`. Inside `withAppendTx`, it takes `pg_advisory_xact_lock(hashtext('ci_streak:'||p||':'||env))`.
  If no open streak exists, it appends `CiStreakOpened { streakId, orgId, projectId, env, openedAt, carriedFixCards }`.
  If the open streak's Desk item id changed (an acknowledged item was raised again), it appends
  `CiStreakDeskItemChanged { streakId, deskItemId }`.
- **Pending branch** (a newer commit is being checked): nothing. The streak stays open, exactly like 4/5's Desk item.
- **Close branch:**
  - With `CI_PASSES_AGAIN`, read the open streak's live fix cards, close the Desk item with
    `closeDeskNotice(ctx, key, undefined, ciPassesAgainNote(refs))`, append `CiStreakClosed { streakId, reason: 'passed' }`,
    and post one system comment on each fix card: "CI passes again for <repos> on <shortSha> (<envLabel>). This card
    can be closed when its own work is done." The card is not moved or closed automatically.
  - With `CI_HOLD_GONE` (the held deploy was cancelled or replaced), close the item as 4/5 does today and append
    `CiStreakClosed { reason: 'hold_gone' }`.
- **No duplicate after a dropped hold.** When `CiStreakOpened` opens a streak for an environment whose previous streak
  closed with `hold_gone`, `carriedFixCards` lists that streak's live fix cards (not cancelled, not done). The projection
  links them to the new streak. CI that never passed in between keeps its one card.
- **Acknowledge.** An acknowledged Desk item no longer ends anything. The streak, and with it the fix-card link, stays
  until CI passes again.

#### 2.4 `createCiFixCard(ctx, user, projectId, env, { split })`

Everything runs in one `withAppendTx`:

1. `ciActorOrThrow`.
2. `SELECT … FROM ci_streaks WHERE project_id=$1 AND env=$2 AND closed_at IS NULL FOR UPDATE`. If there is no open
   streak: 409 `ci_not_failing`, "CI is not failing for <env>: there is nothing to fix".
3. Read `ci_fix_cards` for the streak, joined to `cards`, and ignore cancelled cards. If any are left, return
   `{ created: false, cards }` (200) and create nothing. A double click, two tabs, or the Desk and the environment card
   at once all get the same answer, because the row lock serializes them.
4. Build `CiFailureFacts` the way 4/5's `ciBlockedNotice` reads them:
   - take the repositories of the newest held run's snapshot;
   - for each one, take its newest **finished** `ci_runs` row for (repository, commit, current approved sha256) with
     status `failed` or `error`; a repository whose hold state is `refused` uses its `reason` as `error`;
   - keep only the failing repositories, in deploy order.
   If no failing result is found (CI is running again for every repository), return 409 `ci_running`: "CI is running
   again for <env>: wait for the result".
5. Decide the split:
   - `split === 'one'`, or only one repository fails: **one** card. Its `repoId` is the first failing repository: the
     deployed repository when it fails, else the first failing submodule repository. The context names all of them.
   - `split === 'per_repo'` and more than one repository fails: one card per failing repository, each with its own
     `repoId`, using `ciFixCardDraft(facts, repoId)`.
6. Create each card with `createCardIn(ctx, tx, user, { projectId, title, cardType, fields, repoId }, { origin: 'manual' })`:
   - no `specify`, so it stays a **draft** and the project's usual flow decides the rest;
   - the owner is the pressing user;
   - `cardType` is `'bug'` when `resolveCardWorkflow(tx, project, 'bug')` resolves, else `'feature'`.
7. Append `CiFixCardsCreated { orgId, projectId, env, streakId, cards: [{ cardId, ref, repoId }], by }`. The projection
   inserts the `ci_fix_cards` rows.
8. On each card, add one system comment: "Created from the failing CI of <envLabel>. Later manual runs add their failures
   here."
9. Return `{ created: true, cards }` (201).

Cancelled fix cards do not count. If the only fix card of a streak was cancelled, the button shows **Create a card to
fix CI** again and a new card is linked to the same streak. A **done** fix card still counts ("Open fix card"), because
the Owner may reopen it.

#### 2.5 Migration, events, routes and the read model

**Migration** `apps/server/migrations/3034_ci_manual.sql` (take the next free number at build time; 3033 is the last
today):

```sql
CREATE TABLE ci_streaks (
  streak_id    uuid PRIMARY KEY,
  project_id   uuid NOT NULL,
  env          text NOT NULL,
  desk_item_id uuid,                    -- the current "is blocked" Desk item (it can be raised again)
  opened_at    timestamptz NOT NULL,
  closed_at    timestamptz,
  close_reason text CHECK (close_reason IN ('passed','hold_gone'))
);
CREATE UNIQUE INDEX ci_streaks_open ON ci_streaks (project_id, env) WHERE closed_at IS NULL;
CREATE TABLE ci_fix_cards (
  streak_id  uuid NOT NULL,
  project_id uuid NOT NULL,
  env        text NOT NULL,
  card_id    uuid NOT NULL,
  repo_id    uuid,                     -- null: one card for all failing repositories
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (streak_id, card_id)
);
CREATE INDEX ci_fix_cards_project_env ON ci_fix_cards (project_id, env);
CREATE TABLE ci_manual_checks (
  check_id     uuid PRIMARY KEY,
  project_id   uuid NOT NULL,
  env          text NOT NULL,
  commit       text NOT NULL,
  targets      jsonb NOT NULL,         -- [{repoId, commit, ciRunId}]
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL,
  settled_at   timestamptz,
  verdict      text CHECK (verdict IN ('passed','failed','error'))
);
CREATE UNIQUE INDEX ci_manual_checks_open ON ci_manual_checks (project_id, env) WHERE settled_at IS NULL;
```

There are no foreign keys, matching the other delivery projections (rebuilt by replay). The new events go in
`packages/shared/src/events/delivery.ts`. They hold no log text, and they are replay-safe (the projection uses
`ON CONFLICT DO NOTHING`):

- `CiManualCheckRequested` and `CiManualCheckSettled`;
- `CiStreakOpened`, `CiStreakDeskItemChanged` and `CiStreakClosed`;
- `CiFixCardsCreated`.

**Routes** go in `apps/server/src/routes/delivery.ts` (schemas from shared):

| Method | Path | Who | Answer |
| --- | --- | --- | --- |
| POST | `/api/projects/:id/delivery/environments/:env/ci/run` | `canRunCiManually` | 202 `RunCiNowResponse` |
| POST | `/api/projects/:id/delivery/environments/:env/ci/fix-card` | `canRunCiManually` | 201/200 `CiFixCardsResponse` |

**Read model** (assumption 7 holds, with one placement change). 4/5's per-environment CI state is
`EnvironmentStatusDto.ci`, read by the environment card through `useEnvStatus`. It is `null` when no deploy is held, but
**Run CI now** must also show when nothing is held. So add a sibling field `ciManual: EnvCiManualDto | null`
(optional in the schema) to `EnvironmentStatusDto`, filled in `apps/server/src/delivery/environments.ts`:

- `null` when the environment's gate does not require CI;
- `canRunCi` is computed for the viewer on the server;
- `manualCheck` is the newest `ci_manual_checks` row;
- `streak` is the open `ci_streaks` row;
- `fixCards` are the live cards of the open streak.

Read these with one query per project, not per environment.

**The Desk** (`queries/desk.ts canAnswerItem`) gets one new line before the `r.project_id` fallback, importing
`CI_BLOCKED_SUBKIND` from `delivery/ci-gate.ts`:

```ts
if (r.subkind === CI_BLOCKED_SUBKIND) return isProjectMember(role) || isOrgManager({ orgRole });
```

so `canAnswer` (and the actions) follow the same rule. Other roles see the item read-only, without the actions, if they
see it at all.

**Merges are never paused.** This card does not touch `commands/finalize.ts`, the merge queue, card stages or claims.
The CI block lives only in the deploy gate (4/5). `createCiFixCard` adds a draft card and never sets dependencies or
blocks other cards. The only changes to 4/5's own code are:

- `requestEnvCi` (new);
- the streak hooks and the close note in `refreshCiBlockNotice`;
- the `settleManualChecks` call in `onCiRunFinished`;
- the `resolveEnvDeployTarget` extraction from `previewDeployCommit`.

`requestDeployRunNow` is not changed.

### 3. Web (`apps/web`)

- `api/queries/ci-manual.ts`: `useRunCiNow(projectId)` and `useCreateCiFixCard(projectId)`. Both invalidate the
  `useEnvStatus(projectId)` query, `statusKey(projectId)` and the Desk list. While
  `ciManual.manualCheck && !ciManual.manualCheck.settled`, `useEnvStatus` refetches every 5 s.
- `components/delivery/CiManualActions.tsx` (new) is used in both places. Its props are `{ projectId, env, envLabel,
  ciManual, failingRepos }`, and it renders nothing when `!ciManual?.canRunCi`. It shows:
  - **Run CI now** (`data-testid="ci-run-now-<env>"`). While a manual check is unsettled the button is disabled with
    "CI is running (started by <name>)". After a press, a toast shows "Running CI for acme/web (3f2a1c9), acme/core
    (9b1e0d2)". If any repository is not checked or was refused, it adds "Not checked: …" or "Could not start: …".
    Server errors show inline in an `ErrorBox`.
  - When `ciManual.streak` is set and `fixCards` is empty: **Create a card to fix CI** (`ci-fix-create-<env>`).
    - With one failing repository it creates the card at once.
    - With several, a `Dialog` asks "One card for all failing repositories (recommended)" or "One card per repository".
  - When `fixCards` is not empty: **Open fix card** (`ci-fix-open-<env>`), a `Link` to `/cards/<ref>` (one per card when
    split), and the line "Fix card: GWP-123 (Draft)". It never shows a create button next to an existing card.
  - With no held deploy and a settled manual check, one line: "Last manual check: failed in acme/web (the next deploy
    waits for CI)" or "Last manual check: passed".
- `EnvironmentCard.tsx` / `CiHoldBanner.tsx`:
  - Render `<CiManualActions>` inside 4/5's `CiHoldBanner` when `ci.state === 'failing'` (pass `ciManual` through).
  - When `ciManual` is set but the environment is not blocked, add **Run CI now** to the card's "…" menu (canRunCi
    only), so the Owner can check before a release.
  - Do not add a second primary button: the card keeps exactly one primary action.
- `pages/Desk.tsx`: next to 4/5's `<CiBlockedBlock data={item.data} />`, for `item.status === 'open' && item.canAnswer`,
  render a new `components/desk/CiBlockedActions.tsx`. It reads `item.data.projectId` and `item.data.env`, calls
  `useEnvStatus(projectId)`, picks the environment and renders `CiManualActions` from the **live** `ciManual`. It must
  not read the fix-card link from the item's stored `data`, because that changes after the item was raised.
  4/5's generic Acknowledge stays. Acknowledging no longer loses the fix card (2.3).

### 4. Docs

- **`docs/USER-GUIDE.md`:** a new `#### CI in Guildwise: from your checks to a blocked or resumed UAT` directly after 4/5's
  CI text in 4.27. A `####` heading leaves the contents and the section numbers alone. It covers, end to end:
  - defining checks per repository;
  - **Import from GitHub Actions**, and what is skipped or needs a decision;
  - the Owner's approval by hash and re-approval on change;
  - secrets as names with a per-job grant;
  - the default `ci` rule on UAT;
  - automatic runs before a gated deploy, on the exact commits including submodule pins;
  - "Blocked: CI failing" and the single Desk item per failing streak;
  - cards keep merging;
  - automatic resume and "CI passes again";
  - **Run CI now** (who may press it; which commit: the held deploy's, else the one the next deploy would build; fresh
    runs; with no held deploy the result counts for the next deploy);
  - **Create a card to fix CI** (shown while a deploy is blocked; one card or one per repository; the content; Open fix
    card; comments after manual runs; named when the item closes; Acknowledge does not lose it).
  Also add one row to the "Troubleshooting" table: "UAT says Blocked: CI failing".
- **`apps/web/src/help/articles/phases.md`:** a `### Run CI now and the fix card {#ci-manual}` subsection under the CI
  checks section.
- **`apps/web/src/help/page-help-content.ts`:** controls "Run CI now" and "Create a card to fix CI / Open fix card" on
  `/p/:projectKey/environments`. Add the Desk page entry if the Desk has a page-help list of item kinds.
- **What's new:** `apps/web/src/whats-new/entries/2026-12-<dd>-ci-manual.md` (`audience: all`,
  `help: /help/phases#ci-manual`).

## How each acceptance criterion maps to the design

| Acceptance criterion | Design |
| --- | --- |
| Trigger from the environment card and the Desk item; runs on the next deploy's commits; the gate, banner and Desk item update | `CiManualActions` in `CiHoldBanner`, the card menu and `CiBlockedActions` → `POST …/ci/run` → `requestEnvCi({ trigger: 'manual', force: true })`. That checks the held deploy's commit, or else uses `resolveEnvDeployTarget` → `resolveDeployCommit`, then 4/5's `ensureCiCommitSet` / `collectCiFacts`, 3/5's `requestCiRuns`, and 4/5's `reconcileCiHolds` and settle path, which update the hold, banner and Desk item |
| Other cards still merge while UAT is blocked | Nothing in finalize, the merge path or `requestDeployRunNow` changes; the block exists only in the deploy gate; the fix card is a plain draft with no dependencies |
| Create makes exactly one card with repositories, commits, jobs, steps, excerpts, links and the AC | `createCiFixCard` with the `ci_streaks` row lock → `createCardIn` (draft) with `ciFixCardDraft` content; masked `ciExcerpt`; `ciResultLink` links; AC `CI passes for <repos> on the working branch`; `per_repo` only by an explicit choice |
| Afterwards both places link to it; pressing again opens it; a new manual run comments | `ci_fix_cards` → `ciManual.fixCards` → "Open fix card"; a second POST returns `created: false` with the same cards; `settleManualChecks` comments after a settled manual check; the streak survives Acknowledge and a dropped hold carries its cards |
| When CI passes, the Desk item closes with "CI passes again" naming the fix card | `refreshCiBlockNotice` close branch → `closeDeskNotice(…, ciPassesAgainNote(refs))` → stored as the item's answer |
| Only the Owner or a manager; others do not see the actions | `canRunCiManually` (shared), enforced by `ciActorOrThrow` (403) and used for `ciManual.canRunCi` and `canAnswerItem`; the UI renders nothing without it |
| User guide section, end to end | §4 |

## Tests (what the builder writes; unit only)

- **Shared** `packages/shared/test/ci-manual.test.ts`:
  - `ciFixCardDraft` with one repository: the title, the context with the job, step, duration, link and excerpt, and
    the AC text exactly;
  - with two repositories, both named and in deploy order;
  - a repository that could not run (`error`);
  - `only` filtering;
  - the 20 000-character cap;
  - fences that survive backticks;
  - `ciExcerpt` masks `Bearer …`, `ghp_…`, `password=…` and URL credentials, strips ANSI and keeps the last 40 lines;
  - `ciFailureComment`, including the "passes now" line;
  - `canRunCiManually` for each role pair;
  - `ciPassesAgainNote` for 0 refs (exactly `'CI passes again'`), 1 ref and 2 refs.
- **Server** `apps/server/test/ci-manual.test.ts` (Postgres, with 3/5's runner faked at `enqueueRunnerCommand` and the
  commit probe stubbed as in 4/5's `ci-gate` tests):
  - **Same commits.** With no hold, `runCiNow` asks for the (repo, commit) set that `previewDeployCommit` plus the pins
    give. With a held deploy, it asks for the held commit's set.
  - `force: true` and `trigger: 'manual'` reach `requestCiRun`. A failed result for the same key gets a new run; a
    running one is joined.
  - A second `runCiNow` while unsettled returns `alreadyRunning` and asks for nothing new.
  - `ci_not_required`, `ci_not_covered` and `commit_unresolved`.
  - The `previewDeployCommit` tests still pass after the extraction.
  - **Roles:** owner and manager succeed; a non-member gets 404; an org Member who is not on the project gets 404.
    Assert `ciManual.canRunCi` in the status DTO for each.
  - **Streak:** a failing hold opens one streak. Acknowledging the Desk item and re-checking keeps the same streak (with
    the new desk item id). Passing closes it with `passed`. Cancelling the hold closes it with `hold_gone`, and a new
    failing hold carries the live fix card.
  - `createCiFixCard` with no open streak gives 409.
  - With one failing repository, one draft card with the expected fields and `repoId`, and one `CiFixCardsCreated`.
  - With two failing repositories, one card by default and two with `per_repo`.
  - **Idempotent:** a second call returns `created: false` and the same ids, and the card count is unchanged. Two
    concurrent calls create exactly one card (`Promise.all` on two connections).
  - After the fix card is cancelled, create works again.
  - A manual check settling while still failing posts one comment per fix card. An automatic settle posts none.
  - The streak closing gives a Desk answer of `CI passes again. Fix card: <ref>.`, and with no fix card exactly
    `CI passes again` (4/5's tests unchanged).
  - The comment and card text never contain an unmasked token planted in a log tail.
  - `canAnswerItem` for the CI subkind.
- **Web** `CiManualActions.test.tsx`:
  - hidden without `canRunCi`;
  - Run CI now is disabled while a check is running;
  - Create, then Open fix card;
  - the split dialog only with several failing repositories.
  `desk-ci-blocked-actions.test.tsx`: the actions render on an open CI item when the user can answer, from the live
  status and not from `item.data`.
- **For the testers** (not run by the builder; integration and E2E):
  - With a mock runner: block UAT, merge another card (it merges), Run CI now, create the fix card, fix and pass, and
    check that the Desk item closes and names the card.
  - E2E under `e2e/**` follows the card's test plan.

## Assumption review (against the merged 3/5 and 4/5, base 58636df2)

| # | Assumption | Holds? | What the code shows / what changed |
| --- | --- | --- | --- |
| 1 | 4/5 has one entry point that resolves an environment's CI targets and asks for the runs, callable without a deploy | **No** | The CI request is inline in `requestDeployRunNow` and `afterCiHold`, always with `trigger: 'auto'`. Added `requestEnvCi` in `ci-gate.ts`, composed of 4/5's exported `ensureCiCommitSet` / `collectCiFacts` / `reconcileCiHolds` and 3/5's `requestCiRuns`. The commit is the held deploy's, or else comes from `resolveEnvDeployTarget`, a behaviour-neutral extraction from `previewDeployCommit`. `requestDeployRunNow` is not refactored |
| 2 | 3/5's request accepts `force` and joins a queued or running run | Yes | `CiRunRequest.force` skips reuse of passed/failed results; a `running` run for the same key is returned as `in_flight` (there is no `queued` state) |
| 3 | 4/5 records a failing streak with an id, open/closed state and the Desk item, and settles after every run | **No** (settle: yes) | The settle path exists (`onCiRunFinished` → `reconcileCiHolds` → `refreshCiBlockNotice`), but there is no streak record. The open Desk item stands in for it, and the generic alert's Acknowledge closes it while CI still fails. Added the `ci_streaks` projection driven from `refreshCiBlockNotice` (open on failing, close on passes-again or hold-gone, carry fix cards over a dropped hold) |
| 4 | The Desk item is a `raiseDeskNotice` alert with an exported subkind and data `{ projectId, env, streakId }` | **Partly** | `CI_BLOCKED_SUBKIND` and `ciBlockedKey` are exported, but the item is raised with `upsertDeskNotice` and its data is `{ projectId, env, runId, repos }`. No `streakId` is added: the web reads `projectId` and `env` from the data and live state from `useEnvStatus`. The Desk gets `CiBlockedActions` next to 4/5's `CiBlockedBlock` |
| 5 | 4/5 closes the item through `closeDeskNotice` with "CI passes again" | Yes | `closeDeskNotice` already has `note`; `refreshCiBlockNotice` passes the `CI_PASSES_AGAIN` literal, which is replaced by `ciPassesAgainNote(refs)` (identical text with no fix card) |
| 6 | 3/5 stores per job pass/fail, duration, failing step, a log tail masked on the runner, and a link to a full-results view | **Partly** | Jobs, durations, the failing step (`index`, `name`, `command`) and runner masking (pattern masking plus registered granted values) hold. `logTail` is `string[]`, and there is **no results view**: links use 4/5's `ciResultLink(projectKey, repoName)` (Environments page, the repository's CI section) |
| 7 | 4/5 exposes a per-environment CI state DTO the environment card already fetches | Yes | `EnvironmentStatusDto.ci` via `useEnvStatus`. It is null when nothing is held, so the new fields go in a sibling `ciManual`, not inside `ci` |

## Risks

- **Size.** About 1 000–1 300 changed lines across shared, server (migration, six events, projections, routes, hooks in
  4/5's module), web and docs. This is a large card.
- **Hooks in 4/5's code.** `refreshCiBlockNotice` and `onCiRunFinished` get small additions, and `previewDeployCommit` is
  split. Keep 4/5's tests green without editing their expectations. The only intended visible change to 4/5 is the
  close note when a fix card exists.
- **Streak bookkeeping.** `refreshCiBlockNotice` runs from several places (reconcile, deploy request, cancel, sweep). The
  advisory lock in `ensureCiStreak` and the partial unique index keep one open streak per environment.
- **Fresh runs cost time.** A manual press re-runs every covered repository. That is fine for an on-demand action and
  limited by 3/5's per-command queueing on the workstation.
- **No hold, no fix card.** A manual run with no held deploy records results but opens no streak, so "Create a card to
  fix CI" appears only once a deploy is blocked. This matches automatic mode. If the Owner wants a fix card from a
  manual check alone, `ensureCiStreak` can also be called when a manual check settles failing with no hold; that is a
  small follow-up.
- **Masking is best effort on the server.** `maskSecrets` catches common token shapes. The authoritative masking of
  granted values is on the runner (`registerSecret`).
- **Role meaning.** "Owner and manager" is read as the project's owner (which includes the organization's Owner and
  Admins) and its managers, the same as `manual_qa`. If the owner meant "Owner or Admin only" (the deploy rule),
  `canRunCiManually` is the one place to narrow.

## Recommendation

Add `requestEnvCi` to 4/5's `ci-gate.ts` as the one CI-for-an-environment entry point. It checks the held deploy's
commit, or else the commit `resolveDeployCommit` gives through an extraction of `previewDeployCommit`, and uses 4/5's
pins, facts and settle path with 3/5's `force`. Build Run CI now as a thin route over it. Keep the failing streak in a
small `ci_streaks` projection driven from `refreshCiBlockNotice`, so Acknowledge and a dropped hold do not lose the
link. Keep the fix-card link in `ci_fix_cards`, guarded by a lock on the streak row. Create the card through
`createCardIn` as a normal draft with content from a pure shared builder that masks every excerpt. Comment on it only
after manual runs, and name it when the Desk item closes with "CI passes again". Enforce "project owner or manager" on
the server with one shared predicate. Leave the merge path and `requestDeployRunNow` untouched.
