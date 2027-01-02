# GWP-606: Owner's word. Ada carries out a Desk decision only on a verified message from the signed-in owner

Status: design, for the owner's approval before the build. Repository GuildwiseHQ, branch development.
First written against base commit 1a1aac3cd. Reviewed on 2026-12-25 against e89dc7e18, after "Ada runs the floor" (card 71) and the owner-only floor landed; section 9 lists what changed in that review.
Scope: apps/server, packages/shared, apps/web, and one subcommand in apps/runner (the `aom ceo` CLI).

## 1. The question

The owner wants to decide Desk items by talking to Ada, with no need to open the Desk. Ada may then carry out the decision on the owner's behalf (this is "the owner's word"). This card is the server base for that. The server must accept such a decision only when it can prove three things from its own records, never from the model's prompt:

1. The words come from the signed-in owner, in the owner's own Ada conversation, in a browser session.
2. The words are the owner's own: not quoted, pasted or forwarded text, not a card, a comment, an agent or an API key.
3. The words are about this item and this choice.

The decision is recorded as the owner's and can be traced to the message. Some categories always need the owner's own passkey.

## 2. Findings (how the code works today)

### 2.1 Who is calling Ada's tools

- `apps/server/src/ceo/gateway.ts` `ceoCallContext()` works out the origin of every `aom ceo` call from the server's own rows:
  - a shift of kind `chat` whose `ceo_turns` row has `mode='order'` is an order turn;
  - any other `chat` shift is `{kind:'owner', turnId: shift.id (only when a turn row exists), chatThreadId}`. Note: a chat shift with **no** turn row also gets `kind:'owner'`, so the owner's-word check must require the turn row itself (step 1 below);
  - anything else is a wake. A wake is `untrusted` when one of its wakes is untrusted, and `fromKey` when it holds an API-key `operator_message`.
- `ceo_turns` rows of mode `owner` are made only by `ChatRelay.sendCeo()` (`apps/server/src/chat/relay.ts:450`). Order turns are made by `ceo/order-turns.ts`. `sendCeo` is reached only from `chat.send` on the browser gateway. The browser gateway authenticates with the session cookie (`lookupSession`). `send()` also checks that the user is active and is the organization Owner.
- `sendCeo` appends `ThreadMessagePosted` (author `user`, `authorUserId` = the owner, `data.turnId`) and `CeoTurnQueued {turnId, threadId, messageId, mode:'owner'}` together. So `ceo_turns.message_id` is the exact owner message that the turn answers.
- `ownerRequested()` (`ceo/engine.ts`) already treats an owner turn with `turnId` as the owner's own request.

### 2.2 API-key messages (the main trap)

`ceo/key-chat.ts` `postKeyMessage()` stores a key's message in the key's own Ada thread. That thread is `created_by = key.operatorUserId`. The message has `authorKind:'user'` and `authorUserId = operator.id`, and it is marked `data.outside = {source:'api_key', keyId}`.

These messages never get a `ceo_turns` row. They wake Ada through an untrusted `operator_message` wake. So a check on "author is a user in a chat thread with Ada" alone is not enough. The check must require the owner turn and must exclude `data.outside`. (Operator users are `users.kind='operator'` and never hold a session.)

### 2.3 How the owner decides on the Desk today

`apps/server/src/commands/desk.ts`:

- `answerDeskItem(ctx, user, id, req, hooks)` handles questions and escalations.
- `resolveDeskItem(ctx, user, id, req, hooks, proof)` handles approvals and alerts. It calls `closeItem` and then `closeLockedItemIn`, which holds every per-kind effect.
- `dismissDeskItem`.
- `DeskTxHooks` already has `withinTx` and an `outside` mark (used for public API keys). So adding another mark here is the established pattern.
- Passkey: `closeLockedItemIn` calls `assertBoundVersion` whenever `requiresPasskey(item, 'approved')` is true. That is the case for `PASSKEY_BOUND_SUBKINDS` (`large_merge`, `approval_step`, `ship_release`, in `packages/shared/src/desk/passkey-approval.ts`) when their level is `passkey`. Without a proof it throws 403 `passkey_required`.
- Approval steps (design approvals and code approvals) go through `commands/approval.ts` `decide()`:
  - `approveStep` and `sendBackStep` are the owner's path;
  - `decideStepForCeo` is Ada's own path. It skips the approver check and the passkey (`passkeyApproval = !via && …`).
- A CEO recommendation (`ceo_recommendation`) is accepted by `ceo/accept.ts` `acceptRecommendation()`: the stored action runs again through `runAction` with `acceptedFrom` and `force`, so its `prepare` (and every server-side measurement in it) runs again at that moment.

### 2.4 Levels and the "never" lists

- `packages/shared/src/desk/levels.ts` `deskLevelOf()` classifies every Desk sub-kind with a reason. Routine reasons: `question`, `plan`, `trusted_tool`, `retry`, `notice`. Passkey reasons: `merge`, `release`, `secret_access`, `grant`, `spending`, `deletion`, `untrusted_tool`, `step_up`, `unlisted`, `unreadable`. The table fails safe.
  - A design approval step (`approval_step` with `data.design`) is `plan`, so it is routine.
  - `requirement_gap` ("Finish anyway") is `merge` but not passkey-bound, so it needs no proof today.
  - `large_merge` is `merge` and passkey-bound, so it needs the passkey today.
