# GWP-617: consultations in the audit log, outcomes in the ledger, decisions-only owner report

Child 4 of 4 of GWP-590 (card 74). This is the read side of consultations: search and read with authz and redaction,
shared outcomes written to the ledger with a link back, a ledger duplicate check before a new consultation, and the
owner's daily report showing outcomes only.

The first version of this design was written before GWP-614 (store) and GWP-615 (agent-to-agent, conflict order)
landed. **Section 0 records the review against the landed code** (base `21dbeb57e`); the sections below are updated
where the landed code made the first version wrong. Everything that knows the consultation tables still lives in **one
server module** (`apps/server/src/consultations/read.ts`).

## 0. Assumption review against the landed code

| # | Assumption | Verdict | What landed | What changes in this design |
|---|---|---|---|---|
| 1 | Tables `consultations` / `consultation_participants` / `consultation_turns` with `question`, `outcome_kind`, `outcome_text`, `opened_at`/`ended_at`, org/project/card subject | **Revised** | Migrations `3070_consultations.sql`, `3072_consultation_routing.sql`. `consultations` has `org_id, project_id, card_id, branch, asker_kind ('ceo'\|'agent'), asker_agent_id (NOT NULL, Ada's agent id for 'ceo'), parent_id, depth, status, outcome ('answer'\|'decision'\|'no_answer'), end_reason, end_detail, max_rounds, rounds_used, deadline_at, opened_at, ended_at, kind ('advice'\|'question'\|'order'\|'group'), asker_card_id, desk_item_id, escalated_desk_item_id, subject_file, proposal, order_applied`. Answerers are in `consultation_answerers (agent_id, position, routing, stance)`. **There is no question or outcome text column**: the question is the turn `kind='question'` (round 0) and every turn's text is `consultation_turns.parts jsonb` (`[{kind:'text'\|'untrusted', label?, text}]`). The outcome text is the last answerer turn's parts, or `end_detail` (a group/order consensus proposal, or Ada's `consult-close` text). No `max_minutes` (only `deadline_at`). | Search index on `consultation_turns.parts` and `consultations.end_detail` (4.1); `read.ts` derives question and outcome text from turns (4.3); DTO limits use `maxRounds, roundsUsed, deadlineAt` (4.2). |
| 2 | Events `ConsultationOpened` / `ConsultationTurnAdded` / `ConsultationEnded`; turn text redacted on the runner | **Revised** | Events: `ConsultationOpened`, `ConsultationTurnRecorded`, `ConsultationDispatched`, `ConsultationShiftMissed`, `ConsultationRefusalRecorded`, `ConsultationEnded`, `ConsultationEscalated`, `ConsultationOrderApplied`, `ConsultationLimitsSet` (`packages/shared/src/events/consultation.ts`). The org audit export **already** lists `ConsultationOpened`, `ConsultationEnded`, `ConsultationEscalated`, `ConsultationOrderApplied` in `SYSTEM_AUDIT_TYPES` and deliberately keeps turns out. Redaction: the server runs `safeParts` (`redactSecretShapes` + `cleanUntrustedText`) on every turn and question; the runner runs `redactSecrets` (registered secrets) **only on consult reports** (`supervisor.ts` ~8418, the answers). The question of `aom consult ask` and the text of `aom consult reply` reach the server as RPC params without the registered-secret pass. | No change to `audit-export.ts` (the full text is read in-app, the export keeps start/end). The runner gets the missing registered-secret pass on `consult.ask` `question` and `consult.reply` `text` params (4.5). |
| 3 | The end of a consultation can carry a `shared` flag | **Revised (absent)** | `ConsultationEnded` has `consultationId, outcome, reason, detail?, roundsUsed?, at`; no flag. Ends come from `recordAnswererReport` (agent `aom consult answer\|decide`), `recordGroupTurn` (consensus), Ada's `consult-close`, `recordAskerReply` (end), the deadline sweep and parent ends, all through `endConsultation(ctx, tx, id, outcome, reason, detail?, roundsUsed?)`. | This card adds `shared` (4.2, 4.3 "Share"). |
| 4 | Every card of a multi-card (file-order) consultation is stored, and an agreed order is always shared to the ledger | **Revised** | A file order is between `asker_card_id` and `card_id`; `orderCardsOf` (`consultations/chain.ts`) only accepts two cards **of the consultation's own project**, so a file order touches one project. Other kinds can carry an `asker_card_id` next to `card_id`. The agreed order is applied as a dependency (`applyAgreedOrder`, `ConsultationOrderApplied`, `order_applied`) but **nothing is written to the ledger**. | Touched projects = `project_id` ∪ project of `card_id` ∪ project of `asker_card_id` (4.3). The every-project member rule stays (cheap, future-proof). This card writes the ledger entry for an agreed order (4.3 "Share"). |
| 5 | GWP-614/615 own the open path and will call `consultations/dedup.ts` | **Revised** | Three open paths, none checks the ledger: `consultAskRpc` (`runner-gateway/consult-rpc.ts`, agents), Ada's `consult` action (`ceo/actions14.ts`), `startColleagueStep` (`consultations/chain.ts`, the automatic colleague step of a card question). | This card wires the check into the first two itself, with a `force` override; not into the colleague step (that question already went through `raiseQuestion`'s duplicate check) nor into a file order (4.3 "Duplicate check"). |
| 6 | Untrusted text is marked per turn or per consultation | **Holds** | Per part: `ConsultationPart.kind = 'untrusted'`, kept through every hop (`renderConsultationParts`). | A consultation "carries outside text" when any turn has an untrusted part: `EXISTS (… t.parts @> '[{"kind":"untrusted"}]')`. |

