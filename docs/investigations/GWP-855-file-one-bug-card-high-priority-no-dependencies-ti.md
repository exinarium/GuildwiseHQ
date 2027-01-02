# GWP-855: Saving an environment spins forever while the computer waits for an approval

Owner's reference: 226. Target branch: development.

## 1. The question

Project > Environments > Add an environment, step 3, Save sends `recipe.write` to the computer that keeps the project
files. The runner always holds that command for a local yes (`ALWAYS_HELD` in `apps/runner/src/policy/gate.ts`), and
approving is refused until the first-time questions are done (`approvals.ts` line ~408, `SETUP_PENDING_NOTE`). The dialog
knows nothing of the hold: Save is disabled and spins with no text. What must the server tell the page, who may see it,
and how do the dialog, the page and the environment card show it, reusing the existing hold parts?

## 2. Findings

### 2.1 Why it spins

`apps/web/src/components/environments/EnvironmentDialog.tsx:868`

```ts
saving={publish.isPending || addTarget.isPending || (!!published && !written && !failed)}
```

`written` / `failed` come from `SetupStateDto.publish` (`status: 'pending' | 'written' | 'failed'`,
`packages/shared/src/setup/deploy-api.ts:101`). A held command keeps `status: 'pending'`, so `saving` stays true. The
page-level callout `setup-publish-pending` in `apps/web/src/pages/ProjectEnvironments.tsx:411` has the same flaw: a
spinner and "The computer is writing the steps..." for as long as the hold lasts.

### 2.2 What the server already knows

| Fact | Where |
|---|---|
| Publish command id, status, error | `delivery_setup_drafts.last_publish` (projection `projections/delivery.ts:100-117`), read in `getSetupState` (`apps/server/src/delivery/setup.ts:173-257`) |
| Command delivery | `runner_commands.status` `pending` (not delivered) / `sent` (+ `sent_at`) / `done` / `failed`; `expires_at` = publish + 1 h (`RECIPE_WRITE_TTL_MS`) |
| The hold | `workstation_holds` row with `command_id` = the save's command id, `held_at`, `expires_at` (24 h), `closed_at`, `close_reason` (`gone`, `denied_from_desk`, `expired`, `workstation_removed`), `approve_command` (runner-rendered, grammar-checked), `desk_item_id` (`syncWorkstationHolds`, `commands/workstation-holds.ts:172`) |
| First-time questions open | the runner reports a local step `{ kind: 'setup', command }` in `approvals.held` (`runner.ts:2041`), kept on the live connection as `conn.localSteps` (`runner-gateway/handlers.ts:2085`). Not on the held item itself. |
| Connected | `ctx.services.runners.isOnline(wsId)` |
| Refusal / expiry on the computer | the runner answers the held command with `command.result ok:false` and the reason `denied on the computer` or `not approved on the computer within 24 hours` (`approvals.ts tick()`, `runner.ts refuseHeld` line ~7007) → `applyWriteResult` → `last_publish.status = 'failed'` |

Two existing defects found on the way, both in scope because they break R2:

1. `getSetupState` turns a publish that is `pending` for more than one hour into `failed: "The computer did not pick this
   up in time. Save again."` (`setup.ts:252`). A held write is normally older than an hour when the person approves it;
   the page then says "failed" and stops polling, although the approval still writes the files.
2. While a publish is pending, `draftIsPublished` hides the draft (`setup.ts:186`), so a brand-new environment is not on
   the page until it is written. The only place that can show the waiting state after the dialog closes is the page-level
   publish callout. After a refusal or expiry the publish is `failed`, the draft comes back, and the environment card
   exists again (state `draft`). That is where "Save again" goes.

### 2.3 Who may see a computer's holds (the rule to reuse)

Every existing hold view gives details only to the computer's owner (`workstations.user_id = viewer`):

- Desk item: `addresseeUserId: ws.userId` (`syncWorkstationHolds`).
- Card page: `waitingOnWorkstations` (`queries/cards.ts:280`) gives `deskItemId` only when `r.user_id === userId`
  (`mine`); others read "Its owner decides there."
