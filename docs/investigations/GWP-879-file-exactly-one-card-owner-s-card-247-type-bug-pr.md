# GWP-879: a test environment must not install inside a submodule of the card worktree; check output in the alert; fresh check runs

Base: `development` (2.0) at a7252d1ff. Compared with `origin/main` where it matters.

## 1. The question

On 2026-12-29 (devbox, GWP-793 and GWP-877, repository Guildwise-Cloud with GuildwiseHQ as the submodule `core/`), the
card worktree got `core/node_modules` (with `.modules.yaml` and `.pnpm`). Guildwise-Cloud's
`scripts/check-core-install.sh` then stopped every type check, the handoff checks `typecheck 2` and `typecheck 3`
refused every handoff "without naming a file", the Desk alert did not say why, and a refused result seemed to stay until
an empty commit. For each of R1, R2 and R3: does it still happen on 2.0, and what is the smallest fix?

## 2. Summary

| | Still happens on 2.0? | Evidence | What the builder does |
|---|---|---|---|
| R1 run plan installs inside `core/` of the card worktree | **No.** A test environment never runs a plan step in the card worktree | `RunManager.prepare` (`apps/runner/src/runs/manager.ts:521-563`), `replayPlan` (`:972-1032`), `cwdIn` (`:1470-1473`) | Regression test only, no product code |
| R2 the "cannot run" alert and the agent's refusal show no output | **Partly.** The agent's refusal already shows the **last** 20 lines (ANSI stripped) for an error or timeout. The Desk alert shows nothing of the output, and nobody sees the **first** lines when the output has more than 20 lines | `refusalText` (`apps/runner/src/checks/run.ts:694-704`), `tail: lastLines(...)` (`:1250-1254`, `:1285-1287`), `brokenCheckAlertBody` (`apps/server/src/commands/handoff-checks.ts:23-34`) | Add `head` (first lines) to the evidence; show it in the refusal and in the alert |
| R3 a refused check is not run again after a change outside git | **Partly.** `error` and `timeout` results (the GWP-793 case, "failed without naming a file") are never cached, so they run again on the next handoff. A `failed` result (findings named, as in GWP-282, GWP-508 and GWP-581) is cached for the shift by head commit, and only `aom devops install` drops it | `cacheKey` only for non-error, non-timeout rows (`run.ts:1357`); key `headSha+kind+name+argv+cwd` (`run.ts:1026`); `forgetCheckResults` only after `aom devops install` (`supervisor.ts:6549-6553`) | New agent command `aom checks rerun`, a hint in the refusal when a refused row came from the cache, and a regression test that error rows are not cached |

## 3. Findings

### 3.1 R1: where a test environment runs its plan (2.0 already prevents it)

- The server starts a card's test environment with **every repository of the project** as a source. The card's own
  repository is at the card branch; each other repository is at its working branch
  (`apps/server/src/commands/test-environments.ts:501-519`, `:651-657`). For a Guildwise-Cloud card in GWP, GuildwiseHQ
  is its own source; it is **not** reached through the `core/` folder of the card worktree.
- The runner makes a **new detached run worktree per source** from the registered clone
  (`git worktree add --detach`), under `<worktrees>/<KEY>-<projectId8>/run-<envId8>/<repo slug>`
  (`manager.ts:521-548`). Card worktrees are `<worktrees>/<KEY>-<projectId8>/<REF>`, so a run worktree is never inside a
  card worktree. Submodules of a run worktree are filled inside that run worktree (`initSubmodules`, `:572-609`).
- Every setup step and service runs in the source with the step's `repoId` (`replayPlan`, `:987-1024`), at
  `cwdIn(src, cwd)` = `resolve(src.path, cwd)` after `isSafeRelativeDir(cwd)` (`:1470-1473`). A step cannot name an
  absolute path or `..`.
- The only thing a test environment does in the card worktree is the rebase onto the base branch
  (`rebaseCardBranch`, `:616-664`): git only, no install.
