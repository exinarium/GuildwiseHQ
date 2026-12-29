# Clean Linux install: terminal Claude sign-in, uninstall leave with a private CA, noexec /tmp, desktop app text

Four small fixes found on a clean Ubuntu 24.04 install of the UAT build. They are independent of each other; each part
below gives the cause (checked in the code), the change, and the tests. Nothing else changes.

## R1. Claude sign-in in the terminal on Linux

### Finding

`loginSpawnPlan` (`apps/runner/src/integrations/pty.ts:89-98`) starts a pty login on Linux as
`script -qfec "<cmd>" /dev/null`. util-linux `script` runs the `-c` command through `$SHELL -c` (or `/bin/sh` when
SHELL is not set). `makeLoginSpawner` (`pty.ts:164-173`) passes `process.env` (plus `spec.env`) through unchanged, so
under `sudo`/`runuser` the child sees the app account's login shell, `/usr/sbin/nologin`.

Reproduced in the sandbox (util-linux 2.41.3):

```
$ env SHELL=/usr/sbin/nologin script -qfec "echo marker-ok" <log>
This account is currently not available.        (exit 1)
$ env SHELL=/bin/sh script -qfec "echo marker-ok" <log>
marker-ok
```

The macOS plans name their shell themselves (`/usr/bin/script ... /bin/sh -c ...`, `DARWIN_RELAY`) and do not use
SHELL. Only the `script-linux` plan is affected. Both the terminal route (`connect-terminal.ts`) and the web-page route
(`integrations/session.ts`) go through `makeLoginSpawner`, so the fix covers both and changes nothing else for them.

### Options

| Option | For | Against |
|---|---|---|
| A. In `makeLoginSpawner`, when the plan is `script-linux`, start the child with `{ ...env, SHELL: '/bin/sh' }` | 2 lines; the pure plan and its pinned argv stay as they are (`LINUX_ARGV` test unchanged); macOS untouched by construction | The CLI inside also sees SHELL=/bin/sh (harmless for a login command) |
| B. Add an `env` field to the `script-linux` plan variant | The plan describes the whole start | Changes the plan type and the `toEqual` plan tests; `ptyWrap` would have to carry it too |
| C. Prefix the argv with `env SHELL=/bin/sh script ...` | No env plumbing | Changes the pinned argv and the `cmd` literal type `'script'` |

**Recommendation: A.**

### Design

`pty.ts`, in `makeLoginSpawner`, after `const plan = loginSpawnPlan(spec, { platform });`:

```ts
// util-linux script runs its -c command through $SHELL: under sudo that is the app account's
// /usr/sbin/nologin ("This account is currently not available"). Give it a real shell; the
// macOS plans name /bin/sh themselves.
const childEnv = plan.via === 'script-linux' ? { ...env, SHELL: '/bin/sh' } : env;
...
const child = run(plan.cmd, plan.args, { ..., env: childEnv, extendEnv: false, ... });
```

Do not touch `spawnOnTerminal`, `loginSpawnPlan`, `ptyWrap`, `DARWIN_*`.

### Tests (`apps/runner/test/login-pty.test.ts`)

