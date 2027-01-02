# GWP-917: keep the sign-in folder of a removed AI account hidden from agents

Design for the open R6 of the GWP-843 design (backlog item addc1db1). Scope: `apps/runner` only, base `release/guildwise2.0`.

## 1. The question

The runner hides the owner's AI sign-in folders from every shift, but it builds that list only from the accounts registered
*now*. When a Claude Code, Codex or Gemini CLI account with a folder of its own is removed, the folder and any sign-in in it stay
on disk, and the folder drops off the list. How do we keep every folder that was ever an account folder on this computer hidden,
across restart and update, for all three tools, on Linux, on macOS and in the DevOps guard, without hiding the owner's home or
other work?

## 2. Findings (code as of 0cc58a535)

### 2.1 The one list and its consumers

- `src/devops/home-secrets.ts`: `setOwnerSignInDirs(provider)` stores one module-level closure. `ownerSignInDirs(own)` calls it,
  resolves the paths, removes duplicates and drops any entry that covers one of `own` (the session's own folders). A provider that
  throws returns `[]`.
- `src/runner.ts:1348`: the provider is
  `claudeAccounts.list().configDir` + `codexAccounts.list().folder` + `geminiAccounts.list().folder`. Each `list()` calls
  `refresh()`, which reads `config.json` again and **deletes** an account that is no longer in it
  (`claude-accounts.ts:509-510`, `login-accounts.ts:377`). So the folder leaves the list as soon as the configuration loses it,
  whatever removed it (CLI, web, a hand edit, or a switch to a token source).
- Every consumer reads that one function, so one change in `home-secrets.ts` reaches all of them:
  - Claude sandbox deny lists: `claude-policy.ts:280 homeSecretsOf` (`extra: ownerSignInDirs(own)`), also used by
    `runs/sandbox.ts maskedPaths/bwrapSetup`, `read-repos.ts forbiddenReadPath`, `sandbox/harness-sandbox.ts`, the Codex, Gemini
    and opencode adapters.
  - macOS: `box/macos-launch.ts:187 macHiddenReads`, `:205 macDevopsHiddenReads`.
  - DevOps guard: `box/devops-launch.ts:343` (`signInDirs: [...ownerSignInDirs()]`), read by `devops/guard.ts:10145/10178`.
  - Login copies: `adapters/login-copies.ts` uses `ownerSignInDirs()` as the default `protect` list (folders it never touches).

### 2.2 How big the real gap is

- Default account folders are already safe after removal: `HOME_SECRET_ENTRIES` has the globs `.claude-gw-*`, `.codex-gw-*`,
  `.gemini-gw-*`, and every consumer expands them (Claude rules, Seatbelt regex, guard `isHomeSecretPath`).
- The gap is every folder **not** under those globs:
  1. a Claude account with an owner-chosen `configDir` (`aom-runner accounts add <key> --config-dir <dir>`);
  2. a Codex / Gemini named account with an owner-chosen `loginDir`;
  3. a Codex / Gemini **main** login folder moved with `runtimes.<rt>.loginDir` and later moved back or changed;
  4. a Claude account switched to `source: 'token'` (`setAccountSource`): `ClaudeAccount.configDir` becomes `undefined`, so its
     folder leaves the list although the account is still registered (`claude-accounts.ts:160-164`). This is a removal path the card
     did not name.
- **Multi-pairing hosts** (`host.ts startOne`): every `Runner` calls `setOwnerSignInDirs`, and the last one wins. On a computer with
  two pairings only the last pairing's accounts are hidden, for the shifts of *both* pairings. The remembered list would have the
  same fault if it were a single slot, so the design keys the list per pairing (section 4.3).

### 2.3 Where the store can live

- `paths.secrets` (`<dataDir>/secrets`, mode 0700) already holds the runner's keys and tokens, and is hidden everywhere:
  `RUNNER_PRIVATE` has `'secrets'` (Claude sandbox read and write deny, `claude-policy.ts:363/579/809/1013`), the runs sandbox masks
  the whole `runnerRoot` (`runs/sandbox.ts:104`), the harness sandbox never mounts the data dir, the DevOps guard has
  `secretRoots: ['secrets','keys','config.json']` (`devops-launch.ts:341`), and `macHiddenReads` hides the whole root. The CLI and the
  runner already use it to talk to each other (`touchRecheck(paths.secrets)`).
- The macOS DevOps profile is `deny default` with explicit `readPaths`. The builder must confirm no DevOps launch puts `<root>` or
  `<root>/secrets` in `readPaths` (they come from `sb.readonly` / `sb.readDirs`). If one does, add `<root>/secrets` to that
  profile's `hiddenReads` (see 4.6).
- Adding the store file itself to `ownerSignInDirs()` was considered and **rejected**: bwrap (`runs/sandbox.ts`,
  `harness-sandbox.ts`) would then be asked to bind `/dev/null` over a file inside a masked or unmounted folder. On a read-only
  root that fails with "Can't create file ... Read-only file system" and would stop every shift.

### 2.4 Back-fill sources the runner owns

| Source | What it gives | Gives custom folders? |
| --- | --- | --- |
| `config.json` now (all three runtimes, token entries that still carry `configDir`, the main `loginDir`s) | live folders | yes |
| `claude-accounts-state.json`, `codex-accounts-state.json`, `gemini-accounts-state.json` (keys only, `paths.root`) | keys, so default folders | no (the globs already cover them) |
| `<paths.agents>/<id>/<runtime>-acct-<key>` (the runner's per-agent copy folders, see `sweepUnregisteredCopies`) | keys, so default folders | no |
| The runner's marked alias block `# >>> guildwise claude accounts >>>` in `~/.bashrc`, `~/.bash_aliases`, `~/.zshrc`, `~/.profile` (written by `addAlias`; `unregisterAccount` keeps it, "never deletes the folder or the alias") | `alias claude-gw-<key>='CLAUDE_CONFIG_DIR=<dir> claude'` | **yes, for Claude** |

There is no config backup and no other record of a removed custom Codex or Gemini `loginDir`, and the owner marker
(`.aom-runner-owned`) can only be found by scanning owner folders, which the card forbids. So a custom Codex or Gemini folder
removed **before** this change cannot be recovered (residual risk R1, section 7). From this change on, every folder is recorded
while it is registered.

## 3. Options compared

| | A. Record only at the removal call sites | B. Observe everything the runner sees + record at the write sites + back-fill (recommended) | C. Record inside `saveConfig` |
| --- | --- | --- | --- |
| Catches CLI / web removal | yes | yes | yes |
| Catches a hand edit of config.json, a token switch, a moved main `loginDir` | no | yes (the registry `refresh` hook and the provider see the folder while it is registered) | yes |
| Catches a folder added and removed while the runner was stopped | only if that path records | yes when the CLI did it (write-site recording) | yes |
| Layering | many call sites | one store module plus small hooks | `config.ts` (a leaf) would import the account and path logic; cycles |
| Risk | misses paths (the token switch was already missed by the planning) | low, only widens | medium |

**Recommendation: B.**

## 4. Design

### 4.1 New module `src/devops/sign-in-memory.ts` (the store)

This module has no dependency on adapters: only `node:fs`, `node:path` and `home-secrets.ts` (it needs `tooBroad`, which must be
exported).

```ts
export type SignInTool = 'claude' | 'codex' | 'gemini';
export interface RememberedFolder { path: string; tool: SignInTool | 'unknown' }

export const SIGN_IN_MEMORY_FILE = 'sign-in-folders.json';          // lives in paths.secrets
export const signInMemoryFile = (secretsDir: string) => join(secretsDir, SIGN_IN_MEMORY_FILE);

/** The login files of a tool: what is hidden when the folder itself is too broad to hide whole. */
export const SIGN_IN_FILES: Record<SignInTool, string[]> = {
  claude: ['.credentials.json', '.claude.json'],
  codex: ['auth.json'],
  gemini: ['oauth_creds.json', 'google_accounts.json', 'gemini-credentials.json'],
};  // 'unknown' -> the union of all three

export function readSignInMemory(file): { folders: RememberedFolder[]; problem?: 'missing'|'empty'|'damaged'|'unreadable' };
export function writeSignInMemory(file, folders): void;      // merge with disk, tmp + rename, 0600, mkdir 0700
export function recordSignInFolders(file, folders): boolean;  // read, union, write only if something is new

export class SignInMemory {
  constructor(o: { file: string; home: string; openRoots: () => string[]; log?: (warn: string) => void });
  /** Start: read (fail safe), merge `seed` (live + back-fill), rewrite a valid file when it was bad or something is new. */
  load(seed: RememberedFolder[]): void;
  /** Adds folders (in memory, then on disk when new). Sync, never throws. */
  record(folders: RememberedFolder[]): void;
  /** What to hide for the remembered folders that are not `live`: see 4.4. Reloads the file first when its mtime changed. */
  targets(live: readonly string[]): string[];
}
```

**File format** (versioned and forward-tolerant; folder paths and the tool name only, no account key, no timestamps, no content):

```json
{ "version": 1, "folders": [ { "path": "/home/u/work/claude-b", "tool": "claude" } ] }
```

- **Read:** the file must be JSON with a `folders` array. Each entry is kept when `path` is a string, absolute, already normalised
  (`resolve(p) === p`), shorter than 4096 characters and free of NUL and newline. An unknown `tool` becomes `'unknown'`. Unknown
  top-level keys, unknown entry keys and a higher `version` are ignored, not refused, so a downgrade still reads what it can. Bad
  entries are skipped one by one, so one bad entry does not lose the rest.
- **Write:** `version: 1`, the entries sorted and without duplicates, and only `path` and `tool`. Before writing, the file is read
  again and the two sets are merged, so a CLI process and the runner never drop each other's entries (the race window is only
  between that read and the rename). The file is written to `<file>.<pid>.tmp` with mode 0600 and renamed, as `saveConfig` and the
  registries do; the folder is created with `mkdir -p` mode 0700. A write error is logged once and never throws, and the in-memory
  list still applies.
- **Fail safe** (requirement 3 / AC4): a file that is missing, empty, unreadable, not JSON, garbage bytes or the wrong shape is
  treated as an empty memory. For all problems except `missing` the runner logs one warning, with no path and no content. The
  warning text is: "sign-in folder list: the saved list could not be read; rebuilt from the registered accounts and the runner's own
  records". A damaged file is first copied to `sign-in-folders.json.damaged` (0600, in the same secrets folder, replacing an older
  one) so the owner can recover paths by hand. Then `load(seed)` writes a valid file. Whatever is in the file, the live accounts
  always come from the provider, so the list never holds fewer folders than the registered accounts give.
