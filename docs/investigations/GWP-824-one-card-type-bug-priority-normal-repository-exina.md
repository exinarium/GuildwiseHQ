# GWP-824: a freshly paired computer shows its setup notice on the Desk at once

## The question

A runner that has not finished its first-time questions reports the local step
`{ key: 'setup', kind: 'setup', summary: 'finish the first-time questions on this computer' }` at welcome
(`apps/runner/src/runner.ts:1998`). The server turns each reported step into one Desk notice per organization
(`syncLocalStepNotices`, `apps/server/src/commands/workstation-notices.ts:368`). When the workstation serves no
organization at that moment, the org list is empty and nothing is raised. The notice only appears when a later
`approvals.held` re-sends the list, or after a reconnect.

What has to change so that the notice is on the Desk as soon as the workstation serves an organization, exactly once
per organization, and closes when the questions are answered?

## Findings

### Where the step list lives today

- `RunnerHandlers.approvalsHeld` (`apps/server/src/runner-gateway/handlers.ts:2072`) stores `msg.steps` on the live
  connection (`conn.localSteps`, `registry.ts:96`, memory only), then calls `syncLocalSteps(conn)` fire-and-forget.
- `hello` (`handlers.ts:1481`) resets `conn.localSteps = []`. The runner sends `approvals.held` again right after
  `welcome` (`approvals.publish(true)`, `runner.ts:2037`), always with `steps` because the runner always has a CLI
  text (`localCliText()`).
- `syncLocalSteps` is also called after a `shift.rejected` (`handlers.ts:450`).
- Readers of `conn.localSteps` elsewhere: `localAuthorityDto` (`queries/misc.ts:742`) and the passkey page
  (`commands/passkeys.ts:386`). Both read it through `ctx.services.runners.get(workstationId)`.

So the list **is already kept** per workstation, even when it serves no org, for as long as the runner is connected.
It is lost only when the runner disconnects, and a reconnect sends it again at once.

### Which organizations get the notice

`syncLocalStepNotices` uses `agentOrgs(tx, ws.id)` (orgs with an active agent on the workstation) and, when that is
empty, every org with a `workstation_org_serving` row switched on. `reconcile(...)` is idempotent per
`(key, org)`: an open notice with the same title and body is left alone; a notice for an org no longer wanted is
resolved ("Fixed: this no longer needs attention."). All callers run inside `withAppendTx`, which takes the global
append lock before reading, so two concurrent syncs cannot both create the same notice.

### Where a workstation starts serving an organization

| Path | Events in one transaction | New org in `agentOrgs`? |
| --- | --- | --- |
| `pairRunner` (`commands/workstations.ts:234`) | `WorkstationPaired`, `WorkstationOrgServingSet` per owned org, DevOps `AgentHired` per org, CEO bind | yes (DevOps) |
| `acceptInvitationExisting` (`commands/invitations.ts:575-617`) | `WorkstationOrgServingSet` (`accept`), then `hireDevopsForOrgIn` | yes (DevOps) |
| `serveOnHireIn` from `hireAgentIn` (`commands/workstation-serving.ts:60`) | `WorkstationOrgServingSet` (`hire`), DevOps hire when active member, the hired `AgentHired` | yes |
| `setWorkstationServing` on (route `PUT /api/workstations/:id/orgs/:orgId`) | `WorkstationOrgServingSet` (`works_for`), DevOps hire when active member | yes for a member; a guest gets no agent |
| `setWorkstationServing` off | `WorkstationOrgServingSet` false, agents needs_rehome, DevOps retired | org leaves |

Pairing itself is not the gap: pairing happens before the runner's first connection, so at the first welcome the
owned orgs are already served. The gap is every path that adds an org **after** the runner reported its steps:
an owner who pairs before having an organization (accept of an `org_owner` invitation with the existing computer), a
member who accepts or switches "Works for" on, a hire onto the computer, and a second organization later.

### A hook that already fits

