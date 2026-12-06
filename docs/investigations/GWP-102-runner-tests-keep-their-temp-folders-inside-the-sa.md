# GWP-102: runner tests keep their temp folders inside the check sandbox, not the account home

## Question

Runner unit tests make "home temp" folders (binary homes, ceiling roots, box homes) under `~/.aom-test`, because the
bare-binary rule refuses a binary under any tmp root. The handoff-check sandbox mounts the account home read-only, so
every handoff whose `vitest related` pulls in those suites fails with `EROFS ... mkdtemp ~/.aom-test/<prefix>XXXXXX` (and
earlier `~/.cache/aom-runner-tests`). Where should the test temp root live so that it works in the check sandbox, in CI,
in a tester shift and on a developer machine, without a ceiling raise and without widening the refused tmp roots?

## Findings

### Test side (apps/runner/test)

- GWP-85 already did most of the consolidation. Every suite that needs a folder outside the tmp roots now goes through
  `homeTemp()` / `binHome()` (`test/bin-home.ts`), which call `makeHomeTemp(prefix)` in `test/tmp-root.ts`. About 30 test
  files use them (aom-sandbox-real, claude-*-real, codex-*-real, gemini-real, opencode-real, delegate-real,
  devops-box-real, devops-box-runner-built, devops-install, gate-fixes-3/5/6-box, gate-fixes-5/6-supervisor,
  gate-fixes-6-git-common-real, p3-outside-writes(-box), p8-always-writes, runner-bare-bin(-box), bin-lookup,
  harness-sandbox, git-harden, git-deny-forms, own-repo-sandbox, aom-only-shell, the codex/gemini/opencode adapter tests
  and doctor-instance-ca).
- No test file still builds a temp path under `~/.cache/aom-runner-tests`; `home-temp-sweep.test.ts` already has a guard
  test that only `tmp-root.ts` names it.
- The root itself is chosen in one place: `homeTestRoot()` = `join(userInfo().homedir, '.aom-test')` in `tmp-root.ts`.
  `ensureHomeTestRoot`, `makeHomeTemp`, `sweepStaleHomeTemps` and `removeHomeTempsOwnedBy` all default to it.
  `global-setup.ts` calls `sweepStaleHomeTemps()`, `sweepLegacyCacheRoot()` and `ensureHomeTestRoot()`.
- The remaining `homedir()` / `userInfo().homedir` uses in the test tree are not temp paths: finding the real `claude`
  binary (`~/.local/bin/claude`), `realHome` for box policies, expectations on `HOME`, `.ssh` for the sshd tests, tool
  locations. They stay.
- `~/.aom-test` is still named in comments of about 12 test files and in `global-setup.ts`'s warning.

So the test-side change is small: make `homeTestRoot()` read a variable, keep the legacy sweep off when it is set, and
update the comments.

### Runner side (handoff checks)

- `runHandoffChecks` (`src/checks/run.ts`) only calls the `launch` callback; the sandbox is built by
  `RunManager.checkLaunch` (`src/runs/manager.ts:1282`), called from `Supervisor` (`src/shifts/supervisor.ts:4846` for
  handoff checks and unit runs, `:4958` for a suite card's regression unit suites, `:5138` for conflict-resolution
  checks, which run no unit suites).
- `checkLaunch` makes a private dir `tmp = <agentTmpRoot>/aom-check-<key>` and builds `bwrap` from
  `sandboxCommand(spec)` (`src/runs/sandbox.ts`): `--ro-bind / /`, a `--tmpfs` over each masked path (the **runner data
  dir**, home secrets, container sockets, `/run/user/<uid>`), `--bind tmp /tmp`, and `--bind` of the worktree and of
  `<runner root>/cache`. Nothing else is writable. The environment is the scrubbed run-step env (`AOM_*` dropped) with
  `TMPDIR=/tmp`; `AOM_TEST_RUN_ID` is added after the scrub, which is the same pattern this card needs.
- The supervisor removes every `l.tmp` in a `finally` after the checks (`supervisor.ts:4862`) and after the regression
  suites (`:4978`). Nothing sweeps `aom-check-*` dirs that a crashed runner left behind.
