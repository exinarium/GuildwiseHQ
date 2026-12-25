# GWP-667: an environment check with nothing to approve must not wait for the owner's yes

Design report. Repository GuildwiseHQ, `apps/runner`. Base commit `8f1d115f2`.

## The question

On a Strict workstation where DevOps has "Install packages and tools" (`access.allowInstall: true` from the server), every
new project's `env.ensure` is held for a local yes, even when the plan has nothing to approve. The Desk item reads
"Set up toy: check the environment (nothing to install); runs without your yes: 1 step". Until someone says yes, no card
of that project builds. Where should the "nothing to approve" decision live, and how do we run the check without a hold
while running only what the plan lists under "runs without your yes"?

## Findings

### The path today (Strict, install right on, no download tick)

1. `Runner.runCommandGated` (`apps/runner/src/runner.ts` ~4935) calls `gateCommand` -> `gateEnvEnsure`
   (`apps/runner/src/policy/gate.ts:351`).
2. `gateEnvEnsure`: `allowInstall` widens access. Under Strict without the `toolInstall` tick it ends with
   `envEnsureHold(policy, p)`, a **hold** whose `commandHash` depends only on the payload. The gate cannot know the plan:
   the plan is made later, asynchronously, inside the tool box (`Runner.planEnv`).
3. `readinessOfEnsure` records the project as `held` in the local readiness log.
4. Back in `runCommandGated` (`command === 'env.ensure'`, not the Standard split) -> `Runner.holdEnvPlanned` (~5103).
5. `holdEnvPlanned` runs `planEnv(p)` (`planEnvironment` in `toolchain/ensure.ts:300`), then `envPlanHold`
   (`policy/env-plan.ts`) turns the gate's hold into a grouped hold with exact `actions` and `ranWithout`, then
   `holdOrAnswer` -> `approvals.hold` -> the Desk item. **It always holds**, also when `held.actions` is empty; the only
   trace of the empty case is the line `(nothing to install: a yes runs the check only)`.
6. On a yes, `Runner` (~6725) stores `approvedEnv[commandId] = Set(actions.map(hash))` (an **empty set** for an empty
   plan) and calls `runCommand`. In `runCommand` (~7491) the `env.ensure` branch runs `ensureEnv(p, { approvedActions,
   toolDownloadsOk: toolDownloadsAllowed(policy), depsAllowed })`. With `approvedActions` set, `ensureEnvironment`
   refuses every tool install and every dependency step whose exact hash is not in the set and reports it as
   `CHANGED_SINCE_APPROVAL` (`ensure.ts` ~848 for dependency steps, ~1286-1334 for tools). The runner then calls
   `heldEnvEnsure(policy, payload, [])` and `holdEnvPlanned` again, so whatever changed is held for a new yes.

