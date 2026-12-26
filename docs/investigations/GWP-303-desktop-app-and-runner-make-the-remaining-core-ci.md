# Desktop app and runner: make the remaining core CI jobs pass

## Question

Core CI run 50323710323 still has three failing jobs: Runner tests, Desktop app (ubuntu-24.04) and Desktop app (windows-2025). What causes each failure, and what is the smallest fix that makes every job pass without removing, skipping or loosening tests (apart from a Linux-only test skipped on Windows with a stated reason)?

## Findings

### 1. Runner tests: `ERR_PACKAGE_PATH_NOT_EXPORTED` in unicorn-magic

Dependency chain (pnpm-lock.yaml): `apps/runner` → `execa@10.2.1` → `npm-run-path@6.0.0` → `unicorn-magic@0.3.0`.

`unicorn-magic@0.3.0` declares only `import` targets in its `exports`:

```json
"exports": {
  "node":    { "types": "./node.d.ts",    "import": "./node.js" },
  "default": { "types": "./default.d.ts", "import": "./default.js" }
}
```

So an ESM `import` resolves, but a `require()` resolution (conditions `require`, `node`, `default`) matches nothing, and Node throws `No "exports" main defined in .../npm-run-path@6.0.0/node_modules/unicorn-magic/package.json`, which is the CI error.

Plain Node 22.23 never hits this: `require('execa')` loads it as ESM through native require(esm), and the inner imports keep the `import` condition. The problem appears when runner code is loaded as **CommonJS under tsx**. tsx's CJS loader turns ESM files in node_modules into CJS, so npm-run-path's `import … from 'unicorn-magic'` becomes a `require('unicorn-magic')`. Reproduced in a scratch directory on this workstation:

```
# t.cts: require(<worktree>/apps/runner/src/aom/aom-cli.ts)   (or createRequire(...)('execa'))
node --import tsx t.cts
→ Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: No "exports" main defined in
  .../node_modules/.pnpm/npm-run-path@6.0.0/node_modules/unicorn-magic/package.json
```

The runner starts its own scripts from source through tsx (`src/shims.ts` `selfCommand`), and a Node started with a preload inside the sandbox treats a `.ts` file as CommonJS when it cannot read a `"type": "module"` package.json (see the comment at `src/adapters/claude-code.ts:282-288` about the empty package.json mount). The test that crashes in CI is one of the **bubblewrap-gated** runner tests. Evidence:
- `vitest list` loads all 626 runner test files on this workstation without an error.
- `bwrap` cannot create a namespace in the agent shell ("No permissions to create a new namespace"), so every bwrap-gated test skips here. CI installs bubblewrap and enables unprivileged user namespaces, so those tests run there.

The CI log names the exact file. I could not read it from here: api.github.com is not reachable from the sandbox. **The builder must take the file name from the run 50323710323 log (Runner tests job) for the PR description**, or ask with `aom question --topic tests` if they cannot see the log.

The dependency upgrade did not change the chain itself. execa 10.2.1 and unicorn-magic 0.3.0 have been in the lockfile since 2026-11-10, and commit 4f7e78f68 does not touch them. A later runner change (329 runner commits since the last green run on 2026-12-03) added a path that loads this chain as CJS under tsx. The dependency fix removes the failure whichever path triggers it.

**The fix:** unicorn-magic 0.4.1 (published 2026-09-24, engines `node >=20`) uses `default` targets:

```json
"exports": {
  ".":      { "node": { "types": "./node.d.ts", "default": "./node.js" },
              "default": { "types": "./default.d.ts", "default": "./default.js" } },
  "./node": { "types": "./node.d.ts", "default": "./node.js" }
}
```

Its `node.js` is **byte-identical** to 0.3.0's (`diff` is empty), so `toPath` and `traversePathUp`, the only things npm-run-path uses, behave the same. Verified in a scratch copy: `require('npm-run-path')` under `node --import tsx` works with unicorn-magic 0.4.1 and fails with 0.3.0. npm-run-path 6.0.0 is still the latest npm-run-path, and execa 10.2.1 is still the latest execa, so no upstream release fixes this. npm-run-path is the only package that depends on unicorn-magic in the lockfile.

### 2. Desktop app (Ubuntu): "Please specify project homepage"

`app-builder-lib/out/targets/FpmTarget.js` (`computeFpmMetaInfoOptions`, used by the deb and rpm targets) fails when `appInfo.computePackageUrl()` returns nothing. That URL comes from `homepage` in the app's package.json (or a GitHub `repository`). `apps/desktop/package.json` has neither.

The same function takes the maintainer from `linux.maintainer` and otherwise from `author` (which then needs an `email`). `electron-builder.yml` sets `linux.maintainer: Guildwise`, so the build does not fail on the author today, but the deb/rpm `Maintainer`/`Vendor` fields carry a bare "Guildwise" with no address. Debian policy wants `Name <email>`.

