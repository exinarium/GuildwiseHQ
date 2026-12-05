# Builders and E2E specs: a card that needs a spec change can get it done

## Question

The post-shift guard refuses any net change a builder makes under the project's E2E globs (`builder_edited_e2e`,
`apps/runner/src/shifts/guard.ts:674-689`). That rule is right, but when a card's requirements or its review ask for a
change to an existing spec, no stage is asked to make it, so the card gets stuck. That happened on GWP-57: the review
asked to remove `allowDocker: true` from `e2e/combined/specs/d-quiet.spec.ts`, the builder was refused and reverted the
edit, and the owner had to decide by hand that "the tester makes the two-line edit in the Test stage".

This design makes that decision the standard path:

- a structured **E2E change required** item that the planner and the reviewers can record;
- a task in the tester's brief for each entry;
- automatic routing when the guard refuses a builder only for a spec edit the card asked for.

The builder and tester permissions do not change.

## Findings

### Where the refusal happens today

- `runGuard` (`guard.ts:616`) computes `changed` as the tree diff `startSha..HEAD` plus dirty paths (`changedPaths`,
  `guard.ts:431`). For a builder it then keeps the E2E test content (`builderE2eMatcher`, `guard.ts:136`) whose content
  still differs from the merge-base with the base branch (`netChangedFromBase`, `guard.ts:216`). The violation holds only
  `{ rule, detail }`, and `detail` lists at most 10 paths. `GuardViolation` is a shared zod object with just those two
  fields (`packages/shared/src/events/shift.ts:19`).
- `ShiftSupervisor` runs the guard on every report of a shift with a worktree (`supervisor.ts:5333`). Any violation
  rejects the report back to the agent (`'Report rejected by the post-shift guard.'`). The owner is never asked
  directly: the builder ends up asking, as on GWP-57 (ledger 9b9d0ba6).
- After the guard, a build handoff runs `leftoversCommit`, `dropLocalOnlyAtHandoff`, `sealSignOff`, the diff stats, the
  card diff (`supervisor.ts:5357-5408`), and then the handoff checks (`supervisor.ts:5414`). Any of these can still refuse.
- `discardOutOfScope` (`guard.ts:581`) already restores a shift's own out-of-scope paths. It uses
  `mergeExemptions(...).restoreFrom` or `startSha`, keeps content that a main-branch or base-branch merge brought in, and
  skips when HEAD left the shift's history. That is exactly the restore this card needs. A shared helper must reuse it,
  not duplicate it.
- `changedPaths` is a **tree** diff from `startSha`. A path restored to its `startSha` content drops out of `changed`, so
  a second handoff in the same shift passes the guard. Restoring to the merge-base instead would be wrong: it would
  erase a spec edit an earlier tester shift already committed on the card branch (the `builder-e2e-base.test.ts`
  setup).

### What the brief and the protocol already offer

- The tester's brief already has `card.fields` (with `requirements` and `acceptanceCriteria`), `reviewComments` (the
  latest rework round: `criteriaMissed`, `comments`), `handoffs`, `reviewRisk.qaFocus` and `e2e.changedPaths`
  (`packages/shared/src/protocol/runner.ts:345-697`). Everything the runner needs for matching is in the builder's brief.
- The reviewer's QA focus already goes from the CLI to the card and then to the tester:
  `aom review --qa-focus` → `ReviewData` → `ReviewApproved` → `cards.review_risk` → `brief.reviewRisk` →
  `renderReviewRisk`.
- The planner's outcome `planned` has no data kind, and the planner has no worktree. Its side data goes through non-terminal
  RPCs (`aom brief` → `card.brief` → `cardBriefRpc` → `CardBriefSet` → `cards.card_brief` → `brief.cardBrief`;
  `apps/server/src/commands/card-group.ts`). That is the model for a verb that both the planner and the reviewers can use,
  independently of their outcome.
- `shift.report` carries fields that only the runner sets (`diffStats`, `headSha`, `changedPaths`, `diff`, `checks`;
  `runner.ts:2193`). The runner already sends runner-composed comments with extra fields (the checks-refusal comment,
  `supervisor.ts:4656`). An agent only controls `report`, so a field in this outer message (the **envelope**) cannot be
  forged from `aom`.
