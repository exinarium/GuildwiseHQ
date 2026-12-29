# GWP-858: end-to-end tests that no longer match the product (second group)

The design was first read on `development` at a266266d4 (GWP-853 merged, GWP-852 not yet). It was checked again on
94978d4d0, with GWP-852 merged. See "Assumptions about GWP-852 (checked)" and the Step 2 update below. Only files under
`e2e/` change.

## Question

Six specs (plus five Desk sites the owner added on the card) fail in the full E2E run of 28 December on f25cbd79e
because the test expects an older product state or reads data that is not its own. For each one: confirm the cause
from the code, decide the fix, and keep the test as strong as it is now.

## Findings

### 1. org-designer.spec.ts:209 (definitions on the Desk): cause confirmed

`e2e/tests/org-designer.spec.ts:225-233` waits for
`SELECT title, status FROM desk_items WHERE subkind='definition' ORDER BY title` to return exactly 3 rows. The query
has no organization filter, so every definition approval of any other organization in the run database counts too, and
`r.length === 3` is never true. The spec already holds its own organization id (`orgId`, read at line 165 from
`organizations` joined to the owner; line 484 already uses it with `agents.org_id`). `desk_items.org_id` is the
organization id (the same filter is used in `operator-loop.spec.ts:134` and `involvement.spec.ts:407`).

The same test reads `role_definitions WHERE key='triager'` (line 243) without an organization filter. Only
`guide-screenshots.spec.ts` makes a `triager` role, and it runs under the guide config, so this is not failing today. It
breaks the same isolation rule, though, and `role_definitions.org_id` exists (migration 0005), so it is scoped in the
same edit.

### 2. team.spec.ts:98 and :339 (role tiles): cause confirmed, fix already on development

The hire sheet (`apps/web/src/components/team/HireSheet.tsx:380-407`, `RoleTile`) renders each role as a `<label>` tile
that wraps an `<input type="radio" class="sr-only" aria-label={title}>`. `sr-only` makes the input 1x1 px,
`position:absolute`, clipped. The label has no `position: relative`, so the input is placed against an outer
positioned box, not inside its tile. `check({ force: true })` clicks the centre of that 1 px input. The point
lands on whatever is drawn there, often the next tile, and that tile's role gets chosen.

**Update (checked on 94978d4d0).** Commit 9ddc26ba4 ("pick hire roles by their tile"), which is not part of GWP-852,
landed on `development` after the first design read. It adds a local `pickRole(sheet, name)` to `team.spec.ts` (:43-56).
The helper clicks the `<label>` tile that holds the radio inside `toPass` and then expects the radio to be checked. It
replaced all three force-checks (now :99 Tester, :116 Builder, :353 Architect). No `force: true` is left in the file.
That covers the "click the visible tile" half of the acceptance criterion. What is still missing is the check that the
intended role was **hired**: the DB checks at :105 and :128 do not read the role.

### 3. journey-waits.spec.ts:637 (private endpoint approval): cause as on the card

The test at :637 puts the private endpoint list and approves the hold with `approveHeld(HOME, ...)`. The runner of
this spec is paired and started at :563-579 without the owner's setup choices. The other specs whose runner must take a
local approval (devops:127, phases:173, hygiene:126, test-loop:137, run-steps:56, maintenance-vault-file:113) call
`ownerSetupBeforeStart(HOME, { setupDone: true })` before the first `startRunner`. While setup is pending, the runner
holds more and refuses more (`apps/runner/src/policy/gate.ts:100-103`, `SETUP_PENDING_NOTE`). The :637 test and the two
retry tests after it skip inside an agent session (`test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`), and
`ownerSetupBeforeStart` throws inside one (`assertOwnerTerminal`). So the call needs the same guard the others use.
`runnerStarted(HOME)` is false at :563, because no earlier test of this spec starts the runner of `HOME`.

### 4. phases.spec.ts:261 and :328, plus five more Desk sites: cause confirmed for :261

