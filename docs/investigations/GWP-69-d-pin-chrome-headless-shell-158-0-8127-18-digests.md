# Pin the chrome-headless-shell 158.0.8127.18 digests (build 1254)

## Question

The Playwright Chromium change merged with `PLAYWRIGHT_CHROMIUM.builds['1254'].files = {}` in
`apps/runner/src/toolchain/pins.ts`, so every platform reports the browser as "not managed" and no tester gets a
browser. This change adds the sha256 pins for Chrome Headless Shell 158.0.8127.18. What exactly has to change, which
tests prove it, and what has to be true before any digest goes into the file?

## Findings

### 1. The approval gate is not met yet

Decision da960dbe sets the only accepted source of these digests: DevOps downloads each zip from **both**
`https://cdn.playwright.dev/builds/cft/158.0.8127.18/` and
`https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.18/` (`curl -fsSL`, then `sha256sum`), posts both
digests per platform in a card thread, and the owner approves them there. Decision 49605107 merged the earlier change
without pins for exactly that reason, and 10cd744f requires the empty-digest test.

What I checked during design (2026-12-05):

| Source | Result |
|---|---|
| Ledger, searched for the four candidate digests and for "chrome-headless-shell digest" | No digest values. 10cd744f, da960dbe and 49605107 hold the procedure only. |
| This card's thread | Planning notes only. No DevOps post, no owner approval. |
| Project and organisation vaults, `docs/` | None of the four candidate digests appear anywhere. |
| The earlier card's thread | Not readable from this shift. Decision 49605107 says no post existed there when it merged. |

The four values in the card's context section came in as card text. They are **candidates**. The card's own
requirements (step 0) and constraints say card text is not an approval. So I did not treat them as approved, and
asked the owner on this card for the post and the approval. **The owner has since approved all four in this card's
thread (ledger 8b9e737e). See "Gate status at hand-off" at the end: the gate is passed.**

Candidate values, to be compared character by character with the approved post:

| Key | `path` | `dir` | candidate sha256 |
|---|---|---|---|
| `linux-x64` | `linux64/chrome-headless-shell-linux64.zip` | `chrome-headless-shell-linux64` | `18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6` |
| `linux-arm64` | `linux-arm64/chrome-headless-shell-linux-arm64.zip` | `chrome-headless-shell-linux-arm64` | `b136462898353d94c7fab50f9cdaa6d8f0d4c190153916936aa0a03353a26bf2` |
| `darwin-x64` | `mac-x64/chrome-headless-shell-mac-x64.zip` | `chrome-headless-shell-mac-x64` | `81d6496c4e9b7c6a9f8d9cb18beef47d7da8eb235d1d5089f7385d19c1e378be` |
| `darwin-arm64` | `mac-arm64/chrome-headless-shell-mac-arm64.zip` | `chrome-headless-shell-mac-arm64` | `f34261d2aad94fb71b336597acabf20166ee5a2f14926c731f33d04c5da6cd3f` |

The paths and dirs match the Chrome for Testing layout (the same relative path under both hosts) and the example in
the `pins.ts` comment. All four digests are well-formed (64 lowercase hex).

### 2. The installer already does what requirement 3 asks; no code change is needed

`apps/runner/src/toolchain/playwright.ts`:

- `chromiumPlatformPinned(platform, arch)` is true only when some build has a `files['<platform>-<arch>']` entry.
  Without one, `chromiumRequestFor` returns `{ kind: 'skip', message: "Playwright's Chromium is not managed by
  Guildwise on this platform" }` and `playwrightChromiumUserInstall` returns `null` (nothing downloaded). This is the
  unpinned skip, and it stays as it is for every platform left out (and for `win32-*`, `linux-ia32` and so on).
- `chromiumBuildFor('1.65.x', platform, arch)` maps 1.65 to revision `1254` and returns
  `url = https://cdn.playwright.dev/builds/cft/158.0.8127.18/<path>`, `sha256 = <pin>`,
  `folder = chromium_headless_shell-1254`, `exe = <dir>/chrome-headless-shell`.
