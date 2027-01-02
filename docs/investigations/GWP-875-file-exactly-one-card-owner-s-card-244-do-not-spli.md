# GWP-875: two tests that depend on timing or can run only once

Scope: test code only. The product code (`claimPendingCommands`, `completeCommand`, `deliverPending`) stays as it is.

1. `apps/server/test/vault-write-commands.test.ts`: the retry test ("a failed command is retried on the next connect
   and goes to failed after ten attempts") and the test after it ("is queued while the workstation is offline ...").
2. `e2e/tests/journeys.spec.ts`: its `beforeAll` cannot run a second time (`--repeat-each`).

## 1. The retry test in vault-write-commands.test.ts

### Question

The test timed out at line 102 (`until(... status === 'pending')`) in core CI run 52456639809, and the next test failed
with it. Why, and how should the test check the retry and the attempt limit so the timing cannot break it?

### Findings (code reading, base 277c7d85a)

How a failed `vault.write` answer is handled:

- `RunnerHandlers.handle` `case 'command.result'` (`apps/server/src/runner-gateway/handlers.ts:536`) claims the answer
  (`answering_at`), then `applyCommandResult`. `vault.write` has no branch of its own, so it ends in the default
  `completeCommand(pool, id, msg.ok, msg.error, now)` (`handlers.ts:1380`).
- `completeCommand` (`apps/server/src/runner-gateway/commands-queue.ts:82-103`) on failure sets
  `last_error=<error>, answering_at=NULL, status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END`.
  It does not change `attempts`.
- `claimPendingCommands` (`commands-queue.ts:36-54`) is the only way a command leaves `pending`: one `UPDATE` sets
  `status='sent', attempts = attempts + 1, sent_at` for every pending command of the workstation, `FOR UPDATE SKIP
  LOCKED`. It does not touch `last_error`.
- `deliverPending(workstationId)` (`handlers.ts:1863`) calls it whenever the workstation's socket is open. It is called
  from about a hundred places (`grep -rln deliverPending apps/server/src` lists 75 files), among them asynchronous
  event handlers in `RunnerGateway.onEvent` (`gateway.ts:448-590`).
- A `sent` command only goes back to `pending` when the runner reconnects (`requeueSentCommands`) or when an answer
  arrives. The fake runner in this test never answers a re-sent command.

So `pending` after a failed answer is a passing state by design: the first `deliverPending` for the workstation after
`completeCommand` claims it. If that happens before the test's first poll sees `pending`, the command is `sent` for
good (no answer, no reconnect in this test). `until()` can then never succeed and throws after its 30 s bound
(`MIN_WAIT_MS`, `apps/server/test/helpers/world.ts:241`), which is the timeout at line 102.

What calls `deliverPending` in that window in this file? In tests the app runs with `background: false` (no dispatcher
timer, no scheduler), but the event notifier always runs (`apps/server/src/app.ts:1010`): events are fanned out to the
in-process subscribers after commit, asynchronously (LISTEN/NOTIFY plus a 5 s poll,
`apps/server/src/eventstore/notifier.ts`). The previous test registers the organization vault
(`POST /api/vaults` → `VaultRegistered`). `RunnerGateway.onEvent` handles `VaultRegistered` with
`refreshVaultConfig` (`gateway.ts:549-556`), which ends in `deliverPending(w.id)` for every active workstation of the
vault's audience (`apps/server/src/commands/vaults.ts:420-430`). That handler runs after every other subscriber of the
earlier events and does five queries of its own; nothing in the previous test waits for it (no `notifier.flush()`).
On a loaded CI machine it can land after the retry test has sent its failed answer, which claims the retry command
again. This is the only asynchronous source of `deliverPending` in this file's timeline (`writeDecisionFile` appends no
events, and the `command.result` path does not re-deliver), so it is the most likely trigger. The mechanism does not
depend on which caller it is: any `deliverPending` for the workstation in that window has the same effect, and in
production many callers exist.

Why the next test failed too: after the timeout the retry command stays `sent` with `attempts = 2`. The next test
closes the runner and reconnects; `requeueSentCommands` puts the retry command back to `pending`, and the hello's
`deliverPending` sends it and the new `while-offline` command in `created_at` order. The test takes the first
`vault.write` frame (`r.waitFor('command', (f) => f.command === 'vault.write')`, line 134), which is the left-over
`retry-me` command, so `expect(path).toContain('while-offline')` fails.