The Desk (`apps/web/src/pages/Desk.tsx`) shows a list (`data-testid="desk-list"`) of rows and one open item in
`data-testid="desk-item-pane"` (desktop width). A row is a `<button aria-label={title}>` that stays rendered when it is
selected, with `aria-current="true"` (`DeskListRow`, :725-775). The open item is an `<article aria-label={title}>`
(`DeskItem`, :805-822). The first item in the order opens by itself. A `kind='tool'` approval ("Install Go on ...",
`apps/server/src/commands/tools.ts:135-141`) now sorts before the phase proposal, so
`page.getByRole('article', { name: /Confirm phase PHS-P1/ })` at :307 never becomes visible.

phases.spec.ts already has a local helper (`openDeskItem(name: RegExp)`, :120-124) used at :348, :420, :470 and :492,
but not at :306. org-designer.spec.ts has another copy (:143-153) with a different signature. The owner's answer on the
card: move `openDeskItem` to `e2e/support` first, and fix these sites the same way:

| Site | Item |
|---|---|
| phases.spec.ts:306 (test :261) | `/Confirm phase PHS-P1/` |
| hygiene.spec.ts:358 (test :343) | `/Keep trunk as the working branch of notes-app/` |
| interests.spec.ts:294 and :306 (tests :251 and the one after it), :550 | `Rate the Firearm news digest (3 items)`, `Rate the Weekly picks digest (2 items)` |
| interests-migration.spec.ts:171 (test :135) | `Feed projects became interests` |
| ranking.spec.ts:308 (test :295) | `Projects are ranked now, and personal is gone` |
| project-convert.spec.ts:354 (test :339) | `/Create repository acme\/e2e-convert/` (today a `[data-testid^="desk-item-"]` + hasText locator) |

phases.spec.ts:328 ("both cards finish ...") has no Desk step: it waits up to 240 s for the phase to reach
`awaiting_approval`. In a serial file a failure at :261 makes :328 skip, not fail. So the :328 failure the tester saw
has its own cause. Inside an agent session `setupDone` is not written (guarded by `!IN_AGENT_SESSION`), so a tool the
toy project needs is held as a `kind='tool'` Desk item, and the cards cannot build until it is answered. That is the
same tool-install item. The builder confirms this from the trace of a :328 failure (cards waiting in Build, environment
"Needs access", an open `kind='tool'` item for PHS). See design step 4b. If the cause is something else, report it. Do
not raise the 240 s budget (GWP-852 rule: no time limit only made longer).

### 5. merge-check-queue.spec.ts:571 ('landed'): cause confirmed

Line 601 reads `(await entries(ids.waiting))[0]?.status` once, right after `waitCard(refs.waiting, 'done', ...)`. The
card reaches `done` before the merge-check entry projection moves from `landing` to `landed`, so the single read sees
`landing`. The file polls everything else with `waitFor(...)` from `support/db.ts`.

### 6. bootstrap.spec.ts:279 (tools step): cause confirmed, new flow read from the code

The test waits for the tools step to become `failed|done`. Today a tool the computer lacks goes through the Desk first:

1. The runner's tools step (`apps/runner/src/bootstrap/index.ts:174-213`) reports `needs_access` tools as
   `{ held: true, facts: { waitingOnDesk: n } }`. The server keeps the step `running` and its DTO carries
   `needsYou: { kind: 'desk', count: n }` (`apps/server/src/bootstrap/dto.ts:75`).
2. The setup page row (`apps/web/src/components/bootstrap/BootstrapStepList.tsx:132-139`) shows
   `Waiting for your answer on the Desk (n)` (`packages/shared/src/bootstrap/words.ts:37`) and an `Open Desk` link.
3. The Desk item is `kind='tool'`, title `Install <label> on <computer>`, options Approve / Not now, with
   `data.workstationId`, `data.toolId` and `data.needsPasskey` (`apps/server/src/commands/tools.ts:115-160`). The Desk
   pane renders it as `ToolDeskItem` (`Desk.tsx:1540-1596`): an `Approve` button, disabled when `needsPasskey`.
