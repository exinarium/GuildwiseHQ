# GWP-321: shifts file documents in the project vault (`aom doc file`), approval queue in Documents, adoption of three hand-placed files

Status: design, ready to build. Base commit `672ba3288`. Group `vault-filing`: this card comes first; GWP-322 (Ada files from chat, CEO "document approval" policy) builds on its state, events and approval path.

## 1. The question

1. How does a shift, in any stage (build and design included), put a file into Documents and from there into `projects/<key>/docs/`, without going through the stage-gated `aom publish` outcome?
2. How is an agent-filed document held for owner approval so that nothing (the scheduler included) writes it to the vault before approval, while approval reuses the one existing vault writer?
3. Which limits and secret checks apply, and which existing ones can be reused?
4. How do the three hand-placed files (`GW2-06-ADA-POLICY-SCREENS.md`, `GW2-06-ada-policy-boards.html`, `smarter-ada-ceo-abilities-gap-list.md`) become Documents entries without duplicates, `-2` slugs or changed HTML bytes?

## 2. Findings (what the code does today)

### Documents (server, shared)

- `packages/shared/src/documents/index.ts`: `DocumentStatus` is the *editorial* status (`draft`, `in_review`, `approved`, `handed_off`, `archived`) with `DOCUMENT_TRANSITIONS`. `publish_state` (`none | pending | queued`) is a separate field that tracks the vault copy.
- `apps/server/src/projections/documents.ts`: `DocumentStatusChanged` to `approved` sets `publish_state='pending'` and `publish_version`. `DocumentTagsChanged` flips an approved document back to `pending` (the vault copy carries the tags). A document that never reaches `approved` keeps `publish_state='none'`.
- `apps/server/src/commands/documents.ts`:
  - `uploadDocument` (owner or admin, `assertManager`): `safeAttachmentName` + `checkAttachment` (shared type/size/magic check, 20 MB `MAX_ATTACHMENT_BYTES`). Text types (`md`, `markdown`, `txt`) become version 1 content; any other allowed type is stored as bytes in `document_file_data` with `file_*` columns. Then it appends `DocumentCreated`, `DocumentVersionSaved`, `draft→in_review`, `in_review→approved` in one transaction and calls `publishDocument` after commit.
  - `publishDocument` is the single vault writer. It only acts when `publish_state='pending'` and `status in (approved, handed_off)`. For a file document it first queues `vault.write_file` (`<folder>/docs/files/<slug>.<ext>`, the runner fetches the bytes from `/api/runner/document-files/:id` and writes them unchanged), then `vault.write` of the Markdown sidecar `<folder>/docs/<slug>.md` (`renderDocumentFile`: front matter + content; for a file document the content is empty, so the sidecar is the "Markdown stub").
  - `publishPendingDocuments` (scheduler, `apps/server/src/scheduler/scheduler.ts:219`) retries every row with `publish_state='pending' AND status IN ('approved','handed_off')`.
  - `uniqueSlug` adds `-2`, `-3` ... on a slug clash.
- The `documents` table (`apps/server/migrations/2341_documents.sql`, `2750_document_tags_files.sql`) is a projection of the `Document*` events (`packages/shared/src/events/document.ts`); file bytes are operational (`document_file_data`, outside the event log).

**Answer to the planner's open point:** `pending` already means "approved, the vault copy is owed". An unapproved agent document must therefore never reach `status='approved'`; keeping it in `in_review` already keeps it out of both `publishDocument` and the scheduler query. The design still adds an explicit guard in both (defence in depth, AC "the scheduler never publishes an unapproved agent document").

### Runner: how a shift talks to the server

