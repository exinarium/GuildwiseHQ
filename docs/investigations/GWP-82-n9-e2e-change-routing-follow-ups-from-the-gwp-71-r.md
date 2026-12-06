# GWP-82: E2E change routing, follow-ups from the GWP-71 reviews

Design for five small follow-ups to the routing of required E2E spec changes (`docs/ARCHITECTURE.md`, the "Routing a refused builder spec edit" paragraph). All the work is in GuildwiseHQ: runner, server and shared. There are no E2E spec changes and no web changes.

## Question

1. Stored entries per card have no cap, but the brief caps `e2eChanges` at 20.
2. A routed group that fails `RoutedE2eChangeSchema` (for example more than 10 paths) is only found after the runner has already restored the builder's edit.
3. An entry reported as "not made" stays closed when the card is tested again.
4. Two tests are missing: one at supervisor level for routing, and one for the `card.e2e_change` RPC.
5. Two doc comments are orphaned: one near `ShiftSupervisor.cardAttachments` and one near `leanBrief`.

## Findings

### 1. The cap

- `packages/shared/src/cards/e2e-changes.ts:21` already has `E2E_CHANGES_PER_CARD_MAX = 20`. The brief schema reads it (`packages/shared/src/protocol/runner.ts:628`: `e2eChanges: z.array(E2eChangeEntrySchema).max(E2E_CHANGES_PER_CARD_MAX)`). So does the `shift.report` envelope (`runner.ts:2239`). There is no literal 20 to replace.
- The store does use the constant, but it counts **open** entries only:
  - `cardE2eChangeRpc` (`apps/server/src/commands/e2e-changes.ts:128-129`) checks `openE2eChanges(list).length >= MAX`.
  - `routedE2eChangeEvents` (`:169`) runs the same check and then `break`s, so routed entries past the cap are **dropped silently**.
- **Latent failure this causes.** A card can hold 20 made entries plus 1 open entry, which is 21 stored. `leanBrief` (`apps/server/src/runner-gateway/brief.ts:572-575`) sends *all* stored entries. The runner validates `shift.start` with `ServerToRunnerSchema.safeParse` (`apps/runner/src/connection/client.ts:310`), so a brief with more than 20 entries fails and that card's shifts cannot start. The fix therefore needs both a cap on what is stored and a safe brief for cards that are already over the cap ("existing cards keep their entries").
- The projection (`apps/server/src/projections/code-v6.ts:29-38`) calls `appendE2eChange`. The projection must apply every stored event: on a rebuild, a cap inside the projection would drop stored history. So the cap belongs in the command paths, not in `appendE2eChange`. The card names `appendE2eChange` as a location; this design deliberately keeps it pure.

### 2. Validate before the restore

`routeRefusedE2eEdit` (`apps/runner/src/shifts/e2e-change-apply.ts:53-105`) runs in this order:

1. checks
2. `existedAtStart` (read-only `git cat-file`)
3. `decideE2eRoute`
4. **`restoreOwnPaths`** (writes the worktree)
5. `sendComment(note, decision.newEntries)`
6. commit
7. `runGuard`

Nothing checks `decision.newEntries` against `RoutedE2eChangeSchema`. `decideE2eRoute` groups all refused paths that match the same line into one entry (`e2e-change-route.ts:113-126`), so 11 paths named on one requirements line make an 11-path entry.

The server parses the `shift.report` envelope with the schema and rejects the whole comment. By then the edit is already out of the branch and no entry exists, so the tester never hears of it. A second unchecked limit is the card's cap: routing onto a full card would restore the edit, and then the server refuses the entry (after point 1).

### 3. Retest

- `TestPassed`/`TestFailed` from a tester run `e2eResolvedEvents` (`apps/server/src/commands/shifts.ts:567-569`). It resolves open entries only. After that, nothing ever sets an entry back to `open`.
- How cards re-enter Test:
  - `TestFailed` keeps the card **in** stage `test`, set to `waiting` (`projections/cards.ts:720-725`).
  - `ChildCardResolved` moves it back to `test`.
  - `TestReworkRequested` re-queues it in `test`.
  - Manager moves, QA send-backs and reopens are other paths in.
  - "Stage entry" is therefore not one event, and in the `TestFailed` case the stage never changes at all.