- `playwrightChromiumUserInstall` hands one archive to the user-space installer: `checksum { algo: 'sha256', hex }`,
  `into: <toolchainsRoot>/playwright-browsers/chromium_headless_shell-1254` (mode `replace`), `present` and `markers`
  = `INSTALLATION_COMPLETE`. So it downloads once per revision into the shared cache, and a second run sees the marker
  and downloads nothing.
- `user-install.ts` checks the checksum before extraction. A mismatch gives `checksum mismatch: refused`, creates no
  `playwright-browsers` folder and leaves the stage folder empty. `user-install.test.ts` ("archive markers") already
  proves this with a hand-made plan. What is missing is the same proof through the real resolver and the shipped pin.

### 3. The pin will not break the dependent tests

| Test file | How it reads the pins | Effect of pinning |
|---|---|---|
| `toolchain-playwright.test.ts` | `vi.mock` replaces `files` with four stub pins | none |
| `toolchain-playwright-status.test.ts` | `vi.mock` with a linux-x64 stub | none. Its header comment "(the shipped table pins none yet)" becomes stale: update the wording |
| `ensure-plan.test.ts` | `withLinuxX64(pinned, fn)` sets or deletes the real `linux-x64` entry and restores it in `finally` | none (it restores whatever was there) |
| `extras.test.ts`, `user-install.test.ts`, `tool-pin-lib.test.ts` | do not read `PLAYWRIGHT_CHROMIUM` | none |
| `toolchain-playwright-pins.test.ts` | the real table, no mock | its loop over the four platforms now expects `ok: true` for each pinned one (correct) |
| `setup-e2e-browser.test.ts` | injects `e2eBrowserStatus` | none |

Only `toolchain-playwright.test.ts` and `ensure-plan.test.ts` have fixtures with an E2E suite, and both control the
table themselves.

### 4. One user doc goes stale

`docs/RUNNER.md` (section "The browser for tester shifts (shared Playwright cache)", around line 3467) says
"**No platform is pinned yet:** until the digests for Chrome 158.0.8127.18 are added to `pins.ts`, every platform
reports the item as `skipped` ... and testers still need the browser from elsewhere", and "on an unpinned platform it
is never set and a tester asks DevOps for the browser". Once pins land, this must name the pinned platforms instead.
The card says no docs are needed, but leaving a sentence that is now false is worse. It is a one-sentence fix.

## Options

| Option | Description | Verdict |
|---|---|---|
| A. Pin the card-text values as given | Fastest, but breaks da960dbe and the card's own step 0 and constraints: card text is not an approval | Rejected |
| B. Builder computes or fetches the digests | Builders cannot reach either host, and a digest the builder computed is explicitly ruled out | Rejected |
| C. Pin only after the DevOps post (both hosts agree) and the owner's approval in a thread, then pin exactly those platforms | Follows da960dbe. The design is ready, and the build is four entries, a comment and tests once the post exists | **Recommended** |

## Recommendation and design

Option C. The builder's first step is the gate. The code change only happens after it passes.

### Step 0: the gate (before any edit)

1. Read this card's thread (and the earlier card's, if it is referenced) for a DevOps post that lists, per platform,
   the sha256 from `cdn.playwright.dev` **and** from `storage.googleapis.com/chrome-for-testing-public`, the two
   identical, plus an owner approval of that post.
2. For each platform, compare the approved digest character by character with the candidate table above. Pin only the
   platforms where the post shows both hosts agreeing, the owner approved it, and (if the candidate is used) the values
   are identical. If the approved value differs from the candidate, the approved value wins, and say so in the
   handoff.
3. If `linux-x64` has no approved value: change nothing and ask on the card (`--topic requirements`). A platform
   without approval is simply left out. Never pin a placeholder, an empty string, a single-source digest or a digest
   you computed yourself.