So the enforcement the card asks for ("the run may do only what the plan lists under runs without your yes; anything new
or changed is held") **already exists**: it is exactly the approved run with an empty approved set. The bug is only that
step 5 asks the owner for a yes that approves nothing.

### Other routes into `holdEnvPlanned`

| Caller | When | Effect of the fix |
| --- | --- | --- |
| `runCommandGated` -> `holdEnvPlanned(d)` | Strict (or setup pending) gate hold | **the bug case**; the fix applies |
| `ensureToolsOnly` -> `holdEnvPlanned(held, { ranFirst })` | tick or Standard split: something was deferred after the tools-only run | the fix applies; with the Standard split the outside folders are `path.write` actions, so it always still holds |
| `runCommand` approved branch -> `holdEnvPlanned(again)` (~7522) | an approved run found a changed step | **must not apply** (see trap 1); held as today |

Paths outside these (the `toolInstall` tick with no folders, Standard with folders inside the code folder) are already
decided `run` by the gate and do not reach `holdEnvPlanned`. `autoApprove` holds are run by `runCommandGated` before
the env.ensure branch and are untouched.

### What "nothing to approve" means precisely

`planEnvironment` returns `{ actions, ranWithout, problems }`. `envPlanHold` then:

- moves checksum-verified tool downloads to `ranWithout` when `toolDownloadsOk` (Standard or tick),
- moves tool installs to `ranWithout` when `toolsByManager` (the organization's tool manager decides them),
- under Standard moves accepted repositories' dependency installs to `ranWithout`,
- adds one `path.write` action per extra folder (all under Strict).

So `held.actions` can be empty while `plan.actions` is not (tool manager, tick, Standard acceptance). Those cases are
not the bug: they install something. Letting them run without a yes would widen what runs without the owner (the tool
manager would be consulted before the owner said yes to the check). The card's case is "needs no tool and no
dependency". The safe definition therefore requires **both**:

- `plan !== null`, no `planError` (the plan was made),
- `plan.actions.length === 0` (nothing to install of any kind, before any profile filtering),
- `held.actions.length === 0` (no folder to write either),
- setup not pending.

`plan.problems` (missing clone, system package, refused install script, Docker daemon down) do **not** keep the hold:
they are "not something a yes can fix", so a yes changes nothing about them; the run reports them in its result and the
readiness log exactly as an approved run does today.

### The e2e case

`e2e/global-setup.ts` makes the toy repository with only `README.md` and `index.js` (no `package.json`, no lockfile).
The HOB project added in AC4 (after AC5c turned on "Install packages and tools") therefore plans to zero actions and one
`ranWithout` line (the clone), matching the Desk text in the card. With the fix its `env.ensure` runs at once, so HOB-1
should leave Build without a Desk item. This depends on planning succeeding on devbox (the tool box must start; a
planning error still holds, by design).

## Options

**A. Decide in the gate.** `gateEnvEnsure` would return `run` for an empty plan. Not possible: the gate is synchronous
and has no plan; making it plan would move tool-box work into the policy module. Rejected.

**B. Decide in `holdEnvPlanned` inline.** Works, but puts a policy rule in the 8000-line runner where unit tests cannot
reach it without a running harness, and the readable rule (`envPlanHold`) would still describe the old way. Rejected.

**C. Decide in `env-plan.ts` next to `envPlanHold`, consume it in `holdEnvPlanned` (recommended).** `envPlanHold` already
owns "what a yes covers"; the "nothing to approve" verdict is the same computation. One exported pure decision, unit
tested without network or toolchain, and the runner just branches on it. The gate stays unchanged: its hold remains a
candidate hold that only the plan can lift, so gate and runner cannot disagree (there is one decision point, after the
plan).

## Design (option C)

### 1. `apps/runner/src/policy/env-plan.ts`

Add to `EnvPlanHold` a verdict computed inside `envPlanHold`:

```ts
export interface EnvPlanHold {
  decision: Extract<GateDecision, { action: 'hold' }>;
  actions: HeldAction[];
  ranWithout: string[];
  /**
   * The plan was made, holds nothing to install and no folder, and setup is done: there is nothing for a yes to approve.
   * The check then runs at once, exactly as a yes on this hold would run it (no approved action: only what `ranWithout`
   * lists; any new or changed step is refused and held again).
   */
  nothingToApprove: boolean;
}
```

New option, fail closed when absent:

```ts
    /** Setup is still pending on this computer: the hold always stays. Absent: treated as pending (fail closed). */
    setupPending?: boolean;
```

Computed once, at the end, from the raw plan and the final actions:

```ts
  const nothingToApprove =
    opts.setupPending === false &&
    !opts.planError &&
    plan !== null &&
    plan.actions.length === 0 &&
    actions.length === 0;
```

Do not change `decision`, `actions`, `ranWithout`, the summary, the detail text, `commandHash` or the grouping. The
`(nothing to install: a yes runs the check only)` line stays: it is still shown when the item is held with no actions
(planning error, setup pending, re-hold after an approved run). Optionally reword the doc comment above `envPlanHold` to
mention the new verdict.

A separate exported helper (`envPlanNothingToApprove(plan, actions, opts)`) is fine too if the builder prefers; the rule
must exist once and `holdEnvPlanned` must use it, never re-derive it.

### 2. `apps/runner/src/runner.ts`, `Runner.holdEnvPlanned`

- New option `opts.afterApprovedRun?: boolean` (name free). The re-hold call at ~7522
  (`this.holdEnvPlanned(commandId, payload, again)`) passes it; the other two callers do not.
- Pass `setupPending: setupPending(policy)` into `envPlanHold` (`setupPending` is already imported).
- After `envPlanHold`:

```ts
      if (held.nothingToApprove && !opts.afterApprovedRun) {
        this.log.info(`env.ensure ${p.projectId}: nothing to approve; the check runs without a yes`);
        return 'run' as const;
      }
      this.holdOrAnswer(...);  // unchanged
```

- Run it **after** the `describing` flag is cleared, as an approved run with an empty approved set:

```ts
    void (async () => { ... })()
      .finally(() => this.describing.delete(commandId))
      .then((r) => {
        if (r !== 'run') return;
        // exactly what a yes on this empty hold would run: no approved action, so only what `ranWithout` lists runs;
        // any new or changed install or dependency step is refused and held again (runCommand's approved branch)
        this.approvedEnv.set(commandId, new Set());
        void this.runCommand(commandId, 'env.ensure', payload);
      });
```

  (Keep the existing error answers in the IIFE as they are; a `.catch` is not needed beyond what exists today, but the
  builder must make sure a rejection still ends in a `command.result` as today.)

The run reuses `runCommand`'s approved `env.ensure` branch unchanged: `readiness.ensureStart` (replaces the `held` state
`readinessOfEnsure` wrote), `ensureEnv(p, { approvedActions: new Set(), toolDownloadsOk: toolDownloadsAllowed(policy),
depsAllowed })`, then either `done(true, report)` or, on `CHANGED_SINCE_APPROVAL`, `heldEnvEnsure` + `holdEnvPlanned(...,
{ afterApprovedRun: true })`, which holds as today.

### 3. `apps/runner/src/policy/gate.ts`

No change. `gateEnvEnsure`, `envEnsureHold`, `heldEnvEnsure`, `setupPending` and `commandHashOf` stay as they are.
Test plan item 7 therefore does not apply; say so in the build notes.

### 4. Not changed

`toolchain/ensure.ts` (`planEnvironment` already gives the signal: `actions` empty), trust profiles, the install right,
`Approvals`, held groups, `apps/web` Desk items, `apps/server` held items, `e2e/tests/devops.spec.ts`, Playwright config.

## Traps

1. **Loop guard.** The re-hold after an approved run (~7522) must always hold. Without the guard, a step that the run
   reports as changed but a fresh plan does not list (a race, or a plan/run mismatch) would plan empty, run, fail as
   changed, plan empty, ... forever. With the guard it is held with `(nothing to install ...)` exactly as today.
2. **The `describing` flag.** `holdEnvPlanned` returns early while `describing.has(commandId)`. If `runCommand` were
   awaited inside the IIFE, its re-hold would hit that guard and the command would get no answer at all. Start the run
   only after `.finally(() => this.describing.delete(commandId))`.
3. **Use the empty approved set, never a plain `ensureEnv(p)`.** `runCommand` with no `approvedEnv` entry runs
   `ensureEnv(p)` without `approvedActions`: that installs whatever it finds (the autoApprove path). The quiet run must
   set `approvedEnv[commandId] = new Set()` first so the exact-action check applies.
4. **`plan.actions`, not only `held.actions`.** With `toolsByManager`, the tick or Standard acceptance, `held.actions` is
   empty while tools or dependency steps would install. Those keep today's hold.
5. **Fail closed on `setupPending`.** Absent option = pending = hold. Existing `envPlanHold` callers and tests that do not
   pass it keep their current results.
6. `commandHash`, action hashes, labels, summary and grouping of every held plan stay byte-identical (existing tests in
   `env-plan.test.ts` and `held-groups.test.ts` must pass unchanged).

## Tests (`apps/runner/test/env-plan.test.ts`, no network, no toolchain)

The empty-plan case today has no direct test; the old behaviour is encoded in the fact that `envPlanHold` always returns
a hold and the `(nothing to install: a yes runs the check only)` line, which the planning-error test asserts. Change/add:

1. **Replaces the old way (R7):** Strict, install right on, `setupPending: false`, plan `{ actions: [], ranWithout:
   ['GuildwiseHQ cloned at ...'], problems: [] }`, no paths: `nothingToApprove === true`, `actions` empty, `ranWithout`
   is exactly the plan's line. Build note: the old behaviour (a hold, waiting for a yes, for a plan with nothing to
   approve) was the bug; the assertion now says no hold is made.
