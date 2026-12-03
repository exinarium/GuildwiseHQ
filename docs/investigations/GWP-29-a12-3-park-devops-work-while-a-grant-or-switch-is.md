# A12.3 Park DevOps work while a grant or switch is missing: one Desk item instead of a rejected shift every 40 s

## Question

While a DevOps grant or switch is missing, the runner rejects a DevOps shift about every 40 s (881 in 10 hours on
2026-12-01). Each rejection leaves only a log line. The card asks for these things:

- The refusal reaches the server once, naming what is missing.
- The work is parked, not cancelled.
- There is exactly one Desk item per missing grant or switch, saying where to fix it.
- The item resolves and the work resumes by itself once the grant or switch is back.
- Repeats create nothing new.

The card names three cases: the DevOps grant, the server switch "Writable paths outside the agent sandbox", and a
missing folder grant.

## Relation to GWP-23 (same group `devops-park`)

GWP-23 (A20, now queued for build in the same group) already has a full design for the core of this card:
`docs/investigations/GWP-23-a20-while-a-devops-grant-or-switch-is-missing-park.md` on its branch. It covers:

- `GateDecision.blocked` and `DevopsRoute.refuse.blocked` in the runner (cause `grant` or `box`).
- `shift.rejected` with `reason: 'devops_blocked'` and a `devopsBlocked` field, behind the `devops-park:1` feature, with
  a text fallback for older runners.
- The runner's `devops.state` push (granted pairs, box state), with a backed-off probe as the safety net.
- A `devops_parks` projection table and the events `DevOpsWorkParked`, `DevOpsParkProbed` and `DevOpsWorkResumed`.
  Requests stay `queued` and keep their place.
- One `devops_parked` Desk item per park, with repeats counted. The `devops.grant` local-step notice is filtered so it is
  not a second item.
- A dispatcher park filter and probe in `devopsPass`.
- Resume from `devops.state` or from an accepted probe shift, which also resolves the Desk item.

**Decision: this card builds on GWP-23 and does not repeat it.** The two cards describe the same feature. Two
independent builds would create two Desk items for the same cause, which is the trap the planner named. GWP-29 is
recorded as **dependent on GWP-23**. The same builder works the group in order, and GWP-29 starts from merged GWP-23
code. This report designs only what GWP-29 adds on top. Nothing in GWP-23's design is changed.

## Findings: what GWP-23 does not cover

Code read: `apps/runner/src/runner.ts` (`startShiftGated` :3290–3363, `holdOutside` :3615), `policy/devops-route.ts`,
`policy/gate.ts` (`narrowAccess`, `beyondCeiling` :237), `policy/approvals.ts` (`needStep`, `satisfied` :71),
`apps/server/src/commands/devops.ts` (switch-blocked approvals :1103–1212, `resumeBlockedDevopsIn` :653),
`desk-port.ts`, `commands/desk-coalesce.ts`, `commands/workstation-notices.ts` (`syncLocalStepNotices` :339),
`apps/web/src/pages/Desk.tsx` (`DevopsSwitchBlock` :1257), and `packages/shared/src/devops/index.ts`.

### F1. The runner never refuses a whole shift for "Writable paths" or a folder

`routeDevopsShift` refuses only for a missing grant (`gateDevopsShift`) and for a box that is broken on this machine
(`boxBroken`). GWP-23 covers both. The two other cases the card names reach the owner in other ways.

**Server switches (`allowInstall`, `allowDocker`, `allowedPaths` = "Writable paths outside the agent sandbox").**
1. The shift runs.
2. The agent's guard refuses a command.
3. The agent reports `aom devops-approval --blocked-by <switch>`.
4. The server sets that request to `needs_approval` with `approval.blockedBy` and raises a Desk item (`devops.ts`
   :1121–1211).
5. When the switch goes on, `resumeBlockedDevopsIn` re-queues the request and closes the item.

The request is already parked correctly, and there is no 40 s loop. **The defect: there is one Desk item per request,
not per switch.** Two clone requests blocked by "Writable paths" for the same folder give two items naming the same
switch. A third queued request still runs a shift, reaches the same wall and adds a third item. This breaks AC3 and AC4.

