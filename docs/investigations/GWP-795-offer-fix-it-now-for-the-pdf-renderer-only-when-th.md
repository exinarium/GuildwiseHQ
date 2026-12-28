# GWP-795: offer "Fix it now?" for the PDF renderer only when the fix can work

## Question

On a new Mac the installer reported the PDF renderer as not installable ("no verified Chromium for this runner:
Playwright 1.66.1 uses a Chromium build this runner version has no checksum for: update the runner, or keep
@playwright/test at a version this runner knows (1.65)") and then offered "Fix it now?", which failed with the same
text. How do we offer the repair only when it can work, and otherwise tell the customer in plain words that a
Guildwise update is needed, everywhere the PDF renderer status is reported?

The packaging drift that caused the unknown Playwright version is GWP-794 (same group). This card changes only how the
runner classifies and reports the state; it does not touch packaging, `pins.ts` or the verification.

## Findings

### Where the offer comes from

There is no "Fix it now?" in runner code. The terminal installer (`apps/server/src/installer/templates/common.sh`,
`run_checks`, about l.1876-1925) reads `runner doctor --lines` and asks "Fix it now?" for every record whose fix
column is a runner fix. The desktop app and the web health page (`apps/web/src/components/health/lines.ts`) show a
Fix button from the same record's `fixId`. So the one decision point is the doctor record:

- `apps/runner/src/doctor/legacy.ts` l.125-134: `fixId = st.ready ? undefined : 'install-pdf-renderer'` – every
  not-ready reason gets the fix, including `unpinned` (no checksum for the bundled version, or platform not managed)
  and `untrusted`.
- `doctor/run.ts` `fixRunnerOf` prints `-` when there is no `fixId`; the shell then asks nothing (covered by the
  existing shell test "a manual fix asks nothing…" for the no-question path).

### The status chain

1. `toolchain/playwright.ts` `runnerChromiumStatus` (l.304-321) → `chromiumBuildFor` (l.221-246). An unknown
   version gives `reason: 'version'` with the developer message "…keep @playwright/test at a version this runner
   knows"; a platform with no pinned file gives `reason: 'platform'`. `runnerChromiumStatus` throws the distinction
   away: it returns only `{ supported: false, reason: <message> }`.
2. `browser/status.ts` `resolveRunnerBrowser` (l.29-60) maps every unsupported case to `reason: 'unpinned'` with
   `detail: "no verified Chromium for this runner: <message>"` (or "…for this platform (x-y)", re-deriving the
   platform case from `chromiumPlatformPinned`).
3. `storage/pdf.ts` `pdfStatusText` (l.35-40) prints `${detail}: PDF copies of form answers stay off`. Used by the
   doctor line and `pdf-renderer status`.
4. `browserToolStatus` `buildReason` (browser/status.ts l.119-122) shows the same detail as the browser tool's reason.

So the Playwright instruction reaches the customer through the doctor line (installer, desktop app, web health page),
`pdf-renderer status`/`install`, `guildwise-runner fix install-pdf-renderer`, the runner start log and the browser
tool status.

### Who can repair what

| State (PdfStatus) | Cause | Local repair possible? | Today |
|---|---|---|---|
| `missing` | pinned build, not in the cache (or incomplete: no `INSTALLATION_COMPLETE`) | yes: verified download | offer, works |
| ready, markers incomplete | old install without the Playwright markers | yes: `repairPdfRenderer` fills them, no download | not a doctor offer (ready) |
| `unpinned` / version | bundled playwright-core has no checksum entry (the UAT case) | **no**: only a new runner | offer, fails |
| `unpinned` / version unknown | runner's playwright-core version unreadable (broken package) | **no** | offer, fails |
| `unpinned` / platform | no pinned file for this platform (e.g. native Windows) | **no** | offer, fails |
| `untrusted` | tool folder changed outside Guildwise | not by a download (the trust step on the Desk) | offer, would reinstall/no-op |

`repairPdfRenderer` (runner.ts l.3070-3111), `pdfRendererCmd install` (cli.ts l.905-944) and
`realRunnerFixDeps.installPdfRenderer` (cli.ts l.1890-1903) already refuse `unpinned` without a download, so the
verification is not at risk; only the offer and the wording are wrong.

`untrusted` only appears where the caller passes the `untrusted` seam (the runner's own renderer and browser tool,
runner.ts l.1345-1368). The doctor's `pdfStatus` probe (doctor/probes.ts l.98-103) does not, so the doctor never
reports it today; the rule must still exclude it so a later seam cannot bring the offer back.

Setup (`setup/command.ts` item 11, `setup/screen.ts` l.100, `setup/setup.ts` l.593) already shows the browser item
only when `runnerChromiumStatus().supported` is true. No change needed there; a regression test pins it.

The installer's own step (`linux.sh` l.215-220, `macos.sh` l.137-142) prints "PDF copies of form answers stay off
until `guildwise-runner pdf-renderer install` succeeds" on any failure: that is an equivalent repair suggestion that
cannot work in the update-needed case.

`chromiumBuildFor`'s message ("update the runner, or keep @playwright/test at a version this runner knows") is also
the message of the project E2E environment check (`chromiumRequestFor`, docs/RUNNER.md "The browser for tester
shifts"), where the project's own `@playwright/test` pin is the right thing to change. It stays as it is; the runner's
own status must just stop passing it through.

## Options

**A. Decide the offer in the doctor line only** (`fixId` only for `missing`), keep all texts. Fixes "Fix it now?" but
the customer still sees "keep @playwright/test at…" in the detail. Fails AC3.

**B. Carry the cause through the status chain and decide everything from one predicate** (recommended). The
runner's own status keeps whether the failure is the version, the platform or a missing download; `resolveRunnerBrowser`
writes a customer sentence for the non-repairable causes and keeps an internal reason for logs; one exported predicate
`pdfRepairable(st)` decides the doctor `fixId`, the fix runner and the CLI install. Small, local, one rule everywhere.

**C. A new "update-guildwise" manual fix id** in `PREFLIGHT_FIXES` so the installer prints a "To do" line. Needs a
shared contract change (fix ids are never renamed once shipped), the web/desktop mapping and a shell hint, for one
sentence the detail already carries. Not worth it now.

## Recommendation: option B

### Data model

`apps/runner/src/toolchain/playwright.ts`

```ts
export type RunnerChromiumStatus =
  | { supported: false; cause: 'version' | 'platform'; reason: string }  // reason: internal, logs only
  | { supported: true; ...unchanged };
```

In `runnerChromiumStatus`:
- version null → `{ supported: false, cause: 'version', reason: "the runner's playwright-core version is unknown" }`
- `b.reason === 'platform'` → `cause: 'platform'`, `reason: b.message` (NOT_MANAGED, no instruction in it)
- `b.reason === 'version'` → `cause: 'version'` with a neutral internal reason that contains no instruction, e.g.
  `` `playwright-core ${version} has no pinned Chromium build in this runner version` `` (do not reuse `b.message`).

`chromiumBuildFor` and `chromiumRequestFor` stay unchanged (project E2E check).

`apps/runner/src/browser/status.ts`

```ts
export type RunnerBrowserBuild =
  | { ready: true; ...unchanged }
  | {
      ready: false;
      reason: 'unpinned' | 'missing' | 'untrusted';
      /** One plain sentence for the person: doctor, status, installer, Desk. */
      detail: string;
      /** Why, for the runner log only (never a record or a prompt). */
      internal?: string;
      browsersPath?: string;
    };

/** Only a missing verified copy can be repaired here; everything else needs an update or another step. */
export const runnerBrowserRepairable = (b: RunnerBrowserBuild): boolean => !b.ready && b.reason === 'missing';
```

Wording constants (exported so tests and the CLI share them):

```ts
export const PDF_UPDATE_NEEDED =
  'PDF copies of form answers are not available on this computer until Guildwise is updated. ' +
  'Update Guildwise to the latest version, or contact support if it is already up to date.';
export const pdfPlatformUnsupported = (key: string): string =>
  `PDF copies of form answers are not available on this kind of computer (${key}) until Guildwise is updated to support it.`;
```

In `resolveRunnerBrowser`, the `!s.supported` branch becomes:

```ts
return {
  ready: false,
  reason: 'unpinned',
  detail: s.cause === 'platform' ? pdfPlatformUnsupported(`${process.platform}-${process.arch}`) : PDF_UPDATE_NEEDED,
  internal: s.reason,
};
```

(the `chromiumPlatformPinned` re-derivation goes; the cause comes from the status). The `reason` value `unpinned`
stays to avoid churn in `PdfUnavailableReason`, `repairPdfRenderer` and the CLI.

Neither sentence contains "Playwright", "Chromium", "checksum", a version number or a command. The sentences do not
name the browser tool; on the Desk's browser tool status they still read correctly ("…not available…until Guildwise is
updated" refers to PDF copies; if the builder prefers, `buildReason` may prefix "The runner's browser and " – optional,
keep it plain).

`apps/runner/src/storage/pdf.ts`

- `PdfStatus` not-ready variant gets the same optional `internal?: string`.
- `export const pdfRepairable = (st: PdfStatus): boolean => !st.ready && st.reason === 'missing';`
  (or re-export `runnerBrowserRepairable`; one predicate, not two rules).
- `pdfStatusText`: `unpinned` returns `st.detail` as is (it is already a full sentence; drop the
  `: PDF copies of form answers stay off` suffix for it). `untrusted` keeps `${detail}: PDF copies of form answers stay
  off`. `missing` and ready unchanged.

### Call sites

| File | Change |
|---|---|
| `doctor/legacy.ts` l.126-134 | `pdfRepairable(st) ? 'install-pdf-renderer' : undefined`. State stays `warn` (needs_you; never blocks the install). |
| `cli.ts` `realRunnerFixDeps.installPdfRenderer` l.1893-1897 | `if (!pdfRepairable(st)) return { ok: false, detail: `${st.detail} Nothing was downloaded.` }` – a stale Fix button or a hand-typed `guildwise-runner fix` gets the plain sentence and no download. |
| `cli.ts` `pdfRendererCmd` `install` l.913-921 | same predicate: print `PDF renderer: ${st.detail} Nothing was downloaded.`, `process.exitCode = 2` (new: "cannot be repaired here"; 1 stays "install failed"). `status` unchanged apart from the text. |
| `runner.ts` `repairPdfRenderer` l.3087-3094 | keep the no-download early returns. Log `pdf renderer: ${st.detail}${st.internal ? ` (${st.internal})` : ''}` for `unpinned`; the internal reason is neutral (no instruction). Use `!pdfRepairable(st)` for the guard so a future reason is refused by default. |
| `linux.sh` l.218-219, `macos.sh` l.140-141 | capture the exit code of `runner pdf-renderer install`; on 2: `step_warn "PDF copies of form answers are not available on this computer until Guildwise is updated."` (no command); otherwise the current text. |
| `browser/status.ts` `buildReason` | unchanged logic (missing keeps its install hint; unpinned shows the new detail). |
| `setup/*` | no change (already gated on `supported`). |
| `docs/RUNNER.md` l.1374-1376 | say: a runner whose bundled browser build has no verified checksum, or a platform without one, reports that PDF copies need a Guildwise update, offers no fix, and downloads nothing; `pdf-renderer install` exits 2 in that case. |
| `docs/USER-GUIDE.md` l.2843 | one clause: the PDF renderer is offered only when it can be installed; otherwise the line says a Guildwise update is needed. |

Callers checked: `runnerChromiumStatus` (browser/status.ts, runner.ts l.3078 – only `.supported` and the supported
fields, setup/command.ts l.30/l.156 – only `.supported`); `resolveRunnerBrowser` (storage/pdf.ts, runner.ts l.1362);
`reason === 'unpinned'` (runner.ts l.3087, cli.ts l.918, l.1897); `pdfStatusText` (doctor/legacy.ts, cli.ts l.910).
The shared fix registry, the shell `run_checks`, the desktop app and the web health lines need no change: they follow
the record's `fixId`.

### Risks

- **Verification**: untouched. No digest added (GWP-65), `chromiumBuildFor`, the installer and the checksum path are
  unchanged; every non-repairable path still returns before any download.
- **Regression of the repairable case**: the `missing` path keeps its fixId, its text and its download; tests below
  pin it.
- **Project E2E wording**: `chromiumBuildFor`'s message is still used by the environment check of a project's own
  E2E suite; do not change it there (tests in toolchain-playwright.test.ts l.214-219 stay).
- **Exit code 2** of `pdf-renderer install` is new; the only scripted callers are linux.sh/macos.sh (above).
- **Type change**: `RunnerChromiumStatus` gets a required `cause`; test `locate` fixtures that build
  `{ supported: false, reason }` must add it (TypeScript lists them).

## Acceptance criteria → design → tests

| AC | Design | Test (apps/runner/test unless noted) |
|---|---|---|
| 1. Missing with a pinned build: offer, accepting installs | `pdfRepairable` true for `missing` → doctor `fixId` stays; fix runner and CLI still install | `doctor-checks.test.ts` ("legacy records" fix block): `missing` → `fixId === 'install-pdf-renderer'`; `app-api.test.ts`/a new fix-runner test: `realRunnerFixDeps`-style seam or `runRunnerFixes` with a `missing` status calls the installer; `runner-pdf-repair.test.ts` existing "ensures the verified browser once when it is missing" stays green |
| 2. No checksum: no offer in setup, doctor, runner start | doctor `fixId` undefined for `unpinned` (both causes) and `untrusted`; setup gated on `supported`; runner start does not download | `doctor-checks.test.ts`: `unpinned` (version and platform) and `untrusted` → `fixId` undefined, `fixRunnerOf` gives `-`; setup: `buildChoices`/screen test with `e2eBrowser: { supported: false }` → no E2E browser item (choices.ts l.424 / screen.ts l.101); `runner-pdf-repair.test.ts` unpinned/untrusted → ensure not called (exists, update the detail fixture) |
| 3. Plain update-needed wording, no Playwright instruction | `PDF_UPDATE_NEEDED` / `pdfPlatformUnsupported` from `resolveRunnerBrowser`; `pdfStatusText` passes it through; CLI and fix runner add only "Nothing was downloaded." | `toolchain-playwright-status.test.ts` / a `resolveRunnerBrowser` test with `locate` returning `{ supported:false, cause:'version' }` and `cause:'platform'`: detail contains "until Guildwise is updated", `not.toMatch(/playwright|chromium|checksum|@|downgrade|install/i)`; `runnerChromiumStatus({ version: '1.66.1' })` → `cause: 'version'`, reason without "keep"; `pdf-status-text.test.ts` updated; doctor record detail asserted with the same regex |
| 4. Tests both ways and the no-Playwright assertion | as above | as above; plus `apps/server/test` (installer shell tests): `pdf-renderer install` stub exiting 2 → the update-needed step line and no `pdf-renderer install` command in it |

Manual (QA, not in this card's automation): a build with an unpinned playwright-core – the installer and
`guildwise-runner doctor` show the update-needed line and no "Fix it now?"; a normal build with the browser folder
removed – "Fix it now?" appears and installs it.

## Tests that pin the old wording (update on purpose)

- `pdf-status-text.test.ts` "unpinned says there is no verified Chromium…" → assert the passed-through sentence.
- `runner-pdf-repair.test.ts` l.149 detail fixture.
- `toolchain-playwright-status.test.ts` l.58-70 "unsupported: …": add `cause` to each expectation; the 1.99.0 case
  expects the neutral internal reason (no "keep", no "@playwright/test").
- `pdf-headless-shell.test.ts` l.79-100: the `locate` fixtures need `cause` ('platform' / 'version'); the
  `'no verified Chromium for this'` assertions become the new sentences (and `PdfError.detail` carries the same
  plain sentence).
- `doctor-golden.test.ts` only covers ready; no change expected.
- `toolchain-playwright.test.ts` l.214-219 (`chromiumBuildFor` 1.66.0 message) stays unchanged on purpose.
