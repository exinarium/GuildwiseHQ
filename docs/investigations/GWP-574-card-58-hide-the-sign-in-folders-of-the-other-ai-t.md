# GWP-574: Hide the sign-in folders of the other AI tools from agents

Design report. Package: `apps/runner` only. Covers backlog items 2c521a0d and 143d12c4. Both are released with this card; no second card.

## Question

On Linux, a Claude Code agent's shell can read the owner's sign-in folders for Gemini CLI, Codex and opencode. On macOS, GWP-570 closes this only partly. The card asks for three things:

1. One list of home secrets (`HOME_SECRET_ENTRIES`) holding the AI-tool sign-in folders, including folders moved by environment variables.
2. Every consumer of that list enforces it: the Linux Claude sandbox, the runs sandbox, the DevOps guard and the macOS profiles.
3. Each tool can still sign in for its own sessions.

## Source note

The first version of this design was written from the organisation copy of the runner (release 1.10.0), before GWP-570 landed. **Revision 1 (after GWP-570):** every consumer and every assumption below has been checked against `development` at `be82eba00` (GWP-570 is commit `6b3a51c2f`). Current locations:

| Site | File and line on `development` |
|---|---|
| `HOME_SECRET_ENTRIES` | `devops/home-secrets.ts:5` |
| `HOME_SECRETS = HOME_SECRET_ENTRIES` | `adapters/claude-policy.ts:252` |
| `sandboxBlock` `denyRead` | `claude-policy.ts:549` |
| `commonDenies` `Read()` rules | `claude-policy.ts:765` |
| scan settings `denyRead` | `claude-policy.ts:900` |
| toolchain filter | `claude-policy.ts:1626` |
| runs sandbox `maskedPaths` / `bwrapSetup` | `runs/sandbox.ts:103`, `:169` |
| `forbiddenReadPath` | `read-repos.ts:28` |
| `alwaysPathRefusal` (also used by `box/folder-check.ts`, the never-list of the local ceiling) | `devops/guard.ts:1080` |
| `SECRET_HOME_DIRS` / `secretDirs` | `devops/guard.ts:2392`, `:2421` |
| `MAC_RUNTIME_LOGIN_ENTRIES`, `macHiddenReads`, `macHiddenReadPatterns` (new in GWP-570) | `box/macos-launch.ts:149`, `:158`, `:184` |
| `macDevopsProfile` (hard-coded `~/.claude` deny) | `box/macos-profile.ts:73`, deny at `:93` |
| `macScopedProfile` (hard-coded `~/.claude` deny in `hidden`) | `box/macos-profile.ts:174` |

## Findings

### F1. Many consumers read the list, and none of them can expand a glob

Each consumer joins the entries with the home folder, as `join(home, entry)`:

| Consumer | What it does with the entries |
|---|---|
| `adapters/claude-policy.ts` `sandboxBlock` | Adds them to `denyRead`. This is the Linux and macOS Claude Code shell sandbox (srt/bwrap on Linux, Seatbelt on macOS). |
| `claude-policy.ts` `commonDenies` | Adds `Read(<p>)` and `Read(<p>/**)` permission rules. |
| `claude-policy.ts` scan settings | Adds them to `denyRead`. |
| `claude-policy.ts` toolchain filter | Never offers a toolchain folder that contains a secret. |
| `runs/sandbox.ts` `maskedPaths` and `bwrapSetup` | Puts tmpfs or `/dev/null` over the secrets in the runs sandbox and in the resolver check. |
| `read-repos.ts` `forbiddenReadPath` | Never opens a reference folder that is, contains or sits inside a secret. |
| `devops/guard.ts` `alwaysPathRefusal` | "Always allow" never adds a secret folder; `box/folder-check.ts` uses it for the never-list. |
| `box/macos-launch.ts` `macHiddenReads` (GWP-570) | Builds the `hiddenReads` of every macOS scoped box (Claude path-limited, Codex path-limited, Gemini, opencode). |

A glob entry such as `.codex-gw-*` becomes the literal path `/home/u/.codex-gw-*`. That path does not exist, so `existingReal` drops it, bwrap masks nothing, and `inside()` never matches. **Adding globs to the list alone closes nothing.** All consumers must go through one resolver.

### F2. The guard keeps a second list, and GWP-570 added a third