- The "box refuses binaries under the tmp roots" rule is `lookupBin` R2 (`src/adapters/bin-lookup.ts`), with the roots
  from `ClaudeCodeAdapter.boxedBin()`: the runner data root, `toolchainsRoot()` (`~/.local/share/guildwise/toolchains`),
  `agentTmpRoot()`, `tmpdir()`, `/tmp`, `/var/tmp`, `/dev/shm`. Inside a test these are the test's own roots (its
  `runnerPaths(tmp())`, the per-run `AOM_AGENT_TMP_ROOT` and `TMPDIR` from `global-setup.ts`) plus the fixed tmp paths.
  The real `~/.aom-runner` is not one of them. R3 also wants the file and every parent up to `/` to belong to the user or
  root, and to be writable by nobody else.
- Inside the check sandbox the only writable places are `/tmp` (forbidden by R2), the worktree (would show up in git
  status and could be committed by the autocommit) and the shared cache (shared by every check of every agent).
  None of them is a good place, so the change needs one new writable path.

## Options

| | Where the folder lives (host) | Path the tests see | New writable path | Cleanup | Verdict |
|---|---|---|---|---|---|
| A | `<check tmp>/test-root`, i.e. `/tmp/aom-check-<key>/test-root` | `<runner root>/check-test-root`: a bind mount point inside the tmpfs that already masks the runner data dir | one `--bind` per unit run | free: inside `l.tmp`, which the supervisor already removes, pass or fail | **recommended** |
| B | `<runner root>/check-tests/<key>`, bound to itself | the same host path | one `--bind` per unit run | new explicit `rm` in two callers and a new sweep | works, but the folder is physically in the account home and the cleanup is new code |
| C | `<runner root>/cache/test-roots/<key>` (cache is already writable) | same | none | new `rm` | rejected: shared rw by every check of every agent, so one check could swap another's binaries; mixes test junk with package caches |
| D | inside the worktree (`.aom-test-tmp/`) | same | none | new `rm` | rejected: shows in git status, the autocommit could commit it, vitest may pick files up |
| E | grant `~/.aom-test` to the check sandbox | same | a home path | — | rejected by the card (no home writes, no ceiling raise) |
| F | env var under `/tmp` | `/tmp/...` | none | free | rejected: R2 refuses binaries there; it would mean widening the rule |

Why A satisfies everything:

- **Outside the account home on disk.** The bytes go to `/tmp/aom-check-<key>/test-root`. Inside the box the folder
  shows at `<runner root>/check-test-root`, which is only a mount point inside the box's own tmpfs. Nothing is created
  on the host under the home.
- **Outside every refused root.** Inside the test the path is not under `/tmp`, `/var/tmp`, `/dev/shm`, the test's
  runner root, the test's agent tmp root, `tmpdir()` or the toolchains root. Same R2 standing as `~/.aom-test` today.
- **One writable path per run.** Each unit launch gets its own `aom-check-<key>` and its own mount namespace, so the fixed
  inside name never collides between concurrent checks.
- **Cleanup comes free.** The folder is inside `l.tmp`, which the supervisor already removes in `finally`.
- **The mount point can be created.** bwrap creates bind destinations inside a `--tmpfs` mount. This is how the worktree
  and `<runner root>/cache` are bound under the masked runner root today.

## Recommendation (design)

### 1. Test helpers (`apps/runner/test/tmp-root.ts`, `global-setup.ts`)

