# N1. Start CI and check sandboxes with a minimal host environment

## Question

CI job and step variables, granted secrets and the runner's own environment reach the environment of the host
process that runs `bwrap`. The refusal list blocks the loader variables (`LD_*`, `BASH_ENV`, `GIT_*`, …), but glibc
variables outside it (`GLIBC_TUNABLES`, `GCONV_PATH`, `LOCPATH`, `MALLOC_*`) still reach that process.
`GLIBC_TUNABLES` and `GCONV_PATH` have a history of privilege escalation bugs in `ld.so` and `iconv`.

How do we start `bwrap` for CI jobs and handoff checks with a minimal, explicit host environment, and pass the
job's variables only inside the sandbox, without breaking anything jobs and checks get today?

## Findings

### Where the bwrap command and its environment are built

Both paths use `RunManager.checkLaunch` (`apps/runner/src/runs/manager.ts:1282`). It returns `{ cmd, args, env }`, and
`capture()` (`apps/runner/src/checks/run.ts:128`) spawns it with `env: l.env`.

| Caller | File | Path |
| --- | --- | --- |
| CI step | `ci/executor.ts:229` → `runCiJobs` → `capture` | **in scope** |
| Handoff checks and unit runs | `shifts/supervisor.ts:4717` → `runHandoffChecks` → `capture` | **in scope** |
| Conflict-resolution checks | `shifts/supervisor.ts:5008` → `runHandoffChecks` → `capture` | **in scope** (same function: handoff checks) |
| Worktree preparation installs | `shifts/supervisor.ts:2977` → `prepareWorktree` → `capture` | out of scope, unchanged |
| Suite card regression units | `shifts/supervisor.ts:4828` → `RegressionUnits` → `capture` | out of scope, unchanged |

Agent runs and services (`RunManager.launch`, line 1385), docs prep, installs and chat use other code paths. They are
not touched.

What a sandboxed `checkLaunch` puts in `env` today (manager.ts:1362-1366):

1. `baseEnv(true)`: `scrubEnv(process.env)` (the runner's whole environment minus `AOM_*`, `CLAUDE*`, `ANTHROPIC*`,
   secret-like names and buses), then the toolchain `PATH`, `PLAYWRIGHT_BROWSERS_PATH`, `HOME=/tmp/home`,
   `TMPDIR=/tmp`, the XDG and .NET variables and `cacheEnv(...)`.
2. `offlineEnv(realHome)`.
3. `o.extraEnv`: for CI this is `{ ...i.env(job), ...ciOwnEnv(job.env), ...ciOwnEnv(step.env), ...services.env, ...secrets.env }`
   (run-jobs.ts:233-270). Handoff checks pass no `extraEnv`.
4. `NO_COLOR`, `FORCE_COLOR`, and `AOM_TEST_RUN_ID` for unit runs.

This whole object is the environment of the `bwrap` process, and `bwrap` passes it on into the sandbox. So job
variables, secrets and the runner's own variables are all in the host process's environment.

### Refusal lists today

- `packages/shared/src/delivery/ci.ts:37` `CI_RESERVED_ENV_RE` / `isCiReservedEnv`. It is used by
  `validateCiDefinition` (job and step env, secret names, and, through `isCiReservedUrlEnv`, the Postgres URL
  variable), by `ciOwnEnv` in the runner (which drops a name and logs `left out: X (managed by the runner)`), and by the
  GitHub importer (`ci-import-github.ts:371`).
- `apps/runner/src/toolchain/registry.ts:104` `RESERVED`. It is the same regex minus `PWD`, and is used by
  `checkEnvVar`: registering a toolchain, loading the registry (a bad variable is skipped silently, line 577) and
  `RunManager.checkEnv` for `aom run --env`.
- `apps/runner/src/policy/deploy-pin.ts:61` `STRIPPED_DEPLOY_ENV`. This is a different list with different meaning: it
  strips the deploy and release-prepare environment on the host. It already differs from the other two (it has
  `PERL5OPT`, `JAVA_TOOL_OPTIONS`, `PROMPT_COMMAND`; it does not have `HOME`, `AOM_*`, `GIT_*` in general). The deploy
  path is outside this card's scope (see the recommendation).

