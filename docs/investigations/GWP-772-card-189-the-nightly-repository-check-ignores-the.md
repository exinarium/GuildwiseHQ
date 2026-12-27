# The nightly repository check ignores the project's "Commit as" setting

## Question

The nightly repository check (hygiene) saves the main clone's uncommitted files, and commits it keeps from a rewritten or
old branch, as git stash entries. On a machine with no git identity this fails with "No commit identity is set, so
nothing was committed". Every hosted card then shows "<repo>: Git error", even though Project settings > Commit as is
filled in. How should the project's identity reach those stash commits, using the same rules as every other runner
commit, without breaking mixed server and runner versions?

## Findings

### Root cause

`apps/runner/src/devops/saved-work.ts`:

```ts
async function identityEnv(cwd: string) {
  const id = await resolveCommitIdentity(cwd);   // no commitAs, no postAs
  return id ? commitEnv(id) : null;
}
```

`resolveCommitIdentity(cwd, commitAs?, postAs?)` (`apps/runner/src/git/identity.ts`) is the single resolver. Its order
is: app (postAs.source === 'app'), then project Commit as, then repo, global and system git config, then the GitHub
profile, then none. Because `identityEnv` passes neither the project setting nor the app entry, it only reaches the
git-config levels. Both `saveUncommittedWork` and `stashCommits` call it, so the failure reaches:

| Function | Called from | Hygiene path |
|---|---|---|
| `saveUncommittedWork` | `hygiene.ts` `saveWork` (via `stashOrDefer`) | dirty main clone (AC1) |
| `saveCommitsStash` -> `stashCommits` | `hygiene.ts` `realignRewritten` | rewritten working branch (AC2) |
| `migrateSavedWorkBranches` -> `stashCommits` | `hygieneRepo` | old `guildwise/saved-work/*` branches (AC2) |

`docs/RUNNER.md` ("Commit identity") already says that saved-work stashes use this resolver, with the project setting
first. The code does not match the documentation.

### What the check receives today

- The server builds the per-repository list in `apps/server/src/commands/hygiene.ts` `hygieneSpecFor`. It does **not**
  read `projects.commit_as`. (The planning note says it does, which is wrong.)
- That spec (`HygieneSpecSchema` / `HygieneRepoSpecSchema`, `packages/shared/src/hygiene/index.ts`) reaches the runner
  in two ways:
  1. `housekeeping.run` (`apps/server/src/commands/housekeeping.ts` `enqueueHousekeeping`). This is the routine run and
     the usual path today. It is handled by `apps/runner/src/devops/housekeeping.ts` `Housekeeping.once`.
  2. A DevOps hygiene request (`requestHygiene`, stored in `devops_requests.hygiene`, sent as `shift.start`
     `devops.hygiene`). It is handled by `apps/runner/src/shifts/supervisor.ts` `runHygieneShift` when `gitByRunner` is
     not set.
- Both carriers already send the workstation-wide **post-as plan** (`postAs`, built by `devopsPostAs`: the union over
  all projects on the workstation, one entry per remote URL). Hygiene uses it today for the app's auth
  (`devopsAppAuth` -> `HygieneDeps.appAuth`) and for sign-off (`signOffFor`). By design `devopsPostAs` never carries
  `commitAs`, because one DevOps request spans several projects.
- `HygieneDeps.identity` is the DevOps shift's own identity. It is resolved from the runner root, and on the
  housekeeping path without any project setting. It is the committer for rebases that a pull rewrites. It is **not** the
  right identity for saved work, and this card does not change it.
- `aom-cli.ts` `connectFallback` (named in the card) is an HTTP fetch helper and has nothing to do with the check.

### Warning clearing (AC6)

