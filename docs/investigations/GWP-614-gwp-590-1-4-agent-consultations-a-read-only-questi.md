# GWP-614: agent consultations (core model)

Child 1 of 4 of GWP-590 (Card 74). It builds the shared model the other children use. GWP-615 adds routing to the colleague who knows most, group conversations and escalation. GWP-616 has Ada pick who does the work. GWP-617 adds audit search, ledger outcomes and the owner report.

## 1. Question

How does Ada (and, through nesting, an agent) ask a colleague a question without a card? The answer must come from a read-only copy of the code, documents, logs and ledger. It must run within hard limits on rounds, time and nesting, get a run slot even when every build slot is taken, never block a card, and be stored permanently with redacted text and audit entries. Read-only and advice-only are enforced by the sandbox and the server, not by the prompt alone.

## 2. Findings (what exists today)

| Need | Closest existing code | Fit |
|---|---|---|
| Durable dispatch of a non-card agent task | `apps/server/src/dispatcher/questions.ts` `questionPass`: desk item, then a `question` shift, one per agent, stall escalation | Good model. But question shifts take a build slot (`takesShiftSlot`) and read no repositories (`supervisor.ts` ~2888 resolves `readRepos` only for `card`/`ba_task`). |
| Brief for a shift without a worktree | `runner-gateway/question-brief.ts` `buildQuestionShiftStart`, `questionAgentSpec`, `slimQuestionBrief` | Good model. A consultation has no card to build the brief from, so it needs its own small brief. |
| Read-only agent session | Chat turns: `apps/runner/src/chat/chat.ts` runs `startChat({ readOnly: true })`. `claude-policy.ts` `buildChatSettings(readOnly)` gives Read/Glob/Grep, `Bash(aom:*)` only, Edit only in scratch, git verbs denied, network limited to the IPC socket. @mentions (`chat/relay.ts` `sendChatStart`) also cut the agent spec on the server (`mentionToolsFor`, `writableGlobs: []`, `mayCommit: false`, no browser, no MCP). | The right enforcement pattern. The chat relay itself is in memory (`inflight` map, no queue, no structured outcome), so it cannot carry a durable consultation with limits. |
| Read-only checkout of a branch, with proof nothing changed | `supervisor.ts` `worktree.mode === 'readonly'`: `ensureReadOnlyCheckout`, then `takeRepoSnapshot(s, path, repo, '')`. After the shift: `readOnlyRepoViolations`, restore and quarantine (GWP-358). | Reuse as is, with the checkout path keyed by the consultation instead of the card. |
| Verbs a session may run | Runner: `CHAT_RPC` allowlist in `chat.ts`. Server: `runner-gateway/handlers.ts` (~2150) dispatches `shift.rpc` by method first and by `shift.kind` second. `ledger.search`, `playbook.run`, `ledger.retire`, `doc.file.begin`, `backlog.suggest` and others are answered before any kind check. | A consult shift needs its own allowlist at the TOP of that chain on both sides. Otherwise `ledger.retire`, `doc.file.begin` and others would get through. |
| Build capacity | `SHIFT_KINDS_OUTSIDE_LIMIT = ['chat','ceo']` (`packages/shared/src/protocol/runner.ts:1585`), used by the runner (`takesShiftSlot`, `capacityOf`), the server (`shift-limit.ts` SQL) and the Workstations page. The CEO kind already has "a slot of its own, one at a time". | Add `consult` there, plus its own small reserved cap. |
| Ada asking an agent | `ceo/actions.ts` `message` action: class `message.agent`, a one-way card comment capped by `maxMessagesPerAgentPerDay` (default 5). | Stays as it is (requirement 9). Consultation becomes the way Ada asks. |
| Audit log | The event store. `governance/audit-export.ts` exports user-actor events plus `SYSTEM_AUDIT_TYPES`. | Add the two consultation events to `SYSTEM_AUDIT_TYPES`. |
| Telling Ada | `ceo/wakes.ts` event-driven wakes (for example `devops_result`), `untrusted` flag, dedupe | Add a `consultation_result` wake. |
| Redaction | Server: `redactSecretShapes` (`packages/shared/src/security/redact-shapes.ts`). Runner: `redactSecrets` (`apps/runner/src/secrets/redact.ts`: registered secrets, then the same shapes). | Use both: runner before sending, server before storing. |
| Untrusted marking | `packages/shared/src/prompt/untrusted.ts` `renderUntrusted`, `renderOrgText`, `hasUntrustedBlock` | `renderOrgText` defuses marker lines, so an UNTRUSTED block pasted inside an ORG TEXT block would lose its marker. Untrusted parts must be stored as separate parts, not inline text. |
| Ledger read for the consultant | `queries/ledger.ts` `dedupMatches`, `ledgerSearchRpc` (handlers.ts) | Reuse `ledger.search` (read-only) as is. |

