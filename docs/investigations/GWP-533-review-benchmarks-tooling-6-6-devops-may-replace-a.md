# GWP-533: DevOps may replace a stored file document under the maintenance permission, as a new version

Part 6 of GWP-507. Builds on GWP-423 (the per-computer grant) and GWP-424 (`aom maintenance vault-file`,
`docs/investigations/GWP-424-2-0-maintenance-permission-2-4-write-vault-documen.md`).

## 1. Question

Under the maintenance grant, DevOps can create a vault document and update an approved **text** document with
`aom maintenance vault-file`. It cannot replace a stored **file** document (for example an `.html` design file). What
has to change so that the replacement is stored as a new version, the previous version stays readable, every check of a
new maintenance document still applies, and the DevOps log shows both version numbers?

## 2. Findings

### 2.1 Where the refusal is

`apps/server/src/commands/maintenance-documents.ts`, `completeMaintenanceFile` (line 219):

```ts
if (existing.file_name || !text)
  throw conflict('maintenance_update', `${up.vault_path} is a stored file: changing it needs the owner (nothing was stored)`);
```

The runner (`apps/runner/src/maintenance/vault-file.ts`) already accepts `result: 'updated'` from the server and
logs `document updated`. The supervisor (`ShiftSupervisor.maintenanceVaultFile`, `supervisor.ts:4345`) only routes and
already refuses every role but DevOps. The server's `maintenanceVaultFileBegin` refuses every shift but a running DevOps
shift of an `is_devops` agent, and checks the grant (`workstationMaintenanceOn`). So the role and grant gates are in place
on both sides and need no change.

### 2.2 File documents have no byte history today

- `document_file_data (document_id uuid PRIMARY KEY, data bytea)` (migration `2750_document_tags_files.sql`): one row per
  document, operational (never in the event log), no foreign key so a projection rebuild does not empty it.
- The file metadata (`file_name`, `file_content_type`, `file_size`, `file_sha256`) is projected from
  `DocumentCreated.file` only. `DocumentVersionSaved` carries text content only.
- `fileOf` (`documents.ts:604`) reads the single row; `GET /api/documents/:id/file` and the runner fetch
  `GET /api/runner/document-files/:id` (`readDocumentFileForRunner`) both use it.
- A file document's `document_versions` rows hold the (normally empty) sidecar text; version 1 is the upload.

So "a new version of the file" needs a storage change: writing new bytes into the existing row would overwrite in place,
which the card forbids.

### 2.3 The vault write checks the hash

`publishDocument` queues `vault.write_file {documentId, sha256, size}` with the document's current `file_sha256`; the
runner (`VaultManager.writeFile`, `vaults/manager.ts:446`) fetches the bytes and refuses them when size or sha256 differ
from the command. If a replace lands while an older `vault.write_file` command is still queued, today's
`readDocumentFileForRunner` would hand out the newest bytes and that older command fails. The fetch must return the bytes
the command names.

### 2.4 The lookup only finds fixed paths

Both `maintenanceVaultFileBegin` and `completeMaintenanceFile` find the existing document by
`vault_path_fixed=$path OR file_vault_path_fixed=$path`. Only adopted and maintenance-created documents have fixed paths.
A file filed on a card (`aom doc file`) or uploaded by the owner lives at the **derived** path
`<folder>/docs/files/<slug>.<ext>` (`documentFileVaultPath`) with no fixed path. Today `--to docs/files/<slug>.html`
finds nothing and would try to create a second document at the same vault path. The card's example ("an .html design
file filed on a card") needs the lookup to resolve derived file paths too.

### 2.5 A wrong "unchanged" after a replace

`completeMaintenanceFile` answers `unchanged` when `existing.filed_sha256 === sha || existing.file_sha256 === sha`.
`filed_sha256` is the hash of the bytes **first** filed and is never updated. After v1 → v2, sending the v1 bytes again
would be answered "unchanged" although the document holds v2. For a file document, compare against the current
`file_sha256` only. (The text path has the same shortcut; its later content comparison does not run because of the early
return. This is existing behaviour and out of scope here; see section 7.)

### 2.6 The checks that already run on every maintenance write

