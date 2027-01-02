# APP-26: make the checks on development green again

Base: `development` at `4c5d2b653`. Module: `apps/runner` only.

## Question

The hosted checks "Typecheck and lint" and "Runner tests" have failed on `development` since `4c5d2b653`. There are three
parts:

1. The plain-words check refuses the word "runner" in the starter add message.
2. The first test in `apps/runner/test/dist.test.ts` counts import-looking text inside bundled starter files as imports.
3. The second test in `dist.test.ts` (pair, start, mock build shift) takes more than 30 s on `development` and about 10 s
   on `release/guildwise2.0`, and logs "first tool-folder check timed out after 60 s". Is this a real slow-down?

## Findings

### 1. The plain-words failure (this is what turns both hosted checks red)

`node scripts/check-plain-words.mjs` (the first half of `pnpm lint`) reports exactly one hit:

```
apps/runner/src/shifts/supervisor.ts:6719:16  "runner" -> use "the Guildwise app"
    no commit identity is set for this shift, so the runner cannot commit the starter
```

The same scan runs in `apps/runner/test/plain-words.test.ts` (`shifts/supervisor.ts` is in its file list), so
"Runner tests" fails for the same reason. Other checks, run on the base commit:

- `pnpm -C apps/runner typecheck` passes.
- `biome check .` has warnings only and no errors.

So the one message line is the only thing that turns both hosted checks red. No test asserts this message text today:
`starter-add-rpc.test.ts` never covers the "no identity" branch.

### 2. The dist import check counts text

After `pnpm -C apps/runner build`, `vitest run test/dist.test.ts` fails on the first test. It reports 14 "imports", all
of them relative paths: `./check-defaults.mjs`, `./build-web.mjs`, `./android-needs.mjs`, `./cap.mjs` ×2,
`./load.mjs` ×5, `../../scripts/*.mjs` ×3 and `./examples.mjs`.

They are lines inside template literals. The capacitor web-game starter files are embedded in the bundle as
``var BUILD_WEB = String.raw`import { ... } from 'node:fs'; ...` `` (from
`packages/shared/src/stacks/starters/capacitor-web-game/scripts.ts`). The regex
`/^import\s[^;]*?from\s*["']([^"']+)["']/gm` cannot tell code from string content.

I built a prototype and ran it against the real `dist/aom.mjs` (4.2 MB). It parses the bundle with **acorn** (already a
runtime dependency of the runner, used in `src/box/codex-exec-gate.ts`) and reads only the real module imports:

- Parse time: 342 ms; walk for `import()`: 55 ms.
- 88 real import/export-from statements, all node built-ins: `node:module`, `fs`, `http`, `path`, `url`, `crypto`,
  `os`, `zlib`, `child_process`, `stream`, `stream/promises`.
- No dynamic `import()` at all, and no false hits.
- `require("…")` calls in the bundle: only `process` and `buffer`, both built-ins. They are out of scope, but nothing
  there would fail either.

### 3. The slow second dist test is caused by the test set-up, not by a regression on development

**What the check does.** At `start`, `Runner.start()` (`src/runner.ts:2734`) creates `FirstToolCheck`, which runs
`treePins.checked(root)` for the Guildwise tool folder. That call runs `warmTree` (reading and hashing the content of
every file whose digest is not cached) and then a synchronous `rootTreeHash`. Every session start waits for it
(`supervisor.ts:3564`, at most 60 s).

**Why the test pays the full cost.** The test starts the bundled runner with the developer's real environment:

- `toolchainsRoot()` is `userInfo().homedir/.local/share/guildwise/toolchains`, the real tool folder of this computer.
  It is only replaced when `AOM_RUNNER_MOCK=1` **and** `AOM_RUNNER_TOOLCHAINS_ROOT` are set (`mockToolchainsRoot`).
  `--mock` on `pair` does not set the variable.
- The digest cache lives in `policyDir()` (`~/.config/aom-runner`) and is only loaded and saved when a policy key exists
  there (`DigestCache` constructor and `save()`). In a test or agent home there is no key, so **every run hashes the
  whole folder from scratch**. On a real, set-up runner the key exists and the cache survives restarts.

