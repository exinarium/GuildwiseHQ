# GWP-83: shared DevOps switch item: repeat count, two DevOps engineers, Always through the Desk resolve

## The question

GWP-29 (A12.3) gave each (workstation, switch, folder) one shared Desk item. It left three gaps:

1. The item's `repeat_count`, which the Desk shows as "<n> more requests wait", never goes down when an attached request
   leaves.
2. Retiring a DevOps engineer can close a shared item that other requests still wait on.
3. Answering a shared item with **Always** records the outcome as `acknowledged` by the workstation's user. The generic
   Desk resolve cannot send Always at all.

A fourth point is a run, not a code change. `apps/runner/test/devops-ceiling-steps.test.ts` and
`apps/runner/test/quiet-approvals-runner.test.ts` have to run once outside the agent sandbox, with the result posted on
the card.

The model does not change: one shared item per (workstation, switch, folder), a primary request
(`data.requestId`), and the other requests attached through `approval.deskItemId`.

## Findings

### 1. Repeat count (apps/server)

- `DeskItemRepeated` (`packages/shared/src/events/desk.ts:139`) has `count: int min(2)`. Its projection
  (`projections/desk.ts:216`) runs `repeat_count = GREATEST(repeat_count, $2)`, so the count can only go up. It also
  sets `last_repeated_at`, and `projections/agent-ux.ts:89` wakes snoozes on it.
- Attach (`commands/devops.ts:1419`): `attachedTo = repeat_count + 1`. That is a delta on the stored count, not a count
  of the attached requests.
- Leave paths that keep the item open never touch the count:
  - `switchItemOnLeave` 'keep' branch (`devops.ts:979`), used by `cancelDevopsRequestIn`
    (`devops-cancel.ts:156`). That covers the web cancel, the local deny through `applyShiftRejected`
    (`shifts.ts:1478`) and the "not needed" report (`devops.ts:1291`).
  - `releaseSwitchItem` non-primary branch (`devops.ts:1003`), used by the environment-question withdraw
    (`env-questions.ts:278`).
- `handOverSwitchItem` (`devops.ts:952`) emits `DeskItemRepeated` with `waiting.length` for the *new* item only, and
  only when that is more than 1. That is right for the new item. The old item closes with the answer.
- The Desk text "<n> more requests wait" is not stored. The web works it out from `repeatCount`
  (`apps/web/src/pages/Desk.tsx:1441`, n = repeatCount − 1), and `queries/desk.ts:360` sends `repeatCount` only
  when it is more than 1. Title and body hold no count. So when the stored count is correct, the text is correct too,
  and the web needs no change.
- `devops-park.ts:161`, `desk-coalesce.ts` and `question-flow.ts:173` are other kinds of item (the `devops_parked`
  item, coalesced notices, repeated questions). They count *raises*, not attached requests. The constraints say to
  leave them unchanged, so they are out of scope.

### 2. Retiring a DevOps engineer (apps/server)

- `devopsRetireEvents` (`devops-retire.ts:153`) calls `failDevopsRequestEvents(requests, …)` **without**
  `keepSwitchItems`. That emits `DeskItemResolved` (acknowledged, system) for every request's `approval.deskItemId`,
  including a shared switch item that other requests still wait on. This is the defect. The comment at
  `devops-retire.ts:68` says "the caller releases it (releaseSwitchItem) instead", but no retire caller does.