`RunnerGateway` subscribes to the event store (`gateway.ts:63`, `onEvent` at `gateway.ts:448`). The notifier
delivers each **committed** event in seq order, and a handler error is isolated (`pg-event-store.ts:172`). The gateway
already reacts to `AgentRetired`, `ProjectShareAccepted` and others by working on the connected runner
(`this.handlers.matchRepos(conn)`, `this.deliverPending(...)`). When the subscriber sees the serving event, the whole
transaction has committed, including the DevOps hire that puts the new org into `agentOrgs`.

### E2E today

- The E2E default runner is paired by `MEMBER`, who owns the seeded org (`e2e/support/seed.ts`), so the workstation
  serves that org from pairing. `pairRunner` in `e2e/support/runner.ts` writes no `setupDone`, so these runners
  **already** raise the setup notice at their first `approvals.held` today. `consultations.spec.ts:356` already
  filters `subkind <> 'workstation_local_step'` for this reason.
- After this fix, the notice also appears for E2E runners that get an org only after they connect: a second user's
  runner that later accepts or switches "Works for" on, or a hire onto it.
- `setupDone` can only be written before a test runner's first start (`ownerSetupBeforeStart`), and never inside an
  agent session (`assertOwnerTerminal` throws, `IN_AGENT_SESSION`). A blanket `setupDone` default inside `pairRunner`
  would therefore throw in every tester shift and break every spec there. It would also hide the step from the specs
  that show it on purpose (`e2e/video/governance.spec.ts:121`, the combined specs).

## Options

**A. Re-sync from the connection on the serving events (registry, no migration).**
In the gateway's `onEvent`, on `WorkstationOrgServingSet`, `AgentHired` (with a workstation) and `AgentRehomed`, look up
the live connection of that workstation and re-run `syncLocalSteps(conn)` from `conn.localSteps`. Offline runner:
nothing to do now; its reconnect sends `approvals.held` within seconds, and that sync sees the new org.
+ Zero schema change; the same reconcile path; runs after commit, so it can never fail or roll back the pairing, hire
or invitation; covers every serving path (including the data migration and any future one) in one place.
− While the runner is offline the new org gets the notice only at reconnect. This matches the other live
workstation state (held items, steps on the Computers page) that is memory-only, and an offline runner's list is
stale anyway.

**B. Persist the last list (`workstations.local_steps jsonb`) and re-sync inside the serving transactions.**
+ Works with the runner offline.
− A migration and a second source of truth that goes stale (setup can finish while the runner is off). It must be
called from four commands, inside their transactions, so a sync error could roll back a pairing or hire unless each
call is wrapped. `syncLocalStepNotices` also opens its own transaction, so it would need a `tx` variant.

**C. Ask the runner to re-send (`approvals.republish` command).**
− Needs a runner protocol change; the card forbids runner changes, and the server already holds the list.

## Recommendation

Option A. The requirement "keep the last reported list even when it serves no org" is already met by
`conn.localSteps`; the requirement's fallback "asks the connected runner to re-send" is met by the runner's own
re-send on every welcome. Add one guard so a re-sync never runs on an empty list the runner has not reported yet.

## Design

### 1. `apps/server/src/runner-gateway/registry.ts` (RunnerConn)

Add two fields beside `localSteps`:

```ts
/** GWP-824: the runner sent `steps` on this connection (until then `localSteps` is only the hello reset). */
localStepsReported?: boolean;
/** GWP-824: local step notice syncs of this connection run one after the other (the chain's tail). */
localStepSync?: Promise<unknown>;
```

### 2. `apps/server/src/runner-gateway/handlers.ts`

- `hello` (around line 1481): next to `conn.localSteps = []`, set `conn.localStepsReported = false`.
- `approvalsHeld`: `if (msg.steps !== undefined) { conn.localSteps = msg.steps; conn.localStepsReported = true; }`.
- One private queue helper, used by **every** caller of `syncLocalSteps` (`approvalsHeld`, the `shift.rejected` case
  at line 450, and the new resync). Each queued run reads `conn.localSteps` when it starts, so the last run always uses
  the newest list. Without it, a serving re-sync that read the old list could commit after the "answered" report and
  bring the notice back.