| Check | Runner | Server |
|---|---|---|
| Grant | `scope.refusal()` before reading and again before the upload; refusal logged `refused` | `workstationMaintenanceOn` in begin and again in complete (inside the transaction) |
| Role | supervisor: DevOps shift and `isDevops` | begin: devops shift, running, `is_devops` agent |
| Source file confined, regular file, type, size, secrets in bytes/title/tags | `readFiledFile` (`documents/file.ts`) | `checkFiledBytes` (size and sha as announced, `checkAttachment`, `documentSecretLabels`) |
| Target path | `maintenanceDocTargetProblem` on the server's path | `maintenanceDocTargetProblem`, same type as the name |
| Size limit | `MAX_ATTACHMENT_BYTES` in `readFiledFile` | `MAX_ATTACHMENT_BYTES` in begin, `checkAttachment` in complete |
| Title/tag secrets | `documentSecretLabels(name, bytes, [title, ...tags])` | `scanReportForSecrets` in begin, `documentSecretLabels` in complete |
| Symlinks | `checkVaultTarget(dir, path)` in this computer's clone | (n/a) |

Every check runs before the "existing document" branch, so a replace passes all of them unchanged. The only new check a
replace needs is "same type as the stored file".

## 3. Options

### 3.1 How to keep the file versions

| Option | For | Against |
|---|---|---|
| **A. Version the existing bytes table**: `document_file_data` gets `version` and `sha256`, primary key `(document_id, version)`; a replace inserts a new row; rows are never updated or deleted | One table, one read path (`version <= v ORDER BY version DESC LIMIT 1`); existing rows become version 1 by default; no foreign key, so still kept over a rebuild | Changes the primary key of an existing table (small, one migration) |
| B. New table `document_file_versions` for older bytes; move the old bytes there on replace and overwrite `document_file_data` | Old reads unchanged | Overwrites in place and copies bytes around (the card forbids overwriting); two read paths |
| C. Store a replacement as a new document and link it | No storage change | Not "a new version of the same document"; breaks the vault path (two documents, one path) |

**Pick A.**

### 3.2 How DevOps addresses the document

| Option | For | Against |
|---|---|---|
| **A. The same `--to <path>`, resolving fixed and derived file paths** | No new flag; same rule as the text update (same path → new version); the vault path is the identity the owner sees | The lookup grows a derived-path branch |
| B. New `--document <id>` flag | Unambiguous | A second way to address a document; the runner's target check still needs the path |

**Pick A.** A replace needs no extra flag, like a text update today; the version history makes it reversible.

### 3.3 What the version event carries

The bytes stay operational (never in the event log, like today). `DocumentVersionSaved` gains an optional
`file: { size, sha256 }` so a projection rebuild sets `documents.file_size` / `file_sha256` to the newest file. The file
**name and content type stay those of the document** (the replacement must have the same extension, so the content type
is the same); the uploaded file name goes into the version note only. This keeps one name per document (download name,
sidecar `file:` line) and needs no per-version name column.

## 4. Recommendation and design

### 4.1 Migration (server): `apps/server/migrations/30xx_document_file_versions.sql`

Take the next free number at build time (the newest today is `3066_*`).

```sql
-- File documents keep every version of their bytes (a maintenance replace adds one; nothing is overwritten).
-- Operational like before: no foreign key, kept over a projection rebuild.
ALTER TABLE document_file_data ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1;
ALTER TABLE document_file_data ADD COLUMN IF NOT EXISTS sha256 text;
UPDATE document_file_data SET sha256 = encode(sha256(data), 'hex') WHERE sha256 IS NULL;
ALTER TABLE document_file_data DROP CONSTRAINT IF EXISTS document_file_data_pkey;
ALTER TABLE document_file_data ADD PRIMARY KEY (document_id, version);
```

Check the real constraint name with `\d document_file_data` in a test database (Postgres default:
`document_file_data_pkey`). Do not add a foreign key (the rebuild's cascade check in `projections/rebuild.ts` must keep
treating it as unrelated).

### 4.2 Shared (`packages/shared`)

1. `src/events/document.ts`, `DocumentVersionSaved`: optional
   ```ts
   /** A file document's new bytes (operational, not in the event): the file the document holds from this version on. */
   file: z.object({ size: z.number().int().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
   ```
