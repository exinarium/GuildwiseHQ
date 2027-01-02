# GWP-888: two runner and server tests: an old text and a machine-dependent result

Base: `6c5875e91` (development after GWP-887). Tests only; no product file changes.

## Question

1. R1: `apps/runner/test/gemini-adapter.test.ts` fails on `6c5875e91` because it expects the old warning
   text. What is the current text, and does any other runner test still expect wording that GWP-887 replaced?
2. R2: three `setting local permissions` cases in `apps/server/test/installer-release.test.ts` expect
   `--docker-found none` but get `--docker-found own` on some machines (reported as "when DOCKER_HOST is set").
   Where does the machine state get in, and how should the test pin it?

## Findings

### R1: the warning comes from `gemini.ts`, not from `harness-box.ts`

- Failing assertion: `apps/runner/test/gemini-adapter.test.ts:1767`
  `expect(w.warnings.some((m) => /Seatbelt box \(sandbox-exec\)/.test(m))).toBe(true);`
  This failure reproduces in the card sandbox too (`pnpm --dir apps/runner exec vitest run test/gemini-adapter.test.ts`:
  1 failed, 82 passed, 1 skipped). The case injects `platform: 'darwin'` and a fake `macLaunch`, so it runs on Linux.
- The card and the planner say the text comes from `harness-box.ts` (`probeHarnessBox`, "… with an egress proxy").
  **That is wrong for this test.** The test's `world()` injects `sandboxProbe: () => ({ ok: true, reason: 'test' })`
  (`gemini-adapter.test.ts:563` and `:586`), so `probeHarnessBox` never runs. Its reason never reaches `w.warnings`
  either way. The warning is emitted after the macOS launch in
  `apps/runner/src/adapters/gemini.ts:2259-2261`:

  ```ts
  (this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)))(
    "started in the Guildwise app's private space (Seatbelt, sandbox-exec)",
  );
  ```

  The current text has no "egress proxy" and no backticks. A regex that pins "egress proxy" (as the Card Brief
  suggests) would still fail. The test must expect the `gemini.ts` text.
- GWP-887 changed this line in commit `c618692d0`. Before that it read "started in the Seatbelt box (sandbox-exec)".
- `opencode.ts:1118-1120` has the same new text, written to `process.stderr`. No test asserts on it
  (`opencode-adapter.test.ts:1125-1180` checks the launch, not stderr). Nothing to change there.

### R1: no other runner test expects replaced wording

I searched in three ways:

1. A grep of `apps/runner/test` for `Seatbelt box`, `harness box`, `sandbox-exec)` and `Seatbelt (sandbox`. The only
   matches outside test names and comments are:
   - `gemini-adapter.test.ts:1767`: stale (this card).
   - `macos-scoped-profile.test.ts:189` and `:225`: expect `'the Seatbelt box runs on macOS only'` and
     `'Seatbelt box (sandbox-exec) with a write scope'`. Both texts are still in `apps/runner/src/box/macos-launch.ts:312`
     and `:354` (GWP-887 did not change them). Up to date.
   - `path-limited-edit.test.ts:122`: a fake probe *input* (`sbUp`), not an expectation. Up to date.
   - `ceo-read-box-harness.test.ts:78`: `/Codex: the runner's harness box cannot start here \(no bwrap\)/` matches
     `apps/runner/src/adapters/ceo-read-box.ts:44`. Up to date.
2. A mechanical check of every string literal (14 characters or more) that GWP-887 removed from `apps/runner/src`
   (`git diff 6c5875e91^1 6c5875e91 -- apps/runner/src`, 256 fragments that do not appear in any added line) against the
   905 files under `apps/runner/test`. All 50 hits are fragments that still exist in other, unchanged source strings
   (for example " on this workstation", "sealed for another runner key", "is not set up on this workstation"), test
   titles, or test inputs (`run-containers.test.ts:327` passes the text into `finish()`). None of them is a stale
   expectation.
3. The full runner unit suite in the card sandbox (29,902 tests): 501 fail here for sandbox reasons (EPERM on Unix
   sockets, no bubblewrap, no network, no Docker, no codex/gemini binaries, "never written from an agent session").
   Among the failures on text assertions, the only wording failure is `gemini-adapter.test.ts:1767`. Each other
   expected text (for example `tool-pin-lib-runner.test.ts:203` "outside the safety box is active") is still present in
   the source (`runner.ts:4584`). This matches the card's CI report: red on R1 only.

