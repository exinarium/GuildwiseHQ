# Scratch .git stub cleanup: respect live chats and delegates, honour keepScratchGit, clear the step

Scope: `apps/runner` only. This is part 3 of the read-only guard and sandbox clean-up work. Parts 1 and 2 also edit
`supervisor.ts`, so this change stays on the scratch .git path.

## Question

1. At shift start, `cleanScratchGit` removes a scrub-stub `.git` from the agent's scratch folder. It must not do that
   while a live chat or a live delegate of the same agent is using the folder. The held rule must be `agentTmpHeld`.
2. Every path that cleans up a scratch `.git` must receive `keepScratchGit`. When the caller sets it, no path may
   remove the `.git`.
3. Once the `.git` is gone (removed, or already absent), the cleanup's "step entry" must be cleared.

## Findings

### Where a scratch `.git` gets cleaned up today

Two separate code paths touch `<agent dir>/scratch/.git`:

| Path | Code | Rule today |
| --- | --- | --- |
| A. Stub cleanup at shift start | `cleanScratchGit` (`src/sandbox/scratch-git.ts`), called only from `ShiftSupervisor.cleanScratchGitAtStart` (`src/shifts/supervisor.ts:1614`), which runs at `supervisor.ts:2165` | Skips only when `otherShiftOfAgent()` is true. A stub is removed (`rmSync`). Real content is kept and reported (`onRealContent`). |
| B. `repairBrokenGit` inside `ensureSandbox` (`src/sandbox/sandbox.ts:335-352`) | Runs on `[home, scratch, tmp]`, or on `[home, tmp]` when `opts.keepScratchGit` is set | A `.git` with no HEAD or no config is removed when empty, otherwise renamed to `.git.broken-<ts>`. A scrub stub has neither HEAD nor config, so it is always moved aside. |

Callers of `ensureSandbox` (path B) in `src/`:

| Caller | Agent id | `keepScratchGit` today | Holds the agent TMPDIR afterwards |
| --- | --- | --- | --- |
| `shifts/supervisor.ts:2166` (shift start) | the agent | `true` (path A has already run) | yes (`holdAgentTmp`, line 2178) |
| `chat/chat.ts:1311`, `:1399`, `:1475` (three chat start paths) | the agent | **not passed**, so scratch is repaired | yes, right after (`chat.releaseTmp = holdAgentTmp(sandbox)`) |
| `delegate/delegate.ts:397` | `delegateId`, a private sandbox that is wiped at the end | not passed | holds **its own** TMPDIR, not the caller agent's |
| `health/role-smoke.ts:182` | `smoke-<role>` | not passed | no |
| `review/benchmark/card-run.ts:122` | `randomUUID()` | not passed | no |

So a chat start of agent A runs `repairBrokenGit` on A's scratch even while a shift of A is live. It moves the shift's
`.git` aside, which overrides the shift start's own decision to keep it (`keepScratchGit: true` plus the
other-shift rule). This is the gap behind requirement 2: one path ignores the keep.

### What "held" means

- `holdAgentTmp(sb)` / `agentTmpHeld(tmp)` (`sandbox.ts:475-489`) keep an in-process count per agent TMPDIR. Shifts
  (`supervisor.ts:2178`) and chats (`chat.ts:1318/1406/1482`) hold it. Delegates hold only their own private TMPDIR
  (`delegate.ts:406`).