2. `src/documents/index.ts`, `DocFiledDtoSchema`: optional `previousVersion` and `version` (`z.number().int().min(1)`),
   set by a maintenance write (`created`: `version: 1`; `updated`: both; `unchanged`: `version` = current).
3. `src/api/least-privilege.ts`, `MaintenanceActionSchema`: optional `fromVersion` and `toVersion`
   (`z.number().int().min(1)`). The server stores the audit row through this schema (`protocol/runner.ts:2442`), and zod
   drops unknown keys, so the fields must be in the schema to reach the server's DevOps log.

### 4.3 Server

**`commands/documents.ts`**

- `storeDocumentIn`: insert `(document_id, version, sha256, data)` with version 1 and the file's sha256.
- `versionEvent`: accept `extra.file?: { size; sha256 }` and put it in the payload.
- `fileOf(db, d, version?)`: read `SELECT data FROM document_file_data WHERE document_id=$1 AND version <= $2 ORDER BY
  version DESC LIMIT 1` with `$2 = version ?? d.current_version`. Name and content type stay `d.file_name` /
  `d.file_content_type`.
- `readDocumentFileForRunner`: read the queued command's `payload->>'sha256'` in the same query that checks it is queued;
  return the bytes with that sha256 (`... AND sha256=$2 ORDER BY version DESC LIMIT 1`), else the current bytes (the
  runner's hash check then refuses as today).
- New `readDocumentVersionFile(ctx, who, docId, version)`: `loadDocument` (same visibility as reading the document),
  404 when the document has no file or the version does not exist in `document_versions`, then `fileOf(db, d, version)`.

**`routes/documents.ts`**: in the raw-body plugin next to `/api/documents/:id/file`,
`GET /api/documents/:id/versions/:version/file` (params `VersionParams`, the same `download` query), served with
`serveAttachment` like the current file.

**`projections/documents.ts`**, `DocumentVersionSaved`: when `p.file` is set also
`file_size = $n, file_sha256 = $m` in the same `UPDATE documents`. Use the event values only (no `now()`), so a rebuild
gives the same rows.

**`commands/maintenance-documents.ts`**

1. One lookup helper used by begin and complete (the complete re-resolves inside the transaction, as today):
   ```ts
   /** The document a maintenance write at `path` changes: a fixed path, or the derived file path of a file document. */
   async function maintenanceExisting(db, projectId, folder, path, lock = false): Promise<Row | undefined> {
     const fixed = await one(db, `SELECT * FROM documents WHERE project_id=$1
                                    AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2) ${lock ? 'FOR UPDATE' : ''}`, [projectId, path]);
     if (fixed) return fixed;
     const prefix = `${folder}/docs/files/`;
     if (!path.startsWith(prefix)) return undefined;
     const name = path.slice(prefix.length);            // <slug>.<ext>, no further '/'
     const dot = name.lastIndexOf('.');
     if (name.includes('/') || dot <= 0) return undefined;
     const found = await rows(db, `SELECT * FROM documents WHERE project_id=$1 AND slug=$2 AND file_name IS NOT NULL
                                      AND file_vault_path_fixed IS NULL ${lock ? 'FOR UPDATE' : ''}`, [projectId, name.slice(0, dot)]);
     const same = found.filter((d) => attachmentExtension(d.file_name) === attachmentExtension(name));
     if (same.length > 1) throw conflict('maintenance_update', `${path} matches more than one document: the owner decides it (nothing was stored)`);
     return same[0];
   }
   ```
   In begin, a thrown conflict becomes `[false, undefined, message]` (wrap it, begin returns tuples). `complete` needs the
   folder: read the project (`key, vault_folder, vault_dir`) by `up.project_id` and use `projectVaultFolder`.
   Use `lock = true` in complete so two concurrent replaces serialize (the second then sees the new version or "unchanged").
2. In complete, for an existing document keep, in this order: the `held` refusal (awaiting, rejected, not approved:
   unchanged words), then branch:
   - **File document** (`existing.file_name` set) and the path is its file path (fixed `file_vault_path_fixed`, or the
     derived path): the replace below.
   - File document addressed by its sidecar `.md` path (`vault_path_fixed`), or a text document and a non-text upload:
     keep today's refusal `is a stored file: changing it needs the owner` (unchanged words).
   - Text document and text upload: today's text update, unchanged.
