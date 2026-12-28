# E2E suite isolation: stop mock runners per spec, a run-scoped git identity, repositories through the API

Items 1, 2 and 7 of the end-to-end findings on development f25cbd79e (28 December). Base read: be7a1b365.
Only `e2e/**` changes. No product code changes.

## Questions

1. Why does a mock runner from an earlier spec remove a card branch made by a later spec (hr.spec.ts:242,
   build-ahead-rebuild.spec.ts:247)? How do we stop every runner at the end of its spec, also after a failure?
2. Why do involvement-routing, requirement-gap and merge-check-queue fail with `no_commit_identity` on a computer with
   no global git identity? How do we give the e2e run an identity without touching the user's global git config?
3. Why does the projections rebuild in bring-in-existing-code.spec.ts:361 fail on `cards_repo_id_fkey`?

## Findings

### Item 1: runners outlive their spec, and they all use one clone

Cause, confirmed by reading the code:

- **One clone for every runner.** Every spec that starts a runner calls `addRepoRoot(paths.repoRoot, HOME)`.
  `paths.repoRoot` is `E2E_DIR/repos`, and it holds the toy clone `repos/toy` made in global-setup.ts. The runner scans
  its repo roots and matches a clone by its remote (`scanAllRepos`, apps/runner/src/runner.ts:4755). So every runner of
  the run works in the same `repos/toy` clone and in worktrees of it, and they all see the same `refs/heads`.
- **The branch guard sees other runners as intruders.** At the end of a committing shift, the runner compares the other
  cards' branches with what it saw at the start of the shift (`otherBranchChanges`,
  apps/runner/src/shifts/other-branches.ts:54). It puts back every change that it cannot excuse, and a branch created
  during the shift is deleted. The excuses are the runner's own ref journal and its own set of committing branches. Both
  are per runner process, so a card branch that another runner created in the shared clone is "created during the shift,
  not excused" and is removed. This is correct product behaviour: two runners are not meant to share one clone. The
  fault is in the suite, not in the product.
- **Nothing stops a runner at the end of its spec.** Of the 74 specs that start a runner, about 40 never stop it
  (hr.spec.ts and build-ahead-rebuild.spec.ts among them; see the survey below). The only general stop is the global
  teardown (`killAllRunners`) at the end of the whole run. So hr's runner is still running, and may still be in a shift
  for its own organization, when build-ahead-rebuild creates its card branches.
- **The bookkeeping loses runners.**
  - `current` (support/runner.ts:23) is a Map in the worker process. Playwright replaces the worker after any failure
    and starts a new worker for each project, so the Map is empty in the next spec.
  - `recordPid` writes `pids.json` per home, and `killRunner` never removes the entry.
  - A stale pid is signalled again at teardown, which risks hitting a reused pid.

Survey (from `grep` over `e2e/tests`): 74 specs start a runner. The default home `paths.runnerData` is started by
pairing, core-loop, desk, chat, mobile and the guide/github/deploy-journey specs. Every other runner has its own home
(`paths.runnerHome(name)` or `${paths.runnerData}-x`). No own home is used by two spec files; `hub` and `guest` appear
twice, but each time in one file. The default runner, on the other hand, is meant to live across files: the M1 chain
pairing → core-loop → desk → desk-mark-read → chat → ceo-chat → post-as-fallback uses it, and desk and mobile restart it
on purpose with `stopRunnerAndWait`.

### Item 2: the runner reads identity only from git config files

apps/runner/src/git/identity.ts:169-214 resolves the identity of every commit in this order:

1. the app;
2. the project's "Commit as";
3. `git config --local`, then `--global`, then `--system` (read with `git config <scope> --get user.name|user.email`);
4. the GitHub profile.

Two consequences:

- `GIT_AUTHOR_NAME`/`GIT_COMMITTER_*` in the environment do **not** help. The resolver never looks at them, so the lead
  in the planning note would not work.
- `--system` is never read either: every git the runner runs gets `GIT_CONFIG_NOSYSTEM=1` (GIT_HARDEN_ENV,
  apps/runner/src/git/harden.ts:82).

