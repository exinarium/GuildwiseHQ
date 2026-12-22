# GWP-505: End-to-end tests, repair and make reliable

Card 27. Repository GuildwiseHQ, target branch development. Base commit `fa0430146`.

## The questions

1. Why does test-loop "app not deployed" (`e2e/tests/test-loop.spec.ts:518`) run into the 120 s test timeout?
2. Which journey-waits Desk assertions still expect a detail panel without opening the item?
3. Why does sharing AC7a sometimes end `reported` instead of `stopped`, and is the test or the product wrong?
4. Where does e2e still check the shift variables itself instead of using the shared `IN_AGENT_SESSION`?
5. What one command runs the outside-session specs, refuses inside a session and reports them as run?

## Findings

### 1. test-loop "app not deployed": the DevOps request can never finish on "Test Box"

The flow the test waits for: the tester's environment check (mock runtime, `mockEnv: app_not_deployed`,
`apps/runner/src/testing/environment.ts:38`) reports the problem. The server parks the card and files a system
DevOps request "start the app". The mock DevOps engineer is supposed to run it and write
`<mock-state>/env-ok-app_not_deployed` (`apps/runner/src/adapters/mock-agent.ts:906`). The card then goes back to Test
and on to Finalize.

The DevOps shift never runs on the test-loop runner:

- `startShiftGated` (`apps/runner/src/runner.ts:4753`) sends every DevOps shift through `routeDevopsShift`. That calls
  `gateDevopsShift` (`apps/runner/src/policy/gate.ts:682`), which **refuses** the shift when the agent has no local DevOps
  grant: "DevOps is not granted to this agent on this workstation". The server then parks DevOps on the
  workstation (`devops_parks`), and the request stays `queued`.
- Even with a grant, the mock runtime has no safety box (`boxMissing`), so `routeDevopsShift`
  (`apps/runner/src/policy/devops-route.ts:162`) **holds** every request for the owner's local yes (`devops.task`). This
  is the same reason `devops.spec.ts` AC5a calls `approveHeld`, and why `devops-cancel.spec.ts` says "every DevOps
  request is held on the workstation for a local yes".
- `test-loop.spec.ts` imports only `addRepoRoot, pairRunner, startRunner`. It never grants DevOps
  (`ownerSetupBeforeStart` + `grantDevops`, as `devops.spec.ts:115-129` does) and never approves the hold. Commit
  `e2f3974e8` (2026-12-18) added the grant and approval to devops and hygiene but missed test-loop.

Timing: `waitCard(... parked ...)` (up to 90 s) and then `waitFor('devops request for the card', status done, 90 s)`.
That adds up to more than the 120 s test timeout, so the test dies on the timeout, not on a named wait.

The missing runner build is not the cause. Without `apps/runner/dist/aom-runner.mjs`, `pairRunner` in the setup
test throws `MODULE_NOT_FOUND` at once, and the serial describe skips the rest. That failure does not name the build,
though. The card asks for that, and the decision of 2026-12-21 (ledger 7adf1a42) shows testers lose time on it.

**Consequence for the acceptance criteria.** The grant and the local yes are both local approval writes. The runner
refuses them from an agent session (`assertNotAgentSession`, which stays untouched). The card forbids every bypass.
So the step where the request completes can only run outside a session, like devops AC5a. The part that shows the
product behaviour the AC names (a system DevOps request for the card, the card parks, `TestEnvironmentParked`) needs
no local write and can run everywhere. The test is therefore split in two:
- (A) runs in every run.
- (B) "the card moves on once the request is done" is skipped inside a session with the shared reason. It runs in the
  outside-session command.

"Passes three runs in a row" is then met by (A) in a tester shift and by (A)+(B) in DevOps's outside-session runs.

### 2. journey-waits: the Desk opens only the first item

`apps/web/src/pages/Desk.tsx:234-246`: on a computer, `/desk` with no target opens the **first** item of the list
(waiting, then FYI). Every other item shows only its row (`desk-card-<id>`, `desk-row-title`). The detail
(`JourneyDeskItem`: `journey-gate-desk-item`, `journey-escalation-desk-item` and their buttons) renders only for the
selected item, inside `desk-item-pane`. The organisation's Desk holds items from earlier tests, so whether the journey
item comes first depends on order. Commit `420e16a6e` fixed the list assertions. These detail assertions still
assume the item is open:

| Line | Test | Assertion | Item to open first |
|---|---|---|---|
| 283 | timeouts: escalate ... | `journey-escalation-desk-item` visible | the `journey_wait_escalated` item of `esc` |
| 381 | a gate shows on the desk | `journey-gate-desk-item` count 1 | the `journey_gate` item of `yes` |
| 429-430 | a gate whose deadline passed | `journey-escalation-desk-item` count 1 | the `journey_wait_escalated` item of `inst` |
| 731-734 | the desk buttons ... | gate card, "Open the journey" link, Approve button | the `journey_gate` item of `inst` (id from `/api/desk`) |
| 754-757 | the desk buttons ... (escalated) | escalation card, no Continue, Extend button | the `journey_wait_escalated` item of `late` |

These stay on the list: the `desk-row-title` assertion (285-289) and the `desk-card-<id>` visibility loop (378-380).

### 3. sharing AC7a: a product race in the runner's outcome rule (the product is wrong)

The order of events when the owner removes the member:

1. `removeMemberIn` (`apps/server/src/commands/sharing.ts:285-305`) appends `ClaimReleased{reason: member_removed}`
   for the card the hung rework shift holds. The card's `claim_id` and `claim_shift_id` are cleared.
2. The gateway reacts (`apps/server/src/runner-gateway/gateway.ts:451-466`) with `shift.stop{reason: agent_retired}`.
   The runner's `handleStop` (`apps/runner/src/shifts/supervisor.ts:1731`) sets `stopReason = 'agent_retired'`, aborts
   and stops the session. The mock `hang` loop never reports, so `reportState` is `'none'`.
3. The shift stays in the supervisor's `active` map until its exit is handled (session stop plus exit work). During
   that time every heartbeat lists it in `activeShifts` (`runner.ts:1343`). The server's heartbeat handler calls
   `stopIfClaimLost` (`apps/server/src/runner-gateway/handlers.ts:1671,1754`). That finds no card holding the shift and
   sends a **second** stop, `shift.stop{reason: claim_lost}`. `stopSentAt` does not dedupe it, because `stopShift` in
   step 2 never records it.
4. `handleStop('claim_lost')` keeps `stopReason` (`??=`) as `'agent_retired'` but sets
   `s.reportState = 'accepted'` (line 1769). Here the flag means "no further reports", not "a report was accepted"
   (see the comment on `reportAccepted`, line 1084).
5. On exit the outcome rule (line 3540) is
   `if ((s.reportState !== 'none' && s.stopReason !== 'claim_lost') || s.reportAccepted) outcome = 'reported'`.
   `reportState` is `'accepted'` and `stopReason` is `'agent_retired'`, so the result is **`reported`**. The server
   keeps it as it is (`apps/server/src/commands/shifts.ts:2252` only rewrites `stopped`).

When the heartbeat's `claim_lost` comes **before** the `agent_retired` stop, or no heartbeat falls inside the stop
window, `stopReason` is `claim_lost`, or `reportState` stays `none`, and the outcome is `stopped`. That makes it
intermittent: it depends on whether a heartbeat lands between the first stop and the exit.

The server-side rewrite (`shifts.ts:2212-2252`, handoff or blocking desk item for the shift) is not involved. The hung
shift wrote no handoff and asked nothing. `lastHandoffId` in the test belongs to the earlier review shift.

The test is right: a hung shift that was stopped did not report. AC7a keeps expecting only `stopped`.

**Fix (runner, small).** Keep "claim lost" separate from "a report was made":

```ts
// ActiveShift
/** The server said this shift's claim is gone (`claim_lost`): any report it sent was never accepted. */
claimLost?: boolean;

// handleStop
if (reason === 'claim_lost') {
  s.claimLost = true;
  s.reportState = 'accepted'; // no further reports for a shift the server no longer holds
  ...
}

// exit, outcome
if ((s.reportState !== 'none' && !s.claimLost) || s.reportAccepted) outcome = 'reported';
```

Every existing case keeps its result:
- A report accepted, then `claim_lost`: `reportAccepted`, so `reported`.
- A report pending, then `claim_lost` with no verdict: `stopped`.
- `claim_lost` before any report: `stopped`.
- A report pending, then a manager stop: `reported`.

Only the double-stop case changes, from `reported` to `stopped`. No server change is needed. Recording `stopSentAt` in
`gateway.stopShift` would only make the second stop rarer, so do not add it.

