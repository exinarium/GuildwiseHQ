# GWP-494: chats between an API key and Ada (web banner, read-only composer, key chat hardening)

Repository GuildwiseHQ, target branch `development`. Areas: `apps/web`, `apps/server`, `packages/shared`, `docs/api`.

## 1. The question

Two backlog items ship together:

- **A (web).** A chat that an organization API key started through `POST /api/v1/ada/messages` shows a banner that
  names the key (and says when the key is revoked). It has no composer, because the server refuses a web reply there anyway.
- **B (server).** Hardening of the key chat with Ada: tests for wake grouping, a bounded "unanswered messages" query,
  and a failed batch that never goes silent (bounded retry, then a visible `failed` state in the API and the web, and
  a record of every give-up).

## 2. Findings (current code at `ca800b065`)

### 2.1 What the web already gets

- `GET /api/chats` already marks key chats: `ChatDto.apiKey = { name }` (`packages/shared/src/api/chats.ts:41`,
  produced by `toChatDto` in `apps/server/src/commands/chats.ts:68` from the `api_key_name` subquery at line 96).
  `public-api-ada.test.ts:93` asserts it.
- **The web never reads `apiKey`.** `ChatPanel` (`apps/web/src/components/ChatPanel.tsx`) treats a key chat as the
  owner's CEO chat (`agentRole === 'ceo'`). It shows the composer, the model chip, the CEO state cards and, for an
  empty thread, CEO suggestion buttons that send. A send from the owner fails on the server with `unknown_thread`
  (`chat/relay.ts:174`: the thread must be `created_by` the sender, and key threads are created by the key's operator user).
- The payload has no key id and no key status. The `api_key_name` subquery does not filter on `k.org_id = t.org_id`.
  Operator users are per key, so this does not leak today, but it is an isolation gap.
- `ChatPanel` already has the pattern this card needs: read-only conversations (`retiredDevops`, `retiredBaReports`)
  swap the composer for a `Callout` note (lines 286-294).
- `useChat(threadId)` comes from the chat list (`api/queries/chats.ts:20`). While the list loads, `chat` is
  `undefined`, so the composer renders for a moment even in a key chat (trap, see 4.6).
- `useDraft` writes `localStorage` only when `setDraft` is called. Without a composer, nothing is written.
- Persona chats (`pages/PersonaChat.tsx`), the boardroom (`pages/BoardroomSession.tsx`) and discovery
  (`pages/DiscoverySession.tsx`) do **not** use `ChatPanel`. They have their own composers and are untouched by this card.

### 2.2 Wake grouping (key messages)

- `postKeyMessage` (`ceo/key-chat.ts:133`) calls `enqueueWake` with `reason='operator_message'`,
  `subjectKind='api_key'`, `subjectId=keyId`. `enqueueWake` (`ceo/wakes.ts:141`) coalesces a new wake into a
  **pending** wake with the same `org_id, reason, subject_kind, subject_id`. So several messages close together give
  one wake. Once the wake is `taken`, a new message makes a new wake.
- `chooseWakeGroup` (`ceo/pass.ts:297`) groups the pending key wakes by `subject_id` (one key per batch, never mixed
  with other wakes). `ceoPass` reads pending wakes per `org_id` only. `operatorBatchThread` returns null when a batch
  holds more than one key.
- Tests: `public-api-ada.test.ts` covers "a message posted while its batch runs is answered by the next batch" and
  "a key message runs apart from other wakes". **No test** covers several messages giving one wake, two keys never
  in one batch, or two organizations never coalescing. No grouping bug was found by reading; the tests must prove it.

### 2.3 The unanswered-messages query

- `unansweredKeyMessages` (`key-chat.ts:230`) already has `ORDER BY m.created_at, m.id LIMIT 20` (`BRIEF_MESSAGES`),
  oldest first. `snapshotKeyBatch` stores exactly that list on the batch's wakes (`detail.messageIds`). The brief
  (`brief.ts:215`), the chat-only check and the reply (`report.ts:334`) all read that snapshot. So one batch takes at
  most 20, and after the reply `rewakeUnanswered` queues the overflow. **Bounded already.** What is missing: a named,
  exported limit and a test.
- **Real bug (starvation and silence):** after two failed attempts, `endCeoShift` (`ceo/shift.ts:83`) sets the key
  wakes to `failed`. The messages stay "unanswered", nothing wakes Ada again, and the key gets no reply and no status.
  When a new message arrives later, the next snapshot takes the oldest unanswered messages first, including the failed
  ones, again and again, with no bound. A message that always makes Ada's turn fail therefore makes every later batch
  of that key fail. With 20 or more such messages, new messages never get into a snapshot at all.

### 2.4 How a batch fails today

- `endCeoShift(tx, shift, outcome, extra)` (`ceo/shift.ts:32`) is the one place where a CEO batch ends without its
  report. `crashed`, `timeout` and `no_report` count as attempts; `rejected`, `lost` and `stopped` do not. The batch
  gets `attempts`, the wakes go back to `pending` with that count, and at `attempts >= 2` they become `failed`
  (except `daily_review`). Every caller appends the events it returns (`commands/shifts.ts:2182`,
  `runner-gateway/handlers.ts:1660`, `dispatcher/reaper.ts:150`, `ceo/pass.ts:282`, `ceo/shift.ts:98`).
- "Ada's turn produced no reply" is the `no_report` outcome: a `ceo_done` always carries a non-empty summary
  (`CeoDoneDataSchema`, `min(1)`), and that summary is always posted as the reply.
- `ceo_wakes` and `ceo_batches` are operational tables. They are not projections, and a projection rebuild does not
  touch them (`projections/rebuild.ts`: only projection tables and tables with foreign keys into them are truncated).

### 2.5 Public API

- `GET /api/v1/ada/messages` is served from `routes/public-api-ada.ts` by `keyThreadPage` (`key-chat.ts:335`).
  `routes/public-api/read-ada.ts` serves Ada's report and decisions, not this list, so this card does not touch it.
- The type is `PublicThreadMessage` (`packages/shared/src/public-api/ada.ts:80`). Its OpenAPI twin is
  `PublicThreadMessageSchema` (`public-api/openapi-docs.ts:316`), held equal by a `same<...>` compile-time check, and
  `public-api-openapi.test.ts` checks the document.
- The E2E spec `e2e/tests/ada-api-messages.spec.ts` only filters `data` by id. An additive field does not affect it,
  so no E2E change is needed.

## 3. Options compared

### 3.1 Where the key identity reaches the web

| Option | For | Against |
| --- | --- | --- |
| **(a) Extend `ChatDto.apiKey` to `{ id, name, status }`** | The web already reads `/api/chats`. One SQL change. Additive. | None worth noting |
| (b) New endpoint `GET /api/chats/:id/key` | | An extra request and a new route. The card says no new endpoint unless needed |

**Choice: (a).**

### 3.2 Where the per-message retry and failed state live

| Option | For | Against |
| --- | --- | --- |
| (a) Only wake-level attempts (existing) | No schema change | Attempts are per wake, not per message. Wakes are recreated on every rewake, so a message has no bound |
| (b) Derive per-message attempts from `ceo_batches` (add a `message_ids` column, count failed batches) | No new table | Counting by outcome rules is fragile. Wakes lose `batch_id` when they go back to pending |
| **(c) New operational table `ada_key_message_attempts` (attempts plus `failed_at`), and an event-sourced system message as the give-up record** | Clear bound. Cheap queries. The give-up is in the event log (key, org, message ids), survives a rebuild, and is shown in the web chat with no new web query | One migration, one new small table |
| (d) A new event type that marks messages failed inside `thread_messages.data` | Fully event-sourced | A new event type plus a projector change for a counter that is operational state |

**Choice: (c).** The table is the source of truth for server logic and the API status. The system message is the
durable audit record and the web's source for the failed badge. Both are written in the same transaction.

### 3.3 Retry policy

The card allows "retry in a later batch with an attempt count" or "mark failed after the last attempt" and asks for a
test of both. Design: **both, in sequence.** A message gets `KEY_MESSAGE_MAX_ATTEMPTS = 4` counted attempts: the
batch's two tries, then one later batch with two more tries. After that it is failed for good. Ada never takes it
again, and the key may send it again.

## 4. Design

### 4.1 Database: migration `apps/server/migrations/3067_ada_key_message_attempts.sql`

Use the next free number at build time; several `3066_*` files exist already.

```sql
-- Failed attempts of Ada on messages an organization API key sent her (operational; not replayed from events).
-- One row per key message that was in at least one failed CEO batch. failed_at: Ada gave up on it.
CREATE TABLE ada_key_message_attempts (
  message_id    uuid PRIMARY KEY,
  org_id        uuid NOT NULL,
  key_id        uuid NOT NULL,
  thread_id     uuid NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_batch_id uuid,
  last_error    text,
  failed_at     timestamptz,
  updated_at    timestamptz NOT NULL
);
CREATE INDEX ada_key_message_attempts_thread ON ada_key_message_attempts (thread_id) WHERE failed_at IS NOT NULL;
```

- The table is new, so the migration is safe on existing data: no backfill, and a missing row means 0 attempts.
- **No foreign keys** to `thread_messages`, `threads`, `organizations` or `org_api_keys`. A foreign key to a projection
  table would put the table in the rebuild's `TRUNCATE ... CASCADE` set, and `unsavedCascadeTargets` would flag it.
  Without foreign keys it survives a rebuild like `ceo_wakes` does, and message ids are stable across a rebuild. The
  builder must confirm that the rebuild tests (`rebuild-operational.test.ts` and the `unsavedCascadeTargets` check) stay green.

### 4.2 Server: `apps/server/src/ceo/key-chat.ts`

1. **Named limit.** `export const KEY_BATCH_MESSAGES = 20;` replaces `BRIEF_MESSAGES` and is used by
   `unansweredKeyMessages`. Update the doc comment: one batch answers at most this many, oldest first, and the rest
   waits for the next batch (`rewakeUnanswered` after the reply, `settleKeyBatch` after a failure).
2. **Exclude given-up messages** from `unansweredKeyMessages`:
   ```sql
   AND NOT EXISTS (SELECT 1 FROM ada_key_message_attempts f WHERE f.message_id = m.id AND f.failed_at IS NOT NULL)
   ```
   Keep `ORDER BY m.created_at, m.id LIMIT ${KEY_BATCH_MESSAGES}`.
3. **Isolation hardening.** `rewakeUnanswered` reads the key name with `WHERE id=$1 AND org_id=$2`.
4. **New `export const KEY_MESSAGE_MAX_ATTEMPTS = 4;`** with a comment: two tries of the batch, then one later batch
   with two more tries.
5. **New `settleKeyBatch`.** It runs when an operator batch ends without its report:
   ```ts
   /**
    * An operator batch ended without its report. A counted failure adds an attempt to each message of its snapshot; a
    * message at KEY_MESSAGE_MAX_ATTEMPTS is given up (failed_at, and a system message in the key's chat naming the key,
    * the organization and the message ids). Then the key's wakes are settled: a wake waits while it still has an
    * unanswered message (a new one if its wakes just failed), none when nothing is left. Returns the events to append.
    */
   export async function settleKeyBatch(
     tx: Queryable,
     batch: Row,                                   // ceo_batches row (id, org_id, error)
     snap: { keyId: string; threadId: string; messages: KeyBriefMessage[] },
     counted: boolean,
     at: Date,
   ): Promise<AppendInput[]>
   ```
   - When `counted` and `snap.messages` is not empty, run
     `INSERT ... ON CONFLICT (message_id) DO UPDATE SET attempts = ada_key_message_attempts.attempts + 1,
     last_batch_id, last_error, updated_at ... RETURNING message_id, attempts`. Include `AND failed_at IS NULL` in the
     update guard, or skip rows that are already failed.
   - Gave up: the rows with `attempts >= KEY_MESSAGE_MAX_ATTEMPTS`. Run `UPDATE ... SET failed_at = $at WHERE
     message_id = ANY($ids) AND failed_at IS NULL`. For those ids, return one event:
     ```ts
     {
       streamId: streamId.thread(snap.threadId),
       event: { type: 'ThreadMessagePosted', payload: {
         threadId: snap.threadId, messageId: randomUUID(), authorKind: 'system', kind: 'chat',
         body: `Ada could not answer ${n === 1 ? 'a message' : `${n} messages`} from this key after ${KEY_MESSAGE_MAX_ATTEMPTS} attempts and will not try ${n === 1 ? 'it' : 'them'} again. The key can send ${n === 1 ? 'it' : 'them'} again.`,
         data: { keyMessagesFailed: { keyId, orgId, messageIds, attempts: KEY_MESSAGE_MAX_ATTEMPTS, batchId: batch.id, error: batch error (<=500) } },
       } },
       actor: SYSTEM_ACTOR, scope: orgScope(orgId),
     }
     ```
     This event is the give-up record. It names the key, the organization (payload and scope) and the message ids,
     and it is stored in the event log. The push notifier ignores system messages (`push/notifier.ts:525`), and
     `keyThreadPage` lists only `user`/`agent` messages, so the API never shows the marker itself.
   - Settle the wakes. `left = await unansweredKeyMessages(tx, snap.threadId)` (failed rows are already excluded,
     because the `failed_at` update runs in this transaction).
     - `left.length === 0`: run `UPDATE ceo_wakes SET status='failed' WHERE org_id=$1 AND reason='operator_message'
       AND subject_kind='api_key' AND subject_id=$2 AND status='pending'`. Nothing is left to answer, so no empty
       batch posts a reply that answers nothing.
     - Otherwise call `enqueueWake` with the same shape as `rewakeUnanswered`. It coalesces with a wake that went back
       to `pending`, or with a new message's wake. It inserts a fresh wake (attempts 0) when the batch's wakes just
       became `failed`. That fresh wake is the "later batch". It is bounded because every counted failure adds an
       attempt to every message in the snapshot. Reuse `rewakeUnanswered`, or refactor it to take the already-computed `left`.

### 4.3 Server: `apps/server/src/ceo/shift.ts` (`endCeoShift`)

Inside `if (batch)`:

```ts
const keySnap = await keyBatchMessages(tx, batch.id);      // before the wakes lose their batch_id
... existing UPDATE ceo_batches / UPDATE ceo_wakes ...
if (keySnap) events.push(...(await settleKeyBatch(tx, batch, keySnap, failed, extra.at ?? new Date())));
```

- Import from `./key-chat.ts`. `key-chat.ts` imports `enqueueWake` from `wakes.ts` and nothing from `shift.ts`, so
  there is no import cycle. The builder must check this.
- `releaseOrphan` (stuck batches) and `releaseBatch` without a shift do not count an attempt and leave the wakes
  pending. No change is needed there. `releaseBatch` with a shift goes through `endCeoShift('rejected')`, so
  `counted=false` and only the settle step runs, which is harmless.

### 4.4 Public API: status on key messages (additive)

- `packages/shared/src/public-api/ada.ts`:
  ```ts
  export const ADA_MESSAGE_STATUSES = ['pending', 'answered', 'failed'] as const;
  export type AdaMessageStatus = (typeof ADA_MESSAGE_STATUSES)[number];
  // in PublicThreadMessage:
  /** Key messages only: answered (a reply names it), pending (Ada has not answered yet) or failed (Ada gave up after the last attempt). */
  status?: AdaMessageStatus;
  ```
- `packages/shared/src/public-api/openapi-docs.ts` `PublicThreadMessageSchema`: add
  `status: z.enum(['pending','answered','failed']).optional()`. Keep the `same<...>` check compiling.
- `keyThreadPage` SQL: add a computed column for user rows. Answered wins, so a message Ada did answer is never shown
  as failed:
  ```sql
  CASE WHEN m.author_kind <> 'user' THEN NULL
       WHEN EXISTS (SELECT 1 FROM thread_messages a WHERE a.thread_id = m.thread_id AND a.author_kind='agent' AND a.data->'replyTo' ? m.id::text) THEN 'answered'
       WHEN EXISTS (SELECT 1 FROM ada_key_message_attempts f WHERE f.message_id = m.id AND f.failed_at IS NOT NULL) THEN 'failed'
       ELSE 'pending' END AS key_status
  ```
  Alias the table `m` in the existing query. `toPublicThreadMessage` adds `...(fromKey && r.key_status ? { status: r.key_status } : {})`.
- `docs/api/v1-ada.md`: add `status` to the GET example and a field table. In "The reply flow", add: a message Ada
  fails to answer is retried in a later batch, after 4 failed attempts it is `failed` and never taken again, and
  the key can send it again. Update the Owner sentence to: a banner names the key, there is no message box, and
  failed messages are marked.

### 4.5 Web chat payload: `ChatDto.apiKey`

- `packages/shared/src/api/chats.ts`:
  `apiKey: z.object({ id: z.uuid(), name: z.string(), status: z.enum(['active','expired','revoked']) }).optional()`.
  This is the internal API, and the server always sends all three fields. Never the prefix or the secret.
- `apps/server/src/commands/chats.ts` `CHAT_SELECT`: replace the `api_key_name` subquery with
  ```sql
  LEFT JOIN LATERAL (SELECT k.id, k.name, k.revoked_at, k.expires_at FROM org_api_keys k
                      WHERE k.operator_user_id = t.created_by AND k.org_id = t.org_id LIMIT 1) ak ON true
  ```
  and select `ak.id AS api_key_id, ak.name AS api_key_name, ak.revoked_at AS api_key_revoked_at,
  ak.expires_at AS api_key_expires_at`. `toChatDto`:
  `...(r.api_key_id ? { apiKey: { id, name, status: statusOf({ revoked_at, expires_at }, ctx.clock.now()) } } : {})`.
  `statusOf` is exported from `commands/org-keys.ts`, so it gives the same words as the API keys page.
- Update `public-api-ada.test.ts:93` to `toEqual({ id: key.id, name: 'ops-bot', status: 'active' })`. This is a
  server unit test, not an E2E spec.

### 4.6 Web: `apps/web/src/components/ChatPanel.tsx` (+ a small banner component)

- `const chatQuery = useChat(threadId); const chat = chatQuery.data; const keyChat = chat?.apiKey;`
- **Banner** (new `apps/web/src/components/chat/KeyChatBanner.tsx`, rendered first in the panel when `keyChat`):
  `<Callout tone={status === 'active' ? 'info' : 'warning'} role="note" data-testid="key-chat-banner">`
  - active: `This chat belongs to the API key "{name}". The key holds it: replies are sent only through the API.`
  - revoked: `This chat belongs to the API key "{name}", which is revoked. The key holds it: replies are sent only through the API.`
  - expired: the same with "which has expired".
  Keep the words in one place in that component. Show only `name`, never a prefix or a secret.
- **No composer:** add a `keyChat ? <Callout tone="info" role="note" data-testid="key-chat-read-only">Read only: only the key writes in this chat, through the API.</Callout>`
  branch before `retiredDevops` in the bottom ternary. In a key chat there is then no `Composer`, so there is no
  textarea, no send button, no slash menu, no model chip and no `setDraft` call. Nothing is written to `localStorage`.
- **Trap: composer flash while the chat list loads.** Render the composer only when `!chatQuery.isPending`.
  Otherwise, on a cold load of `/chat/:id`, the composer (with `autoFocus`) shows before `apiKey` is known.
  Intake, OrgDesigner and BuilderChat threads are not in the list, but the list query still resolves, so their
  composer still appears.
- **No CEO extras in a key chat.** Call `useCeoChatState(threadId, isCeo && !keyChat, busy)` and guard
  `QueuedBanner` with `isCeo && !keyChat`. The `empty` state with suggestion buttons that send uses `isCeo && !keyChat`.
  The FullPowerLine, the cards and the ModelChip then disappear on their own, because `ceoState` is undefined.
- **Failed messages:** in `ChatPanel` compute
  ```ts
  const failedIds = keyChat ? new Set(list.flatMap((m) => m.authorKind === 'system'
      ? ((m.data.keyMessagesFailed as { messageIds?: unknown } | undefined)?.messageIds as string[] | undefined) ?? [] : [])) : undefined;
  ```
  Pass it to `MessageList` (new optional prop `failedIds?: ReadonlySet<string>`). `MessageList` passes
  `failed={failedIds?.has(m.id)}` to `UserBubble` (`chat/AgentTurn.tsx`). `UserBubble` gets `failed?: boolean`. When
  it is set, it renders an always-visible line under the bubble, outside the hover-only span:
  `<span data-testid="chat-message-failed" className="text-[11px] text-danger">Not answered: Ada gave up</span>`,
  and adds `data-failed="true"` on the `<li>`. The system marker itself already renders as the centered system line.
  Paging is safe: pages are contiguous from the newest message, and a marker is always newer than the messages it
  names, so a loaded failed message always has its marker loaded too.
- The chat list (`ChatDrawer`, `pages/Chat.tsx`) needs no change for this card. The title already reads
  `Chat with Ada (API key "…")`.

### 4.7 Server stays the authority

No change to `chat/relay.ts`. Add a test that an Owner's `chat.send` into a key thread gets `chat.error` with
`unknown_thread` and stores nothing. Use the `Browser.open` pattern from `devops-behind-ceo.test.ts:54`.

## 5. Tests (what the builder writes)

Server (`apps/server/test`). A new file `ada-key-batches.test.ts` that reuses the world, `mintOrgKey`,
`startCeoShift`, `keepOnline` and the `post`/`read`/`finish` helpers as in `public-api-ada.test.ts`. It can also
extend that file. Do not duplicate the two existing batch tests.

1. **Grouping, several close messages:** three posts → `ceo_wakes WHERE reason='operator_message'` has 1 pending row.
   One shift starts, and its wake `detail.messageIds` lists all three in order.
2. **Grouping, after the batch is taken:** with the shift running, post again → 1 `taken` and 1 `pending` wake. After
   `finish`, still exactly 1 pending (rewake coalesced), and the next shift's brief holds only the new message.
3. **Grouping, two keys:** posts from key A and key B → 2 pending wakes. The first shift takes only one key's wake
   (`status='taken'` rows share one `subject_id`), and its brief does not contain the other key's text.
4. **Grouping, two organizations:** insert a second organization (pattern: `p3-ceo-notices.test.ts:38`). Call
   `enqueueWake(ctx.pool, otherOrg, { reason:'operator_message', subjectKind:'api_key', subjectId: keyA.id, ... })`.
   Expect a separate row, not coalesced with org A's pending wake, and org A's shift takes only its own org's wake.
5. **Limit:** post 20, move `org_api_log.at` back 61 minutes (the existing pattern), post 5 more. The first shift's
   snapshot has exactly `KEY_BATCH_MESSAGES` ids, the 20 oldest in order. `finish` → the reply's `replyTo` has 20 ids
   and one pending wake exists. The second shift's snapshot has the remaining 5. After `finish`, GET returns all 25
   key messages with `status: 'answered'` (none lost).
6. **Failed batch: retry, then give up, then no more:** post m1. Shift 1 `r.ended(…,'crashed')` → wake pending,
   attempts row 1, GET `status:'pending'`. Shift 2 `'timeout'` → the old wake is `failed`, a **new** pending
   operator wake exists, and attempts is 2. Shifts 3 and 4 fail → attempts 4, `failed_at` set, no pending operator
   wake, and GET returns m1 with `status:'failed'`. The key thread has a system message with
   `data.keyMessagesFailed = { keyId, orgId, messageIds:[m1], attempts:4, … }`, and `events` holds that
   `ThreadMessagePosted` with the org scope. `dispatcher().run()` starts no further CEO shift. Then post m2 → the next
   snapshot is `[m2]` only.
7. **Partial give-up never runs an empty batch:** seed m1 with 3 attempts and m2 with 0, fail one shift → m1 is failed,
   m2 stays pending with one pending wake, and the next snapshot is `[m2]`. If only m1 was in the snapshot, the key's
   pending wakes are closed.
8. **Uncounted end:** `r.ended(…,'lost')`/`rejected` adds no attempt.
9. **Web reply refused:** the Owner's `chat.send` into the key thread → `chat.error` `unknown_thread`, and the message
   count is unchanged.
10. **Chat payload:** `GET /api/chats` gives `apiKey { id, name, status:'active' }`. After revoking through the org
    keys route, `status:'revoked'` and the name stays.
11. Existing suites: `public-api-ada.test.ts`, `public-api-read.test.ts`, `public-api-openapi.test.ts`,
    `ceo-wakes.test.ts`, `ceo-once-per-subject.test.ts`, `org-api-keys.test.ts`, `rebuild-operational.test.ts`.

Web (`apps/web/src/test/key-chat.test.tsx`; follow the `renderPanel` mock pattern of `chat.test.tsx`):

- Key chat (`agentRole:'ceo'`, `apiKey:{id,name:'ops-bot',status:'active'}`): `key-chat-banner` contains `ops-bot`,
  `key-chat-read-only` is shown, there is no textbox, no send button and no `chat-suggestions`, no socket
  `sendChat` is called, and `localStorage` has no `aom.chatDraft.<id>`.
- Revoked key: the banner contains `ops-bot` and `revoked`.
- Normal Ada chat (role `ceo`, no `apiKey`) and a builder chat: a composer textbox is present and there is no banner.
  Persona, boardroom and discovery pages do not use `ChatPanel`, and their existing tests keep passing.
- Failed messages: the thread has a user message m1 and a system message with `keyMessagesFailed.messageIds:[m1]` →
  m1's bubble shows `chat-message-failed`, and other bubbles do not.

## 6. Acceptance criteria mapped to the design

| Criterion | Where |
| --- | --- |
| Banner names the key | 4.5 (`apiKey.name`), 4.6 banner; web test |
| No composer, no send from the web | 4.6 read-only branch plus the pending gate; web test (no textbox, no sendChat, no draft) |
| Revoked key still named, says revoked | 4.5 `status` via `statusOf`, 4.6 words; server test 10, web test |
| Other chats unchanged | 4.6 changes apply only when `keyChat`; web test for Ada and builder chats; persona, boardroom and discovery untouched |
| Wake grouping tests | Tests 1-4 |
| Bounded unanswered query, oldest first, overflow waits | 4.2 (1, 2); test 5 |
| Failed batch retried with a count, then failed, visible in API and web, no endless retry | 4.1-4.4, 4.6; tests 6-8, web failed test |
| Every give-up recorded with key, organization and message ids | 4.2 (5) system `ThreadMessagePosted` event; test 6 |
| Additive API, OpenAPI test passes, docs updated | 4.4; `public-api-openapi.test.ts`, `docs/api/v1-ada.md` |

## 7. Risks and traps

- **Import cycle** `shift.ts` → `key-chat.ts`: `key-chat.ts` must not import `shift.ts`.
- **Order inside `endCeoShift`:** read the snapshot before the wakes `UPDATE` (it sets `batch_id = NULL`).
- **No foreign keys** on the new table (rebuild cascade), see 4.1.
- **Isolation:** every new query filters by `org_id` and/or `key_id`/`thread_id`. The new wake uses the key's own
  `subject_id`. `api_key_*` columns join on `k.org_id = t.org_id`.
- **Answered wins over failed** in the API status, and the system marker never appears in `GET /api/v1/ada/messages`.
- **Never show the secret or the prefix** in the web.
- **Merge overlap:** GWP-503 (public API leftovers, also in investigation) may also edit
  `packages/shared/src/public-api/openapi-docs.ts` and the API docs. Expect a small textual conflict, so no order is
  recorded. GWP-500 and GWP-501 touch key identity text, with no shared functions found.
- Behaviour that is not changed and is documented: a key wake nobody takes within 24 hours is dropped. Its messages
  stay `pending` and are answered by the key's next batch.

## 8. Size

About 150 lines in the server (key-chat, shift, chats, migration), 60 in shared and docs, 80 in the web, and about
350 in tests. The card is already rated large.
