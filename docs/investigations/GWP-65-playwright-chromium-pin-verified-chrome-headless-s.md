# GWP-65: Playwright Chromium: pin verified chrome-headless-shell digests, close the lockfile and README gaps

## Question

The Playwright Chromium install (`playwright-chromium` tool) shipped inert: `PLAYWRIGHT_CHROMIUM.builds['1254'].files` in
`apps/runner/src/toolchain/pins.ts` is empty (ledger 10cd744f). This card:

1. pins the sha256 of `chrome-headless-shell-<platform>.zip` for Chrome 158.0.8127.18 (revision 1254): linux64 required,
   the others only with verified digests;
2. stops an E2E repository with no committed lockfile from showing Not ready on a platform where no browser applies;
3. corrects `e2e/README.md` step 3 about `PLAYWRIGHT_BROWSERS_PATH`.

Not in scope: `pinned-fetch.ts` (GWP-64), `storage/pdf.ts` (GWP-66), the Playwright version and revision (stay 1.65 -> 1254).

## Findings

### F1. How the lockfile message reaches Not ready today

- `detectPlaywright` (`playwright.ts:128`) sets `params.playwrightPin = 'none'` when the repository has an E2E suite but no
  lockfile names a Playwright version.
- `playwrightVersionFor` (`playwright.ts:150`) returns `null` for that request.
- `ensureTool` (`ensure.ts:1064-1069`) and `planEnvironment` (`ensure.ts:311-315`) skip the tool only when
  `chromiumBuildFor(...)` returns `reason: 'platform'`. That needs a version (`v ? chromiumBuildFor(...) : null`), so with
  no version `b` is `null` and the skip never fires, even when no platform is pinned at all, which is the case today.
- The probe then looks for `chromium_headless_shell-none/INSTALLATION_COMPLETE` (stacks.ts:784-791), finds nothing, and the
  user installer runs `playwrightChromiumUserInstall`. That throws `no pinned Playwright version: commit the repository
  lockfile ...` (`playwright.ts:239-242`) **before** it checks the platform (`playwright.ts:243-245`).
  `ensureTool` reports `failed`, which counts toward Ready. `planEnvironment` reports it as a problem
  ("the download could not be planned").
- So the decision order is wrong in three places: version first, then platform. It has to be platform first.

A second, smaller case: a tester role with no E2E suite (`ensure.ts:615-623`, params `{}`) on a runner whose own
`playwright-core` version cannot be read also gets `version = null`. It gets the same lockfile message, although there is
no repository to commit a lockfile in. That item is advisory, but the message is wrong.

### F2. Where `PLAYWRIGHT_BROWSERS_PATH` comes from

- Tester shifts: `supervisor.ts:2166-2185` sets it only when `<toolchainsRoot>/playwright-browsers` **exists** and the
  sandbox can read it, then adds `testerBrowserNote`. The tool box (`box/tool-box.ts:637-643`, `browsersOf`) and run
  environments (`runs/manager.ts:1213,1264`) use the same rule.
- The folder is created only by the verified installer, which runs only on a pinned platform. So in practice the variable
  is set only on a pinned platform once Check again has installed the browser. On an unpinned platform it is never set.
  `e2e/README.md` step 3 says the runner always sets it.

### F3. `aom fetch-pinned` cannot produce these digests, even after GWP-64

`fetchPinned` (`pinned-fetch.ts:515-519`) refuses any request without exactly one of `--sig` or `--checksums`, and the
docs (`docs/RUNNER.md` "Pinned upstream files") say the same. Neither Playwright (cdn.playwright.dev) nor Chrome for
Testing (storage.googleapis.com/chrome-for-testing-public) publishes a signature or a checksum file for these zips. So the
parent card's plan to fetch both sources with `aom fetch-pinned` and compare does not work. GWP-64's redirect fix does not
change this.

I raised this as a non-blocking question on this card. My recommendation: DevOps downloads each zip from both hosts
outside the sandbox (`curl -fsSL`, then `sha256sum`) and posts both digests per platform in the GWP-65 thread, and the
owner approves them there. A follow-up card could add a two-source mode to `aom fetch-pinned` (download two URLs, print
the sha256 only when they agree, log it on the card), but this card does not need to wait for it.

