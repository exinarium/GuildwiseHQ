# Runner self-update: a rebuild with the same version must still reach workstations

## Question

The runner's updater installs a release only when its version is strictly newer (`update/semver.ts` `isNewer`, used in
`updater.ts` `doCheck`). Every UAT auto-deploy rebuilds and re-signs the runner without raising `RUNNER_VERSION`, so a
UAT workstation keeps the first build of a version for ever (UAT deploy 13, 1.10.2, needed a manual install).

How do we let a signed rebuild of the same version through, without opening a downgrade path, while keeping the
`<version>/`, `current`, `previous` layout, the sha-keyed rollback rule and the existing signing key and verification?

## Findings

### The update path today

| Step | Code | Same-version behaviour |
| --- | --- | --- |
| Fetch and verify | `apply.ts` `fetchVerifiedRelease` -> `verify.ts` `verifyUpdate` | Signature, schema, file name and floor are checked. Version ordering is **not** checked here (the comment says the updater does that). |
| Decide | `updater.ts` `doCheck`: `if (!this.pin && !isNewer(release.version, version))` -> `up_to_date` | A rebuild stops here. |
| Failed rule | `doCheck`: `failed.version === release.version`; `start()`: `!isNewer(version, failed.version)` | Keyed by version only. |
| Probation | `doCheck`: `pending.to === version`; `rollback.ts` `decideProbation` compares `pending.to` with the running version | Keyed by version only. |
| Stage | `apply.ts` `stageRelease`: reuse `<version>/` when its `.sha256` matches, else download into `.update-<version>/`, then **`rmSync(<version>/)` and rename** | For a same-version rebuild this deletes the folder the process runs from. Must not be used. |
| Switch | `apply()`: `writePending({from: version, to: target})`, `switchTo(layout, pkg, layout.packageDir)` | `from` is the version string, not the folder name. |
| Prune | probation `confirm`: `pruneVersions(layout, [version, keepFrom])`, `keepFrom` only when `atOrAboveFloor(pending.from)` | `atOrAboveFloor('1.10.2~a1b2c3d4')` is **false** (the semver regex is anchored), so a `~sha8` folder would be pruned and rollback refused. |
| Manage check | `updater.ts` `unmanagedReason`: `packageDir === <root>/<version>/aom-runner` | A runner rolled back into `<version>~<sha8>/` would report `unmanaged` and never update again. |
| Launcher | `scripts/package-runner.sh` (the `aom-runner` launcher heredoc) | Uses `from`/`to` as folder names: `[ basename(dirname HERE) = $to ]`, `ln -sfn $ROOT/$from/aom-runner current`, `ver_ge "$from" "$FLOOR"` (awk splits on `[.-]`, `2~a1b2c3d4`+0 = 2, so it works with a `~` folder). Writes `update-failed` with `version=$to` only. |
| Proof | `proof.ts` `readReleaseProof(dirs, version)`: `<root>/<version>/` first, then `<root>/` (installer copy) | Matches on version only. |

Other facts that shape the design:

- **The manifest schema is a plain `z.object`** (`packages/shared/src/security/index.ts` `RunnerReleaseManifestSchema`).
  Zod strips unknown keys, so a 1.10.2 runner, the 1.10.2 server (`checkReleaseProof`, `verifyServedRelease`), the
  installer (`common.sh` `manifest_get`, plain JSON) and `runner-release.sh` (plain JSON) all ignore a new field. The
  signature is over the raw bytes, so the new field is covered by the existing signature with no change to signing or
  verification.
