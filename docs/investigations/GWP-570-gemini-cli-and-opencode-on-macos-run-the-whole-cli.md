# GWP-570: Gemini CLI and opencode on macOS, the whole CLI in the runner's Seatbelt box

Status: design, 2026-12-23. Target: `development`, `apps/runner` (plus one line of `apps/web` and `docs/RUNNER.md`).

## 1. The question

Can the runner start the whole Gemini CLI and opencode process on macOS inside a runner-generated `sandbox-exec` profile,
with the same write scope as the Linux box, while the sign-in stays usable by the CLI and unreadable by every command
the agent runs? If yes, how, reusing the existing macOS profile code. If not, refuse and say why.

## 2. Short answer

- **Yes for every sign-in that already lives outside the box:** the Gemini API key (workstation or organization) and every
  opencode provider key or endpoint. On Linux these never enter the box today: the egress proxy adds the key on a
  route and the CLI holds a stand-in. The same works unchanged on macOS. The macOS box adds a per-session route bearer,
  as Codex and Claude Code already do there.
- **No for the Gemini Google sign-in (OAuth login file).** The CLI must read and rewrite the refresh token in its own
  process. On macOS every child inherits the profile, and a sandboxed process cannot apply a second profile
  (`sandbox_apply` is refused). Process identity cannot tell the CLI's `node` apart from a `node` the agent starts. So
  the file the CLI reads is always readable by the agent's commands. **On macOS the Gemini CLI runs only with a Google
  Gemini key. A login-only workstation gets a clear refusal.** Codex already handles its ChatGPT login on macOS the same
  way.
- **A gap found on the way, closed by this card:** the existing macOS profile (`macScopedProfile`) reads the whole
  filesystem minus a deny list. That list (runner data dir + `HOME_SECRETS` + `~/.claude*` + keychains) does **not** hide
  the owner's `~/.gemini`, `~/.codex`, `~/.config/opencode` or `~/.local/share/opencode`. A boxed agent on macOS (today:
  path-limited Claude Code and Codex; after this card also Gemini and opencode) could `cat ~/.gemini/oauth_creds.json`.
  The design adds one shared list of runtime login folders to every macOS box's `hiddenReads`. This only tightens:
  nothing in a box needs another runtime's login.
- **Ledger d84119b7 is satisfied, not contradicted.** It refused path-limited roles on macOS "unless the existing macOS
  box is proven read-only outside the allowed paths for the real launch". It also said not to write a new profile *in
  GWP-441*. GWP-487 then built that box: `macScopedProfile` comes from the same `harnessMounts` plan as Linux, and
  `probeMacScopedBox` proves at runtime, with the same generator, that a write inside the scope works and a write next to
  it fails. This card adds **no** new generator. It runs Gemini and opencode through `launchMacScopedBox` and
  `macScopedProfile`, so architect and writer get exactly the box Claude Code and Codex get on macOS.

## 3. Findings (code facts)

