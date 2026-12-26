# GWP-465: BA task, question and project chat shifts do not read the project's own vault

## Question

When a project has its own **local** vault and the shift runs on an Owner's or Admin's workstation that also holds the
organization vault, BA task shifts (spec-card scoping among them) and question shifts get only the organization vault.
Documents in the project's vault are invisible, and a spec-card task that depends on them fails (ENGA-1, 2026-12-22).
How do we give these shifts the same read set as card shifts, without changing where writes go and without breaking
older runners?

## Findings (read in code at base 9a07aeb36)

### Server

- `vaultForProject` (`apps/server/src/commands/vaults.ts:477`) returns **one** vault: git project vault, else the
  organization vault (when the workstation user is an Owner/Admin, or no user is given), else the project's local vault.
  On an Owner/Admin workstation with an organization vault, a local project vault is never returned. That order is the
  write target and stays unchanged (docs/design/project-graphs.md section 3).
- `vaultsForCard` (`vaults.ts:516`) returns `{ primary, all }`: `primary` is `vaultForProject`, `all` is primary first,
  then the organization vault (managers only), then the project's own vault (git first, else local), de-duplicated by
  id. Every query is keyed on the project id or the project's own `org_id`, so it cannot return another project's or
  another organization's vault. This is the read set card shifts use (`buildShiftStart`, `brief.ts:1011-1063`: `vault`
  = primary, `vaults` = all, `vaults` omitted when empty).
- `shiftVault` (`apps/server/src/runner-gateway/brief.ts:959`) wraps `vaultForProject` only. Callers:
  - `buildBaTaskShiftStart` (`ba-task-brief.ts:225`) — BA tasks: affected.
  - `buildQuestionShiftStart` (`question-brief.ts:140`) — questions: affected.
  - `ceo/pass.ts:135` — CEO shifts with a project: the same gap exists there (see "CEO" below); out of scope.
- `scopingPlan` (`apps/server/src/commands/spec-card.ts:138-165`) and the dispatcher pre-check
  (`apps/server/src/dispatcher/ba-tasks.ts:184`) use `vaultForProject` only as a **boolean** ("can a BA reach a vault?").
  For the same user, `vaultForProject(...) !== null` ⇔ `vaultsForCard(...).all.length > 0` (if primary is null there is
  no git vault, no own vault, and no organization vault for this user; if primary is non-null it is in `all`). So these
  checks pick the BA path correctly already; the vault was hidden only in what the shift start carried. No change is
  needed there; a test pins it (requirement 3).
- `vaultForConversation` (`vaults.ts:552`), used by `ChatRelay.sendChatStart` (`apps/server/src/chat/relay.ts:353`),
  calls `vaultForProject` for a project-scoped chat and sends **one** vault in `ChatContext.vault`. **Chats are affected**
  (requirement 5 confirmed by code reading): an Owner/Admin chat on ENGA gets the organization vault only. The existing
  test `apps/server/test/chat-vault.test.ts:40` even asserts that a project chat on a manager workstation reads the
  organization vault (it has no project vault there, so that assertion stays true after the fix).

### Protocol (packages/shared/src/protocol/runner.ts)

- `ShiftStart.vault` (`:2807`) and `ShiftStart.vaults` (`:2813`, `max(4)`, optional) exist on the one shift-start schema
  for every kind. No new shift-start field is needed.
- `ChatContextSchema` (`:858-880`) has only `vault: ChatVaultSchema.optional()`. There is no list field for chats.

### Runner

- `shiftVaultsOf` (`apps/runner/src/shifts/supervisor.ts:1156`) reads `vaults` **only for `kind: 'card'`**; question,
  BA task and CEO read `[vault]` even when a list is present (pinned by
  `apps/runner/test/card-vaults.test.ts:181-185`). So the planning note is right: a runner change is required; the
  server alone cannot fix this.