`HygieneRepoReported` (from `hygieneReportEvents`, used by both the DevOps request result and `housekeeping.result`
`applyRun`) is projected in `apps/server/src/projections/hygiene.ts`. A repository whose `problem` is null calls
`resolveSubject`, which closes every open `hygiene_findings` row for that repository on that workstation. The board
reads the warning from those rows (`BoardCardNotices.tsx`). **The clearing already works.** Once a stash has been saved
with the right identity, the next run finds the same content in the newest saved-work stash. It reports that stash and
makes no new commit (it still resolves the identity first, which is why every run fails today). So `problem` stays
null and the finding is resolved. AC6 needs a test, not a code change. `hygiene-schedule.test.ts:153` covers the
same thing for a conflict on the DevOps-request path; the housekeeping path and the `error` kind are not covered.

### Wire compatibility

`HygieneRepoSpecSchema`, `HygieneSpecSchema` and `HousekeepingRunPayloadSchema` are plain `z.object` (strip mode), with
no `.strict()` and no `.passthrough()`.
- **New server, older runner:** the older runner strips `commitAs` and behaves as today.
- **Older server, new runner:** `commitAs` is absent. The runner must then behave exactly as today, so it resolves from
  git config only. That includes **not** switching app repositories to the bot identity, because an older server also
  sends the post-as plan. So "field absent" must mean "today's fallback", not "no project setting".

## Options

### A. Identity per repository in the spec, app entry from the plan that is already sent (recommended)

- Add `commitAs: CommitAsSchema.nullable().optional()` to `HygieneRepoSpecSchema`. The server **always** sets it
  (`null` when the project has none). `undefined` therefore means an older server.
- The runner gets the app entry from the post-as plan it already receives, through a new `HygieneDeps.postAs(url)` that
  returns a `BoundPostAs` (`boundPostAsFor(plan, url, appProbe)`), the same binding every other commit path uses.
- In saved-work, `identityEnv` calls `resolveCommitIdentity(cwd, commitAs, postAs)`. There is no second rule set.

Pros: one optional field and no duplicated app data. The app identity goes through the same plan, the same probe and
the same `resolveCommitIdentity` as completion, release and shift commits. Compatibility is exact in both directions.

### B. Put the whole post-as entry in the spec as well (card brief's first idea)

This duplicates data the payload already carries, is a second source of truth for the app entry, and an
`AppTokenProbe` still has to be bound on the runner anyway. Rejected.

### C. Resolve on the runner from the DevOps shift's `msg.commitAs` / `HygieneDeps.identity`

That is one identity for many projects, and it does not exist on the housekeeping path. It is the wrong identity per
repository. Rejected.

## Recommendation: option A

### Data model and wire (packages/shared)

`packages/shared/src/hygiene/index.ts`, `HygieneRepoSpecSchema`:

```ts
  /**
   * The project's "Commit as" setting: the identity of the stash commits hygiene makes (saved work, kept commits).
   * null = the project has none. Absent = an older server: only the clone's and the workstation's git config, as before.
   */
  commitAs: CommitAsSchema.nullable().optional(),
```

Import `CommitAsSchema` from `../repo/commit-identity.ts`, and check for an import cycle. The protocol version does not
change. No new capability is needed.

### Server (apps/server)

- `commands/commit-as.ts`: move the parse out of `loadCommitAs` into an exported `commitAsOf(raw: unknown): CommitAs |
  null` (`CommitAsSchema.safeParse`). `loadCommitAs` then uses it, so there is one parse rule.
- `commands/hygiene.ts` `hygieneSpecFor`: add `p.commit_as` to the SELECT and set `commitAs: commitAsOf(r.commit_as)`
  on every repository (always present, `null` when unset). The DevOps request row (`devops_requests.hygiene`) and the
  `housekeeping.run` payload then hold the name and e-mail. Margaret asked whether that is acceptable. It is: the value
  is documented as "Not a secret", it is shown in Project settings, and `finalize.execute` / `shift.start` already store
  it in `runner_commands` payloads.
