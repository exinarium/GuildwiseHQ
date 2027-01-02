# APP-24: the desktop app's tests pass on Windows again

## Question

Since the change that lets the desktop app trust a server with its own certificate authority (commit
`30df641ba`), the CI job `Desktop app (windows-2025)` fails: 396 passed, 1 failed. The failing test is
`the saved authorities > saves per server, lists, reads back, and removes one without touching another` in
`apps/desktop/test/server-ca.test.ts`. It expects the store folder to have mode 0700. Windows has no POSIX
modes, so Node reports 0666 there.

What must change so the test passes on Windows, with the mode checks still strict on macOS and Linux? Do the
other new tests make the same kind of assumption? And how are the saved authorities protected on Windows?

## Findings

### 1. The failing assertions

`apps/desktop/test/server-ca.test.ts:91-94`:

```ts
// folder 0700, files 0600: user only
expect(statSync(dir).mode & 0o777).toBe(0o700);
expect(statSync(one.file).mode & 0o777).toBe(0o600);
expect(statSync(join(dir, 'servers.json')).mode & 0o777).toBe(0o600);
```

These are the only POSIX mode assertions in the desktop tests (a search for `statSync`, `.mode`, `0o7`,
`0o6` and `chmod` in `apps/desktop/test` finds nothing else). On Windows, libuv builds `st_mode` from the
read-only attribute only: 0o666 for a writable file or folder and 0o444 for a read-only one. So 0700 and
0600 can never be seen there, and the first of the three lines fails.

The rest of the test (save, list, `get`, the `PRIVATE` check, remove, and the check that the other entry is
still there) does not depend on modes and already works on Windows. The product code's `writeFile`
(tmp file, then `renameSync` over the target) also works on Windows, because Node's rename replaces an
existing file. The CI run confirms this: no other assertion in that test failed and all other tests passed.

### 2. The other tests from the same change

`git log` shows one commit added all the certificate authority tests: `30df641ba` ("Let the desktop app trust
a private certificate authority for one server"). It added `test/helpers/private-ca.ts`,
`test/server-ca-flow.test.ts`, `test/server-ca.test.ts` and `test/server-fetch.test.ts`, and changed
`test/plain-words.test.ts`. The earlier setup tests (`controller`, `core`, `update*`, `windows-*`) already take
the OS as a parameter or build Windows paths. I checked each new file for modes, hard-coded `/` separators and
`\n` line ends:

| File | Finding | Change needed |
| --- | --- | --- |
| `test/server-ca.test.ts` | Lines 92-94: the mode assertions (the bug). Line 30/36: `\n` only inside input strings the test builds itself, which the parser reads regardless of OS. Paths built with `join(tmpdir(), …)`. | Guard lines 92-94 only. |
| `test/server-ca-flow.test.ts` | Store path `join(mkdtempSync(join(tmpdir(), …)), 'server-ca')`. Line 165: `join(file, '..')`, which is OS-neutral. Lines 234-255: `/tmp/x/install.sh` and `/data/ca.pem` are opaque strings passed to `installCommand` and compared as the same string in `args`. No file is touched and no separator is computed, so they hold on Windows. Line 70: `adminTool: '/usr/local/lib/…'` is a fake value for a dependency. | None found. |
| `test/server-fetch.test.ts` | `mkdtempSync(join(tmpdir(), …))`, and `readFileSync(done.path)` compared as bytes. No modes and no line-end reads. | None found. |
| `test/helpers/private-ca.ts` | All files under `join(tmpdir(), …)` with openssl `cwd: dir` and bare file names. `-subj '/CN=…'` is openssl subject syntax, not a path. `ext.cnf` is written with `\n`, which openssl accepts on every OS. `opensslFacts` uses `.trim()` and anchored `replace`, which is safe with CRLF. The `/install/app/` and `/desktop/progress` strings are URL paths. | None found. |
| `test/plain-words.test.ts` (words lines added) | Text-only checks, already run for `win32`, `darwin` and `linux`. | None found. |

Only the three mode lines are POSIX-only. The Windows job result agrees: 396 of 397 tests passed there,
including all the other openssl-backed suites. The `describe.skipIf(!hasOpenssl)` suites did run on Windows,
because Git for Windows puts `openssl` on the runner's PATH.

### 3. How the saved authorities are protected on Windows

- **Where they are stored.** `apps/desktop/src/main/index.ts:128`:
  `caStore(join(app.getPath('userData'), 'server-ca'))`. On Windows, Electron's `userData` is
  `%APPDATA%\<app name>`. electron-builder sets `productName: Guildwise` (`electron-builder.yml:5`), so this is
  `C:\Users\<user>\AppData\Roaming\Guildwise\server-ca\`, with `servers.json` and one `<hash>.pem` per server.
- **Does the code rely on the mode?** `caStore` (`src/core/server-ca.ts:179-184` and `:209-210`) calls
  `mkdirSync(…, { mode: 0o700 })` with `chmodSync(dir, 0o700)`, and `writeFileSync(tmp, …, { mode: 0o600 })`
  with `chmodSync(tmp, 0o600)`. On Windows, Node's `chmod` only sets or clears the read-only attribute, based on
  the owner write bit. 0o600 and 0o700 both include that bit, so the calls do nothing there: the files stay
  writable and no ACL is set. The mode only protects on macOS and Linux. **On Windows the code does not rely
  on it, and nothing in the code protects the files there except where they are stored.**
- **Does the profile ACL cover it?** Yes. A new file or folder under `%APPDATA%` inherits the ACL of the
  user's profile folder (`C:\Users\<user>`). By default that ACL gives Full Control to the user, `SYSTEM` and
  `Administrators` only. `Users` and `Authenticated Users` get no entry. Other ordinary (non-admin) users on the
  same PC therefore cannot list, read, change or replace the saved authorities. Administrators can, just as
  root can on macOS and Linux with 0700/0600, so this matches the POSIX protection.
- **What is at stake.** The files hold public CA certificates only: `readCaFile` refuses any file with a private
  key, and the test checks this. So write access matters more than read access: a planted authority could let
  someone intercept the app's traffic to that server. The profile ACL blocks writes by other users.
  `store.get` also checks the file's SHA-256 fingerprint against `servers.json`, so a changed `.pem` alone
  counts as "nothing saved".
- **Caveat, no action needed.** `%APPDATA%` is the roaming profile. In a domain with roaming profiles, the
  folder is copied to the user's profile share, and that share is also restricted to the user. This is where
  Windows apps normally keep per-user settings.

**Conclusion: the Windows protection is there (the profile ACL). No product code change is needed.**
`apps/desktop/src` stays unchanged.

## Options for the test fix

1. **Guard only the three mode assertions with a platform check (recommended).** Keep the assertions exactly
   as they are on macOS and Linux. The rest of the test runs everywhere. The test count is unchanged (397).
2. **Skip the whole test on Windows** with the suite's existing `({ skip }) => skip(process.platform === 'win32', …)`
   helper (`update.test.ts:586`). The card rules this out: save, list and remove must still run on Windows.
3. **Assert 0o666 on Windows.** This tests libuv, not our code, and would break if Windows ever reports the
   read-only attribute differently. Rejected.
4. **Check the Windows ACL (icacls or PowerShell `Get-Acl`) in the test.** This adds a child process and depends
   on the CI runner's profile setup. The ACL comes from Windows, not from our code, so the test would check the
   OS. Rejected for this small bug card.

## Recommendation and design

Option 1. This change touches tests only, one file.

`apps/desktop/test/server-ca.test.ts`:

```ts
// near the imports / top of file
/** Windows has no POSIX modes (Node reports 0o666); the store there is protected by the profile ACL. */
const posixModes = process.platform !== 'win32';
```

```ts
    // folder 0700, files 0600: user only (on Windows the user profile's ACL does this)
    if (posixModes) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(one.file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'servers.json')).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(one.file, 'utf8')).not.toContain('PRIVATE');
