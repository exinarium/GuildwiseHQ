# GWP-608: Watch-readable notifications (what is needed, what Ada advises)

Design for review at the design gate. Base: `development` at 1a1aac3cd.

## 1. The question

Every push that asks the owner for something should say, in one or two sentences (body at most 160 characters, title at
most 40), what is needed and what Ada advises. When there is no advice, it says only what is needed. The text is built
on the server from the item's data. Long text is shortened on a word boundary. Tapping the notification still opens the
item.

## 2. Findings (today's code)

| Where | What it does today |
|---|---|
| `apps/server/src/push/text.ts` `safeBody` | Strips code, markdown and secrets (`maskText`), then **hard-cuts at 140** (`slice(0, max-1)`), so a word can be cut in half. No sentence rule. |
| `apps/server/src/push/notifier.ts` `notifyUsers` | The single path for almost all pushes: title `clip(maskText(title), 80)` (also a mid-word cut), body `safeBody(body)` (140). |
| `notifier.ts` `deskNoticeText(d)` | The decision push text. Question: title `Question on REF` / `A question for you`, body = question text. Other kinds: title `REF: <item title>`, body = item body or title. No advice. Also used by the Undo response. |
| `notifier.ts` `onDeskItem` / `decisionNotice` / `releaseHeldPushes` | Decision pushes (`desk_blocking`), runner alerts, workstation holds, platform deploy approvals and bugs. `DECISION_SQL` does not select `options`, `recommendation` or `ceo_recommendation`. |
| `notifier.ts` `ApprovalRequested` | Card approvals (`owner_approvals`, design gate included): title `Approve REF`, body = card title. Opens `/cards/REF`. |
| `push/direct-answers.ts` `undoDirectAnswer` | Shows the original notification again after Undo, via `deskNoticeText` + `safeBody(…, 80)` / `safeBody(…)`. Its `loadDeskItemForPush` row (`DESK_ITEM_SQL` in `desk-actions.ts`) has **no `card_ref`**, so the re-shown title already differs from the original today. |
| `push/direct-answers.ts` `settleFailed` | Fixed short texts (already within the limits). |
| `commands/follow-up.ts` | Reminder for a waiting item: shared `followUpNudgeText` (`Still open on REF` / `<title> has been open for N days.`). |
| `commands/owner-pending.ts`, `commands/pack-review-wait.ts`, `chat/relay.ts`, `commands/desktop-link.ts`, the rest of `notifier.ts` | Other notices; they all go through `notifyUsers`. `owner-pending` titles (`Still waiting for you: <title>`) and `pack-review-wait` titles are often longer than 40. |
| `routes/push.ts` `POST /api/push/test` | Direct `sendToUser` with a fixed text. |
| `apps/web/public/sw.js` `notificationOf` | Only shows `data.title` / `data.body`; tap opens `data.url` (or the Desk for `deskItemId`). Builds no text. Correct as it is. |
| `packages/shared/src/api/push.ts` `PushPayloadSchema` | `title`, `body` are free strings; nothing says how long they are. |

**Where Ada's advice lives.** `desk_items.ceo_recommendation` (jsonb `{actionId, option, text, reason, confidence, at}`).
It is written by the `CeoRecommendationMade` projection (`projections/ceo.ts`). `recommendedChoiceOf` / `choiceLabel`
(`packages/shared/src/desk/recommendation.ts`) map it to a button label for `requirement_gap`, `large_merge`,
`approval_step` and `manual_qa`. For questions, `option` is an option id (`o1`…), whose label is in `desk_items.options`.
The asking agent's own pick is a different field, `desk_items.recommendation` (an option id, no reason).