- What every retest shares: **a tester claims the card in stage `test` after an earlier test round has reported.** A result is only stored from an accepted `TestPassed`/`TestFailed`, which ends that tester's round. So any later tester claim in `test` is a new round.
- The claim runs in one transaction (`apps/server/src/dispatcher/claim.ts:153-311`), appends `CardClaimed` with `ctx.store.append(..., { tx })`, and projectors run inline (`eventstore/pg-event-store.ts:113`). The brief is built after the claim (`runner-gateway/brief.ts:796`), so an event appended in the claim transaction is already reflected in `cards.e2e_changes` when the brief reads it.
- The tester prompt (`packages/shared/src/prompt/shift-prompt.ts:96-120`) numbers the open entries as tasks and lists the others as "Done (not made)". The runner's `checkTesterE2eChanges` asks for exactly one result per open entry. Reopening the entry is therefore all it takes for "the tester is asked about it".
- `qa_steps` and the smoke-test stages are also claimed by testers, but `TestEvidence.e2eChanges` never resolves entries there. Restrict the trigger to stage `test`.

### 4. Tests

- `apps/runner/test/e2e-change-apply.test.ts` drives `routeRefusedE2eEdit` directly, with a real git repo (`setup()`).
- The supervisor-level pattern already exists in `apps/runner/test/handoff-checks.test.ts:204-252`: `startHarness` + `ScriptedAdapter` + `makeShiftStart`, where a scripted agent edits files, commits and posts `/v1/report`, and the test inspects `h.server` messages. `ShiftOptions` has `fields` (card requirements), `e2eGlobs` and `briefExtra`.
- The server RPC pattern is in `apps/server/test/code-v6.test.ts:540-610`: `rpcOf(r)` from `test/helpers/lean.ts:131`, `hireLeanTeam`, a planner/architect shift, `rpc(shiftId, 'card.brief', …)`. `apps/server/test/e2e-changes.test.ts` today only has pure helper tests.

### 5. Comments

- `apps/server/src/runner-gateway/brief.ts:554-558` holds the doc of `leanBrief` ("lean team context, role-scoped by stage: …"). It was separated from its function when `E2E_CHANGE_STAGES` (and its own doc) was inserted between them, so two doc blocks are now stacked on one constant.
- `apps/runner/src/shifts/supervisor.ts:3468` holds the doc of `cardAttachments` ("`aom card attachments`: copies the attachments of the shift's card again…"). It now sits above the doc of `e2eChangeRpc`; `cardAttachments` itself (line 3502) has no doc.

## Options considered

| Point | Option | Verdict |
|---|---|---|
| 1 cap | A. Cap inside `appendE2eChange` (also used by the projection) | Rejected: a rebuild would drop stored events, and a projection must not reject history. |
| | **B. Cap on the stored count in the two command paths; the projection stays pure; the brief selects at most MAX entries** | **Chosen** |
| 2 validate | A. Validate on the server only | Rejected: too late, because the restore has already happened. |
| | **B. A pure check in the runner after `decideE2eRoute`, before `restoreOwnPaths`: the schema of each entry, the envelope schema, and the card's cap** | **Chosen** |
| 3 reopen | A. Projection side effect whenever a projector moves the stage to `test` | Rejected: there are about 8 projectors, `TestFailed` never leaves `test`, and replaying old events would change what is projected. |
| | B. Reopen at `TestFailed` time | Rejected: misses `TestPassed`-then-sent-back, and hides the "not made" state while the card waits. |
| | C. Treat `not_made` as open at read time (brief only) | Rejected: the store would disagree, and `e2eResolvedEvents` would skip the tester's new result. |
| | **D. A new event `E2eChangesReopened`, appended in the claim transaction when a tester claims a card in stage `test` that has `not_made` entries** | **Chosen**: one trigger, explicit history, no change to stored events. |
| 5 comments | A. Delete both blocks | Acceptable |
| | **B. Re-attach each block directly above its own function (comment-only move)** | **Recommended**: the orphan is gone and the functions keep their docs. |

## Design

### Shared: `packages/shared/src/cards/e2e-changes.ts`

