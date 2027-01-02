# GWP-829: the runner re-checks at once after a sign-in or access change, and open pages get the new report by themselves

## Question

Settings > Overview and Settings > Computers show the last preflight report of each computer. The runner sends that
report a minute after `welcome`, every six hours, and after "Check again" (`preflight.check`). A sign-in, sign-out or
access change for an AI provider or a code host does not trigger a report, so a fresh sign-in can look broken for hours.

The card asks for four things:

1. The runner re-runs only the affected check at once: `ai-runtime-sign-in` after an AI change, `git-host-sign-in` after a
   code host change.
2. Bursts are coalesced, and two runs of the same check never overlap.
3. The server tells the open pages that a new report exists, so they refresh within seconds.
4. Every report says when it was taken and which "Check again" request it answers. Card 2/3 (GWP-830) needs this.

## Findings

### Runner: how the report is made today

- `PreflightReporter` (`apps/runner/src/doctor/reporter.ts`) has `schedule()`, which sets a 60 s first run and then a 6 h
  interval. `runOnce()` runs the checks and sends the report. `evaluateOnce()` joins a run in progress on the same
  pairing. A process-wide `serialized` queue keeps the pairings of one runner from running checks at the same time.
- `runner.ts:1071` wires `evaluate = buildReport(await evaluateDoctor(realDoctorProbes(...)))` and
  `send = client.send('preflight.report', reportForServer(report, serverFeatures))`. `schedule()` is called on every
  `welcome` (`runner.ts:1995`) and `stop()` on shutdown (`runner.ts:2911`). `preflight.check` answers at once and then
  calls `void this.preflight.runOnce()` (`runner.ts:7092`).
- `evaluateDoctor` (`doctor/run.ts:71`) runs the legacy checks first (they include `scanAllRepos`), then five "new" checks
  in parallel, each wrapped in `withTimeout`. Two of these checks matter here:
  - git host: `gitHostCheck({connections: await p.gitConnections(), remotes, liveSsh, github})`, timeout 30 s. It
    gives one record, id `git-host-sign-in`. `remotes` comes from the legacy repo scan (`legacy.scanned`).
  - AI: `aiSignInCheck(p.ai)`, timeout 20 s. It gives one record, id `ai-runtime-sign-in`.
- Each check gives exactly one record, so a partial re-check can replace one record by id in the last full report.

### Runner: where sign-in and access changes already arrive

The runner already has two places that see these changes, and each already detects whether something changed:

| Place | Called after | Detects a change |
|---|---|---|
| `reportRuntimes()` (`runner.ts:3504`) | Claude main or extra account login changes (`claudeAccounts.onChange`, `probeAccountLogins` via the credential-file watch, `claude.afterChange` from the integrations sign-in), Codex/Gemini `loginRuntimes.afterChange` and registry `onChange`, `provider.key.set/clear`, `provider.account.promote` ("Make main"), `claude.account.ensure`, `provider.endpoints.set`, runtime install, the office key page, the periodic rescan | `changed = lastRuntimes !== undefined && key !== lastRuntimes` |
| `reportGit(force)` (`runner.ts:3968`) | `welcome` (force), `github.access` (sets `lastGit=''` first), `git.ssh` (force, also on error), the marker watch `startGitWatch` (every 10 s, `reportGit(false)`), the periodic rescan | `key === lastGit` (connections without `checkedAt`, plus status token keys) |

Every code host sign-in path ends in `touchRecheck` (the recheck marker file): `GitHubIntegration` (integrations/github.ts,
5 places), `forge-tokens.ts` (Bitbucket, GitLab, Azure and other tokens, 4 places), `setup/github-choice.ts` (terminal),
`forge/agent-git.ts` and the CLI `git-connect` / token commands (`cli.ts`). The in-process integrations get
`touchRecheck: () => touchRecheck(this.paths.secrets)` (`runner.ts:2128`). The watch picks up the marker within 10 s and
calls `reportGit(false)`. Jira, WhatsApp, Google Sheets and automated apps touch the same marker, so a touch alone does
not mean the code host changed. The change detection in `reportGit` does tell the two apart.

