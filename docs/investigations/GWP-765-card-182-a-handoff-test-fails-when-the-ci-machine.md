# GWP-765: a handoff test fails when the CI machine is busy

## Question

`apps/runner/test/handoff-checks.test.ts` › "a timed-out lint check refuses the handoff with its last output lines"
failed in core CI run 52070785946 (load 6.1 on 4 cores). Its refusal text read "timed out because the machine was
overloaded" instead of "did not produce a verdict (timed out)". The product behaved correctly (GWP-744), so only the test
is wrong. How do we give this test, and every other runner test that lets a check time out through the full harness, a
fixed load reading, with no product change?

## Findings

### How the real load is read

- `ShiftSupervisor.checkLoad()` (`apps/runner/src/shifts/supervisor.ts:7929`) builds the `load` input of
  `runHandoffChecks`. It reads `this.deps.loadSource ?? realLoadSource()` and `this.deps.overloadFactor?.() ?? 1.5`.
- It is called from three places only:
  - `handoffChecks` (`supervisor.ts:7754`), the `aom handoff` checks
  - `conflictPreMoveChecks`, fast suites (`supervisor.ts:8542`) and slow suites (`supervisor.ts:8584`)
- `runHandoffChecks` (`apps/runner/src/checks/run.ts:1097-1100`) takes a snapshot after every timed-out attempt that was
  not aborted, including one cut by the handoff budget. If the snapshot says `overloaded`:
  - the summary gets the "the machine was overloaded (...)" prefix (`run.ts:1340-1348`)
  - the agent-facing refusal uses the overloaded wording (`run.ts:679-695`) instead of "did not produce a verdict
    (timed out)" (`run.ts:696`)
  - an eligible retry first waits in `waitForDrop` for up to `handoffOverloadWaitMin` (default 5 min,
    `run.ts:1122-1145`)
- `overloaded = max(load1, load5) > factor × cores` (`apps/runner/src/checks/machine-load.ts:201,279`).
- `realLoadSource().procs()` on Linux also spends `LOAD_SAMPLE_MS` (1 s) sampling `/proc` on every timeout, even when the
  machine is idle.

### The injection points that already exist

- `SupervisorDeps.loadSource?: LoadSource` (`supervisor.ts:976-977`) is a test hook. Nothing in production sets it
  (production default `realLoadSource()`).
- `RunnerOptions` does **not** forward `loadSource` (`runner.ts:1563` and `1690-1703` forward `checksBudgetMs`,
  `handoffCallWaitMs`, `initWorktreeSubmodules` and others, but not this one). So `startHarness(…, runnerOpts)` cannot
  pass it today.
- `Runner.supervisor` is a public `readonly` field, set in the constructor (`runner.ts:850`). The supervisor keeps the
  `deps` object it was given by reference (`constructor(private readonly deps: SupervisorDeps)`, `supervisor.ts:1475`),
  and `checkLoad()` reads `this.deps.loadSource` at every call. Setting the property on that object after `new Runner()`
  therefore takes effect, with no source change.
- The tests already reach private runner and supervisor state like this: `h.runner.chat.deps.adapters.set(...)`
  (`aom-ceo-front-door.test.ts:350`, `ceo-full-power-diagnostics.test.ts:300`) and
  `hh.runner.supervisor as unknown as { submitOnce … }` (`conflict-ff.test.ts:1187`).

### Which runner tests let a check time out while reading the real load

I searched every test that uses `startHarness`, `new Runner(` or `new ShiftSupervisor(` and also mentions a timeout, a
`timeoutMin`, `checksBudgetMs` or a sleeping check command:

| Test | Path to `checkLoad` | Times a check out? | Reads real load today? | Action |
|---|---|---|---|---|
| `handoff-checks.test.ts` › "a timed-out lint check refuses the handoff…" (l.127) | harness → `handoffChecks` | yes (`sleep 30`, `checksBudgetMs: 3000`, budget cut) | **yes** | fixed by the harness default; add assertions |
| `handoff-checks.test.ts`, the other cases (`sleep 2`/`sleep 3` "slow" checks, l.151, 173, 211, 362) | harness → `handoffChecks` | no (1-min limit, default budget; they finish) | only if one ever timed out | covered by the harness default anyway |
| `conflict-ff.test.ts` › "GWP-168: a cancel while the checks run kills them" (l.1160, `sleep 30`) | harness → `conflictPreMoveChecks` | no: the run is **aborted** (`cap.aborted`, no snapshot) | no | covered by the harness default anyway; no edit |
| `conflict-ff.test.ts`, other cases (`sleep 8` install step, `true` lint) | harness | no | no | none |
| `first-tool-check-runner.test.ts` › "a check that never finishes" (l.112) | `src/box/first-tool-check.ts`, not `runHandoffChecks` | its own timeout, not a handoff check | no | none |
| `runs-tester.test.ts` (`timeoutMin: 20`) | harness | no | no | none |
| `handoff-checks-offline.test.ts`, `handoff-check-cache.test.ts`, `check-timeout-retry.test.ts`, `check-run.test.ts`, `unit-unfinished.test.ts`, `check-parallel.test.ts`, `check-could-not-run.test.ts` | call `runHandoffChecks` directly, **without** `load` | yes (some) | no (`i.load` undefined → no snapshot) | none |
| `check-overload.test.ts` | `runHandoffChecks` with its own `fakeLoad` | yes | no | **keep unchanged** (card) |
| `machine-load.test.ts` | unit test of the module; one deliberate `realLoadSource()` smoke test (l.199) | n/a | yes, by design, asserts no verdict | none |