Files searched (for the PR): all of `apps/runner/test/**/*.ts`. The ones checked by hand are `gemini-adapter.test.ts`,
`opencode-adapter.test.ts`, `macos-whole-cli.test.ts`, `macos-scoped-profile.test.ts`, `path-limited-edit.test.ts`,
`ceo-read-box-harness.test.ts`, `ai-connect.test.ts`, `box-config-reset.test.ts`, `claude-unused-tools.test.ts`,
`claude-scoped-box.test.ts` and `codex-adapter.test.ts`. Changed: `gemini-adapter.test.ts` only.

### R2: DOCKER_HOST is not the cause; the runner uid and `/run/user/<uid>/docker.sock` are

- `runSh` (`apps/server/test/helpers/installer-sh.ts:112-124`) gives the script a literal env: `PATH`, `HOME`, `NO_COLOR`,
  `GUILDWISE_YES`, `STUB_LOG`, `STUB_WWW`, `STUB_HOME` and `opts.env`. **DOCKER_HOST from the parent process never
  reaches the script.** None of the three cases passes it in `opts.env`. AC4 already holds today.
- The script never reads `DOCKER_HOST` to detect Docker. It only *sets* it at `common.sh:1717`, for `docker info`
  through `as_root`.
- The only way to get `own` is `detect_docker` (`apps/server/src/installer/templates/common.sh:1709`):

  ```sh
  if [ -n "${RUNNER_UID:-}" ] && [ -S "/run/user/${RUNNER_UID}/docker.sock" ]; then DOCKER_FOUND=own; return 0; fi
  ```

  `set_local_permissions` sets `RUNNER_UID="$(as_runner id -u 2>/dev/null || true)"` (`common.sh:1894`).
  `PERMS` sets `RUNNER_AS=""`, so `as_runner` (`common.sh:642-645`) runs `id -u` as the **user running the tests**.
  On a machine where that user has rootless Docker, `/run/user/<uid>/docker.sock` exists and detection answers `own`.
  Those are exactly the machines where people export `DOCKER_HOST=unix:///run/user/<uid>/docker.sock`. That is why
  the failure looked tied to DOCKER_HOST, but the variable is only a symptom. Clearing it changes nothing.
- `PERMS` already pins the other machine input of `detect_docker` (`DOCKER_SOCKET_PATHS` points under `$HOME/none/`). The
  uid path was missed because it is hard-coded (`/run/user/…`) and cannot be redirected to the temporary HOME.
- The affected assertions: `installer-release.test.ts:450` (first case), `:499` (shared, the `ok` run) and `:540` (no
  flags). `:529` ("stops the dedicated runner service…") also leaks through its own `as_runner() { "$@"; }` extra, but
  asserts nothing about Docker.
- Other files avoid this already by stubbing detection completely (`installer-easy-setup.test.ts:15`,
  `installer-e2e-browser.test.ts:17`, `installer-release.test.ts:880`: `detect_docker() { DOCKER_FOUND=none; … }`).