```ts
private queueLocalStepSync(conn: RunnerConn): Promise<void> {
  const next = (conn.localStepSync ?? Promise.resolve())
    .then(() => this.syncLocalSteps(conn))
    .catch((err) => this.ctx.log.warn({ err }, 'local step notices not synced'));
  conn.localStepSync = next;
  return next;
}

/**
 * GWP-824: the workstation started (or stopped) serving an organization: raise, keep or close its local step notices
 * from the list its runner last reported on this connection. Nothing when the runner is offline or has not reported
 * yet (its next `approvals.held` syncs with the new organizations).
 */
async resyncLocalSteps(workstationId: string): Promise<void> {
  const conn = this.ctx.services.runners.get(workstationId);
  if (!conn || !conn.localStepsReported) return;
  await this.queueLocalStepSync(conn);
}
```

Replace the two `void this.syncLocalSteps(conn).catch(...)` calls with `void this.queueLocalStepSync(conn)`.
`syncLocalSteps` itself is unchanged (it still calls `resendCancelled`, which sends at most once per connection and
request, so a repeat is harmless).

### 3. `apps/server/src/runner-gateway/gateway.ts` (`onEvent`)

Add the cases. Do not `await` the sync (the notifier loop must not wait on Desk work); the helper already catches.

```ts
case 'WorkstationOrgServingSet': {
  // GWP-824: on or off, the workstation's local step notices follow the organizations it serves
  const p = (e.event as EventOf<'WorkstationOrgServingSet'>).payload;
  void this.handlers.resyncLocalSteps(p.workstationId);
  return;
}
case 'AgentHired':
case 'AgentRehomed': {
  const p = e.event.payload as { workstationId?: string | null; fromWorkstationId?: string | null };
  for (const id of new Set([p.workstationId, p.fromWorkstationId].filter((x): x is string => !!x)))
    void this.handlers.resyncLocalSteps(id);
  return;
}
```

