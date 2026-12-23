# GWP-552: pin pnpm 12.10.0 or later everywhere in GuildwiseHQ (GHSA-jg5c-8mvg-5wph)

Design, 2026-12-23. Base commit `e70fda45d`.

## Question

The core CI job "Dependency audit" (`pnpm audit --audit-level low`, `.github/workflows/ci.yml:62-63`) fails on one critical
advisory: pnpm `>=12.0.0 <12.10.0` (GHSA-jg5c-8mvg-5wph, global-virtual-store escape through a crafted dependency version,
CVSS 10). The repository pins pnpm 12.8.1. Which pins must move, to which version, and how do we regenerate the lockfile
without changing the dependency graph?

## Findings

### 1. Where the audit finding comes from

Reproduced in a scratch copy of the manifests with the workstation pnpm (12.8.1):

```
pnpm audit --audit-level low
  critical  pnpm v12 global-virtual-store escape ...
  Vulnerable versions  >=12.0.0 <12.10.0     Patched versions  >=12.10.0
  Paths                packageManagerDependencies>pnpm
1 vulnerabilities found  Severity: 1 critical
```

The path is `packageManagerDependencies>pnpm`: the finding comes from the **first YAML document of `pnpm-lock.yaml`**
(lines 1-157). pnpm 12 records the `packageManager` version there, together with its `@pnpm/exe.*` platform binaries.
None of the project's real dependencies are involved. Bumping `packageManager` and regenerating that document is the
complete fix for the audit job.

### 2. Every pnpm pin in the repository

`git grep` for `12.8.1`, `pnpm@`, `install -g pnpm`, `corepack prepare|use`, `action-setup ... version:` across the
tree (excluding `docs/investigations/` and `CHANGELOG.md`, which are history):

| Place | What it is | Action |
|---|---|---|
| `package.json:6` `"packageManager": "pnpm@12.8.1"` | **The pin.** CI, corepack and the runner all read it | change to `pnpm@12.30.1` |
| `pnpm-lock.yaml:1-157` (first document) | pnpm's own resolution of the pin (`packageManagerDependencies`) | regenerate with pnpm 12.30.1 |
| `Dockerfile:27` `RUN npm install -g pnpm@12.8.1` | the image build stage's pnpm | install the version that `package.json` names (see design) |
| `CONTRIBUTING.md:27` | contributor docs naming 12.8.1 and `npm install -g pnpm@12.8.1` | change to 12.30.1 |
| `.github/workflows/ci.yml` (6 jobs) and `desktop-release.yml:85,179,253` | `pnpm/action-setup@73e4699… # v6.1.1` **without** a `version:` input | none: the action reads `packageManager`. Do not add a `version:` input |
| `packages/shared/test/fixtures/ci-import/ci.yml` | a test fixture copy of ci.yml, no version input | none |

There is no per-package `packageManager` or `engines.pnpm` (only the root has `packageManager`; the root `engines` has only `node`).
There is no `.npmrc`, `.tool-versions`, devcontainer or other Dockerfile that installs pnpm (`media/Dockerfile`, the test
fixture Dockerfiles and the compose files do not). No install or bootstrap script in `scripts/` pins pnpm.

**Strings that are not pins (leave them):**

- `apps/runner/test/check-detect.test.ts:21`, `env-plan.test.ts:52-101`, `readiness.test.ts:78-179`,
  `toolchain-ensure.test.ts:701-736`, `apps/server/test/installer-easy-setup.test.ts:145-202`: fixture values the tests
  write into their own temporary `package.json` files or use as sample runner output. None of them reads the repository's
  pin, and none installs anything. They follow the runner's workstation pin, which GWP-553 owns. Changing them here would
  only overlap with GWP-553.
- `docs/RUNNER.md:1281`: sample `doctor` output. `e2e/README.md:11`: names the workstation toolchain folder `pnpm-12.8.1`
  (an E2E path; builders do not edit it). Both describe the workstation, which GWP-553 changes.
- Older pnpm versions in tests (`pnpm@9.0.0`, `pnpm@9.12.0`, `10.0.0`, `10.12.1`) are detection fixtures, not pins.

A check confirmed that no test or source file reads the repository's own root `package.json` pin or lockfile header.