`setup/connect-terminal.ts` (terminal login) writes the credential files. The account registry watch picks those up
in-process and ends in `reportRuntimes()`. `devops/home-secrets.ts` only hides sign-in folders from DevOps boxes and is
not a finish point. No change is needed in either file.

### Server

- `applyPreflightReport` (`apps/server/src/commands/preflight.ts:24`) parses `{version, checkedAt, checks}` with a
  non-strict `z.object`, so unknown fields are dropped and an older server accepts new fields. It stores `preflight`, and
  `preflight_checked_at` is set to the **server receive time** on purpose, because the runner clock can be skewed.
- `requestPreflightCheck` stores `preflight_requested_at` and queues `preflight.check {}`. The payload schema is
  `z.object({}).strict()` (`packages/shared/src/protocol/runner.ts:2110`), so **an older runner throws on any new field**.
  A new field may only go to runners that announce it.
- `checkStateOf` (`queries/org-health.ts:23`) returns `idle` once `checked_at >= requested_at`. That works today, but with
  event-triggered reports it would be wrong. A partial report that arrives after a "Check again" click would mark the
  request answered although the full check never ran. A request id fixes this.

### Live channel to the browser: it exists

- Browser WebSocket `/api/ws` (`apps/web/src/ws/socket.ts`, `LiveSocket`), server side
  `apps/server/src/browser-gateway/gateway.ts`, available as `ctx.services.browser`. There are already non-event pushes
  of the same kind: `presence` invalidates `['workstations']` and `['setup-checklist']`, and `run.changed` invalidates
  `['runs']`. `runChanged(envId)` (gateway.ts:302) is the pattern to copy: look up who may see the item, then send a
  tiny "refetch" message to those ready sockets.
- `ServerToBrowserSchema` is a `discriminatedUnion`. An unknown type fails `safeParse` and `handle()` ignores it, so a new
  message type is safe for an older tab.
- So no new polling is needed. `useOrgHealth` keeps its 60 s / 10 s fallback, and react-query already stops
  `refetchInterval` while the tab is hidden (`refetchIntervalInBackground` defaults to false).

### Web pages that show the report

- `SettingsOverview.tsx`, `SettingsComputers.tsx` and `components/settings/CodeHosting.tsx` all read `useOrgHealth()`
  (query key `['org-health']`). Invalidating that key updates all of them.
- `components/setup/ComputerChecklist.tsx` is **not** fed by the preflight report. It renders the terminal installer's
  `InstallerCheck` list inside `AddWorkstationWizard` (its own installer-status polling). It needs no change for this
  card. Its "Checking" look belongs to GWP-831.
- `apps/web/src/mocks` has no `/api/org/health` handler today.

### GWP-458

GWP-458 is about the **environment** "Check again" (`recheckEnvironment`, `env.ensure`), not the preflight
`preflight.check`. Nothing in it constrains this design. The preflight command path is changed only in a
backward-compatible way (an optional `requestId`, sent only to runners that announce it).

## Options

### A. Where to trigger on the runner

| | Option | Pros | Cons |
|---|---|---|---|
| A1 (recommended) | Trigger at the two places that already see a change: `reportRuntimes()` when the sign-in part of the runtimes changed, and `reportGit()` when its key changed. Add explicit triggers for the user actions `github.access` and `git.ssh`, and make the in-process `touchRecheck` call `reportGit(false)` at once instead of waiting for the 10 s watch. | One rule covers every path: web, terminal, CLI, credential-file watch, registry changes, including paths added later. Jira or WhatsApp touches do not trigger, because the git key does not change. Small change. | Indirect: it relies on the git and runtimes report keys moving when sign-in moves. They carry exactly the facts the two checks read (connections, access facts, tokens; auth, accounts, keys). |
| A2 | Call a hook at each finish site (`GitHubIntegration`, `forge-tokens`, `claude-code`, `login-runtimes`, `github-choice`, `ssh`, ...) | Explicit | Many files, easy to miss one (terminal and CLI paths run in another process and still need the marker), and conflicts with GWP-826/821/811/813 in the same files |

