# Build the card worktree for E2E before a Test shift

## Question

E2E specs need built outputs (`apps/runner/dist`, `apps/server/dist`, `apps/web/dist`). The tester cannot build them
(its shell writes only under `e2e/`, no `aom devops`), and nothing in the runner builds them. Test shifts of GWP-385 and
GWP-426 stopped on missing outputs; GWP-321 tested stale outputs. How should the runner build the worktree before a
Test shift, skip the build when it is up to date, and stop the shift cleanly when the build fails, without widening the
tester sandbox and without hard-coding GuildwiseHQ paths?

## Findings (current code)

- `toolchain/prepare-worktree.ts` `prepareWorktree` installs dependencies only. Each step runs through
  `RunManager.checkLaunch` (the run-step bubblewrap sandbox, network `none`, worktree writable) with `capture()`,
  one budget (`PREPARE_BUDGET_MS`, 5 min), `offlineInstallProblem` for missing store packages and an `exit N: <tail>`
  detail otherwise. Afterwards it restores tracked files the install changed and removes new unignored files.
- `ShiftSupervisor.run` (supervisor.ts ~L2502) calls `prepareNewWorktree` **only when the worktree was added by this
  shift** (`s.worktree?.added`). A Test shift normally reuses the builder's worktree, so nothing at all runs before it.
  `refreshDependencies` runs only before handoff checks.