So exactly one test fails today because of the real load. All other harness tests reach `checkLoad()` only when a check
times out, which none of them does on purpose. A harness-wide default still protects them, and any future harness test,
if a check ever times out on a slow machine.

No harness test asserts on machine-load text: only `check-overload.test.ts` and `machine-load.test.ts` mention
`overloaded`, `busiest` or `machine load`, and neither uses the harness. A fixed idle default in the harness therefore
changes no existing expectation.

## Options

| | Option | Product change | Independent of the machine load | Verdict |
|---|---|---|---|---|
| A | **Harness sets `supervisor.deps.loadSource` to a fixed, idle source** right after `new Runner()` | none | yes: `loadavg()` is never read; no `/proc` sample; `waitForDrop` is never reached | **recommended** |
| B | Add `loadSource?: SupervisorDeps['loadSource']` to `RunnerOptions` and forward it in `runner.ts`, then pass it through `runnerOpts` | 2-3 lines, test-only hook, default unchanged | yes | works, but the card allows a hook only if it is strictly needed, and A shows it is not |
| C | `configOver: { handoffOverloadFactor: 10 }` (schema max, `config.ts:455`) | none | **no**: still reads the real load, so it fails above 10 × cores, and it still spends 1 s sampling `/proc` per timeout | rejected: the card says the fix must not depend on the CI load |

## Recommendation and design

Take option A, centralised in `apps/runner/test/harness.ts`, plus a stronger assertion in the failing test. Only files
under `apps/runner/test` change. There is no change under `apps/runner/src`, `apps/server/src` or `packages/shared/src`.

### 1. `apps/runner/test/harness.ts`

Add a fixed idle source and a small setter. Every harness runner gets the idle source before `runner.start()`:

```ts
import type { LoadSource } from '../src/checks/machine-load.ts';

/**
 * A machine load far below any overload threshold (load 0.1 on 4 cores; the lowest factor 0.5 still gives 2).
 * Harness runs never read the real load: on a busy machine a check timeout would read "the machine was overloaded"
 * and its retry would wait for the load to drop.
 */
export const idleLoadSource = (): LoadSource => ({
  loadavg: () => [0.1, 0.1, 0.1],
  cores: () => 4,
  procs: async () => [],
  runnerPid: process.pid,
});

/** Where the runner reads the machine load at a check timeout (the supervisor's `loadSource` test hook). */
export function useLoadSource(runner: Runner, src: LoadSource): void {
  (runner.supervisor as unknown as { deps: { loadSource?: LoadSource } }).deps.loadSource = src;
}
```

In `startHarness`, directly after `const runner = new Runner({...})` and before `await runner.start()`:

```ts
  // a check timeout is judged on a fixed idle load, never on the real machine's (GWP-744 overload text, retry wait)
  useLoadSource(runner, idleLoadSource());
```

Notes:

- Use non-zero `loadavg` values. `takeSnapshot` returns `undefined` when all three are 0 and `procs` is `null`. With
  0.1 and `procs: []` the snapshot is a real `MachineLoad` with `overloaded: false` and `busiest: []`. This keeps
  `ev.load` on the evidence, as it is in production, and the test can assert on it (step 2).
- `procs: async () => []` resolves at once, so the 1 s `/proc` sample is gone.
- `overloaded` is false, so `waitForDrop` is never called (`run.ts:1124` needs `firstLoad?.overloaded`). That meets
  requirement 3. The failing test is also a budget cut, so it is not retried anyway.
- A future test that wants another reading calls `useLoadSource(h.runner, …)` after `startHarness`. `checkLoad()` reads
  the property at every timeout, so a later call wins.