- Every caller (`requestHygiene`, `runHygieneNow`, `fireDueHygiene`, `enqueueHousekeeping`,
  `runHygieneForConfirmedRepo`, schedule actions) goes through `hygieneSpecFor`, so no caller changes.
  `enqueueHousekeeping` filters `full.repos`, so the field passes through.
- `HygieneRequested` and `requestHygiene`'s return value do not change; the identity is in the spec.

### Runner, saved-work.ts

```ts
/** Whose name the stash commits carry. Absent: an older server sent no identity; git config only, as before. */
export interface SavedWorkIdentity {
  commitAs?: CommitAs | null;
  postAs?: BoundPostAs | null;
}

/** null when no identity is set anywhere. Throws AppIdentityError when the repository's app cannot be used. */
async function identityEnv(cwd: string, who?: SavedWorkIdentity): Promise<Record<string, string> | null> {
  const id = await resolveCommitIdentity(cwd, who?.commitAs, who?.postAs);
  return id ? commitEnv(id) : null;
}
```

- Add `identity?: SavedWorkIdentity` to the opts of `stashCommits`, `saveCommitsStash`, `saveUncommittedWork` and
  `migrateSavedWorkBranches`, and pass it on (`saveCommitsStash` already spreads `opts` into `stashCommits`;
  `migrateSavedWorkBranches.keep` passes `opts` too, so `identity` flows through).
- `AppIdentityError` **propagates** (do not catch it in saved-work). The hygiene call sites add the project and
  operation context (`inContext`) and mark the problem, as the `appAuth` failure does. `saveUncommittedWork` resolves the
  identity before `mkdtemp`, so no temp dir leaks. Keep that order.
- Everything else stays as it is: `looksLikeSecret`, stash messages, `SAVED_WORK_RE`, the dedup against the newest
  stash, `signedMessage` (the sign-off now uses the resolved identity, which is the rule in `sign-off.ts`). Never write
  git config; the identity goes only through `env`.

### Runner, hygiene.ts

- `HygieneDeps`: add

  ```ts
  /** The repository's post-as entry, bound to this runner's probe (stash commits of an app repository carry the bot). */
  postAs?: (remoteUrlNormalized: string) => BoundPostAs | null;
  ```

- `Repo`: add `saved?: SavedWorkIdentity` (undefined = legacy).
- `hygieneRepo`: read `git remote get-url origin` **once** when `remote` is set. Today it is read twice, for signOff
  and appAuth; reuse the one value. Then:

  ```ts
  if (spec.commitAs !== undefined) {
    const norm = url ? normalizeRemoteUrl(url) : null;
    repo.saved = { commitAs: spec.commitAs, postAs: norm && deps.postAs ? deps.postAs(norm) : null };
  }
  ```

  Use the clone's origin URL, as signOff and appAuth in the same function do.
- Pass `identity: repo.saved` to `saveUncommittedWork` (in `saveWork`), `saveCommitsStash` (in `realignRewritten`) and
  `migrateSavedWorkBranches`. Spread it only when defined, so legacy calls stay byte-identical.
- One helper for the app failure:

  ```ts
  const appFailed = (res: HygieneRepoResult, projectKey: string, err: unknown): void => {
    if (!(err instanceof AppIdentityError)) throw err;
    mark(res, 'app_identity_failed', inContext(err, { projectKey, operation: 'hygiene' }).message);
  };
  ```

  Wrap the three call sites in try/catch with it:
  - `saveWork`: no stash, mark, return. `saveWork` needs `spec.projectKey`; pass it in or keep it on `Repo`.
  - `realignRewritten`: treat it like `!kept.stash`: set `res.rewritten = info`, return, and do **not** realign (there
    is no safe copy).
  - the migration block in `hygieneRepo`: mark and go on.

  Without these catches, an `AppIdentityError` would abort `runHygiene` for every repository on the workstation.
