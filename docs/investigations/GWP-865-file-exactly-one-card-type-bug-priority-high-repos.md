# GWP-865: seven end-to-end tests that no longer match the product

Test-only change. No product code (apps/server, apps/runner/src, apps/web, packages) changes. Files that change:
`e2e/tests/*.spec.ts` listed below, one new e2e support helper, `apps/runner/test/fixtures/fake-flow-docker.sh` and
one new runner unit test for that fixture.

## Who does what

Builders may not edit anything under `e2e/**` (the post-shift guard refuses `builder_edited_e2e`; ledger decision on
GWP-190: the tester makes those edits in the Test stage). So the work is split:

- **Builder (Build stage):** `apps/runner/test/fixtures/fake-flow-docker.sh` (item 3d) and the new runner unit test
  `apps/runner/test/fake-flow-docker.test.ts` (item 3e). Run the runner tests that use the fixture, lint, typecheck.
- **Tester (Test stage), recorded with `aom e2e-change`:** every `e2e/**` change of items 1-7 (operator-loop,
  public-api-journey, deploy-setup, deploy-setup-journey, runner-command, journeys, desk, shift-start-model specs, and
  the new `e2e/support/server-events.ts` helper of item 1, or the same wrapper inline as desk-chat.spec.ts has it).

## The question

Seven Playwright tests fail in the full browser suite (development 986c97e56 + GWP-858 + GWP-862) because the tests
no longer match the product. For each one: what is the real cause, what is the smallest change that keeps the test
testing what it was written for, and where exactly does it go.

## Findings and design, item by item

### 1. bring-in-existing-code.spec.ts:361: `projections:rebuild` fails on `ledger_entries_source_desk_item_id_fkey`

**Cause, confirmed in the code.** A ledger entry with `source_desk_item_id` is written only when a Desk item is
*answered* (question or escalation) or an HR standing-order *approval* is approved:

- `apps/server/src/commands/desk.ts:255` (owner/API answer, also the public API `POST /api/v1/desk/:id/answer`)
- `apps/server/src/ceo/actions.ts:292` (Ada's `answer` action, which the operator pass uses for environment problems)
- `apps/server/src/commands/escalation.ts:629` (an agent's answer), `commands/desk.ts:793` and `hr/hr.ts:529`
  (standing-order approval)

Dismiss, resolve, mark-read, restore, "Not now" and pin-bump write no ledger entry. The rebuild truncates
`desk_items` and replays events: an item that was only `INSERT`ed by SQL is gone after the replay, while the replayed
`LedgerEntryAdded` still points at it, so the foreign key fails (only three FKs reference `desk_items`: ledger,
`card_blockers` and `consultations`; `card_blockers` is itself a projection, so a SQL row there is simply dropped).

**Which specs insert by SQL and then answer.** All `INSERT INTO desk_items` in `e2e/tests` were checked:

| Spec | SQL-inserted items | Answered? | Change |
|---|---|---|---|
| operator-loop.spec.ts:221 `The OPL test database cannot start` | question / environment_problem | **Yes**: the operator pass answers it with `env-devops` (actions.ts answer, writes `LedgerEntryAdded`) | **Make it with `QuestionRaised`** |
| operator-loop.spec.ts:521 `The OPL cache volume is full` | question / environment_problem | No (left for the owner, asserted `open`) | Make it with `QuestionRaised` too (same shape as :221, one helper; recommended, not required by the FK) |
| operator-loop.spec.ts:446 submodule_pin notice | alert | No: closed by the pin request, no ledger entry | none |
| public-api-journey.spec.ts:140 `The test database is not reachable` | question / environment_problem on the key's card | **Yes**: `POST /api/v1/desk/:id/answer` | **Make it with `QuestionRaised`** |
| desk-level.spec.ts:21 | question + large_merge approval | No (only `/dismiss` of the approval) | none |
| desk-mark-read.spec.ts:27 | questions + alerts | No (mark-read, restore) | none |
| desk-notification-answers.spec.ts:20 | question + approval | No ("Not now", refused direct answers) | none |
| desk-video-manual-post.spec.ts:25 | alert | No | none |
| operator-floor.spec.ts:197/263/358/397 | questions, approval | No: passed on / left for the owner; the spec asserts they stay `open` and that no `ceo_actions` exist | none |
| plain-words-ceo-name.spec.ts:120/125 | ceo_recommendation approvals | No (dismissed by SQL) | none |

`e2e/video/overview.spec.ts` also inserts Desk items but belongs to the video config, not the full suite: out of scope.

**Important trap: it is `QuestionRaised`, not `DeskItemCreated`.** `DeskItemCreated.kind` is
`approval | escalation | alert | rating | tool` (`packages/shared/src/events/desk.ts:164`); a `question` row is
projected only from `QuestionRaised` (`apps/server/src/projections/desk.ts:173`). desk-chat.spec.ts does the same in
its `question()` helper. So "the item's DeskItemCreated event" in the card means "the event that creates the item",
which for a question is `QuestionRaised`.

**What happens on append (checked so the tests keep their meaning).** `e2e/support/append-events.ts` runs the real
app's event store, so its interceptors run:

- Routing interceptor (`apps/server/src/ceo/routing.ts`): holds an item for Ada only when the CEO is active **and
  reachable** (`ceoReachable`: its workstation connected and recently seen). In operator-loop the workstation is paired
  and never started, so it is not reachable and the event passes unchanged. In public-api-journey the admin
  organization has no connected CEO workstation either. If it ever were held, the operator still reads every
  `status='open'` environment problem (operator.ts:470), so the test meaning would not change.
- Choices guard (`apps/server/src/desk/choices-guard.ts`): an `environment_problem` question needs at least 2 choices;
  the stored options plus the automatic "dismiss" give 3 (operator-loop) and 2 (public-api-journey), and the
  recommendation falls back to the first option. Use `askedBy: { kind: 'system' }` (the SQL rows had the column default
  `system`); an agent-asked question without a subkind would need `--recommend`, which does not apply here.

**Design.**

1. New support module `e2e/support/server-events.ts` (the script `append-events.ts` cannot be imported: it reads
   `argv` and runs at load). It exports the wrapper that desk-chat.spec.ts:145 and owner-word.spec.ts:147 already
   copy inline:

   ```ts
   import { execFileSync } from 'node:child_process';
   import { randomUUID } from 'node:crypto';
   import { writeFileSync } from 'node:fs';
   import { join } from 'node:path';
   import { DATABASE_URL, E2E_DIR, ROOT } from './env.ts';

   /** Appends events through the server's own event store (support/append-events.ts), the way the server raises them. */
   export function appendEvents(inputs: unknown[], label = 'events'): void {
     const file = join(E2E_DIR, `${label}-${randomUUID()}.json`);
     writeFileSync(file, JSON.stringify(inputs));
     execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/append-events.ts`, file], {
       cwd: ROOT,
       env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
       stdio: 'pipe',
     });
   }
   ```

   Leave desk-chat.spec.ts and owner-word.spec.ts as they are (they work; moving them widens the diff and overlaps
   other cards).

2. operator-loop.spec.ts: a local helper that raises an environment problem and returns its id, used at :219 and :519:

   ```ts
   const environmentProblem = async (title: string, key: string): Promise<string> => {
     const id = randomUUID();
     appendEvents([{
       streamId: `desk-${id}`,
       event: { type: 'QuestionRaised', payload: {
         deskItemId: id, projectId, askedBy: { kind: 'system' }, question: title, subkind: 'environment_problem',
         blocking: true, options: [{ id: 'env-fixed', label: 'It is fixed' }, { id: 'env-devops', label: 'Let DevOps fix it' }],
         subjectKey: `environment_problem:${key}`, data: { workstationId } } },
       actor: { kind: 'system', id: null },
       scope: { orgId, projectId, audience: 'project' },
     }], 'operator-events');
     await waitFor('the environment problem is on the Desk',
       () => q<{ status: string }>('SELECT status FROM desk_items WHERE id=$1', [id]), (r) => r[0]?.status === 'open', 20_000);
     return id;
   };
   ```

   The SQL rows used `created_at = now` from `advance(0)`; the script runs on the server's test clock
   (`serverClock()`), so the item gets the same time. Keep `const now = await advance(0)` where later code uses it.
   Every assertion after it stays as it is.

3. public-api-journey.spec.ts:139: the same event with `cardId`, `projectId`, `blocking: false`,
   `options: [{ id: 'fixed', label: 'It is fixed: re-run' }]`, `subkind: 'environment_problem'`, `deskItemId: deskId`,
   title as before, project scope (`{ orgId, projectId, audience: 'project' }`; the stream test checks
   `data.projectId`). Then wait until the row is `open`. The later stream test still passes (it looks for any `desk.*`
   frame naming `deskId`; one more frame does not change that).

Diagnostic query for the tester, before the rebuild (each row is a ledger entry whose item no event creates):

```sql
SELECT l.id, l.title FROM ledger_entries l
 WHERE l.source_desk_item_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM events e WHERE e.stream_id = 'desk-' || l.source_desk_item_id
                     AND e.type IN ('QuestionRaised','DeskItemCreated'));