- Do not change the runner's `opts` or `RunnerOptions`, and do not call `realLoadSource` anywhere in the harness.

### 2. `apps/runner/test/handoff-checks.test.ts`, the failing test (l.127-149)

Keep every existing assertion, including `toContain('did not produce a verdict (timed out)')`, the last output line
and `aom question --topic environment`. Add assertions that prove the fixed reading was used, so the test can no longer
pass or fail with the machine:

```ts
    expect(res?.json.error).not.toContain('overloaded');
    expect(comments()[0]?.checks?.[0]).toMatchObject({
      name: 'lint',
      status: 'timeout',
      load: { first: { load1: 0.1, cores: 4, overloaded: false } },
    });
```

(This replaces the existing `toMatchObject({ name: 'lint', status: 'timeout' })`, adding `load`.) `ev.load` reaches the
refusal comment's `checks`: `postRefusal` sends the evidence as is (`supervisor.ts:7951-7975`), and the shared schema has
`load.first` (`packages/shared/src/runs/machine-load.ts:34`). If the fake server's copy turns out to drop `load`, assert
only `not.toContain('overloaded')` and say so in the handoff note. Do not weaken the timed-out assertion.

Do not raise the 120 s test timeout or `checksBudgetMs`, and do not add sleeps.

### 3. No other test file changes

`check-overload.test.ts` stays byte-identical. The other harness tests are covered by the harness default and need no
edit (see the table above).

## Risks

- **Private-field access.** `deps` is `private` in TypeScript only, and the cast is the same pattern the tests already
  use. If a future refactor copies `deps` or renames `loadSource`, the cast goes stale silently. The new
  `load: { first: { load1: 0.1, cores: 4 } }` assertion catches that: with the real source, `cores` and `load1` would
  differ. If the reviewer still refuses the cast, the fallback is option B (forward `loadSource` through
  `RunnerOptions`, production default unchanged), explained in the handoff note.
- **Harness-wide default.** It hides real-load behaviour from every harness test. None of them tests it, and the
  overloaded path stays covered by `check-overload.test.ts` (fixed load, `runHandoffChecks` directly) and
  `machine-load.test.ts`.
- **Lint.** The project uses Biome. Keep the `import type` and the style of the existing harness helpers.

## Evidence under load (acceptance criterion 1)

Run it as one bounded command, so there are no leftover burners. One busy loop per core, twice over, plus two, pushes
`load1` past the 1.5 × cores default threshold. Read the load through Node, which the sandbox allows:

```sh
timeout 900 bash -c '
  C=$(node -p "require(\"os\").availableParallelism()")
  for i in $(seq $((C*2+2))); do (while :; do :; done) & done
  until node -e "const [l]=require(\"os\").loadavg(); process.exit(l > $C*1.6 ? 0 : 1)"; do sleep 5; done
  node -p "\"before: load \"+require(\"os\").loadavg().map(n=>n.toFixed(2)).join(\" \")+\" cores $C\""
  pnpm --dir apps/runner exec vitest run test/handoff-checks.test.ts test/check-overload.test.ts
  node -p "\"after: load \"+require(\"os\").loadavg().map(n=>n.toFixed(2)).join(\" \")"
  kill $(jobs -p)
'
```

Recommended:

1. Run it once **before** the edit, to show the failure on the base commit ("…timed out because the machine was
   overloaded").
2. Run it once **after** the edit (green).
3. Put both load readings and the result lines in the handoff note.

The waits for the load to rise are part of this evidence step, not of the tests.

## Acceptance criteria → design

| Criterion | Met by |
|---|---|
| The test passes with the real load far above the cores; one run under saturation recorded | Harness default (§1): `loadavg()` of the machine is never read. Evidence command above |
| It still expects and gets "did not produce a verdict (timed out)" with the last output lines | Existing assertions kept (§2), plus `not.toContain('overloaded')` and `load.first.overloaded: false` |
| Every other harness test that lets a check time out uses a fixed load; the handoff note lists changed and unchanged tests | `startHarness` sets the idle source for all of them. The table under Findings is the list for the note |
| `check-overload.test.ts` unchanged and passing | Not touched (§3); run in the evidence command |
| No product behaviour change under `apps/runner/src`, `apps/server/src`, `packages/shared/src` | Option A touches only `apps/runner/test/harness.ts` and `handoff-checks.test.ts` |
| Full runner unit suite green idle and under load | `pnpm --dir apps/runner test` idle. Under load, at least the files above plus `conflict-ff`, `first-tool-check-runner` and `machine-load`. Report any unrelated timing flake under load as a separate finding; do not fix it here |