- Update the comment at the `appAuth` catch ("local steps (stashes) still run"): stashes of an app repository now carry
  the bot identity, so when the app cannot be used they fail closed as well. `mark` keeps the first problem, so the
  repository still shows `app_identity_failed` once.
- `HygieneDeps.identity` and `Repo.plainIdentity` (the rebase committer) stay as they are.

### Runner, entry points

- `shifts/supervisor.ts` `housekeepingDeps(plan)`: return `Pick<HygieneDeps, 'appAuth' | 'ledger' | 'postAs'>` with
  `postAs: (url) => boundPostAsFor(plan, url, this.deps.appProbe)`. Widen the `Pick` in
  `devops/housekeeping.ts` (`HousekeepingDeps.hygieneDeps`) to match. `Housekeeping.once` already spreads it.
- `supervisor.ts` `runHygieneShift`: add `postAs: (url) => boundPostAsFor(msg.postAs, url, this.deps.appProbe)` to
  the deps given to `runHygiene`.
- `runner.ts` needs no change. It already routes through `supervisor.housekeepingDeps`.

### Behaviour matrix

| Server | Runner | spec.commitAs | Stash identity |
|---|---|---|---|
| old | old | n/a | git config (today) |
| new | old | stripped | git config (today) |
| old | new | absent | git config only, plan ignored for saved work (today) |
| new | new | value | app (if the plan entry is 'app'), else Commit as |
| new | new | null | app (if 'app'), else repo/global/system/GitHub, else NO_COMMIT_IDENTITY_MESSAGE |

On a new server + new runner, an app repository's stash commits are made as the bot. That is the rule for every runner
commit (identity.ts step 0, AC4). When the probe fails, no stash is made and the repository shows
`app_identity_failed`. When the housekeeping payload's plan is `null` (devopsPostAs refused: more than 200 repositories,
or a runner too old for post-as:2 / sign-off:1), hygiene already treats every repository as plain git. Saved work then
uses Commit as. It is a local stash and is never pushed, so this matches how the run treats origin.

## Acceptance criteria mapping