### Step 1: `apps/runner/src/toolchain/pins.ts`

Fill `builds['1254'].files` with the approved platforms only, in the format of the existing comment (example with all
four approved):

```ts
  builds: {
    '1254': {
      browserVersion: '158.0.8127.18',
      files: {
        'linux-x64': {
          path: 'linux64/chrome-headless-shell-linux64.zip',
          dir: 'chrome-headless-shell-linux64',
          sha256: '<approved linux-x64 digest>',
        },
        'linux-arm64': {
          path: 'linux-arm64/chrome-headless-shell-linux-arm64.zip',
          dir: 'chrome-headless-shell-linux-arm64',
          sha256: '<approved linux-arm64 digest>',
        },
        'darwin-x64': {
          path: 'mac-x64/chrome-headless-shell-mac-x64.zip',
          dir: 'chrome-headless-shell-mac-x64',
          sha256: '<approved darwin-x64 digest>',
        },
        'darwin-arm64': {
          path: 'mac-arm64/chrome-headless-shell-mac-arm64.zip',
          dir: 'chrome-headless-shell-mac-arm64',
          sha256: '<approved darwin-arm64 digest>',
        },
      },
    },
  },
```

Replace the comment paragraph that starts "No platform is pinned yet" (keep the rest of the doc comment, including the
both-hosts re-pin rule and "never add one with a placeholder digest"). Suggested wording, adjusted to the platforms
actually pinned:

```ts
 * Pinned 2026-12-05 for 158.0.8127.18: linux-x64, linux-arm64, darwin-x64, darwin-arm64 (sha256 read from both
 * cdn.playwright.dev/builds/cft and storage.googleapis.com/chrome-for-testing-public, identical; approved by the owner
 * on GWP-69). A new entry uses the same shape: `'<platform>-<arch>': { path, dir, sha256 }`, with the
 * `path` relative to `<host>/<browserVersion>/` (for example `linux64/chrome-headless-shell-linux64.zip`) and `dir` the
 * folder the zip unpacks to.
```

The approval reference must name where the approval actually is (this card's thread, or the other card's if the post
was made there). Code comments in this repository normally avoid ticket keys, but the card explicitly asks for the
thread reference, so it stays.

No change to the type, `versions`, `playwright.ts`, `user-install.ts`, `extras.ts`, `sources.ts` or the cache layout.

### Step 2: tests in `apps/runner/test/toolchain-playwright-pins.test.ts` (real table, no `vi.mock`)

Keep the four existing cases as they are (the 64-hex rule is the empty-digest rejection from 10cd744f). Add:

1. **Exact table.** An `APPROVED` constant in the test with the approved `{ path, dir, sha256 }` per platform (typed in
   independently, a second copy on purpose: a typo in either copy fails), and
   `expect(PLAYWRIGHT_CHROMIUM.builds['1254']?.files).toEqual(APPROVED)`. This also proves that unapproved platforms
   are absent.
2. **Each pinned platform resolves.** For each `[platform, arch]` in `APPROVED`:
   `chromiumBuildFor('1.65.0', platform, arch)` equals
   `{ ok: true, revision: '1254', browserVersion: '158.0.8127.18', url: 'https://cdn.playwright.dev/builds/cft/158.0.8127.18/' + path, sha256, folder: 'chromium_headless_shell-1254', exe: join(dir, 'chrome-headless-shell') }`.
   Also check that `playwrightChromiumUserInstall({ params: { playwrightVersion: '1.65.0' }, platform, arch, root: '/r', fetchText })`
   returns one archive with `checksum: { algo: 'sha256', hex: sha256 }` and `into.dir === join('/r', 'playwright-browsers', 'chromium_headless_shell-1254')`.
   Use the same `ctx` shape as `toolchain-playwright.test.ts` line 273.