4. Approve resolves it `approved`, which queues `tool.install` to the runner (`apps/server/src/commands/desk.ts:603-625`).
   The bootstrap pass (`apps/server/src/bootstrap/pass.ts:37-59`, `toolDeskOf` in `engine.ts:104-120`) sees no open
   tool item for the project and computer. It counts the step as declined if an answered item has
   `answer_option <> 'approved'`, otherwise it appends `BootstrapStepRetried` (attempt + 1). The re-run then hits the
   download, which fails on the test stack, and the step ends `failed` with Try again and Skip.

## Options compared

| Topic | Option A | Option B | Choice |
|---|---|---|---|
| Desk helper | one shared `openDeskItem` in `e2e/support/ui.ts` | a new `e2e/support/desk.ts` | **A**. `ui.ts` already holds the shared UI helpers (`openFromSettings`, `saveJourneyInDesigner`), and GWP-852 did not touch it (checked), so there is no merge conflict. |
| Helper strictness | `.first()` on a regex match (phases today) | strict: exactly one row may match | **Strict**. A second match means another item shares the title, and the test must say which one it means. Tighten a regex where needed rather than take the first. |
| team role pick | `getByText(title).click()` | click the `<label>` tile that contains the radio, then assert the radio is checked | **B**, already on `development` (9ddc26ba4). Keep it as it is. |
| merge-check wait | `expect.poll` | the file's own `waitFor` with a bound | **`waitFor`**, as every other wait in that file. It is bounded and names what it waited for. |
| Desk sweep of the ~40 specs that open `/desk` | do it here | only the sites named on the card and by the owner; the rest on a follow-up | **Named sites here**, the rest as a backlog suggestion. A blind sweep risks changing specs that pass and are out of this card's scope. |

## Recommendation and design

All edits are in `e2e/`. Nothing in `apps/` or `packages/`. No `test.skip`, `fixme` or `only` is added. Existing skips
(team:158, journey-waits:638/668/706, bootstrap:296/336, hygiene:345, ranking:297) stay exactly as they are. No fixed
sleeps are added. Existing `waitForTimeout` lines (journey-waits:629/685, bootstrap:255) are not touched.

### Step 0. Shared helper: `e2e/support/ui.ts`

Add (and delete the two local copies):

```ts
/**
 * The Desk shows one open item beside its list, and which one opens by itself depends on what else waits (a tool
 * install, a workstation notice). Choose ours from the list by its title, wait until it is the open one and return it.
 * Desktop width (list and pane side by side). The caller opens /desk first; calling it again on the same page is fine.
 */
export async function openDeskItem(page: Page, title: string | RegExp): Promise<Locator> {
  const exact = typeof title === 'string';
  const row = page.getByTestId('desk-list').getByRole('button', { name: title, exact });
  await row.click();
  await expect(row).toHaveAttribute('aria-current', 'true');
  const item = page.getByTestId('desk-item-pane').getByRole('article', { name: title, exact });
  await expect(item).toBeVisible();
  return item;
}
```

`row.click()` auto-waits for the row, so no `isVisible()` race is left. Locators scoped to the list and the pane cannot
pick up a button inside the open item.

### Step 1. org-designer.spec.ts

- Line 229: `SELECT title, status FROM desk_items WHERE org_id=$1 AND subkind='definition' ORDER BY title` with
  `[orgId]`. Keep the `r.length === 3` predicate and the exact `toEqual` list unchanged.
- Line 243: `... FROM role_definitions WHERE key='triager' AND org_id=$1`, `[orgId]`.
- Delete the local `deskCard` and `openDeskItem` (:143-153), import `openDeskItem` from `../support/ui.ts`. The
  call sites keep their shape (`openDeskItem(page, title)` returns the article). Check that `deskCard` has no other
  user before removing it (grep: only inside the helper today).

### Step 2. team.spec.ts (revised: the tile click is already done)

`pickRole` (:43-56) and its three calls (:99, :116, :353) are on `development` already. **Do not add a second helper
and do not rewrite them.** Its `.first()` calls stay: they are in code this card does not own, and the radio name is
matched exactly. What is left:

- :105 → `SELECT workstation_id, effort, role_key FROM agents WHERE name=$1` and add
  `expect(row.role_key).toBe('tester');`. That proves the Tester tile hired a tester, which the test does not check
  today.
- :128 → `SELECT effort, workstation_id, role_key FROM agents WHERE name=$1` and add
  `expect(row.role_key).toBe('builder');`.
- :353 (test at :339) hires nobody: the Architect is disabled. `pickRole` already expects the Architect radio to be
  checked, and the existing reason text and disabled Hire button checks stay. No change.

`agents.role_key` is the column other specs read already (`hr.spec.ts`, `desk.spec.ts`).

### Step 3. journey-waits.spec.ts

In the setup test at :563, between `pairRunner(...)` and `startRunner(...)` (:567):

```ts
// the owner's setup choices before the runner's first start: its local approvals (the private endpoint list) need them
if (!IN_AGENT_SESSION) ownerSetupBeforeStart(HOME, { setupDone: true });
```

Import `ownerSetupBeforeStart` from `../support/runner.ts` (`IN_AGENT_SESSION` is already imported). The :637 test
body does not change. Do not copy the helper.

### Step 4. phases.spec.ts (and the five other Desk sites)

a. Delete the local `openDeskItem` (:119-124) and import the shared one. Changes:
   - :306-308 → `await page.goto('/desk'); const item = await openDeskItem(page, /Confirm phase PHS-P1/);` The
     following `expect(item)...` assertions stay.
   - :344-349 → `const item = await openDeskItem(page, /PHS-P1 Phase 1: autosave is done: approve 2 follow-ups\?/);`
     Drop the separate `page.getByRole('article', ...)` locator, which is now returned.
   - :420, :470, :492 → `openDeskItem(page, <same regex>)`. If the strict helper finds two rows for `/1 failed/`,
     anchor the regex to the phase ref of that test (for example `new RegExp(`${ref} follow-ups finished: .*1 failed`)`).
     Never use `.first()`.
b. :328 (only if it fails on its own after a: confirm the cause from the trace first). If the cards wait on an open
   `kind='tool'` item for PHS, the test answers it as the owner would on the Desk: `openDeskItem(page, <its title from
   desk_items>)`, then `Approve`. Only when the item has `needsPasskey: false`. A passkey item cannot be approved on
   the Desk, so stop and report it on the card. Do not lengthen the 240 s wait. If the cause is something else, report it.
c. Other sites, the same one-line change (`goto('/desk')` stays, the article comes from the helper):
   hygiene:358-359, interests:294-295, 306-307 and 550-551, interests-migration:171-172, ranking:308-309,
   project-convert:354-355. In project-convert, replace the `[data-testid^="desk-item-"]`/hasText locator with
   `await openDeskItem(page, /Create repository acme\/e2e-convert/)`. All following assertions stay.

### Step 5. merge-check-queue.spec.ts

Line 601:

```ts
await waitFor('the entry of the waiting card landed', () => entries(ids.waiting), (xs) => xs[0]?.status === 'landed', 30_000);
```

The bound is 30 s, like the lane waits of this test. If it never says `landed`, that is a product fault: report it.

### Step 6. bootstrap.spec.ts (test :279, rewritten)

Add `needsYou?: { kind: string; count?: number; computer?: string }` to the `Step` type. New title:
`'a tool that cannot be downloaded waits for its approval on the Desk, then fails the tools step with the drawn failed state; Try again re-runs it'`.

