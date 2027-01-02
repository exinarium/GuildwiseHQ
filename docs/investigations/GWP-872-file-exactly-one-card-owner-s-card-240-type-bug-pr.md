# Seven tests outdated or not isolated after the plain-words changes

Base commit: `82702fe70` (origin `development`). Test files only; the product is right in all seven cases.

## Question

Seven tests fail on `82702fe70`: four expect text from before the plain-words rewording, one spec leaves thread rows
with no events (which breaks a later projection rebuild), one compares every event in a window that background work also
writes to, and one reads the step order before the page has rendered. For each one: what is the real product text or
behaviour, and what is the smallest test change that fixes it without making the test weaker?

## Who changes what

| Item | File | Kind | Who |
|---|---|---|---|
| 1 | `apps/runner/test/workstation-override.test.ts` | unit test (core CI) | builder |
| 2 | `e2e/tests/desktop-safety.spec.ts` | existing E2E spec | tester (recorded with `aom e2e-change`) |
| 3 | `e2e/tests/desktop-release.spec.ts` | existing E2E spec | tester |
| 4 | `e2e/tests/runner-command.spec.ts` | existing E2E spec | tester |
| 5 | `e2e/tests/ada-devops-follow.spec.ts` | existing E2E spec | tester |
| 6 | `e2e/tests/business-mode.spec.ts` | existing E2E spec | tester |
| 7 | `e2e/tests/journeys.spec.ts` | existing E2E spec | tester |

`e2e/tests/bring-in-existing-code.spec.ts` stays unchanged. No change to `e2e/support` is needed: `appendEvents` in
`e2e/support/server-events.ts` already exists. No product code changes.

## Findings and design per item

### 1. Runner unit test: safety-box wording (core CI)

- I reproduced it: `pnpm --filter ./apps/runner exec vitest run test/workstation-override.test.ts` gives 1 failed and
  12 passed. Line 87 expects `/outside the runner's safety box/`.
- Product source: `packages/shared/src/models/runtimes.ts:565-568` (`devopsWorkProblem`, the Claude Code backend branch,
  `work === 'scan'`):
  `` `${DEVOPS_WORK_TEXT[work]} on a backend model would run outside the Guildwise app's safety box, which alone carries the backend's model calls; DevOps requests run in the box` ``
  The full message is `DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here:
  a read-only scan on a backend model would run outside the Guildwise app's safety box, which alone carries the backend's
  model calls; DevOps requests run in the box`.
- Change: line 87 becomes `.toMatch(/a read-only scan on a backend model would run outside the Guildwise app's safety box/)`.
  This is stricter than before (it also names the work), and it is still one assertion.
- Other tests that contain "runner's safety box" were checked and are **not** stale, so leave them alone:
  - `apps/runner/test/devops-gateway-box.test.ts:246` matches `devopsBackendUnboxed` in
    `apps/runner/src/adapters/claude-code.ts:202`, which still says "runner's safety box".
  - `apps/runner/test/devops-guard-frozen.test.ts:324` and `quiet-approvals.test.ts:510` match
    `apps/runner/src/policy/devops-route.ts:280` ("Release prep runs only in the runner's safety box").
    devops-guard-frozen passes here.
  - `apps/server/test/devops-runtime-refused.test.ts:41` uses `WHY` as an input that the test sends itself, so it is
    consistent with itself.
  - In this sandbox, `devops-gateway-box` (socket `listen EPERM`) and `quiet-approvals` (the agent-session guard
    `assertNotAgentSession`) fail for sandbox reasons. That is not wording and not part of this card.

### 2. desktop-safety.spec.ts: the Balanced text

- Spec line 233-235 expects `Agents may install tools from a trusted list and run tests in containers. Anything that
  reaches outside the private space asks you first.`
- Product source: `packages/shared/src/safety.ts:14` (`SAFETY_CHOICE_WORDS.balanced.text`):
  `Your team may install tools from a trusted list and run tests in containers. Anything that reaches outside its private space asks you first.`
