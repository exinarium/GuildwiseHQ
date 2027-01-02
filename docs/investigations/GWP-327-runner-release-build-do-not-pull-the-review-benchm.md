# GWP-327: Keep the review benchmark out of the runner release bundle

## The question

Since GWP-315 the runner release build fails in the Guildwise Cloud runtime image build:

```
benchmarks/review-defects/src/manifest.ts:3:60: ERROR: Could not resolve "@aom/shared"
```

Why does it fail there and not in a GuildwiseHQ checkout, and what is the smallest fix that keeps the review benchmark
working from a source checkout while the shipped runner neither contains nor resolves it?

## Findings

### The import chain

`apps/runner/src/cli.ts` (lines 106-115) statically imports `./review/benchmark/cli.ts` (`askYes`, `DEFAULT_SET`,
`reviewBenchmarkRun`, `reviewBenchmarkCompare`) and `./review/benchmark/runtime.ts` (`realBenchmarkRuntime`).
`review/benchmark/cli.ts` imports `manifest.ts` and `run.ts`, which import `set.ts`; `stage.ts` and `summarise.ts`
import it too. `set.ts` re-exports four source files of the set by relative path:
`benchmarks/review-defects/src/{checksum,manifest,match,materialise}.ts`. `manifest.ts` there imports `@aom/shared`
and `zod`.

The first tsup build (`apps/runner/tsup.config.ts`, entries `src/cli.ts` and `src/adapters/mock-agent.ts`) bundles
everything reachable through relative imports, so those four files are bundled and esbuild must resolve their bare
imports from `benchmarks/review-defects/`.

An in-memory esbuild bundle of the release entries (same esbuild 0.28.2 tsup uses, bare packages external except
`@aom/shared`) lists 1018 input files; the only ones outside `apps/` and `packages/` are exactly:

```
../../benchmarks/review-defects/src/manifest.ts
../../benchmarks/review-defects/src/checksum.ts
../../benchmarks/review-defects/src/match.ts
../../benchmarks/review-defects/src/materialise.ts
```

The `aom` build (`src/aom/aom-cli.ts`, 517 inputs) reaches nothing outside `apps/` and `packages/`.

### Why only Cloud fails

- GuildwiseHQ's `pnpm-workspace.yaml` lists `benchmarks/*`, so `pnpm install` links
  `benchmarks/review-defects/node_modules/@aom/shared` and `zod`. The build resolves them and succeeds.
- Guildwise-Cloud's `pnpm-workspace.yaml` lists `core/packages/*` and `core/apps/*` (plus `shared`, `server`, `web`),
  but **not `core/benchmarks/*`**. The Cloud `Dockerfile` `build` stage runs `pnpm install --frozen-lockfile` at the
  Cloud root, so `core/benchmarks/review-defects/` gets no `node_modules`. Walking up from it there is no
  `node_modules/@aom/shared`, so esbuild fails. The `runner-release` stage (`FROM build`) calls
  `core/scripts/runner-release.sh` with `CORE_DIR=core`; in `dev` mode that runs `scripts/package-runner.sh`, whose
  `pnpm --filter @aom/runner build` is where it breaks.

So the shipped runner bundle may only read files from the folders both workspaces install: `apps/*`, `packages/*`
and `node_modules`. A Cloud change is out of scope (card constraint), and it would not be the right fix anyway: the
release must not carry benchmark code.

### Who uses the command

`review-benchmark` is a hidden command for maintainers. The set README and the GWP-319 run both run it from source:
`pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark ...`. The README also shows a
`guildwise-runner review-benchmark ...` form, which is what this change ends for built bundles.

## Options

| | A. Load the command lazily and stub it out of the release build (recommended) | B. Make `@aom/shared` resolvable for the set in the release build |
|---|---|---|
| How | The benchmark modules sit behind one dynamic `import()`. A small esbuild plugin in `tsup.config.ts` swaps that import for a stub, so the bundle contains no benchmark code | `esbuildOptions.nodePaths` (or an `alias`) points the set's bare imports at `apps/runner/node_modules` |
| Release bundle | No benchmark code; nothing under `benchmarks/` is read | Ships the set's matching/manifest code (no fixtures) |
| Cloud build | Works: nothing outside `apps/`/`packages/` is resolved | Works only while every set dependency is also a runner dependency; a new set dependency breaks Cloud again |
| From a worktree | Unchanged under tsx (the documented way) | Unchanged, also from a built dist |
| Built dist in a worktree | Prints "only available from a source checkout" | Works |
| Guard | Straightforward: bundle inputs must be under `apps/`, `packages/` or `node_modules` | Weaker: needs a list of allowed outside folders |
| Size | ~6 files, ~120 lines with the tests | ~3 lines plus a guard |