### 3. Which version

npm registry, 2026-12-23: `latest-12` = **12.30.1** (published 2026-12-17). The first fixed releases are 12.10.0/12.10.1
(2026-10-06). The advisory bulk endpoint (the one `pnpm audit` uses) returns GHSA-jg5c-8mvg-5wph for 12.8.1 only. It returns
**nothing** for 12.10.0, 12.10.1, 12.29.0, 12.30.0 or 12.30.1, or for the `@pnpm/exe.*` 12.30.1 packages. The 12.30.1
tarball's sha512 matches the registry's `dist.integrity`.

The card asks for "the newest 12.x patch that is at least 12.10.0", so we take **12.30.1**. It is 6 days old, past the
default one-day `minimumReleaseAge`. The lockfile check below reports "Lockfile passes supply-chain policies".

### 4. Lockfile regeneration was tested

In a scratch copy (all 10 workspace `package.json` files, `pnpm-workspace.yaml`, `patches/`, `pnpm-lock.yaml`), with
`packageManager` set to `pnpm@12.30.1`:

1. **Old lockfile + new pin, `pnpm install --frozen-lockfile`** → fails:
   `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE: Cannot update packageManagerDependencies with "frozen-lockfile"
   because the lockfile is not up to date`. **The `package.json` bump without the lockfile breaks every CI install job.**
   Both files must change in the same commit.
2. **`pnpm install --lockfile-only --ignore-scripts` with pnpm 12.30.1** → "Done in 10.6s using pnpm v12.30.1". Diff:
   `pnpm-lock.yaml | 143 +++---` (81 added, 62 removed). **Every hunk is inside the first document** (old lines 1-157). The
   second document is byte-identical: settings, all 20 overrides, `patchedDependencies` (`@electron/universal@3.0.6`, same
   hash `84bb840b…`), importers, packages and snapshots. The first document changes in three ways:
   - `12.8.1` becomes `12.30.1` everywhere, with new integrity hashes;
   - two new platform binaries: `@pnpm/exe.linux-loong64` and `@pnpm/exe.netbsd-x64` (12.30.1 ships them);
   - `pnpm@12.30.1` has `engines: {node: '>=18'}` (was `'>=18.*'`).
3. **New lockfile, `pnpm install --frozen-lockfile --lockfile-only`** with 12.30.1 → passes.
4. **`pnpm audit --audit-level low`** with 12.30.1 on the new lockfile → "No known vulnerabilities found", exit 0.
5. **Workstation pnpm 12.8.1 in a folder that pins 12.30.1**: `pnpm --version` prints `12.30.1`. pnpm switches itself to
   the pinned version (`manage-package-manager-versions`, on by default) and downloads it into its own cache. This worked
   from the sandbox (registry reachable).

Appendix A has the exact first document that pnpm 12.30.1 produced, so the builder can compare. Lockfile SHA-256 after
the regeneration (base `e70fda45d` content): `45b5754ffc6ff371756c61f58694653c0b539696e59f49e8fb9d7fe4e3bb9fe4`. It only
matches if the dependency document has not changed on `development` in the meantime.

### 5. Known trap: pnpm version switching in sandboxed checks (ledger, GWP-303)

Ledger decision (GWP-303, 2026-12-18): when a card changes `pnpm-lock.yaml` or the pnpm settings, the hand-off checks' own
pnpm run can delete `node_modules` and cannot reinstall inside the sandbox. lint and typecheck then fail with
`biome: not found` / `tsc: not found`. The fix is a clean dependency install outside the sandbox before the checks. This card
changes both the lockfile and the pin, and the workstation still has 12.8.1 until GWP-553 lands. Expect this trap and use the
ledger remedy (`aom devops install pnpm`). Do not change the pin back, and do not add `manage-package-manager-versions=false`
to the repository to work around it.

### 6. Dockerfile options

The `build` stage runs on `node:26.13-bookworm-slim`. Node 25+ no longer ships corepack, so `corepack enable` is not an option.