```ts
/** GWP-102: set by the runner's check sandbox to a private folder outside every tmp root; unset elsewhere. */
export const TEST_ROOT_ENV = 'AOM_TEST_TMP';

/** $AOM_TEST_TMP when it is an absolute path, else undefined (empty and relative values are ignored). */
export function sandboxTestRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[TEST_ROOT_ENV];
  if (!v || !isAbsolute(v)) return undefined;
  return v.replace(/\/+$/, '') || undefined;
}

/** The parent of every home temp folder: $AOM_TEST_TMP, else `~/.aom-test` from the passwd entry (tests change HOME). */
export const homeTestRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  sandboxTestRoot(env) ?? join(userInfo().homedir, HOME_TEST_DIR);

/** globalSetup: stale sweep of the run's root; the old ~/.cache folder only outside a sandbox root. Never throws. */
export function sweepTestRoots(env: NodeJS.ProcessEnv = process.env, legacy: string = legacyCacheRoot()): void {
  sweepStaleHomeTemps(homeTestRoot(env));
  if (!sandboxTestRoot(env)) sweepLegacyCacheRoot(legacy);
}
```

- Read the variable on every call, as today's helpers do with HOME. No test replaces `process.env` wholesale; tests that
  save and restore keys only touch their own keys.
- `global-setup.ts`: call `sweepTestRoots()` in place of the two sweep calls, `ensureHomeTestRoot(homeTestRoot())`,
  and change the warning to name the real root (`${root} is not usable: ...`). The exit handler and teardown call
  `removeHomeTempsOwnedBy(process.pid, homeTestRoot())`. The functions' defaults already follow `homeTestRoot()`, so
  making the root explicit is only for clarity.
- `ensureHomeTestRoot` keeps its checks (a real dir, ours, mode forced to 0700). The runner creates the folder 0700, so
  it passes.
- Update the header comment of the home-temp block and `bin-home.ts`'s comments. In the ~12 test files whose comments
  say "under ~/.aom-test", write "under the test root (tmp-root.ts)" instead. Comments only, so that test-plan step 3's
  grep for `.aom-test` hits only `tmp-root.ts`.
- `home-temp-sweep.test.ts` gets these new cases:
  - `homeTestRoot({AOM_TEST_TMP: '/x/y/'})` is `/x/y`; empty or relative values and an unset variable give
    `join(userInfo().homedir, '.aom-test')`;
  - with the variable stubbed to a temp dir (`vi.stubEnv`), `makeHomeTemp('x-')` lands under it with the owner pid file,
    and `removeHomeTempsOwnedBy` / `sweepStaleHomeTemps` with no root argument act there;
  - `sweepTestRoots({AOM_TEST_TMP: root}, legacy)` leaves an old, ownerless child of a fake `legacy` folder alone and
    sweeps `root`. `sweepTestRoots({}, legacy)` sweeps `legacy` (fake folders only; never the real home);
  - a guard like the existing one: no test file other than `tmp-root.ts` holds the string literal `'.aom-test'`, and
    `TEST_ROOT_ENV` equals the runner's constant (import it from `src/runs/sandbox.ts`, see below).

### 2. Check sandbox (`apps/runner/src/runs/sandbox.ts`, `src/runs/manager.ts`)

`runs/sandbox.ts`:

```ts
/** GWP-102: the variable a unit run reads its test root from (the runner tests' tmp-root.ts). */
export const TEST_ROOT_ENV = 'AOM_TEST_TMP';
/** Name of the unit run's test root inside the tmpfs that masks the runner data dir. */
export const CHECK_TEST_ROOT_NAME = 'check-test-root';

export interface SandboxSpec {
  // ...
  /** GWP-102: a unit run's private test root: `host` (inside runTmp) bound read-write at `inside`. */
  testRoot?: { host: string; inside: string };
}

/**
 * Where a unit run's test root shows inside the sandbox: a mount point in the tmpfs that masks the runner data dir
 * (outside every tmp root, and nothing is created on the host). Undefined when the data dir is not masked as a directory
 * (a symlinked data dir): bwrap could not create the mount point on the read-only root.
 */
export function checkTestRootInside(spec: Pick<SandboxSpec, 'runnerRoot' | 'realHome' | 'uid' | 'extraMasked' | 'systemMasks'>): string | undefined
```

- In `bwrapSetup`, after the worktree and cache binds:
  `if (spec.testRoot) args.push('--bind', spec.testRoot.host, spec.testRoot.inside);`. This is the only new argument.