```ts
/** The `shift.report` envelope's routed entries: one schema for the runner's pre-check and the protocol. */
export const RoutedE2eChangesSchema = z.array(RoutedE2eChangeSchema).max(E2E_CHANGES_PER_CARD_MAX);

/**
 * The entries a brief carries: all of them up to the cap; past it (a card stored before the cap) every open entry
 * (first MAX, recorded order) and the newest closed ones to fill, still in recorded order.
 */
export function briefE2eChanges(entries: readonly E2eChangeEntry[]): E2eChangeEntry[] {
  if (entries.length <= E2E_CHANGES_PER_CARD_MAX) return [...entries];
  const open = entries.filter((e) => e.status === 'open').slice(0, E2E_CHANGES_PER_CARD_MAX);
  const room = E2E_CHANGES_PER_CARD_MAX - open.length;
  const closed = room > 0 ? entries.filter((e) => e.status !== 'open').slice(-room) : [];
  const keep = new Set([...open, ...closed]);
  return entries.filter((e) => keep.has(e));
}
```

- In `protocol/runner.ts:2239`, use `e2eChanges: RoutedE2eChangesSchema.optional()`. This is the same schema, now named once.
- The brief schema (`:628`) stays as it is; it already reads `E2E_CHANGES_PER_CARD_MAX`.
- New event in `packages/shared/src/events/code-v6.ts`, after `E2eChangeResolved`:

```ts
/** A retest: entries an earlier tester reported as not made are open again for this tester (their results stay in history). */
defineEvent(
  'E2eChangesReopened',
  z.object({ cardId: Id, entryIds: z.array(Id).min(1).max(200), shiftId: Id.optional() }),
),
```

  This is additive. `E2eChangeRequired` and `E2eChangeResolved` are unchanged.

### Server: `apps/server/src/commands/e2e-changes.ts`

1. **`cardE2eChangeRpc`**: replace the open-count check with the stored count. Keep the order of the checks otherwise.

   ```ts
   const list = e2eChangesOf(card);
   if (list.length >= E2E_CHANGES_PER_CARD_MAX) {
     result = [false, undefined,
       `${card.ref} already holds ${list.length} E2E changes, the most a card holds (${E2E_CHANGES_PER_CARD_MAX}): this one was not recorded`];
     return;
   }
   const open = openE2eChanges(list);
   ```

   Nothing is appended and the list is unchanged. A card already over the cap gets the same refusal.

2. **`routedE2eChangeEvents`**: swap the silent `break` for a refusal on the thread. The return type stays `AppendInput[]`.

   ```ts
   const refused: RoutedE2eChange[] = [];
   for (const raw of entries) {
     if (pathProblem(raw.paths, e2eGlobs)) continue;
     if (list.length >= E2E_CHANGES_PER_CARD_MAX) { refused.push(raw); continue; }
     ...
   }
   if (refused.length > 0)
     out.push(cardMessage(card, { kind: 'system' }, 'system',
       `E2E change for ${refused.flatMap((r) => r.paths).join(', ')} was not recorded: ${card.ref} already holds ` +
       `${list.length} E2E changes, the most a card holds (${E2E_CHANGES_PER_CARD_MAX}).`.slice(0, 4000)));
   ```

   Update the doc comment ("entries past the cap are refused with a thread line, not dropped"). After point 2 this only fires in a race or on a card already over the cap.

3. **New pure helper and event builder**, next to `resolveE2eChange`:

   ```ts
   /** Projection of E2eChangesReopened: listed entries closed as not made are open again; `why` stays (history). */
   export function reopenE2eChanges(list: readonly E2eChangeEntry[], entryIds: readonly string[]): E2eChangeEntry[] {
     const ids = new Set(entryIds);
     return list.map((e) => (ids.has(e.id) && e.status === 'not_made' ? { ...e, status: 'open' as const } : e));
   }

   /** A tester claims a card in Test: every entry closed as not made is open again (empty when none). */
   export function e2eRetestEvents(card: Row, shiftId: string): AppendInput[] {
     const list = e2eChangesOf(card);
     const ids = list.filter((e) => e.status === 'not_made').map((e) => e.id);
     if (ids.length === 0) return [];
     const after = openE2eChanges(reopenE2eChanges(list, ids));
     const nums = ids.map((id) => after.findIndex((e) => e.id === id) + 1).join(', ');
     return [
       { streamId: streamId.card(card.id),
         event: { type: 'E2eChangesReopened', payload: { cardId: card.id, entryIds: ids, shiftId } },
         actor: SYSTEM_ACTOR, scope: projectScope(card.org_id, card.project_id) } as AppendInput,
       cardMessage(card, { kind: 'system' }, 'system',
         `Retest: E2E change ${nums} was not made in an earlier test round and is open again for this tester.`),
     ];
   }
   ```

   - `resolveE2eChange` already replaces `why` on the next "not made" and drops it on "made", so a reopened entry with a stale `why` resolves correctly.
   - The history is kept in the `E2eChangeResolved` event and its thread line. The web panel (`E2eChangesPanel`) shows `why` only for `not_made` and needs no change.