| Option | For | Against |
|---|---|---|
| A. Literal `npm install -g pnpm@12.30.1` | one-line change; matches the cloud Dockerfile's current style | a second copy of the pin. Forgetting it on the next bump is exactly how pins drift |
| B. Install what `package.json` names | one source of truth (package.json + lockfile); the next bump cannot miss the image | one extra `COPY package.json` layer; reads `packageManager` at build time |

**Recommendation: B.** The image then always uses the same pnpm as CI (`action-setup` reads the same field). Strip an
optional `+sha512…` suffix that corepack may add to `packageManager`, so `npm install -g` gets a plain `pnpm@x.y.z` spec.

### 7. Other repositories (for the owner and sibling cards)

- **Guildwise-Cloud** (`package.json:6` and `Dockerfile:29`, both `12.8.1`) is GWP-555. It should use the **same 12.30.1**
  and the same Dockerfile approach, so core and cloud stay on one pnpm.
- **Engagement Digest** (its `package.json:6`) also pins `pnpm@12.8.1`. It is out of scope here.
  **The owner should open an ENGA card** for the same bump (its audit will report the same critical finding).
- **GWP-553** (runner workstation pnpm): the runner reads the version from the repository's root `packageManager`
  (`apps/runner/src/toolchain/stacks.ts:281` takes the version; `:770` installs `pnpm@${pmVersion}`). After this card merges,
  the runner's environment check for GuildwiseHQ will ask for pnpm 12.30.1. GWP-553 should pin or allow 12.30.1 (not just
  ">= 12.10.0") and update the 12.8.1 test fixtures listed in §2. Until GWP-553 lands, every worktree with the old workstation
  pnpm switches itself to 12.30.1 (finding 4.5), with the GWP-303 risk in §5. **Land GWP-553 soon after this card.**

## Design

### Files to change (about 15 hand-written lines plus the regenerated lockfile header)

1. **`package.json:6`**: `"packageManager": "pnpm@12.30.1"`.

2. **`pnpm-lock.yaml`**: regenerate with pnpm 12.30.1, **in the same commit** as `package.json`:
   ```
   pnpm --version                                   # must print 12.30.1 (pnpm switches itself to the pin)
   pnpm install --lockfile-only --ignore-scripts    # rewrites only the first lockfile document
   git diff --stat pnpm-lock.yaml                   # about +81/-62, every hunk above the second '---'
   ```
   `--lockfile-only` does not touch `node_modules`, so it is safe in the sandbox. Check that the result's first document
   matches Appendix A and that nothing below the second `---` changed. If the shell cannot run it, ask DevOps
   (`aom devops "regenerate pnpm-lock.yaml in my worktree with pnpm 12.30.1: pnpm install --lockfile-only --ignore-scripts"`).
   Do not edit the dependency document by hand, and do not run `pnpm update`.

3. **`Dockerfile`, build stage (lines 26-30)**: install the pnpm that `package.json` pins:
   ```dockerfile
   FROM node:26.13-bookworm-slim AS build
   WORKDIR /repo
   # pnpm at the version package.json pins (packageManager), the same one CI installs: one place to bump it.
   COPY package.json ./
   RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
   COPY . .
   RUN pnpm install --frozen-lockfile
   ```
   (`WORKDIR` moves above the install. `COPY . .` then overwrites `package.json` with the same file.) Nothing else in the
   Dockerfile changes.

4. **`CONTRIBUTING.md:27`**: `- pnpm 12.30.1 (pinned by \`packageManager\` in \`package.json\`). Run \`corepack enable\`, or
   \`npm install -g pnpm@12.30.1\`.` (Node 22.23 still ships corepack, so the sentence stays true.)

5. **`CHANGELOG.md`, `## [Unreleased]`**: add a `### Security` section (Keep a Changelog), one line, for example:
   `- pnpm is pinned to 12.30.1 (was 12.8.1) in \`packageManager\`, the lockfile and the server image, which fixes
   GHSA-jg5c-8mvg-5wph (pnpm 12.0.0 to 12.9.x could write files outside the store when it installed a crafted package
   version).`

**Do not change:** the workflows (no `version:` input on `pnpm/action-setup`), the audit level, `pnpm-workspace.yaml`
(overrides, `patchedDependencies`, `allowBuilds`, `minimumReleaseAgeExclude`), `patches/`, any dependency version, the
test fixtures and docs listed under "not pins", and `e2e/**`.