**Timing: the main finding.** Ada advises *after* the item exists. `DeskItemCreated` wakes her (`ceo/wakes.ts`,
urgent for every non-alert item), and her advice comes back from a model turn on a workstation, usually minutes later.
The push notifier handles `DeskItemCreated` at once. So **with today's timing almost no decision push could carry
advice**: a pure text change would meet the wording criteria but rarely show "what Ada advises". (The exception is an
item Ada creates herself, `subkind ceo_recommendation`, where the advice is written in the same append.)

**Updating a push later does not work on iPhone and Apple Watch.** Web Push on Safari must show every push (no silent
push), and WebKit reports (bugs 258922, 319860, iOS 16.4 to 18.4) say a second push with the same `tag` does **not**
replace the first: it alerts again. iOS web app notifications are mirrored to a paired Apple Watch. A "send now, update
with the advice later" design would buzz the owner's wrist twice for every item.

E2E: no spec asserts push text (`e2e/tests/mobile.spec.ts` only taps Desk buttons). No E2E change is needed.

## 3. Options

### Text (parts 1 and 2 below; no real alternative)

One pure server module builds title and body from the item row. All pushes pass one final limit guard in `notifyUsers`.
Rejected: building text in `sw.js` (the card says server-built text, the same on every device), and a shared-package
builder (the server is the only caller; `maskText` is already imported from shared).

### When the advice gets into the push

| Option | What | For | Against |
|---|---|---|---|
| A. Text only | Build the text when the item is created; advice only if already there | Smallest change | Advice almost never shown; misses the point of the card |
| B. Send now, update later | Push at once; on `CeoRecommendationMade` send a quiet replacement with the same tag | Nothing waits | On iPhone and Apple Watch the update is a **second alert** (no tag replace, no silent push); needs a new `quiet` payload flag |
| **C. Short advice wait** (recommended) | When Ada is active and will be woken for the item, hold its decision push until her advice is recorded **or** a grace time (default 3 minutes) runs out, whichever comes first. Then send once, with or without advice | One alert, and it carries the advice whenever Ada answers within the grace. If Ada decides the item herself in that time, the owner is not disturbed at all (the push finds the item closed) | A decision push can be up to 3 minutes later than today; one small table and a scheduler step |

**Recommendation: C**, with the grace set by `AOM_PUSH_ADVICE_WAIT_SECONDS` (default 180, `0` turns the wait off and
gives behaviour A). The owner decides at the design gate. If C is refused, build parts 1 and 2 only (A).

## 4. Design

### 4.1 New module `apps/server/src/push/watch-text.ts` (pure, no DB)

```ts
export const WATCH_TITLE_MAX = 40;
export const WATCH_BODY_MAX = 160;

/** Cleans one input field as safeBody does (code, markdown, secrets), no length limit. */
export function cleanText(s: string | null | undefined): string;
/** The first sentence of a cleaned text (split at . ! ? … followed by a space). */
export function firstSentence(s: string): string;
/** Shortens on a word boundary: at most `max` chars including the closing "…"; never cuts a word. A single word longer
 *  than max (a URL-like token) is the only case cut inside, and it still ends with "…". */
export function shorten(s: string, max: number): string;
/** Final guard used by notifyUsers for every push: title ≤ 40, one line, word boundary. */
export function fitTitle(s: string): string;
/** Final guard: at most two sentences and 160 chars, word boundary. */
export function fitBody(s: string): string;
/** Counts sentences the way the tests check them (terminators . ! ? … at end or before a space). */
export function sentenceCount(s: string): number;

export interface DeskPushInput {
  kind: string;                 // question | approval | escalation | alert | rating
  subkind: string | null;
  title: string;                // item title
  body: string | null;          // item body
  cardRef: string | null;
  cardTitle?: string | null;    // ApprovalRequested only
  stageId?: string | null;      // ApprovalRequested only (design gate)
  options?: { id: string; label: string }[];
  advice?: { option?: string | null; text?: string | null; reason?: string | null } | null; // ceo_recommendation
  adviserName?: string | null;  // the org's CEO agent name; falls back to 'Ada'
  reminderDays?: number;        // follow-up nudge
}
export function deskPushText(i: DeskPushInput): { title: string; body: string };
```

