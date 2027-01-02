# GWP-595 Merge check 5/5: the board shows the merge check state of each card

Design report. Repository GuildwiseHQ, target branch `development`. Read-only display on top of the merge queue of
GWP-592.

**Revision 2 (assumption review after GWP-592 landed).** Section 9 lists what was checked against the landed code.
Assumptions A3, A5 and A6 held. A1, A2 and A4 did not hold as written. The changes are limited to the state names, the
SQL and the source of the results and the log (sections 4.1, 4.2, 4.3, 4.5, 5 and 8). The owner decisions in section 7
are unchanged, except that "could not run" is no longer a state of its own (7.6).

## 1. The question

The merge queue (GWP-592) tests every card on the newest working branch before it lands. The owner must see, on the
board and on the card, where each card is in that check:

- its place in the queue,
- running, with the time so far,
- green or red, with how long it took,
- for red: the failing tests and the log,
- for a failure that is not the card's fault: the fix card,
- updated live as the queue moves, with no page reload.

The display is read-only: no queue actions from the board.

## 2. Findings (code on `development`, with GWP-592 landed)

### 2.1 Board

- `GET /api/board` is `getBoard` in `apps/server/src/queries/cards.ts`. It returns one `BoardCard` per card
  (`packages/shared/src/api/board.ts`). Per-card extras (`designHeld`, `blockedReason`, `waitingOnYou`, `hygiene`,
  `budget`, `spend`, `workability`) are each loaded **once per board** in a batch keyed by card id, then spread onto the
  card as optional fields. A merge check state fits that pattern.
- `waitingFor` (cards.ts:821-836) is a chain of conditions that **falls through to `'bug'`**. GWP-592's projector
  `MergeCheckQueued` sets `status = 'waiting'`, `finalize_state = 'checking'` (`projections/merge-check.ts:36`). No
  branch of the chain tests `'checking'`, so today a queued card shows **"waiting on bug"**. This card adds a
  `merge_check` reason for `finalize_state = 'checking'` before that default.
- The tile is `CardTile` in `apps/web/src/components/BoardView.tsx`. The whole tile body is one `<Link>` to the card.
  Anything else that links (for example `waiting-on-link-*`) is rendered **under** the Link, as a separate row, because
  links cannot be nested. Status rows like this follow the `DesignHeldBadge` pattern (`components/DesignHeldBadge.tsx`).
  `MobileBoard.tsx` has its own copy of the waiting labels and badges.
- `useBoard` (`apps/web/src/api/queries/board.ts`) polls every 30 s, but that is not what keeps the board live (2.2).

### 2.2 Live updates already exist

- The browser holds one WebSocket (`apps/web/src/ws/socket.ts`). Every stored event the viewer may see arrives as
  `{type:'event'}`. `keysForEvent` (`apps/web/src/ws/invalidate.ts`) maps the event's **stream kind** to the TanStack
  query keys to refetch, batched over 120 ms.
- GWP-592 puts every `MergeCheck*` event on the **card** stream (`MergeCheckQueued`, `MergeCheckFailed`, the card's
  `FinalizeRequested`) or the **project** stream (batch, requeue, landing, lane events), always with
  `projectScope(orgId, projectId)` (`commands/merge-check-queue.ts`). Stream kind `card` invalidates `['board',
  projectId]` and `['card']`; kind `project` invalidates `['board']`, `['card']` and `['project']`. So the board and the
  card page already refetch on every queue move. **No change to `invalidate.ts` is needed**; a test proves it.

One thing the event stream does not cover is the running clock ("running 4m"). TanStack's structural sharing does not
re-render a board whose data did not change, so the badge needs its own 30-second tick while a check runs.

### 2.3 Card detail

- `getCardDetail` attaches `testing: await cardTesting(ctx, card, manage)`. `cardTesting` is in
  `apps/server/src/queries/testing.ts`, and its schema is `CardTestingSchema` in `packages/shared/src/api/testing.ts`
  ("additive on CardDetailResponse").
- `CardDetail.tsx` renders `FinalizePanel`, `SuiteResultsPanel` and `EvidencePanel` in the `shifts` section. A
  `?change=` URL parameter already renders a focused block (`ShownChange`) at the top of the page. That block works on
  phones too, where the sections are tabs.

