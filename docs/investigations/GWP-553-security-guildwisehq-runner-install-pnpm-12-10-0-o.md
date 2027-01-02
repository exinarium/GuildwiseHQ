# GWP-553: the runner installs pnpm 12.10.0 or later and upgrades an old one through the checked path

Advisory: GHSA-jg5c-8mvg-5wph (pnpm >= 12.0.0 < 12.10.0: a crafted package version can write files outside the store).
Scope: GuildwiseHQ `apps/runner` only. The repository pins (package.json, lockfile, CI, Dockerfile) belong to GWP-552.

## Revision (after GWP-552 landed, base bb5a88db1)

Checked against the landed code and the live npm registry metadata.

- **Assumption 1 (revised): the pin is `pnpm@12.30.1`, not 12.10.x.** GWP-552 set the root `package.json`
  `packageManager` to `pnpm@12.30.1` (no `+sha512` suffix), regenerated the lockfile's `packageManagerDependencies`
  and made the Dockerfile install the `packageManager` version. So `PNPM_VERSION = '12.30.1'`. The equality test stays.
  The design is unchanged apart from the number.
  GWP-552 also added `pmOnFail: ignore` to `pnpm-workspace.yaml`: a pnpm that differs from `packageManager` runs as
  it is instead of switching versions. That setting only covers this repository. Guildwise-Cloud and Engagement Digest
  still pin 12.8.1, so §6 is still required. §6 now sets `pnpm_config_pm_on_fail=ignore` too, because the pnpm 12.30.1
  binary names `pmOnFail` as the switch control ("Set `pmOnFail` to `ignore` to skip the version switch"). It also
  still reads `pnpm_config_manage_package_manager_versions`.
- **Assumption 2 (holds).** GWP-552 changed only `CHANGELOG.md`, `CONTRIBUTING.md`, `Dockerfile`, `package.json`,
  `pnpm-lock.yaml` and `pnpm-workspace.yaml`. It made no runner code or runner test changes. The files this design
  touches are unchanged since the design, except `runner.ts` and `sandbox/sandbox.ts`, which changed for other cards.
  Re-find the anchors there by name, not by line number.
- **Assumption 3 (revised): the `pnpm` npm tarball is only a launcher.** The registry metadata for `pnpm@12.30.1` shows
  the following:
  - It has one `package/` folder and a sha512 `dist.integrity`. I checked that integrity against the downloaded
    tarball and against `pnpm-lock.yaml`.
  - Its `bin` map is `{pnpm: "pnpm", pn: "pn", pnpx: "pnpx", pnx: "pnx"}`, not `bin/*.cjs`.
  - It has `preinstall`/`postinstall: node install.js` and sixteen `optionalDependencies` `@pnpm/exe.<target>@12.30.1`.

  The `package/pnpm` file is a shebang-less `sh` placeholder. `install.js` normally replaces it with the native
  binary from `@pnpm/exe.<target>`. Without that step, the placeholder runs `node bin/pnpm.mjs`. That script looks for
  the native binary in the wrapper's `node_modules`. When the binary is not there, it **downloads one on first use**
  with pnpm's own `get-pnpm` and writes it into the wrapper folder as `pnpm-native`. So unpacking only the `pnpm`
  tarball, as the first design did, has three problems:
  - It brings back an unchecked download at first run. The runner does not verify it.
  - It writes into the pinned tool folder after the install (`TOOL_FOLDER_CHANGED`).
  - It fails offline and in the sandbox.

  §3 is revised. The resolver now installs **two** checksum-verified registry tarballs into one version folder, and
  makes the layout `install.js` would make (the native binary in place of the placeholder, beside the wrapper's
  `dist/` node-gyp payload). The design no longer needs `Archive.executables`: both tarballs carry mode 0755 on their
  bins. It needs a small `Archive.keep` filter instead. `pnpmBins` becomes a fixed map.

Everything else in this report stands as designed.

