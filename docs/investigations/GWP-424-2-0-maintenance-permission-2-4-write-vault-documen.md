# GWP-424: maintenance permission (2/4): write vault documents and delivery files under the grant

Status: design, revised after GWP-423 landed (base `691fa191c`). The first version was read on `development` at
35b5c64ec before GWP-423 existed; section 8 records what the landed code confirmed and what changed. Sibling designs:
GWP-425 (containers, CI re-run) and GWP-426 use the same verb family and the same log entry shape.

## 1. The question

With the per-computer maintenance permission ("the grant", GWP-423) on for an organization, a DevOps shift on that
computer should be able to:

1. copy a file (a design file or report committed on a card branch) into a named path under `projects/<project>/docs/`
   of that organization's vault, creating or updating it, **with a document record** (the 2026-12-18/19 case: the
   GWP-311 note and the GW2-07 files had to be placed by an owner session and then adopted by a one-off data migration,
   `apps/server/src/data-migrations/gw2-docs-adopt.ts`);
2. write a project's delivery files through the existing delivery service (`aom recipe save`);

each write checked against the grant first, logged in the DevOps command log with target, path, size, source and
result, refused exactly as today when the grant is off, and confined to the vault / delivery root.

## 2. Findings: the code today

### 2.1 Vault documents

- The only writer of document files into a vault is the server's `publishDocument`
  (`apps/server/src/commands/documents.ts`): it renders the Markdown with front matter (`renderDocumentFile`) and
  queues `vault.write` (and `vault.write_file` for an uploaded non-text file, then its `.md` stub) to the workstation
  `vaultWriteTarget` picks (`commands/vaults.ts`; for a git vault the first connected workstation of the vault's
  audience). The runner executes them in `VaultManager.write` / `writeFile` (`apps/runner/src/vaults/manager.ts`)
  through `writeVaultFile` / `writeVaultBinary` (`vaults/write.ts`), which already refuse an unsafe path
  (`isSafeVaultPath`: no absolute, no `..`, no `.git`, no backslash) and any symlink on the way (`refuseSymlinks`).
- A document record with a **fixed vault path** exists for adoption: `document_uploads.purpose='vault_adopt'` ->
  `completeAdoption` (`commands/document-filing.ts`) stores the document `approved` with
  `fixedPaths: { path }` (text) or `{ filePath }` (other types) and publishes it. That is exactly the record the
  2026-12-18/19 files needed; only the trigger was an owner action (a hand copy plus a data migration).
- `aom doc file` (`documents/file.ts`, `doc.file.begin`) files a document **awaiting the owner's approval** and never at a
  chosen path. The card says not to change it; this design does not touch it.
- No DevOps verb writes into a vault today. A DevOps shell write into a vault folder is refused by the guard / sandbox
  (the vault clones are not DevOps write folders). There is therefore no "today's refusal" text for a vault-document
  write; with the grant off the new verb must change nothing else.

### 2.2 Delivery files

- `aom recipe save --dir <scratch> --project KEY` (`aom-cli.ts`) -> supervisor `recipe.save`
  (`shifts/supervisor.ts:3609`, DevOps only) -> `DeliveryService.save` (`delivery/service.ts`): RPC
  `recipe.save {phase:'begin'}`, read the scratch folder (`readScratch`: no symlinks, no CI paths, secret scan, size
  limits, must hold `recipe.yaml`), `VaultManager.saveDelivery` (one commit into `<folder>/delivery/`, pushed),
  `inspect`, RPC `recipe.save {phase:'done'}` (`observeRecipe`: the owner approves this exact hash with a button).
- Server `deployRpc` (`apps/server/src/delivery/rpc.ts`, refusal at line 201) refuses it unless the DevOps shift works a
  recipe request the CEO filed from an owner turn. **Today's refusal text** (must stay byte-identical):
  `trials and recipe saves belong to a recipe request the CEO filed from a conversation with the Owner`.
- Other-organization scoping already exists: `projectOf(ctx, orgId, key)` only finds projects of the agent's org.

### 2.3 DevOps command log (as landed with GWP-423)

- Runner: `recordDevopsAudit` (`devops/audit.ts`) appends `DevopsAuditEntry` lines to `<data>/logs/devops-audit.jsonl`
  and sends `devops.audit`. Since GWP-423 (commit 2384db667) it **drops** every hook entry of kind `maintenance` or with an
  `orgId`: the hook runs next to the agent, so maintenance entries must come from runner code only.