Rejected variants for A:

- A plain `await import('./review/benchmark/cli.ts')` with no plugin: esbuild bundles string-literal dynamic imports,
  so the build still fails.
- A computed specifier (`import(variable)`): esbuild leaves it alone, but it is implicit and easy to "fix" back into a
  literal. The plugin states the intent in the build config, and the guard test covers it.
- `define` plus an `if (false)` branch: tsup does not minify, so esbuild still resolves the import.
- Marking the import `external`: this works, but it leaves `import("./…/source-entry.ts")` in the shipped file and
  needs `ERR_MODULE_NOT_FOUND` sniffing at runtime. The stub is deterministic.

## Recommendation

Option A. It is what the card prefers, and it is the only option that keeps benchmark code out of the shipped runner.
It also cannot regress when the set gains a dependency. The cost (the built dist no longer runs the benchmark) matches
how the command is used and documented.

## Design

### 1. One lazy entry for everything benchmark-only

New `apps/runner/src/review/benchmark/source-entry.ts`: the only module the runner reaches the benchmark through.

```ts
/** Benchmark-only code, loaded on demand from a source checkout (load.ts). The release build stubs this module out. */
export { askYes, reviewBenchmarkCompare, reviewBenchmarkRun } from './cli.ts';
export { realBenchmarkRuntime } from './runtime.ts';
```

New `apps/runner/src/review/benchmark/load.ts`:

```ts
import type * as Benchmark from './source-entry.ts';

export const BENCHMARK_SOURCE_ONLY =
  'review-benchmark is only available from a source checkout of GuildwiseHQ, not from a runner release. ' +
  'From the repository: pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark ... (benchmarks/review-defects/README.md)';

/** The benchmark commands, or a clear error in the release build, where source-entry.ts is a stub ({ sourceOnly: true }). */
export async function loadReviewBenchmark(): Promise<typeof Benchmark> {
  const m: typeof Benchmark | { sourceOnly: true } = await import('./source-entry.ts');
  if ('sourceOnly' in m) throw new Error(BENCHMARK_SOURCE_ONLY);
  return m;
}
```

New `apps/runner/src/review/benchmark/default-set.ts`: `export const DEFAULT_SET = 'benchmarks/review-defects';`
(no imports). `manifest.ts` imports it and keeps re-exporting `DEFAULT_SET`, so `cli.ts` and the existing tests keep
working.

### 2. `apps/runner/src/cli.ts`

- Remove the value imports from `./review/benchmark/cli.ts` and `./review/benchmark/runtime.ts`.
- Keep the types with a top-level **`import type { CompareArgs as CompareBenchmarkArgs, RunArgs as RunBenchmarkArgs } from './review/benchmark/cli.ts';`**.
  Trap: `tsconfig.base.json` sets `verbatimModuleSyntax`, which esbuild honours. An
  `import { type A, type B } from '…/cli.ts'` (inline `type` only) is kept as a side-effect import and pulls in the
  whole graph again. It must be `import type`, and the guard test catches it if it is not.
- `import { DEFAULT_SET as DEFAULT_BENCHMARK_SET } from './review/benchmark/default-set.ts';` and
  `import { loadReviewBenchmark } from './review/benchmark/load.ts';`.
- The command definitions (hidden `review-benchmark`, `run`, `compare`, all options) stay as they are. Only the actions
  change:

```ts
.action(async (opts: RunBenchmarkArgs & { dataDir?: string; pairing?: string }) => {
  const b = await loadReviewBenchmark();
  await b.reviewBenchmarkRun(opts, {
    env: process.env,
    isTTY: !!process.stdin.isTTY,
    print: (l) => console.log(l),
    confirm: b.askYes,
    runtime: async () => b.realBenchmarkRuntime(pairingPaths(opts)),
  });
});
// compare
.action(async (a: string, b: string, opts: CompareBenchmarkArgs) => {
  const m = await loadReviewBenchmark();
  process.exitCode = m.reviewBenchmarkCompare(a, b, opts, (l) => console.log(l));
});
```