- The shift is accepted (`shift.accepted`, ~L2487) before preparation, because the server releases a shift that is not
  accepted within 30 s (`dispatcher/reaper.ts`). A rejection after the accept is already used
  (`prepareDevopsShift` rejects with `internal` and returns; `handleStart`'s `finally` cleans up).
- Server side (`apps/server/src/commands/shifts.ts applyShiftRejected`): `worktree_failed` with a detail releases the
  claim with "Shift rejected by the runner (worktree_failed: <detail>); the card is back in the queue.", applies the
  rejection back-off (1 min doubling to 1 h) and raises one desk item after 3 identical rejections. No test run, no
  test failure is recorded. **No server or protocol change is needed.**
- Stack detection: `node` stack (`stacks.ts`) reads the root `package.json` (`packageManager`, lockfile) and gives
  `pnpm install`; the support stack `playwright` (`detectPlaywright`) detects an E2E suite (finds
  `e2e/playwright.config.ts` here). No stack has a build step today.
- GuildwiseHQ: root `build` = `pnpm -r --if-present build` (runner tsup, server tsup + copies, web vite, desktop,
  packages). `e2e/package.json` has no `build` script. No build input lives under `docs/` (checked: no import or glob
  from `docs/` in app sources or build configs).
- Runner state lives under `<data dir>` (`paths.ts`). Agent sandboxes may write only their worktree, scratch and tmp;
  `adapters/claude-policy.ts RUNNER_PRIVATE` lists the data-dir entries denied to agents for reading too.
- The project's E2E globs reach the runner as `msg.brief.project.e2eGlobs`; `shifts/guard.ts builderE2eMatcher(globs)`
  is the existing matcher.

## Options

| | A. Build in `prepareWorktree` + stamp module (recommended) | B. Build as a run (`RunManager` step) | C. Tester-requested build only |
|---|---|---|---|
| Install path | same `installIn`, one mechanism | separate run plan per project | n/a |
| Sandbox | same run-step sandbox as install | run sandbox, env plumbing | needs new RPC |
| Failure report | same step/detail format, reject `worktree_failed` | run state, new mapping | tester sees it |
| Automatic | yes | yes | no (AC fails) |

B needs a run plan the project may not have and couples Test shifts to environments; C does not meet the ACs.
**A** reuses everything the install already has (launcher, capture, budget, failure text, restore of the tree).

Why the build runs in the **run-step sandbox**, not plainly as the runner user: the worktree holds agent-written
code and `prepareWorktree`'s contract is that nothing in it runs unsandboxed. The run-step sandbox still runs as the
runner user and is outside the tester's agent sandbox (it can write the whole worktree, including `dist/`), which is
what the AC asks for. Network `none` is fine for `pnpm build`.

## Design

### 1. Build step from the detected stack (no GuildwiseHQ paths)

`toolchain/types.ts`: `StackSpec` gets `build?: (d: Detection, platform: Platform) => DepStep[]` (same shape as
`deps`).

`toolchain/stacks.ts` `node`:
```ts
// in detect, after reading package.json
const scripts = (pkg as { scripts?: Record<string, unknown> }).scripts;
if (typeof scripts?.build === 'string' && scripts.build.trim()) params.buildScript = '1';
// on the spec
build: (d) => {
  if (!d.params.buildScript) return [];
  const pm = d.params.pm ?? 'npm';
  return [{ name: `${pm} run build`, cmd: pm, args: ['run', 'build'], after: ['node', ...(pm === 'npm' ? [] : [`node-${pm}`])] }];
},
```
Other stacks: none for now (no build = no-op). `prepare-worktree.ts` gets
`defaultBuildSteps(dir, platform)` beside `defaultStacks` (detected stacks, `STACKS.find(...).build`, flattened).

### 2. `prepareWorktree` can run a build after the installs

New optional inputs on `PrepareWorktreeInput`:
```ts
/** Run the project's dependency installs (default true). False: only the build (deps already current). */
installs?: boolean;
/** Build after the installs, in the project folder, same launcher; its own time limit. */
build?: { budgetMs: number; steps?: (dir: string) => DepStep[] /* test hook */ };
```
- Refactor the body of the `installIn` loop into one `runStep(step, dir, budgetMs)` used by installs and the build,
  so the launcher, `capture`, abort, `l.tmp` cleanup and failure details stay one code path.
- Order: submodules -> installs (unless `installs === false`) -> build (only if no install step failed) -> restore.
  The restore step stays last, so a build that rewrites a tracked file or leaves a new unignored file is reverted and
  reported like an install; `dist/` is ignored and stays.
- The build gets its own budget (`build.budgetMs`, default `BUILD_BUDGET_MS = 15 * 60_000`), independent of the 5-min
  install budget. Timeout detail: `timed out: over the 15-minute limit`.
- Build failure detail carries the command, exit code and a longer tail:
  `` `pnpm run build` exit 2: ...<last 1500 chars> `` (installs keep their 400-char tail and `offlineInstallProblem`).
- A skipped build (no launcher / no run-step sandbox / aborted) is a `skipped` step with the reason, as for installs.
- `prepNote` needs no change: the build step appears in "done" or "Not prepared" by name.

### 3. Build stamp and staleness check: new `toolchain/worktree-build.ts`

```ts
export interface BuildStamp { v: 1; worktree: string; commit: string; key: string; depsKey: string; command: string; builtAt: string }
export function stampPath(dir: string, worktree: string): string   // <dir>/<sha256(realpath(worktree)).slice(0,24)>.json
export function readStamp(path: string): BuildStamp | null          // invalid JSON / wrong v / other worktree -> null
export function writeStamp(path: string, s: BuildStamp): void       // mkdir 0700, write tmp 0600, rename
export async function buildInputs(worktree: string, excluded: (p: string) => boolean): Promise<{ commit: string; key: string; depsKey: string }>
export function decideBuild(o: { stamp: BuildStamp | null; inputs: {...}; fresh: boolean }):
  | { kind: 'up_to_date'; commit: string } | { kind: 'build'; install: boolean; reason: string }
export async function ensureWorktreeBuild(i: EnsureBuildInput): Promise<BuildOutcome>
```

**Stamp location**: `<data dir>/worktree-builds/` (new `RunnerPaths.worktreeBuilds`). Outside the worktree and the
git tree, outside every agent's write allow-list; add `'worktree-builds'` to `RUNNER_PRIVATE` so agents cannot read it
either. Written only by the runner process (not inside any sandbox).

**Inputs key** (`buildInputs`), all read-only git on the host:
- `commit` = `git rev-parse HEAD`.
- Tracked content: `git ls-tree -r -z --full-tree HEAD` -> lines `mode type oid\tpath`, keep paths where
  `!excluded(path)`.
- Uncommitted content: `changedPaths(worktree)` (export it from prepare-worktree; it is `git status --porcelain`, so
  ignored files such as `node_modules/` and `dist/` never count), keep `!excluded`, and for each existing file its blob
  id via one `git hash-object --stdin-paths` call (a deleted path gets `deleted`).
- `key` = sha256 of the sorted lines of both lists. `depsKey` = sha256 of the same lines restricted to dependency
  files by basename: `package.json, pnpm-lock.yaml, pnpm-workspace.yaml, package-lock.json, npm-shrinkwrap.json,
  yarn.lock, bun.lock, bun.lockb, .yarnrc.yml` plus the other stacks' manifests/locks (`MANIFESTS` in
  prepare-worktree, `go.sum, Cargo.lock, poetry.lock, uv.lock, Pipfile.lock, Gemfile.lock, packages.lock.json`).