1. Fake `run`, platform `linux`, `spec({ env: { SHELL } })` for `SHELL` = `/usr/sbin/nologin`, `/bin/bash`, and no SHELL
   in `spec.env`: `options.env.SHELL === '/bin/sh'`; every other key of `options.env` is what it was before (compare
   with the `/bin/bash` call's env minus SHELL, or build the expected env the same way); argv still `LINUX_ARGV`.
2. Fake `run`, platform `darwin` relay with `spec({ env: { SHELL: '/usr/sbin/nologin' } })`: `options.env.SHELL` is still
   `/usr/sbin/nologin` (macOS path unchanged). The existing darwin plan tests stay as they are.
3. Real spawner, `it.skipIf(process.platform !== 'linux' || spawnSync('script', ['--version']).status !== 0)`:
   `makeLoginSpawner({ platform: 'linux' })({ cmd: '/bin/echo', args: ['gw-login-marker'], pty: true, timeoutMs: 20_000,
   env: { SHELL: '/usr/sbin/nologin' } })` resolves `done` to 0, `output()` contains the marker and not
   "This account is currently not available". Check it fails before the change (it does in the sandbox, above).
   Leave the skip reason in the test name.

## R2. `guildwise-admin uninstall` cannot tell a server with its own CA

### Finding

- The uninstall order is already right: `uninstallPlan` (`apps/runner/admin/guildwise-admin.cjs:2974`) runs the
  `pairings` item (which calls `leaveServerAs`, line 3040) before `settings` (removes `L.etcDir`, which holds
  `L.caFile`, line 3175) and before `home` (a person's runner: `~/.local/share/guildwise/runner/ca.pem`). The service
  item comes first but `serviceRemove` removes only the unit/plist, never the CA. So the CA copy is still there at leave
  time. There is no test that pins this.
- The leave call has no CA. `leaveServerAs` runs `guildwise-runner leave <id> --json` through `asRunner`
  (`runuser -u <user> --` / `sudo -u <user> -H --`). The service trusts the CA only via `NODE_EXTRA_CA_CERTS` in the
  unit/plist (lines 605, 715); `sudo` resets the environment, so the leave process never gets it. `leaveServer`
  (`apps/runner/src/connection/leave.ts`) opens a `ws` WebSocket with no `ca` option, so TLS fails with
  "unable to get local issuer certificate" and the outcome is `unreachable`, which prints the retire-by-hand line.
- The runner already solves the same problem for a hand-run `doctor`: `apps/runner/src/health/instance-ca.ts`
  `loadInstanceCa()` finds the very CA copy the unit passes (`/etc/guildwise-runner[-<instance>]/ca.pem` for an app
  user, `<home>/.local/share/guildwise/runner/ca.pem` for a person's runner), checks it safely (no link, owner, mode, no
  private key, valid X.509) and returns `kind: 'env'` when `NODE_EXTRA_CA_CERTS` is already set. `healthFetch` then
  trusts `[...rootCertificates, pem]` for that request only.

### Options

| Option | For | Against |
|---|---|---|
| A. Admin side: `leaveServerAs` runs `/usr/bin/env NODE_EXTRA_CA_CERTS=<L.caFile> <bin> leave ...` when the file exists | Works with the admin alone | A second path rule for the person's runner (CA in its home); changes the `asRunner` argv many tests match; the CA test has to be an end-to-end run of the runner binary |
| B. Runner side: `leave` loads the instance CA the way doctor does and gives it to the leave socket only | Same loader and the same checks as doctor; covers both layouts, Linux and macOS, and a hand-run `guildwise-runner leave`; the private-CA test is a plain unit test of `leaveServer`; the admin does not change | Needs the new runner to be installed (it is: the owner installs the new UAT build) |

**Recommendation: B.** No certificate check is weakened: verification stays on, the CA is added to the system
roots (not replacing them), hostname checks are unchanged, and only this one socket gets it.

### Design

`apps/runner/src/connection/leave.ts`:

```ts
import { rootCertificates } from 'node:tls';

export function leaveServer(opts: {
  url: string;
  token: string;
  hello: Record<string, unknown>;
  timeoutMs?: number;
  /** The instance CA (PEM) the service trusts: added to the system roots for this socket only. */
  ca?: string;
}): Promise<LeaveResult> {
  ...
  ws = new WebSocket(opts.url, RUNNER_SUBPROTOCOL, {
    headers: { Authorization: `Bearer ${opts.token}` },
    handshakeTimeout: timeoutMs,
    ...(opts.ca ? { ca: [...rootCertificates, opts.ca] } : {}),
  });
```

(`ws` passes `ca` to `tls.connect`; an explicit `ca` replaces the default store, which is why the roots are included,
exactly as `healthFetch` does.)

`apps/runner/src/leave-command.ts`:

```ts
import { type InstanceCa, loadInstanceCa } from './health/instance-ca.ts';

export interface LeaveCommandDeps {
  leave: typeof leaveServer;
  proof: (version: string) => SignedReleaseProof | null;
  print: (line: string) => void;
  /** The CA copy the service trusts (`--ca-file` at setup); absent: none is used. */
  instanceCa?: () => InstanceCa;
}
const defaultDeps: LeaveCommandDeps = { ..., instanceCa: () => loadInstanceCa() };
...
const ca = deps.instanceCa?.();
await deps.leave({ url, token, hello, timeoutMs, ...(ca?.kind === 'ok' ? { ca: ca.pem } : {}) });
```

- `kind: 'env'` (NODE_EXTRA_CA_CERTS already set: Node trusts it process-wide), `'missing'` (no `--ca-file`: today's
  behaviour) and `'refused'` (unsafe file: not trusted, like doctor) all pass no `ca`.
- Keep `instanceCa` optional so the existing `leaveCommand` tests, which pass their own deps, behave exactly as before
  and never read the test machine's home.
- No change in `guildwise-admin.cjs` for R2 apart from tests.

### Tests

1. `apps/runner/test/leave-server.test.ts` (or a new `leave-private-ca.test.ts`), `it.skipIf(!hasOpenssl)`: a throw-away
   CA and a server certificate for `127.0.0.1` signed by it (the `pki()` helper in `doctor-instance-ca.test.ts`; move it
   to a shared test helper, e.g. `test/private-ca.ts`, and import it in both), a `node:https` server with a
   `WebSocketServer({ noServer: true })` on `upgrade` that answers `workstation.left { ok: true }`.
   `leaveServer({ url: wss://127.0.0.1:<port><RUNNER_LEAVE_PATH>, ..., ca })` gives `left`; the same call without `ca`
   gives `unreachable` with a detail matching `/certificate|issuer/i`.
2. `leaveCommand` with `instanceCa: () => ({ kind: 'ok', path, pem })`: the `leave` dep receives `ca: pem`; with
   `missing`, `env`, `refused` and with no `instanceCa`: no `ca` key at all.
3. `apps/runner/test/admin-uninstall.test.ts`, inside `describe.each` (Linux and macOS, default and `uat` instance; the
   fake install already uses `--ca-file /ca.pem`): a `handle` that, on the `leave` call, records
   `existsSync(join(sys-root, L.caFile))` and answers `left`. Assert the CA copy existed at every leave call, the leave
   calls come before the removal of `L.etcDir`, and the output has `unlinked` and no retire-by-hand line for that
   server. Also a `--user` (person) case: the leave runs before the home item removes the runner's files.

## R3. gh and yt-dlp on a server whose /tmp is mounted noexec

### Finding

- **gh**: the unpack step is not in the runner but in the setup script the server renders:
  `install_gh` in `apps/server/src/installer/templates/common.sh:1381-1425` runs `tmp=$(mktemp -d)` (system temp), then
  `[ -x "$top/bin/gh" ] || exit 4`. On a noexec mount `access(X_OK)` fails, so it exits 4 and prints
  "Could not install GitHub's sign-in tool now". It then `mv`s across filesystems into `${DATA_DIR}/tools/gh/<v>`.
  The runner's own retry (`apps/runner/src/forge/private-gh.ts` `ensurePrivateGh` via `user-install.ts`) already
  stages next to the tool folder (`<data>/tools.stage`), not in /tmp: no change there.
- **yt-dlp**: the pinned builds (`yt-dlp_linux`, `yt-dlp_linux_aarch64`, `yt-dlp_macos`) are one-file PyInstaller
  programs: on every start they unpack themselves into `$TMPDIR` (else /tmp) and run from there. On noexec /tmp they
  cannot start. Two places run it: the doctor's `version()` in `apps/runner/src/toolchain/extras.ts:165-170`
  (`<bin> --version`, the "does not run; reinstall it" line) and `viaYtDlp` in `apps/runner/src/transcript/fetch.ts:243`
  (spawned by `spawnExec` with the process environment, output into `mkdtemp(tmpdir())`). The install itself
  (`installYtDlp` → user-install) never runs the binary and stages in `<toolchains root>.stage`: no change.

### Design: gh (`apps/server/src/installer/templates/common.sh`, `install_gh`)

Make the work folder inside the destination's parent (same filesystem as the tool, so `mv` is a rename), private
(`mktemp -d` makes it 0700), removed by the existing trap:

```sh
    set -e
    url=$1; sum=$2; dest=$3; cfg=$4; file=$5
    mkdir -p "$(dirname "$dest")"
    tmp=$(mktemp -d "$(dirname "$dest")/.install.XXXXXX")
    trap "rm -rf \"$tmp\"" EXIT
    curl ... (unchanged)
    sha256 check (unchanged, exit 3)
    ...
    [ -n "$top" ] && [ -x "$top/bin/gh" ] || exit 4
    rm -rf "$dest"
    mv "$top" "$dest"
```

(i.e. move the existing `mkdir -p "$(dirname "$dest")"` up before `mktemp` and give `mktemp` a template; GNU and BSD
`mktemp -d <template>` both work.) The checksum lines do not change. `privateGhPaths` only looks at
`tools/gh/<version>/bin/gh`, so a short-lived `.install.*` folder there is never taken for a version.

### Design: yt-dlp (`extras.ts`, `transcript/fetch.ts`, `transcript/service.ts`)

The tool's own folder is `<home>/.local/share/guildwise/` (the app's data folder for tools; yt-dlp itself is in
`toolchains/` there, so that filesystem allows programs). Put yt-dlp's temp folder next to `toolchains`, never inside
it (that tree is pinned by `TreePins`):

```ts
// extras.ts
/** yt-dlp (a one-file build) unpacks itself into TMPDIR on every start: a folder of the app, never the system temp
 * folder (hardened servers mount /tmp noexec). Next to the toolchains root, outside its pinned tree. */
export const ytDlpTmpDir = (home?: string): string => join(dirname(toolchainsRoot(home)), 'tmp', 'yt-dlp');

/** Runs fn with a fresh private folder (0700) under root as yt-dlp's TMPDIR; removed afterwards, whatever happens. */
export async function withYtDlpTmp<T>(fn: (dir: string) => Promise<T>, root: string = ytDlpTmpDir()): Promise<T> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(root, 'run-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** `<bin> --version` with TMPDIR in the app's folder; null when it does not run. */
export async function ytDlpVersion(bin: string, root: string = ytDlpTmpDir()): Promise<string | null> {
  return withYtDlpTmp(async (dir) => {
    const r = await execa(bin, ['--version'], { reject: false, stdin: 'ignore', timeout: 10_000, env: { TMPDIR: dir } })
      .catch(() => undefined);
    return r && r.exitCode === 0 ? String(r.stdout).trim() : null;
  }, root).catch(() => null);
}
```

and `defaultDoctorDeps().version = (bin) => ytDlpVersion(bin)` (execa extends the process environment by default).
Use `toolchainsRoot(home)` with `home` undefined in the default so the mock toolchains root (`AOM_RUNNER_MOCK`) is
respected, as everywhere else.

`transcript/fetch.ts`:
- `Exec` opts gain `env?: NodeJS.ProcessEnv`; `spawnExec` passes `...(opts.env ? { env: opts.env } : {})`.
- `TranscriptDeps` gains optional `tmpRoot?: () => string` ("where yt-dlp's run folder goes; the app's folder").
- `viaYtDlp`: `const root = deps.tmpRoot?.() ?? tmpdir(); await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, 'aom-transcript-'));` and call `deps.exec(bin, [...], { timeoutMs,
  env: { ...process.env, TMPDIR: dir } })`. The subtitles keep going to `dir` (only top-level `.vtt` files are read;
  PyInstaller's `_MEI*` is a sub-folder) and the existing `finally` removes the whole folder, also after a timeout kill.
- `transcript/service.ts` `defaultTranscriptDeps`: add `tmpRoot: () => ytDlpTmpDir()`. The fallback to `tmpdir()` keeps
  the existing transcript tests (which pass their own deps) unchanged and never touches the real home.

### Tests

- `apps/server/test/installer-gh.test.ts` (`install_gh` runs for real with a stub curl): give the run `TMPDIR` pointing
  to a folder that does not exist (old code: `mktemp -d` fails, WARN; new code: OK) and, in a second case, to an empty
  folder that stays empty. Make the curl stub write its `-o` path ("$5") to a file and assert it lies under
  `<data>/tools/gh/`. After success `readdir(<data>/tools/gh)` is `['2.107.0']` (work folder gone); with a wrong
  digest it is `[]`, nothing installed, WARN (the existing checksum test keeps passing).
- `apps/runner/test/extras.test.ts`: `ytDlpTmpDir('/h')` is `/h/.local/share/guildwise/tmp/yt-dlp` (not under
  `toolchains`, not `os.tmpdir()`); `ytDlpVersion(fakeBin, root)` with a fake `yt-dlp` script that prints `$TMPDIR`
  returns a path under `root`, and the run folder is gone afterwards; a script that exits 1 gives null.
- `apps/runner/test/transcript.test.ts`: with `tmpRoot: () => <test dir>`, the `exec` dep receives
  `opts.env.TMPDIR` under that dir and `-o` in the same dir; the dir is removed after the call.

## R4. Uninstall text about the desktop app

### Finding

`staysList` (`guildwise-admin.cjs:3307`) prints
`The Guildwise desktop app: remove it yourself as docs/RUNNER.md "Uninstalling a runner" describes.` A person who ran
the installer has no `docs/RUNNER.md`. The desktop app (`apps/desktop/electron-builder.yml`) ships as deb and rpm
(package `guildwise`, installed by both under `/opt/Guildwise` with `/usr/share/applications/guildwise.desktop`), a
macOS app bundle the person can put anywhere, and a per-user Windows installer (on Windows the uninstall runs inside
WSL: `isWsl(sys)` already exists).

What can be known simply: on Linux (not WSL), the package files above. On a Mac the bundle can sit in any folder, and
from WSL the Windows side cannot be seen, so there the sentence stays. Do not run `dpkg`/`rpm`: the uninstall tests
assert no such command runs (`admin-uninstall.test.ts:263`); a file check is enough.

### Design

```js
/** The deb and rpm of the desktop app install these (electron-builder, package `guildwise`). */
const DESKTOP_APP_LINUX = ['/opt/Guildwise', '/usr/share/applications/guildwise.desktop'];

/** How a person removes the desktop app here; null on Linux when it is not installed. */
function desktopAppLine(sys) {
  if (isWsl(sys))
    return 'The Guildwise desktop app on Windows, if you use it: remove it in Windows under Settings > Apps > Installed apps.';
  if (sys.platform === 'darwin')
    return 'The Guildwise desktop app, if you use it: move the Guildwise app from Applications to the Bin.';
  if (!DESKTOP_APP_LINUX.some((p) => lstatOf(sys, p))) return null;
  return 'The Guildwise desktop app: remove it with your package tool (for example `sudo apt remove guildwise` or `sudo dnf remove guildwise`).';
}
```

In `staysList` replace the fixed line with `const app = desktopAppLine(sys); if (app) stays.push(app);` in the same
place in the list. `docs/RUNNER.md` already says the same in words (line ~1310) and needs no change.

### Tests (`admin-uninstall.test.ts`, dry run, per platform)

No output line contains `docs/RUNNER.md`. macOS: the Applications/Bin sentence. Linux without the package files: no
"desktop app" line in "Stays" (the "desktop app link" item in the removal list is a different line). Linux with
`/opt/Guildwise` written in the fake root: the package tool sentence. Linux with `/proc/sys/kernel/osrelease`
containing `microsoft`: the Installed apps sentence.

## Acceptance criteria mapping

| Criterion | Where | Test |
|---|---|---|
| R1 SHELL=/bin/sh for `script` on Linux, rest of env unchanged | `pty.ts` makeLoginSpawner | login-pty test 1 |
| R1 real spawner with SHELL=/usr/sbin/nologin runs the command | same | login-pty test 3 |
| R1 macOS plan unchanged, web sign-in still passes | no change to darwin plans | existing login-pty, setup-token, connect-terminal, session tests; login-pty test 2 |
| R2 leave trusts the CA copy, Linux and macOS | `leave-command.ts` + `leave.ts` (loader shared with doctor) | leave tests 1-2; admin test 3 (both platforms) |
| R2 leave before the CA copy is removed | already true in `uninstallPlan` | admin test 3 |
| R2 private CA: succeeds with it, certificate error without | `leave.ts` `ca` option | leave test 1 |
| R2 without --ca-file as today | `missing` → no `ca` key | leave test 2, existing leave tests |
| R3 gh unpacked in a work folder under the data folder, removed, checksum unchanged | `common.sh` install_gh | installer-gh tests |
| R3 yt-dlp runs with TMPDIR in the app's folder | `extras.ts`, `fetch.ts`, `service.ts` | extras and transcript tests |
| R4 plain per-system sentence, left out where known absent | `guildwise-admin.cjs` staysList | admin dry-run tests |
| Suites, lint, types | | `pnpm --filter @aom/runner test`, `pnpm --filter @aom/server test` (installer tests only are enough to rerun), `pnpm lint` (includes the plain-words check: `installer/` and `connection/leave.ts` are in its scope), `pnpm typecheck` |

## Risks

- R1: the CLI inside `script` now sees SHELL=/bin/sh on Linux. A login command does not use it; the agents' own runs do
  not go through the login spawner.
- R2: a person who has `NODE_EXTRA_CA_CERTS` set gets `kind: 'env'` and Node's own trust, as doctor does. An unsafe CA
  file (`refused`) is not trusted; the leave then fails as today and the retire line is printed.
- R3: the gh work folder is on the data folder's filesystem; if that were noexec the app could not run gh at all, so
  nothing is lost. yt-dlp leaves nothing behind after a kill because the whole run folder is removed.
- R4: Linux detection is file based; a person who installed the deb and then moved `/opt/Guildwise` would miss the line
  (harmless: they know they moved it).
- The gh part is in `apps/server` (the setup script is rendered by the server), not `apps/runner`: same repository,
  and the card allows "any setup script it ships".