In the release bundle the error from `loadReviewBenchmark` reaches the existing `parseAsync().catch`
(`cli.ts` ~2377), which prints the message and exits 1, with no stack trace. `review-benchmark --help` keeps working
because the definitions are still registered.

Under tsx (a worktree), `import('./source-entry.ts')` loads the real modules from source. They share module instances
with the rest of the source tree, so `setMergeRepoRoot` and the adapters behave exactly as with today's static import.

### 3. `apps/runner/tsup.config.ts`: the release stub

A named export, so the guard test uses the exact plugin the release uses:

```ts
import { defineConfig, type Options } from 'tsup';
type EsbuildPlugin = NonNullable<Options['esbuildPlugins']>[number];

/**
 * The review benchmark (benchmarks/review-defects) is a source-checkout tool: the shipped runner carries none of it and
 * resolves nothing under benchmarks/ (the Cloud workspace does not install that folder). Its single entry,
 * review/benchmark/source-entry.ts, is replaced by a stub; load.ts turns the stub into a clear message.
 */
export const reviewBenchmarkSourceOnly: EsbuildPlugin = {
  name: 'review-benchmark-source-only',
  setup(build) {
    build.onResolve({ filter: /^\.\/source-entry\.ts$/ }, (args) =>
      /[\\/]review[\\/]benchmark[\\/]load\.ts$/.test(args.importer)
        ? { path: 'review-benchmark', namespace: 'review-benchmark-source-only' }
        : undefined,
    );
    build.onLoad({ filter: /.*/, namespace: 'review-benchmark-source-only' }, () => ({
      contents: 'export const sourceOnly = true;',
      loader: 'js',
    }));
  },
};
```

Add `esbuildPlugins: [reviewBenchmarkSourceOnly]` to `shared` (both builds; harmless for `aom`). No other build
option changes: same entries, outputs, banner, define, `onSuccess`, artefact layout, signing and manifest.

### 4. The guard: `apps/runner/test/runner-bundle-inputs.test.ts` (new)

It bundles the real release config in memory and checks which files it reads. This is the exact condition that broke
Cloud, and it runs in the existing CI job "Runner tests" (`pnpm --filter @aom/runner test`) with no workflow change.
Measured: ~0.2 s for the runner entries.

- Load esbuild **through tsup**, so it is the same binary the release uses and no package change is needed:
  `const req = createRequire(import.meta.url); const esbuild = createRequire(req.resolve('tsup'))('esbuild');`
  (verified: esbuild 0.28.2). Fallback if that resolution ever breaks: add `esbuild` as a devDependency of
  `@aom/runner` via `aom devops install pnpm add esbuild --dev`, at the version already in the lockfile.
- `import config from '../tsup.config.ts'` (the default export is the array `defineConfig` returns). For each
  config: `esbuild.build({ absWorkingDir: <apps/runner>, entryPoints: config.entry, bundle: true, write: false,
  metafile: true, outdir: 'out', platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent',
  define: config.define, plugins: [...config.esbuildPlugins, externalPackagesExcept('@aom/shared')] })`, where the
  second plugin marks every bare specifier external except `@aom/shared` (and `@aom/shared/…`), so `@aom/shared`'s
  own graph is checked too.