- `excluded` = `builderE2eMatcher(e2eGlobs.length ? e2eGlobs : ['e2e/**'])(p) || p.startsWith('docs/')`.
  This is exactly "everything outside e2e/ and docs/, including package.json and lockfiles", generic per project.

**Decision** (`decideBuild`):
- `fresh` (worktree added by this shift) or no stamp or `stamp.key !== inputs.key` -> `build`.
  `install` = fresh-but-not-yet-installed, or no stamp, or `stamp.depsKey !== inputs.depsKey`.
- otherwise `up_to_date` (commit = `inputs.commit`; HEAD may have moved by e2e/docs-only commits, which is fine).
- `fresh` ignores any stamp: a removed and re-created worktree at the same path has no `dist/` even if an old stamp
  exists.

**`ensureWorktreeBuild`** (testable without the supervisor; hooks `prepare`, `stacks`, `buildSteps`, `now`):
1. Detect in the project folder: no build steps, or no `playwright` stack in the worktree -> `{ state: 'no_build' }`.
2. `inputs = buildInputs(...)`; `decideBuild(...)`; `up_to_date` -> `{ state: 'up_to_date', commit }`.
3. Else `prepareWorktree({ ..., installs: install && !alreadyInstalled, build: { budgetMs } })`.
4. Any `failed` step -> `{ state: 'failed', step, detail, prep }`; build step `skipped` -> `{ state: 'not_run', detail, prep }`
   (no stamp written).
5. Done -> `writeStamp({ commit, key, depsKey, command, builtAt })` with the inputs computed in step 2 (the restore step
   guarantees the build did not change them) -> `{ state: 'built', commit, ms, prep }`.

### 4. Supervisor: Test shift start (`shifts/supervisor.ts`)

Right after the existing new-worktree preparation block (~L2504-2514) and before `startRegressionUnits`:
```ts
if (isTesterShift(msg.kind, msg.agent.roleKey, !!msg.agent.isDevops) && s.worktree && !s.resumed &&
    this.deps.config.prepareWorktrees !== false && this.deps.config.e2eBuild !== false) {
  if (!(await this.ensureE2eBuild(s))) return; // rejected: worktree_failed
}
```
`private async ensureE2eBuild(s): Promise<boolean>`:
- `s.prepAbort = new AbortController()` (the shift stop aborts the build like the install).
- `alreadyInstalled` = this shift's `s.worktreePrep` has a done install step (fresh worktree prepared just above).
- Progress (flushed at once): before running `Building the worktree for E2E (pnpm run build)...` (with
  `, installing dependencies first` when install), then `Built the worktree for E2E at <sha7> in <n>s`; or
  `Build up to date at <sha7>` with no command run; `no_build` -> no line.