No consultation code exists yet. The ledger has no entry on consultations.

## 3. Options

**A. Consultation turns as chat turns** (`chat.start`, like @mentions). This reuses the read-only chat path and already runs outside the build limit. But the relay is in memory: no queue while a workstation is offline, no restart survival, no structured outcome, and no post-shift repository guard. Limits and permanent records would need a second state store beside the relay. Rejected.

**B. A new shift kind `consult`, dispatched by a `consultationPass`, with the read-only enforcement of chats and design checkouts.** Shifts give durable dispatch, `maxShiftMinutes`, stale-shift ending, cost booking, `shift.report` with server-side verbs, and the post-shift guard. The read-only profile comes from code that already exists (`buildChatSettings(true)`, the mention spec cut, read-only checkout plus snapshot). **Recommended.**

**C. Desk items routed to an agent (extend `question`).** That is the card-shift question flow, which the constraints keep for GWP-615. Question shifts also take a build slot and read no code. Rejected.

## 4. Design

### 4.1 Shared (`packages/shared/src/consultations/index.ts`, new; export from `index.ts`)

```ts
export const ConsultationOutcome = z.enum(['answer', 'decision', 'no_answer']);
export const ConsultationStatus = z.enum(['open', 'running', 'awaiting_asker', 'ended']);
export const ConsultationEndReason = z.enum([
  'answered', 'round_limit', 'time_limit', 'asker_ended', 'parent_ended', 'agent_gone', 'refused', 'no_answer',
]);
export const ConsultationSubject = z.object({
  orgId: Id, projectId: Id.optional(), cardId: Id.optional(), branch: z.string().max(200).optional(),
});
/** A turn is parts: org text, or outside text that stays untrusted through every hop. */
export const ConsultationPart = z.object({
  kind: z.enum(['text', 'untrusted']), label: z.string().max(200).optional(), text: z.string().max(20_000),
});
export const CONSULTATION_LIMIT_FIELDS = {
  maxRounds:          { min: 1, max: 10,  default: 3 },
  maxMinutes:         { min: 5, max: 120, default: 30 },
  maxDepth:           { min: 0, max: 3,   default: 1 },  // 0 = no nesting; 1 = one level below
  slotsPerWorkstation:{ min: 1, max: 3,   default: 1 },  // reserved, outside the build limit
  maxOpenPerOrg:      { min: 1, max: 20,  default: 4 },
} as const;
export const ConsultationLimitsSchema = ...;           // ints in range, defaults applied
export const CONSULT_SLOTS_HARD_MAX = 3;                // the runner's ceiling whatever the server sends
export const CONSULT_SHIFT_MAX_MINUTES = 15;            // one answering turn
export const CONSULT_RPC = ['consult.answer','consult.decide','consult.no_answer','consult.clarify',
  'consult.ask','consult.show','ledger.search','graph.query','graph.explain'] as const;
```

