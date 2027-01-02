# Ada: policy reset after a take-back, park and next-batch in decision memory, project vault in CEO shifts

Three small fixes for the CEO agent, delivered together (target branch `development`). Base read: `fbadafd62`.

## Questions

1. **R1.** The owner takes back the working-branch hand-over and then clicks "Reset to defaults" on the Authority tab.
   The reset was refused with 409 `delegation_unconfirmed`. What does the code do today, and what is left to fix?
2. **R2.** Backlog triage records a decision memory for its `drop` and `release_now` verdicts but not for `park` and
   `next_batch`. How do we record those in the same shape, and how can the owner correct or undo them?
3. **R3.** On a workstation with an organization vault, a CEO shift reads only one vault, so it never sees the
   project's own (local) vault. How do we add it read-only, using the pattern the card, question and BA shifts already
   use?

## Summary

| Item | State on the base | Work on this card |
| --- | --- | --- |
| R1 | **Already fixed** by `af39b228a` (GWP-356, 2026-12-20): server, route, web dialog and tests are all in. Nothing on the current base returns the 409 for a reset. | No product change. Add one regression test for the case the GWP-356 tests do not cover (take-back with a non-default involvement level). Record that R1 is verified. |
| R2 | `park` and `next_batch` never reach the engine, so no `ceo_memories` row is written. Corrections, undo and lessons can only find a decision through `ceo_actions`. | Write the decision memory in the triage transaction. Let a correction name a decision memory (`decisionId`). Define "undo" of a park or next-batch verdict as "the owner keeps the item open". |
| R3 | The server sends a CEO shift only `vault` (`shiftVault`). The runner's `shiftVaultsOf` keeps `[vault]` for `ceo` and ignores `vaults`. | The server sends `shiftVaults(...)`, like the question and BA shifts. The runner treats `ceo` like `question`. Protocol unchanged (the `vaults` field already exists). |

---

## R1: policy reset after the working branch was taken back

### Findings

- `apps/server/src/ceo/commands.ts:235` `resetCeoPolicy` calls `updateCeoPolicy(... { note: 'reset to defaults',
  confirmDelegation: opts.confirmDelegation !== false })`. The reset confirms the delegations the defaults restore
  unless the caller sends an explicit `false`.
- `apps/server/src/routes/ceo.ts:126-145` `POST /api/ceo/policy/reset` accepts a missing body
  (`ResetCeoPolicyRequestSchema.nullish()`). It passes `{ confirmDelegation: false }` only when the body says so.
- `apps/web/src/api/queries/ceo.ts:117` `useResetCeoPolicy` posts `{ confirmDelegation: true }`.
- `apps/web/src/components/ceo/AuthorityTab.tsx:122-123` computes
  `restored = defaults.delegated.filter(k => !saved.delegated.includes(k))` from the **saved** policy. The reset
  dialog (`:357-380`, testid `ceo-reset-delegations`) then says "This also delegates to the CEO:" and lists each key's
  `OWNER_RESERVED_LABEL` ("Choosing which branch a repository works on ...") with its risk sentence.
- The event `CeoPolicyChanged` carries `confirmedDelegation` (`packages/shared/src/events/ceo.ts:98`).
- Tests: `apps/server/test/ceo-policy-reset.test.ts` covers take-back + reset with no body and with `true`, a
  following edit, a normal reset, an explicit `false` that keeps the 409, Admin 403, atomicity, PUT still needing the
  confirmation, and `no_ceo`. `apps/web/src/test/ceo-authority.test.tsx` covers the dialog list and the single POST
  with `{ confirmDelegation: true }`. I ran the web file on the base: **12/12 pass**. The server file needs Postgres
  and was not run in this shift.