- The other runner paths that install in a card worktree install at the root (or the project path) only:
  `prepareNewWorktree` passes no `extraDirs` (`supervisor.ts:4495-4530`), and `submoduleInstallDirs` leaves out a
  submodule the root workspace covers, which is exactly Guildwise-Cloud's `core/`
  (`apps/runner/src/toolchain/prepare-worktree.ts:392-405`). Runner-run suites (`checks/suite-jobs.ts`,
  `checks/agent-test-run.ts`) use their own checkout, not the card worktree.
- `origin/main` has the same structure (`prepare` with `git worktree add --detach`, `cwdIn`), so this was not a 2.0 fix.

**What most likely put `core/node_modules` there.** Five accepted ledger decisions describe the same symptom
(GWP-282 on 2026-12-18, GWP-581 on 2026-12-23, GWP-508, GWP-762 and GWP-770 on 2026-12-27). Each time the tester
ran `pnpm -C core/e2e exec playwright` (or another `pnpm` call in `core/`) in the card worktree, which installs the core
workspace. No runner code path on 2.0 or main runs a plan step in the card worktree. The run plan is not the cause.
Telling testers not to run `pnpm` in `core/` is Guildwise-Cloud's own documentation (its README, CLAUDE.md and the
guard script), out of scope here.

**What R1 asks and what 2.0 gives.** R1's preferred option is "its own checkout of A outside the card's worktree, and
the plan's setup and services run there". 2.0 does that. The one difference: the checkout of A is at A's
**working branch**, not at the commit B pins. That is the project-wide multi-repository rule (each other repository at its
working branch). It holds for every multi-repository project and has nothing to do with the isolation. Changing it is a
behaviour change outside this card's smallest fix, so I file it as a backlog suggestion. Note that B's own run worktree
already has `core/` filled at the pinned commit.

### 3.2 R2: the output in the refusal and in the alert

- Runner: a check row with status `error` or `timeout` carries `tail` = the last 20 non-empty lines, ANSI stripped,
  each at most 300 characters (`lastLines`, `run.ts:402-408`; set at `:1250-1254` for unit rows, `:1285-1287` for checks).
  `refusalText` prints them as "Last lines of its output:" for an environment problem, an unfinished unit run, an
  overloaded timeout and any error or timeout (`:670-704`). So the agent already sees the last lines.
- What is missing: the **first** lines. `check-core-install.sh` writes its explanation first, then one line for each stray
  folder, then the repair commands. `pnpm -r` adds its own failure lines after that. With a few stray folders, the
  explanation falls outside the last 20 lines.
- Server: `CheckEvidenceSchema.tail` exists (`packages/shared/src/cards/lean-v6.ts:163-164`), and the runner sends it with
  the refusal comment (`postRefusal`, `supervisor.ts:8308-8333`). It is stored on the card thread
  (`handoffChecks.checks`), so the same audience already sees these lines. `brokenCheckAlertBody` uses only the name,
  status, summary, kind and load (`handoff-checks.ts:23-34`), so the alert says "cannot run on devbox: failed (exit 1)
  without naming a file" and nothing more.

### 3.3 R3: the check cache