Publisher identity already used in the repo:
- Product URL: `https://guildwisehq.com` (README.md, TRADEMARKS.md).
- Publisher name: `Guildwise` (`productName`, `linux.maintainer`, the protocol name in electron-builder.yml).
- Public address: `support@guildwisehq.com`. The owner named it as the support address in `docs/design/support-mail-from.md`, and it is the example in `apps/server/src/config.ts`. No other publisher address exists in the repo, and NOTICE names a person, which should not go into package metadata.

### 3. Desktop app (Windows): five failing tests

`.gitattributes` has no `eol` rule, and GitHub's Windows runners check out with `core.autocrlf=true`. Every text file on Windows therefore has CRLF line endings.

- `release.test.ts` › "the Linux package name" › "is the name the updater queries and root checks, for both deb and rpm": `section()` reads electron-builder.yml and splits on `'\n'`. The lines keep a trailing `\r`, so `lines.indexOf('deb:')` is -1, `section` returns `[]`, and `toContain('  packageName: guildwise')` fails. This is test-only: electron-builder reads YAML with either line ending.
- `release.test.ts` › "the desktop release workflow" › "fails a signed Windows build loudly when the Azure sign-in is not set up": the regex `/^- name: Check the Azure sign-in for signing\n\s+if: …/` fails on `…signing\r\n`, and `wf.indexOf('- name: Package (signed)\n')` is -1, so `toBeLessThan(-1)` fails. This is **not a product bug**: the guard step is in `.github/workflows/desktop-release.yml`, which GitHub parses the same way whatever the line endings. The other tests in that describe use `toContain` or line-local regexes without `\n`, and they pass on CRLF today.
- `update.test.ts` › "the root-side Linux install" (three tests): `runInstall` writes `#!/bin/sh` stubs (mktemp, dpkg-deb, rpm, apt-get, dnf), builds `PATH` with `:`, and spawns `linuxApply(...).command`, which is `/bin/sh -c LINUX_INSTALL_SCRIPT`. On Windows there is no `/bin/sh` and the stubs cannot run, so `status` is null. The product never uses this path on Windows: `linuxApply` is only chosen for `deb`/`rpm` kinds, and `defaultKind('win32')` is `nsis`. This is a genuinely Linux-only (POSIX shell) path. It passes on macOS today, so it must keep running there.

The product functions named in the card (`gate.ts linuxPackageNameCommand`, `apply.ts detectLinuxPackage`, `updater.ts`) are not involved in any of the five failures, so no product code changes.

## Options compared

| Failure | Option | Verdict |
|---|---|---|
| 1 | pnpm override `npm-run-path>unicorn-magic: ^0.4.1` | **Chosen.** Smallest change, scoped to the one parent, runtime code identical. |
| 1 | override `unicorn-magic@<0.4: ^0.4.1` (any parent) | Same effect today; less targeted. |
| 1 | Downgrade execa to 9.x | Rolls back part of the upgrade; execa 9 has the same unicorn-magic family; refused by the constraints. |
| 1 | Change how the test or the runner loads code (avoid CJS under tsx) | Not a dependency fix (the acceptance criteria ask for one). May be worth a follow-up, see Risks. |
| 2 | `homepage` + `author` in apps/desktop/package.json | **Chosen** (what the card asks). |
| 2 | `linux.maintainer` → `Guildwise <support@guildwisehq.com>` or remove it | Remove it so `author` is the only source (recommended). Keeping the explicit line also works but duplicates the address. |
| 3 (release.test.ts) | Normalise CRLF→LF where the file is read in the test | **Chosen.** Content assertions stay identical; no-op on Linux/macOS. |
| 3 (release.test.ts) | `.gitattributes` `*.yml text eol=lf` | Changes Windows checkouts repo-wide to fix a test; rejected for this card. |
| 3 (update.test.ts) | Skip on win32 with a reason (vitest `ctx.skip(condition, note)`) | **Chosen.** Linux-only path; still runs on Linux and macOS. |
| 3 (update.test.ts) | Port the stubs to Windows | Impossible: the code under test is a POSIX shell script that root runs on Linux. |

## Design

### Change 1: pnpm override (pnpm-workspace.yaml, pnpm-lock.yaml)

Add this to the `overrides:` block in `pnpm-workspace.yaml`, next to the other transitive fixes:

```yaml
  # npm-run-path 6 (under execa 10) asks for unicorn-magic ^0.3.0, whose exports have only `import` targets: a runner
  # script that tsx loads as CommonJS fails with ERR_PACKAGE_PATH_NOT_EXPORTED. 0.4.1 has the same code with `default` targets.
  'npm-run-path>unicorn-magic': '^0.4.1'
```

Then regenerate the lockfile. The builder's shell cannot write the lockfile or node_modules, so run `aom devops install pnpm` after editing pnpm-workspace.yaml. Check the result:
- pnpm-lock.yaml `overrides:` lists the entry.
- The `npm-run-path@6.0.0` snapshot has `unicorn-magic: 0.4.1`.
- `unicorn-magic@0.3.0` is gone.
- `pnpm why unicorn-magic` shows only 0.4.1.
- `pnpm audit --audit-level low` stays clean, because the Dependency audit job must stay green.

