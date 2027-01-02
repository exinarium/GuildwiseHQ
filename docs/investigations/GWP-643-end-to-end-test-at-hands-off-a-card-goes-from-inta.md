# GWP-643: End-to-end test at Hands-off, from intake to merged, with a broken branch on the way

## Revision of 2026-12-25 (assumption review after GWP-605 landed)

I checked the design against `development` at e89dc7e18, which contains GWP-605. What changed:

1. **Assumption 1 only partly holds.** A rebase conflict on a card still opens exactly one DevOps request tied to the
   card: `cardConflictAttemptEvents` (`apps/server/src/commands/conflict-attempts.ts`) creates it with
   `origin='conflict'` and `requested_by_kind='system'` ("Conflict handling"). **Ada does not open, follow or close
   it:**
   - `followDevopsRequests` (`apps/server/src/ceo/operator-devops.ts`) follows only `origin='ceo'` requests that Ada
     filed;
   - `devops-close` (`apps/server/src/ceo/actions15.ts`) refuses any request that is not hers;
   - Ada is woken about a card conflict only after two failed attempts, through the `conflictUnresolved` Desk item
     (`mergeConflicts` in `apps/server/src/ceo/operator-queues.ts`);
   - after "Resolved:" the runner moves the branch (`conflict-ff`) only for `origin='conflict'`
     (`runner-gateway/brief.ts`), so a request that Ada filed could not repair a conflicted card branch.

   The request still ends closed. After `devops-done` it becomes `status='done'`, and `result_summary` holds
   "Resolved: ...", followed by "Applied: the runner moved <branch> to <sha>" (`conflict-result.ts`). Its outcome
   reaches the card thread through `unparkPass` (`apps/server/src/dispatcher/bottleneck.ts`): "The runner applied
   DevOps's resolution: Resolved: ...".

   **The AC2 check changes:** the request is the system conflict request, and the test does not check
   `ada_closed_at`.

   **Requirement gap:** R6 and AC2 ask for a request that Ada opens and closes. The product does not do that for a card
   conflict, and the test does not pretend it does. The builder reports this in the card thread under AC8; see "R6 gap"
   below. Making Ada the owner of conflict requests is a product change (conflict-attempts, conflict-ff origin check,
   operator follow), not a small fix for R9.
2. **Assumption 2 does not hold as stated, but the outcome stands.** GWP-605 did not extend the mock CEO
   (`ceoMain` in `mock-agent.ts` still only releases back-offs and recommends on blocking questions). Ada's follow and
   close of her own requests is done by the server's operator pass. It closes mechanically with outcome `fixed`, and no
   Ada shift is needed (see `e2e/tests/ada-devops-follow.spec.ts`). Ada has no step in the conflict path, so the
   combined harness still needs **no Ada script**. Do not add one: it would be a second stub covering a product path
   that does not exist.
3. **Assumption 3 holds:** `devops_requests.ada_closed_at`, `ada_close_outcome`, `ada_close_note`, the
   `DevOpsRequestClosed` event and the `ceo_operator_log` keys `devops:<id>:*`. It is not used by this test because of
   item 1.
4. **Assumption 4 holds.** `mergeGate` (`finalize.ts`) returns `none` for a card that is neither large nor high risk.
   The e2e server runs without the lean-team flow (`AOM_NO_LEAN_TEAM=true` in `e2e/global-setup.ts`, which the
   combined suite reuses), so there is no `owner_approval` stage. GWP-605 changed nothing in merge routing.
   `devops-routing.ts` gives the Ada hold only to Ada's own requests.

Two corrections that the landed code shows (outside the numbered assumptions):

- **Hands-off is an organization setting, not a project setting.** `involvementLevelOf(db, orgId)` reads the CEO
  policy. Set it once in `beforeAll` with `PUT /api/ceo/policy`
  `{ policy: { ...current, involvement: { level: 'hands_off' } }, confirmDelegation: true, confirmInvolvement: true }`
  and the header `Origin: BASE_URL`, exactly as `ada-devops-follow.spec.ts` does in its setup step. Provision Ada with
  `e2e/support/provision-ceo.ts` (with `AOM_NO_LEAN_TEAM: 'true'`), as that spec does.