```ts
nextJob = await draftAndStart('NEXT', { builtWith: 'go', name: 'Groomer shop' });
// the tools step waits on the Desk for the Go install (or is done when Go is on this computer already)
await expect
  .poll(async () => { const s = await stepOf(nextJob, 'tools'); return s.state === 'done' ? 'done' : s.needsYou?.kind ?? s.state; },
        { timeout: 180_000, intervals: [2_000] })
  .toMatch(/^(desk|done)$/);
const held = await stepOf(nextJob, 'tools');
if (held.state === 'done') { /* the existing toolsDone === toolsTotal check, then the existing test.skip, unchanged */ }
expect(held.state).toBe('running');
expect(held.needsYou).toMatchObject({ kind: 'desk', count: 1 });

// (a) the setup page says so on the tools line, with the way to the Desk
await page.goto(`/new/${nextJob}`);
const row = page.getByTestId('bootstrap-step-tools');
await expect(row).toHaveAttribute('data-state', 'running');
await expect(row).toContainText('Waiting for your answer on the Desk (1)');
await page.screenshot({ path: `${E2E_DIR}-results/bootstrap-np07-waiting-desk.png`, fullPage: true });

// (b) the owner approves the Go install on the Desk
const [tool] = await q<{ id: string; title: string; data: { needsPasskey?: boolean } }>(
  `SELECT d.id, d.title, d.data FROM desk_items d JOIN bootstrap_jobs j ON j.project_id = d.project_id
    WHERE j.id=$1 AND d.org_id=$2 AND d.kind='tool' AND d.status='open'`, [nextJob, orgId]);
expect(tool, 'one open tool install of this project on the Desk').toBeTruthy();
expect(tool!.data.needsPasskey).not.toBe(true);
await row.getByRole('link', { name: 'Open Desk' }).click();
const item = await openDeskItem(page, tool!.title);
await item.getByRole('button', { name: 'Approve', exact: true }).click();
await expect(item).toHaveCount(0);

// (c) the step runs again, the download fails and the tools line shows the failure
await expect
  .poll(async () => (await stepOf(nextJob, 'tools')).state, { timeout: 180_000, intervals: [2_000] })
  .toBe('failed');
const tools = await stepOf(nextJob, 'tools');
expect(tools.attempt).toBeGreaterThan(held.attempt);
expect(tools.error?.code).not.toBe('tools_declined'); // an approval is never read as a decline
// ... then every existing assertion from :298 to :321 unchanged (job failed, error code, lastError, canRetry, canSkip,
// failed row, error title, Try again and Skip buttons, later steps waiting, np07 screenshot, Home card)

// (d) Try again: existing lines :323-331 unchanged
```

Before writing (c), the builder checks two facts and states them on the card:
- the row's `data-state` while held is `running` (dto: `needsYou` only while `running`);
- whether the retry in (d) asks the Desk again. If it waits on the Desk again (`needsYou.kind === 'desk'`), approve it
  the same way: put (b) in a small local function and call it from both places. The next test (`Skip ...`, :334)
  needs the step to end `failed`. Its `test.skip` guard stays.

If `needsPasskey` is true for Go, or an approved item makes the step fail with `tools_declined`, or the step never runs
again after the approval, that is a product fault. Leave the test unchanged and report it (see below).

`openDeskItem` comes from `../support/ui.ts`. `q` and `orgId` are already in the file. Keep the old assertions. The
only matcher change is that the first poll now ends on the Desk wait instead of `failed|done`.

## Real product fault: how to report

If a case above shows the product is wrong (merge entry never `landed`; approved tool read as declined; step not re-run
after the approval; Go install needs a passkey on the Desk), do not change that test. Post on the card: the test
(file:line), the steps, what was expected and what happened, and the trace or log lines.

## Assumptions about GWP-852 (checked on 94978d4d0, all hold)

1. **Holds.** `e2e/support/runner.ts` keeps `pairRunner`, `ownerSetupBeforeStart(home, settings)`,
   `approveHeld(home, holdId)`, `startRunner(extraEnv, home)` and `killRunner(signal, home)` with the same signatures.
   `startRunner` now calls `stopOtherSpecsRunners()` first. That stops only homes recorded with another spec file as
   owner, and never the default home. Every spec of this card uses its own `paths.runnerHome(...)`, so the restarts in
   journey-waits and bootstrap (:122, :202) are not affected. `killRunner` now also forgets the pid, except for
   SIGSTOP/SIGCONT. A later `startRunner` on the same home records it again.
2. **Holds.** GWP-852 did not edit `e2e/support/ui.ts` (its files: global-setup, support/api, git-identity,
   runner, runner-stop test, and the specs ada-devops-follow, hr, operator-floor, operator-loop). `ui.ts` has no
   `openDeskItem` yet, so the new export goes in cleanly.