### B. What a partial re-check sends

| | Option | Pros | Cons |
|---|---|---|---|
| B1 (recommended) | The runner keeps its last full report per pairing, replaces the one record by id, and sends the **full** merged report | Server unchanged and the stored report always complete. Works with the current server. | Needs a full report first. If there is none yet (an event before the 60 s run), run a full check. |
| B2 | Send a partial message and merge on the server | Smaller message | New message type, old servers drop it, and the server needs merge logic. Breaks "new runner works with current server". |

### C. Matching a report to "Check again"

| | Option | Pros | Cons |
|---|---|---|---|
| C1 (recommended) | The server sends `preflight.check {requestId}` only to runners that announce a new capability. The runner echoes `requestId` on the full report that answers it. The server stores both ids, and the check is answered when they are equal. | Exact. A partial or scheduled report can never be taken for the answer. Old runners keep the time rule. | One small migration (2 columns) |
| C2 | Compare times only | No migration | Event reports would falsely answer a request (see Findings). Runner clock skew. |

### D. Live update

D1 (recommended): a new browser message `preflight.changed {workstationId}`, sent after a stored report to the sockets of
the organizations the computer works for and to its owner. The web invalidates `['org-health']`. No polling is added.

## Recommendation

A1 + B1 + C1 + D1.

## Design

### 1. Shared (`packages/shared`)

`src/protocol/runner.ts`:

```ts
/** Announced in `hello.capabilities` by a runner that takes `preflight.check {requestId}` and echoes it on the report. */
export const PREFLIGHT_REQUEST_CAPABILITY = 'preflight-request:1';

// CommandPayloadSchemas
'preflight.check': z.object({ requestId: z.uuid().optional() }).strict(),

export const PreflightReportMsgSchema = msg('preflight.report', {
  ...PreflightReportSchema.shape,
  checkedAt: z.iso.datetime(),            // unchanged: when the runner finished the checks
  /** The "Check again" this full report answers (only after `preflight.check {requestId}`). */
  requestId: z.uuid().optional(),
  /** Which checks this report ran afresh; absent: all of them. The other records are the last full run's. */
  rechecked: z.array(z.enum(['ai-runtime-sign-in', 'git-host-sign-in'])).optional(),
});
```

`rechecked` is informational. The server does not need it, but it makes logs and tests clear, and card 2/3 may use it.
Keep it optional.

`src/protocol/browser.ts`:

```ts
/** A computer sent a new preflight report: pages that show it refetch (`GET /api/org/health`). Carries no record. */
export const BrowserPreflightChangedSchema = z.object({ type: z.literal('preflight.changed'), workstationId: z.uuid() });
// add to ServerToBrowserSchema
```

`src/api/health.ts`: two optional fields, so card 2/3 can match a report to its request:

```ts
preflight: z.object({
  checkedAt: IsoTime,
  checks: z.array(PreflightCheckSchema),
  /** The "Check again" request this report (or an earlier one) answered; null: none, or an older runner. */
  answersRequestId: z.uuid().nullable().optional(),
}).nullable(),
check: z.object({
  state: HealthCheckStateSchema,
  requestedAt: IsoTime.nullable(),
  /** The id of the last "Check again"; null for a runner without `preflight-request:1`. */
  requestId: z.uuid().nullable().optional(),
}),
```

`OrgHealthCheckResponseSchema` may also return `requestIds: z.array(z.uuid()).optional()`, so the web knows which ids it
waits for. This is optional, and card 2/3 decides.

### 2. Runner

#### 2a. `doctor/run.ts`: run one check alone, with no duplicated logic

Move the two `withTimeout(...)` blocks out of `evaluateDoctor` into exported helpers that `evaluateDoctor` keeps using:

```ts
export type RecheckPart = 'ai-sign-in' | 'git-host';
export const PART_RECORD_ID: Record<RecheckPart, string> = { 'ai-sign-in': 'ai-runtime-sign-in', 'git-host': 'git-host-sign-in' };

export function gitHostPart(p: NewCheckProbes, remotes: string[]): Promise<Evaluated> { /* the existing block */ }
export function aiSignInPart(p: NewCheckProbes): Promise<Evaluated> { /* the existing block */ }

/** One check alone (after a sign-in or access change): the same probes and timeouts as the full run. */
export async function evaluateDoctorPart(p: DoctorProbes, part: RecheckPart): Promise<Evaluated> {
  if (part === 'ai-sign-in') return aiSignInPart(p);
  // The same remotes the full run scans (config.repoRoots → scanAllRepos): one `git remote get-url` per clone.
  const config = (() => { try { return p.loadConfig(p.paths.config); } catch { return undefined; } })();
  const scanned = config ? await p.scanAllRepos(config.repoRoots) : [];
  return gitHostPart(p, scanned.map((r) => r.remoteUrl).filter((u): u is string => !!u));
}
```

Check how `evaluateLegacy` loads the config (the exact `loadConfig` argument) and reuse that. The record is redacted
in the same way as `buildReport`: build it with `buildReport([evaluated]).checks[0]`.

#### 2b. `doctor/reporter.ts`: partial re-checks, coalescing, request id

New deps (the runner passes them; tests use fakes):

```ts
export interface PreflightReporterDeps {
  evaluate: () => Promise<PreflightReport>;
  /** Runs one check and returns its redacted record. */
  evaluatePart?: (part: RecheckPart) => Promise<PreflightCheck>;
  send: (report: PreflightReport & { checkedAt: string; requestId?: string; rechecked?: string[] }) => void;
  now?: () => Date;
  log?: { warn: (m: string) => void };
}
/** Events this close together make one re-check. */
export const RECHECK_SETTLE_MS = 1_500;
```

State per reporter (one per pairing):

- `last: PreflightReport | undefined`: the last full report, or the last merged one.
- `pendingRequestId: string | undefined`.
- per part: `timer` (the settle window), `running: Promise | undefined`, `again: boolean`.

Behaviour:

```ts
/** A sign-in or access change: run that check again soon (coalesced), then send the merged report. */
recheck(part: RecheckPart): void {
  const s = this.parts[part];
  if (s.running) { s.again = true; return; }        // started before this event: one more run after it
  if (s.timer) return;                               // already waiting: this event joins it
  s.timer = setTimeout(() => { s.timer = undefined; void this.runPart(part); }, RECHECK_SETTLE_MS);
  s.timer.unref?.();
}

private async runPart(part: RecheckPart): Promise<void> {
  const s = this.parts[part];
  if (!this.deps.evaluatePart || !this.last) { await this.runOnce(); return; }  // nothing to merge into: full run
  s.running = serialized(() => this.deps.evaluatePart!(part));                   // same process-wide queue as full runs
  try {
    const record = await s.running;
    const base = this.last;                                // read AFTER the await: a full run may have finished meanwhile
    this.last = replaceRecord(base, record);               // by id; append when absent
    this.deps.send({ ...this.last, checkedAt: now().toISOString(), rechecked: [record.id] });
  } catch (err) { this.deps.log?.warn(`preflight re-check of ${part} failed: ${String(err)}`); }
  finally {
    s.running = undefined;
    if (s.again) { s.again = false; this.recheck(part); }
  }
}
```

- **No overlap of the same part.** All evaluations, full and partial, go through the existing `serialized` queue, so a
  partial run never overlaps a full run (which includes the same check), and never another partial run of the same
  part. `running` plus `again` give at most one running and one queued run per part.
- **Bursts.** Events within `RECHECK_SETTLE_MS` give one run. Events during a run give exactly one follow-up run.
- **Stale merge.** A partial run started after an event always replaces the record of any full run that finished before
  it. A full run that finishes later carries its own fresh record. Merge into `this.last` read after the await, never a
  copy taken before.
- `runOnce(requestId?)`: a full run stores `this.last = report` (the v2 report, before `reportForServer`) and sends
  `requestId` when one is pending. `preflight.check {requestId}` sets `pendingRequestId` and calls `runOnce()`. When the
  run that sends the report started, it takes and clears `pendingRequestId`, so a request that joins a run in progress
  is answered by that run. That matches what "Check again" does today. Partial reports never carry `requestId`.
