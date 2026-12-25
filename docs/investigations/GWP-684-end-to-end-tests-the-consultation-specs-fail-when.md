# GWP-684: consultation e2e specs fail when the test clock is moved ahead

## Question

Between 22:00 and 08:30 UTC the e2e global setup (`e2e/global-setup.ts`, `pinTestClock`) moves the server's test clock
forward to the next 10:00 UTC, up to about 12 hours. In the failing run (25 December, 07:00 UTC) it was 3 hours ahead.
`consultations.spec.ts:210`, `consultation-chain.spec.ts:201` (AC1) and `consultations-audit.spec.ts:198` then fail,
and 14 more tests in those serial files do not run. Why, and what is the smallest test-only fix?

## Findings

### How the helpers run

The specs start the helpers with `execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', <helper>, ...])`.
Each helper is its own Node process. It builds a server app with `createApp(loadConfig(), { background: false })` and
calls the server's own commands on the shared e2e database.

`createApp` uses `opts.clock ?? createClock()` (`apps/server/src/app.ts:483`), and that clock becomes `ctx.clock` and
the event store's clock. A new `createClock()` has offset 0, so in a helper process `ctx.clock.now()` is the machine's
real time. The running e2e server has its own clock, moved by `POST /api/test/clock` (`apps/server/src/app.ts:883-896`).
The route returns `{ now, offsetMs }` and needs no session, only the `origin` header (see `e2e/support/totp.ts`).

### What the server compares with its own clock

| Value written by a helper | Written with | Server check | Effect with the clock 3 h ahead |
|---|---|---|---|
| Consultation `opened_at` and `deadline_at` (`openConsultation`, `consultations.ts:201`, deadline = now + 20/30 min) | helper `ctx.clock` (real) | `consultations.ts:775-778`: `deadline_at <= ctx.clock.now()` ends it with `time_limit` | Ended at once. This is the reported failure (opened 06:59:57, deadline 07:29:57, ended 10:00:39). |
| Same through `consultAskRpc` (op `ask` in `consult-chain.ts`) | helper `ctx.clock` | same | Same. This is why `consultation-chain:201` and `consultations-audit:198` get "the consultation has ended". |
| Card `claimed_at`, `lease_expires_at = now() + 2 h` (`holdCard` in `consult-chain.ts`) | database `now()` (real) | `reaper.ts:179-206`: `lease_expires_at < ctx.clock.now()` releases the claim (`lease_expired`); `reaper.ts:210-224` compares `claimed_at` with the stage maximum | The claim is released on the next reaper tick, because the lease ended an hour before the server's "now". |
| Consult shift `started_at` (op `turn`) | database `now()` | `dispatcher/consultations.ts:181-196`: a consult shift with `started_at < now - CONSULT_SHIFT_MAX_MINUTES - slack` is ended `lost` and the round counts as missed | The turn shift is ended `lost` on the next dispatcher tick. The next fault after the deadline fault. |
| Card shift `started_at` (op `card-shift`) | database `now()` | No server check on a `running` card shift's `started_at` (the reaper's accept timeout only looks at `starting`) | Harmless, but set with server time anyway so every helper value is the same. |
| Turn / report / dispatch event times (`markConsultationDispatched`, `applyConsultReport`, `raiseQuestion`) | helper `ctx.clock` | Ordered and shown, and they feed the consultation state | They should match the server's times. Fixed by the same clock. |

`consultation-report.ts` reads no time. `unreportedConsultations` and `consultationReportLines` do not use a clock.
The card still asks every consultation helper to read the server time, so it gets the same clock (no behaviour change).

`consultations-paging.spec.ts` uses no helper. It inserts ended consultations directly (`status='ended'`, fixed
`opened_at`, `deadline_at = now()`), and the server never judges an ended consultation's deadline. It is not affected and
needs no change. It stays in the test plan because the AC names it.

### The "runner side" exception (keep as it is)

`storage.spec.ts:42` and `storage-direct.spec.ts:447` seal values with the real time on purpose: there the runner checks
expiry against the workstation's real clock. Rule: **a value the server judges takes the server clock; a value the runner
judges takes the real clock.** All the consultation values above are judged by the server. The consult shift's
deadline, which the server sends on to the runner, moves later on the real clock (server time + 30 min), never earlier,
so the runner side cannot fail because of this fix.

### Audit of e2e/support (requirement 4)