So on a computer without a global identity, the builds in the toy clone (no project "Commit as", no repo-level identity)
are refused with `no_commit_identity`. Sandboxed agents get their identity from what the runner resolved
(sandbox.ts:388-397), so the runner process's view is the only one that matters. `GIT_CONFIG_GLOBAL` passes through to
the runner: runnerEnv spreads `process.env`, and the git wrapper uses `extendEnv: true`. git 2.53 is installed;
`GIT_CONFIG_GLOBAL` needs git 2.32 or later.

### Item 7: three specs write `project_repos` straight into the database

Direct `INSERT INTO project_repos` (no `ProjectRepoAdded` event):

- operator-loop.spec.ts:204 (OPL)
- operator-loop.spec.ts:385 (OPN: opn-cloud, opn-core, opn-api)
- operator-floor.spec.ts:64 (`newProject`)
- ada-devops-follow.spec.ts:181 (ADF)

Each of these specs then creates cards through the API (`CardCreated` with `repoId`). When bring-in-existing-code runs
`projections:rebuild` later in the same invocation, the replay inserts those cards, but their repository row is never
made again, so the insert fails on `cards_repo_id_fkey`. The projects come before bring-in-existing-code in the config
order (lines 74, 76, 80 against 167), so a full run always hits this. hygiene.spec.ts does `UPDATE project_repos` (lines
338 and 392). Those rows came from events, and the rebuild only undoes the update, so they do not break the rebuild and
are out of scope.

The API path (`POST /api/projects/:id/repos`, `addRepo` in apps/server/src/commands/projects.ts:950) appends
`ProjectRepoAdded` and also queues `repo.clone` for each active workstation of the org (`repoSetupEvents`). Its side
effects in these specs:

- **operator-floor**: no workstation is paired, so only the event is added.
- **operator-loop**: the workstation is paired but its runner is never started, so the `repo.clone` commands stay
  pending. No operator, floor or reporter code reads `repo_clones`: `grep` finds it only in workstation-setup,
  projections and the misc query.
- **ada-devops-follow**: the workstation is paired and started later (line 277). Its runner would get the same
  `repo.clone` today as well, because a workstation that connects is queued a clone of every repository it has no
  `repo_clones` row for (workstation-setup.ts:236-266). So behaviour is unchanged.

## Options compared

### Item 1

| Option | For | Against |
|---|---|---|
| A. Own clone per runner (a repo root per home) | Full isolation | About 7 specs read or write `paths.toyClone` (core-loop, test-loop, phases, architect, merge-check-queue, post-as-fallback, test-env-limit-wait). The default chain shares the clone on purpose. Changing `addRepoRoot` behind the specs' backs breaks those reads. A big diff. |
| B. A per-spec `test.afterAll(stopSpecRunners)` in every spec | Explicit | 74 copies, which the card forbids. A new spec forgets it. An afterAll that times out leaks anyway. |
| C. A shared `test` with a worker-scoped auto fixture whose teardown stops the runners | Idiomatic Playwright | All 74 specs must change their import. It runs at the same moment as D. |
| D. The worker-exit hook plus a sweep before every start, both in support/runner.ts (**chosen**) | No spec edits. Covers failures, timeouts, crashed workers and worker restarts. New specs are covered automatically. | The worker-exit hook is less visible than a fixture. It is documented in the file and covered by a unit test. |

Why D works: here every project is one spec file (`testMatch: '<name>.spec.ts'`; no glob or regex project). Each
project has its own worker hash, so Playwright starts a new worker for each spec. It also replaces the worker after any
failed test. So "this worker process exits" means "this spec is over, passed or failed". The sweep before each start
is the second safety net for cases where the exit hook cannot run (SIGKILL of the worker, a hung teardown). The spec that
starts a runner first stops, and waits for, every runner that another spec file left behind. That is exactly AC2: "no
mock runner from an earlier spec is still running when a later spec starts".

### Item 2

| Option | For | Against |
|---|---|---|
| Author/committer environment variables | Simple | Does not work: the resolver reads config files only. |
| `GIT_CONFIG_SYSTEM` file | Lowest priority | Does not work: the runner sets `GIT_CONFIG_NOSYSTEM=1`. |
| `git config --local user.*` in the toy clone | Run-scoped | Covers only the toy clone, not the vault or other clones the runners make. It changes the resolved identity source to `repo`. |
| A run-scoped `GIT_CONFIG_GLOBAL` file in E2E_DIR, set in global setup (**chosen**) | Covers every runner, clone, spec git call and the server. Run-scoped (deleted with E2E_DIR). `git config --global` writes during the run land in this file, never in `~/.gitconfig`. | Changes the global view of the run. This is mitigated by including the caller's real global file(s). |