- **The hello schema** is built with `msg()` = plain `z.object` as well: an older server drops an unknown `build` field.
- **Where the manifest is generated.** `scripts/package-runner.sh` calls `scripts/runner-manifest.mjs` with
  `<tgz> <version> <floor> <node-runtime> [<docker-rootless>]`. The UAT route packages through the release flow
  (`release.prepare` runs the release commit's own `scripts/package-runner.sh`, `apps/runner/src/signing/release-prepare.ts`)
  and Guildwise-Cloud's image only copies and verifies (`runner-release.sh own-key`). A stamp generated inside
  `runner-manifest.mjs` therefore needs **no new input and no Guildwise-Cloud change**.
- **The tarball is not reproducible** (`tar -czf` with fresh mtimes and a gzip header time), so every rebuild has a new
  sha256 even with no code change. That is what the card wants (every UAT deploy reaches the workstation), and it means
  every UAT deploy restarts every UAT runner once. Worth knowing; not a problem.
- **Installed build identity is already on disk.** `<version>/.sha256` is written by `stageRelease` and by the installer
  (`common.sh`, the install step). The verified `manifest.json` sits in `<version>/` after a self-update and in
  `<root>/` after an installer install. The stamp can be read from whichever of those manifests names this version and
  this sha256: no new marker file is needed.
- **Installer.** `switch_current` keeps `new` and the `previous` target and deletes every other `*/aom-runner` folder and
  `.update-*`: it already copes with `<version>~<sha8>` folders. A reinstall of the same version with a different sha
  removes `<version>/` while the runner is stopped: fine, no change needed.
- **Server storage.** `hello` writes `runner_version` etc. directly (`handlers.ts` hello, the `UPDATE workstations ...`).
  Those columns are operational and `projections/rebuild.ts` saves and restores them by name (the `_save_ws` temp table):
  a new column must be added there.
- **Web.** `Workstations.tsx` `WorkstationCard` renders `runner ${w.runnerVersion}` in the header line.

### Bootstrap (affects the UAT check, not the design)

Only a runner that already has this change can install a same-version rebuild. `RUNNER_VERSION` on development is still
1.10.2, so the UAT workstation (running an older 1.10.2 build) will not pick up the first build that carries this
change by itself. For acceptance criterion 11: install that first build once by hand (or let it arrive with a version
bump), then run the two UAT deploys in a row. The second deploy is the one that proves the feature.

## Options

### A. Build stamp: what to put in the manifest

| Option | For | Against |
| --- | --- | --- |
| **A1. `buildStamp`: integer, Unix epoch milliseconds (UTC), `Date.now()` in `runner-manifest.mjs`** | No input needed; strictly increasing across real rebuilds; trivial numeric compare; ms resolution avoids ties | Depends on the packaging machine's clock (skew between packaging machines could order two builds wrongly; UAT packages on one workstation) |
| A2. ISO timestamp string | Human readable | String compare needs a fixed format; parsing on both sides; no gain |
| A3. Build counter | Truly monotonic | The script cannot know the previous number without new input or state: violates the constraint |
| A4. `SOURCE_DATE_EPOCH` / commit time | Reproducible | Two builds of the same commit get the same stamp, so the second is never installed: the exact bug |

**Choice: A1.** Field name `buildStamp`. Display it as an ISO time where shown.

### B. Where the decision lives

- B1. Inside `verifyUpdate`: it would then need the installed sha and stamp, and its contract ("is this release
  trustworthy") would mix with "is it an update".
- **B2. A new pure function `decideOffer` in a new `update/build.ts`**, called by `doCheck` after verification. Pure, so
  every acceptance case is a table test with no filesystem. `isNewer` stays as is (old path untouched).

**Choice: B2.**

### C. Same-version swap

- C1. Stage into `<version>/` directly (today's `stageRelease`): deletes the live folder. Rejected.
- C2. Install the rebuild as `<version>~<sha8>/` and point `current` there: no live-folder move, but breaks requirement 2
  (`<version>/` must hold the new build).
- **C3. Stage into a side folder at check time; at switch time (idle, quiesced, immediately before the restart) move the
  live `<version>/` to `<version>~<sha8 old>/` and rename the staged folder into `<version>/`.** Matches the requirement.
  The move happens only at the switch, never during the idle wait, so the running process never sees its files change
  under it for more than the instant before it exits.

**Choice: C3.** Residual risk: between the two `renameSync` calls (no I/O between them) `current` does not resolve. A
power cut at that exact moment leaves the service unable to start until the installer is re-run. Both folders are
complete, nothing is lost. Node has no `renameat2(RENAME_EXCHANGE)`, and every alternative (copying the live folder,
re-pointing links twice) widens the window or doubles disk use. Document it; do not engineer further.

## Recommendation and design

### 1. Manifest and signing script

`packages/shared/src/security/index.ts`, `RunnerReleaseManifestSchema`: add

```ts
/** When this build was packaged (Unix epoch ms, UTC), set by scripts/runner-manifest.mjs. A later stamp of the same
 *  version is a rebuild the runner installs (docs/RUNNER.md "Updates"). Absent on manifests before 1.10.3. */
buildStamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
```

Do not make the schema strict. `scripts/runner-manifest.mjs`: add `buildStamp: Date.now()` to the manifest object
(after `sha256`). No new argument, no env override (and explicitly not `SOURCE_DATE_EPOCH`). Update the usage comment.
`package-runner.sh` header comment lists the manifest fields: add `buildStamp`. `release-sign.ts` and
`signing/release-prepare.ts` need no change (they sign and hash bytes); confirm with their existing tests.

### 2. Installed build identity (`apps/runner/src/update/build.ts`, new)

```ts
export interface BuildId { version: string; sha256: string; stamp: number | null }

export const sha8 = (sha256: string): string => sha256.slice(0, 8).toLowerCase();

/** `1.10.2` and `1.10.2~a1b2c3d4` both name version 1.10.2 (a kept older build of it). Null for anything else. */
export function folderVersion(name: string): string | null  // /^(\d+\.\d+\.\d+[^~/]*)(?:~[0-9a-f]{8})?$/

/** The folder a kept build of `version` moves to. */
export const asideFolder = (version: string, sha256: string): string => `${version}~${sha8(sha256)}`;

/**
 * The build this process runs: `.sha256` beside its package folder (dirname(packageDir)), and the stamp from the first
 * manifest in proofDirs (version folder, then root) whose version AND sha256 match. Stamp null when none matches.
 * Null outside the installer layout or when .sha256 is missing.
 */
export function readInstalledBuild(layout: InstallLayout, version: string): BuildId | null
```

Read once at updater start and cache (the card: no re-hashing per check); the running build does not change without a
restart.

`proof.ts` `readReleaseProof(dirs, version, sha256?)`: when a sha is given, skip a manifest whose `sha256` differs (so
the proof of a rolled-back `~sha8` build is never the newer manifest from the root). Callers pass the installed sha.

### 3. The decision (`build.ts`)

```ts
export type OfferVerdict =
  | { update: 'version' }                    // strictly newer version (today's rule, unchanged)
  | { update: 'rebuild' }                    // same version, new signed build with a later stamp
  | { update: null; why: 'same_build' | 'older_version' | 'unsigned_rebuild' | 'no_stamp' | 'older_stamp' | 'installed_stamp_unknown' };

export function decideOffer(offer: BuildId & { signed: boolean }, installed: BuildId | null, running: string): OfferVerdict {
  if (isNewer(offer.version, running)) return { update: 'version' };
  if (offer.version !== running) return { update: null, why: 'older_version' };      // never a downgrade
  if (!installed || offer.sha256 === installed.sha256) return { update: null, why: 'same_build' };
  if (!offer.signed) return { update: null, why: 'unsigned_rebuild' };               // allowUnsignedUpdatesFrom: old rule only
  if (offer.stamp === null) return { update: null, why: 'no_stamp' };
  if (installed.stamp === null) return { update: null, why: 'installed_stamp_unknown' };
  if (offer.stamp <= installed.stamp) return { update: null, why: 'older_stamp' };
  return { update: 'rebuild' };
}
```

Notes:
- Signature verification still happens first, in `verifyUpdate`, untouched. A bad signature throws
  `UntrustedReleaseError` before `decideOffer` runs, so nothing is staged.
- `installed.stamp === null` (an install whose manifest has no stamp, i.e. a pre-1.10.3 build of the same version, or a
  dev install) never takes a rebuild: requirement (d) cannot be met against an unknown stamp. That is conservative and
  only affects the bootstrap case above.
- A pin keeps today's rule: `doCheck` returns `up_to_date` when `pin && release.version === version`, before
  `decideOffer`. Safe mode means "do not move"; a pinned workstation does not take rebuilds.

### 4. Updater changes (`updater.ts`)

- `VerifiedRelease` (`apply.ts`) gains `stamp: number | null` = `verdict.manifest.buildStamp ?? null` (the legacy JSON
  path builds a manifest without it: null).
- Constructor/`start()`: `this.installed = readInstalledBuild(layout, version)` (tests may inject it through a new
  option `installedBuild?: BuildId | null`).
- `unmanagedReason()`: accept `packageDir === join(root, F, 'aom-runner')` where `folderVersion(F) === version` (so a
  runner rolled back into `<version>~<sha8>/` stays managed).
- `doCheck`: replace `if (!this.pin && !isNewer(...))` with `decideOffer`; `up_to_date` when `update === null` (with no
  pin). Keep the `latestVersion` semantics; for a rebuild put `build <sha8>` in `detail`.
- Failed rule (doCheck): blocked when `failedBlocks(failed, release)`:
  `failed.version === release.version && (failed.sha === undefined || failed.sha === release.sha256)`.
  A legacy record (no `sha`, written by a pre-change launcher) keeps blocking the whole version, as today.
- `start()` rolled-back banner: show it when `isNewer(failed.version, version)`, or when
  `failed.version === version && failed.sha !== installed?.sha256 && (failed.stamp ?? Infinity) > (installed?.stamp ?? 0)`
  (the failed build is newer than the one running: we are the rollback target). After a newer build C is installed the
  banner for failed B goes away; the record stays, so B is still never retried (and its older stamp would refuse it anyway).
- `waitingFor`: key on the build, `${version}@${sha256}`, not the version. `apply()` re-check: compare the same key.
- `pending.to === version` "still on probation": also require `pending.toSha === undefined || pending.toSha === installed?.sha256`.
- `apply()`:
  - `from` = the live folder name `basename(dirname(layout.packageDir))` (not `version`), `fromSha = installed?.sha256`.
  - For `update: 'version'`: as today (`switchTo(layout, pkg, layout.packageDir)`).
  - For `update: 'rebuild'`: `const plan = planRebuildSwap(layout, version, staged, installed)`; `writePending({ from:
    plan.previousFolder, to: version, deadline, fromSha, toSha, toStamp })`; `swapRebuild(layout, plan)`; on throw: undo
    (the function restores what it moved), remove the pending marker, report `failed` as today.
  - Log `switched 1.10.2 (build a1b2c3d4) -> 1.10.2 (build e5f6a7b8); restarting`.
- `probation()` confirm: `keepFrom = pending.from` when `atOrAboveFloor(folderVersion(pending.from))`; prune with
  `[basename(dirname(packageDir)), keepFrom]` (folder names).
- `rollback(from, to)`: floor check on `folderVersion(from)`; `switchBack(layout, join(root, from, 'aom-runner'))`
  (already a join); `writeFailed({ version: to, sha: pending.toSha, stamp: pending.toStamp, ... })`. Messages say
  `1.10.2 (build e5f6a7b8)` when a sha is known.
- `decideProbation` (`rollback.ts`): add `runningSha?: string`; `stale` also when `pending.toSha && runningSha &&
  pending.toSha !== runningSha`.

### 5. Staging and the swap (`apply.ts`)

`stageRelease(layout, release, f, deps, opts?: { rebuild?: boolean })`:
- default: unchanged.
- `rebuild: true`: the completed folder is `<root>/.update-next-<version>-<sha8>/` (holding `aom-runner/`, `.sha256`,
  `manifest.json`, `.minisig`) instead of `<version>/`. Reuse it when it exists with `dist/` and a matching `.sha256`
  (same as today's reuse). Remove other `.update-next-<version>-*` folders first (a superseded rebuild). The `.update-`
  prefix means `installedVersions` ignores it and the installer's `switch_current` already cleans it. Never touches
  `<version>/`.
- Returns the staged folder; the Updater keeps it with `waitingFor`.

```ts
export interface RebuildPlan {
  target: string;          // <root>/<version>
  staged: string;          // <root>/.update-next-<version>-<sha8>
  aside: string | null;    // <root>/<version>~<sha8 of target/.sha256>, null when <version>/ does not exist
  previousPkg: string;     // what `previous` will point at
  previousFolder: string;  // its folder name (the pending marker's `from`)
}

/** live = dirname(layout.packageDir). If live is <version>/ the old build goes to `aside` and previous points there;
 *  if live is already a <version>~<sha8>/ (after a rollback) previous stays on live and <version>/ (a failed build) is
 *  moved aside so pruning removes it later. */
export function planRebuildSwap(layout, version, staged): RebuildPlan

/** previous -> plan.previousPkg; rename target -> aside (if any); rename staged -> target; current -> target/aom-runner.
 *  If `aside` already exists (and is not live or previous) it is removed first. On a failure after the first rename the
 *  first rename is undone and `previous` restored, then it throws. Never rmSync()s a folder current or previous resolves to. */
export function swapRebuild(layout, plan: RebuildPlan): string /* the new package dir */
```

`pruneVersions(layout, keep)`: besides `keep`, never remove a folder that `realpath(current)` or `realpath(previous)`
lies in (belt and braces for requirement 3 / AC 8). `installedVersions` keeps its regex (it already matches
`1.10.2~a1b2c3d4`); tighten it to `/^\d+\.\d+\.\d+[^/]*$/` only if a test shows a need.

### 6. Markers (`layout.ts`) and the launcher

Additive keys; old readers ignore them, old writers omit them:

- `update-pending`: `from` (now a folder name, e.g. `1.10.2~a1b2c3d4`), `to` (the version = folder), `deadline`, plus
  `fromSha`, `toSha`, `toStamp`. `PendingUpdate` gains `fromSha?`, `toSha?`, `toStamp?`.
- `update-failed`: `version`, `at`, `reason`, plus `sha`, `stamp`. `FailedUpdate` gains `sha?`, `stamp?`.
- Launcher in `scripts/package-runner.sh`: when it rolls back, also read `toSha`/`toStamp` from the pending file and
  write `sha=`/`stamp=` lines into `update-failed` (omit when empty). Its folder and floor checks already work with
  `~sha8` folders; add a short test in `runner-release-scripts.test.ts` if that suite runs the launcher, else a comment.
- `layout.ts` header comment: add the `<version>~<sha8>/` line and the new keys.

### 7. `hello`, server, web

- `packages/shared/src/protocol/runner.ts` `HelloSchema`: add
  ```ts
  /** 1.10.3: the build this runner runs (first 8 hex of its tgz sha256, and the manifest's buildStamp when known). Absent: older runner or no installer layout. */
  build: z.object({ sha8: z.string().regex(/^[0-9a-f]{8}$/), stamp: z.number().int().positive().optional() }).optional().catch(undefined),
  ```
- Runner: `runner.ts` option `installedBuild?: () => BuildId | null` (wired in `cli.ts` beside `releaseProof`, from
  `detectLayout(process.argv[1])` + `readInstalledBuild`); `buildHello` adds `build` in both branches (the refused one
  too). `cli.ts` `releaseProof` passes the installed sha to `readReleaseProof`. `connection/client.ts` needs no change
  (it forwards the object).
- Server migration `apps/server/migrations/30xx_workstation_runner_build.sql` (next free number at build time):
  `ALTER TABLE workstations ADD COLUMN IF NOT EXISTS runner_build text, ADD COLUMN IF NOT EXISTS runner_build_stamp bigint;`
- `handlers.ts` hello: the `UPDATE workstations SET ...` also sets `runner_build=$9, runner_build_stamp=$10`
  (`msg.build?.sha8 ?? null`, `msg.build?.stamp ?? null`): a hello without build clears it (another runner may now
  serve this workstation). No event change: these are operational columns like `runtimes`.
- `projections/rebuild.ts`: add both columns to the `_save_ws` select and the restore `UPDATE`.
- `packages/shared/src/api/workstations.ts` `WorkstationDtoSchema`: `runnerBuild: z.string().nullable().optional()`,
  `runnerBuiltAt: IsoTime.nullable().optional()`; `queries/misc.ts` maps them (`new Date(Number(stamp)).toISOString()`).
- `apps/web/src/pages/Workstations.tsx` `WorkstationCard`: `runner 1.10.2 (build a1b2c3d4)` when `runnerBuild` is set,
  `runner 1.10.2` otherwise; a `title` with the built time when known. Keep the existing join with ` · `.

### 8. Docs

- `docs/RUNNER.md` "Updates": the cycle ("when the server's version is newer, **or the same version as a newer signed
  build**: same version, different sha256, later `buildStamp`, signature verified; never an unsigned, unstamped or
  older-stamped one, never a pin"), the layout block (add `1.10.2~a1b2c3d4/aom-runner/  an older build of the same
  version, kept for rollback` and the new marker keys), the swap at switch time, Rollback ("a failed build is not tried
  again; a newer build of the same version is"), Reporting (`hello.build`, the page shows `version (build sha8)`),
  Releasing (`runner-manifest.mjs` stamps every build; a rebuild reaches runners within a day without a version bump;
  every rebuild has a new sha because the tarball is not reproducible) and the Signed updates list (`buildStamp` is
  covered by the signature; older runners ignore it).
- `apps/runner/README.md` has no self-update section: no change needed beyond a pointer if the builder adds one.
- `CHANGELOG.md` `[Unreleased]`: one Fixed line.

## Files to change

| Area | Files |
| --- | --- |
| Shared | `packages/shared/src/security/index.ts` (manifest `buildStamp`), `protocol/runner.ts` (hello `build`), `api/workstations.ts` (DTO) |
| Signing | `scripts/runner-manifest.mjs`, `scripts/package-runner.sh` (header comment, launcher `sha=`/`stamp=`) |
| Runner update | new `update/build.ts`; `update/updater.ts`, `apply.ts` (VerifiedRelease.stamp, stageRelease rebuild mode, planRebuildSwap/swapRebuild, pruneVersions guard), `layout.ts` (markers, header), `rollback.ts`, `proof.ts` |
| Runner wiring | `runner.ts` (`buildHello`, option), `cli.ts` (wire `installedBuild`, proof sha) |
| Server | migration, `runner-gateway/handlers.ts` (hello UPDATE), `projections/rebuild.ts`, `queries/misc.ts` |
| Web | `pages/Workstations.tsx` |
| Tests | `apps/runner/test/update-build.test.ts` (new: `decideOffer`, `folderVersion`, `readInstalledBuild`), `update-updater.test.ts`, `update-apply.test.ts`, `update-rollback.test.ts`, `update-signed.test.ts`, `runner-release-scripts.test.ts`, `update-helpers.ts` (`releaseFetch` takes `sha256`/`stamp`, `makeInstall` writes `.sha256` + manifest), shared protocol test, `apps/server/test/runner-gateway.test.ts` (hello with/without build), `apps/web/src/test/workstations-page.test.tsx` |
| Docs | `docs/RUNNER.md`, `CHANGELOG.md` |

## Acceptance criteria -> design

| AC | Where | Test |
| --- | --- | --- |
| 1. same version, same sha -> no update | `decideOffer` `same_build` | `update-build.test.ts` table + `update-updater.test.ts` (stage not called) |
| 2. same version, sha B, stamp T2 > T1, signed -> applied | `decideOffer` `rebuild`, `stageRelease({rebuild})`, `swapRebuild` | `update-updater.test.ts`: check -> idle -> switch; pending has `toSha`; restart called |
| 3. older stamp -> no update | `older_stamp` | table |
| 4. bad signature -> refused, nothing staged | `verifyUpdate` (unchanged) before `decideOffer` | `update-updater.test.ts` with a tampered minisig: state `failed`, stage spy not called, no `.update-next-*` |
| 5. no stamp -> no update | `no_stamp` | table |
| 6. lower version, newer stamp -> no update | `older_version` (checked before any stamp) | table |
| 7. B fails probation, rolled back to A; B again not retried; C newer stamp installed | `rollback()` writes `sha`/`stamp`; `failedBlocks`; `unmanagedReason` accepts `~sha8`; `planRebuildSwap` from a `~sha8` live folder | `update-updater.test.ts` scenario on a temp install: A in `1.10.2/` -> B swap -> overdue + reachable -> rollback (current -> `1.10.2~A`) -> new Updater from `1.10.2~A` -> offer B: `rolled_back`, no stage -> offer C: staged, swapped (`1.10.2/` = C, `1.10.2~B` aside, previous -> `1.10.2~A`) |
| 8. layout after a rebuild; prune keeps it | `swapRebuild`, `pruneVersions` guard, confirm keeps `pending.from` | `update-apply.test.ts`: `<version>/.sha256` = B, `<version>~sha8(A)/.sha256` = A, `readlink(previous)` = aside, `current` = `<version>/aom-runner`; confirm -> aside survives prune |
| 9. manifest with `buildStamp` through the old path | schema non-strict; `verifyUpdate` | `update-signed.test.ts`: signed manifest with `buildStamp` for a strictly newer version verifies and installs; and a manifest parsed by the shape a 1.10.2 runner uses (the schema without the field) still parses (`RunnerReleaseManifestSchema.omit({buildStamp: true}).parse(...)` or a copy of the old shape) |
| 10. hello carries sha8; page shows it / version alone | `HelloSchema.build`, `buildHello`, handlers, DTO, `WorkstationCard` | shared protocol parse (with/without/malformed `build`), server gateway test stores and clears `runner_build`, web test renders `runner 1.10.2 (build a1b2c3d4)` and `runner 1.10.2` |
| 11. UAT: two deploys in a row | all of the above; no Guildwise-Cloud change | Manual. Precondition: the first build with this change is on the UAT workstation (see Bootstrap). |
| Test plan 2: script output | `runner-manifest.mjs` | `runner-release-scripts.test.ts`: `buildStamp` is an integer >= the time before the run; a second run gives a larger value; signing and verifying a stamped manifest still works (`runner-release-signing.test.ts`) |

## Risks

1. **The two renames of the swap** (see option C3). Tiny window; recovery is a re-run of the installer. Documented.
2. **Moving the live folder under a running process.** Only at switch time, after `quiesce()`, immediately followed by
   the restart. Anything the old process lazily loads in that instant comes from a build of the same version.
3. **Clock skew between packaging machines** could order two builds wrongly. A wrong order means one build is not
   installed (never a downgrade in version, never an unsigned build). Accepted.
4. **Every rebuild restarts runners** (non-reproducible tarball). UAT only in practice: production releases bump the
   version anyway.
5. **Folder name vs version.** Every place that turns `pending.from`, a folder name or `packageDir` into a version must go
   through `folderVersion`. Grep for `versionDir(`, `pending.from`, `atOrAboveFloor(` in `update/` during the build.
6. **Old launchers** write `update-failed` without `sha`: treated as "the whole version failed" (today's rule). Only
   pre-change builds have such launchers, and they never do a same-version swap.

## Out of scope

- No change to the signing key, minisign verification, `verifyUpdate`'s trust rules or the floor.
- No Guildwise-Cloud change: `deploy/gwp` keeps calling the packaging unchanged.
- The installer (`common.sh`) needs no change.
- GWP-2 (release signing per target) shares the signing area conceptually. The planning note found no file overlap and
  this design does not touch the files it names (`release/signing.ts`, `routes/release-signing.ts`, `ReleaseSigning.tsx`),
  so no grouping. If GWP-2 changes `runner-manifest.mjs` or `package-runner.sh`, expect a small merge there.