- `ActiveShift.checkCache` lives for **one shift**, in memory (`supervisor.ts:1314`, `:7981`). A new shift starts empty.
- Key: `${headSha}\0${kind}\0${suite}\0${argv}\0${cwd}` (`run.ts:1026`). A row gets a cache key only when its status is
  not `error` and not `timeout` (`run.ts:1357`). This is documented in docs/RUNNER.md ("Error and timeout results are
  never cached"). **The GWP-793 refusal ("failed without naming a file" is status `error`) was therefore never cached
  on 2.0**: the next `aom handoff` ran it again.
- A `failed` row (findings in named files, such as the duplicate-React TS2322 errors from `core/node_modules`) **is**
  cached. Removing or reinstalling an ignored folder does not change the key. The only reset is `aom devops install` in
  that worktree (`forgetCheckResults`, `supervisor.ts:6549-6563`, GWP-628). A repair by hand, or a tester's own
  `rm -rf core/node_modules`, keeps the stale refusal for the rest of the shift. That is the "empty commit" workaround
  (GWP-282, GWP-397 and GWP-508 in the ledger).
- No test pins down that `error` rows are not cached (`grep` over `apps/runner/test`). `handoff-check-cache.test.ts` covers
  only a cached pass and the drop after an install.

## 4. Options compared

### R1
- A. Leave the product code alone and add a regression test (2.0 already isolates). **Chosen.**
- B. Skip the environment when the plan's repository is a submodule of the card's repository. This would stop working
  environments for no gain, because the plan never runs in the card worktree. Rejected.
- C. Pin the other sources at the submodule commit. This changes the multi-repository rule for all projects. Not this
  card; it goes to the backlog.

### R2
- A. Show `tail` in the alert only. It misses the first lines when the output is long. Rejected.
- B. Add an optional `head` (first lines) to the check evidence, set only when the output has more non-empty lines than
  `tail` holds, so nothing is shown twice. The refusal prints both. The alert prints `head`, or `tail` when there is no
  `head` (then `tail` is the whole output, so its first lines are the output's first lines). **Chosen.**
  The field is optional and the schema object is not strict, so an older server drops it and an older runner sends none
  (the alert then uses `tail`).

### R3
- A. Cache only results that let the handoff through. Problem: a failing check longer than the 8-minute
  `HANDOFF_CALL_WAIT_MS` that finishes while no call waits would start again on every call and never reach the agent.
  Rejected.
- B. Add a fingerprint of the ignored folders to the key. That needs a walk into submodules and big trees; mtimes are
  fragile, and a delete-and-reinstall can give the same listing. Rejected.
- C. **An explicit command `aom checks rerun`** that drops the shift's cached results (the same `forgetCheckResultsIn`
  that `aom devops install` uses), plus a line in the refusal when a refused row came from the cache, naming the command.
  The gate is unchanged: the fresh result decides. A fresh run happens only when the agent asks. No empty commit.
  **Chosen.**

## 5. Design

### 5.1 R1: regression test only (no product code)

`apps/runner/test/runs-tester.test.ts`, new `describe('a card of a repository that holds the plan's repository as a submodule (GWP-879)')`:

1. Repository A = `repoWithApp()` (server.js, BUILD.md). Repository B = `makeRepo()` with A added as a submodule at
   `core` (`git -c protocol.file.allow=always submodule add <A's origin> core`, commit, push). `findRepo` maps each
   `remoteNormalized` to its clone.
2. Make a card worktree of B under `paths.worktrees` (as `cardWorktree()` does) and fill its `core/`
   (`git -c protocol.file.allow=always submodule update --init`), the way a card shift has it.
3. `startEnv` with two sources (A at `main`, B at the card branch), `rebaseCard` for B, and a `replay` plan whose setup
   step belongs to **A**: `cmd: ['sh','-c','mkdir -p node_modules/.pnpm && : > node_modules/.modules.yaml && pwd > node_modules/.cwd']`,
   `cwd: '.'`, plus one service of A (`node server.js`) so the plan replays to healthy.
4. Assert:
   - no `core/node_modules` (no `.modules.yaml`, no `.pnpm`) in the card worktree, and
     `git -C <wt>/core status --porcelain --ignored` names no `node_modules`;
   - the step really ran: `node_modules/.modules.yaml` exists in A's run worktree (take its path from
     `buildGuides(envId).pathMap`), and `.cwd` holds a path that is **not** inside the card worktree and **is** inside
     `run-<envId8>`.
5. Own-repository regression: the existing `runs-tester.test.ts` and `runs.test.ts` cases (card of the plan's own
   repository, rebased commit, steps and services in its run worktree) must pass unchanged. Optionally add to
   "rebases the card branch..." one setup step of the card's own repository and assert that it ran in the run worktree
   at the rebased commit.

Would fail if someone ran plan steps in the card worktree (or in its submodule folder).

### 5.2 R2: first output lines in the evidence, the refusal and the Desk alert

