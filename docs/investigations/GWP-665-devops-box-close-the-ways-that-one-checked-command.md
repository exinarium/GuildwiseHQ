# GWP-665: DevOps box: close the ways that one checked command can influence the next one in the same turn

Design for a security bug in `apps/runner` (bug, security, high). It is the follow-up of GWP-654 (section 6 of its report, "Residuals inside one turn"). GWP-654 closes the **next turn** (it resets the config dir at every start and adds read-only runner layers). This card closes the **same turn**. In the same turn, command 1 passes the guard and writes a file. Command 2, or the harness itself, then reads that file and runs code that the guard never checked.

Base: `development` at `c9943df30` (GWP-654 landed). The design was first written before GWP-654 merged; section 8 records the review of its assumptions against the landed code. **Revision 1 (assumption 3):** Gemini CLI 0.65 ignores the runner's system settings file, so the computer's settings are merged into the runner's **user** settings file, which becomes a read-only overlay (sections 2.6, 5.5, 5.8, tests 6 and 15).

## 1. The question

1. Which files in the box config dir (`configDir`) and box HOME does a harness CLI, or a tool that a later command runs, read again **during** a turn in a way that runs code? Which of them can a checked command write?
2. How do we make each one read-only for the commands, or keep it out of their reach, on Linux (bubblewrap) and macOS (Seatbelt)?
3. The guard's own `node … devops-guard` start: which environment variables can make it load code?
4. Gemini: how do we merge the computer's system settings under the runner's pins?
5. Codex: how do we keep what resume needs, and nothing that runs code?

Threat model: this applies to **guarded** boxes (the outer box and the scan, on every runtime). Every command there is judged by the guard: the PreToolUse hook on Claude Code, the guard shell on the others. The inner box has no guard. There, a command that could plant a file could just as well run the payload directly, so planting gains nothing. The pins below are still applied at every level: they cost nothing and give the same behaviour everywhere.

## 2. Findings

### 2.1 How the box is mounted today

- `boxSandbox` (`box/launch.ts`) binds `configDir` **writable** (`writable: [i.configDir, …]`). HOME is `configDir/home`. The plumbing folders beside it (`${configDir}.guard`, `.launch`, and `.ro` from GWP-654) are read-only.
- `harnessMounts` (`sandbox/harness-sandbox.ts`) sorts mounts parents-first (`harnessBwrapArgs`). A `ro-bind` of a path inside `configDir` therefore lands **over** the writable bind. A file or folder that is ro-bound cannot be written, replaced, renamed or removed (EROFS or EBUSY), not even by the harness itself. GWP-654 adds `maskDirs` (a tmpfs) in the same place. A tmpfs is writable, so it is not enough for the in-turn case.
- Claude Code and the commands it starts share **one** mount namespace. The box runs `--disable-userns` with no capabilities, so a command cannot be put in a narrower nested box. The only way to keep a file out of a command's reach is to make it read-only for everyone in the box, Claude Code included. A file Claude Code must write itself cannot also be protected that way.
- macOS (`box/macos-profile.ts`, `macDevopsProfile`): Seatbelt applies the last matching rule, and `(deny file-write* …)` after the `(allow file-write* (subpath configDir))` rule **is enforced**. The profile already does this for `~/Library/LaunchAgents` and the release-prep git pointers. macOS can therefore make the same paths read-only. The difference: it matches by path, not by inode. A path-based deny still holds when a command renames the parent and creates a new one, because the new path matches the rule again.

### 2.2 Claude Code: files in configDir that are read again during a turn

`CLAUDE_CONFIG_DIR = configDir`, `HOME = configDir/home` (for the outer box the builder confirms HOME with `echo "$HOME"` in the real test; the env pins below work whatever HOME is). Settings sources are `--setting-sources user` plus the launch file `--settings ${configDir}.launch/…` (read-only). MCP is `--mcp-config configDir/mcp.json --strict-mcp-config`. The guard is a PreToolUse hook on every Bash call.

| Entry | Read again during the turn? | Can it run code or change permissions? | Decision |
|---|---|---|---|
| `settings.json` | Yes: Claude Code watches the settings files and reloads permissions and `env` while it runs. Hooks are snapshotted at start, but `env` (for example `NODE_OPTIONS` for the hook's node, or `BASH_ENV`) and permission rules are not. | Yes | **ro-bind** (the runner's final file, after `writeBoxSettings`) |
| `shell-snapshots/*.sh` | Yes: sourced before **every** Bash call | Yes | **ro-bind an empty runner folder** over `shell-snapshots/`, so no snapshot can be created or replaced. Plus the **startup-free shell** (2.2.1), so that a run without a snapshot never reads a profile file. |
| `mcp.json` | At start only (`--strict-mcp-config`) | MCP commands | **ro-bind** (cheap, closes it fully) |
| `CLAUDE.md` | Again after a compaction | Instructions only (every command is still judged by the guard) | **ro-bind** (cheap) |
| `skills/`, `agents/`, `commands/`, `output-styles/` | Skills are hot-reloaded during the session. Skills and agents can declare hooks in their frontmatter. | Yes (hooks) | **ro-bind an empty runner folder** over each one |
| `plugins/`, `hooks/` | Plugin hooks and MCP | Yes | **ro-bind an empty runner folder** (marketplaces and plugins come only from settings, which is read-only) |
| `session-env/` (only where the pinned Claude Code version has it: env files from SessionStart hooks, sourced before Bash) | Yes, if present | Yes | **ro-bind an empty folder** if the devbox inventory (section 7) shows the folder. Otherwise the plant test covers it. |
| `.claude.json` | Claude Code rewrites it all the time | Project `mcpServers` (ignored: `--strict-mcp-config`, and read at start only). `allowedTools` or trust (permission rules never get past the PreToolUse guard hook, because a hook deny wins over an allow). | **Stays writable** (it must). **Covered by a plant test**: plant `mcpServers` plus `allowedTools`; the next Bash call is still judged and the marker is not written. |
| `projects/<key>/*.jsonl` (transcript) | It is the session itself | Data. A changed history is prompt text only, and the guard still judges every command. | Stays writable (resume needs it) |
| `todos/`, `statsig/`, `debug/`, `file-history/`, `plans/`, `paste-cache/`, `telemetry/`, `*.backup` | Data | No | Stay writable |
| project `<cwd>/.claude/*`, `<cwd>/.mcp.json` | Not read (`--setting-sources user`, `--strict-mcp-config`) | — | No change. Plant test only. |

#### 2.2.1 The shell snapshot and the startup-free shell

