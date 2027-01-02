# GWP-734: Show the wait for a free shift on the DevOps panel, the card page and in `aom question --wait`

## Question

GWP-728 stores `wait_reason` / `wait_since` on `devops_requests` and `desk_items` and shows the wait in card facts, the
DevOps queue sentences and the board's Blocked notice. Three places still do not show it: the web DevOps panel (only a
`queued` badge), the card page (its DevOps requests and its blocker list) and `aom question --wait`. How do we show the
same wait there, with one shared wording, without changing dispatch and while keeping old servers and old runners
working?

## Findings

1. **Web DevOps panel.** `apps/web/src/components/DevOpsPanel.tsx` `RequestRow` (line 321) renders
   `<Badge tone={TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>` then the summary and
   `requestedBy · cardRef · formatDateTime(createdAt)`. Data: `useDevOpsRequests` (apps/web/src/api/queries/devops.ts
   19), validated with `DevOpsRequestsResponseSchema` from `packages/shared/src/api/devops.ts`, refetched every 5 s.
2. **Card page, DevOps requests.** `apps/web/src/components/devops/CardDevOpsRequests.tsx` lists the card's requests
   (including the one the card is parked on: `listDevOpsRequests` matches `cards.parked_request_id`), same badge, same
   query, same 5 s refetch. This is where a "blocking DevOps request" shows on the card page.
3. **Card page, agent questions.** `apps/web/src/pages/CardDetail.tsx` 493-512 renders `data.blockers` as the
   "Waiting for your answer / Blocked by <title>" callout. The data is `blockers` in the card detail query,
   `apps/server/src/queries/cards.ts` 466-477 (`card_blockers JOIN desk_items`, `status='open' OR keep_blocked_until`),
   schema `packages/shared/src/api/cards.ts` 361 (`{ deskItemId, title, keepBlockedUntil? }`). A question routed to an
   agent that blocks the card is one of these entries. This answers the planner's open point.
4. **Server DTO.** `toRequestDto` (apps/server/src/commands/devops.ts 700) maps a `REQUEST_SQL` row (`SELECT r.*`), so
   GWP-728's new columns are already in the row; only the mapping and the schema need the field. Callers:
   `listDevOpsRequests` (790) and `getDevOpsRequest` (812) only.
5. **`question.status`.** `questionStatus` (apps/server/src/commands/question-flow.ts 562) has the interface
   `QuestionStatus` (547). It is sent as plain JSON by `RunnerHandlers.rpc` (runner-gateway/handlers.ts 2349); there is
   no zod wire schema for it. `QuestionStatus` in `packages/shared/src/discovery/index.ts` is an unrelated enum of
   discovery questions: do not touch it. Two "open" paths exist: (a) a desk question (`desk_items`, `routed_to`), and
   (b) no desk item but a DevOps request filed by the shift (environment question routed to the DevOps engineer):
   `state: 'open'` while the request is open.
6. **Runner.** `apps/runner/src/aom/aom-cli.ts` `QuestionStatusReply` (568) and `questionWait` (713-779): prints
   "Question sent. Waiting for the answer ..." once, then polls every `QUESTION_WAIT.pollSeconds` and prints nothing
   until answered / parked / converted. The reply is cast, not validated, so an extra field is ignored by an old runner
   and a missing field is `undefined` in a new runner.
7. **Wording today.** `BaWaitNotice` ("BA task waits for a free shift since HH:MM"), `CardDetail` `card-ba-wait`
   callout, and `Phase.tsx` 418 (" (waits for a free shift since HH:MM)") all hard-code the phrase. GWP-728 (design
   report on its branch) adds to `BlockedReasonNotice` the summary
   `Blocked: ${title}${more} (waits for a free shift since ${formatClockTime(since)})` and the detail
   "The question is with an agent whose workstation is at its shift limit. It starts when a shift is free there.", and a
   server-only agent text in `apps/server/src/dispatcher/shift-wait.ts` (`... waits for a free shift on workstation
   "X", which is at its shift limit (waiting N minutes, since HH:MM UTC)`). None of it is in packages/shared.
8. **Shape GWP-728 uses on the wire.** `BlockedReasonSchema` gets `wait: BaWaitSchema.optional()` where
   `BaWaitSchema = { reason: 'shift_limit', since: IsoTime }` (packages/shared/src/api/board.ts 49). The BA phase task
   DTO uses flat `waitReason` / `waitSince` (api/phases.ts 243). The board/card pattern (`BaWaitSchema`) is the one the
   web already renders with `formatClockTime(wait.since)`.