`secretDirs` and `secretPath` in guard.ts use `SECRET_HOME_DIRS`, a hard-coded list. Only `alwaysPathRefusal` reads `HOME_SECRET_ENTRIES`. The two lists differ:

- Only the guard has `.config/helm`, `.config/doctl`, `.config/rclone`, `.terraform.d`, `.vault-token`, `.gem/credentials`, `.config/git/credentials`, `.pgpass` and `.my.cnf`.
- Only `HOME_SECRET_ENTRIES` has the browser profiles.
- Neither has Gemini, Codex or opencode.

GWP-570 added `MAC_RUNTIME_LOGIN_ENTRIES` in `box/macos-launch.ts`: `.gemini`, `.codex`, `.config/opencode`, `.local/share/opencode`, `Library/Application Support/opencode`. It is read on macOS only, by `macHiddenReads`.

### F3. Moved folders

- `codexMainFolder` uses `loginDir`, else `$CODEX_HOME`, else `~/.codex`.
- The Gemini main folder uses `loginDir`, else `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. **`GEMINI_CLI_HOME` is the root of the user folder, not the login folder.** Hiding the folder the variable names would hide the whole home when `GEMINI_CLI_HOME=$HOME`. The secret is `<GEMINI_CLI_HOME>/.gemini`. (GWP-570's `macHiddenReads` already gets this right.)
- opencode follows XDG: `<XDG_CONFIG_HOME>/opencode` and `<XDG_DATA_HOME>/opencode`. On macOS it may also use `~/Library/Application Support/opencode` (GWP-570 lists it).
- Claude: `mcp/plugins.ts` already honours the runner's `CLAUDE_CONFIG_DIR`. That is the "custom Claude sign-in folder".
- Owner-chosen account folders come from config:
  - Claude: `claude.accounts[].configDir`, default `~/.claude-gw-<key>`.
  - Codex and Gemini: `loginDir` and `accounts[].loginDir`, defaults `~/.codex-gw-<key>` and `~/.gemini-gw-<key>`, through `LoginAccountRegistry.list()`.
- Today only the Claude account folders are denied on Linux, as `ctx.accountDirs` in claude-code.ts. Codex and Gemini account folders are not denied anywhere on Linux. On macOS, GWP-570's Gemini caller passes its `loginDir` and account folders to `macHiddenReads`; the Codex and Claude callers pass none.

### F4. Each tool already signs in from a runner-made copy inside the agent's own folder

- **Claude:** `credentialPaths` copies the account's `.credentials.json` into `agents/<id>/claude[-acct-<key>]`. The session never reads `~/.claude` or `~/.claude-gw-<key>`.
- **Codex:** `codexHomeOf` gives `agents/<id>/codex[-acct-<key>]`, and `auth.json` is copied in and harvested back by the runner.
- **Gemini:** `prepareLogin` and `harvestLogin` copy into `agents/<id>/gemini/.gemini` (`writable: [ghome]`). On Linux the shell is masked by `hiddenFromShell`. On macOS (GWP-570) Gemini runs on a Google key only (`MAC_GEMINI_LOGIN_REASON`); the CLI holds a per-session route bearer, and the login copies in `ghome/.gemini` are masked outright (`masked.files`).
- **opencode:** the session uses its own `ohome` (`XDG_CONFIG_HOME` and `XDG_DATA_HOME` under it). Provider keys reach the CLI through the proxy; on macOS through a per-session bearer (GWP-570).

**Result:** denying every owner sign-in folder, including the one for the session's own tool and account, does not break sign-in. The "own folder" that must stay open is always inside `<runnerRoot>/agents/<id>/`. None of the new entries can match there, except through a pathological moved path (see R2).

### F5. How each sandbox is built

- **Codex shell on Linux:** a deny-by-default profile (`codexFilesystem`) that opens only the listed paths.
- **Gemini and opencode on Linux:** a bwrap allow-list (`harnessMounts`) with no home mounted. GWP-570 did not change this path (`launchInHarnessSandbox` is still used on Linux).

None of these sees `~/.gemini` and the other folders unless a read path happens to contain one, for example a toolchain under `~/.local/share` or a reference folder. The real Linux gap is the Claude Code shell (deny-list over the real home), the runs sandbox (`--ro-bind / /` minus masks) and the DevOps guard.

### F6. The macOS DevOps profile

`macDevopsProfile` still hard-codes `(deny file-read* ~/.claude ~/.claude.json ~/Library/Keychains)` and does not use `macHiddenReads`. In Seatbelt the last matching rule wins. A generic deny placed after the outer box's `~/.ssh` and `~/.gitconfig` allow would break git over ssh in the outer box. The deny set for that profile must leave out what the level explicitly reads.

### F7. The admin script

`admin/guildwise-admin.cjs` `isSecretPath` is about the runner's own data folder (`secrets/`, `config.json`). It has no home list, so no change is needed there.

### F8. What GWP-570's macOS helpers do and do not do (revision 1)

`box/macos-launch.ts`:

- `macHiddenReads(root, realHome, env, extra)` returns **paths**, not profile text: `root`, `HOME_SECRET_ENTRIES` and `MAC_RUNTIME_LOGIN_ENTRIES` joined with the home, the four env-moved folders, and `extra`. `launchMacScopedBox` realpaths each (`realOrSelf`) and hands them to `macScopedProfile` as `hiddenReads`.
- `macHiddenReadPatterns(realHome)` returns one SBPL regex, `^<home>/\.(gemini|codex)-gw-[^/]+(/|$)`. It is called **inside** `launchMacScopedBox`, not by the adapters, and it has **no `.claude-gw-` alternative**.
- Callers: `claude-code.ts:2763` and `codex.ts:1834` pass `process.env` and no `extra`; `gemini.ts:1427` passes `parentEnv()` and its `loginDir` plus account folders; `opencode.ts:842` passes `parentEnv()` and no `extra`.
- The env values are used raw: no `~` expansion, no resolution of a relative value, no "too broad" check (`CODEX_HOME=$HOME` would hide the whole home in the box, which happens to be safe there but is inconsistent with R2).
- `macDevopsProfile` (`launchMacBox`, used by the boxed DevOps / CEO session in `claude-code.ts:2427` and `:3211`) does not use either helper.

## Options compared

| | A: globs in the list, each consumer expands | **B: one resolver in home-secrets.ts (chosen)** | C: a second list for AI tools |
|---|---|---|---|
| One source of truth | Yes, but 8 copies of the expansion logic | Yes | No (forbidden by the constraints) |
| Glob handling | Every site writes its own | Once: `readdir(home)` plus a regex | n/a |
| Moved env paths | Each site reads env (and the guard would read the agent's env) | Captured once from the runner's env and passed down | n/a |
| Risk of drift | High | Low | High |

## Recommendation and design

### 1. `devops/home-secrets.ts`: the list and the resolver

- **Merge the guard's extra entries** into `HOME_SECRET_ENTRIES`: `.config/helm`, `.config/doctl`, `.config/rclone`, `.terraform.d`, `.vault-token`, `.gem/credentials`, `.config/git/credentials`, `.pgpass`, `.my.cnf`.
- **Fold GWP-570's `MAC_RUNTIME_LOGIN_ENTRIES`** (box/macos-launch.ts) into `HOME_SECRET_ENTRIES` and delete the constant. That brings `.gemini`, `.codex`, `.config/opencode`, `.local/share/opencode` and `Library/Application Support/opencode`.
- **Add the remaining AI-tool entries:** `.gemini-gw-*`, `.codex-gw-*`, `.claude-gw-*`. `.claude-gw-*` is added for both platforms. It catches account folders the registry no longer lists, and it is harmless on Linux.
- **Globs are limited to a `*` in the last segment** (`.x-gw-*`). A unit test enforces that.

Sketch of the new code:

```ts
export const HOME_SECRET_ENTRIES: readonly string[] = [ /* existing + guard extras + AI-tool entries above */ ];