My sandbox cannot reach either host (managed allowlist), so this report contains **no digest values**. The builder pins
nothing until the approved values are in the thread.

### F4. The runtime download does not depend on GWP-64

The user-space installer downloads with the global `fetch(url, { redirect: 'follow' })` (`user-install.ts:199,206`), not
through `pinned-fetch.ts`. A redirect from cdn.playwright.dev keeps working, and the sha256 check is in the installer.
GWP-64 is needed by this card only as the planned (but unusable, F3) route to the digests.

### F5. Existing coverage to keep

- `toolchain-playwright-pins.test.ts`: every shipped entry is 64-hex (the empty-digest test from 10cd744f), has `.zip` and
  a `dir`, every version points at a build, and an unpinned platform is not managed.
- `toolchain-playwright.test.ts` mocks `pins.ts` with a file for all four platforms. Its flows already cover:
  - installed once and the second check downloads nothing;
  - a checksum mismatch fails the item;
  - one libraries item (`chromiumLibrariesReport`) and Ready stays;
  - an unknown version fails;
  - an E2E suite without a lockfile pin fails on a pinned platform.
- `user-install.test.ts:860-900`: the real installer into `playwright-browsers/chromium_headless_shell-<rev>`, the
  `present` marker (second call is a no-op) and a corrupt archive leaving nothing.

## Options

### Lockfile gap

| Option | Effect | Verdict |
|---|---|---|
| A. Patch the two `ensure.ts` call sites only (`chromiumPlatformPinned` before the version) | Fixes Check again. The resolver still checks version before platform, so any other caller of the resolver (setup, the plan) can still hit the wrong order | Partial |
| **B. One decision function in `playwright.ts` used by `ensureTool`, `planEnvironment` and the resolver** | One order everywhere: platform, then version, then build. Skip and fail are told apart in one place | **Chosen** |
| C. Drop the lockfile requirement when there is no version | Breaks the constraint: on a pinned platform a missing lockfile must stay Not ready | Rejected |

### Digest source

| Option | Verdict |
|---|---|
| **1. DevOps: curl from both hosts plus sha256sum outside the sandbox, both values posted, owner approves** | Recommended (asked on the card) |
| 2. Owner hashes on their own machine | Fine, slower |
| 3. New two-source mode in `aom fetch-pinned` first | Best audit trail. Separate card (suggest it on the backlog), not a blocker for this one |

## Recommendation and design

### 1. `apps/runner/src/toolchain/playwright.ts`

Add one decision function and use it everywhere the Chromium item is judged.

```ts
const NOT_MANAGED = "Playwright's Chromium is not managed by Guildwise on this platform";
export const NO_LOCKFILE_PIN =
  'no pinned Playwright version: commit the repository lockfile (pnpm-lock.yaml, package-lock.json, yarn.lock or bun.lock) so the matching browser can be installed';

/** Is a Chromium download pinned for this platform in any build? None: the tool does not apply here. */
export const chromiumPlatformPinned = (platform: Platform, arch: string): boolean =>
  Object.values(PLAYWRIGHT_CHROMIUM.builds).some((b) => `${platform}-${arch}` in b.files);

/**
 * What a `playwright-chromium` request means on this machine, decided in this order: platform, version, build.
 * skip: not applicable here (advisory, never decides Ready). fail: applies but cannot be met (Not ready).
 */
export type ChromiumRequest =
  | { kind: 'build'; version: string; build: Extract<ChromiumBuild, { ok: true }> }
  | { kind: 'skip'; message: string }
  | { kind: 'fail'; message: string };

export function chromiumRequestFor(params: Params, platform: Platform, arch: string): ChromiumRequest {
  if (!chromiumPlatformPinned(platform, arch)) return { kind: 'skip', message: NOT_MANAGED };
  const version = playwrightVersionFor(params);
  if (!version)
    return params.playwrightPin === 'none'
      ? { kind: 'fail', message: NO_LOCKFILE_PIN } // an E2E suite on a pinned platform: the lockfile is required
      : {
          kind: 'skip',
          message: "no Playwright version applies: no E2E suite pins one and the runner's own playwright-core version is unknown",
        };
  const b = chromiumBuildFor(version, platform, arch);
  if (b.ok) return { kind: 'build', version, build: b };
  return b.reason === 'platform' ? { kind: 'skip', message: b.message } : { kind: 'fail', message: b.message };
}
```