3. **Holds.** `global-setup.ts` now calls `useRunGitConfig()`, which sets `GIT_CONFIG_GLOBAL` to a run-scoped file with
   the e2e identity. Workers inherit it, and `runnerEnv` spreads `process.env` into every runner. This is the fix for
   `merge-check-queue.spec.ts:467` (no_commit_identity), so the full-file pass of merge-check-queue no longer waits on it.
4. **Holds.** The per-spec stop removes cross-spec branch deletion, and none of this card's specs relies on another
   spec's runner (each starts its own home).

Since the first read, none of this card's files changed on `development` except `team.spec.ts` (f7af29fa0 Settings
links; 9ddc26ba4 `pickRole`, see Step 2). The line numbers of the other files in this report are still exact.

## Risks

- Strict `openDeskItem` may find two rows where a spec's regex was loose (phases `/1 failed/`). Fix it by anchoring
  the regex, never with `.first()`.
- The helper assumes desktop width (list and pane side by side). None of the changed sites uses a phone viewport.
- team: the hire sheet re-renders after opening. The `toPass` retry in the landed `pickRole` covers that.
- bootstrap: the exact behaviour of the retry after an approval (asks again or not) is read from the code, not run.
  The design covers both.
- Inside an agent session the local-approval tests skip, as before. The tester runs the full files outside a shift too
  (`pnpm -C e2e outside-shift`, or DevOps), because journey-waits:637 and parts of phases, hygiene, interests,
  interests-migration, ranking and convert run only there.

## Test plan (tester)

Run against a local stack on `development` (GWP-852 and GWP-853 are merged). Serial files reuse their database, so
`--repeat-each` would hit "project already exists". "Three times in a row" means three fresh runs of the project, each
with its own global setup (as on GWP-668):
`pnpm -C e2e exec playwright test --project=<name> --no-deps`, three times, for org-designer, team, journey-waits,
phases, merge-check-queue and bootstrap. Then once each for hygiene, interests, interests-migration, ranking and convert
(their dependencies included as configured). The local-approval tests outside an agent session. Isolation checks:
org-designer after another spec that submits definitions (or with a definition item of another organization in the
database), and phases with a tool-install item first on the Desk. Record the commands and pass counts on the card.

## Acceptance criteria mapping

| AC | Design |
|---|---|
| org-designer:209 counts only its own org's items | Step 1 (org_id filter, also on role_definitions) |
| team:98 and :339 click the visible tile and assert the role | Tile click: already on development (`pickRole`, 9ddc26ba4). Step 2 adds the role_key checks of the hired agent |
| journey-waits:637 uses ownerSetupBeforeStart with setupDone | Step 3 |
| phases:261 and :328 pick their item by title and pass with a tool-install item first | Steps 0, 4a, 4b |
| merge-check-queue:571 bounded wait for 'landed' | Step 5 |
| bootstrap:279 notice, approval, failed download, Try again | Step 6 |
| each named test three times in a row | Test plan (three fresh runs) |
| the six spec files pass in full | Test plan; GWP-852 assumption 3 (checked) for merge-check-queue |
| nothing skipped, removed or weakened | No skip/fixme/only added; all assertions kept; three assertions added (two role_key, not tools_declined); no sleeps |
| no files outside e2e/ | Only e2e/support/ui.ts and e2e/tests/*.spec.ts |
| a real product fault is reported, not patched | "Real product fault: how to report" |

## Files

`e2e/support/ui.ts` (new export), `e2e/tests/org-designer.spec.ts`, `team.spec.ts` (two queries and two asserts only),
`journey-waits.spec.ts`, `phases.spec.ts`, `merge-check-queue.spec.ts`, `bootstrap.spec.ts`, `hygiene.spec.ts`,
`interests.spec.ts`, `interests-migration.spec.ts`, `ranking.spec.ts`, `project-convert.spec.ts`.

Out of scope, suggested as follow-up: the other specs that open `/desk` and read an article without choosing it.