- Agent RPCs are mostly passed straight through to the server (`supervisor.ts:3135ff`). A new verb therefore needs a
  runner-side handler if the runner must validate or strip parameters.
- `TestEvidence.failureScope: 'e2e_spec'` already sends a card back to the tester instead of filing a builder bug
  (`packages/shared/src/cards/types.ts:177`). The tester already owns "a missing or wrong spec edit"
  (`roles/builtin.ts:109`).

### Stage order

Builder → pre-review → review → (owner approval) → test deploy → **test**. The card says "moves on to Test", and its
constraints say "no change to the stage order". **Design decision:** a routed builder handoff is simply an **accepted**
build handoff. It goes through pre-review and review as usual and reaches Test with the entry recorded. Nothing skips
review.

### Risk found while reading (not changed here)

The owner's approval is bound to `head_sha` (`apps/server/src/commands/finalize.ts:121`). A tester commit in Test moves
the head:

- If the card goes on to Docs, the next shift's `leanHeadEvents` records it as source `docs`, which carries the approval
  over.
- If Docs is skipped, the next shift is Finalize. It records source `bugfix`, which does not carry, so a card that needed
  owner approval goes back to Owner approval once.

This already happens to every tester commit in Test, not only to this flow. It is safe (the owner sees the spec edit) and
the card still reaches done after one more approval. I suggest a separate backlog item and leave it out of this card.

## Options compared

### A. How the planner and reviewers record an entry

| Option | For | Against |
|---|---|---|
| A1. New fields in outcome data (`ReviewData.e2eChanges`, a data kind for `planned`) | One message | The planner's outcome has no data kind, so the workflow definition would change (against the constraint); the reviewer could only record it at the end; old runners drop it |
| **A2. Non-terminal RPC `aom e2e-change` (like `aom brief`)** | No workflow change; usable by the planner, architect, pre-reviewer and reviewer at any time; the runner can validate the paths against the checkout; mirrors an existing pattern | One more RPC method |

**A2.**

### B. How the runner records an automatically routed entry

| Option | For | Against |
|---|---|---|
| B1. Put it in the build handoff's `data` | One message | `aom handoff --data-file` lets the agent write `data`, so it could forge a "routed" entry; and the entry is lost when the handoff checks later refuse the same handoff |
| B2. Runner calls the same RPC as agents | Reuses A2 | The server cannot tell a runner call from an agent call on the shift's RPC channel |
| **B3. A runner-composed `comment` report whose envelope (outer `shift.report` message) carries `e2eChanges`** | Only the runner sets it; recorded at once, so it survives a later checks refusal; it is a thread message by construction | The server handles a new envelope field on comments |

**B3.**

### C. How the builder's E2E edit is left out

| Option | For | Against |
|---|---|---|
| C1. Rewrite the builder's commits to drop the hunks | Clean history | Rewrites history: conflicts with sign-off and with GWP-70's head-moved rules; fragile |
| C2. Restore and leave the change to the shift-end leftovers commit | Simple | The restore gets mixed into the generic leftovers commit; it is not visible in history why |
| **C3. Restore each refused path to its content at the shift start (the `discardOutOfScope` logic) and make one runner commit with only those paths** | Net diff is zero, so the edit never merges as builder work; history says what happened; earlier tester edits are kept | One extra commit on the branch |

**C3.**

## Recommendation and design

### 1. Data model (packages/shared)

New file `packages/shared/src/cards/e2e-changes.ts`, exported from the index:

```ts
export const E2E_CHANGE_SOURCES = ['planner', 'architect', 'pre_reviewer', 'reviewer', 'refused_builder_handoff'] as const;
export const E2E_CHANGE_PATHS_MAX = 10;
export const E2E_CHANGE_TEXT_MAX = 2000;
export const E2E_CHANGES_PER_CARD_MAX = 20;

export const E2eChangeInputSchema = z.object({
  paths: z.array(z.string().trim().min(1).max(300)).min(1).max(E2E_CHANGE_PATHS_MAX),
  change: z.string().trim().min(1).max(E2E_CHANGE_TEXT_MAX),
});
export const E2eChangeEntrySchema = E2eChangeInputSchema.extend({
  id: z.uuid(),
  source: z.enum(E2E_CHANGE_SOURCES),
  /** refused_builder_handoff: where the description came from ("requirements", "review by X", "entry 1"). */
  note: z.string().max(500).optional(),
  agentId: z.uuid().optional(),
  at: z.iso.datetime(),
  status: z.enum(['open', 'made', 'not_made']).default('open'),
  commit: z.string().max(64).optional(),
  why: z.string().max(1000).optional(),
});
/** What the tester reports per entry (TestEvidence.e2eChanges). The runner fills entryId and commit. */
export const E2eChangeResultSchema = z.object({
  entryId: z.uuid(),
  made: z.boolean(),
  commit: z.string().max(64).optional(),
  why: z.string().max(1000).optional(),
});
```

- **Events** (`events/code-v6.ts`, additive):
  - `E2eChangeRequired { cardId, entry: E2eChangeEntrySchema }`
  - `E2eChangeResolved { cardId, entryId, made, commit?, why?, agentId? }`
- **`GuardViolation`** (`events/shift.ts:19`): add `paths: z.array(z.string().max(500)).max(200).optional()`. This is
  additive, and old readers ignore it.
- **`TestEvidence`** (`cards/types.ts:177`): add `e2eChanges: z.array(E2eChangeResultSchema).max(E2E_CHANGES_PER_CARD_MAX).optional()`.
- **`ShiftBriefSchema`** (`protocol/runner.ts`): add `e2eChanges: z.array(E2eChangeEntrySchema).max(...).optional()`.
- **`ShiftReportMsgSchema`** (`runner.ts:2193`): add `e2eChanges: z.array(E2eChangeInputSchema.extend({ note: z.string().max(500) })).max(E2E_CHANGES_PER_CARD_MAX).optional()`.
  It is honoured on `comment` reports only.
- **RPC**: add `'card.e2e_change'` to `RpcMethodSchema` (`protocol/ipc.ts`, next to `card.brief`).
- **Card DTO** (`api/cards.ts`): `e2eChanges: z.array(E2eChangeEntrySchema).optional()`.

### 2. Server (apps/server)

- **Migration** `apps/server/migrations/3031_card_e2e_changes.sql`:
  `ALTER TABLE cards ADD COLUMN e2e_changes jsonb NOT NULL DEFAULT '[]'::jsonb;`. Check the next free number; another card
  may take 3031 first.
- **Projections** (`projections/code-v6.ts`):
  - `E2eChangeRequired` appends the entry, deduplicated by `id`. It also skips an entry whose `paths` set and `change`
    are equal to an existing open one.
  - `E2eChangeResolved` sets `status` to `made` or `not_made`, and sets `commit` or `why` on the entry with that id.
- **New `commands/e2e-changes.ts`**:
  - `cardE2eChangeRpc(ctx, shift, params)` (wired in `runner-gateway/handlers.ts` next to `card.brief`):
    - The agent's `role_key` must be one of planner, architect, pre_reviewer or reviewer; otherwise refuse with "only the
      planner, the architect or a reviewer records an E2E change".
    - It works on the shift's own card only.
    - Parse `E2eChangeInputSchema`.
    - Defence in depth: every path must match the project's E2E test content. Use `e2eTestPathMatcher(project.e2e_globs, compile)`
      with the server's existing glob compiler (as `selectE2eSpecs` does).
    - Refuse at `E2E_CHANGES_PER_CARD_MAX` open entries.
    - `source` comes from `role_key`. Any `source` in the params is ignored.
    - Append `E2eChangeRequired` plus a thread message (`cardMessage(..., 'comment', ...)`):
      `E2E change required (<n>): <paths> — <change>. The tester makes it in the Test stage.`
  - `routedE2eChangeEvents(card, entries, builderAgentId)`: from the comment envelope. One `E2eChangeRequired` per entry
    with `source: 'refused_builder_handoff'`, `note`, and the builder's `agentId`.