On this workstation the tool folder holds **127,097 entries and 7.46 GB** (Android SDKs, JDK, Python, DevOps tools).

**What differs between the branches.** APP-22 (`4c5d2b653`) did not touch the check: its `runner.ts` changes are about
starter add and package installs. The difference is commit `3b6ab061c`, "Let work shifts wait while the first tools
check keeps reading…" (GWP-928, 2027-01-01). It exists **only on `release/guildwise2.0`**: the branches have diverged
by 149 and 145 commits, and `WARM_CONCURRENCY` was never on `development`. That commit changes two things:

- `warmTree` now runs up to 8 file system calls at once (`limiter`, `WARM_CONCURRENCY = 8`); before, it read files one
  after another.
- Card, DevOps and release-prep shifts now wait while the check keeps reading (`waitWhileReading`, with an idle limit)
  instead of a fixed 60 s.

So `development` did not get slower. `release/guildwise2.0` got faster, and `development` has not received that change
yet.

#### Measured numbers (this workstation, 16 CPUs, 62 GB RAM, 2027-01-02)

The first table is the read of the real tool folder with an empty digest cache. It uses each branch's own
`tree-hash.ts`, run in turn from a copy outside the repository. "Cold" means the file pages were dropped from the OS
cache first (`posix_fadvise DONTNEED` on every file); "warm" means the pages were still in memory.

| Step | development | release/guildwise2.0 |
|---|---|---|
| First read, cold file cache | 41.2 s, 45.2 s, 44.6 s | 16.3 s, 16.6 s |
| First read, warm file cache | 11.4 s | 8.6 s, 9.7 s |
| Synchronous hash after the read | 0.6 s | 0.6 s |
| Second read with the digest cache kept (a set-up runner after a restart) | 1.9 s, 2.1 s, 2.4 s | 1.6 s, 1.7 s, 1.8 s |

The second table is the second dist test on `development` (after `pnpm -C apps/runner build`), run within minutes on the
same computer:

| Run | Test time |
|---|---|
| Unchanged (real tool folder, no policy key, warm file cache) | 27.5 s and 33.1 s |
| `AOM_RUNNER_MOCK=1` + `AOM_RUNNER_TOOLCHAINS_ROOT=<empty dir>` | 8.3 s |
| Same, plus `AOM_RUNNER_POLICY_DIR=<tmp dir>` | 8.2 s |

With a cold file cache the unchanged test needs more than 45 s for the check alone. That is past the test's own 30 s
`waitFor('shift.ended')`, and under load it passes the 60 s limit, which gives the logged timeout.

**Conclusion for part 3.** This is **not a slow-down after every restart**. A set-up runner keeps its digest cache, so
its first check after a restart is a metadata walk of about 2 s on both branches (1.9–2.4 s against 1.6–1.8 s). The
long read only happens when the digest cache is empty: the first start after setup, after tools are installed (new files
only), or whenever no policy key exists, as in the test. In that case `development` is about 2.7× slower than release
(45 s against 16.5 s). That gap is the release-only GWP-928 change, which reaches `development` with the next merge of
the release branch. It is not something APP-22 broke.

The dist test should not hash the developer's 7.5 GB tool folder and read or write their real `~/.config/aom-runner`.
Its purpose is pair, start and a mock build shift through the shim. Isolating it brings it to about 8 s, which meets the
"about 10 s" target without raising any time limit.

## Options compared

### Part 1

| Option | Verdict |
|---|---|
| "…so the Guildwise app cannot commit the starter" | **Chosen.** It is the word list's own replacement and keeps the same sentence shape. |
| "…so this computer cannot commit the starter" | Fine too, but the app is what commits. |
| "…so the starter cannot be committed" | Passive voice; it drops who acts. |
| Allowlist entry | Forbidden by the card. |

### Part 2