- The key is `agentTmpDir(paths, agentId)`. `sandboxFor(paths, agentId, acct).tmp` returns that value for every
  account, so account-keyed sandboxes share the same hold key (this answers the planner's point (a)). The scratch
  folder is also the same for every account: `join(agentDir, 'scratch')`.
- The existing sweeps already use this rule: `pruneScratch(..., () => agentTmpHeld(sb.tmp))` (`supervisor.ts:1525`,
  `scratch.ts:149`), `cleanAgentTmp`, `removeOrphanAgentTmps` and `Runner.devopsAgentInUse` (`runner.ts:3745`).
- At `cleanScratchGitAtStart` the starting shift does **not** hold the TMPDIR yet: the hold is taken after
  `ensureSandbox`. A hold seen at that point therefore always belongs to someone else (another shift, a chat, or, after
  this change, a delegate). The `finally` at `supervisor.ts:1521` always releases a shift's hold, and a runner restart
  starts with an empty map, so a stale self-hold cannot happen.

### Delegates and the agent's scratch folder

A delegate never builds its sandbox in the caller agent's folder. However, when the caller has `delegateWork`, the
delegate runs with `cwd: caller.work.cwd` (`delegate.ts:438/455`), and that is the caller's working directory. For a
shift without a worktree, the caller's cwd is `sandbox.scratch` (`supervisor.ts:2179`, `delegateWork.cwd = cwd` at
2890). For a chat without a worktree it is also `sandbox.scratch` (`chat.ts:1505`). So a delegate *does* run in agent
A's scratch folder, and its Claude Code can create the scrub stub there.

The delegate's caller holds A's TMPDIR while it lives. But `endCaller` (`delegate.ts:250`) only fires
`session.stop(...)` without awaiting it, and the caller releases its hold right afterwards (`supervisor.ts:1492` and
then `1521`; `chat.ts:416/423`). A delegate can therefore keep running in A's scratch after nothing holds A's TMPDIR.
"A live delegate of the agent" is only covered reliably if the delegate holds the caller agent's TMPDIR itself, for its
whole life. Native Claude Code subagents run inside the caller's process, so the caller's hold covers them.

### The "step entry" (planner's open point (c))

This is the local approval step that real content raises:

- `runner.ts:1478`: `onScratchGitContent: (agentId, path, summary) => this.approvals.needStep({ key: \`scratch.git:${agentId}:${path}\`, kind: 'scratch.git', summary })`.
- `scratch.git` is a page-only step kind (`packages/shared/src/security/local-steps.ts:157/186/205`). The owner is told
  to "move or delete it".
- `Approvals.satisfied()` (`policy/approvals.ts:153`) has no case for `scratch.git`. The step is only dropped after
  `LOCAL_STEP_TTL_MS` (24 h). Nothing calls `clearStep` for it. After the owner deletes the folder, the step stays
  listed as still waiting for up to a day.
- The supervisor's dedup map `scratchGitAlerts` (`supervisor.ts:1591`, keyed by `agent\0path`) is never cleared either.
  If the same content appears again after a fix, no alert is raised.

`approvals.clearStep(key)` exists (`approvals.ts:488`; used for `toolchain.trust`, `devops.ceiling`, `passkey.trust`).
It is a no-op that publishes nothing when the key is absent, so it is cheap to call on every shift start.

## Options

### Requirement 1 (held by a chat or delegate)

| Option | For | Against |
| --- | --- | --- |
| **1a. A `held()` dependency on `cleanScratchGit`, backed by `agentTmpHeld(agentTmpDir(paths, agentId))`; a delegate also holds its caller agent's TMPDIR for its whole life** | Reuses the one existing rule. Covers chats now. Covers delegates even after their caller has released. Also makes `pruneScratch` and `cleanAgentTmp` wait for a lingering delegate. | Adds one field to `DelegateCaller`. |
| 1b. `held()` only, with delegates covered through the caller's hold | Smallest change | Misses a delegate that outlives its caller (fire-and-forget `endCaller`). Fails AC2 in that window. |
| 1c. A new registry of live chats and delegates per agent | Precise | A second notion of "held". The card's constraints forbid it. |

Recommendation: **1a**.

### Requirement 2 (keepScratchGit everywhere)

