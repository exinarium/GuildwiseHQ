# GWP-260 (2.0 C2): one-tap answer from a notification: design

Status: design, written before GWP-261 (C1, two levels) landed, then checked against the landed C1 code (merge `3ad719fc2`). Assumptions 2–5 hold. Assumption 1 is revised: section 4.3 and section 9 now reflect the classifier's real shape. See "Assumptions about unlanded dependencies".

## 1. Question

For **routine** Desk items, a notification button should apply the answer straight from the service worker (app closed, no page), using the existing single-use, user-bound, 15-minute desk action token. The answer can be undone for 30 seconds, and the agent gets it only after that. **Passkey-level** items offer only Review and Not now. Not now never needs a passkey. The feature is on by default once a phone is added, and one switch turns it off. Every outcome is audited. Owner decision 4 (GW2-01-SPEC s8) is binding. G5 and G6 (s3) are the security rules.

## 2. Findings (code as of `bac67e06c`, re-checked at `3ad719fc2`)

### 2.1 What exists today (S-B1, "one-tap confirm link")

- `apps/server/src/push/desk-actions.ts`
  - `quickActionsOf(item)`: Approve/Reject for an approval without options; up to `MAX_PUSH_ACTIONS` options of a question (recommended first). Nothing for `manual_qa`, `approval_step`, `playbook_workstation`, `ceo_decision`, and nothing for alerts or ratings.
  - `issueDeskActionToken`: a row in `desk_action_tokens` (`id, org_id, user_id, desk_item_id, action, created_at, expires_at, used_at`), signed with `signValue(ctx, 'desk-action', id)`. TTL is `DESK_ACTION_TOKEN_TTL_MS` (15 min).
  - `pushActionsFor(ctx, userId, itemId)`: one token per button, for that person only (checks `mayAct` → `canAnswerItem`). Each button's `url` is `/m/desk/<token>`. It loads the item with `SELECT d.*, …`, so `kind`, `subkind` and `data` are on the row.
  - `previewDeskAction` (GET, read-only) and `applyDeskAction` (POST). These run with the session user, and the following order:
    1. Check wrong user.
    2. Check expired.
    3. Spend the token with an atomic `UPDATE ... WHERE used_at IS NULL AND expires_at > now`.
    4. Call `resolveDeskItem` or `answerDeskItem`.
    5. On an unexpected error, give the token back.
    6. Audit the outcome with the `DeskNotificationActionTaken` event (`outcome: applied|refused`, `reason`, `attemptedBy`).
  - `sweepDeskActionTokens`: runs from `governanceTick`.
  - C1 did not change this file.
- `apps/server/src/routes/desk.ts`: `GET /api/m/desk/:token` and `POST /api/m/desk/:token/apply`. Apply calls `requireStepUpToApprove` first. `STEP_UP_APPROVALS` (`devops` and the platform `grantRequest`) needs a fresh "Confirm it's you". Since C1 the set lives in `@aom/shared` (`packages/shared/src/desk/levels.ts`) and the route imports it from there.
- `apps/server/src/push/notifier.ts` `onDeskItem`: decision pushes (`desk_blocking`, priority blocking) get `actionsFor: (userId) => pushActionsFor(...)`. The notice tag is `desk_blocking:<deskItemId>`, and `push_deliveries` dedupes it for 24 h.
- `packages/shared/src/api/push.ts`: `PushActionSchema {action,title,url}` and `PushPayloadSchema.actions` (max 2).
- `apps/web/public/sw.js` (cache `v1`): `push` shows at most 2 buttons and keeps only same-origin `/m/desk/` URLs. `notificationclick` always opens or focuses a window on the confirm page. Nothing is applied from the worker. It is tested in `apps/web/src/test/service-worker.test.ts`, which loads `sw.js` in a `vm` with fake `self`, `fetch` and `clients`.
- `apps/web/src/pages/DeskActionConfirm.tsx`: the confirm page, with the states ready / used / expired / resolved / wrong user / invalid.
- Tests: `apps/server/test/desk-notification-actions.test.ts` already covers this area: buttons, preview, apply once, replay, wrong user, 15 min expiry, tampered token, decided elsewhere. The planner said "no tests reach desk-actions", which is wrong. The new tests go next to these and reuse the harness (`createTestApp`, `t.clock.advance`, a mocked `web-push`). C1 added `apps/server/test/desk-levels.test.ts`, which shows how to build items of each level.
- CSRF: `auth/origin-check.ts` checks Origin strictly on every non-GET `/api/` request and requires JSON on mutating requests. A service-worker `fetch` POST to its own origin sends `Origin` and the `SameSite=Lax` session cookie (`routes/auth.ts:66`), so the new endpoints pass these checks unchanged with `credentials: 'same-origin'` and a JSON body.
- Delivery to the agent: `answerDeskItem` (questions) and `resolveDeskItem` → `closeItem` → `closeLockedItemIn` (approvals) each run one `withAppendTx`. Inside it they lock the item (`lockItem` … `FOR UPDATE`), re-check `canAnswerItem`, append the domain events (which unblock cards and wake agents) and do post-commit work (`afterClose`, `onOwnerAnswer`, dispatcher triggers). **Nothing reaches an agent until that transaction commits.**
- Scheduler: `scheduler/scheduler.ts` runs one serialized chain every 15 s, on boot, and with tests calling `run()`. The chain does a lot of work, so a 30-second deadline on it could slip by tens of seconds.
- Push device data: `push_subscriptions` (`id, user_id, endpoint UNIQUE, label, …`). The label comes from the user agent (`deviceLabel`: "Android Chrome", "iPhone Safari", …) unless the client sends one. These tables are operational: no foreign keys to projection tables, and they survive a projection rebuild.
- Desk "Not now" on the computer (snooze) is a days-long snooze (`POST /api/desk/:id/snooze {days}`). The spec does not define a duration for a notification's Not now.

