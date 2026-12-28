# GWP-823: the E2E mock runner gets a tool folder of its own

## Question

In a tester shift, `e2e/tests/budgets.spec.ts:180` and `e2e/tests/schedules.spec.ts:267` fail every time, and
`e2e/tests/mobile.spec.ts:85` fails when it runs after many other specs. The Desk shows two blocking "Waiting on Budget
Box" items: "the Guildwise tool folder changed outside Guildwise's own installs: the helpers stopped using it" and
"finish the first-time questions on this computer". Questions:

1. Does the mock runner started by the E2E harness read the computer's shared tool folder (`toolchainsRoot()`)?
2. How do we give each E2E mock runner its own folder without changing real runners?
3. Why does SCH-2 stay queued after the move to finalize (and mobile after many specs)?

## Findings

### 1. Yes: the mock runner reads the shared host tool folder (evidence)

- `apps/runner/src/toolchain/user-install.ts:43-48`:
  `accountHome = () => userInfo().homedir` (the passwd home, never `$HOME`) and
  `toolchainsRoot(home = accountHome()) = <home>/.local/share/guildwise/toolchains`. There is **no environment variable
  or option** that moves it. `AOM_RUNNER_HOME`, `AOM_RUNNER_POLICY_DIR` and `AOM_AGENT_TMP_ROOT`, which the harness sets,
  do not touch it.
- `RunnerOptions.toolchainsRoot` exists (`apps/runner/src/runner.ts:641`), but only unit tests set it. `host.ts:207`
  (the real start path) never passes it, so the runner falls back to `toolchainsRoot()` (runner.ts:1342, 1500, 3315,
  3328, 3340 and about 15 more). About 20 other callers read `toolchainsRoot()` directly: the agent adapters, `doctor/probes.ts`,
  `policy/cli.ts:959/1039/1040` (`toolchain trust` / `toolchain approve`), `toolchain/stacks.ts`, `ensure.ts`,
  `playwright.ts`, `browser/status.ts` and `devops/rights.ts`.
- `e2e/support/runner.ts` `runnerEnv()` (lines 29-45) is the single env builder for every runner process and CLI call
  the harness spawns (pair, start, approve, deny, grant ...). It has no tool-folder entry.

So in a tester shift the mock runner, running as the runner account, guards
`/home/<runner account>/.local/share/guildwise/toolchains`. That is the real tool folder of the computer (Node,
SDKs, browsers ...). Its pin record, however, comes from the mock runner's **own, empty** policy folder
(`<home>-policy`, `AOM_RUNNER_POLICY_DIR`). `TreePins.status` (`box/tool-box.ts`, ~line 400) returns `unpinned` for a
non-empty folder with no record. `Runner.noteTreeStatus` (runner.ts:3339) then raises the `toolchain.trust` step
"the Guildwise tool folder changed outside Guildwise's own installs: the helpers stopped using it".
On CI, and on a developer machine without Guildwise installed, that folder does not exist, so the state is `absent` and
no step is raised. That explains why only tester shifts fail.

Two side effects in a tester shift, also gone with the fix:
- Every mock runner start hashes the computer's whole real tool folder (several GB). This includes the first check that
  sessions wait for, up to 60 s (`FIRST_TOOL_CHECK_LIMIT_MS`), and the 60 s recheck of open trust steps
  (runner.ts:2688). Many mock runners alive after many specs means a lot of IO.
- While the trust step is open, the runner drops the guarded toolchains from new sessions (`toolsOffNote`).

### 2. Why "finish the first-time questions" shows up only together with the trust step

- `runner.ts:1997-2004`: on every `welcome`, a non-office runner whose policy has `setupDone !== true` raises the local
  step `setup`. E2E runners never have `setupDone` unless a spec calls `ownerSetupBeforeStart` (budgets does not). In
  an agent session the harness refuses to write the owner's policy anyway (`assertOwnerTerminal`), so this step is
  raised on CI as well.
- The server turns local steps into Desk notices in `syncLocalStepNotices` (`apps/server/src/commands/workstation-notices.ts:360`),
  one per organization the workstation serves (`agentOrgs` / `workstation_org_serving`). `reconcile` (line 102) loops
  over `n.orgIds`. At `welcome` a freshly paired Budget Box has no agents and serves no org yet, so **no Desk item is
  created**. The step only becomes a visible item when the runner sends `approvals.held` again later, after the agents
  exist. That later report is exactly what the new tool-folder trust step triggers (it re-sends the full step list).