- `stop()` also clears the part timers. `schedule()` stays as it is, so the 60 s first run and the 6 h interval are
  unchanged and an event never resets them (requirement 4). `this.last` survives a reconnect. On a new process it is
  empty, and the first event then runs a full check.
- `send` always goes through `reportForServer` in runner.ts, so an older server gets v1 states. The extra fields
  (`requestId`, `rechecked`) are dropped by the older server's non-strict parse. No feature gate is needed for the report.

#### 2c. `runner.ts` wiring

1. Constructor (`runner.ts:1071`): add
   `evaluatePart: async (part) => buildReport([await evaluateDoctorPart(realDoctorProbes({...same args}), part)]).checks[0]`.
   Add a test-only option `RunnerOptions.preflight?: Partial<PreflightReporterDeps>` (the same style as `gitReport` and
   `authProbeMs`), so runner tests can fake `evaluate` and `evaluatePart`.
2. Capabilities (`runner.ts:~3779`): announce `PREFLIGHT_REQUEST_CAPABILITY` next to `PREFLIGHT_CAPABILITY`.
3. `preflight.check` (`runner.ts:7092`): `const p = ...parse(payload); done(true, {ok:true}); void this.preflight.runOnce(p.requestId);`
4. **AI trigger** in `reportRuntimes()`: compute a sign-in key from the runtimes, using the sign-in facts only (per
   runtime `id`, `available`, `auth`, `authVia`, `keys`, `providers`, and `accounts` mapped to their key, main flag
   and auth state, without usage). Keep `lastSignIn`. When it changed (not on the first call, so the same rule as
   `changed`), call `this.preflight.recheck('ai-sign-in')`. Keep usage, limit and model changes out, so a usage-limit flip
   does not re-run the check. Read the `RuntimeInfo.accounts` shape before you write the projection, and keep it a
   small pure function `signInKeyOf(runtimes)` so it can be tested on its own.
5. **Code host trigger** in `reportGit(force)`: `const changed = this.lastGit !== undefined && key !== this.lastGit;`
   and, after the send, `if (changed) this.preflight.recheck('git-host')`. `welcome` (`lastGit` undefined at first, the
   same key on reconnect) does not trigger, and the 60 s run covers it. `github.access` already sets `lastGit = ''`, so
   it triggers. Also call `this.preflight.recheck('git-host')` explicitly after `github.access` and after `git.ssh`
   (both success and error paths), because a key change on disk may not move the git report key. Coalescing makes the
   duplicate harmless.
   - Mind the early return at the top of `reportGit`: in mock mode and under VITEST, `reportGit` does nothing unless
     `opts.gitReport` is set. The explicit `github.access` and `git.ssh` triggers must sit outside that guard.
6. **Faster code host path**: `runner.ts:2128`
   `touchRecheck: () => { touchRecheck(this.paths.secrets); void this.reportGit(false); }`. In-process web sign-ins
   then report within about 1 s, not up to 10 s. The 10 s marker watch stays for the terminal and CLI paths (another
   process). Set `this.lastRecheck` to the marker's mtime first, so the watch does not repeat the same work (it would
   be harmless if it did).

Timing (AC "within a few seconds"): event → 1.5 s settle → check (AI usually under 1 s, git host usually a few seconds;
the worst case is the timeout, 20 s / 30 s) → report → server → browser refetch. Terminal and CLI code host paths add up
to 10 s (the marker watch). That is acceptable, but say it in the handoff.

### 3. Server (`apps/server`)

1. Migration `migrations/<next>_preflight_request_id.sql`. Take the next free number when you build; it is 3081 at the
   time of writing.
   ```sql
   -- "Check again" on Settings: the id of the last request and the id the computer's report answered (GWP-829).
   -- Operational data, no secret.
   ALTER TABLE workstations
     ADD COLUMN IF NOT EXISTS preflight_request_id uuid,
     ADD COLUMN IF NOT EXISTS preflight_answered_id uuid;
   ```