```

### 2. deploy-setup.spec.ts:179 "its DevOps engineer"

**Cause.** `w.name='Office PC'` across all organizations; ten other specs name a computer "Office PC". Also
`w[0]` at :194 and :206 and the global `workstation_capabilities` / `workstation_holds` reads assume DEPLOYER has one
computer, but deploy-connect ("Connect PC") and deploy-move ("Move PC") pair computers as DEPLOYER too.

**Design.** Right after `pairRunner(...)`, read this test's own computer from `GET /api/workstations` (DEPLOYER's own
active computers) and keep its id:

```ts
const own = await waitFor('this computer is paired',
  async () => ((await (await api.get('/api/workstations')).json()).workstations as Array<{ id: string; name: string }>)
    .filter((w) => w.name === 'Office PC'),
  (w) => w.length === 1, 30_000);
workstationId = own[0]!.id;
```

Then: the DevOps query `WHERE a.is_devops AND a.status='active' AND a.workstation_id=$1` with `[workstationId]`
(still expects exactly one row); "runner connected" and "the workstation holds the repo" find the workstation by that
id instead of `[0]`; `workstation_capabilities` read `WHERE workstation_id=$1`; and `approveHoldsWhile` (:308) reads
`WHERE closed_at IS NULL AND workstation_id=$1` (a hold of another computer cannot be approved on this runner, and
`approveHeld` would throw). None of this weakens a check: each now looks at the right computer.

### 3. deploy-setup-journey.spec.ts:427 and the tests after it

**Cause.** The runner now holds every recipe write, dry run and release until the owner approves on the computer,
and the first-time questions are open on a fresh runner. The journey never approves, so `saveSetup` waits for
`written` forever.

**Design** (mirrors deploy-setup.spec.ts, which already passes):

a. Imports: `approveHeld, grantDevops, ownerSetupBeforeStart` from `../support/runner.ts`; `IN_AGENT_SESSION,
   LOCAL_APPROVAL_REASON` from `../support/env.ts`. Add the same guard deploy-setup.spec.ts:34 has:
   `test.beforeEach(() => { test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON); });` (outside an agent session
   nothing is skipped; inside one the helpers throw anyway, and the project is already in `DOCKER_PROJECTS`, which a
   tester shift leaves out).

b. In the setup test, after `pairRunner(BASE_URL, code, 'Journey PC', HOME)` and `addRepoRoot`, before
   `startRunner`: find this computer's id from `GET /api/workstations` by name 'Journey PC' (JOURNEYER's own list, as
   in item 2) and assign `workstationId` there; `ownerSetupBeforeStart(HOME, { setupDone: true })`; wait for the
   DevOps engineer of this computer (`a.is_devops AND a.status='active' AND a.workstation_id=$1`, exactly one) and
   `grantDevops(HOME, { orgId, agentId })`.

c. After "runner connected" (look the workstation up by `workstationId`, not `[0]`; same for "the computer holds the
   repo" at :345), start the approval loop. Module-level state, stopped and awaited in `afterAll`:

   ```ts
   let approving = false;
   let approvals: Promise<void> | null = null;
   const approved = new Set<string>();
   /** The owner's yes on this computer for every hold it raises, each once, until afterAll stops it. */
   function approveHoldsOfThisComputer(): void {
     approving = true;
     approvals = (async () => {
       while (approving) {
         const rows = await q<{ hold_id: string }>(
           'SELECT hold_id FROM workstation_holds WHERE workstation_id=$1 AND closed_at IS NULL', [workstationId]);
         for (const r of rows) {
           if (!approving || approved.has(r.hold_id)) continue;
           approved.add(r.hold_id);
           try { approveHeld(HOME, r.hold_id); }
           catch (e) { console.error(`approve ${r.hold_id}: ${(e as Error).message}`); } // the waiting test fails with its own message
         }
         await new Promise((res) => setTimeout(res, 500));
       }
     })();
   }
   ```

   `afterAll` becomes `async`: first `approving = false; await approvals;` then everything it does today (the
   `AOM_JOURNEY_KEEP` early return stays after the loop is stopped, so the loop never outlives the spec).
   `approveHeld` is synchronous (it types `yes` through `script`); that blocks the event loop for one CLI call, which
   deploy-setup.spec.ts already accepts.

d. `apps/runner/test/fixtures/fake-flow-docker.sh`, `inspect)` branch: the generated release script checks
   companions with `docker inspect --format '{{.State.Running}}' <id>` (`packages/shared/src/delivery/setup-compile.ts:968`,
   used by `find_missing_companions` and after `dc up`). The fake falls to the default branch and prints the image, so
   every companion looks stopped and the release dies with "the companion cache is not running after it was started".
   Add, next to `*State.Status*`:

   ```sh
          # true while the container runs; false when exited-<service> names (part of) its image
          *State.Running*)
            svc=$(basename "$f"); img=$(sed -n 2p "$f"); run=true
            [ -f "$S/exited-$svc" ] && case "$img" in *"$(cat "$S/exited-$svc")"*) run=false ;; esac
            echo "$run" ;;
   ```

   and mention `State.Running` in the header comment (lines 12-16). `apps/runner/test/fixtures/fake-docker.sh` is a
   different fake and does not change.

e. New runner unit test `apps/runner/test/fake-flow-docker.test.ts` (vitest, like generated-methods.test.ts): with a
   temporary `FAKE_STATE` holding `c/cache` (`cid-1`, `redis:7`, ...), run
   `bash <fixture> inspect --format '{{.State.Running}}' cid-1` and expect `true`; write `exited-cache` containing
   `redis` and expect `false`; an unknown id exits 1; `--format '{{.State.Status}}...'` still prints
   `redis:7|exited|1|`. Then run `generated-methods.test.ts` and `generated-methods-many.test.ts` (the existing users
   of the fixture) unchanged.

### 4. runner-command.spec.ts:314 "Settings > Computers, Git connections"

**Cause.** GWP-813 moved code hosting to Settings > Code hosting (`/settings/code`). The Computers card now shows only
a "set up in Code hosting" block (`setup-lives-in-code`, link `/settings/code?computer=<id>`) and no git-connect
command (apps/web forge-hosts.test.tsx asserts `git-connections`, `git-github`, `github-connect` are gone).

**Where the product shows the computer's own git-connect command now.** On `/settings/code`, each own computer is a
section `code-computer-<workstationId>`; its SSH row (`code-<workstationId>-ssh`, button
`code-<workstationId>-ssh-toggle`) opens `SshPanel` (`apps/web/src/components/GitConnections.tsx:227`), which shows
"Prefer the terminal? Run `<runnerCommandString(w, 'git-connect github --ssh')>` on the workstation" followed by
`runnerCommandHelp(w)` (the help sentence only when the command is not known). The default provider is GitHub.
(The `ConnectHelper` "From a terminal" also shows `git-connect github`, but only on a project's repository forms,
which need a project and a repository: not the place this test is about.)

**Design.** Keep the loop over `ALL`; rename to
`AC1/AC2/AC3: Settings > Code hosting, the SSH git-connect of "${c.name}" shows its own command; Settings > Computers shows none`:

1. `openCard(c)` on Settings > Computers; assert `card.getByTestId('git-connections')` has count 0 and the card text
   does not contain `git-connect` (the new negative assertion).
2. `page.goto('/settings/code?computer=' + pcOf(c).workstationId)`; `section = page.getByTestId('code-computer-' + id)`;
   click `code-<id>-ssh-toggle`; `panel = section.getByTestId('ssh-github')`.
3. `cmd = panel.locator('code', { hasText: 'git-connect github --ssh' })`; `toHaveText(expected(c, 'git-connect github --ssh'))`;
   not the broken `sudo ... guildwise-runner` form (same regex as `expectCommand`).
4. Known vs placeholder (what `data-known` asserted before): for `c.prefix` null, `panel` contains the `HELP` text;
   otherwise it does not.
5. The section's text never shows another computer's command (`othersOf(c)` with `showsCommand`, as now).

Split `expectCommand` so steps 3 and 4 reuse its text and sudo checks without the `data-known` attribute (the plain
`<code>` has none), or add a sibling `expectPlainCommand`. All five computers keep their own case.

### 5. journeys.spec.ts:382 (on a phone): `order()` read right after `goto`

**Design.** Replace the three `expect(await order()).toEqual([...])` with `await expect.poll(order).toEqual([...])`
(after `goto` and after each `tap`; the reorder re-renders asynchronously too). Same expected arrays.

### 6. desk.spec.ts:253 (AC5): urgent notice after a blocking item

**Cause.** The list renders "Waiting on you" (`desk-waiting`) then "For your information" (`desk-fyi`)
(`apps/web/src/pages/Desk.tsx:466/493`, `splitByAttention` on `item.attention === 'fyi'`). An urgent notice such as
"Ada is offline" is FYI, so it correctly comes after non-urgent waiting items, and "every urgent row is ahead of any
row that is not" fails across the two groups.

**Design.** Scope every order check to the waiting group, keep each check:

- `const waiting = page.getByTestId('desk-waiting'); const rows = waiting.locator('[data-testid^="desk-card-"]');`
  (scoping also keeps `desk-card-filter` out of the match);
- `urgent`, `titles`, `idx(x) < idx(p)`, the affected-count and badge checks as now;
- "every urgent row is ahead of any row that is not" loops over `rows` of the waiting group only;
- API: type the items with `attention: string`, `const apiWaiting = apiItems.filter((i) => i.attention !== 'fyi')`,
  `apiUrgent = apiWaiting.filter((i) => i.urgent)`, `expect(apiUrgent.map((i) => i.title)).toEqual(titles)`,
  `expect(apiWaiting.slice(0, apiUrgent.length)).toEqual(apiUrgent)`.

Update the test title only if it reads wrong (for example "... inside Waiting on you"). GWP-861 (same group, built
first) also edits desk.spec.ts: take its version from the merged branch before editing.

### 7. shift-start-model.spec.ts:43: 404 for another organization's shift

**Cause.** `SELECT ... FROM shifts WHERE start_model IS NULL AND model IS NOT NULL LIMIT 1` is global; `GET
/api/shifts/:id` only returns shifts the user can see (`apps/server/src/routes/shifts.ts:22`: a project member for a
card shift; for a shift without a card an org owner/admin or the workstation's owner).

**Design.** Pick a shift the admin can see in the admin's own organization (mirrors the route's visibility):

```sql
SELECT s.id, s.model FROM shifts s
  JOIN org_members om ON om.org_id = s.org_id AND om.status = 'active'
  JOIN users u ON u.id = om.user_id AND u.email = $1
  LEFT JOIN cards c ON c.id = s.card_id
 WHERE s.start_model IS NULL AND s.model IS NOT NULL
   AND (EXISTS (SELECT 1 FROM project_members pm WHERE pm.user_id = u.id AND pm.status = 'active' AND pm.project_id = c.project_id)
        OR (s.card_id IS NULL AND om.role IN ('owner','admin')))
 ORDER BY s.started_at DESC LIMIT 1
