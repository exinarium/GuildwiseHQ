# GWP-488: Path-limited edit, loose ends (design)

Target: `development`. Repository: GuildwiseHQ (`apps/runner`, `apps/web`). Base: `ca800b065`.

## Question

GWP-441 left five loose ends:

1. A main-branch merge that conflicts outside the write scope.
2. Architect and writer chats on Claude Code that do not run in the scoped box.
3. `closeScopedConfigDir` copies back every transcript in the box's config dir.
4. `spawnScoped` does not clean up when a start fails.
5. There are no tests of the hire dialogs on each runtime.

What must change, where, and how is each point tested?

## Findings (code as of the base commit)

### P1: merges

- `mergeMainIntoCard` (`apps/runner/src/git/sync-main.ts:198`) leaves a conflict in the worktree (`conflict_in_card`). It aborts only when git failed without a conflicted file (l.324-328).
- `finishMainSync` (`apps/runner/src/shifts/supervisor.ts:4997`) leaves the conflict for the architect in an `investigate*` stage and aborts it for everyone else (`skipped_conflict`).
- `resumeMainMerge` (l.5042) inherits a merge left by an earlier architect shift. That merge can hold the earlier shift's uncommitted, partly resolved files.
- `architectMergeMain` (`apps/runner/src/git/architect-git.ts:66`, `aom git merge-main`) runs while the session is already in its box, and it leaves a conflict in place.
- **The write scope already includes conflicted files at shift start.** `writeScopeFor` (`sandbox/write-scope.ts:135`) adds every file from `git diff --diff-filter=U` that it can bind: a regular file inside the worktree, not a symlink, not under `.git`, not a protected git pointer, and not a file that is missing in the worktree. This is documented in `docs/RUNNER.md` §"Path-limited edit" ("Conflicted files of a merge waiting at shift start join the scope").
- So at shift start, only conflicted paths that cannot be bound are out of reach: a symlink, `.gitmodules` or another protected path, a modify/delete or rename conflict whose file is missing, or a scope over 2000 files.
- **Mid-shift is different.** The bind mounts are fixed when the box starts, so any conflicted file outside the active scope cannot be written. GWP-441 §6 designed the abort for this case, and RUNNER.md l.2064-2065 lists "aborting such a merge automatically is a follow-up".
- The supervisor does not know the active scope. The adapters compute it: Claude Code in `pathLimitedScope` (`claude-code.ts:1745`), and Codex, Gemini and opencode through `harnessWriteScope`.
- `ShiftStartedSyncMain.result` is a wire enum in `packages/shared` (`protocol/runner.ts:2361`, `events/card.ts:618`). Adding a value would change the shared API, which the card forbids.

### P2: chats

- `startChat` (`claude-code.ts:2713`) always goes to `startChatSession` (l.2768). That path uses Claude Code's own sandbox with `buildMentionWorkSettings` (a work mention) or `buildChatSettings` (read-only).
- **A work mention of an architect or writer is not confined at the OS level today.** Claude's sandbox lets the shell write anywhere in the card worktree; only the `Edit(...)` glob rules (a tool allow-list) stop the edit tools. Shifts run in the box.
- In `apps/runner/src/chat/chat.ts:1486-1501`, a chat with the card worktree on this workstation is a **work** chat (`mentionWork` and the agent has edit or shell, Claude Code only) or a **read-only mention** (`readOnly: true`). Without a worktree, `cwd` is the agent's scratch folder.
- Ledger d84119b7 (owner): a platform without proven OS confinement refuses the architect and writer, and Claude Code's Edit rules do not count. GWP-487 (same group, built first) works on macOS.

### P3: transcripts

`closeScopedConfigDir` (`claude-scoped-box.ts:263`) copies every `projects/*/*.jsonl` back into the agent's real config dir. The box's config dir is writable from inside the box, so a session can plant `projects/<any key>/<another session id>.jsonl` and overwrite another session's transcript (a chat's, another shift's). With two sessions of one agent at the same time, the one that closes last also overwrites the other's copy.

### P4: failed starts