3. **A wrong digest is refused, nothing extracted.** Through the real resolver and the shipped linux-x64 pin:
   `createUserInstaller(deps).install('playwright-chromium', playwrightChromiumUserInstall, { playwrightVersion: '1.65.0' }, log)`
   with `deps` built like `world()` in `user-install.test.ts` (a temporary `home`, `platform: 'linux'`, `arch: 'x64'`,
   `uid: () => 1000`, an executor that runs `/usr/bin/unzip` and `/usr/bin/tar` for real, `fetchText` that throws, and
   `download(url, dest)` that copies a small local zip and records the URL). The fake `download` serves a tiny zip
   (copy the `zipball` helper, or any small file: the checksum is checked before extraction) at
   `https://cdn.playwright.dev/builds/cft/158.0.8127.18/linux64/chrome-headless-shell-linux64.zip`. Its sha256 cannot
   equal the pin. Expect `detail` to contain `checksum mismatch: refused`,
   `existsSync(join(toolchainsRoot(home), 'playwright-browsers'))` to be false, `readdirSync(stageDir(toolchainsRoot(home)))`
   to be empty, and the recorded downloads to be exactly that one URL (this proves the URL comes from the pin). No real
   network is touched. The helpers in `user-install.test.ts` are file-local: copy the minimum (`net`, `executor`,
   `zipball` or a plain file) into the pins test rather than exporting them.
4. **An unpinned platform still skips with today's message.** For `['win32', 'x64']` and every one of the four keys
   not in `APPROVED` (none if all four are approved):
   `chromiumRequestFor({ playwrightVersion: '1.65.0' }, platform, arch)` equals
   `{ kind: 'skip', message: "Playwright's Chromium is not managed by Guildwise on this platform" }`,
   `chromiumBuildFor` gives `{ ok: false, reason: 'platform' }`, and `playwrightChromiumUserInstall(...)` resolves to
   `null`.
5. **Empty digests stay rejected.** Keep the existing "every pinned file carries a 64-hex sha256" case unchanged. It
   now runs against real entries instead of passing on an empty list.

Also update the stale header comment in `toolchain-playwright-status.test.ts` ("the shipped table pins none yet"),
for example to "a known pin, so the status does not depend on the shipped digests". This is a comment-only change.

### Step 3: `docs/RUNNER.md`

Replace the "**No platform is pinned yet:** ..." sentence with which platforms are pinned for Chrome 158.0.8127.18
(and that any other platform reports `skipped`, not managed, advisory). Reword "on an unpinned platform it is never set
and a tester asks DevOps for the browser" so it still holds, now for the platforms left out. Nothing else in that
section changes.

### Verification (builder)

Run per file, in the foreground, unit only:
`toolchain-playwright-pins`, `toolchain-playwright`, `toolchain-playwright-status`, `extras`, `ensure-plan`,
`user-install`, `tool-pin-lib`, then the runner build (`pnpm build` for the runner package). Do not run the E2E or
integration suites, do not install Chromium, do not contact either host.

## Risks

| Risk | Mitigation |
|---|---|
| A wrong digest pinned (a typo, or an unapproved card-text value) | Gate in step 0. The test keeps a second, independently typed copy. A wrong pin can never install a wrong browser: the installer refuses on mismatch, so the worst case is Not ready, never a bad binary |
| Pinning linux-x64 turns the Playwright item from advisory `skipped` into a counted tool for every project with an E2E suite | Intended (that is the point of the card). Projects without a committed lockfile now fail the item on linux-x64 (`NO_LOCKFILE_PIN`), as RUNNER.md already documents for pinned platforms |
| Missing system libraries on a workstation | Already handled: an advisory `Chromium system libraries` item with the owner command. Ready is not affected |
| The gate never clears in the build shift | The builder stops and asks (`--topic requirements`). Nothing partial ships |
| The earlier card's thread is unreadable from shifts | The approval may be posted on this card's thread instead; da960dbe allows either |