- `chromiumBuildFor` reuses `chromiumPlatformPinned` for its first check and `NOT_MANAGED` for the message. Its behaviour
  does not change.
- `playwrightChromiumUserInstall` becomes:
  `const r = chromiumRequestFor(ctx.params, ctx.platform, ctx.arch); if (r.kind === 'skip') return null;`
  `if (r.kind === 'fail') throw new UserInstallError(r.message);`, then the existing plan built from `r.build`. The
  message text stays the same, so the existing test regex `/no pinned Playwright version/` still matches.
- `installPlaywrightChromium` and `runnerChromiumStatus` stay as they are.

### 2. `apps/runner/src/toolchain/ensure.ts`

- `ensureTool`: replace lines 1064-1069 with:

  ```ts
  if (spec.id === PLAYWRIGHT_TOOL_ID) {
    const r = chromiumRequestFor(params, deps.platform, process.arch);
    if (r.kind === 'skip') return { ...base, status: 'skipped', detail: r.message };
    if (r.kind === 'fail') return { ...base, status: 'failed', detail: r.message };
  }
  ```

  - The fail happens before the probe and the installer: nothing is downloaded or asked, and the reason is clear.
  - Keep the order: first `blocker`, then `allowInstalls === false` (TOOL_FOLDER_CHANGED), then this check.
  - Optional `fix` for the lockfile case: "Commit the repository lockfile and check again."
- `planEnvironment`: replace lines 311-315 with the same call: `skip` continues, and `fail` does
  `problems.push(`${spec.name}: ${r.message}`); continue;`.
- `ensureEnvironment` line 467 already makes a `skipped` Chromium item advisory, so no change is needed there. The library
  report (`chromiumLibraryReport`/`chromiumLibraryCheck`) runs only after `ok`/`installed`, so it is unchanged.
- `stacks.ts` (`playwright-chromium.checks`) is unchanged: a request with no build still probes the `-none` folder, which
  is now reached only on the fail path, and that path returns before the probe.

Decision table (what the item reports):

| Platform pinned? | Repository | Result |
|---|---|---|
| no | any (lockfile or not) | `skipped`, "not managed on this platform", advisory, Ready unaffected |
| yes | E2E suite, lockfile names 1.65.x | install or ok (Ready once the browser is in the cache) |
| yes | E2E suite, no lockfile pin | `failed`: NO_LOCKFILE_PIN (Not ready, kept on purpose) |
| yes | E2E suite, unknown version (for example 1.99) | `failed`: "update the runner ..." (unchanged) |
| yes | tester role only, runner version unknown | `skipped`, "no Playwright version applies" (advisory) |
| yes, but this revision has no file for it | any | `skipped` (not managed) |

### 3. `apps/runner/src/toolchain/pins.ts`: only with approved values

When the owner-approved values are in the thread (per platform: the digest from cdn.playwright.dev and from
storage.googleapis.com, identical, plus the approval), add one entry per approved platform:

```ts
'1254': {
  browserVersion: '158.0.8127.18',
  files: {
    'linux-x64':    { path: 'linux64/chrome-headless-shell-linux64.zip',         dir: 'chrome-headless-shell-linux64',     sha256: '<approved 64-hex>' },
    // only those with approved digests:
    'linux-arm64':  { path: 'linux-arm64/chrome-headless-shell-linux-arm64.zip', dir: 'chrome-headless-shell-linux-arm64', sha256: '<approved>' },
    'darwin-x64':   { path: 'mac-x64/chrome-headless-shell-mac-x64.zip',         dir: 'chrome-headless-shell-mac-x64',     sha256: '<approved>' },
    'darwin-arm64': { path: 'mac-arm64/chrome-headless-shell-mac-arm64.zip',     dir: 'chrome-headless-shell-mac-arm64',   sha256: '<approved>' },
  },
},
```