## Question

How does the runner put pnpm into the Guildwise tool folder (`~/.local/share/guildwise/toolchains`)? How do we make
every supported install path end with pnpm 12.10.0 or later? How does a workstation that already has 12.8.1 (devbox)
get the new version through the normal, checked update?

## Findings (read on `development` at e70fda45d, rechecked at bb5a88db1)

1. **The runner has no pnpm pin of its own.** pnpm is the `node-pnpm` tool in `apps/runner/src/toolchain/stacks.ts`
   (L756). The Node stack reads `packageManager` (`pnpm@x.y.z`) into `params.pmVersion`. The tool's `minVersion` is
   that pin. Its only install path is a **recipe**:
   `npm install -g --prefix <toolchainsRoot> pnpm@<pin>` (bare `pnpm` = latest when there is no pin). So the
   workstation version follows each repository's pin. Devbox has 12.8.1 because GuildwiseHQ (before GWP-552),
   Guildwise-Cloud and Engagement Digest pin `pnpm@12.8.1`.
2. **That recipe is not a checked download.** `pins.ts`, `sources.ts`, `pinned-keys.ts` and `pinned-fetch.ts` do not
   mention pnpm. `ensure.ts` handles a tool without a resolver as a "recipe" action. `recipeToolAction` labels it
   "(no checksum)". In a tools-only run it is deferred with `TOOLS_ONLY_DEFERRED`. `docs/RUNNER.md` L933 says so too.
   The npm recipe is not staged either: npm writes into `<root>/lib/node_modules/pnpm` in place.
3. **Upgrade trigger.** `probe()` (`ensure.ts`) counts a tool as missing when its version is below `minVersion`.
   Nothing runs `env.ensure` after a runner update. The server sends it only on
   `repo_cloned | repo_found | manual | access_changed | tool_approved | bootstrap`. The runner already repairs a
   pinned tool itself through `env.ensure`: `ensurePinnedTool()` / `repairPdfRenderer()` in `runner.ts`, called at
   start.
4. **Which pnpm is used.**
   - Agents: the `guildwise` toolchain entry (`<root>/bin`) comes first on PATH (`registry.ts`).
   - DevOps installs: `findPackageManager` (`devops/dependency-install.ts`) searches the registered toolchain dirs
     first.
   - `env.ensure` dependency steps: the box PATH starts with `<root>/bin` (`user-install.ts`).
   - The benchmark's pnpm lookup in `runner.ts`.

   So relinking `<root>/bin/pnpm` and its aliases to the new version is enough. `linkInto` replaces a link that
   points into the root, which covers the npm layout. **pnpm 12 has four bins:** `pnpm`, `pn`, `pnpx`, `pnx`. The
   12.8.1 npm install linked all four into `<root>/bin`. All four must be relinked, or `pn`/`pnx` keep running
   12.8.1.
5. **The one-command installer does not install pnpm.** `apps/server/src/installer/templates/common.sh` installs only
   the runner. `setup` installs only extras (yt-dlp, gh). The only paths that put pnpm into the tool folder are
   `env.ensure` and `aom toolchain ensure <tool>`. Both run `ensureTool`.
6. **pnpm's own version switching is not fully off.** `NO_PM_SWITCH` (`devops/install-env.ts`) sets only
   `npm_config_manage_package_manager_versions`. `checks/offline-env.ts` records that pnpm 11+ reads only
   `pnpm_config_*`. The 12.30.1 binary reads `pnpm_config_pm_on_fail` (`PM_ON_FAIL`) and still reads
   `pnpm_config_manage_package_manager_versions`. The command-line flag is on the runner's own install argv only.
   After this card the workstation runs 12.30.1. Guildwise-Cloud and Engagement Digest still pin 12.8.1, and their
   repositories have no `pmOnFail: ignore`. pnpm would then try to fetch and run **12.8.1** there, or fail offline.