### Data model / API

None. The change touches only the toolchain pin.

### Risks

- **22 minor pnpm releases at once (12.8 → 12.30).** Mitigation: the resolution is unchanged (the dependency document is
  identical), the frozen install and the supply-chain policy pass, and the audit is clean. Behaviour changes in pnpm itself
  (warnings, `pnpm deploy`, `-r` filters) only show in CI. If a job that passed in run 51240314602 regresses because of pnpm
  12.30 behaviour, fall back to **12.10.1** (smallest fixed release) and regenerate the header the same way. Never go
  below 12.10.0.
- **Hand-off check trap (GWP-303)**, §5: after committing, if the checks fail with `biome/tsc not found`, ask DevOps
  for a clean install (`aom devops install pnpm`) and re-run the hand-off.
- **E2E dependency cache** (`e2e/scripts/copy-cached-deps.sh:22`): the cache's lockfile is compared byte for byte, so the
  `gwp-core-*` cache no longer matches. The tester must ask DevOps to refresh the gwp-core cache before E2E runs.
- **Other in-flight cards** that branch from `development` after this merges will run pnpm 12.30.1 (self-switch) until
  GWP-553 lands. That is expected; see §7.
- **Docker** is not built in core CI. The image change can only be checked with `docker build --target build .` (DevOps or
  tester) followed by `pnpm --version` inside the stage.

### Acceptance criteria → design