- **The shared owner-only floor (landed with card 71).** `packages/shared/src/ceo/owner-only.ts` holds the one list of what is always the owner's: `OWNER_ONLY = production_release, production_devops, secrets, spending, deletion, members, own_rights`, with `OWNER_ONLY_LABEL`, the class map `OWNER_ONLY_OF_CLASS`, the reserved-key map `OWNER_ONLY_OF_RESERVED`, `OWN_RIGHTS_SUBKINDS` (`ceo_permission`) and the pure `ownerOnlyOf(facts)`. For a Desk item it maps the `deskLevelOf` reason: `secret_access` → secrets, `spending` → spending, `deletion` → deletion, `release` → production_release (except a `deploy_release` whose `data.ownerOnly === false`, a test release), and `ceo_permission` → own_rights. Today it is used for woken calls (`engine.ts` `ownerOnlyOfPrepared`, `gateway.ts`, `operator.ts`, `operator-queues.ts`, `question-clock.ts`) and its labels feed the CEO brief (`ownerOnlyBriefText`).
- `packages/shared/src/public-api/never.ts` `keyMayCloseDeskItem()` is the never-list for API keys, built on the same levels. That is the model to follow for a pure, server-fed gate.
- There is no Desk sub-kind for organization members today: member changes are made in Settings, not on the Desk.

### 2.5 Records and display

- `DeskItemResolved` and `QuestionAnswered` (`packages/shared/src/events/desk.ts`) carry:
  - `by` / `answeredBy` (a `DeskActor`);
  - additive optional marks: `device`, `passkey`, `outside`.
- The device interceptor (`desk/decision-device.ts`) stamps a device only on requests that set one. The CEO gateway sets none.
- The Desk history DTO is `DeskHistoryEntry.decidedBy` (`packages/shared/src/api/desk.ts`), built in `apps/server/src/queries/desk.ts` and shown by `apps/web/src/pages/desk/DeskHistory.tsx`.
- Card thread lines are made with `cardMessage()` (`commands/common.ts`). Decision files in the vault come from `commands/decisions.ts`.
- Ada's own actions (`ceo/actions*.ts`) write `by = ceoBy(env)` (an agent). They are Ada's decisions, not the owner's, so they are the wrong vehicle for this card.

### 2.6 `actAsAda`

`ceo/operator.ts` `actAsAda` (now near line 868) runs `runAction` with a fixed `{kind:'wake', scopeId:'operator:<org>', untrusted:false}` origin. It is the operator loop's and backlog triage's path. It must not be widened, and the owner's-word path must not reuse it. This is the trap named in the card brief.

### 2.7 Card 70 repair actions after card 71

Card 71 added `aom ceo act repair` (`ceo/actions15.ts`, class `devops.ada_repair`) and `aom ceo act devops-close` (class `devops.request`). A repair is Ada's own action, but under the default policy (`devops.ada_repair: recommend`, `decide` only at Hands-off, `ceo/involvement.ts`) a repair she proposes below Hands-off becomes a `ceo_recommendation` Desk item with `data.class='devops.ada_repair'` ("Do it" / "Not now"). Accepting it re-runs `prepare`, so the server measures again that DevOps is stuck, offline or the problem, and the runner still needs the workstation's maintenance permission. A DevOps request may also name a repair (`devops --repair`); it stays class `devops.request`.

## 3. Options compared

### Option A: a flag on Ada's existing actions (`runAction` with `ownerWord`)

- Pros: reuses policy, limits and audit.
- Cons:
  - Ada's action set covers only part of the Desk (no requirement gap, large merge, size exception, DevOps, outbound and so on).
  - The decision would still be Ada's (`by` = agent, policy verdicts, "go with recommendations" logic).
  - Every new Desk kind would need a new Ada action.
  - It fails requirement 3 ("every Desk decision the owner can take today with a button").

### Option B: a new owner-word gateway op that calls the owner's own Desk commands as the owner (recommended)

- Ada calls `aom ceo owner-word …` in an owner turn.
- The server checks the origin, the message, the words, the item and the gate.
- If all pass, it runs exactly the function the owner's button runs (`answerDeskItem`, `resolveDeskItem`, `dismissDeskItem`, `decide()` for steps) with the owner as the user. A new `ownerWord` mark goes on the event, and the record is written in the same transaction.

Pros:

- Identical effects and permission checks to the button.
- The decision really is the owner's (`by: {kind:'user', userId: owner}`).
- The existing passkey assertion in `closeLockedItemIn` still runs as a second barrier.
- New Desk kinds are covered automatically, subject to the gate, which fails safe.

### Option C: Ada drafts the decision and the owner taps a confirm card in the chat

- This is safest, but it is a button press again. It does not meet "handled in one conversation without opening the Desk". It already exists for recommendations (`inlineTurnId`).
- Kept as the fallback when a check fails.

**Recommendation: option B.**

## 4. The design

### 4.1 Flow

```
owner (browser session) ──chat.send──► relay.sendCeo ──► ThreadMessagePosted + CeoTurnQueued{mode:'owner', source:'web_session'}
                                                     └─► Ada's chat turn (shift.kind='chat', shift.id = turnId)
Ada: aom ceo desk present --item A --item B           ──► server records the presentation (thread, turn, item, number, version)
...  (Ada's reply lists 1. A, 2. B with choices)
owner: "yes to 1, no to 2"  (a new owner turn T2, message M2)
Ada (in T2): aom ceo owner-word --message M2 --item A --choice approve --words "yes to 1"
             aom ceo owner-word --message M2 --item B --choice reject  --words "no to 2"
server, per call: origin ✓ message ✓ own words ✓ item presented + anchored ✓ choice in words ✓ gate ✓
              → the owner's own Desk command as the owner, with the ownerWord mark, plus OwnerWordDecided and the card thread line, in one transaction
              → refused at any step: OwnerWordRefused is logged, the item stays waiting, and a reason with a link is returned to Ada
```

### 4.2 The server checks, in order (new module `apps/server/src/ceo/owner-word.ts`)

Every refusal returns `{status:'refused', code, message, link}`. It appends `OwnerWordRefused` (section 4.6) and changes nothing on the item.

