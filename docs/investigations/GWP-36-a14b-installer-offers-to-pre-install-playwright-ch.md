# GWP-36 (A14b): the installer offers to pre-install Playwright Chromium on a new workstation

Revised on 2026-12-02 after A14a (GWP-35) and A12.4 (GWP-30) landed (`development` 994bbc42). The section
"Assumption review against the landed code" lists what changed. Assumptions 3 and 4 held. Assumptions 1 and 2 held
only in part, and the design below has been changed to match the landed code.

## Question

How should the workstation installer offer to pre-install the Playwright Chromium browser as an opt-in part of the
A12 workstation profile? The install must use the same runner install path as A14a (same shared cache, same
checksum check, same version logic). Declining must change nothing, missing system libraries must give A14a's single
owner message without failing, and the help docs must describe the option.

## Findings

1. **The installer asks almost nothing itself; one runner screen asks the rest.** The served bash script
   (`apps/server/src/installer/templates/common.sh` + `linux.sh` / `macos.sh`, put together by
   `apps/server/src/installer/render.ts` `renderBash`) installs the baseline, pairs, and then calls
   `set_local_permissions` in common.sh. That function runs `guildwise-runner setup` **as the runner user** and
   passes on only the flags the person gave. `setup` shows the **one screen of choices** (`apps/runner/src/setup/`:
   `choices.ts` model, `screen.ts` render/edit, `options.ts` flags+`GUILDWISE_*` env, `setup.ts` writes the policy and
   runs installs).
2. **A12.4 landed in the same place.** The Standard/Strict trust profile is a block that `runSetup` asks once
   *before* the screen (`setup/trust.ts` `askTrustProfile`, `standardBlock`; it is "item 0" when edited from the
   screen). It has no flag and no env variable on purpose. The numbered screen items are still 1–10b (10a/10b are the
   ceiling items), so the **next free item number is `11`**.
3. **Precedent: item 6, yt-dlp.** It is an install offer on that screen, not a permission: `Choices.ytdlp`, the flags
   `--with-ytdlp`/`--no-ytdlp` and `GUILDWISE_WITH_YTDLP`, the edit question in `screen.ts`, and the install at the end
   of `runSetup` (`setup.ts` around l.480) through `deps.installExtra`. That is wired in `setup/command.ts` and wrapped
   in `keepingToolPin(policyDir(), …)`. A failure prints one line plus the "later" command and **does not fail setup**.
   yt-dlp was deliberately *moved out of* the bash installer into setup:
   `apps/server/test/installer-render.test.ts` "yt-dlp is not installed by the installer" asserts that the installer
   scripts have no install step of their own.
4. **Windows** (`templates/windows.ps1`) runs the same Linux bash script inside WSL. It forwards a fixed list of
   `GUILDWISE_*` variables (`$ForwardedVars`, l.31), and `installer-wsl.test.ts` checks that list. A new choice needs
   only a new entry there.
5. **What A14a (GWP-35) landed** (`apps/runner/src/toolchain/playwright.ts`, `ensure.ts`, `pins.ts`):
   - `installPlaywrightChromium({ version?, log, installer? }) → UserInstallResult` (`{ ok, detail }`). Without
     `version` it installs **the runner's own `playwright-core` version** (`playwrightVersionFor({})` →
     `runnerPlaywrightVersion()`). It is documented as "the installer's pre-install offer uses it" and is not called
     anywhere yet.
   - The shared cache is **`<toolchainsRoot>/playwright-browsers`** (`playwrightBrowsersPath()`), one folder per
     revision (`chromium_headless_shell-<rev>/INSTALLATION_COMPLETE`). That is **inside the tree-pinned Guildwise tool
     folder**, so a terminal install must keep the tree pin, exactly like yt-dlp (`keepingToolPin`).
   - The sha256 check is done by the user installer (`Archive.checksum`), and the `present` marker makes a second
     install a no-op.
   - The building blocks for a status exist but **there is no `status()` function**: `runnerPlaywrightVersion()`,
     `chromiumBuildFor(version, platform, arch)` (`ok`, or `reason: 'platform' | 'version'`), and
     `chromiumInstalled(browsersPath, revision)`.
   - **There is no CLI verb** to install the browser (no `playwright-browser install`).
     `guildwise-runner extras install` only knows `yt-dlp`.
   - The **missing-libraries message** is not returned by `installPlaywrightChromium`. `env.ensure` builds it after
     a successful install, in the private `chromiumLibraryReport(params, detected, deps, log)` (Linux only: `ldd` of
     the executable via `missingChromiumLibraries`, then the exported `chromiumLibrariesReport(missing, detected,
     osRelease)`, which returns a `ToolReport` with `detail` and an owner `fix` command). "Once" means one advisory
     item per check. No "already reported" state is stored anywhere.
   - **No platform is pinned yet.** `PLAYWRIGHT_CHROMIUM.builds['1254'].files` is `{}`. The ledger decision
     10cd744f says: "Ship with no pinned platforms (feature stays inert); add a test that rejects empty digests". So
     today `chromiumBuildFor` returns `reason: 'platform'` everywhere and `installPlaywrightChromium` returns
     `{ ok: false, detail: "…not managed by Guildwise on this platform" }`.
