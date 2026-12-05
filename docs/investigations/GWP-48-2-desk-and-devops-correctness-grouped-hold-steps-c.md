# Desk and DevOps correctness: grouped hold steps, cancelled notices, badge count, the "raise the limit" hint

Base commit: `409b4496`. Line numbers below are from that commit.

## Question

Four defects in what the owner sees:

1. A grouped workstation hold on the Desk does not list the steps its one yes runs.
2. A CEO "needs you" notice about a DevOps request that ended as `cancelled` never closes.
3. The app badge can be higher than the Desk open count.
4. The "above the limit" local step tells the owner to run `guildwise-runner setup`. Setup cannot raise the ceiling (extra folders), and running it once reset the Docker choice.

The design must change only display, text and the notice rule. It must not change who may approve, what a hold runs or the passkey flow.

## Findings

### 1. Grouped hold steps (backlog 19)

- `apps/server/src/commands/workstation-holds.ts:273-283` stores `data.actions` (≤ 50) and `data.ranWithout` (≤ 20) on the `workstation_hold` Desk item when the hold is a group.
- `apps/server/src/queries/desk.ts` `toDeskDto` builds `data` from an allow-list. For `workstation_hold` it forwards only `devopsRequestIds` (lines 259-266), so `actions` and `ranWithout` are dropped.
- The shared DTO already declares both keys (`packages/shared/src/api/desk.ts:132-134`, with `.catch(undefined)`).
- `apps/web/src/components/WorkstationHoldDeskItem.tsx:105` renders `GroupSteps` from `item.data.actions`. That is why only the component tests show the steps.
- The outer `data` gate (desk.ts:189-196) already opens for a hold, because a hold carries `workstationId` and `key`.

Fix: one spread next to the `devopsRequestIds` one. No web or shared change.

### 2. Cancelled requests and CEO notices (backlog 18)

- `apps/server/src/ceo/notice-supersede.ts:18` has `TERMINAL = new Set(['done', 'failed'])`. It is used twice:
  - at :98, where the notice was raised while the request was *not* finished (a pending-state reminder);
  - at :105, where the request is finished *now*.
- `packages/shared/src/events/devops.ts:81` already exports `DEVOPS_REQUEST_TERMINAL = ['done', 'failed', 'cancelled']` through `@aom/shared`. `commands/devops-cancel.ts:213` uses it.
- Both uses should include `cancelled`:
  - At :105, a reminder raised while the request was queued or running now closes when the request is cancelled. This is the bug.
  - At :98, a notice raised when the request was *already* cancelled is a report, not a reminder. Like a `failed` report it stays open (test T3e, "a failure report after a retry"). That is the intended behaviour.
- The sweep runs in the CEO pass (`pass.ts:301`), the brief (`brief.ts:361`) and the snapshot (`snapshot.ts:210`). The same sweep closes done and failed requests, so no new trigger is needed.

### 3. Badge count (backlog 12)

- `apps/server/src/push/sender.ts:74-81` counts `status='open' AND DESK_VISIBLE AND NOT snoozed`.
- `listDesk` (`queries/desk.ts:466`) lists open items with `d.status='open' AND d.routed_to='manager' AND NOT snoozed`, then counts `open = openItems.length - legacyDecisions`, where legacy decisions are items with subkind `ceo_decision` (desk.ts:506-513).
- So the badge also counts agent-routed items (`routed_to='agent'`) and open legacy `ceo_decision` items.
- Scope: `listDesk` also limits to the tab's organization (`$3`) and an optional project (`$2`). The badge is per person across all organizations, which is right for an app icon. For a one-organization person (the acceptance test), the badge equals `counts.open`. For several organizations it is the sum of the tabs.
- `desk-snooze.test.ts:101-103` already asserts badge equals `counts.open`, but only with plain items.

### 4. The "raise the limit" step (backlog 9)

The runner raises a `devops.ceiling` local step in three places. All three pass `verb: 'setup'`:

| Where | Key | Summary |
|---|---|---|
| `runner.ts:1163-1170` (`ceilingStep`, called from `supervisor.ts:3918, 4907, 5068`) | `devops.ceiling:<requestId>` | DevOps needs to write in `<folder>` |
| `runner.ts:3545-3558` (request start) | `devops.ceiling:docker` / `devops.ceiling:folder:<sha16>` | DevOps asked for Docker / the folder |
| `runner.ts:4174-4179` (test services recipe) | `devops.ceiling:recipe:<projectId>` | test services ask for internet |

- `Approvals.needStep` (`policy/approvals.ts:426-454`) turns `verb` into `command = <cli> setup` with `localCommand()`. It logs `Run on this computer: <cli> setup` at :451, which is the card's "approvals.ts:451", and publishes the step with that command.
- The server turns each step into a `workstation_local_step` Desk item (`commands/workstation-notices.ts:315-375`). The body reads "On <ws>, paste this into a terminal: <cli> setup". The command is stored in `data.command`, so the Desk shows a copy box with `setup`.
- The web Workstations › Approvals list (`WorkstationApprovals.tsx:144-156`) shows the same command, plus a link to `/#ceiling`.
- The shared sentence `LOCAL_STEP_TEXT['devops.ceiling']` (`packages/shared/src/security/local-steps.ts:180-181`) ends with "…or run this there". "This" is `setup`.

What actually raises the ceiling:

- Only the local approvals page does it: `window/api.ts:671` `ceiling.set` writes `docker`, `containerEgress` and `mountRoots`. `window.js:505-526` has the section `id="ceiling"`, headed "The most DevOps may get (from a Desk click)", and the page itself says "Only this page changes it."
- The page address is `http://127.0.0.1:<port>/` (`window/server.ts:298, 465`), and the section is `/#ceiling`. The web already builds this in `LocalCommand.tsx:57-58` (`approvalsHref(port, null, 'ceiling')`). The runner knows its port (`Approvals` deps `windowPort`, set at `runner.ts:1185`). The server learns it on every connection as `conn.local.windowPort` (`runner.ts:2447-2449`; read in `queries/misc.ts:666` and `commands/passkeys.ts:375`).
- No CLI raises the ceiling. The CLI verbs are `approvals pair|devices|forget|port`, `devops grant|revoke|install|requests|agent-requests|write-folders|…` and `setup`. `setup/choices.ts:406-420` sets ceiling Docker and egress and, only on a typed Standard acceptance, adds code folders. It cannot add an extra folder, and the card forbids naming it. `approvals devices` prints the page address but changes nothing.
- The shared copy-paste grammar (`localCommandOk`) and `LocalStepSchema.command` (`protocol/security.ts:99-106`) *require* a command on every step. So simply dropping `verb: 'setup'` would make the step invalid: the runner's own `publish()` filters out steps that fail `localCommandOk` (approvals.ts:866-867), and the server would drop them too.
- The `ceilingStep` at `runner.ts:1163` has no `match`, so it is never satisfied when the ceiling is raised. It stays until its request ends (`clearStep` at runner.ts:3846) or the 24 h TTL runs out. The other two sites have a `match`.

### Optional indexes

The card page polls `GET /api/devops/requests?cardId=` every 5 s (`apps/web/src/api/queries/devops.ts:18-30`, `listDevOpsRequests` in `commands/devops.ts:573-586`).

- The card filter is `($4::uuid IS NULL OR r.card_id = $4 OR EXISTS (… pc.parked_request_id = r.id))`. That OR with a correlated EXISTS cannot use an index on `devops_requests(card_id)`. Postgres still filters the visible rows, so an index would not be used as the query is written.
- `run_environments.devops_request_id` is read through a per-row `LIMIT 1` subselect (≤ 200 rows). `run_environments` holds a handful of rows per workstation, so this is cheap.
- Decision: **no migration in this card.** The card allows indexes only if the poll needs them, and it does not.

## Options for item 4

