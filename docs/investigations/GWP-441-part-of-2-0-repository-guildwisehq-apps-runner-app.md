# GWP-441 design: runner-enforced path-limited edit on every runtime

## Question

The architect and the writer may write only inside their allowed paths (`writableGlobs`: architect `docs/**`, `**/*.md`
plus the project's investigation folder and the card's report path; writer `docs/**`, `*.md`, `**/*.md`). Today the
shared role check refuses them on Codex, Gemini CLI and opencode, because those sandboxes "cannot limit writes to files
that do not exist yet". The card wants the runner's own OS sandbox to enforce the write scope for every runtime, the
vendor refusals lifted, and a fail-closed refusal that names the guarantee where the sandbox cannot be built.

Input note: the series' investigation card (GWP-449) is still queued and has no findings in the vault or the repository.
This design is therefore made from the code directly. Deviation recorded here and on the card.

## Findings (how it works today)

1. **Claude Code (direct and backends).** `buildShiftSettings` (`apps/runner/src/adapters/claude-policy.ts:1034-1040`)
   gives the Edit tool one `Edit(//<worktree>/<glob>)` allow rule per `writableGlobs` entry. The Edit/Write tools run in
   the claude process itself (no OS sandbox). The Bash tool runs in Claude Code's own sandbox, whose write allow-list
   always contains the working folder: **a Bash command of an architect can write any file of the worktree today**.
   What really holds is the post-shift guard (`apps/runner/src/shifts/guard.ts`, `effectiveWritableGlobs`,
   `outOfScope`, `mayEdit`): out-of-scope changes (committed or dirty) are rejected and discarded at the shift end.
   So "today's Claude Code path-limited edit" = permission rules for the file tools + the guard; it is not OS-enforced.
2. **Backends.** `backendRoleProblem` (`apps/runner/src/adapters/claude-backend.ts:19`) and
   `claudeBackendRoleProblem` (`packages/shared/src/models/runtimes.ts:123`) refuse only DevOps and CEO. Architect and
   writer are already accepted on Bedrock, Vertex and a gateway (any model, including local ones). No vendor refusal to
   lift there; only tests and the new enforcement.
3. **Harness runtimes.** Gemini CLI and opencode always run in the runner's harness sandbox
   (`apps/runner/src/sandbox/harness-sandbox.ts`, bubblewrap around the whole CLI, Linux/WSL2 only; the CLIs' own
   sandboxes are not used). Codex uses the harness sandbox on Linux (`sandboxKind() === 'harness'`) and its own
   permission profile on macOS (or when `runtimes.codex.sandbox = 'native'`). `harnessMounts` binds the whole working
   folder either writable or read-only (`readOnlyCwd`); there is no per-path write scope. The refusal comes from
   `RUNTIME_GUARANTEES[*].pathScopedWrites = false` in `runtimeRoleProblem`.
4. **Bind mounts can express directories and existing files, not globs.** A writable bind of `<wt>/docs` lets the
   session create anything inside `docs/`; a writable bind of an existing file lets it change that file in place. A glob
   such as `**/*.md` (new Markdown files anywhere) has no mount equivalent. Landlock has the same limit (inode
   hierarchies); overlayfs + copy-back makes out-of-scope writes "succeed" inside the box and only vanish later, which
   does not meet "the write fails". Seatbelt (macOS) could express regexes but cannot be tested on the devbox.
5. **Mount semantics we rely on** (bubblewrap 0.11.1 on the devbox): the parent is bound first, children later
   (`harnessBwrapArgs` sorts by destination length); a write through a symlink resolves to the real path and hits the
   read-only mount (EROFS); `link()` and `rename()` across mount points fail with EXDEV; deleting or renaming over a
   file bind fails (EBUSY). The destination of every bind must already exist (ledger 0394161f: bubblewrap cannot create
   a mount point inside a read-only parent), so the runner creates allowed folders on the host before the launch.