**Folder grant (the local ceiling, "Extra folders a Desk click may give DevOps").**
1. `startShiftGated` computes `beyondCeiling(...)`.
2. For every request it raises a local step under the key **`devops.ceiling:<requestId>`** (runner.ts:3303).
3. `approvals.held` → `syncLocalStepNotices` turns each step into its own Desk notice (`local_step:<ws>:devops.ceiling:<requestId>`).
4. `satisfied()` has no rule for `devops.ceiling`, so the step stays for 24 h (`LOCAL_STEP_TTL_MS`) even after the owner
   raised the ceiling.

**The defects:** one item per request instead of per folder, and no automatic resolve. The request itself runs narrowed,
without the folder. That is today's intended behaviour, and the ceiling is the owner's local decision.

### F2. Desk building blocks

- `raiseDeskItem` (`desk-port.ts:38`) has no `subjectKey`. `raiseOrCoalesce` (`desk-coalesce.ts:58`) has a subject key
  and repeat counting, but no addressee. GWP-23 adds an optional `addresseeUserId` to `CoalescedItem`; reuse it.
- `closeDeskItemIn` closes only an open item. Closing an item twice is a no-op, so a shared item is safe to close.
- The Desk shows `xN` for `repeatCount > 1` (`Desk.tsx:487`).
- Local-step notices are reconciled by key: a step that is no longer listed closes its notice.

### F3. GWP-23 has no web part

The `devops_parked` item would show only as plain title and body with a generic Acknowledge. The card asks for a Desk
item component and a test for it.

## Options compared

### Switch items: one per switch

| Option | Verdict |
|---|---|
| S1. Keep one item per request | fails AC3/AC4 |
| S2. Park all queued requests of the workstation while a switch is off | wrong: the server cannot know which requests need the switch until they run; it would stop unrelated work |
| S3. One item per (workstation, switch, folder); the item drops "Allow once" when shared | removes the only answer when "Always" is refused (home folder, credential store, `alwaysRefusal`) |
| **S4. One item per (workstation, switch, folder). The first request is the item's primary and keeps today's buttons. Later requests attach (repeat counted). The switch or "Always" resumes all of them. "Allow once" or a rejection of the primary hands the item to the next waiting request** | **chosen**: every existing answer keeps its exact meaning (REVIEW B1: "Allow once" shows one command in full), and the owner sees one item |

### Folder grant: one per folder

| Option | Verdict |
|---|---|
| F-a. Server-side dedup of the `devops.ceiling:<requestId>` notices | the key is per request; the server would have to parse summaries |
| **F-b. Runner keys the step by what is beyond the ceiling (`devops.ceiling:folder:<hash>`, `devops.ceiling:docker`), with `satisfied()` re-checking the current ceiling** | **chosen**: small and local. The existing reconcile then gives one notice per folder and closes it when the ceiling covers the folder |

## Design (on top of merged GWP-23)

### 1. Shared vocabulary (`packages/shared/src/devops/park.ts`, exported from `devops/index.ts`)

There is one list of "what is missing" for runner, server and web, plus where each is fixed:

```ts
export const DEVOPS_MISSING = ['grant', 'box', 'allowInstall', 'allowDocker', 'allowedPaths', 'ceiling_folder', 'ceiling_docker'] as const;
export type DevopsMissing = (typeof DEVOPS_MISSING)[number];
/** Where the owner fixes it; the Desk shows the matching action. Never an action that grants anything by itself. */
export type DevopsFixPlace = 'terminal' | 'workstations_page' | 'approvals_page';
export const DEVOPS_FIX_PLACE: Readonly<Record<DevopsMissing, DevopsFixPlace>> = {
  grant: 'terminal',            // `<cli> devops grant <org> --agent <agent>` (same text as the installer and the local step)
  box: 'terminal',              // fix X, then `<cli> setup`
  allowInstall: 'workstations_page', allowDocker: 'workstations_page', allowedPaths: 'workstations_page',
  ceiling_folder: 'approvals_page', ceiling_docker: 'approvals_page',   // Approvals on this computer, "The most DevOps may get"
};
```