/** Variables of the RUNNER's own environment that move a sign-in folder. Never read from an agent's env. */
export interface SignInEnv {
  CODEX_HOME?: string; GEMINI_CLI_HOME?: string; XDG_CONFIG_HOME?: string; XDG_DATA_HOME?: string; CLAUDE_CONFIG_DIR?: string;
  /** cwd of the runner when captured: base for a relative value. */
  cwd: string;
}
export function captureSignInEnv(env = process.env, cwd = process.cwd()): SignInEnv;

/** Absolute folders the variables point at: CODEX_HOME, GEMINI_CLI_HOME/.gemini, XDG_CONFIG_HOME/opencode,
 *  XDG_DATA_HOME/opencode, CLAUDE_CONFIG_DIR. `~` expands to home, a relative value resolves against env.cwd.
 *  A value that resolves to `/`, the home folder or a parent of it adds only the known login files
 *  (CODEX_HOME: auth.json; CLAUDE_CONFIG_DIR: .credentials.json, .claude.json), never the folder itself. */
export function movedSignInDirs(home: string, env: SignInEnv): string[];

/** Every concrete secret path: fixed entries, glob entries expanded by listing their parent, moved folders, and `extra`
 *  (owner-chosen account folders from config). For each path that exists, its realpath is added as well, so a symlinked
 *  ~/.codex is hidden at both names. De-duplicated. */