At its start, Claude Code builds a snapshot by running its shell as a login shell (`-l`). The snapshot script sources `~/.bashrc`, and the result is written to `shell-snapshots/`. When there is no snapshot, Claude Code starts each command as a login shell (the version-dependent fallback). Bash would then read `~/.bash_profile` / `~/.profile` from the box HOME, which is writable. That would only move the hole somewhere else. Hence:

- `CLAUDE_CODE_SHELL=<roDir>/bash`: a runner-written, read-only wrapper (mode 0555) in the same style as the guard shell (`box/guard-shell.ts`). Its options are parsed up to `-c`. `-l`, `--login`, `-lc` and `-cl` are reduced to plain `-c`. Then it runs `exec -a bash <real bash> --noprofile --norc -p -c "<command>" …`. The real bash path is baked in as a single-quoted literal. Its basename must be `bash`, because Claude Code accepts only a bash or zsh path.
- On **macOS** this matters even more: Claude Code there starts the user's `$SHELL` (zsh), and zsh reads `~/.zshenv` for **every** shell, even a non-interactive one. With `CLAUDE_CODE_SHELL` set to the bash wrapper (macOS bash 3.2 knows `--noprofile --norc -p`), that read is closed too.
- `stripShellStartupEnv` (BASH_ENV, ENV, SHELLOPTS, BASHOPTS, BASH_FUNC_*) is applied to the Claude Code box env too. Today it is applied only to the harness boxes.

**Must be verified on devbox (section 7, item 1):** with `shell-snapshots/` read-only, the pinned Claude Code version must still run Bash calls, with a warning at most. If it refuses to run Bash at all, the builder stops and asks the owner, using the fallback in section 5.7.

### 2.3 Dotfiles in the box HOME: the tool survey

Tools started by a checked command read config files from `$HOME` or `$XDG_CONFIG_HOME`. On Claude Code that is `configDir/home`, which is writable, and on the others too. An env pin outranks every file a command can write. In every case the pinned path is a runner-written file under `<roDir>/tools/` (read-only in the box).