- Change: replace the expected string with that sentence, copied exactly. The Strict text (line 237) still matches
  `safety.ts:18` and stays as it is.
- The help articles (`private-space.md`, `glossary.ts:182`) have different wording. They are not what this step renders.

### 3. desktop-release.spec.ts: the help sentence about updates

- Spec line 818 looks for `The app does not update the runner.`.
- Commit `c2440e82f` ("Plain words in Help ...") reworded `apps/web/src/help/articles/workstations-and-installer.md:110`
  from `**The app does not update the runner.** The runner updates itself, as before ...` to
  `**Updates happen in the background.** The Guildwise app updates itself, as before ([Guildwise app updates](#runner-updates)).`
- Change: replace `'The app does not update the runner.'` with `'Updates happen in the background.'`. This is the same
  bold lead sentence of the same paragraph, so the check covers the same thing as before. Optionally add
  `'The Guildwise app updates itself, as before'` as a second entry.
- GWP-871 (in review) edits other lines of the same article, not line 110.

### 4. runner-command.spec.ts: the Docker "setup" reason

- Spec line 398: `` await expect(line).toContainText(`finish \`${p} setup\` on the workstation`); ``
- This text is **not** in `RunnerCommand.tsx`. The `run-docker` line is rendered by `apps/web/src/components/runs/RunPanel.tsx:419-430`
  from `runDockerLine(env.docker, (sub) => runnerCommandString(ws, sub))` (RunPanel.tsx:119), and the words come from
  `packages/shared/src/runs/docker.ts`:
  - line 35, `runDockerPlaces().setup`: `` `finish \`${cmd('setup')}\` on the computer` ``
  - line 43, `WHAT.setup`: `'the computer has not finished setup'`
  - line 50, `offText`: `` `${WHAT[k]} (change it in: ${runDockerPlaces(cmd)[k]})` ``
- Change: match the full reason sentence:
  `` await expect(line).toContainText(`the computer has not finished setup (change it in: finish \`${p} setup\` on the computer)`); ``
  This is stricter than the old fragment. Line 397 (`` `${p} setup --ceiling-docker on` ``, docker.ts:33) is still right.
- GWP-871 changes `packages/shared/src/security/runner-command.ts` (how `p` is built), not `docker.ts`. Its branch does
  not touch this sentence, so this item does not have to wait for it.

### 5. ada-devops-follow.spec.ts: threads and requests with no events

How it fails: `fileRequest` (lines 87-108) INSERTs a `threads` row (kind `devops`) and a `devops_requests` row
straight into the database. The server then writes real `ThreadMessagePosted` events to that request's thread (for
example `commands/devops.ts` system lines such as the runtime-refusal and waiting lines once the runner reconnects in
AC2). On a projection rebuild (`bring-in-existing-code.spec.ts:380`, `projections:rebuild`), the projections are rebuilt
from events only. The thread is never re-created, so the message insert fails with `thread_messages_thread_id_fkey`.

The card INSERT at line 81 never runs. `POST /api/cards` always appends `CardCreated` (`commands/cards.ts`), and its
projector (`apps/server/src/projections/threads.ts:6-16`) inserts the card thread with `id = cardId`. The
`NOT EXISTS` guard therefore always skips the insert. The comment ("a card made without specifying has none yet") is out
of date.

Options:

| Option | Verdict |
|---|---|
| A. File the request through the server's event store (`appendEvents`, the same events the server writes in `createDevOpsRequestIn`, `apps/server/src/commands/devops.ts:516-566`) | **Recommended.** The rows come from events, so a rebuild reproduces them. The helper already exists and other specs use it (`operator-loop.spec.ts`, `desk-chat.spec.ts`). |
| B. Delete the rows and their events in `afterAll` | Not possible. `events` is append-only (trigger in `apps/server/migrations/0001_events.sql`). Deleting only the rows still leaves `ThreadMessagePosted` events that point at a thread that is gone, so the rebuild still fails. |
| C. Use an HTTP API | `POST /api/devops/requests` files as the user (origin not `ceo`, requester not Ada). The follow pass only follows Ada's requests (`origin='ceo'`), so the spec would no longer test what it is meant to test. |