**Unit test** (`apps/runner/test/runner-v3.test.ts`, in the describe "grace before the process is killed once the
claim is released", next to "a claim lost before any report still stops at once and is not reported"):

```ts
it('a hung shift stopped for its agent and then told its claim is lost ends as stopped, not reported', async () => {
  await start(async (_i, ctl) => {
    await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
  });
  const shiftId = send();
  await h!.server.waitFor('shift.started', (m) => m.shiftId === shiftId, 20_000);
  // the member-removal stop, then the heartbeat's claim_lost while the shift is still stopping
  h!.server.send('shift.stop', { shiftId, reason: 'agent_retired' });
  h!.server.send('shift.stop', { shiftId, reason: 'claim_lost' });
  const ended = await h!.server.waitFor('shift.ended', (m) => m.shiftId === shiftId, 20_000);
  expect(ended.outcome).toBe('stopped');
});
```

It must fail on the base commit (`reported`) and pass after the fix. Note that `ScriptedAdapter`
(`apps/runner/test/scripted-adapter.ts:94-100`) ends the session as soon as it is aborted, so a sleep inside the
script after the abort does not hold the shift open. The two stops are therefore sent back to back.

If the second stop does not reliably reach `handleStop` while the shift is still in `active`, hold the exit open
instead. Either wrap the session's `stop` in the test adapter so it resolves after about 300 ms, or call
`supervisor.handleStop(id, 'agent_retired')` and `handleStop(id, 'claim_lost')` directly, in that order, before the
exit is processed. Confirm the test fails on the base before you rely on it.

### 4. Where the shift variables are still read directly

`git grep -n "AOM_SHIFT" e2e`:

| File | Line | What |
|---|---|---|
| `e2e/support/env.ts` | 333 | the shared `IN_AGENT_SESSION` (stays: the one place) |
| `e2e/tests/storage-vault.spec.ts` | 16 | `test.skip(!!(process.env.AOM_SHIFT_TOKEN \|\| ...))` |
| `e2e/support/runner.ts` | 77, 84 | `writeOwnerPolicy` and `assertOwnerTerminal` repeat the check |
| `e2e/support/runner.test.ts` | 53 | skip condition repeats the check |
| `e2e/support/runner.test.ts` | 69-80 | **sets and restores `AOM_SHIFT_ID`** to fake a session (against the card's constraint) |
| `e2e/README.md` | 73 | text naming the variables (rewrite in item 6) |

All other specs (interests, project-convert, ranking, architect, devops, interests-migration, hygiene, research, phases,
approval-passkey, devops-cancel) already import `IN_AGENT_SESSION`. `e2e/support/test-services.ts:19` reads
`AOM_TEST_SERVICES`/`AOM_AGENT_TMP_ROOT` to find the test services file. That is not the approval decision and stays.

devops-cancel already skips its three local-yes tests with the shared reason (commit `6b90a3db4`, decision GWP-414). It
still writes local settings through its **own** `runnerCli` (`devops-cancel.spec.ts:511-515`: `devops grant` at 557,
`deny` at 615 and 953). That path has no guard, so the skip is the only thing between a tester shift and a local
write. Routing those calls through the guarded helpers in `support/runner.ts` makes "never writes local approval
settings from a tester shift" hold even if a skip is lost.

### 5. The outside-session command today

`e2e/package.json` already has `outside-shift`. It is a bare `playwright test` with eight projects. It does not refuse
inside a session, prints only Playwright's list output, and misses devops-cancel and the other specs whose local-yes
tests skip in a session. The full regression in a shift (`full:shift`) lists storage-vault and approval-passkey as
"not run here". The runner's suite job runs outside any shift, so there they run. Nothing joins the two today, and no
report says "storage-vault: ran".

## Options considered

- **test-loop**:
  - (a) Grant and approve in the spec outside a session; split off the completion part, skipped inside a session.
    *Chosen.*
  - (b) Raise the waits. Rejected: it never completes.
  - (c) A test-only auto-grant for the mock runtime. Rejected: a product bypass the card forbids.
- **AC7a**:
  - (a) Runner outcome rule. *Chosen: the root cause.*
  - (b) Server dedupes the second stop. Rejected: a timing patch; the rule stays wrong for any second stop.
  - (c) Test accepts both outcomes. Forbidden.
- **Session check in runner.test.ts**:
  - (a) Keep faking `AOM_SHIFT_ID`. Forbidden.
  - (b) Run the refusal test only when `IN_AGENT_SESSION` is true (unit tests run in builder and tester shifts, so it
    runs there), and the merge test only when it is false. *Chosen.*
- **Outside-session command**:
  - (a) Keep a long `--project` list in package.json. Rejected: no refusal, no result.
  - (b) A small node script fed by one exported project list. *Chosen.*

## Design

The change is split by who may edit what. Builders do not edit `e2e/**` (end-to-end test paths of this project). So:

- **Builder**: the runner fix, its unit test, and the AC7a evidence in the card thread.
- **Tester**: every `e2e/**` change below. Each is recorded with `aom e2e-change`; the new e2e files are the tester's
  normal work.

### Builder (product)

1. `apps/runner/src/shifts/supervisor.ts`: the `claimLost` flag and the outcome rule above. Then search every read
   of `reportState` and `stopReason === 'claim_lost'` in the supervisor and confirm none of them needs the new flag.
   Today only the outcome rule mixes the two meanings.
2. `apps/runner/test/runner-v3.test.ts`: the new test above. Run it on the base first (it must fail), then after the
   fix. Then run the runner suite files `runner-v3.test.ts` and `supervisor.test.ts` (claim_lost tests at
   `supervisor.test.ts:843`).
3. Card thread (`aom comment`): the AC7a finding with evidence. Give the event order above, plus the runner log of one
   failing run if the tester or DevOps can get one. Look for the `stop:agent_retired`, then `stop:claim_lost` lines
   for the same shift, and give the time between them and the heartbeat interval.
4. No change to `apps/runner/src/policy/integrity.ts` or its callers. `apps/runner/dist` is rebuilt by the runner
   before the test shift.
5. `e2e/package.json` and `e2e/README.md` are not E2E spec files for this project, so the builder changes them:
   - In package.json: `"outside-shift": "node scripts/outside-shift.ts"`.
   - In the README: Tester item 11.

   The tester writes `scripts/outside-shift.ts`. Agree the file name through the card thread if it changes.

### Tester (e2e/**)

1. **`e2e/support/runner.ts`**
   - Import `IN_AGENT_SESSION` from `./env.ts`.
   - Make one exported `assertOwnerTerminal()` (`if (IN_AGENT_SESSION) throw new Error('the local approval settings
     are never written from an agent session')`) and use it in `writeOwnerPolicy` too.
   - Add `denyHeld(home, holdId)`: `assertOwnerTerminal()`, then `execFileSync('node', [paths.runnerBin, 'deny',
     holdId], { env: runnerEnv(home) })`.
   - Add `assertRunnerBuilt()`: `if (!existsSync(paths.runnerBin)) throw new Error('the built runner is missing:
     apps/runner/dist/aom-runner.mjs (build it with pnpm --filter runner build)')`. Call it at the top of
     `pairRunner`, `startRunner` and `addRepoRoot`.
2. **`e2e/support/runner.test.ts`**
   - The skip at line 53 becomes `skip: IN_AGENT_SESSION`.
   - Replace the test at 69-80 with `test('the owner helpers refuse inside an agent session', { skip: !IN_AGENT_SESSION
     }, ...)`, with the same three `assert.throws` plus `denyHeld` and `writeOwnerPolicy`. It must not touch
     `process.env`.
   - Add a test that `assertRunnerBuilt` names the path when the file is missing. Make the check take an optional
     path argument so the test passes a temp path instead of moving the real build.
3. **`e2e/tests/storage-vault.spec.ts:16`**: `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` (import from env.ts).
4. **`e2e/tests/devops-cancel.spec.ts`**
   - Remove the local `runnerCli` and the `POLICY` constant. `runnerPolicyDir(HOME)` is the same `${HOME}-policy`.
   - Use `grantDevops(HOME, { orgId, agentId })` at 557 and `denyHeld(HOME, id)` at 615 and 953.
   - Keep the three `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`.
5. **`e2e/tests/test-loop.spec.ts`**
   - Setup: after `pairRunner` and before `startRunner`, `if (!IN_AGENT_SESSION)`: wait for the DevOps engineer the
     pairing hired (DB query as `devops.spec.ts:117-126`), then `ownerSetupBeforeStart(HOME, { setupDone: true })` and
     `grantDevops(HOME, ...)`.
   - Split "AC test environment: app not deployed" in two, keeping the order and the TST-20 numbering comment:
     - **(A)** "app not deployed -> a system DevOps request for the card and the card parks". Runs everywhere.
       `waitCard` until `env_parks >= 1` (not `|| stage === 'finalize'`). Wait for exactly one `devops_requests` row
       for the card with `requested_by_kind = 'system'` and summary matching `/start the app/i`. Assert one
       `TestEnvironmentParked` event. Assert the card is not at finalize.
     - **(B)** "app not deployed: once the DevOps request is done the card goes on to finalize".
       `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`. Wait for the workstation hold of that request
       (`workstation_holds.devops_request_id`), `approveHeld(HOME, holdId)`, wait for status `done`, then
       `atFinalize(ref)`. Keep the default 120 s timeout. Each wait should fail by name well before it, for example
       60 s for the hold and 60 s for done.
   - The waits should end on the state they need, not on a longer timeout.
   - Inside a session the card from (A) stays parked. Check that the following tests (Docker missing, regression,
     schedule) still pass in a shift. If the parked card gets in their way, cancel the request and the card at the end
     of (A) only `if (IN_AGENT_SESSION)`.
6. **`e2e/tests/journey-waits.spec.ts`**
   - Add a helper:
     ```ts
     async function openOnDesk(itemId: string): Promise<Locator> {
       await page.goto('/desk');
       const row = page.getByTestId(`desk-card-${itemId}`);
       await row.click();
       await expect(row).toHaveAttribute('aria-current', 'true');
       return page.getByTestId('desk-item-pane');
     }
     ```
   - Use it before each detail assertion in the table in finding 2, and scope those assertions to the returned pane.
     Take the item id from `openDeskItems(instanceId)` filtered by `subkind`. At 717-722, extend the `/api/desk` type
     with `id`.
   - List assertions stay on the list.
7. **One list of outside-session projects**: new `e2e/support/outside-session.ts` (no Playwright import), exporting:
   - `DOCKER_PROJECTS` (moved from the config, same six names).
   - `LOCAL_APPROVAL_PROJECTS = ['storage-vault', 'approval-passkey']` (the whole spec skips in a session).
   - `LOCAL_APPROVAL_TEST_PROJECTS = ['devops', 'devops-cancel', 'hygiene', 'test-loop', 'research', 'architect',
     'interests', 'interests-migration', 'ranking', 'project-convert']` (some tests skip in a session). Check this list
     against `git grep -l "LOCAL_APPROVAL_REASON" e2e/tests`.
   - `OUTSIDE_SESSION_PROJECTS`: the four Docker run projects the script runs today (deploy-setup, deploy-connect,
     deploy-move, deploy-setup-journey; their setup and teardown come as dependencies), then the two lists above.
   - `outsideSessionRefusal(inSession: boolean): string | null`.
   - `outsideSessionResult(report, projects)`: one line per listed project, `<name>: ran (passed N, failed N, skipped
     N)`, or `<name>: NOT RUN (all skipped)` or `NOT RUN (did not run)`, plus `ok`. `ok` is false when any project in
     `LOCAL_APPROVAL_PROJECTS` did not run or was only skipped.

   `playwright.config.ts` imports and re-exports `DOCKER_PROJECTS`, `LOCAL_APPROVAL_PROJECTS` and `LOCAL_APPROVAL_REASON`
   from there, so `playwright-config.test.ts` keeps passing unchanged.
8. **`e2e/scripts/outside-shift.ts`** (run with `node`, like `support/preflight.ts`):
   - If `outsideSessionRefusal(IN_AGENT_SESSION)` is set, print it and exit 2. Text: "outside-shift does not run inside
     an agent session: storage-vault, approval-passkey and the local-approval tests need the owner's local approval,
     which the runner never writes from an agent session. DevOps or the owner runs it outside any shift (e2e/README.md)."
   - Otherwise run `playwright test` with one `--project=` per `OUTSIDE_SESSION_PROJECTS` entry, plus any extra
     arguments (stdio inherited). Then read `$RESULTS_DIR/results.json` and print `formatSummary(summarize(report))`,
     followed by the `outsideSessionResult` lines and a last line `outside-shift: PASS` or `outside-shift: FAIL`.
   - Exit code: Playwright's code, or 1 when `ok` is false.
   - `e2e/package.json`: `"outside-shift": "node scripts/outside-shift.ts"`. `docker` stays.
9. **`e2e/support/summary.ts`**: for every `LOCAL_APPROVAL_PROJECTS` project in the report, add a line `ran:
   storage-vault (passed N, failed N)` or `skipped: approval-passkey (agent session)`. The existing `not run here:`
   lines stay. The tester's full-regression report then reads, for example:
   - "not run here: storage-vault" from `full:shift`
   - "ran: storage-vault (passed 6, failed 0)" from DevOps's `outside-shift`

   The runner's suite job runs outside any shift, so there both show as ran.
10. **Unit tests** (`e2e/support/*.test.ts`, run with `pnpm -C e2e test:unit`):
    - `outside-session.test.ts`: `outsideSessionRefusal(true)` names the rule and `(false)` is null; `outsideSessionResult`
      on a hand-made report gives ran, all-skipped and did-not-run, with `ok` false for a skipped storage-vault;
      `OUTSIDE_SESSION_PROJECTS` holds every `LOCAL_APPROVAL_*` project and every project name exists in the config.
    - `summary.test.ts`: the new lines.
    - The script's real refusal, `{ skip: !IN_AGENT_SESSION }`: spawn `node scripts/outside-shift.ts`, expect exit 2
      and the message, and expect that no Playwright run started.
11. **`e2e/README.md`**, rewriting step 6a, step 7's note and the "Storage vault test in a tester shift" paragraph:
    - The rule: `IN_AGENT_SESSION` in `support/env.ts` is the only place that reads the shift variables. The runner
      never writes local approval settings from an agent session, and no spec or helper sets, clears or fakes those
      variables.
    - Which specs skip inside a session: storage-vault and approval-passkey (the whole spec), and the local-yes tests
      of the projects in `LOCAL_APPROVAL_TEST_PROJECTS`, including test-loop "app not deployed" (B) and devops-cancel.
    - The command `pnpm -C e2e outside-shift`: it refuses in a session, and DevOps or the owner runs it outside a shift
      (`aom devops "run pnpm -C e2e outside-shift outside the sandbox at <commit> and send me its output"`). Record the
      command, commit and result in the card.
    - A full regression is `full:shift` plus `outside-shift`.

## Risks

- **Grant on Test Box.** It can let other DevOps work (scans) start on that workstation outside a session. It changes
  nothing inside a session. Watch test-loop's later tests in the outside run.
- **AC wording.** "test-loop app not deployed passes three runs in a row" can only be fully met outside a session.
  Inside one, (A) runs and (B) skips with the shared reason. This follows the card's own constraint against weakening
  the approval rule.
- **Bigger outside run.** `outside-shift` grows (research, architect and others pull their dependency chains).
  Expect about 15-25 min on DevOps's side.
- **AC7a failure rate.** Measure it before the fix (10 runs). Below one in three means ten clean runs after the fix.
  The race window is the stop-to-exit time, which is often under one heartbeat interval, so the rate is probably low.
  Plan on ten runs.
- **Runner change.** It is limited to the outcome rule. The three existing grace tests in `runner-v3.test.ts` guard
  the "reported" cases.

## Acceptance criteria mapped

| Acceptance criterion | Where |
|---|---|
| test-loop app not deployed passes 3x within 120 s; a missing build fails early by name | Tester 1 (`assertRunnerBuilt`), 5 (split, grant, approve, waits by state). Outside run for (B). |
| journey-waits opens the Desk item before every detail assertion, 3x | Tester 6 |
| AC7a finding in the thread; fix merged with a reproducing unit test | Finding 3; Builder 1-3 |
| AC7a expects only `stopped`, 3x (or 10x) | No change to the expectation; the runner fix removes the race |
| devops-cancel writes nothing in a session; local tests skip there and pass outside | Tester 1 (`denyHeld`), 4; outside run |
| One `IN_AGENT_SESSION`, no other shift-variable read in e2e/ | Tester 1-3; `git grep -n AOM_SHIFT e2e` shows only `env.ts` (and README text, if any) |
| One documented command, refuses in a session, both specs pass outside | Tester 7, 8, 10, 11; DevOps run |
| Full regression lists storage-vault and approval-passkey as run | Tester 8, 9 |
| `assertNotAgentSession` unchanged; no test sets, clears or fakes the variables | No change in `policy/integrity.ts`; `runner.test.ts` faking removed (Tester 2) |
| README describes the rule and the command | Tester 11 |
| Other specs and unit suites keep passing | Builder 2; tester runs `test:unit` and the regression |