A second, smaller race in that next test: `r.close()` is not awaited. If the server has not yet seen the close when
`writeDecisionFile` runs, its `deliverPending` still finds an open socket, claims the new command (`sent`, sent into a
closing socket), and the `pending` check at lines 126-132 fails. Locally the close frame almost always arrives first;
under load it need not.

Confirmation (observed, 2026-12-29, test Postgres): the experiment in "Confirming the cause" below was run once on
the unchanged test file (base `769aa2c6d`), not committed. Right after the `push rejected` answer and a barrier the row
was `{ status: 'pending', attempts: 1, last_error: 'push rejected' }`. One `gateway.deliverPending(workstationId)`
later it was `{ status: 'sent', attempts: 2, last_error: 'push rejected' }`, and `r.received` held two `command`
frames for the same command id. The unchanged `until(status === 'pending')` then never held: the retry test failed
with "Test timed out in 30000ms", and the next test ('is queued while the workstation is offline') failed with
`expected 'projects/toy/decisions/2026-10-03-ret…' to contain 'while-offline'`, because the left-over `retry-me`
command was the first `vault.write` frame after the reconnect. That is the CI failure (timeout at the retry wait, the
offline test failing next to it), so the cause above is confirmed: `pending` after a failed answer lasts only until the
next `deliverPending` for the workstation, which claims it to `sent` for good.

### Options for the retry check

| Option | Verdict |
| --- | --- |
| A. Keep polling for `pending`, poll faster | Rejected: still a race, only rarer. |
| B. Hold `deliverPending` off (stub the gateway, flush the notifier first) | Rejected: tests a world without concurrent deliveries, which production does not have, and a stub hides the real claim. |
| C. Wait for what lasts after the failed answer (`last_error`, and `pending` or `sent` with a higher attempt count), then drive the next delivery explicitly and wait for the same command id to be handed out again | **Recommended.** Deterministic whatever else calls `deliverPending`, and stronger than today: it checks the retry really reaches the runner. |

### Design

All changes in `apps/server/test/vault-write-commands.test.ts`. No new shared helper is needed (`until`,
`r.waitFor(type, pred, timeoutMs, fromIndex)` and `r.barrier()` exist). Keep the test titles unchanged.

#### a) A self-sufficient organization vault

The retry test and the offline test need the organization vault that today only the "writes projects/<name>/decisions"
test registers, so neither can run alone (`-t`). Add a file-level helper and use it in those three tests:

```ts
let orgVaultId: string | undefined;
/** The organization vault the decision files go to: registered by the first test that needs it (each test also runs alone). */
const orgVault = async (): Promise<string> => {
  orgVaultId ??= (
    await ok<any>(owner('POST', '/api/vaults', { kind: 'org', remoteUrl: 'git@example.test:srv/work.git' }), 201)
  ).id as string;
  return orgVaultId;
};
```

The "writes ..." test then uses `const vaultId = await orgVault();` and keeps `vaultId` in its `toMatchObject`
(same assertion). The first test ("with no vault registered nothing is written") still runs before any vault exists.
The standing-order tests keep relying on the earlier tests, as today (out of scope).

#### b) The retry test

