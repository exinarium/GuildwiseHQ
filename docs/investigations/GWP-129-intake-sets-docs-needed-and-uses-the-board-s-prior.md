# GWP-129: Intake sets Docs needed, uses the board's priority scale, split cards inherit both, `TITLE:` is stripped

## Question

What has to change so that a card drafted by intake gets its Docs needed box and its priority from what the request
says ("Docs needed: yes / Priority: Medium"), with the priority taken from the board's own scale. Split children should
inherit both values unless they set their own, and a leading `TITLE:` should be removed from titles.

## Findings

### There are two intake paths, and only one of them can set these values today

1. **Chat intake** (the manager opens an intake, or the BA drafts cards from a chat). The BA runs `aom card create` /
   `aom card update`, which reach `createDraft` / `updateDraft` in `apps/server/src/commands/intake.ts` through the
   chat RPC. Both already accept `docsNeeded` and `priority` (`CardDraftSchema`, `packages/shared/src/intake/index.ts:39`)
   and pass them to `createCardIn` / `patchCardIn`:
   - `createDraft` (intake.ts ~l.577) only passes `docsNeeded` when it is set, and `createCardIn` defaults it to `false`
     (cards.ts:306, 339).
   - `updateDraft` (intake.ts ~l.653) only patches `docsNeeded` when it is set, so leaving it out keeps the stored value.
     `patchCardIn` writes it when it differs (cards.ts:503).
   - So **requirement 1 already works in code.** It has no tests: `apps/server/test/intake.test.ts` always drafts with
     `docsNeeded: false` and never checks the stored value.
   - `priority` is a bare number from 1 to 9 (`z.number().int().min(1).max(9)`). The BA is never told what the numbers
     mean, so it guesses. The usual guess is 2/3/4 for High/Medium/Low. On this board that reads as Urgent/High/High,
     because the web shows the nearest level and a tie goes to the more urgent one.
