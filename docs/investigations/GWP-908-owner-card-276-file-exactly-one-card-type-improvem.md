# Desktop release: Windows may be unsigned, macOS never (design)

Owner decision of 31 December 2026: the macOS app is signed with an Apple Developer ID certificate and notarized; the
Windows app ships without a code-signing certificate for now. It replaces the "not now" answer on GWP-268.

## 1. Question

How do the release gate, the release title and notes, the server's release data, the download page, the help article and
the in-app update check change so that:

- a final tag (`desktop-v2.0.0`) publishes with an unsigned Windows file, but never with an unsigned macOS file;
- the visitor of the download page is told in plain words what Windows will show and how to check the file, only when the
  offered Windows file is unsigned;
- nothing about the update rules of `gate.ts` changes.

The planner left two points for the architect: where the version rule lives (script or workflow), and whether the signed
flag goes through the shared type or the server only.

## 2. Findings (code at base `1e6d0dd4d`)

### 2.1 Release gate

- `scripts/desktop-manifest.mjs:45-71` `buildManifest(dir, version, { requireSigned, now })` reads every `*.meta.json`
  (`{ name, signed }`), records `signed: signed === true` per file and, with `requireSigned`, throws when **any** Windows
  or macOS file is unsigned (`a release needs signed Windows and macOS files; unsigned: …`).
- `.github/workflows/desktop-release.yml:304-305`, manifest job: `release=true; case "$V" in *-*) release=false ;; esac`
  then `--require-signed="$release"`. So a final tag fails on the unsigned Windows file today.
- The only caller of the script is that workflow line; the only test is `apps/desktop/test/release.test.ts:65-70`.
- Windows signing (`windows` job, lines 76-155) is switched on by `vars.WIN_SIGNING_ENDPOINT`; "Check the Azure sign-in
  for signing" (lines 95-116) fails by name on half-filled settings. The upload step writes
  `{"name":…,"signed":$SIGNED}`. None of this needs to change: once the settings exist the file is signed and recorded
  as `signed: true`. `release.test.ts:135-149` already guards the half-filled check.
- macOS (`macos` job) signs and notarizes when `secrets.MAC_CSC_LINK` is set, verifies codesign, spctl, stapler and the
  team id, and records `signed: $SIGNED`. A `signed: true` macOS file therefore means signed **and** notarized (the
  notarize, staple and verify steps fail the job otherwise).

### 2.2 Release title and notes

- Draft job line 66 creates the draft with `--title "Guildwise app $V" --notes "Draft: signed manifest pending."`.
- Manifest job lines 307-309 rename it to `Guildwise app $V (unsigned test build)` when
  `grep -q '"signed": false'` **and** the version is a pre-release. Linux files are always `signed: false`, so in
  practice every pre-release gets the suffix and no final version does. The title rule is already right in effect, but it
  hangs on a grep of the JSON layout and never sets the title back (a re-run of a tag keeps an old title).
- No release notes mention signing or SHA256SUMS.

### 2.3 Server

- Shared manifest type `packages/shared/src/desktop/release.ts:19-33`: `DesktopFile.signed: boolean` already exists
  (strict schema, so a signed manifest always carries it).
- `apps/server/src/installer/desktop-release.ts:208-217` `fromSigned` drops `signed`; `DesktopRelease` (lines 50-61)
  has no such field; `fromLegacy` (hand-made `latest.json` test build) has no signing record at all.
- `apps/server/src/routes/installer.ts:127-143` `GET /api/desktop/release/:os` builds the response with
  `DesktopReleaseResponseSchema` (`packages/shared/src/api/desktop-link.ts:90-111`); `sha256` is sent only for a
  verified (signed-manifest) release.
- Nothing on the server or in the runner depends on the OS code signature (only `apps/desktop/src/core/update/gate.ts`
  reads Authenticode or codesign). "Only a signed Guildwise app" is the minisign release signature and is not affected.

### 2.4 Web page

- `apps/web/src/components/workstations/DesktopAppDownload.tsx:128-161`: title, sub-line, Linux choice, **Download and
  open** button, error, then `Checksum` (first 16 hex characters + Copy) **after** the button, only when `verified`.