- `ShiftKind` (`events/shift.ts`): add `'consult'`. `ShiftKindName` (`prompt/lean.ts`) and the runner adapter `kind` union (`adapters/types.ts:180`): add `'consult'`.
- `SHIFT_KINDS_OUTSIDE_LIMIT` (`protocol/runner.ts:1585`): `['chat','ceo','consult']`. This one change takes consultations out of build capacity on the runner, the server SQL (`shift-limit.ts:119`) and the Workstations page. Update the comment in `api/workstations.ts:237`.
- `streamId.consultation(id)` in `ids.ts`.
- Events (`events/consultation.ts`, registered with the other `defineEvent` lists):
  - `ConsultationOpened {consultationId, askerKind:'ceo'|'agent', askerAgentId, askerShiftId?, answererAgentIds[], subject, question: ConsultationPart[], limits:{maxRounds, deadlineAt}, parentId?, depth}`
  - `ConsultationTurnRecorded {consultationId, turnId, round, authorAgentId, role:'asker'|'answerer', kind:'question'|'clarify'|'reply'|'answer'|'decision'|'no_answer', parts: ConsultationPart[], shiftId?}`
  - `ConsultationRefusalRecorded {consultationId, shiftId, rule:'rpc'|'tool'|'guard'|'nesting'|'limit', detail}`
  - `ConsultationEnded {consultationId, outcome, reason: ConsultationEndReason, detail?, summary?}`
  - The answering shift uses the normal `ShiftStarted` with `kind:'consult'` and a new optional `consultationId`.
- Protocol: `shift.start` gets an optional `consultation: {id, question: ConsultationPart[], turns: [...], subject, deadlineAt, roundsLeft, depth, maxDepth, slots}`. `shift.report` gets a `{kind:'consult', op:'answer'|'decision'|'no_answer'|'clarify', parts}` report variant (modelled on the `question` report variant in `aom-cli.ts:477`).

### 4.2 Server

**Migration** `apps/server/migrations/3070_consultations.sql` (take the next free number at build time):

```sql
CREATE TABLE consultations (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid REFERENCES projects(id), card_id uuid REFERENCES cards(id), branch text,
  asker_kind text NOT NULL, asker_agent_id uuid NOT NULL REFERENCES agents(id), asker_shift_id uuid,
  parent_id uuid REFERENCES consultations(id), depth int NOT NULL DEFAULT 0,
  status text NOT NULL, outcome text, end_reason text, end_detail text,
  max_rounds int NOT NULL, rounds_used int NOT NULL DEFAULT 0, deadline_at timestamptz NOT NULL,
  opened_at timestamptz NOT NULL, ended_at timestamptz, updated_at timestamptz NOT NULL,
  CHECK ((status = 'ended') = (outcome IS NOT NULL))          -- outcome required to close
);
CREATE TABLE consultation_answerers (consultation_id uuid REFERENCES consultations(id), agent_id uuid, position int,
  PRIMARY KEY (consultation_id, agent_id));
CREATE TABLE consultation_turns (id uuid PRIMARY KEY, consultation_id uuid NOT NULL REFERENCES consultations(id),
  round int NOT NULL, author_agent_id uuid NOT NULL, role text NOT NULL, kind text NOT NULL,
  parts jsonb NOT NULL, shift_id uuid, created_at timestamptz NOT NULL, event_seq bigint NOT NULL);
CREATE TABLE consultation_refusals (id bigserial PRIMARY KEY, consultation_id uuid NOT NULL REFERENCES consultations(id),
  shift_id uuid, rule text NOT NULL, detail text NOT NULL, created_at timestamptz NOT NULL);
ALTER TABLE shifts ADD COLUMN consultation_id uuid;
ALTER TABLE organizations ADD COLUMN consultation_limits jsonb;   -- null = defaults
-- indexes: (org_id, status), (project_id, opened_at), (card_id) WHERE status <> 'ended', (parent_id)
```

No row is ever deleted: the record is permanent. Rows are written only by the projection.

**Projection** `apps/server/src/projections/consultations.ts`, registered in `projections/index.ts`. It projects the four events and `ShiftStarted.consultationId` into `shifts.consultation_id`. A `ShiftEnded` of a consult shift with `guardViolations` writes one `consultation_refusals` row per violation (`rule:'guard'`).

