# GWP-322: Ada files documents from chat, plus the CEO "document approval" policy

Date: 2026-12-18, revised 2026-12-19. Stage: design. The first version was written before GWP-321 landed. The revision checks it against the GWP-321 code now on `development` (merge 28edc2a50; main commit 0b64cd113, migration `3055_document_filing.sql`).

## 0. Revision 2026-12-19: what GWP-321 actually landed

| # | Assumption | Holds? | What landed, and what changes here |
| --- | --- | --- | --- |
| 1 | Status `awaiting_approval`, end state `rejected` | **No** | The approval state lives in a separate column, `documents.approval` (`'awaiting' \| 'approved' \| 'rejected'`, NULL for owner uploads and authored documents). `status` stays `in_review` while awaiting. Approve sets `approval='approved'` and `status='approved'`. Reject sets `approval='rejected'` and `status='archived'`. All state checks below use these names. |
| 2 | One reusable filing function plus a separate validation step | **Partly** | `storeDocumentIn(ctx, tx, input, StoreOptions)` (`commands/documents.ts:460`) is the reusable store. It runs the type check, UTF-8, length and slug, and writes the events. The agent-filing steps (size/sha match, `checkAttachment`, `documentSecretLabels`, the duplicate check, the agent name, `filedBy`, the card thread message) are inline in `completeDocumentUpload` (`commands/document-filing.ts`). The builder extracts them into `fileAgentDocumentIn` with no behaviour change and calls it from both places (4.3). |
| 3 | One approve/reject function ending in `publishDocument` | **Yes, with a different data model** | `decideDocumentApproval(ctx, who, docId, decision, text)` (`documents.ts:766`) is the Documents route function. `DocumentApprovalDecided.by` is already `{kind:'user'\|'agent', id}`, and `approval_by_kind`/`approval_by_id`/`approval_at`/`approval_reason` exist, and `APPROVER_NAME_SQL` already resolves agent names. So none of the planned `decided_by_*` columns and no `decidedBy` DTO field are added. Ada's decision is `by:{kind:'agent', id: adaAgentId}` plus a new optional `ceoActionId` (4.2, 4.4). |
| 4 | The filing agent and card are recorded | **Yes** | `origin` (`'agent'\|'adopted'`), `filed_by_agent_id`, `filed_by_agent_name`, `filed_shift_id`, `card_id`, `card_ref`. The owner-upload guard is `origin = 'agent'` (adopted GW2 files have `origin='adopted'` and are already approved). |
| 5 | A filing event `DocumentFiled` | **No** | There is no separate event. An agent filing is `DocumentCreated` with `origin:'agent'` and `approval:'awaiting'` (plus status draft→in_review and a card thread comment). The wake listens to `DocumentCreated` where `payload.approval === 'awaiting'` (4.4). |
| 6 | Bytes go runner→server as base64 over IPC | **No** | `aom doc file` uses an **upload ticket**: rpc `doc.file.begin` (name, size, sha256, title, tags, card) creates a `document_uploads` row (10-minute expiry) and returns `uploadId`. The runner then sends `PUT /api/runner/document-uploads/:id` with the raw bytes (`ServerHttp.uploadDocument`). Ada's filing uses the same ticket and PUT with a new purpose `ceo_file`. There is no `contentBase64` (4.3). |
| 7 | No vault delete command | **Yes** | GWP-321 added only `vault.read_file` (read-only, `docs/` only). `vault.remove` is still new. Its `docs/` path rule copies `readVaultDocFile`'s rule (4.6). |

Also confirmed while checking: CEO sessions are shifts (`shift.kind='ceo'`, with `workstation_id`). The `doc.file.begin` handler sits before the CEO shift guard in `runner-gateway/handlers.ts`, and `docFileBeginRpc` already refuses a CEO shift ("for shifts that work a card"). So Ada cannot bypass the policy with `aom doc file`. Only the refusal wording changes (4.3). `ActionDef.execute` is documented as "writes through the existing command functions, each in its own transaction", which matches calling `decideDocumentApproval` as it is. `withNewClasses` (`ceo/state.ts:35`), `OUTSIDE_TX` and `already_undone` (`ceo/commands.ts:299,325,357`) are where the first version put them.

The rest of the design stands. The sections below are the first version, edited only where the table says so.

## 1. The question

GWP-321 adds `aom doc file`, the "awaiting approval" state and the owner's approve and reject in Documents. This card adds two things on top:

1. Ada (the CEO agent) can file a document herself, from her chat or a wake shift. It goes through the same server path as `aom doc file` and is governed by a new CEO action, "file a document" (default **decide**).
2. A new CEO policy setting, "document approval" (default **recommend**):
   - **recommend:** Ada puts an approve or reject recommendation, with a one-line reason, on every awaiting document. Only the owner approves.
   - **decide:** Ada approves (or rejects) the document herself. Each approval appears in her report and can be undone. Undo removes the file and its stub from `projects/<key>/docs/` and puts the document back to awaiting approval.

Owner uploads never enter this flow.

## 2. Findings

### 2.1 The CEO policy model already fits "a setting with the same choices and editor"

