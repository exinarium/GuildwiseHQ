# GWP-729: the runner reports the profile of a CEO owner turn, so a restricted turn can be retried

Design for the build. Base commit `4c12c5b95`. Repository: GuildwiseHQ (apps/runner, packages/shared, apps/server, docs).
Follow-up to GWP-682 (`docs/investigations/GWP-682-chat-a-turn-cut-off-without-an-answer-is-retried-o.md`, section 6).

## 1. The question

GWP-682 retries a cut-off CEO owner turn once when the server knows the turn did nothing outside the chat. On a
workstation that announces `ceo-full-power:1`, the server cannot tell whether the runner really ran the turn with full power
(the Owner's own Claude Code, local tools) or restricted (a web turn with no local action, R18-S). So every such turn counts
as "may have local tools", and after a connection gap it is never retried, even when it ran restricted.

The card asks the runner to tell the server the profile it really uses, before the first tool can run, and the server to
use that report in the GWP-682 decision. Unknown still counts as acted. The protocol change must be additive.

## 2. Findings (how it works today)

### 2.1 Runner: where the profile is chosen (`apps/runner/src/chat/chat.ts`)

- `ChatManager.run()` (l.1471): `msg.session` turns return first (not CEO). Then `selectChatProfile(msg, { fullPower,
  takeLocalTurn })` (`apps/runner/src/ceo/profile.ts`) returns `restricted`, `full`, `degraded` or `refuse`.
  - `refuse` → `this.error(...)` (no tool runs).
  - A tools-style runtime (`chosen?.instructionStyle === 'tools'`) → `runDirectChat` (restricted, even if the profile was
    `full`; in practice `ceoFullPowerProblem` already makes it `degraded`).
  - `full` → `runOwnerTurn(chat, mode)` (sets `chat.fullPower`; this is the only path with local tools).
  - Otherwise the restricted path (`dropFullPowerConversations`, the sandboxed chat).
- No tool can run before `adapter.startChat` / `adapter.startOwnerTurn` is called, which is after many awaits (sandbox,
  instructions, fence). Right after the `refuse` branch the profile is final and nothing has started.
- A web owner turn on a full-power workstation has no local turn token, so it is `degraded` (restricted): this is exactly
  the case the card wants retried.
- `cancelAll(reason, { keepFullPower: true })` on a dropped connection (l.515) stops every chat except `chat.fullPower`
  ones; a stopped chat sends `chat.error` through the durable outbox. So a restricted turn on a full-power workstation is
  stopped by a drop and reaches the server as `chat.error` (or as "not held" at reconcile).
- `ChatDeps.send(type, payload)` → `RunnerClient.send` (`apps/runner/src/connection/client.ts:227`). Types not in
  `RUNNER_ACKED_TYPES` are best effort: written to the socket when ready, otherwise dropped. It is synchronous and never
  waits for an answer. All chat frames share one socket, so the server receives them in send order.
- Feature gating exists: `this.serverFeatures` from `welcome.features`; `chatActivity: () =>
  this.serverFeatures.has(CHAT_ACTIVITY_FEATURE)` (runner.ts l.1781) is the model to copy.

### 2.2 Server (`apps/server/src/chat/relay.ts`, `turn-retry.ts`)

- `startCeoTurn` (l.~780): `localTools = !plan.degraded && workstationFullPower(...)` is the server's view at start. It is
  kept in `Inflight.localTools` and persisted by `CeoTurnStarted.localTools` → `ceo_turns.local_tools`.
  `observedAll = observesTools(workstation)` (the runner announces `chat-activity-tools:1`).
- `ceoDecision(c, turn)` (l.1091) feeds `cutOffDecision` with `localTools: c?.localTools ?? turn.local_tools ?? true` and
  `observedAll: c?.observedAll === true`. Callers: `applyCeoError` (l.1017) and `reconcileCeoTurns` (l.1256, which forces
  `observedAll: false`).
- `hydrate()` (l.890) rebuilds an Inflight from `ceo_turns` with `localTools: turn.local_tools ?? true`, `observedAll: false`.
- `workstationLost()` (l.1614) sets `observedAll = false` on every inflight of the workstation (CEO turns are not ended).
- `onActivity()` (l.1377): a `tool` segment that changes state sets `acted` when `localTools`.
- `noteRpc()` (l.1556), called at the top of `RunnerHandlers.rpc` (handlers.ts l.2226) for every rpc: returns at once for
  reads; marks `acted` (durable `CeoTurnActed` for CEO turns) for writes.
- `cutOffDecision` (turn-retry.ts): `!ownerTurn || isRetry || acted` → not answered; `localTools && !observedAll` → not
  answered; else retry. One retry is enforced by `isRetry` (`retry_of`). **This function does not need to change**: the
  report only changes the `localTools` fact.

### 2.3 Protocol and compatibility

- Gateway (`runner-gateway/gateway.ts:120`): a frame that fails `RunnerToServerSchema.safeParse` is logged
  ("invalid runner message") and dropped; the connection and the turn are unaffected. So an old server already survives an
  unknown frame, but we gate on a feature anyway (no warning noise, same as `chat.activity`).
- `welcome.features` is built in `handlers.ts` (l.1591).
- Migrations: the highest number today is `3077` (`3077_ceo_turn_retry.sql`, `3077_merge_check_progress.sql`; numbers
  are shared, the name breaks ties). Use the next free number at build time, e.g. `3078_ceo_turn_profile.sql`.

### 2.4 One more gap the report closes

`aom-runner ceo full-power on` takes effect for the next turn at once (`ceoFullPower()` reads the config fresh), but the
server learns the capability only on the next `hello` ("Restart the runner ... until then the old state is announced",
cli.ts l.1861). In that window the server thinks `localTools = false` while the runner runs full power. A `full` report
fixes the server's view in the safe direction (section 4.4). This never happens on a workstation that really has full
power off, because the runner then never runs `full`.

## 3. Options compared

### 3.1 How the profile travels

| Option | Verdict |
|---|---|
| A field on `chat.activity` / `chat.delta` | These are sent only when the turn produces output, i.e. after the first tool may have started. Too late by design. |
| A field on `chat.done` / `chat.error` | Arrives at the end; on a drop it comes through the outbox after the gap. Cannot be ordered before the first tool. |
| An answer to `chat.start` that the server waits for | Changes the start handshake and would block the turn. Forbidden by the card. |
| **New best-effort runner frame `chat.profile { chatId, threadId, profile }`, sent once right after the profile is chosen, only to a server that announced `chat-profile:1`** | **Chosen.** Additive, never awaited, ordered on the socket before any tool frame of the turn, dropped while offline (= unknown). |

### 3.2 Durable or in-memory acceptance only

| Option | Verdict |
|---|---|
| In memory only (`Inflight.localTools = false`) | Lost on a server restart: the reconcile after a restart would read `local_tools = true` and not retry. Covers the common case, but the card says the server "stores it with the turn". |
| Overwrite `ceo_turns.local_tools` | One column, but the server's own view at start is lost (no audit of "server thought full, runner said restricted"). |
| **New nullable `ceo_turns.reported_profile` (null = no report / unknown) via a new event `CeoTurnProfileReported`; the decision derives `localTools` from it** | **Chosen.** Additive, auditable, survives a restart, write-once in the projection. |

### 3.3 What counts as "too late"

The server accepts a report only while it has watched the turn without a break since its start and has seen no tool of
it. Concretely (all must hold): the turn is an in-memory CEO `owner` inflight of this workstation (so it is still
running; a finished or lost turn has no inflight), no profile accepted yet, no `chat.activity` tool segment and no
`rpc.request` of the turn seen yet, `acted` is false, and `observedAll` is true (no connection gap since start, not
rebuilt after a server restart; a new runner always announces `chat-activity-tools:1`). Anything else is ignored and the
turn stays unknown.

## 4. Recommendation: the design

### 4.1 Shared (`packages/shared`)

`src/ceo/turns.ts`, next to `CeoTurnMode`:

```ts
export const CEO_TURN_PROFILES = ['full', 'restricted'] as const;
/** The profile the runner really runs a CEO owner turn in (GWP-729): full power (local tools) or restricted. */
export const CeoTurnProfile = z.enum(CEO_TURN_PROFILES);
export type CeoTurnProfile = z.infer<typeof CeoTurnProfile>;
```

`src/protocol/runner.ts`, right after `ChatActivitySchema` / `CHAT_ACTIVITY_CAPABILITY`:

```ts
/**
 * The profile the runner runs a CEO owner turn in (GWP-729), sent once after it chose the profile and before the turn's
 * first tool can run. Best effort, not acked, never awaited: a report that is lost or arrives after the turn's first tool
 * leaves the profile unknown on the server (unknown counts as "may have used local tools").
 */
export const ChatProfileSchema = msg('chat.profile', {
  chatId: z.string(),
  threadId: z.uuid(),
  profile: CeoTurnProfile,
});
/** Announced in `welcome.features` by servers that accept `chat.profile`. A runner sends it to no other. */
export const CHAT_PROFILE_FEATURE = 'chat-profile:1';
```

Add `ChatProfileSchema` to the `RunnerToServerSchema` union (next to `ChatActivitySchema`, l.~3652). Do **not** add it to
`RUNNER_ACKED_TYPES` (it must never go to the outbox: a report delivered after a reconnect is by definition late).
Export through the package index like the neighbours.

`src/events/ceo.ts`, after `CeoTurnActed`:

```ts
/** The runner reported, in time, the profile it runs this owner turn in (GWP-729). Written once per turn. */
defineEvent('CeoTurnProfileReported', z.object({ turnId: Id, orgId: Id, profile: CeoTurnProfile })),
```

### 4.2 Data model

`apps/server/migrations/3078_ceo_turn_profile.sql` (or the next free number):

```sql
-- The profile the runner reported for a CEO owner turn before its first tool (GWP-729), additive.
-- reported_profile: 'full' or 'restricted'; NULL: no report in time (unknown, counts as full power).
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS reported_profile text;
```

Projection (`apps/server/src/projections/ceo-front-door.ts`), write-once and only for a running turn:

```ts
CeoTurnProfileReported: async (tx, e) => {
  const p = ev<'CeoTurnProfileReported'>(e).payload;
  await exec(
    tx,
    `UPDATE ceo_turns SET reported_profile=$2 WHERE id=$1 AND status='running' AND reported_profile IS NULL`,
    [p.turnId, p.profile],
  );
},
```

### 4.3 Pure rules (`apps/server/src/chat/turn-retry.ts`)

Keep `cutOffDecision` as it is. Add two small pure functions (unit tested in `apps/server/test/turn-retry.test.ts`):

```ts
/** What the server knows when a runner reports the profile of a turn (GWP-729). */
export interface ProfileReportFacts {
  /** A CEO owner turn of the reporting workstation, still running in this process. */
  ownerTurn: boolean;
  /** A profile was already accepted for this turn (a report counts once). */
  reported: boolean;
  /** A tool segment or a request of this turn was already seen. */
  toolSeen: boolean;
  acted: boolean;
  /** Watched since its start: no connection gap, not rebuilt after a server restart. */
  observedAll: boolean;
}

/** A report counts only when it is the first, in time (before any tool of the turn) and the turn was watched whole so far. */
export function profileReportCounts(f: ProfileReportFacts): boolean {
  return f.ownerTurn && !f.reported && !f.toolSeen && !f.acted && f.observedAll;
}

/** May the turn change the machine with local tools? An accepted report wins; else the view at start; unknown: true. */
export function localToolsOf(
  reported: 'full' | 'restricted' | null | undefined,
  atStart: boolean | null | undefined,
): boolean {
  if (reported === 'restricted') return false;
  if (reported === 'full') return true;
  return atStart ?? true;
}
```

### 4.4 Server relay (`apps/server/src/chat/relay.ts`)

`Inflight` gets two fields:

```ts
/** GWP-729: the profile the runner reported in time ('full' | 'restricted'); absent: unknown. */
profile?: CeoTurnProfile;
/** GWP-729: a tool segment or a request of this turn was seen (a profile report after it is too late). */
toolSeen?: boolean;
```

New method, called from the gateway:

```ts
/** GWP-729: the runner's profile of a CEO owner turn. Counts once and only in time; otherwise the turn stays unknown. */
async onProfile(workstationId: string, msg: RunnerToServerOf<'chat.profile'>): Promise<void> {
  const c = this.inflight.get(msg.chatId);
  const counts =
    !!c &&
    profileReportCounts({
      ownerTurn: c.workstationId === workstationId && c.ceo?.mode === 'owner',
      reported: c.profile !== undefined,
      toolSeen: c.toolSeen === true,
      acted: c.acted === true,
      observedAll: c.observedAll === true,
    });
  if (!c || !counts) return;            // late, repeated, unknown turn, other workstation, order turn: ignored
  await this.ctx.store.append([
    { streamId: streamId.ceo(c.orgId),
      event: { type: 'CeoTurnProfileReported', payload: { turnId: c.chatId, orgId: c.orgId, profile: msg.profile } },
      actor: SYSTEM_ACTOR, scope: orgScope(c.orgId) },
  ]);
  c.profile = msg.profile;
  c.localTools = localToolsOf(msg.profile, c.localTools);
}
```

- Set memory only after the append succeeded; on an error the gateway's catch logs it and the turn stays unknown (safe).
- `onActivity` (l.1377): before the existing `acted` line, `if (c && c.workstationId === workstationId &&
  msg.segment.type === 'tool') c.toolSeen = true;` (any tool name, read tools too).
- `noteRpc` (l.1556): as the very first line, `const seen = this.inflight.get(shiftId); if (seen) seen.toolSeen = true;`
  (before the `rpcChangesState` early return, so a read rpc also makes a later report late).
- `hydrate` (l.~921): `localTools: localToolsOf(turn.reported_profile, turn.local_tools)`, and
  `...(turn.reported_profile ? { profile: turn.reported_profile } : {})`.
- `ceoDecision` (l.1096): `localTools: c?.localTools ?? localToolsOf(turn.reported_profile, turn.local_tools)`.
  `c.localTools` already carries the accepted report, so the in-memory and the DB path agree.
- Nothing else in `applyCeoError`, `reconcileCeoTurns`, `notAnsweredEvent` / `tellNotAnswered` changes. One retry stays
  enforced by `isRetry`; `CeoTurnActed` stays decisive via `acted`. No new retry path.

Resulting behaviour on a full-power workstation after a drop:

| Report | localTools | Decision |
|---|---|---|
| `restricted`, in time, no `CeoTurnActed` | false | retry once (first turn); not answered on the retry (`isRetry`) |
| `restricted`, in time, `CeoTurnActed` recorded | false | not answered (`acted`) |
| `full` | true | not answered (gap → `observedAll` false) |
| none / late / old runner / old server | `local_tools` = true | not answered (as today) |

On a workstation without full power `local_tools` is already false; a real runner reports `restricted` there, which changes
nothing. Direct (non-CEO) chats never get an inflight with `ceo.mode === 'owner'`, so a report for them is ignored.

### 4.5 Gateway (`apps/server/src/runner-gateway/handlers.ts`)

- `welcome.features` (l.1591): add `CHAT_PROFILE_FEATURE`.
- Dispatch, next to `case 'chat.activity'`:
  ```ts
  case 'chat.profile':
    return this.ctx.services.chat.onProfile(conn.workstationId, msg);
  ```
  It runs in the per-connection chain, so it is applied before any later `chat.activity` / `rpc.request` of that turn.

### 4.6 Runner (`apps/runner/src/chat/chat.ts`, `apps/runner/src/runner.ts`)

`ChatDeps`:

- `send` type union gets `'chat.profile'`.
- New `/** The server accepts `chat.profile` (it announced `CHAT_PROFILE_FEATURE`); absent: no. */ turnProfile?: () =>
  boolean;`

In `run()`, right after the `refuse` branch and before anything is started:

```ts
const chosen = this.deps.adapters.get(msg.agent.runtime);
// GWP-729: the server learns the profile this owner turn really runs in, before its first tool can run (best effort)
this.reportProfile(msg, profile.kind === 'full' && chosen?.instructionStyle !== 'tools' ? 'full' : 'restricted');
```

(move the existing `const chosen = ...` up or reuse it; do not look the adapter up twice).

```ts
/** GWP-729: tells the server the profile of a CEO owner turn. Never awaited; a failure leaves the profile unknown there. */
private reportProfile(msg: ChatStartMsg, profile: 'full' | 'restricted'): void {
  if (msg.ceoMode !== 'owner' || !(this.deps.turnProfile?.() ?? false)) return;
  try {
    this.deps.send('chat.profile', { chatId: msg.chatId, threadId: msg.threadId, profile });
  } catch (err) {
    this.log.warn(`chat ${msg.chatId.slice(0, 8)}: the profile report was not sent: ${err instanceof Error ? err.message : String(err)}`);
  }
}
```

(Use the type name `ChatManager` already uses for `chat.start` messages and the logger it already uses.)

- Only owner turns (`ceoMode === 'owner'`): order turns are never retried, and plain chats are not CEO turns.
- `full` is reported exactly when `runOwnerTurn` will run; every other path is restricted (sandboxed or direct model). If
  `runOwnerTurn` then fails before starting (runtime missing, card folder), the turn errors before any tool; `full` is
  then the safe report.
- `runner.ts` (ChatManager deps, l.~1781): `turnProfile: () => this.serverFeatures.has(CHAT_PROFILE_FEATURE),`.
- `withAttempt` (l.4715) is not needed for `chat.profile` (CEO turns are not dispatch-attempted session turns).

### 4.7 Docs (the builder writes these with the code)

- `docs/RUNNER.md` "CEO full power": a bullet:
  "**Profile report (GWP-729):** for every CEO owner turn the runner sends `chat.profile {chatId, threadId, profile:
  full|restricted}` once it has chosen the profile and before the turn's first tool can run (best effort, never awaited,
  only to a server that announced `chat-profile:1`). A web turn without a local action runs restricted and says so; the
  server can then retry it once after a dropped connection (docs/design/ceo-front-door.md 5, "Cut-off turns"). A turn
  reported `full`, or with no report in time, is never retried automatically."
- `docs/design/ceo-front-door.md` section 5 "Cut-off turns": after "Not knowing counts as an action.", add: "On a
  full-power workstation a turn counts as restricted only when the runner reported `chat.profile restricted` before the
  turn's first tool and with no connection gap (`ceo_turns.reported_profile`); a `full`, missing or late report counts as
  full power."
- `docs/ARCHITECTURE.md` runner→server table (l.1742): a row `chat.profile` | `{chatId, threadId, profile:
  full|restricted}` (only to a server that announced `chat-profile:1`) | no.
- `docs/investigations/GWP-682-...md` section 6, "The full-power trade-off": replace the last sentence ("A follow-up
  could ...") with: "GWP-729 removed this for turns the runner reports as restricted before their first tool
  (`chat.profile`); a `full`, missing or late report keeps the rule."

## 5. Acceptance criteria → design → test

Server tests go into `apps/server/test/chat-turn-retry.test.ts` (it already has `connect`, `hangUp`, `forget`, `crash`,
`starts`, `FULL_POWER`). Add `const profile = (start, p) => r?.send('chat.profile', { chatId: start.chatId, threadId:
start.threadId, profile: p })`. Use `await r?.barrier()` after a report so it is applied before the next step.

| AC | Design | Test |
|---|---|---|
| Full power, reported `restricted` before the first tool, drop → exactly one retry; a drop of the retry → not answered with resend | 4.4 `onProfile` → `localTools=false`; `cutOffDecision` unchanged; `isRetry` | `FULL_POWER`: send, `profile(first,'restricted')`, `hangUp()`, `connect(FULL_POWER)` → a second `chat.start` with the same message (`retry_of` = first; first has `reported_profile='restricted'`). Then `profile(retry,'restricted')`, `hangUp()`, `connect` → `not_answered` on the retry, `starts(...)` has length 2, messages = [owner, NOTICE], browser gets `chat.error` with `notAnswered`. Run it twice: once without `forget()` (in-memory path, `reconcileCeoTurns` with `c`) and once with `forget()` (DB path via `reported_profile`). Also a `crash(first)` after `hangUp`/`connect` variant is not needed: `applyCeoError` uses the same `ceoDecision`. |
| Full power, reported `full`, drop → no retry, not answered | `localToolsOf('full')` = true | Same as above with `'full'`: `starts` length 1 after the reconnect, NOTICE, `reported_profile='full'`. |
| Full power, no report, drop → no retry | unchanged | Existing "a full-power turn lost in a gap is not retried" (DB path) stays; add the in-memory variant (no `forget()`). |
| Report after the first tool activity → unknown, no retry | 3.3, `toolSeen` | Two cases: (a) `r.send('chat.activity', { chatId, threadId, seq: 0, segment: { type: 'tool', name: 'Read', status: 'running' } })`, then `profile(...,'restricted')`, then drop → not answered, `reported_profile` null. (b) a read rpc (`ceo(r, first.chatId, { op: 'snapshot' })`) then the report → the same. Also a report after the turn finished (`done(first,…)` then `profile(first,'restricted')`) leaves `reported_profile` null. And a report after a gap (`hangUp`, `connect`, then report) is ignored. |
| Old runner (no report) vs new server | unchanged path | The no-report tests above. |
| New runner vs old server | 4.6 feature gate | Runner test (below): with `welcome.features` lacking `chat-profile:1`, no `chat.profile` frame is sent and the turn ends with `chat.done`. Note for the PR: an old server would also just log and drop the frame (gateway `safeParse`), never failing the turn. |
| Reported `restricted` + `CeoTurnActed` → no retry | `acted` wins in `cutOffDecision` | `FULL_POWER`, report `restricted`, `ceo(r, chatId, { op: 'task', sub: 'create', … })`, drop → not answered, `acted_at` set, one task row, no second `chat.start`. |
| No full power → GWP-682 unchanged | `local_tools` already false | All existing tests in `chat-turn-retry.test.ts` and `turn-retry.test.ts` pass unchanged. Add one: `RESTRICTED` caps with a `'restricted'` report, then a gap → retried once, the same outcome as without the report. |
| Malformed report → ignored | zod at the gateway | `r.send('chat.profile', { chatId, threadId, profile: 'root' })` and one with an unknown `chatId`: turn unaffected (`reported_profile` null, the gap → not answered on `FULL_POWER`). A second, different report after an accepted one does not change `reported_profile`. |
| Runner sends the report after the choice and before the first tool | 4.6 | `apps/runner/test/owner-turn-gating.test.ts` ("the runner picks the profile"): harness with `features: ['chat-profile:1', 'chat-activity:1']` (check how `startHarness` passes `FakeServer` options). (1) opt-in on, a local turn (the existing full-power case): `h.server.received` has `chat.profile {profile:'full'}` for the chat, and its index is before the first `chat.activity` of the chat (`adapter.tools` non-empty) and before `chat.done`. (2) opt-in off: `profile:'restricted'`, before `chat.done`. (3) an order turn and a non-CEO chat: no `chat.profile`. (4) Order before the tool: wrap `h.runner.chat.deps.send` with a spy and make the fake adapter's `startOwnerTurn`/`startChat` record whether the spy already saw `chat.profile` (true). (5) `deps.send` throws for `chat.profile`: the turn still ends with `chat.done`. (6) no feature in `welcome`: no `chat.profile`, turn ends with `chat.done`. |
| Pure rules | 4.3 | `apps/server/test/turn-retry.test.ts`: `profileReportCounts` (each false fact rejects; all good accepts) and `localToolsOf` (restricted/full/null with true/false/null). |
| Runner and server tests, type check and lint pass | — | `pnpm` typecheck and lint for the monorepo; the runner and server unit suites. |

## 6. Risks and regressions to check

- **Unknown stays acted.** Every path that is not an in-time, first, owner-turn report leaves `reported_profile` null and
  `local_tools` as before. A lost frame, an old runner and an old server all fall into that.
- **Ordering.** The report is written to the socket before `startChat`/`startOwnerTurn`, so on the server it is applied
  (per-connection chain) before any `chat.activity` or `rpc.request` of the turn. A report that is still caught by
  `toolSeen` points at a runner bug, and the safe outcome is "unknown".
- **Server restart between start and report.** The inflight is gone or rebuilt by `hydrate` with `observedAll=false`, so
  the report is ignored. Safe.
- **`full` report on a workstation the server thinks is not full power** (stale capability, 2.4): `localTools` becomes
  true, so a gap no longer retries that turn. This is the safe direction and only happens when the runner really ran full
  power; workstations with full power off are unaffected (their runner never reports `full`).
- **Existing tests:** `chat-turn-retry.test.ts` "a full-power turn lost in a gap" must stay green (fake runner sends no
  report). Runner tests that assert the exact list of frames sent for an owner turn (search `received` / `of(` in
  `owner-turn-gating.test.ts`, `chat-disconnect.test.ts`, `owner-turn-resume.test.ts`, `aom-ceo-front-door.test.ts`)
  only see the new frame when their fake server announces `chat-profile:1`, which today none does.
- **Cost:** one event append per CEO owner turn on new runners. Negligible.
- **Out of scope:** order turns, direct chats, mentions, sessions; the web (reuses the existing notice and "Send again").

## 7. Files

- `packages/shared/src/ceo/turns.ts`: `CEO_TURN_PROFILES`, `CeoTurnProfile`.
- `packages/shared/src/protocol/runner.ts`: `ChatProfileSchema`, `CHAT_PROFILE_FEATURE`, union entry.
- `packages/shared/src/events/ceo.ts`: `CeoTurnProfileReported`.
- `apps/server/migrations/3078_ceo_turn_profile.sql` (next free number).
- `apps/server/src/projections/ceo-front-door.ts`: the projection.
- `apps/server/src/chat/turn-retry.ts`: `profileReportCounts`, `localToolsOf`.
- `apps/server/src/chat/relay.ts`: `Inflight.profile`/`toolSeen`, `onProfile`, `onActivity`, `noteRpc`, `hydrate`,
  `ceoDecision`.
- `apps/server/src/runner-gateway/handlers.ts`: the feature and the dispatch case.
- `apps/runner/src/chat/chat.ts`: `ChatDeps.turnProfile`, the send union, `reportProfile`, the call in `run()`.
- `apps/runner/src/runner.ts`: `turnProfile` dep.
- Tests: `apps/server/test/chat-turn-retry.test.ts`, `apps/server/test/turn-retry.test.ts`,
  `apps/runner/test/owner-turn-gating.test.ts`.
- Docs: `docs/RUNNER.md`, `docs/design/ceo-front-door.md`, `docs/ARCHITECTURE.md`, the GWP-682 report section 6.