| Area | Today | File |
| --- | --- | --- |
| Registration | `detectGemini` and `detectOpencode` return `undefined` unless `platform === 'linux'`, so neither runtime exists on a Mac | `adapters/gemini.ts:96`, `adapters/opencode.ts:111` |
| Availability | `sandboxProblem()` = `probeHarnessSandbox`, which is Linux bwrap only and returns "no macOS or Windows sandbox for them yet" | `adapters/harness-session.ts:248` |
| Launch | `launchInHarnessSandbox` (bwrap + shell shim) only | `gemini.ts:1150`, `opencode.ts:707` |
| macOS box | `launchMacScopedBox` + `macScopedProfile` + `probeMacScopedBox` (GWP-487). The launcher refuses (a) without a write scope ("path-limited sessions only") and (b) any `hiddenFromShell`, `unsetForShell`, `aomOnlyShell` or `replaceShell` ("a credential cannot be kept from the agent's commands in the macOS sandbox") | `box/macos-launch.ts:149` |
| Profile reads | `(allow file-read*)`, then deny `hiddenReads` + `~/.claude`, `~/.claude.json`, `~/Library/Keychains`, then re-open every mount, then deny the `ro-null`/`tmpfs` masks | `box/macos-profile.ts:151` |
| Profile writes | mounts in bwrap order: `bind` allows, `ro-bind` and masks deny, the last match wins. Plus 5 devices. `~/Library/LaunchAgents` is denied | same |
| Network | only `localhost:<bridge port>` + the IPC socket. The bridge is a runner-side loopback TCP port in front of the egress proxy's Unix socket | `macos-launch.ts:52` |
| Path-limited selector | darwin goes to `probeMacScopedBox`, then `seatbelt` for **every** runtime (gemini and opencode included) | `sandbox/path-limited.ts:41` |
| Gemini key | route `/gemini` adds `x-goog-api-key`. The CLI gets `GEMINI_API_KEY=<stand-in>` and `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<port>/gemini` | `gemini.ts:313`, `:1127` |
| Gemini login | owner's file copied into the agent's `GEMINI_CLI_HOME/.gemini` (`prepareLogin`) and harvested back after the session. On Linux it is hidden from the shell by the shim's nested bwrap (`hiddenFromShell`) | `gemini.ts:886`, `:1146` |
| opencode keys | every provider gets a proxy route with the key header. The config (`OPENCODE_CONFIG_CONTENT`) has `baseURL = http://127.0.0.1:3128/<route>` and `apiKey = DUMMY_KEY`. No `hiddenFromShell`, `unsetForShell` or `aomOnlyShell` | `opencode.ts:134`, `:173`, `:664` |
| aom-only shell | Gemini (admin policy) and opencode (permission table) limit a shell-less role or a chat through the CLI's own rules on Linux too: neither launch sets `aomOnlyShell`. So macOS parity needs nothing extra | `gemini.ts:236`, `opencode.ts:637` |
| Route bearer | `EgressRoute.bearer` is checked against `x-api-key` or `authorization: Bearer` only, **not** `x-goog-api-key` (which the Gemini SDK and `@ai-sdk/google` send) | `sandbox/egress-proxy.ts:529` |
| Web | `isRuntimeUnsandboxed` flags only `sandbox === 'unsandboxed'`. Nothing hard-codes Gemini or opencode as unsandboxed on macOS (they are simply not registered there). `sandboxAdvice` has no macOS advice | `apps/web/src/lib/sandbox.ts` |
| Owner login folders | not in `HOME_SECRET_ENTRIES` (`devops/home-secrets.ts`) and not hidden by any macOS box | — |

