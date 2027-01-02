# GWP-712: CEO action registry incomplete when an action file loads first

## Question

Server tests that let Ada act fail at random with "the action 'answer' is not available (yet)". The CEO action
registry (`apps/server/src/ceo/registry.ts`, `ACTIONS`) is built with too few actions when a test file loads one of
`ceo/actions*.ts` before the registry. `release/docs-prep-tasks.ts` loaded first throws
"Cannot access 'finishers' before initialization". The questions are what the cause is, how to fix it at the cause, and
how to keep it from coming back.

## Findings

### 1. Reproduced on the base commit (1b4f44b10)

A probe ran in vitest. For each module it ran `vi.resetModules()`, imported that module first, then imported
`ceo/registry.ts` and counted the actions:

| loaded first | actions in the registry |
|---|---|
| `app.ts` (reference) | 60, in reference order |
| `ceo/registry.ts`, `ceo/engine.ts` | 60 |
| `ceo/actions.ts` | 48: answer, triage, resolve-notice, release, release-backoff, priority, stop-shift, kill-tools, pause-agent, resume-agent, devops, message missing |
| `ceo/actions2.ts` | 44 (16 missing) |
| `ceo/actions6.ts` | 57: move, raise-model, send-to-tester missing |
| `ceo/actions13.ts` | 45 (its own 3 and all 12 of `actions.ts`) |
| every other `actionsN.ts` | 1 to 6 missing (its own list) |
| `release/docs-prep-tasks.ts` | throws `Cannot access 'finishers' before initialization` |

Every action file breaks the registry, not only `actions.ts` and `actions6.ts`. Under native ESM (`node --import tsx`)
the same orders throw instead (`Cannot access 'ACTIONS6' before initialization`, `... 'finishers' ...`). Vitest's
module runner reads an uninitialised export as `undefined`, and `...undefined` in an object literal is silently
nothing. That is why the tests get a short list instead of an error.

### 2. The registry cycle

In `src`, only one module imports the registry at runtime: `ceo/engine.ts:36` (`import { ACTIONS } from
'./registry.ts'`), and it is read in one place, `runAction` (`engine.ts:545`). Every action file imports `actions.ts`,
and `actions.ts` reaches the engine through:

```
ceo/actions.ts -> ceo/design-hold.ts -> ceo/signals.ts -> ceo/operator.ts -> ceo/engine.ts -> ceo/registry.ts
```

When `actionsN.ts` loads first, the chain reaches `registry.ts` while `actionsN.ts` (and `actions.ts`, which is still
mid-evaluation) have not yet initialised their lists. The registry body runs at that moment and spreads `undefined`.
With `isolate: false` the incomplete registry module stays cached for the rest of the worker's files.

`engine.ts -> registry.ts` is the only edge from `src` back into the registry. Without it the registry is in no cycle.
Then, whenever its body runs, all of its static imports (the action files) have finished evaluating. That is an ES
module guarantee for a module that is not part of a cycle.

### 3. The docs-prep cycle

`docs-prep-tasks.ts` declares `const finishers = new Map()` (line 170), which `registerPhaseTasksFinisher` (line 172)
fills. The step modules call it at load time: `docs-prep-writer.ts` (changelog, guide and help write) and
`docs-prep-videos.ts` (videos author). When `docs-prep-tasks.ts` loads first:

```
release/docs-prep-tasks.ts -> runner-gateway/brief.ts -> queries/misc.ts -> release/docs-prep.ts
  -> release/docs-prep-phases.ts -> release/docs-prep-writer.ts  (calls registerPhaseTasksFinisher at load)
```

The writer runs `registerPhaseTasksFinisher` while `finishers` is still in its temporal dead zone (TDZ). The types
`PhaseTasksOutcome` and `PhaseTasksFinisher` are used only inside these three files.

### 4. Repository convention

The server already breaks cycles with a lazy `await import()` inside async functions in about 40 places, for example
`ceo/decisions.ts:510` (`await import('./commands.ts')`), `ceo/actions3.ts:136`, `delivery/ci-checks.ts:504` and
`docs-prep-tasks.ts:217` itself (`await import('./docs-prep.ts')`). The tsup bundle already handles that pattern.

## Options

