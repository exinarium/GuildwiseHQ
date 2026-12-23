# GWP-500: key-written text is outside content on every agent read path

Base: `development` at fbadafd62. Scope: part 1 of GWP-477. Gap 2 (Desk nudges and push for operator card owners) is
GWP-501. Gap 3 (replay floor) is GWP-502.

## 1. The question

Text that a public API key writes comes from outside the organisation. Where does it still reach an agent as if a person
of the organisation wrote it, and what is the smallest design that marks and fences it everywhere, using the existing
pattern (`card_untrusted`, `renderUntrusted`)?

## 2. Findings: what is already done and what is missing

Commit d6e911d06 ("Show API key text to agents as outside content ...") already covers a large part of the card's text.
The table separates what works from what does not.

| Path | State on fbadafd62 |
| --- | --- |
| Card fields/title written by a key (`createCard`/`patchCard` with `acting.outside`) | Marked in `card_untrusted` (`cards.ts` `markOutside`, widen-only). OK. |
| Key comment on a card (`data.outside.source = 'api_key'`) | `outsideLabelOf` returns `'API key comment'`. The shift brief sets `untrustedSource: 'api_key'`, and the prompt says "Message written through an API key by X". OK, but see gap G5. |
| Key Desk answer: ledger entry | `ledger_entries.outside`, fenced in the brief, in ledger search and in evidence. OK. |
| Key Desk answer: thread `answer` message on the item's own card | Carries `outside`. OK. |
| **G1** Key Desk answer: merged answer notes on the *other* cards the answer unblocks | `desk.ts` (about line 252) calls `mergedAnswerNotes(..., req.answer, {})`. **No outside mark**, so the key's answer shows on those cards as ORG TEXT. |
| **G2** Key Desk answer: vault decision file | `registerDecisionHook` (`decisions.ts`) writes `renderDecisionFile` with `Status: accepted` and the answer as plain text under `## Decision`. Agents read vault files raw, so they see a key's words as an accepted owner decision. |
| Backlog item **added** by a key | `backlogContextBlock` fences the text when `source.operatorName` is set. But the card that Send to BA makes has **no `card_untrusted` row**: its title is plain in every brief, and its context is ORG TEXT once the BA has specified it. |
| **G3** Backlog item **edited** by a key (person added it) | `editBacklogItemAs` appends `BacklogItemEdited` with no mark, and nothing is stored. Send to BA gives the key's title and description to the BA and every later stage as the owner's words. |
| **G4** Card with both a mail link and key text | `buildBrief` (line 400) and `devopsCardBrief` (line 1304) use `mailLink ? undefined : cardUntrustedOf(...)`, so the mail mark hides the key mark. Fields that only the key wrote become ORG TEXT. |
| **G5** Thread label fallback | `renderShiftPrompt` labels every `untrusted` message without `untrustedSource: 'api_key'` as "E-mail reply". The brief never sets `untrustedSource: 'email'`, so the label depends on which flag happens to be missing. Today a key comment gets the right label only because `byKey` is derived from `outsideLabelOf`. This needs an explicit source and a test. |
| **G6** BA spec-card task prompt (`renderSpecCardPrompt`) | Fields are always fenced ("Card REF, field k"), but the **title is a plain heading** (`# Specify REF: <title>`), and the label never says "API key". This is the prompt the BA gets right after Send to BA. |
| **G7** CEO backlog list (`backlogLine` in `ceo/actions5.ts`) | Shows a key-written item as `(owner)`. |
| Docs | `docs/api/v1-cards-and-comments.md` says key text is outside content for cards. `docs/api/README.md` has no trust model section, and nothing covers backlog or Desk answers. |

Not affected: `aom thread read` returns the brief's thread JSON with the same flags. Keys cannot write standing orders
(a key answer is always `scope: 'decision'`, `desk.ts` line 152). CEO backlog triage is rule-based and gives no item
text to a model.

## 3. Options

### Storing the backlog mark

