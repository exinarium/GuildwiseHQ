# GWP-708: the e2e append-events helper uses the server's test clock

## Question

`e2e/support/append-events.ts` builds its own server app with `createApp(loadConfig(), { background: false })`, so it
runs on the machine clock. Between 22:00 and 08:30 UTC the e2e global setup (`pinTestClock`, `e2e/global-setup.ts:95`)
moves the server's test clock ahead to the next 10:00 UTC (up to about 12 hours). What does the helper write with the
wrong clock, which specs use it, and what is the smallest test-only fix? GWP-684 fixed the same fault in the
consultation helpers (`docs/investigations/GWP-684-end-to-end-tests-the-consultation-specs-fail-when.md`).

## Findings

### Who uses the helper

`grep -rn append-events e2e/ tests/ playwright/` finds one user: `e2e/tests/owner-word.spec.ts` (the header comment on
line 15 and `appendEvents()` on lines 144-156, which runs
`pnpm --filter @aom/server exec tsx e2e/support/append-events.ts <file>`). No support helper imports it and no other
spec runs it. `appendEvents()` is called by `question()` (QuestionRaised) and `approval()` (DeskItemCreated), so every
test in the spec after `setup` goes through it.

### What the helper writes with its own clock

`createApp` uses `opts.clock ?? createClock()` and passes that clock to the event store and `ctx`. In the helper process
that is offset 0, the real time. With it the helper writes:

| Value | Where | Read by the server against its own (test) clock |
|---|---|---|
| `events.created_at` | `PgEventStore.append` (`pg-event-store.ts:114`, `this.clock.now()`) | Event times shown on the card thread and Desk history; `finalize.ts:495` and other `max(created_at)` reads. |
| `desk_items.created_at` (the projector copies the event time) | `projections/desk.ts` `QuestionRaised` / `DeskItemCreated` | The question clock (`ceo/question-clock.ts`): `askedAt = item.created_at`; at 3 h ahead a blocking question looks 3 h old, past the 5-minute nudge and the 12-minute guard. Desk order (`d.created_at ASC`, `queries/desk.ts:148/792`). Ada's snapshot `age=`. |
| The routing decision and hold deadlines | the routing interceptor (`ceo/routing.ts:41`, `now = ctx.clock.now()`): `ceoReachable(tx, orgId, now)`, `triage.deadline = now + 10 min`, involvement hold `now + 120 min` | The signals sweep releases holds whose deadline is before the server's now; with the clock 3 h or more ahead a held item is released on the next sweep. |

Under the default (hands-on) involvement that `owner-word.spec.ts` uses, `involvementRoute` returns `owner`, so the
questions and approvals are not held, and the question clock records the first action as `with_owner` at T0, which
stops the guard. So the night run is not known to fail today, but every Desk item the spec makes carries a time hours
before the server's "now", and any later change to routing, the question clock or desk ordering can turn it into a
night-only failure. This is the same class of fault GWP-684 fixed, and the fix is the same one line.

### Does the spec build times from the local clock?

No time the server stores or judges. `owner-word.spec.ts` uses `new Date().toISOString()` only for the `ts` of the
runner WebSocket frames (line 82), and `Date.now()` only for its local `next()` poll timeout (line 89). The runner
protocol `ts` is the workstation's clock, which is the real clock on purpose (GWP-684 rule: a value the server judges
takes the server clock; a value the runner judges takes the real clock). `rec.created_at` is only checked to be a Date.
Nothing to align in the spec (requirement 3 has no work).

### Other helpers still on the real clock (out of scope, for reference)

`e2e/support/provision-ceo.ts` (GWP-684 audit: creation times only, no deadline; kept as is), and
`e2e/combined/support/p3-patch-helper.ts`, `e2e/video/ceo-act.ts` (their own setups). Not changed by this card.

## Options

1. **Pass the server clock to `createApp` (recommended).** `createApp(loadConfig(), { background: false, clock: await
   serverClock() })`, exactly as `consult-chain.ts:27` does. The event store, the routing interceptor and every
   projector then write the server's time. Daytime: offset 0, same as today.