| | Option | For | Against |
|---|---|---|---|
| A | **Engine loads the registry lazily** (`await import('./registry.ts')` in `runAction`) and the registry joins the lists through a check that throws | Removes the only back-edge: the registry is never in a cycle again. One line in the engine. `ACTIONS` stays a plain exported constant, so the three tests that import it (`ceo-undoable-registry`, `consultations-group-approval`, `size-exception-request`) stay as they are. Same action order. Follows the repo convention. | One `await import` per call, cached after the first. |
| B | Memoised getter `actionRegistry()` replacing `ACTIONS` | Lazy at first use | `ACTIONS` is imported by three existing tests: either their imports change (not allowed) or `ACTIONS` becomes a Proxy (`get`, `ownKeys` and `getOwnPropertyDescriptor` traps), which is opaque. The cycle stays, and a getter called during module evaluation would still be short. |
| C | Move what the action files need from the engine chain into modules that do not import the engine | Removes the cycle "properly" | The chain runs through design-hold, signals, operator and many command modules. That is a refactor across many files, against "keep it small", and it would conflict with GWP-609 in `actions.ts`. |
| D | Keep the eager registry, only add a throw for an undefined list | Fails loudly | Loading any action file first would then throw, so tests break harder instead of passing. It does not meet requirement 1. |

For docs-prep:

| | Option | For | Against |
|---|---|---|---|
| E | **Move the finisher map into a new module `release/docs-prep-finishers.ts` with no runtime imports**; the writer, the videos module and `docs-prep-tasks.ts` import it | A module with no runtime imports is always fully evaluated before anyone calls it, so there is no TDZ whatever the order. Registration stays a load-time side effect, so behaviour is unchanged. | Imports change in two source files (not tests). |
| F | Lazy `var` or a function-property map inside `docs-prep-tasks.ts` | No new file | Relies on hoisting tricks, and the cycle stays. |

## Recommendation

Options **A + E**. Both were checked on a scratch copy of `src` (not committed):

- vitest, `vi.resetModules` per module: `app.ts`, every `actions*.ts`, `docs-prep-tasks.ts`, `registry.ts` and `engine.ts`
  loaded first all give **60 actions in the same order as `app.ts` first**. `docs-prep-tasks.ts` first no longer throws.
- native ESM (`node --import tsx`, separate process): `actions6.ts` first gives 60, and `docs-prep-tasks.ts` first gives
  60 with no throw. Before the fix, both throw the TDZ error.

## Design

### 1. `apps/server/src/ceo/engine.ts`

Remove the static import `import { ACTIONS } from './registry.ts';` (line 36). In `runAction` (line 545):

```ts
  const { ctx } = env;
  // Loaded at the call: the action modules import the engine (actions.ts -> design-hold -> signals -> operator ->
  // engine), so a static import would put the registry inside that cycle and build it before the lists exist.
  const { ACTIONS } = await import('./registry.ts');
  const def = ACTIONS[rpc.action as CeoActionName];
```

Nothing else in `src` reads `ACTIONS` from the registry. `classOfAction` in `actions.ts:1248` reads only its own
`ACTIONS` list and is not affected. Do not add any other static import of `ceo/registry.ts` in `src`. The regression
test below catches one.

### 2. `apps/server/src/ceo/registry.ts`

Keep the 15 imports and the exported name `ACTIONS` with the same type. Replace the object literal of spreads with a
join that refuses an undefined list. Keep the current order exactly, with `ACTIONS9` **last**, because later lists
override earlier ones and the order is visible in `Object.keys`:

```ts
type ActionList = Partial<Record<CeoActionName, ActionDef>>;

/**
 * Joins the action lists in order (a later list wins). A list that is not loaded yet (an import cycle through the
 * registry) is an error that names its module, never a shorter registry.
 */
export function joinActionLists(lists: Record<string, ActionList | undefined>): ActionList {
  const out: ActionList = {};
  for (const [module, list] of Object.entries(lists)) {
    if (!list) throw new Error(`CEO action registry: the action list of ${module} is not loaded yet (import cycle)`);
    Object.assign(out, list);
  }
  return out;
}

/** Every management action the CEO has, by its CLI name. */
export const ACTIONS: ActionList = joinActionLists({
  'actions.ts': RUN1,
  'actions2.ts': ACTIONS2,
  // ... actions3 to actions8, then actions10 to actions15, as today ...
  'actions9.ts': ACTIONS9,
});
```