- **`applyShiftReport`** (`commands/shifts.ts`):
  - In the `report.kind === 'comment'` branch: when `msg.e2eChanges?.length`, append `routedE2eChangeEvents(...)` with
    the comment message. Validate again: the paths match the E2E globs, and the per-card cap holds.
  - For `TestPassed` and `TestFailed`: for each `evidence.e2eChanges` item whose `entryId` is on the card, append
    `E2eChangeResolved`. Add one system thread line per entry: `E2E change <n> (<paths>): made in <commit7>` or
    `not made: <why>`.
- **Brief** (`runner-gateway/brief.ts`): when `card.e2e_changes` is non-empty, set `out.e2eChanges` for card shifts at
  `build`, `pre_review`, `review`, `merge_review`, `test` and `qa_steps`. Put it in `leanBrief`, or in the general card
  brief so older workflows get it too.
- **Card DTO** (`queries/cards.ts`): include `e2eChanges`.

### 3. Runner: guard (apps/runner/src/shifts/guard.ts)

- In the `builder_edited_e2e` block, set `paths: touched` (the full list, capped at 200) next to the unchanged `detail`.
  The rule, the matcher and the detail text stay as they are, so the existing suites pass unchanged.
- Extract the per-path restore of `discardOutOfScope` (`guard.ts:597-611`) into an exported helper. `discardOutOfScope`
  keeps calling it, so its behaviour does not change.

  ```ts
  /** Restores the shift's own changes to `paths` (restoreFrom of a main/base merge, else startSha). Null when HEAD left the shift's history. */
  export async function restoreOwnPaths(input: GuardInput, paths: string[]): Promise<{ restored: string[]; kept: string[] } | null>
  ```

- Add `existedAtStart(input, path)`: does `git cat-file -e <restoreFrom ?? startSha>:<path>` succeed? It enforces "only
  existing spec files".

### 4. Runner: routing (new apps/runner/src/shifts/e2e-change-route.ts, mostly pure)

```ts
export interface RouteSources {
  requirements?: string; acceptanceCriteria?: string;           // brief.card.fields
  reviewComments: ShiftBrief['reviewComments'];                  // comments + criteriaMissed
  entries: E2eChangeEntry[];                                     // brief.e2eChanges (open ones)
  e2eBasenames: Map<string, number>;                             // basename -> count of tracked E2E files (git ls-files)
}
export type RouteDecision =
  | { route: true; newEntries: Array<{ paths: string[]; change: string; note: string }>; coveredByEntry: string[] }
  | { route: false; unmatched: string[] };
export function decideE2eRoute(refused: string[], src: RouteSources): RouteDecision
```

How a path is matched:

- **Exact path.** A refused path `p` is named by a text when the text contains `p` with a boundary on both sides. Before
  `p`: start of text, whitespace, a backtick, a quote, `(` or `[`. After `p`: anything that is not a path character
  `[A-Za-z0-9_./-]`. `:62` and `)` are therefore allowed after it.
- **Basename.** A match on the basename alone counts only when the basename looks like a spec file
  (`/\.(spec|test|e2e)\.[cm]?[jt]sx?$/`) and exactly one tracked file under the E2E globs has that basename.
- **Search order.** Existing open entries (by exact path in `entry.paths`), then requirements, then acceptance criteria,
  then review comments and criteria missed. The first source that matches wins.
- **Description.** Take the matched line, or the list item that contains it, trimmed and capped at 500 characters. Paths
  that matched the same line share one new entry.
  - `note` reads: `Recorded automatically: the builder's edit to <paths> was refused (builder_edited_e2e) and left out of
    the branch; matched the card's <requirements | acceptance criteria | review by <name>>.`
  - A path covered by an existing entry creates no new entry. It is listed in `coveredByEntry`, and the comment still
    says that it was left out.
- **All or nothing.** If any refused path is unmatched, return `route: false`. The constraint "every refused path named"
  holds.

**Supervisor** (`supervisor.ts`, at the guard call, line 5333). Route only when **all** of these hold:

- `msg.agent.roleKey === 'builder'` and the report is the success outcome with `data === 'buildHandoff'`;
- `violations.length === 1 && violations[0].rule === 'builder_edited_e2e'`, with `paths` set;
- every refused path existed at the shift start (`existedAtStart`);
- `decideE2eRoute(...)` returns `route: true`. Build the sources from `s.brief ?? msg.brief`, and the basename counts
  from `git ls-files` filtered by `builderE2eMatcher`.