- I also checked the paths that came after GWP-356 and could raise a 409 again:
  - The reset keeps the stored involvement block (`commands.ts:242-244`), so `involvementLoosening(before, after)` is
    empty and `involvement_unconfirmed` cannot fire.
  - The reset never *adds* an involvement-driven delegation: `applyInvolvement` changes only the effective policy,
    not the stored `delegated`.
  - The take-back is the Authority tab's `withDelegation(d, 'working_branch', false)` saved by a plain PUT. Nothing
    else stores a take-back. `data-migrations/ceo-working-branch.ts` runs once and never re-adds the key.
- **Conclusion.** The backlog item was filed before `af39b228a` landed. On the current base the reset succeeds after
  a take-back, the stored policy equals the defaults (involvement block kept), `working_branch` is delegated again, and
  the dialog said so beforehand. This is exactly GWP-356 section 1, so the note and the code agree.

### Decision (as GWP-356 section 1)

A reset hands the working branch back to Ada (the default policy delegates it). The dialog names it whenever the saved
policy lacks it. A reset where the branch was never taken back shows no list and keeps working as before.

### Design for R1

No product code change. Builder:

1. Run `apps/server/test/ceo-policy-reset.test.ts` and `apps/web/src/test/ceo-authority.test.tsx` and confirm they
   pass.
2. Add one server test to `ceo-policy-reset.test.ts`: the owner sets the involvement level to `check_ins` (PUT with an
   involvement block and `confirmDelegation: true`, or the involvement route), takes back the working branch, then
   resets with no body. Expect 200, `delegated` containing `working_branch`, the involvement block unchanged, and
   `confirmedDelegation: ['working_branch']` on the last event. This covers the newest interaction, from GWP-418, which
   the GWP-356 tests predate.
3. Name these tests in the handoff as the R1 acceptance tests. The "fails without the fix" proof is commit
   `af39b228a`: its tests fail on `af39b228a^`.

Coordination: GWP-525 also edits `AuthorityTab.tsx`. Keep the `ceo-reset-delegations` block and its text as they are.

---

## R2: park and next-batch verdicts in Ada's decision memory

### Findings

- `apps/server/src/ceo/backlog-triage.ts:424`: when the gate says `act`, `park` and `next_batch` get
  `{ ...base, state: 'acted' }` and only a `BacklogItemTriaged` event (`:432`). `drop` and `release_now` go through
  `carry()` (`:308-352`) → `actAsAda` → `runAction`. On success the engine writes the audit row and the decision memory
  in one transaction (`engine.ts:706-736`, `recordDecisionIn`).
- The shape of the existing entries, from `recordDecisionIn` (`decision-memory.ts:90-128`):

  | Field | drop | release_now |
  | --- | --- | --- |
  | `kind` / `source` | `decision` / `ceo_decision` | same |
  | `class` | `backlog.manage` | `card.create_via_ba` |
  | text | `Backlog: Drop a backlog item. Subject: PRJ: <title>. Why: Backlog triage: <reason>` | `...: Send PRJ: <title> to the BA. ...` |
  | `quote` | `Backlog triage: <reason>` | same |
  | `subject_kind` / `subject_id` | `backlog_item` / item id | same |
  | `situation` | `backlog.manage\|backlog_item:<id>` (default) | `card.create_via_ba\|backlog_item:<id>` |
  | `action_id`, `source_ref` | action id, `action:<id>` | same |
  | `involvement_level` | `involvementOf(storedPolicy ?? policy).level` | same |