| Option | What changes | Verdict |
|---|---|---|
| A. Keep a command, switch the verb to `approvals devices` | Runner only | Rejected. Still a "paste this" step that does not raise anything, which fails AC 4 ("following it raises the limit"). |
| B. Keep `<cli> setup` in the protocol; the server and web hide it for `devops.ceiling` | Server, web | Rejected. The runner still logs and sends `setup`, which fails "no ceiling step text contains `guildwise-runner setup`". |
| **C. A ceiling step carries no command, and the text names the page with its address** | Shared schema and text, runner, server notice text, one web list | **Chosen.** It is the only option where nothing says `setup` and the step points where the limit really changes. It is additive on the wire, and the server also strips `setup` from older runners. |

Compatibility of C:

- An older server receives a command-less ceiling step and drops it, because its schema requires `command` and the payload is parsed per step. The Desk then shows no ceiling notice until the server is updated. The server ships in the same release and updates before the runners, so this is acceptable. It is noted under Risks.
- An older runner still sends `<cli> setup` for `devops.ceiling`. The new server strips the command for that kind, so the Desk and the web never show it.

## Recommendation and design

### 1. `apps/server/src/queries/desk.ts`: forward the group steps

Replace the `devopsRequestIds` spread at lines 259-266 with one spread for `workstation_hold`:

```ts
// a grouped workstation hold: every step its one yes runs, the steps that run without one, and its DevOps requests
...(r.subkind === 'workstation_hold'
  ? {
      ...(Array.isArray(r.data.actions)
        ? { actions: (r.data.actions as unknown[]).filter((x): x is string => typeof x === 'string').map((s) => s.slice(0, 300)).slice(0, 50) }
        : {}),
      ...(Array.isArray(r.data.ranWithout)
        ? { ranWithout: (r.data.ranWithout as unknown[]).filter((x): x is string => typeof x === 'string').map((s) => s.slice(0, 300)).slice(0, 20) }
        : {}),
      ...(Array.isArray(r.data.devopsRequestIds) ? { devopsRequestIds: /* unchanged */ } : {}),
    }
  : {}),
```

The caps match the shared DTO (`max(300)`, `max(50)`, `max(20)`). A non-grouped hold has neither key, so its payload is unchanged. Do not forward any other hold key (constraint).

### 2. `apps/server/src/ceo/notice-supersede.ts`: use the shared terminal set

- In `packages/shared/src/events/devops.ts`, next to `DEVOPS_REQUEST_TERMINAL`, add:
  ```ts
  /** Is this request status finished (done, failed or cancelled)? */
  export const isDevopsRequestTerminal = (s: unknown): boolean =>
    typeof s === 'string' && (DEVOPS_REQUEST_TERMINAL as readonly string[]).includes(s);
  ```
  Check that it is exported through the package index. `DEVOPS_REQUEST_TERMINAL` already is.
- In `notice-supersede.ts`, delete line 18 and use `isDevopsRequestTerminal(d.state)` at :98 and `isDevopsRequestTerminal(req.status)` at :105. Keep the rule-2 comment and update it ("…finished now (done, failed or cancelled)"). The close note becomes "the DevOps request it was about is cancelled".
- Optional: `commands/devops-cancel.ts:213` may use the helper too. The web's `isRequestTerminal` stays as it is (not in scope).

### 3. `apps/server/src/push/sender.ts`: one filter for the badge and the Desk

In `queries/desk.ts`, next to `snoozedForUserSql`, add:

```ts
/** An open item on the person `$1`'s Desk list: routed to the manager, not snoozed by them (alias `d`). */
export const deskOpenListedSql = (nowParam: string) =>
  `(d.status = 'open' AND d.routed_to = 'manager' AND NOT ${snoozedForUserSql(nowParam)})`;
/** ...that counts as open (`counts.open`, the app badge): a legacy CEO decision is for review, not counted. */
export const deskOpenCountedSql = (nowParam: string) =>
  `(${deskOpenListedSql(nowParam)} AND COALESCE(d.subkind, '') <> '${CEO_DECISION_SUBKIND}')`;
```

- `listDesk` open query (desk.ts:466): replace `(d.status = 'open' AND d.routed_to = 'manager' AND NOT ${snoozedForUserSql('$4')})` with `${deskOpenListedSql('$4')}`. The SQL is the same, so there is no behaviour change. Keep the JS `counts.open = openItems.length - legacyDecisions` and add a comment that it is `deskOpenCountedSql`.
- `badgeCountFor`:
  ```sql
  SELECT count(*) AS n FROM desk_items d WHERE ${DESK_VISIBLE} AND ${deskOpenCountedSql('$2')}
  ```
  with params `[userId, ctx.clock.now()]`. Keep the doc comment, and add that it spans every organization of the person.