### bwrap facts that matter

- `--setenv VAR VALUE` and `--unsetenv VAR` change the environment bwrap passes to the sandboxed command. `--clearenv`
  (bwrap ≥ 0.5) empties it first. bwrap applies them while it parses its arguments, after its own `ld.so` has already
  run, so a value set this way never affects the loading of `bwrap` itself. That is the point of this card. The runner
  already relies on `--clearenv` in `toolchain/pgp-verify.ts:92`, so the minimum bwrap version does not change.
- **Trap: arguments are world-readable.** `/proc/<pid>/cmdline` of the outer `bwrap` process can be read by every
  local user for the whole run (`ps aux`). `/proc/<pid>/environ` can only be read by the same uid. If we move granted CI
  secrets from the environment into plain `--setenv` arguments, they leak to other OS users. That is a regression.
- `--args FD` makes bwrap read NUL-separated arguments from a file descriptor and parse them in place (it has existed
  since early 0.x and is in every supported distro). Sending the `--clearenv` / `--setenv` block over fd 3 keeps the
  values out of the command line, so they are as private as they are today.
- `bwrap` runs the inner command with `execvp` after the environment is set, so the inner `PATH` (the toolchain
  `PATH`, set with `--setenv`) resolves `bash`. Node resolves `bwrap` itself with the `PATH` of the host environment we
  pass.

## Options

**A. Filter `process.env` / `extraEnv` harder and keep spawning with the combined env.** Add the glibc names to the
refusal list only. This is a deny-list, so the next dangerous variable gets through again. It fails the card's
constraint ("the host env is an allow-list, not a filtered copy of process.env"). Rejected.

**B. Minimal host env plus `--clearenv`/`--setenv` as plain arguments.** Simple, but it puts CI secrets and
`DATABASE_URL`-style values in the world-readable command line. Rejected for the secrets reason above.

**C. Minimal host env plus the `--clearenv`/`--setenv` block on fd 3 (`--args 3`). Recommended.** The host env is a
fixed allow-list of five variables. The sandbox gets exactly the environment it gets today. Values stay out of `ps`.
The cost is a small change in `capture()`: an extra pipe on fd 3, written once.

How to switch it on: **D1. Make it the default for every sandboxed `checkLaunch`**, or **D2. use an opt-in flag that
the in-scope callers set.** D1 would change prepare-worktree and regression units too, and it would break the real-bwrap
test in `check-services.test.ts:373`, which spawns `l.cmd/l.args/l.env` itself with `spawnSync` (it has no fd 3 and
reads `l.env.AOM_TEST_RUN_ID`). **Choose D2**, as the planner suggested. A follow-up can make it the default.

## Recommendation and design

### 1. `RunManager.checkLaunch`: opt-in `minimalHostEnv` (manager.ts)

