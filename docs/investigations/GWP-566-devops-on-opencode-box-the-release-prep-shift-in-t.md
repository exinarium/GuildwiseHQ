# GWP-566: Box the release-prep shift (outer box with the guard shell) on every DevOps runtime (design)

Status: design for build, revised after GWP-565 landed (section 10).
Repository: GuildwiseHQ (apps/runner, packages/shared, docs, apps/web help).
Group: opencode-devops. Depends on GWP-565 (Docker gatekeeper and tool-folder write in opencode's outer box, landed in
`0a77d732d`).
Design base: `development` at `081e77a82`, re-checked at `0a77d732d`. Designs followed: GWP-519 (section 4.6), GWP-443 (R4),
GWP-223 (the release-prep guard), GWP-518 (the guard shell), GWP-563 (the scan-in-box routing pattern).

## 1. The question

Release prep (`kind: 'release_prep'`, a DevOps agent writes one docs or video task in a detached worktree of the release
work) runs **unboxed** on Claude Code under the PreToolUse guard hook (GWP-223). opencode refuses it, because opencode never
runs DevOps outside the runner's box (`devopsWorkProblem(opencode, _, 'prep')`, `opencodeDevopsRefusal`). The card asks for
release prep to run in the runner's **outer box with the guard shell** on every DevOps runtime (Claude Code and opencode), with:

1. the release clones given to the box as once ("write-once") grants;
2. the release branch frozen inside the box;
3. the push leaving only through the runner, with no push credentials in the box;
4. a refusal with a reason when the box or the guard shell cannot be set up (never a run outside the box);
5. the same release-prep result as today on Claude Code.