- A throw before `launch` (bin lookup, model credential, `scopedClaudeSandbox`): the caller's `catch` runs `end()` (own settings dir, skill lease, `closeScoped`), and `start` runs `bk.cleanup()`. This path is fine.
- A spawn error (ENOENT) or a process that exits at once: `spawnSession` reports `startFailed` and **runs `onExit`** (`process-session.ts:154-185`), which runs `launch.cleanup()`, `bk.cleanup()` and `s.end()`. This path is fine.
- **Leak 1:** `spawnSession` throws synchronously after `launch` succeeded (for example `mkdirSync(dirname(logFile))` fails, or execa refuses its arguments). `launch.cleanup()` is never called, so the egress proxy and the `aom-eg-*` temp dir stay.
- **Leak 2:** `launchInHarnessSandbox` (`harness-session.ts:90`) throws after `startEgressProxy` (shim write, `wrapInHarnessSandbox`) or in it. The proxy and the temp dir stay, and the caller has no handle to release them.
- `end` is not guarded against a second call.
- "Session registry entry": `spawnScoped` writes no `SessionRegistry` record. The supervisor records a session id only after the stream reports it. The per-session live marker is the session's own settings folder (`openSessionSettings`, whose manifest the skill lease reads), together with the lease. Both are released by `end()`.

### P5: hire dialogs

- `HireDialog`: role, runtime select and model; `agentPlacementProblem` drives the `hire-runtime-problem` callout, and `hire-sandbox-warning` shows for an unsandboxed runtime. Its "From a pack" tab renders `HirePackAgentForm`, which has `pack-hire-sandbox-warning`.
- `CrewHireDialog` always hires on `claude-code` (`crew-sandbox-warning`).
- `HirePackDialog` has a `ModelSelect` (`<runtime>/<model>`) and **no** sandbox warning or role check.
- There is no separate "path-limited" control. The path-limited option is whether the architect or writer can be placed on a runtime. `RUNTIME_GUARANTEES[*].pathScopedWrites` is true on every runtime, so no refusal is shown.
- Existing patterns to follow: `apps/web/src/test/crew-hire.test.tsx` (station/runtime fakes, `sandbox: 'enforced' | ...`) and `agent-ux.test.tsx`.

## Options and decisions

### P1: which scope counts

- **Option A (recommended):** the scope is the one the session actually gets.
  - At shift start this is `writeScopeFor(wt, globs, { conflicted })`, so conflicted regular files join it as today and the architect resolves them. Only conflicted paths that cannot be bound abort the merge.
  - Mid-shift it is the scope the running box was started with, so any conflicted path outside it aborts the merge.
  - This matches the card's reason ("the agent can never resolve such a conflict") and keeps the architect's documented merge-resolution role.
- **Option B:** use only the glob scope, so any conflict outside `docs/**` and the existing `*.md` files aborts, even at shift start.
  - Every source-code conflict would be aborted and pushed to the completion merge (the DevOps conflict flow), and the architect could no longer resolve main merges.
  - This is a large behaviour change the card does not ask for, and it removes a documented feature. Rejected.

### P2: where chats go

- On Linux/WSL2 with a passing probe, work chats **and** read-only mentions of a path-limited agent go to the box. They use the same selector as shifts (`pathLimitedEnforcement`).
- Where enforcement is `refused` (macOS, a failing probe):
  - A **work** chat is refused with the same `runtime_role_refused: path-limited edit cannot be enforced ...` text as a shift (ledger d84119b7: chats get the same protection as shifts). If GWP-487 lands a macOS enforcement, work chats use exactly that path.
  - A **read-only** mention keeps today's path. It has no write access to the worktree in any form, and read-only chat is a guarantee of every role, not of path-limited edit, so refusing it would remove Mac mentions for no gain.

### P4: where to fix leak 2

Fix it inside `launchInHarnessSandbox`, the only code that holds the proxy before it returns. This changes only the failure path of Codex, Gemini and opencode: a leaked proxy is now closed. Nothing changes on success. Say so in the handoff.

## Design

### P1: abort a merge that conflicts outside the scope

1. In `sandbox/write-scope.ts`, add:
   ```ts
   /** The paths (worktree-relative) a session with `scope` cannot write: not a scope file and not under a scope folder. */
   export function outsideScope(cwd: string, scope: WriteScope, rels: string[]): string[]
   ```
   It uses `join(cwd, rel)` and the existing `within`. A rel that starts with `..`, is absolute, or is under `.git` always counts as outside.