Rules of `deskPushText`:

1. **Clean first, then measure.** Every input field goes through `cleanText` before composing (so masking never changes
   the length after shortening, and no secret, path, code block or diff reaches the text).
2. **Title** (one table, subkind before kind; `REF` is the card ref):

   | Item | Title | Need sentence (sentence 1) |
   |---|---|---|
   | Card approval, design gate (`ApprovalRequested`, `stageId === DESIGN_GATE_STAGE`) | `Approve REF` | `REF design waits for your approval: <card title>.` |
   | Card approval, other stage | `Approve REF` | `REF waits for your approval: <card title>.` |
   | `large_merge` | `Merge REF?` | `REF is a large change and waits for your merge approval.` |
   | `requirement_gap` | `REF: finish anyway?` | `REF misses a requirement: finish anyway or keep it open?` |
   | `manual_qa` | `Test REF` | `REF waits for your manual test: <item title>.` |
   | question | `Question on REF` / `A question for you` (unchanged) | the question (item title), first sentence, ending in `?` or `.` |
   | approval | `Approval on REF` / `An approval for you` | item title, first sentence |
   | escalation | `Decision on REF` / `A decision for you` | item title, first sentence |
   | rating | `Rating on REF` / `A rating for you` | item title, first sentence |
   | alert (runner alerts, holds, platform, other) | item title (with `REF: ` in front when it fits) | first sentence of the item body, else the title |
   | follow-up nudge | `Still open on REF · N days` / `Waiting for you · N days` | same as the item's own row above |

   The slot in `<…>` is the only part that gets shortened; the fixed words never are.