- **Recording a symlink:** `record` also adds the realpath of a path that exists and differs from it, with the same tool. If the link
  is later pointed somewhere else, the old target stays hidden.
- **No automatic pruning.** The card allows pruning ("may leave the list") but never requires it. Keeping a folder that is gone
  costs nothing: every consumer already handles a path that does not exist (bwrap `existingReal` skips it, and the Claude rules,
  Seatbelt `subpath` and guard prefix checks match it statically). It also makes requirement 4 (a folder that comes back is hidden
  from its first moment) hold even *during* a running shift for the Claude, guard and macOS rules. So AC5 is met by never dropping:
  the test asserts that a deleted and then re-created folder is hidden at the next shift. To keep the file bounded, it holds at most
  10 000 entries. Beyond that, new entries are still applied in memory and one warning is logged, and nothing is ever dropped.

### 4.2 `src/devops/home-secrets.ts` changes

```ts
export function tooBroad(p: string, home: string): boolean   // exported, unchanged

interface OwnerSignInSource { provider: () => string[]; memory?: { targets(live: readonly string[]): string[] } }
const sources = new Map<string, OwnerSignInSource>();

/** key: the pairing's data dir. Without a key the one 'default' slot is replaced (what the tests do to reset). */
export function setOwnerSignInDirs(provider: () => string[], memory?: OwnerSignInSource['memory'], key = 'default'): void;
/** Tests only: forget every source. */
export function resetOwnerSignInDirs(): void;

export function ownerSignInDirs(own: readonly string[] = []): string[] {
  // for each source: live = provider() (a throw gives [] for the live part only);
  // all = live ∪ memory.targets(live) (a throw in targets gives [] for that part only);
  // union over all sources, then resolve, remove duplicates and apply the existing `own` filter unchanged
}
```