### Item 7

The only choice is the API (the card asks for it). A shared helper keeps the four call sites the same.

## Design

### 1. Runner lifecycle (e2e/support/runner.ts)

**Ownership.** `startRunner` and `startScriptedCiRunner` record the owner of the runner they start: the spec file, from
`test.info().file`, called in a try because it throws outside a test or hook; use `'unknown'` then. The owner goes into
`pids.json` next to the pid. Keep the existing keys (`server`, `runner`, `runners`), because
e2e/combined/support/host.ts, server-control.ts, d-patch.spec.ts, scripts/combined.sh and preflight.ts read them.
Add the owner in a new key:

```ts
// pids.json: { server, runner, runners: { [home]: pid }, owners: { [home]: specFile } }
function recordPid(home: string, pid: number | undefined, owner: string): void { /* also sets all.owners[home] = owner */ }
function forgetPid(home: string): void { /* removes runners[home] / runner and owners[home] */ }
const specFile = (): string => { try { return test.info().file; } catch { return 'unknown'; } };
```

**Stop and wait.** Add one helper. It signals the process group (the runners are spawned with `detached: true`, so
pid = pgid), waits until the group is empty, falls back to SIGKILL, and then forgets the pid. It must work synchronously,
because `startRunner` is synchronous at 70+ call sites and an `'exit'` handler cannot await.

```ts
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
export function stopRunnerSync(home: string, graceMs = 15_000): void {
  const pid = current.get(home)?.pid ?? readPids()[home];
  if (!pid) return;
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  for (const until = Date.now() + graceMs; groupAlive(pid) && Date.now() < until; ) sleepSync(100);
  if (groupAlive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch {} ; for (let i = 0; i < 50 && groupAlive(pid); i++) sleepSync(100); }
  current.delete(home);
  forgetPid(home);
}
```

Waiting matters: a runner that ends its shift on SIGTERM may still run the end-of-shift branch check, so it must be
gone before the next spec makes branches. The builder measures how long a mock runner needs after SIGTERM and keeps
the grace well above that. This is a cleanup limit, not a test time limit.

**Sweep before a start.** At the top of `startRunner` and `startScriptedCiRunner`:

```ts
/** Every runner another spec file left behind (also after its failure or a crashed worker): stopped before this one starts. */
export function stopOtherSpecsRunners(): void {
  const me = specFile();
  for (const [home, owner] of Object.entries(readAll().owners ?? {}))
    if (home !== paths.runnerData && owner !== me) stopRunnerSync(home);
}
```

**End of the spec.** At the module top level of runner.ts, register once per worker process:

```ts
// Playwright runs each project (one spec file here) in its own worker and replaces the worker after a failure, so the
// worker's exit is the end of the spec: its runners stop with it. The default-home runner is the M1 chain's and lives on.
process.once('exit', () => { for (const home of [...current.keys()]) if (home !== paths.runnerData) stopRunnerSync(home); });
```

Note that `current` only holds what this worker started. That is the intent: one spec's exit never stops another
spec's runner.

**Keep `killRunner`'s meaning** (a crash-like signal without waiting, used by core-loop, chat, setup-hub and others to
simulate crashes). Make it also forget the pid in `pids.json` after the signal, so the teardown does not signal a stale
pid. Keep `stopRunnerAndWait`, `killAllRunners` and `removeRunnerPolicyDirs` as they are. `removeRunnerPolicyDirs` and
`killAllRunners` read the homes from `pids.json`, so `forgetPid` must not lose policy-dir cleanup. Either keep a
separate `homes` list in `pids.json` that `forgetPid` leaves alone, or make `removeRunnerPolicyDirs` read `owners`
before it is cleared. Simplest: `forgetPid` removes only the pid and leaves `owners[home]`, and the sweep skips homes
without a live pid.

**The default-home runner** (`paths.runnerData`) is deliberately left out of both the sweep and the exit hook. It
belongs to the M1 chain across files, and desk and mobile manage it with `stopRunnerAndWait`. It serves only the
MEMBER organization's TOY project. State this exception in the doc comment. If the builder finds it causing a removal
too, say so on the card; do not widen the scope silently.