| Helper | Time use | Server compares it with its test clock? | Change |
|---|---|---|---|
| `open-consultation.ts` | `openConsultation` through `ctx.clock` | yes (deadline) | **yes**: server clock |
| `consult-chain.ts` | `ctx.clock` (ask, raise, turn, report) and SQL `now()` in `holdCard`, `card-shift` and `turn` | yes (deadline, lease, consult shift `started_at`) | **yes**: server clock for the app, and the server time as a parameter instead of `now()` |
| `consultation-report.ts` | none | no | **yes**, for consistency only: server clock in `createApp` (AC5) |
| `totp.ts` | `freshTotp` already takes `now` from `POST /api/test/clock` (`advanceMs: 31_000`); every caller in e2e uses `freshTotp`, never `totpAt` directly | yes | no (already correct) |
| `provision-ceo.ts` | `createClock()` for `migrateCeoBuiltin`: `graduatedAt`, `data_migrations.completed_at`, event times | no (creation times only, no deadline or expiry) | no |
| `db.ts` (`waitFor`), `runner.ts:237`, `mail.ts:105`, `ci-script-host.ts:49` | `Date.now()` for local polling timeouts | no (never written to server data) | no |
| `api.ts`, `seed.ts`, `vault.ts`, `outside-session.ts`, `guide.ts`, `ui.ts`, `step-up.ts`, `passkey.ts`, `journey-containers.ts`, `test-services.ts`, `tls-proxy.ts`, `preflight.ts`, `summary.ts`, `ci-script.ts`, `env.ts`, `hosts-preload.mjs` | no clock reads (checked with grep for `now()`, `Date.now`, `new Date(` and `interval '`) | n/a | no |

Outside `e2e/support`, for reference only (out of scope): `e2e/combined/support/p3-patch-helper.ts` and
`e2e/video/ceo-act.ts` also call `createApp` with a real clock. The combined and video runs have their own setups, and
nothing in this card's specs runs them. `consultation-chain.spec.ts:463` sets `ended_at=now()` on shifts it ends itself.
Nothing compares that value with the server clock, and specs are out of scope.

## Options

1. **Shared server-clock helper; the helper process runs on the server's offset (recommended).** One function reads
   `POST /api/test/clock {advanceMs: 0}` once per helper process. It returns a `Clock` (`createClock()` +
   `setOffset(offsetMs)`), which the helper passes as `createApp(..., { clock })`. Every server command the helper calls
   (`openConsultation`, `consultAskRpc`, `raiseQuestion`, `markConsultationDispatched`, `applyConsultReport`) and the
   event store then use the server's time, with no change to their inputs. The SQL in `consult-chain.ts` takes
   `app.ctx.clock.now()` as a parameter instead of `now()`. Daytime: offset 0, so the result is the same as today.
2. Pass the server `now` into each command. The commands do not take a time argument, so this would need product changes.
   Rejected.
3. Move the clock back or narrow the pin window. Forbidden by the card, and the clock only moves forward. Rejected.
4. Longer limits or skips. Forbidden. Rejected.

Why `offsetMs` and not `now`: the server and the helper run on the same machine (the helper reaches the same local
database and `BASE_URL` on localhost), so `Date.now() + offsetMs` is exactly the server's clock, with no request delay,
and it stays in step for the whole life of the helper process.

## Design

### New file `e2e/support/server-clock.ts`

```ts
import { type Clock, createClock } from '../../apps/server/src/clock.ts';
import { BASE_URL } from './env.ts';

/**
 * The running e2e server's test clock. Global setup may pin it hours ahead (a run between 22:00 and 08:30 UTC), so a
 * helper process that writes a time the server judges (a deadline, a lease, a shift start) must use this, not the
 * machine clock. `advanceMs: 0` moves nothing. Values the runner judges take the real clock (see storage.spec.ts).
 */
export async function serverTime(baseUrl = BASE_URL): Promise<{ now: Date; offsetMs: number }> {
  const r = await fetch(`${baseUrl}/api/test/clock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ advanceMs: 0 }),
  });
  if (!r.ok) throw new Error(`could not read the server's test clock: ${r.status}`);
  const b = (await r.json()) as { now: string; offsetMs: number };
  return { now: new Date(b.now), offsetMs: b.offsetMs };
}

/** Now on the server's clock. */
export const serverNow = async (baseUrl = BASE_URL): Promise<Date> => (await serverTime(baseUrl)).now;