Rules:
- GWP-23's `DEVOPS_BLOCK_CAUSES` (`grant`, `box`) are a subset of `DEVOPS_MISSING`. Keep GWP-23's wire field as it is.
- `DESK_SUBKIND` (`src/testing/index.ts`) already gets `devopsParked` from GWP-23. Add nothing else there.
- The switch items keep subkind `devops`, and the ceiling notices keep `workstation_local_step`.

### 2. Server: one Desk item per (workstation, switch, folder)

`apps/server/src/commands/devops.ts`, in the switch-blocked branch (:1121).

**Subject key.** `devops_switch:<wsId>:<sw>:<folderKey>`.
- For `allowedPaths`, `folderKey` is the normalised `alwaysPath ?? grantFolder`. If neither is present, it is the
  request id: such an item cannot be shared, because its only answer is "Allow once" for that command.
- For the other switches, `folderKey` is `-`.
- If the key would be longer than about 200 characters, hash the folder: the first 16 hex characters of its sha256.

**Raise or attach.** Replace the `raiseDeskItem` call with a small helper `raiseSwitchItem(ctx, tx, …)`:
- If no open item has this key, it raises the item exactly as today (same title, body, data, `routeToUserId` and pinned
  flag) and sets `subjectKey`. Give `DeskItemRequest` an optional `subjectKey`, which goes into `DeskItemCreated`, or
  use `raiseOrCoalesce` with GWP-23's `addresseeUserId`.
- If an open item has this key, it appends `DeskItemRepeated` on that item and returns its id. The request's
  `DevOpsApprovalNeeded` carries that `deskItemId`.
- The thread message on an attached request says: "Waits for "<label>" on <ws>, like <n> other request(s); one Desk
  item covers them all." No new item is raised.

**Turning the switch on, or "Always allow".** `resumeBlockedDevopsIn` already re-queues every request whose switch is
now on. Closing the shared item for each request is a no-op after the first close (F2). Leave it unchanged, except
that the close note counts the resumed requests once.

**"Allow once" or a rejection of the primary.** `resolveDevopsApproval` and the Desk resolve path in `commands/desk.ts`
both reach it. Then:
- Call a new `handOverSwitchItem(ctx, tx, deskItemId)`.
- It finds the other requests where `status='needs_approval'`, `approval->>'deskItemId' = <id>` and
  `approval->>'resolution' IS NULL`.
- If any exist, it raises a fresh item for the oldest of them, with that request's own exact command, `alwaysPath` and
  buttons. It links the rest to the new item with the new event
  `DevOpsApprovalItemMoved { requestId, deskItemId }` (`events/devops.ts`). The projection in `projections/devops.ts`
  sets `approval.deskItemId`.
- The answered request's own outcome is unchanged.

**Leaving the shared item.** Any other path that closes a request's item must not close a shared item while other
requests still wait on it. This covers a cancel (GWP-32 is coming), a request that fails, or a removed workstation.
Route those paths through `releaseSwitchItem(ctx, tx, requestId)`:
- It closes the item only when no other request is linked.
- Otherwise it hands the item over if the leaving request was the primary.

Grep for `closeDeskItemIn(` with `approval.deskItemId` in `commands/devops.ts`, `dispatcher/reaper.ts`, and the
workstation retire and org removal paths.

**Web, small change.** On a `devops` switch item with `repeatCount > 1`, `DevopsSwitchBlock` adds one line: "<n − 1>
more request(s) wait for the same switch. Turning it on (or Always allow) lets all of them go on. Allow once applies to
the command above only."

### 3. Runner: one ceiling step per missing folder, resolved automatically

`apps/runner/src/runner.ts` :3301–3313:

```ts
for (const b of beyondCeilingItems(policy, msg.devops.access, this.ceilingFolderOk))   // [{kind:'docker'} | {kind:'folder', path}]
  this.approvals.needStep({
    key: b.kind === 'docker' ? 'devops.ceiling:docker' : `devops.ceiling:folder:${sha256hex(b.path).slice(0, 16)}`,
    kind: 'devops.ceiling',
    summary: b.kind === 'docker' ? 'DevOps asked for Docker, above the limit set on this computer'
                                 : `DevOps asked for the folder ${b.path}, above the limit set on this computer`,
    verb: 'setup',
    args: b.kind === 'docker' ? ['docker'] : ['folder', b.path],
    shiftId: msg.shiftId,
  });
```