7. **Engagement Digest** (`package.json` L6) pins `pnpm@12.8.1`. Guildwise-Cloud pins the same. Engagement Digest
   needs its own card (for the manager).
8. **The pnpm 12 npm packages (checked on the registry for 12.30.1, and the same shape for 12.8.1):**

   | Package | Contents | Integrity |
   |---|---|---|
   | `pnpm@12.30.1` (`https://registry.npmjs.org/pnpm/-/pnpm-12.30.1.tgz`) | `package/`: placeholders `pnpm`, `pn`, `pnpx`, `pnx` (sh, 0755), `bin/pnpm.mjs`, `native-binary.mjs`, `install.js`, `dist/` (node-gyp payload, `get-pnpm`), `package.json` | `sha512-0JdxXTt7…UrHqQ==` (matches the lockfile) |
   | `@pnpm/exe.linux-x64@12.30.1` (`https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.30.1.tgz`) | `package/`: `pnpm` (ELF, 0755, about 64 MB), `package.json`, `LICENSE`, `THIRD-PARTY-NOTICES.md` | `sha512-WMPwIwsK…rP5aQ==` |

   - Targets: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64` (glibc; `-musl` variants exist). Other
     resolvers in `sources.ts` assume glibc, so musl stays unsupported here as for the other tools.
   - The native binary picks its mode from the name it was launched under: `pnpx`/`pnx` mean `dlx`. The comment in
     `bin/pnpx.mjs` says so, and `install.js` puts the same binary at all four names.
   - The native binary finds the `dist/` payload (bundled node-gyp) when it sits beside the wrapper.
9. Existing unit tests pin the current behaviour:
   - `toolchain-ensure.test.ts` L256-262 and L557-570 expect the npm recipe, deferred in tools-only runs.
   - L701-743 use `packageManager: 'pnpm@12.8.1'` and expect `pnpm@12.8.1` installed and counted ready.

   These change by design.

## Options

| | A. Keep the npm recipe, add a floor | B. Checked user-space download of the registry tarballs, version from the repo pin with a floor (recommended) | C. Runner-only fixed version with digests pinned in code |
|---|---|---|---|
| Verified like a first install of Node/Bun | no (npm's own integrity check; not staged; runs `install.js`) | yes: same `runUserInstall` (HTTPS only, stage lock, checksum before unpack, staged move, then link) | yes |
| Runs without a local yes in a tools-only run | no (`TOOLS_ONLY_DEFERRED`) | yes | yes |
| Same version as the repository pin | yes | yes (exact pin when safe; else `PNPM_VERSION`, kept equal to the root pin by a test) | no |
| Where the digest comes from | n/a | the registry's `dist.integrity` (sha512) for each exact package version, read over HTTPS at install time (the pins.ts rule: vendor checksums are read from the vendor at install time) | a pinned digest per platform package; needs owner steps |
| Fits requirement 2 | no | yes | yes, but brittle |

Option B is recommended. Verifying the registry's ECDSA `dist.signatures` is left out: the key would come from the
same host. A pinned registry key could be a follow-up.

## Design

### 1. Version policy: `apps/runner/src/toolchain/pins.ts` and a small pure module

```ts
/**
 * pnpm: what Guildwise installs when no repository pins a safe version, and the floor below which no pnpm is installed
 * or counted as ready. GHSA-jg5c-8mvg-5wph: pnpm >= 12.0.0 < 12.10.0 lets a crafted package version write files outside
 * the store. The tarballs' sha512 is the registry's `dist.integrity` for that exact version, read at install time.
 * Keep PNPM_VERSION equal to the root package.json `packageManager` (a test checks it).
 */