export function homeSecretPaths(home: string, o?: { env?: SignInEnv; extra?: readonly string[] }): string[];

/** The glob entries as anchored patterns: for the guard, for Claude permission rules (`Read(//home/u/.codex-gw-*/**)`)
 *  and for Seatbelt `(regex ...)`. */
export function homeSecretGlobs(home: string): Array<{ parent: string; regex: RegExp; rule: string; sbpl: string }>;

/** Is `p` (absolute) a secret path or inside one? Covers the fixed, glob, moved and extra entries. */
export function isHomeSecretPath(p: string, home: string, o?: { env?: SignInEnv; extra?: readonly string[] }): boolean;
```

**The resolver has no side effects except reading the file system.** Every `HOME_SECRETS.map((p) => join(home, p))` site in F1 becomes `homeSecretPaths(home, {env, extra})`. Every `inside()` test against secrets becomes `isHomeSecretPath`. `claude-policy.ts` keeps `HOME_SECRETS = HOME_SECRET_ENTRIES` for the static rules.

**Where the env comes from.** The runner captures `SignInEnv` once, from the same environment the adapters use for `codexMainFolder` (`parentEnv()` / `process.env` of the runner). It is held on the runner's paths or context. **No sandboxed process (an agent, or the guard hook running inside a session) ever reads env for this.** The four macOS callers of `macHiddenReads` stop passing `process.env` / `parentEnv()` raw and pass the captured `SignInEnv` instead (section 6).

**Owner-chosen folders.** Add `signInDirs(...)` as a small function next to the registries (for example `adapters/sign-in-folders.ts`). It returns:

- the Claude registry's `configDir`s (today's `accountDirs`);
- `codexMainFolder(cfg.codex, ...)` and the Codex `LoginAccountRegistry.list()` folders;
- the Gemini main `.gemini` folder and the Gemini account folders.

All of these are absolute and resolved. They are passed as `extra`. `ClaudePolicyContext.accountDirs` is widened to these sign-in folders, or a new `signInDirs` field sits beside it.

### 2. `devops/guard.ts`

- **Delete `SECRET_HOME_DIRS`.** `secretDirs(cfg)` becomes `homeSecretPaths(cfg.home, { extra: cfg.signInDirs })`, plus `cfg.secretRoots` and the system paths.
- **Add a `signInDirs?: string[]` field to `GuardConfig`.** `guardConfigFor` in claude-code.ts fills it with `movedSignInDirs(...)` and `signInDirs(...)`, so the guard file carries them. **The guard must not read `process.env`:** the hook runs with the session's environment.
- **In `secretPath`,** after the existing loop, also return `p` when:
  - `isHomeSecretPath(p, cfg.home, { extra: cfg.signInDirs })` is true (this covers a `.codex-gw-new` folder made after the guard file was written); or
  - `realpathSync(p)` exists and is a secret (this covers a symlink into a secret folder).
- **`alwaysPathRefusal`** switches to `isHomeSecretPath` too, so `box/folder-check.ts` (the never-list) follows without its own change.
- **The recursive case is unchanged.** A glob's parent is the home folder, and a recursive search of the home folder is already refused.
- **The scanners** (`scanSegment`, `scanFind`, `scanGit`, `scanDocker`, `scanAom`) need no change: they call `secretPath`.

### 3. Linux Claude Code sandbox (`claude-policy.ts`, `claude-session-settings.ts`, `claude-code.ts`)