- Result: on CI there is no trust step, so the setup notice stays invisible. In a tester shift the trust step re-sends
  the list, so **both** items appear. Both are `workstation_local_step`, a decision subkind (`desk-attention.ts`), so
  they are "Waiting on you". They sort above the "BUD is paused" notice, which is For your information.

Once the trust step is gone, the setup notice goes back to its CI behaviour. A setup notice that appears only when some
other step changes later is a small product inconsistency of its own. It is outside this card; I put it on the backlog
as a suggestion, without changing it here (making it appear always would put it on every E2E Desk).

### 3. budgets.spec.ts:180: depends on Desk order

The Desk is master-detail (`apps/web/src/pages/Desk.tsx:243-256`). Without a target in the URL the **first** item is
open, and only the open item renders `<article data-testid="desk-item-<id>">`. List rows are
`data-testid="desk-card-<id>"`. The spec's locator `[data-testid^="desk-item-"]` filtered by 'BUD is paused' therefore
finds the buttons only when the paused notice happens to be the first item. Any Waiting-on-you item breaks it. After
the isolation fix it passes again, but it still depends on sort order, so the requirement asks for it to open the item
explicitly (E2E spec change for the tester, see below).

### 4. SCH-2 / mobile stays queued: probably the same cause, not proven statically

What the code shows:
- The finalize stage is queued until the dispatcher starts the BA's finalize shift on the home workstation. After that
  the server enqueues `finalize.execute` (`apps/server/src/commands/finalize.ts:291`). `finalize.execute` on the runner
  (runner.ts:7312) uses git only, no tool-folder dependency. The dispatcher does **not** read local steps; it only
  reads `shifts.local_hold_at` for DevOps shifts (`runner-gateway/local-holds.ts`).
- So the trust step does not block finalize directly. The likely chain in a tester shift: every mock runner spends up
  to 60 s on its first check of the real tool folder, sessions wait for it, and IO piles up across the many runners
  still alive after many specs (mobile only fails "after many specs"). The Scheduler Box is then busy or slow, and the
  finalize shift is not claimed within the spec's 120 s wait.
- A second candidate inside schedules.spec itself: the cron test (line 219) moves the **server clock** by about one
  hour and creates a card ("Sweep the backlog") that starts work in project SCH before the schedule is paused. That card
  takes the runner's slots, so the event-trigger test's card may wait behind it. This is state that leaks between tests
  in the same spec, not a product defect, but it only shows when the runner is slow (the tester-shift case above).

I could not run the E2E suite in design (no tester sandbox). The builder must therefore confirm the cause after
the isolation fix, with the decision rule in "Design, step 4". If SCH-2 and mobile pass twice alone and after the full
suite, the cause is the shared tool folder: record that on the card. If not, the builder follows the diagnostics there
and fixes the product where the defect is, with a unit test that fails first.

## Options

| Option | What | Verdict |
|---|---|---|
| A. Opt-in env read inside `toolchainsRoot()`, honoured only for a mock runner (`AOM_RUNNER_MOCK=1`) | One place, so every one of the ~38 callers (adapters, policy CLI, doctor, stacks ...) agrees on the folder; the CLI calls the harness makes (`toolchain trust`) use it too. Real runners never set `AOM_RUNNER_MOCK`. | **Recommended** |
| B. Pass `RunnerOptions.toolchainsRoot` from `host.ts` | Covers only the paths in runner.ts that use `opts.toolchainsRoot ??`; the adapters, the policy CLI, doctor and stacks still read the shared folder, so the runner and its CLI would disagree about which folder is guarded. | Rejected |
| C. Pin the real host folder for the mock runner at start (seed its pin record) | Still hashes gigabytes per runner, couples tests to the tester's computer, and writes trust for a folder the test did not create. | Rejected |
| D. Switch the trust check off in mock mode | Weakens the check; forbidden by the card's constraints. | Rejected |

There is a precedent for option A: `runnerCli()` (`policy/local-command.ts:81`) already honours `AOM_MOCK_RUNNER_USER`
only when `AOM_RUNNER_MOCK === '1'`.

## Design

### 1. Runner: `apps/runner/src/toolchain/user-install.ts`