- `desktop-app-words.ts:12-13`: the verified sub-line says "signed by Guildwise." for every system. For an unsigned
  Windows file that is now wrong and would contradict the new warning.
- Tests: `apps/web/src/test/desktop-app-download.test.tsx` (Linux) and `desktop-app-release.test.tsx` (Windows
  verified, line 73-79, without a `signed` field in the fixture).
- `lint` runs `scripts/check-plain-words.mjs`: new texts must not use the old words (installer, workstation, runner,
  sandbox, …). Use "setup file", "computer", "Guildwise app".

### 2.5 Help and docs

- `apps/web/src/help/articles/workstations-and-installer.md:98` claims the user account control prompt shows
  **Guildwise** as the verified publisher, and that **More info** shows the publisher **Guildwise**. Wrong for the
  unsigned file.
- Same article, line 106: "on Windows and macOS it must be signed by the same publisher as the app you run". For an
  unsigned Windows app that is not what `gate.ts` does (it relies on the signed manifest and the checksum).
- Line 99 (macOS first open) is right for a signed, notarized app; it says nothing about an unsigned test build.
- Repository-wide search (`git grep -i -E "right[- ]click|control[- ]click|ctrl[- ]click|open anyway|smartscreen|
  verified publisher|unknown publisher|Privacy (&|and) Security|run anyway"`): there is **no** live advice to
  right-click and Open on a Mac. The only "right-click" texts are Windows tray Quit (`uninstall-words.ts:119`) and paste
  in a terminal (`installer-guide.ts:67`). Old text is only in investigation reports (GWP-268 line 568, GWP-251) and the
  GW2 design mock-ups (`docs/design/v2/GW2-02-SCREENS.md:148`, `GW2-prototype.html`): history, not edited.
  No text advises turning off SmartScreen, Defender or Gatekeeper.
- `docs/SELF-HOSTING.md:703-713` "Desktop app downloads" says nothing about OS signing; optional one-line addition.

### 2.6 Update gate

- `gate.ts:103-112` `publisherRule`: invalid signature always refused; a signed running app takes only a file signed by
  the same publisher; an unsigned running app takes any not-invalid file. Before it, `gateInstall` checks the sha256 at
  rest (`changed`), and the updater has already verified the minisign manifest and the downloaded size and sha256.
- `apps/desktop/test/update.test.ts:236-259` covers the signed app refusing an unsigned update and an unsigned app taking
  an unsigned update, but not a whole update from a final unsigned version to the next one.

### 2.7 E2E

`e2e/tests/desktop-release.spec.ts` asserts the Linux page ("signed by Guildwise", SHA-256) and the Windows response
`{ available, verified, fileName }` with `toMatchObject`. The design keeps the Linux page text, and the new `signed`
field does not break `toMatchObject`, so no existing spec breaks.

## 3. Options

### 3.1 Where the version rule lives

| | A. Keep `--require-signed` from a shell test in the workflow, change its meaning to "macOS only" | B. Script decides from the version (recommended) |
|---|---|---|
| Testable | the shell `case` is untested | the whole rule (final vs pre-release, Windows vs macOS) is unit-tested in `release.test.ts` |
| Single source | rule split over YAML and JS | one function |
| Risk | a forgotten flag publishes an unsigned macOS file | the script cannot be called without the rule |

Take **B**: `buildManifest` derives "final" from the version (`DESKTOP_VERSION_PATTERN` pre-release part = a `-`), drops
the `requireSigned` option and the CLI flag. The workflow just calls `node scripts/desktop-manifest.mjs out "$V"`.

### 3.2 Where the signed flag travels