- Update the doc comment: replace "No platform is pinned yet ..." with the platforms pinned, "read <date> from
  cdn.playwright.dev and storage.googleapis.com/chrome-for-testing-public, both agreed, approved by the owner on GWP-65".
  Keep the instructions for adding a platform.
- Never a placeholder, an empty string or a digest from one source. A platform without an approved value stays out.
- **No approved values in the thread at build time:** do every other part (sections 1, 2, 4 and 5, and the tests that do
  not depend on the shipped table), commit, then `aom question` the manager on the card and pin nothing. Do not compute a
  digest yourself.

### 4. Docs

`e2e/README.md`, step 3. Replace the `PLAYWRIGHT_BROWSERS_PATH` sentence with:

> **Browser.** On a platform whose Chromium download is pinned in the runner (`PLAYWRIGHT_CHROMIUM` in
> `apps/runner/src/toolchain/pins.ts`), the Development environment check installs Playwright's Chrome Headless Shell,
> checksum-verified, into the shared cache `<toolchainsRoot>/playwright-browsers` (by default
> `~/.local/share/guildwise/toolchains/playwright-browsers`). The runner then sets `PLAYWRIGHT_BROWSERS_PATH` to it in
> tester shifts. Do not run `playwright install` and do not override the variable. On a platform that is not pinned
> (Check again shows *Playwright Chromium* as skipped, "not managed on this platform"), the runner installs no browser and
> sets no `PLAYWRIGHT_BROWSERS_PATH`: ask DevOps for the browser
> (`aom devops "install Playwright's chromium-headless-shell for revision <rev> and tell me its PLAYWRIGHT_BROWSERS_PATH"`).
> Outside a shift set `AOM_E2E_DIR` yourself and install the browser with
> `pnpm exec playwright install chromium-headless-shell`.

Do not hard-code the list of pinned platforms in the README; point at `pins.ts`.

`docs/RUNNER.md`, the "browser for tester shifts (shared Playwright cache)" paragraph (around line 3465):

- Replace "**No platform is pinned yet:** ..." with the platforms that are now pinned and say that other platforms report
  `skipped`.
- Change the lockfile sentence: a repository without a lockfile pin fails the item **only on a pinned platform**. On an
  unpinned platform the item is `skipped` (advisory) whether or not there is a lockfile.
- State that `PLAYWRIGHT_BROWSERS_PATH` is set only when the shared cache exists, which means only on a pinned platform
  after Check again has installed the browser.
- Leave the PDF renderer sentence for GWP-66.

`CHANGELOG.md`: add an entry if the project's usual practice asks for one.

### 5. Tests (unit only)

`toolchain-playwright-pins.test.ts` (the shipped table, no mock):

- Keep the 64-hex test (the empty-digest rejection) and the other three as they are.
- Add these in the pin commit:
  - `'linux-x64'` is pinned for revision 1254.
  - Every entry's `path` and `dir` match the platform map: linux-x64 -> `linux64/...linux64.zip`, linux-arm64 ->
    `linux-arm64/...`, darwin-x64 -> `mac-x64/...`, darwin-arm64 -> `mac-arm64/...`.
  - No two entries share a digest (catches a copy-paste error).

`toolchain-playwright.test.ts`. The mock pins every platform, so simulate an unpinned platform with the existing
delete/restore pattern on `PLAYWRIGHT_CHROMIUM.builds['1254'].files['linux-x64']` (tests run on linux x64):

- `chromiumRequestFor`, the decision table above, one case per row, including "unpinned plus `playwrightPin: 'none'`
  gives skip".
- Resolver: unpinned platform plus `{ playwrightPin: 'none' }` returns `null` (no throw). On a pinned platform it still
  throws `/no pinned Playwright version/`.