2. `requestPreflightCheck`: select `($5 = ANY(c.capabilities)) AS takes_id` with `PREFLIGHT_REQUEST_CAPABILITY`. For a
   runner that takes ids, `const requestId = randomUUID()`, store
   `preflight_requested_at=$2, preflight_request_id=$3`, and queue `preflight.check {requestId}`. For an older runner,
   store `preflight_request_id=NULL` and queue `{}` exactly as today (its payload schema is strict).
3. `applyPreflightReport`: add `requestId: z.uuid().optional()` to the parse. Write
   `preflight_answered_id = COALESCE($4, preflight_answered_id)`. After the update, call
   `ctx.services.browser.preflightChanged(workstationId)`. Keep the receive time as `preflight_checked_at`.
4. `checkStateOf(requestedAt, checkedAt, now, requestId?, answeredId?)` (`queries/org-health.ts`): when `requestId` is
   set, the check is `idle` iff `answeredId === requestId`; otherwise it is `checking` or `timed_out` by the same
   timeout. When `requestId` is null, keep today's time rule (older runners). Feed the new columns from `orgHealth` and
   return `check.requestId` and `preflight.answersRequestId`. `checksExpectedAt` is unchanged.
5. `browser-gateway/gateway.ts`: a new method next to `runChanged`:
   ```ts
   /** A computer reported its checks: the sockets of every organization it works for, and its owner's, refetch Settings health. */
   preflightChanged(workstationId: string): void {
     void rows<{ org_id: string | null; user_id: string }>(this.ctx.pool,
       `SELECT x.org_id, w.user_id FROM workstations w
          LEFT JOIN LATERAL (
            SELECT wos.org_id FROM workstation_org_serving wos WHERE wos.workstation_id = w.id AND wos.serving
            UNION SELECT w.simulation_org_id WHERE w.simulation_org_id IS NOT NULL
            UNION SELECT a.org_id FROM agents a WHERE a.workstation_id = w.id AND a.status <> 'retired'
          ) x ON true
         WHERE w.id = $1`, [workstationId])
       .then((list) => {
         if (!list.length) return;
         const orgs = new Set(list.map((r) => r.org_id).filter(Boolean));
         const owner = list[0].user_id;
         for (const c of this.conns)
           if (c.ready && (c.userId === owner || (c.viewer.orgId && orgs.has(c.viewer.orgId))))
             this.send(c, { type: 'preflight.changed', workstationId });
       })
       .catch(() => undefined);
   }
   ```
   The message carries only an id. The refetch (`GET /api/org/health`) applies the real access rules again, so a
   superset of sockets is harmless. The set is still limited to the organizations the computer works for, so other
   organizations never learn the id. Check the `SocketViewer.orgId` field name and the exact serving rule against
   `wsServesOrgSql` (simulation organizations) when you write it.
   Add `preflightChanged` to the `services.browser` type and to any test double of it (search for `runChanged:` in
   apps/server/test and apps/server/src for fakes).
6. Optional and cheap: also call `preflightChanged` for each computer asked in `requestPreflightCheck`, so other open
   tabs show "Checking" at once. Card 2/3 can use it.

### 4. Web (`apps/web`)

1. `ws/socket.ts` `handle()`: `case 'preflight.changed': void this.qc.invalidateQueries({ queryKey: ['org-health'] }); break;`.
   This refreshes Overview, Computers and Code hosting in place, with no reload.
2. `api/queries/health.ts`: no change is needed for this card. Keep the polling fallback (60 s, 10 s while checking).
   React-query already pauses it on a hidden tab. Card 2/3 owns the "Checking" display and the request-id matching
   that `useCheckAgain` will do.
3. `mocks/`: add `GET /api/org/health` (one computer with a report) and `POST /api/org/health/check`. The POST answers
   `{requested: 1, skipped: 0}`, and after about 2 s it updates the mock report (new `checkedAt`, matching
   `answersRequestId`) and calls `db.socket?.handle({ type: 'preflight.changed', workstationId })`, as `mocks/db.ts`
   does for other live messages. Card 2/3 builds on this.