3. The replace:
   ```ts
   if (attachmentExtension(up.name) !== attachmentExtension(existing.file_name))
     throw conflict('maintenance_update', `${up.vault_path}: the new file must have the same type as ${existing.file_name} (nothing was stored)`);
   if (existing.file_sha256 === sha) { await done(); return answer('unchanged'); }   // not filed_sha256 (section 2.5)
   const from = existing.current_version as number;
   const version = from + 1;
   const cur = await one(tx, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [existing.id, from]);
   await exec(tx, 'INSERT INTO document_file_data (document_id, version, sha256, data) VALUES ($1,$2,$3,$4)',
              [existing.id, version, sha, bytes]);
   // approved -> draft, the version (same sidecar text, the new file), draft -> in_review -> approved (as the text update)
   await ctx.store.append([status('approved','draft',from),
     versionEvent(existing.id, version, cur?.content ?? '', savedBy, scope, actor,
                  { note: `${note}: file replaced by ${up.name}`.slice(0, 500), file: { size: bytes.byteLength, sha256: sha } }),
     status('draft','in_review',version), status('in_review','approved',version)], { tx });
   ```
   Reuse the existing `status(...)` helper and the `note`. The status cycle makes `publish_state = 'pending'` and
   `publish_version = version`, and `completeDocumentUpload` already calls `publishDocument(..., { preferWorkstationId })`
   for `updated`, which queues `vault.write_file` (new sha) and the sidecar at the **same** paths
   (`documentPaths` keeps fixed or derived paths). The vault's git history keeps the old copy too.
4. Return `previousVersion` / `version` with the answer (both text and file updates; `created` → `version: 1`;
   `unchanged` → `version: current`). `completeDocumentUpload` (`document-filing.ts:270`) passes them into the DTO.
5. In begin: the "title already used" check runs only when no existing document was found (unchanged); with the helper it
   now also skips for a derived-path file document. All other begin checks stay as they are and run first.
6. Update the doc comment of `completeMaintenanceFile` ("a stored file ... is left to the owner") to the new rule.

Nothing is deleted or updated in `document_file_data`; the text path and the create path are unchanged apart from the
version numbers in the answer.

### 4.4 Runner: `apps/runner/src/maintenance/vault-file.ts`

- Read `previousVersion` / `version` from the upload answer (`r`), clamp to positive integers.
- `updated`: `log('queued', 'document updated (version ${from} -> ${to}); the vault write is queued for this computer',
  { documentId, fromVersion: from, toVersion: to })`. `created`: `toVersion: 1`. `unchanged`: `toVersion: version`.
- The returned text for an update names the versions: `Updated <path> as an approved document (version 1 -> 2); ...`.
- Refusals and failures are logged as today (`refused` / `failed`); no other change. The supervisor needs no change.

### 4.5 Web (small)

`apps/web/src/api/queries/documents.ts`: `documentVersionFileUrl(id, version, download)`.
`apps/web/src/pages/Documents.tsx`, `FilePanel`: when the document has more than one version, list each earlier version
with a download link (`data-testid="document-file-version-<n>"`), so the owner can read the previous file. Needs
`d.versions`, so pass the `DocumentWithContentDto` that `DocumentView` already has. Keep the current download link for
the current file.

### 4.6 Data model summary

| Where | Change |
|---|---|
| `document_file_data` | `+version int NOT NULL DEFAULT 1`, `+sha256 text`, PK `(document_id, version)`; append-only |
| `DocumentVersionSaved` | `+file?: {size, sha256}` |
| `documents` (projection) | `file_size`, `file_sha256` follow the newest `DocumentVersionSaved.file` |
| `DocFiledDto` | `+previousVersion?`, `+version?` |
| `MaintenanceAction` | `+fromVersion?`, `+toVersion?` |
| API | `+GET /api/documents/:id/versions/:version/file` |

## 5. Risks

- **Primary key change on a table with data**: the migration must run in one transaction and keep every existing row
  (version 1). Test the migration on a database that has file documents (the server tests start from migrations).
- **Concurrent replace**: handled by `FOR UPDATE` on the document row; without it the second insert would hit the primary
  key and fail the upload (still nothing overwritten).