**Unit tests** (e2e/support/runner.test.ts, `node --test`, the style that already exists). Spawn a detached
`node -e "setInterval(()=>{},1e3)"` stand-in with an `AOM_E2E_DIR` temp dir, and cover:

- (a) `stopRunnerSync` ends the whole group, including a child, and removes the pid from `pids.json`;
- (b) the SIGKILL fallback, with a stand-in that ignores SIGTERM;
- (c) `stopOtherSpecsRunners` stops a runner owned by another file, and leaves this file's runner and the default
  home alone;
- (d) the `pids.json` keys that already exist keep their shape.

`paths` comes from env.ts at import, so set `AOM_E2E_DIR` before the dynamic import, or put the logic in functions that
take the pids path.

### 2. Run-scoped git identity (new e2e/support/git-identity.ts)

```ts
export const E2E_GIT_IDENTITY = { name: 'E2E Owner', email: 'owner@e2e.test' } as const;
/**
 * A global git config of the run's own (E2E_DIR/gitconfig): the caller's own global file(s) included first, then the e2e
 * identity, so every runner, clone and spec of the run can commit on a computer without a global identity. Set as
 * GIT_CONFIG_GLOBAL for this process and everything it starts; the user's ~/.gitconfig is never written.
 */
export function useRunGitConfig(dir: string = E2E_DIR): string
```

- Includes, in git's own default order: when the caller already has `GIT_CONFIG_GLOBAL` set, that file only (skip it if
  it is this run's own file). Otherwise `${XDG_CONFIG_HOME:-~/.config}/git/config`, then `~/.gitconfig`. git ignores an
  include of a missing file.
- Write the file with git itself, so no path needs quoting by hand:
  `git config --file <f> --add include.path <p>` for each include, then
  `git config --file <f> user.name …` and `user.email …`. Writes happen in order, so the `[user]` section comes after
  the includes and wins.
- Set `process.env.GIT_CONFIG_GLOBAL = file`.
- Call it in e2e/global-setup.ts right after the TMPDIR lines (after E2E_DIR is recreated, before `makeToyRepo`,
  seeding and the server spawn), and the same way in e2e/guide-global-setup.ts. Workers and every process started from
  global setup inherit it, as TMPDIR does today (comment at global-setup.ts:127-128), and `runnerEnv` spreads
  `process.env`.
- Do not touch the combined suite (e2e/combined): a-commit-as.spec.ts depends on a host with **no** identity.
  Specs that pass `GIT_CONFIG_GLOBAL: '/dev/null'` on purpose (architect, ci-full-log, ci-gate-two-repos) keep their own
  value, because their `env` overrides it.
- Do not put it in env.ts: GWP-853 edits it.

Unit test (e2e/support/git-identity.test.ts): in a temp dir with `GIT_CONFIG_GLOBAL=/dev/null` and `HOME=<empty>`,
`useRunGitConfig(tmp)`, then `git config --global user.name` returns the e2e name. A fake "user global" file with
`[alias] co = checkout` stays visible through the include, and the fake user file is byte-identical afterwards.

### 3. Repositories through the API (e2e/support/api.ts + three specs)

```ts
/** Adds a repository to a project the way the owner does (POST /api/projects/:id/repos, a ProjectRepoAdded event, so a
 * projection rebuild makes the row again). Returns its id. */
export async function addProjectRepo(
  api: APIRequestContext,
  projectId: string,
  repo: { name: string; remoteUrl: string; workingBranch?: string },
): Promise<string> {
  const res = await api.post(`/api/projects/${projectId}/repos`, { data: repo });
  expect(res.status(), await res.text()).toBe(201);
  const r = ((await res.json()).repos as Array<{ id: string; name: string }>).find((x) => x.name === repo.name);
  expect(r, `${repo.name} on the project`).toBeTruthy();
  return r!.id;
}
```

Replace the four INSERT sites with
`addProjectRepo(api, projectId, { name, remoteUrl: 'git@github.com:acme/<name>.git', workingBranch: 'main' })`.
Keep the same names and remotes. forge_kind `github` comes from the URL. If the detail shape differs (check how
hr.spec.ts:112 reads `repos[0].id`), match by name.

