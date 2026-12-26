# GWP-741: notes from the owner or Ada must reach the next shift of a card

## Question

A card shift's brief carries only the last 3 thread messages within 3 KB (`THREAD_MAX_MESSAGES`, `THREAD_MAX_BYTES`, `capThread` in `apps/server/src/runner-gateway/brief.ts`). System lines, answers and handoffs push an owner's or Ada's instruction out of that window. On GWP-723 two build rounds were lost this way. A note posted while a shift runs is also not guaranteed to reach the next shift. How do we guarantee delivery without growing the brief without limit?

## Findings

### 1. How the thread reaches an agent today

- `buildBrief` (brief.ts ~433) loads `LIMIT 3` messages (30 when `opts.fullThread`), newest first. It reverses them, runs `capThread`, and maps each row to `{ authorName, kind, body, at, untrusted?, untrustedSource? }`. Outside text is detected with `outsideLabelOf(m.data)` (`data.source === 'email'` or `data.outside.source === 'api_key'`).
- `renderShiftPrompt` (`packages/shared/src/prompt/shift-prompt.ts` ~675) prints the "Recent thread" section. It wraps outside messages in `renderUntrusted(...)` and every other message in `renderOrgText(...)` (ORG TEXT).
- The thread item schema is `ShiftBriefSchema.thread` in `packages/shared/src/protocol/runner.ts` ~691.
- **In a card shift, `aom card` and `aom card show` never reach the server.** The runner answers `card.get` locally from the start brief (`apps/runner/src/shifts/supervisor.ts` ~5021, `cardPayload`). So they print the same capped thread the shift started with. A note posted during the shift is not visible through them.
- **`aom thread read` does not exist.** The runner CLI has no `thread` verb (`VERBS` in `apps/runner/src/aom/aom-cli.ts`). Running it in this shift printed `aom: "thread" is not available in this version` (exit 2). The server does have a `thread.read` RPC (`handlers.ts` ~2379). For card shifts it returns `buildBrief(..., { fullThread: true }).thread`, which is the last 30 messages. BA tasks have their own `thread.read` (`commands/ba-tasks.ts`, the phase thread), and chats allow it (`apps/runner/src/chat/chat.ts`). Only the brief.ts comment mentions the command. So on GWP-723 the agents could not have read the thread even if they had tried. The card requires every cut line to name `aom thread read`, so **this card must add the verb**.
- `aom card show` is also the DevOps verb for the card a DevOps request was filed for. In that case it goes to the server: `devopsCardRpc` → `devopsCardBrief` (brief.ts ~1370) → the last 10 `comments`, outside ones wrapped. `thread.read` is not available to a DevOps shift. `DEVOPS_CARD_METHODS` in handlers.ts ~275 holds only `card.get|comment|update`. The DevOps box allow-list `INSIDE_BOX_RPC` (`apps/runner/src/devops/requests.ts`) does not list it either.

### 2. Who wrote a message (stored identity, not text)

`thread_messages` (migration 0008) has `author_kind` (`user|agent|system`), `author_user_id`, `author_agent_id`, `kind`, `data` jsonb and `created_at`.

- **Owner comments** come from the web through `commentOnCard` (`commands/cards.ts` ~730). They have `author_kind='user'`, `kind='comment'` and empty `data`.
- **API key comments** (`routes/public-api/write-cards.ts` `cards.comment`) also go through `commentOnCard`. They are authored by the key's **operator user** (`users.kind='operator'`, migration 3058) with `data.outside = { source: 'api_key' }`. If we classified by user alone, an operator could look like a person. It has to be excluded by `users.kind` and by `data.outside`.
- **E-mail replies** (`commands/schedule-triggers.ts` `addReplyComment`) have `author_kind='system'` and `data.source='email'`.
- **Inbound webhooks** create cards and mark fields (`card_untrusted`). They post no thread comments today. Excluding `system` authors and any `data.outside`/`data.source` covers any future one.
- **Ada** is the organisation's CEO agent (`agents.role_key = 'ceo'`; her name is configurable). Her card comments are `cardMessage(card, {kind:'agent', agentId}, 'comment', text, { viaCeo: true })` (`ceo/actions.ts` ~757). Her decisions are `kind='answer'`.
- **"Owner"**: the repo already has a notion of who decides. `deskRecipients`/`orgManagerIds` (`queries/desk-recipients.ts`) use the active project owners (`project_members.role='owner'`) and the organisation's active Owner and Admins (`org_members.role IN ('owner','admin')`), and never an operator.