The Gemini CLI and Codex are not in this card: GWP-576 ("DevOps on the Gemini CLI and Codex can do the same work as on
Claude Code") owns them. They keep refusing release prep here (section 4.1).

## 2. Findings (checked against the code)

### 2.1 How release prep runs today

| Step | Where | What |
|---|---|---|
| Routing | `policy/devops-route.ts routeDevopsShift` ~120 | `release_prep` is not a request shift: `hold` (a local yes) or `asBefore` (auto). `devopsWorkOfRoute` maps both to work `prep`. |
| Runtime rule | `runner.ts` `devopsRouteProblem` → shared `devopsWorkProblem(..., 'prep')` | Every runtime in `RUNTIME_GUARANTEES` (opencode, Codex, Gemini): refused, naming the approval ceiling. Claude Code on a backend model (gateway, Bedrock, Vertex): refused, naming all three guarantees. Claude Code on a Claude model: allowed. |
| Worktree | `supervisor.ts`, `git/release-prep-task.ts addPrepTaskWorktree` | A **detached** linked worktree `<paths.worktrees>/release-prep-<task8>` of the project's main clone, at the work ref `refs/guildwise/docs-prep/<run>/work`. Its git admin dir (HEAD, index) and all objects and refs live in the **main clone's** `.git`. Rejected without `releaseBranch` (GWP-223). |
| Guard | `devops/requests.ts devopsGuardFor` | `shiftKind: 'release_prep'`, `protectedBranches` and `frozenBranches` = `[releaseBranch]`, `approvedCommands: []`, no `access`. |
| Start | `supervisor.ts` `adapter.start` | No `devopsMode`, no `boxRequestId`, no `devopsBox`, no `boxAudit`. |
| Claude Code | `claude-code.ts startShiftSession` ~2349 | Unboxed. Claude Code's own sandbox plus the hook, per-session guard file (`guardFileFor`). Throws when the guard cannot be attached (~2381). |
| opencode | `opencode.ts start` ~1375 | `opencodeDevopsWork` → `'prep'` → `runtime_role_refused`. |
| Codex, Gemini | `codex.ts start` ~1867, `gemini.ts start` ~1493 | `harnessDevopsRefusal` → `harnessDevopsWork` → `'prep'` → `devopsWorkProblem(..., 'prep')` → refused. **Only this shared rule** keeps prep out of `launchHarnessDevopsBox`'s ordinary outer box. |
| Finish | `supervisor.ts` → `finishPrepTask` / `finishPrepProposal` | The **runner** checks the changed files against `writable`, folds everything (the agent's commits and the files left in the worktree) into **one** commit with the runner's identity, and moves the work ref under the repo lock (`recordTip`, Rule C). |
| Push | `git/release-docs-prep.ts` `commit` step, phase `push` (`commitPush`, `pushFastForwardFrom`) | The runner pushes, later, from the private merge repository, without force, only after every repository prepared. **The release-prep shift itself never pushes.** |
| End | `supervisor.ts` `removePrepTaskWorktree` | The worktree is removed when the shift ends. |

So the push already goes through the runner (requirement 3 is mostly about proving the box *cannot* push). The planning
note's `git/completion.ts pushBranch` is the card-branch push and plays no part in release prep (recorded in the thread).

### 2.2 What the outer box gives today, and what release prep must not get

`box/launch.ts boxSandbox` (outer, ~742): the request folder, the config dir and tmp writable; `<root>/devops-tools`
writable; the card worktrees, `~/.ssh` and `~/.gitconfig` read-only. `boxWorkDirs` (~825) lists devops-tools as writable and
`.ssh`/`.gitconfig` as `credentials`. Both adapters add: once and Always grant folders (by fd, recorded in
`devops-grant-folders.json`), the tool-folder write (`openOuterToolchainWrite`, fd binds; since GWP-565 on opencode too), the
Docker gatekeeper (`startBoxDockerGate`; since GWP-565 on opencode too), GitHub's download hosts when the tool write opened
(`impliedHosts`), `outerEgress` (the project's git remotes and deploy hosts), `GIT_SSH_COMMAND` through the proxy, and web
search on the model route (Claude Code).

For release prep that is too much: `~/.ssh` and `~/.gitconfig` are push credentials, `outerEgress` is the way to the git
remotes, and `GIT_SSH_COMMAND` is the ssh path. None of the grants, the tool write or Docker is needed (the prep
instructions forbid installing, building and starting servers).

### 2.3 Why the generic grant mechanism cannot carry the release clone

- `box/folder-check.ts openGrantFolder` refuses a git work tree and anything inside `.git` and the worktrees folder
  (never-list). The prep worktree is both.
- `recordGrantFolder` puts the folder in `devops-grant-folders.json`, and `git/git.ts git()` then **refuses to run git**
  there. `finishPrepTask` runs git in the worktree, so the prep would always fail.

So the release clone needs a dedicated, unrecorded, per-shift grant. Section 4.4 defines it.

### 2.4 The mount order already works for a writable folder under the read-only card worktrees

`harnessBwrapArgs` sorts mounts parents first, so `<root>/worktrees` (read-only) is bound before
`<root>/worktrees/release-prep-x` (writable cwd), and `protectedGitPaths(cwd)` binds the worktree's `.git` pointer file
read-only after it. On macOS the Seatbelt profile allows writes only under `writePaths` (no deny on the worktrees), so the
cwd is writable there too, but the `.git` pointer is not protected (section 4.5).

### 2.5 The guard already freezes the release branch

`frozen_branch` (`guard.ts`, tests `devops-guard-frozen.test.ts`): push of any kind, delete, `branch -f/-m/-D`,
`update-ref`, checkout, and `reset`/`commit`/`merge`/`rebase` on the checked-out frozen branch. The card fence
(`cardFence`) also refuses any write command whose cwd is under `<root>/worktrees`, which includes the prep worktree (same
as today on Claude Code; the agent writes with its file tools). The guard shell runs `aom devops-guard --shell-check` with
the same file, so opencode gets the same verdicts.

### 2.6 What still lets a push through the guard

A push whose destination is explicitly another branch from another directory (`git -C <main clone> push origin HEAD:x`) is
not refused by `frozen_branch` or the card fence. Today on Claude Code it only fails for lack of a remote or credentials.
AC4 wants it refused in the box. Section 4.6 adds a release-prep push rule.

## 3. Options

| Topic | Option | Verdict |
|---|---|---|
| Box level | A. The **outer** box with the guard shell, narrowed by a `releasePrep` profile (no credentials, no tool folder, no grants, no Docker, no egress besides the model) | **Chosen.** It is what the card and the GWP-519/443 designs name. It keeps the guard file, the guard shell (opencode) or hook (Claude Code), the card fence, the frozen-branch rule and the audit. |
| | B. The **inner** box (no guard at all, mounts only) | Rejected: no per-command refusal, no audit of the commands, and AC2/AC3 ask for guard refusals. Also not what the designs say. |
| | C. A third box level `prep` | Rejected: `BoxLevel` drives config dirs, Claude settings builders (`forRunnerBox`), the macOS profile and snapshots. A flag on the outer plan is smaller and leaves the existing outer plan byte-for-byte unchanged. |
| Release clone grant | A. The prep worktree is the box's request folder (its one writable folder), opened for this shift only, never recorded or remembered; the clone (objects, refs, admin dir, config, hooks) and the worktree's `.git` pointer read-only | **Chosen** (2.3, 2.4). |
| | B. Through `openBoxGrants` as an Allow-once folder | Rejected: refused by `openGrantFolder`, and the grant record makes the runner's git refuse the worktree (2.3). |
| Push rule | A. New guard setting `noPush` for release prep: every `git push` / `git send-pack` refused | **Chosen** (AC4). GWP-223 rejected this as broader than needed then; AC4 now asks for it. Release prep never pushes, so no legitimate work is lost. |
| | B. Rely on the mounts and missing credentials only | Rejected: AC4 asks for a refusal, not a network failure. Kept as defence in depth. |
| Supervisor state | A. A separate `ActiveShift.prepBox` flag | **Chosen.** `DevopsMode` is persisted, routed and held (approved-requests, hold texts, RPC gating); widening it would touch every `devopsMode` reader. |
| | B. A new `DevopsMode` `'prep'` | Rejected for the reason above. |
| Which guarantee runtimes may run prep (revised) | A. `prep` follows the outer rule for every runtime with `devopsGuardShell` | **Rejected after review** (section 10): Codex and Gemini now have `devopsGuardShell` (GWP-509), and their `launchHarnessDevopsBox` has no prep narrowing, so prep would run in their ordinary outer box with `~/.ssh`, `~/.gitconfig`, `GIT_SSH_COMMAND` and the remotes. |
| | B. A new guarantee flag `devopsPrepInBox` (opencode only), as GWP-563's `devopsScanInBox` | **Chosen.** Codex and Gemini keep a prep refusal until GWP-576 builds their narrowing. |

## 4. Design

### 4.1 Shared: `packages/shared/src/models/runtimes.ts` (revised)

Add one guarantee flag, as GWP-563 did for scans:

```ts
// RuntimeGuarantees
/**
 * GWP-566: the runner runs this runtime's DevOps release prep in its outer box, narrowed for release prep (no credentials,
 * no grants, no tool folder, no Docker, the release work as the only writable folder), with the guard shell (needs
 * `devopsGuardShell`). Without it release prep is refused here.
 */
devopsPrepInBox?: boolean;

// RUNTIME_GUARANTEES[OPENCODE_RUNTIME]: add
//   // release prep runs in the outer box, narrowed for it, with the guard shell
//   devopsPrepInBox: true,
// Codex and Gemini: unchanged (no flag) until GWP-576.
```

`devopsWorkProblem`, the `RUNTIME_GUARANTEES` branch (after `devopsRuntimeProblem`, `box` and `scan`, which stay as they are):

```ts
if (work === 'prep' && !(g.devopsPrepInBox && g.devopsGuardShell))
  return devopsGuaranteeProblem(
    ['approval'],
    `${g.short}'s safety box cannot narrow itself for ${DEVOPS_WORK_TEXT.prep} yet (no git credentials, the release work as its only writable folder): use Claude Code or opencode for the DevOps engineer that prepares releases`,
  );
// work === 'outer' | 'prep': the outer box, where the runner's guard shell checks each command (GWP-518)
if (!g.devopsGuardShell)
  return devopsGuaranteeProblem(['approval'], `${g.short} starts its shell where the runner cannot check each command against the approvals yet, which ${DEVOPS_WORK_TEXT[work]} needs: use Claude Code for it`);
if (env.guardShellMissing)
  return devopsGuaranteeProblem(['approval'], `the runner's command guard cannot be put in front of ${g.short}'s shell on this workstation (${env.guardShellMissing}), which ${DEVOPS_WORK_TEXT[work]} needs`);
return null;
```

Claude backend branch (gateway, Bedrock, Vertex: `claudeBackendRoleProblem` runs first and passes for all three since
GWP-443 step 6b):

```ts
if (work === 'box' || work === 'outer' || work === 'prep') return null;
```

- The `outer` texts for work `outer` must stay byte-identical (tests pin them); `DEVOPS_WORK_TEXT[work]` gives the same
  words for `outer`.
- Update the `DevopsWork` doc comment (`prep`: release prep in the outer box, narrowed for it, with the command guard) and
  the `devopsWorkProblem` doc comment (drop "release prep runs outside any box, under Claude Code's command guard only";
  name `devopsPrepInBox`).
- Export a small helper next to `devopsScanInBox` if a caller needs it (`devopsPrepInBox(runtime)`); none is required.
- **No change** to `ReleasePrepShiftSchema`, `DevopsShift` or the protocol: the server already sends `releaseBranch`
  (GWP-223). No server change.

### 4.2 Runner routing (`policy/devops-route.ts`, `runner.ts`)

- `routeDevopsShift`, the `msg.kind !== 'devops'` branch: when `deps.boxMissing` is set and the shift is a DevOps agent's
  `release_prep`, return a `refuse` **before** a hold, exactly in the shape GWP-563 added for a scan in the box:
  `{ route: 'refuse', reason: <text>, blocked: { cause: 'box', missing: deps.boxMissing, command: localCommand(runnerCli(policy), 'setup') } }`.
  Text (a `prepBoxBrokenText(missing)` next to `boxBrokenText`): `Release prep runs only in the runner's safety box, which
  cannot start on this computer: <reason>. Nothing was run. Fix it, then run \`guildwise-runner setup\` again.` Never ask
  a yes for a prep the box would refuse (AC6). This applies to Claude Code too (a deliberate change, risk R1).
- `devopsRouteProblem(route, msg, guardShellMissing, env)` already passes the adapter's guard-shell reason and the harness
  env; with 4.1 an opencode prep is refused only when the guard shell cannot run here (AC6), and Codex/Gemini prep is
  refused with the 4.1 text.
- The rest of the routing is unchanged (`hold` with `devopsRequests: 'ask'`, `asBefore` with `auto`).
- The server requeues a rejected prep start and fails the task with the reason after `RELEASE_PREP_MAX_REJECTIONS` (3)
  (`docs-prep-tasks.ts`). `runtime_role_refused` and the box reason are not in `PASSING_REJECTIONS`, so the reason reaches
  the release run. No server change.

### 4.3 Supervisor (`shifts/supervisor.ts`)

1. `ActiveShift.prepBox?: true`. Set in `handleStart` when `msg.kind === 'release_prep' && msg.agent.isDevops`, so the
   auto path, the path after a local yes and the resume after a runner restart all box it. Nothing reads it from the
   server.
2. One id helper in `devops/requests.ts`: `prepBoxId(shiftId) = \`prep-${shiftId}\`` (passes `SAFE_ID`, 41 chars).
3. At the start, for `s.prepBox`, pass:
   ```ts
   boxRequestId: prepBoxId(msg.shiftId),
   releasePrepBox: { worktree: s.prepTask.path, clone: s.prepTask.repoPath },
   boxAudit: (entries) => this.boxAudit(s, entries),   // the trusted proxy audit (Claude Code, and opencode since GWP-564)
   ```
   and **never** `devopsBox`, `dockerGate`, `toolchainWrite`, `outerEgress`, `ceilingRoots`, `onceWriteFolders` or
   `alwaysWriteFolders`. `devopsGuard` is the existing release-prep guard (`devopsGuardFor`, plus 4.6). Do not call
   `recordOutsideRun` or `noteOutside` (no tool folder is writable).
   Reject before the start, with reason `internal`, when `s.prepBox && !s.prepTask` ("the release work is not checked out:
   the safety box has no folder to write").
4. `boxAudit`: check it handles a shift without `msg.devops` (prep). If it keys on the request id, use the shift id for
   prep.
5. RPCs: unchanged. Prep is not `devopsMode === 'box'`, so `insideBoxRpc` gating does not apply, as today.
   `aom prep done` / `prep fail` reach the runner over the IPC socket bound into the box.
6. `finishPrepTask` / `finishPrepProposal` and `removePrepTaskWorktree`: unchanged. The result (one commit by the runner,
   the work ref, the proposal check) is produced exactly as today (AC5).

### 4.4 The box plan (`box/launch.ts`, `adapters/types.ts`)

```ts
// adapters/types.ts, ShiftStartInput
/**
 * GWP-566: a release-prep shift in the outer box. `worktree` (= cwd) is the box's only writable work folder, for this
 * shift only (never recorded or remembered); `clone` is the project's main clone, read-only (git reads the worktree's
 * objects and admin dir there). With it the box gets no credentials, no tool folder, no grants, no Docker, no egress.
 */
releasePrepBox?: { worktree: string; clone: string };

// box/launch.ts, BoxPlanInput.outer
outer?: {
  devopsTools: string;
  cardWorktrees: string;
  realHome: string;
  /** GWP-566: release prep: no devops-tools write, no ~/.ssh or ~/.gitconfig (no git credentials in the box). */
  releasePrep?: true;
};
```

`boxSandbox` with `outer.releasePrep`: leave `devopsTools` out of `writable` and skip the `.ssh`/`.gitconfig` binds. Do
the same in `boxWorkDirs` (devops-tools not in `writableIn`; `credentials: []`) so the Claude settings never list
devops-tools for prep. The card worktrees stay read-only. Every existing outer plan is unchanged
(`devops-subscription-box-snapshot.test.ts` must pass untouched).

Resulting prep box (Linux): writable = the prep worktree (cwd), the box config dir (with HOME) and tmp. Read-only = the
system, the runner's bin and `aom`, the CLI install, toolchains, the card worktrees, the main clone (secret files masked by
`scanMasksFor`), the guard folder. The worktree's `.git` pointer file is read-only (`protectedGitPaths`). The clone's
objects, refs, `config`, `hooks` and the worktree's admin dir (HEAD, index) are read-only: **the box can write the task's
files but cannot commit, amend, reset, rebase, or create, move or delete any ref** (EROFS), and the guard refuses those
commands first (2.5). This is the "write-once grant": the clone's content can be filled during this one shift, its
history cannot be rewritten, and nothing of the grant outlives the shift (the runner removes the worktree, and the next
prep gets a fresh one).

### 4.5 Adapters

Put `PREP_WRITE_TEXT` and a small `releasePrepBoxProblem(input)` (the backstop check) in `box/devops-launch.ts`, used by
every adapter, so they cannot disagree:

```ts
export const PREP_WRITE_TEXT =
  'release prep writes only its task files in its working directory; do not commit or push: the runner commits your files after `aom prep done`';

/** GWP-566: why this release-prep start cannot get the narrowed outer box, or null. */
export function releasePrepBoxProblem(input: ShiftStartInput): string | null {
  const prep = input.releasePrepBox;
  if (!prep || !input.boxRequestId) return "release prep runs only in the runner's safety box";
  if (input.devopsBox || input.dockerGate || input.toolchainWrite || input.outerEgress
      || input.onceWriteFolders?.length || input.alwaysWriteFolders?.length || input.ceilingRoots?.length)
    return 'release prep gets no grants, no Docker, no tool folder and no network in the safety box';
  if (resolve(input.cwd) !== resolve(prep.worktree)) return "release prep's working folder is not its release work";
  return null;
}
```

**Claude Code (`adapters/claude-code.ts`)** (line numbers at `0a77d732d`)

- `startShiftSession` ~2349 already sends `boxRequestId && isDevops` to `startBoxedSession` (level `outer`, as
  `devopsBox` is absent). Before that line, add the fail-closed check (AC6): for a DevOps `release_prep`,
  `releasePrepBoxProblem(input)` non-null throws `runtime_role_refused: <problem>`. The old unboxed check (~2381) becomes
  unreachable for DevOps; keep it as is for safety.
- `startBoxedSession` (Linux, ~1802), when `input.releasePrepBox` is set (`const prep = ...`):
  - Backstop: `releasePrepBoxProblem` again (the start may be called directly).
  - No toolchain write: do not call `openOuterToolchainWrite` (~1842; it returns null for an absent `toolchainWrite`
    anyway, keep it that way), so no tool fds and no `impliedHosts`. No `startBoxDockerGate` (~1971). No `openGrants`;
    `pathGrant = { roots: [], unavailable: PREP_WRITE_TEXT, boxHome, deny }`, `dockerRoute { kind: 'outer', docker: false }`.
  - Guard file as today (`devopsGuard(guardDir, ...)`), with the release-prep guard input. Throw when it cannot be written.
  - `planInput.outer.releasePrep = true`; `cloneDirs = [...(input.readDirs ?? []), prep.clone]` (deduplicated).
  - No `GIT_SSH_COMMAND` (~2056: skip it for prep), no `outerEgress` hosts or endpoints, no implied download hosts. Keep
    `cfg.extraAllowedDomains`, the model route and web search exactly as the outer box (the model sees what it saw before).
  - Instructions: the grant lines with `PREP_WRITE_TEXT`.
  - `auditOf` already maps `release_prep`.
- `startMacBoxedSession` (~2155): same narrowing (the profile must not read `~/.ssh`/`~/.gitconfig` for prep: add
  `gitCredentials: false` (or the equivalent) to the profile input, and deny writes to the worktree's `.git` pointer file
  with a `(deny file-write* (literal <worktree>/.git))` entry). Unit-test the profile text; Mac QA required, as for the
  existing Mac box.

**opencode (`adapters/opencode.ts`)** (line numbers at `0a77d732d`; GWP-565 kept the structure, section 10)

- `opencodeDevopsWork` stays (`release_prep` → `prep`). `opencodeDevopsRefusal` then returns null for prep when the guard
  shell can run (4.1). Add: a prep start where `releasePrepBoxProblem(input)` is non-null → refused (fail closed).
- `start()` → `startBoxed(input, false)` → `outer` (no `devopsBox`). In `startBoxed`, `const prep = shift?.releasePrepBox`:
  - The outer refusal at ~997 uses work `prep` for a prep start (same guard-shell rule, the prep wording), and the prep
    backstop (`releasePrepBoxProblem`) runs there too, **before** `openOuterToolchainWrite` (~1116) and before any grant or
    gatekeeper is opened.
  - `tcw` stays null for prep (no `toolchainWrite` reaches it; do not call `openOuterToolchainWrite` for prep), so no tool
    fds and no `impliedHosts`; `startBoxDockerGate` (~1214) is not called (no `dockerGate`). The `DOCKER_HOST` /
    `DOCKER_CONTEXT` deletion for `outer` stays (harmless and right).
  - Skip `openBoxGrants`. `pathGrant = { roots: [], boxHome, deny: devopsGrantExtraDeny(), unavailable: PREP_WRITE_TEXT }`.
    The guard file through `outerGuardConfig` (it now derives `docker: !!s.dockerGate` and `toolchainWrite: tcw?.write ??
    null`, which are `false` and `null` for prep) and the guard shell exactly as the outer box.
  - `planBase.outer.releasePrep = true`; `cloneDirs` + `prep.clone`.
  - No `GIT_SSH_COMMAND`, no `outerEgress` (hosts or endpoints). Keep the model routes and `devopsBoxPrivateEndpoints` as the
    outer box.
  - The guard folder is removed on exit and on a failed start, as today (the GWP-565 `try`/`catch` already does it, and
    `tcw?.release()` / `docker?.close()` are no-ops for prep).
- opencode's DevOps box is Linux only (`boxMissing`: "opencode runs only on Linux here"), so a prep on opencode on macOS is
  refused with that reason (AC6). No Mac work for opencode in this card.

**Codex and Gemini (`box/harness-devops-box.ts`)** (added in the review, section 10)

- No prep support (GWP-576). 4.1 keeps refusing them in `harnessDevopsRefusal`. Add a backstop at the top of
  `launchHarnessDevopsBox`: a shift carrying `releasePrepBox`, or `kind === 'release_prep'`, or a guard with
  `shiftKind: 'release_prep'`, throws `runtime_role_refused: <the 4.1 prep refusal>`, so a later change to the shared
  table can never send prep into the un-narrowed harness outer box.

### 4.6 Guard (`devops/guard.ts`, `devops/requests.ts`, `box/devops-launch.ts`)

- `GuardConfig.noPush?: boolean` and `DevopsGuardInput.noPush?: boolean`. `devopsGuardFor`'s release-prep branch sets
  `noPush: true`; `devopsGuardConfig` copies it (`...(guard.noPush ? { noPush: true } : {})`). The Claude Code
  `devopsGuard` builder uses `devopsGuardConfig`; check it copies the field too.
- New rule `push_through_runner`, judged in `judgeSegment` next to `frozen_branch`, only when `cfg.noPush`: any
  `git push` or `git send-pack` (after `gitSubcommand`, any `-C`, any refspec) is refused:
  `Release prep never pushes: the runner commits your files after \`aom prep done\` and pushes the release work itself.`
  Add it to `GUARD_RULE_GUARANTEE` (~3000) with the approval guarantee.
- DevOps shifts and chats have no `noPush`, so nothing changes for them.

### 4.7 Docs

- `docs/RUNNER.md`: the runtime matrix rows that say release prep is refused on opencode, a gateway, Bedrock or Vertex
  (drop it for those; Codex and Gemini still refuse it), the backend paragraph, the per-runtime list, and a short "Release
  prep in the safety box" paragraph next to the writer-work section: the outer box with the guard, the worktree as the only
  writable folder for the shift, the clone read-only, no credentials and no egress besides the model, the runner commits
  and pushes, fail closed.
- `apps/web/src/help/articles/devops-and-hygiene.md`: release prep now runs on opencode and on a gateway, Bedrock or Vertex
  in the safety box; still not on the Gemini CLI or Codex.
- What's new: one entry under `apps/web/src/whats-new/entries/` following the existing pattern (GWP-565 added
  `2026-12-23-devops-opencode-docker-tools.md`).

### 4.8 Data model and API

No server schema, migration, event or wire change. Shared: the `devopsPrepInBox` guarantee flag (optional) and
`devopsWorkProblem` behaviour for `prep` only. Runner internal: `ShiftStartInput.releasePrepBox`,
`BoxPlanInput.outer.releasePrep`, `ActiveShift.prepBox`, `prepBoxId`, `GuardConfig.noPush` / `DevopsGuardInput.noPush`,
rule `push_through_runner`, `PREP_WRITE_TEXT`, `releasePrepBoxProblem`. All optional fields, so old callers and the
snapshot are unchanged.

## 5. Tests

| # | File | What |
|---|---|---|
| T1 | `packages/shared/test/devops-guarantees.test.ts` (and the runtimes tests) | `prep`: opencode null; opencode with `guardShellMissing` names the approval ceiling and the reason; **Codex and Gemini refused with the 4.1 prep text** (also Codex with `harness: true`); Claude model null; gateway, Bedrock **and Vertex** null; an unknown backend refused as before. The `outer` texts are unchanged. |
| T2 | `apps/runner/test/devops-guard-matrix.test.ts` | Flip the prep rows: opencode `prep` null, refused with the guard shell missing; gateway/Bedrock/Vertex prep null; Codex/Gemini prep still refused. `devopsWorkOfRoute` unchanged. |
| T3 | `apps/runner/test/quiet-approvals.test.ts` and a routing unit test | Prep still `hold` / `asBefore`; with `boxMissing` set, a DevOps prep is `refuse` with the box reason and `blocked.cause: 'box'`, before any hold (as the GWP-563 scan test). |
| T4 | `apps/runner/test/opencode-devops-box.test.ts` | Flip "keeps release prep … refused". New: a prep start (`kind: 'release_prep'`, `boxRequestId: 'prep-<id>'`, `releasePrepBox`, the release-prep guard) launches the outer box with the guard shell; cwd = worktree writable; the clone in `readDirs`; no `fdBinds` (no grant, no tool-folder fds); no `.ssh`/`.gitconfig` in `readonly`; no devops-tools in `writable`; env has no `GIT_SSH_COMMAND`, `SSH_AUTH_SOCK`, `GH_TOKEN`, `GITHUB_TOKEN`, `GIT_ASKPASS`, `DOCKER_HOST`; no download hosts in the egress; the guard file has `frozenBranches: [release]`, `shiftKind: 'release_prep'`, `noPush: true`, docker false, no toolchain write; nothing recorded in `grantFolders`; `afterToolchainWriter` never called. Backstop: prep with `dockerGate`, `toolchainWrite`, `outerEgress`, `alwaysWriteFolders` or a cwd other than the worktree is refused before any fd or gatekeeper opens; prep without `releasePrepBox` is refused; with `guardShellProbe` returning a reason, refused naming it, nothing launched. |
| T5 | same file, guard-shell checks on the prep config (`runGuardShellCheck`, as 518's tests) | AC2/AC3/AC4 refusals: `git commit --amend`, `git reset --hard HEAD~1`, `git update-ref refs/heads/<release> X`, `git branch -f <release> X`, `git checkout <release>`, `git push -f origin <release>`, `git push origin HEAD:refs/heads/other`, `git -C <clone> push origin x`, `git send-pack ...` are refused (rule named); `cat`, `git status`, `git diff` allowed; each check sends an audit entry with `shiftKind: 'release_prep'`. |
| T6 | `apps/runner/test/guard-shell-sandbox.test.ts` or next to `opencode-devops-outer-real.test.ts` (real bwrap, skipped where it cannot run, like its neighbours) | A real prep box on a temp clone with a detached worktree: writing a file in the worktree works; writing `.git` (pointer), `<clone>/.git/refs/heads/x`, `<clone>/.git/worktrees/<name>/HEAD` and `<root>/worktrees/other` fails (EROFS); `test -e ~/.ssh` and the real home's `.ssh` are absent; `git status` in the worktree works. |
| T7 | Claude Code: `apps/runner/test/release-prep-guard.test.ts` and a box test next to the existing Claude box tests | A DevOps prep reaches `startBoxedSession` (outer) with the same plan rules as T4 (no credentials, no tool folder, no grants, no Docker, no `GIT_SSH_COMMAND`, the clone read-only, the guard file with `noPush`); a prep without `releasePrepBox` throws `runtime_role_refused`; the existing tests (without branch → rejected; non-DevOps prep judged as before) pass. `devops-subscription-box-snapshot.test.ts` unchanged. macOS profile unit test: no `.ssh`/`.gitconfig` read rule and the `.git` write deny for prep. |
| T8 | Supervisor: a fake-adapter test (next to `release-prep-guard.test.ts`) | Auto and after-yes starts of a DevOps prep carry `boxRequestId = prep-<shiftId>`, `releasePrepBox`, `boxAudit`, and none of the outer extras; then `aom prep done` with files in the worktree → `finishPrepTask` makes one commit on the work ref with the same files as before (compare with a run of the same fixture through today's path: same tree, same message, same files list) (AC5). An adapter that throws on the box → `shift.rejected` with the reason, no session. |
| T9 | `apps/runner/test/devops-guard-frozen.test.ts`, `devops-guard-for.test.ts` | `noPush` rule table; `devopsGuardFor` release-prep result gains `noPush: true` (update the `toEqual`); devops shifts unchanged (no `noPush`; `git push origin dev-working` still allowed). |
| T10 | Codex and Gemini (new, section 10): the harness DevOps box tests (`codex`/`gemini` DevOps box test files) | A Codex and a Gemini prep start is refused with the 4.1 text and nothing is launched; `launchHarnessDevopsBox` called directly with a `releasePrepBox` shift throws before any mount, fd or guard file. |
| T11 | Regression | Runner: `release-docs-prep*.test.ts` (the runner push of the work ref), `pushable-tips`, `private-pushes`, `guard-shell*.test.ts`, `devops-guard-shell.test.ts`, `opencode-devops-runner.test.ts`, `opencode-devops-outer-real.test.ts`, `quiet-approvals`, `devops-guard-matrix`, and the files `aom graph impact` lists for `launch.ts`, `devops-launch.ts`, `harness-devops-box.ts`, `opencode.ts`, `claude-code.ts`, `requests.ts`, `guard.ts`, `devops-route.ts`. Shared: the runtimes tests. Server: `release-docs-prep` tests (no change expected). Typecheck runner and shared. |

E2E: `e2e/tests/devops-runtimes.spec.ts` and the release-docs-prep spec need no change; the tester confirms (if
`devops-runtimes.spec.ts` asserts the opencode prep refusal text, it is a tester change).

Manual (devbox, tester or owner): a release run with Write changelog on a DevOps engineer on opencode with a local model,
then on Claude Code: each task finishes, the work ref gets the runner's commit, the DevOps command log shows the prep
commands with `release_prep`, and a `git push` attempted by the agent is refused.

## 6. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| 1 opencode prep runs in the outer box with the guard shell and completes | 4.1, 4.2, 4.3, 4.5 (opencode) | T1, T2, T4, T8, manual |
| 2 release clones are write-once grants; a rewrite from inside is refused | 4.4 (worktree as the shift's only writable folder, clone and git metadata read-only, unrecorded, removed at the end), 2.5 guard | T4, T5, T6 |
| 3 release branch frozen: force-push, reset, branch move refused | existing `frozen_branch` + card fence (2.5), read-only refs (4.4) | T5, T6, T9 |
| 4 push only through the runner; no credentials; direct push refused | 4.4 (no `.ssh`/`.gitconfig`), 4.5 (no `GIT_SSH_COMMAND`, no egress), 4.6 (`noPush`); the runner's push unchanged (2.1) | T4, T5, T6, T7, T11 |
| 5 same boxed prep on Claude Code; existing tests pass | 4.5 (Claude Code), 4.3.6 (result unchanged) | T7, T8, T11 |
| 6 box or guard shell setup failure refuses with a reason, never unboxed | 4.2 (refuse before hold), 4.5 (adapter backstops, the harness backstop and the unboxed throw), 4.1 (guard shell missing) | T3, T4, T7, T8, T10 |

## 7. Risks

- **R1 Claude Code workstations without a working box.** Today release prep runs there unboxed; after this card it is
  refused with the box reason (AC6), and the release step fails after 3 rejections with that reason. This is intended
  (fail closed, the card's AC6). Say it in RUNNER.md and the what's-new entry. If the owner wants a Claude Code fallback,
  it is a one-line routing change, but it contradicts AC6.
- **R2 Prep model behaviour.** The box keeps the outer box's model route and web search, so the writer sees the same tools.
  Shell writes in the worktree were already refused by the card fence on Claude Code; opencode writes with its own file
  tools, which only the mounts judge (the worktree is writable, everything else is not). The runner's file check at
  `aom prep done` is unchanged.
- **R3 A clone too big for `scanMasksFor`** is not bound; then `git status` fails in the box, but writing the files and the
  runner's finish still work. No instruction change is needed, because the prep instructions do not rely on git.
- **R4 Conflicts.** GWP-576 (Codex and Gemini parity) will touch the same `devopsWorkProblem` prep branch and
  `launchHarnessDevopsBox`: it sets `devopsPrepInBox` for them once their box narrows for prep (it can reuse
  `releasePrepBoxProblem`, `PREP_WRITE_TEXT` and `outer.releasePrep`).
- **R5 macOS.** The Claude Code Mac box for prep is unit-tested only (profile text); Mac QA required, as for the existing
  Mac box.
- **R6 Silent widening (found in the review).** Any future runtime that gets `devopsGuardShell` does not get prep unless it
  also sets `devopsPrepInBox`; the harness backstop (4.5) holds even if the table is changed by mistake.
- **Size.** About 270-320 changed lines of product code over shared, the box plan, three adapters' start paths, the
  supervisor, routing and the guard, plus about 400 lines of tests. Security-relevant and across several modules:
  recorded as large.

## 8. Assumptions about GWP-565 (checked after it landed, section 10)

| # | Assumption | Result |
|---|---|---|
| A1 | GWP-565 keeps `OpencodeAdapter.startBoxed`'s outer structure and adds Docker and the tool write inside it. | **Holds.** Guard file and shell in `<configDir>.guard`, `outerGuardConfig` via `devopsGuardConfig`, `openBoxGrants`, `boxSandbox` with `outer` are all kept; 565 added `openOuterToolchainWrite` (`tcw`) before the grants, a `try`/`catch` around the grants, `startBoxDockerGate` inside the launch `try`, and `impliedHosts` only when `tcw` opened. 4.5 places the prep branch on this (backstop before `tcw`). |
| A2 | The prep path never sends `dockerGate`/`toolchainWrite` and refuses them itself. | **Holds.** 565 removed `OPENCODE_OUTER_LACKS` and `outerBoxLacks`; the prep design never used them. `releasePrepBoxProblem` is the prep's own backstop. |
| A3 | GWP-565 does not change `boxSandbox`'s outer mounts or `BoxPlanInput.outer`. | **Holds.** 565 did not touch `box/launch.ts`; the tool write is fd binds added by the adapter, which prep never opens. |
| A4 | GWP-565 does not change `devopsWorkProblem` for `outer`/`prep`. | **Holds for 565, but 4.1 had to be re-applied on top of other landed changes** (section 10): Codex and Gemini gained `devopsGuardShell` and Vertex joined `DEVOPS_BOX_BACKENDS`. |

## 9. Recommendation

Build in this order: (1) shared rule with `devopsPrepInBox` (4.1, T1, T2); (2) guard `noPush` (4.6, T9, T5 table); (3) box
plan flag (4.4, T6); (4) `releasePrepBoxProblem` and the harness backstop (4.5, T10); (5) opencode prep start (4.5, T4, T5);
(6) Claude Code prep start (4.5, T7); (7) supervisor and routing (4.2, 4.3, T3, T8); (8) regression (T11) and docs (4.7).

## 10. Assumption review after GWP-565 landed (2026-12-23, at `0a77d732d`)

Checked: `git diff be82eba00 0a77d732d` (the GWP-565 merge: `opencode.ts`, `claude-code.ts`, `devops-launch.ts`, one line in
`guard.ts`, no `launch.ts`, no shared change) and `git diff 081e77a82 0a77d732d` over shared, `box/`, the adapters, the
routing and the supervisor.

1. **A1-A3 hold.** Only the placement details in 4.5 were updated (line numbers, `tcw`, the gatekeeper, `impliedHosts`).
2. **A4 holds for GWP-565 itself, but section 4.1 was wrong against the landed code.** The original 4.1 let `prep` follow
   the outer rule for every runtime with `devopsGuardShell` and said "Codex and Gemini keep a refusal for prep (no
   `devopsGuardShell`)". Since GWP-509 (Card 13, `5c516527d`) Codex and Gemini **have** `devopsGuardShell: true`, and
   their start goes `harnessDevopsRefusal` → `launchHarnessDevopsBox`, which has no prep narrowing (it binds `~/.ssh` and
   `~/.gitconfig`, sets `GIT_SSH_COMMAND` and opens the project's remotes). The original 4.1 would therefore have sent
   Codex and Gemini prep into that box: a regression against AC4. Fix: the `devopsPrepInBox` guarantee flag (opencode
   only), a new prep refusal text for the guarantee runtimes without it, and a backstop in `launchHarnessDevopsBox`
   (4.1, 4.5, T1, T2, T10). Codex and Gemini prep is GWP-576's.
3. **Vertex.** The original said "Vertex keeps its refusal". Since GWP-443 step 6b (`969c52314`) Vertex is in
   `DEVOPS_BOX_BACKENDS`, so `claudeBackendRoleProblem` passes and Vertex prep follows the gateway and Bedrock (allowed in
   the box). T1/T2 updated.
4. **Routing.** GWP-563 landed the same "refuse before hold when the box is missing" shape for a scan in the box
   (`boxBrokenText`, `blocked.cause: 'box'`); 4.2 now reuses that shape.