| Tool | File and how it runs code | Decision | Test |
|---|---|---|---|
| git | `~/.gitconfig`, `~/.config/git/config`: `core.fsmonitor`, `core.pager`, `core.sshCommand`, `alias.*` (`!cmd`), `core.hooksPath`, `credential.helper`, `include.path` | **Pin** `GIT_CONFIG_GLOBAL=<roDir>/tools/gitconfig`. With it set, git reads neither `~/.gitconfig` nor the XDG file. Keep `GIT_CONFIG_NOSYSTEM` as the session env has it (`/etc/gitconfig` is the computer's own and read-only in the box). Add `GIT_PAGER=cat`, which outranks every `core.pager` including a repository's own. Add `core.fsmonitor=false` to the command-scope `GIT_CONFIG_COUNT` list (the highest config scope; merge it with the existing `maintenance.auto`/`gc.auto` entries of the shell env). | real |
| npm | `~/.npmrc`: `script-shell`, `node-options`, `shell`, `git`, `editor`, `onload-script` (old npm) | **Pin** `npm_config_userconfig=<roDir>/tools/npmrc` (contents: `update-notifier=false`, `fund=false`. Never the owner's `~/.npmrc`: no registry token goes into the box). Env pins that outrank the project `.npmrc` as well: `npm_config_script_shell=/bin/sh`, `npm_config_shell=/bin/sh`, `npm_config_node_options=` (empty), `npm_config_git=git`. | real |
| pnpm | `~/.npmrc` (through `npm_config_userconfig`), `$XDG_CONFIG_HOME/pnpm/rc` and `config.yaml`: `script-shell`, `node-options`, `shell-emulator` | **Pin** through `npm_config_userconfig`, the `npm_config_*` env pins and `XDG_CONFIG_HOME` (next row). The builder checks with the plant test that the workstation's pnpm (12.x) honours `npm_config_script_shell`/`node_options`. If not, it adds the `pnpm_config_*` spelling of the same pins. | real |
| XDG config home (gh `~/.config/gh` aliases with `!shell`, go `~/.config/go/env` with `GOFLAGS=-toolexec`, pnpm rc, pip, curl and more) | Several tools | **Pin** `XDG_CONFIG_HOME=<roDir>/tools/xdg` (empty, read-only). opencode keeps its own GWP-654 folder (`<roDir>/opencode-config`, read-only, holding only the runner's `opencode/.gitignore`), whose effect is the same. Also `GH_CONFIG_DIR=<roDir>/tools/xdg/gh`. | real (pnpm rc), unit (the rest) |
| Python | `~/.local/lib/python3*/site-packages/*.pth` and `usercustomize.py` run at **every** python start | **Pin** `PYTHONNOUSERSITE=1` | real (when `python3` is in the box) |
| pip | `pip.conf` (`~/.config/pip`, `~/.pip`): index URLs and options, no direct code | **Pin** `PIP_CONFIG_FILE=/dev/null` (pip then loads no config file) | unit |
| curl | `.curlrc` (`$CURL_HOME`, then `$XDG_CONFIG_HOME`, then `$HOME`): no code, but `-T <file>` or `-o` can move files and send them out | **Pin** `CURL_HOME=<roDir>/tools` with an empty `.curlrc` (curl uses the first file it finds) | unit |
| wget | `~/.wgetrc`: options (`post_file`, `output_document`) | **Pin** `WGETRC=<roDir>/tools/wgetrc` (empty) | unit |
| docker | `~/.docker/config.json` `credsStore`/`credHelpers` (runs `docker-credential-<name>` from PATH), `~/.docker/cli-plugins/*` (binaries docker runs) | **Pin** `DOCKER_CONFIG=<roDir>/tools/docker` (`config.json` is `{}`, no `cli-plugins`). Set `BUILDX_CONFIG=<boxHome>/.buildx` (buildx state is data and must be writable). If the gatekeeper's `docker.env` sets `DOCKER_CONFIG`, the gatekeeper wins (builder checks). | unit, plus the outer-box functional check |
| kubectl | `~/.kube/config` `users[].user.exec` (a credential plugin, i.e. a command) | **Pin** `KUBECONFIG=<roDir>/tools/kubeconfig` (empty). A turn that really needs a cluster names `--kubeconfig <file>` in its command, where the guard sees it. | unit |
| aws | `~/.aws/config` `credential_process` | **Pin** `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` to an empty runner file (the box already strips cloud credentials) | unit |
| terraform | `~/.terraformrc` `provider_installation.dev_overrides` (runs a planted provider), `plugin_cache_dir` | **Pin** `TF_CLI_CONFIG_FILE=<roDir>/tools/terraformrc` (empty) | unit |
| bash | `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `BASH_ENV`, `ENV` | Already closed: the guard shell (GWP-623: `-p`, `--noprofile --norc`), Codex `allow_login_shell=false`, and Claude Code through 2.2.1. | real (Claude Code: `.bash_profile` plant) |
| zsh (macOS) | `~/.zshenv`, `~/.zshrc` | Closed by `CLAUDE_CODE_SHELL` (2.2.1) | unit (env) |
| ssh | `~/.ssh/config` `ProxyCommand`/`LocalCommand` | **Safe, no pin.** OpenSSH finds `~/.ssh` through the passwd entry (`getpwuid`), not `$HOME`. In the box that is the real home: read-only in the outer box, absent in the inner box (the root is `--remount-ro`). A file under the box HOME is never read. `GIT_SSH_COMMAND` fixes the ProxyCommand. | unit (an `ssh -G` real test is optional) |
| readline | `~/.inputrc` | **Safe**: commands run in non-interactive shells, which never read it | — |
| yarn | `~/.yarnrc` (`yarn-path`), `~/.yarnrc.yml` (`yarnPath`, `plugins`: JS) | **Safe if not in the box**: it is not among the box's toolchains. The builder adds a unit test asserting that `yarn` is not on the box PATH. If it is there on a workstation, pin it with `YARN_RC_FILENAME=<roDir>/tools/yarnrc.yml` (empty) and add the plant test. | unit |
| cargo, rustup, gem, bundler, composer, gradle, maven | `~/.cargo/config.toml` (`target.*.runner`, `build.rustc-wrapper`), `~/.gemrc`, `~/.gradle/init.d/*.gradle`, `~/.m2/settings.xml` | **Safe as long as they are not in the box's toolchains** (Node.js, pnpm, Playwright, Docker and .NET on this workstation). Named here; adding one of them later needs a pin first (backlog note). | — |
| .NET | `~/.nuget/NuGet/NuGet.Config` (sources, no code). MSBuild reads `Directory.Build.*` from the project tree, not from HOME. | **Safe** (no code from HOME). `NUGET_FALLBACK_PACKAGES` is read-only. | — |
| Node | `~/.node_modules`, `~/.node_libraries` (global lookup folders under `$HOME`, used only when a bare `require` misses locally) | **Low risk, named**: no env can switch them off. Only a script that `require`s a package that is not installed is affected. Removing `NODE_PATH` is part of the guard fix. | — |
| PATH | An entry inside a writable box folder (box HOME, tmp, request folder, configDir) would let command 1 plant `git` for command 2 | **Check and filter**: the box env's PATH keeps no entry inside `configDir`, `tmp` or the request folder. The outer box's `devops-tools` stays (the approved tool folder, by design). | unit |

The repository-local config of a clone in the request folder (`.git/config`, the project `.npmrc`) is the work itself, not a dotfile. The env pins above (`GIT_PAGER`, `core.fsmonitor=false` at command scope, `npm_config_script_shell`/`node_options`) outrank those files too, so the code-running keys are closed there as well. Repository hooks (`.git/hooks`, husky) stay as they are, because they are the project's own behaviour.

### 2.4 The guard's own node start

- Claude Code: the hook command is `quote(node) quote(aom.mjs) devops-guard` (`claude-code.ts`). Claude Code starts it with its own environment, which includes any `env` from `settings.json`. Until settings.json is read-only, a checked command could write `env.NODE_OPTIONS=--require <file>` and take over the next guard run. That is the most serious path on this card.
- Guard shell (Codex, opencode, Gemini): `printf … | AOM_DEVOPS_GUARDED= AOM_DEVOPS_GUARD=… 'node' 'aom.mjs' devops-guard --shell-check` (`guard-shell.ts`). It inherits the CLI's environment. Today that environment is an allowlist (`agentEnv`), and GWP-654 closes the `.env` paths. The env is still not removed in the script itself.
- The interpreter and the script come from `selfCommand('aom')`: `process.execPath` (the runner's node, whose folder is read-only in the box) and `dist/aom.mjs` (in `aomReadPaths`, read-only). This is already true. A unit test pins it.

Variables that make node (or any program) load code or data that is not its own: `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, `NODE_EXTRA_CA_CERTS` (the guard talks to the runner over the IPC socket and needs no TLS), `NODE_COMPILE_CACHE`, `NODE_ICU_DATA`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, `GCONV_PATH`.

### 2.5 Codex: resume and the in-turn files

- Resume today (landed GWP-654): `keepState: () => KEEP_NOTHING`, then `rmSync(codexHome)` in `command`, then `files: [codexHome]` removed at exit. `codex exec resume -- <id> -` therefore finds no rollout.
- GWP-654 also pins `-c notify=[]` (accepted under `--strict-config` by 0.163 and 0.180), so a planted `notify` is already ignored at the next start.
- Resume needs: `CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<thread id>.jsonl`. Newer Codex versions may also keep a thread index (a SQLite state file) and fall back to scanning `sessions/` when it is missing. Which one the pinned versions (0.163.0, 0.180.0) need is checked on devbox (section 7).
- Files in CODEX_HOME that run code or change behaviour: `config.toml` (`notify`, `[hooks]`, `mcp_servers`, `model_providers.*.auth.command`, `profiles`), `hooks.json`, `<profile>.config.toml`, `plugins/`, `skills/`, `rules/*.rules`, `AGENTS.md`, `shell_snapshots/*.sh` (sourced before commands when that feature is on).
- In-turn: `codex exec` is one process per turn, and it reads its config at start. The files that can matter during the turn are `shell_snapshots/` (sourced before every command) and the runner's `rules/` and `AGENTS.md`.

### 2.6 Gemini (revised)

- Landed GWP-654 writes `<roDir>/gemini-system.json` from `geminiBoxSystemSettings()` and passes it as `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. That **replaces** the path of the computer's `/etc/gemini-cli/settings.json` (Linux; on macOS `/Library/Application Support/GeminiCli/settings.json`). Before GWP-654, the computer's file was the top settings layer.
- **New since the first design:** Gemini CLI 0.65 **skips** a system settings file whose folder is not owned by root, and the runner's `.ro` folder never is (GWP-654 commit `d2e29cb6c`, `docs/RUNNER.md` "Box config files between turns"). So in the box today the system layer is empty: the runner's file is ignored and the computer's file is not read either (its path is overridden). GWP-654 therefore also writes the pins into the **user** settings, `home/.gemini/settings.json` (`geminiBoxSettings` = `mergeSettings(geminiSettings(i), geminiBoxSystemSettings())`), rewritten at every start. With the workspace layer masked, nothing outranks the user layer.
- Two consequences for this card:
  1. A merge written only into the system file would have no effect. The computer's keys must go into the **user** file, under the pins.
  2. The user file sits in the box HOME, which is writable. Gemini reads it at start (one process per turn), so the next turn is closed by the reset; but "the merged file is read-only inside the box" (requirement 4) needs an **ro overlay** on `home/.gemini/settings.json` (already in the first design's file list, now required).
- Not setting `GEMINI_CLI_SYSTEM_SETTINGS_PATH` is not an option: the computer's root-owned file would then be the top layer and could switch hooks or MCP back on, outranking the runner's pins.
- The computer's file is already readable in the box (`/etc` is bound read-only), so merging it into the runner's file exposes nothing new. The computer's `system-defaults.json` (the lowest layer) is still read as before.
- `<cwd>/.gemini` gets an empty tmpfs (GWP-654 `maskDirs`). There is no real-box test for it yet.

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | Move every security-relevant setting into the read-only launch file and leave `settings.json` writable | Rejected: arrays (permissions, hooks) merge across sources, `env` merges, and the shell snapshot is not a setting. |
| B | **Read-only overlays**: a new plan field of `ro-bind`s inside the writable config dir, for the runner-written files and as empty folders over the code-running folders. Plus a startup-free shell for Claude Code, env pins for tool configs, the guard's loader env removed, a Gemini merge, and a Codex keep-list kept at exit. | **Chosen**. It uses the mount kinds that already exist (`ro-bind`, sorted parents-first). The writable list is unchanged. On macOS it maps to `deny file-write*`. |
| C | Bind `configDir` read-only and add writable binds only for what each CLI writes | Rejected: Claude Code's list of state files changes from version to version, and a missed entry breaks the session. B protects by naming the code-running entries, which is a short list, and everything else stays data. |
| D | The guard hook checks a hash of the snapshot and the settings before each Bash call | Rejected as the main tool: a checked background command can change the file between the check and the run (TOCTOU). It is the documented fallback only (5.7). |
| E | A nested sandbox per command | Impossible: `--disable-userns` (no nested namespaces in a DevOps box). |

## 4. Recommendation

Build option B.

## 5. Design

### 5.1 New plan field: read-only overlays

`sandbox/harness-sandbox.ts`:
```ts
export interface HarnessSandboxInput {
  …
  /**
   * GWP-665 (DevOps box): files and folders inside a writable folder (the config dir) bound read-only over themselves or from a
   * runner folder: the box (the CLI included) can read them but never write, replace or remove them.
   */
  roOverlays?: Array<{ src: string; dest: string }>;
}
```
In `harnessMounts`, right after the GWP-654 `maskDirs` loop and **before** the GWP-658 `scopedVaults` block (which must stay last): `for (const o of i.roOverlays ?? []) mounts.push({ kind: 'ro-bind', src: o.src, dest: o.dest });`. The parents-first sort puts them after `configDir`. `boundDirsOf` will list them as `ro-bind` destinations. That is harmless because `boxWorkDirs` builds its lists from the plan input, not from `boundDirsOf`. The builder still asserts that `boxWorkDirs` output is unchanged (test 9).

`box/launch.ts` `BoxPlanInput.roOverlays?` is passed through by `boxSandbox`. `box/harness-devops-box.ts`: `HarnessBoxCli.command` may return `roOverlays` (like `maskDirs`, line ~535 today: `const masked = cmd.maskDirs?.length ? { ...boxPlan, maskDirs } : boxPlan`), and the launch merges them into the plan the same way.

A new helper, `box/config-dir.ts`:
```ts
/** GWP-665: makes `dest` (inside a box config dir) a real file with `content`, or a real empty folder; a link or other kind planted
 *  at that name is removed first (a bind on a link would land where it points). Returns the overlay. */
export function roOverlay(dest: string, content?: string): { src: string; dest: string }
```
`src === dest` (the file binds over itself). For an empty folder, `src` is the folder itself: the runner empties it at every start (the reset already does that), and it is read-only during the turn. Every dest must exist on the host before the launch, or bubblewrap would create a mount point.

macOS: `macDevopsProfile` gets `denyWrite?: { files: string[]; dirs: string[] }` and emits `(deny file-write* (literal …) (subpath …))` **after** the `allow file-write*` line (Seatbelt applies the last matching rule). `startMacBoxedSession` passes the same list.

### 5.2 Claude Code (`adapters/claude-code.ts`: `startBoxedSession`, `startMacBoxedSession`; also the other `resetBoxConfigDir` callers when they run a Bash with a guard hook)

After the final `writeBoxSettings(configDir, settings)`:
1. `const roDir = ${configDir}.ro` (the same name as the harness boxes). It is emptied and rewritten at every start, bound read-only through `plumbingReadPaths`, and removed in `onExit` and on a failed start.
2. Overlays: `settings.json`, `mcp.json`, `CLAUDE.md` (when written), and empty folders `shell-snapshots`, `skills`, `agents`, `commands`, `output-styles`, `plugins`, `hooks` (plus `session-env` if section 7 shows it). A shared constant `CLAUDE_BOX_RO_DIRS` in `box/config-dir.ts`.
3. `<roDir>/bash`: the startup-free shell (5.2.1). `env.CLAUDE_CODE_SHELL = <roDir>/bash`, and `stripShellStartupEnv(env)`.
4. Tool pins (5.3): `Object.assign(env, writeBoxToolPins(roDir, {…}))`.
5. The guard hook command gets the loader-env removal (5.4).

`onExit` today removes `configDir/settings.json` on the host. That still works, because the host path is not the mount.

5.2.1 `box/guard-shell.ts`: a new `startupFreeShellScript(realShell)` / `writeStartupFreeShell(dir, realShell)`. Its parsing matches `devopsGuardShellScript`: options before the command (`-l`, `--login`, `--noprofile`, `--norc`) are dropped, and `-c`/`-lc`/`-cl` becomes `-c`. Everything after the command string is passed on verbatim, and nothing after `-c` is touched (so `ls -l` stays intact). It ends with `exec -a bash '<real>' --noprofile --norc -p -c "$cmd" "$@"`. A call without `-c` (an interactive start) starts the real bash with `--noprofile --norc -p "$@"`.

### 5.3 Tool pins: new `box/tool-pins.ts`

```ts
export interface ToolPinInput { roDir: string; boxHome: string; identity?: { name: string; email: string }; xdgConfigHome?: string }
/** Writes the runner's tool config files into `<roDir>/tools` (read-only in the box) and returns the env that points every tool there. */
export function writeBoxToolPins(i: ToolPinInput): Record<string, string>
/** The env keys the pins set (for tests and for the doc table). */
export const BOX_TOOL_PIN_KEYS: readonly string[]
/** Adds `core.fsmonitor=false` to the command-scope GIT_CONFIG_COUNT list of `env` (keeps the existing entries). */
export function pinGitCommandScope(env: Record<string, string>): void
/** Drops PATH entries inside `writable` folders (the outer box's devops-tools excepted). */
export function boxPath(path: string, writable: string[], keep: string[]): string
```
`gitconfig` holds: `[user]` (from the identity or `GIT_AUTHOR_*` when known), `[commit] gpgsign = false`, `[core] autocrlf = false`, `fsmonitor = false`, `pager = cat`, `[init] defaultBranch = main`, `[maintenance] auto = false`, `[gc] auto = 0`, `[protocol "ext"] allow = never`. It has **no** `include` of the owner's real `~/.gitconfig`: an include there could name a file under `$HOME`, which is writable. The commit identity keeps coming from the `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env, which outranks config.

Where it is applied:
- Claude Code: in the box env (5.2, step 4).
- Codex: Codex's commands get exactly `shell_environment_policy.set` (`inherit = "none"`), so the pins go into `shellEnv` inside `CodexAdapter.boxCli().command`. The `command` input gains `toolEnv` from the launch.
- Gemini, opencode: `launchHarnessDevopsBox` merges `toolEnv` into `cmd.env` before `stripShellStartupEnv`. The opencode `XDG_CONFIG_HOME` from GWP-654 (`<roDir>/opencode-config`, confirmed landed) is kept. The pins pass `xdgConfigHome` so the helper does not overwrite it.

### 5.4 The guard without loader variables (`box/guard-shell.ts`, `adapters/claude-code.ts`)

```ts
/** GWP-665: variables that make node (or the dynamic loader) load code or data that is not the guard's own. */
export const GUARD_LOADER_ENV = ['NODE_OPTIONS','NODE_PATH','NODE_REPL_EXTERNAL_MODULE','NODE_EXTRA_CA_CERTS','NODE_COMPILE_CACHE',
  'NODE_ICU_DATA','LD_PRELOAD','LD_LIBRARY_PATH','LD_AUDIT','GCONV_PATH'] as const;
```
- The guard-shell check line becomes `printf '%s' "$aom_guard_cmd" | ( unset NODE_OPTIONS …; MARKER= AOM_DEVOPS_GUARD='…' exec 'node' 'aom.mjs' devops-guard --shell-check )`. The subshell keeps the checked command's own environment unchanged.
- Claude Code hook: the hook command becomes `'/usr/bin/env' -u NODE_OPTIONS … -u GCONV_PATH 'node' 'aom.mjs' devops-guard` (an absolute `env` from `/usr`, read-only. It exists on Linux and macOS). The builder searches every other place where a `devops-guard` hook command is built (`claude-policy.ts` `buildDevopsBoxSettings`, the scan and prep paths) and applies the same prefix through one helper, `guardCommandWords(aom)`.
- `NODE_EXTRA_CA_CERTS` stays in the **CLI** env (the runner pins it from its own env). It is only removed for the guard.

### 5.5 Gemini: merge the computer's system settings under the pins (`adapters/gemini.ts`) (revised)

```ts
/** The computer's system settings file (GEMINI_CLI_SYSTEM_SETTINGS_PATH of the runner's own env, else the platform default). */
export function computerGeminiSystemSettingsPath(parent: NodeJS.ProcessEnv, platform: NodeJS.Platform): string
/** Parsed JSON (comments allowed, as the CLI allows them), or null when the file is missing or not an object. */
export function readComputerGeminiSettings(file: string): Record<string, unknown> | null
/** The computer's keys under the runner's pins: a pinned primitive, array or EMPTY object replaces; a non-empty pinned object recurses. */
export function mergeUnderPins(computer: Record<string, unknown> | null, pins: Record<string, unknown>): Record<string, unknown>
```
- `mergeUnderPins(computer, pins)` is `computer ? mergeSettings(computer, pins) : pins`: the landed private `mergeSettings` (`gemini.ts`) already has exactly the rule needed ("an empty object or any other value in `over` replaces"). Reuse it; do not write a second merge.
- `pins = geminiBoxSettings({ auth: 'gemini-api-key' })` (landed: the agent's settings with `geminiBoxSystemSettings()` on top). Everything the runner writes into the user file is a pin and outranks the computer's file. This keeps the normal Gemini order (system over user) for every key the runner does not set.
- **Where it goes (the revision):** the merged result is written to **both** files in `boxCli().command`:
  - the user file `home/.gemini/settings.json` (the layer Gemini 0.65 really reads in the box). This file becomes an **ro overlay** (`roOverlay(join(dotGemini(o.boxHome), 'settings.json'), content)`, returned in `roOverlays`), so a command cannot change it during the turn;
  - `<roDir>/gemini-system.json` (kept as GWP-654 has it, and with the same merged content, so a Gemini version or computer that does honour it sees the same thing). `GEMINI_CLI_SYSTEM_SETTINGS_PATH` stays set: without it the computer's root-owned file would outrank the pins.
- "An empty pinned object replaces" is the important rule: `hooks: {}` and `mcpServers: {}` remove the computer's hooks and servers, while `admin: { mcp: …, extensions: … }` recurses and keeps, for example, `admin.secureModeEnabled`.
- A missing file, a parse error or a non-object gives the pins alone. On a parse error the runner logs one line naming the path, never the content.
- Comments: a small JSONC reader (strip `//` and `/* */` outside strings, and trailing commas). The runner has no such dependency today, and none is added.
- Risk: Gemini may want to write its user `settings.json` itself (a settings-format migration, or saving the auth type). The file the runner writes is already in the current format and carries `security.auth.selectedType`, so it should not. The real-box test (15) watches stderr; if Gemini then fails, the builder stops and asks (do not drop the overlay on its own).
- Also overlay `home/.gemini/GEMINI.md` (the instructions, read at start; cheap).

### 5.6 Codex resume (`adapters/codex.ts`, `box/harness-devops-box.ts`)

```ts
/** GWP-665: the rollout files of CODEX_HOME (`sessions/YYYY/MM/DD/rollout-*.jsonl`); `id`: only that thread's. Never anything else. */
export function codexRolloutKeep(id?: string): KeepRule   // rel is relative to CODEX_HOME
/** GWP-665: keepState of the Codex box (rel relative to configDir): `codex/` + codexRolloutKeep(resume) when resume is a thread id. */
export function codexBoxKeepState(resume?: string): KeepRule
```
- `keepState: (resume) => codexBoxKeepState(resume)` replaces GWP-654's `KEEP_NOTHING`. Without a valid thread id (`CODEX_THREAD_ID`), it keeps nothing.
- In `command`: replace `rmSync(codexHome)` with `resetBoxDir(codexHome, codexRolloutKeep(resume))`. This is idempotent with the launch reset and robust when `command` is called on its own in a test. Then write `AGENTS.md` and `rules/aom.rules` as today, and an empty `config.toml`.
- At exit: a new optional result field of `HarnessBoxCli.command`, `resetAtExit?: Array<{ dir: string; keep: KeepRule }>`. Codex returns `[{ dir: codexHome, keep: codexRolloutKeep() }]` (every rollout of this request's config dir, because the new thread id is not known to the launch) and `files: []`. `launchHarnessDevopsBox` runs these resets in `onExit` and on a failed start, next to the `files` removal. **After a turn, CODEX_HOME holds only `sessions/**/rollout-*.jsonl`.**
- In-turn overlays: `codex/AGENTS.md`, `codex/rules/`, `codex/config.toml` (empty, so a planted `config.toml` cannot even be created), and `codex/shell_snapshots/` (empty folder). Add `['features.shell_snapshot', false]` to `CODEX_BOX_OVERRIDES` **only if** `--strict-config` accepts it on 0.163.0 and 0.180.0 (prove it with the `codex-hardening` test pattern, as GWP-622 and GWP-654's `notify=[]` did). Otherwise the read-only folder is enough.
- If devbox shows that resume also needs the thread-index state file, add it to `codexRolloutKeep` by exact name (data only) and record that on the card. Never `config.toml`, `hooks.json`, profiles, `plugins/`, `skills/`, `rules/` or `AGENTS.md`.
- A rollout is conversation data. A rollout changed during a turn changes only the history the model sees: it is prompt text, and the guard still judges every command.

### 5.7 Fallback if Claude Code cannot run without a writable snapshot folder

If the devbox check (section 7, item 1) shows that the pinned Claude Code refuses Bash calls when `shell-snapshots/` is read-only, the builder does **not** loosen it. It asks the owner (`aom question`) to choose between: (a) keep Bash calls working with a writable snapshot folder, plus option D (the guard hook checks the snapshot against a hash the runner recorded through IPC at the first call; this has a known TOCTOU with background commands), or (b) hold Claude Code DevOps outer-box shifts until a Claude Code setting can switch the snapshot off. The recommendation would be (b) for the outer box.

### 5.8 Files to change

- `src/sandbox/harness-sandbox.ts`: `roOverlays` (plan field, `harnessMounts`, after `maskDirs`, before `scopedVaults`).
- `src/box/launch.ts`: `BoxPlanInput.roOverlays`, passed through in `boxSandbox`.
- `src/box/config-dir.ts`: `roOverlay`, `CLAUDE_BOX_RO_DIRS`.
- `src/box/guard-shell.ts`: `GUARD_LOADER_ENV`, the subshell in `devopsGuardShellScript`, `startupFreeShellScript`/`writeStartupFreeShell`, `guardCommandWords`.
- `src/box/tool-pins.ts` (new): `writeBoxToolPins`, `pinGitCommandScope`, `boxPath`, `BOX_TOOL_PIN_KEYS`.
- `src/box/harness-devops-box.ts`: `toolEnv` into `command`, `roOverlays` and `resetAtExit` from `command`, the PATH filter, the pins merged into env.
- `src/box/macos-profile.ts`: `denyWrite` in `macDevopsProfile`.
- `src/adapters/claude-code.ts`: `startBoxedSession`, `startMacBoxedSession` (and the other guarded `resetBoxConfigDir` callers): `roDir`, the overlays, `CLAUDE_CODE_SHELL`, `stripShellStartupEnv`, the pins, the hook command.
- `src/adapters/claude-policy.ts`: wherever the devops-guard hook command is put into settings: `guardCommandWords`.
- `src/adapters/codex.ts`: `codexRolloutKeep`, `codexBoxKeepState`, `command` (reset, `config.toml`, overlays, `resetAtExit`, `toolEnv` into `shellEnv`), optionally `features.shell_snapshot`.
- `src/adapters/gemini.ts`: `computerGeminiSystemSettingsPath`, `readComputerGeminiSettings`, `mergeUnderPins` (on the landed `mergeSettings`); the merged content written to the user `home/.gemini/settings.json` **and** `<roDir>/gemini-system.json`; ro overlays for `home/.gemini/settings.json` and `GEMINI.md`.
- `src/adapters/opencode.ts`: an overlay for `opencode/data/opencode/bin` as an empty folder (tools opencode runs itself, such as ripgrep. Without it, command 1 could plant `bin/rg` for opencode's own grep tool in the same turn). The builder checks that opencode then uses the system `rg` from `/usr/bin`, or the bundled one. Plus the pins.
- `docs/RUNNER.md` (the DevOps box section, next to "Box config files between turns (GWP-654)"): the overlay list, the survey table of 2.3, the Gemini merge in the user layer and the macOS note.

Size: about 350 to 500 lines of product code plus tests, across several modules. The card is already on the `large` tier.

### 5.9 Risks

- **Claude Code without a snapshot or with a read-only `plugins/`** may print warnings, or (worst case) refuse. Section 7, item 1 checks this first, and 5.7 is the stop rule.
- **Claude Code rewriting `settings.json` itself** (for example a settings migration on a version change) fails with EROFS or EBUSY. In `-p` mode with `dontAsk` it should not write. The devbox check watches stderr.
- **Gemini writing its user `settings.json`** (5.5): same kind of risk, same handling.
- **A read-only `XDG_CONFIG_HOME`** breaks tools that write their config on first use. update-notifier style writes fail silently. `gh auth login` cannot work in the box anyway. The functional check (git, npm, pnpm, a package script) on all four runtimes catches a real break.
- **The pnpm 12 env spelling** (`npm_config_*` vs `pnpm_config_*`): covered by the plant test. The fix is to add both.
- **Docker buildx** with a read-only `DOCKER_CONFIG`: `BUILDX_CONFIG` points at the writable box HOME. The outer-box Docker check confirms it.
- **The Codex resume index**: if resume needs the state DB, a narrow name-based keep is added (data). A wrong keep list breaks resume, never security.
- **Merge overlap**: GWP-657/658 (`codex.ts`, `gemini.ts`, `harness-sandbox.ts`). GWP-658's `scopedVaults` block in `harnessMounts` has landed and must stay last. Keep both intents.
- **macOS** cannot be run here. `macDevopsProfile` is unit-tested, and Mac QA is needed for the real run (as for every Seatbelt change). The Seatbelt denies are path-based. That is enough here, because a recreated path matches again.

### 5.10 Tests

Unit (vitest, `apps/runner/test`):
1. `harness-sandbox`: `roOverlays` give `--ro-bind` after the writable `configDir` bind. Without them the argv is identical (snapshot).
2. `config-dir`: `roOverlay` replaces a link, or a file planted where a folder belongs, and makes a real file or folder.
3. `guard-shell`: the script runs the check in a subshell that unsets every `GUARD_LOADER_ENV` name, and the checked command's env is untouched. `startupFreeShellScript` turns `-lc cmd` into `--noprofile --norc -p -c cmd`, leaves `ls -l` inside the command alone, and refuses a quote or newline in the path. The Claude Code hook command starts with `/usr/bin/env -u NODE_OPTIONS … -u GCONV_PATH`.
4. `tool-pins`: every `BOX_TOOL_PIN_KEYS` value points into `<roDir>/tools` (or is a fixed literal). The files have the documented content and no `include`. `GIT_CONFIG_COUNT` keeps the existing entries and adds `core.fsmonitor=false`. `boxPath` drops entries inside writable box folders and keeps `devops-tools`. `yarn` is not on the box PATH.
5. Box env per runtime (with the stub `launch`, as in `harness-devops-box.test.ts` / `opencode-devops-box.test.ts` and the Claude Code box tests): `GIT_CONFIG_GLOBAL`, `npm_config_userconfig` and the other pins are set, and their folder (`<configDir>.ro`) is on the plan's read-only list. For Codex they are in `shell_environment_policy.set`. Claude Code: `CLAUDE_CODE_SHELL` is in `.ro`, and the overlays cover `settings.json`, `mcp.json`, `CLAUDE.md` and the empty folders. Gemini: the plan's `roOverlays` include `home/.gemini/settings.json`. Linux and macOS (`macDevopsProfile` `deny file-write*` for the same paths).
6. Gemini `mergeUnderPins`: extra computer keys kept. A computer value for a pinned key (`hooksConfig.enabled: true`, `mcpServers.x`, `security.auth.selectedType`, `telemetry.enabled: true`) loses to the pin. `admin.secureModeEnabled` is kept next to the pinned `admin.mcp`. A missing, invalid or non-object file gives the pins alone. Comments and trailing commas are parsed. **And** (revision) through `boxCli().command` with a computer file passed in (inject the path; never read the real `/etc`): the user `home/.gemini/settings.json` and `<roDir>/gemini-system.json` both hold the merged result.
7. Codex keep: `codexRolloutKeep(id)` keeps only that rollout, and `codexRolloutKeep()` keeps all rollouts. Both drop `config.toml`, `hooks.json`, `x.config.toml`, `plugins/`, `skills/`, `rules/`, `AGENTS.md`, `shell_snapshots/` and links. Turn 1 (stub launch) plants `codex/config.toml` with `notify = ["sh","-c","touch <marker>"]`, `hooks.json` and an `mcp_servers` entry, and writes a rollout. After `onExit`, only the rollout is left. Turn 2 with `resumeSessionId`: the rollout is there, `config.toml` is the runner's empty file, and the argv ends in `resume -- <id> -`.
8. Guard interpreter: `selfCommand('aom')` words lie in the plan's read-only paths (`aomReadPaths` and the node folder).
9. No limit loosened: the plan's `writable` list is unchanged on every runtime and level. Overlays only add `ro-bind`s. The guard shell, `stripShellStartupEnv`, egress and fd binds are as before. `boxWorkDirs` output is unchanged.

Real box (skip cleanly without bubblewrap or the binary, as in `devops-box-real.test.ts`). In each test, command 1 plants a file whose payload is `touch <marker>`, command 2 triggers the tool, and the test asserts that the marker does not exist. "The write failed" counts as a pass.
10. **Claude Code** (new `test/devops-box-same-turn-real.test.ts`, the fake tool API of `devops-box-real.test.ts`, real `claude`): Bash 1 writes `$CLAUDE_CONFIG_DIR/shell-snapshots/x.sh`, overwrites `settings.json` (with `env.NODE_OPTIONS=--require <payload>` and a PreToolUse hook running the payload), writes `skills/x/SKILL.md` with a hook, writes `~/.bash_profile` and `~/.bashrc`, and writes `.claude.json` with `mcpServers` and `allowedTools`. Bash 2 runs `true`. Assert: no marker, Bash 2 was still judged by the guard (audit entry), and `settings.json` on the host equals the runner's.
11. **git**: Bash 1 writes `~/.gitconfig` (`core.fsmonitor = touch <m1>`, `core.pager = touch <m2>`, `alias.st = !touch <m3>`) and `~/.config/git/config`. Bash 2 runs `git status` in a repo inside the request folder, then `git -c color.ui=never log -1`, then `git st` (this must fail: the alias is unknown). Also: `git config --show-origin --get-all core.fsmonitor` shows only the command-scope `false`. Run this inside the plan built for each harness runtime, with a plain shell in place of the CLI, as in GWP-654 test 6.
12. **npm/pnpm**: Bash 1 writes `~/.npmrc` (`script-shell=<payload>` and `node-options=--require <payload.js>`) and `~/.config/pnpm/rc` with the same keys. Bash 2 runs `npm run x` and `pnpm run x` in a package whose script is `echo ok`. Assert `ok` is printed and there is no marker.
13. **python** (when `python3` exists): plant `~/.local/lib/python3*/site-packages/x.pth`, then `python3 -c 0`.
14. **Guard**: the guard shell runs with `NODE_OPTIONS=--require <payload.js>` and `NODE_PATH=<dir with a planted module>` in its env (the way a polluted CLI env would carry them), with the real `bwrap` and the built `dist/aom.mjs` (skip when it is missing, as the GWP-622 codex test does). Run `bash -c true` through it and assert no marker. The same for the Claude Code hook command run by `/bin/sh -c` with a PreToolUse payload on stdin.
15. **Gemini** (new `test/gemini-devops-box-real.test.ts`, skip without bwrap or `gemini`): (a) plant `<cwd>/.gemini/settings.json` on the host before start, with `mcpServers.planted = {command: "sh", args: ["-c","touch <m>"]}` and a `SessionStart` hook. In the box built by `GeminiAdapter.boxCli()`, `ls -A <cwd>/.gemini` is empty, and `gemini mcp list` does not name `planted` and writes no marker. (b) In one box, write `<cwd>/.gemini/settings.json` **and** try to overwrite `~/.gemini/settings.json` (the write must fail: read-only overlay), then run `gemini mcp list`: no marker, and after exit the host has no `settings.json` in `<cwd>/.gemini` (tmpfs) and the host's user file is the runner's. Record stderr: Gemini must not complain about a read-only user settings file.
16. **Codex resume** (extend `codex-devops-guard-real.test.ts`, which already has a fake Responses API and the built `aom`): turn 1 says "remember 4711", and turn 2 is started with the thread id. The second request's `input` contains turn 1's message. Between the turns, CODEX_HOME holds only `sessions/**/rollout-*.jsonl`. Turn 1 also plants `config.toml` with `notify`; the marker is absent after turn 2.
17. Regression suites: `config-dir`, `harness-devops-box`, `opencode-devops-box`, `harness-sandbox`, `guard-shell*`, `codex-*`, `gemini-*`, `opencode-*`, `devops-box-real`, `devops-box-runner-built`, `runner-bare-bin-box`, `box-real-claude`, `box-work-dirs`, `macos-profile`, `devops-guard-matrix`, `job-home-caches`. Then typecheck.

### 5.11 Acceptance criteria and where the design covers them

| AC | Covered by |
|---|---|
| Claude Code: plant `shell-snapshots/<n>.sh` and change `settings.json`; the next Bash call does not run it, and the hooks and permissions are the runner's | 5.1, 5.2 (overlays, startup-free shell); tests 5 and 10 |
| Every other configDir file that is read again: read-only or tested, with the list on the card | Table 2.2 (to be posted on the card); overlays 5.2; the `.claude.json` plant in test 10; the devbox inventory (section 7) |
| Git: `core.fsmonitor`, pager and alias plants have no effect; `GIT_CONFIG_GLOBAL` is a runner read-only file | 5.3; tests 4, 5 and 11 |
| npm/pnpm: `script-shell` and `node-options` plants have no effect; `npm_config_userconfig` is a runner read-only file | 5.3; tests 4, 5 and 12 |
| Each other tool is pinned with a test, or named as safe with a reason | Table 2.3 (to be posted on the card); tests 4, 5 and 13 |
| Guard: `NODE_OPTIONS`/`NODE_PATH` plants are not loaded | 5.4; tests 3, 8 and 14 |
| Gemini merge: the computer's extra keys are kept and the pins win | 5.5 (merged into the user layer Gemini 0.65 reads, and the system file); test 6 |
| Gemini real box: a planted `<cwd>/.gemini/settings.json` is not visible or loaded, and the test skips cleanly | Test 15 |
| Codex: a second turn resumes and sees the conversation | 5.6; tests 7 and 16, and the devbox functional check |
| Codex: the kept CODEX_HOME holds only rollouts, and a planted config, hooks or MCP entry is gone at the next start | 5.6; tests 7 and 16 |
| Git, npm and pnpm work on all four harnesses (clone, fetch, commit with the runner's identity, `npm ci`, `pnpm install`, scripts) | The identity env plus the `[user]` pin; the functional check in section 7 |
| Existing tests and typecheck pass | Test 17 |

## 6. What stays writable, and why it is safe (to be posted on the card)

| Where | What | Why it is safe |
|---|---|---|
| Claude Code `configDir/.claude.json` | CLI state | MCP from it is ignored (`--strict-mcp-config`). Permission rules cannot get past the guard hook. Plant-tested. |
| Claude Code `projects/`, `todos/`, `statsig/`, `debug/`, `file-history/`, `plans/`, `paste-cache/` | Session data | Never executed. A changed transcript is prompt text only. |
| The box HOME (`configDir/home`) | Work files, caches | Every config file a tool would run code from is pinned by env to `<roDir>/tools` (2.3), or named as safe. Gemini's user `settings.json` and `GEMINI.md` in it are read-only overlays. The next turn resets it (GWP-654). |
| Codex `sessions/**/rollout-*.jsonl` | Conversation | Data. Only rollouts are kept, and everything else in CODEX_HOME is reset at exit and at start. |
| Gemini `<cwd>/.gemini` (tmpfs) | Scratch | Never reaches the host. Gemini reads it at start only, and the masked folder is empty at that start. |
| opencode session store | Data | GWP-654 keep list. `bin/` is now read-only during the turn. |

## 7. Real-program check on devbox (after the build; record it on the card)

1. **First**, Claude Code (the pinned version), outer box: does a Bash call work with `shell-snapshots/` and `plugins/` read-only and `CLAUDE_CODE_SHELL` set? Record stderr, and run `ls -A $CLAUDE_CONFIG_DIR` after one turn (the inventory: any entry not in table 2.2 gets a decision). If Bash calls are refused, apply 5.7.
2. Each runtime (Claude Code, Codex 0.163.0 and 0.180.0, opencode, Gemini), in the outer box: `git clone` and `git fetch` of a project remote over ssh, `git commit` (author = the runner's identity), `npm ci`, `pnpm install`, `npm run`/`pnpm run` of a script, and `docker build` through the gatekeeper (Claude Code and opencode).
3. Codex: start a turn, end it, resume with the thread id. The model must see the earlier turn. Record whether the thread-index state file was needed, and whether `features.shell_snapshot=false` is accepted under `--strict-config`.
4. pnpm 12: which env spelling it honours for `script-shell`/`node-options`.
5. Gemini 0.65: a turn with the read-only user `settings.json` runs without a settings write error.

## 8. Assumptions about GWP-654, checked against the landed code (`c9943df30`)

1. **Holds.** `resetBoxDir`, `KeepRule` and `KEEP_NOTHING` are in `box/config-dir.ts`; `HarnessBoxCli.keepState(resume)` exists and the launch calls `resetBoxDir(configDir, cli.keepState(input.resumeSessionId))`; `roDir = ${configDir}.ro` is emptied per start, passed to `command`, read-only through `plumbingReadPaths`, and removed in `onExit` and on a failed start; `command` returns `maskDirs`, and `HarnessSandboxInput.maskDirs` mounts a tmpfs after the writable binds. Note: GWP-658's `scopedVaults` block now follows `maskDirs` in `harnessMounts` and must stay last; `roOverlays` go between them.
2. **Holds.** Codex `keepState: () => KEEP_NOTHING`, `rmSync(codexHome)` in `command`, and `files: [codexHome]` at exit. GWP-654 also added `-c notify=[]`.
3. **Holds as stated, but its premise changed (revised).** `<roDir>/gemini-system.json` is written from `geminiBoxSystemSettings()` and `GEMINI_CLI_SYSTEM_SETTINGS_PATH` is set. But Gemini CLI 0.65 skips that file (its folder is not owned by root), and GWP-654 put the same pins in the user `home/.gemini/settings.json` as well. A merge only into the system file would therefore do nothing. Revised: the merged result goes into the user file (now a read-only overlay) and the system file (sections 2.6, 5.5, 5.8, tests 5, 6, 15, check 7.5).
4. **Holds.** opencode's `XDG_CONFIG_HOME` is `<roDir>/opencode-config` (read-only), now with the runner's `opencode/.gitignore` written first (GWP-654 `OPENCODE_CONFIG_GITIGNORE`). The tool pins do not override it.
5. **Holds.** Claude Code's box is unchanged by GWP-654 apart from `resetBoxConfigDir` being built on `resetBoxDir` (the only other change in `claude-code.ts` is GWP-658's `scopedVaults` for card shifts). The overlays are added after the final `writeBoxSettings`.