6. **The OS layer cannot see git's index.** A session that may commit can `git rm --cached src/x.ts` or
   `git update-index --cacheinfo` and commit a change to a path it never wrote. The guard catches this (it judges the
   committed paths). The guard stays; the OS layer is added, not substituted.
7. **The repository has 375 tracked Markdown files outside `docs/`** (876 in total): a file bind per match is a few
   hundred mounts, well inside bubblewrap's and the kernel's limits.
8. **Existing box infrastructure for Claude Code.** The DevOps boxes (`apps/runner/src/box/launch.ts`,
   `ClaudeCodeAdapter.startBoxedSession`) already run the whole claude process inside the harness sandbox with Claude
   Code's own sandbox off, a fresh config dir with no credential, and the model reached through an egress-proxy route
   that adds the credential outside the box (`modelProxyPlan`, `boxedClaudeEnv`). opencode reaches a local model
   (Ollama, a LAN server) through a route with `allowPrivateUpstream` (`opencodeRoute`). Both are reusable.

## Options compared

| Option | Writes outside scope fail? | New files matching a glob anywhere | Effort / risk |
|---|---|---|---|
| A. Mount set: worktree read-only, allowed folders and existing matching files writable (chosen) | yes (EROFS), every runtime | only inside an allowed folder (`docs/`, investigation folder); elsewhere existing files can be changed, not created | moderate; reuses the harness sandbox |
| B. Overlay + copy-back of in-scope changes | no: the write succeeds in the box and is dropped later | yes | high; git inside the box sees the overlay; no clean failure |
| C. seccomp user-notify checking every open/rename against the globs | yes | yes | very high; TOCTOU-prone, new supervisor process |
| D. Keep each runtime's own features (status quo) | no (Bash on Claude Code, nothing on the harness runtimes) | yes | none; fails the card |

Option A narrows the scope slightly (no new `*.md` outside an allowed folder) and never widens it, which is the safe
direction the constraints ask for. The narrowing is told to the agent at session start (see "Agent notice").

## Recommendation and design

### 1. The write scope (new, runner): `apps/runner/src/sandbox/write-scope.ts`

```ts
export interface WriteScope { dirs: string[]; files: string[] }   // absolute paths, all inside the worktree
export function writeScopeFor(cwd: string, globs: string[], o?: { maxFiles?: number; conflicted?: string[] }):
  { ok: true; scope: WriteScope; notCreatable: string[] } | { ok: false; reason: string }
```

Rules (picomatch with `dot: true`, the same matcher the guard uses):

- `X/**` or `X/**/*` with `X` a literal relative path: a **dir**. The runner creates `<cwd>/X` on the host
  (`mkdir -p`, before the launch; an empty folder leaves no git trace) and binds it writable.
- A literal file path (no glob characters): a **file** if it exists; if it does not exist and no dir covers it, it is
  listed in `notCreatable` (the agent is told).
- Any other glob (`**/*.md`, `*.md`, `X/**/*.md`, ...): the **existing** files it matches, from
  `git ls-files --cached --others --exclude-standard -z` (ignored files such as `node_modules/**/README.md` never),
  minus files already inside a dir, bound writable one by one. Negated patterns and `!**` add nothing.
- Conflicted files of a merge waiting at shift start (`git diff --name-only --diff-filter=U`): added as files (the
  architect resolves them; the guard already exempts what the merge brings). Passed in `o.conflicted`.
- Never in the scope (fail-closed filters, applied after realpath): anything whose real path leaves `cwd`, anything
  under `.git` or equal to a `protectedGitPaths(cwd)` entry, a symlink (dir or file) that resolves elsewhere, a path
  that is not a regular file/folder. A skipped path is logged, never widened to its parent.
- More than `maxFiles` (default 2000) file binds: `{ ok: false, reason: 'the write scope names more than 2000 files' }`.

Pure apart from the fs/git reads; unit tested on a temp git repo.

### 2. The harness sandbox takes a write scope

`HarnessSandboxInput` (`harness-sandbox.ts`) gets `writeScope?: WriteScope`. In `harnessMounts`:

- with `writeScope`: `cwd` is bound **read-only** (whatever `readOnlyCwd` says), then each `dirs`/`files` entry is
  bound writable (`bind(p, true)`; sorting by length already puts them after the cwd);
- the git admin dir, `objects`, `refs`, `logs` become writable when `mayCommit && (!readOnlyCwd || writeScope)`
  (today `mayCommit && !readOnlyCwd`); `config`, `hooks`, the ref fence and `protectedGitPaths` stay read-only as now;
- the scratch rule (`readOnlyCwd && inside(scratch, cwd)`) is unchanged.

Without `writeScope` the argv is byte-for-byte what it is today (other roles unchanged; existing tests stay green).

### 3. Which enforcement a session gets (one explicit, tested selector)

New in `packages/shared/src/models/runtimes.ts`:

```ts
/** A role that may edit only some paths: the architect, the writer, a custom role with writableGlobs. */
export const isPathLimitedEdit = (r: RoleForRuntimeCheck): boolean =>
  r.permissions.allowedTools.includes('edit') && r.permissions.writableGlobs !== null &&
  r.roleKey !== 'tester' && !r.permissions.browser;          // the tester keeps its own path (browser card GWP-442)
export const PATH_LIMITED_EDIT = 'path-limited edit';
export const pathLimitedEditRefusal = (reason: string): string =>
  `${PATH_LIMITED_EDIT} cannot be enforced on this workstation: ${reason}`;
```

New in the runner, `apps/runner/src/sandbox/path-limited.ts`:

```ts
export type PathLimitedEnforcement =
  | { kind: 'runner-box' }                  // the harness sandbox with a writeScope
  | { kind: 'claude-native' }               // macOS Claude Code only, see "Decision for macOS"
  | { kind: 'refused'; reason: string };    // the full pathLimitedEditRefusal text
export function pathLimitedEnforcement(i: {
  runtime: 'claude-code' | 'codex' | 'gemini' | 'opencode';
  platform: NodeJS.Platform;
  codexSandbox?: 'harness' | 'native';
  probe: () => { ok: boolean; reason: string };   // probeHarnessSandbox (+ probeBwrap for Claude Code)
}): PathLimitedEnforcement
```

| Runtime / platform | Result |
|---|---|
| Claude Code (direct, gateway, Bedrock, Vertex) on Linux/WSL2 | `runner-box` if the probe passes, else `refused` |
| Claude Code on macOS | `claude-native` (decision below) |
| Codex, `sandboxKind() === 'harness'` | `runner-box` / `refused` by the probe |
| Codex, native profile (macOS, or `sandbox: 'native'`) | `refused`: "the sandbox in use has not been proven to keep writes inside the allowed paths, and the runner's own sandbox is not used for this runtime here" |
| Gemini CLI, opencode (Linux only today) | `runner-box` / `refused` by the probe |
| any other platform | `refused`: "the runner's sandbox runs on Linux and WSL2 only" |

Codex's and Gemini's own sandboxes are **not** counted as equivalent in this card: Gemini's is not used at all by the
runner, and Codex's permission profile cannot express "create new files matching a glob" (its globs are fixed when
the process starts) and cannot be tested on the devbox (no Mac). The selector makes that explicit and a unit test pins
the whole table. A later card may add `native` rows once a real-sandbox test proves them.

The runner's sandbox mode setting (`cfg.sandbox = 'off'`) does not apply to a path-limited session: it is the box or
nothing (fail closed).

### 4. Role checks (shared, then the callers)

`runtimeRoleProblem`:

- `RuntimeGuarantees.pathScopedWrites: boolean` becomes `pathScopedWrites: true` for all three runtimes plus a new
  `pathScopedWritesNeedsHarness?: true` on Codex (the same pattern as `aomOnlyShellNeedsHarness`).
- The check becomes: `if (isPathLimitedEdit(role) && g.pathScopedWritesNeedsHarness && env.harness === false) return
  pathLimitedEditRefusal('the sandbox in use has not been proven to keep writes inside the allowed paths, and the
  runner\'s own sandbox is not used for this runtime here')`. The text names the guarantee, not the vendor.