- GWP-423's maintenance entries are only the switches: `policy/maintenance-log.ts` reads `maintenance.on/off` lines from
  the policy's `window/audit.log` and `runner.ts reportMaintenanceLog()` sends them as `devops.audit` entries
  `{ kind: 'maintenance', orgId, sessionRef: 'maintenance', rule: 'maintenance.on|off' }`, only to a server announcing
  `MAINTENANCE_FEATURE` (`maintenance:1`).
- Schema `DevopsAuditEntrySchema` (`packages/shared/src/protocol/runner.ts`) is now
  `z.object({ at, sessionRef, kind: 'shift'|'chat'|'maintenance', orgId?, shiftKind?, decision, rule, command, target?,
  targetIsDir? }).refine(kind !== 'maintenance' || orgId)`.
- Server: migration `3057_devops_audit_maintenance.sql` added `devops_audit.org_id` and the `maintenance` kind;
  `applyDevopsAudit` (`commands/runner-telemetry.ts`) stores `org_id` only when the workstation serves that organization
  (`workstation_org_serving`); `orgDevopsAudit` lists the org's shift rows **and** `kind='maintenance' AND org_id=$1` rows;
  the API type `DevopsCommandLogEntrySchema` (`api/least-privilege.ts`) carries `orgId?`; the web log
  (`components/DevopsCommandLog.tsx`) already labels `kind === 'maintenance'` rows with `MAINTENANCE_WORDS.logKind`
  ("Maintenance permission", `packages/shared/src/safety.ts`).
- Reported state: the runner sends `safety.state.maintenance: Record<orgId, boolean>` (to a server with the feature); the
  server keeps it in `workstations.safety_state` and reads it per (workstation, org) with
  `safety_state->'maintenance'->($org::uuid::text)` (`orgMaintenance`).

## 3. Options compared

### 3.1 Vault-document write: who writes the file

| Option | For | Against |
| --- | --- | --- |
| A. Runner writes the file into its clone (`VaultManager.write`), then the server adopts it | Result known at once | Two writers: the publish that follows rewrites the Markdown with front matter (second commit); an update must reconcile two copies |
| **B. Server creates/updates the document record with a fixed path, normal publish writes it, routed to this computer** | One writer (the existing publish path, its rules and front matter); the record and the file cannot disagree; updates are ordinary new versions | The write is asynchronous: the verb waits for it (section 4.1 step 7) |
| C. Extend `aom doc file` with a flag | Reuses a verb | The card forbids changing `aom doc file` |

**Pick B.** The runner does every local check before anything is sent (grant, path, symlink in its own clone, secrets),
and the server routes the publish to this computer, so the file is written here under the existing vault write rules.

### 3.2 Delivery-file write

| Option | For | Against |
| --- | --- | --- |
| **A. Same `aom recipe save`; the runner adds `maintenance: true` only when the grant is on; the server accepts it outside a recipe request** | "through the existing delivery service"; no new verb; off = byte-identical | Server must not trust an agent-supplied flag (section 4.2) |
| B. New `aom maintenance delivery` verb | Separate | Duplicates `DeliveryService.save` |

**Pick A.** The grant only lets DevOps *write* the files; the saved recipe still waits for the owner's approval of its
hash before any deploy uses it (`observeRecipe` unchanged). `deploy.trial` stays refused outside a recipe request.

## 4. Design

The grant check is GWP-423's `maintenanceAllowed(store, orgId, kind)` / `maintenanceRefusal(store, orgId, kind)`
(`apps/runner/src/policy/maintenance.ts`), with the kinds **`'vault.document.write'`** and **`'delivery.file.write'`**
(`MAINTENANCE_KINDS`). It reads the policy store on every call.