Add an option `minimalHostEnv?: boolean` (doc: "CI steps and handoff checks: bwrap starts with only PATH, HOME,
LANG, LC_ALL and TMPDIR; the sandbox environment goes in over fd 3"). It only applies when `kind === 'sandboxed'`. The
unsandboxed fallback of handoff checks starts no `bwrap` and stays as it is.

Compute `env` exactly as today, and call it `inner`. Then:

```ts
// after env (inner) is complete: offlineEnv, extraEnv, NO_COLOR, FORCE_COLOR, AOM_TEST_RUN_ID
if (kind === 'sandboxed' && o.minimalHostEnv) {
  const fdArgs = ['--clearenv'];
  for (const [k, v] of Object.entries(env)) fdArgs.push('--setenv', k, v);
  return {
    cmd,                                   // 'bwrap'
    args: ['--args', '3', ...args],        // the fd block is parsed first, then the profile, then -- argv
    env: this.minimalHostEnv(tmp),
    fdArgs,
    sandbox: 'sandboxed', tmp, network, ...(forwards ? { forwards } : {}),
  };
}
```

```ts
/** The whole environment of the process that runs bwrap for a CI step or a handoff check: an allow-list, never a copy. */
private minimalHostEnv(tmp: string): Record<string, string> {
  return {
    PATH: this.runnerPath(),               // toolchain dirs + the runner's PATH, deduplicated (same as baseEnv)
    HOME: this.deps.realHome ?? homedir(),
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TMPDIR: tmp,                           // the launch's private dir (0700); inside, TMPDIR stays /tmp
  };
}
```

- Move the PATH merge in `baseEnv`/`scrubbedEnv` into a `private runnerPath(): string` so the three agree (they produce
  the same value).
- `--args 3` must come before the profile arguments: `--clearenv` must run before any `--setenv`, and all of them
  belong to bwrap's own option list (before `--`).
- Every `--setenv` name comes either from a validated CI name (`CI_ENV_NAME`), from runner-made names, or from
  `process.env` names (these never contain `=` or NUL). An exported bash function such as `BASH_FUNC_x%%` passes through
  as it does today. Values cannot contain NUL, so NUL as the separator is safe.
- The inner environment does not change, including whatever the runner's own environment holds today (even an
  operator-set `MALLOC_ARENA_MAX`). Inside the sandbox it only affects the job's own processes (`no_new_privs`,
  `--cap-drop ALL`). The card's concern is the host process, and the constraint is that nothing inside goes missing.
- Extend the return type with `fdArgs?: string[]`.

### 2. `CheckLaunch` and `capture()` (checks/run.ts)

- `CheckLaunch` gets `fdArgs?: readonly string[]`, documented as "arguments bwrap reads from fd 3 (`--args 3`): the
  sandbox environment, kept out of the world-readable command line".
- In `capture()`, when `l.fdArgs` is set: `stdio: ['ignore', 'pipe', 'pipe', 'pipe']`, then right after the spawn:

```ts
const fd3 = l.fdArgs ? (child.stdio[3] as NodeJS.WritableStream & NodeJS.ReadableStream | null) : null;
if (fd3) {
  fd3.on('error', () => {});               // bwrap failed to start / exited early: EPIPE must not crash the runner
  (fd3 as any).resume?.();                 // the job may write to an inherited fd 3: discard, never block it
  fd3.end(Buffer.from(l.fdArgs!.map((a) => `${a}\0`).join(''), 'utf8'));
}
```

  Traps: the `'error'` listener is mandatory (an unhandled `EPIPE` on a socket kills the process). `resume()` stops a
  child that writes to fd 3 from filling the socket buffer and hanging until the timeout. Without `fdArgs`, nothing in
  `capture()` changes (prepare-worktree and regression units keep the three-element stdio).

### 3. Callers set the flag

- `ci/executor.ts:229`: add `minimalHostEnv: true` to the `checkLaunch` call, and add the field to `CiExecutorDeps.checkLaunch`'s
  option type (executor.ts:40). `runner.ts:4248` passes the object through unchanged.
- `shifts/supervisor.ts:4717` (handoff checks and unit runs) and `:5008` (conflict-resolution checks): add
  `minimalHostEnv: true`.
- `supervisor.ts:2977` and `:4828` stay as they are.

### 4. Refusal list (second line of defence)

Add `GLIBC_TUNABLES|GCONV_PATH|LOCPATH|MALLOC_.*` to both regexes and remove nothing:

- `packages/shared/src/delivery/ci.ts:37` `CI_RESERVED_ENV_RE`. This automatically covers job and step env, secret
  names, the Postgres `urlEnv` (`isCiReservedUrlEnv`), `ciOwnEnv` in the runner (dropped with the existing
  `left out: … (managed by the runner)` line), and the GitHub importer.
- `apps/runner/src/toolchain/registry.ts:104` `RESERVED`, so the toolchain registry agrees.