- `packages/shared/src/ceo/policy.ts`: `ACTION_CLASSES`, `CLASS_LABEL`, `DEFAULT_CEO_POLICY.classes` (a mode per class: decide, recommend or never), and `evaluatePolicy` (the server-side gate).
- The web Authority tab (`apps/web/src/components/ceo/AuthorityTab.tsx`) draws one row with mode radios for every entry in `ACTION_CLASSES`, plus an optional `CLASS_NOTE`. A new class appears there with no new UI code. GW2-06 ("Settings > Ada", still draft and awaiting the owner) also treats the action list as data: "a new action is a new row".
- Saving runs `updateCeoPolicy` (owner only, validated, a new version, a `CeoPolicyChanged` event, so it is audited). Reset is `resetCeoPolicy`, which writes `DEFAULT_CEO_POLICY` back.
- **Upgrade of existing policies is already handled.** `loadCeo` runs `withNewClasses()` (`apps/server/src/ceo/state.ts:35`), which fills in any class missing from a stored policy with its default. No data migration is needed. The policy GET route must return the `loadCeo` policy, so the editor shows the defaults. Check this.

**Decision: both new things are action classes.**

- `document.file`: "File a document in a project's knowledge", default **decide**.
- `document.approve`: "Approve documents the team files", default **recommend**.

### 2.2 How a CEO action runs, and where the new behaviour hooks in

- The action registry is `apps/server/src/ceo/registry.ts`, which merges `actions.ts` to `actions8.ts`. An `ActionDef` has `{cls, schema, describe, prepare, execute}` (`apps/server/src/ceo/types.ts`). `execute` returns an optional `inverse`, and that is what makes an action undoable. `execute` calls existing command functions, each in its own transaction.
- `runAction` (`apps/server/src/ceo/engine.ts`) handles idempotency, schema, `prepare` (which may refuse), the paused-project check, evidence, limits, `evaluatePolicy`, and then one of deny, **recommend** (`recommendEvents` creates an `approval/ceo_recommendation` Desk item, or an inline Approve/No card in an owner turn) or execute (audit `CeoActionTaken` with `inverse`).
- **The daily report already lists every decided action with an Undo.** `actionsOfDay` in `apps/server/src/ceo/report.ts` selects `inverse IS NOT NULL AS undoable`, and `DeskCeo.tsx` draws `UndoButton` for the owner. No change to `postCeoReport` or `applyCeoReport` is needed.
- **Undo** is `undoCeoAction` (`apps/server/src/ceo/commands.ts`). It already rejects a second undo (`already_undone`, 409). Its in-transaction branch locks the `ceo_actions` row `FOR UPDATE`.
- The CEO's chat and wake sessions may run any `aom ...` (`Bash(aom:*)`; `buildCeoSettings` in `apps/runner/src/adapters/claude-policy.ts` adds only denies for web and MCP). No new permission rule is needed. Add a test that pins this.
- `aom ceo act <name> --flag value` is forwarded generically (`aom-cli.ts`, the `ceo` verb): flags become string `params`. **A file path is useless to the server**, so filing needs the runner to read and upload the bytes (4.3).

### 2.3 The document side (as landed by GWP-321)

- `commands/documents.ts`: `storeDocumentIn` (the shared store), `uploadDocument` (owner path: `target:'approved'`, then `publishDocument`), `decideDocumentApproval` (approve → `DocumentApprovalDecided` + status in_review→approved, then `publishDocument`; reject → status in_review→archived), `assertNotHeld` (awaiting or rejected documents cannot be edited or changed through the status route), `publishDocument` (refuses unless `documentMayPublish(approval)`), `publishPendingDocuments`.
- `commands/document-filing.ts`: `docFileBeginRpc` (ticket) and `completeDocumentUpload` (bytes; agent filing or adoption).
- `publishDocument` writes `vault.write_file` (the original, for non-text) and then `vault.write` (the Markdown or stub) to one workstation, FIFO. Paths come from `documentPaths({slug, ext, vaultPathFixed, fileVaultPathFixed}, folder)` in `packages/shared/src/documents/index.ts`.
- **The vault protocol has no delete.** Commands: `vault.write`, `vault.write_file`, `vault.move`, `vault.read_file`, `vault.merge`. Undo needs a new runner command, `vault.remove` (4.6).

### 2.4 Wakes

`registerCeoWakes` (`apps/server/src/ceo/wakes.ts`) turns chosen committed events into wakes. Events the CEO caused itself (actor is the CEO, or the causation is a `ceo_actions` id) never wake it. So:

- a document filed by a shift needs a new wake source (`DocumentCreated` with `approval:'awaiting'`);
- a document Ada filed will not wake her, so she must give her verdict in the same turn (4.4).

## 3. Options compared