export const PNPM_VERSION = '12.30.1';
export const PNPM_ADVISORY = { id: 'GHSA-jg5c-8mvg-5wph', from: '12.0.0', fixed: '12.10.0' } as const;
```

New `apps/runner/src/toolchain/pnpm.ts`. It is pure and unit-tested. It imports nothing from `ensure.ts`.

```ts
export function pnpmVulnerable(v: string): boolean;          // 12.0.0 <= v < 12.10.0
export const pnpmRefusal = (v: string): string =>
  `pnpm ${v} has a known vulnerability (${PNPM_ADVISORY.id}, pnpm 12.0.0 to 12.9.x); Guildwise needs ${PNPM_ADVISORY.fixed} or newer`;
export function pnpmMinVersion(pin?: string): string | undefined; // a vulnerable pin is raised to 12.10.0
export function pnpmInstallVersion(pin?: string): { version: string; note?: string };
export function pnpmVersionAt(binPath: string): string | null;  // realpath, then the nearest package.json (name `pnpm` or `@pnpm/exe.*`), walk up at most 3 folders; never runs it
export function pnpmExeTarget(platform, arch): string | null;    // 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64'
```

Rules for `pnpmInstallVersion`:
- Full pin `x.y.z`, not vulnerable: install exactly that pin.
- Vulnerable pin (Guildwise-Cloud or Engagement Digest at 12.8.1): install `PNPM_VERSION` with the note
  `the repository pins pnpm 12.8.1, which has a known vulnerability (...); installing 12.30.1 instead`.
- No pin: install `PNPM_VERSION`.
- Partial pin (`12`, `12.30`): install `PNPM_VERSION` when it matches the prefix and is at least the pin. Otherwise
  refuse with `pin a full pnpm version in packageManager (pnpm@x.y.z)`.
- Final guard in the resolver: a resolved version for which `pnpmVulnerable` is true throws
  `UserInstallError(pnpmRefusal(v))`.

A safe pin below 12 (for example `pnpm@9.15.0`) keeps today's behaviour: minimum = pin. The resolver still installs
it through the checked path. pnpm 9/10 have no `@pnpm/exe.*` optionalDependencies in the `pnpm` package. See §3: for
a major below 11, install only the wrapper archive, whose bins are JS.

### 2. A probe that refuses a vulnerable version: `types.ts`, `ensure.ts` (unchanged)

`ToolSpec.refuseVersion?: (version: string) => string | null`. In `probe()`, after the `minVersion` check:

```ts
const refused = version ? spec.refuseVersion?.(version) : null;
if (refused) return { ok: false, version, output: `found ${version}: ${refused}` };
```

This covers `ensureTool`, `planEnvironment`, `checkTools` and the `aom toolchain ensure` replies. Every status surface
then names 12.10.0 (requirement 4).

### 3. The checked download (revised): `sources.ts` (`pnpmUserInstall`) and `user-install.ts` (`Archive.keep`)

For pnpm >= 11 the plan has **two archives into the same folder** `<root>/pnpm/<version>`. Each archive is
downloaded, checked against its own registry sha512 and staged before anything moves. The links are made only after
the second archive is in place.

```ts
const REGISTRY = 'https://registry.npmjs.org';

async function npmDist(ctx, name: string, version: string, tarball: string): Promise<Checksum> {
  // name '@pnpm/exe.linux-x64' -> metadata URL `${REGISTRY}/@pnpm%2fexe.linux-x64/${version}`
  const meta = JSON.parse(await ctx.fetchText(`${REGISTRY}/${name.replace('/', '%2f')}/${version}`)) as {
    name?: string; version?: string; dist?: { tarball?: string; integrity?: string };
  };
  if (meta.name !== name || meta.version !== version || meta.dist?.tarball !== tarball)
    throw new UserInstallError(`the registry's ${name} ${version} metadata does not match`);
  const m = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(meta.dist?.integrity ?? '');
  if (!m) throw new UserInstallError(`no sha512 integrity for ${name} ${version} in the registry metadata`);
  return { algo: 'sha512', hex: Buffer.from(m[1], 'base64').toString('hex') };
}

