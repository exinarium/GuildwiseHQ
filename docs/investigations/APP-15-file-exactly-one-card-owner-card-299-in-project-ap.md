# A test environment runs a submodule repository at the commit the card's repository pins

## 1. The question

A card's test environment runs every repository of the project. Today the card's own repository runs at the card branch
and every other repository runs at its working branch. When another repository of the project is a git submodule of
the card's repository (GuildwiseHQ is `core/` inside guildwise-cloud), the environment runs it at `development` and not
at the commit the card's repository pins. A tester can then pass what the product does not contain, or fail a card for
a fault the pinned commit does not have.

Wanted: a submodule repository runs at the gitlink of the card's own commit (also when the card moved the gitlink); a pin
that is not in the clone after the normal fetch is a start failure that names path, repository and SHA (never a run at
another commit); the environment page and the tester's message show the commit and the reason for every repository;
repositories that are not submodules do not change.

## 2. Findings (code on `development`, cdea930a3)

### 2.1 Who chooses the commit

- **Server** `apps/server/src/commands/test-environments.ts` `startTestRunInner` (l.453-687) loads the project's repos
  cloned on the workstation (`ORDER BY pr.name, pr.id`), sets `branch` = card branch for `card.repo_id`, else
  `working_branch`, stores `sources` as `{repoId, branch, commit: null}` in `run_environments.sources` and sends
  `run.start` with `sources[] {repoId, name, remoteUrlNormalized, branch, projectPath?}`. The server has no git access
  to the clones. It cannot read a gitlink. **The pin must be resolved on the runner.**
- **Runner** `apps/runner/src/runs/manager.ts` `prepare` (l.521-561): optional `rebaseCardBranch` first, then per source,
  in payload order, `resolveRunCommit(clone, branch)` → `git worktree add --detach <path> <commit>` →
  `initSubmodules` → `env.sources.push({... commit})`.
- The runner does **not** know which source is the card's repository when `rebaseCard` is absent (the `noRebase` case:
  reviewed classic card, Test deploy server stage, strict stage). A new payload field is needed.
- `statusOf` (l.1213) reports `sources: [{repoId, commit}]`. The server's `applyRunStatus`
  (`apps/server/src/commands/runs.ts` l.1245) merges the commit into `run_environments.sources` by `repoId`.
- `restart({update:true})` (l.1141-1163) moves every worktree to its **branch head** and refuses a non-fast-forward. If
  nothing changes there, a pinned source would be moved off its pin by "Update & restart".

### 2.2 What the planner asked to confirm

- "env.sources[].commit is the branch commit even when the submodule is later filled at its gitlink": true, but that is
  about the **submodule folder inside** the card worktree (`core/` inside the guildwise-cloud run worktree is already
  filled at the pin by `fillSubmodules`). The **separate** GuildwiseHQ source is a second checkout at `development`.
  Today the environment holds two copies of GuildwiseHQ at different commits, and the run plan decides which one the app
  uses. After this change both are at the same commit.
