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

### Which reports are verdicts

These are the outcome reports (success **and** failure) of a card shift with a worktree, where
`msg.agent.roleKey === 'reviewer'` (pre_review, review, merge_review, the second reviewer) or `=== 'tester'`. Every
other role keeps today's attach. That covers build evidence (`computeCardDiff`), the writer and BA handoffs, and the
architect.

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
 * the commit the verdict was given on; otherwise VerdictHeadMovedError carries the paths changed between the two.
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

Replace the fallback block with:

```ts
const verdictRole = msg.agent.roleKey === 'reviewer' || msg.agent.roleKey === 'tester';
if (toSend.kind === 'outcome' && s.worktree && verdictRole) {
  if (!s.startSha) return rejected('the commit this shift started at is not known: no verdict was sent. Ask with aom question');
  let tip: string;
  try {
    tip = await verdictHead({ repoPath: s.worktree.path, branch: s.worktree.branchName, verdictSha: s.startSha });
  } catch (err) {
    if (err instanceof VerdictHeadMovedError) return rejected(movedText(err, msg.agent.roleKey)); // names A, B and up to 20 paths
    if (err instanceof VerdictHeadUnknownError) return rejected(`the card branch tip could not be confirmed (${err.message}): no verdict was sent. Run the command again; if it keeps failing, ask with aom question`);
    throw err;
  }
  if (msg.agent.roleKey === 'reviewer') attach = { ...attach, headSha: tip };   // always overwrite
  else attach = { ...attach, headSha: await testerHead(s, attach, tip) };      // see below
} else if (toSend.kind === 'outcome' && typeof attach.headSha !== 'string' && s.worktree) {
  // non-verdict roles: unchanged (today's fallback)
}
```

- **Reviewer.** `headSha` is the recorded tip, which equals the start sha. The worktree is never read. A recorded tip
  other than the start sha (a runner conflict fast-forward, a rebase or a sign-off record during the review) is
  refused **in the runner** with `VerdictHeadMovedError`. Nothing is sent, so no verdict can be bound to B. The text
  matches the server's: "the card branch moved during the review (you read A, it is at B: <paths>): no verdict is
  recorded. Finish the shift without a verdict; the card is reviewed again". An unknown tip is refused the same way.
  Refusing in the runner, rather than sending without `headSha`, is required: today's server accepts a review verdict
  without `headSha`, so omitting it would fail **open**.
- **Tester (`testerHead`).** The move check is the same: the recorded tip must equal the start sha. Otherwise the
  shift is refused, as above. The reported `headSha` stays **the runner-measured committed tip** (`attach.headSha`
  from the handoff checks, else `rev-parse HEAD`). It must equal `tip`, or `tip` must be its ancestor
  (`git merge-base --is-ancestor tip head`); otherwise the report is refused. Reason: the tester's own spec commits are
  part of what was tested, and GWP-318's `testerCommitCarry` keeps the pass only when the next head equals that
  reported head. Reporting the recorded tip (= start sha) instead would lapse every test pass where the tester
  committed a spec, and send the card back to Test deploy each time. This is the one place where requirement 4 cannot
  hold literally without changing GWP-318's server behaviour, which the card forbids. Those commits already passed the
  post-shift guard (E2E paths only for a tester) before this point.
- Place the check here, after the guard, leftovers commit and handoff checks, right before the send. That way it runs
  "at the moment of reporting" for every verdict report (success and failure), including resumed shifts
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

| Criterion | Design (option C reading) | Test |
| --- | --- | --- |
| headSha = the card branch tip, not the worktree HEAD | The reviewer's `headSha` = `latestTip` record | T1, T6 |
| Unpushed local commit -> headSha still the tip | A local commit on the branch that is not recorded is never returned | T2 |
| A->B -> ReviewHeadMovedError equivalent, not bound to B | `VerdictHeadMovedError`, report refused in the runner, no `shift.report` sent | T3, T7 |
| Fetch fails / branch missing -> no guess, refused | No record or unknown commit -> `VerdictHeadUnknownError`, report refused, no `shift.report` sent | T4, T8 |
| verdictDiffs test | `VerdictHeadMovedError.paths` lists exactly the paths A->B; shift-start `verdictDiffs` wiring | T5, T9 |
| Each test fails when the tip read is the worktree read | Mutation: in `verdictHead`, replace `latestTip(...)` with `rev-parse HEAD` of the worktree | T2, T3, T5, T7 fail |
| Runner unit and typecheck pass | `pnpm --filter runner test` / typecheck | handoff |

