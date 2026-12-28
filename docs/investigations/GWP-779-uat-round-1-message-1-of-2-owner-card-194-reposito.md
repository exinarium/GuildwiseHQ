# Uninstall also unlinks the computer in Guildwise (`workstation.leave`)

Design for option B of `docs/investigations/GWP-776-uninstall-1-2-guildwise-admin-uninstall-removes-on.md`: during
`guildwise-admin uninstall`, the runner tells each server it is paired with that the computer leaves, and the server
unlinks it the same way an Unpair in the web app does.

## The question

How can a runner unlink its own workstation on the server with a one-shot request? The request has to:

- stay as strict as the signed `hello`, also with "Only signed runners" on
- never be given work
- reuse the one unlink path (`unlinkWorkstationIn`)
- work against older servers, and an older runner must keep working against a new server
- never make the uninstall hang

## Findings

1. **What identifies "this workstation's own runner".** It is the bearer token in the WebSocket upgrade
   (`authenticate`, `gateway.ts:399`): `sha256(token)` must match an `active` workstation with an active owner. The
   "signed" part of a signed hello is the release proof (`hello.release`, manifest plus minisig), checked by
   `checkReleaseProof` (`installer/release.ts`). It proves that the runner is an official build at or above
   `MIN_PAIRABLE_RUNNER`. It does not prove which workstation sent it. A leave therefore needs both: the token (whose
   workstation it is) and a valid proof (a signed runner).
2. **`checkHelloRelease` cannot be reused as is.** It writes `release_signed`, `release_key_id` and `startup_refused`
   on every hello. With "Only signed runners" on, an unsigned hello also **sweeps** the workstation: it unlinks it with
   `by = 'signed_required'` (`signed-sweep.ts:194`). The card requires that an unsigned leave hello "unlinks nothing",
   with the setting on and off. So the leave check must be read-only: `checkReleaseProof` only, with no write and no
   sweep.
3. **The main socket offers work before the hello.** On `/api/runner/ws`, `authenticate` puts the connection in
   `ctx.services.runners` (`registry.set`) before any frame is read. A second connection supersedes the live one (4409).
   `RunnerRegistry.send` does not look at `helloAt`, so anything that sends to that workstation reaches the socket at
   once: `deliverPending`, the `onEvent` reactions, the dispatcher after hello. Then `RunnerHandlers.hello` runs the
   whole start-up: `WorkstationConnected`, `syncClaudeAccountNotices`, `queueMissingAccountEnsures`,
   `alignDevopsRuntime`, `sendAppSync`, `queuePacksSync`, reconciliation and dispatch. A purpose flag in the hello alone
   comes too late: the connection is already registered when the hello arrives.
4. **An older server cannot be made to skip work.** An old server ignores a hello flag (zod strips unknown keys) and
   runs the full hello. The only safe way to stay compatible is that an old server never accepts the leave connection
   at all.
5. **The one unlink path.** `unlinkWorkstationIn(ctx, tx, actorUserId, id, wsOwnerId, by, actor)`
   (`commands/workstations.ts:513`) does the following:
   - releases claims (`ClaimReleased` with reason `workstation_unlinked`) and ends open shifts as `lost`
   - fails DevOps requests and retires the DevOps engineers
   - emits the computer-removed events and settles switch items
   - fails pending `runner_commands` and deletes pending rotated tokens

   The projection sets `status='unlinked'`. From then on `authenticate` refuses the token with 4403 `workstation
   unpaired`. The `WorkstationUnlinked` event also makes the gateway close a live main socket (`gateway.ts:473`).
6. **Where `by` lives.** `by` exists only in the event payload: `WorkstationUnlinked.by` is
   `z.enum(['owner','admin','signed_required'])` in `packages/shared/src/events/workstation.ts:98`. There is no DB
   column, so no migration is needed. Readers: `signed-sweep.ts` (`payload->>'by' = 'signed_required'`) and the DevOps
   failure text in `unlinkWorkstationIn`.
7. **The web app does not show an unlink reason anywhere today.** Unlinked workstations appear only in
   `StrandedWorkstations` on the Workstations page ("Removed workstations with agents", `pages/Workstations.tsx:211`).
   That section is fed by `GET /api/agents/workstations` (`agentHomes`, `queries/move-targets.ts:56`,
   `AgentHomeSchema`). From there a person hands the agents over (Retire dialog, Move all). That is the natural place
   for the reason, and also the place for acceptance criterion 7.