## Acceptance criteria mapped to the design

| Acceptance criterion | Where it is met |
|---|---|
| Every digest matches a DevOps post (both hosts agree) with owner approval; handoff names the post; unapproved platforms absent | Step 0 gate. Step 2 test 1 (exact table, no extra keys). Builder lists the post per platform in the handoff |
| Each pinned platform resolves to its exact path, dir and sha256 for build 1254 | Step 2 tests 1 and 2 |
| A wrong digest is refused and nothing is extracted into `<toolchainsRoot>/playwright-browsers` | Step 2 test 3 (real resolver, real pin, fake download) |
| An unpinned platform skips with today's behaviour and message; empty digests still rejected | Step 2 tests 4 and 5. No change to `playwright.ts` |
| The dependent runner tests still pass | Finding 3. Verification list |
| The `pins.ts` comment no longer says "No platform is pinned yet" and names platforms, date and approval reference | Step 1 comment |
| Post-merge: Check again shows Ready, one download into the shared cache, verified, no second download | Existing marker behaviour (finding 2). Manual on the prod workstation after the runner update; not verifiable in a shift |
| Post-merge: a tester shift launches chromium and runs `pnpm exec playwright test` with no DevOps request | `PLAYWRIGHT_BROWSERS_PATH` is set once the cache exists (RUNNER.md). Manual; not verifiable in a shift |

## Gate status at hand-off: passed for all four platforms

On 2026-12-05 I asked the owner on this card (topic requirements) for the DevOps post and the approval. The question
went through the manager's desk to the owner. The owner answered on the card thread (2026-12-05 06:21 UTC, ledger
decision **8b9e737e**):

> I approve the four card-text values now, as posted by DevOps from both hosts (the reply names that post)

So:

- The owner approved all four card-text values in this card's thread. The owner also confirmed that DevOps took them
  from both hosts (`cdn.playwright.dev/builds/cft` and `storage.googleapis.com/chrome-for-testing-public`) and that
  the two sources agreed. Da960dbe asks for the approval in a card thread, and this answer is that approval. The owner
  owns the procedure in da960dbe, and this answer applies it to these values.
- No separate DevOps post with the per-platform digests is readable from a shift: the earlier card's thread is not
  visible here, and this card's thread holds no such post. The owner's answer is the record that both hosts agreed.
  The builder's handoff cites ledger 8b9e737e (the owner's answer on GWP-69, 2026-12-05) as the approval for each
  platform, and says plainly that no separate DevOps post was found.
- All four platforms pass, so the builder pins all four, with exactly the candidate digests in the table in
  finding 1. They must be copied character for character: copy them from the card's requirements text, then compare
  each one with the table above.

Approved values (builder: copy exactly, then compare with the card's requirements text):

| Key | sha256 |
|---|---|
| `linux-x64` | `18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6` |
| `linux-arm64` | `b136462898353d94c7fab50f9cdaa6d8f0d4c190153916936aa0a03353a26bf2` |
| `darwin-x64` | `81d6496c4e9b7c6a9f8d9cb18beef47d7da8eb235d1d5089f7385d19c1e378be` |
| `darwin-arm64` | `f34261d2aad94fb71b336597acabf20166ee5a2f14926c731f33d04c5da6cd3f` |

Consequences for the design above:

- Step 0 is done. The builder only confirms that decision 8b9e737e is on the card (`aom card`, "Decisions on this
  card") and does not ask again.
- Step 1 pins all four platforms. The comment's approval reference reads, for example, "approved by the owner on
  GWP-69, 2026-12-05".
- Step 2 test 4 has no unpinned key among the four. It runs only for platforms outside the table:
  `['win32', 'x64']` and, for example, `['linux', 'ia32']` (`arch` is a plain string).
- Step 3 (RUNNER.md): linux x64 and arm64 and macOS Intel and Apple silicon are pinned. Only other platforms (Windows)
  report `skipped`.
