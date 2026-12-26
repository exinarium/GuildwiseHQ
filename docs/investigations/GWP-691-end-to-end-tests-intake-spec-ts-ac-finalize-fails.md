# GWP-691: intake.spec.ts "AC finalize" runs out of time on a busy computer

Base: `2bf3e0165` (origin `development`). Scope: `e2e/tests/intake.spec.ts`, `e2e/playwright.config.ts`,
`e2e/support/playwright-config.test.ts`. No product code.

## Question

"AC finalize: the BA claims Finalize and finalizes a small card without the manager; large merges still wait on the
desk" (`e2e/tests/intake.spec.ts:375`) ran out of time for two testers and passed for a third. When it fails, every
project that depends on `intake` is skipped. Is a step hanging, or is the test's time limit too small? Which projects
depend on `intake` only for their order?

## Findings

### 1. The test can wait up to 600 s, and its limit is 120 s (time limit; the most likely cause)

`e2e/playwright.config.ts:35` sets `timeout: 120_000` for each test. `retries: 0`, `expect.timeout: 30_000`.
`intake.spec.ts` has no `test.setTimeout`. "AC finalize" takes two cards through the whole flow, one after the other:

| # | Step (line) | Own limit |
|---|---|---|
| 1 | small card: `cardWhen(… 'in review' …)` (378) | 120 s |
| 2 | small card: `bindReview` → `waitFor('the build shift ended and the branch tip is known')` (379 → 534) | 60 s |
| 3 | small card: `cardWhen(… 'finalized by the BA' …)` (384) | 120 s |
| 4 | large card: `cardWhen(… 'in review' …)` (408) | 120 s |
| 5 | large card: `bindReview` (413) | 60 s |
| 6 | large card: `waitFor('a merge approval on the desk')` (418) | 120 s |
| | **sum of its own waits** | **600 s** |

Every step depends on the mock agents. Each one needs a dispatched shift: the runner starts a worktree, a mock agent
process and a few `aom` CLI processes, then runs the post-shift checks, the push and, for Finalize, the merge into the
toy origin. On a quiet computer each card takes a few tens of seconds, so the test fits in 120 s. Under a load
average of 30 or more, each process start and git call is several times slower. Two full card lifecycles one after
the other then take more than 120 s. Playwright stops the test at whatever step is running at 120 s. It never fails
inside a `waitFor` with its own "timed out waiting for …; last: …" message, because the inner limits (120 s each) are
as long as the whole test.

What made it worse: `bindReview` was added on 2026-12-21 (`59b6393f8`, "Bind the hand-moved card's review to the
branch tip"). It adds a wait for the build shift's `ShiftEnded` event before each move to Finalize. That event comes
only after the runner's post-shift work, which is slow under load. The two calls added up to 120 s of possible wait
to a test that already had 480 s of waits in a 120 s budget.

This is the same pattern as GWP-668 (`phases.spec.ts` AC3). That card split the test and gave the long wait its own
limit (`fe7842c58`, `test.setTimeout(250_000)` for a 240 s wait).

### 2. No hang found by reading the code

- `waitFor` (`e2e/support/db.ts:28`) is a bounded polling loop: query, check, 200 ms sleep, deadline. A missing state
  throws with its own message. It cannot hang by itself.
- `cardWhen` and `bindReview` are thin wrappers around `waitFor`. `bindReview` runs `git rev-parse HEAD` in the build
  worktree once the shift has ended. That is a local git call with no network.
- The mock agent (`apps/runner/src/adapters/mock-agent.ts`) answers every stage at once with `aom handoff`,
  `aom review approve` or `aom finalize`, so a shift always ends.
- One race to watch for in the timed runs, without evidence that it happens: the spec hires a reviewer (Rae). If Rae
  claims the small card's review between step 1 and the move to Finalize, the move can be refused (a failed `expect`
  on `move.ok()`, not a hang). The timing query below shows any review shift on those cards.

The design stage cannot run the suite, because it needs the browser and the full stack. The timed runs before and
after the change are in the Test stage (see "Plan for the runs"). If those runs show a step that never finishes,
even with its full limit and inside a test budget that covers it, that is a hang. Then requirement 2 of the card
applies: a hang in product code gets its own bug card with the timing evidence, and this card is not given a longer
limit to hide it.

### 3. Project dependencies on `intake`