| Option | Verdict |
|---|---|
| Parse with acorn (already a dependency) and read `ImportDeclaration`, `ExportNamedDeclaration`/`ExportAllDeclaration` with a `source`, and `ImportExpression` | **Chosen.** It is exact and strict, takes 0.4 s, and needs no new package. |
| `ts.preProcessFile` (TypeScript scanner) | Would work, but also reports `require()` and is less obviously exact. |
| A smarter regex (skip template literals) | Fragile: it would need `${}` nesting and escape handling. |
| esbuild metafile (`outputs[…].imports`) | Accurate, but it changes the build config, which is out of scope. |

### Part 3

| Option | Verdict |
|---|---|
| Isolate the test: empty tool folder plus its own policy dir for the spawned runner | **Chosen.** It fixes the test artefact, stops the test from touching the developer's real settings, and gives 33 s → 8 s. |
| Cherry-pick the `warmTree` concurrency of `3b6ab061c` to `development` | Real gain for cold reads (45 s → 16.5 s), but it is a product change that arrives with the release merge anyway, and the card says "nothing else changes". It is left to the owner as a follow-up. |
| Raise the test time limit | Forbidden as the only change, and it would hide the set-up problem. |

## Design

### Part 1: `apps/runner/src/shifts/supervisor.ts` (line 6719, `starterAddRpc`)

```ts
if (!s.identity)
  return {
    ok: false,
    error: 'no commit identity is set for this shift, so the Guildwise app cannot commit the starter',
  } as IpcRpcResponse;
```

Change only this string. No changes to `plain-words`, `core-scope.ts` or `words.ts`.

Add one test to `apps/runner/test/starter-add-rpc.test.ts`: a builder shift with no `identity` gets
`ok: false`, an error containing `no commit identity is set for this shift`, and no match for `/\brunner\b/i`.
`addStarter` is not called. This covers the branch that no test reaches today.

### Part 2: a shared helper plus a unit test that runs without a build

New helper `apps/runner/test/bundle-imports.ts` (next to `helpers.ts` and `fixtures.ts`):

```ts
import { builtinModules } from 'node:module';
import { parse } from 'acorn';

/** The module specifiers a bundle really loads: static import/export-from and import(); never text inside strings. */
export function bundleImports(src: string): string[] {
  const ast = parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const out: string[] = [];
  for (const n of ast.body)
    if (
      (n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || n.type === 'ExportNamedDeclaration') &&
      n.source
    )
      out.push(String(n.source.value));
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const x = node as { type?: unknown; source?: { type: string; value?: unknown } };
    if (x.type === 'ImportExpression')
      out.push(x.source?.type === 'Literal' ? String(x.source.value) : '<import() of a computed name>');
    for (const v of Object.values(node))
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string') walk(v);
  };
  walk(ast);
  return out;
}

const builtins = new Set(builtinModules);
/** The imports a bundle needs beyond node's built-ins (relative chunks count: the bundle must stand alone). */
export const nonBuiltinImports = (src: string): string[] =>
  bundleImports(src).filter((sp) => !sp.startsWith('node:') && !builtins.has(sp));
```

Notes for the builder:

- Type the acorn nodes the way `codex-exec-gate.ts` does, or narrow them as above; `pnpm typecheck` must pass.
- A computed `import(x)` is reported as a failure on purpose, because it cannot be proven to be a built-in. The real
  bundle has none.
- Keep the current filter semantics: anything that is not a node built-in fails, including relative chunk paths, because
  the file is copied alone into an empty folder.

In `apps/runner/test/dist.test.ts`, the first test replaces the regex and its filter with
`expect(nonBuiltinImports(src)).toEqual([])`. Drop the `createRequire`/`require` lines only if nothing else in the file
uses them (the second test does not). The rest of the test (copy to a tmp dir, run `ledger search`) stays as it is.

New `apps/runner/test/bundle-imports.test.ts`. It is not skipped without a build, so hosted checks run it:

- **Strict:** each of `import { z } from 'zod';`, `export * from 'left-pad';`, `export { a } from 'some-pkg';`,
  `await import('some-pkg');` and `import(name)` returns that package (or the marker) from `nonBuiltinImports`.
  `import x from './chunk-ABC.mjs'` is reported too.