- Approvals page and Deny relay: `ownWorkstation` / `relayHeldDeny` (`w.user_id !== user.id` → not found).

So: **hold details go only to the owner of that computer.** No new permission model.

### 2.4 Existing hold parts to reuse

- `LocalCommand` (`apps/web/src/components/LocalCommand.tsx`): mono box + `CopyButton`, grammar-checked; takes a
  `sentence` prop (needed: its default `held` sentence says "workstation").
- `RunnerCommand` / `runnerCommandString` / `useWorkstationCli` (`components/workstations/RunnerCommand.tsx`) over
  `runnerCommandText` (`packages/shared/src/security/runner-command.ts`): builds `<cli> <sub>` from what that computer
  reported, or the placeholder with `RUNNER_COMMAND_HELP` (no copy).
- Card page callout (`CardDetail.tsx:530`): `Callout tone="warning" role="status"`, "Waiting for approval on <b>name</b>
  (offline)", links "Open approvals page" (`/settings/computers/<id>/approvals`) and "Desk item" (`/desk#desk-item-<id>`).
- Desk item (`WorkstationHoldDeskItem.tsx`): offline callout, `LocalCommand` for the approve command.

### 2.5 The other Environments steps (R5)

| Step | What it sends | Can a computer hold it? | Shown today while held | Decision |
|---|---|---|---|---|
| Save (Add / Edit environment, step 3) | `recipe.write` | always | Save disabled, endless spinner | **Change** (main fix) |
| Page callout "Saving to the project's files" | same publish | always | spinner "The computer is writing the steps..." | **Change**: same notice |
| Try it without changing anything | `deploy.exec` with `dryRun` | yes, unless pinned (`gateDeploy`), always while setup is pending | button spinner only during the POST, then the toast "Tried: nothing was changed" (untrue) and nothing about the hold; dry runs are left out of `updating` | **Change**: card notice (2.5a) |
| Update now / Release / Try again | `deploy.exec` | yes, unless pinned | chip "Updating", "An update is running now." with no end | **Change**: card notice |
| Go back to an earlier version (`RollbackSheet`) | `deploy.exec` (trigger rollback) | yes, unless pinned | sheet closes; card as "Updating" | **Change**: covered by the same card notice |
| Approve (`env-approve`) | nothing to a computer (server records the Owner's approval) | no | n/a | no change |
| Add a place (`AddServerDialog`: ssh hosts look, connect) | `deploy.probe`, `deploy.connect*` | no (not in `ALWAYS_HELD`, no gate) | `flow.loading` spinner | no change (not a hold). A computer that is offline makes it spin too: backlog suggestion |
| Look at a computer (place choice, Check again, health check) | `deploy.probe` | no | `flow.loading` spinner | no change, same backlog note |
| Choose a computer (`ChooseComputerDialog`) | nothing (server patch) | no | n/a | no change |

2.5a: a held `deploy.exec` is found by `workstation_holds.command_id = runner_commands.id` where
`runner_commands.type = 'deploy.exec'` and `payload->>'runId'` is one of the environment's `queued` / `running` runs
(dry runs included).

### 2.6 apps/runner

No behaviour change is needed: it already holds `recipe.write` and reports the hold, the setup step and the refusal.
One pure refactor is recommended (2.7, option B): the two refusal reasons become shared constants so the server can
recognise them without copying strings.

## 3. Options compared

**Where the hold state travels**

| Option | For | Against |
|---|---|---|
| A. New endpoint `GET .../delivery/setup/publish/:commandId/wait` polled by the dialog | isolated | a second poll, and the page callout and env card would need it too; closing the dialog loses the id |
| **B. Extend `SetupStateDto.publish` with `wait`, and `EnvironmentStatusDto` with `computerWait`** | the dialog, the page callout and the env card already read these and already poll them (3 s while pending); survives closing the dialog; one server helper feeds both | the setup state query grows by one or two small queries |
| C. Live channel (socket event on hold sync) | instant | hold sync emits Desk events in org scope, not project events; a new invalidation path for a gain of at most 3 s |

**Recommendation: B.**

**Where the one-minute "no answer" is decided**

Server (from `runner_commands.sent_at`, or the publish time when it was never claimed, with the server clock). The page
only shows it. A web timer would drift with the browser clock and be lost on close. The MSW mock computes the same rule
from `Date.now()`, so the web test still drives it with fake timers.

**How refused / expired are recognised**

| Option | For | Against |
|---|---|---|
| A. Only the hold row's `close_reason` | no strings | a refusal typed on the computer closes the row as `gone`, the same as an approval |
| **B. `close_reason` first (`denied_from_desk` → refused, `expired` → expired), then the runner's reason (shared constants `HELD_DENIED_REASON`, `HELD_EXPIRED_REASON`)** | exact in every path | the runner imports the two constants (same strings, no behaviour change) |

**Recommendation: B.**

## 4. Design

### 4.1 Shared (`packages/shared`)

`packages/shared/src/api/workstation-holds.ts` (next to `WorkstationHoldDto`, so the hold types stay in one place):

```ts
/** A command a computer was sent, as the page shows it while it waits (Environments: the save, a try, an update). */
export const COMPUTER_WAIT_STATES = [
  'sending',       // sent, not answered, under a minute
  'held',          // the computer holds it for an approval
  'writing',       // the hold closed (approved there), the answer is on its way
  'not_connected', // the computer is not connected and holds nothing for it
  'no_answer',     // connected, no hold, no answer for a minute
  'refused',       // refused on the computer or from the Desk
  'expired',       // the approval ran out (24 h)
] as const;
export const NO_ANSWER_AFTER_MS = 60_000;

export const ComputerWaitDtoSchema = z.object({
  state: z.enum(COMPUTER_WAIT_STATES),
  /** When the command was sent (or queued, when it never was). */
  since: IsoTime,
  /** Only for the owner of that computer (the rule of every hold view); null for everyone else. */
  computer: z
    .object({
      workstationId: z.uuid(),
      name: z.string(),
      online: z.boolean(),
      holdId: z.string().nullable(),
      /** `setup`: the first-time questions on that computer are not finished; approving waits for them. */
      reason: z.enum(['setup']).nullable(),
      /** `<cli> approve <id>` as the runner rendered it (fallback when the computer's command is not known). */
      approveCommand: z.string().nullable(),
      deskItemId: z.uuid().nullable(),
      expiresAt: IsoTime.nullable(),
    })
    .nullable(),
});
export type ComputerWaitDto = z.infer<typeof ComputerWaitDtoSchema>;
```

- `deploy-api.ts`: `PublishStatusDtoSchema` gets `wait: ComputerWaitDtoSchema.nullable().optional()`. `status` keeps its
  three values: `pending` for sending / held / writing / not_connected / no_answer, `failed` for refused / expired (with a
  plain `error`). Older readers keep working.
- `delivery/environments.ts`: `EnvironmentStatusDto` gets `computerWait: ComputerWaitDtoSchema.extend({ what: z.enum(['update', 'try', 'rollback']) }).nullable().optional()`
  (only `held` / `writing` are filled there).
- `security/local-steps.ts`: `HELD_DENIED_REASON = 'denied on the computer'`, `HELD_EXPIRED_REASON = 'not approved on the computer within 24 hours'`.
  `apps/runner/src/policy/approvals.ts` `tick()` uses them (strings unchanged).

### 4.2 Server (`apps/server`)

`apps/server/src/commands/workstation-holds.ts`:

```ts
/** The rule of every hold view (Desk, card page, approvals page): only the computer's owner sees what it holds. */
export const maySeeComputerHolds = (viewerId: string | null | undefined, ownerId: string): boolean =>
  !!viewerId && viewerId === ownerId;

/** The newest hold of each command (open first), with what the page may show; details only for the computer's owner. */
export async function holdsForCommands(
  ctx: Ctx,
  viewerId: string | null,
  commandIds: string[],
): Promise<Map<string, { open: boolean; closeReason: string | null; computer: ComputerWaitDto['computer'] }>>;
```

SQL: `SELECT DISTINCT ON (h.command_id) h.*, w.name, w.user_id FROM workstation_holds h JOIN workstations w ON w.id = h.workstation_id WHERE h.command_id = ANY($1) ORDER BY h.command_id, (h.closed_at IS NULL) DESC, h.held_at DESC`.
`reason: 'setup'` when `ctx.services.runners.get(wsId)?.localSteps?.some((s) => s.kind === 'setup')`. `online` from
`runners.isOnline`. `approveCommand` only when `localCommandOk`. When `maySeeComputerHolds` is false, `computer: null`.

`apps/server/src/delivery/setup.ts`, `getSetupState` (`user` is in scope): for `lp` read the `runner_commands` row
(`status, sent_at, workstation_id, created_at`) and `holdsForCommands(ctx, user.id, [lp.commandId])`, then:

| Condition (in order) | `status` | `wait.state` |
|---|---|---|
| `lp.status === 'written'` | written | null |
| `lp.status === 'failed'` and (hold `close_reason = 'denied_from_desk'` or `error === HELD_DENIED_REASON`) | failed | refused, `error` = plain text |
| `lp.status === 'failed'` and (hold `close_reason = 'expired'` or `error === HELD_EXPIRED_REASON`) | failed | expired |
| other `failed` | failed | null (as today) |
| pending, open hold | pending | held (the 1 h "did not pick up in time" rule is skipped) |
| pending, hold closed `expired` | failed | expired (the server reaper ran out first) |
| pending, hold closed `gone` | pending | writing |
| pending, workstation not online | pending | not_connected |
| pending, online, no hold ever, `now - (sent_at ?? lp.at) >= NO_ANSWER_AFTER_MS` | pending | no_answer |
| pending, older than 1 h, no open hold | failed | as today ("did not pick this up in time") |
| pending otherwise | pending | sending |

`computer` for not_connected / no_answer: the same owner-only object (name and online, no hold fields) from the command's
`workstation_id`; null for others.

`apps/server/src/delivery/environments.ts`: `buildStatus` viewer gets `userId?: string` (passed by
`environmentsStatus`; the live-rows caller passes none, so no details there). For each environment, the newest open hold
whose `runner_commands.type = 'deploy.exec'` and `payload->>'runId'` is one of the env's `queued` / `running` runs (dry
runs included) fills `computerWait` (`what`: `try` for `dry_run`, `rollback` for `trigger = 'rollback'`, else `update`).
Keep `state = 'updating'`; the card changes its sentence when `computerWait` is set.