2. **The manager's intake through the BA's spec_card task.** These are `aom ceo act intake`, backlog "Send to BA" and
   "Send to BA" on a draft. All of them go through `baIntakeIn` (`apps/server/src/commands/ba-intake.ts:86`). It creates
   a draft whose context holds the manager's text and whose title is the first line of that text
   (`apps/server/src/ceo/actions2.ts:944`). The BA then completes it in a `spec_card` shift
   (`packages/shared/src/intake/spec-card.ts`), and the shift may split it.
   - `SpecCardDataSchema` only takes `fields`, `repo` and `split`. **The BA cannot set docsNeeded or priority on this
     path at all.** "Docs needed: yes" in the text never reaches the box. The priority is whatever the manager passed as
     `--priority 1-9`, or the default.
   - GWP-128 (this card's parent) came in on this path. Its context starts with `TITLE: …`, which shows where the
     `TITLE:` prefix comes from: the first line of the manager's text becomes the title.

### Split inheritance

`planSplit` / `applySplit` (`apps/server/src/commands/spec-card.ts:325`, `:443`) already copy the parent's
`priority` and `docs_needed` to every child (l.476-477), and they also use them in the `missingForSpecify` check
(l.385-390). A child cannot override them: `SpecCardSplitChildSchema` (spec-card.ts shared, l.65) has no `priority` or
`docsNeeded`. Both splits go through `applySplit`: the repository-scoping split and the needs-split split. There is no
other split path.

### The board's priority scale

- No per-project or per-board scale exists. The board's scale is one fixed set of four levels, defined in the web
  only: `PRIORITY_LEVELS` in `apps/web/src/lib/priority.ts` = **Urgent 1, High 3, Normal 5, Low 8**. The default is
  `DEFAULT_CARD_PRIORITY = 5` (`packages/shared/src/cards/types.ts:223`). The same numbers are copied by hand in
  `BACKLOG_CARD_PRIORITY` (`packages/shared/src/backlog/index.ts:32`) and in comments, and migration 1309 documents them.
- `priorityScale: 2` in `CardCreated` (cards.ts:338, spawn.ts:77, schedule-actions.ts:136; schema at
  `packages/shared/src/events/card.ts:80`) is **not** a board scale id. It is an event-version marker that tells the
  projection a stored `2` means "2" and not the old default. Do not reuse or extend it for this card.
- **The card's example "2 = High, 3 = Medium, 4 = Low" is not this board's scale.** This board has no "Medium"
  label, and High is 3. Requirement 2 and the third acceptance criterion say the numbers must come from the board and
  not be hard-coded. On this board "Medium" therefore resolves to the middle level, Normal (5). The acceptance criterion
  that says "priority 3 on a board where 2/3/4 = High/Medium/Low" is met by testing the resolver with that scale
  injected. See the risks section and the note to the owner below.

### Title prefix

There is no `TITLE:` handling anywhere today. The titles that intake writes go through `CardDraftSchema.title`
(create and update), `SpecCardSplitChildSchema.title` (split children) and `baIntakeIn` (the manager's intake and
backlog send).

## Options

### Priority scale source

| Option | What it means | Verdict |
|---|---|---|
| A. A shared scale constant, read by the server through one function and given to the intake | Move `PRIORITY_LEVELS` into `packages/shared` as the single definition of the board's scale. The web re-exports it, so its behaviour stays the same. The server reads it through `boardPriorityScale(db, projectId)`, which today returns the constant and is the one seam for a per-project scale later. The scale goes into the chat context and the spec_card task. Labels map to numbers in one pure resolver that takes the scale as an argument. | **Recommended.** Small, no migration, the numbers are never hard-coded in intake, and a test can inject any scale. |
| B. A configurable scale per project | Project settings, a migration, a UI to edit it, and a web board that reads it | Out of scope. No such feature exists or is asked for, and the third acceptance criterion is met by injecting the scale into the resolver. Could go on the backlog later. |
| C. Only render the numbers into the prompt, keep `priority` numeric | The BA still has to translate labels itself | Weaker. The card asks that "Priority: Medium" *becomes* the number, so the mapping belongs in code and can be tested. |

### Where to strip `TITLE:`

| Option | Verdict |
|---|---|
| In `createCardIn` / `patchCardIn` (every caller) | No. The card requires manual UI and CEO card creation to behave as before. |
| **In the intake entry points**: the draft schemas (create and update), the split-child schema and `baIntakeIn` | **Recommended.** It covers every title that intake writes, including the CEO intake title that caused the bug. Manual creation and editing are not touched. |

## Recommendation and design

### 1. Shared: the board priority scale (`packages/shared/src/cards/priority.ts`, new, exported from `cards/index.ts`)

```ts
export const CARD_PRIORITY_LEVELS = [
  { key: 'urgent', label: 'Urgent', value: 1, aliases: ['critical', 'highest'] },
  { key: 'high',   label: 'High',   value: 3, aliases: [] },
  { key: 'normal', label: 'Normal', value: 5, aliases: ['medium'] },
  { key: 'low',    label: 'Low',    value: 8, aliases: ['lowest'] },
] as const;

export const PriorityScaleSchema = z.object({
  levels: z.array(z.object({
    key: z.string(), label: z.string(),
    value: z.number().int().min(1).max(9),
    aliases: z.array(z.string()).optional(),
  })).min(1),
  /** The priority of a card nobody prioritised. */
  default: z.number().int().min(1).max(9),
});
export type PriorityScale = z.infer<typeof PriorityScaleSchema>;

/** The board's scale: the levels the web shows and the default. The one source of these numbers. */
export const BOARD_PRIORITY_SCALE: PriorityScale = { levels: [...CARD_PRIORITY_LEVELS], default: DEFAULT_CARD_PRIORITY };

/** A draft's priority: a number 1-9 (as before) or a label of the scale. */
export const PriorityInput = z.union([z.number().int().min(1).max(9), z.string().trim().min(1).max(40)]);

/**
 * Resolves a label ("Medium", "high") or a number to the scale's number. The order is: a number, or a numeric
 * string 1-9, as written; an exact key or label match (case-insensitive); then an alias. Unknown: an error that
 * lists the scale.
 */
export function resolvePriority(input: number | string, scale: PriorityScale):
  { ok: true; value: number } | { ok: false; error: string };

/** "Urgent = 1, High = 3, Normal (also: medium) = 5, Low = 8; default Normal 5" for prompts and errors. */
export function describePriorityScale(scale: PriorityScale): string;
```

- Exact matches come before aliases. On a scale that has its own "Medium" level (the injected test scale
  High 2 / Medium 3 / Low 4), "Medium" resolves to that level's number (3), as the acceptance criteria ask.
- `apps/web/src/lib/priority.ts`: `PRIORITY_LEVELS` becomes a re-export of `CARD_PRIORITY_LEVELS`. Keep
  `PriorityKey`, `priorityLevel` and `priorityLabel` the same. The extra `aliases` key is harmless to `Chips.tsx` and
  `CardEdit.tsx`, so no visible change.
- Optional, small: derive `BACKLOG_CARD_PRIORITY` from the levels by key (critical→urgent), so the numbers live in one
  place. Skip it if it causes churn.

### 2. Shared: the title helper (`packages/shared/src/cards/title.ts`, or next to the priority helper)

```ts
/** Removes one leading "TITLE:" (any case, whitespace around it); text later in the title is never touched. */
export const stripTitlePrefix = (t: string): string => t.replace(/^\s*title\s*:\s*/i, '').trim();

/** An intake title: prefix stripped, then 1-300 chars (empty after the strip is the usual validation error). */
export const IntakeTitleSchema = z.string().transform(stripTitlePrefix).pipe(z.string().min(1).max(300));
```

- `CardDraftSchema.title` → `IntakeTitleSchema`. `CardDraftPatchSchema` derives from it with `.partial()`, so update
  is covered too. Check with a unit test that the transform survives `omit().partial()` in zod 4. If it does not, keep
  the schema and call the helper in `createDraft` / `updateDraft`, returning `invalid card draft: title: …` when the
  result is empty.
- `SpecCardSplitChildSchema.title` → `IntakeTitleSchema`, which already trims.
- `baIntakeIn`: `title = stripTitlePrefix(req.title)`. If that is empty, throw `badRequest('invalid_title', 'the title is
  empty')`. This covers the CEO intake, where the title is the first line of the text, and backlog send.
- The strip runs once. `TITLE: TITLE: x` becomes `TITLE: x`, because only the leading prefix is removed. `Fix TITLE:
  parsing` is not touched.

### 3. Chat intake: the scale in the context, labels in the draft

- `packages/shared/src/protocol/runner.ts` `ChatContextSchema`: add `priorityScale: PriorityScaleSchema.optional()`.
  It is optional, so an older server sends none and an older runner ignores it.
- `apps/server/src/chat/relay.ts` (`sendChatStart`, ~l.376): set `priorityScale` for a BA chat (`row.role_key ===
  BA_ROLE_KEY`). Use `await boardPriorityScale(ctx.pool, row.thread_project_id ?? intake mapped project)`. Today the
  argument is unused, but keep it so a per-project scale has a seam.
- New `apps/server/src/commands/priority-scale.ts`: `export async function boardPriorityScale(_db, _projectId?):
  Promise<PriorityScale> { return BOARD_PRIORITY_SCALE; }`. The doc comment says this is the one place the server reads
  the board scale.
- `packages/shared/src/prompt/chat.ts`: in both `renderIntakeSection` and `renderChatCardsSection`, when
  `ctx.priorityScale` is present, add this text:
  > Priority: use the board's scale, by label: `describePriorityScale(...)`. Set `"priority": "<label>"` only when the
  > request names a priority (for example "Priority: Medium"). If it names none, leave priority out and the card gets
  > the board's default. Set `"docsNeeded": true/false` when the request says whether docs are needed. Never guess.

  `renderIntakeSection` takes only `intake` today, so pass the scale as an extra argument.
- `CardDraftSchema.priority` → `PriorityInput.optional()` (`CardDraftPatchSchema` follows).
- `createDraft` / `updateDraft`: when `draft.priority !== undefined`, run `resolvePriority(draft.priority, await
  boardPriorityScale(tx, project.id))`. On error, return `[false, undefined, 'invalid card draft: priority: <error>']`
  before any write. Pass the resolved number on as today. Numbers are accepted as before, so existing callers keep
  working.
- Docs needed needs no code change on this path, only tests.

### 4. spec_card path: the BA can set Docs needed and priority, the scale is in the task, children inherit or override

`packages/shared/src/intake/spec-card.ts`:
- `SpecCardTaskSchema`: add `priorityScale: PriorityScaleSchema.optional()`, `priority: z.number().int().optional()`
  and `docsNeeded: z.boolean().optional()` (the card's current values, shown to the BA).
- `SpecCardDataSchema`: add `docsNeeded: z.boolean().optional()` and `priority: PriorityInput.optional()`. Do not
  change the refines: a report with only these two keys is still refused by the "write at least one field / repo /
  split" rule, and the BA always writes fields anyway.
- `SpecCardSplitChildSchema`: add `docsNeeded: z.boolean().optional()` and `priority: PriorityInput.optional()`, so a
  child can override.
- `renderSpecCardInstructions` / `renderSpecCardPrompt`: only when `task.priorityScale` is present, add a short block.
  It gives the card's current priority (label) and Docs needed, the scale, and this rule:
  > If the card text says whether docs are needed or names a priority, report `docsNeeded` and `priority` (a label of
  > the scale) at the top level; split children inherit them. Set them on a child only when that child really differs.
  > If the card names none, leave them out.

  Older runners do not render this, and their reports carry neither key, so behaviour stays as it is.

`apps/server/src/commands/spec-card.ts`:
- `buildSpecCardTask`: add `priorityScale: await boardPriorityScale(db, card.project_id)`, `priority: card.priority`
  and `docsNeeded: card.docs_needed === true`.
- In the report handler (~l.644), after parsing, resolve `data.priority` and every `child.priority` with
  `resolvePriority`. If one does not resolve, return `{ accepted: false, error: 'priority <x> is not on the board's
  scale (<describe>)' }` before anything is written.
- Single-card report (the `patchCardIn` inside the `spec_report` savepoint, ~l.688): also pass `docsNeeded` and the
  resolved `priority` when present.
- Split: work out `parentDocs = data.docsNeeded ?? card.docs_needed === true` and `parentPriority = resolved
  data.priority ?? card.priority`. Pass both into `applySplit` → `planSplit` (new parameter). For each child, use
  `docsNeeded = child.docsNeeded ?? parentDocs` and `priority = resolvedChild ?? parentPriority`, in **both** the
  `missingForSpecify` call (l.385-390) and the `createCardIn` call (l.476-477). Keep them on `ChildPlan` so the two
  cannot drift apart.
- Completion action and risk tier stay as they are. Intake still cannot set the completion action. The change adds
  only docsNeeded and priority to what the BA may report.

### 5. What does not change

- `createCardIn` / `patchCardIn` behaviour, the manual UI, the CEO `priority` action and the `--priority 1-9` flag of
  `aom ceo act intake`.
- The DB: `docs_needed` and `priority` are already card columns. **No migration.**
- The `priorityScale: 2` event marker.

## Data model / API summary

| Where | Change |
|---|---|
| `packages/shared/src/cards/priority.ts` (new) | `CARD_PRIORITY_LEVELS`, `PriorityScaleSchema`, `BOARD_PRIORITY_SCALE`, `PriorityInput`, `resolvePriority`, `describePriorityScale` |
| `packages/shared/src/cards/title.ts` (new) | `stripTitlePrefix`, `IntakeTitleSchema` |
| `packages/shared/src/intake/index.ts` | `CardDraftSchema.title` → `IntakeTitleSchema`, `priority` → `PriorityInput` |
| `packages/shared/src/intake/spec-card.ts` | task: `priorityScale`, `priority`, `docsNeeded`; data and split child: `docsNeeded`, `priority`; title → `IntakeTitleSchema`; prompt block |
| `packages/shared/src/protocol/runner.ts` | `ChatContextSchema.priorityScale` (optional) |
| `packages/shared/src/prompt/chat.ts` | scale and rule in the two BA card sections |
| `apps/server/src/commands/priority-scale.ts` (new) | `boardPriorityScale()` |
| `apps/server/src/commands/intake.ts` | resolve priority in `createDraft` / `updateDraft` |
| `apps/server/src/commands/spec-card.ts` | task fields; resolve and apply docsNeeded/priority; split inheritance with child override |
| `apps/server/src/commands/ba-intake.ts` | strip the title prefix, reject an empty title |
| `apps/server/src/chat/relay.ts` | put `priorityScale` in a BA chat's context |
| `apps/web/src/lib/priority.ts` | re-export the shared levels (no visible change) |

## Acceptance criteria → design

| Criterion | Where it is met | Test |
|---|---|---|
| A draft with "Docs needed: yes / Priority: Medium" gives the box ticked and priority 3 on a 2/3/4 board | The BA reports `docsNeeded: true`, `priority: "Medium"`. `resolvePriority` maps the label with the scale it is given. | Unit: `resolvePriority('Medium', {High 2, Medium 3, Low 4})` → 3. Integration: intake `card.create` with `docsNeeded: true, priority: 'Medium'` stores `docs_needed = true` and the board's Medium (Normal) = 5. Same for a spec_card report. |
| `card.update` with `docsNeeded=false` clears the box; leaving it out keeps it | Existing `updateDraft` and `patchCardIn` | Integration in `intake.test.ts`: create true → update false → false. Update a title only → value kept. |
| The intake gets the board scale and uses it; another board's numbers are used | `ChatContext.priorityScale` and `SpecCardTask.priorityScale` come from `boardPriorityScale`; resolver takes the scale as an argument | Integration: `start.context.priorityScale` equals `BOARD_PRIORITY_SCALE` for a BA intake chat, and `buildSpecCardTask` has it. Unit: the resolver with an injected scale; `priority: 'High'` on intake → 3 (this board). |
| No priority gives the board default | Priority is left out and `createCardIn` defaults to `DEFAULT_CARD_PRIORITY` (= `BOARD_PRIORITY_SCALE.default`) | Integration: a draft without priority → 5. Unit: `BOARD_PRIORITY_SCALE.default === DEFAULT_CARD_PRIORITY`. |
| A split of a ticked, priority-3 card gives children with both | `applySplit` with the inherited values | Integration (`repo-scoping.test.ts` style): parent `docs_needed=true, priority=3`, split into 2, both children true and 3. Also top-level `docsNeeded`/`priority` in the report are inherited by the children. |
| A child's own value is kept | `child.x ?? parent` in `planSplit`/`applySplit` | Integration: child 2 with `priority: 'Low'`, `docsNeeded: false` → 8 and false; child 1 inherits. |
| `TITLE: Fix login` → `Fix login` on create, update and split; `Fix TITLE: parsing` unchanged | `IntakeTitleSchema` and `baIntakeIn` | Unit: `'TITLE: X'`, `'title:   X'`, `'TITLE:X'` → `X`; `'A TITLE: B'` unchanged; `'TITLE:'` fails the schema. Integration: intake create and update, a split child, `ceo act intake` with text `TITLE: Fix login\n…`. |
| Cards made outside intake behave as before | `createCardIn`/`patchCardIn`/manual routes untouched | The existing suites (`cards`, `ceo-intake`, `intake`, `repo-scoping`, `needs-split`) stay green. Integration: `POST /api/cards` with title `TITLE: x` keeps it as written. |

## Risks

- **Card numbers vs. the real board.** The card says "Priority: Medium → 3", but on this board Medium resolves to
  Normal (5). High is 3. The manual check in the test plan ("shows Medium (3)") cannot pass as written: the board shows
  "Normal". The design follows requirement 2 and the third acceptance criterion (numbers come from the board). I asked
  the owner a non-blocking question to confirm the Medium → Normal alias. If the owner wants a real "Medium" level, that
  is a board change (new labels in the web) and belongs in a separate card.
- **Runner and server versions.** The prompts are rendered on the runner. Every new field is optional and only rendered
  when present. An old runner on a new server behaves as today. A new runner on an old server renders no scale block.
  No `MIN_RUNNER` gate is needed.
- **Zod transform in a derived schema.** Check that `IntakeTitleSchema` (transform + pipe) works through
  `CardDraftSchema.omit().partial()`. There is a fallback in section 2.
- **Strictness.** Numbers stay accepted on intake (backward compatible), so the BA could still send an off-scale
  number. The prompt tells it to use labels. Refusing off-scale numbers would be stricter but could break existing
  callers. Not recommended now.
- **GWP-130** (same group, next) touches `createDraft`/`updateDraft` and `applySplit` for backlog links. Build this card
  first. GWP-130 should add its backlog-link inheritance in the same `ChildPlan` spot this card adds `docsNeeded` and
  `priority`. Neither card needs the other's code, so no dependency is recorded. The group order is enough.

## Where the tests go

- Pure tests: the shared `resolvePriority`, `describePriorityScale`, `stripTitlePrefix`/`IntakeTitleSchema` and the
  draft and spec-card schema parsing. Put them next to the existing shared tests. Add prompt-rendering checks for
  `renderIntakeSection`/`renderChatCardsSection` and `renderSpecCardPrompt`, both with and without a scale.
- Server tests (`apps/server/test/intake.test.ts`, `repo-scoping.test.ts`, `ceo-intake.test.ts`) run against the
  per-run Postgres test database that the handoff check provides (`vitest.config.ts`). Put the create/update/split/title
  cases there, using the existing `rpc('card.create', draft({...}))` and spec-card split helpers.
- No E2E spec changes.