### 2.4 The landed queue (GWP-592, migration `3071_merge_check_queue.sql`)

- `merge_check_entries`: **one row per time a card enters the queue** (`MergeCheckQueued`). A split, a moved base or a
  job that did not run puts the **same row** back to `queued` (`MergeCheckEntryRequeued`) and keeps its `position`. A
  red card goes back to Build; when it comes back it gets a new row.
  - Columns used here: `id, project_id, repo_id, branch, card_id, card_ref, status, position, batch_cap, batch_id,
    attempts, note, result, merge_commit, queued_at, started_at, finished_at`.
  - `status`: `queued | testing | green | landing | landed | red | withdrawn`.
  - `position` is the event sequence of `MergeCheckQueued`: the queue order. The index `merge_check_entries_lane
    (project_id, repo_id, branch, position)` covers open entries.
  - `started_at` is set at the **first** dispatch and kept across requeues (`COALESCE`). `batch_id` is the **latest**
    batch the entry was in. `batch_cap` is set when a red batch is split.
  - `result` (jsonb): on red `{ failing: SuiteFailing[], baseFailing: SuiteFailing[] }`; on landing `{ baseFailing,
    flaky }`. `SuiteFailing = { suite, failing: PostMergeFailingTest[] }`. **No fix-card id is stored.**