- Merge the outcome's steps into `s.worktreePrep` (so the tester's "Your worktree was prepared" note names the build).
- `failed` -> `this.log.warn(...)`, progress line, then
  `this.reject(msg.shiftId, 'worktree_failed', `the worktree build for E2E failed (worktree preparation, not a test result): ${step}: ${detail}`)`
  and return false. The agent session never starts, so no E2E spec runs on missing or stale outputs.
- `not_run` (no run-step sandbox, e.g. macOS) -> progress `The E2E build did not run: <reason>; built outputs may be
  missing or stale` and the step goes into prepNote; the shift continues (the status quo for those workstations; the
  run-step sandbox is never bypassed). Return true.
- The build awaits only inside this shift's own `run()`; other shifts of the runner continue. The 15-min limit bounds it.

Config (`config.ts`): `e2eBuild: z.boolean().default(true)`, `e2eBuildTimeoutMin: z.number().int().min(1).max(60).default(15)`.

### 5. How the runner knows a card runs E2E

Tester card shift + the project folder has an E2E suite (the `playwright` support stack is detected) + a build step
exists. Not the card's test plan: a tester decides which specs to run during the shift, and the up-to-date skip makes
an unneeded check cost one `git ls-tree`. Chosen per requirement 7 ("building for every Test shift in a repository
with an e2e workspace is acceptable").

### 6. Optional tester rebuild request

Out of scope. The tester cannot change any build input (it writes only under `e2e/`, which never triggers a build),
and every builder change is picked up at the next Test shift. A rebuild command would add an IPC verb that runs
worktree code on a tester's request. If wanted later, `ensureWorktreeBuild` is the function to call.

### 7. Docs

- `apps/runner/README.md` "Build and test": Test shifts now build the worktree (root build script of the detected
  stack, run-step sandbox, network none, 15-min limit), stamp in `<data dir>/worktree-builds`, config keys.
- `e2e/README.md` "Tester shift setup": dist folders are built by the runner from the card's HEAD before the shift;
  no hand build; what the progress lines mean; a build failure returns the card to the queue as a preparation
  problem.
- `docs/RUNNER.md` "A new card worktree is prepared": add the Test-shift build and stamp contract.

## Files

| File | Change |
|---|---|
| `apps/runner/src/toolchain/types.ts` | `StackSpec.build?` |
| `apps/runner/src/toolchain/stacks.ts` | node `buildScript` param + `build` |
| `apps/runner/src/toolchain/prepare-worktree.ts` | `installs`, `build` inputs; `runStep` refactor; export `changedPaths`; `defaultBuildSteps` |
| `apps/runner/src/toolchain/worktree-build.ts` | new: stamp, inputs key, decision, `ensureWorktreeBuild` |
| `apps/runner/src/paths.ts` | `worktreeBuilds` |
| `apps/runner/src/adapters/claude-policy.ts` | `'worktree-builds'` in `RUNNER_PRIVATE` (and any other runtime's equivalent list) |
| `apps/runner/src/config.ts` | `e2eBuild`, `e2eBuildTimeoutMin` |
| `apps/runner/src/shifts/supervisor.ts` | call + `ensureE2eBuild`; `prepareWorktree` dep hook reused; optional `ensureWorktreeBuild` dep hook |
| `apps/runner/test/worktree-build.test.ts` | new |
| `apps/runner/test/prepare-worktree.test.ts` | build step cases |
| docs as above | |

`apps/runner/src/sandbox/test-services.ts` (`testerShiftEnv`) is **not** changed; a test pins that.
No change to apps/server, apps/web, packages/shared, E2E specs.

## Acceptance criteria mapping

| AC | Design |
|---|---|
| Fresh worktree, no dist -> outputs built from HEAD, no hand step | `fresh`/no stamp -> `build`; `pnpm run build` = root `pnpm -r --if-present build` makes all three dist folders; stamp records HEAD |
| Source change outside e2e/ -> rebuild before next Test shift, stamp shows new commit | `key` covers every tracked/dirty path outside e2e globs and docs/; differs -> build -> new stamp `commit` |
| Nothing changed -> no rebuild, progress names commit | `up_to_date` -> no command, `Build up to date at <sha7>` |
| e2e/-only change -> no rebuild | e2e globs excluded from `key` |
| package.json / lockfile change -> install before rebuild | `depsKey` differs -> `installs: true`, installs run before the build in `prepareWorktree` |
| Install/build failure -> no E2E on stale outputs; command, exit code, tail as preparation problem | failed step -> `reject('worktree_failed', ...)` before the session; detail `` `pnpm run build` exit N: tail ``; server releases the claim with back-off/desk item, no test failure |
| Runs as runner user outside tester sandbox; tester scope unchanged; no `aom devops` | run-step sandbox launched by the runner (`checkLaunch`); `testerShiftEnv` and tester policy untouched |
| Stamp not writable/forgeable from tester shell | `<data dir>/worktree-builds`, not in any agent write allow-list, in `RUNNER_PRIVATE` |
| Unit tests | see below |

## Unit tests (vitest, apps/runner)

`worktree-build.test.ts` (real temp git repos via `test/helpers.ts makeRepo`, fake `prepare`):
1. No stamp, no dist -> `prepare` called with `installs: true` and a build; stamp written with HEAD.
2. Stamp matches -> `prepare` not called; `up_to_date` with the commit.
3. Commit touching `apps/server/src/x.ts` (and one touching `packages/shared/src/y.ts`) -> build, stamp commit updated,
   `installs: false`.
4. Commit touching only `e2e/a.spec.ts`, and an uncommitted e2e file -> `up_to_date`.
5. `package.json` or lockfile change (committed and uncommitted) -> `installs: true` before the build.
6. `prepare` returns a failed build step -> `failed` with the detail; no stamp written; old stamp kept.
7. No build script (package.json without `scripts.build`) or no Playwright suite -> `no_build`, `prepare` not called.
8. `fresh: true` with a matching stamp -> build.
9. Stamp path is under the given stamp dir, not under the worktree; `'worktree-builds'` is in `RUNNER_PRIVATE`;
   `testerShiftEnv` output is unchanged (no stamp path, no extra writable path).
10. Corrupt stamp file -> treated as no stamp.

`prepare-worktree.test.ts` (fake `spawnImpl`): build runs after the installs and before the restore; `installs: false`
runs only the build; non-zero build exit -> failed step whose detail has the command, `exit 2` and the output tail;
build timeout -> failed with the limit; no launcher -> skipped; an install failure skips the build.

Stacks test: node detection sets `buildScript` only for a non-empty `scripts.build`; `build` gives `pnpm run build`.

Supervisor (existing harness with `deps.prepareWorktree`): a tester card shift whose build fails sends
`shift.rejected` `worktree_failed` with the detail and starts no session; an up-to-date worktree sends the progress line
and starts the session; a builder shift does not build.

Suites left for the testers: the E2E/manual devbox checks of the card's test plan.

## Risks

- **Build time**: the full workspace build (incl. desktop) takes minutes; bounded by the 15-min limit, counted inside
  the shift. Only the first Test shift after a change pays it.
- **Repeated failure loop**: a broken build on the card branch re-queues the Test shift with back-off; after 3 identical
  rejections the manager gets a desk item and decides (send back to build). This is the requested "preparation
  problem, not a test failure" behaviour.
- **dist deleted behind a valid stamp**: only a builder shift could do it (testers cannot write outside `e2e/`); a later
  builder commit or any input change rebuilds. Accepted.
- **docs/ as build input in another project**: excluded per requirement; such a project would see a stale docs-only
  change. Documented.
- **No run-step sandbox** (macOS/Windows): the build is skipped and the tester is told; never run unsandboxed.
- Stamps of removed worktrees stay as small files; a later card at the same path is `fresh` and ignores them. A cleanup
  on worktree removal is a nice-to-have, not required.