- Everything downstream already works on the list `shiftVaultsOf` returns: `readVaultContexts` (clone missing → skipped,
  duplicate id/dir → dropped), the "Folders you can read" section (`supervisor.ts:2686-2691`: rendered for `ba_task`
  and, via the last branch, for `question`), the sandbox `readDirs` (`:2804-2808`, `:3037-3041`), delegate read dirs,
  and the merge of standing orders / PROJECT.md (`withVaultContexts`).
- Writes from these shifts (`aom publish`, investigation record, transcripts: `supervisor.ts:5931-6090`) use `msg.vault`
  only. Keeping `vault` = primary keeps the write target unchanged.
- `cardScopedVaults` (`:1172`) narrows the organization vault to the card's project folder only for card shifts. Today
  a BA/question shift on a manager workstation already gets the whole organization vault (it is their single vault),
  so leaving it unscoped is no change in access.
- The readable folder for a vault is labelled `the knowledge vault "project"` or `"organization"` from the vault kind
  (`supervisor.ts:2579-2583`, `packages/shared/src/prompt/readable.ts:27`). That is the wording card shifts use; once
  both vaults travel, BA task and question briefs name which folder is the project's own (requirement 4) with no text
  change.
- Chats: `apps/runner/src/chat/chat.ts:1527-1592` reads only `msg.context.vault` with `readVaultContext`.

### CEO

`ceo/pass.ts:135` calls `shiftVault(ctx, agent, projectId)` when the CEO shift has a project, so it has the same gap.
Per requirement 7 it is left unchanged here; a follow-up is put on the backlog.

## Options

1. **Change `vaultForProject` to prefer the local project vault.** Rejected: changes the write target (explicitly
   forbidden; the organization vault keeps knowledge it already holds).
2. **Send the full read set in `vault` (the single field).** Impossible: one field, and it is the write target.
3. **Reuse the card-shift form: `vault` = primary (unchanged), `vaults` = `vaultsForCard().all` for BA task and question
   shifts; make the runner read `vaults` for those kinds.** No new shift-start field, no second access check, an older
   runner ignores `vaults` for these kinds and behaves exactly as today. **Recommended.**
4. For chats: add a `vaults` list to `ChatContext` mirroring the shift-start field (same name, same meaning, `vault`
   unchanged), filled from the same helper. A chat has no list field today, so this is the minimum protocol addition;
   it is optional and ignored by older runners. **Recommended** (requirement 5: chats are affected).

## Recommendation and design

### 1. Server: one shared read-set helper (`apps/server/src/runner-gateway/brief.ts`)

Add next to `shiftVault` (leave `shiftVault` itself as is, the CEO keeps calling it):

```ts
/**
 * The vaults a question or BA task shift of `projectId` reads (read-only) on the agent's workstation: the same set a card
 * shift of the project gets (`vaultsForCard`). `vault` stays the one vault writes go to (`vaultForProject`), so a runner
 * that reads only `vault` behaves as before; `vaults` is absent when there is none.
 */
export async function shiftVaults(
  ctx: Ctx,
  agent: { workstation_id?: string | null },
  projectId: string,
): Promise<{ vault: ShiftVault | null; vaults?: ShiftVault[] }> {
  const ws = agent.workstation_id
    ? await one(ctx.pool, 'SELECT user_id FROM workstations WHERE id=$1', [agent.workstation_id])
    : undefined;
  if (!ws) return { vault: null };
  const { primary, all } = await vaultsForCard(ctx.pool, projectId, ws.user_id);
  const out = (v: CardVault) => ({ vaultId: v.id, kind: v.kind, folder: v.folder });
  return { vault: primary ? out(primary) : null, ...(all.length ? { vaults: all.map(out) } : {}) };
}
```

`vault` is then byte-for-byte what `shiftVault` returns today (same workstation lookup, `primary` is
`vaultForProject`). Optionally `buildShiftStart` can use the same mapping; not required.

### 2. Server: use it in the two shift starts

- `ba-task-brief.ts:225`: replace `vault: await shiftVault(ctx, agent, project.id),` with
  `...(await shiftVaults(ctx, agent, project.id)),`.