Also landed and reused: the agent read verb `consult.show` (`consultShowRpc`, participant-only today), `aom consult show`,
`cardConsultations` (`queries/consultations.ts`) and `consultationResultDetail` (`ceo/wakes.ts`), which already derive the
question and answer from turns the same way 4.3 does. No web code for consultations exists yet; `ceo/report.ts`,
`ceo/backlog-report.ts`, `queries/ledger.ts`, `events/ledger.ts` and `governance/audit-export.ts` are as described in
section 2. Next free migration number: **3073**.

## 1. The question

How does an owner or admin find and read a past consultation, how is access limited to the projects a person or agent
may see, how are secrets kept out, how does an outcome others need reach the ledger (with a link back, and so that the
same question is not asked twice), and how does the owner's report show the decisions without the conversation?

## 2. Findings (current code)

1. **There are two different audit logs.**
   - `platform_audit_log` (`apps/server/src/commands/platform.ts` `auditLog`, route `GET /api/platform/audit`,
     `pages/platform/PlatformAudit.tsx`) is the **super admin's** log. The module header says it never reads an
     organization's projects, cards, desk, vaults, ledger, chats or agents (rule R17; USER-GUIDE 7.6 and "What the super
     admin cannot do"). Consultation text is organization content, so **it must not go there**. The card's "affected
     areas" name `auditLog`/`getPlatformOrg`; this design deliberately leaves them unchanged.
   - The **organization audit log** is `apps/server/src/governance/audit-export.ts` (`GET /api/org/audit/export`,
     `requireOrg({ min: 'admin' })`), shown in **Organization settings → Audit log** (`components/orgsettings/AuditTab.tsx`,
     shown only to managers). Today it is an **export only** (CSV/JSON download, date range, one person); there is no
     in-app list or search. It includes events with a user actor plus `SYSTEM_AUDIT_TYPES` (which already carries the
     consultation start, end, escalation and applied order), drops message bodies (`NOT_AUDIT`), and runs every payload
     through `redactForExport`.
   - So "an admin finds the consultation in the audit log by searching on project, card, agent or text" needs a new
     in-app search in the org Audit log tab.
2. **Consultations** are stored as in section 0, row 1. Written only by the projection of the `Consultation*` events
   (`projections/consultations.ts`); rows are never deleted by the consultation code.
3. **Ledger** (`apps/server/src/queries/ledger.ts`, projection `projections/ledger.ts`, event `LedgerEntryAdded` in
   `packages/shared/src/events/ledger.ts`). Entries carry `source_desk_item_id` as their only provenance link. Outside
   content is marked with `outside` (`OutsideMark = { source: 'api_key', keyId }`); search results then carry
   `untrusted: true`. `dedupMatches` (top 3, strict-then-loose; with `projectId = null` it searches **every** entry of the
   org) is used by `commands/questions.ts raiseQuestion`, which refuses a near-duplicate question unless `--force`
   (`questionSimilarity`, `DUPLICATE_SIMILARITY` from `commands/escalation.ts`, `formatLedgerMatches` from
   `packages/shared/src/protocol/ipc.ts`). That is the pattern to reuse.
4. **The owner's report** is the daily report, `apps/server/src/ceo/report.ts postCeoReport`: an `alert/ceo_report`
   desk item whose `data.ceo` (`ceoReport` in `packages/shared/src/api/desk.ts`) holds server-written sections. The
   backlog suggestions section (`ceo/backlog-report.ts unreportedSuggestions` + event `BacklogSuggestionsReported`) is the
   pattern for a "since the last report" list. The web renders it in `components/ceo/DeskCeo.tsx`; the mail in
   `sendReportMail`. `ceo/decisions.ts` is not touched (GWP-616 edits it).