### 4. The ceiling step points at Approvals on this computer › "The most DevOps may get" (#ceiling)

**Shared (`packages/shared/src/security/local-steps.ts`)**

- Add one source for the place and the address:
  ```ts
  /** The section of the local approvals page that sets the most DevOps may get (the only place that changes it). */
  export const CEILING_SECTION = 'Approvals on this computer > The most DevOps may get';
  /** That section's address on the workstation (`/#ceiling`); null for a port that is not a TCP port. */
  export function ceilingPageUrl(port: number | null | undefined): string | null {
    return Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536
      ? `http://127.0.0.1:${port}/#ceiling`
      : null;
  }
  /** Local step kinds with no copy-paste command: done on a page, not in a terminal. */
  export const PAGE_ONLY_STEP_KINDS: ReadonlySet<string> = new Set(['devops.ceiling']);
  ```
- Rewrite `LOCAL_STEP_TEXT['devops.ceiling']` without "run this". Keep the phrase "needs a change on your computer", because `local-command.test.tsx:55` matches it. Suggested text:
  > DevOps asked for more than the limit you set on this computer (Docker, a folder, or internet for test containers). It runs without it. This needs a change on your computer: open Approvals on this computer, section “The most DevOps may get”, and raise the limit there. Only that page changes it.

**Shared protocol (`packages/shared/src/protocol/security.ts` `LocalStepSchema`)**

- `command` becomes optional. Require it for every kind except the page-only ones, and drop it for those (an older runner sends `setup`):
  ```ts
  export const LocalStepSchema = z
    .object({ key, kind, summary, command: z.string().max(900).refine(localCommandOk, 'not a local command').optional(), shiftId })
    .refine((s) => PAGE_ONLY_STEP_KINDS.has(s.kind) || s.command !== undefined, 'a command is required')
    .transform(({ command, ...s }) => (PAGE_ONLY_STEP_KINDS.has(s.kind) || command === undefined ? s : { ...s, command }));
  ```
  An invalid step is still dropped alone (`ApprovalsHeldPayloadSchema` uses safeParse per step). Every consumer now has `command?: string`. Fix the types where it is read: the server `handlers.ts:1747-1789`, `LocalStepNoticeInput`, `localStepText`, `heldDenyCommand`, and web `WorkstationApprovals`.

**Runner (`apps/runner/src/policy/approvals.ts`)**

- `needStep` takes `verb?: string`. With no verb (only allowed for a `PAGE_ONLY_STEP_KINDS` kind), it stores the step with no `command`, and still needs no `cli`.
  - `LocalStepRecord.command` becomes `command?: string`.
  - The returned value is the command or null (null for a page step; callers ignore it).
- The log line at :451:
  - For a page step: `waiting on this computer: <summary>. Raise the limit in Approvals on this computer > The most DevOps may get: http://127.0.0.1:<port>/#ceiling`, using `CEILING_SECTION` and `ceilingPageUrl(this.deps.windowPort?.())`.
  - With no port: `… (the approvals page has not started; \`<cli> approvals devices\` prints its address once it runs)`. That command only prints the address. If the builder prefers, leave it out.
  - Log again when the address changes (compare a `prev.text`, not only `prev.command`).
- `publish()` (:866-874): keep a step when `PAGE_ONLY_STEP_KINDS.has(st.kind) || localCommandOk(st.command ?? '')`, and send `command` only when it is set.
- Small helper, exported for the test: `ceilingStepHint(port, cli)` returns the sentence above. The runner log at `runner.ts:3559-3561` can reuse it.

**Runner (`apps/runner/src/runner.ts`)**

- Remove `verb: 'setup'` from the three ceiling sites (1163-1170, 3546-3558, 4174-4179).
- At 1163, also pass `match: ['folder', folder]` so the step drops as soon as the page raises the limit. This is the same rule as the request-start site and lets "following it" visibly clear the step. It changes no approval and nothing that runs.