8. **The runner precedent.** `requestRotatedToken` (`apps/runner/src/connection/rotate.ts`) is a one-shot socket with
   a timer, `unexpected-response`, `error` and close-code handling. The leave client follows it. The proof comes from
   `currentReleaseProof(RUNNER_VERSION)` (`update/proof.ts`), and the token from `loadConfig(paths.config).runnerToken`
   (see `rotateToken`, `cli.ts:948`).
9. **The GWP-776 uninstall today.**
   - Step `pairings` (`guildwise-admin.cjs:~2798`) runs `asRunner(... ['unpair', id])` for each server. This happens
     after the service step (the runner is stopped) and long before the home folder (and so the runner root with
     `manifest.json`/`.minisig` and the config with the token) is removed.
   - `retireLines` (`:3106`) and the closing `Still to do: retire …` (`:3239`) print the retire text for every server.
   - The progress record (`/var/lib/guildwise/uninstall[-<name>].json`) keeps `servers`.

## Options

| | A. Purpose flag in the hello on `/api/runner/ws` | B. Separate one-shot route `/api/runner/leave` (recommended) |
|---|---|---|
| Work before the leave | The connection is registered at authentication and can receive frames before the hello. Supersedes a live runner. Every hello side effect needs a guard. | Never registered, never supersedes, never calls `RunnerHandlers.hello`: no code path can send it work. |
| Old server | Ignores the flag, runs the full hello, may dispatch a shift or commands to a socket that then disappears (criterion 2 broken). | Answers the upgrade with 404: the runner reports "older server" and nothing happened on the server. |
| Old runner, new server | Unchanged | Unchanged (it never uses the route) |
| Reverse proxies | Nothing new | A self-hosted proxy that passes WebSocket upgrades only for listed paths must add `/api/runner/leave`. Until then the result is "could not tell": the safe fallback. The bundled Caddy passes it as is. |
| Code touched in the hot path | `onConnection`, `authenticate`, `RunnerHandlers.hello`, and the guards in every sender | One new file plus one route. `authenticate` only shares its token lookup. |

Option B still has a hello that says what it is for (`hello.purpose = 'leave'`, as the card asks). The route needs it,
and the main route refuses it. So the leave purpose is known before the hello (by the route) and again in the hello.

## Recommendation