Then, in this order:

1. Send the runner-composed comment:
   `this.deps.transport.send('shift.report', { shiftId, reportId: uuidv7(), report: { kind: 'comment', note }, e2eChanges: newEntries })`,
   following the pattern at `supervisor.ts:4656`. The outbox keeps the order, so the server records the entry before
   the terminal handoff arrives. Do this even when `newEntries` is empty (all paths already covered): the note then just
   says that the edits were left out. Example note:
   `The builder's change to e2e/combined/specs/d-quiet.spec.ts was refused (builder_edited_e2e: builders never change E2E specs) and left out of the branch. It is recorded as E2E change required for the tester: "<change>".`
2. Call `restoreOwnPaths(guardInput, refused)`. If it returns null (HEAD moved) or keeps any path, return the
   **original** guard refusal. The recorded entry is harmless: it is deduplicated, and the next attempt matches it.
3. If the restore left staged changes against HEAD for those paths, commit them as one runner commit with only those
   paths: `git commit -m "Restore <paths> to the version before this branch's change" -- <paths>`, using the shift's
   identity from `s.env`. The message names no agent, card or tool. Sign-off is applied later by `sealSignOff`, as for
   every other commit. If the builder only had uncommitted edits, the restore leaves nothing to commit and no commit is
   made.
4. Run `runGuard` again. If anything is left, return that refusal (fail closed).
5. Do **not** push `builder_edited_e2e` into `s.guardViolations` (the handoff was accepted). Log one info line.
6. Continue into the normal build-handoff block (leftovers commit, diff, checks). If a later check refuses, that is the
   normal refusal. The entry is already recorded and the restore is committed, so the next handoff passes the guard.

In every other case, the current code path runs unchanged.

**Agent RPC `card.e2e_change`** (supervisor RPC dispatch, before the pass-through to the server):

- Refuse unless `msg.agent.roleKey` is one of planner, architect, pre_reviewer or reviewer.
- Drop any `source` or `note` keys from the params.
- Check each path with `builderE2eMatcher(project.e2eGlobs)`. Check that it exists at the shift's checkout HEAD: the
  worktree, or `s.readOnlyCheckout.path` for the planner (`git cat-file -e HEAD:<path>`). Refuse new files with "E2E
  change required covers existing specs only; a new spec is the tester's normal work".
- Then forward to the server.

**CLI** (`apps/runner/src/aom/aom-cli.ts`):

- `aom e2e-change --path <spec> [--path <spec>]... --change "<what to change>"`. It is non-terminal, so the shift goes on.
- `aom test pass|fail` gets `--e2e-change-made <n>` and `--e2e-change-not-made "<n>: <why>"` (both repeatable). The CLI
  sends `{ n, made, why }` in `data.e2eChanges`.
- Add both to the help text (`aom-cli.ts:3074` area) and to `commandForOutcome` hints where useful.

**Tester report check** (supervisor, for `outcome.data === 'testEvidence'` and `roleKey === 'tester'`, when the brief has
open entries, numbered 1..k in brief order):

- Every open entry needs exactly one result. If one is missing, reject with: `E2E change <n> (<paths>) is not accounted
  for: add --e2e-change-made <n> or --e2e-change-not-made "<n>: <why>"`.
- For a made entry, first run `leftoversCommit(s, 'report')`. A tester's leftovers are committed at the shift end
  anyway; here it happens earlier. Then
  `git log --format=%H <startSha>..HEAD -- <entry.paths>` must be non-empty. The newest sha becomes `commit`. Otherwise
  reject: "no commit on the branch changes <paths> in this shift: commit the change, or report it as not made with why".
- For a not-made entry, `why` must be non-empty.
- Map `n` to `entryId` and fill in `commit`; any commit an agent sent is ignored. Keep the tester's normal evidence
  (spec run result) as it is today.

### 5. Prompts and roles (packages/shared)