The external fact that decides the login question is that macOS cannot nest Seatbelt profiles. A process with a sandbox
cannot apply another profile, and its children inherit the profile it has (Apple Developer Forums,
<https://developer.apple.com/forums/thread/706390>; Bazel's macOS sandbox notes,
<https://bazel.virtuslab.com/book/5~8~3/>). This is also why GWP-487 refuses the shell shim on macOS.

## 4. Options for hiding the sign-in (requirement 3)

| # | Option | Verdict |
| --- | --- | --- |
| A | **Broker outside the box**: the secret stays in the runner, the proxy route adds it, the CLI holds a per-session stand-in bearer | **Chosen** for the Gemini API key and every opencode key. Already the Linux design; on macOS it only gains the bearer |
| B | Nested Seatbelt for the agent's shell (the macOS counterpart of the shim) | Not possible: `sandbox_apply` is refused in a sandboxed process |
| C | Give the secret to the CLI only, by environment variable or file descriptor, and deny the files | Rejected. Environment variables and descriptors without `CLOEXEC` are inherited by the shell. Gemini reads and **rewrites** its login by path. Any "sanitize env" in the CLI is the CLI's goodwill, not the OS |
| D | Per-process Seatbelt rules (allow the file only for the CLI binary) | Rejected. The CLI is `node`, and the agent can start the same `node` with a script that reads the file. No signing or path filter tells them apart |
| E | Google-login broker: the runner keeps and refreshes the OAuth token and the route adds `Authorization: Bearer` (`EgressRoute.dynamicHeaders` exists). The CLI gets a fake `oauth_creds.json` and a `CODE_ASSIST_ENDPOINT` override | **Not in this card.** Unverified against the real CLI: its start-up token check, the userinfo call to `www.googleapis.com`, whether the endpoint override is honoured in 0.65, and the refresh behaviour. A broken broker would fail late on a Mac. Proposed as a backlog follow-up (§9) |
| F | Refuse Gemini Google login on macOS, run with a key only | **Chosen** for the login. Same rule as Codex's ChatGPT login on macOS (docs/RUNNER.md, "No shell shim") |

## 5. Design

### 5.1 One launcher, opened for whole-CLI runtimes (`box/macos-launch.ts`)

Keep `launchMacScopedBox` and `macScopedProfile`. **No second generator.** Make these changes to `MacScopedLaunch`:

```ts
export interface MacScopedLaunch extends Omit<HarnessLaunch, 'cmd'> {
  hiddenReads: string[];
  home: string;
  cmd: (port: number) => { bin: string; args: string[]; env: Record<string, string> };
  /** GWP-570: a harness runtime (Gemini CLI, opencode) boxes its whole CLI for every role: a write scope is optional. */
  wholeCli?: boolean;
  /** GWP-570: paths no process in the box may read or write (the CLI included), whether they exist or not. */
  masked?: { files?: string[]; dirs?: string[] };
  realpath?: (p: string) => string;
  missing?: () => string | null;
}
```

- `if (!l.sandbox.writeScope && !l.wholeCli) throw ...path-limited sessions only` keeps the existing guard and its test
  for Claude Code and Codex.
- The `missing` refusal text: keep `pathLimitedEditRefusal(missing)` for a scoped session. With `wholeCli` and no scope,
  use `the runner's macOS sandbox (Seatbelt) cannot start here (<missing>)`.
- `hiddenFromShell`, `unsetForShell`, `aomOnlyShell` and `replaceShell` stay refused for everyone. That is still true,
  and Gemini and opencode will not pass them on macOS.
- `masked` is appended to the mount list **after** `harnessMounts(...)` as `{ kind: 'ro-null', dest }` (files) and
  `{ kind: 'tmpfs', dest }` (dirs), each dest through `realOrSelf`. `macScopedProfile` already turns these into
  `(deny file-read* ...)` **after** the re-open of the mounts and `(deny file-write* ...)` at their place in the ordered
  write list. Being longer than their parent `ghome` bind, they come after it and win. Do not add them to
  `resolvedMounts`' `fileDests` (`ro-null` is always a `literal`).

A new exported helper, also in `macos-launch.ts`, gives the shared read-deny list:

```ts
/** Login folders of the runtimes the runner drives: never readable from any macOS box (the runner copies what it needs). */
export const MAC_RUNTIME_LOGIN_ENTRIES: readonly string[] = [
  '.gemini', '.codex', '.config/opencode', '.local/share/opencode', 'Library/Application Support/opencode',
];
export function macHiddenReads(root: string, realHome: string, env: NodeJS.ProcessEnv, extra: string[] = []): string[] {
  const fromEnv = [env.GEMINI_CLI_HOME && join(env.GEMINI_CLI_HOME, '.gemini'), env.CODEX_HOME,
    env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, 'opencode'), env.XDG_DATA_HOME && join(env.XDG_DATA_HOME, 'opencode')];
  return [...new Set([root, ...HOME_SECRETS.map((p) => join(realHome, p)),
    ...MAC_RUNTIME_LOGIN_ENTRIES.map((p) => join(realHome, p)), ...fromEnv.filter(Boolean) as string[], ...extra])];
}
```

**Trap: named login accounts.** Named accounts live in sibling folders `~/.gemini-gw-<key>` and `~/.codex-gw-<key>`
(`adapters/login-accounts.ts`). A `(subpath "~/.gemini")` rule does **not** cover them, and an account the owner adds
during a session would not be in a list made at launch. So `macScopedProfile` gets one optional input,
`hiddenReadPatterns?: string[]`, emitted in the same `(deny file-read* ...)` line as `(regex #"<pattern>")`. Each
pattern is anchored to the regex-escaped real home:
`^<home>/\.(gemini|codex)-gw-[^/]+(/|$)`. This extends the existing generator; it is not a second one. A unit test
checks the escaping (a home with `.`, `+` or a space). The Gemini adapter also passes its registry's account folders
as plain `extra` entries.

Use it in **all four** macOS callers: `codex.ts:1592`, `claude-code.ts:2712` and the two new ones. Codex and Claude Code
only get stricter. Their own private homes are under `root` and re-opened by their mounts, so nothing they use is lost.
Do **not** add these entries to `HOME_SECRET_ENTRIES`. That list also feeds the Linux Claude Code `denyRead` and the
DevOps guard, and Linux behaviour must not change in this card (see the backlog suggestion in §9).

### 5.2 Platform selection (new small module `adapters/harness-box.ts`)

This keeps both adapters identical and avoids an import cycle. `macos-launch.ts` already imports `harness-session.ts`.

```ts
export type HarnessBoxKind = 'bwrap' | 'seatbelt';
export const harnessBoxFor = (platform: NodeJS.Platform): HarnessBoxKind | null =>
  platform === 'linux' ? 'bwrap' : platform === 'darwin' ? 'seatbelt' : null;
/** Can the whole-CLI box start here: bwrap self-test on Linux, the Seatbelt probe on macOS, refused elsewhere. */
export function probeHarnessBox(platform: NodeJS.Platform): { ok: boolean; reason: string } {
  if (platform === 'darwin') {
    const r = probeMacScopedBox(platform);
    return r.ok ? { ok: true, reason: 'runner-managed Seatbelt box (sandbox-exec) with an egress proxy' }
                : { ok: false, reason: `the runner's macOS sandbox (Seatbelt) cannot start here (${r.reason})` };
  }
  return probeHarnessSandbox(platform);  // Linux unchanged; Windows keeps its text
}
```

Update the Windows/other text in `probeHarnessSandbox` so it no longer says "no macOS sandbox". Change only that
sentence. The Linux branch must not change.

### 5.3 Gemini (`adapters/gemini.ts`)

1. `detectGemini`: allow `linux` **and** `darwin`. Windows still returns `undefined`.
2. `sandboxProblem()`: `this.host.sandboxProbe ?? (() => probeHarnessBox(this.platform()))`, with
   `private platform() { return this.host.platform ?? process.platform; }`.
3. **Sign-in on macOS = key only.** Add `private macKeyOnly(): boolean { return this.platform() === 'darwin'; }`:
   - `authSelection`: on macOS skip the login branch. If `cfg.authMode === 'login'`, return
     `{ via: 'none', reason: MAC_GEMINI_LOGIN_REASON }`. If there is no key, return the key-missing reason with the
     macOS sentence. Proposed text:
     `On macOS the Gemini CLI runs only with a Google Gemini key: its Google sign-in cannot be kept from the agent's commands in the macOS sandbox. Add a Google Gemini key under Model providers.`
   - `syncAccounts`, `accountGate`, `capabilities` (`anyLogin`, `accounts`, `usage`): treat macOS as `authMode: 'api_key'`.
     Login accounts are not reported and never gate a shift. Put this in one `effectiveAuthMode()` and replace each
     `this.cfg.authMode` read with it.
   - So `prepareLogin` and `harvestLogin` never run on macOS (`sel.via` is never `login`).