9. **Tests that exist.** Web: `board-notices.test.tsx`, `card-devops-no-longer-needed.test.tsx` (renders
   `CardDevOpsRequests` with an MSW handler), `hygiene.test.tsx` / `verify-rights.test.tsx` (render `DevOpsPanel`),
   `card-detail-business.test.tsx`. Server: `question-flow.test.ts` ("waiting inside the shift and card affinity", 663),
   GWP-728's new `shift-limit-waits.test.ts`. Runner: `aom-cli-question.test.ts` (`setup(statuses)`: an IPC server whose
   `question.status` replies come from a list, the last one repeats; `describe('aom question --wait')` 191).
10. **E2E.** `desk.spec.ts:128` reads the `card-blockers` callout and `devops-cancel.spec.ts:497` a `card-devops-<id>`
    entry. Neither runs with a full workstation, so nothing they assert changes (the text only appears with a stored
    wait). No spec change needed.

## Options

| | Idea | Pros | Cons |
|---|---|---|---|
| **A** | **Nested `wait?: { reason: 'shift_limit', since }` (= `BaWaitSchema`) on the DevOps request DTO, on each card blocker and on `QuestionStatus`; one shared wording module; one small web component** | Same shape GWP-728 puts on `BlockedReason`, so board, card page and panel render through one component; one optional key per payload (absent = today) | `QuestionStatus` gets a nested object instead of two flat keys (still "optional fields") |
| B | Flat `waitReason` / `waitSince` everywhere (phase-task pattern) | Matches `api/phases.ts` | Two keys that must be set together; differs from GWP-728's `BlockedReason.wait`, so the web needs two render paths |
| C | Web computes the wait from card facts text | No API change | Parses prose; fails AC3 (fields on the API); runner cannot use it |

## Recommendation: option A

### 1. Shared wording (packages/shared) — AC6

Add to `packages/shared/src/api/board.ts`, right after `BaWaitSchema` (that file is exported through `api/index.ts`
and is already imported by web and server; `BaWaitSchema` becomes "the shared wait shape" — widen its doc comment):

```ts
/** The phrase of a wait for a free shift: the same on the board, the card page, the DevOps panel and `aom question --wait`. */
export const FREE_SHIFT_WAIT = 'waits for a free shift';
/** "waits for a free shift since 14:05" (`clock`: the time already formatted for the reader). */
export const freeShiftWaitSince = (clock: string): string => `${FREE_SHIFT_WAIT} since ${clock}`;
/** Why a question routed to an agent waits (the board's Blocked notice detail, GWP-728). */
export const FREE_SHIFT_WAIT_QUESTION_DETAIL =
  'The question is with an agent whose workstation is at its shift limit. It starts when a shift is free there.';
/** The wait to show, or null: only a `shift_limit` wait with a valid time counts. */
export function freeShiftWaitOf(w: { reason?: string | null; since?: string | null } | null | undefined): { reason: 'shift_limit'; since: string } | null
```

Then make every existing user take the text from there (no visible change, the strings are identical):