```

- Use exactly `process.platform === 'win32'` / `!== 'win32'`, the check `update.test.ts` already uses. The
  suite's `skip` helper skips whole tests, so it is not suitable here. Vitest has no per-assertion skip, so a
  plain `if` is the right tool.
- Do not change the values or the `& 0o777` masking. On macOS and Linux the assertions are byte-for-byte the
  same as today, so changing 0o700 to 0o755 or 0o600 to 0o644 in `server-ca.ts` still fails the test there
  (acceptance criterion 2).
- Do not touch any other test file, `apps/desktop/src` or `.github/workflows/ci.yml`.

### Risks

- Almost none. The only other Windows difference in this test is `renameSync` over an existing `servers.json`,
  and the CI run shows it already works.
- Biome formatting: keep the `if` block within the repository's line width (run the repository's format check
  before handing off).

## Acceptance criteria mapping

| Criterion | How the design meets it |
| --- | --- |
| Test passes on Windows, only the mode assertions skipped | The `if (posixModes)` guard around lines 92-94. Everything else in the `it` still runs on win32. |
| macOS/Linux still assert 0700/0600 with the same strictness | The assertions are unchanged inside the guard, which is true on darwin and linux. Builder check: temporarily change `0o700`→`0o755` in `server-ca.ts`, run `pnpm --filter @aom/desktop test server-ca`, see the failure, then revert. |
| Other new tests reviewed, files listed | Findings §2: `server-ca-flow.test.ts`, `server-fetch.test.ts`, `helpers/private-ca.ts`, `plain-words.test.ts`: none found. Only `server-ca.test.ts` changes. All came from the single commit `30df641ba`. |
| No test skipped, todo'd or removed | There is no `it.skip`, `skipIf` or `skip()` on the test. The count on Windows stays 397. |
| Note on Windows protection | Findings §3 (post the short version on the card). |
| Product code unchanged unless protection is missing | The protection is present (profile ACL), so `apps/desktop/src` is unchanged. |
| Three desktop CI jobs green after merge | `ci.yml` job `desktop`, matrix `ubuntu-24.04`, `macos-15` and `windows-2025`, runs `pnpm --filter @aom/desktop test`. The runner/tester confirms after the merge. This cannot be checked locally. |

## Short note for the card (Windows protection)

On Windows the saved authorities are in `%APPDATA%\Guildwise\server-ca\` (Electron `userData`, set in
`src/main/index.ts:128`). The code's 0700/0600 `mkdir`/`chmod` calls have no effect there: Node's `chmod` on
Windows only toggles the read-only attribute. So the code does not rely on the mode. The protection comes from
the user profile's default ACL, which gives access only to the user, SYSTEM and Administrators. Other ordinary
users can neither read nor replace the files. This is the same as 0700/0600 on macOS and Linux, where root
also has access. The files hold public CA certificates only (private keys are refused), and `get` checks each
file's fingerprint against the index. No product change is needed.