- operator-loop OPN: the following `INSERT INTO workstation_repos` for opn-cloud stays as it is (it is not
  `project_repos`, and no FK from cards breaks on it). Because the workstation is paired, `addRepo` also queues
  `repo.clone` for the offline runner. Confirm the bump assertions still pass.
- Grep check after the change:
  `grep -rnE "INSERT INTO project_repos" e2e/` must return nothing.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| hr and build-ahead-rebuild pass 3× | The exit hook and the sweep: no other spec's runner is alive while they make branches. Run each 3×. |
| They also pass after a failing spec in one go; no earlier runner alive | The failed worker exits, so its runners stop. The sweep at hr's or build-ahead-rebuild's start is the backstop. Test plan step 2, below. |
| Every spec that starts a runner stops it at the end, also after a failure; shared code | The `process.once('exit')` hook in runner.ts plus `stopOtherSpecsRunners`. No per-spec code. The default chain runner is the documented exception. |
| involvement-routing, requirement-gap, merge-check-queue 3× without a global identity; global config untouched | `useRunGitConfig` in both global setups. Run with `GIT_CONFIG_GLOBAL=/dev/null` and also with `HOME=<empty dir>`. Compare `sha256sum ~/.gitconfig` before and after. |
| bring-in-existing-code 3× including the rebuild | Every `project_repos` row now comes from `ProjectRepoAdded`. |
| operator-loop, operator-floor, ada-devops-follow use the API, 3× | `addProjectRepo` in api.ts, plus the grep check. |
| Nothing skipped, removed or weakened; no time limit only raised | No assertion or timeout changes. The stop grace is cleanup, not a test limit. |
| Only e2e changes | runner.ts, git-identity.ts (new), api.ts, global-setup.ts, guide-global-setup.ts, the three specs and two unit-test files. |

## Test plan for the builder or tester

Use `pnpm -C e2e e2e:run` against an existing build; it does not rebuild.

1. Confirm the causes first, on the base:
   - Run `--project=operator-loop --project=bring-in-existing-code` and see `cards_repo_id_fkey`.
   - With `GIT_CONFIG_GLOBAL=/dev/null`, run `--project=requirement-gap` and see `no_commit_identity`.
2. `pnpm -C e2e test:unit` (support unit tests).
3. `--project=hr --project=build-ahead-rebuild`, 3×.
4. Failing spec first: copy any runner-starting spec to a scratch spec whose last test fails on purpose. Do not commit
   it. Or use a real failing spec. Run it with hr and build-ahead-rebuild in one invocation. After each spec, check with
   `ps -eo pid,pgid,args | grep aom-runner.mjs` that only the default-home runner, if any, is alive.
5. `GIT_CONFIG_GLOBAL=/dev/null` (and once with `HOME=$(mktemp -d)`):
   `--project=involvement-routing --project=requirement-gap --project=merge-check-queue`, 3×. `~/.gitconfig` hash is
   unchanged.
6. `--project=operator-loop --project=operator-floor --project=ada-devops-follow --project=bring-in-existing-code`, 3×.
7. `git diff --stat be7a1b365...HEAD`: only `e2e/`. No `.skip`/`.only` added, no timeout raised.

Suites not to run in a build shift: the Docker and local-approval projects; the combined suite.

## Risks

- **Worker-per-spec assumption.** If a project ever matches several files, the exit hook would stop runners only at the
  end of that project. The sweep still stops them before the next file starts a runner. Note this in the runner.ts
  comment.
- **Specs that restart their own home** (killRunner then startRunner) are unaffected: the owner is the same file.
- **pid reuse.** The sweep signals a process group from `pids.json`. Within one run the risk is small. On Linux,
  optionally check that `/proc/<pid>/cmdline` names `aom-runner.mjs` or `ci-script-host.ts` before signalling (the same
  pattern as `killFakeServers`).
- **The default-home runner stays shared.** If it is ever shown to remove another spec's branch, that is a follow-up,
  not this card.
- **The `repo.clone` queued by the API in operator-loop and ada-devops-follow:** behaviour that already exists on
  connect. If an assertion turns out to count runner commands of every type, filter it by type in the spec rather than
  weakening it, and say so on the card.
