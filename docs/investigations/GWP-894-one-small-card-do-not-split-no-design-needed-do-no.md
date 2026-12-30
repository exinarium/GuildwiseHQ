# GWP-894: Dependency audit, newer minimatch and tar

Base: `ae26091fa` (origin `development`). Investigated on 2026-12-30, around 03:30 UTC.

## Question

The core CI check "Dependency audit" has been red since 2026-12-30 (run 52669762644, commit ae26091fa) because of two
new advisories:

- minimatch, GHSA-p9q2-3w37-w9wr (moderate): affects 11.0.0 up to 11.0.24, fixed in 11.0.25. The lockfile has 11.0.10.
- tar, GHSA-q375-c72j-q2hj (low): affects versions up to 8.2.0, fixed in 8.2.1. The lockfile has 8.1.9.

The fix: raise the existing overrides in `pnpm-workspace.yaml`, renew `pnpm-lock.yaml` for these two packages only,
respect the minimum release age, and keep the desktop packaging working.

## Findings

### CI command

`.github/workflows/ci.yml`, job `audit` (name "Dependency audit"), step "Audit the lockfile (any severity fails)":

```
pnpm audit --audit-level low
```

This job has no install step; it audits the lockfile only. The desktop packaging runs in job `desktop`
(`pnpm --filter @aom/desktop build` and `pnpm --filter @aom/desktop package`, then a smoke start), and it uses tar
through app-builder-lib.

### Baseline (pnpm 12.30.1, the `packageManager` pin, on a scratch copy of ae26091fa)

`pnpm audit --audit-level low` exits 1 with `2 vulnerabilities found, Severity: 1 low | 1 moderate`:

- minimatch `>=11.0.0 <11.0.25`, 17 paths (for example `apps__server>@fastify/static>glob>minimatch` and
  `apps__desktop>electron-builder>dmg-builder>app-builder-lib>minimatch`).
- tar `<=8.2.0`, 4 paths, all under `apps__desktop>electron-builder>…>app-builder-lib` (directly, and through
  `@electron/rebuild>node-gyp`).

### What is in the lockfile now

| Package | Version | Who uses it | Declared range |
|---|---|---|---|
| minimatch | 11.0.10 | app-builder-lib 26.18.0 | `^10.2.5`, changed to `^11.0.8` by override `minimatch@>=7 <11` |
| minimatch | 11.0.10 | glob 14.0.7 | `^11.0.5` (no override matches) |
| minimatch | 11.0.10 | @electron/asar 4.3.4 | `^11.0.1` (no override matches) |
| minimatch | 5.1.9 | another major, not in the advisory range | stays |
| tar | 8.1.9 | app-builder-lib 26.18.0 | `^7.5.7`, changed to `^8.0.2` by override `tar@<8.0.2` |
| tar | 8.1.9 | node-gyp 13.2.0 | `^8.0.2` (no override matches) |

The `overrides:` block echoed at the top of the lockfile (lines 195-198) must change together with the workspace file.

There is no tar on a major below 8 in the tree, so the constraint about tar copies on another major does not apply.

### Minimum release age

`pnpm-workspace.yaml` does not set `minimumReleaseAge`, so pnpm's default applies (one day, as GWP-117 and GWP-552
record). `minimumReleaseAgeExclude` lists only the AI SDK packages and needs no new entry. During resolution pnpm
itself picks the newest version in range that is older than one day, so the chosen versions meet AC 4 by construction.
The test renewal below reported "Lockfile passes supply-chain policies".

Publish times (npm registry, UTC):

| Package | Version | Published | Older than 24 h at 2026-12-30 03:30 |
|---|---|---|---|
| minimatch | 11.0.25 (first fixed) | 2026-12-25 21:29 | yes |
| minimatch | 11.0.30 | 2026-12-28 23:01 | yes (chosen by pnpm now) |
| minimatch | 11.0.31 | 2026-12-29 16:50 | no, becomes eligible on 2026-12-30 16:50 |
| tar | 8.2.1 (first fixed) | 2026-12-25 00:32 | yes |
| tar | 8.2.3 (newest) | 2026-12-28 00:16 | yes (chosen by pnpm) |
| brace-expansion | 5.1.6 | 2026-12-17 09:29 | yes |
| @isaacs/nonrecursive-glob-match | 1.1.14 | 2026-12-28 22:05 | yes |

So the minimatch result depends on when the lockfile is renewed: 11.0.30 before 2026-12-30 16:50 UTC, and 11.0.31
after that (it has the same dependency ranges). Either is correct. The builder records the one that pnpm picks.

### A renewal cannot touch only minimatch and tar

I ran the change in a scratch copy (`git archive` of ae26091fa, pnpm 12.30.1, `pnpm install --lockfile-only
--ignore-scripts`). Four kinds of extra lines appear, and pnpm cannot avoid them:

1. **Dependencies of the new minimatch.** minimatch 11.0.25 and later declare `brace-expansion ^5.1.6` and
   `@isaacs/nonrecursive-glob-match ^1.1.13` (11.0.30 and later: `^1.1.14`). 11.0.10 asked for `^5.0.12` and `^1.1.0`.
   As a result, brace-expansion goes from 5.0.12 to 5.1.6 and @isaacs/nonrecursive-glob-match from 1.1.0 to 1.1.14. Both
   are used only by minimatch 11. brace-expansion 5.1.6 still asks for `balanced-match ^4.0.2`, so balanced-match stays
   at 4.0.4. brace-expansion 2.1.8, used by minimatch 5.1.9, stays the same.
2. **Peer dedupe.** tsup's optional peer `postcss` moves from 8.5.28 to 8.5.32, a version the lockfile already has. The
   `postcss@8.5.28` entries and the duplicate `tsup@8.5.1(…postcss@8.5.28…)` and `postcss-load-config@6.0.1(…8.5.28…)`
   snapshots are removed, and the two importer lines for tsup (root and one workspace package) are updated.
3. **Peer metadata.** `ajv-formats@3.0.1` gets its `peerDependencies: ajv ^8.0.0` (optional) block.
4. The `overrides:` echo in the lockfile header.

A test that changed only the tar override produced the same lines from points 2 and 3. They come from pnpm
re-resolving peers whenever the overrides change, not from minimatch or tar. The same postcss dedupe happened in GWP-555,
and it was accepted there (ledger 68d1336c).

This conflicts with AC 3 and with the constraint "if the renewal moves anything other than minimatch or tar, stop and
report it". I asked on the card thread (a non-blocking question, recommending "Accept"). **The builder must not commit
the lockfile until that answer is on the card.** If the answer is "Refuse", park the card with a question. Do not
hand-edit the lockfile to keep postcss 8.5.28.

### Result of the test renewal

- `pnpm audit --audit-level low`: `No known vulnerabilities found`, exit 0.
- `pnpm install --frozen-lockfile --lockfile-only`: passes ("Lockfile passes supply-chain policies").
- No minimatch from 11.0.0 to 11.0.24 is left; minimatch 5.1.9 is unchanged. No tar at 8.2.0 or below is left.
- Lockfile diff: 32 insertions and 75 deletions, made up only of the lines listed above.

### API check for the desktop packaging

- tar: app-builder-lib calls `require("tar")` and uses `create` (targets/archive.js) and `extract` (util/electronGet.js).
  node-gyp 13.2.0 calls `require('tar')`. Loaded with `require()`, the CommonJS entries of tar 8.1.9 and 8.2.3 both
  export 45 names, including `create`, `extract`, `c` and `x`. In 8.2.x the `.` export moved from
  `dist/commonjs/server/index.min.js` to `dist/commonjs/index.min.js`; the public API stays the same.
- minimatch: the top-level exports of 11.0.10 and 11.0.30 are the same, including the `Minimatch` class that
  app-builder-lib uses. The only difference is in the type declarations: `minimatch` is declared as a function plus a
  namespace instead of a const with properties.

The desktop CI job (build, package and smoke start on three systems) is the end-to-end proof, so AC 7 needs that job
green.

## Options

| Option | Result |
|---|---|
| A. Raise both minimatch overrides and the tar override, with the selector bound set to the fixed version (recommended) | All 11.x copies, including those that come through glob and asar, are re-resolved to the new version. Every tar copy is re-resolved too, including node-gyp's. Audit clean. The extra lines are listed above. |
| B. Raise only the targets and keep the old selectors (`minimatch@>=11 <11.0.8`, `tar@<8.0.2`) | The selector then says "no fix before 11.0.8" while the target says 11.0.25, which reads wrong. The lockfile result is the same. Rejected. |
| C. Widen the selectors (`minimatch@^11`, `tar@<9`) | Not needed: the test showed option A already moves the copies that come through glob, asar and node-gyp. Use it only as a fallback if a later renewal leaves 11.0.10 or 8.1.9 behind. |
| D. Add new overrides, or ignore the advisories | Not allowed by the card. |

## Design

### Files

Only `pnpm-workspace.yaml` (three override lines and their comments) and `pnpm-lock.yaml`. No package.json,
`patchedDependencies`, `patches/`, CI workflow or pnpm pin changes.

### `pnpm-workspace.yaml`: the overrides block after the change