- **A. Columns on `backlog_items` set by the projector from an optional event field** (recommended). `BacklogItemAdded` and
  `BacklogItemEdited` get `outside: OutsideMark.optional()`, the same shape `BacklogItemDropped` already has. A person
  edit that removes the mark records `outsideCleared` in the event. The projector applies both, so a rebuild gives the
  same rows. Old events carry no field and are read as "not key-written". The one exception is the fallback in section
  4.1 for events whose actor is an operator user, which exist from before this change.
- B. An operational table like `card_untrusted`, written in the command transaction. It is not rebuilt from events, and
  backlog is a pure projection today, so this adds a second kind of truth. Rejected.
- C. Derive the mark at read time from the event history. It costs one events scan per read, and the clear rule becomes
  awkward. Rejected.

### When the mark clears (the card leaves this to design)

- Never. This is safe, and the same as `card_untrusted` ("only ever widened"). But a person who rewrites the text keeps a
  stale untrusted fence forever.
- **Per field: it clears only when a person replaces that field's text on the web** (recommended). The mark is kept per
  field (`title`, `description`). A web person edit that changes a marked field clears that field's mark only if the new
  value contains none of the old text. The test is `keyTextReplaced(old, new)`:
  - Normalise both values: lower case, collapse runs of whitespace, drop punctuation.
  - If the old value has 3 or more words, the field is replaced when no 3-word sequence of the old value appears in the
    new value.
  - If the old value is shorter, the field is replaced when the new value does not contain the old value.
  - An empty new value counts as replaced.

  The rule is conservative: fixing a typo, appending a paragraph or partly rewriting keeps the mark. It never clears
  because another field (priority, tags, flag) changed, because a field was saved unchanged (`editBacklogItemAs`
  already skips equal values), or because the CEO edited it. The CEO's edits go through `editBacklogItem` from
  `actions5.ts` without the web flag, so an agent that read the key text cannot launder it.

### The card brief when mail and key text meet (G4)

- **One merged `card.untrusted` object** (recommended). `fields` is the union of both marks and `title` is mail OR key.
  `label` names both sources, for example `E-mail from a@b.c and API key "ci"`. `from` is dropped when the label carries
  it, so it is not printed twice. There is no protocol change: `label` already exists, and an older runner that ignores
  `label` still fences every field.
- A second `untrustedByKey` object would give a label per field, but needs a protocol change, and an older runner strips
  the unknown key, which silently loses the fence. Rejected.

## 4. Design

### 4.1 Backlog mark (G3, and the card from a key-added item)

**Migration** `apps/server/migrations/3067_backlog_outside.sql`:

```sql
-- Backlog text written through a public API key is outside content (per field). Set by the projector.
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS outside_title boolean NOT NULL DEFAULT false;
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS outside_description boolean NOT NULL DEFAULT false;
ALTER TABLE backlog_items ADD COLUMN IF NOT EXISTS outside_key_id uuid;
-- Existing rows: items a key added (source user is an operator) ...
UPDATE backlog_items b SET outside_title = true, outside_description = true,
  outside_key_id = (SELECT k.id FROM org_api_keys k WHERE k.operator_user_id = b.source_user_id LIMIT 1)
  FROM users u WHERE u.id = b.source_user_id AND u.kind = 'operator';
-- ... and items a key edited before this change (actor is an operator user).
UPDATE backlog_items b SET
  outside_title = b.outside_title OR EXISTS (SELECT 1 FROM events e JOIN users u ON u.id = e.actor_id AND u.kind='operator'
    WHERE e.type='BacklogItemEdited' AND e.stream_id = 'backlog-' || b.id AND e.payload ? 'title'),
  outside_description = b.outside_description OR EXISTS (SELECT 1 FROM events e JOIN users u ON u.id = e.actor_id AND u.kind='operator'
    WHERE e.type='BacklogItemEdited' AND e.stream_id = 'backlog-' || b.id AND e.payload ? 'description');
```

Check the next free migration number at build time (several `3066_*` files exist).

**Events** (`packages/shared/src/events/backlog.ts`, all fields optional):

- `BacklogItemAdded`: `outside: OutsideMark.optional()`.
- `BacklogItemEdited`: `outside: OutsideMark.optional()` (a key wrote the `title`/`description` in this payload) and
  `outsideCleared: z.array(z.enum(['title','description'])).optional()` (a person replaced those fields).

