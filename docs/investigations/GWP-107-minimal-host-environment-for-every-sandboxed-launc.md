# Minimal host environment for every sandboxed launch, and the glibc variables in the deploy strip list

## Question

CI steps and handoff checks start `bwrap` with a five-variable host environment and pass the sandbox environment over
fd 3 (`--args 3`: `--clearenv`, `--setenv K V`). See `docs/investigations/GWP-74-n1-start-ci-and-check-sandboxes-with-a-minimal-hos.md`.
The other sandboxed launches still give the `bwrap` process the runner's scrubbed host environment:

- toolchain installs in worktree preparation,
- a suite card's regression units,
- run-environment steps, services and stop commands (`RunManager.launch`).

On top of that, the deploy strip list misses the glibc loader variables, and the CI and toolchain refusal lists miss the
rest of glibc's `UNSECURE_ENVVARS`.

How do we make the minimal host env the default for every sandboxed launch with the GWP-74 mechanism, without losing
anything a launch sees inside the box, and how do we share the glibc names between the three lists?

## Findings

### Launch paths and how they spawn

| Path | Built by | Spawned by | Minimal today |
| --- | --- | --- | --- |
| CI step | `checkLaunch({ minimalHostEnv: true })` via `ci/executor.ts:283` | `capture()` | yes |
| Handoff checks and unit runs | `supervisor.ts:4846` `minimalHostEnv: true` | `capture()` | yes |
| Conflict checks | `supervisor.ts:5138` `minimalHostEnv: true` | `capture()` | yes |
| Worktree preparation installs | `supervisor.ts:3035` `checkLaunch` (no flag) | `prepareWorktree` → `capture()` | **no** |
| Regression units | `supervisor.ts:4958` `checkLaunch` (no flag) | `RegressionUnits` → `capture()` | **no** |
| Run steps | `RunManager.launch` (manager.ts:1424) | `runStep` `spawn` (manager.ts:1582) | **no** |
| Services | `RunManager.launch` | `spawnService` `spawn` (manager.ts:1845) | **no** |
| Service stop commands | `RunManager.launch` | `runStopCmd` `spawn` (manager.ts:2042) | **no** |

What this means:

1. **Every `checkLaunch` result already ends in `capture()`**, and `capture()` already writes `fdArgs` to fd 3.
   Flipping the `checkLaunch` default covers worktree preparation and regression units **without touching
   `supervisor.ts`**. The planner expected `supervisor.ts` to change, but it does not need to.
2. **Trap in `prepareWorktree`** (`toolchain/prepare-worktree.ts:224-228`). It merges `IN_PROJECT_ENV` (`CI=true`,
   `POETRY_VIRTUALENVS_IN_PROJECT`, `PIPENV_VENV_IN_PROJECT`) and `TRUST_LOCKFILE_ENV` into `l.env` *after*
   `checkLaunch` returns. With the minimal env, `l.env` is the host env of `bwrap`, and `--clearenv` empties it inside.
   Those variables would then land on the host process and **disappear from the box**. They must go into the fd-3 block
   instead.
3. `RegressionUnits` (`checks/regression-units.ts:129-141`) passes `l` to `capture()` unchanged, so the default flip is
   enough there.
4. `RunManager.launch` builds the sandboxed command with `sandboxCommand` and then
   `childEnv = { ...baseEnv(true), ...extraEnv }`. That is the full scrubbed env plus the service env-file values, and it
   becomes the host env of `bwrap` (or of `systemd-run` when scoped). The three spawn sites call the module-level `spawn`
   with `stdio` of length 3 (or `'ignore'`).
5. **Scope wrapping** (manager.ts:1459-1475): `systemd-run --user --scope … -- env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS bwrap …`.
   systemd-run needs those two bus variables in its env. In scope mode it execs the command in-process with
   `strv_env_merge(environ, user_env, arg_environment)`, and I found no fd closing before the exec in `run.c`. So an
   fd-3 pipe reaches `bwrap`, and the host env that reaches `bwrap` is the minimal set (after `env -u`), plus what
   systemd itself adds (for example `INVOCATION_ID`). If a systemd build did close fd 3, bwrap fails loudly with
   `Can't read --args data`. It fails closed and never leaks.