`e2e/playwright.config.ts` has seven projects that depend on `intake`: hr (124), workability (126), sandbox (129),
outbox (135), architect (143), org-designer (145) and phases (146). **devops does not depend on intake.** It depends on
`chat` (line 79), and `intake` comes after it (devops → sharing → research → intake). The card title's "devops specs
do not run" applies to the devops-family specs only if `devops` itself fails earlier in the chain, not because of
intake.

The git history shows how these dependencies got there. Each one was added when its spec was the newest one at the end
of the single ordered chain: sandbox in `972bdf308`, outbox in `d78d7153c`, org-designer in `a8282cd9c`, workability in
`5a229d2f8`, architect in `2a6597228` and phases in `f087de582`. None of the commits gives a data reason.

I read each spec for data it takes from intake (users, runner homes, projects, cards, files):

| Project | Its own data | Uses anything intake creates? |
|---|---|---|
| hr | user HR (+ guest HRGUEST), runner home `hr`, project HRB, agents Bea and others | no |
| workability | user WORKER, runner home `workability`, project WRK | no |
| sandbox | user SANDBOXER, runner home `sandbox` (no project, no cards) | no |
| outbox | user OUTBOXER, runner home `outbox`, project OUT, its own fake gh (`outbox-gh.sh`) and fake Jira | no (does not use intake's `fake-gh.sh`) |
| org-designer | user DESIGNER (+ DESIGNGUEST), runner home `org` | no |
| architect | user ARCHITECT, runner home `architect`, its own vaults | no |
| phases | user PHASER, runner home `phases`, project PHS, its own DevOps grant | no |

They all share only the global stack: ADMIN (seeded), the toy origin (`paths.origin`, each card writes its own
`.guildwise-mock/<REF>.txt`), `paths.repoRoot` and `paths.vaults`. All of these exist after global setup.

The only cost of moving a project earlier is order. Runners stay up until the global teardown (`killAllRunners`), and
some specs that run earlier check global state without an organization filter:

- `test-loop.spec.ts:356`: `SELECT ref FROM cards WHERE status IN ('blocked','waiting')` must be empty.
- `test-loop.spec.ts:643/672`: counts and reads cards with `origin='regression'`. phases creates regression cards.
- `devops.spec.ts:309/379/400`: exactly one `DevOpsApprovalNeeded` and one `AgentReset` event in the whole database.
  phases runs DevOps deploy follow-ups.
- `research.spec.ts:131`: `SELECT local_path FROM workstation_vaults` with no filter, which needs the first row to be
  its own. architect registers vaults.
- `chat.spec.ts:95/114`: the total count of `thread_messages` must not change during one test, which needs background
  runners to be idle.
- `desk.spec.ts:209`: every agent of any organization with a shift after its ledger entry must have the standing order
  in the default runner's CLAUDE.md, which also needs background runners to be idle.

A spec that moves earlier sees less global state than before: everything that runs before it now also ran before it
today. So its own unfiltered checks (`hr.spec.ts:334`, `:422`; `org-designer.spec.ts:219`) are safe. The risk is only
for the specs above, which would now run after it.

**Decision per project:**

| Project | Decision | Why |
|---|---|---|
| hr | **remove** → `['auth']` | Own data only. Its cards end in Test/queued (no tester hired): not blocked or waiting. No DevOps, vault or regression footprint. |
| workability | **remove** → `['auth']` | Own data only. Its card ends in Test (no tester hired) after the second reviewer approves it. |
| sandbox | **remove** → `['auth']` | Own user and runner only. No project, no cards. |
| outbox | **remove** → `['auth']` | Own data, own fake gh and Jira. Its cards are finalized to done. The drafts' `blocked`/`pending` states are on `outbound_drafts`, not on cards. Confirm in the run that no OUT card is left `blocked`/`waiting` (check below). |
| org-designer | **remove** → `['auth']` | Own data. Its cards run to `done`. Confirm in the run that no card is left `blocked`/`waiting`. |
| architect | **keep** `['intake']` | The data is its own, but it registers vaults, which `research.spec.ts:131` reads without a filter (first row). The whole file also skips inside an agent session (`test.skip(IN_AGENT_SESSION…)`), so a tester shift cannot show it passing on its own. When unsure, keep it. |
| phases | **keep** `['intake']` | It creates regression cards (`test-loop` counts them globally) and DevOps follow-ups (`devops.spec` counts approvals and resets globally). Its AC4/AC5 run only outside a shift. It is also the head of the chain reporter → hygiene → interests → … → tour (15 projects), which would all move with it. |

The order of the projects that stay is unchanged.

### 4. Other tests whose waits add up to more than their limit

A static scan of `e2e/tests/*.spec.ts` (run once on base `2bf3e0165`) added up, for each test, the largest explicit
limit of each wait-like statement and the default of a local wait helper called without a value. It compared the
total with the test's limit (`test.setTimeout` or 120 s). The sum is a worst case. It counts every `expect(…, {
timeout })` as if it ran to its end, and it misses helpers defined outside the test (`bindReview`, so intake's real sum
is 600 s, not the 480 s the scan shows). It is a list of candidates, not of failures.

Evidence of timeouts in earlier shifts (ledger, the vault's decisions, git history and the card threads I could reach):

- `intake.spec.ts` "AC finalize": this card (two testers). **Fixed here.**
- `phases.spec.ts` AC3: GWP-668, already fixed on base (`6f92cd160`, `fe7842c58`). Not in the list any more.
- Other e2e failures in the ledger are environment failures, not the test's own limit: devops AC5a in the sandbox, the
  storage vault clone, no browser, Postgres shared memory.

So nothing else is fixed proactively. The remaining 103 tests, for the card:

| Test (file:line) | Title (first 70 chars) | Sum of waits (s) | Limit (s) |
|---|---|---|---|
| `architect.spec.ts:347` | the runner refuses a report with a secret; the architect rewrites it a | 240 | 120 |
| `architect.spec.ts:360` | a report that also changes product code is refused by the post-shift g | 240 | 120 |
| `boardroom.spec.ts:54` | the owner starts a boardroom: the cast, the format and the models, and | 150 | 120 |
| `boardroom.spec.ts:103` | the Chair stops at a decision point; the owner @mentions a seat and de | 150 | 120 |
| `boardroom.spec.ts:122` | the next round is a dissent round led by the mentioned seat, and a dis | 240 | 120 |
| `boardroom.spec.ts:168` | ending the session writes the minutes; Pull into PRD opens a seeded Di | 300 | 120 |
| `bootstrap.spec.ts:201` | starting the computer again resumes the same job; it finishes with one | 185 | 120 |
| `bootstrap.spec.ts:279` | a tool that cannot be downloaded fails the tools step with the drawn f | 390 | 120 |
| `bring-in-existing-code.spec.ts:400` | an unreachable address shows the failed state; Try again reads again; | 210 | 120 |
| `bring-in-existing-code.spec.ts:463` | a refused plan open (a plan is already open) is shown once with Try ag | 125 | 120 |
| `ci-gate-two-repos.spec.ts:267` | setup: project CIG with hosting (pinning core) and core, approved CI c | 180 | 120 |
| `ci-gate-two-repos.spec.ts:491` | 4: a second failing core merge updates the same Desk item (new sha, jo | 150 | 120 |
| `ci-gate-two-repos.spec.ts:547` | 5: a fixing merge re-runs CI for the changed commits only, UAT deploys | 150 | 120 |
| `consultations.spec.ts:210` | Ada asks the architect without a card: a consult shift runs, the consu | 330 | 300 |
| `core-loop.spec.ts:195` | AC5: TOY-1 goes In progress -> Review -> Rework -> Review -> Test with | 180 | 120 |
| `core-loop.spec.ts:273` | AC6: two cards specified at once are claimed by two different builders | 135 | 120 |
| `dependency-kind.spec.ts:239` | while A is in test, needs-the-code and kind-less dependents are built | 300 | 120 |
| `dependency-kind.spec.ts:276` | once A has landed, the dependents are built, every build after the lan | 600 | 120 |
| `deploy-connect.spec.ts:97` | Connect a different server: the fingerprint is shown in plain words an | 210 | 120 |
| `deploy-connect.spec.ts:171` | the new server is looked at; "Set up this server" lists what it would | 450 | 120 |
| `deploy-connect.spec.ts:193` | the key stops working: the card says so, Reconnect with a pasted key b | 520 | 120 |
| `deploy-move.spec.ts:217` | Move to a new server: connect the new server with a password; Guildwis | 360 | 120 |
| `deploy-move.spec.ts:245` | the look and the copy run by themselves; the old site is untouched unt | 180 | 120 |
| `deploy-move.spec.ts:258` | a short downtime: the old app stops, the last backup is saved on the o | 240 | 120 |
| `deploy-setup-journey.spec.ts:358` | connect the server with an existing sign-in; it finds the running stac | 150 | 120 |
| `deploy-setup-journey.spec.ts:533` | a DevOps scan is merged into the draft: the environments it does not m | 180 | 120 |
| `deploy-setup.spec.ts:227` | approval waits for a dry run; the dry run changes nothing | 390 | 120 |
| `deploy-setup.spec.ts:270` | a real release rebuilds ONLY the app from the approved commit; the dat | 240 | 120 |
| `deploy-setup.spec.ts:314` | Scan with DevOps for deploys: the mock DevOps adopts the same stack; t | 150 | 120 |
| `desk.spec.ts:78` | AC1: a blocking question parks the card in Blocked, frees the builder, | 180 | 120 |
| `desk.spec.ts:253` | AC5: the desk is sorted pinned, blocking, affected-card count, then ag | 180 | 120 |
| `devops-cancel.spec.ts:538` | AC1/AC3/AC6/AC7: a request held on the workstation: a web Cancel withd | 255 | 120 |
| `devops-cancel.spec.ts:749` | a DevOps request grouped with an environment step of its card repo: Ca | 795 | 300 |
| `devops-codex-refused.spec.ts:189` | a DevOps engineer already on Codex: its request is refused by the runn | 135 | 120 |
| `devops-codex-refused.spec.ts:227` | back on the runtime it was hired on, the same workstation dispatches D | 180 | 120 |
| `devops.spec.ts:299` | AC5b: a request outside the granted access waits on an approval and re | 180 | 120 |
| `devops.spec.ts:425` | AC2: vault sync pushes local edits, pulls remote edits and pauses on a | 245 | 120 |
| `devops.spec.ts:519` | AC3: answering a question on the desk writes projects/<name>/decisions | 240 | 120 |
| `discovery.spec.ts:71` | the owner starts a discovery and the analyst asks the first question | 150 | 120 |
| `discovery.spec.ts:99` | answering walks through the phases, raises a proposal, and fills the p | 450 | 120 |
| `discovery.spec.ts:156` | Hand to BA opens an intake with the PRD, and the BA's card is linked t | 180 | 120 |
| `github-signin.spec.ts:417` | approve on GitHub: the screen turns connected without a reload; limit, | 150 | 120 |
| `github-signin.spec.ts:495` | create under an owner outside the limit is refused; create under the d | 150 | 120 |
| `guide-screenshots.spec.ts:58` | seed: ${name} (guide run only, not in `pnpm e2e`; its own 600 s project limit and per-seed limits) | n/a | n/a |
| `housekeeping.spec.ts:274` | AC1/AC4: a finalized card: the runner removes its worktree and writes | 270 | 120 |
| `housekeeping.spec.ts:323` | AC2/AC3: a cancelled card with uncommitted files: the worktree is kept | 210 | 120 |
| `housekeeping.spec.ts:370` | AC2/AC3: no DevOps engineer on the workstation: a commit that is not o | 210 | 120 |
| `housekeeping.spec.ts:422` | the live card is finished last: its clean worktree goes; the kept work | 240 | 120 |
| `intake.spec.ts:160` | AC intake: the manager pastes a Jira key, the BA reads it with the ski | 240 | 120 |
| `intake.spec.ts:225` | AC unmapped: a ticket that fits no project becomes a desk question; th | 240 | 120 |
| `intake.spec.ts:302` | AC escalation: a builder question is answered by a senior builder or t | 240 | 120 |
| `intake.spec.ts:344` | AC escalation: when nobody up the chain can answer, the question reach | 240 | 120 |
| `intake.spec.ts:461` | AC repository setup: the BA asks for a repository, the owner approves | 180 | 120 |
| `interests-migration.spec.ts:175` | the vault: the first interest folder moved with its history, the other | 210 | 120 |
| `interests.spec.ts:251` | run: the digest keeps the best N across kinds, oldest to newest; the r | 180 | 120 |
| `interests.spec.ts:356` | run again: the curator reads taste.md, duplicates are skipped, the old | 150 | 120 |
| `interests.spec.ts:379` | nothing qualified logs nothing and says so on the card; the scout cann | 240 | 120 |
| `interests.spec.ts:409` | research this: the dialog starts a research run; its note is published | 150 | 120 |
| `interests.spec.ts:439` | preferred agents: the assigned scout takes the run (a soft preference) | 135 | 120 |
| `interests.spec.ts:463` | run schedule: the test clock fires a due interest on time; pausing cle | 150 | 120 |
| `interests.spec.ts:503` | delivery schedule and quiet cap: items wait for the delivery time, the | 180 | 120 |
| `involvement-routing.spec.ts:318` | at Hands-off a card that hits its stop-loss cap is held for Ada (budge | 270 | 120 |
| `local-code.spec.ts:152` | a card runs to done on the local repository: the merge is on the local | 240 | 120 |
| `local-code.spec.ts:237` | a card still runs on the local repository after the failed move | 240 | 120 |
| `merge-check-queue.spec.ts:523` | the first card of a lane lands as today and arms the lane with a job o | 210 | 120 |
| `merge-check-queue.spec.ts:536` | a card of an armed lane waits in the queue (checking) and does not lan | 240 | 120 |
| `merge-check-queue.spec.ts:567` | "It is fixed: test again" on the Desk page resumes the lane: the waiti | 240 | 120 |
| `merge-check-queue.spec.ts:602` | a red card never reaches the working branch: it goes back to Build wit | 270 | 120 |
| `merge-check-queue.spec.ts:735` | a card whose branch carries a cancelled card commit is tested, then re | 240 | 120 |
| `org-designer.spec.ts:199` | designing with the BA: the BA asks a question, drafts the definitions, | 140 | 120 |
| `org-designer.spec.ts:444` | a custom workflow with custom roles runs a card end to end; a failure | 180 | 120 |
| `org-designer.spec.ts:470` | changing a workflow creates v2; a card in flight finishes on v1, new c | 510 | 120 |
| `outbox.spec.ts:185` | AC approve with an edit: the BA drafts the update, nothing is posted u | 360 | 120 |
| `outbox.spec.ts:239` | AC reject: a rejected draft is never posted | 240 | 120 |
| `outbox.spec.ts:300` | AC failures land on the desk and can be retried; the post goes out onc | 240 | 120 |
| `outbox.spec.ts:341` | AC Jira: an approved draft is posted by the owner workstation with the | 240 | 120 |
| `phases.spec.ts:261` | AC2: the BA proposes a phase with two cards in an intake; the manager | 225 | 120 |
| `phases.spec.ts:378` | AC4: the deploy goes to DevOps, the regression card is claimed on this | 360 | 120 |
| `phases.spec.ts:438` | AC5: a deploy that fails stops the rest: the regression is skipped and | 480 | 120 |
| `phases.spec.ts:478` | AC6: rejecting the follow-ups asks DevOps for nothing | 282 | 120 |
| `phases.spec.ts:510` | AC7: a merged card branch counts for its phase; the runner then delete | 480 | 120 |
| `project-plan.spec.ts:334` | runner offline gives the failed state; Try again works once the runner | 150 | 120 |
| `project-plan.spec.ts:626` | the plan screen warns when the open crew is larger than the seats the | 210 | 120 |
| `release-docs-prep.spec.ts:627` | AC7: Skip prep for this release is recorded with who and when and lets | 270 | 240 |
| `requirement-gap.spec.ts:313` | finalize again on the held card: refused while it waits, and after a m | 240 | 120 |
| `requirement-gap.spec.ts:399` | "Finish anyway" on the Desk: agreement recorded, one linked follow-up | 240 | 120 |
| `requirement-gap.spec.ts:488` | a required item deferred without the owner agreement is refused; defer | 600 | 120 |
| `requirement-gap.spec.ts:552` | an item the CEO annotated stays in Waiting on you (computer and phone) | 240 | 120 |
| `research.spec.ts:261` | AC4: open questions go to the desk like on any card and the research c | 150 | 120 |
| `run-steps.spec.ts:149` | Scan with DevOps: the mock engineer reads the project and proposes ste | 135 | 120 |
| `setup-hub.spec.ts:76` | finishing steps updates the hub without a reload; a reload resumes at | 165 | 120 |
| `storage-direct.spec.ts:488` | setup: a runner with an https S3-compatible bucket (direct uploads rea | 140 | 120 |
| `storage-direct.spec.ts:823` | with the runner offline the page asks only for an email; the secure li | 330 | 240 |
| `storage.spec.ts:160` | remove deletes the connection and its sealed entry on the workstation | 140 | 120 |
| `test-loop.spec.ts:193` | AC bottleneck: E2E work waits 5 min while every tester is busy -> one | 312 | 120 |
| `test-loop.spec.ts:250` | AC rework loop: tester fail -> the same card goes back to Build as rew | 150 | 120 |
| `test-loop.spec.ts:308` | AC finalize merge (small): the runner merges to the working branch wit | 240 | 120 |
| `test-loop.spec.ts:379` | AC finalize merge (large): waits for the manager on the desk; approvin | 270 | 120 |
| `test-loop.spec.ts:450` | AC tester guard: a tester that edits a file outside the E2E globs gets | 180 | 120 |
| `test-loop.spec.ts:473` | AC rebase conflict: changing the working branch so the card conflicts | 300 | 120 |
| `workability.spec.ts:84` | a large card with one senior reviewer: warning on the tile and the car | 240 | 120 |
| `workstation-disk-guard.spec.ts:78` | limits above the free space: one Desk item, and the card says shifts a | 185 | 120 |
| `workstation-disk-guard.spec.ts:96` | defaults restore: the pause line goes and the Desk item closes | 180 | 120 |

The ones closest to this card's failure are the tests that wait for two or more full card lifecycles one after the
other: `dependency-kind.spec.ts:276`, `requirement-gap.spec.ts:488`, `org-designer.spec.ts:470`, `phases.spec.ts:438/510`,
`outbox.spec.ts:185`, and intake's two escalation tests (`:302`, `:344`, each a desk/answer wait of 120 s plus a card
wait of 120 s). They are the first to look at if they time out later. They are a good backlog follow-up: "give every
e2e test whose waits add up to more than its limit a limit of its own, in the GWP-668/GWP-691 pattern".

## Options for "AC finalize"

| | What | Keeps every check | No retries | Fits the card |
|---|---|---|---|---|
| A | One `test.setTimeout(630_000)` on the whole test | yes | yes | allowed, but one 10-minute test still runs both cards in one budget, and a slow small card leaves the large card less time. |
| **B** | **Split into two serial tests, small card and large card. Each gets `test.setTimeout(330_000)` = its own three waits (120 + 60 + 120 = 300 s) + 30 s for its API calls, queries and git read. Each wait is wrapped in `test.step` so the run records how long each step took.** | yes | yes | **yes: the GWP-668 pattern (split, plus a limit of its own that covers its own waits).** |
| C | Split and shorten the inner waits to fit 120 s | yes | yes | no: under load the inner waits then fail, so it does not fix the busy-computer case. |
| D | Build both cards at the same time (two builders are hired) so the waits overlap | yes | yes | changes what the test does, and makes the shifts compete on a loaded computer. Not needed. |

## Recommendation and design

Option B for the test, the dependency changes from finding 3, and a unit assertion that pins the new dependencies.
Everything is in `e2e/` (E2E paths `e2e/**`), so this is a tests-only change for the tester.

### A. `e2e/tests/intake.spec.ts` (an existing spec)

Replace the single test at line 375 with two tests, in the same place and order. The file is `mode: 'serial'`, so the
large-card test runs only after the small-card test, as today. Every statement and every `expect` stays as it is, in
the same order. The only changes are the split, the two `test.setTimeout` calls, the `test.step` wrappers and a short
comment. `test.step` returns its callback's value, so `approval` is still assigned.

```ts
// Each finalize test takes one card through build, review binding and Finalize with the mock agents. On a loaded
// computer that takes minutes, so each test has its own limit: its three waits (in review 120 s + build shift ended
// 60 s + finalized / approval 120 s = 300 s) plus 30 s for its API calls, queries and git read. A slow step then fails
// inside its own wait, with its own message, instead of at the 120 s test limit in whatever step was running.
const FINALIZE_TEST_MS = 330_000;

test('AC finalize: the BA claims Finalize and finalizes a small card without the manager', async () => {
  test.setTimeout(FINALIZE_TEST_MS);
  // A small card, built, then moved to Finalize (the reviewer/tester pools are not part of this spec).
  const small = await makeCard('INT', 'Small and ready', { build: ['ok'] });
  await test.step('small card: in review', () =>
    cardWhen(small.ref, 'in review', (x) => x.stage === 'review', 120_000),
  );
  await test.step('small card: build shift ended, review bound to the branch tip', () => bindReview(small.id));
  const move = await api.post(`/api/cards/${small.id}/move`, {
    data: { toStage: 'finalize', reason: 'review and test done elsewhere' },
  });
  expect(move.ok(), await move.text()).toBeTruthy();
  await test.step('small card: finalized by the BA', () =>
    cardWhen(small.ref, 'finalized by the BA', (x) => x.status === 'done', 120_000),
  );
  // … lines 385-404 unchanged (ba, handoff, FinalizeRequested, git show on main, no desk approval) …
});

test('AC finalize: a large card merging into main still waits for the manager on the desk', async () => {
  test.setTimeout(FINALIZE_TEST_MS);
  // A large card merging into main waits for the manager even though the BA finalizes it.
  const large = await makeCard('INT', 'Large merge', { build: ['ok'] }, { completionAction: 'merge' });
  await test.step('large card: in review', () =>
    cardWhen(large.ref, 'in review', (x) => x.stage === 'review', 120_000),
  );
  // … patch riskTier unchanged …
  await test.step('large card: build shift ended, review bound to the branch tip', () => bindReview(large.id));
  // … move2 unchanged …
  const approval = await test.step('large card: merge approval on the desk', () =>
    waitFor(
      'a merge approval on the desk',
      () => q<any>(`SELECT id, status, subkind FROM desk_items WHERE card_id=$1 AND kind='approval'`, [large.id]),
      (r) => r.length > 0,
      120_000,
    ),
  );
  expect(approval[0]).toMatchObject({ status: 'open', subkind: 'large_merge' });
  expect((await card(large.ref)).status).toBe('waiting');
  expect(existsSync(GH_LOG)).toBe(true);
});
```

Notes:
- Both titles start with "AC finalize", so `-g "AC finalize"` selects both.
- Do not change `bindReview`, `cardWhen`, `waitFor` or any inner limit. Nothing gets a shorter or a longer inner wait.
- Keep the file's formatting (Biome; `pnpm biome format` / the repository's lint) and the existing comment style.
- No `test.slow()`, no `retries`, no `toPass`, no loops.
- The step durations end up in `results.json` (`suites[].specs[].tests[].results[].steps[].duration`) and in the HTML
  report. That is the "how long each step takes" record for this and every later run.

Contingency for the five-run AC only: if one of intake's two escalation tests (`:302`, `:344`) times out at the
120 s test limit during this card's own runs (not inside one of its own waits), that is a timeout seen in a shift.
Give it the same treatment: `test.step` around each wait and `test.setTimeout(270_000)` (120 + 120 + 30). Record it on
the card. Do not touch it otherwise.

### B. `e2e/playwright.config.ts`

Change only the `dependencies` of five projects. Add a short comment in the existing style, the way the other
own-user projects say "needs only the shared stack":

```ts
{ name: 'hr', testMatch: 'hr.spec.ts', dependencies: ['auth'] },
{ name: 'workability', testMatch: 'workability.spec.ts', dependencies: ['auth'] },
{ name: 'sandbox', testMatch: 'sandbox.spec.ts', dependencies: ['auth'] },
{ name: 'outbox', testMatch: 'outbox.spec.ts', dependencies: ['auth'] },
{ name: 'org-designer', testMatch: 'org-designer.spec.ts', dependencies: ['auth'] },
```

Leave `architect` and `phases` on `['intake']`, each with a one-line comment that says why (finding 3). Do not change
`timeout`, `retries`, `expect`, `workers` or any other project.

### C. `e2e/support/playwright-config.test.ts` (unit test, `pnpm -C e2e test:unit`)

Add one `node:test` case that pins the decision so a later edit cannot quietly chain them back:

```ts
test('own-data projects do not wait for intake; architect and phases still do', async () => {
  const { default: cfg } = await load(false);
  const deps = (n: string) =>
    (cfg.projects as { name: string; dependencies?: string[] }[]).find((p) => p.name === n)?.dependencies;
  for (const n of ['hr', 'workability', 'sandbox', 'outbox', 'org-designer']) assert.deepEqual(deps(n), ['auth'], n);
  for (const n of ['architect', 'phases']) assert.deepEqual(deps(n), ['intake'], n);
});
```

(The `load` helper's type may need `dependencies?: string[]` on the project entries.) Also assert the global limits
did not move: `timeout === 120_000` and `retries === 0` on `cfg`.

## Plan for the runs (Test stage)

Run on devbox. Inside a tester shift, devops.spec AC5a fails for sandbox reasons (ledger 771d9d2c, 37fcff0b), so run
intake on its own: `pnpm -C e2e exec playwright test --project=intake --no-deps`. Intake needs only global setup
(ADMIN, the toy origin); GWP-668 used the same form. Pin the database so the timing query works after the run:
`AOM_E2E_DB=aom_e2e_gwp691`.

**Load.** Raise the load average above 30 before each run and keep it there. For example, start 40 CPU burners
(`stress-ng --cpu 40` if installed, otherwise 40 × `sh -c 'while :; do :; done' &`, or a parallel build). Record
`cat /proc/loadavg` at the start and the end of each run, and stop the burners afterwards. If no load tool can run in
the shift, ask DevOps (`aom devops`).

**Step timings on base (before the change).** The base has no `test.step`, so take the timings from the database after
the run:

```sql
SELECT c.title, t.from_stage, t.to_stage, t.to_status, t.at
  FROM card_transitions t JOIN cards c ON c.id = t.card_id
 WHERE c.title IN ('Small and ready', 'Large merge') ORDER BY t.id;
SELECT e.type, c.title, e.created_at
  FROM events e JOIN cards c ON c.id::text = e.payload->>'cardId'
 WHERE c.title IN ('Small and ready', 'Large merge')
   AND e.type IN ('CardCreated','ShiftStarted','ShiftEnded','FinalizeRequested','CardFinalized')
 ORDER BY e.seq;
```

Step 1 is created → review, step 2 is review → the build `ShiftEnded`, step 3 is the move to finalize → done (the
large card: → the approval). Also look for a review `ShiftStarted` by Rae on these cards (the race in finding 2).

1. **Base, quiet and loaded:** one run each. Record the per-step times, pass/fail, and for a failure the step that was
   running at 120 s and the error text.
2. **Branch, loaded, five in a row:** five fresh runs of `--project=intake --no-deps` with load above 30. All must
   pass. For each run record the load average and the step durations from `results.json`.
3. **Projects without intake:** `pnpm -C e2e exec playwright test --project=<name>` for hr, workability, sandbox, outbox
   and org-designer (each pulls in only `auth`). All must pass. After each run, check with the pinned database that the
   spec left no card blocked or waiting:
   `SELECT ref, status FROM cards WHERE status IN ('blocked','waiting');`
   (outbox: no `OUT-*` rows; org-designer: none of its cards). If one is left, put that project back on `['intake']`
   and record why.
4. **Full suite once on a quiet machine** (`pnpm -C e2e full:shift`). Look in particular at the specs that now run
   after the moved ones and check global state: test-loop (`:356`), chat (`:95-114`), desk AC3 (`:192`), devops
   AC5b/AC4b (`:299`, `:369`, `:400`) and research (`:131`). If one of them fails because of a moved spec's rows or
   its background runner, put that spec back on `['intake']` and record it. That is the "when unsure, keep it" rule.
   Name the projects left for DevOps (`outside-shift`: architect, phases AC4/AC5, the Docker projects).
5. `pnpm -C e2e test:unit` for the new config assertion.
6. Diff check: no `expect` removed or changed (`git diff` shows the old assertions as moved lines only), no `retries`,
   no `test.slow`, `timeout: 120_000` and `retries: 0` unchanged in the config.

## Acceptance criteria mapping

| AC | How it is met |
|---|---|
| Card records the step times (quiet and busy) and names the cause | Finding 1 names the cause (time limit). Run steps 1-2 give the times (SQL on base, `test.step` durations on the branch). |
| If a step hung, its cause is fixed or a bug card is linked | Finding 2: no hang in the test code. If the runs show one, a bug card with the timing evidence (no longer limit). |
| "AC finalize" has a limit that covers its waits, or is split; no expect removed; no retries | Design A: split into two tests, each `330_000` = 300 s of its own waits + 30 s. Every expect is kept. No retries or repeats. |
| intake passes 5× in a row with load > 30; results and load on the card | Run step 2. |
| Other specs with summed waits over the limit are listed; earlier timeouts fixed | Finding 4: 103 tests listed. Only intake "AC finalize" (this card) and phases AC3 (fixed by GWP-668) timed out before. Contingency for the escalation tests. |
| For each project that depended on intake: removed or kept, and why; the removed ones pass alone | Finding 3 table: hr, workability, sandbox, outbox, org-designer removed; architect and phases kept, with reasons; devops never depended on intake. Run step 3. |
| Global timeout and retries unchanged | Design B, unit assertion C, run step 6. |

## Risks

- **Order side effects:** the five moved projects now run before core-loop, desk, chat, devops, research and
  test-loop, and their runners stay up in the background. If a later spec's unfiltered global check fails because of
  them, the fallback is to put that one project back on `['intake']` (run step 4). It is not to weaken the other spec.
- **A real slow step** now fails inside its own wait with "timed out waiting for …; last: …" instead of at 120 s. That
  is the intended, clearer signal.
- **Report titles:** the single "AC finalize" result becomes two. Both titles keep the "AC finalize" prefix.
- **intake still blocks architect, phases and the chain after phases** (reporter → … → tour) when it
  fails (15 projects after phases). Removing those is a larger change with its own risks. Suggested as a backlog follow-up, together with adding
  organization filters to the unfiltered global checks listed in finding 3.
- Backlog item fe05ebbf (the GWP-658 follow-up) is covered by this card and can be dropped at Finalize.