4. `runPrepared`: `const seatbelt = harnessBoxFor(this.platform()) === 'seatbelt'`.
   - `bearer = seatbelt ? \`aom-gemini-box-${randomBytes(24).toString('base64url')}\` : undefined`, the same shape as
     `codex.ts:1515`. Add `...(bearer ? { bearer } : {})` to the `/gemini` route.
   - Build the command with a `cmdFor(port)` closure (as Codex does). `buildGeminiCommand` gets the port, and an optional
     `keyStandIn` that replaces `'aom-key-is-added-by-the-runner'` when given. Linux passes neither, so the argv and env
     are byte-identical.
   - On macOS call `(this.host.macLaunch ?? launchMacScopedBox)({ ...rest, wholeCli: true, hiddenReads, home, masked, cmd })`
     where:
     - `rest` is the launch **without** `hiddenFromShell`, `unsetForShell` and `cmd`;
     - `hiddenReads = macHiddenReads(root, this.realHome(), this.parentEnv(), [this.loginDir(), ...accountFolders])`,
       with `accountFolders = this.host.accounts?.list().map((a) => a.folder) ?? []`. Check that `LoginAccount` has
       `folder`; `loginDir()` already uses `a.folder`;
     - `masked = { files: ['gemini-credentials.json', 'oauth_creds.json', 'google_accounts.json'].map((n) => join(dotGemini(ghome), n)) }`.
       This covers the agent's own (writable) home: a stale login copy from an earlier version cannot be read, and the
       agent cannot plant one.
   - `GEMINI_API_KEY` is then the session bearer, not a secret. It only works on this Mac's loopback port while the
     session runs. `GEMINI_CLI_HOME` and `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` are not secrets. So dropping
     `unsetForShell` on macOS loses nothing: on Linux the shell can use the same route without any bearer.
   - Add `macLaunch?: (l: MacScopedLaunch) => Promise<LaunchedHarness>` to `GeminiHost` as a test hook, as in Codex and
     Claude Code.
   - Log one line when the box starts, e.g. `[gemini] started in the runner's Seatbelt box (sandbox-exec)`, through the
     same logger the adapter uses for warnings. Never log the profile text or env. This gives the "runner log shows
     sandbox-exec" evidence. The process list shows `/usr/bin/sandbox-exec -f .../scoped.sb <gemini>` anyway.