- `sandboxBlock` `denyRead`, the scan settings `denyRead` and the toolchain filter call `homeSecretPaths(realHome, { env, extra: signInDirs })`.
- `commonDenies` keeps the concrete `Read()` rules and adds one `Read(<home>/.x-gw-*)` / `Read(<home>/.x-gw-*/**)` pair per glob, from `homeSecretGlobs`.
- `buildDevopsSettings` `claudeLogin`: replace the hard-coded `['.claude', '.claude.json']` with the AI sign-in subset. To get that subset, tag entries in home-secrets.ts (`HOME_SECRET_KINDS`: `credential | ai-sign-in | browser`) or export `AI_SIGN_IN_ENTRIES` as a slice of the list. **Do not add `.ssh` there:** DevOps git push uses it (owner decision).
- **Filter the deny list for the session's own folders.** Drop any entry that is, or contains, the session's own `agentDir` / `configDir` / `home`, and log a warning. This is the explicit own-folder guarantee for a pathological moved path.

### 4. Runs sandbox (`runs/sandbox.ts`)

`maskedPaths` and the `otherMasked` list in `bwrapSetup` use `homeSecretPaths(spec.realHome, { env: spec.signInEnv, extra: spec.signInDirs })`.

- Add `signInEnv` and `signInDirs` to `SandboxSpec`. `runs/manager.ts` passes them.
- `existingReal` skips symlinks. That is safe now, because `homeSecretPaths` adds the target as its own entry. Previously the target was never listed.

### 5. Allow-list boxes (Codex own sandbox, harness bwrap for Gemini, opencode and DevOps)

Defence in depth, so a read root can never re-open a secret:

- **`harnessMounts`:** add a `secretPaths?: string[]` input. After the binds, for every secret path that sits strictly inside a bound folder and not inside the session's own writable folders (home, ghome/ohome, scratch, tmp), push a `tmpfs` (folder) or `ro-null` (file) mask.
- **`codexFilesystem`:** for every secret path inside a read or write root, call `set(p, 'deny')`. Deny already outranks read and write there.
- **Adapters** (`gemini.ts` `launchSpec`, `opencode.ts`, codex harness mode, the DevOps box launch) pass `homeSecretPaths(...)`.
- `harnessMounts` is also the mount plan of the macOS scoped box (`launchMacScopedBox` builds its profile from it), so the masks apply there as well.

### 6. macOS (`box/macos-launch.ts`, `box/macos-profile.ts` and the Claude policy) — revised after GWP-570

GWP-570 landed `macHiddenReads` and `macHiddenReadPatterns` in **`box/macos-launch.ts`** (not in macos-profile.ts), as path and regex producers that `launchMacScopedBox` feeds to `macScopedProfile` (F8). Build on them; do not add a parallel helper.

- **`macHiddenReads(root, realHome, signIn, extra)`:** keep the name and the four callers; change the body to `[root, ...homeSecretPaths(realHome, { env: signIn, extra })]`. The env parameter becomes the captured `SignInEnv`, not `NodeJS.ProcessEnv`. `MAC_RUNTIME_LOGIN_ENTRIES` is deleted (folded into the list, section 1). The raw env handling in the body goes away (the resolver does `~`, relative and too-broad values).
- **`macHiddenReadPatterns(realHome)`:** build it from `homeSecretGlobs(realHome)` (an `sbpl` string per glob), so it covers `.claude-gw-*` as well as `.gemini-gw-*` and `.codex-gw-*`. It stays called inside `launchMacScopedBox`.
- **Pass the account folders from every caller** (`extra` = `signInDirs(...)`): today only `gemini.ts` passes its `loginDir` and accounts. `claude-code.ts:2763` must pass the Claude account `configDir`s, `CLAUDE_CONFIG_DIR` (through the env) and the Codex/Gemini folders; `codex.ts:1834` and `opencode.ts:842` the same set. Every tool's box hides every tool's and every account's folders.
- **`macScopedProfile`:** the hard-coded `~/.claude` / `~/.claude.json` items in `hidden` stay (they are also in the list; harmless duplicate) or are dropped in favour of `hiddenReads`; `~/Library/Keychains` stays.
- **Place the deny before the session's own allows,** and make sure no allow re-opens a hidden path. In Seatbelt the last match wins. The session's own folders sit under `<runnerRoot>/agents/<id>` and do not overlap with the denies. Note `root` (the runner data dir) is itself in `hiddenReads` and re-opened by the mounts; keep that behaviour and test that a mount under `agents/<id>` still reads while `~/.codex-gw-a` does not.
- **`macDevopsProfile`:** replace the hard-coded `~/.claude` deny line with a deny built from `macHiddenReads(...)` (minus `root`, which this profile never allows) plus `macHiddenReadPatterns(...)`, **minus the entries the level reads on purpose** (`.ssh`, `.gitconfig` for the outer box). Keep `~/Library/Keychains`. Pass the hidden list through `MacProfileInput` (new field) from `launchMacBox`'s callers in claude-code.ts (`:2427`, `:3211`).
- **Gemini on macOS needs no own-folder exception:** it runs on a key only, and its login copies are masked (`masked.files`, GWP-570). opencode holds only a route bearer. Codex and Claude read their copies under `agents/<id>`.
- **Claude Code on macOS (srt Seatbelt)** gets the same `denyRead` as Linux (section 3). Nothing extra is needed.