Rewrite the stale comments. The `CI_RESERVED_ENV_RE` doc and `ciOwnEnv` doc (run-jobs.ts:24-28) say "CI variables
reach the environment of the process that starts the sandbox". After this change, change that to: "CI variables reach
only the sandbox (bwrap `--setenv` over fd 3); this list is a second line of defence, and also refuses the glibc
variables that change how a process loads (GLIBC_TUNABLES, GCONV_PATH, LOCPATH, MALLOC_*)".

`deploy-pin.ts` `STRIPPED_DEPLOY_ENV`: **leave it unchanged in this card.** It strips the deploy and release-prepare
environment on the host (`delivery/exec.ts`, `signing/release-prepare.ts`). Adding `MALLOC_*` there would change what
deploys see when the operator sets `MALLOC_ARENA_MAX` for the runner. It is a different list (it is not in agreement
with the CI list today), and the card's constraint keeps this change to the CI and check spawns. A backlog suggestion
covers it (see below).

### Data model / API

No change to the CI definition format, the shared DTOs or Guildwise-Cloud. Additions: `CheckLaunch.fdArgs` (optional)
and the `checkLaunch({ minimalHostEnv })` option, both runner-internal.

## Acceptance criteria → design → tests

| AC | Design | Test (builder) |
| --- | --- | --- |
| 1. Job sets `GLIBC_TUNABLES`, `GCONV_PATH`, `LOCPATH`, `MALLOC_ARENA_MAX`: not in the bwrap env, not in `--setenv` | §4 drops them in `ciOwnEnv`; §1 host env is the allow-list | `ci-run-jobs.test.ts`: `runCiJobs` with `launch` = a real `RunManager.checkLaunch({ …, extraEnv: o.extraEnv, services: o.services, requireSandbox: true, minimalHostEnv: true })`. Make it sandboxed without bwrap: `ServiceLauncher({ platform: 'linux', probeBwrap: async () => true, probeNetns: async () => true })`, `sandboxMode: () => ({ mode: 'required', allowUnsandboxed: false })`, `realHome: '/nonexistent-home'` (fixture as in `check-services.test.ts:375`). Use a `spawnImpl` fake that records `(cmd, args, opts)` and returns an EventEmitter child with `stdout`/`stderr` `PassThrough`, `stdio[3]` a `PassThrough` that collects the written bytes, and `close` with 0. Parse fd 3 on `\0` and assert no `--setenv` pair has those names, and none of them is a key of `opts.env`. Remove those names from `process.env` for this test (save and restore), so the runner's own environment cannot add them. The log has `left out: GLIBC_TUNABLES, …`. |
| 2. `FOO=bar` (job) and a step variable passed with `--setenv`, not in the host env | §1 | Same test: the fd-3 block contains `--setenv FOO bar` and `--setenv STEP_VAR s`, `opts.env` has neither, `args` starts with `--args 3`, and neither `FOO` nor `bar` is in `args`. Add a granted secret (`secretsFor` returning `{ env: { API_TOKEN: 'sek' } }`): it is in the fd-3 block and not in `args` or `opts.env`. |
| 3. Host env is exactly `PATH, HOME, LANG, LC_ALL, TMPDIR` with `C.UTF-8`, even with `GLIBC_TUNABLES` / `RUNNER_ONLY` in the runner env | §1 `minimalHostEnv` | `vi.stubEnv('GLIBC_TUNABLES', 'glibc.malloc.check=3')`, `vi.stubEnv('RUNNER_ONLY', 'x')`. Assert `Object.keys(opts.env).sort()` equals `['HOME','LANG','LC_ALL','PATH','TMPDIR']`, `LANG`/`LC_ALL` equal `C.UTF-8`, and `PATH` contains the `pathDirs` dir. Also a direct `checkLaunch` unit test (in `check-launch-require-sandbox.test.ts`): with `minimalHostEnv`, the env keys are exactly the five and `fdArgs[0] === '--clearenv'`. Without the flag, the env is still the full scrubbed env and `fdArgs` is undefined (other callers unchanged). |
| 4. Same for a handoff check | §1, §3 | `handoff-checks-offline.test.ts`: `runHandoffChecks` with one check suite, `launch: (argv, key, o) => mgr.checkLaunch({ key, worktree: wt, argv, network: 'none', minimalHostEnv: true })` on the sandboxed manager and the same `spawnImpl` fake. The host env keys are exactly the five, and fd 3 carries `NO_COLOR`, `pnpm_config_offline`, `HOME=/tmp/home`. Also one `{ unit: true }` run with `runId` to show `AOM_TEST_RUN_ID` moves into fd 3. |
| 5. A definition with a glibc variable is treated like `LD_PRELOAD` | §4 | `packages/shared/test/ci-definition-env.test.ts:75`: add `GLIBC_TUNABLES`, `GCONV_PATH`, `LOCPATH`, `MALLOC_ARENA_MAX`, `MALLOC_CHECK_`, `MALLOC_PERTURB_` to the list (job and step messages). Add one secret-name case (`secrets: ['GLIBC_TUNABLES']`). `toolchain-registry.test.ts:367`: `add({ GLIBC_TUNABLES: … })` and `MALLOC_ARENA_MAX` throw `/managed by the runner/`. `ci-run-jobs.test.ts:182`: add `MALLOC_ARENA_MAX` to the step env and expect it dropped. |
| 6. Existing tests pass | D2 keeps other callers; `capture()` changes only with `fdArgs` | Run `apps/runner` (ci-run-jobs, ci-executor, ci-secrets, ci-postgres, handoff-checks-offline, check-launch-require-sandbox, check-services, prepare-worktree, check-run, handoff-checks, toolchain-registry) and `packages/shared` (ci-definition-env, ci-import-github). Add a real-bwrap case (`it.skipIf(!bwrapOk)`, beside `check-services.test.ts:373`) that runs `capture()` on a `minimalHostEnv` launch of `sh -c 'echo $FOO; env | grep -c GLIBC_TUNABLES'`. It prints `bar` and `0`, which shows the fd-3 path works on a real bwrap. It is skipped in the sandbox; the tester or UAT covers it. |