```ts
/** E2E only: a mock runner's own tool folder (an absolute path). A real runner never reads it. */
export const TOOLCHAINS_ROOT_ENV = 'AOM_RUNNER_TOOLCHAINS_ROOT';

/** The mock runner's own tool folder from the env, or null (real runners, a relative or empty value). */
export function mockToolchainsRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[TOOLCHAINS_ROOT_ENV];
  return env.AOM_RUNNER_MOCK === '1' && v && isAbsolute(v) ? resolve(v) : null;
}

/** `<home>/.local/share/guildwise/toolchains`: the only place stack tools are installed. */
export function toolchainsRoot(home?: string): string {
  if (home === undefined) {
    const own = mockToolchainsRoot();
    if (own) return own;
  }
  return join(home ?? accountHome(), ...TOOLCHAINS_REL);
}
```

- Keep the exact default: without the override, `toolchainsRoot()` is `join(accountHome(), ...TOOLCHAINS_REL)` as
  today. A call with an explicit `home` (`checkAccount`, line 254; line 464) **ignores** the override, so the installer's
  account checks keep their meaning.
- `stageDir(root)` follows automatically (`<root>.stage`, beside the per-run folder).
- Do not change any caller. `guardRoots(homedir(), tc)` still adds the user's own bin pins (legacy). The mock runner's
  pin record is empty, so `noteChangedBin` raises nothing (it needs a pinned bin).
- Do not create the folder. An absent folder is `absent` in `TreePins.status`, so no trust step is raised and the first
  check finishes at once. That is how a fresh install starts (`toolchainsRoot` is created on the first install).

### 2. E2E harness: `e2e/support/runner.ts`

- Add, beside `runnerPolicyDir`:
  `export const runnerToolchainsDir = (home: string = paths.runnerData): string => `${home}-toolchains`;`
  This is per runner and per run: `home` is under `E2E_DIR` (`/tmp/aom-e2e-<RUN_ID>` or `AOM_E2E_DIR`), which the next
  run deletes, the same lifecycle as `<home>-policy`.