5. `geminiSettings`: on macOS only, add `tools.shell.enableInteractiveShell: false`. Interactive mode uses `node-pty`.
   The profile allows no `/dev/ptmx` or `/dev/ttys*`, and the documented fallback to `child_process` happens only when
   `node-pty` cannot be loaded, not when it fails to open a pty. Pass a `platform` (or `interactiveShell`) input so
   Linux settings stay identical. Check the key name against the 0.65 settings schema.
6. `start` and `harnessWriteScope`: no change. The darwin selector already returns `seatbelt`, and the `writeScope` goes
   into `launch.sandbox` and from there into the mac launcher. DevOps stays refused (`devopsUnboxedProblem`).

### 5.4 opencode (`adapters/opencode.ts`)

1. `detectOpencode`: `linux` or `darwin`.
2. `sandboxProblem()` goes to `probeHarnessBox(platform)`.
3. `opencodeProviderConfig(providers, o?: { port?: number; apiKey?: string })`. The defaults (`BRIDGE_PORT`,
   `DUMMY_KEY`) keep Linux and `listModels` unchanged. `buildOpencodeCommand` already takes `configContent`, so build the
   config inside a `cmdFor(port)` closure on macOS.
4. `runIn` on macOS:
   - one `bearer` per session, put on **every** route (`routes.map((r) => ({ ...r, bearer }))`) and used as `apiKey` for
     every provider in the config. Keyless `openai-compatible` endpoints too: the stand-in only reaches the runner's
     route, which drops it before going upstream (`egress-proxy.ts:539`);
   - `launchMacScopedBox({ ...launch without cmd, wholeCli: true, hiddenReads: macHiddenReads(root, realHome, parentEnv), home, cmd: cmdFor })`;
   - same `macLaunch` host hook and one log line.
5. `startBoxed` (DevOps) and `boxMissing` stay Linux only ("opencode runs only on Linux here"). They are untouched.
   GWP-563 to GWP-566 edit those paths. Keep this card's diff out of them so the merges stay simple.

### 5.5 Egress proxy (`sandbox/egress-proxy.ts`)

In the bearer check, also accept `x-goog-api-key`:

```ts
const given = pick(req.headers['x-api-key']) ?? pick(req.headers['x-goog-api-key']) ??
  (/^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] || undefined);
```

The header is already removed before the request goes upstream (line 539). Routes without a bearer (all of Linux) do
not change.

### 5.6 Web (`apps/web/src/lib/sandbox.ts`)

`isRuntimeUnsandboxed` needs **no** change. The runtimes now report `sandbox: 'enforced'` on macOS, or `unavailable`
with the reason. Add one branch to `sandboxAdvice`:
`if (/sandbox-exec|seatbelt/i.test(r)) return 'On macOS the runner needs /usr/bin/sandbox-exec to sandbox it.';`
Put it before the generic fallback, and add a unit test next to the existing ones. GWP-567 (same group) only reuses
`isRuntimeUnsandboxed`, so there is no conflict.

### 5.7 Docs (`docs/RUNNER.md`)

- "Gemini CLI runtime": macOS support. What the box allows: writes to the workspace (read-only for read roles), the
  agent tmp and `GEMINI_CLI_HOME`. Reads: the whole disk minus the runner data dir, the owner's secret and runtime-login
  folders and the keychains. Network only through the proxy port. Sign-in on macOS: key only, the key stays in the
  runner, a per-session stand-in; the Google login is refused and why.
- "opencode runtime": the same, with "provider keys are added by the proxy; per-session stand-in on macOS".
- "Sandbox parity of the other runtimes": requirements become "Linux/WSL2 (bwrap + socat) or macOS (`sandbox-exec`)".
  Add a macOS line to the table ("shell sees the CLI's login: no on Linux; on macOS no login exists in the box").