| Topic | Option | For | Against | Choice |
| --- | --- | --- | --- | --- |
| The "document approval" setting | A. Action class `document.approve` | Same editor, audit, reset, upgrade defaults (`withNewClasses`), server gate, GW2-06 "list as data" | The label reads as an action, not a "setting" | **A** |
| | B. A new top-level policy field | Reads as a setting | New schema field, editor row, upgrade, reset and gate code | |
| | C. A Desk-item line | Desk lines are modes too | Documents are not Desk items; the AC wants the recommendation on the document | |
| Where Ada's recommendation lives | A. On the document row (`documents.ceo_recommendation` jsonb, through an event) | Shown on the page and list in one read | One more column | **A** |
| | B. A `ceo_recommendation` Desk item | No new storage | Not on the document; "accept" would run Ada's approval, which breaks "only the owner's click" | |
| How Ada's bytes reach the server | A. **GWP-321's upload ticket** (`file_doc_begin` → `PUT /api/runner/document-uploads/:id`), the server stages the bytes, then the runner calls the normal `act file-doc` with a small `staged` id | Same transport and checks as `aom doc file`; small params in events and Desk items; works under recommend | One staging table | **A** (revised) |
| | B. The bytes go in the action params | No table | Megabytes in `ceo_actions`, events and Desk items | |
| | C. Ada runs `aom doc file` like a shift | One command | Bypasses the CEO policy for `document.file` | |
| Undo removes the vault copy | A. New `vault.remove`, capability-gated, idempotent | Real removal | Runner and protocol change | **A** |
| | B. Overwrite the stub with a "withdrawn" note | No runner change | Does not meet "removes the file (and stub)" | |

## 4. Design

### 4.1 Shared (`packages/shared`)

`src/ceo/policy.ts`

```ts
// ACTION_CLASSES: add after 'memory.write'
'document.file',
'document.approve',

// CLASS_LABEL
'document.file': 'File a document in a project\'s knowledge (vault)',
'document.approve': 'Approve documents the team files',

// DEFAULT_CEO_POLICY.classes
'document.file': decide,
'document.approve': recommend,
```

- Do **not** add either class to `OWNER_RESERVED_KEYS`, `HARD_NEVER` or `UNTRUSTED_RECOMMEND`. If `document.approve` were in `UNTRUSTED_RECOMMEND`, every approval from a wake would become a recommendation (every agent-filed document is outside text), and decide would never work. The risk is covered in section 6.

`src/ceo/ipc.ts`

- Add `'file-doc'` and `'approve-doc'` to `CEO_ACTIONS`.
- **Revised:** add an rpc op `file_doc_begin`, which mirrors `DocFileParamsSchema`. There are no bytes in it.

```ts
z.object({
  op: z.literal('file_doc_begin'),
  name: z.string().min(1).max(500),
  size: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  title: z.string().trim().min(1).max(200),
  tags: z.array(z.string().max(80)).max(DOCUMENT_MAX_TAGS).default([]),
  card: z.string().trim().min(1).max(40).optional(),
  project: z.string().trim().min(1).max(10).optional(),
})
```

- `show.kind` gains `'document'`: `aom ceo show document <id>` returns the title, `approval`, provenance (`origin`, filed by, card), tags, Ada's current recommendation, and the text: the Markdown, or the stub plus extractable text, capped at about 20,000 characters and redacted.

Param schemas:

```ts
export const FileDocParamsSchema = z.object({
  staged: z.uuid(), title: z.string().trim().min(1).max(200),
  tags: z.array(z.string()).max(DOCUMENT_MAX_TAGS).default([]),
  card: z.string().max(40).optional(), project: z.string().max(10).optional(),
}).strict();
export const ApproveDocParamsSchema = z.object({
  doc: z.uuid(),
  verdict: z.enum(['approve', 'reject']).default('approve'),
  why: z.string().trim().min(3).max(200),   // the one line shown on the document
}).strict();
```

The runner sends `file-doc` params as real values (tags as an array), because it builds them itself (4.3). The generic string-flag path is not used for this action.

`src/events/document.ts` (**revised** to extend what landed):

- `DocumentCreated.filedBy`: add an optional `via: z.enum(['ceo_chat','ceo_shift'])`. Absent means a card shift, as today. The `shiftId` field holds the CEO shift.
- `DocumentApprovalDecided`: add an optional `ceoActionId: Id`. `by` is already `{kind:'user'|'agent', id}`, and Ada uses `{kind:'agent', id: adaAgentId}`.
- New `DocumentCeoRecommended { docId, verdict: 'approve'|'reject', why, confidence, agentId, actionId }`. The projection sets `documents.ceo_recommendation`.
- New `DocumentCeoApprovalUndone { docId, actionId, by /* owner user id */, version }`.
- New `DocumentCeoRejectionUndone { docId, actionId, by }`.
- New `DocumentVaultRemovalQueued { docId, paths, vaultId, workstationId, commandId }`.

`src/vaults/index.ts`

```ts
export const VAULT_REMOVE_CAPABILITY = 'vault-remove:1';
/** `vault.remove`: deletes files of a docs folder (a withdrawn document and its stub). Idempotent: a missing file is success. */
export const VaultRemoveCommandSchema = z.object({
  vaultId: VaultIdSchema,
  paths: z.array(z.string().min(1).max(500)).min(1).max(10),
  commitMessage: z.string().min(1),
  push: z.boolean().default(true),
});
```