6. bwrap closes the `--args` fd right after reading it (`load_file_data(the_fd); close(the_fd)` in `bubblewrap.c`). The
   inner command never inherits fd 3. The runner's end of the pipe sees EOF as soon as bwrap has parsed its arguments,
   so a long-lived detached service keeps no open pipe in the runner.
7. The bwrap profile (`runs/sandbox.ts` `bwrapSetup`) sets no `--setenv`/`--unsetenv` of its own. Putting `--args 3`
   first is therefore enough for `--clearenv` to come before every `--setenv`.
8. Tests that read `l.env` of a *sandboxed* `checkLaunch` as the inner env:
   - `check-services.test.ts:389-419` (real bwrap, skipped without bwrap) spawns `l.cmd/l.args/l.env` with `spawnSync`.
     It has no fd 3 and asserts `one.env.AOM_TEST_RUN_ID`. GWP-74 chose an opt-in because of this test. It must move
     to `capture()`.
   - `minimal-host-env.test.ts:166` asserts that the old shape comes back "without the flag". It must be inverted.
   - Every other `checkLaunch` test (`check-launch-require-sandbox`, `handoff-checks-offline:120`, `prepare-worktree`,
     `check-services:423`) runs unsandboxed and is unaffected.

### Refusal and strip lists

- `packages/shared/src/delivery/ci.ts:37` `CI_RESERVED_ENV_RE` already has `GLIBC_TUNABLES|GCONV_PATH|LOCPATH|MALLOC_.*`
  (from GWP-74). It is missing `NLSPATH, HOSTALIASES, RES_OPTIONS, LOCALDOMAIN, TZDIR, GETCONF_DIR`. The refusal message
  already names the variable: ``${at}: the variable X is managed by the runner and cannot be set in CI checks``
  (ci.ts:192). For a secret it is `the secret X` (ci.ts:175). The GitHub importer and `ciOwnEnv` call
  `isCiReservedEnv`.
- `apps/runner/src/toolchain/registry.ts:104` `RESERVED` is a second copy of the same regex (without `PWD`). It has the
  same gap.
- `apps/runner/src/policy/deploy-pin.ts:61` `STRIPPED_DEPLOY_ENV` / `STRIPPED_PREFIXES` (`DYLD_`, `GIT_CONFIG_`) has no
  glibc names at all.
- The card asks the deploy list for only the four loader names (GLIBC_TUNABLES, GCONV_PATH, LOCPATH, MALLOC_*). CI and
  the toolchain get all ten. Stripping `TZDIR` or `LOCALDOMAIN` from deploys was not asked for and could change deploy
  behaviour. So the shared list has two groups.

### Other bwrap launches (out of scope, noted)

- `devops/dependency-install.ts` already spawns with an explicit `boxEnv` and `exactEnv: true`.
- `toolchain/pgp-verify.ts` already uses `--clearenv`.
- `adapters/harness-session.ts` (agent shells) is a separate sandbox.

None of these are named by the card, so none change.

## Options

**A1. Remove the opt-in: sandboxed `checkLaunch` and `launch` are always minimal.** The option stays in the type as
`minimalHostEnv?: true` (accepted, documented as always on) so the existing callers in `supervisor.ts` and
`ci/executor.ts` compile unchanged. There is no off switch that a later caller could misuse.

**A2. Keep `minimalHostEnv?: boolean` with a default of `true`.** `false` would still bring back the full host env. No
production caller needs it, and it is a footgun.

**Recommendation: A1.** It is the same amount of code, it leaves `supervisor.ts` untouched, and the security property
holds for every path. No caller needs the old behaviour, so the PR names none.

For the prepare-worktree trap:

- **P1. Extend `PrepareWorktreeInput.launch` with an `extraEnv` argument and pass it to `checkLaunch({ extraEnv })`.**
  This changes the call at `supervisor.ts:3035`.
- **P2. A helper `withExtraEnv(l, extra)` in `checks/run.ts`.** With `fdArgs` it appends validated `--setenv` pairs to
  the fd-3 block (later pairs win, as the spread wins today). Without `fdArgs` (unsandboxed) it merges into `env` as
  today.