```ts
it('a failed command is retried on the next connect and goes to failed after ten attempts', async () => {
  await orgVault();
  const before = writes(r).length;
  await writeDecisionFile(ctx(), record({ deskItemId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b2', question: 'Retry me' }));
  const cmd = await r.waitFor('command', (f) => f.command === 'vault.write' && /retry-me/.test(String(f.payload.path)));
  const row = async () =>
    (await q('SELECT status, attempts, last_error FROM runner_commands WHERE id=$1', [cmd.commandId]))[0]!;
  const sentTimes = () => r.of('command').filter((f) => f.commandId === cmd.commandId).length;
  const first = (await row()).attempts; // handed out once
  expect(first).toBe(1);

  r.send('command.result', { commandId: cmd.commandId, ok: false, error: 'push rejected' });
  // A failed answer puts the command back to 'pending' for the next delivery. Any delivery to this workstation (an event
  // handler of an earlier request, a desk action) claims it at once, so 'pending' may never be seen: wait for what lasts.
  const failed = await until(
    async () => {
      const c = await row();
      return c.last_error === 'push rejected' &&
        (c.status === 'pending' || (c.status === 'sent' && c.attempts > first)) && c;
    },
    5000,
    'the failed answer to be recorded',
  );
  expect(failed.last_error).toBe('push rejected');

  // the next delivery hands the same command out again (a no-op when another delivery already did)
  const from = r.received.indexOf(cmd) + 1;
  await ctx().services.gateway.deliverPending(w.workstationId);
  const again = await r.waitFor('command', (f) => f.commandId === cmd.commandId, 5000, from);
  expect(again.payload).toEqual(cmd.payload);
  expect(await row()).toMatchObject({ status: 'sent', attempts: first + 1, last_error: 'push rejected' });
  expect(sentTimes()).toBe(2);

  // at the limit of ten attempts one more failure is final
  await q(`UPDATE runner_commands SET attempts=10 WHERE id=$1`, [cmd.commandId]);
  r.send('command.result', { commandId: cmd.commandId, ok: false, error: 'still rejected' });
  await until(async () => (await row()).status === 'failed', 5000, 'the command to fail for good');
  expect(await row()).toMatchObject({ status: 'failed', attempts: 10, last_error: 'still rejected' });
  // and it is never handed out again
  await ctx().services.gateway.deliverPending(w.workstationId);
  await r.barrier(); // a command frame sent by that delivery would arrive before the barrier's answer
  expect(sentTimes()).toBe(2);
  expect(await row()).toMatchObject({ status: 'failed', attempts: 10 });
  expect(writes(r).length).toBeGreaterThan(before);
});
```

Notes for the implementation:

- Keep the literal `10`; do not import `MAX_COMMAND_ATTEMPTS`. With the constant, a changed limit would change the
  test with it and the limit would no longer be checked.
- `attempts: first + 1` and `sentTimes() === 2` are exact on purpose: the claim is atomic and a `sent` command is not
  claimed again, so whatever else calls `deliverPending`, the command is handed out exactly twice.
- The `UPDATE attempts=10` runs while the command is `sent` (the re-delivered frame was received), and nothing moves a
  `sent` command in this test, so the step is deterministic.
- All waits are condition waits with the existing bounds (`until` and `waitFor` both wait at least 30 s before failing,
  and the CI test timeout is 120 s). No sleeps.

#### c) "is queued while the workstation is offline and delivered on the next connect"

```ts
it('is queued while the workstation is offline and delivered on the next connect', async () => {
  await orgVault();
  r.close();
  // the server has dropped the connection: a delivery now cannot hand the command out
  await until(
    async () => (await q('SELECT connected FROM workstations WHERE id=$1', [w.workstationId]))[0]!.connected === false,
  );
  const res = await writeDecisionFile(ctx(), record({ deskItemId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3', question: 'While offline' }));
  expect(res.queued).toBe(true);
  if (!res.queued) throw new Error(res.reason);
  const { commandId, path } = res;
  expect(path).toContain('while-offline');
  expect((await q('SELECT status FROM runner_commands WHERE id=$1', [commandId]))[0]!.status).toBe('pending');
  r = await w.connectRunner();
  // its own command, by path: a command left over from another test may be delivered first
  const cmd = await r.waitFor('command', (f) => f.command === 'vault.write' && /while-offline/.test(String(f.payload.path)));
  expect(cmd.commandId).toBe(commandId);
  expect(String(cmd.payload.path)).toBe(path);
});
```

- `connected=false` is written after the connection is removed from the live set (`gateway.ts:178-195`), so after the
  wait `deliverPending` returns at once. The "project vault takes precedence" test already waits the same way.
- `DecisionWriteResult` (`decisions.ts:74-76`) is a union on `queued`: narrow with
  `if (!res.queued) throw new Error(res.reason)` after the `expect`, instead of the cast above.
- The `LIKE '%while-offline%'` lookup is replaced by the lookup by the returned id (equal or stronger).

#### Replaced assertions (for the PR description)