Local check that works in the sandbox (no bwrap needed). Write a `.cts` file under `$TMPDIR` that does `require('<worktree>/apps/runner/src/aom/aom-cli.ts')` and run `node --import tsx <file> --help`. Before the fix it prints `ERR_PACKAGE_PATH_NOT_EXPORTED`; after the fix that error is gone. The script may still fail later for unrelated sandbox reasons, but not with this code.

### Change 2: desktop package metadata (apps/desktop/package.json, electron-builder.yml)

```json
  "description": "...",
  "homepage": "https://guildwisehq.com",
  "author": { "name": "Guildwise", "email": "support@guildwisehq.com" },
```

In `apps/desktop/electron-builder.yml`, remove `maintainer: Guildwise` from `linux:`. Without it electron-builder writes `Guildwise <support@guildwisehq.com>` as Maintainer and Vendor of the deb and rpm. Keep every other key; the `deb`/`rpm` `packageName: guildwise` lines are what release.test.ts checks.

Local check on Linux: `pnpm --filter @aom/desktop build` then `CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @aom/desktop package`. Then check:
- `dpkg-deb -f release/guildwise_*.deb Package Maintainer Homepage` prints `guildwise`, `Guildwise <support@guildwisehq.com>` and `https://guildwisehq.com`.
- If rpm is installed, `rpm -qp --qf '%{NAME} %{URL}\n' release/*.rpm`.

If packaging cannot run in the sandbox, say so in the handoff and leave it to CI.

### Change 3: Windows-aware tests (apps/desktop/test only)

`release.test.ts`:
- In `section()`, read with `readFileSync(...).replace(/\r\n/g, '\n').split('\n')`.
- In `describe('the desktop release workflow')`, read with `const wf = readFileSync(...).replace(/\r\n/g, '\n');`.
- Every expectation, regex and string stays exactly as it is. A small helper (`const readText = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')`) with a one-line comment ("a Windows checkout has CRLF line endings") is fine. Using it for the ci.yml read as well is optional.

`update.test.ts`, `describe('the root-side Linux install')`: skip the three tests only on win32, with the reason in the code **and** in the test report:

```ts
/** The install script is a POSIX shell script root runs on Linux; the stubs are #!/bin/sh. */
const LINUX_ONLY = 'root-side Linux install: runs /bin/sh with POSIX stub tools; not on Windows';
...
it('installs the copy root checked ...', ({ skip }) => {
  skip(process.platform === 'win32', LINUX_ONLY);
  ...unchanged...
});
```

This uses the same first line in each of the three tests. vitest 4.1.12 `TestContext.skip(condition: boolean, note?: string)` is available. `describe.skipIf(process.platform === 'win32')` with the comment is an acceptable alternative, but it does not print the reason in the Windows log, so prefer `skip(…, note)`. Do **not** use `runIf(linux)`: macOS runs these tests today and must keep running them.

### Pull request description

List the three root causes, as above:
1. unicorn-magic 0.3.0 `import`-only exports, hit when tsx loads runner code as CommonJS.
2. No `homepage` (and no author e-mail) for electron-builder's FPM targets.
3. CRLF checkout on Windows, plus a POSIX-only install test.

Also name the runner test file from the CI log.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| Every core CI job green on PR #36 | Changes 1–3. No workflow, matrix or job change. |
| Crashing runner file loads and passes; fix is a dependency change in package.json/pnpm-lock.yaml | Change 1: override in pnpm-workspace.yaml (where this repo keeps all its overrides) plus the lockfile. No import or test removed. |
| `homepage` and `author` set; Ubuntu .deb builds | Change 2. |
| Five Windows tests pass or are skipped with a reason | release.test.ts ×2 pass after normalising CRLF. update.test.ts ×3 call `skip(win32, LINUX_ONLY)`. |
| On Linux all five still run with assertions as strict | Normalising is a no-op on LF files. The skip condition is false on Linux and macOS. No assertion changes. |
| No test removed or other skip | Only the three win32 skips. |
| PR description lists root causes and the runner test file | See "Pull request description" above. The file name comes from the CI log. |

## Risks

- **Runner test file name.** It cannot be found locally (bwrap is unavailable in the sandbox, so the test skips). It is in the CI log. The override fixes the resolution for every loader, so the fix does not depend on the name.
- **Why runner code is loaded as CJS under tsx in that test** (probably a `.ts` run from source where the package.json is not visible) is not proven. If CI still fails after the override with a different error from the same test, that is a separate defect in how the test or the runner starts its scripts. Raise it as a follow-up; do not widen this card.
- **Audit and minimum release age.** unicorn-magic 0.4.1 is about three months old and has no known advisories. Confirm with `pnpm audit`.
- **Author on Windows and macOS.** `author.name` becomes the NSIS publisher text and the exe's CompanyName ("Guildwise"). Authenticode signing and the update gate compare the certificate's publisher (`WIN_PUBLISHER_NAME`), not package.json, so signing behaviour does not change. macOS is unaffected.
- **E-mail choice.** `support@guildwisehq.com` is the only public product address in the repo. If the owner prefers another one, it is a one-line change.

No E2E spec changes are needed.