- `question-brief.ts:140`: the same with `base.project.id`. Update the comment above it ("like a card shift").
- `ceo/pass.ts`: no change.
- `spec-card.ts` `scopingPlan` and `dispatcher/ba-tasks.ts:184`: no change (equivalence above). Add a one-line comment
  at `spec-card.ts:157` that this is only a reachability check and the shift reads the full set (`shiftVaults`), so a
  later reader does not "fix" it by picking a vault there.

### 3. Runner: read the list for question and BA task shifts (`apps/runner/src/shifts/supervisor.ts:1156`)

```ts
export function shiftVaultsOf(msg: { kind?: string; vault?: ShiftVault | null; vaults?: ShiftVault[] }): ShiftVault[] {
  if (msg.kind === 'card' || msg.kind === 'question' || msg.kind === 'ba_task')
    return msg.vaults?.length ? msg.vaults : msg.vault ? [msg.vault] : [];
  return msg.kind === 'ceo' && msg.vault ? [msg.vault] : [];
}
```

Update the doc comment there and at `:2574-2575`. Keep `cardScopedVaults` card-only (no access change; see findings).
Nothing else in the runner changes for shifts: folders, sandbox, standing orders and writes already follow the list /
`vault`.

### 4. Chats (requirement 5: affected)

- `packages/shared/src/protocol/runner.ts` `ChatContextSchema`: add
  `vaults: z.array(ChatVaultSchema).max(4).optional()` with a comment mirroring `ShiftStart.vaults` ("every vault the
  chat may read, read-only; `vault` stays the first; absent from an older server: the runner reads `[vault]`").
- `apps/server/src/commands/vaults.ts`: add `vaultsForConversation(db, scope)` returning
  `{ primary, all }` in `ChatVault` form: same guards as `vaultForConversation` (workstation exists, project belongs to
  `scope.orgId`); for a project scope `all` = `vaultsForCard(db, projectId, ws.user_id).all`; for no project
  `all = primary ? [primary] : []`. Implement `vaultForConversation` as `(await vaultsForConversation(...)).primary`
  so its result is unchanged and there is one access check.
- `apps/server/src/chat/relay.ts:353`: call `vaultsForConversation`; send `vault` = primary (as today) and
  `vaults` = all when `all.length > 1` (or whenever non-empty; either is fine, the runner falls back).
- `apps/runner/src/chat/chat.ts:1527-1592`: build the list
  `msg.context.vaults?.length ? msg.context.vaults : msg.context.vault ? [msg.context.vault] : []`, read it with
  `readVaultContexts` (widen its parameter to `ReadonlyArray<ShiftVault | ChatVault>`; `readVaultContext` already
  accepts both), make one `ReadableFolder` per context (name from its `kind`), and pass the vault note as the merged
  standing orders + first PROJECT.md (`withVaultContexts` logic) or `{ missing: true }` when the list is non-empty but
  no clone was found. Devops chats still read none.

### 5. Docs

`docs/ARCHITECTURE.md:2055`: replace "Question, BA task, CEO and chat shifts still read one vault." with: question and
BA task shifts and project chats read the same set (`vaults`), `vault` stays the write target; CEO shifts still read
one vault; the organization vault is narrowed to the project folder only for card shifts.

## Data model / API

No schema or migration. Protocol: shift start unchanged (existing `vaults` now also filled for `question` and
`ba_task`); `ChatContext.vaults` added (optional). No REST change.

## Risks

- **Older runner, new server**: reads `vault` only for these kinds → today's behaviour (AC 8).
- **New runner, older server**: no `vaults` → falls back to `[vault]`.
- **Organization vault unscoped for BA/question**: unchanged from today. If it should be narrowed like card shifts,
  that is a separate decision (BA batch intake and CEO-BA review may legitimately span projects).
- **Merge conflicts**: GWP-462 edits `brief.ts` near `buildShiftStart`; the new helper sits beside `shiftVault`, away
  from it. GWP-420 edits `ceo/pass.ts`, which this change does not touch.
- **PROJECT.md source**: with the organization vault first (manager workstation, no git vault), PROJECT.md comes from
  the organization vault's project folder if present, else the local vault's — the same rule card shifts follow.
- **Existing tests that change on purpose**: `apps/runner/test/card-vaults.test.ts:181-185` (question/ba_task now
  read the list; CEO still single). `apps/server/test/chat-vault.test.ts` keeps passing (no project vault there for the
  manager chat case; `shiftVault` untouched).

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Local project vault + Owner workstation with org vault: BA spec-card shift lists both | `shiftVaults` in `buildBaTaskShiftStart` + runner `shiftVaultsOf` |
| Same for a question shift | `shiftVaults` in `buildQuestionShiftStart` + runner |
| Git-only project: same set as `vaultsForCard`, no duplicates | `shiftVaults` returns `vaultsForCard().all` verbatim (already de-duplicated) |
| Non-manager: no org vault | `vaultsForCard` manager check (no second check) |
| No other project's / org's vault | `vaultsForCard` queries keyed on project id / its own org |
| Brief names the project's own vault folder | runner "Folders you can read" labels each vault "project" / "organization" (card-shift wording) |
| Writes unchanged | `vault` = `vaultForProject`; runner writes use `msg.vault`; `vaultForProject`, `decisions.ts` untouched |
| Single `vault` field unchanged, old runner works | `vault` computed exactly as `shiftVault`; list only in `vaults` |
| Chats: finding recorded; if affected, both vaults | affected (code reading); `ChatContext.vaults` + `vaultsForConversation` + runner chat |
| Automated tests in apps/server | see test plan |

## Test plan for the builder

Server (`apps/server/test`, new file e.g. `shift-read-vaults.test.ts`, setup like `card-vaults.test.ts`: world with
`AOM_PROJECT_GRAPHS: 'false'`, `DELETE FROM vaults` per test, vaults registered through `POST /api/vaults`; for a
**local** project vault see how `project-vault-ensure.test.ts` / `local-vault-capability.test.ts` register one, or insert
a `storage='local'` row the same way those tests read it):

1. Local project vault + org vault, owner workstation: `buildBaTaskShiftStart` for a spec-card task → `vault` = org
   vault (= `vaultForProject`), `vaults` ids = [org, local]. (Call `shiftVaults` directly for the unit, plus one
   end-to-end start through the BA task pass if the helpers allow.)
2. Same setup, `buildQuestionShiftStart` → same.
3. Member (non-manager) workstation (`addMember` helper): `vaults` = [project vault], no org vault; `vault` = project
   vault.
4. Git project vault + org vault: `vaults` equals `vaultsForCard(...).all` mapped; same id never twice.
5. A second project with its own vault and a stranger organization (`chat-vault.test.ts:66` pattern): neither appears.
6. `scopingPlan` in setup 1 with a BA hired → `{ role: 'ba', vaultRequired: true }` (requirement 3 pinned).
7. `decisions.ts` / `vaultForProject(db, projectId, null)` result unchanged in setup 1 (write target).
8. Chats: in setup 1, `vaultsForConversation` (and a `chat.start` through the fake runner) carries `vault` = org vault
   and `vaults` = [org, local]; non-manager gets only the project vault; no-project chat unchanged.
9. No vault at all: `vault: null`, no `vaults` key.

Runner (`apps/runner/test/card-vaults.test.ts`): change the `shiftVaultsOf` case so `question` and `ba_task` return the
list (and fall back to `[vault]` without it), `ceo` stays single, `devops` none. Add a supervisor-level case like the
card ones above it: a `ba_task` start with `vaults: [ORG, PRJ]` lists both under "Folders you can read" with
`"organization"` and `"project"` and both in the sandbox read dirs. A chat case in the runner chat tests: `vaults` with
two entries → two readable vault folders.

Manual (devbox): recreate the ENGA case and run the BA spec-card shift; the instructions list the project vault and the
doc is readable.

## Follow-ups (not in this card)

- CEO shifts with a project read one vault (`ceo/pass.ts:135`); same gap. Suggested on the backlog.