| Today | Replacement |
| --- | --- |
| retry test: `until(status === 'pending')` (line 102) | `until(last_error = 'push rejected' and (pending, or sent with attempts > first))`, then the same command id is handed out again with the same payload and `attempts = first + 1` (stronger: the retry reaches the runner) |
| retry test: `last_error` is `'push rejected'` (line 107) | kept (read from the durable row and again after the re-delivery) |
| retry test: `until(status === 'failed')` (line 112) | kept, plus `attempts = 10`, `last_error = 'still rejected'`, and no further delivery after an explicit `deliverPending` (new) |
| retry test: `writes(r).length > before` (line 116) | kept, plus the exact count of frames for this command (2) |
| offline test: status `pending` by `LIKE '%while-offline%'` (line 126) | status `pending` by the returned command id |
| offline test: first `vault.write` frame has a `while-offline` path (lines 134-135) | the frame found by its `while-offline` path has the returned command id and exactly the returned path |
| "writes ..." test: `vaultId: vault.id` | `vaultId: await orgVault()` (same check) |

### Confirming the cause (run once before the change, do not commit)

In a local copy of the retry test, right after `r.send('command.result', { ... error: 'push rejected' })`, add:

```ts
await r.barrier(); // the failed answer is applied: status 'pending', attempts 1
await ctx().services.gateway.deliverPending(w.workstationId);
console.log(await q('SELECT status, attempts, last_error FROM runner_commands WHERE id=$1', [cmd.commandId]));
```

Expected: `{ status: 'sent', attempts: 2, last_error: 'push rejected' }`, a second `command` frame for the same id in
`r.received`, and the unchanged `until(status === 'pending')` timing out at line 102 ("timed out waiting for
condition"), followed by the offline test failing on the `retry-me` path, which is the CI failure. Optionally, to show
the real trigger, also run the unchanged file in a loop under load with `TEST_LOG=1` and look for a
`vault.configure` frame in `r.received` after the retry test's first `command` frame. Write what was seen into the PR.

### Checks after the change

- `pnpm -C apps/server exec vitest run test/vault-write-commands.test.ts`, 20 times in a row (a shell loop that stops
  at the first failure), then 20 times again while the CPU is loaded (for example `stress-ng --cpu 0` if installed, one
  `yes > /dev/null` per CPU, or another server test file running in parallel).
- Mutation checks, not committed: (a) make `completeCommand` set `'failed'` instead of `'pending'` on a failure → the
  retry wait must time out; (b) set `MAX_COMMAND_ATTEMPTS` to 11, or make the `CASE` always `'pending'` → the
  `'failed'` wait must time out. Undo both.
- Run the offline test alone (`-t 'is queued while the workstation is offline'`) and the retry test alone; both pass.
- The full `apps/server` unit suite once.

Results with the changed test (2026-12-29, 16 CPUs, test Postgres):

- 20 runs in a row with no load: 20 of 20 passed (9 of 9 tests each).
- With one `yes > /dev/null` per CPU (16) running: 24 runs in a row passed, in two loops of 14 and 10 (the first loop
  stopped at the 14-minute time limit of the shell, not on a failure; each loaded run takes about a minute). No failure,
  no timeout.
- Mutation (a), `completeCommand` with `ELSE 'failed'` instead of `ELSE 'pending'`: the retry test fails, its wait for
  the failed answer to be recorded (`pending`, or `sent` with more attempts) never holds ("Test timed out in 30000ms").
- Mutation (b), `MAX_COMMAND_ATTEMPTS = 11`: the retry test fails; a marker showed it reached the `'failed'` wait with
  the row `{ status: 'sent', attempts: 10 }` and the wait never held ("Test timed out in 30000ms"). Both mutations
  undone; `git status` clean afterwards.
- `-t 'retried'` alone: 1 passed; `-t 'while the workstation is offline'` alone: 1 passed; both together (offline right
  after retry): 2 passed.

## 2. journeys.spec.ts with `--repeat-each`

### Findings

`test.beforeAll` (lines 71-85) creates a fixed user `journeys@e2e.test` with `inviteAndAccept` (the
`apps/server/dist/admin-create.mjs` CLI, `e2e/support/api.ts:21-45`) and a project with the fixed key `JRN`. On a
second pass in the same run (or a second run on a pinned database):

- `admin-create` exits 1 with "a user with email ... already exists" (`apps/server/scripts/admin-create.ts:67`), and
  `execFileSync` throws, so `beforeAll` fails;
- even if it were caught (as `deploy-setup-journey.spec.ts:183-186` does), `POST /api/projects {key:'JRN'}` would be
  refused (`UNIQUE (org_id, key)`, `apps/server/migrations/0004_projects.sql:18`), and the first test expects an empty
  Journeys page ("No journeys yet"), which the first pass has filled.

`runEmail()` does not help: its tag is fixed for the whole Playwright run, so repeats share it. Module-level constants
are not re-evaluated between repeats in the same worker (`workers: 1`), so the name must be made inside `beforeAll`.

### Options

| Option | Verdict |
| --- | --- |
| Reuse the user when it exists (catch) and a unique project key per pass | Rejected: the org would keep the earlier pass's journeys and instances, so "No journeys yet" and the list checks fail, and the key is limited to 10 of `[A-Z0-9]`. |
| Clean up before creating (delete the user, org, project, journeys) | Rejected: no delete path for users and orgs, deleting rows by hand breaks the event projections. |
| **A new owner (and so a new organization) per pass, under a unique name** | **Recommended.** The spec says it is standalone ("its own user, organization and project"); every assertion stays as it is. |

### Design (spec change only, `e2e/tests/journeys.spec.ts`)

```ts
import { randomUUID } from 'node:crypto';
...
// the same test login secret as the spec's JOURNEYER today; only email and name change per pass
let journeyer = { ...JOURNEYER_TODAY, email: '', name: '' };

test.beforeAll(async ({ browser }) => {
  // Each pass has an owner and organization of its own, so the spec can run again (--repeat-each, the same database).
  const run = randomUUID().slice(0, 8);
  journeyer = { ...journeyer, email: `journeys-${run}@e2e.test`, name: `E2E Journeys ${run}` };
  await inviteAndAccept(await apiAs(ADMIN.email, ADMIN[SECRET]), journeyer); // unchanged admin login
  api = await apiAs(journeyer.email, journeyer[SECRET]);
  ... // unchanged: the context, POST /api/projects { key: 'JRN', name: 'Lettings' }, the primary workflow
});

test.afterAll(async () => {
  await page?.context().close();
});
```

- In the sketch, `JOURNEYER_TODAY` stands for the spec's current constant and `[SECRET]` for its login field; keep
  the existing values and calls exactly as they are, only the email and name become per pass.
- The project key `JRN` stays (it is unique per organization and each pass has a new organization).
- The spec's module-level `JOURNEYER` constant stays only as the base for the per-pass identity (its fixed email is
  no longer used). `e2e/support/env.ts` has a different `JOURNEYER`
  (`journeyer@e2e.test`, used by `deploy-setup-journey.spec.ts`) that this spec does not import; leave it alone.