5. **Redaction.** Server side: `redactSecretShapes` (`packages/shared/src/security/redact-shapes.ts`) for text,
   `redactForExport` for export payloads. Runner side: `apps/runner/src/secrets/redact.ts redactSecrets` (registered
   secrets + shapes); only the runner knows registered secrets.
6. **Authz.** `packages/shared/src/authz/index.ts` has pure role helpers (`isOrgManager`, `canViewProject`,
   `agentAllowsProject`). SQL visibility helpers live beside their queries (`orgAgentVisibleSql` in `queries/agents.ts`,
   `VISIBLE` in `queries/ledger.ts`). Routes hide what a caller may not see with **404**, not 403 (`devops-audit.ts`).
7. **Paging.** `apps/server/src/public-api/keyset.ts` and `encodeCursor/decodeCursor` in
   `packages/shared/src/public-api/cursor.ts` are reusable for a paginated search.
8. **Untrusted text.** `packages/shared/src/prompt/untrusted.ts` and `renderConsultationParts`
   (`packages/shared/src/consultations/index.ts`) render each part on its own.
9. **Gate on GWP-587**: cancelled; nothing here needs it (section 10).

## 3. Options compared

### 3.1 Where consultations appear as "audit log"

| Option | For | Against |
|---|---|---|
| A. Platform audit log (`platform_audit_log`) | Already has a list UI and filters | Breaks R17 (platform must not read org content); wrong audience |
| B. Org audit export only | Already done by GWP-614/615 (start/end events) | No search, no in-app reading: fails the first AC |
| **C. Org audit export + a "Consultations" search panel in Org settings → Audit log + a detail page** | Meets every AC; right audience | New list API and two web views |
| D. A general in-app org audit viewer for every event | Broader value | Far larger, not asked for |

**Choice: C.**

### 3.2 Owner's report

| Option | For | Against |
|---|---|---|
| A. Reuse "Handled by the team" | No new section | Different semantics; capped at 10; collides with GWP-616 |
| **B. A new server-written section "Team consultations" (`ceoReport.consultations`), marked reported like backlog suggestions** | Decoupled from GWP-616; outcome-only by construction | One new event, one column |

**Choice: B.**

### 3.3 Ledger link

| Option | For | Against |
|---|---|---|
| A. Link in the entry body text | No schema change | Not structured; no reverse lookup |
| **B. `source_consultation_id` column + `sourceConsultationId` in `LedgerEntryAdded`, `consultationId` in the DTO and match** | Same shape as `source_desk_item_id`; reverse lookup; idempotent write | Migration + optional event field |

**Choice: B.**

### 3.4 When an outcome is "shared" (new after the review: no flag landed)