6. **The baseline already installs Chromium's system libraries.** `linux.sh` `baseline_group ... playwright` installs
   them in the single administrator authorisation, unless `--skip-baseline` is given, the package manager is unknown,
   or that group fails (then it only warns). The "missing libraries" path is real only in those cases. This card does
   **not** change the baseline. The new item installs no packages.
7. **Versions today:** the runner bundles `playwright-core ^1.65.0` (lockfile 1.65.0). GuildwiseHQ's `e2e/` pins
   `@playwright/test ^1.65.0` (lockfile 1.65.0). Both map to revision 1254. So a browser installed for "the runner's
   own version" is exactly the folder a later Check again for GuildwiseHQ looks for (`stacks.ts` probes
   `INSTALLATION_COMPLETE` in that folder), and nothing downloads again (AC2).

## Options

| | A. New item on the setup screen (recommended) | B. Separate `ask_yn` step in the bash installer | C. Implied by the Standard trust profile |
|---|---|---|---|
| Where the offer appears | `guildwise-runner setup` screen, after the A12 profile block | A new installer step "Browser for E2E tests" | Not shown; Standard means "install it" |
| Runs as | runner user (setup already does) | needs `runner …` via `as_runner` | runner (DevOps/env check) |
| Linux / macOS / Windows | all three, no extra code (Windows forwards one env var) | bash in linux.sh **and** macos.sh; Windows gets it through WSL | n/a |
| Can be re-offered later | yes: `guildwise-runner setup` again | only by re-running the installer | n/a |
| Fits existing decisions | same as yt-dlp (which was moved out of the bash installer on purpose) | goes against that decision; a second question outside the one screen | breaks "opt-in only"; mixes a permission with a download; A12.4's profile has no flag/env on purpose |
| Test surface | runner unit tests (choices/screen/setup) + installer flag pass-through | bash tests only | — |

**Option C is rejected.** The card says opt-in only, and a trust profile is about what DevOps may do, not about what is
downloaded at install. **Option B** would put the offer literally "in the installer script", but it adds a second
place that asks questions and duplicates the yt-dlp pattern the project already removed. **Option A** keeps one
screen, one place to change your mind, and the same code path on all three systems.

## Recommendation and design (Option A)

### Behaviour

- The setup screen gets one new line, **item `11`**, after 10b:
  `11  Browser for end-to-end tests (Playwright Chromium, about <size> MB, runner's own folder) ..... No`
  - **Default No** (opt-in) on a machine where the browser is not installed yet, and also under `--yes`, with no
    keyboard, or in a scripted install. It is Yes only when the person changes the line, passes
    `--with-playwright-browser`, or sets `GUILDWISE_WITH_PLAYWRIGHT_BROWSER=1`.
  - When the runner's own revision is already in the shared cache, the line shows `Installed` and is left out of the
    editable keys.
  - The edit question explains it in plain words: *"Download the browser that end-to-end tests use (Playwright
    Chromium, about <size> MB) into the runner's own folder now, so the first tester shift does not wait for it? With
    No, the environment check installs it later when a project needs it."*
  - The line is **left out when the runner has no pinned build for this platform and its own version**
    (`chromiumBuildFor(...).ok === false`, either reason). **Today that is every platform** (Finding 5: no digests are
    pinned yet, by decision). So the line stays hidden until a runner release pins the digests. That is the intended
    "inert until pinned" state. The unit tests cover the visible line through injected status.