## Options for R2

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Remove DOCKER_HOST from the child env (the card's proposal) | It is never there; no effect on `own` | Does not fix the bug |
| B. Stub `detect_docker` in `PERMS` (the convention of other files) | Deterministic, but the cases stop exercising real detection ("plus what it detected") | Works, but weakens the test |
| C. In `PERMS`, make the runner's uid lookup answer "no uid" (`as_runner id` fails) | `RUNNER_UID` is empty, so the `own` check is skipped. The rest of `detect_docker` still runs against the pinned `DOCKER_SOCKET_PATHS`. This mirrors a fresh install whose dedicated user has no uid yet | **Recommended** |
| D. Stub `id` as a bash function | Also changes the `id -u` root checks in `as_runner`/`AS_ROOT` | Rejected |
| E. Delete DOCKER_HOST from `process.env` or use `vi.stubEnv` | Global state; also moves the file into the isolated vitest project (`test/file-groups.ts:22` `PATCHES_SHARED_STATE`), and still does not fix `own` | Rejected |

## Design (for the builder)

Test files only: `apps/runner/test/gemini-adapter.test.ts` and `apps/server/test/installer-release.test.ts`. Do not edit
`installer-sh.ts` (it already passes a clean env), any file under `src/`, or `templates/common.sh`.

### R1: `apps/runner/test/gemini-adapter.test.ts:1767`

Expect the exact text that `gemini.ts:2260` emits (copy it from the source when you edit):

```ts
expect(w.warnings).toContain("started in the Guildwise app's private space (Seatbelt, sandbox-exec)");
```

An exact `toContain` on the array is stricter than the old regex and still pins "Seatbelt" and "sandbox-exec". Do not
add "egress proxy": that text belongs to `probeHarnessBox`, which this test replaces with a fake probe.

### R2: `apps/server/test/installer-release.test.ts`, `describe('setting local permissions')`

1. In the `PERMS` template, next to the `DOCKER_SOCKET_PATHS=…` line and before `${extra}`, add an `as_runner` that
   fails for `id` and runs everything else, with a comment saying why:

   ```sh
   # the runner user's uid: none, so a rootless Docker of whoever runs the tests (/run/user/<uid>/docker.sock) is not "own"
   as_runner() { if [ "$1" = id ]; then return 1; fi; "$@"; }
   ```

   With `RUNNER_AS=""` the real `as_runner` would just run `"$@"`, so nothing else changes. `RUNNER_CA` is unset in these
   cases. `setup_runner_docker` (the other `as_runner id -u` caller, `common.sh:1769`) is already stubbed in `PERMS`.
   Inside the TS template literal, keep the shell `$` as written (only `${policy}` and `${extra}` are interpolated).
2. In the "stops the dedicated runner service before setup writes policy.json" case (`:529`), give its extra `as_runner`
   the same `id` answer, so that case is machine-independent too:
   `as_runner() { if [ "$1" = id ]; then return 1; fi; "$@"; }`.
3. Add one regression case in the same describe. It runs `PERMS('{"docker":"none"}')` with
   `env: { DOCKER_HOST: 'unix:///run/user/1000/docker.sock' }` (passed through `opts.env`, never `process.env`) and expects
   `'runner setup --runner-user dedicated --yes --docker-found none stdin='`. This shows that a DOCKER_HOST in the script's
   own env does not steer detection (AC3, inside the suite).
4. Optional, cheap guard for AC4: `runSh(setup, 'echo "DH=[${DOCKER_HOST-unset}]"')` expects `stdout` to contain
   `DH=[unset]`. In TS, write `\${DOCKER_HOST-unset}` in a template literal, or use a plain string. With `DOCKER_HOST`
   exported in the shell that runs vitest, this proves that the parent value does not reach the script.

### Risks

- Low. The change only affects the three or four `PERMS` cases. `detect_docker`'s own test (`:509`) does not use
  `PERMS` and keeps its `as_root`/`AUTHORIZED` stubs.
- The server suite needs PostgreSQL on 127.0.0.1:5433 (`apps/server/vitest.config.ts:21`, `test/global-setup.ts`).
  In the card sandbox the run stops at `ECONNREFUSED 127.0.0.1:5433`. To run it locally, ask DevOps for the test
  database (`aom devops`); otherwise rely on CI and name the suite in the handoff for the tester.
- A machine that shows the original `own` failure needs rootless Docker for the test user (`/run/user/<uid>/docker.sock`).
  Exporting DOCKER_HOST alone does **not** reproduce it. The tester can confirm on such a machine, or by checking that
  `RUNNER_UID` is empty in the cases (for example `echo "uid=[$RUNNER_UID]"` in a throw-away run).

## Acceptance criteria → design

| AC | How it is met |
| --- | --- |
| gemini-adapter case expects the current text, not `Seatbelt box (sandbox-exec)` | R1: exact `toContain` of the `gemini.ts:2260` text. The card's assumption about the source (`harness-box.ts`) is corrected above |
| No runner test expects replaced GWP-887 wording; PR lists files searched/changed | Findings R1 (grep, the mechanical diff check, the full-suite failure review). Only `gemini-adapter.test.ts` changes. Copy the "Files searched" paragraph into the PR |
| The three cases pass with and without DOCKER_HOST and expect `--docker-found none` | R2 step 1 makes the result independent of the test user's Docker. DOCKER_HOST never reached the script. Step 3 covers DOCKER_HOST in the script env |
| The script env has no DOCKER_HOST even if the parent has it | Already true: `runSh` builds a literal env (`installer-sh.ts:112-124`). Step 4 asserts it |
| No product file changes | Only `apps/runner/test/gemini-adapter.test.ts` and `apps/server/test/installer-release.test.ts` |
| Core CI green for runner and server suites | R1 is the only CI failure. R2 removes the machine dependency. Confirm on CI after the merge |

## Recommendation

Fix R1 with the `gemini.ts` text, not the `harness-box.ts` text. Fix R2 by pinning the runner uid lookup in `PERMS`
(option C) instead of clearing DOCKER_HOST, which never reaches the script. Two test files change; nothing else.