- Assert every key of `metafile.inputs` starts with `src/`, `../../packages/`, `../../apps/` or a
  `review-benchmark-source-only:` namespace key. On failure, name the offending inputs and say why: "the Guildwise
  Cloud workspace installs only apps/* and packages/*; the runner release cannot read <file>".
- Negative control (shows the guard can see the problem, test-plan step 6): bundle `src/cli.ts` with the plugin
  **left out** and assert that some input starts with `../../benchmarks/`.
- Stub behaviour (AC2): bundle `src/review/benchmark/load.ts` with the plugin, write the output to the per-test temp
  dir as `.mjs`, `import()` it, and expect `loadReviewBenchmark()` to reject with `BENCHMARK_SOURCE_ONLY`.
- Source behaviour (AC3): import `../src/review/benchmark/load.ts` directly (vitest runs source) and expect
  `loadReviewBenchmark()` to resolve with functions `reviewBenchmarkRun`, `reviewBenchmarkCompare`, `askYes` and
  `realBenchmarkRuntime`.

`review-benchmark-set-imports.test.ts` stays as it is: it guards a different trap (the TypeScript compiler through
`validate.ts`).

### 5. Docs

- `benchmarks/review-defects/README.md` (~line 101-108): the command runs from a source checkout only
  (`pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark …`). A runner release or a built `dist/` prints
  "only available from a source checkout". Replace the `guildwise-runner review-benchmark` lines with the tsx form,
  or mark them as such.
- Update the comment at the top of `src/review/benchmark/set.ts`: "imported by path and bundled" is no longer true. It
  is loaded only from source through `source-entry.ts`, and the release build stubs it.
- The comment on `findDefaultSet` in `manifest.ts` ("also works from the bundled dist") can lose that clause.

### Files

| File | Change |
|---|---|
| `apps/runner/src/review/benchmark/source-entry.ts` | new, re-exports only |
| `apps/runner/src/review/benchmark/load.ts` | new, lazy loader and message |
| `apps/runner/src/review/benchmark/default-set.ts` | new, the constant |
| `apps/runner/src/review/benchmark/manifest.ts` | import and re-export `DEFAULT_SET`, comment |
| `apps/runner/src/review/benchmark/set.ts` | comment only |
| `apps/runner/src/cli.ts` | imports, two actions |
| `apps/runner/tsup.config.ts` | plugin and `esbuildPlugins` |
| `apps/runner/test/runner-bundle-inputs.test.ts` | new guard |
| `benchmarks/review-defects/README.md` | how to run |

No change in `scripts/runner-release.sh`, `scripts/package-runner.sh`, the release format, signing, CI workflows or
Guildwise-Cloud.

## Risks

- **The inline `type` import trap** (section 2). Covered by the guard.
- **Someone imports a benchmark module from elsewhere in the runner** (for example `classify.ts` from the PR-review
  path). If the import reaches `set.ts`, the guard fails with a clear message. `classify.ts`, `compare.ts`,
  `report.ts`, `fingerprint.ts` and `tee.ts` do not reach `set.ts` today and stay usable.
- **A built `dist/` in a worktree no longer runs the benchmark.** This is intended; the README says to use tsx.
- **The plugin filter is tied to the file names `load.ts` and `source-entry.ts`.** If they are renamed without
  updating the plugin, the guard fails (benchmarks inputs come back), so the breakage cannot be silent.
- **Cloud verification** needs the Cloud image build with the new core pin. That is outside this repository (AC5).

## Acceptance criteria → design

| AC | Met by |
|---|---|
| 1. `runner-release.sh` succeeds from a clean checkout under Cloud conditions | The release bundle resolves nothing under `benchmarks/` (stub plugin). The guard proves every input is under `apps/`, `packages/` or `node_modules`, the folders the Cloud workspace installs. Builder check: after `pnpm --filter @aom/runner build`, `grep -c benchmarks/review-defects apps/runner/dist/aom-runner.mjs` is 0 (esbuild writes a path comment per bundled module). A full `scripts/runner-release.sh dev` / Cloud `docker build` is left to the tester/DevOps (needs npm network and Docker) |
| 2. Packaged runner starts; `review-benchmark` gives a clear message | Normal commands are untouched. The stub makes `loadReviewBenchmark` throw `BENCHMARK_SOURCE_ONLY`, which the top-level catch prints before exiting 1. Covered by the stub test |
| 3. Works from a worktree; existing tests pass | tsx loads `source-entry.ts` from source. The review-benchmark tests import the benchmark modules directly and are unaffected. Covered by the source test; run `review-benchmark run --dry-run` from the repository root |
| 4. A check fails when the runner pulls in `benchmarks/` | `runner-bundle-inputs.test.ts` in the CI "Runner tests" job, with the negative control |
| 5. Cloud image scans on PR #25 pass after the next pin | Follows from AC1. Verified on the Cloud PR after the pin |

## Test plan for the builder (unit only)

`pnpm --filter @aom/runner test -- runner-bundle-inputs review-benchmark runner-release-scripts`,
`pnpm --filter @aom/review-benchmark test`, `pnpm --filter @aom/runner typecheck`, then
`pnpm --filter @aom/runner build` and the grep above. From the repository root, run
`pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --dry-run` (prints the plan and
calls no model) and
`node apps/runner/dist/aom-runner.mjs review-benchmark run --model sonnet --dry-run` (prints the source-only message
and exits 1). Left for the tester/DevOps: `scripts/runner-release.sh dev <out>` from a clean clone, and the Cloud
image build with the branch as `core/`.
