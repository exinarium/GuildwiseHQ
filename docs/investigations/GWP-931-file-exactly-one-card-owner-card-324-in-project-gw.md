# Import circle in the runner toolchain modules (runner does not start from source)

## Question

Every runner command started from `apps/runner/src/cli.ts` ends with
`ReferenceError: Cannot access 'playwrightChromiumUserInstall' before initialization` (`toolchain/stacks.ts:870`).
Why, and what is the smallest fix that breaks it without changing behaviour?

## Findings

Reproduced on the base commit `24a4b163b` from source:

| Command (from the repository root) | Result |
|---|---|
| `node --import tsx apps/runner/src/cli.ts --help` | ReferenceError at `stacks.ts:870` |
| `node --import tsx -e "await import('./apps/runner/src/toolchain/playwright.ts')"` | same ReferenceError |
| `node --import tsx -e "await import('.../user-install.ts'); await import('.../stacks.ts')"` | **no error** (prints ok) |

The circle (runtime imports only):

```
playwright.ts -> user-install.ts -> gradle-wrapper.ts -> android.ts -> detect.ts -> stacks.ts -> playwright.ts
```

- `user-install.ts:25` imports `placeWrapperDist` from `gradle-wrapper.ts` (added by GWP-919).
- `gradle-wrapper.ts:15` imports `gradleRoots` from `android.ts`.
- `android.ts:9` imports `SKIP_DIRS` from `detect.ts`: its only import from `detect.ts` (used at `android.ts:69`).
- `detect.ts:4` imports `STACKS` from `stacks.ts`.
- `stacks.ts` builds `STACKS` at module top level and reads `playwrightChromiumUserInstall` (line 870) while building it.

When `playwright.ts` is entered first (this is what `cli.ts` does through its import tree), ES module evaluation runs
`stacks.ts` before `playwright.ts` has finished, and line 870 hits the temporal dead zone. The bundled `dist` build
starts only because the bundler orders the modules differently.

**Important for the regression test.** The card asks for a child process that imports `user-install.ts` first
and then `stacks.ts`. That order **does not fail** on the base commit (checked above), so a test built that way would
pass without the fix and would not meet the acceptance criterion "fails when the fix is reverted". The failing entry
is `playwright.ts` (or anything that reaches `playwright.ts` before `stacks.ts`, such as `cli.ts`). The design below
keeps the card's order and adds `playwright.ts` as the first import, so the test fails without the fix.

Other facts checked:

- `SKIP_DIRS` has exactly one outside importer: `android.ts`. `checks/related-scope.ts:28` and
  `devops/dependency-install.ts:139` declare their own, different local sets; they are not importers and stay as they are.
  No test imports `SKIP_DIRS`.
- After the fix the static runtime import graph from `user-install.ts` is: `exec.ts`, `gradle-wrapper.ts`,
  `stage-lock.ts`, `android.ts`, `skip-dirs.ts`, `version.ts`, `box/tree-hash.ts`, `policy/*`, `box/folder-check.ts`,
  `devops/guard.ts`, `forge/*`, `git/*`, `setup/*`, `secrets/redact.ts`, `redact.ts`, `runs/proc.ts`, `fs-safe.ts`.
  `stacks.ts` is not in it. Two back edges remain (`gradle-wrapper.ts -> user-install.ts` and
  `forge/private-gh.ts -> user-install.ts`); they only use the exports inside functions, never at top level, and are
  harmless. They are out of scope (the card forbids other restructuring).
- `types.ts` has only an `import type` of `user-install.ts` (erased at runtime).

### Fix tried in a scratch copy

A copy of `apps/runner/src` with the fix applied (new `skip-dirs.ts`, the two import lines changed):

- `node --import tsx -e "await import('<copy>/toolchain/playwright.ts'); await import('<copy>/toolchain/stacks.ts')"` prints ok.
- `node --import tsx <copy>/cli.ts --help` prints the full command list.

## Options