- **Accept:** at the end of `runSetup` (after the policy is written, right after the yt-dlp block), setup calls
  `installPlaywrightChromium({ log })` **without `version`**. A14a then installs the runner's own Playwright version
  into the shared cache with the checksum check. On success, setup runs the library check (Linux only, see below).
  Setup prints one summary line:
  - ok: `  E2E browser      Playwright <ver> Chromium (rev <rev>) in <cache path>`
  - failed (download/checksum/not managed): `  E2E browser      not installed: <detail>. The environment check installs it when a project needs it (Check again), or run setup again with --with-playwright-browser`
  - missing libraries (install ok, `ldd` reports sonames): `  E2E browser      installed, but it cannot start yet: <report.detail>. <report.fix>`.
    This is the same text A14a's Check again shows, built by the same function.
  The exit code stays 0 in every case. Setup never runs a package manager install (it only probes managers with
  `--version` to name the owner's command, as A14a does).
- **Decline:** nothing is called, and the line `  E2E browser      not installed now (the environment check installs it when a project needs it)` is printed.
  A14a's Check again installs it later, exactly as without this card.
- **Installer (bash):** new flags `--with-playwright-browser` / `--no-playwright-browser` and
  `GUILDWISE_WITH_PLAYWRIGHT_BROWSER=1|0`, validated like `--with-ytdlp` and passed on to `runner setup`. The
  `set_local_permissions` note that lists the screen's topics also names "the browser for end-to-end tests". There is no
  new installer step: `STEP_TOTAL` (linux 16, macos 17) is unchanged, and the yt-dlp "no own install step" test keeps its meaning.
- **Installer (PowerShell):** add `'GUILDWISE_WITH_PLAYWRIGHT_BROWSER'` to `$ForwardedVars`. Nothing else changes.

### Small additions to A14a's module (revised: these did not exist)

`toolchain/playwright.ts`, a pure status for the runner's own version:

```ts
export type RunnerChromiumStatus =
  | { supported: false; reason: string }
  | { supported: true; version: string; revision: string; installed: boolean; browsersPath: string };

export function runnerChromiumStatus(o: { root?: string; platform?: Platform; arch?: string } = {}): RunnerChromiumStatus {
  const version = runnerPlaywrightVersion();
  if (!version) return { supported: false, reason: "the runner's playwright-core version is unknown" };
  const b = chromiumBuildFor(version, o.platform ?? (process.platform as Platform), o.arch ?? process.arch);
  if (!b.ok) return { supported: false, reason: b.message };
  const browsersPath = playwrightBrowsersPath(o.root);
  return { supported: true, version, revision: b.revision, installed: chromiumInstalled(browsersPath, b.revision), browsersPath };
}
```

`toolchain/ensure.ts`: export the library check so setup and Check again share one implementation and one text.
Change the private `chromiumLibraryReport` into an exported function that takes the version instead of `params`,
and keep the ensure call site behaviour the same:

```ts
export async function chromiumLibraryCheck(o: {
  version: string; exec: Executor; platform: Platform; root?: string;
  detected?: DetectedManager[];            // ensure passes its own; setup lets it detect
  osRelease?: () => string | null; log: (l: string) => void;
}): Promise<ToolReport | null>            // null: not Linux, none missing, or no ldd
// ensure.ts l.370 becomes: chromiumLibraryCheck({ version: playwrightVersionFor(t.params) ?? '', ... })  (null version → null)
```

There is still **no CLI verb**. The "later" path is Check again (A14a) or `guildwise-runner setup
--with-playwright-browser`. A new `playwright-browser install` verb is not needed for the acceptance criteria and is
left out, so there is less surface.

### Files to change

Runner (`apps/runner/src/`):

| File | Change |
|---|---|
| `toolchain/playwright.ts` | `runnerChromiumStatus()` as above (pure apart from `existsSync`). |
| `toolchain/ensure.ts` | export `chromiumLibraryCheck` (the old private `chromiumLibraryReport` made version-based); the ensure call site keeps its output. |
| `setup/options.ts` | `RawSetupFlags.withPlaywrightBrowser?`, `noPlaywrightBrowser?`, `playwrightBrowser?` (commander's `--no-…`); `SetupOptions.withPlaywrightBrowser?: boolean`; parse exactly like `ytdlpRaw` with env `GUILDWISE_WITH_PLAYWRIGHT_BROWSER` (`e('WITH_PLAYWRIGHT_BROWSER')`). |
| `setup/command.ts` | `.option('--with-playwright-browser', …)`, `.option('--no-playwright-browser', …)`; new deps `e2eBrowserStatus: () => runnerChromiumStatus()` and `installE2eBrowser: () => keepingToolPin(policyDir(), async () => { const r = await installPlaywrightChromium({ log }); const libs = r.ok ? await chromiumLibraryCheck({ ... }) : null; return { ...r, libs }; }, undefined, log)`. **Wrapping in `keepingToolPin` is required** (the cache is under the toolchains root; without it the tool folder waits for `toolchain trust` after setup). |
| `setup/choices.ts` | `Choices.e2eBrowser: boolean`, `e2eBrowserInstalled: boolean`, `e2eBrowserSupported: boolean`; `ChoicesInput.e2eBrowser?: { supported: boolean; installed: boolean }` (filled by `runSetup` from `deps.e2eBrowserStatus`, so `initialChoices` stays pure; absent → unsupported); default `opts.withPlaywrightBrowser ?? false` (and false when installed or unsupported); `editableKeys` adds `E2E_BROWSER_KEY` only when supported and not installed; `applyEdit` handles it. Not written to the policy (`applyChoices` untouched). |
| `setup/screen.ts` | `export const E2E_BROWSER_KEY = '11'`; the row after 10b (hidden when unsupported, `Installed` when present) and the edit question in `editItem`. Do not renumber existing items. |
| `setup/setup.ts` | `SetupDeps.installE2eBrowser?` and `e2eBrowserStatus?`; after the yt-dlp block, run/skip and print as above. The missing-libraries text is printed once. |

Server (`apps/server/src/installer/templates/`):

| File | Change |
|---|---|
| `common.sh` | `OPT_WITH_PLAYWRIGHT_BROWSER="${GUILDWISE_WITH_PLAYWRIGHT_BROWSER:-}"` next to `OPT_WITH_YTDLP` (l.181); `OPTIONS_HELP` lines next to `--with-ytdlp`/`--no-ytdlp` (l.196); `parse_flags` cases next to l.258; `validate_flags` normalises 1/0 like l.298; `set_local_permissions` passes `--with-playwright-browser` / `--no-playwright-browser` next to l.1423; extend the `note "One screen of choices follows…"` text (l.1427). |
| `windows.ps1` | add the variable to `$ForwardedVars` (l.31). |

`render.ts` and `commands/installer.ts` do not change: the choice is the person's and never comes from the server.

Docs:

- `apps/web/src/help/articles/workstations-and-installer.md`: in "Add a workstation", add the browser to the optional
  extras sentence. In "Setting local permissions", add line 11 (what it is, the size, default No, shown only where
  this runner version has a pinned browser build, "Later: the environment check installs it when a project needs it,
  or run `guildwise-runner setup --with-playwright-browser`"), and add the flags to the "Scripted installs use …" list.
- `apps/server/src/assistant/pack/topics/workstations-and-installer.md`: one bullet, "Browser for end-to-end tests:
  …". Keep it in sync with the article.
- `docs/RUNNER.md`: "Installer flags" table row, "The one screen of choices" table row, and one sentence in
  "Tester shifts" (l.1231) that links the cache and version rules. `docs/USER-GUIDE.md` setup chapter: one bullet next
  to "Line 6, video transcripts".

### How this meets each acceptance criterion

| AC | Design |
|---|---|
| Installer on a new workstation offers the pre-install as part of the A12 profile | Item 11 on the setup screen that the installer always shows during "Setting local permissions", right after the A12.4 profile block; flags/env for scripted installs; Windows forwards the variable into WSL. **Visible once a runner release pins a digest for the platform** (today none, by decision 10cd744f). |
| Accepting leaves the browser in the shared cache, checksum-verified; a later Check again for the same pinned version is Ready without downloading again | Setup calls A14a's own `installPlaywrightChromium` (same cache, same sha256 check, revision folder + marker), under `keepingToolPin` so the tool folder stays trusted. Runner and GuildwiseHQ both pin 1.65.0 → rev 1254, so Check again finds the folder and downloads nothing. |
| Declining completes the install normally; A14a installs later | Decline calls nothing and setup's exit code is unchanged; A14a's Check again is untouched. |
| Missing libraries give the same single message; installer does not fail, installs no packages | Setup prints the `ToolReport` from the shared `chromiumLibraryCheck` (same text as Check again) once, and exits 0; no package manager install is added. |
| Help article and assistant topic describe the option | Docs list above. |
| Tests cover the offer in the installer script and accept/decline | See tests below. |

### Tests (unit only)

Runner:
- `test/setup-choices.test.ts`: the default is No (fresh, `--yes`, no keyboard); `--with-playwright-browser`, `--no-playwright-browser`, `GUILDWISE_WITH_PLAYWRIGHT_BROWSER=1|n` parse; `applyEdit` flips it; the key is not editable when installed or unsupported.
- screen test (in `setup-choices.test.ts` or a new `setup-screen.test.ts`): the row renders with `No`/`Yes`/`Installed`, is hidden when unsupported, and the edit question mentions the size and "runner's own folder".
- `test/setup.test.ts`: **accept** → the `installE2eBrowser` stub is called once and prints the ok line; **decline** → never called, prints the "not installed now" line; **missing libraries** → the stub returns `libs`, its text appears exactly once, `exitCode` is 0; **failure** → one line with the later path, `exitCode` 0; the policy file written is byte-identical with the choice on or off.
- `test/toolchain-playwright.test.ts`: `runnerChromiumStatus` with a temp root: unsupported with today's empty pins; with a test pin table (or by stubbing `chromiumBuildFor` input), installed iff the marker exists. `installPlaywrightChromium` without `version` passes `{}` params (already covered; extend if needed).
- `test/toolchain-ensure*.test.ts`: the existing Chromium library report tests still pass through the exported `chromiumLibraryCheck`.

Server:
- `test/installer-easy-setup.test.ts`: `--with-playwright-browser` and `--no-playwright-browser` reach the `runner setup` line; `GUILDWISE_WITH_PLAYWRIGHT_BROWSER=1` does too; with neither, no flag is passed (so setup's default No applies); a bad env value is refused by `validate_flags`.
- `test/installer-render.test.ts`: for linux and macos, `renderBash` contains both flags in `OPTIONS_HELP` and the extended note; the step count test still passes (no new step).
- `test/installer-wsl.test.ts`: `$ForwardedVars` contains `GUILDWISE_WITH_PLAYWRIGHT_BROWSER`.

Left for manual UAT, **after a runner release pins the linux-x64 digest** (fresh Ubuntu VM): accept on the screen,
then check the revision folder in the shared cache, then Check again for GuildwiseHQ reports Ready with no download in
the log. Then a second VM that declines, where Check again installs the browser. Then a `--skip-baseline` VM without
the libraries, which should show one message and finish the install.

### Risks

- **Inert until digests are pinned.** With `files: {}` in `pins.ts`, the line is hidden on every platform and the
  manual UAT above cannot run. This is consistent with decision 10cd744f. Pinning the digests is separate work
  (it needs network access to cdn.playwright.dev and storage.googleapis.com, which build sandboxes do not have).
  Do not add placeholder digests in this card: a test refuses them.
- **Tree pin:** the cache is under the toolchains root. Without `keepingToolPin`, the folder would wait for
  `guildwise-runner toolchain trust` after setup and the next tool box would refuse it.
- **Message repeats:** A14a stores no "already reported" state, so the missing-libraries text shows once in setup and
  again as one advisory item on each later Check again until the owner installs the libraries. That is A14a's
  existing behaviour (one item per check, never a failed shift), and this card does not change it.
- **Item numbering:** use `E2E_BROWSER_KEY = '11'`. Do not renumber the existing items (flags, docs and muscle memory
  depend on them).
- **Two browser folders:** the PDF renderer uses `<dataRoot>/browsers` (unverified `playwright install`). A workstation
  may hold the headless shell twice (about 100 MB). Harmless, and not this card's change.
- **Download time during install:** about 100+ MB inside setup, with progress lines through `log`, as yt-dlp does.
- **Strict profile:** this install is the owner's own choice at the keyboard, not a DevOps action, so it is not gated
  by the trust profile (same as yt-dlp today).

## Assumption review against the landed code

| # | Assumption | Result | What the landed code says / what changed |
|---|---|---|---|
| 1 | A14a has an install entry callable without a lockfile, a status check and a CLI verb | **Partly wrong** | `installPlaywrightChromium({ log })` exists and uses the runner's own version without a lockfile (no `runnerPinnedPlaywright()` helper needed). There is **no status function** and **no CLI verb**. The design adds `runnerChromiumStatus()` from existing pieces and drops the CLI verb from the "later" text: Check again, or `setup --with-playwright-browser`. |
| 2 | A14a owns the cache, checksum and one-time library message; setup only prints what it returns | **Partly wrong** | Cache and checksum hold. The cache is **under the toolchains root**, so `keepingToolPin` is required. The install **does not return** the library message: it lives in ensure's private `chromiumLibraryReport`. The design exports it as `chromiumLibraryCheck` and setup calls it after an ok install. There is no stored "reported once" state, and the risk above records that. New: no platform digests are pinned, so the line is hidden everywhere for now. |
| 3 | setup's one screen stays the place for the A12 profile choices | Holds | A12.4 asks the profile in `setup/trust.ts` before the screen (item 0), with no flag or env. The offer is item 11, after 10b. |
| 4 | The `OPT_*` / `GUILDWISE_*` / `$ForwardedVars` pass-through stays | Holds | `OPT_WITH_YTDLP` (common.sh l.181/196/258/298/1423), `$ForwardedVars` (windows.ps1 l.31) are unchanged. |

## Order

GWP-35 and GWP-30 have merged. Same group as GWP-35 (`playwright-chromium`). The estimated size is about 200 changed
lines plus tests and docs. This is at the edge of "large", but it stays within the setup and Playwright modules.