**Commands** `apps/server/src/commands/consultations.ts` (new). This is the only writer and holds the state machine.
- `openConsultation(ctx, tx, input)`: checks and appends `ConsultationOpened`.
  - Every answerer is an active agent of the org.
  - The asker may see the subject. For Ada: the project belongs to her org. For an agent asker: the project is the asking shift's project or one its role reads (`readOrgRepos`). Follow `packages/shared/src/authz` / `authz/scope.ts projectRole` for people.
  - An open count below `maxOpenPerOrg`.
  - Nesting: when the asking shift is a consult shift, `parent = that shift's consultation`, `depth = parent.depth + 1`, refused when `depth > maxDepth` (and a `ConsultationRefusalRecorded {rule:'nesting'}` goes on the parent). `deadlineAt = min(now + maxMinutes, parent.deadline_at)`. `maxRounds = min(limits.maxRounds, parent.max_rounds - parent.rounds_used)`. Refused when either is used up. This is "inherits the remaining budget": a child can never outlive or out-talk its parent.
  - The question parts are redacted with `redactSecretShapes` and cleaned with `cleanUntrustedText`.
- `recordTurn`, `endConsultation(ctx, tx, id, outcome, reason, detail?)`. Ending is idempotent. It cascades `parent_ended` to open children and stops a running consult shift (`ShiftEnded 'stopped'` and a `shift.stop` to the runner).
- State machine:
  - `open` becomes `running` when the pass dispatches the shift.
  - The answerer's `answer`/`decision`/`no_answer` ends the consultation. `clarify` uses a round and moves it to `awaiting_asker`.
  - The asker's reply moves it back to `open` (a new round).
  - A shift that ends without a report uses a round (`rounds_used++`) and goes back to `open`. After 2 such misses it ends `no_answer`/`no_answer` (mirrors `MAX_ATTEMPTS`).
  - `rounds_used >= max_rounds` ends it `no_answer`/`round_limit`. `now >= deadline_at` ends it `no_answer`/`time_limit`.
  - With several answerers (the model allows it; GWP-615 uses it) a round asks them in `position` order. The first answer or decision ends it. 614 tests one answerer.