### 2.2 What C1 (GWP-261) landed

- `packages/shared/src/desk/levels.ts` (exported from `@aom/shared`):
  - `DeskLevel = z.enum(['routine','passkey'])`, `DeskLevelReason`, `DESK_LEVEL_LABEL`, `DESK_LEVEL_TEXT`, `STEP_UP_APPROVALS`.
  - `deskLevelOf(facts: { kind, subkind, data, dismissOnlyCloses }) → { level, reason }`. It is **pure and synchronous**, takes no `ctx`, and fails safe:
    - an unknown kind or a non-string sub-kind is `unreadable`;
    - an unlisted sub-kind is `unlisted` (unless it is an alert or rating whose Dismiss only closes it);
    - a thrown error is `unreadable`;
    - a routine result for a `STEP_UP_APPROVALS` sub-kind is forced to `step_up`.

    Merges, releases, secrets, grants (`devops` and `grantRequest` are `grant`), spending and deletion are all passkey.
- `apps/server/src/queries/desk.ts`:
  - exports `levelOf(r: Row) → { level, levelReason, levelText }`, which feeds `deskLevelFields` from the item row (`kind`, `subkind`, `data`, plus the server's own `dismissOnlyCloses(r)`) and returns passkey/`unreadable` if anything throws;
  - `toDeskDto` spreads it into the DTO (`level`, `levelReason`, `levelText` on `DeskItemDtoSchema`).
- C1 did not touch `quickActionsOf`, `canAnswerItem`, `applyDeskAction` or the confirm-page routes. Its only change in `routes/desk.ts` moves the `STEP_UP_APPROVALS` import to shared.
- C1 has no "phone added" state. The only pairing in the code is workstation pairing (`pairing_codes`).

### 2.3 What the spec draws (GW2-02-SCREENS)

- **p-05** (routine, lock screen): title "Atlas: Install the Stripe tool on Sam's PC", body "Atlas needs it so Barbara can test payments without real money.", buttons **Approve · Not now**.
- **p-06** (passkey, lock screen): title "Atlas: Let the team use your Stripe test account", buttons **Review · Not now**.
- **wt-04** (after answering): "**Approved**", "**Atlas carries on**", "**Undo · 30 s**".
- **wt-05**: "Needs your passkey", "Open on phone", "Not now".
- **s-08 / d-03** ("What your wrist may decide"): "Routine decisions On unless you change it", "Answer questions, approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.", "Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey."
- GW2-01-SPEC s4 is a table of terms only ("Routine", "Needs your passkey", "Desk", "Team", …). It has **no** words for the switch, the failed notifications or the undone state. The wording table in section 5 uses the drawn words where they exist and marks the rest as new. The builder uses that table exactly.

### 2.4 "Phone added" does not exist yet

The card says the default is "keyed to C1's 'phone added' state". C1 (GWP-261) is the two-levels card and does not add phones; the landed code confirms this. Pairing a phone is **C4 (GWP-258)**, and GW2-04 says C4 depends on C2. So this card must define "phone added" itself, in one replaceable function (section 4.6).

## 3. Options

### 3.1 How to hold the answer for 30 seconds

| | A. Apply now, hold back the agent | **B. Record a pending answer, apply at the deadline (chosen)** |
|---|---|---|
| How | Commit the answer now and stop each downstream effect (card unblock, runner dispatch, merges, CEO learning…) for 30 s | A `desk_pending_answers` row with a deadline; at the deadline, call the normal `answerDeskItem` / `resolveDeskItem` as the user |
| Undo | Must reverse committed events (`QuestionAnswered`, ledger entry, card thread message, per-subkind effects): there is no general reversal | Flip the row to `undone`; nothing was ever applied |
| Agent released early? | Every effect path needs its own hold: easy to miss one | Impossible: no event exists until the deadline |
| Restart | Needs hold state for every effect | Row and deadline in the DB; a sweep on boot and every 5 s |
| Checks at apply | Once | Twice: at tap (fail fast) and again inside the real answer transaction at the deadline (rights, item still open) |

**B** is the only option that keeps undo a no-op and keeps the old paths unchanged.

### 3.2 How the service worker authenticates

| | Token only | **Session cookie + token (chosen)** |
|---|---|---|
| Who acts | Whoever holds the payload | The signed-in session user, who must equal the token's user (as the confirm page does today) |
| Signed out on that phone | Works | Fails with 401, and the worker opens the confirm page, which signs in first |
| CSRF | n/a | Covered by the existing Origin and JSON checks |

The card says "the server checks the token exactly as the confirm page does today: … owner user". Only the session can prove the owner user, so both are required. The push payload carries no new credential.

### 3.3 Where the setting lives

`users` is a projection, and a column added there without an event would be lost on a rebuild. `push_prefs` is per (user, org). The design adds a small operational table, `push_answer_settings` (one row per user; no row means the default). C4's "What your wrist may decide: Routine / Nothing" can reuse it later.

## 4. Design

### 4.1 Data model: migration `apps/server/migrations/3049_desk_notification_answers.sql`

Use the next free number at build time (`3048` is already taken twice). The tables are operational, like the push tables: no foreign keys to projection tables, and the file header says so.

```sql
-- Answers given from a notification button, held for the undo window before they are applied (C2).
CREATE TABLE IF NOT EXISTS desk_pending_answers (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  desk_item_id     uuid NOT NULL,
  user_id          uuid NOT NULL,
  token_id         uuid NOT NULL UNIQUE,      -- the spent desk_action_tokens row
  action           text NOT NULL,             -- approve | reject | option:<id>
  answer_label     text NOT NULL,
  subscription_id  uuid,                      -- push_subscriptions.id of the tapping device, when known
  device_label     text NOT NULL DEFAULT '',
  created_at       timestamptz NOT NULL,
  deadline         timestamptz NOT NULL,      -- created_at + 30 s
  state            text NOT NULL CHECK (state IN ('pending','undone','delivered','failed')),
  settled_at       timestamptz,
  reason           text,
  attempts         integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS desk_pending_answers_one_open ON desk_pending_answers (desk_item_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS desk_pending_answers_due ON desk_pending_answers (deadline) WHERE state = 'pending';

-- "Answer from notifications": no row = default (on once a phone is added).
CREATE TABLE IF NOT EXISTS push_answer_settings (
  user_id     uuid PRIMARY KEY,
  enabled     boolean NOT NULL,
  updated_at  timestamptz NOT NULL
);
```

Housekeeping: `sweepDeskActionTokens` (or a sibling called from `governanceTick`) also deletes settled `desk_pending_answers` older than 30 days. The audit event is the permanent record.

Offboarding (`governance/offboarding.ts`) already revokes the person's tokens. It must also mark that person's `pending` answers in the organization as `failed`, with reason `offboarded`.

### 4.2 Shared contract: `packages/shared/src/api/push.ts` (and `events/governance.ts`)

```ts
import { DeskLevel } from '../desk/levels.ts';   // landed in C1

export const ANSWER_UNDO_WINDOW_MS = 30_000;

// PushActionSchema: add an optional `mode`; old service workers ignore it.
export const PushActionSchema = z.object({
  action: z.string().min(1).max(40),
  title: z.string().min(1).max(40),
  url: z.string().min(1).max(400),          // /m/desk/<token> for answers; /desk#desk-item-<id> for Review
  mode: z.enum(['confirm', 'direct', 'review', 'not_now']).optional(),
});
// PushPayloadSchema: actions max 3 (was 2), plus:
deskItemId: z.uuid().optional(),           // for Not now and the answered/undo notification
level: DeskLevel.optional(),               // display only: the server never trusts it back

// New endpoint DTOs
export const DirectAnswerRequestSchema = z.object({ endpoint: z.string().max(2000).optional() });
export const DirectAnswerResponseSchema = z.object({
  pendingId: z.uuid(), deskItemId: z.uuid(),
  outcome: z.enum(['approved', 'rejected', 'answered']), actionLabel: z.string(),
  who: z.string(),                          // "Atlas" or "The team"
  undoToken: z.string(), undoUntil: z.iso.datetime(),
});
export const UndoAnswerResponseSchema = z.object({
  deskItemId: z.uuid(), title: z.string(), body: z.string(), url: z.string(),
  actions: z.array(PushActionSchema).max(3),   // fresh buttons for the re-shown original notification
});
export const NotNowRequestSchema = z.object({ deskItemId: z.uuid(), endpoint: z.string().max(2000).optional() });
export const AnswerSettingSchema = z.object({
  enabled: z.boolean(),             // effective value
  explicit: z.boolean().nullable(), // null = default
  phoneAdded: z.boolean(),
});
export const AnswerSettingUpdateSchema = z.object({ enabled: z.boolean() });

// Failure codes the worker maps to words (section 5)
export const DIRECT_ANSWER_REFUSALS = ['expired','used','wrong_user','passkey_level','setting_off',
  'not_allowed','already_answered','pending','not_quick','missing','bad_token'] as const;
```

Extend `DeskNotificationActionTaken` (backward compatible, because old events still parse):

```ts
outcome: z.enum(['applied', 'refused', 'undone', 'delivered', 'not_now']),
channel: z.enum(['confirm_page', 'notification']).optional(),   // absent = confirm_page (old events)
deviceId: Id.optional(),            // push_subscriptions.id
deviceLabel: z.string().max(80).optional(),
pendingId: Id.optional(),
undoUntil: z.iso.datetime().optional(),
```

For a Not now there is no token, so `action: 'not_now'` and `userId` is the session user. Add the event to whatever list the audit log page or export labels, if one exists, with labels such as "Answered from a notification", "Undone", "Answer sent to the team", "Refused (reason)" and "Not now".

### 4.3 Server: classification and gates (`apps/server/src/push/desk-actions.ts`)

*Revised after C1 landed.* C1's classifier is the pure, synchronous `deskLevelOf(facts)` in `@aom/shared`. The server wrapper that builds the facts from an item row, including the server-only `dismissOnlyCloses(r)`, is the exported `levelOf(r)` in `apps/server/src/queries/desk.ts`, and it already fails to passkey. Reuse that wrapper. Do not write a second adapter, and do not call `deskLevelOf` with facts assembled by hand. The rows `desk-actions.ts` loads (`SELECT d.*, …`) already carry `kind`, `subkind` and `data`.

The name `levelOf` is taken by the import, so the local helper gets another name:

```ts
import { STEP_UP_APPROVALS } from '@aom/shared';            // moved to shared by C1
import { canAnswerItem, levelOf as deskItemLevel } from '../queries/desk.ts';

/** C1's level, recomputed from the item row on every call (sync); the wrapper already fails to passkey. */
const isRoutine = (item: Row): boolean => {
  try { return deskItemLevel(item).level === 'routine'; } catch { return false; }
};
/** Defence in depth, independent of C1: anything that needs step-up today is never direct. */
const needsStepUpToApprove = (item: Row, action: DeskActionKind) =>
  action === 'approve' && item.kind === 'approval' && !!item.subkind && STEP_UP_APPROVALS.has(item.subkind);
```

The step "move `STEP_UP_APPROVALS` / `requireStepUpToApprove` into a shared server module" from the first draft is **dropped**. C1 already moved the set to `@aom/shared`, and `requireStepUpToApprove` stays in `routes/desk.ts`, unchanged.

`directAllowed(item, action)` (now sync) returns true only when **all** of these hold:

- `isRoutine(item)`;
- `!needsStepUpToApprove(item, action)`;
- `quickActionsOf(item)` still includes `action`;
- `item.subkind` is not in `NO_QUICK_ACTION`.

Gate check against the landed C1 table (for the security review):

- Alerts and ratings, including routine notices, get no quick actions.
- `approval_step` (plan approvals at the design gate) is in `NO_QUICK_ACTION`, so it is never direct.
- What can be direct is therefore:
  - questions with a routine sub-kind or no sub-kind;
  - routine plan and retry approvals without options (Approve/Reject).

  Everything else fails closed.

### 4.4 Server: push buttons (`pushActionsFor`)

`pushActionsFor` now takes the person's effective setting (`answerSettingFor`, section 4.6) and the item's level (`deskItemLevel(item).level`, section 4.3):

| Item | Setting | Buttons (payload order) |
|---|---|---|
| passkey | any | `Review` (`mode:'review'`, url `/desk#desk-item-<id>`, **no token issued**), `Not now` (`mode:'not_now'`, url = same Desk url) |
| routine with quick actions | on | each quick action (`mode:'direct'`, url `/m/desk/<token>` as today, up to 2), then `Not now` |
| routine with quick actions | off (or no phone, no explicit on) | exactly today's list (`mode:'confirm'` or absent): Approve/Reject or the first two options |
| routine without quick actions | any | none (as today) |

The payload also gets `deskItemId` and `level`. `MAX_PUSH_ACTIONS` stays the per-question cap of answers, and the payload limit rises to 3. Passkey items never get a token in a payload, so the "valid token for a passkey item" in the required test is made with `issueDeskActionToken` directly. The server gate is what is under test.

### 4.5 Server: endpoints (`apps/server/src/routes/desk.ts`) and commands (new `apps/server/src/push/direct-answers.ts`)

All three endpoints set `cache-control: no-store`, call `requireUser` (401 when signed out) and validate with zod.

**`POST /api/m/desk/:token/direct`** with body `DirectAnswerRequest` → `applyDirectAnswer(ctx, user, token, endpoint)`:

1. `loadToken` (signature and row). If it is bad, return 404 `bad_token`. This is not audited, because no row exists, which matches today.
2. If `t.user_id !== user.id`, refuse `wrong_user`. The token stays unspent and the attempt is audited with `attemptedBy`, as today.
3. If expired, refuse `expired`.
4. If the **effective setting is off**, refuse `setting_off` with 409. The token is **not** spent, so the worker can fall back to the confirm page with the same link.
5. Device: `subscription_id` is the `push_subscriptions` row where `endpoint = $endpoint AND user_id = user.id` (null when unknown). `device_label` is that row's label, or `deviceLabel(user-agent)`.
6. Open one `withAppendTx`. Inside it:
   1. Lock the item (`SELECT … FROM desk_items … FOR UPDATE`, with the same joins as `lockItem`; select `d.*` so `kind`, `subkind` and `data` are there for the level).
   2. If the item is missing, refuse `missing`.
   3. If `status !== 'open'`, refuse `already_answered`.
   4. If `canAnswerItem` is false, refuse `not_allowed`.
   5. If `!directAllowed`, refuse **`passkey_level`** (or `not_quick` when it is only the quick-action check that failed).
   6. If a pending row exists for the item, refuse `pending`.
   7. Spend the token: the same atomic `UPDATE … used_at` as today. If 0 rows change, refuse `used`.
   8. Insert `desk_pending_answers` (`deadline = now + ANSWER_UNDO_WINDOW_MS`, `state='pending'`).
   9. Append `DeskNotificationActionTaken {outcome:'applied', channel:'notification', pendingId, undoUntil, deviceId, deviceLabel}`.

   Refusals after step 1 (the lock) **spend** the token, so a refused passkey-level attempt cannot be retried. Each refusal is audited in its own small append after the rollback, using the existing `refuse()` pattern.
7. Return `DirectAnswerResponse` with `undoToken = signValue(ctx, 'desk-undo', pendingId)` and `who` = the asking agent's name (`desk_items.asked_by_agent_id` → `agents.name`), or "The team".

**`POST /api/m/desk/undo/:undoToken`** → `undoDirectAnswer(ctx, user, undoToken, endpoint)`:

1. `verifySigned(ctx, 'desk-undo', …)` gives the pending id; if it fails, return 404.
2. Load the row. If `row.user_id !== user.id`, return 403 and audit `refused/wrong_user`.
3. Run `UPDATE desk_pending_answers SET state='undone', settled_at=$now WHERE id=$1 AND state='pending' AND deadline > $now RETURNING *`. If 0 rows change, return 410 `too_late`. Audit `refused/too_late` (or `already_undone` when the state is `undone`).
4. Audit `undone`.
5. Respond with the item's original title, body and url (the same text `onDeskItem` builds; extract a `deskNoticeText(item)` helper from `onDeskItem` so both match) and **fresh** `pushActionsFor(user, item)`. The old answer token is spent, so the re-shown notification needs new buttons.

The undo credential is the signed pending id. It is bound to one user (checked against the session) and one answer (the row). It works once, because the state flips. It lasts 30 s, because of the deadline. It is not reusable and is never in a push payload: it is returned to the worker that tapped.

**`POST /api/m/desk/not-now`** with body `NotNowRequest` → `notNow(ctx, user, deskItemId, endpoint)`:

1. The item must be visible to the user (`DESK_VISIBLE`); otherwise return 404 and do not audit.
2. Audit `not_now` (with device).
3. Change nothing on the item. Not now does not snooze the Desk item, because the Desk snooze is counted in days and the spec gives no duration for this. The item stays waiting and the notification is dismissed. There is no token, no step-up and no passkey, because it changes nothing.

The worker never calls a passkey or step-up flow for Not now (G6).

**Unchanged:** `GET /api/m/desk/:token` and `POST /api/m/desk/:token/apply` (the confirm page), `/api/desk/:id/answer|resolve|dismiss|snooze`.

### 4.6 Server: the setting (`apps/server/src/push/answer-setting.ts`, routes in `routes/push.ts`)

```ts
/** Interim rule until C4 (phone pairing) lands: a push subscription from a phone. C4 replaces only this function. */
export async function phoneAddedFor(ctx: Ctx, userId: string): Promise<boolean> {
  return !!(await one(ctx.pool,
    `SELECT 1 FROM push_subscriptions WHERE user_id=$1 AND label ~ '^(Android|iPhone|iPad)\\M' LIMIT 1`, [userId]));
}
export async function answerSettingFor(ctx: Ctx, userId: string): Promise<AnswerSetting> {
  const row = await one(ctx.pool, 'SELECT enabled FROM push_answer_settings WHERE user_id=$1', [userId]);
  const phoneAdded = await phoneAddedFor(ctx, userId);
  return { enabled: row ? row.enabled : phoneAdded, explicit: row ? row.enabled : null, phoneAdded };
}
```

- `GET /api/push/answer-setting` returns `AnswerSetting`.
- `PUT /api/push/answer-setting {enabled}` upserts the row and returns `AnswerSetting`. Being able to turn the feature **on** explicitly without a phone is deliberate: it is how desktop Chrome is tested. Without a phone the default stays off.
- The setting is per user, stored on the server, and applies to every device and organization of that user.
- A client-sent subscription label could claim "Android". That only changes this person's own default for their own notifications, so it is not a privilege gain. It is noted for the security review.

### 4.7 Server: delivery after the window (`push/direct-answers.ts` + a small worker)

```ts
export async function deliverDuePendingAnswers(ctx: Ctx, limit = 50): Promise<number> {
  const due = await rows(ctx.pool,
    `SELECT * FROM desk_pending_answers WHERE state='pending' AND deadline <= $1 ORDER BY deadline LIMIT $2`,
    [ctx.clock.now(), limit]);
  for (const p of due) await deliverOne(ctx, p).catch((err) => ctx.log.error({ err, id: p.id }, 'pending answer'));
  return due.length;
}
```

`deliverOne` does the following:

1. Load the user from `users` and build a `SessionUser` (same fields as `toSession` in `auth/sessions.ts`). If the user is not `active`, mark the answer failed with `user_inactive`.
2. Reload the item and recompute `directAllowed` (which includes `isRoutine`). If it fails now, mark the answer failed with `passkey_level` (the item changed during the window).
3. Call `answerDeskItem(ctx, user, itemId, { answer: label, optionId, ledger: { scope: 'decision' } }, { withinTx })` or `resolveDeskItem(ctx, user, itemId, { resolution, note: 'From the notification' }, { withinTx })`. These are exactly the calls `applyDeskAction` makes today.
4. `withinTx` is a **new optional hook** on `answerDeskItem` and `closeItem`/`resolveDeskItem`. It runs inside their transaction, right before the commit:

   ```ts
   const r = await tx.query(`UPDATE desk_pending_answers SET state='delivered', settled_at=$2
                              WHERE id=$1 AND state='pending' AND deadline <= $2`, [p.id, now]);
   if (!r.rowCount) throw new PendingGone();   // undone (or delivered elsewhere) in the meantime: roll the answer back
   ```

   The item lock and the conditional update on the pending row decide every race:
   - Undo and delivery both need `state='pending'`, and the row lock serializes them. If undo commits first, delivery rolls back. If delivery commits first, undo sees `delivered` and gets 410.
   - A second server instance blocks on the item lock, then finds the item closed. It then tries `UPDATE … SET state='failed' WHERE state='pending'`, which changes 0 rows, so it sends nothing and audits nothing.
5. On success, audit `delivered`. The answer events, card unblock and agent wake-up are the existing ones, committed in the same transaction as `delivered`.
6. On an `HttpError` (`already_answered`, forbidden and so on), run `UPDATE … SET state='failed', reason` only `WHERE state='pending'`. If that changes a row:
   - audit `refused/<reason>`;
   - send the "Not answered" follow-up push (section 5) to that user with `sendToUser`, tag `desk_blocking:<itemId>`;
   - **skip the push** when the item was closed by the same user (they answered on the Desk themselves during the window).
7. On an unexpected error, increment `attempts`, leave the row `pending`, and retry on the next pass. At 5 attempts, mark it `failed/error`, audit it, and notify.

Timing and restart:

- Add a `PendingAnswerWorker` (`apps/server/src/push/pending-worker.ts`). It runs every 5 s with `setInterval(...).unref()`, and once on start. It is **not** on the scheduler's long chain, and it is started in `app.ts` next to `registerPushNotifier`, whether push is enabled or not.
- Optionally, `applyDirectAnswer` can also `setTimeout(deadline - now + 50ms)` for prompt delivery. That timer is only an optimisation: the DB row is the truth.
- After a restart, the boot pass delivers anything already due. Delivery lands between 30 s and about 35 s, never before 30 s.
- Tests call `deliverDuePendingAnswers(ctx)` after `t.clock.advance(...)`.

### 4.8 Web: service worker (`apps/web/public/sw.js`, bump `VERSION` to `v2`)

`push`:

- Keep `safeUrl` / `confirmLinks`. Store `data.deskItemId`, `data.level`, the original `title`/`body`/`url`/`tag`, and per action `{url, mode}`.
- Buttons: `max = self.Notification && Notification.maxActions || 2`. If a `not_now` action is present, show `answers.slice(0, max - 1)` and then Not now. Otherwise show the first `max`.
- Old payloads without `mode` behave exactly as today.

`notificationclick` (with no `event.action`, the click still opens `d.url` as today):

| `mode` of the tapped action | Worker does |
|---|---|
| `confirm` / absent | today: open or focus the confirm page |
| `review` | open or focus `/desk#desk-item-<id>` (the passkey or step-up flow happens there) |
| `not_now` | close the notification; fire-and-forget `POST /api/m/desk/not-now` (failures ignored, nothing else) |
| `direct` | see below |
| `undo` (on the answered notification) | see below |

Direct tap:

1. Close the notification.
2. `fetch('/api/m/desk/<token>/direct', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint }) })`. Use a 10 s `AbortController` timeout. The endpoint comes from `self.registration.pushManager.getSubscription()`.
3. Handle the response:
   - **200**: `showNotification` the answered state: same `tag` (replaces), title "Approved" or "Answered: <label>", body "<who> carries on", `actions: [{action:'undo', title:'Undo · 30 s'}]`, `data {undoToken, undoUntil, original}`, `renotify: false`.
   - **401** or **409 `setting_off`**: `clients.openWindow(<confirm url>)`. This is today's behaviour, with sign-in first when needed.
   - **Other 4xx**: show the failed notification for the code (section 5). Tapping it opens the Desk item.
   - **Network error or timeout** (offline): show the "offline" failed notification. Nothing is queued, and nothing is applied later.

Undo tap:

- `POST /api/m/desk/undo/<undoToken>`.
- **200**: re-show the original notification (`tag`, title, body, fresh `actions` from the response).
- **410**: show "Too late to undo".
- **401**: open the Desk item.
- **Offline**: show "Could not undo" (section 5).

The worker never sends a level or "routine" flag to the server, and the server decides everything (G5). There is also no automatic `skipWaiting`: users get the new worker after the existing "Update available" prompt. The tester must open the app once and accept the update before testing with the app closed.

`apps/web/src/lib/pwa.ts` needs no logic change, because the worker path stays `/sw.js`.

### 4.9 Web: app

- **Settings switch.** `apps/web/src/components/settings/NotificationSettings.tsx` gets a section after "Your devices", using new hooks `useAnswerSetting` and `useSaveAnswerSetting` in `apps/web/src/api/queries/push.ts`. Wording and states are in section 5. `Settings.tsx` only needs a change if the section needs an anchor (`#answer-from-notifications`) for the help link.
- **Desk waiting state.**
  - `DeskItemDtoSchema` (`packages/shared/src/api/desk.ts`) gets `pendingAnswer?: { label: string; by: string; until: string; channel: 'notification' } | null`, next to C1's `level` fields.
  - `queries/desk.ts` (`listDesk`, `getDeskDto`) fills it from `desk_pending_answers WHERE state='pending'`.
  - `apps/web/src/pages/Desk.tsx` shows the chip and hides the answer buttons on an item with a `pendingAnswer`.
  - Counts and badges (`DESK_WAITING_SQL`) are **not** changed, because they are used widely. The item counts until the answer is delivered, a few seconds later. This is noted in the thread.
- **Confirm page.** `DeskActionConfirm.tsx` and `api/queries/governance.ts` are unchanged.
- **Help.**
  - `apps/web/src/help/articles/desk.md` `#from-notification`: rewrite it to cover routine vs passkey buttons, one tap, the 30 s undo, the agent waiting until the window closes, Not now, the switch (on once a phone is added), the fallback to the confirm page when it is off or you are signed out, and Chrome on Android/desktop (other browsers open the page as before).
  - `governance.md`: `#notifications` gets a short version; `#audit-log` lists the new outcomes (answered from a notification, undone, sent to the team, refused with reason, not now; device and time).
  - `apps/web/src/help/pageHelp.ts` only if it quotes the old text.

## 5. Words (screen words)

These are drawn words (GW2-02-SCREENS p-05, p-06, wt-04, s-08) where they exist, and new words where the boards draw nothing. The builder uses this table exactly. Words marked **new** are also listed in the handoff so the BA can confirm or adjust them in GW2-02.

| Place | Words | Source |
|---|---|---|
| Routine notification buttons | answer labels as today (`Approve`, option labels), `Not now` | p-05 |
| Passkey notification buttons | `Review`, `Not now` | p-06 |
| Answered notification | title `Approved` / `Rejected` / `Answered: <label>`; body `<Agent> carries on` (no agent: `The team carries on`); button `Undo · 30 s` | wt-04 (Approved, carries on, Undo · 30 s); Rejected / Answered: **new** |
| Undone | the original notification again, with fresh buttons | card req. 3 |
| Too late to undo | `Too late to undo` / `<Agent> already has your answer. Open the Desk to see it.` | **new** |
| Could not undo (offline) | `Could not undo` / `You are offline. Open the Desk to undo it there.` (if the window has not closed) | **new** |
| Failed: expired | `This button expired` / `Buttons last 15 minutes. Open the Desk to decide.` | adapted from the confirm page ("This link expired" / "Links last 15 minutes…") |
| Failed: used | `Already used` / `This button works once. Open the Desk to see what happened.` | confirm page, "link" → "button" |
| Failed: decided elsewhere (at tap or at delivery) | `Already decided` / `Somebody decided this already. Open the Desk to see how.` | confirm page |
| Failed: passkey level | `Needs your passkey` / `Open it on your phone or computer to decide.` | s4 term (`DESK_LEVEL_LABEL.passkey`) + **new** |
| Failed: not allowed / missing | `Not answered` / `You can no longer answer this. Open the Desk to see it.` | **new** |
| Failed: offline | `Not answered` / `You are offline. Nothing was answered.` | **new** |
| Settings heading | `Answer from notifications` | card req. 7 |
| Switch label + help | `Routine decisions` · `Answer questions, approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.` · `Never from a notification: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey.` | s-08 ("wrist" → "a notification") |
| Switch empty state (no phone, no explicit choice) | switch off and enabled; `On once you add a phone.` | **new** |
| Switch loading / failed | the section's existing loading pattern; on save error `Could not save. Try again.` (as the other settings) | existing pattern |
| Desk waiting chip | `<label> from a notification · goes to <Agent> at HH:MM:SS` | **new** |

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| Android and desktop Chrome, app closed, one tap applies, Desk shows answered | 4.8 direct tap (worker fetch, no window), 4.5 direct endpoint, 4.9 Desk chip; desktop: turn the switch on (4.6) |
| 30 s Undo; undone answer never reaches the agent; delivery only after 30 s, even across a restart | 4.5 undo, 4.7 deadline delivery in one transaction with `delivered`, worker boot pass, DB row |
| Passkey item offers only Review / Not now; direct apply with a valid token is rejected and the item stays unanswered (test) | 4.4 table, 4.3 `directAllowed` + step-up guard, 4.5 step 6.5; test T3 |
| Not now without a passkey on both kinds, no answer | 4.5 not-now, 4.8; tests T7, W3 |
| Token single-use, user-bound, 15 min | reuse of `desk_action_tokens` unchanged; tests T5 |
| On by default with a phone; switch off → confirm page; server refuses | 4.6, 4.4 table, 4.5 step 4; tests T6 |
| Every outcome audited with user, item, device, time | 4.2 event fields; every branch of 4.5 and 4.7 |
| Drawn empty, waiting and failed states with the spec's words | section 5 |
| Confirm page and Desk answering unchanged | no change to those routes; existing `desk-notification-actions.test.ts` and `desk-action-confirm.test.tsx` stay green |
| Help updated | 4.9 Help |
| Security review recorded before merge | process: reviewer checklist in section 8 |

## 7. Tests

Server: extend `apps/server/test/desk-notification-actions.test.ts`, or add `desk-direct-answers.test.ts` with the same harness. Make "phone added" by subscribing with `label: 'Android Chrome'`, and use `t.clock.advance`. Use `apps/server/test/desk-levels.test.ts` (C1) for how to create routine and passkey items.

- **T1** Routine plus a valid token: the direct call returns 200 and the row is `pending`. The item is still `open` and no `QuestionAnswered` or `DeskItemResolved` event exists. At +29 s, `deliverDuePendingAnswers` delivers nothing. At +30 s it delivers: the events exist and the audit shows `applied` then `delivered`.
- **T2** Undo at +29 s gives 200: the row is `undone`, the item is open, the next sweep appends no answer event, `undone` is audited and the response carries fresh actions. Undo at +31 s gives 410 `too_late`. A race test: undo and deliver at the same moment end in exactly one outcome.
- **T3 (required security test)** A passkey-level item with a token from `issueDeskActionToken`. Use an approval without options whose sub-kind C1 lists as passkey, so that `quickActionsOf` would offer Approve: for example a `devops` approval (`grant`, also a step-up kind) and one merge or release sub-kind that is not a step-up kind (so the C1 level alone is what refuses it). The direct call gives 403/409 `passkey_level`, the item is unchanged, no pending row exists, the token is spent, and `refused/passkey_level` is audited. Also: the push payload for that item has only Review and Not now, and no `/m/desk/` URL.
- **T4** Restart: insert pending, build a **new** `createTestApp` (or call the worker's boot pass after clearing in-memory state), advance the clock, and check it is delivered once.
- **T5** Refusals, each audited with its reason:
  - a reused token gives `used`;
  - +15 min gives `expired`;
  - another user's token gives `wrong_user` (and the token stays unspent);
  - a user no longer allowed gives `not_allowed`;
  - an item answered on the Desk first gives `already_answered`;
  - an item answered on the Desk **during** the window by another user makes delivery `failed/already_answered` and sends one follow-up push;
  - the same case where the same user answered sends no push.
- **T6** Setting:
  - with no phone, the default is off and the payload is today's (`confirm`);
  - with a phone added, it is on and the payload is `direct` plus Not now;
  - after `PUT enabled:false`, the payload goes back to `confirm` and the direct call gives 409 `setting_off` with the token unspent;
  - after `PUT enabled:true` without a phone, it is on.
- **T7** Not now on routine and passkey items: 200, no state change, `not_now` audited with device, and no step-up asked (works with a stale-session fixture).
- **T8** Delivery re-checks: if the user is deactivated during the window, delivery fails and is audited; the old confirm page still applies immediately (regression).

Web:

- **W1–W5** `apps/web/src/test/service-worker.test.ts`. Extend `load()` with `pushManager.getSubscription`, a recordable `fetch` and `Notification.maxActions`.
  - **W1** direct 200 shows `Approved` + `Undo · 30 s` with the same tag, and opens no window.
  - **W2** undo 200 re-shows the original with fresh buttons; undo 410 shows "Too late to undo".
  - **W3** Not now posts and opens nothing.
  - **W4** Review opens the Desk URL.
  - **W5** 401/`setting_off` opens the confirm page; 410 `expired` and a rejected fetch (offline) show the failed notifications; old payloads without `mode` behave as before; a non-same-origin URL is still dropped.
- **W6** A NotificationSettings test: default from `phoneAdded`, toggling saves, and the empty state text.
- `desk-action-confirm.test.tsx` is unchanged and passes. Add a Desk test for the `pendingAnswer` chip.

E2E (the tester decides; no browser on the tester shell per ledger): manual UAT on a real Android phone and desktop Chrome, as in the card's test plan.

## 8. Risks and security-review checklist

1. **Removing the confirm step.** It is acceptable only because:
   - (a) it is limited to routine items, decided on the server (C1's `levelOf` from `queries/desk.ts` plus the step-up set plus `quickActionsOf`);
   - (b) a session is required, matching the token's user;
   - (c) the token stays single-use, user-bound and 15 minutes;
   - (d) nothing is applied until 30 s pass and the normal transaction re-checks rights.

   The reviewer verifies each of these in code, and that no level or flag from the client is read.
2. **Lock-screen taps.** Android may allow a notification action without unlocking, so anyone holding the phone can answer a routine item. This is owner decision 4's accepted trade-off (routine only, 30 s undo, switch). Note it in the review.
3. **Shared tokens across devices.** The same payload goes to every device of the user, and the first tap wins: the others get `used` → "Already used".
4. **Service worker update lag.** Until the user accepts "Update available", the old worker opens the confirm page for every button, and Not now / Review open the Desk. This is safe.
5. **C1 interface drift.** The level is read only through `levelOf` in `queries/desk.ts`, which fails to passkey; `isRoutine` adds its own try/catch.
6. **Event schema change.** New enum values on `DeskNotificationActionTaken` are additive. Projections or exports that switch on `outcome` must handle the new values. Grep for consumers (`packages/shared/src/governance/index.ts`, `packages/shared/test/governance.test.ts`).
7. **Rare cases go in the card thread, not the backlog.**
   - Pushes re-sent for an item while it is pending.
   - Badge counts during the window.
   - iOS and Firefox, which have no action buttons or fall back to opening the page.
   - Desk in-app Undo, which is not built (the notification Undo is the only undo).

## 9. Assumptions about unlanded dependencies (checked against the landed C1, `3ad719fc2`)

| # | Assumption | Result | What the landed code shows |
|---|---|---|---|
| 1 | C1 exposes a server classifier that recomputes the level from the item on every call | **Revised** | It recomputes on every read, as assumed. The shape differs: `deskLevelOf(facts)` is pure and sync in `@aom/shared` and takes `{kind, subkind, data, dismissOnlyCloses}`, not `(ctx, item)`. The server wrapper is the exported `levelOf(r)` in `apps/server/src/queries/desk.ts`, which also fails to passkey. Section 4.3 now imports that wrapper (aliased, because the name `levelOf` is taken), drops the async adapter, and drops the move of `STEP_UP_APPROVALS`, which C1 already put in `@aom/shared`. |
| 2 | Level values are `routine` / `passkey`, shared through `packages/shared` | Holds | `DeskLevel = z.enum(['routine','passkey'])` in `packages/shared/src/desk/levels.ts`; `PushPayload.level` uses it |
| 3 | Unknown kinds, unreadable targets and all step-up kinds, merges and releases are passkey | Holds | Unknown kind → `unreadable`; an unlisted sub-kind → `unlisted`; `devops` and `grantRequest` → `grant`, and any routine result for a step-up sub-kind is forced to `step_up`; merges and releases have their own passkey rows. Compared with `quickActionsOf`: alerts, ratings and `approval_step` get no quick actions, so only routine questions and routine plan/retry approvals can be direct (section 4.3). |
| 4 | C1 provides no "phone added" state; this card defines `phoneAddedFor` | Holds | No phone pairing in the code; `pairing_codes` is workstation pairing only |
| 5 | C1 does not change `quickActionsOf`, `canAnswerItem` or the confirm-page apply path | Holds | `push/desk-actions.ts` untouched; `queries/desk.ts` only gained `levelOf`; `routes/desk.ts` only moved the `STEP_UP_APPROVALS` import |