- `prompt/shift-prompt.ts`: add a `renderE2eChanges(brief, roleKey)` section. Entry texts are written by agents, so wrap
  them in `renderOrgText`.
  - **Tester at test:** "E2E changes required (tasks)". The numbered open entries, then: "make exactly this change to the
    named spec, commit it on the card branch, run the affected spec(s), and report each entry with
    `--e2e-change-made <n>` or `--e2e-change-not-made "<n>: <why>"`". Made entries are listed as done, for context.
  - **Builder:** "E2E changes the tester makes". "Do not edit these specs; the tester makes these changes in the Test
    stage. If your change needs another spec change, name the spec path and the change in your handoff note."
  - **Pre-reviewer and reviewer:** the list, plus "record a missing one with `aom e2e-change`; do not send the card back to
    the builder for a spec edit".
- `roles/builtin.ts`:
  - Planner, architect, pre-reviewer and reviewer instructions: one paragraph each saying that a needed change to an
    existing E2E spec is recorded with `aom e2e-change --path ... --change ...`, never asked of the builder.
  - Tester instructions: one line about the task section.
  - Builder core rule (line 37): append "A spec change the card asks for is made by the tester; if you edit a spec anyway,
    the runner leaves the edit out and records it for the tester." Keep the existing sentence word for word.

### 6. Web (apps/web)

- Thread messages need no new code: entries, routed notes and per-entry results are ordinary comment and system messages.
  This covers "shown on the card thread".
- `pages/CardDetail.tsx`: render `card.e2eChanges` as a small "E2E changes required" list next to `ReviewRiskPanel`
  (paths, change, source, status, short commit). It goes in a new small component `components/E2eChangesPanel.tsx`.
  Hide it when the list is empty.

### 7. Docs

- `apps/web/src/help/articles/testing-and-finalization.md`: a short section "Changes to existing E2E specs". It says:
  - builders never change E2E specs;
  - a needed spec change is recorded as *E2E change required* (by the planner or a reviewer) and made by the tester in
    the Test stage;
  - a refused builder spec edit that the card asked for is sent there automatically, and the owner is not asked;
  - the tester's report says, per entry, whether it was made (with the commit) or why not.
- `e2e/README.md`, "Tester shift setup": a step about the "E2E changes required" brief section and the
  `--e2e-change-made` and `--e2e-change-not-made` flags.
- `docs/USER-GUIDE.md`: one paragraph near "Tests-only cards" (line ~1392).
- `docs/SPEC.md` "Builder rules" (line ~265): add the routing sentence.
- `docs/ARCHITECTURE.md` section 13.7 (guard, line ~1893): `builder_edited_e2e` now reports `paths`; the routing
  conditions; the new events, column, RPC and envelope field (lean team section, line ~2409).

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| A card that names a spec edit reaches done with the edit committed by the tester (GWP-57 fixture) | Entry recorded (§2 RPC or §4 routing) → `brief.e2eChanges` → tester task (§5) → tester commit verified and `E2eChangeResolved` (§4 tester check, §2) |
| The planner and reviewer can record an entry; it is saved, on the thread, and a task in the tester brief | `aom e2e-change` → `card.e2e_change` → `E2eChangeRequired` → `cards.e2e_changes` + thread message → `brief.e2eChanges` → tester section |
| A builder net E2E change is still refused with `builder_edited_e2e` and never merged as builder work | Guard rule unchanged, now with `paths`; routed paths are restored to their shift-start content and committed, so the net diff is zero (C3) |
| Only violation + paths match → moves on with an automatic entry; owner not asked | Supervisor routing (§4): the handoff is accepted and goes through pre-review and review to Test |
| Unmatched paths, or another violation → unchanged refusal | `violations.length === 1` gate; `decideE2eRoute` is all-or-nothing; new files are excluded; HEAD moved → original refusal |
| The tester's report gives each entry's result with commit or why, plus the spec result | `TestEvidence.e2eChanges` + runner check (§4) + server thread lines (§2) |
| `tester_edited_non_e2e` unchanged | `guard.ts:648-656` and `effectiveWritableGlobs` are not touched |
| Existing suites pass unchanged; new routing tests | Guard output shape is additive; tests listed below |
| Docs and help updated | §7 |

## Tests for the builder

Run unit tests only, one file at a time, with a hang limit.

The suites below must pass **unchanged**:

- `apps/runner/test/builder-e2e-base.test.ts`
- `tester-guard.test.ts`
- `guard.test.ts`
- `handoff-checks.test.ts`
- `supervisor.test.ts`

New tests:

1. **`apps/runner/test/e2e-change-route.test.ts`** (pure `decideE2eRoute`):
   - The GWP-57 requirements text names `e2e/combined/specs/d-quiet.spec.ts`: `route: true`, with the change text taken
     from that line.
   - `path:62` in a review comment matches.
   - A basename-only match routes when the basename is unique and is refused when it is ambiguous.
   - A path not named anywhere gives `route: false` with that path in `unmatched`.
   - With one path named and one not, nothing routes.
   - A path covered by an existing entry creates no new entry.
2. **`apps/runner/test/guard-e2e-paths.test.ts`**: `builder_edited_e2e` carries `paths` (all of them, not just 10).
   `restoreOwnPaths` restores to the shift-start content and keeps an earlier tester edit (the `builder-e2e-base` setup).
   After the restore, `runGuard` is clean.
3. **`apps/runner/test/supervisor-e2e-route.test.ts`** (harness of `supervisor.test.ts`):
   - Only `builder_edited_e2e` with matching paths: the handoff is accepted; a `comment` `shift.report` with
     `e2eChanges` is sent before the terminal report; the builder's other commit stays; the spec equals its start
     content; a restore commit exists; no guard violation is recorded.
   - Unmatched paths: rejected as today.
   - With `wrong_branch` (or any other violation) as well: rejected as today.
   - A new spec file: rejected.
   - A tester outside the globs: still `tester_edited_non_e2e`.
4. **Tester report check:**
   - A missing entry result is rejected.
   - A made entry without a commit touching the paths is rejected.
   - A made entry with a commit is accepted, with `commit` filled in.
   - A not-made entry with a reason is accepted.
5. **Shared** (`packages/shared`): the schemas; `renderE2eChanges` for the tester and builder sections (org-text
   wrapped); CLI parsing of `aom e2e-change` and the `--e2e-change-*` flags (`apps/runner/test/aom-cli*.test.ts`).
6. **Server** (unit level, as the existing card-group and brief tests are run):
   - The RPC refuses a builder or tester, a path outside the globs, and more than the cap.
   - Projections append, deduplicate and resolve.
   - A comment with `e2eChanges` creates `refused_builder_handoff` entries.
   - The brief carries `e2eChanges` at test and build.
   - `TestPassed` with results appends `E2eChangeResolved`.

DB-backed server tests may need the test database: name any you could not run in the handoff.

## UAT note

GWP-57's own edit has already landed on the working branch (commit 38baf657, "Drop the removed allowDocker policy key
from the quiet-approvals spec"). As the test plan says, use an equivalent dead-key removal in a throwaway spec on a test
card. Browser E2E has been blocked in tester shifts (no Playwright Chromium; see the ledger), so the spec run on UAT may
need the owner's workstation.

## Risks and traps

- **GWP-70 (same group) edits `runGuard` and the head-moved check in `guard.ts`.** `restoreOwnPaths` must use the same
  "HEAD left the shift's history" predicate as `discardOutOfScope`. If GWP-70 lands first, use its rewrite-aware
  version, so that a sign-off rewrite does not make routing fall back to refusal. Keep the guard edits in this card
  small (the `paths` field and the extracted helper), so the two cards merge cleanly.
- **Fail closed everywhere.** Any doubt (restore kept a path, HEAD moved, re-guard not clean) returns the original
  refusal. Routing never widens what a builder may hand off.
- **Forgery.** Routed entries only come from the `shift.report` envelope on a runner-composed comment. The runner
  ignores any `source` an agent sends to `card.e2e_change`, and the server ignores `source` in RPC params.
- **Untrusted text.** Entry texts come from agents and card fields. Render them inside org-text blocks in prompts, never
  as instructions.
- **Owner-approval lapse** on a tester commit when Docs is skipped (see Findings). The card still reaches done after
  one more approval. Suggested as a follow-up.
- **Size.** This touches shared, runner, server, web and docs (well over 200 lines). The card is already marked large.