- Consumers:
  - The brief and owner context (`decisionsBriefSection`, also used for the chat's first context), `showDecision`
    (`aom ceo show decision <item id>`) and `listMemories({ kind: 'decision' })` read `ceo_memories` by `kind`,
    `subject_id`, `refs` and recency. **None of them needs an `action_id`**: `lineOf` prints `decision:<id8>` when
    there is none. A park entry therefore shows up with no change to these readers.
  - Corrections (`corrections.ts:96`), undo lessons (`learning.ts:180-192 onUndo`) and desk reviews
    (`review.ts:315`, `decisions.ts:371`) find the decision **only** through `decisionOfAction(actionId)`. A
    memory-only entry can never be linked today.
  - The engine guard `correctedSituation(cls, situation)` (`engine.ts:171-177`): once the owner corrects a decision, a
    later decision on the same class and situation is only recommended.
- Owner-facing surface: an acted park or next-batch verdict shows only as a badge on the Backlog page and as a line in
  the daily report. Neither has a Correct or Undo button. The owner corrects Ada in the chat, where Ada runs
  `aom ceo correction record [--action <id>] ... [--undo]` (`ipc.ts:211`, `gateway.ts:215`, `aom-cli.ts:1645`).

### Options

| Option | What | Verdict |
| --- | --- | --- |
| A. Turn park and next batch into engine actions (`actAsAda` with a no-op `backlog-park` action) | Gives a `ceo_actions` row, so corrections and undo work unchanged | **Rejected.** Every park would use the hourly action budget (default 30) and `maxActsPerPass`. A 60-item backlog would take hours, it adds audit and review rows, and it redesigns the triage flow, which the card forbids. |
| B. Memory only: `recordDecisionIn` in the triage transaction, no action | Same entry shape, no budget, the readers work as they are | Needed, but alone it cannot meet "correction or undo is recorded against them". |
| **C. B, plus corrections that can name a decision memory (`decisionId`), plus a defined undo** | Small, optional fields; reuses `about_memory_id`, the triage `owner_kept` state and the learning lesson | **Chosen.** |

### Design for R2

#### 1. Record (apps/server/src/ceo/backlog-triage.ts)

Add one helper and route both triage append sites through it: the retry loop (`:368`) and the new-verdict loop
(`:432`).

```ts
/** The verdict event and, for a park or next-batch verdict Ada acted on, her decision memory: one transaction. */
async function appendVerdict(ctx: Ctx, ceo: CeoState, run: TriageRunInput, item: { id: string; title: string },
                             level: InvolvementLevel, rec: Recorded): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append([triagedEvent(ctx, ceo, run, item.id, level, rec)], { tx });
    if (rec.state === 'acted' && (rec.verdict === 'park' || rec.verdict === 'next_batch') && ceo.agentId)
      await recordDecisionIn(ctx, tx, {
        orgId: run.orgId,
        ceoAgentId: ceo.agentId,
        cls: 'backlog.manage',
        what: rec.verdict === 'park' ? 'Park a backlog item' : 'Keep a backlog item for the next batch',
        reason: `Backlog triage: ${rec.reason}`,          // same prefix the drop / release-now actions get
        subjectKind: 'backlog_item',
        subjectId: item.id,
        subjectLabel: `${run.projectKey}: ${truncate(item.title, 80)}`,   // as actions5 prepare()
        situation: defaultSituation('backlog.manage', 'backlog_item', item.id),
        refs: [],
        level: involvementOf(ceo.storedPolicy ?? ceo.policy).level,     // as the engine
        sourceRef: triageDecisionRef(run.runKey, item.id),            // `triage:<runKey>:<itemId>`
      });
  });
}
```

- Put `triageDecisionRef(runKey, itemId)` and its parser `parseTriageDecisionRef(ref)` in `decision-memory.ts`. A run
  key contains colons (`release:<id>`, `sweep:<id>:<date>`), so parse with `/^triage:(.+):([0-9a-f-]{36})$/`.
- **Idempotent.** `recordDecisionIn` returns the existing row for the same `source_ref`, so a second pass and the
  retry loop never duplicate an entry.
- Class `backlog.manage` is the class the gate already uses for park and drop (`triageGate`, `triage.ts:314`). The
  situation equals the drop's, so after an owner correction of a park, Ada's later drop of the same item is only
  recommended. This is the existing `correctedSituation` guard, used the same way.
- Only `state === 'acted'` writes a memory, the same as drop and release now, where only an executed action does. A
  suggestion (Hands-on, `with_owner`, `suggested`) is not Ada's decision and writes none.
- The release-now case that ends as `next_batch` with `BA_TEXT` (no BA hired, `:346-347`) also gets the next-batch
  entry. The engine has already recorded the attempted send under its action. The new entry records the verdict that
  stuck.
- Existing data needs no migration.

#### 2. Corrections can name a decision (shared + server + runner)

- `packages/shared/src/api/ceo-front-door.ts` `CorrectCeoRequestSchema`: add
  `decisionId: z.uuid().optional()` ("A decision memory of Ada's this corrects (a decision with no action, such as a
  triage verdict)") and add it to the first `.refine`.
- `packages/shared/src/ceo/ipc.ts` `correction` rpc: add `decision: z.uuid().optional()` and update the doc comment.
- `packages/shared/src/events/ceo.ts` `CeoCorrected`: add `decisionId: Id.optional()` so the correction is on record
  against the decision even when "make it a rule" is unticked. This is the same pattern as `involvementDecisionId`.
- `apps/server/src/ceo/decision-memory.ts`: `decisionById(db, orgId, id)`, which returns the row (`kind='decision'`,
  status not forgotten).
- `apps/server/src/ceo/corrections.ts` `recordCorrection`:
  - If `req.decisionId` is set, load it with `decisionById` (404 `that decision was not found` when missing). If the
    memory has an `action_id` and `req.actionId` is absent, set `req.actionId = action_id`: a decision of an action
    behaves exactly as `--action`.
  - Set `about` to that memory (instead of `decisionOfAction`) when there is no action. The scope and `cls` come from
    the memory's `class`, so the scope is `class:backlog.manage`.
  - Set `decisionId` on the `CeoCorrected` payload.
  - Remedy `undo` with no action: allowed only when `parseTriageDecisionRef(memory.source_ref)` matches (see 3).
    Otherwise throw `badRequest('nothing_to_undo', 'this decision has no action to undo: record the rule only')`. This
    is the wording the involvement decisions already use. An Admin still cannot undo (the existing check).
- `apps/server/src/ceo/gateway.ts:219`: pass `...(rpc.decision ? { decisionId: rpc.decision } : {})`.
- `apps/runner/src/aom/aom-cli.ts:1645`: add `--decision <id>` to the `rpc` call and to the usage line at `:1196`.
- `apps/server/src/ceo/brief.ts:387`: add `[--decision <id>]` to the corrections line. Add one sentence: for a decision
  with no action (a triage park or next batch), take its id from `aom ceo show decision <item id>`. `showDecision`
  already prints `decision <memory id>`.
- Compatibility: every field is optional. An older server strips the unknown `decision` and records an unlinked
  correction, as it does today. An older runner never sends it.

#### 3. Undo of a park or next-batch verdict

A park or next batch changes nothing on the item, so there is nothing to reverse. The owner's undo means "this stays
open and is mine": the existing `owner_kept` triage state. `triageGate` already honours it for closing verdicts
(`ownerKept && closing → suggested`), which is what "Keep them open" on the triage question sets.

- `backlog-triage.ts`: export `keepTriagedItem(ctx, user, runKey, itemId): Promise<string>`.
  - It loads the verdict row. When `state = 'acted'`, the verdict is `park` or `next_batch` and the item is still
    open, it appends `ownerEvent(row, 'owner_kept', user.id)` and returns "Kept open: Ada will not park it again
    unless it changes."
  - Otherwise it returns "Not undone: <why>" (no longer open, already kept, or a later verdict).
- `learning.ts`: `onTriageUndo(ctx, orgId, userId, memory)` writes the same correction-candidate memory `onUndo`
  writes: `about` the decision, `source: 'owner_undo'`, `sourceRef` = the decision's `triage:` ref, `kind:
  'correction'`, cls `backlog.manage`.
- `corrections.ts`: after the correction commits (like the action undo), call `keepTriagedItem` and then
  `onTriageUndo`, and report the message as `remedyResult`.
- Out of scope: the Backlog badge still shows the verdict word for an `owner_kept` row (pre-existing for the "Keep
  them open" answer). A follow-up can change it.

Readers that need no change: `decisionsBriefSection`, `showDecision`, `listMemories`, `correctionsAbout` (it lists
corrections whose `about_memory_id` points at the park entry, so the line shows `CORRECTED ...`) and
`ageDecisionMemories`. Not touched: `review.ts` and `decisions.ts` (they serve desk items, which acted parks never
create).

Overlap: GWP-527 edits the corrections path and the Correct-this dialog. Keep the change in `recordCorrection` to the
few lines above so the merge stays mechanical. No web change is needed on this card.

---

## R3: the project vault in CEO shifts

### Findings

- Server: `apps/server/src/ceo/pass.ts:139` `const vault = projectId ? await shiftVault(ctx, agent, projectId) : null`.
  `projectId` is the carrier project (`ceo/carrier.ts`: the oldest active project of the organization).
  - `shiftVault` → `vaultForProject` returns **one** vault, in this order: the project's git vault, else the
    organization vault (manager workstation), else the project's local vault.
  - With an organization vault on the Owner's workstation, the project's local vault is never reached.
- Already in place for other shifts (commit `978eb1583`):
  - `shiftVaults(ctx, agent, projectId)` (`runner-gateway/brief.ts:1031`) returns
    `{ vault: primary, vaults?: all }` from `vaultsForCard`. Question and BA task shifts spread it.
  - `vault` stays the write target, and `vaults` is absent when empty.
- Protocol: `ShiftStartPayload.vaults` already exists (`packages/shared/src/protocol/runner.ts:2846`,
  `max(4)`), so no protocol or version change is needed.
- Runner: `apps/runner/src/shifts/supervisor.ts:1188-1196` `shiftVaultsOf` returns `msg.vaults` (falling back to
  `[vault]`) for card, question and BA task, but `[msg.vault]` for `ceo`.
  - Everything after that is generic for every kind:
    - `readVaultContexts` (`vaults/context.ts:101`) applies `readVaultContext`'s confinement (`confine`,
      `isSafeVaultFolder`, `isLocalVaultDir`) to each vault, de-duplicates and relabels standing orders.
    - `vaultReadFolder` turns each vault into a read-only folder: `readDirs`, Edit denied, secret files blocked.
    - `withVaultContexts` merges the vaults into the brief.
  - `cardScopedVaults` narrows only `card`, so a CEO shift keeps reading the organization vault whole, as today.
- Writes: Ada's vault writes go to `vault` (unchanged), so nothing gains write access.
- `apps/runner/test/card-vaults.test.ts:188` pins the old CEO behaviour and must change.
- `docs/ARCHITECTURE.md` 16.1 says "CEO shifts still read one vault."

### Design for R3

- `apps/server/src/ceo/pass.ts`: replace the `shiftVault` call with
  `const vaults = projectId ? await shiftVaults(ctx, agent, projectId) : { vault: null };`
  and in the payload replace `vault,` with `...vaults,`. Import `shiftVaults`. If `shiftVault` has no caller left
  outside tests, leave it in place: `shift-read-vaults.test.ts` imports it.
- `apps/runner/src/shifts/supervisor.ts` `shiftVaultsOf`: add `'ceo'` to the kinds that read `vaults`:
  `if (k === 'card' || k === 'question' || k === 'ba_task' || k === 'ceo') return msg.vaults?.length ? msg.vaults : msg.vault ? [msg.vault] : [];`.
  Update the doc comments at `:1184-1187` and `:2614-2615`.
- `docs/ARCHITECTURE.md` 16.1: change "CEO shifts still read one vault." to say that CEO shifts read the same set as a
  question shift of their carrier project.
- Compatibility:

  | Server | Runner | Result |
  | --- | --- | --- |
  | new | old | The runner ignores `vaults` for `ceo` and reads `[vault]`, as today. |
  | old | new | No `vaults` is sent; the runner falls back to `[vault]`. |

- Unchanged:
  - No project (`projectId` null): `{ vault: null }`, no `vaults`.
  - A project with no vault of its own: `vaults = [org]`, so the same single vault is read.
  - A workstation user who is not an Owner or Admin: no organization vault (the `vaultsForCard` rule).
  - A workstation with no clone of a vault: it is skipped (`readVaultContext` returns null).

Risk: Ada reads only the **carrier** project's vault, not every project's. That matches the backlog item ("the
project's own local vault"). Reading all projects' local vaults would be a separate design, outside this card.

---

## Acceptance criteria → design → tests

| # | Criterion | Design | Test (fails without the fix) |
| --- | --- | --- | --- |
| 1 | Reset after take-back succeeds, policy at defaults | Already in place (`af39b228a`) | `ceo-policy-reset.test.ts` existing 1-2 + new involvement-level case |
| 2 | Dialog names the hand-over; state after reset matches | `ceo-reset-delegations` list, working branch delegated after reset | `ceo-authority.test.tsx` (existing, passing) |
| 3 | Plain reset unchanged | Same path, nothing to confirm | `ceo-policy-reset.test.ts` "a normal reset" |
| 4 | Park → decision entry (item, verdict, reason), shaped like drop | `appendVerdict` + `recordDecisionIn` | new, see T1 |
| 5 | Next batch → entry shaped like release now | same | new, see T1 |
| 6 | Entries in the brief and owner context; correction or undo recorded against them | Readers unchanged; `decisionId` correction; `keepTriagedItem` undo | new, see T2-T4 |
| 7 | CEO shift reads org and project vault | `shiftVaults` in `pass.ts`; runner `shiftVaultsOf` | new, see T5-T6 |
| 8 | Project vault read-only, org vault unchanged | Generic read-only folders; `vault` (write target) unchanged | T5, T7 |
| 9 | No project or no own vault: as before | `{ vault: null }` / `vaults=[org]` | T5 |
| 10 | One failing-before test per fix | R1: `af39b228a` tests; R2: T1-T4; R3: T5-T7 | |

### Tests

Server (Postgres, vitest). Run only these files plus the touched ones; leave E2E to the tester.

- **T1** `apps/server/test/ceo-operator-backlog.test.ts`, at `check_ins` (use the setup of the existing "gives every
  open item one verdict" test):
  - After the run, each acted `park` and `next_batch` item has exactly one `ceo_memories` row with `kind='decision'`,
    `source='ceo_decision'`, `class='backlog.manage'`, `subject_kind='backlog_item'`, `subject_id=<item>`,
    `source_ref='triage:<runKey>:<item>'` and `action_id IS NULL`.
  - Its text contains "Park a backlog item" or "next batch" and the title. Its quote equals
    `Backlog triage: <reason>` from `backlog_triage_verdicts`.
  - Compare with the drop row of the same run: the same set of non-null columns apart from `action_id`.
  - A second pass adds no row. At Hands-on there is no row for park or next batch.
- **T2** `apps/server/test/ceo-decision-memory.test.ts`: the park entry appears in `decisionsBriefSection(ctx, org,
  { subjects: [{ kind: 'backlog_item', id }], maxLines: 20 })` and in `showDecision(ctx, org, itemId)`.
- **T3** Correction: `POST /api/ceo/corrections` with `{ decisionId, text, rule }` gives 200. The correction memory has
  `about_memory_id = <park entry>`, the `CeoCorrected` event has `decisionId`, and the brief line shows `CORRECTED`.
  - The gateway `correction` rpc with `decision` does the same, from an owner turn (`ceo-gateway.test.ts` pattern).
  - An unknown `decisionId` gives 404. `remedy: 'undo'` on a non-triage decision with no action gives 400
    `nothing_to_undo`.
- **T4** Undo: the correction with `remedy: 'undo'` on a park entry sets the verdict row to `owner_kept`, writes a
  `source='owner_undo'` memory `about` the entry, and makes the next triage run give that item `suggested` ("you kept
  it open"), not `acted`.

Server, R3: `apps/server/test/shift-read-vaults.test.ts`, or a new `ceo-shift-vaults.test.ts` with `connectRunner({
capabilities: ['ceo:1'] })`, `appoint` and `startCeoShift` from `helpers/ceo.ts`.

- **T5** With a local project vault and the organization vault on the Owner's workstation (the existing ENGA setup in
  `shift-read-vaults.test.ts`), the CEO `shift.start` has `vault` equal to `vaultForProject(...)` (unchanged) and
  `vaults` listing both ids.
  - Without a project vault, `vaults` is `[org]` (or absent) and `vault` is unchanged.
  - With no project at all, `vault` is null and there is no `vaults`.

Runner (unit):

- **T6** `apps/runner/test/card-vaults.test.ts`: replace "CEO keeps its single vault" with
  `shiftVaultsOf({ kind: 'ceo', vault: PRJ, vaults: [ORG, PRJ] })` → `[ORG, PRJ]` and the older-server fallback
  `{ kind: 'ceo', vault: ORG }` → `[ORG]`.
- **T7** Add a CEO case to the "both vaults are read-only folders" policy test: both dirs are in
  `additionalDirectories`, `Edit(...)` is denied, `.env`/`.pem` reads are denied, and both are in `denyWrite`, not
  `allowWrite`.

Then run the shared, server (the touched files), runner and web unit suites, plus typecheck and lint.

## Files to change

| File | Change |
| --- | --- |
| `apps/server/src/ceo/backlog-triage.ts` | `appendVerdict`, `keepTriagedItem` |
| `apps/server/src/ceo/decision-memory.ts` | `triageDecisionRef`, `parseTriageDecisionRef`, `decisionById` |
| `apps/server/src/ceo/corrections.ts` | `decisionId`, triage undo |
| `apps/server/src/ceo/learning.ts` | `onTriageUndo` |
| `apps/server/src/ceo/gateway.ts` | Pass `decision` through |
| `apps/server/src/ceo/brief.ts` | Prompt line |
| `apps/server/src/ceo/pass.ts` | `shiftVaults` |
| `packages/shared/src/api/ceo-front-door.ts` | Optional `decisionId` |
| `packages/shared/src/ceo/ipc.ts` | Optional `decision` |
| `packages/shared/src/events/ceo.ts` | Optional `decisionId` |
| `apps/runner/src/aom/aom-cli.ts` | `--decision` |
| `apps/runner/src/shifts/supervisor.ts` | `shiftVaultsOf` |
| `docs/ARCHITECTURE.md` | 16.1 |
| Tests | As listed above |

No migration and no web change. Roughly 150-250 changed lines, most of them tests.

## Risks

- **R2 undo semantics.** "Undo" of a park or next batch is defined here as "keep it open" (`owner_kept`). It changes
  no item state. It stops Ada from parking the item again until the item is edited.
- **R2 overlap with GWP-527** on `corrections.ts` and with GWP-479 on `backlog-triage.ts` (same group: build in group
  order and keep the edits local).
- **R3** widens what a CEO shift can read: one more read-only folder, confined the same way. Its write target is
  unchanged.
- **R1** has no new code. If a reviewer reproduces a 409 on a dev stack, check that the stack runs a server with
  `af39b228a` and a web bundle that posts `{ confirmDelegation: true }`. An old cached web bundle posts `{}`, which also
  works since the server confirms by default. Only an explicit `false` refuses.