| AC | Design | Test |
|---|---|---|
| 1 Dirty main clone, Commit as set, no git identity: stash under Commit as, no Git error | spec.commitAs -> repo.saved -> saveUncommittedWork -> identityEnv | runner: new `test/saved-work-identity.test.ts` (or a `describe` in `hygiene.test.ts`): `hygieneRepo(spec({commitAs: PROJECT}))` on a dirty clone with an empty `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM=1`, no local user.*, `setGitHubIdentity(null)`. Expect `problem` null, `savedWork.stash` set, and `git stash list --format='%an <%ae>|%cn <%ce>'` == PROJECT. Fails on base (problem = error / NO_COMMIT_IDENTITY_MESSAGE). |
| 2 Rewritten/old branch, same setup | identity through saveCommitsStash and migrateSavedWorkBranches | runner: copy the setup of `hygiene.test.ts:410` (local commits on a force-pushed working branch) with no identity plus commitAs; expect `rewritten.savedStash`, a realigned branch and the stash author == PROJECT. Plus one `guildwise/saved-work/x` branch: migrated into a stash under PROJECT. |
| 3 No identity anywhere: the current message | `commitAs: null`, and absent | runner: same setup with `commitAs: null`: `problem` = `{kind:'error', detail: NO_COMMIT_IDENTITY_MESSAGE}`, no stash; repeat with the field absent. |
| 4 App project: same identity and same failure as other runner commits | `deps.postAs` -> `boundPostAsFor` -> resolveCommitIdentity step 0 | runner: `deps.postAs = () => bindPostAs(appEntry, okProbe)`: stash author == `resolveCommitIdentity(clone, PROJECT, entry)` (the bot). With a rejecting probe: `problem.kind === 'app_identity_failed'`, no stash, `runHygiene` does not throw, and a second repository in the same spec is still handled. Pattern: `post-as-identity.test.ts`. |
| 5 Mixed versions | optional field, absent = legacy | shared: `HygieneRepoSpecSchema` parses a spec without `commitAs` (undefined) and with one; the spec schema without the field (an older runner's shape, `HygieneRepoSpecSchema.omit({commitAs:true})`) parses a new spec and strips it. Runner: field absent plus an app plan, and the stash is made with git config (the test owner), not the bot. Server: `hygieneSpecFor` sets `commitAs` (value and `null`). |
| 6 A later clean check clears the warning | existing `resolveSubject` | server: `housekeeping.test.ts`: a `housekeeping.result` with `problem: {kind:'error', detail: NO_COMMIT_IDENTITY_MESSAGE}` opens a finding (the board card shows it, see `board-notices.test.ts` for reading `hygiene`); a second result with `problem: null` resolves it, and the card shows none. |
| 7 Tests for 1-4 and 6; 1 fails without the fix | as above | run AC1's test once on the base code (stash the change) and say so in the handoff. |

## Files to change

- `packages/shared/src/hygiene/index.ts`: the optional `commitAs` on `HygieneRepoSpecSchema`.
- `apps/server/src/commands/commit-as.ts`: `commitAsOf` (shared parse).
- `apps/server/src/commands/hygiene.ts`: `hygieneSpecFor` selects and sets `commitAs`.
- `apps/runner/src/devops/saved-work.ts`: `SavedWorkIdentity`, `identityEnv(cwd, who)`, and the `identity` opt on the
  four exported functions.
- `apps/runner/src/devops/hygiene.ts`: `HygieneDeps.postAs`, `Repo.saved`, one origin URL read, the identity passed to
  the three call sites, and the `AppIdentityError` catches.
- `apps/runner/src/devops/housekeeping.ts`: widen the `Pick`.
- `apps/runner/src/shifts/supervisor.ts`: `housekeepingDeps` and `runHygieneShift` add `postAs`.
- `docs/RUNNER.md` ("Commit identity", step 1): add `housekeeping.run` and the DevOps hygiene spec (`commitAs` per
  repository) to the list of payloads that carry the setting.
- Tests: as listed above. Existing callers without `identity` (`commit-identity.test.ts:286`,
  `sign-off-paths.test.ts:218`, `devops-app-ops.test.ts:195`) must keep passing unchanged. They pin the legacy
  behaviour.

## Risks and traps

- **Absent vs null.** The server must send `null`, not omit the field, when the project has no setting. Otherwise a new
  runner treats it as an older server and ignores the app entry for saved work.
- **Test isolation.** `test/setup-git.ts` gives every runner test file a global identity ("Workstation Owner"). The
  AC1-3 tests must point `GIT_CONFIG_GLOBAL` to an empty file (see `noGlobalIdentity` in `commit-identity.test.ts`),
  set `GIT_CONFIG_NOSYSTEM=1`, call `setGitHubIdentity(null)`, and restore everything in `afterEach`. `makeRepo` sets no
  local `user.*`. `hygiene.test.ts` puts `GIT_AUTHOR_*` in `process.env`; `commitEnv` overrides them per call, but a
  separate file avoids the confusion.
- **Uncaught AppIdentityError** would fail the whole run for all repositories. Catch it at all three sites.
- **Probe calls:** each stash resolves the identity, so each one may call the probe. The broker caches tokens, so this
  is fine. Do not resolve on a clean repository (the resolution happens only inside the save functions).
- **The DevOps request row** now stores name and e-mail. This is not a secret (see above).
- **Backport** to 1.12.x is not part of this card.

## Manual check (owner/tester)

On a runner with no global git identity: set Commit as on the project, leave an untracked file in the main clone, run
the check. Confirm `git stash list --format='%an <%ae>'` shows the project identity and that no card shows "Git error".
Run it again and confirm that no new stash is made and that any earlier warning is gone.