**Supervisor wiring.** The supervisor holds no `PolicyStore` today. Add one optional dep
`maintenanceRefusal?: (orgId: string, kind: MaintenanceKind) => string | null`, wired in `runner.ts` as
`(org, kind) => maintenanceRefusal(new PolicyStore(this.opts.policyDir ?? policyDir()), org, kind)` (a fresh read on every
call, as GWP-423's other call sites do). An absent dep counts as off. Tests inject a fake.

### 4.1 Vault-document write: `aom maintenance vault-file`

CLI (`apps/runner/src/aom/aom-cli.ts`, under the `maintenance` verb GWP-425 also uses; add to `AOM_SPECS` in
`devops/guard.ts` so the DevOps shell may run it; NOT in `SCAN_RPC_ALLOWED`):

```
aom maintenance vault-file --file <path> --project <KEY> --to <docs path> [--title "<t>"] [--card <REF>] [--tags a,b]
```

- `--file`: a file in the shift's working folders (worktree, else scratch), read with the existing `readFiledFile(path,
  roots, title, tags)` (`documents/file.ts`: confined to the roots, regular file, size, type, secret scan; refused,
  never redacted). To copy from a card branch, DevOps checks the branch out or `git show`s the file into its scratch
  folder first (its normal git work).
- `--to`: the vault path relative to the project folder (`docs/GW2-07-INVOLVEMENT-LEVELS.md`) or the full path
  (`projects/gwp/docs/GW2-07-INVOLVEMENT-LEVELS.md`). It must end in a file name with a document type.
- `--title` defaults to the file name without extension (as the GW2 adoption did). `--card` links the record to a card
  of the same project (like `doc.file.begin`).

Supervisor (`shifts/supervisor.ts`), new IPC method `maintenance.vault_file`, allowed only when
`s.msg.kind === 'devops' && s.msg.agent.isDevops === true`; otherwise `only the DevOps engineer uses the maintenance
permission`. New module `apps/runner/src/maintenance/vault-file.ts` holds the logic (testable without the supervisor):

1. **Grant**: `s.msg.orgId` set (the server sets it on every DevOps shift start, `buildDevopsShiftStart`) and
   `maintenanceRefusal(orgId, 'vault.document.write') === null`. Off -> answer `MAINTENANCE_WORDS.refusedVault` (new
   entry in the runner's `MAINTENANCE_WORDS`, `policy/maintenance.ts`):
   `The maintenance permission is off on this computer, so DevOps cannot write vault documents. The owner can switch it on in Settings.`
   Log one `refused` entry (4.4), send nothing to the server.
2. **Read the source** with `readFiledFile` (above). Source facts for the log: the file's path relative to its root;
   if it lies in a git worktree, `git rev-parse HEAD` and `git branch --show-current` of that worktree (read-only git;
   failures just leave them out); the `--card` ref if given.
3. **Begin** RPC `maintenance.vault_file.begin {project, to, name, size, sha256, title, tags, card?}` -> server
   (4.1.1) answers `{uploadId, vaultId, path, documentId?}` (`path` = full vault path, `documentId` = the document that
   already holds the path, if any) or a refusal (logged as `refused`, printed).
4. **Local target checks** (the runner trusts nothing in the answer): `maintenanceDocTargetProblem(path, projectFolder)`
   (shared, 4.3) again; the vault must be configured here (`vaults.vault(vaultId)`), else
   `the vault of <KEY> is not on this computer: the maintenance permission only writes here`; then the symlink check on
   this computer's clone: export a `checkVaultTarget(dir, path)` from `vaults/write.ts` (= `isSafeVaultPath` +
   `refuseSymlinks`, today's private helpers) and call it inside `vaults.exclusive(vaultId, ...)`. A refusal is logged
   as `refused` with the path.
5. **Grant again** (switch-off takes effect at once), then upload the bytes to the ticket
   (`http.uploadDocument(uploadId, bytes)`, the existing `PUT /api/runner/document-uploads/:id`).
6. Server stores/updates the record and publishes it to **this** workstation (4.1.1).
7. **Wait for the write** here: before step 5 the supervisor registers `{vaultId, path, sha256}` in a small in-memory
   `MaintenanceWriteWatch` (expires after 3 minutes). The runner's `vault.write` / `vault.write_file` command handlers
   (where they call `VaultManager.write` / `writeFile`) resolve a matching watch with their outcome
   (`written` / `unchanged` / `failed: <error>` / `paused`). The verb waits up to 120 s, prints the result with the
   document URL and logs it. No answer in time -> `queued` (the publish retries as for any document), logged so.

#### 4.1.1 Server: `apps/server/src/commands/maintenance-documents.ts` (new)

`maintenanceVaultFileBegin(ctx, shift, params)`, routed in `runner-gateway/handlers.ts` next to `doc.file.begin`:

1. Shift `kind === 'devops'`, agent `is_devops`, `shift.status === 'running'`, `shift.org_id` set. The workstation's
   last reported maintenance state for `shift.org_id` is on: new helper
   `workstationMaintenanceOn(db, workstationId, orgId): Promise<boolean>` in `commands/runner-telemetry.ts` next to
   `orgMaintenance`, `SELECT (safety_state->'maintenance'->($2::uuid::text)) = 'true'::jsonb FROM workstations WHERE id=$1`;
   absent/null (older runner, server without the feature) -> false -> refuse. Defence in depth; the runner's check
   decides. (Do not call it `maintenanceOnFor`: that is the runner's pure policy helper.)
2. Project by key **in `shift.org_id` only** (`project <KEY> not found` otherwise; this is the other-organization
   refusal). Vault = `SELECT id FROM vaults WHERE project_id=$1` and `vaults.org_id = shift.org_id`; no vault ->
   the existing `NO_PROJECT_VAULT` text. `--card`: card of the same project, as `docFileBeginRpc` checks it.
3. Path: `folder = projectVaultFolder(project)`; full = `--to` if it starts with `projects/`, else `${folder}/${to}`;
   `maintenanceDocTargetProblem(full, folder)` (4.3). Size <= `MAX_ATTACHMENT_BYTES`; `ticketRefusal` (secret in title
   or tags).
4. Existing record: `documents WHERE project_id=$1 AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2)`. If none,
   the slug of the title must be free in the project (as `completeAdoption`):
   `a document already uses the name "<title>": give another --title`.
5. Insert `document_uploads` with purpose **`maintenance_file`** (migration below), `workstation_id`, `org_id`,
   `project_id`, `card_id`, `shift_id`, `agent_id`, `name`, `size`, `sha256`, `title`, `tags`, `vault_id`,
   `vault_path`, expiry 10 minutes.

`completeDocumentUpload` gets a third branch `up.purpose === 'maintenance_file'` -> `completeMaintenanceFile(ctx, tx,
up, bytes)`:

- `checkFiledBytes(up, bytes)` (size/hash as announced, type, secret scan).
- **Create**: `storeDocumentIn(... target: 'approved', origin: 'maintenance', actor: { kind: 'agent', id: agent },
  savedBy agent, createdBy: null, note: 'written by DevOps under the maintenance permission',
  stripFrontMatter: text, fixedPaths: text ? { path } : { filePath: path }, card? })`. `origin` gains the value
  `'maintenance'` in the `DocumentCreated` payload schema (shared) and wherever origin is rendered (builder: grep
  `origin === 'adopted'`).
- **Update** of the document holding the path:
  - same bytes as the current version/file -> nothing stored, answer `unchanged`.
  - text document: append `approved -> draft`, `versionEvent(current+1, content)`, `draft -> in_review`,
    `in_review -> approved` (same transaction, actor as above, note as above). A document that is `awaiting` or
    `rejected` approval, `handed_off` or `archived` is refused: `<path> is a document that is <state>: the owner
    decides it`.
  - file document (e.g. the `.html` boards): new event `DocumentFileReplaced { docId, file: {name, contentType, size,
    sha256}, note }`; the projection updates the `file_*` columns and marks the document `publish_state='pending'`
    for its current version; `document_file_data` row replaced in the same transaction. (If the builder finds a cleaner
    existing path for replacing a file, use it.)
- After commit: `publishDocument(ctx, id, { preferWorkstationId: up.workstation_id })`. New optional parameter, passed to
  `vaultWriteTarget(db, vaultId, prefer)`: use `prefer` when that workstation is active and is in the vault's audience
  (same query as `chooseVaultWriteTarget` with `w.id = prefer`), else the normal choice. All other callers unchanged.
- Answer `{ id, title, state: 'approved', url, cardRef, result: 'created' | 'updated' | 'unchanged' }`.

Migration `apps/server/migrations/<next free, 3059 or later>_maintenance_writes.sql`: drop and re-add
`document_uploads_purpose_check` with `'maintenance_file'` added (pattern of `3056_document_ceo_approval.sql`), and
`ALTER TABLE devops_audit ADD COLUMN IF NOT EXISTS maintenance jsonb` (4.4). `org_id` and the `maintenance` kind already
exist (3057); do not re-add them.

### 4.2 Delivery-file write: `aom recipe save` under the grant

Runner:

- Supervisor `recipe.save` branch (`supervisor.ts:3609`): build `params` without any `maintenance` key the caller sent
  (an agent can talk to the IPC socket directly). If `s.msg.orgId` and
  `maintenanceRefusal(s.msg.orgId, 'delivery.file.write') === null`, call `recipeSave(shiftId, params, { maintenance:
  true, orgId })`; otherwise exactly today's call.
- `DeliveryService.save(shiftId, params, o?)`: when `o.maintenance`, add `maintenance: true` to the `begin` and `done`
  RPC params; in `readScratch`, under maintenance only, also refuse a `.claude` segment or a `.mcp.json` / secret-like
  file name (`looksLikeSecret`) with `<path>: agent settings and secret files are never written into a vault`;
  re-check the grant right before `vaults.saveDelivery`. After the save (or a refusal from the server or the checks)
  log one maintenance entry (4.4). Grant off: no flag, no extra check, no log entry: byte-identical to today.

Server (`delivery/rpc.ts`):

- `RecipeSaveParamsSchema` gets `maintenance: z.literal(true).optional()`.
- Before the recipe-request refusal (line ~197):
  `const viaMaintenance = method === 'recipe.save' && params.maintenance === true && await
  workstationMaintenanceOn(ctx.pool, shift.workstation_id, orgId)` (4.1.1 step 1). Condition becomes
  `if (!viaMaintenance && (c.requestKind !== 'recipe' || c.ownerTurn !== true)) return [false, undefined, <same text>]`.
  `deploy.trial` is never affected. The `c.projectKey` check stays (it is a no-op without a request).
- Everything after is unchanged: `projectOf` (other organization -> not found), `projectVault`, `ciGuardReason`,
  `observeRecipe` (the owner still approves the hash). The `done` reply gains nothing.

### 4.3 Path and content rules (shared, one function)

`packages/shared/src/vaults/index.ts`:

```ts
/** A vault path the maintenance permission may write a document to, or the reason it may not. */
export function maintenanceDocTargetProblem(path: string, projectFolder: string): string | null
```

Refuses (each a unit test): not `isSafeVaultPath` (absolute, `..`, empty segment, backslash, drive letter, `.git`);
not under `${projectFolder}/docs/`; any segment `.claude` or `delivery` or `trust` (case-insensitive); a file name
`.mcp.json`, `.env*`, or `looksLikeSecret(name)`; an extension not in `ATTACHMENT_KINDS`. Symlinks are checked on the
runner against its clone (4.1 step 4) and again by `writeVaultFile` / `writeVaultBinary` when the publish lands.
Message: `refusing the path <path>: <reason>` (e.g. `documents go inside projects/gwp/docs/`).

### 4.4 Log entries

GWP-423 logs only the switches, and `recordDevopsAudit` deliberately drops hook entries of kind `maintenance` (keep that
filter). This card therefore adds **one runner-side writer for actions under the grant**, reused by GWP-425/426:

```ts
// apps/runner/src/policy/maintenance-log.ts (next to the switch forwarder)
export function recordMaintenanceAction(
  entry: Omit<DevopsAuditEntry, 'kind' | 'decision' | 'at'> & { orgId: string; decision?: 'allowed' | 'refused' },
  opts: { logFile: string; send: ((entries: DevopsAuditEntry[]) => void) | null; redact: (c: string) => string; now?: () => Date },
): DevopsAuditEntry
```

It builds `{ at, kind: 'maintenance', decision, ... }`, redacts `command` with `redactCommand`, appends the line to the
same `<data>/logs/devops-audit.jsonl` the workstation log uses, and calls `send` only when the server announces
`MAINTENANCE_FEATURE` (pass `null` otherwise; an older server rejects the kind). It is called from runner code
(vault-file module, `DeliveryService.save`), never from the IPC hook path.

Extend `DevopsAuditEntrySchema` (`protocol/runner.ts`) with an optional object, **inside the base `z.object({...})`
before the existing `.refine`** (Zod 4 does not allow `.extend` on a refined object):

```ts
maintenance: z.object({
  action: z.enum(['vault.document.write', 'delivery.file.write']),   // GWP-425/426 add their MaintenanceKind ids
  target: z.string().max(200),   // "vault <vault name> (<KEY>)" or "delivery <KEY>"
  path: z.string().max(400),     // full vault path, or "<folder>/delivery/"
  size: z.number().int().nonnegative().optional(),  // bytes (delivery: total)
  files: z.number().int().optional(),               // delivery: file count
  source: z.object({ file: z.string().max(400).optional(), card: z.string().max(40).optional(),
                     branch: z.string().max(200).optional(), commit: z.string().max(64).optional() }).optional(),
  result: z.enum(['created', 'updated', 'unchanged', 'written', 'queued', 'paused', 'refused', 'failed']),
  documentId: z.string().max(64).optional(),
  vaultCommit: z.string().max(64).optional(),
}).optional()
```

Entry: `kind: 'maintenance'`, `orgId` = `s.msg.orgId`, `sessionRef` = shift id, `shiftKind: 'devops'`,
`decision` = `refused` for a refusal else `allowed`, `rule` = `maintenance:vault.document.write` /
`maintenance:delivery.file.write` (switch rows use `maintenance.on/off`, so the two never collide), `command` = one
readable line, e.g.
`Maintenance permission: wrote projects/gwp/docs/GW2-07-INVOLVEMENT-LEVELS.md (31 KB) into the vault of GWP from GWP-346 (branch guildwise/gwp-346-..., 1a2b3c4): created`.
Never file content, never a token.

Server: `devops_audit.maintenance jsonb` (migration above); `applyDevopsAudit` stores it (its `org_id` rule, set only for
a served organization, already covers these rows); `auditEntry` returns it; `DevopsCommandLogEntrySchema` gets the same
optional `maintenance`. Both views already show these rows: the workstation view lists all of the workstation's rows,
and `orgDevopsAudit` already includes `kind='maintenance' AND org_id=$1`. Web: nothing new is required, since
`DevopsCommandLog.tsx` already labels maintenance rows with `MAINTENANCE_WORDS.logKind` and the `command` line carries
target, path and result. Showing `maintenance.result` as a small badge is optional.

### 4.5 Files

| Area | File | Change |
| --- | --- | --- |
| shared | `vaults/index.ts` | `maintenanceDocTargetProblem` |
| shared | `protocol/runner.ts`, `api/least-privilege.ts` | `maintenance` field on the audit entry (inside the refined object) and the log entry |
| shared | `protocol/ipc.ts`, documents schemas | IPC `maintenance.vault_file`; RPC `maintenance.vault_file.begin` params; `origin: 'maintenance'`; `DocumentFileReplaced` event; `RecipeSaveParamsSchema.maintenance` |
| runner | `policy/maintenance.ts` | `MAINTENANCE_WORDS.refusedVault` (and the delivery line if one is shown) |
| runner | `policy/maintenance-log.ts` | `recordMaintenanceAction` |
| runner | `maintenance/vault-file.ts` (new), `maintenance/write-watch.ts` (new) | verb logic, outcome watch |
| runner | `shifts/supervisor.ts`, `runner.ts` | `maintenanceRefusal` dep (wired in `runner.ts`); route `maintenance.vault_file`; strip/add `maintenance` on `recipe.save`; resolve watches in the `vault.write` / `vault.write_file` handlers |
| runner | `vaults/write.ts` | export `checkVaultTarget(dir, path)` (no behaviour change) |
| runner | `delivery/service.ts` | `save(..., o?)`: flag, extra name checks, grant re-check, log |
| runner | `aom/aom-cli.ts`, `devops/guard.ts` (`AOM_SPECS`), DevOps help text | `aom maintenance vault-file` |
| server | `commands/maintenance-documents.ts` (new), `commands/document-filing.ts`, `commands/documents.ts`, `commands/vaults.ts`, `projections/documents.ts` | begin, complete, update, `preferWorkstationId`, file replace |
| server | `delivery/rpc.ts`, `runner-gateway/handlers.ts`, `commands/runner-telemetry.ts` | maintenance path for `recipe.save`; route; `workstationMaintenanceOn`; store/return `maintenance` |
| server | `migrations/<next free>_maintenance_writes.sql` | upload purpose check; `devops_audit.maintenance jsonb` |
| web | DevOps log views | optional result badge only (rows are already marked) |
| docs | `docs/RUNNER.md` (maintenance section GWP-423 added), DevOps help | the verb and what the permission writes |

Size: about 600-900 changed lines across shared, runner, server and a migration: **large**.

### 4.6 Risks

1. Agent forges the flag: the runner strips `maintenance` from `recipe.save` params and adds it only from its own
   check; the server also requires the computer's reported state. The vault verb has no flag at all. Maintenance log
   entries cannot be forged through the hook (GWP-423 filter kept).
2. Other organization on a shared computer: every lookup on the server is by `shift.org_id`; the runner checks the
   grant for `s.msg.orgId`; the vault must be the project's vault of that org; `applyDevopsAudit` only tags a row with an
   org the workstation serves.
3. Publishing elsewhere: `preferWorkstationId` keeps the write on this computer; if this computer is not in the vault's
   audience the begin step already refused (the vault must be configured here).
4. Overwriting owner work: an update only touches the document that already holds that exact path, never one
   awaiting approval, rejected, handed off or archived; each update is a new version (history kept).
5. Recipe under the grant still needs the owner's approval before any deploy uses it.
6. GW2-07 follow-up 5 says the permission is "bounded by the computer's ceiling and never covers deletion, secrets or
   live systems": nothing here deletes (an update keeps history), reads secrets or changes live systems.

## 5. Refusal matrix

| Case | Where | Text | Logged |
| --- | --- | --- | --- |
| Grant off, `aom maintenance vault-file` | runner | `MAINTENANCE_WORDS.refusedVault` | refused |
| Grant off, `aom recipe save` outside a recipe request | server | today's text, unchanged | no (as today) |
| Grant on, project of another org | server | `project <KEY> not found` (as `projectOf`) | refused |
| Computer has not reported the grant on (server side) | server | `the maintenance permission is not on for this organization on this computer` | refused |
| `../`, absolute, `.git`, outside `<folder>/docs/` | runner, then server | `refusing the path <p>: ...` | refused |
| Symlink in the vault clone on the way | runner (before upload), again at write | `refusing to write through a symlink: <p>` | refused / failed |
| `.claude/`, `.mcp.json`, `.env*`, secret-like name, `delivery/`, `trust/` | runner and server | `refusing the path <p>: ...` | refused |
| Secret in content, title or tags | runner (`readFiledFile`), server (`checkFiledBytes`) | existing texts | refused |
| Not a DevOps shift | runner | `only the DevOps engineer uses the maintenance permission` | no (no DevOps log) |

## 6. Acceptance criteria mapped

| AC | Design |
| --- | --- |
| Grant on: copy from a card branch into `projects/<p>/docs/`, file and record appear, no owner | 4.1: verb -> `maintenance_file` ticket -> approved record with fixed path -> publish to this computer -> watch confirms |
| Grant on: delivery files through the delivery service, no owner | 4.2: `aom recipe save` with runner-added flag, server accepts outside a recipe request |
| Every write in workstation and org log with target, path, result | 4.4: `recordMaintenanceAction` -> `kind: 'maintenance'` row with `orgId` + `maintenance` object + readable `command`; both views already list such rows |
| Grant off: refused as today, nothing written | vault verb refused before any RPC; `recipe.save` sends no flag -> server's unchanged text |
| Other org refused even with grant on | 4.1.1 step 2, 4.2 (`projectOf` in `shift.org_id`), runner grant per `s.msg.orgId` |
| `../`, absolute, symlink refused and logged | 4.3 + 4.1 step 4 + existing `refuseSymlinks`; section 5 |

## 7. Tests (unit; builder)

Runner (`apps/runner/test/maintenance-vault-file.test.ts`, fake rpc/http/vaults, fake `maintenanceRefusal`, temp git vault):
- grant off -> refused text, no rpc, no upload, one `refused` log entry; grant on -> begin, upload, watch resolved,
  `created` entry with target, path, size, source (worktree HEAD/branch).
- grant switched off between begin and upload -> no upload, `refused`.
- paths: `../x`, `/etc/x`, `projects/gwp/../../x`, `projects/other/docs/x.md`, `projects/gwp/docs/.claude/x.md`,
  `projects/gwp/.mcp.json`, `projects/gwp/docs/.env`, `projects/gwp/delivery/x.md` -> refused and logged, nothing sent;
  a `docs -> /tmp` symlink in the clone -> refused before upload.
- non-DevOps shift -> refused.
- `recordMaintenanceAction`: writes the jsonl line, sends only when `send` is given, redacts the command; the existing
  `recordDevopsAudit` filter test (hook maintenance entries dropped) stays green.
Shared: `maintenanceDocTargetProblem` table test; `DevopsAuditEntrySchema` still refuses a maintenance entry without
`orgId` and accepts the `maintenance` object.
Delivery (`apps/runner/test/delivery-service.test.ts` additions): grant off -> params without `maintenance`, no log;
grant on -> flag on begin and done, log entry; agent-sent `maintenance: true` with grant off is stripped; `.claude/`
file in the scratch folder refused under maintenance only.
Server (`apps/server/test/maintenance-documents.test.ts`, `delivery-rpc` tests; test Postgres): begin refused for a
non-DevOps shift, another org's project, a computer whose `safety_state.maintenance[org]` is false or absent; create ->
approved document with fixed path and `origin: 'maintenance'`, publish queued to the preferred workstation; update text
-> new version approved; update file -> file replaced, publish pending; same bytes -> `unchanged`; awaiting/rejected
document refused. `recipe.save` with flag + state on -> allowed outside a request; flag + state off, or no flag ->
today's exact text; `deploy.trial` with flag -> still refused. `applyDevopsAudit` stores `maintenance` and the org view
returns it. Regression: existing `vault-write`, `vault-manager`, `delivery-service`, `document-filing`, `documents`,
`maintenance`, `maintenance-permission` tests unchanged and green.
E2E (tester): with the grant on, a DevOps shift copies a design file from a card branch into `projects/<p>/docs/`; the
document appears approved at that path and both DevOps logs show the entry; with the grant off the same shift is refused.

## 8. Assumptions about GWP-423, checked against the landed code (691fa191c)

1. **Holds.** `maintenanceAllowed(store, orgId, kind)` and `maintenanceRefusal(...)` are in
   `apps/runner/src/policy/maintenance.ts`; both read the store on every call; unreadable, missing, setup not done or not
   on for that org -> not allowed. The supervisor gets it through a new `maintenanceRefusal` dep (section 4).
2. **Revised (names).** `MAINTENANCE_KINDS` holds `'vault.document.write'` and `'delivery.file.write'` (dotted, not
   `vault_document_write` / `delivery_file_write`). This report now uses the landed ids in the grant checks, the
   `maintenance.action` enum and the `rule` strings.
3. **Revised (did not hold).** GWP-423 logs only the switches (forwarded from `window/audit.log` by `runner.ts`), and
   `recordDevopsAudit` drops hook entries of kind `maintenance` or with an `orgId`. This card adds
   `recordMaintenanceAction` in `policy/maintenance-log.ts` (4.4), called from runner code only, plus the `maintenance`
   object; GWP-425/426 reuse it. `devops_audit.org_id`, the `maintenance` kind, the org view filter and the web label
   already exist (3057), so the migration adds only the `maintenance jsonb` column.
4. **Holds.** The runner sends `safety.state.maintenance` per offered org to a server with `MAINTENANCE_FEATURE`; the
   server keeps it in `workstations.safety_state`. There is no per-(workstation, org) helper yet: this card adds
   `workstationMaintenanceOn` (4.1.1 step 1) using the same expression as `orgMaintenance`.
5. **Holds.** `ShiftStartSchema.orgId` is optional in the schema, but `buildDevopsShiftStart` always sets
   `orgId: agent.org_id`. A shift message without it is refused by the verb.
6. **Holds.** The runner's words are in `MAINTENANCE_WORDS` (`apps/runner/src/policy/maintenance.ts`, "THE place to change
   them"); the web/desktop copy is `MAINTENANCE_WORDS` in `packages/shared/src/safety.ts`. The new refusal line goes into
   the runner's copy.

## 9. Open points (decided here, revisit if the owner disagrees)

1. Updating a stored **file** document (the `.html` boards) needs a new `DocumentFileReplaced` event. Kept in scope
   because requirement 1 says "creating or updating"; if the builder finds it too wide, ship text updates and refuse a
   changed file document with `<path> is a stored file: changing it needs the owner` and raise a follow-up.
2. CI checks files (`delivery/ci/*.yml`) stay out: they are edited on the Environments page and `readScratch` already
   refuses them.
3. GW2-07 has no wording for these lines; they follow the GWP-423 wording (ledger 833f0fff).