- The server and the web pass no `env`, so architect and writer are accepted for hiring on Codex, Gemini CLI and
  opencode (the runner decides at start, as for the shell-less roles). `codexRoleProblem` keeps its `{ harness: false }`
  default; the Codex adapter passes the real value.
- Roles with `writableGlobs` that are not `isPathLimitedEdit` (the tester) keep today's refusal text unchanged (it is
  the browser check that refuses the tester first anyway).

`claudeBackendRoleProblem` and `backendRoleProblem`: no code change needed (they never refused architect or writer);
add tests that they return null for architect and writer with `gateway:<local model>`, `bedrock:...`, `vertex:...`.

Callers, no logic change but tests: `assertRuntimeFitsRole`, `sandboxGate`, `patchAgent`
(`apps/server/src/commands/agents.ts`), `assertGrantModel`/`assertGrantable` (`sessions/delegate-grants.ts`),
`ceo/actions6.ts`, `DelegateRunner.run` (`apps/runner/src/delegate/delegate.ts:368`), `HireDialog.tsx`,
`HireSheet.tsx`. `sessions/offer.ts` `runtimeProblem` is about availability and keys, not roles: unchanged.

### 5. Adapters

Common: a session is path-limited when `isPathLimitedEdit(agent)` and it is a card shift (chats are read-only already,
`readOnlyCwd: true`, unchanged). The supervisor computes the globs exactly as the guard does
(`effectiveWritableGlobs(guardInput)`, i.e. role globs + architect investigation folder + report path) and passes
them, with the conflicted files, in the start input (new `ShiftStartInput.writeScopeGlobs?: string[]` and
`conflictedFiles?: string[]`). One source of truth for the guard and the box.

- **opencode, Gemini CLI, Codex (harness):** in `start`, after `assertRole`: `pathLimitedEnforcement(...)`; `refused`
  throws `runtime_role_refused: <text>`; `runner-box` computes `writeScopeFor(cwd, globs)` (a `{ok:false}` throws the
  refusal with its reason) and passes `writeScope` into the `HarnessLaunch.sandbox` (`readOnlyCwd: false` can stay;
  the scope wins), `mayCommit: edit && perms.mayCommit` as now.
  Codex: `assertRole` already passes `{ harness }`; the native profile path is refused by the selector before
  `codexPermissions` is ever built.