- No shared helper changes, so no other spec is affected.
- No assertion changes.

Checks: `pnpm -C e2e e2e:run --project=journeys --no-deps --repeat-each=2` and `--repeat-each=3`, plus one normal run
(`--project=journeys`). `--no-deps` is needed only for the repeat runs: the `auth` dependency (`auth.spec.ts`) invites
a fixed member and is not repeat-safe itself; journeys needs only the admin made by the global setup.

## Acceptance criteria mapping

| Criterion | Where |
| --- | --- |
| Server test file passes 20 runs in a row | 1b, 1c (no transient state is awaited; both close and claim races removed); "Checks after the change" |
| Also under CPU load | same; waits are condition waits with ≥ 30 s bounds |
| Retry really checked (`last_error`, pending or re-sent with more attempts) | 1b durable wait, then the explicit re-delivery of the same id with `attempts = first + 1` |
| Limit of ten really checked (`failed`, not handed out again) | 1b limit block: literal 10, `failed`, explicit `deliverPending` + barrier, frame count stays 2 |
| Offline test waits for its own command by path | 1c `waitFor` by path, then by id |
| Cause confirmed and described | Findings 1 and "Confirming the cause" (the experiment result goes into the PR) |
| journeys.spec.ts passes with `--repeat-each=2+` and once | Part 2 |
| No assertion removed without replacement; PR lists them | "Replaced assertions" table (journeys: none replaced) |
| Only test files changed | Only `apps/server/test/vault-write-commands.test.ts` and `e2e/tests/journeys.spec.ts` |

## Risks

- `r.received.indexOf(cmd)` relies on `waitFor` returning the stored frame object (it does: `received.slice().find`).
- The browser E2E may not be runnable on every workstation (Playwright Chromium); if it cannot run there, say so
  plainly rather than reporting it as passed.
