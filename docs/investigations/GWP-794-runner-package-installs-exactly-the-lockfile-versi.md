# GWP-794: the runner package installs exactly the lockfile versions and refuses a bundled Playwright without a Chromium checksum

## Question

A runner package built by `scripts/package-runner.sh` shipped playwright-core 1.66.1. The lockfile pins 1.65.0, and the
Chromium checksum table (`apps/runner/src/toolchain/pins.ts`) only knows 1.65. On a new Mac the PDF renderer could not be
installed ("no verified Chromium for this runner: Playwright 1.66.1 uses a Chromium build this runner version has no
checksum for"). How should packaging install exactly the lockfile tree, check it, and refuse a Playwright without
checksums?

## Findings

1. **Root cause** (`scripts/package-runner.sh` lines 94-106). The script writes a new stage `package.json` from
   `apps/runner/package.json` `dependencies` (dropping `@aom/shared`), then runs
   `npm install --omit=dev --ignore-scripts` in the stage folder. That install has no lockfile, so every range is resolved
   again against the registry:
   - `playwright-core: ^1.65.0` became 1.66.1;
   - the same holds for `commander`, `execa`, `picomatch`, `ws`, `zod` and every indirect dependency;
   - the `overrides` in `pnpm-workspace.yaml` are pnpm settings, so npm never sees them. For example
     `npm-run-path>unicorn-magic: ^0.4.1` was not applied, and the package could get unicorn-magic 0.3.0, the
     `ERR_PACKAGE_PATH_NOT_EXPORTED` version that override exists to avoid.
2. **`pnpm deploy` already gives the exact tree.** The server image uses it (`Dockerfile`:
   `pnpm --filter @aom/server deploy --prod /out/server`). I tried it on a clean copy of this commit (in scratch, pnpm 12.8.1):
   `pnpm --filter @aom/runner deploy --prod --frozen-lockfile --ignore-scripts --node-linker hoisted <dir>`
   - resolves 41 packages from the root `pnpm-lock.yaml`, with overrides applied (unicorn-magic 0.4.1, playwright-core 1.65.0);
   - gives a flat `node_modules` (no nested `node_modules`, no symlinks; `.bin` holds pnpm shell shims, not links), the same
     layout the npm install gave, so the runner's `createRequire('playwright-core/package.json')` and the installers'
     tree walks behave as before;
   - also copies the injected workspace package `node_modules/@aom/shared` (already bundled into `dist/`) and its
     dependencies `uuid` and `yaml`;
   - leaves three pnpm metadata files that contain the build machine's absolute paths:
     `node_modules/.modules.yaml`, `node_modules/.pnpm/` (holds `lock.yaml`) and
     `node_modules/.pnpm-workspace-state-v1.json`. Nothing else in the tree names the build path.
   - Without `--offline` and `--trust-lockfile` it runs the lockfile supply-chain check against the registry and passes.
     Keep that default: do not pass `--trust-lockfile`.
3. **`pnpm deploy --frozen-lockfile` does NOT detect a package.json/lockfile mismatch.** With
   `"playwright-core": "^1.66.0"` in `apps/runner/package.json` and the lockfile unchanged, deploy exits 0. It quietly
   writes the lockfile's versions into the deployed package.json (`"playwright-core": "1.65.0"`). So the mismatch needs
   its own step.
4. **`pnpm install --frozen-lockfile --lockfile-only` detects it and writes nothing.** It exits 1 with
   `ERR_PNPM_OUTDATED_LOCKFILE ... in importers["apps/runner"]: playwright-core (lockfile: ^1.65.0, manifest: ^1.66.0)`.
   On a matching tree it exits 0, writes no `node_modules` and runs the supply-chain check (needs the registry; packaging
   already needs network).
5. **Pinning playwright-core exactly also needs one lockfile line.** pnpm compares *specifiers*. With `"1.65.0"` in
   package.json and `specifier: ^1.65.0` in the lockfile, the frozen check fails
   (`playwright-core (lockfile: ^1.65.0, manifest: 1.65.0)`). So `pnpm-lock.yaml` line 302
   (`importers['apps/runner'].dependencies.playwright-core.specifier`) must become `1.65.0`. The resolved `version`
   stays 1.65.0, so no package changes. `apps/server` and `packages/video` keep `^1.65.0`: they are not part of the
   runner package, and the server image already installs through `pnpm deploy` from the lockfile.
6. **The lockfile is multi-document** (pnpm 11+). Document 1 holds the packageManager entry; document 2 holds
   `importers`, `packages` and `snapshots`. `@aom/shared` already exports `parseYamlDocumentsLimited` (used by
   `apps/runner/src/devops/dependency-install.ts`).
7. **The guard can reuse `chromiumBuildFor(version, platform, arch)`** (`apps/runner/src/toolchain/playwright.ts`). It
   returns `ok: true` only when the version maps to a revision (`revisionFor`, `x.y` or exact `x.y.z`) AND that build
   has a file for `<platform>-<arch>`. For 1.66.1 it returns `reason: 'version'`; for a system with no file it returns
   `reason: 'platform'`. Both count as missing for packaging.
8. **Supported systems.** The installer and the signed manifest support `linux-x64`, `linux-arm64`, `darwin-x64` and
   `darwin-arm64`: the keys of `scripts/node-runtime.json`, which `package-runner.sh` line 64 enforces, and the four
   entries of `PLAYWRIGHT_CHROMIUM.builds['1254']`.
9. **Who runs the script.**
   - `pnpm package:runner`;
   - `scripts/runner-release.sh dev` (core and cloud Dockerfiles);
   - `release.prepare` (`apps/runner/src/signing/release-prepare.ts`, in a fresh worktree, outside the sandbox).

   No GitHub workflow calls it (`.github/workflows` has no reference). Existing unit tests only run it with `--check`, or
   read its text: `runner-release-scripts.test.ts`, `graph-packaging.test.ts`, `runner-node.test.ts`, `runner-floor.test.ts`.
   The new steps must come after the `--check` exit, so those tests stay offline and fast.
10. **Running TypeScript from the script.** There is a precedent: `scripts/lint-installers.sh` runs
    `pnpm --filter @aom/server exec tsx scripts/render-installers.ts`. tsx is a root devDependency, and
    `apps/runner` `dev` already uses it.

## Options for the exact tree

| Option | Exact for direct + indirect | Overrides honoured | Effort / risk |
|---|---|---|---|
| A. `pnpm deploy --prod --frozen-lockfile --node-linker hoisted`, take its `node_modules` | yes (from the root lockfile) | yes | small. Same tool and precedent as the server image. Flat layout as today |
| B. Convert pnpm-lock.yaml to a package-lock.json, then `npm ci` | yes, if the converter is right | must be re-encoded | large. A hand-written converter to maintain (peer suffixes, aliases, integrity) |
| C. Keep `npm install`, write exact versions + npm `overrides` for every indirect package | no for packages that appear at two versions | partly | fragile |
| D. Copy from the workspace's installed `node_modules` | pnpm isolated layout: symlinks into `.pnpm` | yes | the shipped tree would be a symlink farm; harder to verify |

**Recommendation: A**, plus a frozen manifest check before it (finding 4) and our own fidelity check and Playwright guard
after it. npm is no longer needed for packaging.

## Design

### 1. `scripts/package-runner.sh`

Everything new goes after the `if [ "$CHECK_ONLY" = 1 ]` exit. Order:

```bash
# package.json and pnpm-lock.yaml must agree (every workspace importer); nothing is written
pnpm install --frozen-lockfile --lockfile-only --ignore-scripts \
  || { echo "package-runner: package.json and pnpm-lock.yaml disagree (see above): nothing was packaged. Update the lockfile with pnpm install, commit it, and package again." >&2; exit 1; }

AOM_RUNNER_BUILD_PUBKEY="$BUILD_PUBKEY" pnpm --filter @aom/runner build      # unchanged
... cp dist, README.md, THIRD_PARTY_NOTICES, admin ...                         # unchanged
... node -e stage package.json (deps minus @aom/shared) ...                    # unchanged

# the runtime dependencies exactly as the lockfile has them (direct and indirect); never resolved again
pnpm --filter @aom/runner deploy --prod --frozen-lockfile --ignore-scripts --node-linker hoisted "$STAGE/deploy"
mv "$STAGE/deploy/node_modules" "$PKG/node_modules"
# pnpm's own bookkeeping (it names this machine's paths) and the workspace package bundled into dist/
rm -rf "$PKG/node_modules/.pnpm" "$PKG/node_modules/.modules.yaml" "$PKG/node_modules/.pnpm-workspace-state-v1.json" \
       "$PKG/node_modules/@aom" "$STAGE/deploy"

# the packaged tree must be the lockfile's, and its playwright-core must have a pinned Chromium on every system
pnpm --filter @aom/runner exec tsx scripts/check-package.ts "$PKG" "$ROOT/pnpm-lock.yaml" \
  || { echo "package-runner: nothing was packaged" >&2; exit 1; }
```

- Remove the `(cd "$PKG" && npm install ...)` line.
- Update the header comment: "Requires: pnpm, node >= 22 and network access". The tgz contents list stays as it is.
- `set -e` plus the `trap 'rm -rf "$STAGE"'` mean a failing check leaves nothing in `$OUT`: the `tar` and manifest steps
  come later. That covers "Nothing is packaged".
- Keep the launcher generation, the `.cmd` files, the manifest step and the `@aom/shared` exclusion unchanged. Existing
  tests read the text of those lines.
- Optional, for accuracy: `apps/runner/src/policy/gate.ts` line 538 says "(it builds the runner: pnpm, npm)". It may
  become "(it builds the runner with pnpm)". No test matches those words (checked `policy-gate.test.ts` 460-465).

### 2. New module `apps/runner/src/signing/package-check.ts` (next to `release-prepare.ts`; pure, unit-testable)

```ts
/** The systems the installer and the signed manifest support (the keys of scripts/node-runtime.json). */
export const RUNNER_PACKAGE_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const;

export type PackageEntry = { name: string; version: string };          // version without the peer suffix

/** name@version of every package the lockfile installs for `importer`'s production dependencies, direct and indirect.
 *  Workspace links (`link:...`) are followed into their importer (their dependencies count), the workspace package
 *  itself is not listed (it is bundled into dist/). */
export function lockfileRuntimeTree(lockText: string, importer = 'apps/runner'): Map<string, PackageEntry>;

/** Direct dependencies of `importer` whose package.json specifier differs from the lockfile's `specifier`. */
export function specifierDrift(lockText: string, importer: string, manifest: { dependencies?: Record<string,string> }):
  { name: string; lockfile: string; manifest: string }[];

/** name@version of every package under `<dir>/node_modules`, nested node_modules included (lstat, never follows). */
export function packagedTree(dir: string): { packages: Map<string, PackageEntry>; problems: string[] };

/** Differences, as plain lines: "<name>: the lockfile has <v>, the package has <w>", "<name>@<v> is in the package but not
 *  in the lockfile", "<name>@<v> is in the lockfile but missing from the package". Empty: identical. */
export function compareTrees(expected: Map<string, PackageEntry>, found: Map<string, PackageEntry>): string[];

/** Every supported system must have a verified Chromium for this playwright-core version. null when it does. */
export function bundledPlaywrightProblem(version: string,
  platforms: readonly string[] = RUNNER_PACKAGE_PLATFORMS): string | null;
```

Rules for the builder:

- **Lockfile parsing.**
  - `parseYamlDocumentsLimited(text)` from `@aom/shared`; use the document that has `importers`.
  - Start from `importers[importer].dependencies` and `.optionalDependencies`; ignore `devDependencies`.
  - An entry is `{ specifier, version }`. A `version` starting with `link:` is a workspace package: resolve it against
    the importer's folder with `path.posix`, for example `link:../../packages/shared` from `apps/runner` gives
    `packages/shared`, then recurse into that importer.
  - Otherwise the snapshot key is `${name}@${version}` (e.g. `ai@7.0.164(zod@4.6.7)`). Walk
    `snapshots[key].dependencies` and `.optionalDependencies` (map name to version, with peer suffix) breadth-first,
    with a visited set.
  - The plain version is `version.split('(')[0]`.
  - An aliased entry (`version` of the form `<other-name>@<x.y.z>`) lists the real name. Anything else this parser does
    not understand (`file:`, `git`, a URL, a missing snapshot) is an error naming the entry: fail closed, never skip it.
- **Packaged tree.**
  - Walk `node_modules` with `lstatSync`. Skip entries that start with `.` (`.bin`). For an `@scope` folder, list
    inside it.
  - For each package folder, read `package.json` `name` and `version`, then recurse into its own `node_modules`.
  - A symlink, a folder whose `package.json` `name` does not match its path, or an unreadable `package.json` is a
    *problem* (a failure).
  - The comparison uses the set of `name@version`, so a version installed twice (hoisted plus nested) is fine. Group the
    messages by name so a different version reads as "expected / found" rather than as one missing and one extra.
- **Optional dependencies.** The runner tree has none that depend on the platform (checked: no `os`/`cpu` in the
  deployed lockfile). Treat a missing optional package as missing, which fails closed. One tgz serves all four systems,
  so a platform-only optional dependency would be wrong for the package anyway.
- **Playwright guard.**
  - For each `<platform>-<arch>`, call `chromiumBuildFor(version, platform, arch)`. Collect every system where
    `ok` is false, whatever the reason.
  - Message, plain words, one line. Map system names to Linux x64, Linux arm64, macOS x64 and macOS arm64:
    `the bundled Playwright (playwright-core 1.66.1) has no verified Chromium checksum in apps/runner/src/toolchain/pins.ts
    for Linux x64, Linux arm64, macOS x64 and macOS arm64, so the PDF renderer could not be installed there. Pin
    playwright-core in apps/runner/package.json and pnpm-lock.yaml to a version the table knows (1.65), or add
    owner-approved checksums for this version.`
  - The known versions come from `Object.keys(PLAYWRIGHT_CHROMIUM.versions)`.
  - It is always an error: no warning mode and no flag to skip it.

### 3. New CLI `apps/runner/scripts/check-package.ts` (run with tsx by the packaging script)

`check-package.ts <packageDir> <pnpm-lock.yaml>`:

1. Read the lockfile.
2. `specifierDrift(lock, 'apps/runner', apps/runner/package.json)`. This is a second guard next to pnpm's own check,
   with our message: `package.json asks playwright-core ^1.66.0, pnpm-lock.yaml was written for ^1.65.0 (1.65.0)`.
3. `compareTrees(lockfileRuntimeTree(lock), packagedTree(packageDir).packages)` plus the walk's `problems`.
4. Read `<packageDir>/node_modules/playwright-core/package.json` `version`, i.e. what is actually bundled, NOT
   `runnerPlaywrightVersion()`, which resolves from the source tree. A missing playwright-core is a failure.
5. `bundledPlaywrightProblem(version)`.
6. Print every problem on stderr, each line prefixed `package-runner: `. Exit 1 if there is any problem, else print
   `package-runner: node_modules matches pnpm-lock.yaml (<n> packages); playwright-core <v> has a verified Chromium for linux-x64, linux-arm64, darwin-x64, darwin-arm64`
   and exit 0.

Keep the CLI thin; all logic is in the module so vitest covers it.

### 4. `apps/runner/package.json` and `pnpm-lock.yaml`

- `apps/runner/package.json` line 29: `"playwright-core": "1.65.0"`.
- `pnpm-lock.yaml` line 302, `importers['apps/runner']` playwright-core: `specifier: 1.65.0`. The `version` stays
  `1.65.0`; nothing else changes.
- Verify with `pnpm install --frozen-lockfile --lockfile-only` (exit 0).
- Do not use `pnpm add`: the builder shell cannot write these files. Edit the two lines with the Edit tool if it is
  allowed. If not, `aom devops` makes exactly these two edits. A `pnpm add` at the root would change the root manifest.
- Ledger GWP-303: a lockfile change can make the hand-off checks' own pnpm reinstall. If lint or typecheck then fail with
  "not found", ask DevOps for a clean frozen install of the worktree.

### 5. Tests: new `apps/runner/test/runner-package-check.test.ts` (next to `toolchain-playwright-pins.test.ts`)

Lockfile fidelity, with a small inline pnpm lockfile fixture (two documents, importer `apps/runner` with a direct `a`, an
indirect `b` through `a`, a peer-suffixed entry, a `link:` to `packages/shared` with dependency `c`) and a
`node_modules` tree written under `tmp()`:

1. The matching tree passes (`compareTrees` gives `[]`, no problems).
2. Direct drift: `a` at another version fails; the message names `a`, the lockfile version and the found version.
3. Indirect drift: `b` at another version fails with the same format.
4. An extra package, a missing package, and a symlinked package folder each fail.
5. `@aom/shared` itself is not expected; `c` (its dependency) is.
6. `specifierDrift`: package.json `^2.0.0` against lockfile `^1.0.0` names the package and both values; equal
   specifiers give `[]`.
7. An unsupported lockfile entry (`file:` or a missing snapshot) throws a message naming it (fail closed).

On the real repository:

8. `lockfileRuntimeTree(read('pnpm-lock.yaml'))` contains `playwright-core@1.65.0` and no `@aom/*`.
9. `apps/runner/package.json` `playwright-core` is an exact version (`/^\d+\.\d+\.\d+$/`), equal to
   `importers['apps/runner']` version and specifier (AC 4).
10. `RUNNER_PACKAGE_PLATFORMS` equals the sorted keys of `scripts/node-runtime.json`.

Playwright guard:

11. `bundledPlaywrightProblem('1.65.0')` is `null`.
12. `bundledPlaywrightProblem('1.66.1')` contains `1.66.1`, `Linux x64`, `Linux arm64`, `macOS x64`, `macOS arm64` and
    `pins.ts`.
13. A system the table has no file for (call it with `['win32-x64']`) fails and names it.

Script text (like the existing `runner-release-scripts.test.ts` checks):

14. `package-runner.sh` contains `install --frozen-lockfile --lockfile-only`, `deploy --prod --frozen-lockfile`,
    `--node-linker hoisted`, `scripts/check-package.ts`, and no `npm install`. The check-package call comes before the
    `tar -C "$STAGE"` line.

Optional, if cheap: a CLI test that runs `check-package.ts` through tsx on a fixture package folder and expects exit 1
with `package-runner:` lines. It is skipped if tsx cannot be resolved.

Run `pnpm --filter @aom/runner exec vitest run test/runner-package-check.test.ts test/toolchain-playwright-pins.test.ts test/runner-release-scripts.test.ts test/graph-packaging.test.ts test/runner-node.test.ts test/runner-floor.test.ts`
with the hang limit.

### 6. Packaging run (tester / QA, not a unit test)

1. `scripts/package-runner.sh --no-node-runtime --out <tmp>` on a clean checkout (network needed). Expect:
   - `node_modules/playwright-core/package.json` in the tgz is 1.65.0;
   - the check line prints the package count;
   - no `.modules.yaml`, `.pnpm` or `@aom` in the tgz.
2. Set `"playwright-core": "^1.66.0"` without updating the lockfile. Packaging fails at the frozen check, the message
   names playwright-core and both specifiers, and no tgz is written.
3. Fresh Linux VM and fresh Mac: install the package, the PDF renderer installs (no "no verified Chromium"), and a PDF
   copy is produced (AC 5).

## Acceptance criteria mapping

| AC | Design |
|---|---|
| 1. Package has exactly the lockfile versions, direct and indirect; a check compares and passes | `pnpm deploy --frozen-lockfile` from the root lockfile (§1); `check-package.ts` `compareTrees` (§2, §3); tests 1, 8 |
| 2. package.json vs lockfile disagreement, or a tree drift, fails naming the package and both versions; nothing packaged | `pnpm install --frozen-lockfile --lockfile-only` before the build; `specifierDrift` and `compareTrees` messages; fails before `tar` (§1); tests 2-7, 14 |
| 3. Bundled playwright-core without checksum for any supported system fails, naming the version and systems | `bundledPlaywrightProblem` on the bundled version, the four systems, always an error (§2); tests 11-13 |
| 4. apps/runner/package.json pins playwright-core exactly | §4; test 9 |
| 5. Fresh Linux and Mac install the PDF renderer and produce PDFs | follows from 1-4 (1.65.0 has all four pins); manual QA §6.3 |
| 6. Tests cover fidelity (match/drift) and the guard (known/unknown) | §5 |

The owner's point 4 ("Fix it now?" only when it can work) is GWP-795, not this card.

## Risks

- **pnpm version.** Tested with pnpm 12.8.1. CI and the core image use `packageManager` 12.30.1. Builder: confirm
  `--node-linker hoisted` on `deploy` with the local pnpm. If a later pnpm rejects the flag, use
  `--config.node-linker=hoisted`.
- **Cloud dev image** (`RUNNER_RELEASE=dev`, core as a submodule). The script runs pnpm from `core/`. `deploy` reads
  `core/pnpm-lock.yaml`, which is right. `pnpm --filter @aom/runner exec tsx` needs a tsx on the PATH that pnpm builds;
  the runner's `dev` script relies on the same. If the tester finds tsx unresolved there, the fix is to add `tsx` to
  `apps/runner` devDependencies (another lockfile change). Do not fall back to skipping the check.
- **Package contents change slightly.** `uuid` and `yaml` (dependencies of the bundled `@aom/shared`) are now shipped,
  unused, a few hundred KB. `.bin` holds pnpm shims instead of npm symlinks; the runner does not use them.
- **The supply-chain check needs the registry.** That is the same as today: packaging already needed network for npm.
- **GWP-795 (same group)** changes `chromiumBuildFor`'s message and `runnerChromiumStatus`. This card only uses
  `chromiumBuildFor(...).ok` and writes its own message, so the two do not conflict.
- **Constraints kept.**
  - No checksum added or changed in `pins.ts`.
  - Chromium download verification is untouched.
  - The guard is an error, never a warning.
  - The package stays installable offline: `node_modules` ships inside the tgz as before.