- **Do not assert "both sides" in the file on development.** After the conflict-ff move the card goes back to Rework
  (`TestEnvironmentReady` re-queues it in its stage). The mock builder runs `buildWork` again and overwrites
  `.guildwise-mock/<REF>.txt`, so development ends with the builder's round-2 content. AC1 instead checks that the
  DevOps resolution commit (`devops_requests.context->'conflictMove'->>'sha'`, or the sha in the "Applied: ..."
  summary) is an ancestor of the fixture origin's `development`, and that the development-side commit pushed by the
  spec is an ancestor of the card's merge commit.

Also note `conflict-ff.ts` (2026-12-02): the runner checks the resolution in its private merge repository. It needs the
scratch branch to be the only `conflict/<REF>-a<n>` branch created in the shift, to build on the recorded head, and the
card worktree to be clean. The scripted resolver below meets all three. It must not touch the card worktree.

## Question

How do we prove, with one end-to-end test and no real model, that a card filed through intake at the Hands-off level
reaches merged without the owner, even though its branch breaks during the build and DevOps has to repair it? The test
must fail when the repair is switched off. It must reuse the existing scripted harness.

## Sources read

- First pass (2026-12-24): the `core` submodule of Guildwise-Cloud at `origin/development` 02e9fd4a (2026-11-29),
  plus the code graph. Review pass (2026-12-25): this worktree at e89dc7e18 (GWP-605 merged):
  `conflict-attempts.ts`, `conflict-result.ts`, `devops-ada.ts`, `devops-follow.ts`, `devops.ts` (shift report),
  `ceo/operator-devops.ts`, `ceo/operator-queues.ts`, `ceo/actions15.ts`, `ceo/actions.ts` (`devops`),
  `ceo/involvement.ts`, `finalize.ts` (`mergeGate`), `dispatcher/bottleneck.ts` (`unparkPass`),
  `projections/testing.ts`, `apps/runner/src/devops/conflict-ff.ts`, `mock-agent.ts` (`ceoMain`, `buildWork`),
  `e2e/tests/ada-devops-follow.spec.ts`, `e2e/global-setup.ts`.
- Harness: `e2e/combined/support/{scripted-runner-host,scenario-adapter,gates,flow,scenarios,host}.ts`,
  `e2e/combined/fixtures/{remotes.ts,fake-claude.mjs}`, `e2e/combined/playwright.combined.config.ts`,
  `apps/runner/test/scripted-adapter.ts`.

## Findings

1. **Two e2e suites exist, with two agent stand-ins.**
   - Main suite (`e2e/playwright.config.ts`, `e2e/tests/*`, `pnpm e2e`): a product runner with the product
     `MockAdapter` and `mock-agent.ts`. New scripted behaviour there would have to go into `mock-agent.ts`. That is
     product code, and it is not one of the harness files AC7 allows.
   - Combined suite (`e2e/combined/playwright.combined.config.ts`, project `combined`, `testMatch
     '{a,b,c,d,e}-*.spec.ts'`, `pnpm -C e2e combined`, same global setup as the main suite): the scripted runner host
     runs the real `RunnerHost` with `ScenarioAdapter`. `ScenarioAdapter` is the product `MockAdapter` with one
     addition: a shift whose DevOps request text, card title or card context carries a `[scn:...]` token is played by
     a script in the harness. This is the harness R2 and AC7 name.
2. **A git conflict is the branch failure, and the product has the whole repair line for it** (G-Q2):
   - the runner rebases the card branch before test and before finalize. On a conflict it writes `conflicts.json`
     and reports the conflicted files;
   - the server calls `cardConflictAttemptEvents`. It opens a DevOps request with `origin='conflict'` (requested by
     the system), parks the card on it, posts a card thread note and creates an info Desk alert (`conflictAttempt`,
     "Nothing for you to do"). After `MAX_CONFLICT_ATTEMPTS = 2` it creates a pinned `conflictUnresolved`
     escalation instead;
   - the brief (`cardConflictBrief`) says to work in a scratch worktree on `conflict/<REF>-a<n>`, merge
     `origin/<base>` (never rebase), then report `Resolved: ...` or `Not resolved: ...`. It quotes the card title;
   - after "Resolved:" the runner moves the card branch forward (`conflict-ff.ts`). `unparkPass` posts the outcome on
     the card thread and re-queues the card, which goes back through Rework, review and test. The next rebase is a
     no-op.
