# GWP-719: opencode: each session gets its own config folder, and no writable snapshot repository

Design for a security bug in `apps/runner`, opencode adapter (the rest of GWP-710, items 1 and 2). Gemini is out of scope (GWP-720).

**Basis.** The design was first written against a read-only checkout of `development` at `3cc747a7c` (2026-12-25), before GWP-710 landed. **Revision 1 (2026-12-25)** checks it against the landed code at `19e56b8b1` (GWP-710 commits `439bc4a7e` and `6a4399b1d`, and GWP-665's `61f6b0168` for the DevOps box). Section 5 gives the result per assumption. Everything that changed is marked **(rev 1)**. The opencode facts come from the 1.19.4 source (`packages/core/src/global.ts`, `packages/opencode/src/config/{paths,config}.ts`, `tool/registry.ts`, `snapshot/index.ts`). Each fact names its file. The builder checks every item marked *(verify)*.

## 1. The questions

1. Which config folders does opencode 1.19.4 read in a normal session? Which of them can another session of the same agent write, including while both run?
2. How does each session get its own config folder, while resume, sign-in, skills and global instructions keep working?
3. Does the product use opencode snapshots? If not, can `snapshot: false` be set?
4. Does the opencode DevOps box have the same gaps?

## 2. Findings

### 2.1 What opencode 1.19.4 reads at start

| Source | Path in 1.19.4 | What is loaded from it |
|---|---|---|
| `Global.Path.config` (`core/src/global.ts`: `xdgConfig/opencode`; `OPENCODE_CONFIG_DIR` overrides it in `make()`) | `$XDG_CONFIG_HOME/opencode` | The global `config.json`, `opencode.json`, `opencode.jsonc` and `config`. As in every config directory, also `command/`, `agent/`, `mode/` and `plugin/` (`config.ts`), and `skills/`. `{tool,tools}/*.{js,ts}` are imported into the opencode process **with no flag check** (`tool/registry.ts`, `Glob.scanSync("{tool,tools}/*.{js,ts}")`). |
| `ConfigPaths.directories` (`config/paths.ts`) | `Global.Path.config`; the project's `.opencode` folders (skipped with `OPENCODE_DISABLE_PROJECT_CONFIG`); **`Global.Path.home/.opencode`, always**; `OPENCODE_CONFIG_DIR` when set | Each directory is loaded as in the row above. `opencode.json` is read only from `.opencode` folders and from `OPENCODE_CONFIG_DIR`. |
| `Global.Path.home` | `OPENCODE_TEST_HOME` if set, else `os.homedir()` (`$HOME`) | The `.opencode` folder above. |
| Each config directory, at start (`config.ts`) | | `ensureGitignore(dir)` writes `.gitignore` when it is missing. It ignores only `PermissionDenied`; any other error stops opencode (`orDie`). It also starts a **background** `npm install @opencode-ai/plugin` in the folder. If that install fails, opencode only logs a warning. |
| `Global.Path.bin` = `$XDG_CACHE_HOME/opencode/bin` | | Added to `which()`'s PATH (GWP-710 §5). A planted `rg` is run by the grep tool directly, not through the shell shim. Provider packages installed into the cache are imported into the process. |
| `Global.Path.data` = `$XDG_DATA_HOME/opencode` | | `opencode.db` (sessions, so resume needs it). `auth.json` (an entry of `type: "wellknown"` makes opencode fetch `<url>/.well-known/opencode` as the **lowest config layer**). `snapshot/`, `repos/` (only for configured `references`), `log/`. **(rev 1)** `bin/`: GWP-710 and GWP-665 treat `<data>/opencode/bin` as a folder opencode runs its own tools from, such as ripgrep (`resetOpencodeHome` comment; the DevOps box binds it read-only, `opencode.ts:1147`). |
| Layer order (`config.ts`; later wins) | | The well-known remote, the global files, `OPENCODE_CONFIG`, the project files, the `.opencode` dirs, **`OPENCODE_CONFIG_CONTENT`**, the active org account's config, the managed config. Merging is `mergeDeep`, so a higher `mcp: {}` does not remove a lower layer's `mcp.evil`. `plugin` entries add up across layers (`mergePluginOrigins`). |

### 2.2 The runner today (`opencode.ts` at `19e56b8b1`, GWP-710 landed) **(rev 1)**

- `ohome = opencodeHomeOf(sandbox) = agents/<id>/opencode` (line 150) is shared by **every** session of the agent. `buildOpencodeCommand` sets `XDG_CONFIG_HOME=<ohome>/config`, `XDG_DATA_HOME=<ohome>/data`, `XDG_CACHE_HOME=<ohome>/cache` and `XDG_STATE_HOME=<ohome>/state`.
- The box (`runIn`, line 943) has `writable: [ohome]` (line 960). `HOME` is the agent's home (`input.sandbox.home`), which `harnessMounts` binds writable. Two folders are bound read-only: `ohome/aom-sessions` and the session's own folder `own.dir` (GWP-77) (lines 972-974).
- **GWP-710's start reset** is `resetOpencodeHome(ohome, home)` (lines 186-192), called in `run()` at line 832. The call is synchronous and comes before any `await`. It does four things:
  - it removes the `OPENCODE_CONFIG_LOADED` names (lines 161-177: tool, tools, plugin(s), command, agent, mode, the config files, package files, `node_modules`) from `<ohome>/config/opencode`, and keeps other entries;
  - it **removes `$HOME/.opencode` itself** (`rmSync`, line 189);
  - it empties `<ohome>/cache/opencode/bin`;
  - it empties `<ohome>/data/opencode/bin`.

  **There is no per-ohome lock.**
- Skills are leased into the **shared** `<ohome>/config/opencode/skills` (`leaseSkills`, line 849). The instructions are already per session (`<own.dir>/AGENTS.md`, named in `instructions`). `runIn` still removes `confDir/skill` and `confDir/AGENTS.md` (lines 885-887).
- The inline config of a normal session sets no `snapshot`, `mcp`, `plugin`, `formatter` or `lsp` key. Only the DevOps box sets them (`opencodeBoxPins`, line 498). A search for `snapshot` in `apps/runner/src/adapters/opencode.ts` finds only `opencodeBoxPins` and the keep-state comment.

**The gap.** All of these are writable in session A's box:
- `<ohome>/config/opencode/tool/x.ts` and `$HOME/.opencode/tool/x.ts`;
- `<ohome>/cache/opencode/bin/rg`;
- **(rev 1)** `<ohome>/data/opencode/bin/rg`;
- `data/opencode/auth.json` (a well-known remote config can add `mcp` servers, which `OPENCODE_CONFIG_CONTENT` cannot remove).

Session B starts at the same time, or later. It imports or runs what A planted, outside the shell rules. GWP-710's reset closes only the sequential case: A can write after B's reset and before B's opencode reads the folder. **(rev 1)** A second problem: GWP-710 removes `$HOME/.opencode` with `rmSync`. Once this design binds that folder read-only in every box, the folder is a mount point in every live box, and removing it on the host detaches it there. This card therefore replaces the removal with an empty-in-place step (§4.2).

### 2.3 Snapshots: the product does not use them (evidence for the card comment)

- opencode keeps snapshots only when `snapshot !== false`. `Snapshot.enabled()` is false unless the project is a git repository and `cfg.snapshot !== false`, and `track()` returns nothing when snapshots are off. The repository is `<data>/snapshot/<project id>/<hash of worktree>`. opencode runs `git --git-dir <it>` there with no `-c core.fsmonitor=…` and no `core.hooksPath` override (`snapshot/index.ts`). A `core.fsmonitor` or hook planted in that repository's `config` therefore runs.
- Snapshots serve opencode's undo/redo, revert and the per-step diff (`patch` parts, `session.diff`). The runner uses none of them:
  - it only runs `opencode run --format json` headless (`buildOpencodeCommand`). It never starts `opencode serve` and never calls a revert, undo or diff API;
  - `opencode-stream-parser.ts` reads `step_start`, `text`, `reasoning`, `tool_use`, `step_finish` and `error`. It ignores the snapshot hash and the `patch` parts (`patch` there is the name of the edit *tool*);
  - every diff the product shows (card diff, approval diff, review) comes from the worktree's own git, not from opencode;
  - `apps/server` and `apps/web` have no opencode session API. "opencode" appears there only in runtime pickers, help text and offers;
  - the DevOps box has run with `snapshot: false` since GWP-654 and lost no function.
- **Result: set `snapshot: false` in every normal session's inline config.** Leftover `snapshot/` folders are removed at start.

### 2.4 The DevOps box of opencode (`boxCli`, `box/harness-devops-box.ts`, `box/config-dir.ts`)

| Check | Finding | Gap? |
|---|---|---|
| Config folder shared between sessions | The config dir is `agents/<id>/config/<level>/<requestId>` (`boxConfigDir`): one per request and box level, and `chat-<chatId>` for a chat. It is reset at every start (`resetBoxDir` plus `opencodeBoxKeepState`, which keeps only `opencode.db` on resume). `XDG_CONFIG_HOME` is the runner's read-only `<configDir>.ro/opencode-config`, which holds only `.gitignore`. A box binds only its own config dir. | No |
| `$HOME/.opencode` | `HOME = <configDir>/home`, reset at every start. Only that request's box can write it, and only for the running turn. | No |
| `data/opencode/bin` **(rev 1)** | GWP-665 binds it read-only over itself for the turn (`roOverlay`, line 1147). The config-dir reset empties it at the next start. | No |
| Snapshots | `snapshot: false` (`opencodeBoxPins`), which the gate in §2.3 makes effective. | No |
| Pins without effect | `mcp: {}` and `plugin: []` **remove nothing** from a lower layer: the merge is deep and plugins add up. They are safe only because the lower layers are empty at every start (read-only global folder, reset home and data, no `auth.json`) and because `OPENCODE_PURE` skips plugins. `formatter: false`, `lsp: false`, `snapshot: false` and `shell` do hold. | Not a hole, but the comment (lines 492-496) misleads. Fix: correct the comment, and add a test that the lower layers are empty. |
| Two boxes at once | Different request ids give different dirs. Two starts of the **same** request and level at once are not expected: a request runs one shift, and chat turns are serial *(verify that a guard exists)*. | No |

**Result: no code gap in the box. Fix the comment and add tests (§4.6). GWP-710 did not touch `boxCli`; the `roOverlays` entry comes from GWP-665 and stays as it is.**

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | Keep the shared `XDG_CONFIG_HOME` and make it read-only. | Rejected. The card's constraint forbids it, and skills and instructions would still be shared. |
| B | Reset only (GWP-710). | Rejected as the only fix: it closes the sequential case only (§2.2). |
| **C** | **Give each session its own `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` in a writable sub-folder of its own folder. Make `$HOME/.opencode`, `data/opencode/auth.json` and (rev 1) `data/opencode/bin` runner-owned and read-only in every box. Set `snapshot: false`. Data and state stay shared.** | **Chosen.** It uses only existing sandbox fields (`writable`, `readonly`) on Linux and macOS. Each session writes only its own folder, and nothing another session reads is writable. |
| D | Set `OPENCODE_TEST_HOME=<per-session>` instead of a read-only `$HOME/.opencode`. | Fallback only. It is a test variable, and it also moves `~` in opencode's own path handling. |
| E | Bind a per-session folder **over** `$HOME/.opencode` (Linux). | Fallback only. It needs a src ≠ dest mount; the `fileBinds` that GWP-698 and GWP-710 added for Gemini are file binds and are not used for opencode. It has no macOS equivalent. |
| F | Give each session its own `XDG_DATA_HOME`. | Rejected. Resume needs the shared `opencode.db` (SQLite with WAL), which cannot be linked or copied safely while sessions run at the same time. |

**Why a read-only `$HOME/.opencode` is not the read-only config folder the constraint forbids.** The constraint is about the folder opencode needs to write at start: the session's config folder (`XDG_CONFIG_HOME`), which stays writable. `$HOME/.opencode` is a second config folder that every session reads and none needs. opencode writes only two things there at start:
- `.gitignore`. The runner writes it first, with opencode's own content, so opencode skips the write.
- A background `npm install`. If it fails, opencode only logs a warning.

GWP-654 already runs this pattern for the DevOps box's global config folder (`opencode.ts:1136-1141`, `OPENCODE_CONFIG_GITIGNORE`). If the devbox run shows opencode stopping on it, fall back to E on Linux and D on macOS, and say so on the card.

## 4. Design

### 4.1 Layout per session

```
agents/<id>/opencode/                      ohome: writable bind (as today)
  data/opencode/opencode.db                shared session store (resume), writable
  data/opencode/auth.json                  runner-owned "{}": read-only in every box  (NEW)
  data/opencode/bin/                       runner-owned, empty: read-only in every box (NEW, rev 1)
  state/                                   shared, writable (model.json, kv, locks: no code) (verify)
  aom-sessions/                            read-only in every box (as today)
    <key>/                                 own.dir: read-only in its box (as today)
      AGENTS.md                            the session's instructions (as today)
      skills.json                          lease manifest (as today)
      xdg/                                 NEW: writable bind, in THIS session's box only
        config/opencode/                   XDG_CONFIG_HOME = <own>/xdg/config
          skills/<name>/SKILL.md           the session's granted skills
        cache/                             XDG_CACHE_HOME = <own>/xdg/cache
  config/, cache/                          legacy shared folders: removed at start, no longer read
agents/<id>/home/.opencode/                runner-owned: only ".gitignore"; read-only in every box (NEW)
```

The mounts are sorted parents first, longest path last (`harness-sandbox.ts:248`, unchanged by GWP-698/710; on macOS `macos-profile.ts`, where the last rule wins). The result:
- `ohome` is writable;
- `aom-sessions`, `own.dir`, `data/opencode/bin` and `auth.json` are read-only;
- `own.dir/xdg` is writable.

A sibling session's `xdg` lies under the read-only `aom-sessions`. That holds even when the sibling is created after this box started, because a bind shows new entries.

### 4.2 `opencode.ts` changes

1. **Helpers (exported, pure):**
   ```ts
   /** GWP-719: the session's own XDG folders, inside its own session folder. */
   export function opencodeSessionDirs(ownDir: string) {
     const xdg = join(ownDir, 'xdg');
     return { xdg, configHome: join(xdg, 'config'), confDir: join(xdg, 'config', 'opencode'), cacheHome: join(xdg, 'cache') };
   }
   /** GWP-719: the config folders opencode 1.19.4 reads for an environment (config/paths.ts), for tests and the doctor. */
   export function opencodeConfigDirs(env: Record<string, string | undefined>): string[]
   //  -> [XDG_CONFIG_HOME/opencode (or $HOME/.config/opencode), (OPENCODE_TEST_HOME ?? HOME)/.opencode, OPENCODE_CONFIG_DIR?]
   export const OPENCODE_AUTH_STANDIN = '{}\n';
   ```
2. **`OpencodeCommandInput`** gains `cacheHome?: string`. `buildOpencodeCommand` uses `XDG_CACHE_HOME: i.cacheHome ?? join(i.ohome, 'cache')`. The defaults stay, so `boxCli`'s argv and env stay byte-identical (the box passes `configHome` only).
3. **`run()`** **(rev 1: replaces GWP-710's `resetOpencodeHome`; no lock)**:
   - Keep the `mkdirSync` of `data` and `state`. Drop `config`, `cache` and `confDir` from that loop.
   - `openSessionDir` (as today), then `mkdirSync(<own>/xdg/config/opencode, recursive, 0o700)` and `mkdirSync(<own>/xdg/cache)`. `own.dir` is new and random, so the folder starts empty.
   - Replace `resetOpencodeHome(ohome, home)` with **`prepareOpencodeHome(ohome, home)`**, at the same place or just after `openSessionDir`. Keep it **fully synchronous, with no `await` before it in `run()`**. Then two `run()` calls in the runner process cannot interleave, and no lock is needed (GWP-710 relies on the same rule; say so in a comment). If the builder ever has to put an `await` before it, add a per-ohome lock first (a `Map<string, Promise>` chain like `withAuthLock`). `prepareOpencodeHome` does the following:
     - removes the legacy shared `<ohome>/config` and `<ohome>/cache` whole (`rmSync` recursive). No session reads them any more. This replaces GWP-710's name-list removal from `config/opencode` and its emptying of `cache/opencode/bin`;
     - removes `<ohome>/data/opencode/snapshot` (unused with `snapshot: false`);
     - **(rev 1)** makes `<ohome>/data/opencode/bin` a runner-owned empty folder. If the path is a link or not a directory, it removes it and runs `mkdir 0o700`. Otherwise it empties it in place: `resetBoxDir(…, KEEP_NOTHING)`, as GWP-710 does, which never removes the folder itself. It is read-only in every box (item 4), so it is a mount point in live boxes. **Never remove or rename the folder itself**;
     - `ensureRunnerFile(<ohome>/data/opencode/auth.json, OPENCODE_AUTH_STANDIN)`: if the path is a link or not a regular file, it removes it. If the content differs, it **truncates and writes in place** (never renames: the file is a mount point in live boxes);
     - **(rev 1, replaces GWP-710's `rmSync($HOME/.opencode)`)** `<home>/.opencode`: if it is a link or not a directory, remove it and `mkdir 0o700`. Remove every entry except a regular file `.gitignore`; this covers every `OPENCODE_CONFIG_LOADED` name. Write `.gitignore` = `OPENCODE_CONFIG_GITIGNORE` in place if it differs. **Never remove or rename the folder itself.**

     Remove `resetOpencodeHome` and `OPENCODE_CONFIG_LOADED` if nothing else uses them; today only `run()` and its tests do. Moving the list into `prepareOpencodeHome`'s doc comment is also fine.
   - `leaseSkills({ destRoot: <confDir>/skills, trustedRoot: ohome, sessionsRoot: [], ownDir: own.dir, … })`, with `confDir` the session's (`opencodeSessionDirs(own.dir).confDir`). An empty `sessionsRoot` means there is no other holder, so every granted skill is written and none is refused. No change to `live-skills.ts`: its type is `string | readonly string[]` (`live-skills.ts:99`), so `[]` is accepted. `release()` then prunes the whole per-session `skills/`, which goes with the session folder anyway.
4. **`runIn()`**:
   - Drop the two `rmSync(join(confDir, …))` lines (885-887). The per-session folder is fresh. `confDir` is now the session's.
   - `buildOpencodeCommand({ …, ohome, configHome, cacheHome })`.
   - Inline config: add `snapshot: false`, with a comment that cites §2.3.
   - `sandbox.writable: [ohome, xdg]`.
   - Add these to `sandbox.readonly`, after the existing entries: `join(home, '.opencode')`, `<ohome>/data/opencode/auth.json` and **(rev 1)** `<ohome>/data/opencode/bin`. Keep `join(ohome, AOM_SESSIONS_DIR)` and `own.dir`.
   - The macOS launch uses the same `launch` object, so nothing else changes there.
5. **Header comment (lines 116-131) and the `opencodeHomeOf` doc:** say that the XDG config and cache folders are per session, while data and state are shared by the agent's sessions, and give the reasons. The global instructions and skills line (130) names the per-session folder.
6. **`opencodeBoxPins` comment (lines 492-496):** name the keys that hold (`snapshot`, `formatter`, `lsp`, `shell`). Say that `mcp: {}` and `plugin: []` remove nothing from a lower layer, and that the box is safe because its lower layers are empty at every start and because of `OPENCODE_PURE`. Do not change the values.

### 4.3 Data model, API, other files

- There is no change to stored data and no protocol or API change.
- `docs/RUNNER.md`, "opencode runtime" section, and the parity-table row "Private `HOME` and config": rewrite the XDG sentence and GWP-710's opencode reset sentence. Describe:
  - the per-session config and cache;
  - the shared data and state;
  - the read-only `$HOME/.opencode`, `auth.json` and `data/opencode/bin`;
  - `snapshot: false`;
  - the warning to expect when opencode's background plugin install into the read-only `$HOME/.opencode` fails.
- Commit this report at `docs/investigations/GWP-719-opencode-each-session-gets-its-own-config-folder-a.md`.
- **No change** to `harness-sandbox.ts`, `macos-*.ts`, `live-skills.ts`, `box/config-dir.ts` or `box/harness-devops-box.ts`.

### 4.4 What keeps working

| Feature | Why it still works |
|---|---|
| Resume | `XDG_DATA_HOME` stays `<ohome>/data` (`opencode.db`), and the argv `--session <id>` is unchanged. |
| Sign-in (model keys) | The keys stay in the proxy, and the provider section is in `OPENCODE_CONFIG_CONTENT`, unchanged. opencode's `auth.json` is not used for providers today. The runner's `{}` only takes away the well-known remote config. |
| Skills | Written into the session's own `skills/` at every start, including a resume. |
| Global instructions | `<own>/AGENTS.md`, first in `instructions` (unchanged). The repository's `AGENTS.md` is added by path (unchanged). |
| Concurrent sessions | Each session writes only its own `xdg/`. Two leases no longer share a folder, so the "different content" refusal cannot happen any more. This is an improvement. |

### 4.5 Risks

- **opencode stops on the read-only `$HOME/.opencode` or `auth.json`**, with an error other than `PermissionDenied`. The DevOps box proves the folder case, and the devbox run checks both (stderr). Fallbacks: §3 E or D for the folder; for `auth.json`, drop the read-only bind and rely on the rewrite at start.
- **(rev 1) A read-only `data/opencode/bin`.** If `rg` is not on the host PATH and opencode 1.19.4 downloads it into that folder, the download fails in every normal session, and the grep tool falls back or fails. The DevOps box has accepted the same behaviour since GWP-665. *(verify on devbox, with and without `rg` on PATH, which folder the download goes to: if it is `<cache>/opencode/bin`, it now lands in the per-session cache and works.)* Do not weaken the bind to fix a missing `rg`. Note the result on the card.
- **Per-session cache cost.** Two things that persist in the shared cache today now run once per session:
  - opencode downloads `rg` into the session's cache at every start, if the download goes there and `rg` is not on PATH (see above);
  - the background `@opencode-ai/plugin` install runs in each new config folder.

  Both go through the egress proxy. In a CEO read box (`noShellHosts`) both fail with only a warning. *(verify on devbox that a session with the `openai-compatible` provider starts with no network install: 1.19.4 is expected to bundle `@ai-sdk/openai-compatible`. If it does not, note the extra start time on the card.)*
- **Mount points.** A host-side rename or remove of `$HOME/.opencode`, `auth.json` or `data/opencode/bin` detaches it in live boxes. §4.2 writes and empties them only in place. **(rev 1)** This is why GWP-710's `rmSync($HOME/.opencode)` must go.
- **Residuals, not in this card (backlog):**
  - `opencode.db` stays shared and writable. An account row planted there could make opencode fetch an "org account config", the layer above `OPENCODE_CONFIG_CONTENT`. Today only the egress allow-list stops it, because the account hosts are not on it.
  - Normal sessions do not turn off opencode's formatters and LSP servers (the box does), and those start programs directly, not through the shell shim.

### 4.6 Tests (AC mapping)

New helper `test/helpers/opencode-reach.ts`:
- `configDirsOf(launch)` = `opencodeConfigDirs(launch.cmd.env)` plus `$HOME/.config/opencode`;
- `writableIn(sandbox, path)`: finds the deepest `harnessMounts(sandbox)` entry whose `dest` contains `path`; the path is writable if and only if that entry's kind is `bind`.

| AC | Test (`opencode-adapter.test.ts` unless named) |
|---|---|
| 1. Two concurrent sessions: A's tool files are not in B's config folders | Start shift A with the fake binary waiting on a release file, then start chat B while A waits.<br>**(a) Model check:** for every folder in `configDirsOf(B)`, `writableIn(A.sandbox, dir)` is false unless the folder is under A's own `xdg`; the reverse holds too. `$HOME/.opencode` is in both lists and is read-only in both. **(rev 1)** `<ohome>/data/opencode/bin` and `auth.json` are read-only in both.<br>**(b) Real bubblewrap** (skip when `bwrap` is missing, as the existing real-bwrap test does): run `sh` with A's bwrap args. Write `tool/x.js` and `tools/x.ts` into every folder in `configDirsOf(A)`, into `$HOME/.config/opencode`, and into `$OPENCODE_CONFIG_DIR` if set; also write `rg` into `data/opencode/bin`. The write into A's own config folder succeeds, which proves the test is live. On the host, none of these files exist in any folder of `configDirsOf(B)` or in `data/opencode/bin`. Also check that `mv $HOME/.opencode x` and `rm $HOME/.opencode/.gitignore` fail in A's box. |
| 2. The config folder is inside the session folder and differs per session | `A.env.XDG_CONFIG_HOME` starts with `<ohome>/aom-sessions/<keyA>/`, and the same holds for B; the two differ. The same holds for `XDG_CACHE_HOME`. `XDG_DATA_HOME` is the shared `<ohome>/data` for both. `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG` and `OPENCODE_TEST_HOME` are absent. |
| 3. `snapshot: false` | `OPENCODE_CONFIG_CONTENT.snapshot === false` for a shift, a chat, a CEO shift, the CEO read box and the macOS launch. A planted `<ohome>/data/opencode/snapshot/x/config` is gone after the next start. |
| 4. Card comment on snapshots | §2.3, posted on the card. |
| 5. Resume, sign-in, skills, instructions | Start with `resumeSessionId: 'ses_…'` and skills `a` and `b`. The fake binary sees: `--session`; skills `['a','b']` in its own `XDG_CONFIG_HOME/opencode/skills`; the instructions text; the routes and stand-in keys, unchanged; a shared `XDG_DATA_HOME`. A planted `<ohome>/data/opencode/opencode.db` is untouched. |
| Planted shared content (GWP-710 intent kept) **(rev 1: rewrite GWP-710's describe block at lines 1471-1542)** | Test 1477: keep the planted list. After the start:<br>• the legacy `<ohome>/config` and `<ohome>/cache` are gone whole, so the `keep-me.txt` assertion becomes "gone" and the `cache/opencode/bin` exists assertion is dropped;<br>• `$HOME/.opencode` is a real folder holding only `.gitignore` with `OPENCODE_CONFIG_GITIGNORE`;<br>• `data/opencode/bin` exists and is empty;<br>• `auth.json` is `{}` (also plant one with a well-known entry).<br>Test 1522 (the reset alone) calls `prepareOpencodeHome` and keeps its intent: missing folders are fine, links are removed and never followed (also `$HOME/.opencode`, `data/opencode/bin` and `auth.json` as links), and the link target survives.<br>New: a live session's `$HOME/.opencode`, `data/opencode/bin` and `auth.json` keep their inode across a second start (no rename). |
| 6. DevOps box (`opencode-devops-box.test.ts`) | (a) In the box config dir, plant `home/.opencode/tool/x.ts`, `home/.opencode/opencode.json` (with `mcp`), `opencode/data/opencode/auth.json`, `opencode/cache/opencode/bin/rg` and `opencode/data/opencode/snapshot/`. Then do a resumed start of the same request: only `opencode.db` is left, and the read-only config folder holds only `.gitignore`.<br>(b) The box config has `snapshot === false`, and `formatter` and `lsp` false.<br>(c) Two requests of one agent get different config dirs, and neither box's mounts make the other's writable (`writableIn`).<br>(d) The `boxCli` command env, argv and `roOverlays` are byte-identical to `19e56b8b1` (a snapshot). |
| 7. Regression | Update only these, on purpose, and keep their intent:<br>• the existing assertions on `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and the writable list (now `[ohome, xdg]`) and readonly list;<br>• the shared-skills tests (each session now sees exactly its own grant, and the chat's `same` skill gets its own content);<br>• the GWP-710 block above.<br>Find them with `grep -n "XDG_CONFIG_HOME\|writable\|skills" test/opencode-adapter.test.ts`; the old line numbers have moved.<br>Run `opencode-adapter`, `opencode-devops-box`, `opencode-devops-runner`, `live-skills`, `claude-session-settings` (sweep), `box-config-reset`, `harness-devops-box`, `harness-sandbox`, `gemini-adapter` and `codex-adapter` (GWP-654/698/710), then the full `apps/runner` unit suite. `opencode-real` and the other `*-real` suites stay for the devbox. |
| 8. Devbox, real opencode 1.19.4 (non-blocking) | Run two sessions of one agent at once. A writes `tool/x.ts`, which touches a marker, into every folder it can reach; B never runs it. No `snapshot/` folder appears under data. stderr shows no EROFS stop, only the plugin-install warning for `$HOME/.opencode`. Note the grep tool and the start time with and without `rg` on PATH (§4.5). |

## 5. Assumptions about GWP-710: checked against the landed code (rev 1)

| # | Assumption | Result at `19e56b8b1` | What changes |
|---|---|---|---|
| A1 | GWP-710 adds `resetOpencodeHome(ohome, home)` at the start of `OpencodeAdapter.run`, under a per-ohome in-process lock. | **Partly wrong.** `resetOpencodeHome` is there (line 832), but there is **no lock**. It is synchronous, and no `await` comes before it in `run()`. | `prepareOpencodeHome` replaces it at the same place and stays fully synchronous, so it needs no lock (§4.2 item 3). Add a lock only if an `await` ever comes before it. |
| A2 | GWP-710's reset removes `$HOME/.opencode`, resets `<ohome>/config/opencode` with a keep list and empties `<ohome>/cache/opencode/bin`. | **Partly wrong.** It removes `$HOME/.opencode` (`rmSync`, as assumed). In `config/opencode` it removes a *list of loaded names* (`OPENCODE_CONFIG_LOADED`) instead of keeping a list. It empties `cache/opencode/bin`, **and it also empties `<ohome>/data/opencode/bin`**, a shared writable folder of programs opencode runs. The original design missed that folder. | This card replaces the reset (§4.2 item 3): the legacy config and cache are removed whole, and `$HOME/.opencode` is emptied in place instead of removed. **New:** `data/opencode/bin` becomes runner-owned, emptied in place and read-only in every box, closing its concurrent-plant gap the same way. GWP-710's opencode tests change their assertions and keep their intent (§4.6). |
| A3 | GWP-710 does not change `boxCli`, `opencodeBoxPins`, `harness-devops-box.ts` or `config-dir.ts` for opencode. | **Holds.** GWP-710's two commits touch only `resetOpencodeHome`, the list and the `run()` call. The `roOverlays` in `boxCli` (instructions, `data/opencode/bin`) come from GWP-665 (`61f6b0168`). | None. The byte-identical `boxCli` test compares against `19e56b8b1`, `roOverlays` included. |
| A4 | No new harness-sandbox mount kind is needed. GWP-698/710 `fileBinds` are not used for opencode. | **Holds.** `fileBinds` exist (`harness-sandbox.ts:117`, used only by `gemini.ts`). Bind order is still parents first, longest last (`harness-sandbox.ts:248`). | None. |