**Shared** (`packages/shared/src/cards/lean-v6.ts`, `CheckEvidenceSchema`), next to `tail`:
```ts
/** `error` / `timeout`: the first lines of its output (at most 10), only when `tail` does not already hold all of it. */
head: z.array(z.string().max(300)).max(10).optional(),
```

**Runner** (`apps/runner/src/checks/run.ts`):
```ts
const HEAD_LINES = 10;
const TAIL_LINES = 20;
const nonEmptyLines = (output: string): string[] =>
  stripAnsi(output).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
/** The first lines, only when the output is longer than the tail (so nothing is shown twice). */
const firstLines = (output: string): string[] | undefined => {
  const all = nonEmptyLines(output);
  return all.length > TAIL_LINES ? all.slice(0, HEAD_LINES).map((l) => l.slice(0, 300)) : undefined;
};
```
- `lastLines` keeps its behaviour (it may reuse `nonEmptyLines`).
- Wherever a row gets `tail: lastLines(cap.output)` (`:1253` unit, `:1286` check), also set `head` when `firstLines`
  returns lines (spread: `...(h ? { head: h } : {})`). `judgeGuard`'s `ev.tail = lastLines(output)` (`:921`) gets the same.
- `refusalText`: wherever it prints `Last lines of its output:`, print `First lines of its output:` + `ev.head` just
  before it when `ev.head?.length`. A small helper, `outputLines(ev): string[]`, used in all four branches keeps them the same.
- `REFUSAL_MAX` (8000) still caps the whole text.

**Server** (`apps/server/src/commands/handoff-checks.ts`):
```ts
const EXCERPT_LINES = 10;
const EXCERPT_MAX = 1500;
/** The first lines of a check's output for the alert: `head`, else `tail` (then the whole output); '' when none. */
export function outputExcerpt(c: Pick<CheckEvidence, 'head' | 'tail'>): string {
  const lines = (c.head?.length ? c.head : (c.tail ?? []))
    .slice(0, EXCERPT_LINES)
    .map((l) => l.replace(ANSI_RE, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd())
    .filter((l) => l.trim());
  if (!lines.length) return '';
  const text = lines.map((l) => `  ${l}`).join('\n');
  return text.length <= EXCERPT_MAX ? text : `${text.slice(0, EXCERPT_MAX - 5)} [cut]`;
}
```
- `ANSI_RE`: the same pattern as the runner's `stripAnsi` (`apps/runner/src/checks/attribute.ts`); the server cannot import
  from the runner. Copy the regex into a local const, or move `stripAnsi` into `packages/shared` and import it from both.
  The move is neater if it is small. The server must strip again (defence in depth: older runners, hand-made rows).
- `brokenCheckAlertBody(c, ...)`: widen the `Pick` with `'head' | 'tail'`. In **both** bodies (timeout and "cannot run",
  both titled `Handoff check "..." cannot run`), when `outputExcerpt(c)` is not empty, append
  `\nFirst lines of its output:\n${excerpt}`. When it is empty, the body is **exactly** as today.
- `handoffRefusalEvents` passes `c` as it does now. `CheckEvidence` already carries `head`/`tail` from the shift report.

Secrets: the alert shows at most 10 lines of 300 characters that are already stored on the card thread
(`handoffChecks.checks[].tail`, and now `head`) for the same project audience, and already printed in the agent's
refusal. It reveals nothing new. If the runner redacts check output anywhere before `lastLines`, `firstLines` must go
through the same redaction (today `capture` output goes to `lastLines` directly; keep it that way for both).

### 5.3 R3: `aom checks rerun` and the cached-row hint

**Command.** `aom checks rerun` (no words, no flags). It is answered by the runner, without the server:
- `packages/shared/src/protocol/ipc.ts`: add `'checks.rerun'` to the IPC method list (next to `'doc.file'`).
- `apps/runner/src/aom/aom-cli.ts`: add `'checks rerun': 0` to `AOM_LOOSE_WORDS` and a handler that calls
  `rpc(ctx, 'checks.rerun', {})` and prints the answer. Add a usage or help line where the other verbs have theirs.