No migration, no new event, no new route.

### 4.3 Web (`apps/web`)

1. **`apps/web/src/components/ComputerWaitNotice.tsx`** (next to `WorkstationHoldDeskItem.tsx`; one component for the
   dialog, the page callout and the env card). Built only from existing parts: `Callout` (warning for held / not
   connected / no answer, danger for refused / expired, the card page style), `LocalCommand` with an explicit `sentence`,
   `RunnerCommand` for an unknown command, and the card page links. Commands: `runnerCommandText(useWorkstationCli(wsId)?.localAuthority, 'setup')`
   and `... 'approve <holdId>'` (holdId must match `HELD_ID_RE`); when the computer's command is not known, use
   `computer.approveCommand` in `LocalCommand`, else `RunnerCommand` (placeholder + help, no copy). Props: `wait`,
   `subject` ("The steps", "This try", "This update"), `onSaveAgain?`, `onClose?`, `testId`.
   Texts (plain words, "computer" only):
   - held, owner: title "Waiting for your approval on {name}". "{subject} are ready. {name} writes them only after you approve there. Nothing is written until then."
     With `reason: 'setup'`: "First finish the first-time questions on {name}: approving waits for them." then the setup command ("On {name}, run this once in a terminal:"), then "Then approve it on {name}:" and the approve command.
     Without a reason: the approve command with "On {name}, paste this into a terminal. It shows exactly what will be written and asks you once more."
     Offline: "{name} is offline. It still waits there, and this updates when it connects again."
     Links: "Open approvals page", "Desk item" (when `deskItemId`).
     "You can close this window. The environment shows as saved here once it is approved."
   - held, not owner: "Waiting for an approval on the computer that keeps the project files. Its owner approves it there. You can close this window."
   - writing: spinner with text "Approved. Saving the files..."
   - not_connected: "{name | The computer that keeps the project files} is not connected, so nothing was written. Connect it, then save again."
   - no_answer: "{name | The computer} has not answered for a minute. Nothing was written yet. Check that it is on and connected, then save again."
   - refused: "The save was refused on {name | the computer}. Nothing was written." + Save again.
   - expired: "The approval on {name | the computer} ran out after 24 hours. Nothing was written." + Save again.
   Test ids: `<testId>` with `data-state`, `<testId>-reason`, `<testId>-setup-command`, `<testId>-approve-command`,
   `<testId>-desk`, `<testId>-approvals`, `<testId>-offline`, `<testId>-save-again`.