- `ensureEnvironment`:
  - E2E suite without a lockfile on an unpinned platform: the item is `skipped`, `state` is `ready`, and
    `installer.calls === 0`.
  - With the platform pinned, the existing "an E2E suite without a lockfile pin fails clearly" still fails. Assert
    `state === 'failed'` as well as the detail.
- Tester role alone with no version (stub `runnerPlaywrightVersion`, or pass a request that resolves to null): the item is
  `skipped`, not the lockfile message.
- Keep "installs once, the second check downloads nothing" as the once-per-revision test.

`ensure-plan.test.ts` (or whichever file tests `planEnvironment`): an E2E repository without a lockfile on an unpinned
platform gives no problem and no action. On a pinned platform it gives the NO_LOCKFILE_PIN problem.

`user-install.test.ts`: the second-call no-op and the bad digest leaving nothing are already covered (lines 860-900).
Extend only if one of them is missing.

Run per file: `toolchain-playwright-pins`, `toolchain-playwright`, `toolchain-playwright-status`, `user-install`,
`ensure-plan`, `toolchain-ensure`, `setup-e2e-browser`. The note on GWP-36 says 7 `runSetup` cases may fail in an agent
sandbox on the policy-write guard; compare them with the base commit.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| 64-hex sha256 for linux64 (and each approved platform), no placeholder, empty-digest test passes | Section 3 plus the pins tests. Only with approved values |
| Card thread records both digests and the owner's approval | Non-blocking question asked in this shift (F3). The builder checks before pinning and asks if they are missing |
| Check again shows Ready, one download per revision into `<toolchainsRoot>/playwright-browsers`, shared | Existing installer (revision folder plus `INSTALLATION_COMPLETE`, `present`), made live by the pin. Unit: "installs once". Prod: manual after release |
| Tester shift runs `pnpm exec playwright test` with no DevOps request | Existing `supervisor.ts` env plus tester note once the cache exists. Manual after release |
| Missing libraries give the single ldd report | Unchanged `chromiumLibraryCheck`/`chromiumLibrariesReport`, reached once the pin makes the item `ok`/`installed`. Existing test; manual on a box without libnss3 |
| No-lockfile repository is not Not ready where no version applies or the platform is unpinned | Sections 1 and 2 (`chromiumRequestFor`, platform first) plus the tests |
| e2e/README.md step 3 | Section 4 |
| Unit tests for the pins and the lockfile gap | Section 5 |

## Risks

- **Digests not available at build time.** The pin part blocks on the owner, and the rest can land first. If the card
  has to merge without pins, the acceptance criteria for pins, Ready and the tester shift are not met. The owner decides
  (the builder asks; never a guessed value).
- **Mixed platform sets.** If only linux-x64 is pinned, macOS workstations keep `skipped`. That is intended and documented.
- **Ledger tension.** Several test-stage decisions say "do not ask DevOps for Chromium" (for example 74c58f75, f8baeb93).
  Those were waivers while nothing was pinned. The card now asks the README to tell testers on an unpinned platform to ask
  DevOps. The builder follows the card; the BA may want to note this when recording the card.
- **Early fail before the probe.** On a pinned platform without a lockfile, the item now fails without probing. Before,
  the probe of `chromium_headless_shell-none` always failed anyway, so nothing observable is lost.
- **Arch source.** The ensure path keeps `process.arch`, the same as today.

## Assumptions about unlanded dependencies

- GWP-64 changes only `pinned-fetch.ts` (redirect hops keep their query) and the fetch-pinned section of
  `docs/RUNNER.md`. It touches none of `pins.ts`, `playwright.ts`, `ensure.ts`, `stacks.ts` or `e2e/README.md`. If it does,
  rebase on it; the design does not change.
- GWP-64 does not add a mode to `aom fetch-pinned` for files without a signature or checksum file. If it does (for
  example a two-source compare), DevOps should use it to obtain the digests and the card thread should carry its
  fetch-pinned notes as the evidence.
- The runtime Chromium download does not go through `pinned-fetch.ts` (F4). If GWP-64 or GWP-66 moves `user-install`
  downloads onto the pinned-fetch path, recheck that a cdn.playwright.dev redirect still works.