- "Path-limited edit on macOS (Seatbelt)": replace "Gemini CLI and opencode have no macOS box ... stay unavailable" with
  the new state. Name `MAC_RUNTIME_LOGIN_ENTRIES` in the Reads bullet.

## 6. Linux: what must not change (requirement 5)

Every change is behind `platform === 'darwin'` or an optional parameter whose default is today's value. Proof: the
existing `gemini-adapter.test.ts`, `opencode-adapter.test.ts`, `path-limited-edit.test.ts`, `macos-scoped-profile.test.ts`
and `egress-proxy` tests stay green **without changing their Linux assertions**. Add one explicit "linux launch
unchanged" assertion per adapter: `launch` (bwrap) is called, `macLaunch` is not, `hiddenFromShell` and `unsetForShell`
are as today, and the settings have no `enableInteractiveShell`.

## 7. Acceptance criteria and where the design covers them

| AC | Covered by | Proof |
| --- | --- | --- |
| Gemini finishes a small card on a real Mac | §5.2, §5.3 (key sign-in) | **Tester, real Mac** (manual step, card not done without it). Needs a Google Gemini key on that Mac |
| opencode finishes a small card on a real Mac | §5.2, §5.4 | **Tester, real Mac** |
| Started under `sandbox-exec` with a runner profile; the log or `ps` shows it | `launchMacScopedBox` → `macBoxCommand` (`/usr/bin/sandbox-exec -f <dir>/scoped.sb`), plus the log line | unit: `macLaunch` hook called and the command's `bin === SANDBOX_EXEC`; Mac: `ps` |
| A shell command cannot read the sign-in; the CLI still authenticates | key never in the box (route plus bearer); owner login folders in `hiddenReads`; agent login copy `masked`; keychain denied; Google login refused | unit: profile text contains `(deny file-read* ...)` for `~/.gemini`, the configured `loginDir`, the account folders, `~/.local/share/opencode`, `~/.config/opencode`, and literal denies for the agent's login copies **after** the re-open of `ghome`; env has no real key; route has the key and the bearer. Mac: `cat`, `cp` and `curl` attempts fail |
| Writes outside workspace, tmp and runtime state refused; path-limited stays limited | same `harnessMounts` plan → `macScopedProfile`; `writeScope` passed through | unit: profile write rules for a developer plan (cwd, tmp, home, ghome writable; nothing else) and for an architect plan (only scope dirs); `probeMacScopedBox`. Mac: `touch` outside fails |
| sandbox-exec missing → clear refusal | `probeHarnessBox` darwin branch → `capabilities.sandbox: 'unavailable'` + reason; `run` throws "sandbox is unavailable: ..." | unit: probe hook `{ok:false}` / `missing` |
| Profile unit tests on Linux CI; existing tests pass | §6 + new tests below | CI |
| docs/RUNNER.md | §5.7 | review |
| Backlog item released with this card | runner/BA, at finalize | — (no second card is created; the two §9 items are new follow-ups, not this item) |

New unit tests (Linux CI):

- `macos-scoped-profile.test.ts`:
  - `wholeCli` without `writeScope` launches; without `wholeCli` it still refuses;
  - `masked` files become `(deny file-read* (literal ...))` and `(deny file-write* (literal ...))`, placed after the
    re-open of their writable parent and after its write allow;
  - `macHiddenReads` contains every `MAC_RUNTIME_LOGIN_ENTRIES` path, the env-based ones and the extras;
  - the `missing` text for `wholeCli`.
- `gemini-adapter.test.ts` (with `host.platform: 'darwin'`, a passing `sandboxProbe` and a capturing `macLaunch`):
  - developer: `wholeCli`, no `writeScope`;
  - architect: `writeScope` present;
  - route has a bearer, and `GEMINI_API_KEY` equals the bearer;
  - `GOOGLE_GEMINI_BASE_URL` uses the given port;
  - `masked` login copies; `hiddenReads` include `loginDir` and the account folders;
  - no `hiddenFromShell` or `unsetForShell`;
  - `enableInteractiveShell: false` only on darwin;
  - login-only workstation: refusal with the macOS text; `capabilities()` gives `auth: 'expired'` and no `accounts`;
  - probe failing: `sandbox: 'unavailable'` with the Seatbelt reason;
  - `detectGemini` on darwin finds the bin and on win32 does not.