Build option B. New value for who unlinked: **`'uninstall'`** (meaning "the computer left itself when its runner was
uninstalled").

## Design

### 1. Shared protocol (`packages/shared/src/protocol/runner.ts`)

```ts
/** Path of the one-shot leave socket (GWP-779). Same subprotocol and Authorization header as /api/runner/ws. */
export const RUNNER_LEAVE_PATH = '/api/runner/leave';

// HelloSchema: one new optional field (old servers strip it; the main route refuses a hello that carries it)
  /** GWP-779: this connection only says the computer leaves (sent on RUNNER_LEAVE_PATH only); it runs nothing. */
  purpose: z.literal('leave').optional(),

/** Runner -> server, leave socket only: unlink this workstation (after a hello with purpose 'leave'). */
export const WorkstationLeaveSchema = msg('workstation.leave', {});
/** Server -> runner, leave socket only: the answer; the server closes the socket after it. */
export const WorkstationLeftSchema = msg('workstation.left', {
  ok: z.boolean(),
  /** ok: the workstation was already unlinked before this request. */
  alreadyUnlinked: z.boolean().optional(),
  /** not ok: why (LEAVE_REFUSALS; a string on the wire so a newer reason never fails an older runner's parse). */
  reason: z.string().max(80).optional(),
});
export const LEAVE_REFUSALS = ['hello_first', 'not_leave_hello', 'not_signed', 'not_a_runner', 'server_error'] as const;
/** What the leave socket accepts from the runner. */
export const LeaveRunnerToServerSchema = z.discriminatedUnion('type', [HelloSchema, WorkstationLeaveSchema]);
```

Keep `workstation.leave` and `workstation.left` **out of** `RunnerToServerSchema` and `ServerToRunnerSchema`. A normal
connection then can never carry them: an unknown type is only logged as "invalid runner message". This also leaves
`handlers.handle`, the ack lists and the runner's main client untouched. Export the new names from the shared index the
same way as the other protocol exports. Add one paragraph to `docs/ARCHITECTURE.md` (runner protocol section,
around line 1712) about the leave socket.

### 2. Event and unlink (`packages/shared/src/events/workstation.ts`, `apps/server/src/commands/workstations.ts`)

- `WorkstationUnlinked.by`: `z.enum(['owner','admin','signed_required','uninstall'])`, with a doc line for
  `uninstall`. Export the type: `export type WorkstationUnlinkedBy = EventOf<'WorkstationUnlinked'>['payload']['by']`
  (or `z.infer` of the enum) and use it in `unlinkWorkstationIn`'s `by` parameter instead of the literal union.
- The DevOps failure text (`why`) gets a third branch for `by === 'uninstall'`: `The workstation "<name>" left
  Guildwise when its runner was uninstalled, so this request cannot run. Pair a computer and ask once more.` The
  `owner`, `admin` and `signed_required` texts stay byte for byte as they are (no change to Unpair).
- No migration: `by` is stored only in the event JSON.

### 3. Server: the leave socket (new `apps/server/src/runner-gateway/leave.ts`, wired in `gateway.ts`)

**Token lookup, shared.** Move the lookup part of `authenticate` into a small function in `gateway.ts` (or
`leave.ts`):
`lookupRunner(ctx, authorization) → {ok:true, ws:{id,user_id}} | {ok:false, code, reason}`. It covers the bearer
prefix, `token_hash`, `promoteRotatedToken`, `status='active'`, the owner's status, and the same close code and reason
for every case as today (4401 `unauthorized`, `SIGNED_RUNNER_CLOSE_CODE` with `UNPAIRED_CLOSE_REASON` while "Only signed
runners" is on, 4403 `workstation unpaired`, 4403 `account deactivated`). `authenticate` calls it and then does what it
does today (builds the `RunnerConn`, `registry.set`, supersede). Its behaviour must not change. The existing
`runner-gateway.test.ts` and `signed-runner-sweep.test.ts` cover it.

**Route.** In `RunnerGateway.register`:
`app.get(RUNNER_LEAVE_PATH, { websocket: true }, (socket, req) => handleLeaveSocket(this.ctx, socket, req.headers.authorization))`.

**`handleLeaveSocket`.** State machine with an in-order promise chain, like `onConnection`. Never registered, no ping,
no `noteAlive`, no events on close.

```
lookupRunner fails                → socket.close(code, reason); stop.
idle timer LEAVE_IDLE_MS = 30 s    → close(1008/4408 'leave timed out') if no reply was sent yet.
frame not JSON / fails LeaveRunnerToServerSchema → reply {ok:false, reason:'not_leave_hello'}; close. Nothing unlinked.
frame 'workstation.leave' before a proven hello  → reply {ok:false, reason:'hello_first'}; close(WS_CLOSE.forbidden). Nothing unlinked.
frame 'hello':
   purpose !== 'leave'              → reply {ok:false, reason:'not_leave_hello'}; close.
   simulation workstation          → reply {ok:false, reason:'not_a_runner'}; close.
   checkReleaseProof(ctx.config, hello.runnerVersion, hello.release) not ok
                                   → reply {ok:false, reason:'not_signed'}; close.   (no DB write, no sweep;
                                      the same with "Only signed runners" on or off)
   else proven = true (no reply yet).
frame 'workstation.leave' after proven:
   withAppendTx(ctx.pool, async (tx) => {
     const ws = await one(tx, 'SELECT user_id, status FROM workstations WHERE id=$1 FOR UPDATE', [id]);
     if (ws?.status !== 'active') return { already: true };
     await unlinkWorkstationIn(ctx, tx, ws.user_id, id, ws.user_id, 'uninstall', runnerActor(id));
     return { already: false };
   })
   → reply {ok:true, alreadyUnlinked?}; ctx.log.info({workstationId}, 'workstation left on uninstall'); close(1000).
   DB error → log, reply {ok:false, reason:'server_error'}; close.
any frame after the reply          → ignored.
```

- The reply is sent with `makeEnvelope('workstation.left', …)` and then the socket is closed (`1000` on success,
  `WS_CLOSE.forbidden` on refusal). The `WorkstationUnlinked` event closes a main runner socket of the same workstation,
  if one is still connected, through the existing `onEvent`. The leave socket is not in the registry, so that close
  does not touch it.
- The actor is `runnerActor(id)`. `actorUserId` and `wsOwnerId` are both the workstation owner. This is the same shape
  as the sweep's system call. Check that `devopsRetireEvents`/`settleSwitchItemsOn` accept the owner id as `by`: they
  get a user id today.
- Read `simulation_org_id` together with the token lookup or in the hello step: simulated workstations are not runners.

**Main route refuses a leave hello.** In `onConnection`, before `checkHelloRelease`: when `parsed.data.type === 'hello'
&& parsed.data.purpose === 'leave'`, set `refused = true`, call `socket.close(WS_CLOSE.forbidden, 'leave hello on the
runner socket')` and return. This happens without `checkHelloRelease`, so no sweep and no write, and without
`handlers.handle`. Only a non-Guildwise client could send this. It keeps the rule "a leave hello never starts a working
runner".

**Why this is never weaker than the signed hello.** The token check is the same rule as the main socket. The proof is
required **always**: it is stricter than the main socket when "Only signed runners" is off, where an unsigned hello is
allowed. One consequence: a server without a trusted release key (`RUNNER_RELEASE=dev`, `no_trusted_key`), or a dev
runner without a proof, can never use leave. It gets the retire-by-hand fallback. That is what criterion 5 asks for.

### 4. Runner: the leave client and command

**`apps/runner/src/connection/leave.ts`** (modelled on `rotate.ts`):

```ts
export type LeaveOutcome = 'left' | 'already_unlinked' | 'refused' | 'older_server' | 'unreachable';
export interface LeaveResult { outcome: LeaveOutcome; detail: string }
/** Never rejects; resolves within timeoutMs (default 15 s) whatever the server does. */
export function leaveServer(opts: {
  url: string; token: string; hello: Record<string, unknown>; timeoutMs?: number;
}): Promise<LeaveResult>;
export function toLeaveUrl(serverUrl: string): string; // like toWsUrl, with RUNNER_LEAVE_PATH (put it beside toWsUrl in client.ts)
```

- On `open`: send `makeEnvelope('hello', hello)`, then at once `makeEnvelope('workstation.leave', {})`. The server
  handles frames in order.
- Message `workstation.left` (parsed with `WorkstationLeftSchema.safeParse`): `ok` gives `left`, or
  `already_unlinked` when `alreadyUnlinked`. Not ok gives `refused` with the reason. Every other frame is ignored:
  nothing is acked and nothing runs.
- `unexpected-response`: 404, 405 and 400 (and any non-101 that is not 401/403) give `older_server`: "this server
  does not know workstation.leave (older version) or a proxy blocks /api/runner/leave". 401/403 give `refused`.
- Close before a reply: 4403 with reason `UNPAIRED_CLOSE_REASON` gives `already_unlinked`. 4401,
  `SIGNED_RUNNER_CLOSE_CODE` and 4403 with another reason give `refused` (token not accepted). Any other close code
  gives `older_server` when no reply came. The server answers a valid leave before it closes, so silence means it did
  not understand.
- `error` (ECONNREFUSED, DNS, TLS) or the timer gives `unreachable`. `handshakeTimeout` is the same `timeoutMs`.
- Always `ws.close()`/`terminate()` and `clearTimeout` once settled.

**Hello for a leave.** It is minimal, the same shape as the refused hello in `Runner.buildHello` (`runner.ts:3672`):

```ts
{ runnerVersion: RUNNER_VERSION, protocol: 1, platform: platform(), hostname: hostname(), runtimes: [], repos: [],
  vaults: [], activeShifts: [], outboxPending: 0, purpose: 'leave', release: proof }
```

- The proof is `currentReleaseProof(RUNNER_VERSION)`.
- Without a proof, do not connect. Return `{outcome:'refused', detail:'this runner is not a signed release, so the
  server would refuse it'}`.

**Command `guildwise-runner leave <pairing>`** (in `cli.ts` beside `unpair`; the selector is resolved the same way:
id, name or workstation id):

- Options: `--data-dir`, `--json`, `--timeout <seconds>` (default 15, at most 60).
- Steps: load the pairing's config (token, `serverUrl`), build the hello, call `leaveServer`, print the result.
- It does **not** forget the pairing. That stays `unpair`. Text on success: `<label> left <serverUrl>: Guildwise
  unlinked it, released its cards and stopped accepting its token. Run \`guildwise-runner unpair <id>\` to forget it on
  this machine.` Text on failure: `Could not tell <serverUrl> (<detail>). Retire <label> in Guildwise by hand
  (Computers page).`
- `--json` prints exactly one line, `{"outcome":"…","detail":"…","serverUrl":"…"}`, and nothing else on stdout.
- Exit code 0 for `left` and `already_unlinked`, 1 otherwise.
- It may run while the runner service runs. The leave socket does not supersede it, and the unlink then closes the
  runner with 4403, which it already handles as "unpaired by the server". The help text says "tell the server this
  computer leaves (unlinks it there)".

### 5. `guildwise-admin uninstall` (`apps/runner/admin/guildwise-admin.cjs`)

- **Step `pairings`.** For each `s` of `ctx.servers`, in order and independently:
  1. `const c = asRunner(sys, u, ['leave', s.id, '--json', ...dataDirArgs])`, then
     `sys.run(c.cmd, c.args, { timeoutMs: 45000, allowFail: true })`. Run it as the runner user or, in `--user` mode,
     as the person, exactly like `unpair`. Root never runs runner code.
  2. Parse the last stdout line as JSON, as data. On a parse error, a non-zero code without JSON, or a timeout, the
     result is `{outcome:'not_told', detail:'the runner on this computer could not ask the server (too old or it failed)'}`.
     An installed runner older than this release answers "unknown command".
  3. Record the outcome in `ctx.left[s.id]` and print one line:
     - left: `Guildwise <serverUrl> unlinked <label>.`
     - already unlinked: `<label> was already unlinked on <serverUrl>.`
     - otherwise: `Could not tell <serverUrl> that <label> leaves (<detail>): retire it in Guildwise (Computers page)
       by hand.`
  4. Then the existing `unpair` call, unchanged.

  An exception or failure for one server never stops the loop.
- **Progress record.** After each leave attempt, rewrite the record (`writeRootFile`, 0600) with `left: [<ids that
  ended left or already_unlinked>]`. On a second run after an interruption, a server whose pairing is already gone
  (so leave cannot run) counts as left only if the record says so. Otherwise it gets the retire line. `readServersFrom`
  ignores unknown fields today: validate `left` as an array of ids that appear in `servers`.
- **Before confirmation (`retireLines`).** Change the text to `Guildwise is told: <label> leaves <serverUrl>. If that
  server cannot be reached, you retire it there by hand (Computers page).` The dry run stays read-only and contacts no
  server.
- **End summary.** Print `Still to do: retire <label> on <serverUrl> in Guildwise (Computers page).` only for servers
  that were not left. For the others print `<label> is unlinked on <serverUrl>.` The exit code stays 0 when only
  servers failed (criterion 4).
- **Order.** The leave runs in step `pairings`: after the service is stopped, before `unpair`, and long before the home
  folder (token, runner root with the proof) is removed. Criterion "keys removed only after the leave attempt" holds by
  construction. A test asserts the order of calls.
- `docs/RUNNER.md`, the "Uninstalling a runner" section from GWP-776: replace "Guildwise is not told" with the new
  behaviour and the fallback. Add `guildwise-runner leave` to the runner command list. In `docs/SELF-HOSTING.md:272`,
  add `/api/runner/leave` to the WebSocket paths a self-hosted proxy must pass. GWP-777 (the web help page) is in the
  same group: its texts must say "Guildwise is told when it can be reached".

### 6. Web: show the reason (`packages/shared/src/api/agents.ts`, `queries/move-targets.ts`, `pages/Workstations.tsx`)

- `AgentHomeSchema` gets `unlinkedBy: WorkstationUnlinkedBySchema.nullable().optional()` (additive).
- `agentHomes` fills it for unlinked rows. The query adds:
  `LEFT JOIN LATERAL (SELECT e.payload->>'by' AS by FROM events e WHERE e.stream_id = 'workstation-' || w.id::text
  AND e.type = 'WorkstationUnlinked' ORDER BY e.seq DESC LIMIT 1) ub ON w.status <> 'active'` and `ub.by` in the
  select and the `GROUP BY`. This is the same lookup `signed-sweep.ts` uses. It maps to null for active workstations.
- `StrandedWorkstations` shows one muted line under the name with a label map in a small helper (e.g.
  `unlinkReasonText(by)` in `pages/Workstations.tsx` or `lib/`):
  - `uninstall`: "Left Guildwise when its runner was uninstalled"
  - `owner`: "Unpaired by its owner"
  - `admin`: "Unpaired by an administrator"
  - `signed_required`: "Unpaired: it ran an unsigned or outdated runner"
  - null: nothing
- The Hand over and Move all buttons stay as they are.
- Update the mock in `apps/web/src/mocks/handlers-agent-move.ts` (and `handlers.ts:538` where the mock unlinks) so the
  dev mock shows the line.

### 7. Hand-over of the agents (criterion 7)

Nothing new. The unlink is the same transaction as Unpair. Non-DevOps agents stay active on the unlinked workstation,
so it appears under "Removed workstations with agents", where Hand over agents (`retireWorkstation`) and Move all work
as after an Unpair today. A server test proves it.

## Files to change

| File | Change |
|---|---|
| `packages/shared/src/protocol/runner.ts` | `RUNNER_LEAVE_PATH`, `hello.purpose`, `WorkstationLeaveSchema`, `WorkstationLeftSchema`, `LEAVE_REFUSALS`, `LeaveRunnerToServerSchema` |
| `packages/shared/src/events/workstation.ts` | `'uninstall'` in `WorkstationUnlinked.by`, exported enum/type |
| `packages/shared/src/api/agents.ts` | `AgentHomeSchema.unlinkedBy` |
| `apps/server/src/runner-gateway/leave.ts` (new) | `handleLeaveSocket` |
| `apps/server/src/runner-gateway/gateway.ts` | shared `lookupRunner`, leave route, main route refuses a leave hello |
| `apps/server/src/commands/workstations.ts` | `by` type, `uninstall` DevOps text |
| `apps/server/src/queries/move-targets.ts` | `unlinkedBy` |
| `apps/runner/src/connection/leave.ts` (new), `connection/client.ts` | `leaveServer`, `toLeaveUrl` |
| `apps/runner/src/cli.ts` | `leave <pairing>` command |
| `apps/runner/admin/guildwise-admin.cjs` | leave per server in step `pairings`, record `left`, texts |
| `apps/web/src/pages/Workstations.tsx`, mocks | reason line |
| `docs/RUNNER.md`, `docs/SELF-HOSTING.md`, `docs/ARCHITECTURE.md` | as above |

## Risks

- **Trust path.** The leave route is a new entry point. It uses the same token rule (shared function) and always
  requires a valid release proof. Both refusals are tested with the setting on and off. A token alone can already do
  far more on the main socket, so leave adds no new power, only a new effect (unlink), and only for the token's own
  workstation.
- **Refactoring `authenticate`.** Only the lookup moves. The close codes and reasons must stay identical: run
  `runner-gateway.test.ts`, `signed-runner-sweep.test.ts`, `signed-runner-setting.test.ts` and `rotate`-related
  tests.
- **Self-hosted proxies** that whitelist paths give "could not tell" until they add `/api/runner/leave`. This is the
  safe fallback, and it is documented.
- **Older installed runner** (no `leave` command) under a newer `guildwise-admin` gives `not_told` and the retire line.
- **Uninstall time.** At most about 45 s per server in the worst case (15 s client timeout plus process start). It is
  bounded and never hangs.
- **The `by` enum is widened.** The event is read by the sweep queries by exact value, so `uninstall` never counts as
  `signed_required` (no reinstall mail).

## Acceptance criteria → design → tests

| # | Criterion | Design | Test |
|---|---|---|---|
| 1 | Reachable server: not active, cards released, shifts stopped, token refused | §3 leave → `unlinkWorkstationIn(…,'uninstall')` | **server** `apps/server/test/workstation-leave.test.ts`: pair a signed runner (`proofFor`, `TEST_PUBKEY` env as in `signed-runner-sweep.test.ts`), claim a card on it, open a shift. A raw `ws` client on `/api/runner/leave` sends hello(purpose leave, proof) + leave. Expect reply `ok:true`, `status='unlinked'`, a `WorkstationUnlinked` event with `by='uninstall'` and a runner actor, `ClaimReleased` `workstation_unlinked`, the shift ended `lost`, pending `runner_commands` failed. A `FakeRunner.connect` with the old token on `/api/runner/ws` is closed 4403 `workstation unpaired`. A second leave with the same token is closed 4403 (runner sees `already_unlinked`). |
| 2 | Leave connection gets no work | §3: never registered, never `RunnerHandlers.hello` | **server**: queue a `runner_commands` row (`enqueueRunnerCommand`) and a dispatchable card for the workstation, trigger the dispatcher during the leave. The leave socket receives exactly one frame (`workstation.left`). `ctx.services.runners.get(id)` stays undefined during the leave. No `WorkstationConnected` event. A FakeRunner already connected on the main socket is not superseded (no 4409) until the unlink closes it with 4403. Also: a hello with `purpose:'leave'` on `/api/runner/ws` is closed 4403 and nothing is unlinked. |
| 3 | Several servers, each one left, one failing does not stop the others | §5 loop | **runner** `apps/runner/test/admin-uninstall.test.ts` (fake system): two pairings. The handler answers `runuser … leave A --json` with `{"outcome":"left"}` and makes `leave B` fail (`unreachable`, and in a second case a non-JSON "unknown command"). Both leaves are called, both unpairs are called, exit 0. |
| 4 | Unreachable, refused or older server: uninstall completes, names the server, retire by hand | §4 outcomes, §5 texts | **runner** `apps/runner/test/leave-server.test.ts` with a stub `ws` server (or extend `test/fake-server.ts`): success; refused reply (`ok:false`); 404 upgrade gives `older_server`; a server that accepts and never answers gives `older_server` or `unreachable` within `timeoutMs` (use 200 ms); a closed port gives `unreachable`; 4403 `workstation unpaired` gives `already_unlinked`. All resolve, none rejects or hangs. Plus a `leave` CLI test for `--json` and exit codes. **admin**: output names server B with "retire … by hand (Computers page)". The end summary lists only B under "Still to do". The call order is leave A < unpair A, leave B < unpair B, and both come before the home removal (`rmSync` of the home) and `userdel`. A rerun after an interruption past step `pairings` prints the retire line only for servers not in the record's `left`. The dry run makes no `leave` call. |
| 5 | Only its own signed runner; refusals unlink nothing; setting on and off | §3 checks | **server**, `describe.each` over `requireSignedRunners` on/off (`setSecuritySetting`): unsigned hello (no `release`), bad signature (tampered minisig), wrong version, a leave before the hello, a hello without `purpose`, another workstation's token (it can only unlink itself: workstation A stays active when B's token leaves), an unknown token. Each: no `WorkstationUnlinked` event, `status='active'`, `release_signed` unchanged (no write, no sweep), and the reply or close as specified. |
| 6 | New value recorded and shown | §2, §6 | **server**: `by='uninstall'` in case 1. **server** `agentHomes`: `unlinkedBy` = `uninstall` for the left workstation, null for active. **web** test (`apps/web/src/test/…stranded…`): the Stranded section renders "Left Guildwise when its runner was uninstalled". The existing owner/admin unlink test still passes with its own label. |
| 7 | Agents can be handed over like after Unpair | §7, reused unlink | **server**: after the leave, a non-DevOps agent stays active on the unlinked workstation. `retireWorkstation` (or the move-all route) hands it to a second workstation exactly as in `workstation-retire.test.ts`. |
| 8 | Tests cover 1 to 5 | as above | as above |

Existing behaviour to re-run (regression): `workstation-unpair-devops.test.ts`, `workstation-retire.test.ts`,
`runner-gateway.test.ts`, `signed-runner-sweep.test.ts`, `signed-runner-setting.test.ts`, the shared protocol tests,
`apps/runner/test/rotate-token.test.ts`, `apps/runner/test/admin-uninstall.test.ts`. No E2E spec changes. Manual UAT
as in the card's test plan: Workstations page shows the reason, cards released; with the server stopped the
retire-by-hand line appears.