**Server (`runner-gateway/handlers.ts`, `commands/workstation-notices.ts`)**

- `syncLocalSteps` (handlers.ts:1747) passes `command` through as optional. It also passes `windowPort: conn.local && !conn.local.windowError ? conn.local.windowPort : undefined` into `syncLocalStepNotices`, as a new optional argument.
- `localStepText(workstation, step, sentence, windowPort?)`:
  - with a command: unchanged;
  - without one (a ceiling step): body `${sentence}\n\nOn ${workstation}, open ${CEILING_SECTION}: ${ceilingPageUrl(windowPort)}`, or with no port `…open Approvals on this computer, section “The most DevOps may get”.`
  - `data`: `command` only when set; `stepKind` and `workstationName` as today. `heldDenyCommand` is called only when a command is set.
  - `reconcile` updates the body when the port changes (it compares title and body).
- Desk query and Desk page: no change. A ceiling item has no `data.command`, so `localStepBlock` is false and the Desk shows the body, which carries the address (plain `whitespace-pre-wrap` text, so it can be copied). `conn.localSteps` (handlers.ts:1733) holds the parsed steps, which no longer carry a ceiling command, so `queries/misc.ts:664` and `passkeys.ts:374` show no `setup` either.

**Web (`apps/web/src/pages/WorkstationApprovals.tsx:146-155`)**

- `LocalCommand` returns its `fallback` when there is no command. For `devops.ceiling`, pass:
  ```tsx
  fallback={<div className="flex flex-col gap-2"><p className="text-sm text-muted">{localStepText('devops.ceiling')}</p>
    {data.windowPort ? <ApprovalsLink port={data.windowPort} anchor="ceiling" /> : null}</div>}
  ```
  The link component exists already. No Desk.tsx change.

### Data model, API, migrations

- No database change.
- The wire change is additive: `LocalStep.command` is optional for `devops.ceiling`.
- The Desk DTO is unchanged: `actions` and `ranWithout` were already declared.

## Acceptance criteria → design

| AC | Covered by | Test |
|---|---|---|
| Grouped hold from GET /api/desk carries `data.actions` and `data.ranWithout`, and the real Desk lists the steps | §1 | Server, in `apps/server/test/workstation-holds.test.ts`: `syncWorkstationHolds(ctx(), ws(), [item('grp0000001', { kind: 'group', group: { members: [...], actions: ['install Chromium', 'run DevOps outside the box'], ranWithout: ['clone the repository'], shiftIds: [] } })])`, then `GET /api/desk` as the owner. The hold item's `data.actions` and `data.ranWithout` are equal to what was sent. The real Desk then renders `GroupSteps` (existing web test). |
| Non-grouped hold and other subkinds unchanged | §1 | Same file: `item('hold000002')` has no `actions` or `ranWithout` keys and keeps `workstationId` and `key`. Existing desk tests (`desk-journey-data`, `gate-fixes-3-devops-desk`, `desk-local-step`) stay green. |
| Cancel closes the needs-you notice; done and failed still close | §2 | `p3-ceo-notices.test.ts`, next to [T3a]: a needs_you notice raised while `queued`, then `UPDATE … status='cancelled'`, then `closeSupersededNotices`. The notice is answered with "…is cancelled". Repeat with `done` and `failed` (`it.each`). Also add one through the real `POST /api/devops/requests/:id/cancel` if the world fixture allows it (see `devops-cancel.test.ts`). Add to [T3e]: a needs_you raised when the request was already `cancelled` stays open. |
| notice-supersede uses the shared terminal set | §2 | Code review: no local list, and the import comes from `@aom/shared`. Optionally a shared test `isDevopsRequestTerminal('cancelled') === true`. |
| Badge equals `counts.open` with an agent-routed item, a legacy ceo_decision and a snoozed item | §3 | `desk-snooze.test.ts`: raise a normal item; raise one with `routedTo: 'agent'` (payload field, see `push.test.ts:282`); raise `{ kind: 'alert', subkind: 'ceo_decision', title: 'CEO decision: x' }` with `DeskItemCreated`; raise a fourth and snooze it. Expect `badgeCountFor(owner) === (await desk(owner)).counts.open === 1`. |
| Every ceiling step and the approvals.ts text name Approvals › ceiling with the address; none says `guildwise-runner setup` | §4 | Runner `devops-ceiling-steps.test.ts`: update the test at :66-73, which today asserts `${CLI} setup`. Build `Approvals` with `windowPort: () => 47613` and raise each of the three step shapes (request-key folder, docker and folder, recipe), driving `needStep` as the runner does or via the exported helper. Assert that each `listSteps()` record has no `command`, that the published `steps` (captured `send`) have no `command`, that each logged line contains `The most DevOps may get` and `http://127.0.0.1:47613/#ceiling`, and that no logged line or step field matches `/ setup\b/`. Also grep-style: `runner.ts` has no `verb: 'setup'` with `kind: 'devops.ceiling'`. Shared: `LocalStepSchema` accepts a ceiling step with no command, strips `<cli> setup` from a ceiling step, and still refuses a `devops.grant` step with no command. Server: `localStepText` for a ceiling step has the address and no `setup`. |
| Following the step raises the limit (UAT) | §4 | The page `ceiling.set` writes `mountRoots`, `docker` and `containerEgress` (existing). The `match` at runner.ts:1163 makes the step drop after the change. Checked by testers on UAT. |
| Indexes in a new migration if added | Not added | Not applicable (see "Optional indexes"). |