**Dispatcher** `apps/server/src/dispatcher/consultations.ts` `consultationPass(ctx, cooling, endpoints)`, modelled on `questionPass`:
1. Sweep. Every consultation past `deadline_at` ends `time_limit`. Every running consult shift past `CONSULT_SHIFT_MAX_MINUTES + slack` ends `lost`.
2. Each `open` consultation goes to its next answerer, with the same reachability checks as `questionPass`: agent active, workstation online and reconciled, `wsServesOrgSql`, `accountForAgent` (the subject project's account, else main), `agentCapBlocked`, the endpoint gate, project not paused (`projectPausedSql`; it waits and the deadline still runs), org not budget-paused (`budgetPausedSql`). At most one consult shift per agent at a time.
3. Capacity: per workstation, at most `slotsPerWorkstation` consult shifts with `status <> 'ended'`. Count them with `kind='consult'`, never with the build-limit SQL. It is **not** given the dispatcher's `full`/`workstationFull` and not wrapped in `counted(...)`. Hook it into `Dispatcher.pass` (dispatcher.ts ~453) as `await this.safely('consultation', () => consultationPass(this.ctx, cooling, endpoints), [])`.
4. Append `ShiftStarted {kind:'consult', consultationId}` in a `withAppendTx` with a `FOR UPDATE` re-check (as questionPass does), then `buildConsultShiftStart` and `sendShiftStartMessage(... withCommitAs ...)`.

**Brief** `apps/server/src/runner-gateway/consult-brief.ts` `buildConsultShiftStart(ctx, consultationId, shiftId)`, modelled on `buildQuestionShiftStart`:
- A minimal `ShiftBrief`: project (if any), the subject card's summary fields clipped as in `slimQuestionBrief` (if a card), standing orders, `ledger: []`, and the three best `dedupMatches` for the question text. `shift: {kind:'consult', stage:'consult', stageLabel:'Consultation', outcomes:[], maxShiftMinutes: min(CONSULT_SHIFT_MAX_MINUTES, minutes left)}`.
- The agent spec is cut as for a read-only mention (`chat/relay.ts` ~399), enforced in what is sent: `allowedTools: mentionToolsFor(tools,{work:false})` (read only), `writableGlobs: []`, `mayCommit: false`, `browser: false`, no MCP, no web, no delegation, no playbook grants. `readOrgRepos` is kept only when the role has it (the architect).
- `worktree: {mode:'readonly', remoteUrlNormalized, baseBranch: <subject branch | card branch | project working branch>, consultationId}`. No claim on any card.
- `readRepos` from `projectReadRepos` + `referenceReadRepos` (+ `orgReadRepos` for `readOrgRepos`) and `localReadRepos`, as the chat does. `shiftVaults` (read-only). `graphScopeFor`.
- `consultation` block (4.1) with every turn's parts and `slots` from the org limits.

**Reports and verbs** (server-side enforcement):
- `commands/shifts.ts` `applyShiftReport`: `if (shift.kind === 'consult') return applyConsultReport(...)`, next to the `question` branch. It accepts exactly one terminal op per shift. `answer`/`decision`/`no_answer` end the consultation. `clarify` records the turn and frees the shift.
- `runner-gateway/handlers.ts` `shift.rpc`: insert **immediately after the shift row is loaded, before `ledger.search`**:
  ```ts
  if (shift.kind === 'consult') return reply(...(await consultRpc(ctx, shift, msg.method, msg.params)));
  ```
  `consultRpc` allows only `CONSULT_RPC`. `ledger.search` reuses `ledgerSearchRpc`. `graph.*` stay read-only. `consult.ask` calls `openConsultation` with this shift as asker (nesting). `consult.show` reads one consultation the asker may see. Anything else returns `"<method> is not available in a consultation (read-only)"` and appends `ConsultationRefusalRecorded {rule:'rpc'}`.
- Card shifts get `consult.ask` and `consult.show` (explicit `--agent`; routing without a named agent is GWP-615). They are never a blocking desk item and never change the card's status (see 4.5).

**Ada** (`apps/server/src/ceo/actions13.ts`, new, registered in `ceo/registry.ts`; names in `CEO_ACTIONS`, `packages/shared/src/ceo/ipc.ts`):
- `consult`: `aom ceo act consult --agent <name|id> [--agent ...] --question "<text>" [--quote "<label>" --quote-file <path>] [--project KEY] [--card REF] [--branch NAME] [--rounds N] [--minutes N]`. Class `consult.agent` (add to the classes and labels in `ceo/policy.ts`, decided like `message.agent`). `--rounds`/`--minutes` can only lower the org limits. `prepare` resolves the agent, subject and visibility. `execute` calls `openConsultation`. The result has the consultation id.
- `consult-reply --id <id> (--text "<reply>" | --end "<why>")`: answers a `clarify`, or ends the consultation with `asker_ended`.
- `aom ceo consult show <id>` / `list` read-only (`ceo` rpc op), for Ada to follow up.
- `packages/shared/src/prompt/ceo.ts`: tell Ada that she asks an agent through `consult`, and that `message` is a one-way note on a card. The `message` action and its 5/day limit stay unchanged (requirement 9).

**Ada is told** (`ceo/wakes.ts`): a `ConsultationEnded` whose asker is Ada, or whose root asker is Ada, enqueues a wake `reason:'consultation_result'`. Urgency is `normal`. The subject is the consultation, deduped by id. `untrusted: true`, so the answer reaches her as data. A `round_limit`/`time_limit` end says so in `detail` (AC3).

**Audit**: add `'ConsultationOpened'` and `'ConsultationEnded'` to `SYSTEM_AUDIT_TYPES` in `governance/audit-export.ts`. Scope is `projectScope(org, project)` when there is a project, else `orgScope`, so visibility follows the existing scopes. Bodies stay in the turns table (turn events are content, like `ThreadMessagePosted`, and stay out of the export). Search and reading in the UI are GWP-617. 614 ships a read query `apps/server/src/queries/consultations.ts consultationById(ctx, viewer, id)` with an org/project visibility check, used by the Ada verb and the tests.

**Org limits**: `organizations.consultation_limits` read through `consultationLimits(pool, orgId)` (defaults when null). Setting them goes on the existing org settings route as an owner/admin-only PATCH `/api/org/consultation-limits`, validated with `ConsultationLimitsSchema`. A web form is optional for 614; the API and defaults are enough for the AC.

### 4.3 Runner

- **Capacity** (`shifts/supervisor.ts handleStart` ~1515). `consult` no longer takes a build slot (via `SHIFT_KINDS_OUTSIDE_LIMIT`). Add a branch next to the CEO one: refuse `busy` when the running consult shifts are `>= min(msg.consultation.slots, CONSULT_SLOTS_HARD_MAX)`. `capacityOf`/`busyDetail` need no change. The disk hold is skipped automatically (it only applies to slot-taking kinds).
- **Checkout**. Treat `kind === 'consult'` like the existing `worktree.mode === 'readonly'` branch (~2488). The path becomes `join(paths.worktrees, 'consult-' + id.slice(0,8))` instead of the card-ref `-design` path. Use `ensureReadOnlyCheckout`, then `takeRepoSnapshot(s, path, repo, '')`, quarantine on failure, and remove the checkout at the end. Card branches are local to the runner that built them. When the subject branch is missing in this clone, check out the working branch and put one line in the instructions saying so (do not fail).
- **No commits**. Add `msg.kind === 'consult'` to the `commits` test at ~2347, so a missing commit identity does not refuse the shift.
- **Read folders**: resolve `msg.readRepos`/`localReadRepos` for `consult` as for `card` (~2888), plus `folderRepos` for `readOrgRepos`. Render them with `renderReadableFolders`. Add `consult` to `shiftVaultsOf` (~1291).
- **Session policy**: Claude Code uses `buildChatSettings(true, [], ctx{cwd: checkout, readDirs}, paths)`: Read/Glob/Grep, `Bash(aom:*)` only, Edit only in scratch, git push/commit/branch verbs denied, network = IPC only. Other runtimes use the same read-only profile their `startChat({readOnly:true})` path builds. A runtime whose adapter has no enforced read-only profile refuses the shift with the GWP-449 `guaranteeRefusal` (fail closed, rejection code `internal`). Short shift: add `consult` to `shortShift` (~3219).
- **IPC allowlist** (the supervisor's rpc handler for the shift token). For `kind === 'consult'`, only `CONSULT_RPC` is forwarded. Anything else gets `{ok:false, error:'<method> is not available in a consultation (read-only)'}` and an `rpc` refusal is sent to the server (`consult.refusal`). The server records it even if the runner did not (defence in depth, 4.2).
- **Tool refusals**: when the Claude stream's `result` event carries `permission_denials`, the parser (`claude-stream-parser.ts`) exposes them. For a consult shift each denied Edit/Write/Bash is sent as a `tool` refusal. Check the field name against the pinned Claude Code version. If it is not there, AC2 for file writes rests on the guard and the post-shift check below, which already record refusals.
- **Post-shift guard**: `readOnlyRepoViolations` (already run for read-only checkouts) plus `git status --porcelain` of the checkout. Every violation goes in `ShiftEnded.guardViolations`, which the projection writes as `guard` refusals. The restore and quarantine of GWP-358 apply.
- **aom CLI** (`apps/runner/src/aom/aom-cli.ts`): `aom consult answer|decide --text "<...>"`, `aom consult no-answer --reason "<...>"`, `aom consult clarify --text "<...>"` (terminal reports, like `answer` for question shifts). `aom consult ask --agent <name> --question "<...>" [--wait 5m]` and `aom consult show <id>` (rpc), with `--wait` built like `questionWait` (line ~191) and capped by the shift's remaining time. In a card shift, an answer not ready in time returns `pending` and the shift carries on; it never parks. Answer texts go through `redactSecrets` before sending.
- **Prompt**: a consult role note in `packages/shared/src/prompt/lean.ts` for `ShiftKindName 'consult'`. It says: you are giving advice only, nothing can be changed, propose a card or a DevOps request in your answer when a change is needed, and end with one of the four verbs. Turns are rendered with `renderOrgText` for `text` parts and `renderUntrusted(label, text)` for `untrusted` parts, never by concatenating stored text into one block.

### 4.4 Untrusted text through every hop

Parts keep their kind from start to end:
- Ada's `--quote`/`--quote-file` produce `untrusted` parts.
- When a question text already contains a rendered `UNTRUSTED CONTENT (` block (`hasUntrustedBlock`), `openConsultation` cuts that block out into an `untrusted` part.
- A nested consultation copies the parent's `untrusted` parts unchanged.
- The answerer's own text is `text`.
- Ada's wake uses `untrusted: true`.

### 4.5 A card that waits for advice (AC6)

- A consultation opened from a card shift creates **no desk item and no blocker**. `cards.status` is never touched, and a hand-off is never refused because of a pending consultation.
- The brief of the card's next shift (`runner-gateway/brief.ts buildBrief`) gets a `consultations` list: id, question, status, and the outcome when ended. It carries the note "pending advice: work on what does not depend on it".
- When a card-subject consultation ends, a system thread message on the card names the outcome (body redacted, as ORG TEXT).
- A dependency on advice is never a reason for `Blocked`.

### 4.6 Advice only (AC9)

- No code path maps a consultation outcome to a command: the projection writes only the four consultation tables and `shifts.consultation_id`.
- Consultation events are appended with `agentActor`/`SYSTEM_ACTOR`, never `userActor`. Approval commands (`desk` resolve, `approve-step`, the involvement gates) check actor kind and the desk item, so a consultation cannot count as owner approval. Add a test that a `decision` naming an approval changes nothing.
- The answering spec is only ever narrowed from the role (4.2), never widened.
- `HARD_NEVER` and the CEO policy are untouched.

## 5. Files

| Area | Files |
|---|---|
| shared | `consultations/index.ts` (new), `events/consultation.ts` (new), `events/shift.ts`, `ids.ts`, `protocol/runner.ts` (`SHIFT_KINDS_OUTSIDE_LIMIT`, `shift.start.consultation`, `shift.report` consult variant), `prompt/lean.ts`, `prompt/ceo.ts`, `ceo/ipc.ts`, `ceo/policy.ts`, `api/workstations.ts` (comment), `index.ts` |
| server | `migrations/3070_consultations.sql`, `projections/consultations.ts` + `index.ts`, `commands/consultations.ts`, `commands/shifts.ts`, `dispatcher/consultations.ts`, `dispatcher/dispatcher.ts`, `runner-gateway/consult-brief.ts`, `runner-gateway/handlers.ts`, `runner-gateway/brief.ts` (card brief consultations list), `ceo/actions13.ts`, `ceo/registry.ts`, `ceo/wakes.ts`, `governance/audit-export.ts`, `queries/consultations.ts`, the org settings route |
| runner | `shifts/supervisor.ts`, `adapters/types.ts`, `adapters/claude-code.ts` (pick the chat read-only settings for `consult`), `adapters/claude-stream-parser.ts` (denials), `aom/aom-cli.ts`, `adapters/mock-agent.ts` (a consult branch for tests) |

## 6. Risks

- **Allowlist order** (handlers.ts). The consult branch must come before every method-first branch, or `ledger.retire`/`doc.file.begin`/`backlog.suggest` stay reachable. A table test sends every known rpc method from a consult shift and expects refusal for all outside `CONSULT_RPC`.
- **`SHIFT_KINDS_OUTSIDE_LIMIT` callers**: the runner slot count, the server SQL, the Workstations page. Check each. Without the reserved cap, consultations would be unbounded, so the cap check on both sides is required.
- **Card branches exist only on the building runner** (ledger 4c5a0994). A consult on another workstation sees the working branch. Say so in the brief.
- **Runtimes without a read-only profile refuse** (fail closed, as GWP-449 says).
- **Cost**: every consult shift is booked like a question shift (`ShiftEnded` usage). The round cap and the org cap bound the spend.
- **Size**: large (new event family, table, pass, shift kind, CLI, Ada actions). Recorded as risk large.

## 7. Acceptance criteria and tests

| AC | Design | Tests (builder) |
|---|---|---|
| 1 Ada asks an architect without a card; nothing changes | `consult` action, consult shift on a read-only checkout, cut spec | Server integration (fake runner): open, then dispatch, then `consult answer`. Snapshot of `cards`, `card_handoffs`, `agents`, `projects`, `organizations` (except `consultation_limits`) and settings before/after: equal. Runner: consult shift on a temp clone, refs and worktree identical (reuse the `readonly-roles` snapshot helpers). |
| 2 Write/push/mutating aom refused and recorded | runner + server allowlist, chat read-only policy, guard | Runner: `aom card update`, `aom outcome`, `ledger.retire` refused. Server: same methods via `shift.rpc` are refused and a `consultation_refusals` row exists. Guard: a file written into the checkout gives a `guard` refusal and is restored. |
| 3 Round/time limit, then no-answer + reason, Ada told | state machine, pass sweep, wake | Unit: rounds used up gives `round_limit`. Clock past the deadline gives `time_limit` and stops the running shift. A wake row `consultation_result` exists. |
| 4 Nested: inherits budget, depth cap | `openConsultation` nesting rules | Unit: the child's deadline and rounds equal the parent's remaining. `depth > maxDepth` is refused with a `nesting` refusal. Parent end cascades to the child. |
| 5 Starts with all build slots taken | outside limit + reserved slots | Dispatcher: workstation at `maxConcurrentShifts` card shifts, consultation dispatched. Runner: `handleStart` with the cap full accepts `consult`, rejects the second beyond `slots`. |
| 6 Card waiting for advice keeps working | 4.5 | Card shift `consult ask --wait` times out to `pending`, the card stays `claimed`, the next pass still claims it, no desk item. The answer appears in the next brief. |
| 7 Stored with all fields + audit | tables, events, `SYSTEM_AUDIT_TYPES` | Projection test of every column. A secret-shaped string in a turn is stored as `***`. The audit export contains Opened and Ended with the right scope. |
| 8 Untrusted stays marked | parts | An untrusted quote reaches the consult brief inside `renderUntrusted`. Nested copy keeps it. `hasUntrustedBlock` holds on the rendered prompt. |
| 9 No rights change | 4.6 | Before/after equality of `agents.permissions`, role scopes and workstation sandbox settings after a `decision` that asks for more rights. The spec sent is a subset of the role's. |

Run the full server and runner suites (question, brief, chat, supervisor, shift-limit tests) for regressions. Integration and E2E suites go to the tester.

## 8. Open points for the owner (design gate)

1. **GWP-587 gate**. The card says the build waits for GWP-587 (Card 71). GWP-587 is cancelled (stage spec, never built), so a dependency would never clear. No dependency is recorded. Recommendation: drop the gate. This design does not need GWP-587's code. If Card 71's intent moved to another card, name it and the dependency gets recorded.
2. **Defaults**: rounds 3, 30 minutes, depth 1, 1 reserved slot per workstation, 4 open per org. All can be changed per organization.
3. **Card shifts asking** (`aom consult ask --agent`) are in 614 because AC4 and AC6 need them. Routing without a named agent, group conversations and escalation stay in GWP-615.