The keys are non-numeric strings, so `Object.entries` keeps insertion order. No `?? []`, filter or other fallback.

### 3. `apps/server/src/release/docs-prep-finishers.ts` (new)

The module has only type imports:

```ts
import type { Queryable, Row } from '../db/sql.ts';

/** What finishing the last task of a phase writes on its row; the step module decides (videos: the authored slugs). */
export type PhaseTasksOutcome = { state: 'passed' | 'failed'; error?: string; report?: Record<string, unknown> };
export type PhaseTasksFinisher = (tx: Queryable, run: Row, repoId: string, tasks: Row[]) => Promise<PhaseTasksOutcome>;

// Kept apart from docs-prep-tasks.ts: the step modules register at load time, and they are loaded from inside the
// cycle docs-prep-tasks -> brief -> queries/misc -> docs-prep -> docs-prep-phases -> writer/videos.
const finishers = new Map<string, PhaseTasksFinisher>();
/** Registered by the step modules (`videos/author`, `changelog/write`, ...). */
export function registerPhaseTasksFinisher(key: string, f: PhaseTasksFinisher): void { finishers.set(key, f); }
export const phaseTasksFinisher = (key: string): PhaseTasksFinisher | undefined => finishers.get(key);
```

### 4. `apps/server/src/release/docs-prep-tasks.ts`

- Remove the `finishers` Map, `registerPhaseTasksFinisher` and the two type declarations. Import `phaseTasksFinisher`
  (and the types it needs) from `./docs-prep-finishers.ts`, and keep `export type { PhaseTasksOutcome,
  PhaseTasksFinisher } from './docs-prep-finishers.ts'` so the module's type API stays.
- `afterTaskFinished`: `finishers.get(\`${task.step}/${task.phase}\`)` becomes
  `phaseTasksFinisher(\`${task.step}/${task.phase}\`)`. Nothing else changes.

### 5. `apps/server/src/release/docs-prep-writer.ts` and `docs-prep-videos.ts`

Import `registerPhaseTasksFinisher` from `./docs-prep-finishers.ts` instead of `./docs-prep-tasks.ts`. Keep their other
imports from `docs-prep-tasks.ts`, which are only called at run time.

**Do not** re-export the runtime function `registerPhaseTasksFinisher` from `docs-prep-tasks.ts` for the step modules
to use. A step module that imported it from `docs-prep-tasks.ts` would again read a module that is mid-evaluation.

No other file changes. `vitest.config.ts`, `test/file-groups.ts`, the existing test files and their imports stay as
they are.

### 6. Tests

**a) `apps/server/test/ceo-registry-load-order.test.ts` (new).** It uses separate processes, not `vi.resetModules`.

Why: `vi.resetModules` resets the shared module graph of the worker (`isolate: false`) for every later file in that
worker. `PATCHES_SHARED_STATE` in `test/file-groups.ts` does not match it, so such a file would land in the shared
group, and `file-groups.ts` must not change. A fresh process gives a fresh module graph without touching the pool.
Existing tests already spawn `tsx` (`cli-password-stdin.test.ts`). Under native ESM a cycle shows up as a TDZ throw, so
the child exits non-zero, and the test fails just as it would on a short list.

- Fixture `apps/server/test/fixtures/registry-load-order.ts`, run as `node --import tsx <fixture> <module>` with
  `cwd` = `apps/server`:

  ```ts
  // Loads one server module first in a fresh process, then prints the CEO action names (test/ceo-registry-load-order.test.ts).
  const first = process.argv[2];
  await import(new URL(`../../src/${first}`, import.meta.url).href);
  const { ACTIONS } = await import('../../src/ceo/registry.ts');
  const { phaseTasksFinisher } = await import('../../src/release/docs-prep-finishers.ts');
  const finishers = ['changelog/write', 'guide/write', 'help/write', 'videos/author'].filter((k) => phaseTasksFinisher(k));
  process.stdout.write(JSON.stringify({ actions: Object.keys(ACTIONS), finishers }), () => process.exit(0));
  ```