**Commands** (`apps/server/src/commands/backlog.ts`):

- `addBacklogItemAs`: when `w.kind === 'api_key'`, pass `outside: { source: 'api_key', keyId: w.keyId }` through
  `addBacklogItemIn` (add an optional `outside` to its request or actor) into the `BacklogItemAdded` payload.
- `editBacklogItemAs(ctx, w, itemId, patch, opts?: { personReplaces?: boolean })`:
  - Key writer, and `edit.title` or `edit.description` is set: add `outside: { source: 'api_key', keyId }`.
  - `w.kind === 'user'` with `opts.personReplaces`: for each marked field (`item.outside_title`,
    `item.outside_description`) that is in `edit` and where `keyTextReplaced(item[field], edit[field])` holds, add the
    field to `outsideCleared`.
  - `editBacklogItem(ctx, user, itemId, patch, opts?)` passes `opts` through. Only the web route
    `apps/server/src/routes/backlog.ts` passes `{ personReplaces: true }`. `ceo/actions5.ts` does not.
- `keyTextReplaced(old, next)`: a pure function in `packages/shared/src/backlog/index.ts`, unit-tested.

**Projector** (`apps/server/src/projections/backlog.ts`):

- `BacklogItemAdded`: `outside_title = outside_description = (p.outside != null OR actor is an operator user)`.
  `outside_key_id = p.outside?.keyId ?? (SELECT id FROM org_api_keys WHERE operator_user_id = source_user_id LIMIT 1)`.
  The operator fallback keeps a rebuild correct for events written before this change.
- `BacklogItemEdited`: when `p.outside` is set (or, for old events, the actor is an operator user), set
  `outside_title = true` if `p.title !== undefined`, and the same for description, with
  `outside_key_id = COALESCE(keyId, outside_key_id)`. Then set each field in `p.outsideCleared` to `false`. All of this
  happens in the same `UPDATE`.

**DTO**: `BacklogItemDto` (shared) gets `outside: { title: boolean; description: boolean }.optional()`.
`backlogItemDto` fills it from the columns. The public `toBacklogItem` does not copy it, so the public API contract is
unchanged.

### 4.2 Send to BA carries the mark (requirement 2)