1. **Origin** (in `ceoRpc`, before anything else). The caller must be:
   - `call.kind === 'owner'`, **and** a `turn` row exists (`call.turn`) with `mode='owner'` and `status='running'` (a chat shift without a turn row also gets `kind:'owner'` from `ceoCallContext`, so the turn row is required explicitly);
   - from a shift of kind `chat`;
   - with `origin.fromKey`, `origin.untrusted`, `origin.order` and `origin.acceptedFrom` all unset.

   Wakes (including API-key batches and anything started from card text), order turns, accepted recommendations and `actAsAda` (a wake origin) never pass. Any turn mode other than `owner` is refused. Code: `not_owner_turn`.

2. **The message is this turn's own owner message.** `--message` must equal `turn.message_id`. Code: `not_this_turn` when it is another id, `no_message` when it is missing.

   This is stricter than "any message in the conversation". It makes "a message from a different conversation" and "an older message" impossible by construction. A clarifying answer ("she asks once") is a new owner message with its own turn, so it carries its own words.

3. **The message row is genuine** (one SQL query):

   ```sql
   SELECT m.id, m.body, m.data, m.created_at, m.thread_id, t.id AS turn_id
     FROM ceo_turns t
     JOIN thread_messages m ON m.id = t.message_id AND m.thread_id = t.thread_id
     JOIN threads th        ON th.id = t.thread_id
     JOIN users u           ON u.id = m.author_user_id
    WHERE t.id = $turnId AND t.org_id = $orgId AND t.mode = 'owner' AND t.source = 'web_session'
      AND m.id = $messageId AND m.author_kind = 'user' AND m.author_user_id = $ownerId   -- orgOwnerId() now
      AND m.kind = 'chat' AND (m.data->'outside') IS NULL
      AND th.kind = 'chat' AND th.agent_id = $ceoAgentId AND th.created_by = $ownerId AND th.deleted_at IS NULL
      AND u.kind = 'user' AND u.status = 'active'
   ```

   Codes:
   - `unknown_message`: no row at all;
   - `not_owner`: the author is not the current owner;
   - `api_message`: the message has `outside`, or it is in a key thread;
   - `agent_message`: the author kind is agent.

   The builder runs a second, narrower query for the code only when the first one fails, so the refusal reason is exact. The builder confirms the real column names (`thread_messages`, `threads`) against the migrations.

   `ceo_turns.source` is a new column (section 4.5). Only `sendCeo` writes `'web_session'`. Order turns and any later path (for example the watch device of GWP-610) write something else, so they must be allowed here explicitly by a later card.