2. **`EnvironmentDialog.tsx`**: `const wait = pub?.commandId === published ? pub.wait : null;`
   `saving = publish.isPending || addTarget.isPending || (!!published && !written && !failed && (!wait || wait.state === 'sending' || wait.state === 'writing'))`.
   Pass `wait` to `EnvReview`; it renders `ComputerWaitNotice` (testId `env-save-wait`) above the footer when `wait` is set
   and not `sending`. Save is enabled for not_connected / no_answer / refused / expired (it sends a new save: the existing
   supersede in `publishSetup` cancels the old pending write). Held: Save stays off with the reason line
   "Save is off while {name | the computer} waits for an approval." (no spinner). `failed` text for refused / expired comes
   from the notice, not from `review-failed` (avoid two messages).

3. **`ProjectEnvironments.tsx`** page callouts: `setup-publish-pending` keeps the spinner only for `sending` / `writing` /
   no `wait`; for held / not_connected / no_answer it renders `ComputerWaitNotice` (testId `setup-publish-wait`);
   `setup-publish-failed` for refused / expired renders the notice with "Save again" (whole draft).
   `ProjectWhereItRuns.tsx` renders the same dialog; check it needs nothing else (it has no publish callout today).

4. **`EnvironmentCard.tsx`**:
   - `draft === true` and `s.publish?.wait?.state` is refused / expired: a line `env-save-<state>-<env>` and a
     "Save again" button `env-save-again-<env>` (next to "Review and save").
   - `status.computerWait` set: show `ComputerWaitNotice` (testId `env-computer-wait-<env>`, subject by `what`) instead of
     "An update is running now." For a held try, also keep the `tried` message but change the toast after the POST from
     "Tried: nothing was changed" to "Sent to the computer: nothing is changed" (it was untrue for a held try).