- `aom publish` is a terminal *outcome* (`report(ctx, outcome('published', ...))`, `apps/runner/src/aom/aom-cli.ts:2017`), so it is limited to stages that list a `published` outcome. That is the "stage gate". Non-terminal verbs (`aom comment`, `aom brief`, `aom card attach`) are plain RPCs (`rpc(ctx, '<method>', params)`) that are not gated by stage; `claude-policy.ts` allows `aom *` for every role, so **no policy change is needed there**.
- The supervisor's RPC switch (`apps/runner/src/shifts/supervisor.ts` ~3440-3636) intercepts methods it answers itself and forwards the rest to the server (`this.deps.rpc(shiftId, method, params)`).
- Precedent for an agent sending a file to the server: `aom card attach` → `attachFileFromAgent` (`apps/runner/src/attachments/index.ts:303`): the runner confines the path (`confineAny`), checks it with the shared `checkAttachment`, asks the server for an upload ticket (`card.attach.begin`, `apps/server/src/commands/card-attachments.ts:284`, row in `card_attachment_uploads`, 10 minutes), then PUTs the bytes (`ServerHttp.upload` → `PUT /api/runner/uploads/:id` → `completeUpload`, which re-checks size and sha256). The agent never talks to the server itself.
- Secret checks on agent text bound for the vault: the architect's report is refused by `scanReportForSecrets` (`packages/shared/src/investigation/index.ts:96`, used in `supervisor.ts` `prepareInvestigation` ~4878) with "the report seems to contain <labels>: remove it". The mock agent already has a `secret` action exercising that refusal. This is the check to reuse ("the same redaction checks as other agent text, not a new list"). It is detect-and-refuse, which is also the only option compatible with byte-identical non-Markdown files (redacting would change bytes).
- Card thread messages: `cardMessage(card, { kind: 'agent', agentId }, 'comment', body)` in `apps/server/src/commands/common.ts:34`. Web links: `ctx.config.publicOrigin` + `/documents/:id` (`apps/web/src/router.tsx:267`).

### The vault and the three hand-placed files

- The project vault holds the three files at `projects/gwp/docs/` (read on this workstation): `GW2-06-ADA-POLICY-SCREENS.md` (35 KB, a hand-written front matter block without `document_id`), `GW2-06-ada-policy-boards.html` (164 KB, directly in `docs/`, *not* in `docs/files/`) and `smarter-ada-ceo-abilities-gap-list.md` (18 KB, no front matter). Earlier uploads follow the normal layout (`gw2-boards-png.md` sidecar + `files/gw2-boards-png.zip`).
- The default paths for these titles would be `projects/gwp/docs/gw2-06-ada-policy-screens.md` (case differs), `projects/gwp/docs/files/gw2-06-ada-policy-boards.html` (other folder). Publishing them through the default layout would leave the hand-placed copies behind (duplicates) and break the reference from `GW2-06-ADA-POLICY-SCREENS.md` to `GW2-06-ada-policy-boards.html` by name. There is no vault delete command for documents.
- **The server does not have these bytes.** The vault lives in runner clones; the server only *sends* `vault.write` / `vault.write_file` / `vault.move` commands. There is no "read a vault file" command today (`packages/shared/src/protocol/runner.ts` ~1510). So adoption needs one small new runner command that reads a file from the clone and uploads it to the server.
- One-off server data fixes live in `apps/server/src/data-migrations/` (run at start-up, recorded in `data_migrations`, idempotent). `guildwisehq-runner-rule.ts` is the precedent for a migration aimed at the GuildwiseHQ project by its remote (`github.com/exinarium/guildwisehq`).

## 3. Options compared

### 3.1 Command path

| Option | Verdict |
|---|---|
| A. Another outcome next to `published` | Rejected: outcomes end the shift and are stage-gated by definition; the card wants it usable mid-shift in every stage. |
| B. Non-terminal RPC `doc.file` handled by the supervisor + upload ticket, like `aom card attach` | **Chosen.** Not stage-gated, path confinement and checks happen on the runner, the agent never holds a server credential, bytes travel over the existing runner HTTP channel. |
| C. Send the bytes base64 inside the RPC | Rejected: 20 MB files over the WebSocket RPC; the ticket pattern exists and re-checks sha256. |

### 3.2 Awaiting-approval state

| Option | Verdict |
|---|---|
| A. New `DocumentStatus` value `awaiting_approval` | Rejected: changes the editorial enum, the DB `CHECK`, `DOCUMENT_TRANSITIONS`, every status label/filter in the web, and still needs who/when/reason columns. Mixes "editorial stage" with "who may publish". |
| B. Separate field `approval` (`awaiting | approved | rejected`, NULL = no approval step) plus provenance columns; the document stays `in_review` while awaiting | **Chosen.** Owner uploads and authored documents keep `approval = NULL` and behave exactly as today. `in_review` already keeps it out of the publish path; the guards make that explicit. GWP-322 reuses the same field with an agent approver. |