**Recommendation: P2.** It is local to `prepare-worktree.ts` and `checks/run.ts`, keeps `supervisor.ts` out of the
change (vault decision 2026-12-06, ledger 6bd62717), and keeps the unsandboxed path identical.

For the glibc names: one shared definition in `packages/shared`, used by all three places, in two groups (see design §5).

## Design

### 1. Shared helpers for the fd-3 environment (new `apps/runner/src/runs/sandbox-env.ts`)

These are small, dependency-free helpers beside the sandbox launch helper. `runs/sandbox.ts` imports
`adapters/claude-policy.ts` and `toolchain/registry.ts`. If `checks/run.ts` imported `runs/sandbox.ts`, every test that
covers `run.ts` would pull those modules into the `vitest related` selection, which is the GWP-74 timeout concern.
A new module with only `node:` imports avoids that. `manager.ts` and `checks/run.ts` both import it, and it imports
neither, so there is no cycle. Re-exporting from `runs/sandbox.ts` is optional.

```ts
/** `--clearenv` then `--setenv K V` for each variable: what bwrap reads from fd 3 (`--args 3`). Throws on NUL or "=". */
export function sandboxEnvArgs(env: Record<string, string>): string[] {
  return ['--clearenv', ...setenvArgs(env)];
}
export function setenvArgs(env: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    // fd 3 is NUL-separated: a NUL would add bwrap options of its own (fail closed)
    if (k.includes('\0') || k.includes('=') || v.includes('\0'))
      throw new Error(`the environment variable ${JSON.stringify(k.replace(/\0/g, ''))} has a name or value that cannot be passed to the sandbox (NUL byte or "=" in the name)`);
    out.push('--setenv', k, v);
  }
  return out;
}
/** Writes the fd-3 block to a just-spawned bwrap (or systemd-run → env → bwrap). Never throws, never blocks the child. */
export function writeFdArgs(child: { stdio?: ReadonlyArray<unknown> }, fdArgs: readonly string[]): void {
  const fd3 = child.stdio?.[3] as (NodeJS.WritableStream & { resume?: () => void }) | null | undefined;
  if (!fd3) return;
  fd3.on('error', () => {});   // bwrap failed to start or exited early: EPIPE must not crash the runner
  fd3.resume?.();              // never let a writer on the other side block
  fd3.end(Buffer.from(fdArgs.map((a) => `${a}\0`).join(''), 'utf8'));
}
```

Move the existing error text from `checkLaunch` (manager.ts:1379-1383) into `setenvArgs` unchanged, because
`minimal-host-env.test.ts:111` asserts it. `capture()` (checks/run.ts:169-178) calls `writeFdArgs(child, l.fdArgs)`
instead of its inline copy, so there is one implementation. `capture()` must still call `forwards?.close()` when the
builder throws, as `checkLaunch` does today. Keep that try/catch in `checkLaunch`.

### 2. `RunManager` (`apps/runner/src/runs/manager.ts`)

**One host env builder** (it replaces the inline object at manager.ts:1391-1397):

```ts
/** The whole environment of a process that runs bwrap: an allow-list, never a copy of the runner's environment. */
private bwrapHostEnv(tmp: string): Record<string, string> {
  return { PATH: this.baseEnv(true).PATH ?? '', HOME: this.deps.realHome ?? homedir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TMPDIR: tmp };
}
```

**`checkLaunch`.** Change the option to `minimalHostEnv?: true` with the doc "Always on for a sandboxed launch (GWP-107);
accepted for older callers". Change the condition from `kind === 'sandboxed' && o.minimalHostEnv` to
`kind === 'sandboxed'`. Build `fdArgs` with `sandboxEnvArgs(env)` (inside the existing try, so forwards are closed on
throw). `env` becomes `this.bwrapHostEnv(tmp)`. Leave everything else (unsandboxed return, `requireSandbox`,
forwards, network) as it is. Update the doc comment above `checkLaunch` (manager.ts:1272-1281).

**`launch`.** Return `fdArgs?: string[]` as well. In the sandboxed branch:

```ts
const inner = { ...this.baseEnv(true), ...extraEnv };           // exactly what the box saw before
const fdArgs = sandboxEnvArgs(inner);                           // throws before anything is spawned
args = ['--args', '3', ...c.args];                              // fd block first: --clearenv before every --setenv
childEnv = this.bwrapHostEnv(env.runTmp as string);             // runTmp: runner-owned, 0700
```

The unsandboxed and Docker branches keep `childEnv = { ...this.baseEnv(false), ...extraEnv }` unchanged. The scope
block stays as it is: it already adds `SCOPE_ONLY_ENV` to `childEnv` and prefixes `env -u …`. It now wraps
`bwrap --args 3 …`. The bus variables go to systemd-run only, and `env -u` removes them before bwrap starts.

**Spawn sites.** Add a test hook `spawnImpl?: typeof spawn` to `RunManagerDeps` and use `this.deps.spawnImpl ?? spawn`
at the three sites.

- `runStep`: `stdio: l.fdArgs ? ['ignore', fd, fd, 'pipe'] : ['ignore', fd, fd]`, then `if (l.fdArgs) writeFdArgs(child, l.fdArgs)`.
- `spawnService`: same.
- `runStopCmd`: `stdio: l.fdArgs ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore'`, then `writeFdArgs`.

A small private `spawnLaunch(l, opts)` that does both is fine if the builder prefers it. Do not change `detached`,
`unref`, or the process-group logic. bwrap closes fd 3 after reading it, so nothing outlives the parse.

`step` and `serviceEnv` already validate `--env` names with `checkEnv` → `checkEnvVar`, which forbids `=` and NUL in
names. Values from an env file could in theory hold a NUL. `sandboxEnvArgs` then throws, and that throw becomes
`could not start: …` (runStep) or `svc.lastError` (spawnService). It fails closed, as GWP-74 does for CI.

### 3. Worktree preparation (`apps/runner/src/toolchain/prepare-worktree.ts`, `apps/runner/src/checks/run.ts`)

In `checks/run.ts`, next to `CheckLaunch`:

```ts
/** Adds variables to what the launched command sees: inside the sandbox (fd 3) when it has one, else its environment. */
export function withExtraEnv(l: CheckLaunch, extra: Record<string, string>): CheckLaunch {
  return l.fdArgs ? { ...l, fdArgs: [...l.fdArgs, ...setenvArgs(extra)] } : { ...l, env: { ...l.env, ...extra } };
}
```