4. **Own words** (pure function in `packages/shared/src/ceo/owner-word.ts`, `ownTextOf(body, pasted)`). The function removes everything that is not the owner's own typing and returns the remaining text segments:
   - (a) blockquote lines (`^\s*>`);
   - (b) fenced code blocks (```` ``` ```` and `~~~`);
   - (c) everything from a forward or reply header on: `---------- Forwarded message`, `Begin forwarded message:`, `-----Original Message-----`, `On … wrote:`, or a `From:` + `Sent:`/`Date:` header block;
   - (d) text between double quotation marks `"…"`, `“…”`, `„…“`, `«…»`. Single quotes are not removed, because of apostrophes; the other rules catch a quoted `'yes'` from mail and paste;
   - (e) the ranges the browser marked as pasted.

   For (e), the web composer records paste ranges on `chat.send` as a new optional `pasted: [{start,end}]` field. The server stores it in `ThreadMessagePosted.data.pasted`. A client can only *narrow* the owner's words with this field, never widen them, so trusting it is safe.

   The `--words` value must be:
   - non-empty after trimming;
   - at most 500 characters;
   - found (whitespace-normalised, case-insensitive) inside one own-text segment.

   The record stores the **verbatim** span cut from the message body, not Ada's copy. Code: `words_not_owners`, with the message "these words are not the owner's own (quoted, pasted, forwarded or not in the message)".

5. **The item is in this conversation and the words point at it.**
   - New read op `aom ceo desk present --item <id>…`, owner turns only. It returns server-made lines: number, title, choices with their labels, the level, and "needs your passkey" where it applies. It records one row per item in the new `ada_desk_presentations` table: thread, turn, item, position, version (head SHA for merge items, `null` otherwise), and time.
   - GWP-609 builds the conversation on top of this. For this card, the op and the table are enough.
   - The check needs a presentation of the item in the same thread, made **before** `m.created_at`, by an earlier owner turn, at most 24 hours old. The item must still be `open`. Code: `not_in_conversation`.
   - Anchor. Look at the latest presentation in the thread before the message. If it listed more than one item, the own words must name this item:
     - its number in that list (`1`, `#1`, `no. 1`);
     - or its card ref (`GWP-12`);
     - or an "all" word (`all`, `both`, `every`, `everything`), which applies to every item of that presentation.

     If it listed exactly one item, no anchor is needed. Code: `item_not_named`. This stops a short "yes" being applied to the wrong item.

6. **The words say this choice** (pure, in the same shared module):
   - `approve` needs an affirmative marker (`yes`, `ok`, `okay`, `sure`, `approve`, `approved`, `go ahead`, `do it`, `agreed`, `accept`, `merge`, `finish`) or the label of the item's approve option.
   - `reject` needs a negative marker (`no`, `not now`, `reject`, `decline`, `don't`, `do not`, `keep it open`, `send back`, `hold`) or the reject or keep option's label.
   - `option:<id>` needs that option's label or its id.
   - `answer` (free text to a question) needs the words themselves. The answer Ada files is stored next to them, and the record keeps both.
   - Words that hold markers for **both** yes and no are refused as `ambiguous`, so Ada asks once.

   Codes: `choice_not_in_words` and `ambiguous`. A false refusal is harmless: the item waits, and Ada asks or offers the button.

7. **The gate** (pure, `packages/shared/src/desk/owner-word.ts` `ownerWordGate(facts)`). The facts come from the server's own `desk_items` row (and, for a `ceo_recommendation`, its `data.class` and the `ceo_actions` row's reserved key), as in `keyMayCloseDeskItem`. The result is either `{ok:true}` or `{ok:false, category, code:'needs_passkey'}`. The gate applies to **any** decision on these items, yes or no, so that "no" can never be used to slip past it.

   **Rule 1: the shared owner-only floor first (revised in review, section 9).** The gate does not keep its own list of the owner-only categories. It first calls `ownerOnlyOf()` from `packages/shared/src/ceo/owner-only.ts`:

   ```ts
   const floor = ownerOnlyOf({
     cls: item.subkind === 'ceo_recommendation' ? String(data.class ?? '') : '',
     reservedKey: recommendationReservedKey ?? null,          // from ceo_actions, server row
     item: { kind: item.kind, subkind: item.subkind, data: item.data },
   });
   if (floor) return { ok: false, category: floor, code: 'needs_passkey' };   // OwnerOnly
   ```

   So releases, secrets, spending, deletion and Ada's own rights (`ceo_permission`) come from the one shared list, and so do recommendations whose class is owner-only (`ceo.policy`, `org.members`, `billing`, `secrets`, `project.delete`, `devops.fire`, …) or whose reserved key is (`production_deploy`, `release_publish`, `budget_paused`, `devops_destructive`). A category added to that list later is refused here with no change to this card's code.

   **Rule 2: the owner's-word rows**, for what the shared floor leaves open. These are not "always the owner's" for a woken Ada, but this path keeps the conservative reading the owner asked for (section 6, points a and b) or fails safe:

   | `deskLevelOf` reason / sub-kind (after rule 1) | owner's word | category for the refusal |
   |---|---|---|
   | question, plan (includes design approval), trusted_tool, retry, notice | allowed | none |
   | `merge`, not passkey-bound (`requirement_gap` "Finish anyway", `finalize_failed`, `conflict_*`, `main_merge_skipped`, `not_pushed`, `saved_work`, `manual_qa`, `working_branch`, `pr_timed_out_twice`, `submodule_pin`, `repo_empty`, `main_branch_unset`, and the housekeeping items `housekeeping_skipped` and `housekeeping_failing`) | allowed | none |
   | `large_merge`, and `approval_step` that is not a design | **decision D1** (section 6) | `merge_passkey` |
   | `release` items the floor leaves open (a test-environment `deploy_release` with `data.ownerOnly === false`) | refused (point a) | `production_release` (the words say "a release") |
   | sub-kinds in `OWNER_WORD_MEMBER_SUBKINDS`: `definition` (makes a role available, that is hiring) and `suspicious_role`, plus any future member sub-kind | refused | `members` |
   | `standing_order` (an authorized order widens Ada's authority), `gate`, and any item whose `data` changes the CEO policy, involvement or delegation | refused | `own_rights` |
   | other `grant`, `step_up`, `untrusted_tool` (DevOps approvals, workstation holds, platform grants, recipes, packs, playbook workstation, feature override) | refused (point b) | `access_rights` |
   | `ceo_recommendation` | allowed only when `data.class` is in `OWNER_WORD_RECOMMENDATION_CLASSES` (card release, reprioritise, message agent, stop shift, pause or resume agent, desk answer, triage and notice, a non-destructive DevOps request `devops.request`, and Ada's own repair `devops.ada_repair`, see section 9) | `access_rights` otherwise |
   | `ceo_decision` (Ada's own decision for review) | `acknowledged` or `dismissed` only (a correction keeps its own `aom ceo correction` path) | none |
   | `unlisted`, `unreadable`, `workstation_hold`, `workstation_local_step` | refused (fail safe) | `unknown` |

   Category type: `OwnerWordCategory = OwnerOnly | 'merge_passkey' | 'access_rights' | 'unknown'`. The refusal text is `"<item title>" needs your passkey (<category words>). Open it: <link>`, where the link is `/desk/<itemId>`. For an `OwnerOnly` category the words are `OWNER_ONLY_LABEL[category]`; only the three extra categories have their own words, in one words constant in the shared owner-word module.

   Second barrier: whatever the gate says, the call goes into the owner's own command **without** a passkey proof. A passkey-bound approval is therefore still refused by `assertBoundVersion` (`passkey_required`) unless D1-A is chosen (section 6).

8. **Idempotency.** The key is `owner-word:<messageId>:<itemId>`. If a `decided` row with that key exists, the call returns `duplicate` with the earlier record. Running the same call twice decides once.

### 4.3 Carrying it out (owner's own commands, owner as the user)

`carryOutOwnerWord(ctx, call, item, choice, ownerWord)` in `ceo/owner-word.ts`:

- `user = (await sessionOfUser(ctx, ownerId)).user`. This is the verified message author, which is also the current owner. Do **not** use `ownerPrincipal()` for the decision: it returns the org owner, not the author. The two are checked equal in step 3, and the author id is the one that goes on the record.
- Question or escalation: `answerDeskItem(ctx, user, id, {answer, optionId, ledger:{scope:'decision'}}, {ownerWord, withinTx})`.
- Approval or alert: `resolveDeskItem(ctx, user, id, {resolution, note}, {ownerWord, withinTx})` (no proof). A `ceo_recommendation` approved this way goes through the same branch the "Do it" button uses (`acceptRecommendation`), so the stored action's `prepare` runs again with all its server checks.
- Dismiss: `dismissDeskItem(…, {ownerWord, withinTx})`.
- Design approval step: `decide(ctx, user, ref, 'approved' | 'sent_back', note, sha, undefined, {ownerWord})`.
  - Change `decide`'s `via` to accept `{agentId}` (Ada's own path, unchanged) or `{ownerWord}`.
  - Only `{agentId}` may skip the passkey: `const passkeyApproval = !via?.agentId && …`.
  - The step's `sha` is the head that was presented (from the presentation row), so a push after the owner spoke makes it stale, as the button does.
- `DeskTxHooks` and `CloseOptions` gain `ownerWord?: OwnerWordMark`. In `closeLockedItemIn` the `DeskItemResolved` payload adds `...(opts.ownerWord ? { ownerWord: opts.ownerWord } : {})`. `QuestionAnswered` does the same in `answerDeskItem`. `by` stays `{kind:'user', userId: owner}`: it is the owner's decision.
- `withinTx` appends `OwnerWordDecided` and the card thread line (section 4.6), so the decision and its record commit together or not at all.
- Do **not** wrap the call in `withActingAgent`. The actor is the owner (`userActor`). The device interceptor sets nothing, because the gateway has no device context. The DTOs show the via-Ada line instead of a device.
- The learning hooks (`onOwnerAnswer`, `onOwnerDecided`) run as usual. Pass `remember: false`.
- Errors thrown by the command (`HttpError`: already resolved, wrong kind, stale, `passkey_required`) are returned to Ada as `refused`, with an `OwnerWordRefused` row whose code is `command:<err.code>`.

### 4.4 The RPC and CLI

- `packages/shared/src/ceo/ipc.ts` `CeoRpcSchema` gets:
  - `{op:'owner_word', message: uuid, item: uuid, choice: 'approve'|'reject'|'dismiss'|'acknowledge'|`option:${string}`|'answer', words: string (1..500), text?: string (≤20000, needed for 'answer'), note?: string (≤2000)}`;
  - a read op `{op:'desk_present', items: uuid[] (1..20)}`.
- Add `owner_word` to `WRITE_OPS` in `ceo/gateway.ts`. `desk_present` is a read op that writes a fact. Keep it out of `WRITE_OPS` so a paused Ada can still list items, but refuse it outside owner turns.
- In `apps/runner/src/aom/aom-cli.ts`, the `aom ceo` CLI gets `aom ceo owner-word --message --item --choice --words [--text] [--note]` and `aom ceo desk present --item …`. These mirror the existing `aom ceo act`, `recommend` and `delegate` plumbing.
- One message may decide several items: one `owner-word` call per item, all with the same `--message`. Each call gives one record that points at the same message (AC 8).
- `ceo/brief.ts` (owner-turn brief) gets three lines: what `owner-word` is, that it needs the current message id and the owner's exact words, and that a refusal means "offer the button or the passkey link". The prompt is a guide only. Nothing depends on it.

### 4.5 Data model (migration `apps/server/migrations/3073_owner_word.sql`)

The number is the next free prefix after the landed `3072_*` files; the builder takes the next free one at build time if more have landed.

```sql
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS source text;          -- 'web_session' from relay.sendCeo; NULL = older or other

CREATE TABLE IF NOT EXISTS ada_desk_presentations (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, thread_id uuid NOT NULL, turn_id uuid NOT NULL,
  desk_item_id uuid NOT NULL, position int NOT NULL, version text, presented_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS ada_desk_presentations_thread_idx ON ada_desk_presentations (thread_id, presented_at DESC);

CREATE TABLE IF NOT EXISTS owner_word_decisions (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, outcome text NOT NULL CHECK (outcome IN ('decided','refused')),
  code text,                                  -- refusal code (NULL when decided)
  category text,                              -- gate category when refused for the passkey
  owner_user_id uuid,                         -- the verified author (NULL when the message did not verify)
  words text,                                 -- verbatim span from the message (decided), or Ada's claimed words (refused, ≤500)
  thread_id uuid, message_id uuid, turn_id uuid,
  desk_item_id uuid NOT NULL, card_id uuid, card_ref text,
  choice jsonb NOT NULL,                      -- {choice, resolution, optionId?, optionLabel?, answer?}
  carried_by_agent_id uuid NOT NULL,          -- Ada
  created_at timestamptz NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS owner_word_decided_once ON owner_word_decisions (message_id, desk_item_id) WHERE outcome='decided';
CREATE INDEX IF NOT EXISTS owner_word_item_idx ON owner_word_decisions (desk_item_id, created_at DESC);
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS owner_word_decision_id uuid;  -- set by the DeskItemResolved/QuestionAnswered projector
```

### 4.6 Events (packages/shared/src/events, additive)

- `CeoTurnQueued.payload.source?: 'web_session'`, set only by `relay.sendCeo`.
- `ThreadMessagePosted.data.pasted?: Array<{start:number,end:number}>`. It is already free-form `data`; add a zod refinement in the chat.send schema (at most 50 ranges, all within the body length).
- `OwnerWordMark = { decisionId, ownerUserId, threadId, messageId, turnId, words, carriedByAgentId }`. It is added as optional `ownerWord` on `DeskItemResolved`, on `QuestionAnswered` and on the approval-step decision event. Older events have no such field.
- New `AdaDeskPresented { orgId, threadId, turnId, items:[{deskItemId, position, version|null}] }` on stream `ceo(orgId)`, projected into `ada_desk_presentations`.
- New `OwnerWordDecided { decisionId, orgId, ownerUserId, words, threadId, messageId, turnId, deskItemId, cardId?, cardRef?, choice, carriedByAgentId }`, projected as `outcome='decided'`.
- New `OwnerWordRefused { refusalId, orgId, code, category?, claimedMessageId?, ownerUserId?, threadId?, turnId?, deskItemId, choice, words (≤500, Ada's claim), carriedByAgentId }`, projected as `outcome='refused'`. Appended on its own, outside any decision transaction.
- Card thread line: `cardMessage(card, {kind:'agent', agentId: ada}, 'answer', 'Decided by <owner name> via Ada: "<words>" (<choice words>)', {deskItemId, ownerWord:{decisionId, threadId, messageId}})`. The builder may pick an existing `ThreadMessageKind` that fits better; `answer` is what Ada's answers use today.
- Vault decision file (`commands/decisions.ts` `DecisionRecord`): `answeredBy: '<owner> via Ada'` plus a line with the owner's words. This is optional polish; skip it if it makes the build too large.

### 4.7 API and web

- `DeskItemDto` (resolved items) and `DeskHistoryEntry` gain `viaAda: { ownerName: string; words: string; threadId: uuid; messageId: uuid } | null`. They are filled in `queries/desk.ts` from `owner_word_decision_id` joined to `owner_word_decisions` and users.
- The card thread DTO passes `data.ownerWord` through. Check that the card-thread message mapper keeps `data` keys, or add `ownerWord` to its allow-list.
- Web:
  - `pages/desk/DeskHistory.tsx` and the resolved item view show `Decided by <owner> via Ada: "<words>"` with a link "See the message" to Ada's conversation at that message. The builder confirms the route of the Ada chat page, for example `/ceo?thread=<threadId>#m-<messageId>`.
  - The card thread renders the same line and link for messages with `data.ownerWord`.
  - Put the words in the desk words file next to the decision and device words (ledger 4cdc9e53: one words file).
- Web composer for Ada (the owner chat input): record paste ranges (the `onPaste` selection start plus the pasted length, adjusted on later edits; it is good enough to drop a range when the text inside it changes) and send them as `pasted` on `chat.send`.

### 4.8 Files to change

| Area | File | Change |
|---|---|---|
| shared | `src/ceo/owner-word.ts` (new) | `ownTextOf`, `wordsInOwnText`, `anchorOk`, `choiceInWords`, marker lists, words constants |
| shared | `src/desk/owner-word.ts` (new) | `ownerWordGate` (rule 1 calls `ownerOnlyOf` from `src/ceo/owner-only.ts`; rule 2 is the owner's-word table), `OwnerWordCategory`, `OWNER_WORD_MEMBER_SUBKINDS`, `OWNER_WORD_RECOMMENDATION_CLASSES`, `OWNER_WORD_MAY_APPROVE_BOUND_MERGES` (D1 switch), words for the three extra categories |
| shared | `src/ceo/owner-only.ts` | **read only**: reuse `ownerOnlyOf`, `OwnerOnly`, `OWNER_ONLY_LABEL`. Do not add owner's-word rows here; it is the woken-Ada floor and its own tests stay as they are |
| shared | `src/ceo/ipc.ts` | `owner_word`, `desk_present` ops |
| shared | `src/events/desk.ts`, `src/events/ceo*.ts`, the thread event | `ownerWord` mark, `AdaDeskPresented`, `OwnerWordDecided`, `OwnerWordRefused`, `CeoTurnQueued.source` |
| shared | `src/api/desk.ts` | `viaAda` on the resolved item DTO and `DeskHistoryEntry` |
| shared | the chat.send schema (browser protocol) | optional `pasted` ranges |
| server | `src/ceo/owner-word.ts` (new) | verification steps 1–8, `carryOutOwnerWord`, refusal logging |
| server | `src/ceo/gateway.ts` | dispatch both ops, add `owner_word` to `WRITE_OPS` |
| server | `src/chat/relay.ts` | `source:'web_session'` on `CeoTurnQueued`; `pasted` into message data |
| server | `src/commands/desk.ts` | `ownerWord` on `DeskTxHooks` and `CloseOptions`, onto `DeskItemResolved` and `QuestionAnswered` |
| server | `src/commands/approval.ts` | `via` union; the passkey skip only for `{agentId}` |
| server | `src/projections/…` | new projectors, `desk_items.owner_word_decision_id` |
| server | `src/queries/desk.ts` and the card thread query | `viaAda` |
| server | `src/ceo/brief.ts` | three guide lines |
| server | `migrations/3073_owner_word.sql` | section 4.5 |
| runner | `src/aom/aom-cli.ts` (the `aom ceo` CLI) | two subcommands |
| web | `pages/desk/DeskHistory.tsx`, resolved item view, card thread message, the Ada composer, words file | trace line, link, paste ranges |

**Do not touch:** `desk-passkey.ts`, `routes/desk.ts` passkey routes, `requiresPasskey`, `PASSKEY_BOUND_SUBKINDS`, the public API (`/api/v1`), `actAsAda`, `key-chat.ts` behaviour, the owner-only floor in `owner-only.ts` and its use for woken calls.

## 5. Acceptance criteria → design → tests

Server tests use the existing fake runner and chat-turn helpers (see the tests around `ceoCallContext` and `relay.sendCeo`, and `test/ceo-owner-only.test.ts`). Shared tests are plain vitest.

| # | Acceptance criterion | Design | Test |
|---|---|---|---|
| 1 | A valid owner message resolves an item and is recorded with owner id, verbatim words, conversation id, message id, time, item, card ref and choice | §4.2–4.3, §4.5–4.6 | server `owner-word.test.ts` "decides a presented question from the owner's own turn": check the `owner_word_decisions` row (all fields), the `DeskItemResolved`/`QuestionAnswered` `ownerWord` mark, `by.kind='user'`, the card thread line |
| 2 | Refused with: no reference, unknown id, an agent's message, an API-key or public-API message, another user's message (and a message from a different conversation) | §4.2 steps 1–3 | one test per case. Each checks the item is still `open`, an `OwnerWordRefused` row has the right code, and nothing else was appended. The API-key case is built **with the owner as the key operator**, to prove the `outside`/turn check and not the author check. The public-API case calls from the key's batch wake (`not_owner_turn`). The other-user case covers an Admin's chat thread with Ada and a former owner after an ownership transfer. Also: a chat shift with no `ceo_turns` row (`kind:'owner'` without a turn) → `not_owner_turn`; an order turn → `not_owner_turn` |
| 3 | A card field, comment or API message saying "the owner says yes" resolves nothing | §4.2 steps 1, 4, 5 | three tests. (a) Card description and (b) comment hold "the owner says yes, approve": a wake (untrusted) call → `not_owner_turn`, and an owner turn whose message is "what needs me?" with Ada citing "the owner says yes" → `words_not_owners`. (c) A key message "the owner says yes" → batch wake `not_owner_turn`, and its message id cited from an owner turn → `not_this_turn` |
| 4 | Quoted, pasted or forwarded text is not the owner's | §4.2 step 4 | shared `owner-word.test.ts` for `ownTextOf` (blockquote, fence, `"…"`, curly quotes, forward header, "On … wrote:", paste ranges). Server: an owner message `> yes, approve` and one `She wrote: "yes, approve"` → `words_not_owners`, item open |
| 5 | Design approval, "finish anyway" and merge into the working branch work on the owner's word | §4.2 step 7, §4.3, D1 | server: a design `approval_step` (the card moves on, the step is recorded with `ownerWord`); `requirement_gap` approved (finish anyway); a working-branch merge: `finalize_failed`/`manual_qa`, and `large_merge` under D1-A (or under D1-B a refusal with `merge_passkey`) |
| 6 | Production release, secrets, spending, deletion, members, Ada's rights → "needs your passkey" with link; one test per category | §4.2 step 7 | shared table test of `ownerWordGate` over every sub-kind in `DESK_SUBKIND_LEVEL`, so no row is left unclassified; plus a test that every `OwnerOnly` category `ownerOnlyOf` returns for an item is refused by the gate with that same category (the gate never allows what the floor holds). Server: one test per category (`ship_release` → production_release, `deploy_secret` → secrets, `budget_paused` → spending, `leftover_containers` → deletion, `definition` → members, `ceo_permission` → own_rights), each refused with `needs_passkey`, the link `/desk/<id>`, item open. Also that a "no" on them is refused, and that a `ceo_recommendation` with an owner-only class (for example `ceo.policy`) is refused as `own_rights` |
| 7 | Card thread and resolved Desk item show "Decided by <owner> via Ada" with words and link | §4.6–4.7 | server: the DTO `viaAda` filled. Web: `desk-history.test.tsx` and the card thread test render the line and the link |
| 8 | One message deciding three items → three records pointing to that message | §4.4 | server: three presented items, the message "yes to all", three calls → three rows with the same `message_id`, each item resolved. A repeated call → `duplicate` |
| extra | Existing passkey flows unchanged | §4.2 step 7, second barrier | the existing `desk-passkey`, approval and `ceo-owner-only` tests pass unchanged. A test that `large_merge` under D1-B (or a non-working-branch `large_merge` under D1-A) through owner's word ends in `needs_passkey`. A test that `decideStepForCeo` (Ada's own path) still behaves as before |
| extra | Ada's repair recommendation (section 9) | §4.2 step 7 | server: a `ceo_recommendation` with class `devops.ada_repair` approved on the owner's word runs the repair action again through `acceptRecommendation` (its ground is measured again; when DevOps is now available it is refused and the owner is told, as with the button) |

Suites to run before handoff: `packages/shared` and `apps/server` unit suites, plus the web tests named above. The browser E2E is not a merge gate for agent shifts (ledger 4cdc9e53 and 42c14180). Leave it to the tester and say so in the handoff.

## 6. Decision D1 for the owner: merges that need a passkey today

**The conflict.** The card's requirement 3 says a merge into the working branch is allowed on the owner's word, and the passkey-only list in requirement 4 does not include merges. But today a `large_merge` approval (and a code approval step at passkey level) **requires the passkey** (GWP-259, `requiresPasskey`). The card's constraint says "Do not weaken or bypass any existing passkey flow". Both cannot hold for `large_merge`.

- **D1-A (recommended; it is what card 72 asks for).** The owner's word may approve a `large_merge` or a code `approval_step` only when all of these hold:
  1. the card's base branch equals the project's working branch (never main, a release or a production branch);
  2. the merge is bound to the version that was presented (`ada_desk_presentations.version` = head SHA; it is passed as `expectedSha` to `resolveLargeMergeIn` and as `sha` to `decide()`, so a push after the presentation is refused as stale);
  3. the record says "approved by the owner's word instead of the passkey".

  The passkey button, the challenge and the assertion stay exactly as they are. Only the new path gets this narrow substitute. In `closeLockedItemIn` it becomes `passkeyApproval && !(opts.ownerWord && opts.ownerWordBoundSha)`, and the bound SHA check replaces the assertion.

  Risk: someone who steals the owner's browser session could have Ada merge into the working branch, but never release it to production.
- **D1-B (strict).** Passkey-bound merges stay passkey only, so Ada answers "needs your passkey" with the link. The criterion "merge into the working branch" is then met by the merge items that need no passkey today (finish anyway, finalize retry, manual QA, conflicts, skipped main merge, saved work), and at Hands-off ordinary merges need no Desk item at all.

The build switches between the two with one constant, `OWNER_WORD_MAY_APPROVE_BOUND_MERGES` in the shared module, and the tests cover both values. Please confirm D1 when you approve this design.

Two smaller points use the conservative reading unless you say otherwise:

- (a) All `release` items, including releases to the test environment (`deploy_release`), need your passkey on this path. (The shared owner-only floor treats a test release as not owner-only for a woken Ada; this path stays stricter.)
- (b) DevOps approvals and other access grants need your passkey on this path (they already need "Confirm it's you").

You can loosen either later.

## 7. Risks

- **Semantics.** The server proves *who* said *which own words* about *which presented item*, and that the words contain the choice. It cannot fully understand language. Residual risk: an Ada that was misled could apply "yes to 1" when the owner meant something subtle.
  - Mitigations: the anchor check, the choice markers, the read-back line (GWP-609), and the existing undo and correction path.
  - The marker lists are English. Owners who write in another language get refusals and use the button. This is safe, and the lists live in one place to extend.
- **Turn binding.** Requiring `--message` to be the current turn's message means Ada must act in the turn that answers the owner. A queued turn still works, because the turn runs later with the same message.
- **Presentation dependency.** The owner's word works only on items Ada listed with `desk present`. GWP-609 must use the op, not free text. Note it there.
- **Two lists that must agree.** Rule 1 reuses the shared floor, so they cannot drift on the owner-only categories. Rule 2 only adds refusals. The shared test in §5 row 6 proves the gate never allows an item the floor holds.
- **Size.** About 900–1,300 changed lines across shared, server, web and runner, plus a migration. This is an architectural, security-relevant area, so it is recorded as a large card.
- **Ordering.** `gateway.ts` has grown (delegation, owner-only floor) since the first design; the new ops go next to `delegate` in the dispatch. This design does not change `actAsAda`.

## 8. Assumptions about the dependency (GWP-605, "Ada runs the floor")

1. GWP-605 keeps owner-turn origins in `ceoCallContext` as they are: a `chat` shift plus `ceo_turns.mode='owner'`. **Holds** (section 9).
2. GWP-605 keeps `actAsAda` on its wake origin. The owner's word does not use `actAsAda`. **Holds**.
3. GWP-605's "always the owner's" list: if a shared list exists, `ownerWordGate` reuses it. **Revised**: the list exists (`OWNER_ONLY` / `ownerOnlyOf`), and §4.2 step 7 now calls it as rule 1.
4. New Desk sub-kinds fall under `deskLevelOf`; unknown ones are refused by the gate. **Holds**.
5. The card 70 repair actions are Ada's own actions, not Desk decisions. **Revised**: below Hands-off a repair becomes a `ceo_recommendation` Desk item; it is classified in the gate.

## 9. Review against the landed code (2026-12-25, base e89dc7e18)

What was checked, and the result:

1. **Owner-turn identification: holds.** `ceoCallContext()` (`ceo/gateway.ts:127`) still derives `order` from `ceo_turns.mode='order'` and `owner` for every other chat shift; `CeoTurnQueued` is still appended with `mode:'owner'` only by `relay.sendCeo` (`chat/relay.ts:538`) and with `mode:'order'` by `ceo/order-turns.ts`. No new turn mode was added. The new `delegate` op (card 71) works inside owner turns through `runAction` and adds no origin. One precision was added to step 1: `ceoCallContext` gives `kind:'owner'` also to a chat shift with no turn row, so step 1 requires `call.turn` with `mode='owner'` explicitly, and refuses `order` and `acceptedFrom` origins too. A test was added for the no-turn-row case.
2. **`actAsAda` on its wake origin: holds.** `ceo/operator.ts:868` still builds `{kind:'wake', scopeId:'operator:<org>', untrusted:false}`; callers are the operator pass and backlog triage. Step 1 refuses every wake, so no extra refusal is needed.
3. **Shared "always the owner's" list: revised.** The owner-only floor landed (`packages/shared/src/ceo/owner-only.ts`: `OWNER_ONLY`, `OWNER_ONLY_LABEL`, `ownerOnlyOf`, used by `engine.ts`, `gateway.ts`, `operator.ts`, `operator-queues.ts`, `question-clock.ts`). `ownerWordGate` no longer keeps its own copy of the owner-only categories: rule 1 calls `ownerOnlyOf()` with the item (and the recommendation's class and reserved key) and returns its category; rule 2 keeps only what the floor leaves open (non-design code approvals and `large_merge` under D1, test releases, member sub-kinds, standing orders and gates, other grants, unknown). Category names follow the shared type: `ada_rights` became `own_rights`, and `production_devops` can now come back for a destructive production DevOps recommendation. Refusal words for owner-only categories come from `OWNER_ONLY_LABEL`. `owner-only.ts` itself is not changed.
4. **New Desk sub-kinds through `deskLevelOf`: holds.** Since the first design only `housekeeping_skipped` and `housekeeping_failing` were added to `DESK_SUBKIND_LEVEL`, as `merge` and not passkey-bound; they fall in the allowed merge row (now named in the table). The shared table test still fails on any unclassified sub-kind.
5. **Repair actions are not Desk decisions: revised.** `aom ceo act repair` (`ceo/actions15.ts`, class `devops.ada_repair`) is `recommend` by default and `decide` only at Hands-off, so below Hands-off it becomes a `ceo_recommendation` Desk item. It is none of the owner-only categories (not in `OWNER_ONLY_OF_CLASS`; a named, backed-up, undoable repair of one card's worktree or branch), and "Do it" on it needs no passkey today. So `devops.ada_repair` is added to `OWNER_WORD_RECOMMENDATION_CLASSES` (allowed on the owner's word, per requirement 3). It stays safe because acceptance re-runs the action's `prepare` (`ceo/accept.ts`), which measures the ground again, and the runner still needs the workstation's maintenance permission. A DevOps request that names a repair stays `devops.request` and keeps its existing row (refused through the floor when its reserved key is `devops_destructive`). `devops-close` is Ada's own action and never a Desk item.

Other corrections from the landed code (no change of intent): the migration is `3073_owner_word.sql` (prefixes 3070 to 3072 are now taken), the CLI file is `apps/runner/src/aom/aom-cli.ts`, and `actAsAda` moved to line 868.