## Tests (builder)

Add `apps/runner/test/verdict-head.test.ts` (unit, real git: use the `fixtures.ts` test repo with origin and clone, a
card worktree via `ensureWorktree` as in `conflict-ff.test.ts` ~655, and `recordTip(wt, ref, sha, 'shift-end')` to
stand in for the shift end. "Push A" in the card's test plan maps to "the runner records A").

1. T1: commit A, record A, `verdictHead({verdictSha: A})` -> A.
2. T2: record A, then commit C in the worktree without recording it -> still A (the worktree HEAD is C).
3. T3: verdict on A, then commit B and record B -> throws `VerdictHeadMovedError` with `verdictSha=A`, `tipSha=B`.
4. T4: no record for the branch (a fresh branch name, or `setTipStore(null)` for the case and restore it after) ->
   `VerdictHeadUnknownError`. A record whose sha is not in the clone -> `VerdictHeadUnknownError`.
5. T5: A -> B changes `src/a.ts` and `e2e/x.spec.ts` -> `err.paths` equals exactly those two (sorted compare).

Add supervisor-level tests (harness + mock adapter, as in `conflict-ff.test.ts` / `architect-shift.test.ts`, with a
reviewer agent, `mayCommit: false`, at stage `review`):

6. T6: the reviewer reports approve -> the `shift.report` frame's `headSha` equals the recorded tip (= start).
7. T7: during the shift (from the mock adapter, before it reports) the test records B for the card branch -> the
   report is rejected with the "moved" text naming A and B, and there is no `shift.report` frame for the shift.
8. T8: the store has no record of the card branch -> rejected, no `shift.report` frame.
9. T9: shift start with `prepare.verdictDiffFrom = [A]`, card at B -> the `shift.started` frame carries
   `verdictDiffs = [{from: A, to: B, paths: [exact]}]`. With `verdictDiffFrom = [B]` (= start) there are no
   `verdictDiffs`.
10. Tester: the start is A, the tester commits a spec C (guard passes), report pass -> `headSha = C`. A record B
    that is not an ancestor of C -> refused.

Mutation proof, written in the handoff: swap the `latestTip` read in `verdictHead` for `rev-parse HEAD` in the
worktree. T2, T3, T5 and T7 must fail. Restore the read and run again. Then run the full runner unit suite and the
runner typecheck. No E2E or integration suites.

## Risks

- **Stale record -> refused verdicts.** If a runner move does not record the tip (`rebase.ts` records only when the
  tip before it was trusted), the recorded tip differs from the start sha and every verdict on that card is refused.
  Finalize refuses such a branch anyway (Rule D), so this only surfaces the same problem earlier, in plain words.
  The refusal text tells the agent to ask with `aom question`.
- **Sign-off rewrite at the tester's report.** If a sign-off records a new tip during the shift, the tester is
  refused with "moved". Today `sealSignOff` does not record a tip (only shift end does), so this does not happen.
  The builder confirms it with T10.
- **Deviation from the card text.** Origin is not read (option C), and the tester's `headSha` stays its own committed
  tip. Both are explained above. The second is required to keep GWP-318's server behaviour unchanged.
- Overlap with GWP-360 (same group): it needs the same "verdict head" contract for classic workflows. It should call
  `verdictHead` and not add another read.

## Not changed

The server (`verdictHeadProblem`, `verdictSha`, `reviewShaProblem`, `testerCommitCarry`), the GWP-318 tests, the
pull-request review checkout and `ReviewHeadMovedError`, the shift-start head, and the build-handoff head.