### 3. Shift start times are stored

`shifts.started_at`, `shifts.card_id`, `shifts.stage` and `shifts.kind` already exist (migration 0008, index `shifts_card (card_id, started_at)`). `card_handoffs` has `stage` and `created_at`, and `buildBrief` already loads every handoff of the card. **No migration is needed.**

### 4. Callers of `buildBrief`

- `buildShiftStart` (card shifts): the target.
- handlers `card.get` / `thread.read` (`fullThread`).
- `buildQuestionShiftStart` (passes `kind: 'question'`; `slimQuestionBrief` keeps the last 3 thread items).

The other briefs (ba-task, consult, CEO) do not call `buildBrief`. Doing the new work only when `shift.kind === 'card'` leaves question and chat briefs as they are.

## Options

| | Option | Verdict |
|---|---|---|
| A | Raise `THREAD_MAX_MESSAGES`/`BYTES` | Rejected: the card forbids it. It also only moves the problem (N automatic lines still push a note out). |
| B | Promote owner/Ada notes into `thread` and exempt them from the cap | Rejected: one list with two budgets is hard to test, and the reader cannot tell a must-read note from a recent line. |
| C | **Separate `ownerNotes` block with its own per-note and section byte caps and its own delivery window. Notes shown there are excluded from the last-messages query. Plus a real `aom thread read`.** | **Recommended.** It matches the acceptance criteria one to one, keeps the 3/3 KB window untouched, and the total size stays bounded (3 KB + 12 KB). |
| D | Push a note into a running session (live delivery) | Out of scope, because the card asks for the *next* shift. `aom thread read` (live from the server) covers a running shift that wants to look. |

## Recommendation and design (option C)

### Constants (brief.ts, next to `THREAD_MAX_*`)

```ts
/** Owner and Ada notes since the last shift of the stage: each in full up to 4 KB, the section within 12 KB. */
export const OWNER_NOTE_MAX_BYTES = 4096;
export const OWNER_NOTES_MAX_BYTES = 12288;
/** What `aom thread read` returns: the newest messages of the card thread, bodies in full. */
export const THREAD_READ_MAX_MESSAGES = 200;
```

The wording lives in `packages/shared/src/prompt/` (for example a small `thread-notes.ts` exported from the package index), so the server, the prompt and the CLI use the same text:

```ts
export const THREAD_READ_COMMAND = 'aom thread read';
export const SEE_THREAD_READ = `Run \`${THREAD_READ_COMMAND}\` to read all of it.`;
/** Null when everything is shown. */
export function threadMoreLine(total: number, shown: number): string | null {
  return total > shown ? `The card thread holds ${total} messages; ${shown} are shown here. ${SEE_THREAD_READ}` : null;
}
```

### Data model (shared schema, all fields optional, so older servers and runners keep working)

In `ShiftBriefSchema` (protocol/runner.ts):

```ts
/** Notes from the owner (project owner, organisation Owner/Admin) and Ada since this stage's last shift (GWP-741). */
ownerNotes: z.object({
  notes: z.array(z.object({
    authorName: z.string(),
    role: z.enum(['owner', 'ada']),
    body: z.string(),
    at: z.iso.datetime(),
    /** The body was cut at OWNER_NOTE_MAX_BYTES. */
    cut: z.boolean().optional(),
  })),
  /** Older notes left out by the section limit. */
  omitted: z.number().int().nonnegative(),
}).optional(),
/** How many messages the whole card thread holds (the prompt says when it shows fewer). */
threadTotal: z.number().int().nonnegative().optional(),
```

On the `thread` item, add `cut: z.boolean().optional()`. `capThread` sets it when it shortens a body; the return type becomes `T & { cut?: boolean }`. Existing callers and tests still compile because the field is additive.

On the DevOps card (the `card` of `DevopsShift`, the schema that `devopsCardBrief` fills), add `commentsTotal: z.number().int().nonnegative().optional()`.

### Server: `apps/server/src/runner-gateway/brief.ts`

1. **`ownerNotesSince(db, card, shift, stageId, handoffs)`** returns `Date | null`, the start of the delivery window:
   - Let `h` be the last handoff in `handoffs` with `h.stage === stageId`. If there is none, return `null` (all notes on the card are eligible; spec point 3).
   - `prev`: `SELECT started_at FROM shifts WHERE card_id=$1 AND kind='card' AND id<>$2 AND started_at < $3 ORDER BY started_at DESC LIMIT 1` (the most recent earlier shift, any stage). `$3` is `shift.started_at`.
   - `prevSame`: the same query with `AND stage=$4` (the last earlier shift of this stage).
   - Return the earliest of `h.created_at`, `prev?.started_at` and `prevSame?.started_at`.
   - Why `prevSame` is included: a note posted *during* build shift N, before its handoff, was never seen by build N (its brief was built at its start). The spec window ("last handoff of the same stage, or start of the previous shift") would drop it for build N+1 when a review shift ran in between. Taking the earlier start is a superset of the specified window, so every acceptance criterion still holds, and it closes that gap. The section caps keep the size bounded.
2. **`ownerNotesOf(db, card, since)`** returns the eligible notes, oldest first:
   ```sql
   SELECT m.id, m.body, m.data, m.created_at, m.author_kind, u.display_name AS user_name, a.name AS agent_name
     FROM thread_messages m
     LEFT JOIN users u ON u.id = m.author_user_id
     LEFT JOIN agents a ON a.id = m.author_agent_id
    WHERE m.thread_id = $1 AND m.kind = 'comment'
      AND ($2::timestamptz IS NULL OR m.created_at > $2)
      AND (
        (m.author_kind = 'user' AND u.kind IS DISTINCT FROM 'operator' AND (
           EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = $3 AND pm.user_id = m.author_user_id
                     AND pm.status = 'active' AND pm.role = 'owner')
           OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = $4 AND om.user_id = m.author_user_id
                     AND om.status = 'active' AND om.role IN ('owner','admin'))))
        OR (m.author_kind = 'agent' AND a.role_key = 'ceo' AND a.org_id = $4))
    ORDER BY m.created_at, m.event_seq
   ```
   Then drop, in TypeScript, every row that came from outside: `outsideLabelOf(m.data) !== null || m.data?.outside || m.data?.source || m.data?.untrusted === true`. This is defence in depth on top of the operator and `system` exclusion. The decision uses stored identity and `data` only, never the body or the display name.
3. **`capOwnerNotes(oldestFirst)`** (pure, exported for tests):
   - Cut each body to `OWNER_NOTE_MAX_BYTES` at a character boundary (do not split a multi-byte character; iterate code points or trim the U+FFFD that `Buffer#subarray().toString()` would leave) and set `cut: true`.
   - Walk from newest to oldest and keep notes while the running byte total stays within `OWNER_NOTES_MAX_BYTES`. Stop at the first note that does not fit, so the kept notes are the newest contiguous run.
   - `omitted` = the number of older notes left out. Output is oldest first.
4. In **`buildBrief`**, only when `shift.kind === 'card'` (question and chat briefs stay as they are):
   - `since` → `notes` → `capOwnerNotes`.
   - Exclude the **shown** note ids from the last-messages query: add `AND NOT (m.id = ANY($3::uuid[]))` to the existing thread SQL. That way notes do not use up the 3/3 KB window and are not printed twice. Notes dropped by the section cap stay eligible for the last-messages window as usual.
   - `threadTotal`: `SELECT count(*) FROM thread_messages WHERE thread_id=$1`.
   - Add `ownerNotes` to the result only when there are notes or `omitted > 0`. Add `threadTotal` always (for card shifts).
   - Move the per-message mapping that is now inline in `buildBrief` (author name, `untrusted`, `untrustedSource`) into a named function `briefThreadMessage(m)` so `thread.read` reuses it unchanged.
5. **`readCardThread(db, cardId)`** (new, exported): the newest `THREAD_READ_MAX_MESSAGES` messages, oldest first, full bodies, mapped by `briefThreadMessage`. Returns `{ messages, total }`.

### Server: RPC

