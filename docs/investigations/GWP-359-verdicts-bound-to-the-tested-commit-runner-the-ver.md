# Verdicts bound to the tested commit (runner): the verdict head check

## Question

When the runner reports a verdict (a review approval or findings, a test pass or fail), the head commit it attaches
(`headSha`) must come from the card branch tip, not from the shift's own worktree. A verdict given on A must not be
reported as bound to B when the branch moved, local commits of the shift must never become the reported head, and a
tip that cannot be read must fail closed. The card names "origin/<card branch> after fetch" as that tip and asks for
runner tests of the headSha attach, of verdictDiffs and of the A->B move.

## Findings

### Card branches are not on origin while a card runs

- The card branch lives only in the runner's clone. The worktree of a card is a `git worktree` of that clone, on a
  local branch (`guildwise/<ref>-<slug>`). `ls-remote origin` for this repository lists only `main` and `development`.
- The runner pushes a card branch only at completion (`completion.ts` `pushBranch`, for a pull request). It pushes no
  card branch at shift end, and agents never push.
- So "fetch origin/<card branch> and read its tip" gives **no branch** for every card in review or test. Requirement 2
  then says no headSha may be attached, which means every verdict is refused, or (with today's server, which skips the
  check when `headSha` is missing) no verdict is checked at all. Neither is the card's intent.

### What the runner already trusts as "the card branch tip"

`apps/runner/src/git/pushable-tips.ts` (gate-fixes-2) defines the trusted tip of a local branch:

- Agents can write the clone's shared `.git` (refs, HEAD, objects), so a branch ref or worktree HEAD proves nothing.
- The **TipStore** (`<dataDir>/pushable-tips.json`, runner-private, no agent can write it) keeps the latest tip the
  runner made or measured per ref: `created` (worktree), `rebased` (`rebase.ts` ~467), `merged` (`sync-main.ts` ~299),
  `conflict-ff`, and `shift-end` (supervisor ~3004, after the sign-off, when the committing shift's process is dead).
- **Rule D**: a card branch is finalized only at `latestTip(refs/heads/<branch>)`. `completion.ts` ~195-297 refuses
  anything else. So the recorded tip is exactly "the commit that will merge". For a local card branch it plays the
  role origin plays for a remote branch: written only by the runner, read by the runner, never from the worktree.

### How the head is attached today

- `supervisor.ts` ~6823: every outcome report of a card shift without `attach.headSha` gets `rev-parse HEAD` **of the
  worktree**. That is the read the card replaces for verdicts.
- Build handoff: `headSha` = `computeCardDiff(...).headSha` (~6718), the builder's own signed tip. This binds build
  evidence, not a verdict. Out of scope.
- Handoff checks (tester, writer): `handoffChecks` sets `headSha` to the commit the checks ran on (~5401, ~5661).
- Server consumers (unchanged by this card):
  - `verdictHeadProblem` (shifts.ts ~1135): in a review stage, refuses when `msg.headSha` is present and differs from
    `shift.start_sha`. **A missing `headSha` is not checked** (older runners).
  - `reviewShaProblem`: build evidence = head = start sha.
  - `TestPassed.headSha` -> `tested_head_sha`, read by `testerCommitCarry` (shifts.ts ~1382-1393). The next shift keeps
    the test pass when the head is exactly the tester's reported head and only tests or docs changed. This depends on
    the tester's `headSha` being **the tester's own committed tip** (spec edits), measured at the report.
- Read-only roles: the post-shift guard (`runGuard`, ~6607) refuses a reviewer report whose HEAD moved
  (`readonly_role_modified_code`), and the end-of-shift rollback undoes anything left behind.
- `ReviewHeadMovedError` (`review/review-checkout.ts` ~21) belongs to the pull-request checkout. Its message says "the
  pull request head is now ...". The card allows an equivalent error.
- `verdictDiffs`: shift start (~2175) runs `approvalDiff(cwd, from, startSha)` for each `prepare.verdictDiffFrom`
  except the start sha. `approval-diff.ts` uses two-dot, `--no-renames`, never throws, and returns `error` for an
  unknown commit. `approval-diff.test.ts` covers the helper. No test covers the shift-start wiring.

## Options compared

| Option | Result |
| --- | --- |
| A. Literal: `ls-remote`/fetch origin's card branch at report time | The branch is never on origin before completion, so every verdict is refused, or not checked by today's server. Not viable. |
| B. Push every card branch to origin at each shift end, then read it | This publishes every card branch to the git host, changes the "pushed only at completion" model and Rule A, adds a network write and credentials per shift, and is a large change. An outward-facing decision for the owner. Not recommended. |
| **C. The runner's own record of the card branch tip (TipStore, Rule D) (recommended)** | No network. It cannot be forged by agents, and it is the same commit finalize lands. It fails closed when there is no record. It meets the intent of requirements 1-4: never the worktree, never a guess, A->B refused, local commits never reported. |

## Recommendation and design

Take option C. Read "origin card branch tip" as **the runner's latest record of `refs/heads/<card branch>`**. Fall back
to nothing: an unreadable record refuses the verdict. Do not change the server.

### Deviation from the card text (decided 2026-12-20: CEO answer to the design question, option C with conditions)

| Card text | Becomes |
| --- | --- |
| Req 1, AC1: "the tip of the card branch as fetched from origin" / "origin/<card branch> after fetch" | the runner's recorded card branch tip (TipStore `latestTip`, Rule D) |
| Req 2, AC2: "fetches the card branch from origin before reading the tip"; "fetch fails or branch missing on origin" | the record is read, no network. "No record, unreadable store, or a recorded commit not in the clone" is the fail case |
| AC4: "the server refuses the verdict" | **the runner refuses the report and sends nothing**. Today's server accepts a review verdict without `headSha` (fails open), and this card must not change the server |
| Req 4 for the tester | the tester's own spec commits are reported **only** after the runner guard-checked **and recorded** them, and the record was confirmed before the send (below). A commit that is not recorded is never reported |
| Test plan "push A / push B / delete the remote branch" | `recordTip(..., A)`, `recordTip(..., B)`, no record |

### Which reports are verdicts

These are the outcome reports (success **and** failure) of a card shift with a worktree, where
`msg.agent.roleKey === 'reviewer'` (pre_review, review, merge_review, the second reviewer) or `=== 'tester'`. The
other roles keep only a head an earlier step measured: build evidence (`computeCardDiff`) and the handoff checks. The
worktree fallback that gave every outcome a head is deleted for all roles.

### New module `apps/runner/src/git/verdict-head.ts`

```ts
import { approvalDiff } from './approval-diff.ts';
import { hasCommit } from './git.ts';
import { latestTip } from './pushable-tips.ts';

/** The card branch moved between the commit the verdict is for and the report. */
export class VerdictHeadMovedError extends Error {
  constructor(readonly verdictSha: string, readonly tipSha: string, readonly paths: string[], readonly diffError?: string) {
    super(`the card branch moved from ${verdictSha.slice(0, 10)} to ${tipSha.slice(0, 10)}`);
    this.name = 'VerdictHeadMovedError';
  }
}
/** The card branch tip could not be confirmed: no verdict head is guessed. */
export class VerdictHeadUnknownError extends Error { /* readonly reason: string */ }

/**
 * The commit a verdict is bound to: the runner's latest record of the card branch (Rule D), never the worktree. It must be
 * `verdictSha` (the commit the verdict was given on); otherwise VerdictHeadMovedError carries the paths changed between
 * the two.
 */
export async function verdictHead(i: { repoPath: string; branch: string; verdictSha: string }): Promise<string> {
  const rec = await latestTip(i.repoPath, `refs/heads/${i.branch}`);
  if (!rec || !/^[0-9a-f]{40,64}$/.test(rec.sha))
    throw new VerdictHeadUnknownError('the runner has no record of the card branch tip');
  if (!(await hasCommit(i.repoPath, rec.sha)))
    throw new VerdictHeadUnknownError(`the recorded tip ${rec.sha.slice(0, 10)} is not in this clone`);
  if (rec.sha !== i.verdictSha) {
    const d = await approvalDiff(i.repoPath, i.verdictSha, rec.sha);   // the verdict diff A -> B
    throw new VerdictHeadMovedError(i.verdictSha, rec.sha, d.paths, d.error);
  }
  return rec.sha;
}
```

`latestTip` returns null when the store cannot be read, so a broken store also fails closed. Keep the module free of
supervisor state so it can be unit tested with real git and the test TipStore (`test/setup-git.ts` already installs one
for every runner test).

### Supervisor wiring (`apps/runner/src/shifts/supervisor.ts`, at the attach before `transport.send('shift.report')`, ~6820)

**Delete** the `rev-parse HEAD` fallback block (~6822-6826) entirely. Do not keep it behind a branch for any role.
Put this in its place:

```ts
const verdictRole = msg.agent.roleKey === 'reviewer' || msg.agent.roleKey === 'tester';
if (toSend.kind === 'outcome' && s.worktree && verdictRole) {
  if (!s.startSha) return rejected('the commit this shift started at is not known: no verdict was sent. Ask with aom question');
  const wt = s.worktree;
  const head = (verdictSha: string) => verdictHead({ repoPath: wt.path, branch: wt.branchName, verdictSha });
  try {
    // 1. Nobody moved the branch during the shift: the record is still the commit the shift started at (A), or the
    //    tip this shift's own earlier tester report recorded (a report the server refused and the agent sent again).
    let tip = await head(s.verdictTip ?? s.startSha);
    // 2. Tester only: its own guard-checked commits are recorded by the runner, then confirmed from the record.
    if (msg.agent.roleKey === 'tester') {
      const measured = await this.testerMeasuredTip(s, attach);        // see "Tester" below
      if (measured !== tip) {
        await recordTip(wt.path, `refs/heads/${wt.branchName}`, measured, 'verdict');
        tip = await head(measured);                                     // throws if the record is not `measured`
        s.verdictTip = measured;                                        // ActiveShift field, persisted like startSha
      }
    }
    attach = { ...attach, headSha: tip };                               // always the recorded tip, always overwritten
  } catch (err) {
    if (err instanceof VerdictHeadMovedError) return rejected(movedText(err, msg.agent.roleKey)); // names A, B, up to 20 paths
    if (err instanceof VerdictHeadUnknownError) return rejected(`the card branch tip could not be confirmed (${err.message}): no verdict was sent. Run the command again; if it keeps failing, ask with aom question`);
    throw err;
  }
}
// every other role: no fallback. Its headSha is whatever an earlier step measured (build handoff, handoff checks), or none.
```

- **No fallback anywhere** (condition 2). If there is no record, nothing is reported. Non-verdict roles (writer, BA,
  architect, builder failure) lose the worktree fallback. The server reads `msg.headSha` only for review-stage
  verdicts, `TestPassed`, build handoffs (set by `computeCardDiff`) and check refusals (comment reports, set by
  `postRefusal`). Dropping it for the other outcomes changes no server decision. The builder confirms this with a
  grep of `msg.headSha` in `apps/server/src/commands/shifts.ts`.
- **Reviewer.** `headSha` is the recorded tip, which equals the start sha. The worktree is never read. A recorded tip
  other than the start sha (a runner conflict fast-forward or a rebase or merge record during the review) is refused
  **in the runner** with `VerdictHeadMovedError`, and nothing is sent, so no verdict can be bound to B. The text
  matches the server's: "the card branch moved during the review (you read A, it is at B: <paths>): no verdict is
  recorded. Finish the shift without a verdict; the card is reviewed again". An unknown tip is refused the same way.
  The runner must refuse rather than send without `headSha`, because today's server accepts a review verdict without
  `headSha`, so leaving it out would fail **open**.
- **Tester** (condition 3). Step 1 is the same move check. `testerMeasuredTip` returns the committed tip the runner
  itself checked in this report: `attach.headSha` when the handoff checks ran (they verify HEAD did not move while
  they ran). Otherwise it returns `refs/heads/<branch>`, read by the runner after this report's post-shift guard
  (~6607, which for a tester allows E2E paths only) and the leftovers commit. It refuses unless the start sha is an
  ancestor of that tip (`git merge-base --is-ancestor`). The runner then **records** it (`recordTip`, new
  `TipHow 'verdict'`) and re-reads the record (`verdictHead(measured)`). Only a tip that is in the record is
  reported. If the record write failed (`recordTip` never throws, so the record is still A), the re-read throws
  `VerdictHeadMovedError` and nothing is sent. This keeps GWP-318's `testerCommitCarry` working: `TestPassed.headSha`
  is still the tester's own committed tip, so a spec edit does not lapse the pass. A commit that is not recorded can
  never become the head. The shift-end record (~3004) later writes the final tip as before. If the agent commits again
  after the report, the next shift sees another head and the pass lapses, which fails closed.
- `TipHow 'verdict'`: add it to the `TipHow` union and the `HOWS` list in `pushable-tips.ts`. No code branches on
  `'shift-end'`. Rule A (`ruleA`, ~505) and Rule D (`completion.ts`) compare only the sha, so a `'verdict'` record
  is treated like any other runner record.
- Place the block here, after the guard, the leftovers commit and the handoff checks, right before the send. It then
  runs "at the moment of reporting" for every verdict report (success and failure), including resumed shifts
  (`s.startSha` is persisted).
- Leave the shift-start head (`s.startSha ?? s.worktree.headSha`, ~2752), the handoff checks and the build-handoff
  attach unchanged.

### verdictDiffs

There is no protocol change. The shift-start `verdictDiffs` (~2175) stays as it is. The report-time A->B diff is the
`paths` carried by `VerdictHeadMovedError`, computed with the same `approvalDiff` helper and shown in the refusal text.

### Data model and API

None. The wire shape of `shift.report` is unchanged: `headSha` is a sha or absent, and for verdict roles it is never
absent on a sent report. The server is not changed.

## Acceptance criteria -> design

| Criterion (as reworded in "Deviation") | Design | Test |
| --- | --- | --- |
| headSha = the recorded card branch tip, not the worktree HEAD | Verdict roles: `headSha` = `verdictHead` (TipStore record); the worktree fallback is deleted | T1, T6, T10 |
| Unpushed (unrecorded) local commit -> headSha still the recorded tip | `verdictHead` never reads the worktree; the tester's commit is reported only once it is recorded and confirmed | T2, T11 |
| A->B -> ReviewHeadMovedError equivalent, not bound to B | `VerdictHeadMovedError`; the report is refused in the runner, no `shift.report` is sent | T3, T7 |
| No tip -> no guess, refused (by the runner, the server fails open) | No record, store unreadable, or commit not in the clone -> `VerdictHeadUnknownError`; report refused, no `shift.report` | T4, T8 |
| verdictDiffs test | `VerdictHeadMovedError.paths` = exactly the paths A->B; shift-start `verdictDiffs` wiring | T5, T9 |
| Each test fails when the tip read becomes the worktree read | Mutation: in `verdictHead`, replace `latestTip(...)` with the worktree `rev-parse HEAD` | T2, T3, T5, T7, T11 fail |
| Runner unit and typecheck pass | runner `test` and `typecheck` scripts | handoff |

## Tests (builder)

Add `apps/runner/test/verdict-head.test.ts`. It is a unit test with real git: use the `fixtures.ts` test repo (origin
and clone) and a card worktree from `ensureWorktree`, as in `conflict-ff.test.ts` ~655. Use
`recordTip(wt, ref, sha, 'shift-end')` in place of the shift end. "Push A" in the card's test plan maps to "the runner
records A".

1. T1: commit A, record A, `verdictHead({verdictSha: A})` -> A.
2. T2: record A, then commit C in the worktree without recording it -> still A (the worktree HEAD is C).
3. T3: verdict on A, then commit B and record B -> throws `VerdictHeadMovedError` with `verdictSha=A`, `tipSha=B`.
4. T4: no record for the branch (a fresh branch name, or `setTipStore(null)` for the case and restore it after) ->
   `VerdictHeadUnknownError`. A record whose sha is not in the clone -> `VerdictHeadUnknownError`.
5. T5: A -> B changes `src/a.ts` and `e2e/x.spec.ts` -> `err.paths` equals exactly those two (sorted compare).

Add supervisor-level tests using the harness and mock adapter (as in `conflict-ff.test.ts` / `architect-shift.test.ts`):

6. T6: reviewer (`mayCommit: false`, stage `review`) reports approve -> the `shift.report` frame's `headSha` equals the
   recorded tip (= start).
7. T7: during the reviewer shift (from the mock adapter, before it reports) the test records B for the card branch ->
   the report is rejected with the "moved" text naming A and B, and there is no `shift.report` frame for the shift.
8. T8: the store has no record of the card branch -> the reviewer's report is rejected, no `shift.report` frame.
9. T9: shift start with `prepare.verdictDiffFrom = [A]`, card at B -> the `shift.started` frame carries
   `verdictDiffs = [{from: A, to: B, paths: [exact]}]`. With `verdictDiffFrom = [B]` (= start) there are no
   `verdictDiffs`.
10. T10, tester: start A (recorded). The tester commits a spec C under `e2e/` (the guard passes) and reports pass.
    `headSha = C`, and `latestTip` is a `'verdict'` record of C.
11. T11, tester with an unrecorded commit: the same, but the record write is made to fail (a TipStore whose `record`
    throws, or spy `recordTip` to a no-op) -> refused, no `shift.report` frame, and never `headSha = C`. Also: a
    record B moved in during the tester shift -> refused as moved.
12. A non-verdict role (writer outcome) with no earlier `headSha` -> the `shift.report` frame has **no** `headSha`
    (the fallback is gone).

Mutation proof, written in the handoff: swap the `latestTip` read in `verdictHead` for `rev-parse HEAD` in the
worktree. T2, T3, T5, T7 and T11 must fail. Restore the read and run again. Then run the full runner unit suite and
the runner typecheck. No E2E or integration suites.

## Risks

- **Stale record -> refused verdicts.** If a runner move does not record the tip (`rebase.ts` records only when the
  tip before it was trusted), the record differs from the start sha and every verdict on that card is refused.
  Finalize refuses such a branch anyway (Rule D), so this only surfaces the same problem earlier, in plain words.
  The refusal text tells the agent to ask with `aom question`.
- **Sign-off.** `sealSignOff` records no tip, so it cannot trip the move check. It runs at shift end, after the
  tester's report. When DCO sign-off is on, it can rewrite the tester's recorded commit C into C'. The next shift then
  starts at C' and not C, and the test pass lapses. That is today's behaviour too (ledger GWP-45/60/64) and fails
  closed. Not changed here.
- **The tester's `'verdict'` record happens mid-shift.** It is a runner measurement after the guard, no weaker than
  the shift-end record, which later replaces it. Rule D lands only the latest record.
- Overlap with GWP-360 (same group): it needs the same verdict head contract for classic workflows. It should call
  `verdictHead` and not add another read.

## Follow-up (server, outside this card): for the BA to route to GWP-318 or a new card

The server fails **open** on a missing head. `verdictHeadProblem` (shifts.ts ~1135) skips the review-stage check
when `msg.headSha` is absent, and `reviewShaProblem` does not look at the reported head at all. With this card, a
current runner never sends a verdict without a head. An older or modified runner still can, and the server takes
it. Proposed: refuse a review-stage success (and a `TestPassed`) without `headSha` on lean cards (`head_sha` set),
gated on the runner's protocol version so older runners get a clear "update the runner" error. This card does not
change the server.

## Not changed

The server (`verdictHeadProblem`, `verdictSha`, `reviewShaProblem`, `testerCommitCarry`), the GWP-318 tests, the
pull-request review checkout and `ReviewHeadMovedError`, the shift-start head, and the build-handoff head.