- `setOwnerSignInDirs(() => [])` without a key still replaces the default slot and clears its memory, so the reset pattern in
  `sign-in-folders.test.ts:324-405` and `claude-sandbox-real.test.ts:251/265` works unchanged. A Runner registers with
  `key = paths.root`, so two pairings in one process add to each other instead of replacing each other.
- The existing test "a provider that throws adds nothing" (`sign-in-folders.test.ts:398`) still passes: no memory is registered
  there.
- The `own` filter applies to remembered targets as it does today, so a session that works inside a remembered folder can still
  start.

### 4.3 `src/runner.ts` (constructor, around lines 1317-1352)

1. Build `this.signInMemory = new SignInMemory({ file: signInMemoryFile(this.paths.secrets), home: homedir(), openRoots: () => [this.paths.root, ...this.freshConfig().repoRoots, ...Object.values(this.freshConfig().orgSourceFolders)], log: (l) => this.log.warn(l) })`.
   This must happen **before** the registries are built, so their `seen` hook (step 2) can record.
2. Give `ClaudeAccountRegistry` and `LoginAccountRegistry` an optional dependency
   `seen?: (folders: RememberedFolder[]) => void`. Each `refresh()` calls it after it reads the configuration, with every folder the
   configuration names. Claude: every entry with a `configDir` or the default folder, **including `source: 'token'` entries** that
   still carry a `configDir`. Codex and Gemini: every named `loginFolder(rootOf(c))` and the main folder. The call is wrapped in
   try/catch and never throws. This is the "observe everything the runner sees" part: a hand edit, a token switch or a moved main
   `loginDir` is recorded the first time the runner reads it, before it can disappear.