- `BlockedReasonNotice` (GWP-728's summary suffix and detail) → `` ` (${freeShiftWaitSince(formatClockTime(since))})` ``
  and `FREE_SHIFT_WAIT_QUESTION_DETAIL`.
- `BaWaitNotice` → `` `BA task ${freeShiftWaitSince(formatClockTime(wait.since))}` ``.
- `CardDetail` `card-ba-wait` callout and `Phase.tsx` 418 → the same helper.
- GWP-728's server `freeShiftWaitText` (dispatcher/shift-wait.ts) → build its phrase from `FREE_SHIFT_WAIT`
  (text unchanged, so GWP-728's tests stay green). Optional but recommended: one import, one literal replaced.

The time formatting stays per reader: web `formatClockTime` (viewer's local time, as the board does), runner
`HH:MM UTC` (agents read it; the server's agent texts use UTC too).

### 2. Wire types (packages/shared) — AC3

- `packages/shared/src/api/devops.ts` `DevOpsRequestDtoSchema`: add, after `held`:
  ```ts
  /** Queued and next to start, but its workstation is at its shift limit (GWP-728), and since when. Absent otherwise. */
  wait: BaWaitSchema.optional(),
  ```
  (import `BaWaitSchema` from `./board.ts`; check for an import cycle — board.ts imports only common/zod today.)
- `packages/shared/src/api/cards.ts` blockers item: add `wait: BaWaitSchema.optional()` (already imports
  `BaWaitSchema`).
- No shared schema for `question.status` exists; keep it that way (the server interface and the runner reply type are
  the contract). Do not add `.strict()` anywhere: the fields stay additive.

### 3. Server — AC3, AC5, AC7

All read-only, no SQL write, no dispatcher file touched.

**`apps/server/src/commands/devops.ts` `toRequestDto`**: after `held,` add

```ts
...(r.status === 'queued' && r.wait_reason === 'shift_limit' && r.wait_since
  ? { wait: { reason: 'shift_limit' as const, since: iso(r.wait_since) as string } }
  : {}),
```

Leave the key out otherwise (absent, not null) so every existing `toEqual` on the DTO stays green. No registry check:
GWP-728's reconcile clears a stale reason within one dispatcher pass, and the board's Blocked notice does not check the
registry either (same behaviour in all web places). `listDevOpsRequests` / `getDevOpsRequest` need no change
(`r.*` carries the columns).

**`apps/server/src/queries/cards.ts` card detail `blockers`**: select `d.status, d.routed_to, d.wait_reason,
d.wait_since` too and add `wait` under the same condition GWP-728 uses for `blockedReason.wait` in `boardNotices`:
`status='open' AND routed_to='agent' AND wait_reason='shift_limit' AND wait_since IS NOT NULL`. Put that condition in
one small function in queries/cards.ts (e.g. `questionWaitOf(row): BaWait | undefined`) and use it from both
`boardNotices` and the blockers mapping, so card page and board cannot disagree. If GWP-728 inlined the condition,
extract it (no behaviour change).

**`apps/server/src/commands/question-flow.ts`**:

```ts
export interface QuestionStatus {
  ...existing fields unchanged...
  /** The question (or the DevOps request it became) waits for a free shift (GWP-728), since when. Absent otherwise. */
  wait?: { reason: 'shift_limit'; since: string };
}
```

- Desk-question path (the final `return` at 616-621): add `wait` when `it.status === 'open' && it.routed_to ===
  'agent' && it.wait_reason === 'shift_limit' && it.wait_since` (use the same `questionWaitOf` helper, exported from
  queries/cards.ts; commands importing from `../queries/` is an existing pattern, e.g. commands/desk.ts). The row is
  `SELECT *`, so the columns are there.
- DevOps-request path (585-600): select `status, result_summary, wait_reason, wait_since`; on the `state: 'open'`
  return add `wait` when `status === 'queued' && wait_reason === 'shift_limit' && wait_since`.
- `answered`, `parked`, `unattended` (routed to the manager), `none`: never `wait`.

### 4. Web — AC1, AC2, AC5

New small component `apps/web/src/components/FreeShiftWait.tsx`:

```tsx
/** "waits for a free shift since 14:05", shown next to a status (DevOps request) or a blocker title (question). */
export function FreeShiftWait({ wait, testId }: { wait: BaWait | undefined | null; testId: string }) {
  if (!wait) return null;
  return <span className="text-xs text-subtle" data-testid={testId}>{freeShiftWaitSince(formatClockTime(wait.since))}</span>;
}
```

- `DevOpsPanel.tsx` `RequestRow`: right after the badge, `{r.status === 'queued' && <FreeShiftWait wait={r.wait}
  testId="devops-free-shift-wait" />}`. Without `wait` nothing renders (the row is as today).
- `CardDevOpsRequests.tsx`: the same after its badge, `testId={`card-devops-wait-${r.id}`}`.
- `CardDetail.tsx` blockers callout: after each blocker's `<Link>`, `{b.wait && <> (<FreeShiftWait ... testId=
  {`card-blocker-wait-${b.deskItemId}`} />)</>}` — rendered inline as " (waits for a free shift since 14:05)", the same
  suffix as the board's Blocked notice. Keep the callout title and the closing sentence unchanged (requirement: without
  a reason the entry looks as today; with one, only the suffix is added). Do not try to change "Answer it on the desk"
  for agent-routed questions: out of scope.
- The text goes away by itself (AC5): both queries refetch every 5 s and the card detail query refreshes as it does
  today; when GWP-728 clears `wait_reason` the key is absent and the component renders nothing.

### 5. Runner — AC4, AC5

`apps/runner/src/aom/aom-cli.ts` (after GWP-730 has landed; it reorganises arg checks in this file but not
`questionWait`'s loop body):

```ts
interface QuestionStatusReply {
  ...existing...
  /** Newer servers: the question waits for a free shift (GWP-728). Older servers never send it. */
  wait?: { reason?: string; since?: string };
}
```

In `questionWait`, before the loop: `let shownWait: string | null = null;`. Inside the loop, after the `none` check and
before `unattended` / the time check:

```ts
const w = s.state === 'open' ? freeShiftWaitOf(s.wait) : null;   // shared: shift_limit + parseable since, else null
const key = w ? `${w.reason}|${w.since}` : null;
if (w && key !== shownWait)
  ctx.io.out(`The question ${freeShiftWaitSince(utcClock(w.since))}. ${FREE_SHIFT_WAIT_QUESTION_DETAIL}\n`);
shownWait = key;
```

with `utcClock(iso) = `${new Date(iso).toISOString().slice(11, 16)} UTC``(a local helper, or next to the wording in
shared if the builder prefers). Rules this gives:

- printed once on first appearance; not again while reason and since stay the same (no flood);
- printed again when it changes (a new `since`, i.e. a new wait after one ended, or another reason in future);
- when the wait ends nothing more is printed and the next line is today's (answer / parked / converted);
- no `wait` (older server, or no reason): no line at all → output byte-identical to today.

Older runner + newer server: the extra key is ignored (cast, never validated). Newer runner + older server: `s.wait`
is `undefined`.

### 6. What does not change — AC7

No change to `apps/server/src/dispatcher/**` (except, optionally, the one-literal wording import in GWP-728's
shift-wait.ts), `runner-gateway/shift-limit.ts`, `waiting-work.ts`, projections, migrations, queue ORDER BY or the
reserved-shift logic. Only read mappings, schemas, UI and CLI output.

## Files to change

| Area | File | Change |
|---|---|---|
| Shared | `packages/shared/src/api/board.ts` | `FREE_SHIFT_WAIT`, `freeShiftWaitSince`, `FREE_SHIFT_WAIT_QUESTION_DETAIL`, `freeShiftWaitOf`; doc of `BaWaitSchema` |
| Shared | `packages/shared/src/api/devops.ts` | `wait: BaWaitSchema.optional()` |
| Shared | `packages/shared/src/api/cards.ts` | blockers item `wait: BaWaitSchema.optional()` |
| Server | `apps/server/src/commands/devops.ts` | `toRequestDto` `wait` |
| Server | `apps/server/src/queries/cards.ts` | `questionWaitOf`; blockers select + `wait`; `boardNotices` uses the helper |
| Server | `apps/server/src/commands/question-flow.ts` | `QuestionStatus.wait`, both open paths |
| Server (opt.) | `apps/server/src/dispatcher/shift-wait.ts` (GWP-728) | phrase from `FREE_SHIFT_WAIT` |
| Web | `apps/web/src/components/FreeShiftWait.tsx` (new) | the component |
| Web | `DevOpsPanel.tsx`, `devops/CardDevOpsRequests.tsx`, `pages/CardDetail.tsx` | render it |
| Web | `BoardCardNotices.tsx`, `pages/Phase.tsx`, `CardDetail.tsx` (`card-ba-wait`) | take the phrase from shared (same text) |
| Runner | `apps/runner/src/aom/aom-cli.ts` | `QuestionStatusReply.wait`, print once / on change |
| Docs | `docs/RUNNER.md` (the `aom question --wait` paragraph, if it describes the output) | one sentence: it says when the question waits for a free shift |

About 150-200 changed lines with tests; not a large card.

## Risks and traps

- **Absent, not null.** Older tests compare whole DTOs with `toEqual`; add the `wait` key only when there is a wait.
- **Byte-identical runner output** without `wait`: no new blank line, no change to the existing lines. Test it with an
  exact `toBe` on the collected stdout against the same status list without `wait`.
- **Only `state: 'open'` prints.** An `unattended` status must never print the wait (it converts at once).
- **Invalid `since`** from a server (empty, unparseable): `freeShiftWaitOf` returns null; never print "Invalid Date".
- **Same text in every place**: the web strings must come from `freeShiftWaitSince`, never a copied literal; the
  wording test (below) imports the shared function and checks each rendered text equals it.
- **Do not confuse** `QuestionStatus` in `packages/shared/src/discovery` (discovery enum) with the `question.status` reply.
- **GWP-730** owns the arity table in aom-cli.ts; this card adds no command, flag or loose word, so the table needs no
  entry. Merge after it to avoid conflicts.
- **Import cycle** `api/devops.ts` → `api/board.ts`: board.ts must not import devops.ts (it does not today).

## Assumptions about unlanded dependencies

1. GWP-728 adds `wait_reason text` and `wait_since timestamptz` on `devops_requests` and `desk_items`, value
   `'shift_limit'`, set only while the request is `queued` / the question is `open` and routed to an agent, and clears
   them on every status change. If the names or values differ, only the three server conditions change.
2. GWP-728 adds `BlockedReasonSchema.wait = BaWaitSchema.optional()` and the `BlockedReasonNotice` texts quoted in
   finding 7 (summary suffix ` (waits for a free shift since HH:MM)` and the detail sentence). If its final wording
   differs, the shared constants take GWP-728's final text (the card says "same as the board"), and the tests follow.
3. GWP-728 puts its agent text in `apps/server/src/dispatcher/shift-wait.ts`. If it is elsewhere, the optional
   one-literal change moves with it, or is skipped.
4. GWP-730 does not change `questionWait`'s loop or `QuestionStatusReply`; it only adds the loose-word table. If it
   does reshape `questionWait`, the print block goes in the same place in the new loop (after the terminal states,
   before the conversion checks).
5. GWP-728 does not already expose the wait on the DevOps request DTO, the card blockers or `question.status` (its
   design lists these three as out of scope). If it does, reuse its field and skip that part here.

## Acceptance criteria mapped to design and tests

| AC | Design | Test |
|---|---|---|
| 1 DevOps panel: queued + wait → text and time next to the badge; without → badge only | §4 `FreeShiftWait` in `RequestRow` | web: new `apps/web/src/test/free-shift-wait.test.tsx` renders `DevOpsPanel` (MSW, as hygiene.test.tsx) with two queued requests, one with `wait` → `devops-free-shift-wait` has `freeShiftWaitSince(formatClockTime(since))` inside that row, the other row has no such element |
| 2 Card page: DevOps request and agent question with wait show it; without unchanged | §4 `CardDevOpsRequests`, `CardDetail` blockers; §3 blockers `wait` | web: `CardDevOpsRequests` with/without `wait` (MSW, as card-devops-no-longer-needed.test.tsx); `CardDetail` (as card-detail-business.test.tsx) with two blockers, one with `wait` → suffix only on that one, the callout text otherwise equal to today's. Server: card detail of a card blocked by an agent-routed question with a stored wait → blocker has `wait`; manager-routed / no wait → no key |
| 3 API returns optional fields; existing unchanged | §2, §3 | server: in GWP-728's `shift-limit-waits.test.ts` fixture (or devops-queue tests): `listDevOpsRequests` and `getDevOpsRequest` include `wait: { reason: 'shift_limit', since }` for a recorded wait, no `wait` key without; all other fields equal (`toMatchObject` on the old fields + `not.toHaveProperty('wait')`). `questionStatus` for an open agent-routed question with a wait → `wait`; without → identical object to today; DevOps-request path the same |
| 4 runner prints once, again on change; old server identical; old runner fine | §5 | runner `aom-cli-question.test.ts`: (a) statuses without `wait` then answered → stdout `toBe` the exact today string; (b) three open statuses with the same `wait` then answered → the wait line appears exactly once; (c) `wait` with since A, then since B → printed twice; (d) `wait`, then open without `wait`, then answered → one wait line, then the answer, nothing stale; (e) `unattended` with a `wait` key → no wait line. Old runner: the server test asserts only additive keys (existing fields unchanged) |
| 5 text disappears when the wait ends | §3 key absent when cleared; §4 refetch; §5 no print | web: re-render `CardDevOpsRequests` / `CardDetail` with the same data minus `wait` (MSW handler switched, wait for refetch or rerender) → element gone. Server: after GWP-728 clears (start the shift / answer) the DTO and status have no `wait`. Runner: case (d) |
| 6 same wording, one shared definition | §1 | shared test (`packages/shared/test/`): `freeShiftWaitSince('14:05') === 'waits for a free shift since 14:05'`, `freeShiftWaitOf` cases. Web wording test: `BlockedReasonNotice` with `wait`, `FreeShiftWait`, `BaWaitNotice` each contain `freeShiftWaitSince(formatClockTime(since))`; runner test (b) asserts the line contains `freeShiftWaitSince('HH:MM UTC')` built from the shared function |
| 7 order unchanged | §6 no dispatch code touched | existing `dispatcher-order.test.ts`, `waiting-work-reserve.test.ts`, `devops-queue.test.ts`, GWP-728's `shift-limit-waits.test.ts` pass unchanged; review: `git diff --stat` shows nothing under `apps/server/src/dispatcher/` except the optional shift-wait.ts literal |
| 8 tests, type check, lint | | web, server (needs the test Postgres), runner and shared unit suites for the touched tests; `pnpm -r typecheck` (or tsc per package) and biome over the repo |

Manual check (dev environment, not in this card's test run): queue a DevOps request while the workstation is at its
shift limit, see the text on the DevOps panel and the card page, run `aom question --wait` on a waiting question, free
a shift and confirm the text disappears and the dispatch order is the same.