## Files to change

- `apps/server/src/queries/desk.ts`: §1 forwarding; §3 `deskOpenListedSql` / `deskOpenCountedSql`, used in `listDesk`.
- `apps/server/src/push/sender.ts`: §3.
- `apps/server/src/ceo/notice-supersede.ts`: §2.
- `packages/shared/src/events/devops.ts`: `isDevopsRequestTerminal`.
- `packages/shared/src/security/local-steps.ts`: `CEILING_SECTION`, `ceilingPageUrl`, `PAGE_ONLY_STEP_KINDS`, the new sentence.
- `packages/shared/src/protocol/security.ts`: `LocalStepSchema`.
- `apps/runner/src/policy/approvals.ts`: `needStep`, log line, `publish`, `LocalStepRecord`.
- `apps/runner/src/runner.ts`: three ceiling sites (and `match` at 1163).
- `apps/server/src/runner-gateway/handlers.ts`, `apps/server/src/commands/workstation-notices.ts`: optional command, ceiling body with address.
- `apps/web/src/pages/WorkstationApprovals.tsx`: fallback for a ceiling step.
- Tests: server `workstation-holds`, `p3-ceo-notices`, `desk-snooze`, a local-step notice test (for example `p3-local-step-dismiss` or a new `local-step-ceiling.test.ts`); runner `devops-ceiling-steps` (update and extend), `approvals-local-steps` if it asserts on the step shape; shared protocol test; web `local-command` / a WorkstationApprovals test for the ceiling fallback.

## Risks

- **Older server, newer runner:** ceiling steps without a command are dropped by an old server, so there is no Desk notice until the server is updated. The server is released first in 1.10.3, so this is accepted. The runner still logs the step with its address.
- **Older runner, newer server:** the schema transform strips `setup` from `devops.ceiling`, so the Desk shows the page and the address. It may show no address if that runner sends no `windowPort`; then it names the page only.
- **Type ripple:** `command` becomes optional on `LocalStep` and `LocalStepRecord`. Each read must handle `undefined`. TypeScript finds them.
- **Existing test pinned to the old behaviour:** `devops-ceiling-steps.test.ts:71-73` expects the `setup` command. It must be changed, not deleted.
- **Badge scope:** the badge spans all of the person's organizations, while `counts.open` is per tab. They are equal for one organization. This is the intended app-icon meaning; say so in the comment.
- **Merge noise:** GWP-64/65/66 also edit `runner.ts` in other functions. Expect a textual merge only.

## Not in this card

- No new CLI that sets mount roots (the card forbids it).
- No Desk link button for the ceiling item (it would need the port in the Desk DTO). The address in the body is enough.
- No change to the web `isRequestTerminal`.