Design (option A):

```ts
import { appendEvents } from '../support/server-events.ts';

/** A DevOps request Ada filed for a card (origin ceo), as her `devops --card` leaves it: the server's own events. */
const fileRequest = async (cardId: string, status: 'queued' | 'done', summary: string, resultSummary: string | null = null) => {
  const id = randomUUID(); // the request id is its thread id, as the server makes it
  const scope = { orgId, projectId: null, audience: 'org' };
  const ada = { kind: 'agent', id: adaId };
  appendEvents(
    [
      {
        streamId: `thread-${id}`,
        event: {
          type: 'DevOpsRequested',
          payload: {
            requestId: id, workstationId, devopsAgentId, threadId: id, cardId, summary, origin: 'ceo', jobRef: id,
            requestedBy: { kind: 'agent', id: adaId, name: 'Ada' },
          },
        },
        actor: ada,
        scope,
      },
      {
        streamId: `thread-${id}`,
        event: {
          type: 'ThreadMessagePosted',
          payload: { threadId: id, messageId: randomUUID(), authorKind: 'agent', authorAgentId: adaId, kind: 'comment', body: summary, data: {} },
        },
        actor: ada,
        scope,
      },
      ...(status === 'done'
        ? [{
            streamId: `thread-${id}`,
            event: { type: 'DevOpsRequestCompleted', payload: { requestId: id, status: 'done', summary: resultSummary ?? 'done' } },
            actor: { kind: 'runner', id: workstationId },
            scope,
          }]
        : []),
    ],
    'ada-devops-follow',
  );
  return id;
};
```

- The `at` parameter goes away. `append-events.ts` runs on the server's test clock (`serverClock()`), so `created_at`
  and `updated_at` are the server's "now". Both callers passed `now` from `advance(0)` just before, so the times stay the
  same. Remove `const now = await advance(0)` only where nothing else uses it. AC1 and AC2 keep it as the point where the
  clock starts.
- `createCard`: remove the raw `INSERT INTO threads` (lines 79-84) and its outdated comment. Put an assertion in its
  place (no check is lost): `expect(await q("SELECT 1 FROM threads WHERE id=$1 AND kind='card'", [card.id])).toHaveLength(1);`
  The `UPDATE cards SET branch_name, worktree_path` stays as it is. It is a projection-row tweak with no foreign key that
  a rebuild could break (a rebuild resets it, which is harmless for later specs).
- Leave the `UPDATE agents SET paused_at` in AC2 alone (it is a column update, not a referenced row).
- Things to check (the tester confirms on the full run):
  - AC1's "nothing was asked of the owner" (`desk_items ... devopsRequestId`) must still be 0. `DevOpsRequestCompleted` with
    `done` raises no Desk item.
  - The `devops.closed` reactor (`commands/devops-closed.ts`) queues a runner command for the done request. That is
    harmless, because the runner is offline in AC1.
  - `ceo/wakes.ts` reacts to `DevOpsRequestCompleted` only for a watched task or a delegated route. Neither applies here,
    so AC2's wake count (keyed on the queued request) does not change.
  - `appendEvents` validates each payload with `DomainEventSchema`. A schema error is printed by the child process: read
    stderr when it throws.
- `bring-in-existing-code.spec.ts` is unchanged, so its rebuild assertions (`replayed \d+ events`,
  inspections/draft `toEqual`) keep their full strength.
- Operator note: the rebuild replays the whole database. A database reused from earlier runs of the old spec still holds
  orphan `ThreadMessagePosted` events, so the acceptance run must use a fresh E2E database, as CI does.