| Criterion | Met by | How to check |
|---|---|---|
| "Dependency audit" green, no GHSA-jg5c-8mvg-5wph | items 1 and 2 (the finding's path is `packageManagerDependencies>pnpm`) | `pnpm audit --audit-level low` → "No known vulnerabilities found" (verified in scratch); CI job `audit` |
| `packageManager` ≥ 12.10.0 and lockfile regenerated with it | items 1 and 2 | `grep packageManager package.json`; lockfile header shows `specifier: 12.30.1` and matches Appendix A |
| Every CI workflow, Dockerfile and install script installs ≥ 12.10.0; no pin below 12.10.0 | workflows read `packageManager` (no change); item 3 makes the Dockerfile read it too; item 4 fixes the docs | `git grep -n -E "pnpm@12\.[0-9]\.|12\.8\.1" -- package.json Dockerfile .github scripts CONTRIBUTING.md pnpm-lock.yaml` → no hits (test fixtures and workstation docs are listed in §2 as not pins) |
| `pnpm install --frozen-lockfile` succeeds in CI; other jobs still pass | item 2 (same commit as item 1, header regenerated) | `pnpm install --frozen-lockfile --lockfile-only` locally (verified in scratch); CI jobs checks, shared-web, runner, desktop ×3, server, boundary |
| Overrides and `patchedDependencies` still apply | second lockfile document unchanged, `pnpm-workspace.yaml` untouched | `git diff` shows no change below the second `---`; the CI install logs show no patch or override error (the `@electron/universal@3.0.6` patch hash stays `84bb840b…`) |

### Test plan for the builder

No product code changes, so there are no new unit tests. Run:
1. `pnpm --version` → `12.30.1`.
2. `pnpm install --frozen-lockfile --lockfile-only --ignore-scripts` → passes.
3. `pnpm audit --audit-level low` → exit 0, no GHSA-jg5c-8mvg-5wph.
4. The grep from the table above → no hits.
5. `pnpm --filter @aom/runner test -- toolchain-detect check-detect` (the unit tests closest to `packageManager`
   parsing; they must still pass unchanged).
6. In the hand-off, name what was left for CI and the tester: the full CI run, the Docker build, and the E2E cache refresh.

## Appendix A: first document of `pnpm-lock.yaml`, produced by pnpm 12.30.1

The second document (from the second `---` on) is unchanged.

```yaml
---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.30.1
        version: 12.30.1

packages:

  '@pnpm/exe.android-arm64@12.30.1':
    resolution: {integrity: sha512-vP//qLNR13NEMyt2k7IugSKuo0J8txrborD8n81V5TToAIprkJl59xlsgTVwWHAop5sF9PjnqPa2+Gzkrzl8/A==}
    cpu: [arm64]
    os: [android]

  '@pnpm/exe.android-x64@12.30.1':
    resolution: {integrity: sha512-h25bPUH/RcVOcL4btwGCSmoVqlh39zMemquDYoV6qvlg7G8JPywgr4BDwZO4mbOrrbUtjQ3huRaxXFgbJhYeFg==}
    cpu: [x64]
    os: [android]

  '@pnpm/exe.darwin-arm64@12.30.1':
    resolution: {integrity: sha512-rnNTOxN6qZ+RfaJ6Dzz9DYBJ+RAL5vsnpOQMhUMZEreDoi1HRQrGKTQkPSFh9heSIOpsDEULIe0pejVuWx1kBA==}
    cpu: [arm64]
    os: [darwin]

  '@pnpm/exe.darwin-x64@12.30.1':
    resolution: {integrity: sha512-Fo0assAvE6GwhIs1T5G85y66SEpJnZlSxKMvE1FhF7HZK8SI+jP17iZZ1iBSJerhrG3sRbmXAdxPADRWVfXDzg==}
    cpu: [x64]
    os: [darwin]

  '@pnpm/exe.freebsd-x64@12.30.1':
    resolution: {integrity: sha512-xX1uIi8cOgrqXD+FG7se+7L/cXh2rQxRxnfOEZWe1T6FF0bS46q5lfzK846UoQVsKIHtBn02hpWX8X263hulLQ==}
    cpu: [x64]
    os: [freebsd]

  '@pnpm/exe.linux-arm64-musl@12.30.1':
    resolution: {integrity: sha512-ekXoLYK9QA8SNjtjGbO88qP5o8foZOVIM/EvgaZZ2UwEKA83Ww9HWlJ4CP7fQgJnh77KoXD6T+z7xESlzmvbaQ==}
    cpu: [arm64]
    os: [linux]
    libc: [musl]

  '@pnpm/exe.linux-arm64@12.30.1':
    resolution: {integrity: sha512-3SiAKy6D4+Fs7jy3xNIdL1bt1Ag9DD8K5FGBhEV5ouMZXJ8XBcBEdqZrdypwoU3r58m/nd9qy9pRkaMwnapeRg==}
    cpu: [arm64]
    os: [linux]
    libc: [glibc]

  '@pnpm/exe.linux-loong64@12.30.1':
    resolution: {integrity: sha512-l3gd+nA85+MrVu/2xKQ86vUhDNQiBUhWv8oSpUAoBopdub1+W3DxQnCkmqmHLcoH8RH9qWdCxKeNFI5VOGlELw==}
    cpu: [loong64]
    os: [linux]
    libc: [glibc]

  '@pnpm/exe.linux-ppc64@12.30.1':
    resolution: {integrity: sha512-xU0tWYGWKV6StXo4dnbXpfkz16Pa0XFnt2FoN25TNUSEXJE81GtOIfypy0B9rM0uYHCG+h0M0pHZhSm/5AFeTw==}
    cpu: [ppc64]
    os: [linux]
    libc: [glibc]

  '@pnpm/exe.linux-riscv64@12.30.1':
    resolution: {integrity: sha512-V7OxFl3FBtXDrpNtPTltfBDRDqmhZyWOavQ5N8egcJPKeFSp4KFan1cXHDIG9yTJVviL1YttlX2joJPL1ZEfIw==}
    cpu: [riscv64]
    os: [linux]
    libc: [glibc]

  '@pnpm/exe.linux-s390x@12.30.1':
    resolution: {integrity: sha512-CXyJcKULCOWckdJGFV2zukres45JigcZo6eCY2pNNRfDqO9nvUGKCFxdigLinkINAXtfZJyvO+Zb9AEZaE4Vmw==}
    cpu: [s390x]
    os: [linux]
    libc: [glibc]

  '@pnpm/exe.linux-x64-musl@12.30.1':
    resolution: {integrity: sha512-LscuMHK2bXLBdDZFRmuNz6oNxFXtbdCxRZ4A5r0gEkhAhRa289H0addQWcWS55QrRA/scZ4sa/iFFfxqLmjwjw==}
    cpu: [x64]
    os: [linux]
    libc: [musl]

  '@pnpm/exe.linux-x64@12.30.1':
    resolution: {integrity: sha512-WMPwIwsKex7d1yHcJt+cbaDV3cgqG26kVf3+0D4lk0UbjdPwi2OpTh2lj7XaeC9yLvcY4ymwwDaK6P+TLrP5aQ==}
    cpu: [x64]
    os: [linux]
    libc: [glibc]

  '@pnpm/exe.netbsd-x64@12.30.1':
    resolution: {integrity: sha512-YAT0Yzlg6zDy11sbHtIcsgWU7NX8kkLfldk2P8s7wKoD9StrTh6QKJ4Rhzobcb83T2takEBNaw5GdnmzlqsA+g==}
    cpu: [x64]
    os: [netbsd]

  '@pnpm/exe.win32-arm64@12.30.1':
    resolution: {integrity: sha512-1/3NrPc+MHdlyX3G4O5bwLEduGW70XL60bEO3MROFg6mfbPoL68MewkRKFpgTQHvAjWdDhQB0Q+meGgTlee3Qg==}
    cpu: [arm64]
    os: [win32]

  '@pnpm/exe.win32-x64@12.30.1':
    resolution: {integrity: sha512-Hbt0eh8yhs+cVO++47lpDbIa37CzlNEWWl+eS9UZh1BNpwdxtF33S0A905EoIbDGq+h773UYqAHBjdiHm2RE1Q==}
    cpu: [x64]
    os: [win32]

  pnpm@12.30.1:
    resolution: {integrity: sha512-0JdxXTt7A5M0KP4GdNvOvY/rpz0IoF2eAoATiEa0rv7PVti/gJ/KDNfnNi8o4Wy1/dX82e/9W0QmnamJXUrHqQ==}
    engines: {node: '>=18'}
    hasBin: true

snapshots:

  '@pnpm/exe.android-arm64@12.30.1':
    optional: true

  '@pnpm/exe.android-x64@12.30.1':
    optional: true

  '@pnpm/exe.darwin-arm64@12.30.1':
    optional: true

  '@pnpm/exe.darwin-x64@12.30.1':
    optional: true

  '@pnpm/exe.freebsd-x64@12.30.1':
    optional: true

  '@pnpm/exe.linux-arm64-musl@12.30.1':
    optional: true

  '@pnpm/exe.linux-arm64@12.30.1':
    optional: true

  '@pnpm/exe.linux-loong64@12.30.1':
    optional: true

  '@pnpm/exe.linux-ppc64@12.30.1':
    optional: true

  '@pnpm/exe.linux-riscv64@12.30.1':
    optional: true

  '@pnpm/exe.linux-s390x@12.30.1':
    optional: true

  '@pnpm/exe.linux-x64-musl@12.30.1':
    optional: true

  '@pnpm/exe.linux-x64@12.30.1':
    optional: true

  '@pnpm/exe.netbsd-x64@12.30.1':
    optional: true

  '@pnpm/exe.win32-arm64@12.30.1':
    optional: true

  '@pnpm/exe.win32-x64@12.30.1':
    optional: true

  pnpm@12.30.1:
    optionalDependencies:
      '@pnpm/exe.android-arm64': 12.30.1
      '@pnpm/exe.android-x64': 12.30.1
      '@pnpm/exe.darwin-arm64': 12.30.1
      '@pnpm/exe.darwin-x64': 12.30.1
      '@pnpm/exe.freebsd-x64': 12.30.1
      '@pnpm/exe.linux-arm64': 12.30.1
      '@pnpm/exe.linux-arm64-musl': 12.30.1
      '@pnpm/exe.linux-loong64': 12.30.1
      '@pnpm/exe.linux-ppc64': 12.30.1
      '@pnpm/exe.linux-riscv64': 12.30.1
      '@pnpm/exe.linux-s390x': 12.30.1
      '@pnpm/exe.linux-x64': 12.30.1
      '@pnpm/exe.linux-x64-musl': 12.30.1
      '@pnpm/exe.netbsd-x64': 12.30.1
      '@pnpm/exe.win32-arm64': 12.30.1
      '@pnpm/exe.win32-x64': 12.30.1

---
```