Details:
- **`policy/gate.ts`.** Add `beyondCeilingItems`, which returns structured items. `beyondCeiling` keeps its string
  output and becomes a mapping over `beyondCeilingItems`, so the existing log line and tests stay the same.
- **`policy/approvals.ts`.** `satisfied()` gets a `devops.ceiling` case.
  - `['docker']` is satisfied when `p.ceiling.docker` is true.
  - `['folder', path]` is satisfied when the injected `deps.ceilingCovers?.(path, p)` returns true. Wire that dependency
    from the runner to `(path, p) => this.ceilingFolderOk(path, p.ceiling.mountRoots)`. `satisfied` stays pure;
    `checkFolder` touches the file system, which is why it is injected.
  - Without the dependency, the case returns false, which is today's behaviour.
- **Request ids.** The step no longer carries the request id. Nothing reads it: the server shows the summary and
  command only.
- **Effect on the server, with no server change.** `syncLocalStepNotices` gives one notice per folder per workstation
  (`local_step:<ws>:devops.ceiling:folder:<hash>`). A second request for the same folder replaces the step under the same
  key, so no new item appears. Raising the ceiling on the approvals page makes the next `listSteps()` drop the step, and
  the 2 s tick's `approvals.held` reconcile closes the notice.
- **No change to what runs.** The request still runs narrowed, as today. Nothing is granted, and the sealed policy format
  is untouched.

### 4. Web: the `devops_parked` Desk item (`apps/web`)

**New component** `src/components/desk/DevopsParkedBlock.tsx`, rendered in `Desk.tsx` beside `DevopsSwitchBlock` for
`item.subkind === DESK_SUBKIND.devopsParked`. GWP-23 raises this item.

**Item data.** In `parkOnRejection`, GWP-23 puts these fields into `data`. Add them if GWP-23's build left any out:

```ts
{ workstationId, workstationName, cause /* 'grant' | 'box' */, missing, command? /* localCommandOk */, fixPlace, parkedCount }
```

**What it shows.**
- The plain sentence `missing`.
- The fix:
  - `terminal` → `<LocalCommand command kind={cause === 'grant' ? 'devops.grant' : 'setup'} />`, rendered only when
    `localCommandOk(command)`.
  - `workstations_page` → a link to `/workstations?open=<id>`.
  - `approvals_page` → the sentence "Open Approvals on this computer, 'The most DevOps may get'".
- "<parkedCount> DevOps request(s) wait; they go on by themselves within about a minute after the fix. Nothing is
  cancelled."

**Buttons.** No approve button: only the owner's local action fixes it. The generic button reads "Hide" in place of
"Acknowledge". Hiding the item does not resume anything and does not raise it again while the park lasts (GWP-23 rule).
Keep the component free of approval actions, so that GWP-31 (passkey approvals from the Desk) can add its own action
later without a clash.

**Grant command text.** It is the one GWP-23 builds with
`localCommand(runnerCli(policy), 'devops grant', [orgId, '--agent', agentId])`, the same as the local step and the
installer (GWP-30).

### 5. Docs

- **`docs/USER-GUIDE.md` §4.5 (the desk):** a paragraph "When DevOps cannot work on a workstation" covering:
  - the parked item for a missing grant (command) or a box that cannot start (fix, then `setup`);
  - the switch item (one per switch and folder; "Allow once" applies to the shown command only; the switch or "Always"
    lets all waiting requests go on);
  - the folder-limit notice (approvals page);
  - all of them resolve by themselves, and nothing is cancelled.
- **`docs/USER-GUIDE.md` §3.4c:** add a pointer to that paragraph.
- **`docs/RUNNER.md` "DevOps boxes" → the "local ceiling" bullet:** one `devops.ceiling` step per missing folder (or
  Docker), dropped once the ceiling covers it.