- In `runnerEnv()` set `AOM_RUNNER_TOOLCHAINS_ROOT: runnerToolchainsDir(home)` **after** `...process.env` and before
  `...extra` (the caller's own value never applies; a spec may still override it in `extra`). Every spawn in the file
  (pair, start, approve, deny, grant, CLI calls) already goes through `runnerEnv`, so the runner and its CLI agree.
- Export `runnerEnv` (or a small `runnerEnvFor(home)`) so the unit test can assert on it without starting a runner.
- `e2e/global-setup.ts` and `e2e/guide-global-setup.ts` start runners through `pairRunner`/`startRunner`, so nothing to
  change there; check it by grepping for `spawn(`/`execFileSync('node'` with `paths.runnerBin` outside `runner.ts`.
- Leave `e2e/combined/support/host.ts` alone. The combined suite exercises the real box and installer on purpose and
  builds its own env; it is not part of the failing specs. Say so in the handoff.

### 3. Tests (builder)

- `apps/runner/test/toolchain-root.test.ts` (new; node:test like its neighbours):
  - no env → `toolchainsRoot()` equals `join(userInfo().homedir, '.local/share/guildwise/toolchains')` (AC 4);
  - `AOM_RUNNER_TOOLCHAINS_ROOT` set **without** `AOM_RUNNER_MOCK=1` → ignored (a real runner never honours it);
  - both set, absolute → that path; relative or empty value → ignored;
  - an explicit `home` argument ignores the override.
  Pass an env object to `mockToolchainsRoot(env)`. For `toolchainsRoot()` itself, set and restore `process.env` in
  try/finally.
- `e2e/support/runner.test.ts`: `runnerEnv(home)` carries `AOM_RUNNER_TOOLCHAINS_ROOT === runnerToolchainsDir(home)`;
  it is not the host `toolchainsRoot()` (compute that with `join(userInfo().homedir, ...)`); two different homes, or two
  `E2E_DIR`s, give two different folders; a caller's own `AOM_RUNNER_TOOLCHAINS_ROOT` in `process.env` does not leak
  through, and `extra` still wins (AC 2).
- Run the runner's existing toolchain, trust and policy unit tests unchanged: `toolchain-*.test.ts`, `tool-box*`,
  `policy-cli*`, `first-tool-check*` (AC 4).

### 4. The stays-queued symptom (builder confirms, then the tester verifies)

After steps 1-3, in the test stage:
1. Run `schedules.spec.ts` alone twice, and `mobile.spec.ts` after the full suite. If both pass and the runner logs
   (`<home>.out.log`) show no `toolchains off` / `first tool-folder check` lines, the cause is the shared tool folder:
   record that on the card (AC 5).
2. If SCH-2 still stays queued, collect before changing anything: `SELECT stage,status FROM cards` for SCH,
   `SELECT id,kind,role_key,status,card_id FROM shifts WHERE workstation_id=<Scheduler Box>` (is a shift of
   "Sweep the backlog" holding the slot?), `runner_commands` rows for that workstation, and the runner log around the
   move. Then:
   - a shift of the cron test's card holds the runner → a harness/spec problem: the tester cancels that card at the end
     of the cron test (E2E spec change), with no timeout change;
   - the dispatcher never offers the finalize shift although the runner is free → a server defect in the dispatcher or
     in `finalize.ts`/`ba-finalize.ts`: fix it there, with a server unit test that fails before the fix.
   Do not raise any wait or timeout (AC 8).

### 5. E2E spec change for the tester (recorded with `aom e2e-change`)

`e2e/tests/budgets.spec.ts` around line 178: open the paused notice explicitly instead of relying on it being first.
For example, take its id from the existing `desk` query (`SELECT id, title ... subkind='budget_paused'`) and
`page.goto('/desk/' + id)`, or click the row `page.getByRole('button', { name: /BUD is paused/ })` before using
`[data-testid^="desk-item-"]`.

## Risks

- **A real runner picks up the override.** It needs both `AOM_RUNNER_MOCK=1` (demo/test mode only, which already
  replaces every real runtime) and an absolute path. The unit test pins this.
- **A CLI call without the env.** Any harness spawn that bypasses `runnerEnv` would guard the host folder again. Every
  spawn in `e2e/support/runner.ts` uses it; the builder greps for others.
- **Specs that need real tools in the mock runner.** None found: no spec or support file names the tool folder.
- **Desk-order dependence elsewhere.** Other specs that use `[data-testid^="desk-item-"]` without a URL target have the
  same weakness. That is out of scope; the tester may note them.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Card records whether the mock runner read `toolchainsRoot()` before, with evidence | Finding 1 (no env/option existed; `runnerEnv` sets only HOME/POLICY/TMP); the builder copies it into the handoff note |
| Own folder per run, unit test in e2e/support | Design 2 + `runner.test.ts` (Design 3) |
| No trust / first-time-questions items from the mock runner in a tester shift | Design 1-2 (absent folder → no trust step → setup notice stays org-less, Finding 2); tester checks the Desk |
| Real runner unchanged; existing toolchain/trust tests pass | Default path unchanged, override gated on `AOM_RUNNER_MOCK`; `toolchain-root.test.ts` + existing suites |
| Cause of SCH-2 / mobile stays-queued recorded; product fix with failing-first test if a defect | Finding 4 + Design 4 decision rule |
| budgets/schedules/mobile pass alone, twice | Tester stage, after Design 1-2 and the budgets spec change (Design 5) |
| The three pass within the full suite; no new failures | Tester stage |
| No timeout raised | Design 4: explicitly forbidden |

## Build round 2: why SCH-2 stays queued after the move to Finalize

The per-run tool folder did not change the symptom, so the cause is not (only) the host tool folder.

Code path: `e2e/tests/schedules.spec.ts` `buildAndFinalize` moves the built card from Pre-review to Finalize by hand, so
the card has a `head_sha` (the build handoff) and no `reviewed_sha`. The BA's `aom finalize` runs
`baFinalizeEvents` (`apps/server/src/commands/ba-finalize.ts`), which calls `landingCheck`
(`apps/server/src/commands/verdict-binding.ts`). For a lean workflow with a review verdict, a head with no reviewed commit
returns `lapsed` with `unreviewed: true` (added in 25a71a01e, 2026-12-23: "refuse unreviewed lean landings"). The BA's
report is accepted, nothing is merged and the card goes back to be built and reviewed again (`landingLapseEvents`), so its
status is `queued` again and the spec, which waits for `done` for 120 s, times out with `last: {"status":"queued"}`.
This is the intended product rule, not a defect: the spec predates it (2020-12-20) and still skips the review.

Not run in a builder shift (no E2E): the tester confirms by reading the card events after the move (a
"No review approval is recorded for the current commit" thread message).

Suggested spec change (tester): do not force the move to Finalize. After the build, let the reviewer (Ria is hired) approve
and wait for the card to reach Finalize and `done` by itself, or wait until `reviewed_sha` is set before the move.
`mobile.spec.ts:85` waits for a blocked card (build question), not for Finalize: its stays-queued symptom is a builder
shift not starting within 90 s late in a long run; with no host tool folder to hash it is not proven to be fixed.
No timeout is raised.