In `prepareWorktree` (line 224), call `capture(withExtraEnv(l, { ...IN_PROJECT_ENV, ...(i.trustLockfile === false ? {} : TRUST_LOCKFILE_ENV) }), dir, …)`.
Update the doc at line 45 ("the run-step sandbox command line (`RunsManager.checkLaunch`) with a minimal host env;
extra variables go in with `withExtraEnv`"). `supervisor.ts` does not change.

### 4. Regression units

There is no code change: the `checkLaunch` default covers them, and `RegressionUnits` passes `l` to `capture()`
unchanged. Only a test is added.

### 5. One shared glibc list (`packages/shared/src/delivery/ci.ts`, exported through the package index)

```ts
/** glibc variables that change how any process loads or allocates (ld.so, iconv, locales, malloc). MALLOC_* is a prefix. */
export const GLIBC_LOADER_ENV = ['GLIBC_TUNABLES', 'GCONV_PATH', 'LOCPATH'] as const;
export const GLIBC_LOADER_ENV_PREFIXES = ['MALLOC_'] as const;
/** The rest of glibc's UNSECURE_ENVVARS (what ld.so drops for setuid programs): message catalogs, resolver, time zone, getconf. */
export const GLIBC_UNSECURE_ENV = ['NLSPATH', 'HOSTALIASES', 'RES_OPTIONS', 'LOCALDOMAIN', 'TZDIR', 'GETCONF_DIR'] as const;

export function isGlibcLoaderEnv(name: string): boolean {
  return (GLIBC_LOADER_ENV as readonly string[]).includes(name) || GLIBC_LOADER_ENV_PREFIXES.some((p) => name.startsWith(p));
}
/** Every glibc variable a CI job or a toolchain may not set. */
export function isGlibcUnsafeEnv(name: string): boolean {
  return isGlibcLoaderEnv(name) || (GLIBC_UNSECURE_ENV as readonly string[]).includes(name);
}
```

- **CI** (`ci.ts`): remove `GLIBC_TUNABLES|GCONV_PATH|LOCPATH|MALLOC_.*` from `CI_RESERVED_ENV_RE` and make it
  `isCiReservedEnv(name) = CI_RESERVED_ENV_RE.test(name) || isGlibcUnsafeEnv(name)`. The set only grows by the six names;
  no other reserved name changes. `isCiReservedUrlEnv`, `validateCiDefinition`, the GitHub importer and `ciOwnEnv`
  pick it up through `isCiReservedEnv`. Update the doc comment above the regex and the `ciOwnEnv` doc
  (run-jobs.ts:24-27) to name the glibc group by reference ("glibc's loader and UNSECURE_ENVVARS names, see
  `isGlibcUnsafeEnv`").
- **Toolchain** (`toolchain/registry.ts:104`): remove the four glibc names from `RESERVED` and use
  `if (RESERVED.test(key) || isGlibcUnsafeEnv(key)) throw …managed by the runner…`. Import from `@aom/shared` (the runner
  already imports runtime values from it, for example in `ci/run-jobs.ts`).
- **Deploy** (`policy/deploy-pin.ts`): `isStrippedDeployVar` adds `|| isGlibcLoaderEnv(n)`. Only the loader group goes
  here, as the card asks. `STRIPPED_DEPLOY_ENV` keeps its literal names. Add the four names to its doc comment
  ("plus glibc's GLIBC_TUNABLES, GCONV_PATH, LOCPATH and MALLOC_*, see `isGlibcLoaderEnv`"). `stripDeployEnv`,
  `DeployExecutor.scriptEnv` and `prepareRelease` need no change.

The match is case-sensitive, as glibc's is. On win32 `isStrippedDeployVar` already upper-cases the name first.

### Data model / API

There is no wire, DTO or schema change and no Guildwise-Cloud change. The runner gets internal additions:
`launch().fdArgs`, `RunManagerDeps.spawnImpl`, `withExtraEnv`, and `sandboxEnvArgs` / `setenvArgs` / `writeFdArgs` (in `runs/sandbox-env.ts`).
`@aom/shared` gets new exports: `GLIBC_LOADER_ENV`, `GLIBC_LOADER_ENV_PREFIXES`, `GLIBC_UNSECURE_ENV`,
`isGlibcLoaderEnv` and `isGlibcUnsafeEnv`. A stored CI definition or toolchain variable that sets one of the six new
names is now refused (CI) or skipped on registry load (toolchain). This is intended, and the CI message names the
variable.

## Acceptance criteria → design → tests

Shared test fixture: extend `minimal-host-env.test.ts` and reuse its `sandboxed()`, `fakeSpawn()` and `setenvs()`.

Markers, set with `vi.stubEnv`:

- `GWP_FAKE_API_TOKEN=fake-marker` (a fake secret),
- `RUNNER_ONLY=x`,
- `LD_PRELOAD=''` (empty, so real child processes such as `git` are not affected; the check is on the key),
- `GLIBC_TUNABLES=glibc.malloc.check=0`,
- `MALLOC_ARENA_MAX=2`.

For every path, assert all of the following:

- `Object.keys(spawn opts.env).sort()` equals `['HOME','LANG','LC_ALL','PATH','TMPDIR']`, or for a scoped service those
  plus the bus variables present in `process.env`;
- no marker key is in `opts.env`;
- `args` contains `'--args','3'` before the profile, and none of the inner values is in `args`;
- the launch's own variables are in `setenvs(fd3)`.

Never print env values in test output.

| AC | Design | Test |
| --- | --- | --- |
| Host env minimal: worktree preparation | §2 default, §3 | `prepareWorktree({ worktree, launch: (argv, key) => mgr.checkLaunch({ key, worktree, argv, network: 'none' }), stacks: () => [{ id: 'node', steps: [{ name: 'pnpm install', cmd: 'pnpm', args: ['install'] }] }], spawnImpl: fakeSpawn(spawned), platform: 'linux' })` on `sandboxed([bin])`. Use a git-initialised worktree, as in `handoff-checks-offline.test.ts:208`. |
| Box env: worktree preparation | §3 `withExtraEnv` | Same test: fd 3 has `CI=true`, `pnpm_config_trust_lockfile=true` (and none with `trustLockfile: false`), `pnpm_config_offline=true`, `HOME=/tmp/home`, a `PATH` with `bin`, and the cache variables (`npm_config_cache` or whatever `cacheEnv` sets). Also a unit test of `withExtraEnv`: unsandboxed merges into `env`; sandboxed appends to `fdArgs` and leaves `env` alone; a NUL value throws. |
| Host and box env: regression units | §4 | `new RegressionUnits({ suites: [unit suite], worktree, logDir, launch: (argv, k) => mgr.checkLaunch({ key: k, worktree, argv, network: 'host' }), spawnImpl: fakeSpawn(spawned), report })`, then `.start()`. Host env is the five keys; fd 3 has `NO_COLOR`, `pnpm_config_offline`, `HOME=/tmp/home` and `PATH`. |
| Host and box env: run step | §2 `launch`, spawn sites | Sandboxed manager with `noScope: true` and `deps.spawnImpl` = a fake that records `stdio` and fd 3, and emits `exit 0`. Drive `startEnv`, then `rpc(envId, 'run.step', { name: 's', cwd: '.', cmd: ['node','x.js'], env: { MY_VAR: '1' }, wait: true })` (setup as in `runs-p2.test.ts`). `stdio.length === 4`; fd 3 has `MY_VAR=1`, `HOME=/tmp/home`, `TMPDIR=/tmp` and `XDG_CACHE_HOME`; host `TMPDIR` is the env's run tmp dir. |
| Host and box env: service and stop command | §2 | Same setup, `run.service` with `health: { kind: 'none' }`, a port with `envVar: 'PORT'` and an env file holding `SVC_SECRET=fake-marker`. fd 3 has `PORT` and `SVC_SECRET`; neither is in `opts.env` or `args`. Give the fake child a `pid` (for example `process.pid`) so `procStartTime` works, or stub it. If driving the RPC is too heavy for the stop command, test `launch()` directly through a cast for `stopCmd`. |
| Scoped service | §2 scope block | `launch()` through a cast with `ServiceLauncher({ probeBwrap: async () => true, probeScope: async () => true })` and `vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1')`. `cmd === 'systemd-run'`; args hold `env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS bwrap --args 3`; host env is the five keys plus `XDG_RUNTIME_DIR`; `fdArgs[0] === '--clearenv'`. |
| CI step and handoff check still minimal | §2 (unchanged result for flag users) | The existing `minimal-host-env.test.ts:89-275` cases stay green. Invert `:166`: "checkLaunch without the flag is minimal too (default)", with `fdArgs[0] === '--clearenv'`, `l.env` keys exactly five, and `RUNNER_ONLY` absent from `l.env` but present in `setenvs(fdArgs)` (the inner env is unchanged). |
| Real bwrap (skipped in the sandbox) | §1, §2 | Rewrite `check-services.test.ts:406-410` so `go` uses `capture(l, tmp(), 20_000, undefined, spawn)` and reads `c.output` and `c.exitCode`. Replace `one.env.AOM_TEST_RUN_ID` with `setenvs(one.fdArgs!).AOM_TEST_RUN_ID`. The `runs-p2.test.ts:243+` real-bwrap service tests (PORT, `HOME=/tmp/home`, re-adoption) prove the service path end to end on a bwrap host. |
| stripDeployEnv glibc | §5 deploy | `policy-gate.test.ts:394` area: `stripDeployEnv({ GLIBC_TUNABLES, GCONV_PATH, LOCPATH, MALLOC_CHECK_, MALLOC_ARENA_MAX, MALLOC_PERTURB_, APP_NAME, TZDIR }, '/bin')`. All glibc loader names are gone; `APP_NAME` is kept; `TZDIR` is kept (not on the deploy list). Plus `isStrippedDeployVar` true for each name. |
| isCiReservedEnv / validateCiDefinition / ciOwnEnv | §5 CI | `packages/shared/test/ci-definition-env.test.ts:85-100`: add `NLSPATH, HOSTALIASES, RES_OPTIONS, LOCALDOMAIN, TZDIR, GETCONF_DIR` to the job and step lists (messages contain `the variable HOSTALIASES`). Add an `isCiReservedEnv` loop over all ten plus `MALLOC_CHECK_`/`MALLOC_ARENA_MAX`, and a negative check (`MALLOCX`, `TZ` stay allowed). In `ci-run-jobs.test.ts`, the step env with `HOSTALIASES` and `TZDIR` is dropped and logged. |
| checkEnvVar | §5 toolchain | `toolchain-registry.test.ts:367`: add `NLSPATH`, `HOSTALIASES`, `RES_OPTIONS`, `LOCALDOMAIN`, `TZDIR`, `GETCONF_DIR` → `/managed by the runner/`. The existing GLIBC/MALLOC cases stay. |
| Existing suites and tsc | all | minimal-host-env, prepare-worktree, worktree-submodules, handoff-checks-offline, check-launch-require-sandbox, check-services, check-run, ci-run-jobs, ci-executor, ci-secrets, ci-postgres, toolchain-registry, policy-gate, held-groups, runs, runs-p2 and the shared ci-definition*/ci-import-github tests. Then `tsc` for apps/runner, apps/server, apps/web and packages/shared. Run the files one by one: real-bwrap and socket cases skip or fail in the builder sandbox, as on GWP-74. |

## Risks

- **Box env drift.** The inner env must be exactly the old `childEnv` or `env`. `withExtraEnv` exists for the one place
  (prepare-worktree) that changed `env` after `checkLaunch`. A reviewer should grep for `...l.env` and `env: {` after a
  `checkLaunch`/`launch` call. Today there is no other one.
- **systemd-run and fd 3.** I read systemd-run's scope path and saw no fd closing before `execvpe_safe`. A build that did
  close fd 3 would make every scoped service fail with `Can't read --args data`, loudly and never leaking. The manual
  check in the card's test plan (start one service with `AOM_RUN_NO_SCOPE` unset and read
  `/proc/<bwrap pid>/environ`) covers it on the real workstation. If it ever fails there, the fallback is to pass fd 3
  from a 0600 temp file under the runner-owned run tmp dir (opened, passed as `stdio[3]`, then unlinked). It is the
  same `--args 3` mechanism.
- **bwrap ≥ 0.5** (`--clearenv`) is now needed for services and installs as well. CI and pgp-verify already need it.
- **Secrets in argv.** `--setenv` pairs go only over fd 3, never in `args` (world-readable `/proc/<pid>/cmdline`). The
  tests assert that no inner value is in `args`. The run log line (`[aom] starting …: formatCommandLine(argv)`) prints
  the inner argv, not the env, as today.
- **Refusal side effects.** A CI definition, a toolchain or `aom run --env` that sets `TZDIR`, `LOCALDOMAIN`,
  `RES_OPTIONS`, `HOSTALIASES`, `NLSPATH` or `GETCONF_DIR` is now refused. Deploy and release-prepare scripts lose an
  operator-set `MALLOC_ARENA_MAX` or `GLIBC_TUNABLES`. All of this is intended by the card.
- **Group conflicts.** GWP-116/117/118 touch `checks/run.ts` near `capture()` and `runHandoffChecks`. Expect small merge
  conflicts around the fd-3 block in `capture()`.
- **Size.** About 150 lines of product code across `runs/manager.ts`, the new `runs/sandbox-env.ts`, `checks/run.ts`,
  `toolchain/prepare-worktree.ts`, `toolchain/registry.ts`, `policy/deploy-pin.ts` and `packages/shared` `ci.ts`, plus
  roughly 250 lines of tests. It touches the service launch path, so it is recorded as large.

## Out of scope / follow-ups

- `devops/dependency-install.ts` (already an exact env), `toolchain/pgp-verify.ts` (already `--clearenv`) and
  `adapters/harness-session.ts` (agent sandbox): unchanged.
- Unsandboxed and Docker launches: unchanged, as the card requires.