- `opencode-adapter.test.ts`: the same matrix (every route has the bearer; `apiKey` in the config is the bearer;
  `baseURL` uses the port; DevOps on darwin is still refused).
- egress proxy test: bearer accepted via `x-goog-api-key`, a wrong one gives 401, the header is not forwarded.
- `apps/web`: the `sandboxAdvice` Seatbelt branch.

Suites the builder leaves for testers: `gemini-real.test.ts` and `opencode-real.test.ts` (opt-in, real binaries) and
everything that needs a Mac.

## 8. Risks and traps

1. **Real Mac only.** Nothing here can run `sandbox-exec` on the Linux DevBox. Things that may need a profile or mount
   tweak during Mac QA:
   - `node` resolved through Homebrew symlinks (`/opt/homebrew/Cellar/...`) must be inside an exec-allowed mount;
     `toolchainReadPaths(process.execPath)` normally covers it, as it does for Claude Code on macOS;
   - opencode's Bun binary lives in the platform package (`opencode-darwin-arm64`); check that `opencodeInstallDirs`
     covers it;
   - libraries that write to `/private/var/folders/...` and ignore `TMPDIR`;
   - the `mach-lookup` allowlist for Bun and Node (DNS through `configd`, TLS through `trustd`: both allowed).
   Fix these only by adding read or exec paths. Never by adding write paths or `(allow default)`.
2. **The bridge port is visible to every local process.** The per-session bearer protects the model routes, as for
   Codex and Claude Code. The CONNECT side of the proxy (allowed hosts only) is reachable by other local users, as it is
   today for macOS path-limited boxes. That risk is accepted and unchanged.
3. **Gemini CLI and the keychain.** `GEMINI_FORCE_FILE_STORAGE=true` stays. `SecurityServer` is not in `MACH_ALLOW` and
   the keychains are denied, so any keytar probe fails closed. If the CLI aborts on that in key mode, the Mac tester
   will see it at once. The fix is a CLI setting, not a looser profile.
4. **`google_accounts.json` masked.** If 0.65 crashes on `EPERM` reading it in key mode (unlikely, the read is guarded),
   drop it from `masked`: it holds an email address, not a credential.
5. **Merge order.**
   - GWP-568 (same group) reports proven write-limit enforcement per runtime. After this card the darwin answer for
     Gemini and opencode is `seatbelt` through the same `pathLimitedEnforcement`, so GWP-568's per-runtime report must
     use that and not assume "no macOS box". There is no hard dependency: the group's builder takes 568 first, then 570.
   - GWP-563 to GWP-566 touch opencode's DevOps paths. Keep this diff in `runIn`, `opencodeProviderConfig`,
     `detectOpencode` and `sandboxProblem`.
6. **Codex and Claude Code tightening** (`macHiddenReads`) changes their macOS profiles. The existing
   `claude-scoped-box.test.ts` and `macos-scoped-profile.test.ts` assertions on `hiddenReads` may need the new entries
   added, which only adds denies. State this in the handoff.

## 9. Follow-ups (backlog suggestions, not this card)

- **Gemini Google sign-in on macOS through a runner token broker** (option E): the runner keeps and refreshes the OAuth
  token, a `cloudcode-pa` route adds it with `dynamicHeaders`, and the CLI gets a stand-in. Needs a check with the real
  CLI first (endpoint override, start-up token and userinfo calls).
- **Runtime login folders in `HOME_SECRET_ENTRIES` on Linux.** The Claude Code sandbox's `denyRead` on Linux does not
  list `~/.gemini`, `~/.codex` or the opencode folders either, so a Claude Code agent on a workstation where the owner
  signed in to Gemini or Codex may read those logins. This is outside this card: it changes Linux behaviour.

## 10. Recommendation

Build §5 as one card in the `macos-seatbelt` group (after GWP-568). Gemini runs on macOS with a key only, opencode with
its provider keys, both through the existing `launchMacScopedBox` / `macScopedProfile` with `wholeCli`, a per-session
route bearer, the shared `macHiddenReads` list and masks for the agent's login copies. The Google login stays refused on
macOS with a clear message. The card is done only after the real-Mac tester step (§7).