- `backlogContextBlock(item)`: `byKey = item.outside?.title || item.outside?.description || operatorName`. The
  operatorName check is kept as a fallback, so nothing gets weaker. When `byKey`, **do not fence inside the text** any
  more: the card's `card_untrusted` mark fences the whole `context` field on every read path, and a fence inside a
  fence is noise. Keep the trailer line and make it "Text written through a public API key, not by the owner."
  **Update the existing test** `packages/shared/test/api-key-outside-content.test.ts` ("fences a backlog item an API key
  added"). It should now assert the trailer, and the end-to-end fence (see section 5) moves to the brief and prompt.
- `sendBacklogItem`: when the row is marked, pass
  `outside: { source: 'api_key', keyId: row.outside_key_id, fields: ['context'], title: row.outside_title }` to
  `baIntakeIn`. `baIntakeIn` gets an optional `outside` and passes it as `acting.outside` to `createCardIn`, which already
  calls `markOutside`. `context` is always marked when any field is marked, because the context holds the title when
  the description is empty, and that is the conservative choice. If `outside_key_id` is null (a key that cannot be
  found), make `OutsideMark.keyId` optional in `cards.ts` (the `key_id` column is nullable) so the mark is still written
  and the label falls back to `API key`.
- `sendBacklogItems` goes through `sendBacklogItem`, so it needs no change. `sendCardToBa` works on an existing card that
  already has its `card_untrusted` row, so it needs no change; a test proves it.

### 4.3 The BA's spec-card prompt (G6)

- `SpecCardTaskSchema` (`packages/shared/src/intake/spec-card.ts`) gets
  `outside: z.object({ label: z.string().max(120), fields: z.array(z.string()), title: z.boolean() }).optional()`.
- `buildSpecCardTask` (`apps/server/src/commands/spec-card.ts`) fills it from the merged mark of section 4.4.
- `renderSpecCardPrompt`: when `outside.title` is set, the heading becomes `# Specify ${ref}` followed by
  `renderUntrusted(`${label} subject`, title)`. Each field in `outside.fields` is fenced with the label
  `${label}: field ${k}`. The other fields keep today's "Card REF, field k" fence (they are all fenced already).
  `renderSpecCardInstructions` (`prompt/ba-task.ts`): check whether it prints the title, and fence it the same way if it
  does.

### 4.4 One merged card mark (G4)

In `apps/server/src/runner-gateway/brief.ts`:

```ts
/** Mail and key/webhook marks of a card, merged: union of fields, title if either, one label naming both. */
export function mergeOutsideMarks(
  mail: { fields: string[]; title: boolean; from?: string } | undefined,
  other: { fields: string[]; title: boolean; label: string; source: string } | undefined,
): NonNullable<ShiftBrief['card']['untrusted']> | undefined
export async function cardOutsideOf(ctx, cardId, orgId) // reads mail_threads + cardUntrustedOf, returns the merged mark
```

- Mail only: today's object, unchanged (`source:'email'`, `from`).
- Key or webhook only: today's object, unchanged (`label` or `kind:'webhook'`).
- Both: `{ source:'email', label: clip(`E-mail${from ? ` from ${from}` : ''} and ${other.label}`, 120), fields: union, title: mail.title || other.title }`, with no `from`, because the label already carries it and `renderShiftPrompt` would append it again.

Use it in `buildBrief`. This replaces `hookLink = mailLink ? undefined : ...` and the two spreads. Use it in
`devopsCardBrief` too, replacing `hook = mail ? undefined : ...` and deriving `what` from the merged label. Use it in
`buildSpecCardTask` (4.3).

### 4.5 Thread labels (G5)

- `buildBrief` thread map: set `untrustedSource` explicitly. Use `'email'` when `m.data?.source === 'email'` and
  `'api_key'` when `m.data?.outside?.source === 'api_key'`.
- `renderShiftPrompt` Recent thread: choose the label by source. `api_key` gives
  `API key comment by ${authorName}` (this matches `outsideLabelOf`). `email` gives `E-mail reply from ...`, unchanged.
  An untrusted message without a source (an older server) gives a neutral `Outside message from ...`, never
  "E-mail reply". If renaming the key label breaks an existing assertion on "Message written through an API key", update
  that assertion.

### 4.6 Desk answers by a key (G1, G2)

- `desk.ts` `answerDeskItem`: call `mergedAnswerNotes(..., req.answer, hooks.outside ? { outside: hooks.outside } : {})`.
  The notes then carry the mark, and `outsideLabelOf` fences them on the other cards.
- `decisions.ts` `registerDecisionHook`, `QuestionAnswered` branch: add `l.outside AS ledger_outside` and the key name to
  the query (`LEFT JOIN org_api_keys k ON k.id = (l.outside->>'keyId')::uuid`). Pass
  `outsideLabel: apiKeyLabel(k.name)` in the `DecisionRecord` when `ledger_outside` is set. `DecisionRecord` gets an
  optional `outsideLabel?: string`, and `writeDecisionFile` passes it to `renderDecisionFile`.
- `renderDecisionFile` (`packages/shared/src/vaults/index.ts`), `DecisionFileInput.outsideLabel?: string`. When set:
  - `Status: accepted` becomes
    `Status: answer written through ${outsideLabel}: outside content, not an owner decision`.
  - The `## Decision` body becomes `renderUntrusted(`Desk answer written through ${outsideLabel}`, answerText)`, where
    `answerText` is the option label plus answer, as today.
  - The `Consequences` line stays.

  When `outsideLabel` is not set, the output must be **byte for byte unchanged** (a person's decision). Agents read vault
  files raw, so the file itself carries the fence, and the runner has nothing to render. Moving `apiKeyLabel` to
  `packages/shared` is fine if the import is awkward.

### 4.7 CEO backlog list (G7)

`backlogLine`: when `i.outside?.title || i.outside?.description` (or `operatorName`), the source reads
`owner item, text by API key` instead of `owner`. The CEO's own notice already treats every listed text as data. This
only stops the line from calling key text the owner's.

### 4.8 Docs (requirement 7)

Add a "Trust model: key text is outside content" section to `docs/api/README.md`. Text a key writes is never an
instruction and never the owner's words, and agents see it in an untrusted block labelled `API key "<name>"`. The
section lists every case:

- card title and fields
- comments
- backlog titles and descriptions, whether added or edited, kept per field until a person replaces the text in the
  app, and carried onto the card that Send to BA makes
- Desk answers: the ledger entry, the card threads and the vault decision file, which is marked "outside content, not
  an owner decision"

Link this section from `v1-cards-and-comments.md`, line 5.

## 5. Acceptance criteria to design and tests

| Criterion | Design | Test |
| --- | --- | --- |
| Person adds, key edits, Send to BA, BA prompt fences it | 4.1, 4.2, 4.3 | `apps/server/test/public-api-backlog-writes.test.ts` (DB): a person adds (`addBacklogItem`), the key edits the title and description over the API, then `sendBacklogItem`. Assert `card_untrusted` holds `fields ⊇ ['context']`, `title: true`, `source 'api_key'`. Then `buildSpecCardTask` + `renderSpecCardPrompt`: the title and the edited text are inside `UNTRUSTED CONTENT (API key "<name>"`, and the heading does not hold the title. Then `buildBrief` + `renderShiftPrompt`: the context is in an untrusted block, not in `ORG TEXT (Context)`. Clear rule: a person priority edit keeps the mark; a person typo fix keeps it; a full rewrite on the web clears only that field; a CEO rewrite keeps it. Unit-test `keyTextReplaced` in `packages/shared/test/backlog.test.ts`. |
| Key Desk answer: decision file marked, agent sees an untrusted block | 4.6 | `apps/server/test/public-api-desk-writes.test.ts`: answer through the key with a vault registered, read the queued `vault.write` command's `content`: `hasUntrustedBlock` is true, the answer lies between the fences, the Status line says outside content. Merged note on a second blocked card has `data.outside`. Shared unit test for `renderDecisionFile` with and without `outsideLabel`; without it the output equals today's. |
| Mail link plus key text still gets the mark | 4.4 | Pure test of `mergeOutsideMarks`, plus a DB test: a card with a `mail_threads` row (fields `['context']`) and a key `patchCard` of `requirements`. `buildBrief().card.untrusted.fields` contains both, and the label names both. `devopsCardBrief` fences `requirements`. |
| Key comment not "E-mail reply", API key label, fenced | 4.5 | `packages/shared/test/api-key-outside-content.test.ts`: thread entry with `untrustedSource:'api_key'` gives `API key comment by`, an untrusted block, and no `E-mail reply`. `untrustedSource:'email'` still gives `E-mail reply from`. Server: `buildBrief` sets `untrustedSource:'email'` for a mail reply. |
| Person-only text unchanged | all | A person-added and person-edited item: no `outside` in the events, no `card_untrusted` row after Send to BA, `backlogContextBlock` output unchanged, no `UNTRUSTED CONTENT` in the spec or shift prompt; `renderDecisionFile` for a person answer unchanged. |
| Docs state it | 4.8 | Review. |

Also run the existing `apps/runner/test/aom-*.test.ts`, `packages/shared/test/*shift-prompt*`, `spec-card*` and
`apps/server/test/brief-*.test.ts` suites.

## 6. Risks

- **Projection rebuild**: the operator-actor fallback in the projector must match the migration backfill. Otherwise a
  rebuild and a migrated database would disagree. Test the projector on an old-shape `BacklogItemEdited` from an
  operator actor.
- **Double fence**: once `card_untrusted` fences the context, `backlogContextBlock` must stop fencing inside it (4.2).
  Leaving both in place is safe but noisy.
- **Older runners**: `SpecCardTask.outside` is a new optional field that an older runner strips, so the title stays
  plain there, as it is today. The merged `card.untrusted` uses existing fields only, so an older runner still fences
  everything.
- **Label length**: the merged label must stay within `max(120)` of the protocol schema. Clip it.
- **Size**: about 300 to 400 changed lines across shared, server, a migration, tests and docs. Recorded as large.