| Option | For | Against |
|---|---|---|
| A. Share every answer and decision automatically | No flag | Fills the ledger with one-off advice ("how does X work") |
| **B. Explicit `--share` by the one who ends it (answering agent, Ada on `consult-close`), always for an agreed file order, and an admin "Record in the ledger" afterwards** | Matches "an outcome others need"; agreed orders always recorded (the card's example) | One flag in three places |

**Choice: B.**

## 4. Recommendation / design

### 4.1 Data model (one migration, `apps/server/migrations/3073_consultation_audit.sql`)

```sql
-- provenance of a ledger entry written from a consultation outcome
ALTER TABLE ledger_entries ADD COLUMN source_consultation_id uuid REFERENCES consultations(id);
CREATE INDEX ledger_entries_consultation ON ledger_entries (source_consultation_id)
  WHERE source_consultation_id IS NOT NULL;
-- one shared entry per consultation and project (the write is idempotent)
CREATE UNIQUE INDEX ledger_entries_consultation_project
  ON ledger_entries (source_consultation_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE source_consultation_id IS NOT NULL;

-- the daily report that listed the consultation (null: not reported yet); whether its end was flagged shared
ALTER TABLE consultations ADD COLUMN reported_in uuid, ADD COLUMN shared boolean NOT NULL DEFAULT false;
CREATE INDEX consultations_unreported ON consultations (org_id, ended_at)
  WHERE reported_in IS NULL AND ended_at IS NOT NULL;
CREATE INDEX consultations_org_opened ON consultations (org_id, opened_at DESC, id DESC);
CREATE INDEX consultations_asker_agent ON consultations (asker_agent_id);
CREATE INDEX consultation_answerers_agent ON consultation_answerers (agent_id);

-- full-text search: the question and every turn are consultation_turns.parts; the consensus/close text is end_detail
ALTER TABLE consultation_turns ADD COLUMN search tsvector GENERATED ALWAYS AS
  (jsonb_to_tsvector('english', jsonb_path_query_array(parts, '$[*].text'), '["string"]')) STORED;
CREATE INDEX consultation_turns_search ON consultation_turns USING GIN (search);
ALTER TABLE consultations ADD COLUMN search tsvector GENERATED ALWAYS AS
  (to_tsvector('english', coalesce(end_detail, ''))) STORED;
CREATE INDEX consultations_search ON consultations USING GIN (search);
```

Both functions in the turn expression are immutable in PostgreSQL (`jsonb_path_query_array` without `_tz`,
`jsonb_to_tsvector(regconfig, jsonb, jsonb)`). If the server's Postgres refuses the generated column, fall back to
`to_tsvector('english', parts::text)` (slightly noisier: it also indexes the `kind`/`label` values). The projection keeps
writing `parts` as today; the generated columns need no projection change. `reported_in` is set by the new
`ConsultationsReported` event and `shared` by `ConsultationEnded.shared`, both in `consultationProjectors`; the ledger
column by `LedgerEntryAdded`. The rebuild truncates with `CASCADE` (`projections/rebuild.ts`), and both tables are
projection tables, so the FK is fine on replay (the ledger entry's event always follows `ConsultationOpened`).
**No** trigger that forbids UPDATE/DELETE: the rebuild truncates. Append-only is enforced by having **no write route
except "share"** and by the event store being the record.

### 4.2 Shared (`packages/shared`)

- `src/consultations/audit.ts` (new, beside the landed `index.ts`, `routing.ts`, `group.ts`; export from the folder's
  index and `src/index.ts`):
  - `ConsultationSearchQuerySchema`: `projectId?` uuid, `cardRef?` string (e.g. `GWP-123`), `agentId?` uuid (asker or
    answerer), `q?` string (1..200), `outcome?` `answer|decision|no_answer|open`, `kind?` `advice|question|order|group`,
    `from?`/`to?` (date or ISO), `cursor?`, `limit` 1..100 default 25.
  - `ConsultationSummaryDtoSchema`: `id, kind, openedAt, endedAt|null, status, asker {kind:'ceo'|'agent', id, name},
    answerers [{id, name, role}], subjects {projects [{id,key}], cards [{id,ref}], branch|null, file|null},
    question (clipped 300), outcome {kind, reason, summary (clipped 300)}|null, sharedEntryIds: uuid[], untrusted: boolean`.
  - `ConsultationDetailDtoSchema`: summary fields plus full `question: ConsultationPart[]`,
    `limits {maxRounds, roundsUsed, deadlineAt, depth, parentId|null}`, `routing [{agentName, text}]` (from
    `consultation_answerers.routing`), `order {first, then, applied, reason|null}|null` (from `order_applied`),
    `outcome {kind, reason, detail|null, parts: ConsultationPart[]}|null`,
    `turns [{round, at, role, kind, author {id, name}, parts: ConsultationPart[]}]`, `ledger [{entryId, projectKey|null}]`,
    `canShare: boolean`. Parts keep their `kind`, so the web shows untrusted text as such.
  - `ConsultationReportEntrySchema`: `consultationId, kind, endedAt, asker (name), answerers (names), subjects (keys/refs),
    question (clipped 140), outcome {kind, summary (clipped 300)}, ledgerEntryId|null`. **No turn parts.**
  - `canReadConsultation(viewer, c)` pure function (mirror of the SQL, used in tests and by the web to hide links):
    ```ts
    // people
    if (viewer.kind === 'user')
      return viewer.orgRoleIn(c.orgId) === 'owner' || viewer.orgRoleIn(c.orgId) === 'admin'
        || (c.projectIds.length > 0 && c.projectIds.every((p) => viewer.activeProjectIds.has(p)));
    // agents
    return c.participantAgentIds.includes(viewer.agentId)
      || (viewer.orgId === c.orgId && c.projectIds.length > 0
          && c.projectIds.every((p) => agentAllowsProject(viewer.allowedProjectIds, p)));
    ```
    Export it from `src/authz/index.ts` next to `agentAllowsProject`. (Project-less consultations: participants only for
    agents, owner/admin only for people.)
- `src/api/ledger.ts`: `LedgerEntryDtoSchema.consultationId: z.uuid().nullable()`; `LedgerMatch.consultationId?`.
- `src/events/ledger.ts`: `LedgerEntryAdded` gets `sourceConsultationId: Id.optional()`, and `outside` widens to
  `LedgerOutsideMark = z.union([OutsideMark, z.object({ source: z.literal('consultation'), consultationId: Id })])`.
  Keep `OutsideMark` itself unchanged (backlog and desk events share it).
- `src/events/consultation.ts`: `ConsultationEnded` gets `shared: z.boolean().optional()`; new event
  `ConsultationsReported { orgId, deskItemId, consultationIds: Id[] (max 500), at }`.
- The runner→server consult report (wherever `report.kind === 'consult'` is typed in `protocol/`) gets `share?: boolean`.
- `src/api/desk.ts`: `ceoReport.consultations: z.object({ entries: z.array(ConsultationReportEntrySchema), more: z.number().int() }).optional()`.
- `src/protocol/ipc.ts formatLedgerMatches`: prints "from consultation <id>" when `consultationId` is set (check its
  callers: `commands/questions.ts`, `runner/src/direct/tools.ts`, `runner/src/aom/aom-cli.ts`, and their tests).

### 4.3 Server (`apps/server`)

**New module `src/consultations/read.ts`** (the only new place that knows the consultation tables):
- `TOUCHED_PROJECTS(alias)`: SQL for the project ids a consultation touches:
  `SELECT c.project_id WHERE c.project_id IS NOT NULL UNION SELECT k.project_id FROM cards k WHERE k.id IN (c.card_id, c.asker_card_id)`.
- `userMayReadSql(c, $u)`:
  ```sql
  (EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = c.org_id AND om.user_id = $u AND om.status='active'
           AND om.role IN ('owner','admin'))
   OR (EXISTS (<touched projects of c>)
       AND NOT EXISTS (SELECT 1 FROM (<touched projects of c>) p(project_id) WHERE p.project_id NOT IN
           (SELECT project_id FROM project_members WHERE user_id = $u AND status='active'))))
  ```
  (use the same membership columns `VISIBLE` in `queries/ledger.ts` uses.)
- `agentMayReadSql(c, $a)`: participant (`c.asker_agent_id = $a` or a `consultation_answerers` row), or same org, at
  least one touched project and every touched project allowed by `agents.allowed_project_ids` (NULL = all).
- Text derivation (one helper, the same rule as `cardConsultations` and `consultationResultDetail`): question = parts of
  the first turn `kind='question'`; outcome parts = the last `role='answerer'` turn with `kind IN ('answer','decision','no_answer')`;
  for `kind IN ('group','order')` or when there is no such turn, the outcome text is `end_detail`.
- `untrusted` = `EXISTS (SELECT 1 FROM consultation_turns t WHERE t.consultation_id=c.id AND t.parts @> '[{"kind":"untrusted"}]')`.
- `searchConsultations(db, orgId, viewer, q)`: `c.org_id = $org` (always; the request org from `requireOrg`), the viewer
  rule, `projectId` (in touched projects), `cardRef` (resolved in the org to a card id, then `card_id` or `asker_card_id`),
  `agentId` (asker or answerer), `q` (`websearch_to_tsquery('english', q)` against `c.search` OR `EXISTS` a turn whose
  `search` matches; when the query has no word of 3+ letters fall back to `ILIKE` on `t.parts::text`/`end_detail`),
  `outcome` (`open` = `status <> 'ended'`), `kind`, `from/to` on `opened_at`. Order `opened_at DESC, id DESC`; keyset
  paging with `public-api/keyset.ts` (cursor bound to the filter hash). Returns `{ rows, next }`.
- `getConsultation(db, id, viewer)`: one query with the viewer rule; `undefined` if missing **or not visible**.
- **Redaction on every read**: `redactConsultation(dto)` applies `redactSecretShapes` (via `mapPartText`) to question
  parts, every turn's parts, outcome parts, `end_detail`, routing texts and every clipped summary (defence in depth: the
  write side already ran `safeParts`, the runner `redactSecrets` on answers). Used by list, detail, report entries,
  ledger body and the agent `consult.show`.

**Routes `src/routes/consultations.ts`** (register beside the other route plugins):
- `GET /api/consultations` (`requireOrg`, any role; members get the filtered set) → `{ rows, next }`.
- `GET /api/consultations/:id` (`requireUser`; visibility by `userMayReadSql`) → detail; **404** when not visible.
- `POST /api/consultations/:id/share` (`requireOrg({ min: 'admin' })`, consultation in that org) → writes the ledger
  entry (below) for an ended consultation whose outcome is `answer` or `decision`; 409 `no_outcome` for
  `no_answer`/open; idempotent (returns the existing entry ids). It never changes the consultation.
- **No** PUT/PATCH/DELETE under `/api/consultations` (a route test asserts they are not routed).
- The existing `GET/PATCH /api/org/consultation-limits` (`routes/orgs.ts`) stay as they are.

**Share: `src/consultations/share.ts`** `shareConsultationOutcomeIn(ctx, tx, consultationId, actor)`:
- Who triggers it:
  - `endConsultation` gets an optional trailing `opts: { shared?: boolean }` (positional args unchanged, so every
    existing caller keeps working) and puts `shared` into `ConsultationEnded`. `afterConsultationEnded`
    (`consultations/chain.ts`) then calls `shareConsultationOutcomeIn` when `end.shared` and the outcome is not
    `no_answer`.
  - The answering agent: `aom consult answer|decide --share` (runner `aom-cli.ts` consult verb → report `share: true` →
    `applyConsultReport` → `recordAnswererReport`/`recordGroupTurn` → `endConsultation(..., { shared })`).
  - Ada: `consult-close` (`ceo/actions14.ts` `ConsultCloseP`) gets `share: z.coerce.boolean().optional()`, passed the same
    way; document it in the CEO action help.
  - An agreed file order: in `afterConsultationEnded`, after `applyAgreedOrder` for `kind='order'` and outcome
    `decision`, always (the body says whether the dependency was applied, from `order_applied`).
  - An admin: the share route.
- What it writes: one `LedgerEntryAdded` per touched project (org-wide, `projectId` absent, when there is none), in the
  same transaction: `scope` `decision` (`feature` with `cardId` when exactly one subject card), `title` = clipped
  question (max 300), `body` = redacted outcome text + one line "Agreed in a consultation between <asker> and
  <answerers> on <date>." (max 20000), `tags ['consultation', outcome]`, `sourceConsultationId`,
  `outside: { source: 'consultation', consultationId }` when the consultation carries untrusted parts. Skip a project
  that already has an entry (unique index; check first, do not rely on the error). Never for `no_answer`. Actor: the
  ending agent, Ada, the system (agreed order) or the admin user.
- Projection `projections/ledger.ts` stores `source_consultation_id`; `queries/ledger.ts` `COLS` adds
  `e.source_consultation_id`, `toLedgerDto` and `toMatch` return `consultationId`.

**Duplicate check before a new consultation: `src/consultations/dedup.ts`**
`consultationLedgerCheck(db, { orgId, projectId, question, agentAllowedProjectIds?, force })` → `null` or the refusal
text. Uses `dedupMatches`; refuses when any match is a near duplicate (`questionSimilarity >= DUPLICATE_SIMILARITY`) or
when a match came from a consultation, unless `force`; text: "The ledger already has similar entries (below). If they do
not answer your question, ask again with --force." + `formatLedgerMatches`. Matches from consultations come first
(stable sort on `consultationId != null`, then rank). For a project-less agent ask, drop matches of projects the agent
may not see (`dedupMatches` with `projectId = null` searches the whole org).
Wired in (the landed open paths do not check the ledger):
- `consultAskRpc` (`runner-gateway/consult-rpc.ts`): after the owner-only branch and before routing; skipped for a file
  order (`proposeOrder`); `params.force === true` skips it. Runner: `aom consult ask --force` sets `force: true`
  (usage text in `aom-cli.ts`).
- Ada's `consult` action (`ceo/actions14.ts` `ConsultP`): new `force: z.coerce.boolean().optional()`; the check runs in
  `prepare` and returns `refuse(text)` when it matches.
- Not in `startColleagueStep` (the card question was already checked by `raiseQuestion`).

**Agent read: the landed `consult.show`** (`consultShowRpc`): replace its participant-only WHERE with
`agentMayReadSql`, run the result through `redactConsultation`, and add `consultationId` to `ledgerSearchRpc` results.
No new agent search RPC (not needed by any AC).

**Owner report: `src/ceo/consultation-report.ts`**, used by `ceo/report.ts`:
- `unreportedConsultations(db, orgId, limit = 20)`: ended top-level consultations (`parent_id IS NULL`) of the org with
  `reported_in IS NULL`, oldest first, mapped to `ConsultationReportEntry` (redacted, clipped), plus `more`.
- `consultationReportLines(entries, more, origin)`: section `## Team consultations`, one line each:
  `- <asker> asked <answerers> about <subjects>: "<question>" → <Decision|Answer|No answer>: <summary> (read: <origin>/consultations/<id>)`.
  Nothing when there are none.
- `postCeoReport`: `consultations` into `data.ceo`, the lines after the backlog notice in `body` and in the mail, and
  `ConsultationsReported { orgId, deskItemId, consultationIds }` (projection sets `reported_in`). The fallback report
  gets the same section. The report never carries turn parts.

**Org audit export**: no change (GWP-614/615 already export start, end, escalation and applied order; turns stay out).

### 4.4 Web (`apps/web`)

- `api/queries/consultations.ts`: `useConsultationSearch(filters)` (infinite query on `next`), `useConsultation(id)`,
  `useShareConsultation()`; MSW mock handlers beside the other mocks.
- `components/orgsettings/ConsultationsAudit.tsx`, rendered in `AuditTab.tsx` as a second panel "Consultations" above
  the export panel (`data-testid="audit-consultations"`): filters Project, Card (ref), Agent, Text, Outcome, From/To; a
  table (opened, asker → answerers, subject chips, question, outcome badge) with rows `data-testid="consultation-row"`
  linking to the detail page; **Load more** while `next`. Update the export panel intro: consultation starts and ends are
  included, the full text is in the Consultations panel.
- `pages/ConsultationDetail.tsx`, route `/consultations/:id` in `router.tsx`: header (question, asker → answerers,
  project/card links, opened/ended, limits, routing reasons, agreed order), outcome box
  (`data-testid="consultation-outcome"`, kind badge, text, reason, links to its ledger entries), then the turns
  (`data-testid="consultation-turn"`), each part as plain text; untrusted parts with an "outside text" badge. No edit or
  delete controls. Owners/admins see **Record in the ledger** when `canShare`. 404 shows the standard not-found state.
- `pages/Ledger.tsx` entry row: when `e.consultationId`, a link "from a consultation"
  (`data-testid="ledger-consultation-link"`) to `/consultations/<id>`.
- `components/ceo/DeskCeo.tsx`: a "Team consultations" section from `data.ceo.consultations`
  (`data-testid="report-consultations"`), one line per entry with outcome badge, summary and **Read the conversation**;
  never the turns.
- Help: `help/articles/governance.md`, `organizations-and-roles.md`, `ledger-and-vaults.md`;
  `help/page-help-content.ts` (already mentions consultations) for the new page.
- `docs/USER-GUIDE.md`: the org "Audit log export" paragraph (~line 821) gets the Consultations search and detail page;
  the ledger chapter the "from a consultation" link and `--share`; the daily report section "Team consultations". Not
  section 7.6 (the platform log, unchanged).

### 4.5 Runner (`apps/runner`) — new after the review

- `shifts/supervisor.ts handlerFor(...).rpc`: before forwarding `consult.ask` and `consult.reply`, run `redactSecrets` on
  `params.question` / `params.text` (the registered-secret pass the consult reports already get at ~8418).
- `aom/aom-cli.ts` consult verb: `--share` on `answer|decide|agree` (report `share: true`), `--force` on `ask`
  (`params.force = true`); usage text updated.

## 5. Acceptance criteria → design

| AC | Where |
|---|---|
| Admin finds the agreed-order consultation by project, card, agent or text and reads full text and outcome | `GET /api/consultations` filters (card ref matches `card_id` or `asker_card_id`, so both cards of a file order find it) + `ConsultationsAudit` panel + `/consultations/:id` detail |
| No access → cannot see or search (API and UI) | `userMayReadSql`/`agentMayReadSql` in list, detail (404), share, `consult.show`; every-project rule; org scoping from `requireOrg`; links lead to 404 for others |
| Secrets redacted in audit view and API | `redactConsultation` on every read; write side `safeParts` + runner `redactSecrets` on answers and now on ask/reply; `redactForExport` in the export |
| Shared outcome in the ledger with a working link; same question again offers it first | `--share` / `consult-close share` / agreed order / admin share → `shareConsultationOutcomeIn` + `source_consultation_id` + `consultationId` + Ledger link; `consultationLedgerCheck` in `consult.ask` and Ada's `consult` with consultation matches first |
| Owner report lists outcomes only | `ceoReport.consultations` (no parts in the schema) + `## Team consultations` + `DeskCeo` section; `ConsultationsReported` marks them |

## 6. Tests (builder)

Server (`apps/server/test/`):
- `consultation-visibility.test.ts`: owner and admin see all of the org; member of project A sees A's, not B's, not
  project-less; a consultation with `card_id` in A and `asker_card_id` in B is hidden from a member of A only; another
  org's admin sees nothing; agent with allow-list [A] sees A's and its own as participant, not B's; agent of another org
  only its own. Pure `canReadConsultation` table test in `packages/shared/test`.
- `consultation-search.test.ts` (API): by project, cardRef (both cards of a file order), agentId (asker and answerer),
  text (in the question turn, an answer turn and `end_detail`), outcome, kind, date; paging with cursor and a cursor
  reused with other filters → 400; org scoping; detail 404 for another project/org; PUT/PATCH/DELETE not routed.
- `consultation-redaction.test.ts`: parts containing `ghp_…`, `password=…`, a URL with credentials → `***` in list,
  detail, report entry, ledger body, `consult.show`.
- `consultation-ledger.test.ts`: `--share` answer writes one entry per touched project with `consultationId`; an agreed
  file order is always written (use the real agree path from GWP-615's tests); idempotent; `no_answer` refused (409);
  untrusted part → entry `untrusted` in search; `consult.ask` and Ada's `consult` refuse a repeat question listing the
  consultation entry first; `force` opens; a file order is not checked.
- `ceo-report-consultations.test.ts`: entries without turn text (assert no turn string appears in the desk item
  body/data or mail), nested consultations not listed, `ConsultationsReported` stops a second listing, fallback report.
- Runner: `aom consult answer --share` / `ask --force` param tests; supervisor test that a registered secret in a
  `consult.ask` question is masked before the RPC leaves.
- Regression: `ledger-search`, `ledger-retire`, `public-api-desk-writes`, `api-key-outside-marks`, the audit export
  tests, the CEO report tests, and the GWP-614/615 consultation tests (every `endConsultation` caller, `consult.show`,
  `formatLedgerMatches` callers).

Web (`apps/web/test/`): audit tab lists consultations and pages; detail shows turns (untrusted badge) and outcome, no
edit/delete; ledger link; DeskCeo section shows outcomes and no turns; not-found state for a member without access.

E2E (tester): the GWP-615 file-order scenario (or a seeded consultation), admin finds it in Org settings → Audit log by
card ref and by text, opens it, follows the ledger link and back. Not run in the build sandbox.

## 7. Dependencies (checked against the landed code)

All six first-version assumptions were checked in section 0; 1–5 were revised as described there, 6 holds. The
builder works against the landed schema in `3070_consultations.sql` / `3072_consultation_routing.sql`.

## 8. Risks

- **Leaking through search**: the viewer rule is in the same WHERE clause as the search, never applied after paging.
- **Broader visibility of ledger entries** than of the consultation: entries are written per touched project, never
  org-wide for a project consultation.
- **R17**: nothing reaches `platform_audit_log`.
- **Changing landed GWP-614/615 code**: `endConsultation` (trailing optional param only), `afterConsultationEnded`
  (one share call), `consultAskRpc`/`consultShowRpc`, Ada's `consult`/`consult-close`, the runner consult verb. Keep
  their existing tests green.
- **Overlap with GWP-616 / GWP-644**: `ceo/decisions.ts` untouched; `ceo/actions14.ts` and `ceo/report.ts` may conflict
  textually (sections are independent).
- **Size**: large. Already marked large.

## 9. Files to change (summary)

- `apps/server/migrations/3073_consultation_audit.sql` (new)
- `apps/server/src/consultations/{read,share,dedup}.ts` (new), `consultations/chain.ts` (share call),
  `src/routes/consultations.ts` (new) + route registration
- `apps/server/src/commands/consultations.ts` (`endConsultation` opts, `shared` through the answer/group/report path),
  `src/projections/consultations.ts` (`shared`, `ConsultationsReported`)
- `apps/server/src/queries/ledger.ts`, `src/projections/ledger.ts`
- `apps/server/src/runner-gateway/consult-rpc.ts` (dedup in ask, visibility+redaction in show), `ledger-rpc.ts`
- `apps/server/src/ceo/actions14.ts` (`force` on consult, `share` on consult-close)
- `apps/server/src/ceo/consultation-report.ts` (new), `src/ceo/report.ts`
- `packages/shared/src/consultations/audit.ts` (new), `authz/index.ts`, `api/ledger.ts`, `api/desk.ts`,
  `events/ledger.ts`, `events/consultation.ts`, the consult report type in `protocol/`, `protocol/ipc.ts`
- `apps/runner/src/shifts/supervisor.ts` (redact ask/reply), `apps/runner/src/aom/aom-cli.ts` (`--share`, `--force`)
- `apps/web/src/api/queries/consultations.ts` (new), `components/orgsettings/{AuditTab,ConsultationsAudit}.tsx`,
  `pages/ConsultationDetail.tsx` (new), `router.tsx`, `pages/Ledger.tsx`, `components/ceo/DeskCeo.tsx`, help articles,
  `help/page-help-content.ts`, mocks
- `docs/USER-GUIDE.md`
- Not changed: `commands/platform.ts`, `routes/platform.ts`, `ceo/decisions.ts`, `governance/audit-export.ts`.

## 10. Gate on GWP-587

GWP-587 (card 71) is **cancelled**. This design uses nothing from it; the build dependencies are GWP-614 and GWP-615,
both landed.