### Server: projection `apps/server/src/projections/code-v6.ts`

Add `E2eChangesReopened`, shaped like `E2eChangeResolved`:

```ts
E2eChangesReopened: async (tx, e) => {
  const p = ev<'E2eChangesReopened'>(e).payload;
  const card = await one(tx, 'SELECT e2e_changes FROM cards WHERE id=$1', [p.cardId]);
  if (!card) return;
  await exec(tx, 'UPDATE cards SET e2e_changes=$2::jsonb, updated_at=$3 WHERE id=$1',
    [p.cardId, JSON.stringify(reopenE2eChanges(e2eChangesOf(card), p.entryIds)), e.createdAt]);
},
```

The projection and the helpers stay consistent: `openE2eChanges` returns reopened entries, and `e2eResolvedEvents` resolves them on the next report.

### Server: claim `apps/server/src/dispatcher/claim.ts`

In the `ctx.store.append([...], { tx })` list (around line 241), after `CardClaimed`:

```ts
...(card.stage === 'test' && a.role_key === 'tester' ? e2eRetestEvents(card, shiftId) : []),
```

- `card` is `SELECT *`, so it has `e2e_changes`.
- The first test round has no `not_made` entries, so nothing is appended.
- A tester shift that died without a report and is re-claimed also appends nothing.

### Server: brief `apps/server/src/runner-gateway/brief.ts`

- In `leanBrief`, use `const e2eChanges = briefE2eChanges(e2eChangesOf(card));`. Import it from `@aom/shared`.
- Point 5: move the "lean team context, role-scoped by stage…" block (lines 554-558) so it sits directly above `async function leanBrief(`. `E2E_CHANGE_STAGES` keeps only its own one-line doc. Nothing else changes in that spot.

### Runner: `apps/runner/src/shifts/e2e-change-route.ts` (pure, unit-testable)

```ts
/** Why the routed entries cannot be recorded (the envelope schema, or the card's cap), or null. Checked before any restore. */
export function routedEntriesProblem(entries: readonly RoutedE2eChange[], stored: number): string | null {
  for (const e of entries) {
    const r = RoutedE2eChangeSchema.safeParse(e);
    if (!r.success)
      return `entry for ${e.paths.slice(0, 3).join(', ')}${e.paths.length > 3 ? ` (+${e.paths.length - 3})` : ''} is invalid: ${r.error.issues[0]?.message ?? 'schema'}`;
  }
  if (!RoutedE2eChangesSchema.safeParse(entries).success) return `more than ${E2E_CHANGES_PER_CARD_MAX} entries`;
  if (stored + entries.length > E2E_CHANGES_PER_CARD_MAX)
    return `the card holds ${stored} E2E changes; ${entries.length} more would pass the cap of ${E2E_CHANGES_PER_CARD_MAX}`;
  return null;
}
```

Write the paths-count message clearly, for example `more than ${E2E_CHANGE_PATHS_MAX} paths in one entry`. You can test `e.paths.length > E2E_CHANGE_PATHS_MAX` before the generic schema message.

### Runner: `apps/runner/src/shifts/e2e-change-apply.ts`

In `routeRefusedE2eEdit`, right after `if (!decision.route) …` (line 70) and **before** `restoreOwnPaths`:

```ts
const problem = routedEntriesProblem(decision.newEntries, (brief.e2eChanges ?? []).length);
if (problem) return { routed: false, reason: `cannot record the entry: ${problem}` };
```

- Nothing before this line writes to disk: `existedAtStart` and `e2eBasenames` only read git.
- The caller `ShiftSupervisor.routeRefusedE2e` already logs `builder_edited_e2e not routed to the tester (<reason>)` and returns `null`, so `submit` sends the plain guard refusal. No supervisor change is needed for point 2.
- `brief.e2eChanges` holds at most MAX entries. A card at or over the cap reports MAX, so any new entry is refused. Paths already covered by an open entry produce no new entry and still route.
- Update the function's doc to list "an entry the server would refuse (schema or cap)" among the not-routed cases.