- `apps/runner/src/shifts/supervisor.ts`, in the IPC dispatch (near `doc.file`, `:5209`):
  `if (req.method === 'checks.rerun') return this.checksRerun(s);`
  ```ts
  /** `aom checks rerun`: the next handoff runs every handoff check again at this commit (GWP-879). */
  private checksRerun(s: ActiveShift): IpcRpcResponse {
    if (!s.worktree) return { ok: false, error: 'this shift has no card worktree, so it has no handoff checks' };
    if (s.checksInFlight || s.checksRunning)
      return { ok: false, error: 'the handoff checks are running now: wait for `aom handoff` to finish, then run this again if you still need it' };
    this.forgetCheckResults(s.worktree.path); // same drop as after `aom devops install`
    return { ok: true, result: { message: 'The cached handoff check results of this worktree were dropped. The next `aom handoff` (or your outcome command) runs every check again; its result decides the handoff as always.' } };
  }
  ```
  Refuse while checks run: dropping then would be harmless (the run writes into the old map), but the agent would
  wrongly expect a fresh run of the one in flight.
  `forgetCheckResults` logs "after a package install". Give it a `why` argument (`'after a package install'` /
  `'on request (aom checks rerun)'`) so the log line is true.
- The gate is unchanged: nothing is skipped or accepted. Only the cache is emptied, so the checks really run.

**Hint in the refusal.** In `runHandoffChecks`, the cache-hit path (`run.ts:1027-1028`) returns the row with
`cached: true` (a field of `JobRow`, not of the evidence). Collect the blocking rows that were cached. When there is at
least one, `refusalText` adds one line after the check blocks:
`"<names>" refused with a result from an earlier run at this commit (cached in this shift). If something outside git changed since (for example node_modules was removed or reinstalled), run \`aom checks rerun\`, then hand off again. Never make an empty commit to get a new result.`
Pass it as an extra argument (`cachedNames: string[]`) to `refusalText`.

**Docs.** docs/RUNNER.md, "Handoff checks", after "...drops the cached results of the shifts working there (other
worktrees keep theirs); a run already in flight finishes as it is and is not cached." (`:3117-3118`), add:
"`aom checks rerun` does the same for the agent's own worktree: after a change outside git (an ignored folder removed or
reinstalled) the next handoff runs every check again. A refusal that came from the cache says so and names the command.
An empty commit is never needed." Also add the verb to the agents' command list in the role prompt text, wherever
`aom devops install` and the other shift verbs are listed for builders, testers and writers. Search for where
`aom handoff` is described to agents.

## 6. Files

| File | Change |
|---|---|
| `packages/shared/src/cards/lean-v6.ts` | `head` in `CheckEvidenceSchema` |
| `packages/shared/src/protocol/ipc.ts` | `'checks.rerun'` |
| `apps/runner/src/checks/run.ts` | `firstLines`, `head` on error/timeout rows, refusal prints first lines, `cached` on cache hits, cached-row hint |
| `apps/runner/src/shifts/supervisor.ts` | `checksRerun` rpc, `forgetCheckResults(dir, why)` |
| `apps/runner/src/aom/aom-cli.ts` | `aom checks rerun` |
| `apps/server/src/commands/handoff-checks.ts` | `outputExcerpt`, excerpt in `brokenCheckAlertBody` |
| docs/RUNNER.md (and the agent command list) | the command and the hint |
| Tests | see section 7 |

Callers to re-check: `brokenCheckAlertBody` (only `handoffRefusalEvents` and the alert test); `refusalText` (only
`runHandoffChecks`); `forgetCheckResults` (`devopsInstall`); every reader of `CheckEvidence` that renders `tail`
(`grep -rn "\.tail" apps/web/src apps/server/src`). The web card view may show `head` later; that is not needed here.

## 7. Acceptance criteria and tests