2. Stamp `at` in each event payload in the spec. Does not cover `events.created_at`, the interceptor or the projector.
   Rejected.
3. Change `pinTestClock` or skip at night. Forbidden by the card and by GWP-684. Rejected.

## Design

### `e2e/support/append-events.ts` (the only file changed)

```ts
import { readFileSync } from 'node:fs';
import { createApp } from '../../apps/server/src/app.ts';
import { loadConfig } from '../../apps/server/src/config.ts';
import type { AppendInput } from '../../apps/server/src/eventstore/types.ts';
import { type DomainEvent, DomainEventSchema } from '../../packages/shared/src/index.ts';
import { serverClock } from './server-clock.ts';
...
const inputs = JSON.parse(readFileSync(file, 'utf8')) as RawInput[];
const app = await createApp(loadConfig(), { background: false, clock: await serverClock() });
```

- Keep the import order Biome wants (the relative `./server-clock.ts` import last, as in `consult-chain.ts`).
- Read the clock before anything is written: `POST /api/test/clock` (`advanceMs: 0`) also runs the reaper, scheduler
  and dispatcher once. Putting `await serverClock()` in the `createApp` call does that.
- Add one sentence to the header comment: the app runs on the server's test clock (`server-clock.ts`), so the events and
  the Desk items made from them carry the server's time.
- `serverClock()` throws when the clock route does not answer OK; keep that (no silent fallback to offset 0).
- The spec already passes `process.env` to the child, so `BASE_URL` in `e2e/support/env.ts` resolves the same as for
  `consult-chain.ts`. No spec change.
- `e2e/support/server-clock.ts` is not changed. No second clock helper.

### No spec change, no product change

`owner-word.spec.ts` stays as it is (see "Does the spec build times from the local clock?"). Nothing under `apps/` or
`packages/` changes.

## Acceptance criteria mapping

| AC | Covered by |
|---|---|
| append-events.ts creates its app with `serverClock()` | The one-line change above. |
| owner-word passes with the server clock hours ahead | Desk item and event times, routing `now` and hold deadlines now equal the server's time; run in the 22:00-08:30 UTC window or with the pin forced (test plan step 2). |
| owner-word passes with the normal clock | Offset 0: `serverClock()` behaves as `createClock()`. Run with `AOM_E2E_NO_PIN=1`. |
| Every other spec that uses the helper, listed | None: owner-word.spec.ts is the only user (grep of `e2e/`, `tests/`, `playwright/`). List this on the card. |
| No product code changed | Diff is `e2e/support/append-events.ts` only. |

## Test plan (Test stage)

1. `pnpm -C e2e test:unit` (includes `support/server-clock.test.ts`).
2. Clock ahead: run `e2e/tests/owner-word.spec.ts` between 22:00 and 08:30 UTC, or force the pin for a local check only
   (make the hour condition in `pinTestClock` always true in an uncommitted copy, revert it after; there is no env
   switch that forces it). Confirm the offset with `POST /api/test/clock {"advanceMs":0}` (`offsetMs` of hours).
   After the run: `SELECT d.created_at, e.created_at FROM desk_items d JOIN events e ON e.stream_id = 'desk-' || d.id
   WHERE d.title LIKE '%which database%'` should show times near the server's now, not hours behind.
3. Normal clock: the same spec with `AOM_E2E_NO_PIN=1`.
4. Before the change, with the clock ahead, the same query shows `created_at` hours behind the server's now (the
   fault); the spec itself may still pass under the hands-on policy (see Findings). Note that on the card.

## Risks

- One extra HTTP call per `appendEvents()` call (tens of ms against a `pnpm exec tsx` start of seconds).
- The clock route runs the sweepers once with `advanceMs: 0`; they also run on their own tick, so only timing moves.
- If the e2e server is not reachable the helper now fails with "POST /api/test/clock answered ..." instead of appending:
  this is intended (the spec needs the server anyway).