- `checkLaunch` gets a new option `testRoot?: boolean` ("a unit run: one private writable folder outside every tmp root,
  passed as AOM_TEST_TMP"). When it is set and `kind === 'sandboxed'`:
  1. `inside = checkTestRootInside(spec)`. If it is undefined, log a warning once (like `netnsWarned`) and go on
     without a test root.
  2. `host = join(tmp, 'test-root')`; `rmSync(host, { recursive: true, force: true })` (a reused key starts empty);
     `mkdirSync(host, { mode: 0o700 })`.
  3. Pass `testRoot: { host, inside }` in the spec, and set `env[TEST_ROOT_ENV] = inside` after the scrub, next to
     `AOM_TEST_RUN_ID`. With `minimalHostEnv` it then goes over fd 3 like the rest of the env.
- Unsandboxed (`kind === 'off'`): no bind and no variable. The tests use `~/.aom-test`, which is writable outside a box.
  A host path under `/tmp` would fail R2.
- Lint, format and typecheck launches never pass `testRoot`.
- Return `testRoot: inside` in the launch result (optional; it helps the tests and the log).

### 3. Callers (`apps/runner/src/shifts/supervisor.ts`)

- The handoff launch (`:4846`): add `testRoot: true` inside the existing `opts.unit ? {...}` spread.
- `startRegressionUnits` (`:4958`): add `testRoot: true`. The integration suite "unit apps/runner" runs there too.
  Without it, re-adding the suite (criterion 4) would bring the EROFS back at regression.
- The conflict-resolution checks (`:5138`) and the CI executor run no unit suites: no change.
- Removal: both callers already `rmSync` every `l.tmp` in `finally`, and the test root is inside it. No new code.

### 4. Crash leftovers (`apps/runner/src/sandbox/sandbox.ts`, `src/runner.ts`)

Nothing sweeps `aom-check-*` today, so a crashed runner leaves the check tmp (and now the test root) behind. Add
`removeStaleCheckTmps(root = agentTmpRoot(), now = Date.now(), maxAgeMs = 24 * 3600_000)`. It removes the direct
children of `root` that match all of these:

- the name matches `/^aom-check-[a-z0-9-]{1,16}$/` (the `slug()` alphabet; confirm it in manager.ts);
- `lstat` says it is a real directory, not a symlink, owned by our uid;
- `mtime` is older than 24 h, which is far beyond any check or suite timeout.

It removes each one with `rm -rf`, never throws, and returns the count. Call it at runner start next to
`removeOrphanAgentTmps` (`runner.ts:1961`), with the same log pattern. Unit tests: an old matching dir goes; a young
one, a symlink, a file and an `aom-checkX` name stay.

### 5. Docs (`docs/RUNNER.md`)

- Under "Handoff checks" (the bullet list near "Test services in unit runs (GWP-248)"), add a bullet "Test temp root in
  unit runs (GWP-102)". It says: each sandboxed unit run (handoff and regression) gets one private folder, `<check
  tmp>/test-root` on the host, bound read-write at `<runner data dir>/check-test-root` inside the box and passed as
  `AOM_TEST_TMP`; it is the only writable path the unit run adds; it goes with the check tmp when the run ends, and
  `removeStaleCheckTmps` removes check tmps a crash left behind after 24 h; unsandboxed runs get no variable.
- Under "Testing and smoke tests > Unit and integration tests", add the runner suite's temp-folder rule: `tmpdir()` dirs
  go under a per-run `aom-vt*` root in the system temp dir; folders that must lie outside every tmp root (binary homes,
  ceiling roots) go under `$AOM_TEST_TMP` when it is set (the check sandbox sets it), else under `~/.aom-test`. Each has
  an owner pid file, is removed after the file and the run, and a killed run's folders are swept after 6 h. The legacy
  `~/.cache/aom-runner-tests` is swept only when `AOM_TEST_TMP` is unset. A developer can set `AOM_TEST_TMP` to any
  absolute folder outside the tmp roots.

## How each acceptance criterion maps to the design

| Criterion | Design | Evidence |
|---|---|---|
| `vitest related --run src/runner.ts` passes in the handoff-check sandbox on prod, no EROFS | §2/§3: the unit run gets `AOM_TEST_TMP` = a writable bind; §1: every home temp goes there | needs the released runner on the prod workstation: owner/manual QA (see Risks 2) |
| Full suite passes in CI and a tester shift with the default | §1: unset means `~/.aom-test`, the same as today | CI "Runner tests" job; tester shift |
| Nothing created or changed under `~/.aom-test` or `~/.cache/aom-runner-tests` after a sandboxed run | §1: the root comes from the variable; `sweepTestRoots` skips the legacy folder when it is set | `ls -la --time-style=full-iso` of both before and after the prod check run |
| No test file builds a temp path from homedir / `.aom-test` / the cache folder outside tmp-root.ts | already true after GWP-85; §1 comment updates and the guard test | `git grep -n -E "\.aom-test\|aom-runner-tests" apps/runner/test`; the remaining `homedir()` hits are not temp paths (list them in the handoff) |
| home-temp-sweep covers the variable set and unset | §1 new cases | the test file |
| Exactly one new writable path per run, removed at the end; tmp roots and ceiling unchanged | §2: one `--bind` only for `testRoot`; §3: inside `l.tmp`, removed in `finally`; `boxedBin` roots and the policy are not touched | new `minimal-host-env` / check-launch tests: the bwrap args of a unit launch equal those of a non-unit launch plus exactly `--bind <tmp>/test-root <root>/check-test-root`; the fd 3 env has `AOM_TEST_TMP`; lint launch and unsandboxed launch have neither; the existing sandbox/policy tests stay green |
| Box suites pass with the root in the scratch folder | §2 path is outside every R2 root | locally with `AOM_TEST_TMP` set (test plan 2); on prod at release |
| RUNNER.md names the folder, the variable and the default | §5 | the doc |
| "unit apps/runner" can be re-added | §3: regression runs get the root too | owner, at release |

## Risks

1. **Owner check (R3) inside a user namespace.** An unprivileged bwrap maps only the user's own uid, so root-owned host
   folders (`/`, `/home`) probably show as the overflow uid 65534 inside the check sandbox. `lookupBin` R3 would then
   refuse every binary there ("/ ... belongs to another user"), wherever the test root lives. This was hidden until now
   because the EROFS came first. If sandboxed runs of bin-lookup, runner-bare-bin, the adapter tests or doctor-instance-ca
   fail this way after the move, it is not a location problem. Do not change `bin-lookup.ts` and do not skip the tests:
   report it on the card for an owner decision. The new tmpfs parent itself is safe: bwrap makes it mode 0755, owned by
   the user (or root with a setuid bwrap), and both pass R3.
2. **The proof needs the released runner.** Handoff checks run with the installed runner, not the branch, and "unit
   apps/runner" is currently out of the integration suites. Criteria 1, 3 and 7 can only be shown on the prod
   workstation after release (the card's test plan step 4). In the shift: unit tests of the bwrap args and env, plus local
   runs with `AOM_TEST_TMP` set (for example `AOM_TEST_TMP=$AOM_SCRATCH/test-root`, which is outside every tmp root and
   writable in an agent shell).
3. **Nested boxes.** The real box suites start bwrap inside the check sandbox. Where the host refuses nested namespaces
   (ENOSPC, seen in an earlier shift) they skip through `probeBwrap()` / `probeHarnessSandbox()`, as today. That is not
   caused by this change.
4. **Symlinked runner data dir.** `maskedPaths` skips a symlink, so there is no tmpfs to put the mount point in. The
   design then runs without a test root and logs a warning once, which is today's behaviour.
5. **Reused check key.** The key is `<shift8>-u-<sha8>`, the same for a second handoff at the same head. Step 2.2 empties
   the folder first, and the unit runs within a shift run one after another.

## Follow-up (not in this card)

- Builders and testers who run the runner suite in their own agent shell hit the same EROFS, because their sandbox
  cannot write `~/.aom-test`. The agent shell env could set `AOM_TEST_TMP` to a folder in the agent's own writable area
  (for example `<agent home>/.aom-test`). That needs its own decision about the agent write list.