Check that no other `case 'AgentHired'` / `'AgentRehomed'` exists in that switch (today there is none). Serving off
also re-syncs, so an org that is switched off loses its notice at once (the constraint "never shown in an
organization the workstation does not serve").

### 4. `apps/server/src/commands/workstation-notices.ts`

**No change.** Texts, keys (`local_step:<ws>:setup`), the org selection (`agentOrgs`, else the serving rows) and
`reconcile` stay as they are. Every path in the card adds an agent in the new org in the same transaction (DevOps hire
on pair, accept, member "Works for"; the hired agent on a hire), so the new org is in `agentOrgs` when the subscriber
runs.

Known limit (unchanged semantics, not in this card): a workstation that already has agents in org A and is switched on
for org B as a **guest** (project member only, so no DevOps hire) gets no local step notices in B. Widening the org
set to "agents or serving" would also copy card-bound steps (held items of A's cards) into B's Desk, so it is left out;
the builder may raise it with `aom backlog suggest` if wanted.

### 5. Data model and API

No migration, no API or protocol change, no runner change.

### 6. Server tests: new file `apps/server/test/local-step-serving.test.ts`

Use `createWorld`, `FakeRunner` (as in `local-steps.test.ts`), the `joiner` / `inviteMember` pattern from
`workstation-serving.test.ts` (a fresh `t.userSession` owns no org, so its paired workstation serves nothing), and
`until(...)`. The setup step as the runner sends it:
`{ key: 'setup', kind: 'setup', summary: 'finish the first-time questions on this computer', command: `${CLI} setup` }`.
Count notices by `subkind='workstation_local_step' AND data->>'workstationId'=$ws AND data->>'key' LIKE '%:setup'`,
grouped by `org_id` and `status`.

1. **Shown at once after first serving.** Fresh user pairs; FakeRunner connects with that token; `hello` with
   `local.cli`; `approvals.held` with the setup step. Wait briefly, assert no notice. The user accepts an invitation
   to the world's org with `serveWorkstationIds: [ws]` (or `worksFor` as a member). With **no further runner
   message**, `until` exactly one open notice in that org.
2. **Exactly one.** Send the same `approvals.held` again; then close and reconnect the FakeRunner (`hello`, then the
   same `approvals.held`). Assert still exactly one open notice in org A, and no notice resolved with
   "Replaced by an up-to-date notice." (the first one was never replaced).
3. **Second org.** A second owner's org B invites the same user, who accepts with the workstation. Assert one open in A
   and one open in B. Run the hire path once too (`w.hire` onto the workstation, or `PUT` serving on again): still one
   each.
4. **Removed when answered.** `approvals.held` with `steps: []`. Assert no open notice in A or B, both resolved.
5. **No known list.** A second fresh workstation: (a) runner never connected, (b) connected with `hello` but no
   `approvals.held` yet. Make it serve an org: the call returns 200/201, no notice exists. (b) then sends the setup
   step: one notice appears (the normal path).
6. **Serving off** (covers the constraint): with the step open in A and B, switch B off
   (`PUT /api/workstations/:id/orgs/:B {serving:false}`): B's notice closes, A's stays.

Regression set to run (they share the code): `local-steps.test.ts`, `gate-fixes-5-local-step-deny.test.ts`,
`workstation-serving.test.ts`, `workstation-serving-runs.test.ts`, `devops-cancel.test.ts`, `desk-mark-read.test.ts`,
and the gateway tests that touch `approvals.held` / `shift.rejected`.

### 7. E2E (tester, Test stage; builders do not edit `e2e/**`)

- **Do not** make `pairRunner` in `e2e/support/runner.ts` write `setupDone` by default: `ownerSetupBeforeStart`
  throws inside agent sessions (`assertOwnerTerminal`), so every spec would fail in a tester shift, and specs that
  show the step on purpose would lose it.
- Owner-paired runners already show the notice today (see Findings), so the existing Desk counts already include it.
  Run the Desk suite (`desk.spec.ts`, and the specs where a second user's runner gets an org after it connects:
  team, sharing, workstation-leave, consultations, setup-hub). Where a count changes, either call
  `ownerSetupBeforeStart(home, { setupDone: true })` before that runner's first start (only outside agent sessions,
  with `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` as other specs do), or exclude
  `subkind 'workstation_local_step'` from that count as `consultations.spec.ts` does.
- New spec (preferably its own file, e.g. `e2e/tests/setup-notice.spec.ts`; the test plan names `desk.spec.ts`, which
  is also fine): a fresh user pairs a runner without `setupDone`, starts it, then makes it serve an org (accept or
  "Works for"); the Desk shows "Waiting on <computer>: finish the first-time questions on this computer" without a
  restart. Then finish setup with `guildwise-runner setup --yes` on that runner home (writes local settings: skip in
  agent sessions) and assert the notice leaves the Desk.

## Acceptance criteria → design

| Criterion | Where it is met | Test |
| --- | --- | --- |
| Notice at once after first serving, no local step, no reconnect | gateway `onEvent` `WorkstationOrgServingSet` / `AgentHired` → `resyncLocalSteps` from `conn.localSteps` | server 1, E2E new spec |
| Exactly one per org per workstation, also after `approvals.held`, reconnect, repeated serving changes | unchanged `reconcile` (same key, same text = no-op), global append lock, per-connection sync queue | server 2, 3 |
| Gone from every org's Desk when answered | runner reports the list without `setup`; `reconcile` resolves every open `(key, org)` not wanted | server 4, E2E new spec |
| Second org gets its own notice | resync on the second org's serving / DevOps hire events | server 3 |
| Automated tests for all three | `local-step-serving.test.ts` | 1-6 |
| Existing Desk specs still pass | no blanket change; tester adds `setupDone` or a subkind filter where a count changes | E2E Desk suite |
| Constraint: never fails the serving operation | runs in the event subscriber after commit; errors only logged | server 5 |
| Constraint: never in an org not served | serving off also re-syncs | server 6 |

## Risks

- **Order of syncs.** Two syncs for one connection could commit out of order (an old list after the "answered" list).
  The per-connection queue (section 2) removes that; it must be used by every caller.
- **Notifier load.** `AgentHired` now triggers a sync when the workstation's runner is connected here and has
  reported steps. It is one read plus at most a few appends, off the notifier's critical path (`void`).
- **Several server instances.** Each instance has its own registry and receives every event; only the one holding the
  runner's socket finds a connection, so only it syncs.
- **E2E.** Some count-based specs may see one more Desk item where a runner gets its org after connecting; handled in
  the Test stage as above.