/** A clock for a helper process that keeps step with the server's test clock (pass it to createApp). */
export async function serverClock(baseUrl = BASE_URL): Promise<Clock> {
  const { offsetMs } = await serverTime(baseUrl);
  const clock = createClock();
  clock.setOffset(offsetMs);
  return clock;
}
```

Follow `totp.ts` for the request shape. Throw on a non-OK response: a silent fallback to offset 0 would bring the flaky
failure back without notice. The endpoint is always on in the e2e server (`AOM_TEST_CLOCK: 'true'` in both global setups).

### `e2e/support/open-consultation.ts`

```ts
import { serverClock } from './server-clock.ts';
const input = JSON.parse(process.argv[2] ?? '{}');
const app = await createApp(loadConfig(), { background: false, clock: await serverClock() });
```

### `e2e/support/consult-chain.ts`

- Same `createApp(..., { clock: await serverClock() })`. **Read the clock at the top of the process, before any SQL.**
  The clock route also runs the reaper, scheduler and dispatcher (`app.ts:889-894`). Calling it after `holdCard` could
  let the sweeper release the claim that was just set, which is the race the `holdCard` comment describes.
- `holdCard`: `claimed_at=$3, lease_expires_at=$3::timestamptz + interval '2 hours'` with `$3 = app.ctx.clock.now()`.
  The 2-hour lease stays the same length.
- `card-shift` and `turn` INSERTs: `started_at` = a parameter `app.ctx.clock.now()` instead of `now()`.
- Leave `ended_at=NULL` and the rest as they are. Update the header comment with one line about the server clock.

### `e2e/support/consultation-report.ts`

`createApp(loadConfig(), { background: false, clock: await serverClock() })`. Nothing else changes.

### Unit test (recommended): `e2e/support/server-clock.test.ts`

Write it with `node:test`, like the other `support/*.test.ts` (`pnpm -C e2e test:unit`). Start a local `http` server on
port 0 that answers `POST /api/test/clock` with `{ now, offsetMs: 10_800_000 }` and records the request. Check that:
`serverClock(url).now()` is within a few seconds of `Date.now() + 3 h`; the body sent is `{"advanceMs":0}` with the
origin header; offset 0 gives the real time; a 404 throws.

### Specs

No spec changes are needed: the four specs call the helpers through `execFileSync`. Do not touch
`e2e/global-setup.ts`, `e2e/combined/**`, the storage specs or any limit.

## Acceptance criteria mapping

| AC | Covered by |
|---|---|
| Four specs pass with the clock 3 h ahead | Deadlines (open, ask), lease and consult shift start now use server time, so nothing expires at once. Paging was never affected. |
| Same specs pass with the clock not moved | Offset 0, so `serverClock()` equals `createClock()` and the SQL parameter equals `now()` within milliseconds. |
| `:210` gets its shift; `:201` and `:198` turns accepted; the 14 tests run | Deadline (`open-consultation.ts`, `ask`) and turn shift start (`turn`) fixes. |
| Database: opened-at and deadline on the server clock, no `time_limit` | `ConsultationOpened.at` and `limits.deadlineAt` come from the server-clock `ctx.clock`. Check with `SELECT opened_at, deadline_at, end_reason FROM consultations` after a clock-ahead run (`opened_at` ≈ the server's `now`, `deadline_at` 20/30 min later). |
| Helpers read the server time with `advanceMs: 0`; audit in the thread | `server-clock.ts` used by all three helpers. The audit table above goes in the card thread. |
| e2e-only diff, no limits, no skips | All changes are under `e2e/support/`. |

## Test plan for the build/test stage

1. Clock ahead: run `consultations`, `consultation-chain`, `consultations-audit` and `consultations-paging` in the
   22:00-08:30 UTC window, or with the clock forced ahead. There is no env switch that forces the pin
   (`AOM_E2E_NO_PIN=1` only turns it off). Run inside the window, or for a local check only make the hour condition in
   `pinTestClock` always true in an uncommitted copy and revert it after. Check that the offset is about 3 hours or more
   with a manual `POST /api/test/clock {advanceMs:0}`.
2. The same four specs with `AOM_E2E_NO_PIN=1` (clock not moved).
3. Database check after run 1 (query above), and no consultation from these specs has `end_reason='time_limit'`.
4. Regression: `storage.spec.ts` and `storage-direct.spec.ts` in both modes (not affected, since they do not use these
   helpers), and `pnpm -C e2e test:unit` for the new unit test.

## Risks

- **The clock route has side effects.** With `advanceMs: 0` it still runs the reaper, scheduler, maintenance, tickers
  and signals once, and triggers the dispatcher. These also run on their own tick at the same server time, so only the
  timing changes. Read the clock first in each helper process, before it writes anything.
- **An extra HTTP call per helper call:** about 10-50 ms against a `pnpm exec tsx` start of a few seconds. Not significant.
- **Merge overlap:** GWP-644 may change `consultations.spec.ts` or the consultation helpers. Re-check on merge. This card
  does not change any spec.
- **The runner side:** a deadline sent to the runner is later on its real clock, never earlier. Safe.