- The test lists `src/ceo` with `readdirSync` and the filter `/^actions\d*\.ts$/`, so a new `actionsNN.ts` is covered
  automatically. The modules are `app.ts` (the reference), each action file, and `release/docs-prep-tasks.ts`. Use the
  async `execFile` (promisified), with at most 4 children at a time and `timeout: 90_000` per child. Each child takes
  about 3.5 s. Pass the environment as an option object: do not assign `process.env.X =` in the file, because that
  matches `PATCHES_SHARED_STATE` and would move the file to the isolated group. Give the test its own timeout of
  `180_000`.
- Assertions:
  - For every module, the child exits 0, with the child's stderr in the failure message.
  - The action names equal the `app.ts` list (`toEqual` on the arrays: same set and same order), and the list has the
    six names `answer`, `triage`, `release`, `move`, `raise-model` and `send-to-tester`.
  - For `app.ts` and `docs-prep-tasks.ts`, `finishers` holds all four keys.
  - Each action file's own exported list is a subset of the registry. Read it in the child, or check that
    `registry.ts` imports every `actions*.ts` from the directory with a plain-text check on the source. This catches a
    new `actionsNN.ts` that nobody added to the registry.
- A small check on the source that no file under `src` other than the engine's dynamic import references
  `ceo/registry.ts` is optional. The child test already catches a new cycle.

**b) The fail-loud unit check** (the same file or `ceo-registry-join.test.ts`), no database:

```ts
expect(() => joinActionLists({ 'actions.ts': { answer: def }, 'actions6.ts': undefined })).toThrow(/actions6\.ts/);
expect(Object.keys(joinActionLists({ 'a.ts': { answer: d1 }, 'b.ts': { answer: d2, move: d3 } }))).toEqual(['answer', 'move']);
// later list wins: d2
```

`joinActionLists` is a named export of `registry.ts`. Importing the registry in a shared worker is safe after the fix,
because the registry is not in a cycle.

## Acceptance criteria mapped to the design

| Criterion | Covered by |
|---|---|
| Each `actions*.ts` and `docs-prep-tasks.ts` loaded first in a fresh graph gives the same set as `app.ts` (60, including answer, triage, release, move, raise-model and send-to-tester) | Engine change (1) removes the cycle. Test (6a), with the list taken from the directory. |
| `docs-prep-tasks.ts` loaded first does not throw | Finishers module (3 to 5). Test (6a): exit code 0, with all four finishers registered. |
| An undefined list throws and names it, never a shorter list | `joinActionLists` (2). Unit check (6b). |
| `merge-check-queue` then `ceo-gateway`, and `office-workstation` then `ceo-send-to-tester`, pass in one worker | The engine reads the registry at call time, after every module has loaded. Builder: run each pair with `AOM_TEST_WORKERS=1` and `--project server`, and check the order in the verbose reporter. Vitest sorts files by cached duration or size, so if the order is wrong, use a scratch config outside the repository with a sequencer that keeps the given order. Do not change `vitest.config.ts`. |
| ceo-gateway, ceo-owner-only, ceo-recommend-mode, ceo-send-to-tester and ceo-authority pass in a full run, twice | The same cause is gone. Full `apps/server` run, twice, at the default worker count. |
| No test imports changed and no test moved to the isolated group | `ACTIONS` keeps its name and type. No `file-groups.ts` or `vitest.config.ts` change. The new test avoids `process.env =` and `vi.*` patching. |
| Typecheck and lint | `pnpm --filter @aom/server typecheck` and `biome check apps/server`. Import sorting applies to the new imports. |

## Risks

- **Bundle**: tsup and esbuild turn the dynamic import into a lazily initialised module. The repo already has about 40
  of these, so the risk is low. The builder runs `pnpm --filter @aom/server build` once to confirm the bundle still
  builds.
- **First call latency**: the first `runAction` resolves the import, which is already evaluated in the product because
  `app.ts` loads everything. Later calls hit the module cache.
- **Merge overlap**: GWP-609 edits `ceo/actions.ts` and reads the registry. This design does not touch `actions.ts`.
  `engine.ts` may see a small textual conflict at line 36 or 545.
- **Other cycles**: the server has many other cycles. They are out of scope unless they break the registry or the
  docs-prep finishers. The new test guards those two.

## Size

Small: about 25 changed lines in `src` (engine 3, registry 20, docs-prep 4 files) and one new 15-line module, plus
about 100 lines of tests and fixture.