1. **Move `SKIP_DIRS` into an import-free `toolchain/skip-dirs.ts`** (the card's proposal). Removes the only edge
   `android.ts -> detect.ts`; `android.ts` then depends on leaf modules only. Smallest diff, no behaviour change,
   and the new module can never join a cycle.
2. Lazy import in `user-install.ts` (`await import('./gradle-wrapper.ts')`). Changes a sync path to async and hides the
   cycle instead of removing it. Rejected.
3. Build `STACKS` lazily in `stacks.ts` (a getter). Touches many callers, larger change. Rejected.

## Recommendation and design

Option 1.

### Files

1. **New `apps/runner/src/toolchain/skip-dirs.ts`**: the doc comment and the constant, copied verbatim from
   `detect.ts:7-24`, no import statements:

   ```ts
   /** Folders never entered: build output, dependencies, tool state (also refused as Android module paths, `android.ts`). */
   export const SKIP_DIRS: ReadonlySet<string> = new Set([
     '.git', 'node_modules', 'bin', 'obj', 'dist', 'build', 'target', 'vendor',
     '.venv', 'venv', '__pycache__', '.gradle', '.idea', '.vs', 'Pods',
   ]);
   ```
   (Keep the original one-entry-per-line layout; Biome formats it that way.)

2. **`apps/runner/src/toolchain/detect.ts`**: delete lines 7-24 (comment and constant); add
   `import { SKIP_DIRS } from './skip-dirs.ts';` in the import block (sorted per Biome, after `./stacks.ts`,
   before `./types.ts`). No re-export: nothing else imports `SKIP_DIRS` from `detect.ts`. The use at line 44 is unchanged.

3. **`apps/runner/src/toolchain/android.ts:9`**: `import { SKIP_DIRS } from './skip-dirs.ts';`. After this,
   `android.ts` imports `skip-dirs.ts`, `types.ts` (type only) and `version.ts`, and no longer imports `detect.ts`.

4. **New test `apps/runner/test/toolchain-import-order.test.ts`** with two cases:

   a. *Fresh process*: spawn `process.execPath` with tsx (same pattern as `cli.test.ts` / `rotate-token.test.ts`:
      `const tsx = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'cli.mjs')`),
      running a tiny ES module script that imports, in this order, `src/toolchain/playwright.ts`,
      `src/toolchain/user-install.ts`, `src/toolchain/stacks.ts` and prints a marker. Assert exit code 0, the marker
      in stdout and no `before initialization` in stderr. Pass the code through `--eval`/`-e` with `--input-type=module`,
      or write the script to a temp file via the existing `tmp()` helper; use absolute `file://` URLs
      (`pathToFileURL(...)`) for the imports so the working directory does not matter. **`playwright.ts` must be the
      first import**: without it the test passes on the broken code (see Findings).

   b. *Static graph*: walk the runtime import graph from `src/toolchain/user-install.ts`: read each file, collect
      relative specifiers from `import ... from './x.ts'` and `export ... from './x.ts'`, **skip `import type` /
      `export type`** (erased at runtime), resolve against the file's folder, recurse with a visited set. Assert that
      the set contains no path ending in `toolchain/stacks.ts` (and, as a guard for this fix, that `android.ts` is in
      the set but `detect.ts` is not). A short regex is enough; the imports in these files are single or multi-line
      `import { ... } from '...'`, so match across lines, e.g.
      `/^\s*(import|export)\s+(?!type\b)[^;]*?\sfrom\s+'(\.[^']+)'/gm`.
      Also add a one-line check that `skip-dirs.ts` contains no `import` statement (criterion 1).

   Both cases fail on the base commit (a: ReferenceError; b: `stacks.ts` reached through `detect.ts`) and pass with the fix.

No other file changes. No doc changes needed.

### Risks

- Biome import sorting: run the repository's lint/format check on the three changed source files.
- Timeouts: the fresh-process test loads a good part of the runner under tsx; give it a test timeout like the other
  tsx-spawning tests (for example 30 s).
- The public exports of `detect.ts` lose `SKIP_DIRS`; no importer other than `android.ts` exists (checked with a
  repository-wide search of `apps/runner/src` and `apps/runner/test`), so no re-export is needed.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| `skip-dirs.ts` exists, same value and comment, no imports | File 1; test 4b checks no import statement |
| `android.ts` and `detect.ts` take `SKIP_DIRS` from `skip-dirs.ts`; `android.ts` no longer imports `detect.ts` | Files 2 and 3; test 4b checks `detect.ts` is not reachable from `user-install.ts` |
| Runner starts from source without the ReferenceError | Verified in the scratch copy (`cli.ts --help`); `cli.test.ts` covers it |
| New test spawns a fresh process and checks the import graph; fails without the fix | Test 4a (with `playwright.ts` first; the card's order alone does not fail) and 4b |
| Previously failing runner tests pass | Builder runs: cli, doctor-checks, integrations-cli, jira-connect, rotate-token, runner-pdf-repair, toolchain-playwright, toolchain-playwright-markers, toolchain-playwright-status, gradle-wrapper, toolchain-android, toolchain-detect, repo-inspect, toolchain-ensure |
| dist still builds and starts | `pnpm --filter` the runner `build`, then start `dist` with `--help` |
| No other behaviour or export change; diff limited | Only the four files above |