```yaml
  'glob@>=14 <14.0.6': '^14.0.6'
  # minimatch has no fix before 11.0.25 (GHSA-p9q2-3w37-w9wr, CPU DoS when compiling some patterns).
  'minimatch@>=11 <11.0.25': '^11.0.25'
  # electron-builder 26 asks for semver ~7.7.3; 7.8.6 has the range-parsing ReDoS fix.
  'semver@>=7 <7.8.6': '^7.8.6'
  # minimatch has no fix before 11.0.25 (GHSA-p9q2-3w37-w9wr); app-builder-lib uses only the Minimatch class, which 11
  # keeps.
  'minimatch@>=7 <11': '^11.0.25'
  # tar has no fix before 8.2.1 (GHSA-q375-c72j-q2hj, a Windows drive root bypasses preservePaths); app-builder-lib calls
  # only create() and extract() with options tar 8 keeps.
  'tar@<8.2.1': '^8.2.1'
```

Keep the order of the entries and change nothing else in the block. Wrap comments at about 120 columns, like the
comments around them. The plain-words lint does not scan YAML, and Biome does not check YAML either.

### Renewing the lockfile

Builders cannot write `pnpm-lock.yaml`. After committing the workspace change:

1. Try `aom devops install pnpm` once (ledger 0c094662 says the patchedDependencies refusal was fixed). Use the result
   only if `pnpm-lock.yaml` actually changed and step 3 passes.
2. Otherwise, ask DevOps or the owner through a card question to run, once, from the worktree root, with pnpm 12.30.1:
   `pnpm install --lockfile-only --ignore-scripts`, then `pnpm install --frozen-lockfile`. Ask them to send back the
   output, `git diff --stat` and `sha256sum pnpm-lock.yaml`. Never run it inside a submodule, and do not use
   `pnpm update`.
3. Check the result yourself before committing:
   - `git diff pnpm-lock.yaml` contains only: the overrides echo; minimatch 11.0.10 → 11.0.30 or 11.0.31 (packages
     entry, snapshot, and the references from @electron/asar, app-builder-lib and glob); tar 8.1.9 → 8.2.3 (entry,
     snapshot, and the references from app-builder-lib and node-gyp); brace-expansion 5.0.12 → 5.1.6;
     @isaacs/nonrecursive-glob-match 1.1.0 → 1.1.14; the postcss 8.5.28 removal with its tsup and postcss-load-config
     snapshots and the two tsup importer lines; and the ajv-formats peer block. Anything else means you stop and ask.
   - `grep -nE "minimatch@11\.0\.([0-9]|1[0-9]|2[0-4]):|tar@(8\.[01]\.|8\.2\.0)" pnpm-lock.yaml` finds nothing, and
     `minimatch@5.1.9` is still there.
   - `npm view minimatch@<chosen> time` and the same for tar: both versions are older than 24 h (pnpm enforces this
     anyway).
   - `pnpm audit --audit-level low`: "No known vulnerabilities found".
   - `pnpm install --frozen-lockfile`, `pnpm -r --if-present typecheck`, `pnpm lint`, and the build.
4. Commit the lockfile as its own commit after the workspace commit, so the reviewer can read each one separately.

### Risks

| Risk | Mitigation |
|---|---|
| The extra lockfile lines are refused | Question asked during design, with the GWP-555 precedent. Do not commit the lockfile without the answer. |
| A later renewal keeps 11.0.10 or 8.1.9 for glob, asar or node-gyp | The grep and the audit in step 3 catch it. Fallback: option C selectors (`minimatch@^11`, `tar@<9`) as an edit of the existing lines. |
| tar 8.2.x breaks electron-builder packaging | The CommonJS API is the same (checked). The CI `desktop` job (package and smoke start on Linux, macOS and Windows) must be green. |
| The minimatch version changes between design and renewal (11.0.31 becomes eligible) | Expected. Record the actual version; its dependency ranges are the same as 11.0.30's. |

## Acceptance criteria mapping

| AC | Covered by |
|---|---|
| 1. Overrides raised, comments name the advisory and the fixed version | The workspace block above |
| 2. No minimatch from 11.0.0 to 11.0.24, no tar at 8.2.0 or below, other majors unchanged | Step 3: grep and audit; minimatch 5.1.9 stays |
| 3. The lockfile diff touches only minimatch and tar | Cannot be met as written: four extra kinds of change (see Findings), asked on the card |
| 4. Versions older than 24 h, no exclude entry | pnpm's default minimum release age and the publish table above; no `minimumReleaseAgeExclude` change |
| 5. CI audit command clean locally and on CI | `pnpm audit --audit-level low` in step 3, then the CI run |
| 6. Frozen install from a clean checkout | Step 3 and the CI jobs that install with `--frozen-lockfile` |
| 7. Lint, typecheck, build and the desktop CI job pass | Step 3 and the CI `desktop` job |
| 8. Handoff lists versions before and after, the audit command, who renewed and with which pnpm | Builder handoff: minimatch 11.0.10 → 11.0.30 (or .31), tar 8.1.9 → 8.2.3, brace-expansion 5.0.12 → 5.1.6, @isaacs/nonrecursive-glob-match 1.1.0 → 1.1.14, postcss peer 8.5.28 → 8.5.32 |