| Option | For | Against |
| --- | --- | --- |
| **2a. `keepScratchGit` becomes a required field of `ScratchGitDeps`. Every product caller of `ensureSandbox` passes `keepScratchGit` explicitly. Callers that share the agent folder (chats, role smoke) pass `agentTmpHeld(agentTmpDir(paths, agentId))`; callers with a fresh private agent id (delegate, benchmark) pass `false`. A source guard test asserts that every `ensureSandbox(` call in `src/` passes `keepScratchGit`.** | Closes the chat path that overrides the shift's keep. With nothing live, behaviour is the same as today (AC3). The guard test enforces "every caller" without touching about 44 test files. | The guard test is text-based (there is precedent: `devops-ceiling-steps.test.ts:191` reads `src/runner.ts`). |
| 2b. Make `opts`/`keepScratchGit` required in the `ensureSandbox` signature | Enforced by the compiler | `opts` comes after two optional positional parameters. About 44 test files call `ensureSandbox` and would all need edits. Large churn for no behaviour gain. |
| 2c. Chats always pass `keepScratchGit: true` | Simple | Changes today's behaviour for a lone chat: a broken empty `.git` in scratch would no longer be repaired before the chat. That goes against AC3 in spirit. |

Recommendation: **2a**.

### Requirement 3 (step entry)

| Option | For | Against |
| --- | --- | --- |
| **3a. An `onGone(agentId, path)` callback from `cleanScratchGit` when the `.git` is absent or was removed. The supervisor drops its `scratchGitAlerts` entry and calls a new `deps.onScratchGitGone`. The runner calls `approvals.clearStep(scratchGitStepKey(agentId, path))`.** | Follows the existing `onRealContent` / `onScratchGitContent` pattern. Clears both the step and the dedup state. | The step is only cleared at the next shift start of that agent. That matches the card ("once the .git is gone", as the cleanup sees it). |
| 3b. A `scratch.git` case in `Approvals.satisfied()` that `lstat`s `match[1]` | Clears without waiting for a shift | `satisfied()` is policy-only and pure today. It would add filesystem I/O to `listSteps`. It does not reset `scratchGitAlerts`. |

Recommendation: **3a**. 3b can come later as a backlog suggestion if the owner wants faster clearing.

## Design

### 1. `src/sandbox/scratch-git.ts`

Extend `ScratchGitDeps`. Do **not** touch `classifyScratchGit`.

```ts
export interface ScratchGitDeps {
  agentId: string;
  shiftId: string;
  scratch: string;
  /** The caller keeps the .git: it is never removed (nor classified or reported) on this call. */
  keepScratchGit: boolean;
  /** another shift of the same agent runs (or waits to be resumed) */
  otherShiftOfAgent: () => boolean;
  /** a live shift, chat or delegate of the agent holds its TMPDIR (`agentTmpHeld`); a throw counts as held */
  held: () => boolean;
  log: { info(m: string): void; warn(m: string): void };
  onRealContent: (agentId: string, path: string, entries: ScratchGitEntry[]) => void;
  /** the .git is not there (absent, or just removed): the caller drops what it raised for this path */
  onGone: (agentId: string, path: string) => void;
}

/** The local step key of a scratch .git with real content (raised and cleared with the same key). */
export const scratchGitStepKey = (agentId: string, path: string): string => `scratch.git:${agentId}:${path}`;
```

Order of checks in `cleanScratchGit` (any throw lands in the existing outer `catch`, which only warns, so the `.git`
is **kept**: an unknown held state keeps it):