3. **The repair registry is not the conflict path.** None of the actions in `apps/runner/src/devops/repair/` resolves
   a conflict. A conflict is detected by the runner's rebase and repaired through conflict-ff.
4. **Without a script, the mock DevOps engineer never repairs**: `devopsMain` ends with `devops-done --summary "mock:
   ..."`. The repair has to be a scripted DevOps step in `scenario-adapter.ts`, and the "off" switch must be explicit.
5. **The token reaches the DevOps shift**: the conflict brief quotes the card title.
6. **Intake sets the title**: the mock BA (`intakeMain`) uses the owner's first message (up to 80 characters) as the
   title.
7. **Hands-off is read per organization** by `involvementLevelOf` and needs an active CEO (revision above).
8. **The gates are state-based** (`gates.ts`). `ScenarioAdapter` supports a gate only for DevOps today.
9. **The fixture remotes are local bare repositories** (`fixtures/remotes.ts`). `addRepo` in `flow.ts` takes a
   `workingBranch`.
10. **Ada is not in the conflict line** (revision, item 1): the conflict request is the system's own. Ada is woken
    only for `conflictUnresolved`, and the mock CEO does nothing with that wake.

## Options compared

| | A. Main suite (`e2e/tests`, product MockAdapter) | B. Combined suite (`e2e/combined/specs`, ScenarioAdapter) |
|---|---|---|
| Harness the card names (R2, AC7) | No: the new DevOps behaviour would go into product `mock-agent.ts` | Yes: `scenario-adapter.ts`, `gates.ts`, `remotes.ts`, `flow.ts` |
| Real runner with scripted agents (R1) | Yes | Yes (the product `RunnerHost`) |
| Suite command | `pnpm e2e` | `pnpm -C e2e combined`, the suite the scripted-runner specs use |
| Second stub system | No | No |

## Recommendation

Option B with a real git conflict. One spec file, **`e2e/combined/specs/d-hands-off-repair.spec.ts`** (`d-*`, so it
runs before `e-live`), with two serial cases on one owner, one scripted runner host and two projects. The repair-on
case runs first and the repair-off case second.

## Design

### Scenario tokens (`e2e/combined/support/scenario-adapter.ts`)

The card title carries `[scn:buildgate=<NAME>;repair=on]` or `[scn:buildgate=<NAME>;repair=off]`. Update the token
table in the class comment.

1. **Builder gate** (`buildgate`): role `builder`, stage `build`, no `brief.devops`, and only on the first build shift
   of the card (a done-file `<gateDir>/<NAME>.build-gated`). The script calls `reach(gateDir, NAME, input.cwd)`, waits
   with `waitRelease` (bounded by an AbortController), then returns `super.start(input)`.
2. **Conflict repair** (`repair=on|off`): only for `brief.devops` whose summary matches
   `/^Resolve a merge conflict for card (\S+)/`. A `play()` branch `resolveConflict(brief, input, token, note)` parses
   the brief:
   - card branch and base: `/The card branch (\S+) no longer rebases cleanly onto (\S+?) \(/`;
   - card worktree: `/The card's worktree is (\S+?);/`;
   - scratch branch: `/git worktree add -b (conflict\/\S+)/`.

   With `repair=on`:

   ```ts
   const scratch = join(input.sandbox.tmp, `resolve-${attempt}`);
   await git(cardWt, 'worktree', 'add', '-b', tmpBranch, scratch, cardBranch);
   await aomIn({ ...input, cwd: scratch }, ['git', 'fetch', '--repo', scratch]);
   await git(scratch, 'merge', '--no-edit', `origin/${base}`);       // exits 1 with conflicts
   const files = (await gitOut(scratch, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
   for (const f of files) writeFileSync(join(scratch, f), keepBothSides(readFileSync(join(scratch, f), 'utf8')));
   await git(scratch, 'add', '--', ...files);
   await git(scratch, '-c', 'user.name=Forge', '-c', 'user.email=forge@e2e.test', 'commit', '--no-edit', '--no-verify');
   return aomIn(input, ['devops-done', '--summary', `Resolved: merged origin/${base} into ${tmpBranch}, kept both sides of ${files.join(', ')}`]);
   ```

   Never write in the card worktree itself: conflict-ff refuses a dirty one. `keepBothSides` drops the marker lines;
   copy the small function into the harness, do not import `mock-agent.ts`.
   With `repair=off`: `devops-done --summary "Not resolved: the repair is switched off in this run"` and nothing else.