5. **`apps/web/src/api/queries/deploy-setup.ts`**:
   - `useSaveAgain(projectId)`: `preview.mutateAsync({ setup: s.draft.setup })`, then `publish.mutateAsync({ setup, setupHash: preview.hash, onlyEnv? })`.
     Files chosen for removal in the dialog are not repeated (they are not in the draft); say so in a comment.
   - `useSetupState` `refetchInterval`: 3 s while `publish.status === 'pending'` and the wait is not `held`; 10 s while
     `held` (a hold can last hours). The dialog keeps `waiting = true`.
   - `apps/web/src/api/queries/environments.ts`: refetch env status every 5 s while any `computerWait` is set.

6. **MSW** `apps/web/src/mocks/handlers-deploy-setup.ts`: publish answers `pending` with a `wait` that the mock moves
   through states (a small state switch the tests set), and computes `no_answer` from `Date.now() - since >= 60_000`.

### 4.4 E2E (tester; builders do not edit specs)

`e2e/tests/deploy-setup.spec.ts`:
- Setup: `ownerSetupBeforeStart(HOME, { setupDone: true })` after `pairRunner(...)` and `addRepoRoot(...)`, before
  `startRunner(...)` (the pattern of `devops.spec.ts:127`, `test-loop.spec.ts:137`). Without it, approving is refused.
- The Save test (line 203): after `review-save`, expect `env-save-wait` with `data-state="held"` containing "Office PC"
  and the approve command; find the hold with
  `SELECT hold_id FROM workstation_holds WHERE command_id = (SELECT last_publish->>'commandId' FROM delivery_setup_drafts WHERE project_id=$1) AND closed_at IS NULL`,
  call `approveHeld(HOME, holdId)`, then expect `review-saved`.