2. In `git/sync-main.ts`, change `mergeMainIntoCard`:
   - New option: `scopeCheck?: (conflicted: string[]) => string[]` (it returns the out-of-scope paths).
   - New outcome: `| { result: 'aborted_out_of_scope'; files: string[]; outOfScope: string[]; main: string }`.
   - In the conflict branch (after `files` is computed, l.321), when `scopeCheck` returns a non-empty list: run `git merge --abort`, then **check** that `rev-parse HEAD === head` (the head read at l.259), that there is no `MERGE_HEAD` (`mergeInProgress`), that no file is unmerged, and that `git status --porcelain --untracked-files=no` is empty.
   - If any check fails, return `{ error: 'the merge of main could not be undone cleanly: ...' }` and never claim success. Otherwise return the new outcome.
   - Without `scopeCheck`, the behaviour is unchanged.
   - The precondition stays as it is: a clean tree. `architectMergeMain` already refuses a dirty tree, and `finishMainSync` runs on a fresh worktree.
3. In `shifts/supervisor.ts`:
   - Move the globs computation at l.3059 into a helper, `private scopeGlobsOf(msg)`, and use it in both places.
   - `finishMainSync`: only in the branch that would leave the conflict (architect, `investigate*`), and only when `isPathLimitedEdit(msg.agent)`, pass
     ```ts
     scopeCheck: (files) => {
       const r = writeScopeFor(wt, this.scopeGlobsOf(msg) ?? [], { conflicted: files });
       return r.ok ? outsideScope(wt, r.scope, files) : files; // a refused scope (>2000 files): nothing is writable
     }
     ```
     Pass it to `mergeMainIntoCard` for any path-limited agent: other roles abort anyway, so it is harmless.
   - On `aborted_out_of_scope`: set `s.syncMain = { result: 'skipped_conflict', files: r.files }` (the wire value is unchanged) and store the paths in a **separate** local field, `s.syncMainOutOfScope = r.outOfScope`. `s.syncMain` is spread onto the wire as is (supervisor l.3177), so it must not get a new key. Also `this.log.warn(...)`, plus `this.addProgress(s, 'status', 'note: the latest main conflicts in files this session cannot write (<paths>); the merge was undone')`. Do not push `r.main` into `s.mainShas`.
   - `mainSyncNote`: pass `s.syncMainOutOfScope`. When it is set on `skipped_conflict`, add the line "It conflicts in files you cannot write (<paths>): the merge was undone and the card branch is as before. Work on it as it is."
   - `resumeMainMerge`: **no abort.** An inherited merge may hold uncommitted resolution work, and the card forbids losing it. Keep it as it is.
   - `architectGit` (l.5916): add to `ctx`
     ```ts
     ...(s.session?.writeScope ? { scopeCheck: (f: string[]) => outsideScope(wt, s.session!.writeScope!, f) } : {})
     ```
4. Make the active scope visible: add `writeScope?: WriteScope` to `RuntimeSession` (`adapters/types.ts`). Each adapter that computed a scope attaches it to the session it returns (`Object.assign(session, { writeScope: scope })`, as `guardConfig` is attached at `claude-code.ts:2435`):
   - Claude Code: `start` → `startShiftSession` / `spawnScoped`.
   - Codex: `codex.ts:1511`.
   - Gemini: `gemini.ts:1216`.
   - opencode: `opencode.ts:942`.

   A session without a scope gets no field, so nothing changes for it.
5. `git/architect-git.ts`:
   - `ArchitectGitContext.scopeCheck?` is passed through to `mergeMainIntoCard`.
   - On `aborted_out_of_scope`, **do not** call `recordMainSha`. Return `{ ok: false, error: 'The merge conflicts in files this session cannot write (<outOfScope>); it was undone and the card branch is as before. It is merged again at the start of the next shift.' }`.
6. Docs:
   - `docs/RUNNER.md` l.2064-2065: replace "is a follow-up" with the rule.
   - `apps/web/src/help/articles/troubleshooting.md` §merge-main-skipped-conflicted: add one line: "If the merge conflicts in files the architect may not change (outside its write scope), the runner undoes the merge and the card goes ahead on its branch as it is; the merge is tried again at the next architect shift."

### P2: chats in the scoped box

In `adapters/claude-code.ts`:

1. Add `chatScope(input: ChatStartInput): { kind: 'none' } | { kind: 'box'; scope: WriteScope } | never`. It throws `runtime_role_refused` for a work chat where enforcement is refused.
   - The gate is `!devops && !input.devopsBox && roleKey !== 'ceo' && !input.reviewRun && !input.intake && isPathLimitedEdit(input.agent)`, and the `cwd` is the card worktree (`input.work`, or `input.readOnly` with `cwd !== input.sandbox.scratch`). Otherwise the result is `none`.
   - `pathLimitedEnforcement({ runtime: 'claude-code', platform, probe: () => this.host.scopedProbe?.() ?? scopedBoxProbe(platform) })`.
   - When it is `runner-box`:
     - a work chat gets `writeScopeFor(cwd, input.agent.permissions.writableGlobs)`, and `{ ok: false }` throws the refusal;
     - a read-only mention gets `{ dirs: [], files: [] }`. An empty scope makes `cwd` read-only (`harnessMounts` binds `cwd` writable only without a scope).
   - When it is `refused`, a work chat throws `runtime_role_refused: <reason>` (GWP-487's macOS path replaces this if it lands) and a read-only mention returns `none`.
2. In `startChat`, call it before `backendSession` (as `start` does with `pathLimitedScope`) and pass the result into `startChatSession`.
3. In `startChatSession`, follow `startShiftSession` l.2449-2463 and 2536-2566:
   - `openScopedConfigDir({ agentDir: dirname(input.sandbox.home), agentConfigDir, sessionRef: `chat-${input.chatId}-${randomBytes(4).toString('hex')}`, cwd, resumeSessionId })`. The ref is unique, so a second turn or session of the same chat never removes this dir.
   - Swap `configDir`, and pass `closeScoped` into `end`.
   - Build the settings as today, then `delete chatSettings.sandbox`.
   - No `linkCredentials` (remove `.credentials.json`), and `sessionHooks(dir, parser, account, false)`.
   - Then `return await this.spawnScoped(input, { cmd, dir, ownDir: own.dir, scope, bk, parser, hooks, end, chat: { aomOnlyShell: !input.work } })` instead of `shielded` + `spawnSession`.
   - Everything else in the chat path (MCP file, skills, subagents, instructions) stays.
4. Generalise `spawnScoped` to `input: ShiftStartInput | ChatStartInput`, with a `chat?: { aomOnlyShell: boolean }` field:
   - `harnessTestServices(input, roleKey, !!s.chat)`, so a chat gets no test services.
   - `aomOnlyShell: s.chat?.aomOnlyShell`, passed to `launch`. A read-only mention's shell runs only `aom`, as every harness chat does.
   - `mayCommit`: `!!input.work && edit && mayCommit` for a chat (a read-only mention never commits).
   - `addDirs` does not exist on a chat input; use `[]`.
   - `this.policy(...)` must accept the chat input: check its parameter type.
5. A work chat keeps `workPolicy` (the split git dir and own clone) for its `readDirs`. `gitDirs` stays `gitDirsOf(cwd)`.
6. Agents without a path-limited scope, DevOps, the CEO, review runs, intake, plain scratch chats and other runtimes are untouched: the `none` branch is today's code.

### P3: copy back only the session's own transcript

- Change the signature to `closeScopedConfigDir(dir, agentConfigDir, own: { cwd: string; sessionId?: string })`.
  - Copy back only `transcriptFile(dir, own.cwd, own.sessionId)`. If that is not a plain file, fall back to `findTranscriptAnywhere(dir, own.sessionId)` (the same id only) and copy it to the same `projects/<key>/<id>.jsonl` under `agentConfigDir`.
  - Keep the existing rules: `SAFE_SESSION`, plain files and folders only, never through a symlink, never over a non-file.
  - Without a valid `sessionId`, copy nothing. The agent's dir keeps the original of a resumed transcript, because the box only ever had a copy.
  - Always `rmSync(dir)`.
- **The session's id** is `parser.sessionId`, the id Claude reported in its stream. It is also the id the supervisor records for resume, and it covers a resume that Claude gave a new id (`SessionRegistry.record` `inheritFrom`).
- The parser is created after `closeScoped` is set up, so bind it late: `let ownSession: () => string | undefined = () => undefined;` set after `new ClaudeStreamParser()`, and `closeScoped = () => closeScopedConfigDir(scopedDir, agentConfigDir, { cwd: input.cwd, sessionId: ownSession() })`. Do the same in the chat path.
- Subagent transcripts (`projects/<key>/<id>/subagents/`) are not copied today and stay that way.

### P4: release everything when a scoped start fails

1. In `spawnScoped`, wrap everything after `launch` in `try { return spawnSession(...) } catch (err) { await launch.cleanup(); throw err; }`.
   - Do not call `s.end()` or `bk.cleanup()` here: the callers' `catch` already does (`startShiftSession` l.2601, `start` l.1733, and `startChat` l.2761 for the chat path). Calling them twice must still be safe, see 2.
2. Make `end` idempotent in `startShiftSession` and `startChatSession`: `let ended = false; const end = () => { if (ended) return; ended = true; ... }`. `launch.cleanup` is already idempotent. Check that `bk.cleanup` (`removeVertexKey`) and `lease.release` are safe twice; if not, guard them the same way.
3. In `harness-session.ts` `launchInHarnessSandbox`, put everything after `mkdtempSync` in try/catch. On a throw, run `await proxy?.close().catch(() => {})` (if it started), then `rmSync(dir, { recursive: true, force: true })`, and rethrow.
4. Other running sessions are safe:
   - The scoped dir is per shift id or per unique chat ref.
   - `own.remove()` removes only this session's own folder.
   - `lease.release()` releases this session's lease only.
   - `launch.cleanup()` closes this session's own proxy.

### P5: web tests

Add a new file, `apps/web/src/test/hire-runtimes.test.tsx`, built on the fetch fakes of `crew-hire.test.tsx`. One station has four runtimes: `claude-code`, `codex`, `gemini`, `opencode`. Each runtime is `available`, and its `sandbox` state is set per case. Use `it.each` over the runtimes:

- **HireDialog (built-in role):**
  - For roles `architect` and `writer`, each runtime is in the Runtime select. Choosing it shows **no** `hire-runtime-problem`, and submit posts `runtime: <id>`. This is the path-limited option.
  - Contrast case: a custom role with `edit`, an empty `writableGlobs` and a non-Claude runtime shows the problem callout, or whichever case `agentPlacementProblem` still refuses (see ledger a949ff1b; if none remains, assert the accepted state and say so).
  - The selected runtime unsandboxed shows `hire-sandbox-warning` with that runtime's reason, and submit needs the confirmation (`acknowledgeUnsandboxed: true`).
  - The selected runtime sandboxed and another runtime unsandboxed shows no warning.
- **HireDialog "From a pack" (`HirePackAgentForm`):** the same runtime × sandbox matrix on `pack-hire-sandbox-warning`.
- **CrewHireDialog:** for each runtime, only that runtime is unsandboxed. The warning (`crew-sandbox-warning`) shows only when that runtime is `claude-code`, because crews hire on Claude Code. This pins that another runtime's state never gates a crew.
- **HirePackDialog:** for each runtime, `ModelSelect` offers that runtime's models, choosing one posts `runtime`/`model`, and the dialog shows no sandbox warning. That records today's behaviour: this dialog has none (see the follow-up below).

## Acceptance criteria mapped to the design and tests

| AC | Design | Test (builder adds) |
|---|---|---|
| P1 out of scope → aborted, HEAD back, no MERGE_HEAD, no markers, clean, paths reported | `mergeMainIntoCard` `scopeCheck` + verified abort; `architectMergeMain` error; `finishMainSync` note | `sync-main.test.ts`: temp repo; card branch and main both change `src/a.ts`; `scopeCheck` from `outsideScope(wt, {dirs:[wt/docs], files:[]})` → `aborted_out_of_scope`, `outOfScope: ['src/a.ts']`, HEAD = pre-merge sha, `mergeInProgress` false, `git status --porcelain` empty, `git grep '^<<<<<<<'` finds nothing. `architect-shift.test.ts` (or a new `merge-main-scope.test.ts`): `aom git merge-main` with a session `writeScope` → refused text names the paths, `mainShas` unchanged. `finishMainSync`: a conflicted **symlink** (cannot be bound) → `skipped_conflict` with a note |
| P1 in-scope or no scope → as before | `scopeCheck` absent or empty | Same file: conflict only in `docs/x.md` with that scope → `conflict_in_card` as before. Without `scopeCheck` → as before. A shift-start conflict in `src/a.ts` (a regular file joins the scope) → `conflict_in_card`. Existing `sync-main`, `architect-shift` and `aom-git-push` tests still pass |
| P2 architect and writer, mention and work chat → scoped box, write outside refused | `chatScope` + `spawnScoped` for chats | `claude-scoped-box.test.ts`: extend `world()` with `startChat({ work, readOnly })`. For architect and writer × (work, read-only mention): `launches.at(-1).sandbox.writeScope` is set (work: contains `<cwd>/docs`; mention: empty); `harnessMounts` binds `cwd` read-only; `CLAUDE_CONFIG_DIR` is under `config/scoped/chat-`; a mention has `aomOnlyShell`. With real bwrap: `expectScopedWrites(..., { blockedFile: 'package.json' })` |
| P2 no scope or other runtimes → as before | `none` branch | A builder's work chat and a business role's chat → no launch (unchanged path). A work chat on macOS → refusal text. A read-only mention on macOS → unchanged path, no launch. Codex, Gemini and opencode chat tests unchanged |
| P3 two sessions: only its own transcript back | `closeScopedConfigDir(dir, agentDir, {cwd, sessionId})` | `claude-scoped-box.test.ts`: two scoped dirs A and B of one agent. A holds `A.jsonl`, a forged `B.jsonl` and `settings.json`; the real dir holds `B.jsonl` = "b-original" and `settings.json` = "real". Close A → the real `A.jsonl` = A's content, `B.jsonl` and `settings.json` unchanged, A's dir gone. Close B → `B.jsonl` = B's content. Without `sessionId` → nothing copied. Update the existing test at l.145-177 to the new signature (keep its symlink case) |
| P4 forced failure → dir, temp files, proxy, registry released; error reaches caller; cleanup twice is a no-op | try/catch around `spawnSession`; idempotent `end`; `launchInHarnessSandbox` catch | `claude-scoped-box.test.ts`: `world()` with `launch` returning a `cleanup` spy and `logFile` under a regular file (`spawnSession` throws ENOTDIR): `start('architect')` rejects; cleanup spy called once; no `config/scoped/zz`; no own settings folder; registry file unchanged. Also: a `bin` that does not exist (spawn ENOENT) → exit event `startFailed`, the same resources gone. `harness-session` test: `wrapInHarnessSandbox` forced to throw (for example `sandbox.cwd` missing, or `vi.spyOn`) → no `aom-eg-*` dir left and the proxy socket closed |
| P5 each dialog × each runtime | tests only | `apps/web/src/test/hire-runtimes.test.tsx` as above |
| Suites, typecheck, lint | | `pnpm --filter runner test`, `pnpm --filter web test`, typecheck, lint |

## Risks

- **P2 behaviour change on Linux for architect and writer chats:** `WebFetch` reaches only allow-listed hosts (as in their shifts, ledger d84119b7 (2)), and a read-only mention's shell runs only `aom`, which its Claude rules already require. Work mentions on macOS are refused until GWP-487 provides the macOS path. Say this in the handoff and the help/RUNNER.md text.
- **P2 config dir:** the chat's transcript lives in the agent's real config dir, and `hasSession` and `resumeFor` read it there. P3 copies the session's own transcript back, so a chat resume keeps working. Test a resumed chat turn: `resumeSessionId` set → the transcript is copied into the box, and the new content is back after close.
- **P1 merge-tree path:** a conflict is detected in the private merge repo and then redone in the worktree (`git merge --no-ff`). The abort must use the worktree (`git -C wt merge --abort`), never the merge repo.
- **`writeScopeFor` creates folders** (`docs/` ...) when `finishMainSync` calls it. It does the same at session start, and git ignores empty folders. Harmless.
- **Group order:** GWP-487 changes `path-limited.ts` and the macOS rule. Build P2 on top of its merged code: read its diff first, and if it changes `pathLimitedEnforcement`, chats follow its result.
- **Size:** about 250 lines of product code across sync-main, architect-git, supervisor, write-scope, four adapters, claude-scoped-box and harness-session, plus about 500 lines of tests. Recorded as large.

## Follow-up (backlog, not this card)

`HirePackDialog` has no sandbox warning or confirmation for an unsandboxed runtime and no role/runtime check, unlike `HireDialog` and `HirePackAgentForm`. It should get the same warning and `acknowledgeUnsandboxed` flow.