2. One tool without a checksum (`RECIPE`) under Strict: `nothingToApprove === false`, `actions` = `[RECIPE]` (same hash),
   summary as before (AC3).
3. One dependency install (`DEPS`): `nothingToApprove === false`, `actions` = `[DEPS]` (AC4).
4. Planning error (`plan: null, planError`): `nothingToApprove === false`, detail still says `nothing to install` and the
   warning (keep the existing test, add the assertion) (AC5).
5. Setup pending with the empty plan (`setupPending: true`, and also the option absent): `nothingToApprove === false`
   (AC6).
6. Empty plan but a Strict extra folder: `path.write` held, `nothingToApprove === false`.
7. `toolsByManager` with a tool action, and the tick with a checksum download: `held.actions` empty but
   `nothingToApprove === false` (trap 4).
8. Empty plan whose run meets a changed step (AC2): a runner-level test is the honest proof. Suggested shape, without
   bubblewrap or network: start the runner with `startHarness` and a `grantedAuthority` whose `autoApprove` returns
   false (Strict, `setupDone: true`, no tick); stub the private `planEnv` to return the empty plan and `ensureEnv` to
   record its options and return a report. Send `env.ensure` with `allowInstall: true`:
   - expect a `command.result` ok, no `approvals.held` item, and `ensureEnv` called with `approvedActions` an empty set
     and `toolsOnly` absent;
   - second case: the stubbed `ensureEnv` returns a tool with `detail: CHANGED_SINCE_APPROVAL` -> one held
     `env.ensure` item appears and there is no second run (loop guard).
   The run side of AC2 is already unit-tested in `apps/runner/test/ensure-plan.test.ts` ("approvedActions at run time"):
   an empty set refuses a recipe tool ("refuses a recipe tool that was not approved") and a dependency step ("runs
   checksum-verified downloads without the set when the profile allows them, never a dependency step"). Add one case
   there for the Strict quiet run: `approvedActions: new Set()` with `toolDownloadsOk: false` and a checksum-verified
   resolver tool (`['fake']`): nothing installed, `CHANGED_SINCE_APPROVAL`. Name these tests in the build notes as the
   AC2 evidence together with the runner-level case. If stubbing the private runner methods proves impractical, say so
   in the build notes and rely on these plus the pure-helper tests.

Run the whole runner unit suite and `pnpm --filter` typecheck for the runner.

## Acceptance criteria mapping

| AC | Design |
| --- | --- |
| No Desk item and no hold for a project needing no tool or dependency (Strict, install right on) | `nothingToApprove` true -> `holdEnvPlanned` runs instead of `holdOrAnswer`; tests 1 and 8 |
| Runs only the "runs without your yes" steps; a step outside is held | run = approved run with empty set; `CHANGED_SINCE_APPROVAL` -> re-hold with loop guard; test 8 |
| One tool without a checksum still waits, yes covers exactly it | `plan.actions` non-empty -> hold unchanged; test 2 |
| One dependency install still waits, yes covers exactly it | test 3 |
| Planning error held as before | `planError`/`plan === null` -> hold; test 4 |
| Setup pending held as before | `setupPending` true or absent -> hold; test 5 |
| `env-plan.test.ts` asserts no hold for an empty plan, card says why | test 1 plus the build note |
| Runner unit suite and typecheck pass | builder runs both |
| `devops.spec.ts` AC4 checked with the test unchanged | toy repo has no stack files -> empty plan -> runs; verification after the build on devbox (tester/owner), result written on the card |

## Risks

- **Approval gate loosened.** Limited to plan made + zero raw actions + zero folders + setup done, and the run still
  carries the exact-action check. A planning pass that misses something the run would install is caught by
  `CHANGED_SINCE_APPROVAL` and held.
- **Tool manager race.** If a tool appears between the plan and the run and the organization's tool policy is set, the
  tool manager is consulted in `ensureTool` before the exact-action check (as on any approved run today). This is the
  manager's own policy, capped locally, and not new behaviour of approved runs; noted, not changed.
- **Readiness flicker.** `readinessOfEnsure` marks the project `held` before planning; `ensureStart` replaces it when the
  quiet run starts. Local log only, no Desk item.