### 3.3 Adoption of the three files

| Option | Verdict |
|---|---|
| A. Owner re-uploads them through Documents | Rejected: new default paths → duplicates next to the hand-placed copies, not automated or idempotent, and the test plan asks for a run against a vault fixture. |
| B. Builder files them with `aom doc file` | Rejected: agent-attributed, goes through the queue, paths outside the worktree are refused, still duplicates. |
| C. Commit the three files into this repository and import them in a migration | Rejected: product code must not carry one organisation's vault content. |
| D. Data migration asks the workstation to read the files from the vault clone (`vault.read_file`), the server creates the documents with **pinned vault paths** equal to the hand-placed paths, then publishes through `publishDocument` | **Chosen.** No duplicates, no renames, no `-2` slugs, links between the files keep working, HTML bytes unchanged (the runner's `writeVaultBinary` makes no commit when the bytes are identical), idempotent. |

## 4. Recommendation and design

### 4.1 Data model (one SQL migration, e.g. `apps/server/migrations/3055_document_filing.sql`; take the next free number)

Projection columns on `documents` (all nullable, rebuilt from events; existing rows unchanged):

```sql
ALTER TABLE documents ADD COLUMN IF NOT EXISTS origin text;                 -- NULL (authored/upload, as today) | 'agent' | 'adopted'
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_by_agent_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_by_agent_name text;     -- name at filing time
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_shift_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS card_id uuid;                 -- the linked card
ALTER TABLE documents ADD COLUMN IF NOT EXISTS card_ref text;                -- for display without a join
ALTER TABLE documents ADD COLUMN IF NOT EXISTS filed_sha256 text;            -- sha256 of the filed bytes (idempotent re-filing)
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval text
  CHECK (approval IS NULL OR approval IN ('awaiting','approved','rejected'));
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_by_kind text
  CHECK (approval_by_kind IS NULL OR approval_by_kind IN ('user','agent')); -- 'agent' is for GWP-322 (Ada)
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_by_id uuid;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_at timestamptz;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS approval_reason text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vault_path_fixed text;        -- adoption: sidecar/Markdown path kept as found
ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_vault_path_fixed text;   -- adoption: original file path kept as found
CREATE INDEX IF NOT EXISTS documents_approval_awaiting ON documents (org_id) WHERE approval = 'awaiting';
```

Operational table (not projected; like `card_attachment_uploads`), one table for both agent filing tickets and vault-read tickets:

```sql
CREATE TABLE IF NOT EXISTS document_uploads (
  id             uuid PRIMARY KEY,
  purpose        text NOT NULL CHECK (purpose IN ('agent_file','vault_adopt')),
  workstation_id uuid NOT NULL,
  org_id         uuid NOT NULL,
  project_id     uuid NOT NULL,
  card_id        uuid,
  shift_id       uuid,            -- agent_file
  agent_id       uuid,            -- agent_file
  name           text NOT NULL,   -- safe file name
  size           bigint,          -- agent_file: announced; vault_adopt: NULL until read
  sha256         text,            -- agent_file: announced
  title          text NOT NULL,
  tags           text[] NOT NULL DEFAULT '{}',
  vault_id       uuid,            -- vault_adopt
  vault_path     text,            -- vault_adopt: the path to read and keep
  provided_by    uuid,            -- vault_adopt: the org owner (attribution)
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','failed')),
  error          text,
  expires_at     timestamptz,     -- agent_file: now + 10 min; vault_adopt: NULL (waits for the workstation)
  created_at     timestamptz NOT NULL
);
```

### 4.2 Events (`packages/shared/src/events/document.ts`)

- `DocumentCreated`: add optional fields (absent for owner uploads, so their events and rows are unchanged):
  - `origin: 'agent' | 'adopted'`
  - `filedBy: { kind: 'agent', agentId, agentName, shiftId: Id.nullable() }`
  - `card: { id, ref }`
  - `approval: 'awaiting'` (only for agent filing)
  - `fileSha256` for idempotency is already `file.sha256` for files; for text use a new optional `filedSha256`
  - `fixedPaths: { path?: string, filePath?: string }` (adoption only; validate with `isSafeVaultPath`, max 500)
- New `DocumentApprovalDecided { docId, decision: 'approved' | 'rejected', by: { kind: 'user' | 'agent', id }, reason?: string(max 500) }`. Always appended together with the matching `DocumentStatusChanged` (`in_review→approved` or `in_review→archived`) in one transaction. Add it to `browser-gateway/visibility.ts` next to the other document events, and to the projector type list.
- Projection: `DocumentCreated` fills the new columns; `DocumentApprovalDecided` sets `approval`, `approval_by_kind`, `approval_by_id`, `approval_at = e.createdAt`, `approval_reason`.

### 4.3 Shared (`packages/shared/src/documents/index.ts`)

- `DOCUMENT_APPROVAL_STATES = ['awaiting','approved','rejected']`, `DocumentApprovalSchema`.
- `DocumentDtoSchema` gets optional fields, present only when set (so an owner upload's DTO is what it was):
  `origin?`, `filedBy?: { kind: 'agent', agentId, name, shiftId|null }`, `card?: { id, ref }`, `approval?: { state, by?: { kind, id, name|null }, at?, reason? }`.
- `ListDocumentsQuerySchema.approval?: DocumentApprovalSchema`.
- `ApproveDocumentRequestSchema { note?: string(max 500) }`, `RejectDocumentRequestSchema { reason: string(1..500) }`.
- `DocFileParamsSchema` for the RPC (`name`, `size`, `sha256`, `title 1..200`, `tags string[] ≤ 20`, `card?`).
- A pure helper `stripFrontMatter(text)` (a leading `---\n…\n---\n` block) for adopting a Markdown file that already has one, and `documentPaths(d, folder)` returning `{ path, filePath, fileRel }`: `vault_path_fixed ?? documentVaultPath(slug, folder)`, `file_vault_path_fixed ?? documentFileVaultPath(slug, ext, folder)`, and `fileRel = posix.relative(dirname(path), filePath)` (today `files/<slug>.<ext>`, unchanged for normal documents).
- Help text line for the CLI in `packages/shared/src/prompt/instructions.ts` "Other commands": ``- `aom doc file --file <path> --title "<title>" [--tags a,b] [--card <REF>]`: file a document from your working directory into the project's Documents; it waits for the owner's approval before it reaches the vault.``

### 4.4 Runner

1. **CLI** (`apps/runner/src/aom/aom-cli.ts`): new verb `doc` with sub `file`:
   `aom doc file --file <path> --title "<t>" [--tags a,b] [--card <REF>]`. Missing `--file` or `--title` → `UsageError` with the usage line. `rpc(ctx, 'doc.file', { path: resolvePath(file), title, tags: csv split, card? })`, print the result text. Add it to the help block (~3180) for every role.
2. **Supervisor** (`apps/runner/src/shifts/supervisor.ts` RPC switch): intercept `doc.file` (before the fall-through to the server) → `this.docFile(s, params)`:
   - Working directory = `s.worktree?.path`; with no worktree (a design made before its dependencies landed) the shift's scratch dir `s.sandbox.scratch`. Neither → "this shift has no working directory".
   - `confine(workDir, path)` (follows symlinks on both sides); refuse otherwise with `<path> is outside your working directory (<dir>): only files there can be filed`. Must be a regular file.
   - `size > MAX_ATTACHMENT_BYTES` → refuse before reading. Read bytes; `checkAttachment(safeAttachmentName(basename), bytes)` (same type/size/magic check as owner uploads); refusal text is the shared `reason`.
   - Secret check: text = UTF-8 decode for text kinds (`ATTACHMENT_KINDS[ext].text`), else `bytes.toString('latin1')` (finds plain-text secrets in uncompressed PDF/ZIP members; compressed streams are not inspected, same limit as today). Run `scanReportForSecrets(text)` and also over `title` and `tags`. Any label → refuse: `<name> seems to contain <labels>: remove it and file again (nothing was stored)`. No redaction (bytes must stay identical).
   - `this.deps.rpc(shiftId, 'doc.file.begin', { name, size, sha256, title, tags, card? })` → `{ uploadId }` or the server's error text.
   - `http.uploadDocument(uploadId, bytes)` (new `ServerHttp` method, `PUT /api/runner/document-uploads/:id`, returns JSON) → `{ id, title, state, url, cardRef, existing? }`.
   - Result text: `Filed "<title>" as document <id> (awaiting approval), linked to <REF>: <url>` (or `Already filed as document <id> ...` when the server returns `existing`).
   - Not allowed in read-only scans (it is not in `SCAN_RPC_ALLOWED`, so that already holds) and not inside a DevOps box (`insideBoxRpc`): leave both as they are.
3. **New runner command `vault.read_file`** (adoption only): payload `{ vaultId, path, uploadId, maxBytes }` in `CommandPayloadSchemas` (`packages/shared/src/protocol/runner.ts`) and the command type list. Handler next to `vault.move` (`apps/runner/src/runner.ts` ~6136), implementation in `apps/runner/src/vaults/write.ts` (or a small `read.ts`) reusing `checkedBinaryTarget` (safe path, no symlink):
   - only paths with a `docs` segment (`projects/<x>/docs/**` or `org/docs/**`), not `delivery/` or `trust/`, extension in `ATTACHMENT_KINDS`, not matching `looksLikeSecret` (shared), regular file, `≤ maxBytes`;
   - PUT the bytes to `/api/runner/document-uploads/:uploadId`; `done(true, { size, sha256 })` or `done(false, reason)`.
   - `apps/runner/src/policy/gate.ts`: classify it as a read (no hold); add to any exhaustive command switch the compiler points at.

### 4.5 Server

1. **`apps/server/src/commands/documents.ts`**
   - Extract the body of `uploadDocument` (name check, `checkAttachment`, UTF-8/`DOCUMENT_MAX_CHARS` for text, file metadata, slug, events) into an internal `storeDocumentIn(ctx, tx, input)` with an `origin`/`filedBy`/`card`/`approval`/`fixedPaths` option and a `status: 'approved' | 'in_review'` target. `uploadDocument` calls it exactly as today (owner, `approved`, then `publishDocument`): **no behaviour change for owner uploads**.
   - `fileDocumentForShift` (RPC `doc.file.begin`, dispatched in `apps/server/src/runner-gateway/handlers.ts` next to `card.attach.begin`, before the `shift.kind === 'ceo'` refusal so GWP-322 can extend it):
     - Allowed: `shift.kind === 'card'` (every role and stage) and a `devops` shift whose request has a card. Others → "`aom doc file` is for shifts that work a card". The shift must be running.
     - Card: default `shift.card_id`. `card` param → card by ref in the shift's org; **refuse if `card.project_id !== shift card's project_id`**: `<REF> is in another project: a document can only be linked to a card of <KEY>`. Unknown ref → not found.
     - Re-validate params (`DocFileParamsSchema`), `size ≤ MAX_ATTACHMENT_BYTES`, extension allowed and not executable, `tagsOf(tags)`. Insert a `document_uploads` row (`agent_file`, expires in 10 min, sweep expired rows like `card_attachment_uploads`). Return `{ uploadId }`.
   - `completeDocumentUpload(ctx, workstationId, id, bytes)` for `PUT /api/runner/document-uploads/:id` (runner bearer token, `runnerOf`):
     - `agent_file`: ticket `FOR UPDATE`, workstation matches, not expired, size + sha256 match; **re-run `checkAttachment` and `scanReportForSecrets`** (422 `document_secret`, nothing stored). Idempotency: an `awaiting` document with the same `card_id`, `title` and sha256 → return it with `existing: true`. Else `storeDocumentIn(... origin 'agent', filedBy { agentId, agentName (agents.name), shiftId }, card, approval 'awaiting', target status 'in_review', createdBy NULL)`: `DocumentCreated` + `DocumentVersionSaved` (savedBy `{ kind: 'agent', id: agentId }`) + `DocumentStatusChanged draft→in_review` (note `filed by <agent> from <REF>`), plus in the same append `cardMessage(card, { kind: 'agent', agentId }, 'comment', 'Filed a document for approval: [<title>](/documents/<id>)', { documentId })`. **No `publishDocument` call.** Mark ticket done. Respond `{ id, title, state: 'awaiting', url: publicOrigin + '/documents/' + id, cardRef }`.
     - `vault_adopt`: see 4.6.
   - `approveDocument(ctx, who, id, { note })` and `rejectDocument(ctx, who, id, { reason })`: `assertManager(who)` (Owner/Admin, the same people who may upload; an agent never reaches these routes, so an agent cannot approve its own document). Require `approval === 'awaiting'` (else 409 `not_awaiting`). Approve: `DocumentApprovalDecided{approved, by user}` + `DocumentStatusChanged in_review→approved` (by user), then after commit **`publishDocument(ctx, id)`** (the one writer). Reject: `DocumentApprovalDecided{rejected, reason}` + `DocumentStatusChanged in_review→archived` (note = reason); nothing is queued.
   - Guards:
     - `publishDocument`: return `not_pending` when `approval IN ('awaiting','rejected')` (first check).
     - `publishPendingDocuments`: add `AND (approval IS NULL OR approval = 'approved')` to the query.
     - `changeDocumentStatus`: an `awaiting` document → 409 `awaiting_approval` ("approve or reject it"); a `rejected` document cannot be reopened (409 `document_rejected`); `saveDocumentVersion` on an `awaiting`/`rejected` document → 409. `setDocumentTags` stays allowed (metadata; the projection only re-publishes approved documents).
   - `publishDocument`: use `documentPaths(d, folder)` for the sidecar path, the file path and the sidecar's `file:` value. Normal documents get exactly the paths and bytes they get today. For a file document whose `file_vault_path_fixed` is set, the `vault.write_file` still runs; the runner sees identical bytes and makes no commit.
   - `documentDto`: map the new columns into the optional DTO fields; approver name via `LEFT JOIN users` in the list/get queries (or a second lookup). `listDocuments`: `approval` filter.
   - `renderDocumentFile`: add optional `filed_by`, `card` and `approved_by` front-matter lines **only when set** (sidecar Markdown only; never touches the original file's bytes). Owner uploads render the same text as today.
2. **Routes** (`apps/server/src/routes/documents.ts`): `POST /api/documents/:id/approve`, `POST /api/documents/:id/reject`; inside the raw-body plugin `PUT /api/runner/document-uploads/:id` (`BODY_LIMIT`). Add `/api/runner/document-uploads/` to `apps/server/src/auth/origin-check.ts` next to `/api/runner/uploads/`.
3. Agents never see awaiting documents in the vault because nothing is written there; no agent RPC lists Documents today.

### 4.6 Adoption of the three files (data migration `gw2-docs-adopt-2026-12`)

`apps/server/src/data-migrations/gw2-docs-adopt.ts`, registered in `DATA_MIGRATIONS` (`index.ts`):

```ts
const FILES = [
  { path: 'docs/GW2-06-ADA-POLICY-SCREENS.md',        title: 'GW2-06-ADA-POLICY-SCREENS',          card: 'GWP-312' },
  { path: 'docs/GW2-06-ada-policy-boards.html',       title: 'GW2-06-ada-policy-boards',           card: 'GWP-312' },
  { path: 'docs/smarter-ada-ceo-abilities-gap-list.md', title: 'Smarter Ada: CEO abilities gap list', card: 'GWP-311' },
]; // paths relative to the project's vault folder (projectVaultFolder → projects/gwp); tags ['gw2']
```

- Target: projects with key `GWP` that have a repository on `github.com/exinarium/guildwisehq` (reuse the constant from `guildwisehq-runner-rule.ts`). Other installations: nothing to do, record done.
- For each file: skip if a document of that project already has `vault_path_fixed` or `file_vault_path_fixed` equal to the full path, or an open `vault_adopt` ticket exists. Otherwise the slug is `documentSlug(title)`; **if another document already holds that slug, log and stop for that file (never `-2`)**. Insert a `document_uploads` row (`vault_adopt`, `provided_by` = the organisation Owner) and `enqueueRunnerCommand(target.workstationId, 'vault.read_file', { vaultId, path, uploadId, maxBytes: MAX_ATTACHMENT_BYTES })` with `vaultWriteTarget` (queued until the workstation connects).
- Record the migration only when every file is adopted or queued; with no vault or no workstation it is not recorded and runs again at the next start.
- `completeDocumentUpload` for `vault_adopt`: idempotency check again (a document with that fixed path → mark done, create nothing); `checkAttachment`; Markdown: content = `stripFrontMatter(text)`, `fixedPaths.path` = the path; other types: bytes into `document_file_data`, `fixedPaths.filePath` = the path (the sidecar stub goes to the default `projects/gwp/docs/gw2-06-ada-policy-boards.md`). `storeDocumentIn(... origin 'adopted', createdBy = provided_by, card link, tags ['gw2'], target 'approved', no approval)`, status events note `placed in the vault by the owner, adopted`; then `publishDocument`. Result in the vault:
  - `GW2-06-ADA-POLICY-SCREENS.md` replaced in place by the rendered sidecar (front matter with `document_id` and `tags: ["gw2"]` + the original body);
  - `GW2-06-ada-policy-boards.html` unchanged (identical bytes, no commit) + new stub `gw2-06-ada-policy-boards.md` pointing at it (`file: "GW2-06-ada-policy-boards.html"`);
  - `smarter-ada-ceo-abilities-gap-list.md` replaced in place by the rendered sidecar.
  A second run (migration recorded, or fixed paths present) creates nothing.
- The card thread of GWP-312 / GWP-311 gets no message for adoption (owner-provided, not filed by an agent); the document shows the card link.

### 4.7 Web (`apps/web/src/pages/Documents.tsx`, `apps/web/src/api/queries/documents.ts`)

- Queries: `useApproveDocument(id)`, `useRejectDocument(id)`; `approval` in the list filter params.
- List: a `FilterChip` "Awaiting approval" (sets `approval=awaiting`); a warning-tone `Badge` "Awaiting approval" or "Rejected" on rows that have `approval`; owner uploads show no new badge.
- Document page: a provenance block shown only when `filedBy`/`origin`/`card`/`approval` are present: "Filed by <agent> from <REF link to /cards/<ref>> on <date>", "Provided by the owner (adopted from the vault)", "Approved by <name> on <date>" or "Rejected by <name> on <date>: <reason>". For `approval === 'awaiting'` and a manager: **Approve** and **Reject** (dialog with a required reason) replace the generic status buttons. Stable `data-testid`s: `document-approval-badge`, `document-provenance`, `document-approve`, `document-reject`, `document-reject-reason`, `documents-filter-awaiting`.
- Help: a short section in `apps/web/src/help/articles/ledger-and-vaults.md` (agent-filed documents, approval, rejection) and the page help entry in `page-help-content.ts`.

### 4.8 Tests (builder: unit and server integration; the tester owns the new E2E spec)

- Shared: `documentPaths` (default paths unchanged, fixed paths, `fileRel`), `stripFrontMatter`, schemas.
- Runner (`apps/runner/test`): `aom doc file` usage errors (no `--file`, no `--title`); supervisor `doc.file`: outside the working directory (absolute and `../`, symlink out) refused; over 20 MB and a disallowed type (`.exe`, `.sh`) refused with the shared reason; a fake `ghp_…` token refused with the label and no `doc.file.begin` call; happy path calls begin then upload and prints id, state and URL. `vault.read_file`: reads a file in a temp vault fixture, refuses `../`, symlinks, `delivery/`, a non-`docs` path, an `.env`-like name. Mock agent: a new action (e.g. `doc_file`) where a build shift files a `.md` and a design shift files an `.html` via the real CLI before reporting as usual.
- Server (`apps/server/test/documents-filing.test.ts`): begin refuses a non-card shift, a card in another project; default card = shift card; complete re-checks sha/size/expiry, refuses a secret (nothing stored); creates `in_review` + `awaiting` with provenance, card link and a card thread message; `publishPendingDocuments` and `publishDocument` leave it alone; approve → `approved` + `pending` → `vault.write` (Markdown) or `vault.write_file` + stub (HTML/PDF) commands with the expected paths and the file sha256 unchanged; reject → archived, reason kept, no runner command; generic status change on an awaiting document → 409; owner upload test (`documents-upload.test.ts`) still passes unchanged and its DTO has no new fields. Adoption: run the migration against a GWP fixture project + vault → three `vault.read_file` commands; complete them with the fixture bytes → three documents tagged `gw2`, linked to GWP-312/312/311, fixed paths, the HTML stub at `gw2-06-ada-policy-boards.md`, the Markdown sidecars at the hand-placed paths, no `-2` slugs; run the migration again and complete a duplicate upload → nothing new.
- Web unit tests where the page has them (badge, filter, approve/reject buttons only for awaiting + manager).
- E2E (tester): a build shift (mock agent) runs `aom doc file`, the owner approves in Documents, the file appears in `projects/<key>/docs/`.

## 5. Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| Build shift (md) and design shift (html/pdf) file; not refused by stage; one entry, title/tags/card link, awaiting | Non-terminal RPC `doc.file` (4.4), `doc.file.begin` allows every `card` shift (4.5), `DocumentCreated` with `approval: 'awaiting'`, `card` (4.2) |
| Awaiting not in the vault; after approval Markdown or file + stub in `projects/<key>/docs/`, bytes identical | Status stays `in_review`, guards in `publishDocument` and `publishPendingDocuments`; approve → `publishDocument` → existing `vault.write_file` (bytes from `document_file_data`, unchanged) + sidecar (4.5) |
| Document page shows filing agent, card link, approver and time; card thread message links the document | Provenance columns + DTO fields (4.1–4.3), provenance block (4.7), `cardMessage` in the filing transaction (4.5) |
| Reject writes nothing, reason visible | `DocumentApprovalDecided{rejected, reason}` + archived, no publish call (4.5), shown on the page (4.7) |
| Over the size limit / disallowed type refused, nothing stored; secret refused and shown to the agent | Shared `checkAttachment` + `MAX_ATTACHMENT_BYTES` on runner and server; `scanReportForSecrets` on runner and server, refusal text returned to `aom` (4.4, 4.5) |
| `--card` of another project refused; default is the shift's card; path outside the working directory refused | `doc.file.begin` project check and default (4.5); `confine(workDir, path)` in the supervisor (4.4) |
| Owner uploads unchanged | `uploadDocument` keeps its flow via `storeDocumentIn`; new event/DTO fields only when set (4.2, 4.3, 4.5) |
| The three files in GWP Documents, tag gw2, linked to GWP-312/312/311, exactly one copy each (+ HTML stub), no suffixed slugs | Data migration + `vault.read_file` + fixed paths + exact slug (4.6) |

## 6. Risks and traps

- **Scheduler leak**: the only way an agent document could reach the vault is through `status='approved'`. Keep both guards (4.5) and test them directly.
- **Byte identity**: never route a non-Markdown file through `renderDocumentFile` or any text decode/encode; only the sidecar is rendered. Tag edits re-publish the sidecar only (the file write is a no-op on identical bytes).
- **Second vault writer**: adoption must not write the vault itself; it only reads (`vault.read_file`) and then calls `publishDocument`.
- **Case and folder of the hand-placed paths**: fixed paths are used verbatim; do not lowercase them. Validate them with `isSafeVaultPath`.
- **Self-approval**: approve/reject are user routes behind `assertManager`; there is no agent RPC for them in this card. GWP-322 adds Ada's path (`approval_by_kind='agent'`).
- **Secret scan false positives** are the same as for architect reports (accepted behaviour); the message names the label so the agent can fix the file.
- **`vault.read_file` scope**: restrict to `docs/` paths, allowed types, no secret-like names, no symlinks, size cap; it uploads only to a ticket the server created.
- **Data migration timing**: the workstation may be offline at server start; commands are durable and the migration is not recorded until everything is queued.

## 7. Order within the group

GWP-321 first. GWP-322 depends on this card's code (the `approval` field, `DocumentApprovalDecided`, `approveDocument`, `storeDocumentIn`, `doc.file.begin`), not the reverse; its design should record `aom block --on dependency GWP-321`.

## 8. Size

Large: about 1000+ changed lines across shared (schemas, events, helpers), server (migration, commands, routes, projection, data migration, gateway dispatch), runner (CLI, supervisor, new runner command, HTTP client, gate), web (list, page, queries) and tests.