```

with `[ADMIN.email]`. The rest of the test is unchanged (including its existing `if (legacy[0])`).

## Options considered

- Item 1, keep SQL and also `INSERT INTO events` by hand: rejected; it bypasses the schema parse and the projector
  that the replay uses, and the card asks for append-events.ts.
- Item 1, delete the SQL rows' ledger entries in afterAll: rejected; hides the problem and changes what the specs
  leave behind for later specs.
- Item 2, parse `Paired as computer <id>` from `pairRunner`'s output: works, but the card asks for
  `GET /api/workstations`, and the user's own list is already scoped.
- Item 4, the repository form's `ConnectHelper`: needs a project, a repository and a link to the computer; the Code
  hosting SSH panel is the single place GWP-813 made for code hosting.

## Acceptance criteria mapping

| AC | Where |
|---|---|
| Each of the seven passes alone | items 1-7 |
| Passes in the full-suite order | item 1 (FK source gone), item 2/3 (own-computer lookups), item 6 (group scope), item 7 (own org) |
| No SQL-insert-then-answer without its creating event; rebuild has no FK error | item 1 table + operator-loop and public-api-journey changes; diagnostic SQL |
| deploy-setup finds its computer by its own id from GET /api/workstations | item 2 |
| deploy-setup-journey: ownerSetupBeforeStart + grantDevops before the first start; 500 ms loop, once per hold, stopped and awaited in afterAll; 14/14 | item 3 a-c (14/14 is the owner's run) |
| fake-flow-docker.sh answers State.Running; runner tests pass | item 3 d-e |
| runner-command tests git-connect where shown now; Computers does not show it | item 4 |
| journeys polls order() | item 5 |
| desk AC5 checks order inside Waiting on you | item 6 |
| shift-start-model takes a shift of the admin's own org | item 7 |
| Nothing removed/skipped/weakened | every check kept; the journey's agent-session guard is the one deploy-setup already has |
| No product code | only e2e/, the runner fixture and a runner test |
| Lint and typecheck | `pnpm lint` (biome), `pnpm -C e2e typecheck`, `pnpm --filter runner typecheck` |

## Risks

- desk.spec.ts is also edited by GWP-861 (same group): merge conflict risk, not a design risk.
- If a later suite change makes a CEO workstation reachable in the admin organization, a raised environment problem
  could be held for Ada; the public API answer is still expected to work, but if it is refused the fix is to wait
  until `triage` is released, not to go back to SQL.
- After the ledger FK is gone, the rebuild could reveal another orphan from some other spec (for example
  `consultations.desk_item_id`). The tester should run the diagnostic SQL and the rebuild; anything new is a
  follow-up card, not part of this one.
- deploy-setup and deploy-setup-journey cannot run in a tester shift; the owner runs them outside the sandbox.

## Test plan for the tester

Alone, then with the specs before them: bring-in-existing-code (with operator-loop and public-api-journey in the
same run; run the diagnostic SQL and confirm `projections:rebuild` prints `replayed N events`), runner-command,
journeys, desk, shift-start-model. Runner unit tests: `fake-flow-docker.test.ts`, `generated-methods.test.ts`,
`generated-methods-many.test.ts`. Lint and typecheck. Owner, outside the sandbox: deploy-setup and
deploy-setup-journey alone and in the full run (14 of 14).