| | A. Server only (route reads the manifest file) | B. `DesktopRelease.signed` + optional `signed` in `DesktopReleaseResponseSchema` (recommended) |
|---|---|---|
| Web type safety | the web would read an untyped field | the shared schema the web already parses carries it |
| Old server / old page | n/a | optional field: an old server sends none and the page counts that as unsigned (the card's rule) |

Take **B**. `DesktopFile` in the shared manifest type already has `signed`; no change there.

### 3.3 Title and notes

| | A. More shell in the workflow (`grep`, heredoc) | B. Pure helper in `desktop-manifest.mjs`, CLI writes `release-title.txt` and `release-notes.md` (recommended) |
|---|---|---|
| Testable | only by a dry run on a tag | unit test of the helper (the card's test plan asks for this) |
| YAML risk | heredocs and quotes in `run:` (see the "mapping" test in `release.test.ts:124-131`) | one `gh release edit --title "$(cat …)" --notes-file …` |

Take **B**.

## 4. Design

### 4.1 `scripts/desktop-manifest.mjs`

```js
/** A version with a pre-release part (2.0.0-test.1) is a test build. */
export const isPreRelease = (version) => version.includes('-');

/** Files a release with this version may not ship: a final version needs signed (and notarized) macOS files. */
export function blockedUnsigned(files, version) {
  if (isPreRelease(version)) return [];
  return files.filter((f) => f.os === 'macos' && !f.signed);
}

export function buildManifest(dir, version, { now = new Date() } = {}) {
  // … unchanged reading and per-file `signed: signed === true` …
  const blocked = blockedUnsigned(files, version);
  if (blocked.length)
    throw new Error(
      `a final release needs signed and notarized macOS files; unsigned: ${blocked.map((f) => f.name).join(', ')}`,
    );
  return { product: 'guildwise-desktop', version, releasedAt: now.toISOString(), files };
}
```

- Remove `requireSigned` from the options and `--require-signed` from the usage line and the CLI. Do not silently accept
  the old flag: refuse unknown `--` arguments with the usage message (exit 2), so a stale workflow call fails loudly.
- Update the header comment: final version = unsigned Windows allowed, unsigned macOS fails; pre-release = any mix.

Title and notes, pure and exported:

```js
export function releaseText(manifest) {
  const { version, files } = manifest;
  const pre = isPreRelease(version);
  const winUnsigned = files.filter((f) => f.os === 'windows' && !f.signed);
  const macUnsigned = files.filter((f) => f.os === 'macos' && !f.signed);
  const title = pre
    ? `Guildwise app ${version} (${winUnsigned.length || macUnsigned.length ? 'unsigned test build' : 'test build'})`
    : `Guildwise app ${version}`;
  const lines = [`Guildwise app ${version}${pre ? ', a test build' : ''}.`, '',
    'SHA256SUMS lists the SHA-256 checksum of every file. desktop-manifest.json lists the same files and is signed with ' +
    'the Guildwise release key (desktop-manifest.json.minisig); the app installs an update only through it.'];
  for (const f of winUnsigned)
    lines.push('', `Windows: ${f.name} is not signed by a publisher. Windows warns about an unknown publisher when ` +
      'you open it: click More info, then Run anyway. Check the file first against SHA256SUMS. In PowerShell, in the ' +
      `folder of the file: (Get-FileHash .\\${f.name}).Hash -eq '${f.sha256}' must answer True.`);
  if (files.some((f) => f.os === 'macos'))
    lines.push('', macUnsigned.length
      ? 'macOS: this test build is not signed. To open it, open System Settings, Privacy & Security, and click Open Anyway.'
      : 'macOS: signed with the Guildwise Developer ID and notarized by Apple.');
  return { title, notes: `${lines.join('\n')}\n` };
}
```

(Exact words are the builder's to polish; they must keep: "not signed by a publisher", "SHA256SUMS", "More info", "Run
anyway", and never advise switching off any protection.) The title rule: a pre-release with an unsigned Windows or macOS
file is "(unsigned test build)" (the AC case); a fully signed pre-release says "(test build)" so the title never lies;
a final version has no suffix.

CLI: after writing `desktop-manifest.json` and `SHA256SUMS`, also write `release-title.txt` (title, no newline) and
`release-notes.md` into `<dir>`. When the version is final and Windows is unsigned, print one line
`::notice::the Windows file is not signed by a publisher (allowed for a final version)` so the run log shows it.

### 4.2 `.github/workflows/desktop-release.yml`

Manifest job step (replace lines 304-309):

```bash
node scripts/desktop-manifest.mjs out "$V"
gh release upload "desktop-v$V" out/desktop-manifest.json out/SHA256SUMS -R "$GITHUB_REPOSITORY" --clobber
gh release edit "desktop-v$V" -R "$GITHUB_REPOSITORY" --title "$(cat out/release-title.txt)" --notes-file out/release-notes.md
```

- Also add `out/release-title.txt out/release-notes.md` to the `rm -f` line (they are never uploaded, but keep `out/`
  clean on a re-run).
- Header comment (lines 6-11): replace the "fails when any Windows or macOS file is unsigned" sentence with the new rule
  and the 31 December 2026 decision. Keep line 66 (draft title and placeholder note); the manifest job overwrites both.
- **Do not touch** the `windows` job, its `SIGNED` switch, the "Check the Azure sign-in for signing" step, or the
  `macos` job.
- Keep every `run:` that contains `: ` or ` #` a block scalar (`|`), or `release.test.ts:124` fails.

### 4.3 Shared response type (`packages/shared/src/api/desktop-link.ts`)

```ts
/**
 * The offered file carries the system's code signature (Windows Authenticode, macOS Developer ID), from the signed
 * manifest. False, or missing, for a file without a signing record (a test build, an older server): treat as unsigned.
 */
signed: z.boolean().optional(),
```

### 4.4 Server (`apps/server/src/installer/desktop-release.ts`, `routes/installer.ts`)

- `DesktopRelease` gets `signed: boolean` ("the OS code signature recorded in the signed manifest; false without a
  record").
- `fromSigned`: `signed: f.signed === true`. `fromLegacy`: `signed: false`.
- Route `/api/desktop/release/:os`: `signed: r?.signed ?? false`.
- No change to caching, verification, `desktopChoices` or `desktopReleaseByFile` callers (they only gain a field).
  `DesktopReleaseInfoSchema` in the link session is not needed by the page; leave it.

### 4.5 Web

`desktop-app-words.ts` (new keys, plain words, no old words):

```ts
subUnsigned: (os: InstallerOs, sizeMb: number) =>
  `We think this computer runs ${OS_NAME[os]}. ${sizeMb} MB, checked by Guildwise but not signed by a publisher.`,
windowsUnsigned: {
  title: 'Before you open it',
  warn: 'This file is not signed by a publisher, so Windows warns you: "Windows protected your PC", with an unknown publisher.',
  steps: ['1. Click More info.', '2. Check that the app name starts with Guildwise-Setup, then click Run anyway.'],
  check: 'To check the file first, open PowerShell and paste this line. It answers True when your file matches the SHA-256 on this page:',
  command: (fileName: string, sha256: string) => `(Get-FileHash "$HOME\\Downloads\\${fileName}").Hash -eq '${sha256}'`,
  elsewhere: 'Saved it in another folder? Change Downloads to that folder. If it answers False, delete the file and download it again.',
},
```

`DesktopAppDownload.tsx`, in the first-download view (`data-testid="desktop-download"`):

- `const osUnsigned = os !== 'linux' && release.data.signed !== true;` (Linux packages are never OS-signed; their line
  stays "signed by Guildwise", which refers to the release signature and keeps the E2E spec valid.)
- Sub-line: `!verified` → `subTest` (unchanged); `verified && osUnsigned` → `subUnsigned`; else `sub`.
- New `WindowsUnsignedHelp` component, rendered **before** the Download button when `os === 'windows' && osUnsigned`,
  `data-testid="desktop-windows-unsigned"`, `role="note"`: title, warn, the two steps as an `<ol>`, and — only when the
  page shows a checksum (`verified` and `sha256` matches `/^[0-9a-f]{64}$/` and `fileName` matches
  `DESKTOP_FILE_NAME_PATTERN` from `@aom/shared`) — the check text, the command in a `<code>` block with a **Copy**
  button, and `elsewhere`. A legacy test build (no checksum on the page) shows the warning and the steps only.
- When this help shows, render the `Checksum` line inside it (above the button) instead of after the button, so the
  checksum the steps refer to is before the download. Elsewhere (signed Windows, macOS, Linux) keep the current place.
- Driven only by `release.data.signed` from the server, never by the file name.
- macOS gets no new page text (a final macOS file is always signed; an unsigned pre-release says `subUnsigned`).

### 4.6 Help article `apps/web/src/help/articles/workstations-and-installer.md`

- Line 92 paragraph: add "When the Windows file is not signed by a publisher, the page says so before the download and
  shows how to check it with the SHA-256."
- Line 98 Windows, replace with (wording may be polished, keep the facts):
  "**Windows**: the setup file is not signed by a publisher yet (Guildwise is free, and that certificate costs money
  every year). When you open it Windows says "Windows protected your PC": click **More info**, check that the app is
  `Guildwise-Setup-<version>-x64.exe` and the publisher is **Unknown publisher**, then click **Run anyway**. Check the
  file first: the download page shows a PowerShell line that answers **True** when the file matches its SHA-256 (or
  compare with `SHA256SUMS`). When the app later asks for administrator rights, the user account control prompt also
  shows an unknown publisher; that is expected for this file. A release signed by a publisher shows none of this: the
  prompt names **Guildwise** as the verified publisher."
- Line 99 macOS: "The Mac app is signed with Guildwise's Apple Developer ID and notarized by Apple: on first open macOS
  only confirms that you want to open an app downloaded from the internet. … A test build that is not signed does not
  open with a double-click: open **System Settings**, **Privacy & Security**, and click **Open Anyway** next to
  Guildwise, then confirm. A signed and notarized app needs neither." Do **not** mention right-click at all (a grep for
  it must stay clean).
- Line 106: "and on Windows and macOS it must be signed by the same publisher as the app you run" → "an app signed by a
  publisher takes only an update signed by the same publisher, and an app that is not signed by a publisher (the
  Windows app today) relies on the Guildwise signature and the checksum".
- Optional: `docs/SELF-HOSTING.md` "Desktop app downloads": one sentence that the Windows file may not be signed by a
  publisher and the page then shows how to check it.

### 4.7 `gate.ts` and its test

No change to `gate.ts`. In `apps/desktop/test/update.test.ts` add, in `describe('the updater')` or a new describe, a test
that wires the real `gateInstall` (Windows, `NotSigned` for both the running app and the new file) into an `Updater`
with `current: '2.0.0'` and a signed manifest for `2.0.1`:

- correct body (sha256 matches) → `check()` is `{ state: 'ready', version: '2.0.1' }`;
- wrong body → refused with `reason: 'sha256'` and the gate not called;
- the same file changed at rest → the real gate answers `changed`;
- keep the existing "Windows: … unsigned … is refused for a signed app" test unchanged.

The `updater()` helper hard-codes `2.1.0`; give it a `version` option (default `'2.1.0'`) or write the test with its own
small setup. Use `planUpdate(manifest('2.0.1'), { os: 'windows', arch: 'x64', current: '2.0.0', paused: false })` too, to
show a final-to-final step is an update.

## 5. Tests (builder)

| Test file | Cases |
|---|---|
| `apps/desktop/test/release.test.ts` | Replace the `requireSigned` test by a table over {`2.0.0`, `2.0.0-test.1`} × {Windows signed, unsigned} × {macOS signed, unsigned}: final passes unless macOS is unsigned, the error names `Guildwise-2.0.0-universal.dmg` (and the zip); pre-release always passes; `m.files` keeps each file's `signed`. `releaseText`: pre-release title contains "unsigned test build", final does not; notes contain "not signed by a publisher" and "SHA256SUMS" when Windows is unsigned and not when it is signed; notes never match `/turn off|disable|switch off/i`. CLI run in a temp dir (`execFileSync('node', [script, dir, '2.0.0'])`) writes the two text files; an unknown `--require-signed=true` argument exits 2. The workflow test: the manifest step no longer contains `--require-signed` and uses `release-notes.md`; the existing Azure-check test stays. |
| `apps/server/test/desktop-release.test.ts` | Windows response `signed: true` with the current fixture; a fixture variant with the exe `signed: false` → `signed: false`; legacy `latest.json` → `signed: false`. |
| `apps/web/src/test/desktop-app-release.test.tsx` | Windows verified `signed: false`: `desktop-windows-unsigned` renders before the **Download and open** button (`compareDocumentPosition`), contains "unknown publisher", "More info", "Run anyway", the PowerShell line with the full sha256 and the file name; sub-line is `subUnsigned`. Windows `signed: true`: no help, sub-line "signed by Guildwise". Windows without `signed` field: treated as unsigned. Legacy Windows: warning and steps, no command. In every case `container.textContent` does not match `/SmartScreen|turn off|disable|switch off/i`. Update the existing line-73 fixture with `signed: true`. |
| `apps/web/src/test/desktop-app-download.test.tsx` | Linux unchanged (still "signed by Guildwise"). |
| `apps/desktop/test/update.test.ts` | Section 4.7. |
| help | `apps/web` has help article tests; if one indexes article text, keep it passing. A small test that the article has no "verified publisher" claim without the unsigned case is optional. |

Run: `pnpm -r typecheck` (or the repo's typecheck script), the unit tests of `apps/desktop`, `apps/server` (the
desktop-release file), `apps/web` (the two files), and `pnpm lint` (plain-words and biome). Server tests that need a
database: run only the file named above if it runs in the sandbox; otherwise say so in the handoff.

E2E for the tester: `e2e/tests/desktop-release.spec.ts` still passes unchanged (Linux page text kept; `toMatchObject` on
the Windows response). Suggested addition: assert `signed: false` on `/api/desktop/release/windows` (its fixture
`fileEntry` defaults to `signed: false`).

## 6. Risks

- **A final release with unsigned macOS** is prevented only by the manifest step: the Windows and Linux jobs still upload
  to the draft first. The draft stays a draft and is never public without the owner's offline minisign, so this is
  acceptable. A fail-early check in the `macos` job is out of scope (no new behaviour asked for there).
- **Words on the page**: the plain-words lint refuses "installer", "workstation", "runner"; use "setup file",
  "computer". "PowerShell" is the one technical word; the line is copy-and-paste.
- **Command injection into the PowerShell line**: build it only from a `fileName` matching
  `DESKTOP_FILE_NAME_PATTERN` and a 64-hex `sha256`; otherwise show no command.
- **Old server, new page** (or the reverse): `signed` is optional; a missing value shows the unsigned help, which is the
  card's rule.
- **Title drift on re-runs**: the manifest job now always sets title and notes, which also fixes a re-run keeping an old
  title.

## 7. Acceptance criteria → design

| AC | Where |
|---|---|
| Final: unsigned Win + signed mac passes; signed both passes; unsigned mac fails naming the file | 4.1 `blockedUnsigned`, `buildManifest`; tests 5 |
| Pre-release: every mix passes | 4.1 `isPreRelease`; tests 5 |
| Workflow no longer forces signed Windows for a final tag; such a tag publishes | 4.2 (no `--require-signed`; rule in the script) |
| Complete Windows settings still sign and record signed; half-filled fail by name | 2.1, 4.2 "do not touch"; existing `release.test.ts:135-149` |
| Title "unsigned test build" for pre-release, not for final | 4.1 `releaseText`, 4.2 `gh release edit --title` |
| Notes: Windows not signed by a publisher, check with SHA256SUMS | 4.1 `releaseText`, 4.2 `--notes-file` |
| Server data includes signed; unsigned or no record → unsigned | 4.3, 4.4 |
| Page, unsigned Windows: warning, More info → Run anyway, checksum, before download | 4.5 |
| Page, signed Windows: none of it | 4.5 |
| No text advises turning off SmartScreen or any protection | 2.5 search; tests 5 (page and notes) |
| Help no longer claims verified publisher for unsigned; describes unsigned case | 4.6 |
| No right-click > Open Mac advice; Open Anyway where Mac guidance remains | 2.5 (none live), 4.6 macOS line, 4.1 notes |
| gate.ts unchanged; new unsigned 2.0.0 → 2.0.1 test; signed-refuses-unsigned still passes | 4.7 |
| Typecheck, unit tests, lint | 5 |