3. **Advice sentence (sentence 2)**, only from `ceo_recommendation` (Ada's), never from the asker's
   `recommendation` field (see open point 2):
   - label = the option label for `advice.option` (questions), else `choiceLabel(subkind, recommendedChoiceOf(subkind, advice))`
     (lower-cased first letter for these fixed button labels: "approve merge", "finish anyway"), else `approve` / `reject`
     for a plain approval whose option or text is approve/approved/reject/rejected, else `advice.text` first sentence when it
     is at most 40 chars.
   - sentence = `<Name> advises <label>: <reason>.` (reason = first sentence of `advice.reason`), or
     `<Name> advises <label>.` when there is no room or no reason, or `<Name> advises: <reason>.` when there is a reason but
     no label.
   - **No `advice`, or none of label/reason: no second sentence at all** (AC2). Never a placeholder like "no advice yet".
4. **Budget:** with advice, the need sentence gets at most 90 characters (its slot is shortened to fit); the advice gets
   `160 - 1 - need.length`. The reason is shortened first. If fewer than 12 characters of reason would fit, the reason is
   dropped (`<Name> advises <label>.`). If even that does not fit, the label is shortened. Without advice the need
   sentence may use all 160.
5. **Sentence rule:** each slot is cut to its first sentence before it is used, and the module adds the terminator itself,
   so the body has one or two sentences. A shortened slot ends with `…` and the `…` is the terminator (no `….`).
6. `adviserName` is the org's CEO agent name (`SELECT a.name FROM ceo_settings cs JOIN agents a ON a.id = cs.agent_id
   WHERE cs.org_id = $1`, as `queries/desk.ts` does for `ceo_name`), shortened to 20, falling back to `Ada`.

Examples (shapes the tests should pin down):

- `Approve GWP-123` / `GWP-123 design waits for your approval: Watch-readable notifications. Ada advises approve: it meets all criteria.`
- `Question on GWP-77` / `Which database should the cache use? Ada advises Postgres: it is already in use on the server.`
- `GWP-12: finish anyway?` / `GWP-12 misses a requirement: finish anyway or keep it open?` (no advice: one sentence)

`safeBody` in `text.ts`: keep the signature and its callers (`previewDeskAction` 200/600 for the confirm page), but swap
the hard cut for `shorten` so it no longer cuts mid-word. `notifier.ts` keeps re-exporting `safeBody` (the tests import
it from there).

### 4.2 Call sites

- `notifier.ts`
  - `notifyUsers`: `title: fitTitle(maskText(notice.title))`, `body: fitBody(safeBody(notice.body, 1000))` (clean, then
    fit). This makes **every** push meet the limits, including non-Desk ones (budget, pause, chat reply, session time,
    owner-pending, pack review), which only need the guard. Delete the local `clip`.
  - `DECISION_SQL`: add `d.options, d.recommendation, d.ceo_recommendation, c.title AS card_title` and the CEO name
    subselect.
  - `deskNoticeText(d)`: becomes a thin adapter `deskPushText(rowToInput(d))`. Export `rowToInput` (or a
    `deskNoticeText(row)` with the same name) so direct-answers uses the same mapping.
  - `ApprovalRequested`: load the desk item (`p.deskItemId`) for `ceo_recommendation`, and call `deskPushText` with
    `cardTitle`, `stageId`, `cardRef`. URL stays `/cards/REF`.
  - Runner alerts / workstation hold / platform deploy / platform bug branches of `onDeskItem`: `...deskNoticeText(d)`
    instead of `title: d.title, body: d.body` in `base`.
- `desk-actions.ts` `DESK_ITEM_SQL`: add `c.ref AS card_ref, c.title AS card_title` and the CEO name, so the Undo path
  builds the same text as the original (it fixes today's missing-ref difference).
- `direct-answers.ts` `undoDirectAnswer`: `const words = deskNoticeText(item)` then return `words.title` / `words.body`
  as they are (no second `safeBody` with other limits).
- `commands/follow-up.ts`: build the nudge with `deskPushText({...row, reminderDays: ageDays})`. Check the row the
  nudge query selects. It needs `kind, subkind, options, ceo_recommendation, body`; add them if missing. `followUpNudgeText`
  in shared then has no caller: remove it with its export (search once more before deleting).
- `routes/push.ts` test push: title `Test notification` (unchanged), body = a fixed sample that uses the full budget, so the
  manual watch check proves a 160-character, two-sentence text reads in full, for example
  `This is how a decision reads on this device. Ada's advice comes here: approve, it meets all the criteria and every test passed.`
  (the builder pads or trims it to 150–160 characters and asserts `fitBody(x) === x`).
- `apps/web/src/api/queries/push.ts` `useSendPushTest`: no change (it only posts).

### 4.3 Advice wait (option C)

Migration `apps/server/migrations/<next free number>_push_advice_wait.sql` (check the highest number on `development` at
build time; today 3069 is the highest):

```sql
-- A decision push waits briefly for the CEO's advice, so one notification carries it.
CREATE TABLE IF NOT EXISTS push_advice_wait (
  desk_item_id  uuid PRIMARY KEY,         -- no foreign key, like push_held (see below)
  org_id        uuid NOT NULL,
  state         text NOT NULL,            -- the push state it would have had ('open' or 'waiting:<seq>')
  actor_user_id uuid,
  until_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS push_advice_wait_due ON push_advice_wait (until_at);
```

No foreign key to `desk_items`. A foreign key would make the projection rebuild's `TRUNCATE … CASCADE` empty it, and
`unsavedCascadeTargets` in `projections/rebuild.ts` would then refuse the rebuild until it was added to `SAVED`. Without
the key, the table is untouched by a rebuild, like `push_held`. A row whose item is gone is released and finds nothing
to push.

Config (`config.ts`, next to `AOM_PUSH_OFFLINE_GRACE_SECONDS`): `AOM_PUSH_ADVICE_WAIT_SECONDS` int 0..900, default 180 →
`ctx.config.push.adviceWaitSeconds`.

Flow in `notifier.ts`:

1. `onDeskItem`, decision path only (the `desk_blocking` branch at the end, after the `waiting` and recipients checks):
   if `adviceWaitSeconds > 0`, `d.ceo_recommendation` is null and `adviceExpected(ctx, d)` → `INSERT … ON CONFLICT
   (desk_item_id) DO NOTHING` with `until_at = now + grace` and return without pushing.
2. `adviceExpected`: the org's CEO is active (`ceoActive` from `ceo/state.ts`), the project is not paused, and the item is
   one `registerCeoWakes` wakes her for. **Extract that rule into one exported predicate in `ceo/wakes.ts`**
   (`wakesCeoForDeskItem({kind, subkind, askedByAgentId, triage})`: not in `NO_WAKE_SUBKINDS`, not a rating, not a DevOps
   approval without involvement, not asked by the CEO) and use it in both places, so they cannot drift.
3. New event case `CeoRecommendationMade` (with `deskItemId`): `DELETE FROM push_advice_wait WHERE desk_item_id=$1
   RETURNING *`; if a row came back, run the decision push for the item with the stored state and actor (a small
   `pushDecision(ctx, itemId, state, actorUserId)` split out of `onDeskItem` so both paths share it).
4. `releaseAdviceWaits(ctx)` from the scheduler tick (beside `releaseHeldPushes` in `scheduler/scheduler.ts`): delete rows
   with `until_at <= now` (RETURNING) and push each the same way. Not subject to `MAX_RELEASED_PER_USER` (that cap
   belongs to the quiet-hours release and drops the rest).
5. The push itself re-reads the item: if it was answered, dismissed or is no longer waiting (Ada decided it, or the owner
   answered on the Desk), nothing is sent. Quiet hours, the 24 h dedupe, recipients and buttons all apply as today,
   because the release goes through the normal `notifyUsers` path. A routine item released into quiet hours is held in
   `push_held` as today and later pushed with fresh text, which by then includes the advice.
6. Scope of the wait: only the `desk_blocking` decision push. Card approvals (`ApprovalRequested`, design gate) also get
   the wait when their desk item wakes Ada (the `approval_step` item does), with the same table keyed by the desk item id
   (store the category in a `kind` column, or keep a second small code path; the builder chooses, with a test).
   Runner alerts, holds, platform items and reminders are never held.

### 4.4 Shared and web

- `packages/shared/src/api/push.ts`: export `PUSH_TITLE_MAX = 40` and `PUSH_BODY_MAX = 160` and use them in
  `PushPayloadSchema` (`title: z.string().max(PUSH_TITLE_MAX)`, `body: z.string().max(PUSH_BODY_MAX)`) and
  `UndoAnswerResponseSchema`. The server module imports these constants (one source of the limits). No new payload field
  is needed with option C.
- `apps/web/public/sw.js`: no logic change. `notificationOf` keeps showing `data.title` / `data.body` and `data.url` /
  `deskItemId` for the tap.

## 5. Acceptance criteria → design → tests

| AC | Design | Test (new or changed) |
|---|---|---|
| 1. Every notifying Desk item kind: need + advice, ≤ 2 sentences, ≤ 160; title ≤ 40 | `deskPushText` table (4.1), all Desk paths use it (4.2), `fitTitle`/`fitBody` guard in `notifyUsers`; advice reaches the first push via the advice wait (4.3) | `apps/server/test/push-watch-text.test.ts` (pure): one case per table row with advice, checking `sentenceCount ≤ 2`, lengths and the advice wording. `push.test.ts`: a decision push with `ceo_recommendation` already set carries `Ada advises …`. A new advice-wait test: with the CEO active, no push at creation; `CeoRecommendationMade` → exactly one push with the advice; no advice and the clock past the grace → one push without advice; item answered in the grace → no push; `AOM_PUSH_ADVICE_WAIT_SECONDS=0` → push at once |
| 2. No recommendation → only what is needed | Rule 3: no second sentence without `ceo_recommendation` | `push-watch-text.test.ts`: each row without advice is one sentence and contains no `advises`; an item with only the asker's `recommendation` has no advice text |
| 3. Long titles/reasons shortened on a word boundary, within limits | `shorten`, budget rule 4 | `push-watch-text.test.ts`: 300-character title and reason, a 60-character single word, multi-sentence inputs, secrets/code/paths in the reason (masked, never in the output); property-style loop over many lengths asserting no output ends inside a word of the input and the limits hold. `push.test.ts` existing `safeBody` test stays green (now word boundary) |
| 4. Tapping still opens the item | URLs unchanged (`/desk#desk-item-<id>`, `/cards/REF`); `deskItemId` unchanged | `push.test.ts` existing url/tag assertions stay; `apps/web/src/test/service-worker.test.ts`: a new case with a 160-character two-sentence payload shows title/body unchanged and a body tap opens `/desk#desk-item-<id>` |

Existing tests to update (expected changes in wording, not regressions): `push.test.ts` "sends a blocking question …"
(`≤ 140` becomes `≤ 160`, the title stays `A question for you`); `desk-direct-answers.test.ts` Undo test expects
`body.title` `'Keep the rule?'`. That approval without a card gets `An approval for you` under the new table: change the
expectation to the builder's output for the same row (the original push and the Undo must be equal; assert that).
Run also `desk-notification-actions.test.ts`, `platform-notify.test.ts`, `r3c-session-push.test.ts`,
`push-devices-wrist.test.ts`, `notifier-reconnect.test.ts` and the follow-up/owner-pending tests. Any test that creates a
decision item with an active CEO now sees the push only after the grace. Set `AOM_PUSH_ADVICE_WAIT_SECONDS=0` in those
test apps, or advance the clock and run `releaseAdviceWaits`. Do not loosen their assertions.

## 6. Risks

- **Later decision pushes** (C): up to the grace (3 min default) for items Ada is woken for. Blocking items are still
  pushed within the grace, never dropped. `0` restores today's timing.
- **Wake rule drift**: if `adviceExpected` and `registerCeoWakes` disagree, pushes wait for advice that never comes (only
  costs the grace). Mitigated by one shared predicate. Subject dedupe in `enqueueWake` (the same subject handled within a
  day) can also mean no new advice; again bounded by the grace.
- **Restart**: the wait is a table, so a restart loses nothing; the tick releases due rows.
- **Text from agents**: item titles and Ada's reason are agent-written. They are only displayed, cleaned by the existing
  `safeBody` rules (code, markdown, `maskText`), and never used as instructions or links.
- **Non-Desk pushes get shorter** (chat replies, session time, owner-pending titles) because of the global guard. This is
  intended (watch-readable everywhere) and they stay meaningful.

## 7. Open points for the owner (design gate)

1. Advice wait C with a 3-minute default (recommended), or A (no wait, advice only when already recorded).
2. When Ada has not advised but the asking agent recommended an option: today's design shows **no** advice sentence
   (the card: "does not invent advice"). Alternative: `Suggested: <option>.` labelled as the asker's, not Ada's.
3. Limits 160 / 40 kept as on the card.

## 8. Order

The card waits for the owner's card 71 ("Ada runs the floor", GWP-600…605). As for GWP-606 in the same group, it is
recorded as a dependency on GWP-605 (the last part, which itself waits for GWP-600 and GWP-602). The code does not
need those cards; the order is the owner's.

Sources on Safari Web Push: Apple, "Sending web push notifications in web apps and browsers"
(https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers);
WebKit, "Web Push for Web Apps on iOS and iPadOS" (https://webkit.org/?p=13878); WebKit bugs 258922
(https://webkit.org/b/258922) and 319860 (https://bugs.webkit.org/show_bug.cgi?id=319860).