- **`docs/RUNNER.md` approvals table:** a line on the park, the `devops.state` push and the probe backoff, if GWP-23 did
  not already document them.

## Acceptance criteria → design

| AC | Where |
|---|---|
| Grant revoked → one Desk item naming the grant and how to give it; no shift every 40 s | GWP-23 (park, probe backoff, `devops_parked` item, local-step notice filtered) + §4 component with the grant command |
| Restoring resumes the parked work and resolves the item | GWP-23 (`devops.state` / accepted probe → `DevOpsWorkResumed`, item resolved) |
| A missing switch or folder grant → its own single item naming it | §2: one item per (ws, switch, folder), repeat counted, hand-over; §3: one notice per ceiling folder, auto-closed |
| Two different missing things → one item each; same reason repeated → no new item | different keys: park (ws, org, agent, cause) / `devops_switch:<ws>:<sw>:<folder>` / `devops.ceiling:folder:<hash>`; the same key coalesces |
| Tests: park, dedup, resume, resolve | GWP-23 tests + the tests below |

## Tests (unit only; no integration or E2E)

**Server** (`apps/server/test/devops-blocked-switch.test.ts`, extended):
- Two requests on W blocked by `allowedPaths` for the same `alwaysPath` give one open item with `repeat_count` 2, and both
  requests have the same `approval.deskItemId`. A different folder gives a second item. `allowInstall` gives a third.
- Turning the switch on (`resumeBlockedDevopsIn`) re-queues both, closes the item once and raises no new item.
- "Allow once" on the primary: the primary is approved, and a new item is raised for the second request with its own
  exact command (`DevOpsApprovalItemMoved`). Rejecting the primary does the same.
- An `allowedPaths` request with neither `alwaysPath` nor `grantFolder` is never shared.
- A cancelled or failed attached request leaves the shared item open, through `releaseSwitchItem`.

**Runner:**
- `policy-gate.test.ts`: `beyondCeilingItems` returns docker and folder items, and `beyondCeiling` output is unchanged.
- Approvals test:
  - Two `devops.ceiling` steps for the same folder from two requests give one step.
  - The step is dropped once `ceilingCovers` returns true.
  - A Docker step is dropped once `ceiling.docker` is true.
- Runner test: a refusal reports the missing grant name. GWP-23 adds this test; check that it exists.

**Web:**
- New `apps/web/src/test/desk-devops-parked.test.tsx`:
  - The grant item shows the copy command, the parked count and the "go on by themselves" text, with no approve button.
  - A box item shows the setup command.
  - An unsafe command is not rendered.
- `desk-devops-switch.test.tsx`: the "<n> more requests" line appears when `repeatCount > 1`.

**For the testers (not run by the builder):**
- `e2e/tests/devops.spec.ts`.
- UAT: revoke DevOps on a test workstation for 10 minutes, then check for one Desk item and no stream of rejected
  shifts. Re-grant it and check that the item closes and the work goes on.
- UAT: queue two clone requests with "Writable paths" off, then check for one item, and that turning the switch on runs
  both.

## Risks

- **Dependency on GWP-23.** If GWP-23's build changes names (event names, `parkOnRejection`, data fields), follow the
  merged code and not the names in this report. §4 needs only the item `data` fields listed there.
- **Hand-over completeness.** Every path that closes a request's switch item must go through `releaseSwitchItem`.
  Otherwise an attached request is left with a closed item and nobody sees it. Test the cancel and fail paths
  explicitly.
- **Overlap with GWP-32, GWP-33 and GWP-34** (the devops-hold group, also in `commands/devops.ts` and
  `dispatcher/devops.ts`). Keep the switch helpers in one small block. GWP-32's cancel should call `releaseSwitchItem`;
  add a note on that card when it is designed.
- **Older runners.** They keep the per-request `devops.ceiling:<requestId>` keys. Those notices still close after 24 h,
  as today. Nothing breaks.
- **Edge case, out of scope.** The server switch is on but the local ceiling is lower. The guard refuses, and the
  approval becomes an ordinary approval, because the server sees the switch as on. The ceiling notice (§3) explains it.
  This is a possible follow-up.