- **Claude Code on Linux:** new `startPathLimitedBox(input, account, bk)` (put it in a new file, e.g.
  `apps/runner/src/adapters/claude-scoped-box.ts`, called from `start` before `startShiftSession`; `claude-code.ts` is
  already 3 165 lines). It reuses the DevOps-box pieces without the DevOps hardening:
  - `boxedBin()`, `probeBwrap()`, `probeHarnessSandbox()`; any failure throws the refusal (never falls back);
  - settings: `buildShiftSettings(...)` as today (the Edit glob rules stay as defence in depth), with the `sandbox`
    block removed (the box is the boundary, never nested) and `additionalDirectories` set from what the box binds
    (`boundDirsOf`, as `withBoxWorkDirs` does);
  - its own config dir for the box (never the agent's normal Claude config dir, which can hold `.credentials.json`),
    kept per agent so `--resume` works across shifts; nothing secret is written into it;
  - model access, by backend:
    - **direct Anthropic** (subscription login, OAuth token, API key): `modelProxyPlan(modelCredential(account), ...)`
      route + `boxedClaudeEnv`, as the DevOps box; no credential in the box;
    - **gateway** (any model, including a local one at loopback or on the LAN): a route
      `{ prefix: '/gateway', upstream: baseUrl, headers: authStyle === 'x-api-key' ? {'x-api-key': token} :
      {authorization: `Bearer ${token}`}, allowPaths: MODEL_PATHS, allowPrivateUpstream: source !== 'org',
      orgSourced: source === 'org' }`, and in the box `ANTHROPIC_BASE_URL=http://127.0.0.1:3128/gateway`, a stand-in
      `ANTHROPIC_AUTH_TOKEN`, plus the non-secret part of `backendProcessEnv` (model pins,
      `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`, telemetry off). A route is required: inside the box's network
      namespace `127.0.0.1` is the box's own loopback, and `NO_PROXY` skips the proxy for it;
    - **Bedrock, Vertex** (request signing cannot be added by a header route): the credential stays in the claude
      process env as today; `unsetForShell` lists every credential variable and `hiddenFromShell` the Vertex key file
      (bound read-only), `replaceShell: true`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` stays; `cliHosts` are the backend
      hosts (`bedrock-runtime.<region>.amazonaws.com`, or the Vertex region host and `oauth2.googleapis.com`);
  - the sandbox input: `cwd`, `writeScope`, home/scratch/tmp of the box config dir, `gitDirs`, `mayCommit`, `readDirs`,
    toolchains, the `aom` paths, Claude's install read-only, the IPC socket, the egress proxy with `SHELL_DOMAINS` +
    `extraAllowedDomains` + test services as for the other harness runtimes.
- **Claude Code on macOS:** `claude-native`: today's `startShiftSession`, unchanged, and a status line on the card
  ("path-limited edit: Claude Code's own rules and the end-of-shift guard; the runner's sandbox is Linux-only").

### 6. Merges during a path-limited session

- A merge waiting at shift start: its conflicted files join the scope (section 1).
- `aom git merge-main` during the shift (`apps/runner/src/git/architect-git.ts`): when the session runs in a box with a
  scope and the merge leaves a conflict in a file outside the scope, the runner aborts the merge (`git merge --abort`,
  outside the box) and answers "the merge conflicts in files this session cannot write (<files>); it was undone and is
  redone at the start of the next shift". The supervisor keeps the active scope per shift for this check.

### 7. Agent notice

For a boxed path-limited session the runner appends to the session prompt a short block: "Write access in this session:
you can create and change files under <dirs>; you can change (not create) <n> existing files matching <globs>;
everything else is read-only and a write there fails." Without it the agent wastes turns on EROFS errors.

### 8. Docs

- `docs/RUNNER.md`: the Codex restrictions paragraph (~1881), the Q68 roles bullet (~1896), the parity table rows
  "Per-role path scopes" (~1978) and "Writer, architect (path-limited edit)" (~1993): yes on every runtime through the
  runner's sandbox (Linux/WSL2), with the macOS rows; a new section "Path-limited edit" (the mount set, the narrowing,
  the selector table, the refusal text, the guard as second layer, the merge rule).
- `docs/ARCHITECTURE.md` (~2917, ~2925, ~2994): the role check and the `pathScopedWritesNeedsHarness` flag.

## Decision for macOS Claude Code (deviation to note)

The card's literal rule "no runner sandbox, refuse" would remove the architect and writer from every Mac workstation,
which is a behaviour change the card also forbids, and a Seatbelt profile cannot be tested on the devbox. Design
default: Claude Code on macOS keeps today's enforcement, selected explicitly (`claude-native`) and covered by the
selector test; a backlog item adds a Seatbelt path-limited profile with Mac QA. Codex/Gemini/opencode on macOS stay
refused (as today). A non-blocking question to the owner offers "refuse on macOS instead".

## Known behaviour change for Claude Code on Linux

In the box, the claude process reaches the network only through the egress proxy, so `WebFetch` reaches only the
allow-listed hosts (package registries, source hosts, `extraAllowedDomains`), as opencode's and Gemini's web fetch do
today. `WebSearch` keeps working through the model route (server tool) for direct Anthropic. Listed in the docs and in
the same owner question.

## Risks

- **Large change** across shared, runner (sandbox, four adapters, supervisor, git handler) and docs; ~600-900 lines with
  tests. Recorded as large.
- **Claude Code inside the box** is the riskiest part (config dir, resume, credential routes). Mitigation: reuse the
  DevOps-box functions; land and test the harness runtimes first (sections 1-4, opencode/Gemini/Codex), then Claude Code.
- **Tools that save by rename** (write a temp file, rename it over the target) fail on a file bind (EBUSY/EROFS in the
  read-only parent). Inside allowed folders they work. Claude Code, opencode and Gemini write in place; Codex
  `apply_patch` writes in place. The real-sandbox tests cover an in-place edit of a bound file.
- **Ledger 0394161f:** every bind destination must exist; the runner creates allowed folders first and binds only
  existing files; scratch `.git` is never remounted.
- **Do not lift a refusal before its enforcement:** the shared change (section 4) and the adapters' box (section 5)
  land in the same commit series; the shared tests and the runner real-sandbox tests are in the same PR.

## How each acceptance criterion maps

| Acceptance criterion | Where |
|---|---|
| Hire architect/writer on opencode and on the Claude Code gateway with a local model | §4 (shared check, server/web callers, tests) |
| Works a small card end to end on devbox | §5 adapters; manual devbox run by the tester/owner (not automatable here) |
| Writes outside the allowed paths fail on every runtime, by automated tests | §2 + §5; real-bwrap tests per launch path (below) |
| Writes inside the allowed paths succeed | same tests, positive cases |
| Codex/Gemini own sandbox only where proven; selection tested | §3 selector + its table test |
| No sandbox: refused with the guarantee and the reason | §3 `refused`, fail-closed tests in each adapter |
| Role checks no longer refuse by vendor; remaining refusal names the guarantee | §4 |
| Other roles unchanged | §2 (no `writeScope` = same argv), existing sandbox tests |
| Docs | §8 |

## Test plan for the builder

Unit, `packages/shared`: `runtimeRoleProblem` for architect, writer and a custom path-limited role on codex (env
`{}`, `{harness:true}` null; `{harness:false}` starts with "path-limited edit cannot be enforced" and contains no
runtime name), gemini, opencode (null); tester, devops, ceo, shell-less roles unchanged; `codexRoleProblem` default;
`claudeBackendRoleProblem('gateway:qwen3-coder', architect)` null; `isPathLimitedEdit` cases.

Unit, `apps/runner`: `writeScopeFor` on a temp git repo (dir globs, `**/*.md` existing files only, ignored files left
out, literal missing file in `notCreatable`, symlink out of the worktree skipped, `.git`/protected paths skipped, the
cap); `harnessBwrapArgs` with `writeScope` (cwd `--ro-bind` before the writable binds, admin dir writable with
`mayCommit`, `config`/`hooks` read-only) and without (`toEqual` today's argv); `pathLimitedEnforcement` full table;
each adapter: probe failing gives `runtime_role_refused: path-limited edit cannot be enforced on this workstation: ...`
and the launch hook is never called; `backendRoleProblem` architect/writer null.

Real sandbox, `apps/runner` (Linux with bwrap, skipped elsewhere like the existing real-bwrap tests): for each launch
path (Claude Code direct, Claude Code gateway, Codex harness, Gemini CLI, opencode) capture the launch spec through the
adapter's test hook, run it with a stub command instead of the model, and assert: create `docs/new.md` ok; change an
existing `README.md` in place ok; create `src/new.ts` fails and the file is absent; change `package.json` fails and the
content is unchanged; create `apps/x/NEW.md` fails; write through a symlink in `docs/` pointing to `src/` fails;
`ln`/`mv` from `docs/` to `src/` fail; write to the owner's home and to another worktree fail; `git add docs/new.md &&
git commit` succeeds.

Server, `apps/server`: hire and patch an architect and a writer onto opencode, Gemini, Codex and Claude Code with a
`gateway:<local model>`; delegate grants accept them; office-workstation tests unchanged.

Web: HireDialog/HireSheet list architect and writer for opencode, Gemini and Codex.

Left for the tester/owner: the devbox end-to-end run (architect and writer on opencode and on the gateway with a local
model, one small card each, plus a deliberate out-of-scope write visible in the session log), and the full runner and
server suites.