- `handlers.ts` `case 'thread.read'`: `reply(true, await readCardThread(ctx.pool, shift.card_id))`. The shape stays `{ messages }` plus `total`, so chat callers keep working. It is live from the server, so a note posted during the shift shows up.
- DevOps: add `'thread.read'` to `DEVOPS_CARD_METHODS` and a `case 'thread.read'` in `devopsCardRpc` (`commands/devops-card.ts`) that reads the request's own card only, exactly like `card.get`. In `devopsCardBrief`, add `commentsTotal` (count).
- `apps/runner/src/devops/requests.ts` `INSIDE_BOX_RPC`: add `'thread.read'` (a read of the request's own card, like `card.get`).

### Prompt: `packages/shared/src/prompt/shift-prompt.ts`

- A new section **"Notes from the owner and Ada"**, pushed right before "Previous handoffs" (so it is above "Recent thread"), only when `brief.ownerNotes` is present:
  ```
  These notes from the owner and Ada were posted since this stage last ran. Read and follow them.
  - <authorName> (<owner|Ada>, <at UTC ISO>):
  <renderOrgText(`Note from <authorName>`, body)>
  [Cut at 4 KB. Run `aom thread read` to read all of it.]          (when cut)
  [<n> older notes are left out here. Run `aom thread read` to read all of it.]   (when omitted > 0)
  ```
  Keep the ORG TEXT wrapper. The section guarantees *delivery*; it must not raise the trust level of thread text, and the "How to read this card" notice stays correct. Use `oneLineText(authorName, 80)` as the other sections do.
- "Recent thread": after the list, add `threadMoreLine(brief.threadTotal, brief.thread.length + (brief.ownerNotes?.notes.length ?? 0))` when `threadTotal` is set. Also add `SEE_THREAD_READ` when any item has `cut`. When `threadTotal` is undefined (older server), print nothing new.
- `packages/shared/src/prompt/instructions.ts` "Other commands": add ``- `aom thread read`: the whole card thread, read live from the server (notes posted after this shift started too).`` If a golden or snapshot test pins this list, update it.
- `slimQuestionBrief`: no change is needed, because `ownerNotes` is only built for `kind === 'card'`.

### Runner CLI: `apps/runner/src/aom/aom-cli.ts`

- **New verb `thread`**: `aom thread read [--json]`. It calls `rpc(ctx, 'thread.read')` and prints each message as `- <author> (<kind>, <at>):` followed by the body, wrapped with `renderUntrusted` (outside) or `renderOrgText`, the same as in the prompt. Reuse one helper and do not copy the render code. When `total > messages.length`, add a line saying the newest N of `total` are shown. With `--json`, print the raw result.
  - Add `'thread read': 0` to `AOM_LOOSE_WORDS`, add a USAGE line, and add `thread` to `VERBS`. There is a test that every verb has `AOM_LOOSE_WORDS` entries.
- **`aom card show`**: after printing the JSON, print the line from `threadMoreLine(total, shown)` when it is not null:
  - Card shift (the local brief): `total = r.threadTotal`, `shown = r.thread.length + (r.ownerNotes?.notes.length ?? 0)`.
  - DevOps: `total = r.commentsTotal`, `shown = r.comments.length`.
  - Print nothing when the total is missing (older server) or everything is shown.
  - `aom card --json` stays pure JSON (the count is inside it). `aom card` without flags renders the prompt, which carries the line itself.

### Files to change

- `apps/server/src/runner-gateway/brief.ts`: constants, `ownerNotesSince`, `ownerNotesOf`, `capOwnerNotes`, `briefThreadMessage`, `readCardThread`, the `buildBrief` changes, `capThread` `cut`, `devopsCardBrief` `commentsTotal`.
- `apps/server/src/runner-gateway/handlers.ts`: `thread.read`, `DEVOPS_CARD_METHODS`.
- `apps/server/src/commands/devops-card.ts`: `thread.read`.
- `packages/shared/src/protocol/runner.ts`: the schema fields.
- `packages/shared/src/prompt/shift-prompt.ts` and `instructions.ts`: the new section, the lines and the command list.
- `packages/shared/src/prompt/thread-notes.ts` (new) plus the index export: the wording helpers.
- `apps/runner/src/aom/aom-cli.ts`: the `thread` verb and the `card show` line.
- `apps/runner/src/devops/requests.ts`: `INSIDE_BOX_RPC`.
- Tests (below).

## Acceptance criteria → design

| Criterion | Where | Test |
|---|---|---|
| Owner/Ada section above last messages; all notes since the last same-stage handoff or the previous shift start; full up to the per-note limit; author and UTC time | `ownerNotesSince` + `ownerNotesOf` + `capOwnerNotes` + prompt section | server DB test "owner note then 3 lines"; prompt test checks section order and the ISO time |
| A note followed by ≥3 system, answer or handoff lines still appears in full | separate section, ids excluded from the thread query | same test: post the note, then 3 lines (system, answer, handoff); the note is in `ownerNotes` with its full body; `thread` has 3 items and is not the note |
| Last-messages section still ≤3 messages and ≤3 KB; notes do not use it up | unchanged `capThread`, note ids excluded | same test: `thread.length === 3`, bytes ≤ `THREAD_MAX_BYTES`; existing `brief-caps` test |
| Long note cut and marked, naming `aom thread read`; section limit drops the oldest with a count and `aom thread read` | `capOwnerNotes`, prompt lines | pure tests on `capOwnerNotes` (5 KB note → `cut`, ≤4096 bytes; 5 × 4 KB notes → newest kept, `omitted` > 0); rendered prompt contains `aom thread read` |
| A comment posted during a shift reaches the next shift, also of another stage | window includes previous shift start and the previous same-stage shift start | DB test: shift row build N started at t0, note at t1, build handoff at t2; review shift (t3) brief has the note; then build N+1 after review handoff also has it. Plus: a note before the last same-stage handoff and before the previous shift start is **not** repeated |
| Outside comment keeps its untrusted block and never enters the owner section, even claiming owner/Ada | SQL whitelist (no operator, no system) + `data` filter | DB test: API key comment by the operator (display name set to the owner's name), an e-mail reply (`addReplyComment` shape) and a `data.outside` comment: none in `ownerNotes`, and each is in `thread` with `untrusted`; the rendered prompt shows its untrusted block. Extend `api-key-outside-marks.test.ts` with the API key case |
| `aom card show` names `aom thread read` when the thread holds more than printed, and not otherwise | `threadTotal` / `commentsTotal` + CLI line | runner test (`aom-cli-*.test.ts` pattern with a fake rpc): total 12 / shown 3 → the line is present; total 2 / shown 2 → absent; DevOps shape both ways |
| New tests cover the five cases | as above, plus two notes (owner + Ada) oldest first with the role | server tests |
| Existing brief tests, server and runner suites, type check, lint | additive schema; behaviour only for `kind==='card'` | run `brief-caps`, `brief-stack`, `api-key-outside-marks`, `brief-context`, `brief-output`, the question-brief tests and the shared prompt tests |

Also add runner tests for `aom thread read` (renders messages, wraps untrusted ones, the "newest N of total" line), and a server test that `thread.read` returns a note posted after the shift's brief was built.

## Risks and traps

- **Do not classify by name or body.** An API key's operator is a real `users` row: exclude `u.kind='operator'` *and* any `data.outside`.
- **Older runners** strip unknown brief fields (zod object). A new server with an old runner would show neither `ownerNotes` nor (because of the dedup) those notes in "Recent thread". Ship the server and runner in the same release (the UAT deploy); runners update to the paired version. Mention this in the handoff.
- **Older servers** send no `threadTotal`, `ownerNotes` or `commentsTotal`: the new prompt and CLI lines must stay silent then.
- The dedup must exclude only the notes *shown*. Omitted notes stay in the normal window.
- Byte cuts must not split a UTF-8 character.
- `aom card` in a card shift is the start brief (runner-local). Do not try to make it live; `aom thread read` is the live view.
- The DB tests need the test database (`createWorld`). If it is not available in the sandbox, list those suites in the handoff for the testers as the standing rules say.
- `instructions.ts` is part of the shared prompt-cache prefix and may be pinned by golden tests: update the goldens, do not weaken them.
- Possible textual overlap in `aom-cli.ts` with GWP-734 (different verbs).

## Size

About 250–350 changed product lines across server, shared and runner, plus tests. Recorded as large.