- The try, update and rollback steps send `deploy.exec`, which the runner also holds unless it is pinned: if a hold appears
  for those commands, approve it the same way (`runner_commands.payload->>'runId'`). The spec has never passed with
  today's policy, so expect to find them.
- `ownerSetupBeforeStart` and `approveHeld` refuse inside an agent session (`assertOwnerTerminal`); the full spec must run
  from an owner terminal.

## 5. Risks

- **Large change** across shared, server, web and e2e (estimate 500 to 700 lines with tests).
- **Polling cost** while a hold lasts hours: 10 s while held, 3 s otherwise.
- **Leak of hold details**: the owner check must apply to every field of `computer`, including not_connected /
  no_answer. Server tests cover both viewers.
- **Stale publish**: a "Save again" after not_connected / no_answer supersedes the old write on the server, but a
  computer that already holds the old one still shows it. Approving the old hold later writes the older files and the
  server ignores the answer (`last_publish->>'commandId'` mismatch). This is how it works today; a follow-up could refuse
  superseded holds. Out of scope (approval rules stay as they are).
- **Group overlap with GWP-833** (Computers area wording, same `RunnerCommand` / hold parts): keep the new texts in
  `ComputerWaitNotice` and do not rename existing test ids.
- `HELD_*_REASON` refactor touches `apps/runner/src/policy/approvals.ts` (import only). Run the runner `approvals` tests.

## 6. Acceptance criteria → design

| Criterion | Design |
|---|---|
| Held save shows a notice with computer, approval wording, runner command + copy | 4.3.1 / 4.3.2 `ComputerWaitNotice` with `runnerCommandText` + `LocalCommand` |
| Reason (first-time questions) shown; Desk link | 4.2 `reason: 'setup'` from `conn.localSteps`; `deskItemId` link |
| Reuses the hold parts, no parallel design | 2.4 / 4.3.1: Callout + LocalCommand + RunnerCommand + card page links only |
| Close while held; saved without reload | dialog is closable; state lives on the server (`publish.wait`), page polls; the 1 h rule no longer fails a held save (4.2) |
| Refused / expired on the dialog and the env card, Save again sends a new save | 4.2 mapping; 4.3.2, 4.3.4, `useSaveAgain` |
| Not connected / no answer in one minute | 4.2 `not_connected`, `no_answer` with `NO_ANSWER_AFTER_MS`; Save enabled |
| Hold details only for those who may see the computer's holds; server test | `maySeeComputerHolds` + `holdsForCommands`; tests in 7 |
| Web tests: held, setup reason, refused, expired, not connected, written after hold | 7 |
| Other steps checked | 2.5 table; computerWait on the env card |
| "computer" wording | 4.3.1 texts; `LocalCommand` gets an explicit `sentence` |
| e2e setup + held save check | 4.4 |

## 7. Tests

Server (`apps/server/test/workstation-holds.test.ts`, `delivery-setup.test.ts`):
- the owner of the computer gets `wait.state = 'held'` with name, holdId, approveCommand, deskItemId; another project
  owner gets `held` with `computer: null`;
- `reason: 'setup'` when the connection reported a `setup` local step;
- refused (Desk deny `denied_from_desk`, and a `HELD_DENIED_REASON` result), expired (reaper, and a `HELD_EXPIRED_REASON` result);
- a held publish older than one hour stays `pending` / `held`; one with no hold still fails as before;
- not_connected (offline), no_answer (clock + 61 s, sent, no hold), sending (under a minute);
- `buildStatus` `computerWait` for a held deploy run, only with the owner's `userId`.

Web (`apps/web/src/test/deploy-setup.test.tsx`, a new `env-save-wait.test.tsx`):
held (name, command, copy, Desk link, Save off without a spinner), held with `reason: 'setup'`, refused (dialog + env card
Save again → a new publish call), expired (same), not connected, no answer after one minute (fake timers + MSW),
closed while held then written (page shows the environment as saved, no reload), env card held update.

Runner: existing `approvals` tests pass unchanged.

E2E: 4.4, run from an owner terminal.