- Callers: `workstation-retire.ts:358` (an unpaired workstation, only this org's engineers),
  `workstation-serving.ts:342` (serving off for one org), `workstations.ts:479/489` (unpair: all requests of the
  workstation, then the engineers) and `data-migrations/orphaned-devops.ts:62` (boot migration, no `ctx`).
- In today's flows, two engineers cannot share one item. A request belongs to its engineer's org
  (`projections/devops.ts:8`). `openItemForSubject` looks items up per org. `agents_one_devops` allows one active
  engineer per (org, workstation). So point 2 is mostly about the retire path skipping the leave logic. The unit test
  has to build the two-engineer state with SQL (see the test plan).
- A related hole that *can* happen today: `resumeBlockedDevopsIn` (`devops.ts:720`) closes the request's item for
  **each** resumed request. A paths request resumes only when *its own* `alwaysPath` is allowed (`devops.ts:740`), but
  the subject key folder is `alwaysPath ?? grantFolder`. A request that shares the folder through `grantFolder`, with no
  `alwaysPath`, can stay `needs_approval` on an item that a resumed neighbour already closed. The same "close only when
  nobody is left" rule fixes it.

### 3. Always (apps/server, packages/shared)

- `ResolveDeskItemRequestSchema` (`packages/shared/src/api/desk.ts:378`) has no scope. `closeItem`
  (`commands/desk.ts:415`) calls `resolveDevOpsApprovalIn(…, resolution, note)` without a scope, so the generic path can
  only answer "once". The web's Always button uses the dedicated route `POST /api/devops/requests/:id/resolve`
  (`Desk.tsx:1394`, `routes/devops.ts:56`).
- Even on the dedicated path, Always on a *shared* item records the wrong outcome. `resolveDevOpsApprovalIn` turns the
  switch on and calls `resumeBlockedDevopsIn(…, exceptRequestId)` (`devops.ts:1166`). For each *other* request on the
  item, that closes the same shared item with `'acknowledged'` by the **workstation user** (`devops.ts:759`).
  `resolveDevOpsApproval` then calls `closeDeskItemIn(…, 'approved')`, which does nothing because the item is already
  closed. The item ends as acknowledged by the workstation user, which is the reported symptom.
- On the generic path, `closeItem` appends a second `DeskItemResolved` without checking (`desk.ts:567`). The
  projection (`projections/desk.ts:255`) has no `status='open'` guard and overwrites the first one. So today the result
  depends on the path.
- `DeskResolution` is `approved | rejected | acknowledged | dismissed`. Always is an `approved` with scope `always`.
  `answer_option = 'approved'` is read elsewhere (`queries/interests.ts:348`, `ceo/detectors.ts:158`,
  `ceo/brief.ts:418`), so the resolution has to stay `approved`.
- Generic callers: `routes/desk.ts:128` (passes the request body, so it can carry a scope), `routes/ceo.ts:199` (only
  `ceo_recommendation` items, so it never reaches a DevOps item) and `push/desk-actions.ts:232` (approve or reject only,
  which means once). Only the Desk route needs the new field. The other two keep their meaning.

### 4. Runner suites

There is no code change. The tests need a real sandbox (bwrap and the policy files), which the agent sandbox cannot
nest. CI's "Runner tests" job runs them (see "Point 4" below).

## Options

| Option | Count | Verdict |
|---|---|---|
| A. Make `DeskItemRepeated` set the value (drop `GREATEST`, allow 1) | exact | changes the meaning of an existing event for every kind of item and on replay; `min(2)` would need a schema change on an old event |
| B. Keep +1/−1 on every path | drifts | ruled out by the constraints |
| **C. A new event `DeskItemRecounted {deskItemId, count ≥ 1}` that sets the count; one helper works the count out from the attached requests and emits `DeskItemRepeated` when it goes up (as today, wakes snoozes) or `DeskItemRecounted` when it goes down** | exact, derived | **chosen**: additive, replay-safe, other kinds untouched |

| Option | Retire | Verdict |
|---|---|---|
| A. `devopsRetireEvents` returns the switch item ids, and every caller releases them | correct | changes the return type at 4 call sites, and the migration has no `ctx` |
| **B. Live callers pass `keepSwitchItems: true` and, after the append, call one sweep `settleSwitchItemsOn(ctx, tx, workstationId, by, note)`, which settles every open switch item of the workstation** | correct, idempotent | **chosen**: no signature change, and the sweep also covers the unpair path. The boot migration keeps today's direct close (all engineers of that station go together, and there is no `ctx`). |

| Option | Always | Verdict |
|---|---|---|
| A. Copy the switch-on logic into `closeItem` | — | ruled out ("must not copy that logic") |
| **B. Pass an optional `scope` through `ResolveDeskItemRequest` → `closeItem` → `resolveDevOpsApprovalIn`. That function reports whether Always took effect. `resumeBlockedDevopsIn` stops closing the item being answered. Both paths close it once, as `approved`, by the person who answered, with `scope: 'always'`** | — | **chosen** |

## Design

### Shared (`packages/shared`)

`src/events/desk.ts`:

```ts
/** A shared item's count worked out again from what is still attached (it may go down; never below 1 while open). */
defineEvent('DeskItemRecounted', z.object({ deskItemId: Id, count: z.number().int().min(1) })),
```

Add to `DeskItemResolved`: `scope: z.enum(['once', 'always']).optional()`. This is additive, and older events still
parse.

`src/api/desk.ts`, `ResolveDeskItemRequestSchema`: add
`scope: z.enum(['once', 'always']).optional()`, with the doc comment "a DevOps switch item: `always` also turns the
switch on (the same as `POST /api/devops/requests/:id/resolve`); ignored for other items".

There is no migration. `repeat_count` already exists, and the scope goes into the item's `data`.

### Projections (`apps/server/src/projections/desk.ts`)

```ts
DeskItemRecounted: async (tx, e) => {
  const p = ev<'DeskItemRecounted'>(e).payload;
  await exec(tx, `UPDATE desk_items SET repeat_count=$2, updated_at=$3 WHERE id=$1 AND status='open'`,
    [p.deskItemId, p.count, e.createdAt]);
},
```

The item does not bump `last_repeated_at` and does not wake snoozes, because a request leaving is no new raise.
`DeskItemResolved`: when `p.scope` is set, also run
`data = COALESCE(data,'{}'::jsonb) || jsonb_build_object('resolvedScope', p.scope)`. `answer_option` stays the
resolution (`approved`).

### Count (`apps/server/src/commands/devops.ts`, the "shared switch item" block)

Move the WHERE clause of `requestsOnItem` into one SQL fragment and use it in both places:

```ts
const ATTACHED = `r.approval->>'deskItemId' = $1 AND r.status='needs_approval'
  AND r.approval->>'blockedBy' IS NOT NULL AND r.approval->>'resolution' IS NULL`;

/**
 * Works the item's count out again from the requests still attached (primary included), minus `leaving` (requests whose
 * leave is not applied yet). Up: DeskItemRepeated; down: DeskItemRecounted; never below 1. Returns the number attached
 * (0: the caller closes the item).
 */
export async function recountSwitchItem(ctx, tx, deskItemId: string, leaving: readonly string[] = []): Promise<number> {
  const item = await one(tx, `SELECT org_id, repeat_count, data FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`, [deskItemId]);
  if (!item?.data?.devopsSwitch) return 0;
  const n = Number((await one(tx, `SELECT count(*)::int AS n FROM devops_requests r WHERE ${ATTACHED} AND NOT (r.id = ANY($2::uuid[]))`,
    [deskItemId, leaving]))?.n ?? 0);
  const current = Number(item.repeat_count ?? 1);
  if (n === 0 || n === current) return n;
  const event = n > current
    ? { type: 'DeskItemRepeated' as const, payload: { deskItemId, count: n } }   // n >= 2 here
    : { type: 'DeskItemRecounted' as const, payload: { deskItemId, count: n } };
  await ctx.store.append([{ streamId: streamId.desk(deskItemId), event, actor: SYSTEM_ACTOR, scope: orgScope(item.org_id) }], { tx });
  return n;
}
```

Call it in these places:

| Path | Change |
|---|---|
| attach (`devops.ts:1416-1432`) | Remove the `repeat_count + 1` and the early `DeskItemRepeated`. Before the append, set `others = (await requestsOnItem(tx, openItem.id, req.id)).length` for the thread text ("like ${others} other request(s)"). After the append of `DevOpsApprovalNeeded` (which attaches the request), call `await recountSwitchItem(ctx, tx, openItem.id)`. |
| cancel / local deny / not needed (`switchItemOnLeave` 'keep') | `await recountSwitchItem(ctx, tx, deskItemId, [requestId])` before returning 'keep' (the cancel events are appended later by the caller). |
| finish / withdraw (`releaseSwitchItem`) | Rewrite it as a thin wrapper over `settleSwitchItem` (below), with `leaving = [requestId]`. |
| hand-over (`handOverSwitchItem`) | Drop the explicit `DeskItemRepeated`. After the `DevOpsApprovalItemMoved` append, `await recountSwitchItem(ctx, tx, newId)`. |
| switch on / Always (`resumeBlockedDevopsIn`) | See "Settle" below. |
| retire / unpair / serving off | See "Retire" below. |

### Settle: one rule for "requests left without answering"

```ts
/**
 * Requests left a switch item without answering it (resumed, failed, withdrawn, retired). Recount; nobody left: close;
 * the primary left: hand the item to the oldest waiting request, then close; else keep it open with the new count.
 */
export async function settleSwitchItem(ctx, tx, deskItemId: string, by: { userId: string }, note: string,
  leaving: readonly string[] = []): Promise<'closed' | 'kept'> {
  const item = await one(tx, `SELECT data FROM desk_items WHERE id=$1 AND status='open'`, [deskItemId]);
  if (!item) return 'closed';
  const primary = (item.data as { requestId?: string } | null)?.requestId;
  const n = await recountSwitchItem(ctx, tx, deskItemId, leaving);
  if (n === 0) { await closeDeskItemIn(ctx, tx, deskItemId, by, 'acknowledged', note); return 'closed'; }
  const primaryStays = !!primary && !leaving.includes(primary) && !!(await one(tx,
    `SELECT 1 FROM devops_requests r WHERE ${ATTACHED} AND r.id=$2`, [deskItemId, primary]));
  if (primaryStays) return 'kept';
  await handOverSwitchItem(ctx, tx, deskItemId, primary ?? '');
  await closeDeskItemIn(ctx, tx, deskItemId, by, 'acknowledged', note);
  return 'closed';
}

/** After requests of this workstation were failed (retire, unpair, serving off): settle each of its open switch items. */
export async function settleSwitchItemsOn(ctx, tx, workstationId: string, by: { userId: string }, note: string) {
  for (const it of await rows(tx, `SELECT id FROM desk_items WHERE status='open' AND kind='approval' AND subkind='devops'
      AND data->>'workstationId' = $1 AND data ? 'devopsSwitch' ORDER BY created_at`, [workstationId]))
    await settleSwitchItem(ctx, tx, it.id as string, by, note);
}
```

`releaseSwitchItem(ctx, tx, requestId, by, note)` keeps its signature: it looks up the deskItemId and calls
`settleSwitchItem(…, [requestId])`. Its existing tests stay valid.

`handOverSwitchItem` excludes one request id. Callers that pass `leaving` pass at most one id, and that id is the primary
when the primary is leaving, so this is enough. Do not widen it.

`resumeBlockedDevopsIn(ctx, tx, workstationId, access, opts?: { exceptRequestId?: string; answeredDeskItemId?: string })`:
- Change the signature from the positional `exceptRequestId` to the options object, and update its two callers
  (`devops.ts:706` and `devops.ts:1166`).
- Per resumed request, keep the `DevOpsRequestRequeued` and the thread message, but do **not** close the item in the
  loop. Collect the item ids instead.
- After the loop, for each collected id other than `answeredDeskItemId`, call
  `settleSwitchItem(ctx, tx, id, { userId: ws_user_id }, note)` (the requeue events are applied already, so no `leaving`).
- The switch-on path (PATCH access) still closes as acknowledged by the workstation user, as today. That is correct:
  nobody answered the item. A request that did not resume (the `grantFolder` case) now keeps the item, or gets it handed
  over.

### Retire (point 2)

- `devops-retire.ts`: `devopsRetireEvents` gets an option `keepSwitchItems?: boolean` and passes it to
  `failDevopsRequestEvents`. Fix the comment at `:68` so it names `settleSwitchItemsOn`.
- After their `ctx.store.append(...)`, call `await settleSwitchItemsOn(ctx, tx, workstationId, { userId }, 'The DevOps engineer was retired; the request failed.')`
  in these places:
  - `workstation-retire.ts:356` (the unpaired branch): pass `keepSwitchItems: true`; the user is `who.userId`.
  - `workstation-serving.ts:342`: pass `keepSwitchItems: true`; the user is `user.id`.
  - `workstations.ts` `unlinkWorkstationIn`: pass `{ keepSwitchItems: true }` to *both* the `failDevopsRequestEvents`
    at `:479` and the `devopsRetireEvents` at `:489`, then settle after its append. Every request of the workstation
    has failed by then, so every item closes. The result is the same as today, now through one path.
- `data-migrations/orphaned-devops.ts`: no change. It keeps the direct close, because every engineer of that station is
  retired together and the migration has no `ctx`.
- `env-questions.ts:258/278` already uses `keepSwitchItems` plus `releaseSwitchItem`, so it needs no change.
- `dispatcher/devops.ts:29` fails `queued` requests only, which have no switch item, so it needs no change.

Result: only the retired engineer's requests come off. The item stays open while any attached request remains, is
handed over if its primary was among the retired requests, and closes when none is left.

### Always (point 3)

- `resolveDevOpsApprovalIn` returns `{ deskItemId, final, always: boolean }`. `always` is true exactly when the switch
  went on in this call: `resolution === 'approved' && scope === 'always' && blockedBy && !earlierOnce`.
  `final: false` (only one of the two parties said yes) returns `always: false`.
- In it, the call becomes `resumeBlockedDevopsIn(ctx, tx, r.workstation_id, access, { exceptRequestId: requestId, answeredDeskItemId: ap.deskItemId })`.
  The answered item stays open for its answerer. The other requests on it are re-queued but do not close it. The
  existing `handOverSwitchItem` at `:1186` then finds no one left, because they are all `queued`.
- `desk-port.ts` `closeDeskItemIn(ctx, tx, id, by, resolution, note?, opts?: { scope?: 'once' | 'always' })`: put
  `scope` into the `DeskItemResolved` payload when it is set.
- Dedicated path `resolveDevOpsApproval` (`devops.ts:1028`):
  `closeDeskItemIn(…, resolution, note, r.always ? { scope: 'always' } : undefined)`.
- Generic path:
  - `resolveDeskItem` passes `req.scope` to `closeItem`, as a new trailing parameter.
  - In the `subkind === 'devops'` branch, `closeItem` passes it to `resolveDevOpsApprovalIn(…, note, scope)` and keeps
    `r.always`.
  - Its own `DeskItemResolved` (`desk.ts:576`) adds `...(devopsAlways ? { scope: 'always' } : {})`.
  - Other kinds ignore `scope`. Their code paths do not change.
- Push action and the CEO route: no change. They send no scope, which means once, as today. A switch-only Docker item
  still refuses a push "approve" with `once_not_offered`, as today.
- Both paths now end the same way:
  - the switch is on;
  - the answered request is `queued` (approved);
  - the other attached requests are `queued` (re-queued, not approved: REVIEW B1 still holds);
  - no open switch item is left;
  - the item has `answer_option='approved'`, `answered_by` = the person who answered, `data.resolvedScope='always'`;
  - exactly one `DeskItemResolved`, carrying `scope:'always'`.

### Web

No change is needed. The "<n> more requests wait" line and `xN` follow `repeatCount`. `data.resolvedScope` is in the
read model if the Desk history wants to show "Always allowed" later, but showing it is not part of this card.

## Risks

- **Ordering inside one transaction.** `recountSwitchItem` counts the projected state. Call it *after* the append that
  attaches or moves a request, or pass the leaving id when the leave is appended later (the cancel path). The table
  above gives the order for each site.
- **Double close.** With the resume fix the answered item is closed exactly once. Keep the `closeItem` append after
  `resolveDevOpsApprovalIn`, as it is now.
- **`DeskItemRepeated` stays monotonic.** The recount emits it only when the count goes up, so the `GREATEST`
  projection is still right and replay of old events is unchanged.
- **Signature change of `resumeBlockedDevopsIn`.** It has two callers, both in `devops.ts`. Grep the tests for direct
  calls.
- **The two-engineer state can't be reached through the API today.** The point 2 test builds it with SQL. The fix is
  still right because it routes retire through the same leave rule as every other path.

## Acceptance criteria → design

| Criterion | Where | Test (`apps/server/test/devops-switch-shared.test.ts`, new `describe` blocks) |
|---|---|---|
| 1. Count follows the attached requests | `recountSwitchItem` at attach, leave, hand-over, resume and retire | Attach a, b, c on `/srv/app` → `repeat_count` 3, DTO `repeatCount` 3 ("2 more"). Cancel c (`POST …/cancel`) → 2. Finish b (withdraw it through the environment question, as in the existing env test, or `q('UPDATE … failed')` + `releaseSwitchItem`) → 1, and the DTO omits `repeatCount` (no line). The count is never below 1 while open, and the item closes when a goes. Also: hand-over (Allow once on a with b, c attached → the new item has 2) and a `DeskItemRecounted` event exists after the cancel. |
| 2. Retire one of two engineers | `keepSwitchItems` + `settleSwitchItemsOn` | Second org serving the workstation with its own DevOps engineer (setup as in `workstation-serving.test.ts`). Request b from that org. Point b's `approval.deskItemId` at a's item with SQL and dismiss b's own item. Call `devopsRetireEvents(… keepSwitchItems:true)` + append + `settleSwitchItemsOn` for the second engineer (or the serving-off route). Then: the item stays open, `data.requestId` is a, the count is 1, b is failed. Then retire or cancel a → the item closes. Variant: the retired engineer's request was the primary → the item is handed to the remaining request. |
| 3. Always through the generic resolve | `scope` in `ResolveDeskItemRequest`, `always` from `resolveDevOpsApprovalIn`, `answeredDeskItemId` in resume | a + b on one item; `POST /api/desk/:id/resolve {resolution:'approved', scope:'always'}` (step-up as the existing approve tests do). Expect: the switch (`allowedPaths` holds `/srv/app`), a and b `queued`, no open switch items, the item `answer_option='approved'`, `answered_by=owner`, `data.resolvedScope='always'`, exactly one `DeskItemResolved` for the item with `scope:'always'`. Extend the existing dedicated "Always allow on the primary" test with the same item assertions, so both paths are compared. Push action: `approve` on a switch item still means once (one assertion, if it fits). |
| 4. Existing tests | — | Run per file: `devops-switch-shared`, `devops-blocked-switch`, `devops-cancel`, `devops-not-needed`, `devops-two-party`, `env-questions`, `gate-fixes-3-devops-desk`, `gate-fixes-5-devops-desk`, `desk-snooze`, `desk-notification-actions`, `workstation-retire`, `workstation-serving`, `workstation-unpair-devops`, `org-removal-devops`, `desk-rebuild`, `rebuild`; packages/shared tests (event and API schema change). |
| 5. Runner suites outside the sandbox | CI "Runner tests" job | See below. |

## Point 4: the runner suites

A DevOps job is not available to this team (`aom devops` refuses it). CI is the route instead. The "Runner tests" job
in `.github/workflows/ci.yml:119-155` runs `pnpm --filter @aom/runner test` on ubuntu-24.04. That job installs
bubblewrap and socat and lifts the user-namespace restriction, so it runs the real sandbox outside the agent sandbox,
and both files are part of it. This card does not change `apps/runner` (neither the code nor the tests), so a CI run of
any commit from base `e9f645bb` onwards is valid evidence: the card's pull request or merge run, or the latest `main` run
that holds the same runner files.

Record on the card:
- the commit;
- the CI run link;
- the command: `pnpm --filter @aom/runner test`, which takes in
  `test/devops-ceiling-steps.test.ts` and `test/quiet-approvals-runner.test.ts`;
- the pass/fail/skip counts for those two files, from the job log;
- any failures.

The owner was asked for this on the card (a non-blocking question), because no agent role here can reach CI or a host
sandbox. For a manual run on a workstation host, the equivalent command is
`pnpm --filter @aom/runner exec vitest run test/devops-ceiling-steps.test.ts test/quiet-approvals-runner.test.ts`.
If a failure comes from the product, file it as a separate bug (`aom backlog suggest`) and link it here. Do not fix it
in this card, and do not change the tests or the sandbox.