3. Start-up: `this.signInMemory.load([...liveFolders(), ...backfill()])`, with the back-fill from section 4.5.
4. The provider: `setOwnerSignInDirs(() => { const live = liveFolders(); this.signInMemory.record(live); return live.map((f) => f.path); }, this.signInMemory, this.paths.root)`.
   The `live` paths are exactly today's three lists, so requirement 7 holds: nothing changes for registered accounts.

`liveFolders()` is the current provider body with the tool tagged on each folder:
`claudeAccounts.list()` → `{path: a.configDir, tool: 'claude'}`, `codexAccounts.list()` → `{path: a.folder, tool: 'codex'}`,
`geminiAccounts.list()` → `{path: a.folder, tool: 'gemini'}`.

### 4.4 Safety limit (requirement 6 / AC7): `SignInMemory.targets(live)`

For every remembered entry whose resolved path is **not** in `live` (a live folder keeps today's treatment, the whole folder):

- The entry is **broad** when `tooBroad(path, home)` is true (`/`, the home folder or a parent of it, the existing check), or when the
  path equals or is a parent of any of `openRoots()`: the pairing's data dir (otherwise worktrees and agent homes would be hidden, and
  the login copies' `protect` list would stop the clean-up of copies), the configured `repoRoots`, and the org source folder.
- A broad entry gives only `SIGN_IN_FILES[tool]` joined under the path; `'unknown'` gives all of them. This is the same idea as
  `movedSignInDirs`.
- Any other entry gives the folder whole.

Today's registered accounts are not passed through this check (requirement 7). `checkAccountDir` already refuses the home folder
and anything inside the data dir for Claude.

### 4.5 Back-fill (requirement 5 / AC6): `signInBackfill(paths, home)`, in a new `src/adapters/account-folders.ts`

This runs at every start and is idempotent. It collects:

1. `configSignInFolders(cfg, home, env)`: every folder the current `config.json` names (the same rules as the `seen` hook; one
   function that the registries' hook, the back-fill and the CLI all use). To avoid an import cycle, move `codexMainFolder` and
   `geminiMainFolder` into this module and re-export them from `codex.ts` and `gemini.ts` so existing imports keep working.
2. Keys from `claude-accounts-state.json`, `codex-accounts-state.json` and `gemini-accounts-state.json` (the object keys, each
   checked with `ACCOUNT_KEY_RE`), giving the default folders: `~/.claude-gw-<k>` (claude), `~/.codex-gw-<k>` (codex) and
   `~/.gemini-gw-<k>/.gemini` (gemini).
3. Keys from the names `<runtime>-acct-<key>` in `<paths.agents>/<id>/`: the same listing `sweepUnregisteredCopies` does (folder
   names only, nothing inside is read), giving the same default folders.
4. For Claude only: the lines **inside the runner's marked block** (`ALIAS_BLOCK_START`..`ALIAS_BLOCK_END`) of the `ALIAS_FILES` in
   the home folder. Take each `alias claude-gw-<key>='CLAUDE_CONFIG_DIR=<dir> claude'` line, reusing the `findAlias` parsing. The
   `<dir>` is expanded with `expandHome` and kept only if it is absolute and `checkAccountDir(dir, home, paths.root)` accepts it.
   These are four fixed files the runner already reads and writes, and no folder is scanned.

Items 2 and 3 duplicate the globs on purpose. They cost nothing, and they also cover a runner whose home path changed.

### 4.6 Recording at the write sites (the CLI runs in its own process)

Add a helper in `account-folders.ts`:

```ts
/** Records every folder config.json names now into <dataDir>/secrets/sign-in-folders.json. Never throws. */
export function rememberConfigFolders(paths: Pick<RunnerPaths, 'config' | 'secrets'>, home = homedir()): void;
```

Call it **before** the write (so the folder that is about to go is on file) and **after** it (so a new folder is on file):

- `cli.ts accountsRemove` (before `unregisterAccount`) and `accountsAdd` (before `setAccountDir` / `setAccountSource`, after
  `registerAccount` / `ensureClaudeAccount`).
- `integrations/claude-code.ts` `remove` (before `unregisterAccount`, line ~558) and the register and token paths (~352).
- `integrations/login-runtimes.ts`: `setMainLoginDir` (~316, before and after), `ensureLoginAccount` (~418, after),
  `unregisterLoginAccount` (~494, before), and `signOutMain`. Signing out removes files, not the folder; recording before it does no
  harm.
- `runner.ts` "Make main" (~3759 `swapMainLoginAccount`, ~3765 `swapClaudeMain`): before and after.
- Any other `accounts` CLI verb for Codex or Gemini that the builder finds (grep `saveConfig` in `cli.ts` for
  `runtimes.codex`/`gemini`).

The running runner sees what the CLI writes: `targets()` checks the file's mtime on each call (one `statSync`) and merges the file in
when it changed. So a folder the CLI recorded is hidden from the very next shift, without a restart.

### 4.7 The store is hidden (AC3)

No new deny is needed if 2.3 holds. The builder adds a test that asserts all of these:

- `RUNNER_PRIVATE` contains `'secrets'`, and the Claude policy's deny rules cover `<root>/secrets/sign-in-folders.json` for read, and
  the file is outside every write allow;
- `devopsGuardConfig(...).secretRoots` contains `<root>/secrets`, and `secretPathOf('<root>/secrets/sign-in-folders.json', cfg,
  false)` is not null (so both read and write are refused in a DevOps shift);
- `maskedPaths({ runnerRoot: root, ... })` contains `root`;
- `macHiddenReads(root, ...)` contains `root`;
- for the macOS DevOps profile, the profile text for a normal DevOps launch does not allow reading `<root>/secrets`. If it does, pass
  `[...macDevopsHiddenReads(home), join(root, 'secrets')]` as `hiddenReads` in `launchMacBox` (a widening only).

## 5. Files to change

| File | Change |
| --- | --- |
| `src/devops/sign-in-memory.ts` (new) | the store, format, fail safe, `targets` safety rule |
| `src/devops/home-secrets.ts` | export `tooBroad`; keyed sources; `setOwnerSignInDirs(provider, memory?, key?)`; `resetOwnerSignInDirs`; union in `ownerSignInDirs` |
| `src/adapters/account-folders.ts` (new) | `configSignInFolders`, `signInBackfill`, `rememberConfigFolders`; `codexMainFolder`/`geminiMainFolder` moved here and re-exported |
| `src/adapters/claude-accounts.ts`, `src/adapters/login-accounts.ts` | optional `seen` dependency called from `refresh()` |
| `src/runner.ts` | memory built before the registries; `load` with back-fill; tagged provider with `record`; keyed registration |
| `src/cli.ts`, `src/integrations/claude-code.ts`, `src/integrations/login-runtimes.ts`, `runner.ts` swap | `rememberConfigFolders` around account writes |
| `src/box/macos-launch.ts` | only if 4.7's last check fails |
| consumers in 2.1 | **no change** |

Expected size: about 350-450 changed lines including tests. The risk is already recorded as large.

## 6. Acceptance criteria → design → test

| AC | Design | Test (new unless noted) |
| --- | --- | --- |
| 1. per tool, removed + restart → denied (Linux sandbox, DevOps guard, macOS data) | 4.1-4.3 | `test/sign-in-memory-runner.test.ts`: for each of claude (`configDir` in a tmp folder outside home), codex and gemini (custom `loginDir`): build `Runner({config with account, dataDir})`, stop it, build a new `Runner` with the account removed and the same `dataDir`. Assert the folder is in `ownerSignInDirs()`, `homeSecretsOf(home)`, `maskedPaths(spec)` (folder exists), `devopsGuardConfig(...).signInDirs`, `secretPathOf(<folder>/auth.json, cfg)` not null, `macHiddenReads`/`macDevopsHiddenReads`, and `forbiddenReadPath(folder, ...)`. Add one real bwrap read case in `sign-in-sandbox-real.test.ts` style (skipped where bwrap is missing). |
| 2. survives an update | 4.1 format, fixed location | hand-write a version-1 file (and one with `version: 2` and extra fields), start a fresh `Runner`, assert hidden |
| 3. paths only, unreadable and unwritable | 4.1, 4.7 | parse the written file: each entry's keys are a subset of `{path, tool}` and `isAbsolute(path)`; no token string from a seeded `auth.json` appears in the file; the deny assertions of 4.7 |
| 4. missing, empty, garbage, unreadable | 4.1 fail safe | four cases (chmod 000 skipped as root): the runner starts, logs a warning (not for missing), the registered folders are hidden, the file is valid JSON afterwards, and `.damaged` exists for the damaged case |
| 5. gone → back | 4.1 no pruning | remove the folder, assert still on the list; create it again, assert `maskedPaths` contains it; register again, assert live (whole folder) |
| 6. back-fill | 4.5 | no store file; seed (a) a `claude-gw-old` alias line inside the marked block of `<home>/.bashrc` pointing at a custom folder (the test injects `home`), (b) `codex-accounts-state.json` with key `old`, (c) `agents/a1/gemini-acct-old/`; first start → all on the list |
| 7. never the home or a too-broad path | 4.4 | store entries `home` (claude) and a parent of `dataDir` (codex): `ownerSignInDirs()` holds `home/.credentials.json`, `home/.claude.json` and `<parent>/auth.json`, but not `home` or `<parent>` |
| 8. existing tests pass | 4.2 keeps the signatures | run `sign-in-folders`, `claude-sandbox-real`, `login-copies`, `runner-login-copies`, `codex-devops-guard-real`, `gemini-adapter`, `sign-in-sandbox-real`, `macos-scoped-profile`, `devops-guard`; typecheck and the unit suite |

Also add: two keyed sources (two pairings) are both in `ownerSignInDirs()`; `setOwnerSignInDirs(() => [])` resets the default slot;
a token switch (`setAccountSource`) keeps the folder hidden; the CLI `accountsRemove` writes the store (the test calls the helper
with tmp `paths`).

Unit-test hooks: `Runner` uses `homedir()` for home. The tests use account folders in tmp dirs outside home, so no home override is
needed except for the alias-block back-fill, which takes `home` as a parameter of `signInBackfill`.

## 7. Risks and residuals

- **R1 (accepted, documented):** a custom Codex or Gemini `loginDir`, or a moved main folder, that was removed *before* this change
  left no record the runner owns. It cannot be back-filled without scanning owner folders, which the card forbids. From this change
  on, it is recorded while it is registered.
- **R2:** a remembered folder inside a read-repo folder makes that repo unopenable as a reference folder (`forbiddenReadPath`:
  "a secret inside"). This is the same as a live account there today, and it only widens what is hidden. The safety rule already
  keeps `repoRoots` themselves from being hidden whole.
- **R3:** an entry is never dropped, so a folder that was an account folder for a moment (for example, an owner who chose
  `~/Documents/x` by mistake) stays hidden. The owner can delete the entry from the file outside any shift. Document this in the
  runner README under accounts (the builder may add one sentence; docs only).
- **R4:** if a pairing's data dir is deleted (unpair), its store goes with it. The other pairings' stores are unaffected. The risk
  is small and outside the card (restart and update are covered).
- **R5:** a CLI write and a runner write that overlap can lose an entry only within the merge window of a single `rename`. The next
  `seen`/`record` call adds it again for any folder that is still registered.

## 8. What the builder must not do

- Do not change the treatment of live accounts (the whole folder, no too-broad rule).
- Do not put the store path into `ownerSignInDirs()` (see 2.3).
- Do not log paths or file contents; the warning text is fixed.
- Do not scan the home folder or any owner folder beyond the four alias files.