export const pnpmUserInstall: UserInstallResolver = async (ctx) => {
  if (!posix(ctx.platform)) return null;
  const { version } = pnpmInstallVersion(ctx.params.pmVersion);
  if (pnpmVulnerable(version)) throw new UserInstallError(pnpmRefusal(version));
  const dir = join(ctx.root, 'pnpm', version);
  const wrapperUrl = `${REGISTRY}/pnpm/-/pnpm-${version}.tgz`;            // built here, never taken from the metadata
  const wrapper: Archive = {
    url: wrapperUrl, checksum: await npmDist(ctx, 'pnpm', version, wrapperUrl),
    format: 'tar', tool: 'pnpm', version, strip: true,                 // -> <root>/pnpm/<v>, no links yet
  };
  if (major(version) < 11)                                             // JS pnpm: the wrapper is the whole install
    return { archives: [{ ...wrapper, bins: { pnpm: 'bin/pnpm.cjs', pnpx: 'bin/pnpx.cjs' } }] };
  const target = pnpmExeTarget(ctx.platform, ctx.arch) ?? unsupported('pnpm', ctx);
  const exe = `@pnpm/exe.${target}`;
  const exeUrl = `${REGISTRY}/${exe}/-/exe.${target}-${version}.tgz`;
  return { archives: [wrapper, {
    url: exeUrl, checksum: await npmDist(ctx, exe, version, exeUrl),
    format: 'tar', tool: 'pnpm', version, strip: true,
    into: { dir, mode: 'merge' },
    keep: ['pnpm'],                          // only the native binary; it replaces the wrapper's placeholder
    markers: ['.native'],                    // written into the staged content, so it exists only with the binary
    present: join(dir, '.native'),
    bins: { pnpm: 'pnpm', pn: 'pnpm', pnpx: 'pnpm', pnx: 'pnpm' }, // one binary; pnpx/pnx mean dlx by name
  }] };
};
```

- The layout equals what `install.js` makes: the native binary at `<root>/pnpm/<v>/pnpm`, beside `dist/` (bundled
  node-gyp) and the wrapper's `package.json`. Nothing runs `install.js`, `bin/pnpm.mjs` or `get-pnpm`, so there is
  no download at first run.
- The bin map for pnpm < 11 is the JS layout (`bin/pnpm.cjs`). The builder checks it against one real metadata
  document (for example `pnpm@10.x`) and takes the names from it. If that branch is more than a few lines, refuse
  pnpm < 11 in the resolver instead. In that case the npm recipe fallback keeps working for those old pins, at a
  version that is not vulnerable.
- **`Archive.keep?: string[]`** (new, in `user-install.ts`): relative top-level entry names of the unpacked content
  (after `strip`) that are kept. Every other entry is removed before the markers and the move. Check the names like
  markers (`/^[\w.-]+$/`). A name that is missing after unpacking is an error (`<file> has no <name>`). Without
  `keep`, the exe package's `package.json`, `LICENSE` and notices would overwrite the wrapper's files in the merge.
- Ordering and failure:
  - `runUserInstall` runs the archives in order.
  - A checksum mismatch on the wrapper stops before anything moves.
  - A mismatch on the native archive leaves `<root>/pnpm/<v>` with only the wrapper (placeholder, unlinked). It does
    not touch the old `<root>/bin/pnpm` and its aliases, and it reports `checksum mismatch: refused`.
  - The next attempt finds the wrapper present ("already installed") and retries only the native archive. Its
    `present` is the marker.
- Executable bits: both tarballs carry 0755 on `pnpm` (and on the placeholders). `tar -xf` keeps them under the usual
  umask. No `executables` field. The unit test asserts that `<root>/bin/pnpm` resolves to an executable file.
- `pnpmVersionAt(<root>/bin/pnpm)` resolves to `<root>/pnpm/<v>/pnpm`. The `package.json` beside it is the wrapper's
  (`name: pnpm`, the version). For the old npm layout (`<root>/lib/node_modules/pnpm/...`) the same walk finds
  12.8.1.
- `stacks.ts` `node-pnpm`:
  - `minVersion: (p) => pnpmMinVersion(p.pmVersion)`
  - `refuseVersion: (v) => (pnpmVulnerable(v) ? pnpmRefusal(v) : null)`
  - `userInstall: pnpmUserInstall`
  - `versionPinned: true`
  - Fallback recipe (non-POSIX only) `pnpm@${pnpmInstallVersion(p.pmVersion).version}`, never a vulnerable or bare
    `pnpm`.
  - `manual: Install pnpm ${PNPM_VERSION} or newer (npm install -g pnpm@${PNPM_VERSION})`.
- The `toolAction` hash covers both archives' URLs and checksums, so approvals show the exact downloads.

### 4. Upgrading a workstation after the runner update: `runner.ts` plus a testable helper (unchanged)

`repairVulnerablePnpm(deps)` in `toolchain/pnpm.ts`, with `{ root, downloadsAllowed, busy, ensure, log }`:

1. `v = pnpmVersionAt(<root>/bin/pnpm)`. Also check `pn`, `pnpx`, `pnx`, and act when any is vulnerable. Return when
   there is no Guildwise pnpm or nothing is vulnerable.
2. When downloads are not allowed, warn once per process:
   `${pnpmRefusal(v)}. Tool downloads wait for a yes on this computer: check the environment again on the Desk`.
3. When `busy()`, return; the next tick retries.
4. `t = await ensure('node-pnpm')`, which is `this.ensurePinnedTool('node-pnpm')`.
   - `installed`: log `pnpm: replaced ${v} with ${t.version} (checksum-verified download)`.
   - Otherwise warn once per reason:
     `pnpm upgrade failed: ${t.detail}; pnpm ${v} stays in use until the verified download succeeds`.

Wire it next to `repairPdfRenderer()` at start, gated by `this.opts.pnpmRepair ?? !process.env.VITEST`. Then run it
on its **own** hourly unref'd `setInterval` (pushed to `this.timers`) while a vulnerable pnpm remains. Do not put it
in `startScratchSweeps`/`sweepDevops` (GWP-554). `ensurePinnedTool` passes `params {}`, so `PNPM_VERSION` is
installed, and `refuseVersion` makes 12.8.1 count as missing.

### 5. Refuse a vulnerable pnpm where it is used directly (unchanged)

- `devops/dependency-install.ts`, after `findPackageManager`: when `plan.cmd === 'pnpm'` and
  `pnpmVersionAt(found.real)` is vulnerable, refuse with
  `${pnpmRefusal(v)} (${found.real}): run aom toolchain ensure pnpm, or check the environment again on the Desk`.
  When the version is unknown, do not refuse.
  `found.real` is now a native ELF, not a `.cjs`. Check that `findPackageManager`'s "run a `.cjs` through Node" branch
  does not wrap it.
- Doctor: `pnpmDoctorLines()` next to `ytDlpDoctorLines`, wired in `doctor/probes.ts` and `doctor/legacy.ts`, with a
  stub in `test/doctor-stub.ts`.
  - Safe: `ok`, `<root>/bin/pnpm 12.30.1`.
  - Vulnerable: not ok, `pnpmRefusal(v)` plus "the runner replaces it with a checked download at its next start
    (tool downloads must be allowed), or check the environment again on the Desk".
  - Not installed: no line.

### 6. Stop pnpm switching to a repository's vulnerable pin (revised: two keys)

Add both `pnpm_config_pm_on_fail: 'ignore'` and `pnpm_config_manage_package_manager_versions: 'false'`:
- to `devops/install-env.ts` `NO_PM_SWITCH`
- to `checks/offline-env.ts` `OFFLINE_ENV`
- to `sandbox/sandbox.ts` `sandboxEnv()` (agent shells), not to `cacheEnv`/`CACHE_ENV_KEYS`

Add a short comment: the workstation pnpm is the checked one, and a repository pin must not make pnpm fetch and run
another version (for example 12.8.1). This matches the repository's own `pmOnFail: ignore` from GWP-552. Consider the
`--config.pm-on-fail=ignore` flag beside the existing `--config.manage-package-manager-versions=false` in
`policy/installs.ts` and `dependency-install.ts`.

### 7. Docs

`docs/RUNNER.md` L933:
- pnpm now comes as a checksum-verified download of two npm registry tarballs (`pnpm` and the platform's
  `@pnpm/exe.<target>`), each checked against the registry's sha512 `dist.integrity`, at the repository's pin or the
  runner's `PNPM_VERSION`.
- Never a version from 12.0.0 to 12.9.x (GHSA-jg5c-8mvg-5wph).
- An old one is replaced at runner start.
- Yarn stays on `npm install -g`.

Update the example near L1281 if it names 12.8.1.

## Files to change

| File | Change |
|---|---|
| `apps/runner/src/toolchain/pins.ts` | `PNPM_VERSION = '12.30.1'`, `PNPM_ADVISORY` |
| `apps/runner/src/toolchain/pnpm.ts` (new) | `pnpmVulnerable`, `pnpmRefusal`, `pnpmMinVersion`, `pnpmInstallVersion`, `pnpmVersionAt`, `pnpmExeTarget`, `repairVulnerablePnpm` |
| `apps/runner/src/toolchain/sources.ts` | `pnpmUserInstall` (two archives), `npmDist` |
| `apps/runner/src/toolchain/user-install.ts` | `Archive.keep` |
| `apps/runner/src/toolchain/types.ts`, `ensure.ts` | `ToolSpec.refuseVersion` in `probe()` |
| `apps/runner/src/toolchain/stacks.ts` | `node-pnpm` spec |
| `apps/runner/src/runner.ts` | start-up and hourly repair, own timer, `opts.pnpmRepair` |
| `apps/runner/src/devops/dependency-install.ts` | refuse a vulnerable pnpm after lookup |
| `apps/runner/src/devops/install-env.ts`, `checks/offline-env.ts`, `sandbox/sandbox.ts` | `pnpm_config_pm_on_fail=ignore`, `pnpm_config_manage_package_manager_versions=false` |
| `apps/runner/src/toolchain/extras.ts` (or pnpm.ts) + `doctor/probes.ts`, `doctor/legacy.ts` | doctor lines |
| `docs/RUNNER.md` | toolchain section |

About 300-400 changed lines plus tests. The risk tier is already large.

## Acceptance criteria → design → tests

| Criterion | Design | Unit test (apps/runner/test) |
|---|---|---|
| Fresh workstation gets >= 12.10.0 | §3 resolver; §1 → `PNPM_VERSION` | `user-install.test.ts` with fixture tarballs: a wrapper (`package/pnpm` placeholder, `package/package.json`, `package/dist/x`) and an exe (`package/pnpm` script printing a version, `package/package.json`, `package/LICENSE`). Install gives `<root>/pnpm/<v>/pnpm` = the exe's file; the wrapper's `package.json` is kept; the exe's `package.json`/`LICENSE` are dropped (`keep`); `.native` is present; `bin/pnpm`, `pn`, `pnpx`, `pnx` link to it and are executable. `sources` test: `pnpmUserInstall` with a stub `fetchText` builds both URLs, the base64→hex sha512, and refuses metadata whose name, version or tarball differs, or has no sha512. `toolchain-ensure.test.ts`: no pnpm → `node-pnpm` installed |
| 12.8.1 is upgraded by the normal update, verified like a first install | §2, §3, §4 | `toolchain-ensure.test.ts`: `pnpm --version` → 12.8.1, with pin 12.8.1 and with no pin, → the resolver runs in a **tools-only** run, report `installed`. `pnpm.test.ts`: `repairVulnerablePnpm` cases |
| After the upgrade agents, DevOps and dependency installs use >= 12.10.0 | `linkInto` replaces the npm-layout links for all four bins; §5 | `user-install.test.ts`: existing `bin/pnpm` and `bin/pn` links into `../lib/node_modules/pnpm/...` are replaced. `dependency-install` test: a vulnerable pnpm is refused with the text naming 12.10.0; a safe one is used |
| No supported path installs < 12.10.0 | §1 guard, §3 fallback, §6, finding 5 | `pnpm.test.ts`: `pnpmInstallVersion` table; the resolver throws for a vulnerable version; the recipe for pin 12.8.1 names `pnpm@12.30.1`; the env maps contain both keys; `PNPM_VERSION` equals the root `packageManager` version |
| Failed verification leaves the old install untouched and reported | §3 ordering | `user-install.test.ts`: old `bin/pnpm` link present; a wrong integrity on (a) the wrapper and (b) the native archive gives `ok:false` and `checksum mismatch: refused`, and the old link targets are unchanged. In (a) there is no `<root>/pnpm/<v>`. In (b) there is no `.native`, and a retry with the right digest installs only the native archive and links |
| Requirement 4 | §2, §5 | probe output and the `checkTools` note contain `Guildwise needs 12.10.0 or newer`; doctor line test |

Tests that change by design:
- `toolchain-ensure.test.ts` L256-262 and L557-570 (recipe → resolver)
- L701-743 (`pnpm@12.8.1` fixture: keep it as the vulnerable-pin case and expect 12.30.1)
- `doctor-golden.test.ts` / `doctor-stub.ts`

Run the runner unit tests in the foreground with a time limit. There are no E2E spec changes.

Live check for DevOps (test plan item 3): on devbox, after the runner update, check that
`<root>/bin/pnpm --version`, `pn --version` and `pnpx --version` report 12.30.1. `pnpx` and `pnx` must run `dlx`,
which confirms the name-based mode through a symlink. Also check that `ls <root>/pnpm/12.30.1` shows no
`pnpm-native` after a first run (no first-run download).

## Assumptions (checked after GWP-552 landed)

1. Revised: the root pin is `pnpm@12.30.1` with no hash suffix. `PNPM_VERSION = '12.30.1'`.
2. Holds: GWP-552 made no runner code or runner test changes. It added `pmOnFail: ignore` (repository-only).
3. Revised: the `pnpm` tarball is a launcher (placeholders, `install.js`, a first-run downloader). The native binary is
   in `@pnpm/exe.<target>`, so §3 installs both, verified.

## Risks

- **Mixed pins on one workstation.** Guildwise-Cloud and Engagement Digest pin 12.8.1. §6 is required.
- **The old npm-layout folder** `<root>/lib/node_modules/pnpm` (12.8.1) stays on disk, unlinked. A follow-up could
  remove it.
- **Partial install.** A failed native archive leaves the wrapper folder unlinked. It is harmless and is completed on
  retry.
- **Name-based mode of the native binary through a symlink** (`pnpx`/`pnx` → `pnpm`). `bin/pnpx.mjs` documents that
  the binary infers `dlx` from its launch name, and `install.js` relies on it. The DevOps live check confirms it. If
  it fails, link `pnpx`/`pnx` to the wrapper's sh placeholders instead (`exec "${self%/*}/pnpm" dlx`). They reach the
  native binary in the same folder.
- **Download size:** about 64 MB per target, once per version.
- **The tool folder pin** and **the start-up `env.ensure`:** as before (reported, not bypassed; skips while busy).

## For the manager (not this card)

- Engagement Digest and Guildwise-Cloud pin `pnpm@12.8.1` and need their own cards. They keep working after this card
  because of §6.
- Parent item 3 (`devops-request-folders.test.ts`) is GWP-554.