### 6. business-mode.spec.ts: the event window

- Lines 168-169: `SELECT type FROM events WHERE seq > $1` must equal `['OrgMemberViewSet']`. Background
  `SessionThreadUpdated` events from other work can land in that window.
- Options: (a) leave out only `SessionThreadUpdated`; (b) keep only this member's events (`actor_id`). (b) is weaker,
  because an event the server writes with the system actor or for the organization during the view choice would no longer
  be seen. **Recommend (a)**, the narrowest exclusion:
  ```ts
  const types = await q<{ type: string }>(
    "SELECT type FROM events WHERE seq > $1 AND type <> 'SessionThreadUpdated' ORDER BY seq",
    [seq],
  );
  expect(types.map((t) => t.type)).toEqual(['OrgMemberViewSet']);
  ```
- Negative check (by reasoning): any other event type written in the window, by this member or anyone else (for example a
  second `OrgMemberViewSet`, an `OrgModeChanged`, or a settings event), is still in `types`, so `toEqual` fails. Only
  `SessionThreadUpdated` is ignored. `ORDER BY seq` makes the comparison deterministic.

### 7. journeys.spec.ts: step order read too early

- Lines 397, 399 and 401 read `order()` once (`evaluateAll`). That does not wait, so on a slow load the first read is `[]`.
- Change: use waiting assertions for all three reads:
  ```ts
  await expect.poll(order).toEqual(['step-lead', 'step-viewing', 'step-docs', 'step-rent']);
  await phone.getByTestId('step-viewing').getByRole('button', { name: 'Move down' }).tap();
  await expect.poll(order).toEqual(['step-lead', 'step-docs', 'step-viewing', 'step-rent']);
  await phone.getByTestId('step-viewing').getByRole('button', { name: 'Move up' }).tap();
  await expect.poll(order).toEqual(['step-lead', 'step-viewing', 'step-docs', 'step-rent']);
  ```
  The expected lists are unchanged, so the checks are as strict as before. Run with `--repeat-each=5` outside the sandbox.

## Recommendation

- **Builder:** change only line 87 of `apps/runner/test/workstation-override.test.ts` to the regex above, then run
  `pnpm --filter ./apps/runner exec vitest run test/workstation-override.test.ts`. It must show 13 passed.
- **Tester:** items 2-7 are recorded as E2E changes and follow the per-item design above. Run order for the acceptance run:
  a fresh database, with `ada-devops-follow.spec.ts` before `bring-in-existing-code.spec.ts`.
- **Not run here:** none of the Playwright specs run in the agent sandbox. The owner's operator runs them outside.

## Acceptance criteria mapping

| Criterion | Covered by |
|---|---|
| Runner unit test passes, core CI runner job green for it | Item 1, reproduced here; the fix is one regex |
| The seven specs pass in a full browser run | Items 2-7. The operator runs them outside the sandbox |
| Texts copied from product source, source named | Item 1 `packages/shared/src/models/runtimes.ts:567`; item 2 `packages/shared/src/safety.ts:14`; item 3 `apps/web/src/help/articles/workstations-and-installer.md:110`; item 4 `packages/shared/src/runs/docker.ts:35,43,50` (rendered by `RunPanel.tsx`) |
| No thread rows without events; rebuild assertion unchanged | Item 5: rows made by `DevOpsRequested` / `ThreadMessagePosted` / `DevOpsRequestCompleted`; the raw card-thread insert is replaced by an assertion; `bring-in-existing-code.spec.ts` untouched |
| business-mode ignores only `SessionThreadUpdated`, still fails on any other event | Item 6, option (a), with the negative check reasoned above |
| journeys uses waiting assertions for all three reads | Item 7, `expect.poll` |
| No assertion removed without replacement | Item 3 swaps one sentence for its replacement; item 5 replaces the INSERT with a thread-exists assertion; all others are tightened or unchanged |
| Only test files change | Yes: one runner unit test and six E2E specs |