4. `ComputerChecklist.tsx`: no change (it is the installer's list, see Findings).

### Compatibility matrix

| Runner \ Server | Old server | New server |
|---|---|---|
| Old runner | today | no `preflight-request:1` capability → `preflight.check {}` and the time rule. Reports are stored and pushed live. |
| New runner | `preflight.check {}` parses (`requestId` is optional). Reports carry `requestId`/`rechecked`, which the old server drops. Partial re-checks send full merged reports, stored as today. v1 states via `reportForServer`. | full behaviour |

### Files to change

- `packages/shared/src/protocol/runner.ts`: capability, `preflight.check` payload, report message fields.
- `packages/shared/src/protocol/browser.ts`: `preflight.changed`.
- `packages/shared/src/api/health.ts`: `check.requestId` and `preflight.answersRequestId` (optional).
- `apps/runner/src/doctor/run.ts`: `gitHostPart`, `aiSignInPart`, `evaluateDoctorPart`, `RecheckPart`.
- `apps/runner/src/doctor/reporter.ts`: `recheck`, `runPart`, `last`, request id, settle window.
- `apps/runner/src/runner.ts`: `evaluatePart` wiring, test option, capability, `preflight.check` id, triggers in
  `reportRuntimes` / `reportGit` / `github.access` / `git.ssh`, and the immediate `reportGit` on in-process `touchRecheck`.
- `apps/server/migrations/<next>_preflight_request_id.sql`.
- `apps/server/src/commands/preflight.ts`, `apps/server/src/queries/org-health.ts`,
  `apps/server/src/browser-gateway/gateway.ts` (and its service type and test fakes).
- `apps/web/src/ws/socket.ts`, `apps/web/src/mocks/*` (health handlers).
- No change: `forge/github-access.ts` (this avoids a conflict with GWP-826), `integrations/*`, `setup/*`,
  `devops/home-secrets.ts`, `ComputerChecklist.tsx`.

### Risks

- **Report key does not move on a real sign-in change.** If a sign-in changes something the doctor check reads but
  the git or runtimes key does not carry, no trigger fires. Mitigations: explicit triggers on `github.access` and
  `git.ssh`, and the runtimes projection includes `auth`, `accounts` and `keys`. The 6 h run and "Check again" remain
  as fallbacks.
- **Partial run queued behind a long full run** (the PDF renderer, an SSH timeout). The re-check then waits for that
  run. This is rare, it keeps the "never two at once" rule, and the full run that is in progress already includes the
  part.
- **Check storm.** The settle window, at most one queued follow-up per part, and the process-wide queue bound it to
  two partial runs per part per burst.
- **Secrets.** Records go through `buildReport` (`redactSecrets`). The request id is a server-made uuid. Log lines name
  only the part.
- **Event before the first full report** (new process): runs a full check early. The 60 s first run still fires, so
  that minute sees two full runs. This is acceptable. Do not skip the scheduled run, because AC5 wants it.
- **Migration number clash** with cards that land in between: take the next free number at build time.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| AI sign-in, sign-out or account change → new report within seconds | `reportRuntimes` sign-in key change → `recheck('ai-sign-in')` → `evaluatePart` → merged full report |
| Code host sign-in, sign-out or access change → new report within seconds | `reportGit` key change, explicit `github.access`/`git.ssh`, immediate `reportGit` on in-process `touchRecheck` → `recheck('git-host')` |
| Other parts unchanged, stored report complete | B1: replace one record by id in `last`, send the full report. Server stores it as today. |
| A burst → one check; never two runs of one part at once | Settle window, `running`/`again` per part, `serialized` queue shared with full runs |
| 60 s first report and 6 h schedule still happen | `schedule()` unchanged, and `recheck` never touches `first`/`every` |
| Overview/Computers update within seconds with no reload | `applyPreflightReport` → `browser.preflightChanged` → `preflight.changed` → invalidate `['org-health']` |
| Each report says when it was taken and which request it answers | `checkedAt` (runner) plus receive time stored. `requestId` echoed, stored as `preflight_answered_id`, and returned as `preflight.answersRequestId` / `check.requestId`. `checkStateOf` matches by id. |
| Automated tests for UAT points 1 and 2 | Test plan below |

## Test plan for the builder

Runner, `apps/runner/test/doctor-reporter.test.ts` (fake timers, fake `evaluate` / `evaluatePart`):

1. `recheck('ai-sign-in')` after a full report → after `RECHECK_SETTLE_MS` one `evaluatePart('ai-sign-in')` call and one
   send. The sent report equals the last one with only `ai-runtime-sign-in` replaced, record order kept, and
   `rechecked: ['ai-runtime-sign-in']`.
2. The same for `git-host`.
3. Five `recheck` calls within the window → one `evaluatePart`. A `recheck` during a slow `evaluatePart` → exactly one
   more run after it, never two at once (assert with a concurrency counter in the fake).
4. A partial run while a full run is in progress waits for it, and its record wins over the full run's record for that
   id.
5. `recheck` with no full report yet → a full `evaluate`, no `evaluatePart`.
6. The schedule: 60 s first run and 6 h interval still fire with `recheck` calls in between (extend the existing test).
7. `runOnce('id-1')` → the report carries `requestId: 'id-1'`. A partial report never carries it. A request that joins
   a running run is answered by that run.
8. `stop()` clears the pending settle timers.

Runner, `doctor-states.test.ts` / run tests: `evaluateDoctorPart` gives the same record as `evaluateDoctor` for each part
with the same fake probes (redacted), and the timeouts are kept.

Runner wiring, using the `Runner` harness of `claude-usage-limit.test.ts` with `RunnerOptions.preflight` fakes and
`gitReport: true`:

- an AI sign-in change (account registry `onChange` to `auth ok`, or `provider.key.set`) → one `preflight.report` with a
  re-run `ai-runtime-sign-in` (UAT point 1);
- `github.access` and `git.ssh` → one report with a re-run `git-host-sign-in` (UAT point 1);
- a usage-limit-only runtimes change → no re-check;
- `signInKeyOf` unit tests.

Server, `apps/server/test/org-health.test.ts` (existing FakeRunner harness):

- a runner with `preflight-request:1`: "Check again" queues `preflight.check` with a uuid `requestId`. A report without
  that id (partial or scheduled) leaves `check.state === 'checking'`. The report with the id makes it `idle` and returns
  `answersRequestId`.
- a runner without the capability: payload `{}`, time rule as today.
- a report without `requestId` / `rechecked` (an older runner) is stored as today.
- `browser-gateway.test.ts`: after a stored report, a socket of an organization the computer serves (and the owner's)
  gets `preflight.changed`. A socket of another organization does not (UAT point 2, server side).

Web, `apps/web/src/test/settings-health.test.tsx`:

- render Overview with a report whose AI line fails. Change the mocked reply to a passing one and feed
  `getSocket().handle({type: 'preflight.changed', workstationId})` (or a `LiveSocket` on the test QueryClient as in
  `merge-check-live.test.tsx`). The line turns green with no re-render or reload (UAT point 2). Do the same for
  Settings > Computers.
- `socket.ts` unit: `preflight.changed` invalidates `['org-health']` only.

Server suites need Postgres (org-health and browser-gateway use the DB harness). Run them as the project's server tests
are usually run. If the shift cannot, name them in the handoff for the tester. Browser E2E is not a gate (ledger
GWP-256 ruling). Leave the manual check on a dev runner (sign in and out of an AI provider and GitHub with Overview open)
as UAT.

## Follow-ups and coordination

- GWP-830 (2/3) uses `check.requestId`, `preflight.answersRequestId`, `preflight.changed` and the mock handlers.
  GWP-831 (3/3) owns the `ComputerChecklist` indicator.
- GWP-826 changes `forge/github-access.ts`. This design does not touch that file.
- GWP-821, GWP-811 and GWP-813 change the login runtimes. The AI trigger sits in `runner.ts` `reportRuntimes()`, not
  in those files, so they only meet if they change `reportRuntimes` itself.