### Runner: `apps/runner/src/shifts/supervisor.ts` (point 5 only)

Move the line-3468 block `/** \`aom card attachments\`: copies the attachments of the shift's card again (the server says which ones it may read). */` so it sits directly above `private async cardAttachments(` (line 3502). Do not change anything else in either spot.

GWP-80 (same group) edits other functions in this file (`otherBranchViolation`, `proposeChecks`).

### Prompt (optional, recommended): `packages/shared/src/prompt/shift-prompt.ts`

In `renderE2eChanges` for the tester, a reopened open entry that still has `why` could show `(not made in an earlier test round: …)` through `renderOrgText` or `oneLineText`, because `why` is tester text. The behaviour is complete without this.

### Docs (recommended, two sentences)

In the `docs/ARCHITECTURE.md` paragraph "Routing a refused builder spec edit" (line 1900), add:

- A card stores at most `E2E_CHANGES_PER_CARD_MAX` entries. The runner checks the routed entries against the schema and the cap before restoring.
- `E2eChangesReopened` reopens "not made" entries when a tester claims the card in Test again.

## Data model

- `cards.e2e_changes` keeps the same shape. A reopened entry is `status: 'open'` and may keep the old `why`, which `E2eChangeEntrySchema` already allows.
- One new event type, `E2eChangesReopened`. No migration and no rewrite of stored events.

## Tests

Use the constant in tests, never a literal 20 or 10.

**Shared** (`packages/shared/test`, next to the existing e2e-changes tests):

- `briefE2eChanges`:
  - With MAX or fewer entries, the list is returned as is.
  - With MAX+5 entries (6 open), the result has length MAX, keeps all 6 open entries, keeps the newest closed ones, and preserves recorded order.
- `RoutedE2eChangesSchema` rejects MAX+1 entries.

**Server, pure** (`apps/server/test/e2e-changes.test.ts`):

- `routedE2eChangeEvents`:
  - Card with MAX stored entries, a mix of `made`, `not_made` and `open`, which proves the cap counts stored entries and not open ones. Expect no `E2eChangeRequired`, one system message that contains the cap, and `e2eChangesOf(card)` unchanged.
  - Card with MAX-1 entries and 2 routed entries: one recorded, one refused with the message.
- `reopenE2eChanges` / `e2eRetestEvents`:
  - A `not_made` entry becomes open and `openE2eChanges` returns it.
  - A `made` entry stays `made`.
  - With no `not_made` entries, the result is `[]`.
  - Applying `E2eChangeResolved` (not made) then `E2eChangesReopened` through the helpers matches what the projection computes.
- `leanBrief` and the store use the same constant: assert that `briefE2eChanges` of a MAX+1 list has length `E2E_CHANGES_PER_CARD_MAX`, and that the RPC refuses at exactly `E2E_CHANGES_PER_CARD_MAX`.

**Server, RPC** (`apps/server/test/e2e-changes-rpc.test.ts` or a `describe` in `code-v6.test.ts`). Pattern: `createWorld`, `hireLeanTeam`, `pipeline` to a planning or design shift, `rpcOf(runner)`.

- Valid entry: `ok`, message `Recorded as E2E change required (1)`, and one open entry in `cards.e2e_changes`.
- A second distinct entry returns `(2)`. Assert that the open entries read back from the card are in that order.
- A path outside `e2e_globs`: `ok: false`, the `not an E2E spec` text, and nothing stored.
- Cap: seed `cards.e2e_changes` with MAX entries using `q('UPDATE cards SET e2e_changes=$2::jsonb …')`, in mixed statuses. Expect `ok: false` with `the most a card holds`, an unchanged column, and no new `E2eChangeRequired` row in the event store for the card.
- Role check: a builder shift is refused. This test already exists or is cheap to add.

**Server, retest (claim)**: in the same world, put a card in stage `test` with one `not_made` and one `made` entry, then have a tester claim it.

- The `shift.start` brief carries the `not_made` entry as `status: 'open'` and the `made` entry unchanged.
- An `E2eChangesReopened` event and a "Retest:" thread line are present.
- A claim in `qa_steps`, or a claim by a builder, reopens nothing.