| AC | Covered by |
|---|---|
| Design states R1/R2/R3 status with evidence | Sections 2 and 3 of this report |
| R1: nothing created or changed under the submodule folder of a B card worktree | 5.1 test in `apps/runner/test/runs-tester.test.ts` |
| R1: separate checkout of A outside the worktree, or skip with message | 2.0 behaviour (3.1); the 5.1 test asserts that the step ran in A's own run worktree under `run-<env>`. Commit choice: A's working branch (see 3.1, backlog) |
| R1: own-repository cards unchanged | Existing `runs.test.ts` and `runs-tester.test.ts` pass unchanged; no runs code is changed |
| R2: alert and refusal contain the first lines (bounded, ANSI stripped); unchanged with no output | Server: `apps/server/test/handoff-check-alert.test.ts`. (a) An error with `head` containing an ANSI-coloured `check-core-install: a package install was made inside core/` line: the body contains the plain line under "First lines of its output:" and no `\x1b`. (b) 30 lines of 300 chars: at most 10 lines, at most 1500 characters. (c) Only `tail`: its first lines are shown. (d) Neither: the body equals today's text exactly (keep the existing "keeps the tool-or-command text" assertion as is). (e) A timeout with `head` gets the excerpt after the load line. Runner: a `runHandoffChecks` case (new file `apps/runner/test/handoff-check-output.test.ts`, or in an existing run.ts test) with a check `sh -c 'echo first-reason; for i in $(seq 1 40); do echo line $i; done; exit 1'`: the row is `error` and has `head[0] === 'first-reason'` and 20 `tail` lines; the refusal holds "First lines of its output:" with `first-reason` and "Last lines of its output:". A 5-line output has no `head` and the refusal has no "First lines". |
| R3: fresh run after a change outside git, or a documented command; no empty commit | `apps/runner/test/handoff-check-cache.test.ts`: (a) **regression, 2.0 behaviour**: a check that exits 1 without naming a file (`error`) runs again on the second call at the same head (counter goes to 2). This would fail if error rows were cached. (b) A check that fails with a named finding only while an ignored folder exists (`sh -c 'test -d ignored/x && echo "src/a.ts:1:1 error x" && exit 1; exit 0'`): first call `failed`; `rm -rf ignored/x`; second call at the same head still `failed` and its refusal names `aom checks rerun`; `forgetCheckResultsIn([shift], worktree)` (what the rpc does); third call `passed`, counter 2, head unchanged. (c) Supervisor: the `checks.rerun` rpc (call the private method through a cast, as the `devopsInstall` tests do) replaces the cache of the shifts in that worktree, keeps another worktree's, and refuses while `checksInFlight` is set. (d) CLI: `aom checks rerun` takes no words (`AOM_LOOSE_WORDS` test, if one lists verbs). |
| 2.0-handled parts: no product code, regression test | R1: tests only. R3 error rows: test (a) only. |
| Typecheck, lint, runner/server/shared unit tests | Builder runs `pnpm typecheck`, `pnpm lint`, and the runner, server and shared unit suites |

## 8. Risks

- **Schema compatibility**: `head` is optional and `CheckEvidenceSchema` is not strict. Old server with new runner: the
  field is stripped and the alert falls back to `tail`. New server with old runner: no `head`, `tail` is used. Check that
  no snapshot test serialises a full `CheckEvidence` row with a fixed key list.
- **Refusal length**: up to 10 more lines per blocking row; `REFUSAL_MAX` still cuts the text.
- **`aom checks rerun` abuse**: it only costs time (the checks run again). The result still decides the handoff, so the
  gate is not weakened.
- **R1 commit choice** (A at its working branch, not at B's pin) is unchanged and documented here; follow-up in the backlog.

## 9. For the manual check (tester on devbox)

Take a Guildwise-Cloud card to Test. While the environment is being made and once it is healthy, confirm that the card
worktree has no `core/node_modules` with `.modules.yaml` or `.pnpm`; the environment's GuildwiseHQ copy is under
`run-<env>`. With a deliberately broken check twice in a row, the Desk alert shows the first lines of its output. After
a stray `core/node_modules` is removed, `aom checks rerun` and then `aom test pass` give a fresh result with no empty
commit.