3. **Token fallback**: when `brief.devops` has no `[scn:` token in its summary but names a card, read the token from
   the card title. Keep `tokenOf`'s current order.

Nothing changes in `scripted-runner-host.ts`, `scripted-adapter.ts`, `fake-claude.mjs` or `gates.ts`. **No Ada
script** (revision, item 2).

### Fixture changes (`e2e/combined/fixtures/remotes.ts`, `e2e/combined/support/flow.ts`)

- A `development` branch on the fixture remote (`makeRemote(..., { branches: ['development'] })` or `pushBranch`).
- `pushTo(r, branch, file, content, message): string` returns the new sha. Keep `pushToMain` as a wrapper.
- `addRepo(api, projectId, name, origin, 'development')`.
- Flow helpers as needed: `setHandsOff(api)` (the `PUT /api/ceo/policy` call from `ada-devops-follow.spec.ts`),
  `startIntake(api, message)` (the intake page's API calls, from `intake.spec.ts`) and `ownerDeskOpen` (see AC3).

### Spec outline (`d-hands-off-repair.spec.ts`)

Setup, `beforeAll`: the only owner actions in the file.

1. `newOwner`, `startHost` (scripted runner host, mock runtime), pair it.
2. Provision Ada (`e2e/support/provision-ceo.ts` with `AOM_NO_LEAN_TEAM: 'true'`), then set the **organization** to
   Hands-off with `PUT /api/ceo/policy` and check that `GET /api/ceo/policy` returns `involvement.level ===
   'hands_off'`.
3. Two projects, HOR (repair on) and HOF (repair off), each with its own fixture remote and working branch
   `development`. Hire BA, builder, reviewer and tester through the API. DevOps is the workstation's own engineer.

Case 1, `[D<n>] hands-off: a card filed through intake is merged after DevOps repairs a conflict` (repair on):

1. **Owner action (last one):** start an intake on HOR with the message
   `Hands-off repair [scn:buildgate=hor;repair=on]`. Record `introSeq = max(events.seq)` right after the call returns.
2. Wait until the card exists and read its ref (READ).
3. `waitReached(gateDir, 'hor')`, then inject the fault: `devSha = pushTo(remote, 'development',
   '.guildwise-mock/<REF>.txt', 'development side\n', 'Change on development')`. The mock builder adds the same path
   with other content, so the rebase hits a real add/add conflict. Then `release(gateDir, 'hor')`.
4. Poll (DB reads, bounded) for:
   a. the `devops_requests` row with `card_id = <card>` and `origin = 'conflict'` reaching `status = 'done'` with
      `result_summary` starting `Resolved:`;
   b. the card reaching merged or done with `result_ref->>'mergeCommit'` set.
5. Assertions:
   - **AC1:** `git -C <origin> merge-base --is-ancestor <mergeCommit> development` exits 0. Also check that the
     resolution sha (`context->'conflictMove'->>'sha'` of the request, status `applied`) is an ancestor of
     `development`, and that `devSha` is an ancestor of `<mergeCommit>`. Do **not** assert the file content (the
     Rework build overwrites it).
   - **AC2:** exactly one conflict request for the card, `status = 'done'`, `result_summary` starts `Resolved:` and
     contains `Applied: the runner moved`, `context->'conflictMove'->>'status' = 'applied'`. The card thread has the
     outcome: a `ThreadMessagePosted` event on the card thread whose body starts with `The runner applied DevOps's
     resolution` (query as `cardNotes` in `ada-devops-follow.spec.ts`). Do not assert `ada_closed_at` (revision,
     item 1).
   - **AC3:** through the Desk API (the call the Desk page uses), no open item for this card with kind `question`,
     `approval` or `escalation`, `blocking = true`, or non-empty options. The info alert `conflictAttempt` is allowed.
     Use the product's "needs you" predicate if one is exported.
   - **AC4:** no event with `seq > introSeq` in the organization's scopes has a user actor (`actor->>'kind' =
     'user'`; check the actor shape first).

Case 2, `[D<n+1>] hands-off: with the repair off the card is not merged` (repair off), on HOF:

1. Same intake (setup only) with `Hands-off no repair [scn:buildgate=hof;repair=off]`, the same injection and the same
   release.
2. Poll until two conflict requests for the card ended with `Not resolved:`, and the open `conflictUnresolved` Desk
   item for the card exists.
3. **AC5:** the card is not merged or done, `result_ref` has no merge commit, no conflict request for the card has a
   `result_summary` starting with `Resolved:`, and `git -C <origin> log development` holds no `mock build round` commit
   of the card. After the escalation the card can keep cycling through Rework (the mock CEO does nothing with the
   `merge_conflict` wake). Assert right after the escalation appears, and do not wait for the card to settle.
4. Teardown stops the host only (`stopHost`), with no owner action on the card.

Register both ids in `support/scenarios.ts` as `auto`. Check the D-group numbers first; the title regex is
`[A-E]\d{0,2}`.

### R6 gap (report in the card thread, AC8)

Post this in the card thread (step and observed behaviour): "At Hands-off a card rebase conflict is sent to DevOps by
the system (`origin='conflict'`), not by Ada. Ada does not follow or close that request (`followDevopsRequests` and
`devops-close` cover only her own `origin='ceo'` requests). She is woken only after two failed attempts
(`conflictUnresolved`). The test proves the request is closed and its outcome is on the card. It cannot prove 'Ada
opened and closed it' without a product change." No `test.fixme` is needed: no step of the test fails, and the test
asserts the product behaviour as it is. A backlog suggestion records the product question.

### Timing and flakiness

- Every wait is a gate or a bounded poll on the DB or git. There are no sleeps.
- The repair-on case runs about 12 mock shifts and the repair-off case about 16. The target is under 3 minutes in
  total. The default per-test timeout of 240 s is enough.
- `advanceClock` (`POST /api/test/clock`) is only needed if a step waits on an operator pass. The conflict line does
  not, so it is probably not needed.

### Files to change

| File | Change |
|---|---|
| `e2e/combined/specs/d-hands-off-repair.spec.ts` | new spec, two cases |
| `e2e/combined/support/scenario-adapter.ts` | `buildgate` and `repair=on/off` tokens, `resolveConflict`, token fallback, class comment |
| `e2e/combined/fixtures/remotes.ts` | `development` branch and the `pushTo` helper (`pushToMain` stays) |
| `e2e/combined/support/flow.ts` | Hands-off, intake and Desk helpers if the spec needs them |
| `e2e/combined/support/scenarios.ts` | two new `auto` ids |
| product code | none, unless R9 applies |

All of these are E2E test files (`e2e/**`), so the tester works the build stage.

### R9: likely product bugs (fix only if small, else `test.fixme` plus a thread note)

- The second rebase after conflict-ff is not a no-op.
- conflict-ff refuses the scripted resolution (the "Applied" line is missing, a `conflictSetAside` alert appears).
  Read the `move.reason` first. It is usually a harness mistake, for example a dirty card worktree or a second
  `conflict/*` branch.
- The mock tester's environment check blocks the test stage.

### Risks

- **R6 or AC2 wording.** The reviewer or tester may read AC2 as "Ada opened it". The gap above is to be posted in the
  thread before the hand-off.
- **Desk noise.** `conflictAttempt` is an info alert, and AC3 must not count it.

## Acceptance criteria mapped to the design

| AC | Where |
|---|---|
| AC1 merged, commit on development | Case 1, step 5: `merge-base --is-ancestor` for the merge commit and the resolution sha on the fixture origin |
| AC2 request closed, outcome on the card | Case 1, step 5: system conflict request `done` with `Resolved:` and `Applied`, plus the card thread note; the "Ada opened" part is reported as the R6 gap |
| AC3 no owner Desk item that needed an answer | Case 1, step 5: Desk API check with the answer-needed predicate |
| AC4 no owner action after intake | Owner calls only in `beforeAll` and the intake call; the actor guard on events after `introSeq` |
| AC5 repair off means not merged | Case 2: not merged, no `Resolved:`, no card commit on development, `conflictUnresolved` present |
| AC6 normal suite, no real model, 3 runs green | `combined` project, `ScenarioAdapter` (mock runtime); `pnpm -C e2e combined` three times |
| AC7 no second stub system, existing specs green | Changes only in the harness files listed above; no Ada script; rerun the combined specs, `core-loop`, `operator-loop`, `test-loop` and `ada-devops-follow` |
| AC8 product bugs and gaps | The R6 gap posted in the thread; the R9 list: a fix with a unit test, or `test.fixme` plus a thread note |