1. `lstatSync(path)`. On `ENOENT`, call `d.onGone(d.agentId, path)` and return, with no log (the existing test "does
   nothing and logs nothing without .git" still holds). On any other error, rethrow to the outer catch, so it warns
   and keeps (today it silently returns; a warn is fine and nothing is removed).
2. `if (d.keepScratchGit)`: `log.info("scratch .git of agent X left alone for shift S: the caller keeps it")`, return.
3. `if (d.otherShiftOfAgent())`: as today.
4. `if (d.held())`: `log.info("scratch .git of agent X left alone for shift S: a chat or delegate of the agent uses its folder")`, return.
   Nothing else in the scratch folder is touched by this function, so "the chat keeps its scratch folder" holds.
5. `classifyScratchGit`. `none` means `onGone` and return (a race). `real` means `onRealContent` and return, as today.
6. `stub` means `rmSync`, the existing info line, then `d.onGone(d.agentId, path)`.

The keep flags are checked before `classifyScratchGit`, as today for the other-shift rule ("check liveness first,
because the stub is re-created during a shift": ledger 07a12f1e). A kept real `.git` is therefore not re-reported
while held. It is reported at the next unheld shift start, which is the same as today's other-shift behaviour.

### 2. `src/shifts/supervisor.ts` (only `cleanScratchGitAtStart` and its call; leave the rest to GWP-511/512)

```ts
private cleanScratchGitAtStart(msg: ShiftStartMsg, sb: Pick<Sandbox, 'scratch' | 'tmp'>): void {
  const agentId = msg.agent.agentId;
  cleanScratchGit({
    agentId, shiftId: msg.shiftId, scratch: sb.scratch,
    keepScratchGit: false, // the shift start owns the decision; ensureSandbox below gets keepScratchGit: true
    otherShiftOfAgent: () => this.otherShiftOfAgent(agentId, msg.shiftId),
    held: () => agentTmpHeld(sb.tmp),
    log: this.log,
    onRealContent: /* unchanged */,
    onGone: (agent, path) => {
      this.scratchGitAlerts.delete(`${agent}\0${path}`);
      try { this.deps.onScratchGitGone?.(agent, path); }
      catch (err) { this.log.warn(`could not clear the scratch .git step: ${String(err)}`); }
    },
  });
}
// call site (~2165):
this.cleanScratchGitAtStart(msg, sandboxFor(paths, msg.agent.agentId, acct));
```

`agentTmpHeld` is already imported (line 369). Add `onScratchGitGone?: (agentId: string, path: string) => void` next to
`onScratchGitContent` in the deps interface (~line 593).

### 3. `src/runner.ts`

```ts
onScratchGitContent: (agentId, path, summary) =>
  this.approvals.needStep({ key: scratchGitStepKey(agentId, path), kind: 'scratch.git', summary }),
onScratchGitGone: (agentId, path) => this.approvals.clearStep(scratchGitStepKey(agentId, path)),
```

### 4. `ensureSandbox` callers (path B)

`ensureSandbox` itself is unchanged: `keepScratchGit` already skips scratch in `repairBrokenGit`. Update the doc comment
of `keepScratchGit` to say that every caller passes it.

- `chat/chat.ts` (all three): `{ keepScratchGit: agentTmpHeld(agentTmpDir(paths, msg.agent.agentId)) }`, evaluated
  **before** the chat's own `holdAgentTmp`. If a shift, chat or delegate of the agent is live, leave its scratch `.git`
  alone. Otherwise repair as today. Pass the chat's logger as `log` if one is at hand (optional).
- `delegate/delegate.ts:397`: `{ keepScratchGit: false }` with a comment ("its own fresh private sandbox; no one else
  uses it").
- `health/role-smoke.ts:182`: `{ keepScratchGit: agentTmpHeld(agentTmpDir(paths, agentId)) }`, the same rule as chats.
- `review/benchmark/card-run.ts:122`: `{ keepScratchGit: false }` (a fresh `randomUUID()` agent).
- `supervisor.ts:2166`: unchanged (`true`).

### 5. A delegate holds its caller agent's TMPDIR

- `DelegateCaller` gets `agentTmp?: string`: "the caller agent's TMPDIR. A running delegate holds it, so the agent's
  scratch is not cleaned under it (it may work there)."
- `supervisor.ts` `delegateCaller(s)`: `...(s.sandbox ? { agentTmp: s.sandbox.tmp } : {})`.
- `chat.ts` `delegateCaller(chat)`: `...(chat.sandbox ? { agentTmp: chat.sandbox.tmp } : {})`.
- `delegate.ts` run (around 392-406 and finally ~531):
  `releaseCallerTmp = caller.agentTmp ? holdAgentTmp({ tmp: caller.agentTmp }) : undefined;`. Take it at the start of
  the `try`, before `ensureSandbox`. Call `releaseCallerTmp?.()` in the `finally` next to `releaseTmp?.()`. Do **not**
  run `cleanAgentTmp` on the caller's tmp from the delegate. That stays the caller's job.

## Risks

- **Merge contact with GWP-511/512 in `supervisor.ts`**: this card touches only `cleanScratchGitAtStart`, its single
  call line, the deps interface line next to `onScratchGitContent`, and `delegateCaller`. Keep the edits there.
- **The caller's own hold at shift start**: confirmed not taken yet when the cleanup runs. A test that a lone shift
  still removes a stub guards against a future reorder.
- **A delegate holding the caller's tmp longer**: end-of-shift `cleanAgentTmp` and `pruneScratch` of the caller become
  no-ops while a stopped delegate is still exiting. That is the intended safety direction, and the next shift end or
  sweep cleans up.
- **The chat's `keepScratchGit` is computed before its own hold**: if computed after, a lone chat would always keep.
  The builder must read `agentTmpHeld` before `holdAgentTmp`.
- **The in-process map**: holds are per runner process. Chats, delegates and shifts all run in the runner process, so
  this is complete.

## Acceptance criteria → design → tests

| AC | Design | Test |
| --- | --- | --- |
| A live chat holding the folder: shift start leaves `.git` and the contents alone | `held()` check (step 4), backed by `agentTmpHeld` of the agent tmp (chats hold it) | `scratch-git.test.ts`: `held: () => true` keeps the stub, logs one info line, does not call `onGone`. `supervisor.test.ts` (describe "a leftover .git in the agent scratch folder", ~line 884): `const release = holdAgentTmp(sandboxFor(h.runner.paths, A))` (what `chat.ts` does), stub plus `notes.txt`, run a shift of A, then the `.git/commondir` and `notes.txt` are still there and a "left alone" log line names A. Release in `finally`. |
| The same for a live delegate | The delegate holds `caller.agentTmp` for its whole life (Design §5) | `delegate.test.ts`: a caller with `agentTmp` set; inside the scripted child session, `agentTmpHeld(agentTmp)` is true; after the run it is false. Also cover a failure or timeout path. Combined with the supervisor hold test above, this covers AC2. |
| Nothing held: behaves as today | Unchanged code path when every flag is false | Existing tests in `scratch-git.test.ts` and `supervisor.test.ts` stay green. `mk()` defaults: `held: () => false`, `keepScratchGit: false`, `onGone: vi.fn()`. |
| Every caller passes keepScratchGit; when set, the `.git` is kept | `ScratchGitDeps.keepScratchGit` is required; explicit values at all 6 `ensureSandbox` call sites | `scratch-git.test.ts`: `keepScratchGit: true` keeps a stub and does not call `otherShiftOfAgent`, `held` or `onGone`. Existing `sandbox-broken-git.test.ts:38` covers `ensureSandbox`. New guard test (for example `scratch-git-callers.test.ts`): read every `.ts` under `src/`, find each `ensureSandbox(` call outside its definition, and assert that its argument text contains `keepScratchGit`. Fix it if the count changes. Chat path: in `chat.test.ts` (or a small new test), hold agent A's tmp, put a stub in A's scratch, start a chat of A, and the `.git` is still there. Without the hold it is moved aside as today. |
| The step entry is gone after removal or when absent | `onGone` → `scratchGitAlerts.delete` plus `clearStep(scratchGitStepKey)` | `scratch-git.test.ts`: `onGone` is called with `(a1, <scratch>/.git)` after a stub removal and when there is no `.git`. It is not called for real content, held, other shift or keep. `supervisor.test.ts`: real content gives one `scratch.git` step; delete `.git`; run a second shift of A; `steps()` is empty. Then put the same real content back and run a third shift: the step and the warn are raised again (the dedup was reset). |
| Automated tests for each case | as above | Also run `agent-tmp-cleanup`, `agent-tmp-root`, `sandbox-broken-git`, `scratch-prune`, `delegate` and `chat` unit tests. Unit tests only; `*-real.test.ts` files are left for the testers. |

## Out of scope / follow-ups

- Clearing the `scratch.git` step without a shift start (option 3b) can be a backlog suggestion if wanted.
- `classifyScratchGit` stub rules are unchanged.