**Runner, pure** (`e2e-change-route.test.ts`): `routedEntriesProblem` returns null for one entry with exactly `E2E_CHANGE_PATHS_MAX` paths, and a problem for:

- 11 paths
- an empty `change`
- a path longer than 300 characters
- `stored + new > MAX`

**Runner, apply** (`e2e-change-apply.test.ts`, existing `setup()`):

- Requirements name 11 existing specs on one line, and the builder edits all 11. Expect `routed: false` with a reason about the paths, `sendComment` not called, every spec still holding the builder's content on disk and in the index, `HEAD` unchanged, and no restore commit.
- Brief `e2eChanges` with MAX entries and one new routed spec: same expectations.
- Control: 10 specs route and restore.

**Runner, supervisor level** (new `apps/runner/test/e2e-change-supervisor.test.ts`, the pattern from `handoff-checks.test.ts:204`):

1. Push a spec, for example `e2e/x.spec.ts`, to `main` in `h.repo.clone`.
2. `startHarness({}, { adapters: new Map([['mock', adapter]]) })`.
3. The builder `ScriptedAdapter` edits and commits the spec plus a product file, then posts the build handoff (`EVIDENCE`).
4. Routed case: `fields: { requirements: '- Remove the dead key from e2e/x.spec.ts' }`. Expect `accepted: true`. `h.server` receives one `shift.report` `comment` with `e2eChanges[0].paths = ['e2e/x.spec.ts']`. The worktree's HEAD content of the spec equals `main`'s, and the outcome report follows.
5. Refused case: requirements that do not name the spec. Expect `accepted: false`, an error that contains `builder_edited_e2e`, and no comment with `e2eChanges`.
6. Optional third case: 11 named specs, which gives the plain refusal and leaves the files untouched.

This test goes through `submit`, then `routeRefusedE2e`, then `routeRefusedE2eEdit`.

## Acceptance criteria mapping

| AC | Where |
|---|---|
| Append at the cap is refused with a message and the list is unchanged (RPC and routed); unit test | `cardE2eChangeRpc` stored-count check; `routedE2eChangeEvents` refusal line; server pure and RPC tests |
| Brief and store use one constant | `E2E_CHANGES_PER_CARD_MAX` in `cardE2eChangeRpc`, `routedE2eChangeEvents`, `briefE2eChanges` (leanBrief), the brief schema and `RoutedE2eChangesSchema`; tests use the constant |
| More than 10 paths, or a schema failure, is rejected before any restore; tree untouched, nothing stored, plain refusal | `routedEntriesProblem` before `restoreOwnPaths`; apply and supervisor tests |
| A "not made" entry reopens on retest and the tester is asked; made entries stay closed | `E2eChangesReopened` from the claim, `reopenE2eChanges` and the projection; the open entry is numbered in the tester prompt and required by `checkTesterE2eChanges`; retest tests |
| Supervisor-level test, routed and refused | `e2e-change-supervisor.test.ts` |
| Server test for `card.e2e_change`: valid, invalid path, cap, open entries | RPC test |
| Orphaned comments gone, comment-only | Re-attached above `cardAttachments` and `leanBrief` (or deleted); the review checks that those hunks change comments only |
| Full suites and typecheck pass | Builder runs the runner, server and shared suites and `tsc` |
| UAT once, recorded | Tester stage: builder refused on a dead-key spec edit, then Test with the entry, then the tester commits the edit and resolves the entry, then done. If the host has no browser or bwrap, record that on the card and hand it to the owner (GWP-49 decision) |

## Risks

- **New event type.** `defineEvent` registers it. Any exhaustive `Record<EventType, …>` (activity labels, shared event-catalogue tests) needs an entry, and `tsc` will name it.
- **Race on the routed cap.** An entry recorded between the brief and the report can still fill the card. The server then refuses with a thread line after the restore has happened. This is accepted: it is rare, visible, and the routed note on the thread still describes the change.
- **Over-cap legacy cards.** The brief drops the oldest closed entries past MAX. Tester numbering is still consistent, because the runner numbers from the same brief list.
- **Grouping.** GWP-80 (same builder) touches `supervisor.ts` and `guard.ts` in other functions. The two cards do not depend on each other.

## Out of scope

- Redesigning routing.
- Changing the stored event format.
- Changes to the web panel or to E2E specs.