- **Passes:** a bundle with `import { readFileSync } from 'node:fs'; import { join } from 'path';` plus
  ``const T = String.raw`import { cap } from './cap.mjs';\nimport z from 'zod';\n`;``, a `'…'` string
  `"import y from 'yaml'"` and a comment `// import q from 'q'` returns `[]`. `bundleImports` returns exactly
  `['node:fs', 'path']`.

### Part 3: `apps/runner/test/dist.test.ts`, second test (test set-up only)

Give the spawned runner its own tool folder and policy folder, as the E2E host does (`e2e/combined/support/host.ts`
sets `AOM_RUNNER_POLICY_DIR` and `AOM_RUNNER_MOCK`):

```ts
// The first tool-folder check hashes the whole tool folder; the developer's real one (GBs, no digest cache without a
// policy key) made this test wait 30-60 s. This test is about pair/start/shift, so it gets an empty one.
const env = {
  AOM_RUNNER_MOCK: '1',
  AOM_RUNNER_TOOLCHAINS_ROOT: tmp(), // empty: the first check ends at once
  AOM_RUNNER_POLICY_DIR: tmp(), // never the developer's ~/.config/aom-runner
};
```

Pass `{ env }` to all four `execa` calls (`pair`, `repos add`, `start`; execa extends `process.env` by default). Leave the
30 s `waitFor` and the 60 s test limit **unchanged**. If the fresh policy dir turns out to block the mock shift (it did
not in my run: 8.2 s, passed), keep only the first two variables and say so in the handoff.

**No product change for part 3.** The product difference is the release-only commit `3b6ab061c` (GWP-928). It comes to
`development` with the release merge, and I filed a backlog suggestion so the owner can decide whether to bring it
earlier.

## Acceptance criteria mapped to the design

| Criterion | Where it is met |
|---|---|
| `pnpm typecheck` and `pnpm lint` pass | Part 1 removes the only plain-words hit. Biome has no errors on base. The typecheck of the new helper must be clean. |
| `plain-words.test.ts` passes, no "runner", no allowlist change | Part 1 changes one string only. |
| The message keeps its meaning | "no commit identity is set for this shift, so the Guildwise app cannot commit the starter", plus the new starter-add-rpc test. |
| After a build, both dist tests pass | Part 2 (first test) and part 3 (second test). |
| The first test reads only the real imports | Part 2 helper `nonBuiltinImports` (acorn AST, not text). |
| A new strict test: a real import fails, built-ins plus text pass | `bundle-imports.test.ts`. |
| Second test about 10 s, or a measured explanation; limit not raised only | 8.2–8.3 s isolated against 27.5–33.1 s before; the explanation and numbers are above; limits unchanged. |
| If the slow-down is real, no 60 s timeout | Not a real restart slow-down: a restart with a kept cache is about 2 s on both branches. See part 3. |
| Hosted checks green | Part 1 fixes both jobs. The dist tests are skipped in CI (no build) but run locally after a build. |
| Nothing else changes | Files touched: `supervisor.ts` (one string), `dist.test.ts`, new `test/bundle-imports.ts` and `test/bundle-imports.test.ts`, and one new case in `starter-add-rpc.test.ts`. |

## Risks

- **acorn version.** `ecmaVersion: 'latest'` must parse the bundle. It did with the installed 8.18.0, which is pinned
  exactly.
- **Parse cost.** About 0.4 s for 4.2 MB, which is negligible.
- **Test-only env.** `AOM_RUNNER_MOCK=1` in the spawned runner also forces the mock runtime, which `pair --mock`
  already enables, so behaviour is the same.
- **Verification for the builder.** Run `pnpm -C apps/runner build`, then
  `pnpm -C apps/runner exec vitest run test/dist.test.ts test/bundle-imports.test.ts test/plain-words.test.ts test/starter-add-rpc.test.ts test/supervisor.test.ts`,
  then `pnpm typecheck` and `pnpm lint`. Record the second dist test's time in the handoff.
