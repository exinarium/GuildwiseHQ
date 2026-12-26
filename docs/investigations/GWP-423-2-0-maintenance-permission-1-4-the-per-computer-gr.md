# Maintenance permission (1/4): the per-computer grant, its check and its log entries

Design for the first of four cards (with GWP-424, GWP-425, GWP-426). This card adds the grant, the single check and the on/off log entries. It adds no maintenance action.

Design source: `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md`, section 12 follow-up 5 ("Maintenance permission on the owner's computers"), section 10 risk 3 (local trust boundary) and rule G6 (saying no never needs a confirmation, section 7). The boards (`GW2-07-involvement-boards.html`) have no maintenance board and no wording.

## 1. The questions

1. Where the grant lives, how it is keyed (computer x organization), and how "missing or unreadable = off" and "off at once" are guaranteed.
2. The planner's open conflict: the design says the permission is "given with a passkey on that computer". The card says "a switch in setup and Settings".
3. How turning it on and off reaches the existing DevOps command log of the workstation **and** of the organization. Today the org log only shows rows tied to a shift.
4. How the web's org Settings learn, per computer, whether the grant is on. The server and web must never be able to change it.
5. The wording. The design gives none.

## 2. Findings (code read on base `346203f9b`)

### Local policy (`apps/runner/src/policy/`)
- `schema.ts` `PolicyObjectSchema` is the runner's local authority (`~/.config/aom-runner/policy.json`, mode 600, sealed). It is never taken from the server. Missing fields take the safe default and unknown fields are dropped. DevOps grants are `devops.agents: Record<orgUuid, agentUuid>`, and `devops.writeFolders` is an optional per-org record. So per-organization grants already live under `devops`.
- `grants.ts` holds one pure function per change (`devopsGrant`, `devopsRevoke`, `toolInstall`, `hygiene`, ...). The CLI, setup and the approvals page all write through them via `PolicyStore.update` (validated, atomic, sealed).
- `store.ts` `PolicyStore.read()` re-stats the file **on every call** (stamp = mtime:size:inode of policy.json, the key file and the seal marker). It re-parses on any change. Every write is temp file plus rename, so the inode always changes. An invalid JSON, invalid schema, bad seal or missing key returns `DEFAULT_POLICY` with `error` set. So the store already meets "reads the current state on every call" and "unreadable = default". A check only has to call `store.read()` each time and never keep a `Policy` object across actions.
- `authority.ts` `FileAuthority.policy()` is `store.get()`. Test doubles implement `LocalAuthority`. A new *required* member would break them, so the new method must be optional (absent = not allowed).
- `trust-profile.ts` shows the pattern: a closed action list, a pure predicate (`profileAllows`) and plain descriptions next to it.