- "Is the submodule already represented as a separate project repo source?": yes. Both are project repos. They are
  matched by `remoteUrlNormalized` (project_repos) = `normalized` of the `.gitmodules` entry (`readSubmodules` in
  `git/submodule-pin.ts` already normalizes, and resolves relative urls against the superproject's origin). Real data:
  guildwise-cloud `.gitmodules` has `core` → `git@github.com:exinarium/GuildwiseHQ.git`, gitlink `160000 commit c1620b3…`.
- "Read the pin before or after the rebase?": **after**. The environment runs the rebased commit (or the card commit
  unchanged when `noRebase`). That commit is the card's own commit for this environment. Reading the pin is read-only:
  `git ls-tree` / `git config --blob` on the clone; no branch is moved. If the base branch moved the pin and the card
  did not, the rebased commit carries the base's pin; that is correct (the product at that commit). If both moved it,
  the rebase conflicts and the existing rebase-conflict route sends the card to Rework.
- `hasCommit`: exported from `apps/runner/src/git/git.ts` l.412 (another private copy in `submodule-fill.ts` l.88).
  The "fetch a pin that the clone lacks" step is inline in `resolveSubmoduleSource` (submodule-fill.ts l.124-134):
  under `withRepoLock`, `fetch origin`, then `fetch origin <pin>`, then `hasCommit`.
- `gitlinks` is duplicated **privately** in both `submodule-fill.ts` (l.151) and `submodule-drift.ts` (l.24). Both read
  the **index** (`ls-files -s`), not a commit.

### 2.3 Where the tester sees the commits

- `brief.ts` `testerEnvironment` (l.1138) only passes `shiftEnvironmentFor(...)` = `{mode, envId, suites, flakyRetry}`.
  The text the tester reads is made **on the runner**: `apps/runner/src/testing/environment-note.ts` `environmentNote`
  from `RunManager.testEnvironment(envId)` (used by the supervisor's instructions and by `aom env info`,
  `testing/tester-env.ts`). Today it prints `- <name>: branch <b> @ <sha10>`.
- The DevOps engineer sees `aom run info` (manager.ts l.1400-1402): `branch <b> @ <sha10>`.

### 2.4 Where the web shows the commits

- The card names `EnvironmentCard.tsx`, but that component is the **deploy** environments page (release sheet). It
  does not show run environments. The test environment's commits are in
  `apps/web/src/components/runs/RunPanel.tsx` l.410-417 (`data-testid="run-commits"`:
  `{repoName}: {branch} at {short(commit)}`), shown through `RunList` on the card page, the board, the workstation
  card and `TestCopiesCard`. `RunTestPanel.tsx` shows no sources. **Build the display in `RunPanel.tsx`** (that is
  "the page of the test environment").
- Existing test `apps/web/src/test/runs-ui.test.tsx` l.158 expects `run-commits` to contain
  `web: feature/login at abcdef01` (substring). Keep that prefix for non-pinned sources.

### 2.5 Failure route

`startEnv` catches a throw from `prepare` → `finish(env, 'failed', 'failed', msg)` → `run.status` failed with `error`
→ `applyRunStatus` stores `last_error` and notes it on the DevOps request → `handleFailedEnvironments`
(test-environments.ts l.971) parks the card on the DevOps request or hard-stops it with
`reason.slice(0, 300)`. The message must therefore put path, repository and the full SHA in its first 300 characters.

### 2.6 Backward compatibility traps found

- `apps/server/test/runs.test.ts` l.64: `expect(env.sources).toEqual([{repoId, repoName, branch, commit: null}])` for a
  **manual** environment. A `reason: null` key would break it (`toEqual` ignores `undefined`, not `null`). The DTO
  must **omit** `reason` when there is none, and manual environments get none.
- `RunSourceSchema` (types.ts l.79) is also the event payload shape of `RunEnvironmentRequested`. Add the new key as
  optional.
- zod objects strip unknown keys: an old runner ignores the new payload field (runs as today), an old server ignores
  the new status key. The server writes the initial reasons itself (`card branch` / `working branch`), so an old
  runner's environment still shows a true reason. No capability flag is needed.

## 3. Options

| | Where the pin is resolved | Verdict |
|---|---|---|
| A | Server reads the gitlink (GitHub API or a server clone) and sends `commit` per source | Rejected: new network access pattern, the server has no clones, and the card's commit is only final after the runner's rebase. |
| B | Runner resolves in `prepare`, after the rebase, in a pre-pass over the sources; reports commit + reason in `run.status` | **Chosen**: reads the card's real commit, read-only, reuses the clone, `resolveRunCommit`, the existing fetch-pin step and `readSubmodules`. |
| C | Runner cuts the card worktree first and reads its index (`ls-files -s` via the existing `gitlinks`) | Rejected: changes the order of `env.sources` (first source decides the `run-<env>` folder cleanup, guides and display order), and still needs a second pass. |

For the pin-change reason: compare with the pin at `git merge-base <cardCommit> <baseCommit>` (not with the base tip).
A card that was not rebased while the base moved the pin is then not reported as "pin changed by this card".

## 4. Recommendation and design

### 4.1 Shared types (`packages/shared/src/runs/types.ts`)

```ts
/** Why a repository of a run environment runs at its commit. */
export const RunSourceReasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('card_branch') }),
  z.object({ kind: z.literal('working_branch'), branch: z.string().min(1).max(250) }),
  z.object({ kind: z.literal('pinned'), byRepoId: z.uuid(), byRepoName: z.string().max(200), path: z.string().max(500) }),
  z.object({
    kind: z.literal('pin_changed'),
    byRepoId: z.uuid(), byRepoName: z.string().max(200), path: z.string().max(500),
    /** The pin before the card's change (at the merge base); null when it could not be read. */
    basePin: z.string().max(64).nullable(),
  }),
]);
export type RunSourceReason = z.infer<typeof RunSourceReasonSchema>;

/** One text for the web page, the tester's note and `aom run info`. */
export function runSourceReasonText(r: RunSourceReason): string {
  switch (r.kind) {
    case 'card_branch': return 'card branch';
    case 'working_branch': return `working branch ${r.branch}`;
    case 'pinned': return `pinned by ${r.byRepoName} at ${r.path}`;
    case 'pin_changed': return `pin changed by this card (${r.byRepoName} at ${r.path})`;
  }
}
```

Add `reason: RunSourceReasonSchema.optional()` to:
- `RunSourceSchema` (stored `run_environments.sources` and the `RunEnvironmentRequested` event),
- `RunStatusSchema.sources[]`,
- `RunSourceDtoSchema` (optional, never `null`: see 2.6).

Add to `RunStartPayloadSchema`:

```ts
/**
 * A test environment of a card: the card's repository. A repository of the environment that is a submodule of it runs at
 * the commit the card's commit pins (never its branch); absent (manual runs, older servers): every source at its branch.
 */
cardRepo: z.object({ repoId: z.uuid(), baseBranch: z.string().min(1).max(250) }).optional(),
```

Add to `ShiftEnvironmentSchema` (`runs/integration.ts`), optional, local mode only:
`sources: z.array(z.object({ name: z.string(), commit: z.string().max(64).nullable(), reason: RunSourceReasonSchema.optional() })).max(20).optional()`.

### 4.2 Server

`apps/server/src/commands/test-environments.ts` `startTestRunInner`:
- `sourcesJson` gets the initial reason: `{kind:'card_branch'}` for the card repo, `{kind:'working_branch', branch}` for
  the others (what an old runner really does; a new runner replaces it for a submodule).
- `payload.cardRepo = { repoId: cardRepo.id, baseBranch: cardRepo.working_branch ?? project.working_branch }`, always
  (with and without `rebaseCard`).
- Nothing else changes: `branchKey`, `findReplay`, the DevOps summary and `testDeployPass` (reads the card repo's
  commit, l.877) stay as they are. `provisionPass`, `testDeployPass` and `runProblemEvents` all go through
  `startTestRunIn`, so they get the new behaviour without their own change.

`apps/server/src/commands/runs.ts`:
- `applyRunStatus` l.1245: merge `reason: msg.sources?.find(...)?.reason ?? s.reason` (omit the key when both absent).
- `toDto` l.151: `...(s.reason ? { reason: s.reason } : {})`.
- Manual starts (`POST /api/runs`) do not send `cardRepo` and write no reason: unchanged.

`apps/server/src/commands/test-environments.ts` `shiftEnvironmentFor` (used by `brief.ts` `testerEnvironment`): select
`e.sources` too and add `sources: [{name, commit, reason}]` (names from `project_repos`). `testerEnvironment` itself
needs no change. It returns this object. Remote mode: unchanged.

### 4.3 Runner

**One gitlink reader** (`apps/runner/src/git/submodule-drift.ts`, or a small `git/gitlinks.ts` re-exported there):
export the existing `gitlinks(worktree)` (index) and add `gitlinksAt(repo, commit, paths)`:
`git ls-tree -r -z <commit> -- <:(literal,top)path>...`, keep mode `160000` entries → `Map<path, sha>`. Remove the
private copy in `submodule-fill.ts` and import the shared one, so the parser exists once.

**One "make the pin present" step** (`apps/runner/src/git/submodule-fill.ts`): extract l.124-134 of
`resolveSubmoduleSource` into
`export async function ensureCommitInClone(clone, commit, auth?): Promise<boolean>` (same lock, same `fetch origin`,
then `fetch origin <sha>`, then `hasCommit` from `git.ts`). `resolveSubmoduleSource` calls it. Its behaviour is
unchanged and covered by `worktree-submodules.test.ts` and `submodule-https-retry.test.ts`. This is the existing fetch
path. No new network pattern.

**Pin resolution** (`apps/runner/src/runs/submodule-pins.ts`, new, pure git reads):

```ts
export interface PinnedSource { commit: string; reason: RunSourceReason }
/**
 * The sources that are submodules of the card's repository at `cardCommit`: their pinned commit and why. Read-only
 * (ls-tree, config --blob, merge-base on the clone); a pin the clone lacks is fetched by ensureCommitInClone, and
 * when it is still missing this throws PinMissingError. Sources that are not submodules are not in the map.
 */
export async function resolveSubmodulePins(args: {
  cardClone: string; cardRepoId: string; cardRepoName: string; cardCommit: string; baseBranch: string;
  sources: Array<{ repoId: string; name: string; remoteUrlNormalized: string; clone: string }>;
  auth?: GitAuth;
}): Promise<Map<string, PinnedSource>>
```

Steps:
1. `origin = git -C cardClone remote get-url origin`. `subs = readSubmodules(cardClone, origin, { at: cardCommit })`
   (exists). None → empty map.
2. `pins = gitlinksAt(cardClone, cardCommit, subs.map(s => s.path))`.
3. For each other source: the `subs` whose `normalized === normalizeRemoteUrl(source.remoteUrlNormalized)` **and** that
   have a gitlink. None → not a submodule (working branch, requirement 5). Several with different pins → throw
   (`guildwise-cloud pins GuildwiseHQ at two different commits (core at …, vendor/core at …)`). Same pin → take the
   first path.
4. Reason: `base = resolveRunCommit(cardClone, baseBranch)`; `mb = git merge-base cardCommit base`; `basePin =
   gitlinksAt(cardClone, mb, [path]).get(path) ?? null`. `basePin !== pin` → `pin_changed`, else `pinned`. Any read
   failure → `pinned` (the reason is information; the commit does not depend on it).
5. `ensureCommitInClone(source.clone, pin, auth)` false → throw `PinMissingError` with
   `submodule ${path} of ${cardRepoName} pins ${name} at ${fullSha}, but that commit is not in the local clone of
   ${name} even after a fetch, so the environment was not started at another commit. Push that commit or fix the pin.`
   (path, repository and full SHA first: see 2.5's 300-character slice).

**`RunManager.prepare`** (manager.ts l.521):
- After `rebaseCardBranch`, when `p.cardRepo`: find the card source, its clone (`findRepo`), `cardCommit =
  resolveCommit(clone, branch)` **once** (reuse it in the loop for the card source; do not resolve twice), the clones of
  the other sources, then `pins = resolveSubmodulePins(...)` **before** any worktree is cut. A throw fails the start
  with no worktree of the submodule created. Nothing is checked out at another commit.
- In the loop: `commit = pins.get(s.repoId)?.commit ?? cardCommit-for-card ?? resolveCommit(clone, s.branch)`. The
  "branch does not exist" error stays for non-pinned sources only (a pinned source does not need its branch).
- `env.sources.push({..., reason})`: `pins` reason, else `card_branch` for the card repo, else
  `working_branch {branch}` **only when `p.cardRepo` is set** (manual environments keep no reason).
- Keep `env.cardRepo = p.cardRepo` in `EnvState` (`runs/state.ts`; optional, saved with the env) for restart.
- `SourceState` gets `reason?: RunSourceReason`.

**`statusOf`** l.1234: `sources: env.sources.map(s => ({ repoId, commit, ...(s.reason ? { reason: s.reason } : {}) }))`.

**`restart` with `update`** l.1143: when `env.cardRepo` is set, resolve the card source's new head first, run
`resolveSubmodulePins` at that commit, and use the pin (not the branch head) as `to` for pinned sources, with their new
reason. Skip the fast-forward check for pinned sources (a pin can move back). A missing pin refuses the restart with the
same message. `doRestart` also sets `u.src.reason`. `update:false` (the tester's `aom env restart`) is unchanged.

**Texts**:
- `testEnvironment()` l.2864 adds `reason` per source. `EnvironmentView.sources` gets `reason?`.
- `environmentNote` l.30: `- ${name}: ${sha10} (${runSourceReasonText(reason)})` when a reason is known, else today's
  `- ${name}: branch ${branch} @ ${sha10}`. With no `view`, use `env.sources` from the brief (4.2) in the same format.
- `aom run info` l.1402: append `  (${runSourceReasonText(s.reason)})` when set.

### 4.4 Web (`apps/web/src/components/runs/RunPanel.tsx` l.410-417)

Per source: non-pinned → `{repoName}: {branch} at {short(commit)}` + ` · {reasonText}` when a reason is there (keeps the
existing `web: feature/login at abcdef01` substring). Pinned / pin changed → `{repoName}: at {short(commit)} ·
{reasonText}` (the working branch is not what runs, so it is not shown as if it were). Put the full SHA in a `title`
attribute. Add `data-testid="run-commit-reason"` on the reason span. `EnvironmentCard.tsx` is not changed (deploy
page, see 2.4).

### 4.5 Risks

- **Order of sources**: resolve pins in a pre-pass; never reorder `p.sources` (cleanup uses `env.sources[0]`).
- **Race**: resolve the card commit once; the worktree is cut at that same SHA.
- **Replay/branch key**: `branchKey` stays branch-based. A saved plan still replays (it depends on BUILD.md, not the SHA).
- **Existing tests**: no `reason` on manual environments; the DTO omits the key; `run-commits` prefix kept.
- **Lock order**: `ensureCommitInClone` takes the submodule clone's repo lock; the worktree add takes it again later,
  sequentially, not nested.
- **Not in scope** (follow-up suggested): the reverse case, where the card is in the submodule repository (GuildwiseHQ)
  and the superproject (guildwise-cloud) runs at `development` with `core/` filled at its own pin, not at the card's
  commit. Also nested submodules (a submodule of a submodule).

## 5. Acceptance criteria → design → tests

New runner test `apps/runner/test/run-submodule-pins.test.ts`, built from the two-repository fixture of
`worktree-submodules.test.ts` (X = B "core", D = A "cloud", `git submodule add`) and the `RunManager` setup of
`runs.test.ts`, with `findRepo` mapping by normalized url:

| # | Criterion | Design | Test |
|---|---|---|---|
| 1 | A pins B at X, B's working branch at Y → B runs at X | 4.3 `resolveSubmodulePins` + `prepare` | commit X, then Y on B's `main`; start with `cardRepo`; assert B's run worktree `HEAD` = X, `statusOf` commit X, reason `pinned` with path `core` |
| 2 | Card branch moves gitlink X → Z → B at Z | merge-base compare, 4.3 step 4 | card branch commits a gitlink bump to Z; assert B at Z, reason `pin_changed`, `basePin` X |
| 3 | Pin not in B's clone after fetch → no start, names path, repo, SHA; no other commit | `ensureCommitInClone` + `PinMissingError` before any worktree | gitlink to a SHA that exists nowhere (`git update-index --cacheinfo 160000,<sha>,core`); assert `startEnv` → `{ok:false}`, error contains `core`, B's name and the 40-char SHA, state `failed`, no run worktree of B exists (`git worktree list` of B's clone) |
| 4 | Page shows SHA + reason per repo | 4.2 DTO, 4.4 `RunPanel` | server: `run.status` with reasons → `GET /api/runs/:id` has `reason` per source; web: `runs-ui.test.tsx` new case renders `pinned by cloud at core` and the short SHA in `run-commits` |
| 5 | Tester message lists the same | 4.2 `shiftEnvironmentFor.sources`, 4.3 `environmentNote` | runner: `environmentNote` with a view holding the three reasons prints each; server: the tester brief (`environment.sources`) holds commit and reason for A and B |
| 6 | Non-submodule C unchanged | step 3: no match → today's path | third repo C in the same start: `HEAD` = C's branch tip, reason `working_branch`; and a start **without** `cardRepo` gives exactly today's `env.sources` (no `reason` key) |
| 7 | Existing tests pass unchanged | 2.6 | run `apps/runner` tests `worktree-submodules`, `submodule-https-retry`, `runs*`, `run-queue`, `test-environment`, `deploy-submodules`; `apps/server` `runs`, `test-environment`, `test-env-*`, `integration-tests`, `code-v6-deploy`; web `runs-ui`; `pnpm typecheck` |

Server test (new case in `apps/server/test/test-environment.test.ts` or a new `test-env-submodule-pins.test.ts`): the
queued `run.start` payload carries `cardRepo {repoId, baseBranch}` with and without rebase, and `run_environments.sources`
starts with `card_branch` / `working_branch` reasons.

Manual check (tester): start a test environment for a guildwise-cloud card, open it on the card page. GuildwiseHQ shows
the `core` gitlink SHA with `pinned by guildwise-cloud at core`.