`ci-executor.test.ts:37` mocks `checkLaunch`. Assert there that the executor passes `minimalHostEnv: true`.

## Risks

- **Secrets in argv.** This is the reason for fd 3. A review must check that nothing puts the inner environment back
  into `args` (for example a debug log of the bwrap command).
- **fd 3 lifecycle.** The missing `'error'` handler (crash on EPIPE) and the missing `resume()` (a job writing to fd 3
  hangs) are the two traps in `capture()`.
- **bwrap versions.** `--clearenv` needs ≥ 0.5, which is already needed by pgp-verify. `--args` is older. Hosts that pass
  `sandboxAvailable()` but have bwrap < 0.5 would fail CI steps with "Unknown option --clearenv". UAT on the real
  workstation covers this (test plan step 3).
- **Refusal list side effects.** `aom run --env MALLOC_ARENA_MAX=2` (`RunManager.checkEnv`) and a toolchain variable with
  a glibc name are now refused, and such a toolchain variable is skipped on registry load. A stored CI definition with
  such a variable now fails validation when it is read again. None exists in the project vault today.
- **Locale.** `LANG`/`LC_ALL=C.UTF-8` apply only to `bwrap` itself. `--clearenv` makes sure they do not leak inside, where
  the runner's own `LANG` (if any) still applies as today.

## Follow-ups (backlog suggestions, not this card)

- Make `minimalHostEnv` the default for every sandboxed `checkLaunch` (prepare-worktree installs, regression units) and
  for `RunManager.launch` services.
- Decide whether `STRIPPED_DEPLOY_ENV` should also strip `GLIBC_TUNABLES`, `GCONV_PATH`, `LOCPATH` and `MALLOC_*` for
  deploys and release prepare, and whether to add the rest of glibc's `UNSECURE_ENVVARS` (`NLSPATH`, `HOSTALIASES`,
  `RES_OPTIONS`, `LOCALDOMAIN`, `TZDIR`, `GETCONF_DIR`) to the CI list.