- `merge_check_batches`: one row per service job. `kind` is `cards | base | confirm` (`confirm`: the second run that
  confirms a failure before a card is sent back). `entry_ids`, `card_ids`, `status`, `base_sha`, `tested` (jsonb
  `MergeCheckTested`: base, merges, commit, tree), `suites` (jsonb `MergeCheckSuiteResult[]`: the post-merge suite result
  plus `outcome` `timed_out`, `files`, and `log`, the name of the full log **on the workstation's service**),
  `duration_ms`, `requested_at`, `started_at`, `finished_at`.
- `merge_check_lanes`: `paused`, `reason` per (project, repo, branch). A job that did not run or hit a limit requeues
  the entries and may pause the lane. There is **no "could not run" state on an entry**.
- Base failures ("not the card's fault") go through `reportBaseFailure` → `judgeSuite` (`commands/post-merge-bugs.ts`),
  which opens or updates the one fix card in `post_merge_suite_bugs (project_id, repo_id, suite_key = lower(btrim(suite)))`.
  The fix card is found with the join at post-merge-bugs.ts:299.
- Logs: the batch `suites[].outputTail` (≤ 8000 chars, masked by the runner) is stored on the server. The full log
  stays on the workstation's service. The rework note posted on the card as an evidence message
  (`reworkNote`, merge-check-queue.ts:1162) carries the failing tests, the output tail and up to 20 000 chars of log
  tail.
- Agent test runs (GWP-593) are in their own table `card_test_runs` and are never queue entries. Baseline jobs are
  `merge_check_batches` rows of kind `base` with no entries.
- A conflict withdraws the entry (`MergeCheckEntryWithdrawn`) and sends `FinalizeFailed`, which the existing finalize
  display already shows.

### 2.5 Overlaps

- GWP-594 edits `post-merge-suites.ts` and `finalize.ts`. This card does not touch them (revision 2 no longer exports
  `suitesOf`; see 4.2).
- GWP-613 adds a wait reason to card DTOs in `queries/cards.ts`. Both cards add optional fields, so the only conflict is
  textual, in the `byColumn.get(column)?.push({...})` object and the `waitingFor` chain. The second card to land merges
  by hand. No grouping is needed.

## 3. Options

### 3.1 Live update mechanism

| Option | For | Against |
|---|---|---|
| A. The existing WebSocket invalidation (event → refetch `board`/`card`) | Already built and tested. GWP-592's events are on the card and project streams with project scope. No new code. | None found |
| B. Shorter `refetchInterval` (for example 5 s) | Trivial | Load on every open board; still not "live"; against the codebase's pattern |
| C. A new socket message `mergecheck.changed` | Explicit | Duplicates A; more protocol surface |

**Recommendation: A.** Add a 30-second tick inside the badge, only while a check runs, so the clock moves.

### 3.2 Where the board state comes from

| Option | For | Against |
|---|---|---|
| A. One batched query per board in a new read module `queries/merge-check.ts` | Fits the per-board batch pattern. One place that knows the queue tables. | One more query per board load |
| B. Denormalised columns on `cards` | Cheapest to read | The place in the queue changes for every card on each dequeue (many writes); changes GWP-592's projector |

**Recommendation: A.** The place in the queue is computed at read time with `row_number()` over `position`, so a
dequeue costs no writes.

### 3.3 "Not the card's fault"

GWP-592 lands a card when its only failures also fail on the working branch without it. In queue terms that card is
**green**. Two options:

- a. A separate state `not_card_fault`. It reads like a failure, but the card lands.
- b. **Green with a note** (`fixCards`): "Merge check green · 2 tests also fail on development → GWP-640".

**Recommendation: b.** The verdict stays truthful: the card lands, so it is green. The note names the fix card, as the
acceptance criterion asks. A red card whose `result.baseFailing` is not empty shows red, plus the same note.

### 3.4 Where "red" links to

The board tile links to the card. Nested links are invalid, so the red row under the tile links to
`/cards/<id>?check=<entryId>`. That renders a focused **MergeCheckShown** block at the top of the card page, the same
pattern as `?change=`, so it also works with the phone tabs. The block lists the failing tests per suite (with their
messages) and has a "Show log" toggle per suite. The log is fetched lazily from a new read route. The fix card ref is
its own link in the row.

## 4. Design

### 4.1 Shared types: new `packages/shared/src/api/merge-check.ts` (exported from the barrel)

```ts
import { MergeCheckSuiteOutcomeSchema } from '../runs/merge-check.ts';

/**
 * Display state of a queue entry. Mapping from merge_check_entries.status:
 * queued → queued, testing → running, green | landing → landing, landed → passed, red → failed.
 * withdrawn entries are never shown.
 */
export const MergeCheckStateSchema = z.enum(['queued', 'running', 'landing', 'passed', 'failed']);

const CardLinkSchema = z.object({ id: z.uuid(), ref: z.string() });

/** What the board shows (BoardCard.mergeCheck). */
export const MergeCheckBriefSchema = z.object({
  checkId: z.uuid(),                       // merge_check_entries.id
  state: MergeCheckStateSchema,
  repoName: z.string(),
  branch: z.string(),
  /** queued: 1 = next to run; null otherwise. */
  place: z.number().int().min(1).nullable(),
  /** queued: how many wait on this repository and branch. */
  queueLength: z.number().int().min(1).nullable(),
  /** running: how many cards are tested together in the current job (1 = alone). */
  batchSize: z.number().int().min(1).nullable(),
  /** running or queued again: split = a red batch is being split (batch_cap set); confirm = second run of a failure. */
  retest: z.enum(['split', 'confirm']).nullable(),
  /** queued/running: the lane waits for DevOps or the owner (merge_check_lanes.paused); the reason. */
  paused: z.string().nullable(),
  /** The entry's last requeue note (for example why a job did not run); null when none. */
  note: z.string().nullable(),
  queuedAt: IsoTime,
  /** First time the entry was tested (kept across retests). */
  startedAt: IsoTime.nullable(),
  /** running: when the current job started (the clock counts from here). */
  runningSince: IsoTime.nullable(),
  finishedAt: IsoTime.nullable(),
  /** passed/failed/landing: from the first test to the verdict; null while queued or running. */
  durationMs: z.number().int().min(0).nullable(),
  /** failed: the failing tests that are this card's fault. */
  failingCount: z.number().int().min(0),
  /** Open fix cards of the suites in result.baseFailing (deduplicated); empty when none. */
  fixCards: z.array(CardLinkSchema).max(5),
});

/** One check on the card page (CardTesting.mergeChecks): the brief plus the result. */
export const MergeCheckDetailSchema = MergeCheckBriefSchema.extend({
  commit: z.string().nullable(),           // batch.tested.commit: the tested merge result
  baseCommit: z.string().nullable(),       // batch.tested.base ?? batch.base_sha
  mergeCommit: z.string().nullable(),      // entry.merge_commit once landed
  /** red: the other cards of the deciding job. */
  redWith: z.array(CardLinkSchema).max(8),
  suites: z.array(z.object({
    name: z.string(),
    outcome: MergeCheckSuiteOutcomeSchema,
    reason: z.string().nullable(),
    passed: z.number(), failed: z.number(), skipped: z.number(), durationMs: z.number(),
    failing: z.array(z.object({
      label: z.string(),                   // failingTestLabel
      message: z.string().nullable(),
      /** set: also fails without the card (in result.baseFailing); the open fix card of the suite. */
      base: z.object({ fixCard: CardLinkSchema.nullable() }).nullable(),
      known: z.string().nullable(),        // known environment-only failure (knownFailureOf)
      flaky: z.boolean(),                  // in result.flaky: failed once, passed on the confirm run
    })).max(20),
    hasLog: z.boolean(),                   // outputTail stored
  })),
  baseFailures: z.array(z.object({ suite: z.string(), label: z.string(), fixCard: CardLinkSchema.nullable() })).max(20),
});

/** GET /api/cards/:id/merge-checks/:checkId/log?suite=<name> */
export const MergeCheckLogQuerySchema = z.object({ suite: z.string().min(1).max(60) });
export const MergeCheckLogDtoSchema = z.object({
  checkId: z.uuid(), suite: z.string(), text: z.string(), truncated: z.boolean(),
});
```

Additions to existing schemas (all optional, so older clients and the MSW mocks still parse):

- `BoardCardSchema`: `mergeCheck: MergeCheckBriefSchema.optional()`, and `'merge_check'` added to the `waitingFor`
  enum.
- `CardTestingSchema`: `mergeChecks: z.array(MergeCheckDetailSchema).max(10).optional()`, newest first.

### 4.2 Server: new read module `apps/server/src/queries/merge-check.ts`

This is the **only** file that reads the queue tables for display.

```ts
/** The latest shown entry of each card (withdrawn entries skipped), as the board shows it. */
export async function mergeCheckBriefs(db: Queryable, projectId: string, cardIds: string[]):
  Promise<Map<string, MergeCheckBrief>>;

/** The card's last 10 entries with results, newest first (card detail). */
export async function mergeChecksOfCard(db: Queryable, card: Row): Promise<MergeCheckDetail[]>;

/** The stored output tail of one suite of the deciding job of one entry of this card; null when there is none. */
export async function mergeCheckLog(db: Queryable, cardId: string, checkId: string, suite: string):
  Promise<MergeCheckLogDto | null>;
```

The board query:

```sql
WITH latest AS (
  SELECT DISTINCT ON (e.card_id) e.*
    FROM merge_check_entries e
   WHERE e.project_id = $1 AND e.card_id = ANY($2::uuid[]) AND e.status <> 'withdrawn'
   ORDER BY e.card_id, e.position DESC),
waiting AS (
  SELECT e.id,
         row_number() OVER (PARTITION BY e.repo_id, e.branch ORDER BY e.position) AS place,
         count(*)     OVER (PARTITION BY e.repo_id, e.branch)                     AS queue_length
    FROM merge_check_entries e
   WHERE e.project_id = $1 AND e.status = 'queued')
SELECT l.*, w.place, w.queue_length, r.name AS repo_name,
       b.kind AS batch_kind, cardinality(b.entry_ids) AS batch_size, b.started_at AS batch_started_at,
       b.requested_at AS batch_requested_at, b.finished_at AS batch_finished_at,
       ln.paused AS lane_paused, ln.reason AS lane_reason
  FROM latest l
  LEFT JOIN waiting w ON w.id = l.id
  LEFT JOIN project_repos r ON r.id = l.repo_id
  LEFT JOIN merge_check_batches b ON b.id = l.batch_id
  LEFT JOIN merge_check_lanes ln ON ln.project_id = l.project_id AND ln.repo_id = l.repo_id AND ln.branch = l.branch
```

Field rules (one place, one function `briefOf(row)`):

- `state`: the mapping in 4.1.
- `place`, `queueLength`: from `waiting` (queued only).
- `batchSize`: `batch_size` when `testing`, else null. `retest`: `confirm` when `testing` and `batch_kind = 'confirm'`;
  else `split` when `batch_cap IS NOT NULL` and the entry is queued or testing; else null.
- `paused`: `lane_reason` when `lane_paused` and the entry is queued or testing.
- `runningSince`: `batch_started_at ?? batch_requested_at` while `testing`.
- `durationMs`: `finished_at − started_at` for `landed`/`red`; `batch_finished_at − started_at` for `green`/`landing`;
  null otherwise or when `started_at` is null.
- `failingCount`: the sum of `result.failing[].failing.length` for `red`, else 0.
- `fixCards`: for the suites in `result.baseFailing`, one query for all cards of the board:
  `SELECT DISTINCT ON (b.repo_id, b.suite_key) b.repo_id, b.suite_key, c.id, c.ref FROM post_merge_suite_bugs b JOIN
  cards c ON c.id = b.card_id WHERE b.project_id = $1 AND (b.repo_id, b.suite_key) IN (...) AND c.status NOT IN
  ('done','cancelled') AND c.merged_into_working_at IS NULL ORDER BY b.repo_id, b.suite_key, c.created_at` (the same
  filter as `judgeSuite`'s lookup, post-merge-bugs.ts:299, without `FOR UPDATE`; key = `lower(btrim(suite))`).

Card detail (`mergeChecksOfCard`): the card's last 10 non-withdrawn entries by `position DESC`, joined with their
`batch_id` batch. Parse `batch.suites` with `MergeCheckSuiteResultSchema.safeParse` per element (drop invalid ones), and
`result` defensively (`failing`, `baseFailing`, `flaky` arrays of `{suite, failing}`; anything else ignored). Per suite:
failing tests capped at 20, `label = failingTestLabel(t)`, `base` when the test is in `result.baseFailing` of that suite,
`flaky` when it is in `result.flaky`, `known` via `knownFailureOf` as in `postMergeRunsOf`. `hasLog = !!outputTail`.
`redWith` = `batch.card_ids` minus this card, for `red` only, refs in one `SELECT id, ref FROM cards WHERE id =
ANY(...)`.

Do **not** export or reuse `suitesOf` from post-merge-suites.ts: it parses `PostMergeSuiteResultSchema`, whose `outcome`
lacks `timed_out`, and `merge-check-queue.ts` already has an unrelated `suitesOf`. Parse inline with
`MergeCheckSuiteResultSchema`.

### 4.3 Server: wiring

- `queries/cards.ts` `getBoard`:
  - One call `const checks = await mergeCheckBriefs(ctx.pool, projectId, cardIds)` next to the other batches.
  - Spread `...(checks.has(c.id) ? { mergeCheck: checks.get(c.id) } : {})`.
  - In the `waitingFor` chain, add `c.finalize_state === 'checking' ? 'merge_check'` right after the `'running' →
    'finalizing'` branch and before the `devops`/`'bug'` default. This uses the card row only, not the entries.
- Which results show on the board: the latest non-withdrawn entry always shows. Once the card leaves the queue (a red
  card back in Build), the row reads "Last merge check: red". A newer entry replaces it. Green shows on done cards until
  they are archived.
- `queries/testing.ts` `cardTesting`: add `mergeChecks: await mergeChecksOfCard(ctx.pool, card)`.
- `routes/testing.ts`: add a read route `GET /api/cards/:id/merge-checks/:checkId/log` (query `suite`).
  - Access: `requireUser`, then the same card visibility check as card detail (`loadVisibleCard`), so a viewer of the
    card may read its log.
  - It returns `MergeCheckLogDto` with the deciding batch's `suites[name].outputTail` (`truncated: true`, since it is a
    tail), or 404 when the entry is not this card's, or the suite has no stored output.
  - It is a plain read, with no runner command and no write. It never fetches the full log from the workstation's
    service (that would need a runner command); the panel says that the longer log tail is in the card's evidence
    message.

### 4.4 Live updates

- No change to `apps/web/src/ws/invalidate.ts`: GWP-592's events are on the card and project streams with project scope
  (2.2). A test pins this (section 5).
- Do not change `useBoard`'s 30-second `refetchInterval`.

### 4.5 Web

New `apps/web/src/components/MergeCheckBadge.tsx`:

- `mergeCheckLabel(m: MergeCheckBrief, now: number, inQueue: boolean): string`, a pure function and easy to test:
  - queued → `Merge check · 2nd in queue` (1 → `next in queue`; add `of 3` when `queueLength > 1`); `· split` when
    `retest = split`; `· paused: <reason>` when `paused`.
  - running → `Merge check running · 4m` (from `runningSince`; `· batch of 4` when `batchSize > 1`; `· confirming a
    failure` when `retest = confirm`).
  - landing → `Merge check green · landing · 6m`.
  - passed → `Merge check green · 6m`.
  - failed → `Merge check red · 3 failing · 6m`.
  - When the card is no longer waiting in the queue (`waitingFor !== 'merge_check'`) and the state is passed or failed:
    the prefix becomes `Last merge check:`.
- `MergeCheckRow({ card, now })` is rendered in `CardTile` **under the Link**, like `DesignHeldBadge`:
  - `data-testid="merge-check"`.
  - Tone: queued = neutral (warning when `paused`), running = info, landing/passed = success, failed = danger.
  - Failed: a link `to={/cards/${card.id}?check=${checkId}}` with `data-testid="merge-check-details"` and the text
    "Failing tests and log".
  - Fix cards: `data-testid="merge-check-fix-card-<ref>"`, the text "also fails on development · fix: GWP-640", linking
    to the fix card.
- `useTick(ms, active)`: a tiny hook (`useEffect` + `setInterval`), active only when `state === 'running'`. Put it in
  `apps/web/src/lib/useTick.ts`.
- `durationLabel(ms)` in `apps/web/src/lib/time.ts`: `45s`, `4m`, `1h 12m`.
- `BoardView.tsx`:
  - Add `merge_check: 'In merge check'` to `WAITING_LABEL`.
  - Do **not** show the generic waiting badge when `waitingFor === 'merge_check'`, because the merge check row says it
    better.
  - Render `<MergeCheckRow>`.
- `MobileBoard.tsx`: the same label key, and a compact badge with the label only (no links).
- `CardDetail.tsx`:
  - `MergeCheckPanel` in the `shifts` section, right after `FinalizePanel`:
    - The newest check expanded: state, place or clock or duration, branch, tested commit (short), merge commit when
      landed, "red together with GWP-x" when `redWith` is set, the lane pause reason or requeue note when set.
    - Failing tests per suite, with the message in a `<details>`; base, known and flaky tests marked.
    - Base failures with fix-card links.
    - "Show output" per suite with `hasLog`, plus the line "The longer log is in the card's evidence message."
    - Older checks are collapsed, one line each.
  - A `?check=<checkId>` parameter renders `MergeCheckShown` (the same content for that one check) at the top, next to
    `ShownChange`.
- `apps/web/src/api/queries/testing.ts`: add `useMergeCheckLog(cardId, checkId, suite, enabled)`. Copy the
  `useCiRunLog` options: key `['merge-check-log', cardId, checkId, suite]`, `retry: false`, `gcTime: 0`.

No actions anywhere: no retry, cancel or reorder button (the card's constraint).

### 4.6 Files to change

| File | Change |
|---|---|
| packages/shared/src/api/merge-check.ts (new), index export | the types of 4.1 |
| packages/shared/src/api/board.ts | `mergeCheck?`, `'merge_check'` in `waitingFor` |
| packages/shared/src/api/testing.ts | `mergeChecks?` |
| apps/server/src/queries/merge-check.ts (new) | the read module (4.2) |
| apps/server/src/queries/cards.ts | board batch, spread, `waitingFor` |
| apps/server/src/queries/testing.ts | `mergeChecks` |
| apps/server/src/routes/testing.ts | the log route |
| apps/web/src/components/MergeCheckBadge.tsx (new) | label, row, tick |
| apps/web/src/components/MergeCheckPanel.tsx (new) | card panel and `?check=` block |
| apps/web/src/components/BoardView.tsx, MobileBoard.tsx | render; label key |
| apps/web/src/pages/CardDetail.tsx | panel and `?check=` |
| apps/web/src/api/queries/testing.ts | `useMergeCheckLog` |
| apps/web/src/lib/time.ts, lib/useTick.ts (new) | `durationLabel`, tick |

Not changed (revision 2): `post-merge-suites.ts`, `ws/invalidate.ts`, any GWP-592 command or projector.

Estimate: about 600-800 changed lines with tests, across shared, server and web. The card is **large**.

## 5. Tests (map to the acceptance criteria)

Server: `apps/server/test/merge-check-board.test.ts` (test Postgres). Seed the queue by appending GWP-592's events
through the store so the projectors build the rows (the model is `test/merge-check-projections.test.ts`): never by
direct SQL into a projection.

1. Three cards `MergeCheckQueued` on one repo and branch, plus one on another branch: the board gives places 1/2/3 with
   queueLength 3, and 1 with queueLength 1. Their `waitingFor` is `merge_check`, not `bug`. → **AC1**
2. `MergeCheckBatchDispatched` + `MergeCheckBatchStarted` with two entries: `state = running`, `runningSince` set,
   `durationMs` null, `batchSize` 2. The places of the others move up. A `MergeCheckEntryRequeued` with `batchCap` set
   gives `retest = split`; a paused lane gives `paused`. Then `MergeCheckBatchFinished` + `MergeCheckLandingRequested`
   + `MergeCheckEntryLanded`: `state = passed`, `durationMs = finished − started`. → **AC2**
3. Red (`MergeCheckFailed`): `failingCount`. On the card detail, `suites[].failing` has labels and messages from the
   batch suites. The log route returns the suite's output tail for a viewer of the card; it returns 404 for another
   card's entry id, for a suite without output and for a user who cannot see the card. → **AC3**
4. Not the card's fault: a landed entry whose `result.baseFailing` names a suite with an open `post_merge_suite_bugs`
   card shows that card in `fixCards` and in the detail's `baseFailures`; a done fix card is not named. → **AC3**
5. A `card_test_runs` row (GWP-593) and a `base` batch never show as `mergeCheck`; a withdrawn entry is not shown. →
   regression guard
6. A card with no entries has no `mergeCheck`. The existing `board-notices`, `board-waiting-on-you` and public-API
   card-summary tests stay green (fields are optional). → regression guard

Web (vitest + Testing Library):

- `apps/web/src/test/merge-check-badge.test.tsx`:
  - `mergeCheckLabel` for each state (queued 1st / 2nd of 3, split, paused, running with batch and confirm, landing,
    green, red, "Last merge check").
  - `CardTile` renders `merge-check`. Red has `merge-check-details` pointing at `?check=`. A fix card renders
    `merge-check-fix-card-<ref>`.
  - The generic waiting badge is hidden for `merge_check`.
  - With fake timers, the running clock moves from 4m to 5m with no new data. → **AC1-AC3**
- `apps/web/src/test/merge-check-live.test.tsx` → **AC4**:
  - `keysForEvent` for a `MergeCheckBatchDispatched` on `project-<id>` and a `MergeCheckQueued` on `card-<id>` contains
    `['board']`/`['board', projectId]` and `['card']`.
  - Feed a `LiveSocket` (`handle`, as in `socket-disconnect.test.ts`) such an event and assert that the board query is
    invalidated once after the 120 ms window.
  - Then render `Board` with MSW returning first place 2, then place 1. Assert the text changes with no navigation.
- `apps/web/src/test/merge-check-panel.test.tsx`: the panel lists failing tests per suite, and "Show output" fetches and
  shows the text. `?check=` renders the shown block.

Manual (tester, devbox): two cards in the queue. Watch the places move, then running with the clock, then green or red,
with no reload.

## 6. Risks

- **Retest reason is partly lost.** `MergeCheckEntryRequeued.reason` (`base_moved`, `not_run`, ...) is not stored in the
  row; only `note`, `batch_cap` and `attempts` are. The display shows `split` (from `batch_cap`) and `confirm` (from the
  batch kind) and the note text. "Again, development moved" is not shown. Storing the reason would change GWP-592's
  projector; not worth it for this card.
- **Fix card lookup is by suite, at read time.** `result.baseFailing` stores suites and tests, not the fix card. The
  board resolves the open fix card per (repo, suite) at read time. If that fix card is done, no card is named (correct:
  there is no open fix).
- **Log length.** Only the output tail (≤ 8000 chars) is on the server. The full log stays on the workstation's
  service. The panel points to the evidence message (up to 20 000 chars of log tail). Fetching the full log would need
  a runner command; a later card can add it.
- **Event payload privacy.** `MergeCheckBatchFinished` carries `suites` (with `outputTail`) in its payload on the
  project stream. This card reads results through queries only and adds no payload. Whether that payload is stripped
  for members is GWP-592's concern; noted for review.
- **Board query cost.** One extra batched query with a window over the **queued** rows of the project only, which is
  small, plus one lookup in `post_merge_suite_bugs` for the board's base-failure suites.
- **Text conflicts** with GWP-613 in `getBoard` (both add optional fields). The second card to land merges by hand.

## 7. Decisions for the owner (approval before build)

1. Live updates through the existing live connection (event → refetch), not faster polling.
2. "Not the card's fault" shows as **green with a note** that names the fix card (the card lands), not as its own red
   state.
3. Red links to the card page (`?check=`), with failing tests per suite and the stored output per suite opened on
   request.
4. The finished state stays visible on the board ("Last merge check: red" while the card is reworked; green until
   archived).
5. Read-only: no queue actions anywhere.
6. (Revision 2) There is no "could not run" state: a job that did not run puts the card back in the queue, so it shows
   as queued with the lane's pause reason or the requeue note.

## 8. Assumptions about GWP-592 (checked after it landed)

| # | Assumption | Result |
|---|---|---|
| A1 | One row per card per attempt with `id, project_id, repo_id, branch, card_id, state (queued/running/passed/failed/could_not_run/cancelled), queued_at, started_at, finished_at`. | **Revised.** Table `merge_check_entries` exists with those columns, but the column is `status` with `queued/testing/green/landing/landed/red/withdrawn`; one row per entry into the queue, requeues reuse the row. State mapping in 4.1; SQL in 4.2. |
| A2 | Queue order `queued_at, id` per (repo, branch); the entry knows its batch size and retest reason. | **Revised.** Order is `position`. Batch size comes from the entry's `batch_id` batch (`cardinality(entry_ids)`). The retest reason is not stored: `split` from `batch_cap`, `confirm` from the batch kind; `branch_moved` dropped. |
| A3 | A queued card has `status = 'waiting'` in finalize, so `waitingFor` needs `merge_check` before `'bug'`. | **Holds.** The projector sets `status='waiting'`, `finalize_state='checking'`; the chain tests `finalize_state === 'checking'`. |
| A4 | Results stored per entry as `PostMergeSuiteResult[]`; base failures stored with the fix card id. | **Revised.** The entry's `result` holds `{failing, baseFailing}` (red) or `{baseFailing, flaky}` (landing) as `{suite, failing[]}`; suite results with `outputTail` are on `merge_check_batches.suites` (`MergeCheckSuiteResult[]`). No fix-card id is stored: it is read from `post_merge_suite_bugs`. The log route serves the stored output tail. |
| A5 | Events use project scope on the project stream (or one new stream kind). | **Holds.** Card and project streams, project scope; `keysForEvent` already refetches board and card. No `invalidate.ts` change. |
| A6 | Agent test runs (GWP-593) are told apart from queue entries. | **Holds.** They are in `card_test_runs`; baseline jobs are batches without entries. |

## 9. How the review was done

Read migration `3071_merge_check_queue.sql`, `projections/merge-check.ts`, `packages/shared/src/events/merge-check.ts`,
`packages/shared/src/runs/merge-check.ts`, the event appends, `reportBaseFailure`, `failedEvents`, `reworkNote` and
`dispatchLanding` in `commands/merge-check-queue.ts`, the fix-card lookup in `commands/post-merge-bugs.ts`, migration
`3071_card_test_runs.sql`, the `waitingFor` chain in `queries/cards.ts` and `keysForEvent` in `web/src/ws/invalidate.ts`.