### 7. Docs

In `docs/RUNNER.md`, update the account, sandbox and DevOps guard sections: which folders are hidden, the moved-variable rule, and that each tool signs in from its runner-made copy.

## Data flow

```
runner start ──captureSignInEnv(process.env)──► SignInEnv ┐
config + registries ──signInDirs()──────────────► extra   ┤
                                                         ▼
                      home-secrets.ts: homeSecretPaths / homeSecretGlobs / isHomeSecretPath
   ┌──────────────┬───────────────┬────────────┬──────────────┬─────────────┬───────────────────────────┐
 claude-policy  runs/sandbox   guard (via      harness box    codex profile  macos-launch.ts
 denyRead+rules  masks         guard file)     masks          deny entries   macHiddenReads / Patterns
                                                                             → macScopedProfile, macDevopsProfile
```

## Risks and traps

- **R1. New account folders.** A Gemini, Codex or Claude account folder created while a session runs is not in that session's Linux `denyRead`, because bwrap cannot mask a path that did not exist at start. What still covers it:
  - the Claude `Read()` glob rules and the guard's glob match;
  - on macOS, the regex.

  Residual risk: a raw shell read of a brand-new folder in a running Claude session on Linux. Document it.
- **R2. A moved path that is too broad,** for example `CODEX_HOME=$HOME`, `GEMINI_CLI_HOME=/` or `CLAUDE_CONFIG_DIR` set to a parent of the runner root. The resolver adds only the login files then. The own-folder filter (section 3) keeps an agent's own folders open. Unit test both. (GWP-570's `macHiddenReads` has no such check today; section 6 routes it through the resolver.)
- **R3. Relative or symlinked variables.** Relative values resolve against the runner's cwd at capture. The realpath of every existing entry is added too. The agent's env is never read: the guard gets the paths through the guard file, and the policy through the runner context.
- **R4. Merging the guard extras widens the Claude and runs-sandbox deny list** (`.pgpass`, `.my.cnf`, `.config/rclone` and so on). This is intended: one list, stricter. A project service that needs `~/.my.cnf` inside the runs sandbox would lose it. Call it out in the docs.
- **R5. Seatbelt order** (F6). Test that the outer DevOps profile still allows `~/.ssh`.
- **R6. Nested bwrap.** The real-sandbox tests cannot run inside a builder's sandbox (ledger e43e525c, f6d18744). The builder writes them so they skip without `bwrap`. The tester or owner runs them on the devbox.
- **R7. `GEMINI_CLI_HOME` semantics** (F3). Hide `<GEMINI_CLI_HOME>/.gemini`, never the root.
- **R8. Existing GWP-570 tests** (`macos-whole-cli.test.ts`, `gemini-adapter.test.ts`, `opencode-adapter.test.ts`, the macOS profile tests) assert the current `macHiddenReads` signature and regex. Update them to the new signature; keep every assertion about what is hidden.

## How each acceptance criterion maps to the design

