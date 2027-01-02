# APP-22: Add the web-game app shell to a repository that already holds an uploaded game

Date: 2027-01-01. Status: design for the builder. Base branch `development` (read at `3fa4df88c`, the APP-18 design
read from its card branch at `e756943f7`). Nothing here touches `release/guildwise2.0`.

Sources: APP-4 report (sections 4.3 and 7), APP-17 design (upload → first commit under `game/`), APP-18 design
(the `capacitor-web-game` starter, especially section 3 and risk row "a builder in an uploaded game project cannot
read GuildwiseHQ"). This card settles backlog item 02852b04.

## 0. The question

A project started from an upload has a first commit with `README.md` and `game/**` and no starter. The first card,
"Turn the game into an app", needs the `capacitor-web-game` shell files next to `game/`. The builder of that project
cannot read GuildwiseHQ, where the template is. How does the runner write the starter's files and run its create
commands into that existing repository so that:

- the builder names only the starter;
- nothing existing is overwritten;
- `game/` stays byte for byte the same;
- the result equals a project born from the starter;
- a second run changes nothing;
- a failure leaves nothing behind;
- only starters the catalogue allows can be used?

## 1. Findings (checked in the code)

| Fact | Where |
|---|---|
| `createStarter(starter, parent, name, exec)` runs the steps in order in the folder `parent/name`. `write` refuses a path that leaves the project. A `run` step runs through the `Executor`. There is no conflict check, no rollback and no guard for `game/`. | `apps/runner/src/toolchain/starter-run.ts` |
| `Runner.createStarterBoxed` runs `createStarter` in the **deps box** (bubblewrap, `depsBoxPlan(…, parent, home, …)`, only `parent` writable) inside `withEnsureLock`. | `apps/runner/src/runner.ts` L4465 |
| The bootstrap `starter` step already works on a **staging folder**. It creates the starter in `mkdtemp(clone/../.starter-)`, moves every file except `.git` into the clone, and the `commit` step runs `git add -A`. What a new project commits is therefore "every file the create steps left that `.gitignore` does not exclude". Its re-run check is `identify(clone).includes(starter.id)`. `{name}` is `p.repoName ?? 'app'`. | `apps/runner/src/bootstrap/index.ts` `starter()`, `commit()`, `makeCommit()` |
| `apps/runner/test/bootstrap-executor.test.ts` already reaches `createStarter` through a fake (the card's "no test reaches createStarter" is only true of the real function). | test file L47, L164-194 |
| Builder-facing runner actions are supervisor RPCs: the CLI calls `rpc(ctx, '<method>', params)`, and `Supervisor` dispatches to a `deps.<fn>` that `Runner` wires. The closest pattern is **`aom devops install`**. It is for card shifts with a worktree and an edit role, the target is `s.worktree.path` (never taken from the agent), it runs for minutes, it drops the cached handoff checks afterwards (`forgetCheckResults`), and it runs `runDependencyChange` in the worktree under the local policy. `aom fetch-pinned` adds the pattern "post a note on the card". | `supervisor.ts` `devopsInstall` L6532, `fetchPinnedRpc` L4746, dispatch ~L5150; `runner.ts` L1771; `aom-cli.ts` L3329 |
| CLI argument limits live in one table (`'devops install': 'free'`, `risk: 1`, …). `noLooseWords` refuses extra positionals. | `aom-cli.ts` ~L440-600 |
| The CLI talks to the runner over a Unix socket with `http.request` and no client timeout (`socketFetch`). The IPC server has no response timeout, so a call that takes minutes works, as `devops install` already does. | `aom-cli.ts` L4706; `ipc/server.ts` L37 |
| Every git the runner runs in an agent-writable folder uses `hardenedGitArgs` + `GIT_HARDEN_ENV`: no hooks, no fsmonitor, no replace refs. The agent cannot change `.git/config` (protected paths), so no filter driver runs. | `apps/runner/src/git/harden.ts` |
| The shift's commit identity is already resolved on the active shift (`s.identity`). | `supervisor.ts` L1230, L2687 |
| First cards of a plan go through `baIntakeIn(…, { title, text: c.description })`. **The text becomes the card's `context` field verbatim** (`createCardIn … fields: { context: req.text }`), so a code-made sentence reaches the builder unchanged. | `apps/server/src/bootstrap/engine.ts` L338; `apps/server/src/commands/ba-intake.ts` L128-167 |
| `PlanFirstCardSchema`: title ≤ 120 characters, description ≤ 500 characters. The person sees the first cards on the plan screen. | `packages/shared/src/projects/plan.ts` L121 |

From the two unlanded designs (see section 8):

- **APP-17's first commit holds `README.md` at the root** ("The game files as uploaded on <date>.") plus `game/**`.
- **APP-18's template writes `README.md` at the root, and `game/index.html` and `game/README.md`** (a placeholder
  game).
- APP-18's create steps are: the write steps, then `pnpm install`, then `node scripts/build-web.mjs`, then
  `cap add android`, then `cap add ios`, then `node scripts/native-defaults.mjs`. `build-web.mjs` **fails on any
  `http(s)://` address left in `www/`**. An uploaded game that loads a library from a CDN (the invented example game
  does) would therefore make the create step fail if it ran on the real `game/`.
- APP-18's `identify` needs `game/index.html`. An upload split per game keeps its paths (`game/farm/index.html`), so
  `identify` is not a reliable "already present" test for added-later repositories.

**Consequences.** (1) Running the create commands *in* the repository would process the person's files with the
network on, and would fail for CDN games. (2) A plain "stop on any existing file" rule would **always** stop on
`README.md` and `game/index.html`. The design has to handle both.

## 2. Options compared

### 2.1 Runner action behind an aom command, or a bootstrap option

| Option | Verdict |
|---|---|
| **A. `aom starter add <id>` → supervisor RPC `starter.add` → `Runner.addStarter` (like `aom devops install`)** | **Chosen.** The builder is in a card shift with a worktree. The target is `s.worktree.path`, known to the runner. The commit stays on the card branch and is landed like every other commit. It needs no server change. |
| B. A new bootstrap step / job kind | Refused. Bootstrap is a server-driven job for *new* projects. It pushes to origin itself, it has no card worktree, and it would need server, protocol and UI changes for one runner action. |

### 2.2 Where the create commands run

| Option | Verdict |
|---|---|
| In the repository, with a snapshot and rollback | Refused. The person's files would be in the working folder of commands that have the network on. `build-web.mjs` fails on CDN games. Rollback would have to undo `node_modules`, `www/` and the native folders inside the person's repository. |
| **In a runner-owned staging folder (`<runner data>/starter-stage/…`, outside every agent sandbox), exactly as a new project is created; then copy the files a new project would commit into the repository** | **Chosen.** It is the same code path as a new project (`createStarterBoxed`), so parity comes by construction. A failing create command never touches the repository (R7 holds trivially for that phase). The staging folder sees only the starter's own placeholder game. The repository phase is small: copy, add, check, commit. |

### 2.3 The files that overlap with the upload

| Option | Verdict |
|---|---|
| Treat `game/**` and `README.md` as conflicts | Refused: every upload project would stop. |
| Ask APP-17 not to write a root `README.md` | Possible later; not needed. It would couple this card to a change in a held card's agreed design. |
| **Catalogue field `addLater` with `personal: ['game']` (folders the starter never writes into when added later; its placeholder files there are dropped) and `keepExisting: ['README.md']` (written only when the repository has no such file; an existing one is kept and named in the commit message)** | **Chosen.** Only the catalogue decides, nothing from the agent. Every other path follows R3 strictly. |

### 2.4 "Already present" (R6)

| Option | Verdict |
|---|---|
| Run the create steps again and compare | Refused: minutes of work with the network on. A new lockfile resolution on another day could show as a conflict instead of "already present". |
| **Cheap check first, nothing run: a commit reachable from HEAD carries the trailer `Starter: <id>`, or `identify` matches (a project born from the starter)** | **Chosen.** If the check is true, the answer is "already present (commit <sha>)" with no change. A forged trailer only makes the command do nothing. |

## 3. Design

### 3.1 Catalogue (`packages/shared/src/stacks/catalogue.ts`)

```ts
const repoFolder = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,60}$/i);          // one top-level folder, no '/', no '..'
const repoFile   = z.string().regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0]{1,200}$/); // relative file path
export const addLaterSchema = z.strictObject({
  /** Top-level folders that belong to the repository it is added to: never written, never read by the create steps. */
  personal: z.array(repoFolder).min(1),
  /** Starter files written only when the repository has none; an existing one is kept as it is. */
  keepExisting: z.array(repoFile).default([]),
});
// starterSchema: + addLater: addLaterSchema.optional()
// superRefine: 'empty' may not set addLater; every keepExisting entry must be the path of a write step.
```

`capacitor-web-game` sets `addLater: { personal: ['game'], keepExisting: ['README.md'] }`. No other starter sets
it. Add `export function addableStarter(id: string): Starter | { refused: string }` next to `starterById`. It gives:

- for an unknown id: `'<id>' is not a starter in the stack catalogue`;
- for a starter without `addLater`: `'<id>' cannot be added to an existing repository: the stack catalogue does not allow it (starters that can: capacitor-web-game)`.

The list of allowed starters is computed from `STARTERS`, not typed in.

### 3.2 The operation (`apps/runner/src/toolchain/starter-add.ts`, new)

```ts
export interface AddStarterDeps {
  /** Creates the starter in `parent/name` (production: Runner.createStarterBoxed; tests: a fake). */
  create(starter: Starter, parent: string, name: string): Promise<string>;
  stageRoot: string;                 // <runner data>/starter-stage, outside every sandbox
  identity: { name: string; email: string };
  identify(folder: string): string[]; // identifyStarters(viewOf(folder))
  log?(line: string): void;
  /** Test hook: called before each repository write, commit included. */
  beforeWrite?(what: string): void;
}
export type AddStarterResult =
  | { status: 'added'; sha: string; added: string[]; kept: string[]; identical: string[] }
  | { status: 'present'; sha: string | null }
  | { status: 'refused'; reason: 'not_allowed' | 'dirty' | 'busy'; message: string }
  | { status: 'conflict'; paths: string[]; message: string }
  | { status: 'failed'; message: string };
export async function addStarterToRepo(starterId: string, repo: string, name: string, deps: AddStarterDeps): Promise<AddStarterResult>
```

The steps, in order. **Nothing is written to `repo` before step 7.**

1. **Catalogue.** `addableStarter(starterId)` → `refused/not_allowed`.
2. **Repository state.** `repo` is the worktree root (`git rev-parse --show-toplevel` equals it). No merge, rebase,
   cherry-pick or revert may be in progress. HEAD must be on a branch. `git status --porcelain=v1 -z
   --untracked-files=all` must be empty (ignored files are allowed). Otherwise → `refused/dirty`: "Commit or remove your
   changes first; nothing was changed." Record `oldHead`.
3. **Already present.** If `git log -1 --format=%H --fixed-strings --grep "Starter: <id>" HEAD` finds a commit, or
   `deps.identify(repo)` includes the id → `present` (no other work).
4. **`game/` fingerprint.** For every `personal` folder, list every file under it (`lstat` walk, symlinks recorded as
   links and not followed) and take the sha256 of each. Keep the map `before`.
5. **Cheap pre-check (no command run).** Fill the starter's `write` steps (`fillStep`, `{name}`). Drop the paths under
   a `personal` folder. Check the rest against the repository with the rules of step 8. A conflict stops here, before
   any create command or network use.
6. **Stage.** `mkdtemp(join(stageRoot, '<id>-'))` → `deps.create(starter, stage, name)`. This is the exact
   `createStarterBoxed` a new project uses: the same box, lock, steps, `{name}` and env. On any error → `failed` with
   the `StarterError` text (phase, command, tail), and remove the stage. The repository was never touched.
7. **The file list a new project would commit.** In `project = stage/name`, run `git init -q` (hardened), then
   `git ls-files -z --others --exclude-standard`. That gives every created file the starter's own `.gitignore` files
   keep (the same set the bootstrap `git add -A` commits: not `node_modules/`, `www/` or Capacitor's ignored copies).
   Then:
   - drop every path whose first segment is a `personal` folder (the placeholder `game/index.html` and
     `game/README.md`);
   - refuse the run (`failed`, nothing written) when a listed path is a symlink or not a regular file;
   - sort the list.
8. **Conflict check** for each path P, against `repo`:
   - walk every parent segment with `lstat`. A segment that is a symlink or a non-directory is a conflict (this also
     stops writing through an agent-made link out of the repository);
   - P does not exist → **add**;
   - P is a regular file with the same bytes → **identical** (skipped; the mode is not compared);
   - P is listed in `keepExisting` and exists → **kept** (skipped, named in the commit message);
   - anything else (other bytes, a folder, a link) → **conflict**.

   Also: `git check-ignore --no-index -z --stdin` on the add list. A path the repository's own `.gitignore` ignores is a
   conflict ("your .gitignore ignores it").

   Any conflict → `conflict` with **every** conflicting path (sorted; the message lists them all, and the CLI prints up
   to 200 and the count). If the add list is empty → `present` (everything is already there, identical).
9. **Write** (journal kept: files written, folders created). For each add path: `mkdir` the missing parents one level at
   a time (record each), then `realpath(parent)` must still be inside `realpath(repo)`. Copy with
   `open(P, 'wx', mode)` (`O_CREAT|O_EXCL`: never follows or replaces anything that appeared in between). Use mode 0755
   when the staged file is executable, else 0644 (`gradlew` keeps its bit, as in a new project).
10. **Stage in git.** `git add --pathspec-from-file=- --pathspec-file-nul -- ` with the add list on stdin (hardened).
    Then check:
    - `git diff --cached --name-only -z` equals the add list exactly;
    - `git diff --cached --quiet -- <personal folders> <kept files>` succeeds;
    - the `personal` fingerprint taken again equals `before`.

    Any difference → rollback → `failed`.
11. **Commit** with `s.identity`: `git -c user.name=… -c user.email=… commit --no-verify -q -F -` (hardened, env
    `commitEnv`). The message is made by code only (3.3). After the commit: `git rev-parse HEAD^` equals `oldHead`, and
    `git diff-tree --no-commit-id --name-only -r -z oldHead HEAD` equals the add list. Otherwise → rollback (including
    the ref) → `failed`.
12. Remove the stage in `finally` (always, also after success). Answer `added`.

**Rollback** (`rollback(journal, oldHead)`), used by steps 9-11:

1. If HEAD moved: `git update-ref -m "undo starter add" HEAD <oldHead> <newHead>` (compare and swap).
2. `git read-tree <oldHead>`: the index was equal to HEAD at step 2, so this restores it exactly.
3. Unlink the journal's files.
4. `rmdir` the journal's folders, deepest first, only when empty.
5. Verify: HEAD equals `oldHead` and `git status --porcelain --untracked-files=all` is empty. If that check fails,
   answer `failed` with "the repository could not be put back: <status lines>". This must never happen; a test covers
   the normal path.

The runner never uses `reset --hard` or `clean` here. It removes only what it wrote.

**Concurrency.** One `starter.add` per worktree at a time (an in-memory `Set` of worktree paths in the supervisor;
a second call answers `refused/busy`). The agent's shell is waiting on the command meanwhile.

### 3.3 Commit message (code-made)

```
Add the capacitor-web-game app shell beside game/

Added (142 files):
- android/ (61 files)
- docs/PLAYBOOK.md
- ios/ (34 files)
- scripts/ (8 files)
- shell/ (16 files)
- tests/e2e/ (2 files)
- .gitignore, biome.json, capacitor.config.json, package.json, playwright.config.ts,
  pnpm-lock.yaml, pnpm-workspace.yaml, vendor.json, url-allow.json
Kept as it was: README.md
game/ is unchanged.

Starter: capacitor-web-game
```

The groups come from the first path segment. A top-level file is named on its own. The message names no agent, tool
or product; the trailer is neutral. A pure function `starterCommitMessage(id, added, kept)` is unit-tested.

### 3.4 Runner wiring

**`apps/runner/src/runner.ts`**
- `addStarter: (req) => this.addStarterTo(req)`, wired in the `Supervisor` deps next to `devopsInstall`.
- `addStarterTo({ shiftId, dir, repo, starterId, identity })`:
  - `name` = the last segment of `repo` (the normalized remote) without `.git`, lower-cased, and it must match
    `/^[a-z0-9][a-z0-9-]{0,62}$/`; otherwise `'app'`. This is the same name the bootstrap passes for a project whose
    repository has this name, it comes only from runner state, and it fills `{name}` in `package.json` and
    `capacitor.config.json`;
  - `stageRoot = join(this.paths.root, 'starter-stage')` (mode 0700);
  - `create = (s, parent, n) => this.createStarterBoxed(s, parent, n)`, **unchanged**;
  - after `added`: run the locked dependency install in the worktree through the **same** function as
    `aom devops install pnpm` (`runDependencyChange` with the install change, the local policy and the script setting
    of the repository). It only writes ignored folders (`node_modules`). After it, check that `git status --porcelain`
    is still empty. If the install is refused by policy or fails, the answer still says "added" and adds:
    "The packages are not installed yet: run `aom devops install pnpm`." The commit is not undone: the install is the
    normal environment step that follows any checkout, not part of the starter.

**`apps/runner/src/shifts/supervisor.ts`**
- Deps: `addStarter?: (req: { shiftId; dir; repo; starterId; identity }) => Promise<IpcRpcResponse>`.
- Dispatch `if (req.method === 'starter.add') return this.starterAddRpc(s, req.params)` next to `fetch.pinned`.
- `starterAddRpc(s, params)`:
  - allowed only when `s.msg.kind === 'card'`, `roleKey === 'builder'`, `s.worktree` is set, `s.msg.worktree.mode` is
    not `readonly`, and `allowedTools` includes `edit`. Otherwise: "`aom starter add` is for the builder of a card, in
    its worktree";
  - `params` must have **exactly** the key `starter`: any other key → "aom starter add takes only the starter name";
  - `starter` must match `/^[a-z0-9][a-z0-9-]{0,40}$/`. Then `addableStarter` decides;
  - `s.identity` missing → the usual no-identity refusal;
  - in `finally`: `forgetCheckResults(dir, 'after a starter was added')`;
  - on `added`, `present` or `conflict`: post a card note (the pattern of `fetchPinnedRpc`) with the status, the commit
    sha and the counts. The card then records the commit, as the test plan asks.

**`apps/runner/src/aom/aom-cli.ts`**
- Table: `'starter add': 1`.
- Verb `starter`: `aom starter add <starter>`. It refuses any `--option` and any second word (`noLooseWords`), and a
  name with `/`, `\`, `.` or `:` (usage error, before any RPC). It calls `rpc(ctx, 'starter.add', { starter })` and
  prints the runner's message. Exit codes:
  - 0: added or already present;
  - 1: refused, conflict or failed.
- One help line in the command list: `starter add <starter>   builder: the runner adds a starter from the stack catalogue to this repository (only starters that allow it: capacitor-web-game); game/ and your other files are never changed`.
- `adapters/mock-agent.ts`: nothing needed.

### 3.5 First card tells the builder (R8), server and shared

- `packages/shared/src/projects/` (next to APP-17's `completeUploadPlan`):
  - `WEB_GAME_FIRST_CARD = { title: 'Turn the game into an app', description: 'Put your game in an app for iPhone, iPad and Android. Your game files stay as you made them.' }`;
  - `WEB_GAME_SHELL_NOTE` = "For the builder: this project started from uploaded game files; game/ holds them exactly as uploaded. First run `aom starter add capacitor-web-game`: the runner adds the app shell beside game/ and commits it, and it never changes game/. Then follow docs/PLAYBOOK.md, which that adds."
- `completeUploadPlan`: if no first card has the title `WEB_GAME_FIRST_CARD.title` (case-insensitive), put
  `WEB_GAME_FIRST_CARD` first and keep at most `PLAN_MAX_FIRST_CARDS`. The person sees only plain words, with no
  command.
- `apps/server/src/bootstrap/engine.ts` handover: when `spec.upload` is set, the card whose title equals
  `WEB_GAME_FIRST_CARD.title` (else the first card) is created with
  `text: description + '\n\n' + WEB_GAME_SHELL_NOTE`. `baIntakeIn` stores it verbatim as the card's context, so the
  builder reads it whatever Ada or the person wrote. Other specs are unchanged.

### 3.6 Docs

- `docs/STACK-CATALOGUE.md`:
  - a row `addLater` in "Fields of a starter" (`personal`, `keepExisting`, and "only capacitor-web-game");
  - a step in "Adding a starter": set `addLater` only when the starter can sit beside files that already exist, with a
    test;
  - a short section "Adding a starter to an existing repository": the command, the rules of 3.2, what "already
    present" means, and that the create commands run in a staging folder.
- `docs/RUNNER.md`:
  - in the agent command list (next to "Pinned upstream files"), a block **"A starter in an existing repository
    (builder shifts)"** with `aom starter add <starter>`, the exit codes and a link;
  - in the `aom devops install` section, a sentence saying that `aom starter add` drops the cached handoff checks too.
- The playbook (APP-18's `docs/WEB-GAME-APP-PLAYBOOK.md`, copied into every project) is **not changed**. It is
  written into the person's repository, which must not name our tools. The first-card note carries the instruction.
  The playbook is also only there after the add has run.

## 4. Data model and API

| Thing | Change |
|---|---|
| `Starter` | + `addLater?: { personal: string[]; keepExisting: string[] }` (only capacitor-web-game) |
| Shared | + `addableStarter(id)`, `WEB_GAME_FIRST_CARD`, `WEB_GAME_SHELL_NOTE` |
| Runner IPC | + RPC `starter.add { starter }` (card builder shifts) |
| CLI | + `aom starter add <starter>` |
| Server | handover text for upload specs only; no route, no table, no migration |

## 5. Risks

| Risk | Mitigation |
|---|---|
| APP-17 or APP-18 ship a different layout (another root file, another placeholder path) | `personal` and `keepExisting` are catalogue data; a test builds the upload tree from APP-17's real commit function and runs the add on it (T1). |
| `build-web.mjs` or `cap add` behave differently on the real game | They never see it: the create commands run on the placeholder in staging. The first builder adapts the real game afterwards, with the playbook. |
| An agent plants a symlink or a file in the way | Parent `lstat` walk, `realpath` check, `O_EXCL` create, and a clean worktree required. The agent only names the starter. |
| The post-commit install is refused by the local policy | The result says so and names `aom devops install pnpm`. The commit stands. |
| Android SDK parts were not prepared at shift start (no `android/` yet) | The builder asks `aom devops`, or the next shift's `env.ensure` picks them up (APP-18 3.6 detection). Say so in the success message. |
| Lockfile drift between two different days | Parity is compared on the same day (T8). An existing `pnpm-lock.yaml` with other content is a conflict, never overwritten. |
| The new field widens `Starter` for the web picker | It is optional. The picker does not read it. The web tests that snapshot starters are checked. |

## 6. Tests (which criterion each covers)

Runner, `apps/runner/test/starter-add.test.ts` (new, vitest, temp git repositories under the test tmp root). It uses a
**fake `create`** that writes a small starter tree into `parent/name`:

- `.gitignore` with `node_modules/` and `www/`;
- `README.md`, `package.json`, `pnpm-lock.yaml`, `shell/shell.js`, `docs/PLAYBOOK.md`;
- an executable `android/gradlew` and a binary `android/gradle/wrapper/gradle-wrapper.jar`;
- the placeholder `game/index.html` and `game/README.md`;
- an ignored `node_modules/x/index.js` and `www/index.html`.

It also uses the real catalogue entry, or a test starter with `addLater` when APP-18 is not there yet.

| # | Test | AC |
|---|---|---|
| T1 | Empty neighbour: a repository with `README.md` and `game/` (index.html, js, a PNG with bytes ≥ 0x80, a nested folder). Run → `added`. Every add path is present. `node_modules` and `www` are not copied. `game/index.html` is the **upload's**. `README.md` is kept. There is exactly one new commit, whose message names the starter and lists the groups. `gradlew` is 100755 in the tree. The sha256 of every file under `game/` is equal before and after. | 1, 5, 7 |
| T2 | File in the way: `shell/shell.js` and `package.json` exist with other content, and a folder sits at `docs/PLAYBOOK.md`. Result: `conflict` listing all three. `create` is **not called** (the pre-check stops it for write-step paths). HEAD, the index, `git status` and the untracked list are unchanged. | 4 |
| T2b | Conflict found only after staging (a generated `android/build.gradle` is in the way) → `conflict`; the repository is unchanged; the stage is removed. | 4 |
| T3 | Identical file: `shell/shell.js` exists with the same bytes → `added`, listed as identical, not in the commit. | 4 |
| T4 | Second run → `present`, no commit, tree unchanged, and `create` is not called. | 8 |
| T5 | Stopped create: the fake `create` writes files and then throws a `StarterError` → `failed`; the repository is unchanged; the stage is removed. | 9 |
| T5b | Stopped repository phase: `beforeWrite` throws at the 3rd copy; another variant fails at commit (a test hook) → rollback: HEAD, index and status as before, no leftover file or folder. | 9 |
| T6 | Not allowed: `nextjs` and `nope` → `refused` with the names and the reason; nothing written; `create` not called. | 3 |
| T7 | Symlink guard: `shell` is a symlink to a folder outside → `conflict` and nothing is written outside. Dirty worktree → `refused/dirty`. | 4 |
| T8 | Parity: the same fake `create` through the bootstrap path (`BootstrapExecutor.starter` + `commit`, as in `bootstrap-executor.test.ts`) and through `addStarterToRepo` → the committed trees are equal outside `game/` and `README.md`: paths, modes and blob ids (`package.json`, `pnpm-lock.yaml`, `docs/PLAYBOOK.md` and the check scripts among them). | 6 |
| T9 | Commit message function: groups, kept files, trailer, no product name. | 7 |

CLI (`apps/runner/test/aom-cli-starter.test.ts`):

- `aom starter add capacitor-web-game` sends exactly `{ starter }`;
- `--path x`, a second word, `../x` and `a/b` are usage errors with no RPC;
- the exit codes.

Supervisor (in the existing supervisor RPC test file):

- refused for a non-builder, a read-only checkout, or a shift without a worktree;
- extra keys in `params` are refused;
- `dir` is always `s.worktree.path`;
- the handoff-check cache is dropped;
- a card note is posted.

(AC 1, 3, test plan 7.)

Shared (`packages/shared/test/stack-catalogue.test.ts`):

- only `capacitor-web-game` has `addLater`;
- `addLater` on `empty` fails the schema;
- every `keepExisting` entry is a write-step path;
- `addableStarter` gives the messages. (AC 2)

Shared and server (R8, AC 10):

- `completeUploadPlan` puts `WEB_GAME_FIRST_CARD` first when it is missing and keeps Ada's cards;
- a server test of the handover: for an upload spec, the created card's context contains
  `aom starter add capacitor-web-game`; a non-upload spec's cards are unchanged.

Docs (AC 11): the builder checks the new sections by reading them; no test.

**Real run (AC 6, 12; opt-in, devbox, `AOM_WEB_GAME_REAL=1`):** extend APP-18's `web-game-real.test.ts` with a second
case, "added later":

1. Build the first commit of the invented example game exactly as an upload does: call APP-17's runner `commitUpload`
   with a fake server that serves the fixture files and their digests. This gives `README.md` + `game/**`.
2. Add a worktree on a card branch. Run `addStarterToRepo` for real through the runner's deps-box executor
   (`createStarterBoxed`). Assert one commit, `game/` hashes equal, and the same-day parity of `package.json`,
   `pnpm-lock.yaml`, `scripts/check.mjs` and `docs/PLAYBOOK.md` with a fresh `createStarter` project.
3. Do what the first builder does per the playbook: the fixture's `vendor.json` and `tests/e2e/game.spec.ts`, and the
   `canvas-confetti` dependency.
4. Run `pnpm install` and `pnpm run check`. Require: lint, unit, build, defaults, browser (3 sizes) and Android
   passed, with `app-debug.apk` present; iOS in step passed; iPhone/iPad "waiting for a Mac".

The builder puts on the card: the commit sha and message, the check summary, the Gradle `BUILD SUCCESSFUL` line and the
APK path and size.

The upload from the browser (dropping the zip, S3/S4) is APP-17's browser test. This card proves the chain from the
upload's first commit onward. Say so in the handoff.

Suites to run: typecheck, lint and unit for `apps/runner`, `apps/server` and `packages/shared`. The server suites that
need a database are left to the tester as usual.

## 7. Acceptance criteria → design

| AC | Design | Proof |
|---|---|---|
| Builder asks by name only; runner writes beside game/, runs create, commits; no path/URL/command argument | 3.2, 3.4 (CLI takes one word; RPC takes one key; target = `s.worktree.path`; name from the runner) | T1, CLI and supervisor tests |
| Catalogue field; only capacitor-web-game | 3.1 | shared catalogue test |
| Not-allowed and unknown refused, nothing changed | 3.1 `addableStarter`, 3.2 step 1 | T6 |
| Conflicts named, nothing changed (tracked, untracked, HEAD) | 3.2 steps 5, 7, 8 | T2, T2b, T7 |
| game/ byte-identical, hash test | 3.2 steps 4, 7, 10 (+ staging never sees it) | T1 |
| Same pins/lockfile, checks and playbook as a fresh project; checks pass | 2.2 (same `createStarterBoxed`), 3.2 step 7 (same committed set) | T8, real run |
| One commit naming the starter and listing the added groups | 3.3 | T1, T9 |
| Second run: no change, no commit, "already present" | 3.2 step 3, step 8 (empty add list) | T4 |
| Any failure leaves the repository as it was | 2.2 (create in staging), 3.2 rollback | T5, T5b |
| First card tells the builder | 3.5 | shared and server tests |
| Docs | 3.6 | review |
| End-to-end with the example game, Android debug build | 6, real run | card note with output |

## 8. Assumptions about unlanded dependencies

1. **APP-17**: an upload project's first commit holds exactly `README.md` + `game/**` (no `.gitignore`, no other root
   file). If it is wrong: add the extra root files to `keepExisting`, or the add stops with a conflict naming them.
2. **APP-17**: `completeUploadPlan` exists in `packages/shared/src/projects/plan.ts`, and the bootstrap spec carries
   `upload` (so `spec.upload` is visible at handover in `engine.ts`). If it is wrong: hook R8 where the upload plan's
   first cards are made, and where the bootstrap creates them.
3. **APP-17**: the runner function that makes the upload's first commit (`commitUpload`) can be called from a runner
   test with a fake file source. If it is wrong: the real test builds the same tree with `git hash-object` /
   `update-index` itself.
4. **APP-18**: the starter `capacitor-web-game` exists with the create steps of its section 3.2. Its template writes
   `README.md`, `game/index.html` and `game/README.md`. Its `.gitignore` ignores `node_modules/` and `www/`, and its
   identify needs `game/index.html`. If it is wrong: adjust `personal` / `keepExisting`. The operation itself does not
   depend on the file names.
5. **APP-18**: `docs/PLAYBOOK.md` is written by a `write` step (equal to `docs/WEB-GAME-APP-PLAYBOOK.md`), and
   `scripts/check.mjs` defines the checks. If it is wrong: the parity test names whatever files APP-18 uses.
6. **APP-18**: `Runner.createStarterBoxed` is unchanged by APP-18 (it changes only `stacks.ts` detection). If it is
   wrong: reuse whatever it becomes. The add must call the same function new projects use.

## 9. Order of work for the builder

1. Shared: `addLater` field, value, `addableStarter`, tests.
2. Runner: `starter-add.ts` with T1-T9.
3. Supervisor RPC, runner wiring (stage root, name, post-install), CLI verb, tests.
4. R8: shared first card + server handover, tests.
5. Docs.
6. Real run on devbox (after APP-17 and APP-18 are merged), with the output on the card.
7. Full unit suites of `packages/shared`, `apps/runner` and `apps/server`, plus root lint.