### Setup (`apps/runner/src/setup/`)
- Terminal setup: `choices.ts` is a pure model of the one screen (items 0 to 11, item 1 per org as `1a`, `1b`, ...). `applyChoices` writes into the policy and replaces `next.devops = { ...next.devops, agents }`, so other `devops.*` fields survive through the spread. `policyForPreset` (Balanced/Strict, used by the first choice, the page's `trust.profile` and server-proposed `safety.change`) goes through `applyChoices`. A preset must never touch the maintenance grant.
- Desktop setup: the safety step reads `GET /app/v1/safety` (`setup/safety-service.ts`). `apps/desktop/src/core/safety-step.ts` parses it with `rows: max(12)`. A 13th row would break older desktop apps. An extra optional top-level field is ignored by them (zod object strips unknown keys).
- First choice (`first-choice.ts`): the one loosening allowed without a passkey, under a root-made ticket, because no passkey exists yet. After that, "only a passkey on this computer (or the terminal) can change the safety settings".

### Runner Settings, "Approvals on this computer" (`apps/runner/src/window/`)
- `api.ts` `ChangeSchema` is the page's fixed allowlist (strict). `SAFETY_ACTIONS` (A6) need a verified touch of this computer's approval passkey. A paired browser alone gets 403 "Confirm this with your approval passkey." `static/window.js` mirrors that list. Its `free` list (`held.deny`, `held.denyGroup`, `localPasskey.remove`) are narrowing actions that need no fresh touch.
- Every page change writes one line to `window/audit.log` (600) through `audit()`, with device (`passkey:<prefix>`, browser key prefix or `cli`), before and after.
- `buildState()` lists `offers.orgs` (orgId, orgName, DevOps helper) for the DevOps section.

### Server-reported state and web
- The runner reports `safety.state` (`packages/shared/src/safety.ts` `SafetyStateSchema`, **`.strict()`**) per connection, only when the server announces `SAFETY_STATE_FEATURE`. The server stores it in `workstations.safety_state` (`commands/safety.ts` `storeSafetyState`), and **drops the whole state if it does not parse**. So a new field must be gated by a new feature flag, or an old server loses Settings > Computers.
- `workstation_org_serving (workstation_id, org_id, serving)` says which organizations a workstation serves.
- The web org Settings has an owner-only "DevOps commands" tab (`OrgSettings.tsx` `OrgDevopsLogTab`). It has no list of computers today. `/workstations/:id/devops-log` (`WorkstationDevopsLog.tsx`) is readable only by the workstation's own user (`routes/devops-audit.ts`).

### The DevOps command log
- Runner to server: `devops.audit` (acked, durable outbox), with entries `DevopsAuditEntrySchema` = `{at, sessionRef, kind: 'shift'|'chat', shiftKind?, decision: 'allowed'|'refused', rule, command, ...}`. The kind is a **closed enum**, so a new kind is refused by an older server.
- Server table `devops_audit (workstation_id, at, session_ref, kind CHECK IN ('shift','chat'), shift_kind, decision, rule, command)` (migrations 2180, 2970).
- `orgDevopsAudit` **joins `shifts` on `session_ref`** and keeps only `kind='shift'`. A grant switch has no shift, so it can only reach the org log through a new org column.
- Web: `components/DevopsCommandLog.tsx` renders `DevopsCommandLogEntry {kind, shiftKind, decision, rule, command, ...}`.

## 3. Decisions on the open points

### 3.1 Passkey vs plain switch: both, the way the A6 safety settings already work
The card says the design wins where they differ, and the design says "given with a passkey on that computer". The existing A6 rule for every safety setting is "after setup, only a touch of this computer's approval passkey, or the terminal as the runner user". So the switch is a plain switch in setup and Settings, but:

| Where | Turn **on** | Turn **off** |
| --- | --- | --- |
| Runner Settings page (Approvals on this computer) | Needs the approval passkey touch (new action `maintenance.on` in `SAFETY_ACTIONS`, both in `api.ts` and `window.js`). A paired browser alone gets the existing 403 and message. | **No passkey, no confirmation** (rule G6, and "switch off at once"). New action `maintenance.off`, *not* in `SAFETY_ACTIONS`, and in `window.js`'s `free` list. |
| Terminal setup (runner user at this keyboard) | Allowed: an explicit edit of the new item only. Never by `--yes`, never by a preset, no command-line flag. | Allowed. |
| Desktop setup window | Shown, Off, with the plain-words text and a "Turn on in Settings" pointer to the runner's Settings page. **No switch in the desktop window**: before the passkey step there is no passkey, and turning it on without one would bypass the design. | n/a (it is off). |
| CLI `guildwise-runner maintenance on|off <org-id>`, `maintenance list` | Allowed (terminal = runner user, like `devops grant`). | Allowed. |
| Server, web, `safety.request` (`SafetyChange`) | **Never.** Not added to `SafetyChangeSchema`, `policyForSettings` or `policyForPreset`. | Never. |

This is not a guess. It is the design's passkey rule applied through the mechanism the product already uses for "given on that computer". I am still asking the owner to confirm it (and the wording below) as a non-blocking question on the card. If they choose a different rule, only `SAFETY_ACTIONS` membership and the desktop pointer change.

### 3.2 Scope: the card's six kinds
GW2-07 follow-up 5 also says the permission "lets Ada's approval stand for the local yes on A24 workstation holds". That part is **not** in this card or its group (the card lists six concrete kinds). The check accepts only the six kinds below. Widening it later is a separate decision. The design's bounds apply to children 2 to 4: never deletion of owner data, secrets or live systems, and within the computer's ceiling.

### 3.3 Independent of the DevOps grant
`devopsRevoke` does not touch the maintenance entry, and the check does not require `devops.agents[orgId]`. Each child card decides whether its action also needs the DevOps grant. Coupling them would make a revoke a silent second "off" without a log entry. Showing both on the same page row keeps it understandable.

## 4. Design

### 4.1 Data model (`apps/runner/src/policy/schema.ts`)
Add one optional field under `devops`, next to `agents` and `writeFolders`:

```ts
/**
 * GWP-423: the maintenance permission per organization on this computer (GW2-07 follow-up 5). Present = on, since `at`.
 * Written only on this computer (setup at the keyboard, the approvals page with the approval passkey, the CLI); never
 * by a preset, never from the server. Absent (every existing policy, every upgrade): off for every organization.
 */
maintenance: z.record(Uuid, z.object({ at: z.iso.datetime() }).strict()).optional(),
```

- Off = key deleted, and the empty record is deleted too. A policy that never had it on is byte-identical to today, so existing snapshot and seal tests stay unchanged.
- Upgrade: the field is absent in old files, which means off. No migration in `migrateLegacyPolicy`.
- Do **not** add it to `safetyHash` (that is the compare-and-set base of server-proposed changes, which can never touch it). Adding it would also change every existing hash.

### 4.2 Pure changes (`apps/runner/src/policy/grants.ts`)
```ts
export function maintenanceOn(p: Policy, orgId: string, now: number = Date.now()): Policy  // UUID_RE check, else throw
export function maintenanceOff(p: Policy, orgId: string): Policy                           // removes key; drops empty record
```
`maintenanceOn` on an org that is already on keeps the original `at`, so a repeat is a no-op and logs nothing.

### 4.3 The check (new `apps/runner/src/policy/maintenance.ts`)
```ts
export const MAINTENANCE_KINDS = [
  'vault.document.write', 'delivery.file.write', 'test.container.cleanup',
  'ci.rerun', 'review.benchmark.main_signin', 'tool.folder.restore',
] as const;
export type MaintenanceKind = (typeof MAINTENANCE_KINDS)[number];

/** Plain line per kind (page, setup, docs). THE place to adjust, like STANDARD_ALLOWS. */
export const MAINTENANCE_DESCRIPTION: Readonly<Record<MaintenanceKind, string>> = { ... };

/** Pure: on for exactly this organization. */
export const maintenanceOnFor = (p: Policy, orgId: string): boolean =>
  !!orgId && Object.hasOwn(p.devops.maintenance ?? {}, orgId.toLowerCase());

/**
 * THE check (children 2 to 4 call it before every action). Reads the store on every call: no Policy is kept across
 * actions, so a switch-off is seen by the very next call. Allowed only when: the file reads without error (seal ok,
 * schema ok), setup is done, the kind is one of MAINTENANCE_KINDS and the grant is on for exactly this organization.
 */
export function maintenanceAllowed(
  store: Pick<PolicyStore, 'read'>, orgId: string, kind: string,
): boolean
```
- Normalize org ids to lowercase on write and on check (UUIDs from the server are lowercase. This guards against a hand-made uppercase id).
- `FileAuthority` gets `maintenanceAllowed(orgId, kind) { return maintenanceAllowed(this.store, orgId, kind) }`. `LocalAuthority` gets it as an **optional** member. Callers use `authority.maintenanceAllowed?.(org, kind) === true`, so absent means refused.
- Also export `maintenanceRefusal(store, orgId, kind): string | null`, a plain reason (off / other org / policy unreadable / setup not finished / unknown kind). Children use it in the log line of a refused action.

### 4.4 One switching function for every path (also `policy/maintenance.ts`)
```ts
export function switchMaintenance(
  store: PolicyStore, orgId: string, on: boolean,
  who: { device?: string; method: 'setup' | 'setup-passkey' | 'paired-browser' | 'cli' },
  log: Logger | null, now = Date.now,
): { changed: boolean }
```
It does `store.update(p => on ? maintenanceOn(p, orgId, now()) : maintenanceOff(p, orgId))`. Only if the value really changed does it append **one** line to the existing `window/audit.log` via `audit(store.dir, log, { action: on ? 'maintenance.on' : 'maintenance.off', target: orgId, device, method, before, after })`. The window api's `policyChange` already writes that line for page changes. So for the page, either call `switchMaintenance` instead of `policyChange` (preferred: one code path), or make sure exactly one line is written. Setup and the CLI must call `switchMaintenance` too. Today they do not write `audit.log`, and that is the gap this closes.

### 4.5 Log entries to the server (workstation and organization DevOps log)
Source: the `maintenance.*` lines of `window/audit.log`. That is the existing local record, so no second store. The runner process forwards them through the existing `devops.audit` message.

**Shared protocol (`packages/shared/src/protocol/runner.ts`):**
- `DevopsAuditEntrySchema.kind`: add `'maintenance'`. Add an optional `orgId: z.uuid().optional()` (required by a refine when kind is `maintenance`).
- New `MAINTENANCE_FEATURE = 'maintenance:1'` in `welcome.features`. The runner sends `kind:'maintenance'` entries **and** the `safety.state` `maintenance` field only when the server announces it. An older server never sees the new enum value or field.
- Entry shape for a switch: `{ at: <audit line time>, sessionRef: 'maintenance', kind: 'maintenance', orgId, decision: 'allowed', rule: 'maintenance.on' | 'maintenance.off', command: 'Maintenance permission switched on' | '... off' }`. Add ` (in setup)`, ` (in the terminal)` or ` (in Settings, with the approval passkey)` from `method`. It holds no device key or path, and no secret.
- Children 2 to 4 reuse the same kind: `rule` = the `MaintenanceKind`, `decision` = allowed/refused, and `command` = what was done and its result. That is how "marked as done under the maintenance permission" works for them.

**Runner (`apps/runner/src/runner.ts`):**
- `reportMaintenanceLog()` runs on welcome and whenever the policy stamp changes (the same trigger as `reportSafetyState`, plus once a minute as a backstop). It reads `audit.log` after a cursor kept **per pairing** in the pairing's data dir (`maintenance-log-sent.json`: `{ ino, offset }`). It takes only `maintenance.*` lines whose `target` org is in **this pairing's** offers (`readWindowOffers([this.paths.root])`), so another server's organization is never sent. It sends them in one `devops.audit` (max 200 per message) and then advances the cursor. If the inode changed or the file shrank, it rescans from 0 but skips lines at or before the last sent `time`.
- The outbox is durable (acked type), so the cursor can advance once the frame is in the outbox.

**Server:**
- Migration `30NN_devops_audit_maintenance.sql` (next free number): `ALTER TABLE devops_audit ADD COLUMN IF NOT EXISTS org_id uuid;` then drop `devops_audit_kind_check` and re-add it as `kind IN ('shift','chat','maintenance')`. Add a partial index `ON devops_audit (org_id, at DESC) WHERE org_id IS NOT NULL`. Check the real constraint name in the dev database first.
- `applyDevopsAudit`: for `kind='maintenance'`, store `org_id` **only if** `workstation_org_serving` has `(ws.id, orgId, serving)`. Otherwise store `org_id = NULL`, so the row shows on the workstation's own log only and never in a foreign org's log.
- `orgDevopsAudit`: `LEFT JOIN shifts s ON a.kind='shift' AND s.id::text=a.session_ref`, then `WHERE ((a.kind='shift' AND s.org_id=$1) OR (a.kind='maintenance' AND a.org_id=$1))`. `workstationDevopsAudit` needs no change.
- Check `devopsAuditCounts` (platform counts) still works with the new kind. Counts only, no content.
- Who: the row is on the workstation, and the workstation's owner is the only person who can switch it (setup, terminal or the passkey of that computer). The web shows "on <computer name>", and the entry's text says how it was done. No user id is sent from the runner.

**Shared API (`packages/shared/src/api/least-privilege.ts`):** `DevopsCommandLogEntry` is unchanged in shape (`kind` is already a string). Optionally add `orgId: z.uuid().nullable().optional()`.

**Web (`components/DevopsCommandLog.tsx`):** label `kind === 'maintenance'` as "Maintenance permission" where it shows the session kind. Nothing else.

### 4.6 Per-computer state for the web (display only)
- `SafetyStateSchema` (shared): add `maintenance: z.record(z.uuid(), z.boolean()).optional()`. It stays `.strict()`, so the field must be declared. The runner fills it only for the organizations in **this pairing's** offers, and only when `MAINTENANCE_FEATURE` is announced.
- `setup/safety-rows.ts` `safetyState()` takes the offers it already reads (`inp` = this pairing) and adds `maintenance: { [orgId]: maintenanceOnFor(policy, orgId) }`. Because `reportSafetyState` dedupes by the serialized state, a switch is reported on the next policy change trigger.
- Server: new read-only route `GET /api/org/maintenance` (owner only, like `/api/org/devops-audit`). It returns `{ computers: [{ workstationId, name, on: boolean | null, ownedByMe: boolean }] }` for every workstation with `workstation_org_serving.serving` for the org, where `on = safety_state->'maintenance'->>orgId` (null = not reported yet). Add a shared response schema in `packages/shared/src/api/cloud.ts`, e.g. `OrgMaintenanceResponseSchema`. There is **no** write route: the server has nothing it could change.
- Web: in `OrgSettings.tsx` `OrgDevopsLogTab`, above the log, add a small read-only section (new component `components/orgsettings/MaintenanceComputers.tsx`) with one row per computer: name, "On", "Off" or "Not reported yet", and a "DevOps log" link to `/workstations/:id/devops-log` when `ownedByMe`. If the viewer does not own the workstation, show the plain words "Only its owner can see this computer's log" instead of a dead link (that route returns 404 for anyone else). There is no control, only the note "Switched on or off only on the computer itself."
- Query hook in `apps/web/src/api/queries/leastPrivilege.ts`: `useOrgMaintenance()`.

### 4.7 Setup and Settings UI
**Runner Settings page** (`window/api.ts` `buildState`, `static/window.js`, `static/index.html`):
- `allows.maintenance = offers.orgs.map(o => ({ orgId, orgName, on, since? }))`, plus `maintenanceContents: MAINTENANCE_DESCRIPTION` values.
- New section `#maintenance` ("Maintenance permission"), one row per organization, with a toggle: on = `{ action: 'maintenance.on', orgId }` (passkey), off = `{ action: 'maintenance.off', orgId }`.
- `ChangeSchema`: two strict entries with `orgId: Uuid`. Refuse (403) an org not in `offers().orgs`, as `devops.grant` does. `maintenance.off` for an org that is already off returns `200 { ok: true }` without a log line. The off action must work even if the org is no longer offered (narrowing is always allowed): check `maintenanceOnFor`, not the offers.

**Terminal setup** (`setup/choices.ts`, `screen.ts`, `setup.ts`):
- New item **12**, per offered organization `12a`, `12b`, ... (the item-1 pattern). Existing items are never renumbered. In `Choices`: `maintenance: { key, orgId, orgName, on }[]`, initial `on` from the policy (absent = No). `editableKeys` adds the 12x keys. `applyEdit` toggles. `parseSetupOptions` gets **no** flag for it: `--yes` and non-interactive runs keep the current value.
- `applyChoices` does **not** write it. `setup.ts` calls `switchMaintenance(..., { method: 'setup' })` after the policy write, for each item whose value differs from the policy. That gives one audit line each and keeps `policyForPreset` and `applyChoices` free of it.
- `presetChoices` / `acceptStandard` / `chooseStrict` must not touch item 12. Test this.

**Desktop setup** (`setup/safety-service.ts`, `apps/desktop/src/core/safety-step.ts`, `renderer/SafetyChoice.tsx` or a small new `Maintenance` line in `App.tsx` `Step`):
- `GET /app/v1/safety` adds `maintenance?: [{ orgId, orgName, on }]` (top-level, optional, max 50). **Not** a 13th row.
- The desktop shows, under the safety choice once it is made (and on the "done" view), the plain-words block and the state "Off" (or "On"), with "Turn it on in Settings" opening the runner's Settings page at `#maintenance`. The desktop has no switch.

### 4.8 Words (proposal: the design has none. Asked on the card for confirmation)
- Title: **Maintenance permission**
- Line: "Lets DevOps do routine upkeep for {organization} on this computer without asking you each time: save documents to the vault and delivery files, clean up leftover test containers, re-run CI, run the review benchmark with your main sign-in, and put back a tool folder it changed."
- Bounds: "Only for {organization}, only on this computer. It never removes your data, reads your secrets or changes your live sites. Every action is written to the DevOps log."
- Off: "You can switch it off at any time. It stops at once."
- Value: "Off" / "On since {date}". Buttons: "Turn on" (with the page's existing "Confirm this with your approval passkey.") / "Turn off".
- Setup default line: "Maintenance permission: Off. You can turn it on later in Settings on this computer, with your approval passkey." In the terminal: "No (you can change it here or in Settings)".
- Web: section "Maintenance permission on computers", rows "On", "Off", "Not reported yet", link "DevOps log", note "Switched on or off only on the computer itself."
- Log lines: "Maintenance permission switched on (in Settings, with the approval passkey)" / "Maintenance permission switched off (in the terminal)".

Put the words in one place per app: the runner's in `policy/maintenance.ts` (`MAINTENANCE_WORDS`), shared by setup, page and CLI. The web's and desktop's in the shared package next to `SAFETY_CHOICE_WORDS` (`packages/shared/src/safety.ts`: `MAINTENANCE_WORDS`), so the three apps cannot drift.

### 4.9 Docs
`docs/RUNNER.md`: a short "Maintenance permission" paragraph next to "Trust profile" (what it is, off by default, how to switch it, the six kinds, where it is logged). The help article is not needed. The design does not ask for one.

## 5. Risks

1. **Old server, new runner.** A new enum value or a new strict field would be dropped by an older server. This would silently wipe Settings > Computers or fail the acked `devops.audit`. Both are gated behind `MAINTENANCE_FEATURE`. Test: the runner without the feature sends neither.
2. **Preset or server path switching it on.** Mitigated by keeping it out of `applyChoices`, `policyForSettings`, `SafetyChangeSchema` and `safetyHash`. Tests assert Balanced/Strict and a `safety.request` never change `devops.maintenance`.
3. **Cross-organization leak.** Reported state and log lines are filtered by this pairing's offers on the runner, and by `workstation_org_serving` on the server.
4. **Duplicate or lost log entries.** The cursor advances only after the frame is in the durable outbox. The rescan on rotation dedupes by time. At worst a line is sent twice after a crash in between. That is acceptable for an audit log, and the server could also dedupe on `(workstation_id, at, rule, org_id)`.
5. **Existing tests.** With the field absent, nothing changes. The snapshot and hash tests (`safetyHash`, policy write snapshots, `window-page` state shape) must stay green. If a `buildState` snapshot test compares the full `allows` object, the new key appears there. Prefer adding it only when at least one org is offered, or update that one snapshot (it is a unit test, not E2E).
6. **Overlap with GWP-416** (involvement levels, CEO policy, `devops/index.ts`): different store. Keep the grant out of the CEO policy.

## 6. Acceptance criteria to design

| Criterion | Where it is met | Test |
| --- | --- | --- |
| Fresh setup shows it, off by default, with the plain words | Terminal item 12 (`choices.ts`, `screen.ts`). Desktop block from `/app/v1/safety` `maintenance`. Words in `MAINTENANCE_WORDS` | runner: `initialChoices` on a policy without the field gives every 12x `on:false`. `--yes` keeps it off. Screen render contains the title and line. Desktop: `safety-step`/renderer test shows "Off" and the pointer |
| Settings can switch it on and off, and it survives a restart | `ChangeSchema` `maintenance.on/off`, `switchMaintenance`, policy.json | window api test: on (passkey touch) then a fresh `PolicyStore` on the same dir reads it on. Off works without a passkey. On without a passkey gets 403 |
| Per computer and per organization | `devops.maintenance[orgId]` | grants/maintenance test: on for A, B stays off |
| Check: allowed only when on for that org | `maintenanceAllowed` | matrix: {on, off} x {this org, other org} x {missing file, corrupt JSON, bad seal, setup pending, unknown kind}. Only on + this org + good file + known kind is allowed |
| Off takes effect on the next check, no restart | `store.read()` per call | on, check true, `switchMaintenance(off)` with the same store **and** with a second store instance (another process), next check false |
| On and off each log one entry (workstation and org) | `audit.log` line, runner forwarder, `devops.audit` kind `maintenance`, server `org_id` | runner: one switch makes exactly one forwarded entry with the right org and rule, and none without the feature. server: `applyDevopsAudit` stores org_id only for a served org. `orgDevopsAudit` returns it. `workstationDevopsAudit` returns it |
| Org Settings show per computer, read-only, link to the computer's log | `GET /api/org/maintenance`, `MaintenanceComputers` | server route test (owner only, served computers only, null when not reported). web component test (states, link only when ownedByMe, no control). One new E2E for the tester |
| Off by default: existing tests unchanged | Field absent, not in presets or hash | run unchanged: `trust-profile`, `safety-presets`, `setup-trust-profile`, `policy-approvals`, `trust-deps-repos`, `window-page`, `window-server`, `policy-gate` |

## 7. Files to change (summary)

- `packages/shared/src/protocol/runner.ts` (kind, orgId, `MAINTENANCE_FEATURE`), `packages/shared/src/safety.ts` (`SafetyState.maintenance`, `MAINTENANCE_WORDS`), `packages/shared/src/api/cloud.ts` (org maintenance response).
- `apps/runner/src/policy/schema.ts`, `grants.ts`, new `maintenance.ts`, `authority.ts`, `cli.ts` (`maintenance on|off|list`).
- `apps/runner/src/setup/choices.ts`, `screen.ts`, `setup.ts`, `safety-rows.ts`, `safety-service.ts`.
- `apps/runner/src/window/api.ts`, `static/window.js`, `static/index.html`.
- `apps/runner/src/runner.ts` (feature-gated state field and log forwarder).
- `apps/desktop/src/core/safety-step.ts`, `renderer/App.tsx` (or `SafetyChoice.tsx`).
- `apps/server/migrations/30NN_devops_audit_maintenance.sql`, `src/commands/runner-telemetry.ts`, `src/runner-gateway/handlers.ts` (announce feature), new route in `src/routes/devops-audit.ts`.
- `apps/web/src/pages/OrgSettings.tsx`, new `components/orgsettings/MaintenanceComputers.tsx`, `api/queries/leastPrivilege.ts`, `components/DevopsCommandLog.tsx`.
- `docs/RUNNER.md`.

Size: large (runner policy, setup, window, desktop, shared protocol, server migration and route, web). Recorded as large.

## 8. Recommendation

Build as above. The grant is one optional per-org record under `devops` in the sealed local policy. There is one pure check that re-reads the store on every call, and one switching function that every path uses and that writes the existing local audit line. The runner forwards those lines into the existing DevOps command log under a feature flag. The server and web only display. Turning on in Settings needs the approval passkey of that computer, as the design says. Turning off never does. The wording in 4.8 is a proposal awaiting the owner's confirmation on the card. Strings are confined to `MAINTENANCE_WORDS`, so a change there is one file per app.