Register it in `protocol/runner.ts` (`RunnerCommandNameSchema` and `CommandPayloadSchemas`), next to `vault.read_file`.

`src/documents/index.ts`, `DocumentDtoSchema` (**revised**): the existing `approval.by` (`{kind:'user'|'agent', id, name}`) already shows "approved by <owner>" or "approved by Ada". Add only these optional fields:

```ts
filedBy: { ..., via?: 'ceo_chat' | 'ceo_shift' },
approval: { ..., ceoActionId?: string },   // set when Ada decided under decide: the web's Undo needs it
ceoRecommendation?: { verdict: 'approve'|'reject'; why: string; confidence: number; agentName: string; at: string };
ownerDecides?: true;
```

`DocumentApprovalSchema` is unchanged (`awaiting`, `approved`, `rejected`).

### 4.2 Server: data model (one migration, next free number after 3055)

On `documents` (**revised**: reuse the `approval_*` columns that GWP-321 added):

- `ceo_recommendation jsonb NULL`
- `approval_ceo_action_id uuid NULL` (projected from `DocumentApprovalDecided.ceoActionId`)
- `filed_via text NULL CHECK (filed_via IS NULL OR filed_via IN ('ceo_chat','ceo_shift'))`
- `owner_decides boolean NOT NULL DEFAULT false`
- `vault_remove_state text NOT NULL DEFAULT 'none' CHECK (IN ('none','pending','queued'))`