| AC | Design | Test |
|---|---|---|
| 1. The list holds every folder, including the moved ones | Section 1 (entries + `movedSignInDirs`) | Unit, `home-secrets.test.ts` (new): fixed entries, glob expansion with `.gemini-gw-a` / `.codex-gw-b` in a temp home, each variable set and unset, `~` and relative values, symlink realpath added, too-broad values give file-only entries, a glob outside the last segment is rejected; `MAC_RUNTIME_LOGIN_ENTRIES` no longer exists |
| 2. The real bwrap sandbox denies reads of these folders | Sections 3 and 4 | Extend `claude-sandbox-real.test.ts` and `aom-sandbox-real.test.ts`. Use a temp `realHome` with fake `.gemini`, `.gemini-gw-a`, `.codex`, `.codex-gw-a`, `.config/opencode`, `.local/share/opencode` and `.claude-gw-a`, plus custom `CODEX_HOME`, `GEMINI_CLI_HOME/.gemini` and `XDG_*` folders, each holding a marker. `cat` and `ls` of each must fail and the marker must not appear. **Distinguishing a denial from a missing file:** a masked folder lists empty (tmpfs) and a masked file reads empty or EACCES. Assert the path exists outside the sandbox and the marker is absent inside. Skip without `bwrap` |
| 3. The DevOps guard refuses commands that read these folders | Section 2 | `devops-guard*.test.ts` table: `cat`, `ls`, `find`, `tar czf`, `cp -r`, `git -C`, `docker run -v <p>:/x`, for each kind (default, `-gw-` glob, a folder made after config, moved by the variable through `signInDirs`, symlink into one). Also: an unrelated `~/projects/x` is still allowed, and the guard ignores `process.env.CODEX_HOME` |
| 4. Each tool still starts signed in | F4 + own-folder filter | Real bwrap: for each runtime's launch spec (Claude srt settings, Codex profile, Gemini and opencode `harnessBwrapArgs`), run a stub in place of the CLI. The stub reads its own copied login (fake `.credentials.json`, `auth.json`, `oauth_creds.json`, opencode `auth.json`) from the agent folder, which must work, and tries the others, which must fail. Unit: the existing adapter tests (`codex-adapter`, `gemini-adapter`, `opencode-adapter`, `claude-accounts`, `macos-whole-cli`) stay green. **Real CLI start with a real login:** the tester runs it on the devbox (no tool CLIs or logins in the builder's sandbox) |
| 5. No session reads another tool's or another account's folder | Sections 1, 3, 5, 6 | Same stub test, crossed per tool and with two `-gw-` accounts. Unit: `codexFilesystem` and `harnessMounts` mask a secret path inside a read root. Unit: each of the four macOS callers passes the full `signInDirs` set (the Codex and Claude callers pass none today) |
| 6. The macOS profile text | Section 6 | `macos-scoped-profile.test.ts` / `macos-profile.test.ts` / `macos-whole-cli.test.ts`. The scoped profile contains deny lines for `~/.claude-gw-<key>` (subpath and regex), a custom `claude.accounts[].configDir`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` / `codex.loginDir`, and every folder from AC2. The agent's own configDir (a mount under `agents/<id>`) is still allowed. `macDevopsProfile` text denies the same set; the outer level still allows `~/.ssh` and `~/.gitconfig` |
| 7. Typecheck and the unit suite pass | Regression | `pnpm --filter @aom/runner typecheck` and unit tests. The existing `read-repos`, `runs-sandbox`, `alwaysPathRefusal`, `folder-check`, toolchain filter and GWP-570 macOS tests are updated to the resolver |
| 8. The backlog items | n/a | The handoff names 2c521a0d and 143d12c4 |

## Assumptions about GWP-570, checked after it landed (revision 1)

1. **`macHiddenReads` in `box/macos-profile.ts`, used by the four macOS callers, with a regex for `~/.gemini-gw-*` and `~/.codex-gw-*`.** **Partly wrong.** It is in `box/macos-launch.ts`, returns paths (the profile text is built by `macScopedProfile`), and the regex is a separate `macHiddenReadPatterns` called inside `launchMacScopedBox`, without `.claude-gw-`. The four callers use it; `macDevopsProfile` does not. Only the Gemini caller passes account folders; env values are used raw. Section 6 and F8 are revised accordingly.
2. **The macOS AI-tool folders are in `HOME_SECRET_ENTRIES` or a separate constant that can be folded in.** Holds: `MAC_RUNTIME_LOGIN_ENTRIES` in `box/macos-launch.ts`. Fold it in and delete it (section 1); note it also carries `Library/Application Support/opencode`.
3. **GWP-570 leaves Linux box construction unchanged.** Holds: Gemini and opencode still use `launchInHarnessSandbox` on Linux; only the probe message in `harness-session.ts` changed.
4. **Gemini and opencode logins stay out of the macOS box.** Holds: Gemini runs on a key only on macOS (`MAC_GEMINI_LOGIN_REASON`), the login copies are masked (`masked.files`), and both CLIs hold only a per-session route bearer. No own-folder exception is needed in the Mac profile.

## Out of scope / follow-ups

- Hiding a Linux account folder created after a running Claude session started (R1) would need a session restart or an inotify-driven policy. Not proposed.
- `admin/guildwise-admin.cjs` needs no change (F7).