- **Queued vault write of an older version**: handled by the sha-matched fetch (section 4.3).
- **Derived-path ambiguity**: slugs of fixed-path documents are not forced unique, so more than one file document may
  match; the helper refuses then.
- **Projection rebuild**: the bytes table has no foreign key and keeps all versions; `documents.file_size/sha256` are
  rebuilt from the events. Run the existing rebuild tests.
- **Other roles**: no new IPC method, no new route that writes; the only writer is the maintenance upload, which only a
  DevOps shift with the grant can open. The new read route uses the same visibility as `GET /api/documents/:id/file`.

## 6. Acceptance criteria → design → tests

| AC | Design | Test |
|---|---|---|
| With the grant, DevOps replaces a stored `.html`; new version with the new content; previous version readable | 4.3 replace, 4.1 storage, new version-file route | Server `maintenance-writes.test.ts`: replace the `docs/boards.html` document (rewrite the case at line 207 "a stored file ... left to the owner" to the new rule): `result: 'updated'`, `previousVersion 1`, `version 2`, `current_version 2`, status approved, `GET /file` = v2 bytes, `GET /versions/1/file` = v1 bytes, `document_file_data` has 2 rows. Also a derived-path case: a file document stored through `storeDocumentIn` without fixed paths (as `aom doc file` / owner upload, approved), replaced via `docs/files/<slug>.html`. |
| Without the grant, refused and logged; document unchanged | grant checks unchanged (runner before/after, server begin/complete) | Runner: grant off → one `refused` entry, no rpc, no upload. Server: grant switched off between ticket and bytes for a **replace** → 409 `MAINTENANCE_NOT_ON`, still one data row, `current_version` unchanged. |
| A replacement failing a check is refused; document unchanged | all checks run before the replace; new same-type check | Server: secret in the html bytes → 422 `document_secret`; bytes not as announced → 422; different type (`.png` name to the `.html` document) → refused; too large → begin refused. Each asserts one data row, same `current_version`, same `file_sha256`. Runner: symlinked target in the clone and unsafe `--to` refused and logged (extend the existing symlink cases to a `docs/files/x.html` target). |
| Log entry per replace with document and both versions | 4.2.3, 4.4 | Runner: upload answer `{result:'updated', previousVersion:1, version:2}` → `queued` entry with `documentId`, `fromVersion:1`, `toVersion:2`, message contains `version 1 -> 2`. Server: `applyDevopsAudit` keeps `fromVersion`/`toVersion` (extend the case at line 259). |
| Other roles cannot use this path; existing vault-file writes unchanged | role gates unchanged; text path unchanged | Existing begin role test stays; existing text cases (created, unchanged, updated, archived) pass unchanged; a sidecar `.md` path of a file document is still refused with the old words; the same v1 bytes after v1 → v2 give `updated` (v3), not `unchanged`. `documents-upload.test.ts` stays green (one data row per upload). |
| Unit tests; one E2E case if the flow goes through the server | it does | E2E (tester): one case in `e2e/tests/maintenance-permission.spec.ts`, see below. |

Also: a projection test that `DocumentVersionSaved` with `file` updates `documents.file_size/file_sha256`, and the
runner-fetch test: with a `vault.write_file` command for the v1 sha still queued after the replace,
`GET /api/runner/document-files/:id` returns the v1 bytes.

**E2E (tester, existing spec).** The flow needs a DevOps shift on a runner with the grant. `e2e/tests/devops.spec.ts`
already drives a mock-runtime DevOps shift and `support/runner.ts` has `grantDevops`. Suggested case: with the grant on
for the paired computer, the DevOps shift runs `aom maintenance vault-file --file a.html --project <KEY> --to
docs/boards.html` and then again with changed bytes; the document page shows version 2, the current file downloads the
new bytes and `document-file-version-1` downloads the old bytes. The spec and web/server `dist` folders must be built in
the card worktree (ledger: GWP-426 needed DevOps to build them).

## 7. Out of scope (follow-ups)

- The text update's early `filed_sha256` shortcut (section 2.5) answers "unchanged" for the first-filed text after a
  later update. Same lines, but it changes text-path behaviour the card says to keep; proposed as a backlog item.
- A maintenance text write to the **derived** `.md` path of a document without fixed paths still creates a new
  document (or fails on the title check). Only the file case is in this card.