On `document_uploads` (GWP-321's ticket table):

- Widen the `purpose` CHECK to `('agent_file','vault_adopt','ceo_file')`.
- Add a `staged` status for `ceo_file` tickets whose bytes are in, but whose action has not run yet. Widen the `status` CHECK to `('open','staged','done','failed')`.

New table `document_staged_files`. It is kept because the bytes must outlive the PUT until a recommendation is accepted (up to 7 days):

| Column | Type |
| --- | --- |
| `upload_id` | uuid PK (the `document_uploads` ticket; it carries org, project, card, agent, name, title, tags) |
| `data` | bytea |
| `expires_at` | timestamptz (PUT + 7 days) |
| `used_at` | timestamptz NULL |

A daily scheduler step deletes expired rows and rows used more than one day ago. It sets those tickets to `failed` (expired) or leaves them `done`. Owner uploads and shift filings never touch this table.

Projections (`projections/documents.ts`):

- `DocumentCreated`: also `filed_via`.
- `DocumentApprovalDecided`: also `approval_ceo_action_id = payload.ceoActionId ?? NULL`. Keep `ceo_recommendation` as it is, so the page still shows the reason Ada gave.
- `DocumentCeoRecommended`: `ceo_recommendation = {verdict, why, confidence, agentId, actionId, at}`.
- `DocumentCeoApprovalUndone`: `approval='awaiting'`, `status='in_review'`; clear `approval_by_kind`, `approval_by_id`, `approval_at`, `approval_reason` and `approval_ceo_action_id`; `approved_version=NULL`, `publish_state='none'`, `publish_version=NULL`, `published_version=NULL`, `vault_path=NULL`; `owner_decides=true`, `vault_remove_state='pending'`.
- `DocumentCeoRejectionUndone`: `approval='awaiting'`, `status='in_review'`; clear the `approval_*` fields and `approval_ceo_action_id`; `owner_decides=true`.
- `DocumentVaultRemovalQueued`: `vault_remove_state='queued'`.

Because these events set `approval` and `status` directly, `canTransitionDocument` is not involved. The Documents route still uses `decideDocumentApproval` for the owner, which requires `approval='awaiting'` and `status='in_review'`, and both hold after an undo.

### 4.3 Ada files a document (`file-doc`) (**revised transport**)

**Refactor first (no behaviour change).** In `commands/document-filing.ts`, extract the agent part of `completeDocumentUpload` into:

```ts
export async function fileAgentDocumentIn(ctx, tx, up: Row /* the ticket */, bytes: Buffer,
  o?: { via?: 'ceo_chat' | 'ceo_shift' }): Promise<{ id: string; title: string; cardRef: string; existing: boolean }>
```

It covers the size/sha match, `checkAttachment`, `documentSecretLabels`, the duplicate check (by card, or by project when there is no card), the agent name, `storeDocumentIn(... origin:'agent', filedBy:{..., via}, approval:'awaiting', card?, extra: card message only when there is a card)`, and the ticket set to `done`. `completeDocumentUpload` (purpose `agent_file`) calls it. The validation-only part (sha/size match, `checkAttachment`, `documentSecretLabels`) is also exported as `checkFiledBytes(up, bytes)`, for the staging step below. Do not copy it.

**Runner** (`apps/runner/src/aom/aom-cli.ts` and `documents/file.ts`). Command:

```
aom ceo act file-doc --file <path> --title "<title>" [--tags a,b] [--card REF | --project KEY] --reason "<why>" --confidence 0.9
```

The `ceo` verb special-cases `act file-doc` and calls a new rpc method, `ceo.file_doc`, that the supervisor answers (like `doc.file`). The supervisor accepts it only from a CEO shift and then does this:

1. Confine the path with `confine()` (`fs-safe.ts`), the same helper `fileDocumentFromAgent` uses. The allowed roots are the CEO shift's scratch folder (`s.sandbox?.scratch`) and its chat attachments folder: try each root, and refuse locally when the path is in none of them.
2. Run the same local checks as `fileDocumentFromAgent`: size, `checkAttachment`, `documentSecretLabels`. Reuse that code. Split `fileDocumentFromAgent` into a read-and-check part and an upload part rather than copying it.
3. `ceo` `{op:'file_doc_begin', name, size, sha256, title, tags, card?, project?}` → `{uploadId}`.
4. `http.uploadDocument(uploadId, bytes)` → `{staged: uploadId}`.
5. `ceo` `{op:'act', action:'file-doc', params:{staged, title, tags, card?, project?}, reason, confidence, key?, dryRun?}`. This is the normal act path, so the origin (owner turn or wake) is the session's own. Print the act result as `ceo act` does.

For "file this text", Ada writes the text to a `.md` file in her scratch folder first.

`docFileBeginRpc` already refuses a CEO shift. Change only its message when `shift.kind === 'ceo'`: "use `aom ceo act file-doc` (your policy decides filing)".

**Server, `file_doc_begin`** (`ceo/gateway.ts`, new case; CEO agent check as for every op):

- Resolve `card` (same org) or `project` KEY. Refuse with "name the card or the project the document belongs to" when there is neither. Run the same title/tag secret scan and `MAX_ATTACHMENT_BYTES` check as `docFileBeginRpc` (share a helper; do not copy it).
- Insert a `document_uploads` row: `purpose='ceo_file'`, `workstation_id=shift.workstation_id`, `shift_id=shift.id`, `agent_id=shift.agent_id`, project, card, name, size, sha256, title, normalized tags, `expires_at` = now + 10 minutes.
- Return `{uploadId}`.

**Server, the PUT** (`completeDocumentUpload`, new branch for `purpose='ceo_file'`):

- `checkFiledBytes(up, bytes)`. A refusal stores nothing.
- Insert `document_staged_files (upload_id, data, expires_at = now + 7 days)` and set the ticket `status='staged'`.
- Return `{staged: up.id}`. No document exists yet.

**Action `file-doc`** (new file `apps/server/src/ceo/actions9.ts`, registered in `registry.ts`):

- `cls: 'document.file'`, `auditRefusals: true`.
- `describe`: `File "<title>" in <KEY> documents`.
- `prepare` (reads only):
  - Load the ticket by `staged`. Refuse when it is not `staged`, has no staged row, has expired, or belongs to another org or another agent.
  - The ticket's title, tags, card and project win over the params. Refuse when the params disagree, so a recommendation describes what will be filed.
  - Return `subjectKind: 'project'` and `subjectId: projectId`, so the paused-project check applies.
- `execute`:
  - In one append transaction, lock the ticket `FOR UPDATE` and check that it is still `staged`. Then call `fileAgentDocumentIn(ctx, tx, up, stagedBytes, {via: env.chatThreadId ? 'ceo_chat' : 'ceo_shift'})` and set `used_at` on the staged row. The document starts with `approval='awaiting'`.
  - Return `{ message, result: { docId, state: 'awaiting', url } }`. The message ends with: `Now give your verdict: aom ceo act approve-doc --doc <id> --verdict approve|reject --why "<one line>" --reason ... --confidence ...`.
  - No inverse: the owner rejects an unwanted filing in Documents.
- Under `recommend` or `never` for `document.file`, the engine's normal path applies. Recommend creates a Desk item whose params hold only the staged id. Accepting it within 7 days files the document. Later, `prepare` refuses: "the file expired; ask Ada to file it again".

Provenance on the document page: "Filed by Ada from her chat", "Filed by Ada (a background shift)", or, as today, "Filed by <agent> from GWP-12", plus the card link GWP-321 already shows.

### 4.4 Ada's verdict on an awaiting document (`approve-doc`)

Command: `aom ceo act approve-doc --doc <id> --verdict approve|reject --why "<one line>" --reason ... --confidence ...`

**Action `approve-doc`** (`actions9.ts`):

- `cls: 'document.approve'`, `auditRefusals: true`.
- `describe`: `${verdict === 'approve' ? 'Approve' : 'Reject'} document "<title>"`.
- `prepare` (**revised names**) refuses, each with its own message, when the document:
  - is not in the org;
  - has `origin IS DISTINCT FROM 'agent'` (owner upload, authored document or adopted file): "documents you upload are never approved by Ada";
  - has `approval IS DISTINCT FROM 'awaiting'` or `status <> 'in_review'`;
  - has `owner_decides = true`: "the owner took this decision back; only the owner decides it now".

  Otherwise it returns `subjectKind:'document'`, `subjectId: docId`, `subjectLabel: "<title> (<KEY>)"` and `data: {doc}`. Add `'document'` to `subjectProjectPaused` (via `documents.project_id`).

**New optional hook on `ActionDef`** (`types.ts`):

```ts
/** Replaces the Desk recommendation: the recommendation is recorded on the subject itself (never inline, never a Desk item). */
recommend?(env: ActionEnv, p: P, prepared: Prepared, verdict: PolicyVerdict): Promise<{ events: AppendInput[]; message: string }>;
```

In `runAction`, inside the recommend branch (and the same for `opts.recommendOnly`): when `def.recommend` exists, append the audit event (`mode: 'recommended'`) plus the hook's events, and return `status: 'recommended'` with the hook's message. Do not call `recommendEvents`. There is then no Desk item, no inline card and no accept path that could later run Ada's approval. **Under recommend, Ada cannot approve.**

- `approveDoc.recommend` appends `DocumentCeoRecommended {docId, verdict, why, confidence, agentId, actionId}`. Message: "Your recommendation is on the document; the owner approves or rejects it in Documents."
- `approveDoc.execute` (decide) (**revised call**): call `decideDocumentApproval(ctx, env.owner, docId, verdict === 'approve' ? 'approved' : 'rejected', why, { by: {kind:'agent', id: env.agentId}, ceoActionId: env.actionId, extra: [DocumentCeoRecommended event] })`.
  - The new optional last argument sets `DocumentApprovalDecided.by`, `ceoActionId` and the actor (agent actor). `DocumentStatusChanged.by` is null, as for an agent filing. It also appends the extra events in the same transaction.
  - Without the argument, the function behaves as today, and the owner's route does not change.
  - Approve still ends in `publishDocument`. Do not add a second publish path. The published stub's `approved_by` resolves to "Ada" through `APPROVER_NAME_SQL`.
  - Return the inverse:
    - approve: `{kind:'inverse', action:'unapprove-doc', params:{doc, version: approvedVersion}, preconditions:{approval:'approved', version}, label:'Take the approval back: remove it from the vault and put it back to awaiting approval'}`;
    - reject: `{kind:'inverse', action:'unreject-doc', params:{doc}, preconditions:{approval:'rejected'}, label:'Put it back to awaiting approval'}`.
- A concurrent owner click: `decideDocumentApproval` locks the row (`loadDocument(..., true)`) and throws `not_awaiting` for the second decision. `runAction` records an audited refusal. Nothing is published twice.

Add `'document.approve'` to `REVIEWED_CLASSES` (`decisions.ts`).

**When Ada does this:**

- **Wake** (**revised source**). In `wakes.ts`, listen to `DocumentCreated` where `payload.origin === 'agent' && payload.approval === 'awaiting'`, with reason `document_filed`, urgency normal, `subjectKind 'document'`, `untrusted: true` and dedupe `doc:<id>`. Skip the wake when `document.approve` is `never`. Ada's own filings are CEO-caused and do not wake her.
- **Snapshot fallback.** `snapshot.ts` gains a section "Documents awaiting approval" (up to 10): `approval='awaiting' AND origin='agent' AND ceo_recommendation IS NULL AND NOT owner_decides`, with the hint `aom ceo show document <id>`, then `approve-doc`.
- **Prompt.** `packages/shared/src/prompt/ceo.ts` gets one line for each action. Text: "file-doc ... (goes to Documents awaiting approval; then give your verdict with approve-doc); approve-doc --doc <id> --verdict approve|reject --why "<one line the owner reads>" (the policy decides whether this approves or only recommends; never for documents the owner uploaded)." Update the instruction snapshots, as GWP-321 did for `aom doc file`.

### 4.5 Undo of Ada's decision (`apps/server/src/ceo/commands.ts`)

`unapprove-doc` and `unreject-doc` run in the **in-transaction branch** (not in `OUTSIDE_TX`).

```ts
} else if (inv.action === 'unapprove-doc' || inv.action === 'unreject-doc') {
  const d = await one(tx, 'SELECT * FROM documents WHERE id=$1 AND org_id=$2 FOR UPDATE', [inv.params.doc, orgId]);
  if (!d) throw conflict('stale', 'cannot undo: the document is gone');
  if (d.approval_ceo_action_id !== actionId) throw conflict('stale', 'cannot undo: the document was decided again since');
  if (inv.action === 'unapprove-doc') {
    if (d.approval !== 'approved' || d.status !== 'approved' || d.approved_version !== inv.params.version)
      throw conflict('stale', `cannot undo: the document is ${d.approval ?? d.status} now`);
    if (!(await vaultRemovalPossible(tx, d)))   // see 4.6
      throw conflict('runner_too_old', 'cannot undo: the workstation that writes this vault must be updated to remove files');
    events.push(docEvent(d, 'DocumentCeoApprovalUndone', { actionId, by: user.id, version: d.approved_version }));
    message = 'The document is out of the vault and waits for your approval again.';
    afterCommit = () => unpublishDocument(ctx, d.id);
  } else {
    if (d.approval !== 'rejected') throw conflict('stale', `cannot undo: the document is ${d.approval ?? d.status} now`);
    events.push(docEvent(d, 'DocumentCeoRejectionUndone', { actionId, by: user.id }));
    message = 'The document waits for your approval again.';
  }
}
```

- `already_undone` already covers the second undo. A test asserts 409 and that nothing changes.
- Order: the database change commits first. Then `unpublishDocument` queues `vault.remove`. If no workstation can take it, `vault_remove_state` stays `pending`, and `publishPendingDocuments` (extended) retries removals.
- Because `owner_decides = true`, Ada cannot re-approve the same document.

### 4.6 Vault removal

**Server.** In `documents.ts`, add `export async function unpublishDocument(ctx, docId)`:

- Paths: `documentPaths({slug, ext, vaultPathFixed, fileVaultPathFixed}, folder)`. This is the same call as in `publishDocument`, so the paths match exactly. Remove `path`, and `filePath` when it is set.
- Target: `vaultWriteTarget`. Prefer the workstation of any still-unfinished `vault.write`/`vault.write_file` for this document (`runner_commands`, `payload->>'documentId'` for `write_file`), so FIFO keeps write before remove.
- Queue `vault.remove` (new `enqueueVaultRemove` in `commands/vaults.ts`), then append `DocumentVaultRemovalQueued` and `deliverPending`.
- `vaultRemovalPossible` checks that the target workstation has `VAULT_REMOVE_CAPABILITY`, or that there is no target yet (the removal will be pending).
- In `publishDocument`, when a `vault.remove` for this document is still pending or sent, use that workstation, so a re-approval after an undo lands after the removal.

**Runner.**

- `runner.ts`: handle `vault.remove` next to `vault.read_file`, calling a new `this.vaults.remove(cmd)` (serialized per vault, like `readFile`). In `vaults/write.ts`, add `removeVaultDocFiles(dir, paths)`:
  - use the same rule as `readVaultDocFile`: a `docs` segment in the folder part, no `delivery`/`trust` segment, `isSafeVaultPath`, and `checkedBinaryTarget` for no symlinks. Otherwise refuse the whole command;
  - `git rm` the paths that exist, and treat missing ones as already removed;
  - make one commit, and push when `push`;
  - "nothing to remove" is success.
- Announce `vault-remove:1` in `hello.capabilities`.
- `policy/gate.ts` `gateVaultWrite`: treat `vault.remove` paths like write paths.

### 4.7 Web (`apps/web`)

- **Policy screen.** The two rows appear on their own in the Authority tab. Add `CLASS_NOTE` entries:
  - `document.approve`: "Recommend: Ada adds her view to each document waiting in Documents, and you approve. Decide: she approves or rejects them herself; each approval is in her daily report with Undo. Documents you upload are never touched."
  - `document.file`: "Documents Ada files wait for approval in Documents."

  Do not build GW2-06 itself in this card. If its Settings > Ada screen is on `development` at build time, add the two rows there.
- **Documents** (the approval badge, filter and provenance GWP-321 added in `pages/Documents.tsx` and the detail view):
  - On an awaiting document, show a recommendation panel: "Ada recommends approving" or "Ada recommends rejecting", the `why` line, the confidence and the time.
  - The approver line already exists (`approval.by.name`). When `approval.ceoActionId` is set, show "Approved by Ada (you let her decide document approvals)", or "Rejected by Ada", with **Undo** (reuse `components/ceo/UndoButton.tsx` with that action id).
  - `ownerDecides` shows "You took Ada's decision back; you decide this one."
  - The list row for an awaiting document gets a small chip "Ada: approve" or "Ada: reject".
  - Provenance: `filedBy.via` shows "from her chat" or "background shift".
  - Owner uploads show none of this.
- **CEO chat.** No new component. The action result message carries the document link.

### 4.8 Help

- `help/articles/your-ceo.md` `#authority`: one paragraph on "File a document" and "Approve documents the team files" (recommend vs decide, the report with Undo, what Undo does, owner uploads untouched).
- The Documents help section GWP-321 wrote: "Ada's recommendation" and "who approved it".
- `docs/design/ceo-agent-v2.md` section 3.5 (undo list): add `unapprove-doc` and `unreject-doc`.

## 5. Acceptance criteria, mapped

| AC | Where it is met |
| --- | --- |
| Owner asks Ada in chat to file a text or attachment. A Documents entry appears, "filed by Ada", with tags and card, awaiting approval | 4.3: `aom ceo act file-doc`, the runner reads the file and uses the GWP-321 upload ticket (`file_doc_begin`, PUT, staged), then `act file-doc` (decide by default), then `fileAgentDocumentIn` with `filedBy` Ada and `via: ceo_chat` |
| Policy screen lists "document approval", default recommend; save audited; reset restores recommend | 4.1: class `document.approve`, default recommend; Authority-tab row; `updateCeoPolicy`/`resetCeoPolicy`; `withNewClasses` handles upgrade |
| On recommend, a build-shift document gets Ada's recommendation. Only the owner's click approves; then "approved by <owner>" | 4.4: wake on `DocumentCreated` (awaiting), then `approve-doc` under recommend, then the `recommend` hook stores `DocumentCeoRecommended`. The owner approves through `decideDocumentApproval`; `approval.by` user name is shown |
| On decide, Ada approves; written to the vault; "approved by Ada"; in her report with Undo | 4.4 `execute`: `decideDocumentApproval` with `by` agent and `ceoActionId`, then `publishDocument`. The inverse makes `actionsOfDay` mark it undoable |
| Undo removes file and stub and returns the document to awaiting; a second undo is rejected cleanly | 4.5 and 4.6: in-transaction inverse, `DocumentCeoApprovalUndone` (approval awaiting, status in_review), `vault.remove` of both `documentPaths`. `already_undone` returns 409 |
| Owner uploads are never queued, recommended or approved by Ada | `uploadDocument` is unchanged (`approval` NULL). `approve-doc` `prepare` refuses `origin <> 'agent'`. The wake and snapshot only list `origin='agent' AND approval='awaiting'` |

## 6. Risks

1. **Prompt injection through a filed document under decide.** Mitigations: the default is recommend; the owner opts into decide; every approval is reported and undoable; filing refuses secrets; `minConfidence` still turns low-confidence calls into recommendations. If the owner wants it stricter, add `document.approve` to `UNTRUSTED_RECOMMEND` (not by default).
2. **A runner without `vault-remove:1`.** The undo is refused with a clear message, and nothing changes.
3. **Write/remove ordering across workstations** is handled by preferring the workstation of the unfinished command (4.6). The remove is idempotent, and the stub is rewritten on re-approval.
4. **Staging lifetime.** The ticket lasts 10 minutes until the PUT. The staged bytes last 7 days. A recommended `file-doc` accepted later than that is refused cleanly.
5. **Size.** Over 200 lines across shared, server, runner and web, plus a runner protocol command. Recorded as large.

## 7. Tests

- **Shared unit:**
  - defaults include `document.file: decide` and `document.approve: recommend`;
  - `withNewClasses` on a stored policy without them yields those defaults;
  - `evaluatePolicy('document.approve')` gives recommend by default and allow under decide;
  - schemas for `file_doc_begin`, `FileDocParams`, `ApproveDocParams` and `VaultRemoveCommandSchema`;
  - the `DocumentApprovalDecided.ceoActionId` and `filedBy.via` optional fields.
- **Server integration:**
  - the `fileAgentDocumentIn` extraction leaves the existing GWP-321 filing tests green;
  - `file_doc_begin`, then PUT, then `act file-doc` from an owner turn gives an awaiting document with `origin 'agent'`, filed by Ada, `via ceo_chat`, tags and card;
  - a secret in the bytes is refused at the PUT with nothing staged;
  - an expired or used staged id is refused;
  - under recommend, `approve-doc` stores `ceo_recommendation`, `approval` stays `awaiting`, there is no Desk item, and `/documents/:id` shows it;
  - under decide, `approval='approved'`, `approval.by` is Ada, `approval_ceo_action_id` is set, `vault.write(_file)` is queued, and the report data has the action with `undoable: true`;
  - undo sets approval `awaiting` and status `in_review`, queues `vault.remove` with both paths, and sets `owner_decides`; a second undo returns 409 `already_undone`; Ada's re-approve is refused; the owner can still approve;
  - an undone reject also returns to awaiting;
  - an owner upload and an adopted file are untouched under both settings, and `approve-doc` on them is refused;
  - an owner click racing Ada gives one decision and an audited refusal;
  - `aom doc file` from a CEO shift is refused with the new message.
- **Runner:**
  - `buildCeoSettings` allows `aom ceo act file-doc`;
  - `ceo.file_doc` confines the path to the CEO roots, runs the local checks, and calls begin, PUT and act in that order;
  - `vault.remove` removes both files in one commit, treats missing files as success, and refuses a path outside `docs/`;
  - the capability is announced;
  - the gate covers `vault.remove`.
- **Web:**
  - the Authority tab shows both rows with the notes, and saves and resets;
  - Documents shows the recommendation panel and chip, "Approved by <owner>", "Approved by Ada" with Undo, `ownerDecides` and `via`;
  - an owner upload shows none of these.
- **E2E (the tester):** the flow in the card's test plan.

## 7a. Assumptions about GWP-321: status after it landed

See section 0. Holds: 4 (provenance fields) and 7 (no vault delete). Revised: 1 (the `approval` column, with status `in_review`/`archived`), 2 (`storeDocumentIn` exists; extract `fileAgentDocumentIn` and `checkFiledBytes` from `completeDocumentUpload`), 3 (`decideDocumentApproval` exists; reuse `approval_by_*` and add an optional `by`/`ceoActionId` argument instead of new `decided_by_*` columns), 5 (wake on `DocumentCreated` with `approval:'awaiting'`) and 6 (upload ticket and PUT, not base64).

## 8. Recommendation

Build as above, in one card, in this order:

1. shared;
2. the extraction refactor in `document-filing.ts` (tests green);
3. migration and projections;
4. `file_doc_begin`, the PUT staging branch, `ceo.file_doc` in the runner, and `file-doc`;
5. `approve-doc` with the `recommend` hook;
6. undo, `unpublishDocument` and `vault.remove` (server and runner);
7. wake, snapshot and prompt;
8. web;
9. help.

No owner question blocks the design.
