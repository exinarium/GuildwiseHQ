# A filled-in public form starts a journey or a workflow card

Design for owner card 261 (base `development`, checked at 136c834cd).

## 1. The question

Today a filled-in public form stores its answers and starts nothing. A journey starts only by hand
(`startInstance`) or through a signed inbound hook (`journeys/hooks/route.ts`), and only after that does a form-wait
step make a personal link and put a "send this link" task on the Desk. After **Make it live** in Describe an app the user
has a public link, but a visitor who fills it in does not start the journey.

The owner wants a per-form setting, **When someone fills in this form**, with three choices:

- Only keep the answers (today's behaviour)
- Start a journey
- Start a workflow (which makes a card)

It must start exactly once per submission, keep answer values off the server, keep and limit abuse, use the rights of the
member who set the link, and reuse the existing start, wait and offline paths.

**Size: large** (about 1,000 to 1,300 changed lines of product code plus about 900 of tests, across server, shared, web
and a migration). **The workflow part is small** once the journey part exists (one more branch in the same processor,
calling the existing `createCardIn`), so it stays in this card. Build order: journey first, then workflow, in separate
commits (section 9).

## 2. Findings in the code

| Area | What is there | What it means for this card |
|---|---|---|
| `public-forms/routes.ts` `POST …/submissions/:sid/complete` | One transaction moves `form_submissions` from `storing` to `complete` and appends `FormSubmitted` (plus `FormClientLinkUsed` for a personal link). A second call for the same `sid` returns `done()` without appending. | **This transaction is where exactly-once is anchored.** Whatever this feature does must be recorded inside it, and only there. |
| `POST …/submissions` (start) | `form_submissions.session_nonce` is unique, so a page session can start at most one submission (`409 session_used`). | A double click or a re-sent start cannot make a second submission. |
| Offline path (`public-forms/offline.ts`, `commands/forms-offline.ts`) | The firm's computer is offline: the visitor leaves an email (`form_offline_requests`, keyed by the **same page session nonce**, `checkSession`). When the computer is back, `sendOne` makes a single-use client link with `purpose='offline'` and `offline_request_id`, and the visitor submits through the **same complete route**. `origin_link_id` / `journey_wait_id` say whether the case came from a personal link or a form wait. | A late submission is an ordinary `FormSubmitted` on an `offline` link, so the existing route covers it. One page session can leave a failed submission (offline at the `complete` stage) **and** an offline request. A retry of the old submission plus the secure link would then give two completed submissions for one visitor. That is the "online and offline duplicate" the card mentions. |
| `form_client_links.purpose` | `client` (a personal link: a form wait or one made by hand), `offline` (the secure link). | Only the public link, or an offline secure link whose case came from the public link, may start anything. |
| `commands/journeys.ts` `startInstanceIn` | Starts an instance inside the caller's transaction: validation, record create or match, `JourneyInstanceStarted` and `JourneyStepEntered`, and an `after` hook for extra events. | This is the single start path. The hook route uses it with `startedBy: trigger.created_by`, `actor: SYSTEM_ACTOR` and an `after` that adds `JourneyStartedByHook`. Do the same. |
| First step entry | `startInstanceIn` only *enters* the first step. A wait step is set up later by `journeyTick` → `enterServerStep` → `EXECUTORS.wait` = `enterWaitStep`. For a form wait it calls `createClientLinkIn` and, with `send.via='desk'`, `linkDelivery` makes the Desk task `journeyWaitLink`. | Without a change, every run started from a form would put a "send the personal form link" task on the Desk. `enterWaitStep` must see that the run's start submission already fills this wait. |
| `journeys/waits.ts` `resolveFormWait` / `resolveAndAdvance` | `resolveFormWait` reads the link's `used_by_submission`, appends `JourneyRecordReferenceAdded{kind:'form_submission', ref: sid, label:'Form submission'}`, then `resolveAndAdvance(…,'form_submitted',{submissionId})`, which ends the wait, runs `endWaitSideEffects` and calls `advanceIn` (next step). | Reuse `resolveAndAdvance` for the filled first wait. The reference event is "the way a form wait does today". |
| `commands/cards.ts` `createCardIn` | Creates a card in a project and workflow as a given user (`loadVisibleProject` checks membership), with `origin`, `actor` and an optional `outside` mark (`card_untrusted`). The journey step uses it (`createStepCard`: `specify: true`, `origin:'journey'`, `SYSTEM_ACTOR`). | This is the workflow-card path. A new origin `form` is needed (enum and the `cards_origin_check` constraint). |
| Rights | Forms: Owner and Admins write (`requireOrg(…,{min:'admin'})`). Journeys: `assertAuthor` = `project.my_role === 'owner'` (the org Owner and Admins also get the owner role on projects). `enabledWorkflows(db, project)` lists the workflows that are on. `orgRoleOf` returns the active org role or null. | R8 = org role admin or owner **and** `my_role==='owner'` on the target project. The same check runs at submission time for the member who set the link (R7). |
| `delivery/notices.ts` | `raiseDeskNotice` and `upsertDeskNotice`: one open notice per `subjectKey`, updated in place. Both are project-scoped and use the pool, so they run after the commit. | One notice per form and cause, with the held count updated in place. |
| `public-forms/limits.ts` | In-memory token buckets per process (per IP, per form). | Kept unchanged. The new hourly limit is a **database count** (section 4.5): it must hold across processes and restarts, and it decides whether a row is *held*, which is persistent state. |
| `app-drafts.ts` `makeAppLive` | One transaction: create the form, publish it, create or validate the journey, set the draft `live`. | The link is set in the same transaction (R9). |
| Scheduler `triggers()` | Runs `sweepJourneys`, `journeyTick`, `sweepFormsOffline` and others; the notifier kicks it when new events arrive. | A `sweepFormStarts` slots in here as the safety net. |
| Projection rebuild | `PROJECTION_TABLES` plus `SAVED` operational tables (e.g. `form_offline_requests`, restored with `org_id IN (SELECT id FROM organizations)`). | The new setting table is a projection. The per-submission table is operational and must be added to `SAVED`. |
| Record names | `journey_records.display_name` is set at creation. There is no rename event. Cards have a title edit (`CardUpdated`). | A small `JourneyRecordRenamed` is needed for R4's rename. |
| Web | Form page **Share** tab: `PublishPanel`, `ClientLinksPanel`, `SubmissionsList`. Instance page `References` panel lists refs as plain text (no link). `JourneyDesigner` page. `describe-app/words.ts` (`makeLiveNote`, `liveSubline`). | Places for R1, R4 (link), R10 and R11. |

## 3. Options compared

### 3.1 Where the run or card is started

| Option | For | Against |
|---|---|---|
| **A. Inside the complete transaction** (call `startInstanceIn` right after `FormSubmitted`) | Atomic, no new table for pending work | Any start failure (journey invalid, rights, a bug) rolls back or fails the *visitor's* submission. The answers are already in storage, the row goes `failed`, the visitor is told to retry. Rights, limit and notice work would run on the public, unauthenticated request path. A "held" state needs a table anyway. |
| **B. Record a start row in the complete transaction; a processor starts it in its own transaction** (outbox) | The submission never fails because of a journey. Exactly-once comes from a unique key written in the `FormSubmitted` transaction. Held rows (limit, rights, off) are the same table. The owner can start them later. A crash between the two steps leaves a `pending` row that the sweep picks up. | One more table, and the start follows a moment after the submission. The processor is kicked right after the commit, so in practice this is milliseconds. |
| C. Derive starts later from `form_submissions` (sweep for completed submissions without a start) | No change in the complete route | Cannot tell which setting applied at submission time. A link set later would start runs for old submissions. Pruned submissions disappear. |

**Recommendation: B.**

### 3.2 How the first wait is filled without a Desk task

| Option | For | Against |
|---|---|---|
| Let the wait start normally, then resolve it at once | No change to `enterWaitStep` | It still makes a personal link **and** a `journeyWaitLink` Desk item (created, then closed): the Desk task the card forbids, plus a notification. |
| Append a `JourneyWaitStarted` by hand in the start code | Short | A second copy of the wait-entry code. Breaks "one path". |
| **`enterWaitStep` recognises a run whose start submission fills this wait** (first step, visit 1, same form) and starts the wait **without a link and without a Desk task**, marking the event with `submissionId`. `enterServerStep` then resolves it through `resolveAndAdvance`. | One path for the tick and for the start processor. The existing reference event and wait history. No Desk task. | A small change to the executor and to `enterServerStep`. |

**Recommendation: the third.** The processor calls `enterServerStepIn` in the start transaction, so a run started from the
leave form is already waiting at "Manager approves" when the transaction commits. If anything interrupts, the tick enters
the step later through the same code, with the same result.

### 3.3 The idempotency key

- `submission_id` alone is not enough: the "online plus offline" case is two submissions from one page session.
- **Key = the page session that produced the answers:** the submission's own `session_nonce` for a public submission,
  or the `session_nonce` of the offline request behind an `offline` link. A retried original submission and the
  secure-link submission then share one key. Stored hashed (`sha256('form-start|' + nonce)`).
- Plus a primary key on `submission_id`. Both are unique; the insert is `ON CONFLICT DO NOTHING` (no conflict target, so
  either constraint suppresses it), so the complete transaction can never fail on a duplicate.

## 4. Design

### 4.1 Data model (one migration, next free number, e.g. `3086_form_starts.sql`)

```sql
-- The setting "When someone fills in this form" (projection of FormStartTargetSet). No row = only keep the answers.
CREATE TABLE IF NOT EXISTS form_start_targets (
  form_id      uuid PRIMARY KEY,
  org_id       uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('journey','workflow')),
  journey_id   uuid NULL,
  project_id   uuid NOT NULL,          -- the journey's project, or the workflow's project
  workflow_key text NULL,
  card_type    text NULL,
  set_by       uuid NOT NULL,
  set_at       timestamptz NOT NULL,
  CHECK ((kind='journey' AND journey_id IS NOT NULL) OR (kind='workflow' AND workflow_key IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS form_start_targets_journey ON form_start_targets (journey_id) WHERE journey_id IS NOT NULL;

-- One row per public submission that should start something. OPERATIONAL (not a projection): ids, state and a
-- value-free name only; never an answer, file name, address or session nonce in clear.
CREATE TABLE IF NOT EXISTS form_starts (
  submission_id uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  form_id       uuid NOT NULL,
  form_version  int  NOT NULL,
  origin_key    text NOT NULL,                       -- sha256 of the page session nonce
  kind          text NOT NULL CHECK (kind IN ('journey','workflow')),
  journey_id    uuid NULL,
  project_id    uuid NOT NULL,
  workflow_key  text NULL,
  card_type     text NULL,
  set_by        uuid NOT NULL,                       -- snapshot of the setting at submission time
  status        text NOT NULL CHECK (status IN ('pending','started','held','discarded')),
  hold_cause    text NULL CHECK (hold_cause IN ('limit','setter_left','target_off','target_invalid','failed')),
  attempts      int  NOT NULL DEFAULT 0,
  seq           int  NULL,                           -- per-form running number, set when started
  instance_id   uuid NULL,
  record_id     uuid NULL,
  card_id       uuid NULL,
  released_by   uuid NULL,                           -- the owner started it by hand: the hourly limit does not apply
  submitted_at  timestamptz NOT NULL,
  started_at    timestamptz NULL,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  UNIQUE (form_id, origin_key),
  UNIQUE (form_id, seq)
);
CREATE INDEX IF NOT EXISTS form_starts_pending ON form_starts (created_at) WHERE status='pending';
CREATE INDEX IF NOT EXISTS form_starts_held ON form_starts (form_id) WHERE status='held';
CREATE INDEX IF NOT EXISTS form_starts_hour ON form_starts (form_id, started_at) WHERE status='started';
CREATE INDEX IF NOT EXISTS form_starts_instance ON form_starts (instance_id) WHERE instance_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS form_starts_card ON form_starts (card_id) WHERE card_id IS NOT NULL;

ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_origin_check;      -- copy the current list and add 'form'
ALTER TABLE cards ADD CONSTRAINT cards_origin_check CHECK (origin IN (…current list…, 'form'));
ALTER TABLE card_untrusted DROP CONSTRAINT IF EXISTS card_untrusted_source_check;
ALTER TABLE card_untrusted ADD CONSTRAINT card_untrusted_source_check CHECK (source IN ('webhook','api_key','public_form'));
```

- `form_start_targets` goes into `PROJECTION_TABLES` (`projections/index.ts`).
- `form_starts` goes into `SAVED` in `projections/rebuild.ts`, with
  `restoreWhere: 'org_id IN (SELECT id FROM organizations)'`, like `form_offline_requests`.
- **Trap:** no foreign keys from `form_starts` to projection tables (journeys, cards, records). A rebuild's
  `TRUNCATE … CASCADE` would empty it.
- Copy the current `cards_origin_check` list from the latest migration that sets it (`3045_post_merge_suite_bugs.sql`,
  then check later ones) and add `'form'`.
- The migration changes no existing row: existing forms have no target and behave as today.

### 4.2 Events (packages/shared/src/events)

| Event | Stream | Payload | Projection |
|---|---|---|---|
| `FormStartTargetSet` (new, `form.ts`) | `form-<id>` | `{ formId, orgId, target: {kind:'none'} \| {kind:'journey', journeyId, projectId} \| {kind:'workflow', projectId, workflowKey, cardType}, by }` | `public-forms.ts`: upsert `form_start_targets` (set_by = `by`, set_at = event time), or delete the row for `none` |
| `JourneyStartedByForm` (new, `journey-waits.ts` next to `JourneyStartedByHook`) | instance | `{ formId, submissionId, instanceId, recordId }` | Like `JourneyStartedByHook` (history note "Started by a form submission") |
| `JourneyRecordRenamed` (new, `journey.ts`) | record | `{ recordId, displayName (1..200), by }` | `UPDATE journey_records SET display_name, updated_at` |
| `JourneyWaitStarted` (changed) | instance | add optional `submissionId: Id` ("the submission that started the run fills this wait") | unchanged (the projection may ignore it) |
| `CardOrigin` enum | | add `'form'` ("Started by a public form submission") | |

No event carries an answer, a file name or the visitor's address. Only ids, the form title (written by an Admin) and the
value-free record name.

### 4.3 Server modules

**New: `apps/server/src/commands/form-starts.ts`** (setting, processor, held runs). **New:
`apps/server/src/routes/form-starts.ts`** (or add the routes to `public-forms-admin.ts`).

1. **`setFormStartTargetIn(ctx, tx, who, formId, input)`** and the `setFormStartTarget` wrapper.
   - The form must be in `who.orgId` and not archived.
   - `orgRoleOf(tx, who.userId, who.orgId)` must be `owner` or `admin` (403 `forbidden`).
   - **journey**: load the journey (`status='active'`, else 409 `journey_archived`); `loadVisibleProject(tx, who.userId,
     journey.project_id)` + `assertAuthor`; the project's `org_id` must equal the form's org (404 otherwise).
   - **workflow**: `loadVisibleProject(tx, who.userId, projectId)`, `my_role==='owner'` (403), `status==='active'`; the
     key must be in `enabledWorkflows(tx, project)` (409 `workflow_not_enabled`); `cardType` defaults to the workflow's
     first card type and must be one of its `cardTypes` (400 `invalid_card_type`), the same rule as `createStepCard`.
   - **none**: the same org-role check only. If a target exists, also apply the target-project owner check: only someone
     who could set it may remove it.
   - Changing away from a target is also checked against the *old* target's project, so a member cannot take over
     another owner's link.
   - Append `FormStartTargetSet` (`userActor`, `orgScope`).
   - Routes: `GET /api/forms/:id/start-target` (any member reads) and `PUT /api/forms/:id/start-target`
     (`requireOrg min:'admin'`, then the checks above, so a direct API call is refused the same way).

2. **`queueFormStartIn(tx, s)`**, called from the complete route **inside** the `withAppendTx` that appends
   `FormSubmitted`, right after that append:

   ```ts
   // routes.ts, inside the complete transaction, after ctx.store.append(events…)
   await queueFormStartIn(tx, {
     orgId: pub.orgId, formId: pub.formId, version: pub.version, submissionId: sid,
     linkId: row.link_id ?? null, sessionNonce: row.session_nonce, at: ctx.clock.now(),
   });
   ```

   ```ts
   export async function queueFormStartIn(tx: Tx, s: QueueInput): Promise<void> {
     let nonce: string | null = s.sessionNonce;            // the public link
     if (s.linkId) {
       const l = await one(tx, 'SELECT purpose, offline_request_id FROM form_client_links WHERE id=$1', [s.linkId]);
       if (l?.purpose !== 'offline' || !l.offline_request_id) return;   // a personal link never starts anything
       const r = await one(tx, 'SELECT session_nonce, origin_link_id, journey_wait_id FROM form_offline_requests WHERE id=$1', [l.offline_request_id]);
       if (!r || r.origin_link_id || r.journey_wait_id) return;         // an offline case of a personal link / a wait
       nonce = r.session_nonce;                                          // same page session as a retried original
     }
     const t = await one(tx, 'SELECT * FROM form_start_targets WHERE form_id=$1', [s.formId]);
     if (!t || !nonce) return;                                           // only keep the answers
     await tx.query(`INSERT INTO form_starts (…) VALUES (…,'pending',…) ON CONFLICT DO NOTHING`, […]);
   }
   ```

   After the transaction commits: `void processFormStart(ctx, sid).catch(log)` (no await, and never a failure for the
   visitor).

3. **`processFormStart(ctx, submissionId)`** and **`sweepFormStarts(ctx)`** (pending rows `ORDER BY created_at
   LIMIT 50`, each in its own transaction). Add `sweepFormStarts` to `scheduler.ts` `triggers()` **before**
   `sweepJourneys` / `journeyTick`. In one `withAppendTx`:

   ```text
   s = SELECT * FROM form_starts WHERE submission_id=$1 AND status='pending' FOR UPDATE SKIP LOCKED   → none: return
   SELECT pg_advisory_xact_lock(hashtext('form-start:' || s.form_id))     -- serialises seq + hourly count per form
   cause = await checkTarget(tx, s)                                       -- R7, at processing time
       setter: orgRoleOf(set_by, org) in (owner, admin) AND loadVisibleProject(set_by, project).my_role='owner'
               (notFound / not owner → 'setter_left')
       project.status='active' else 'target_off'
       journey: status='active' else 'target_off'; validationFor(...).errors.length → 'target_invalid'
       workflow: key in enabledWorkflows else 'target_off'; card type still valid else 'target_invalid'
   if cause → hold(cause); return {held: cause}
   if !s.released_by and count(started in the last hour for form, released_by IS NULL) >= limit → hold('limit')
   seq  = COALESCE(MAX(seq),0)+1 FROM form_starts WHERE form_id
   name = `${formTitle(form_versions[s.form_version]).slice(0,150)} #${seq} · ${submitted_at UTC YYYY-MM-DD}`
   journey:
     started = startInstanceIn(tx, ctx, { project, journey, def,
                 record: { create: { type: def.recordType, displayName: name } },
                 startedBy: s.set_by, actor: SYSTEM_ACTOR,
                 after: ({instanceId, recordId}) => [JourneyStartedByForm, JourneyRecordReferenceAdded{kind:'form_submission', ref: sid, label: 'Form submission'}] })
     UPDATE form_starts SET status='started', seq, instance_id, record_id, started_at   -- BEFORE entering the step
     first = def.steps[firstStepId]; if first.kind==='wait' && first.waitFor?.kind==='form' && first.waitFor.formId===s.form_id:
        await enterServerStepIn(ctx, tx, started.id, 1)    -- the same code the tick runs; fills and resolves the wait
   workflow:
     created = createCardIn(ctx, tx, { id: s.set_by }, { projectId, title: name, cardType, fields: {}, specify: true,
                 workflowKey }, { origin: 'form', actor: SYSTEM_ACTOR,
                 outside: { source: 'public_form', fields: [], title: true } })
     UPDATE form_starts SET status='started', seq, card_id, started_at
   ```

   - **hold(cause)** sets `status='held'`, `hold_cause`, `updated_at`. After the commit:
     `upsertDeskNotice({ orgId, projectId: s.project_id, subkind, subjectKey: 'form-start:<formId>:<cause>', title,
     body (count of held rows with that cause), data: { formId, cause, held } })`.
     There is one notice per form and cause, updated in place, never one per submission.
   - **Errors.** A `HttpError` thrown by `startInstanceIn` or `createCardIn` (a race after the checks) rolls back. In a
     second small transaction, hold the row with `target_invalid` (4xx) and raise the notice. Any other error leaves the
     row `pending` and increments `attempts`. After 5 attempts, hold it with `failed`. The sweep retries in between.
   - **`OutsideMark.source`** gains `'public_form'`. In `markOutside` and `runner-gateway/brief.ts` `cardUntrustedOf`,
     the label is `'Public form'`, so briefs render the card title in an untrusted block (R12, as for webhook and API-key
     text).
   - **`card_type` / `specify: true`**: the same as a journey step card. If the workflow needs fields that a title alone
     cannot fill, the card stays a draft for the owner to complete. That is expected; say so in the help text.

4. **Filling the first wait (in `journeys/enter.ts` and `journeys/waits.ts`, no second path)**
   - Split `enterServerStep(ctx, instanceId, visit)` into `withAppendTx` + **`enterServerStepIn(ctx, tx, instanceId,
     visit)`** (the body unchanged). The tick keeps calling `enterServerStep`.
   - In `enterWaitStep`, in the form branch, **before** the `if (!step.duration) return manualWait(...)` line (a form wait
     without a duration must still be filled), add:

     ```ts
     if (waitFor.kind === 'form' && waitFor.formId && run.visit === 1 && run.step_id === def.firstStepId) {
       const s = await one(tx, `SELECT submission_id FROM form_starts WHERE instance_id=$1 AND form_id=$2 AND status='started'`,
                           [inst.id, waitFor.formId]);
       if (s) return [ev(inst, { type: 'JourneyWaitStarted', payload: { ...base, kind: 'form',
                       ...(step.duration ? timing : {}), submissionId: s.submission_id } })];   // no link, no Desk task
     }
     ```

     Keep the existing `date` and `duration` branches where they are. Move only the `if (!step.duration)` check below
     this new block (or guard the block so that it runs first for `waitFor.kind==='form'`).
   - In `enterServerStepIn`, after `ctx.store.append(events)`: if an appended `JourneyWaitStarted` carries
     `submissionId`, load the wait row (`journey_waits` by id) and the locked instance and call
     `resolveAndAdvance(ctx, tx, inst, w, 'form_submitted', { submissionId })` with **no** pre-events. The reference was
     already added at the start, so there is exactly one reference. Export `resolveAndAdvance` (it is already exported)
     and use it as is.
   - The run then moves to step 2 (the leave example: "Manager approves"). `endWaitSideEffects` finds no link to revoke
     and no Desk item to close.
   - Later visits of the same form (the onboarding example's `s4` uses the same form) still make a personal link as
     today: the guard is visit 1 of the first step.

5. **Held runs, started later by the owner.** `POST /api/forms/:id/held-starts/start` and
   `POST /api/forms/:id/held-starts/discard`.
   - Rights: the same as setting the link, for the **current** target (`requireOrg min:'admin'` + project owner).
   - **start**: needs a current target (409 `no_target` otherwise). Every held row of the form gets the current target
     snapshot (kind, journey or workflow, `set_by` = the current link's setter), `status='pending'`, `hold_cause=NULL`,
     `released_by=who.userId`. Then `processFormStart` runs for each (bounded loop, at most 200 per call; the sweep takes
     the rest). Released rows skip the hourly limit but not the rights checks.
   - **discard**: `status='discarded'`. The answers stay in the firm's storage.
   - When no held row with a cause remains, `closeDeskNotice('form-start:<formId>:<cause>')`.

6. **Record rename (R4).** `PATCH /api/journey-records/:id` `{ displayName }` (1 to 200 characters, trimmed), with the
   same access as `addReference` (any member who can see the project). It appends `JourneyRecordRenamed`. Cards are
   renamed with the existing title edit.

7. **Make it live (R9).** In `makeAppLive`, inside the existing transaction, after the journey is created or validated:

   ```ts
   const jdef = made ? journey : (await loadDefinition(tx, d.journey_id, current)).
   const first = jdef.steps.find((s) => s.id === jdef.firstStepId);
   const startsJourney = first?.kind === 'wait' && first.waitFor?.kind === 'form' && first.waitFor.formId === d.form_id;
   if (startsJourney) await setFormStartTargetIn(ctx, tx, who, d.form_id, { kind: 'journey', journeyId: d.journey_id });
   ```

   - A failure rolls the whole go-live back, so no link is left behind.
   - `AppLiveResponse` gains `startsJourney: boolean`. For the already-live early return, read it from
     `form_start_targets`.

8. **Visibility (R10).**
   - `getJourney` adds `startedByForms: { formId, title }[]` (`form_start_targets` where `journey_id` matches, joined to
     the latest form title).
   - `GET /api/forms/:id/start-target` returns `FormStartDto`, which the Share tab shows.
   - `listSubmissions` adds `start?: { status, cause, instanceId, recordName, cardId, cardRef }` per submission (LEFT JOIN
     `form_starts`).
   - The card detail (`queries/cards.ts`) adds `formSubmission?: { formId, submissionId, formTitle }` from `form_starts`
     by `card_id`.
   - `recordDto` adds `formId` to `form_submission` references (LEFT JOIN `form_submissions`). The web needs it for the
     link.

### 4.4 Shared types (`packages/shared/src/forms/api.ts`, `api/app-draft.ts`, journeys DTOs)

```ts
export const FormStartTargetInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('journey'), journeyId: z.uuid() }),
  z.object({ kind: z.literal('workflow'), projectId: z.uuid(), workflowKey: z.string().min(1).max(100),
             cardType: z.string().min(1).max(60).optional() }),
]);
export const FormStartDtoSchema = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('journey'), journeyId: z.uuid(), journeyName: z.string(), projectId: z.uuid() }),
    z.object({ kind: z.literal('workflow'), projectId: z.uuid(), projectName: z.string(), workflowKey: z.string(),
               workflowName: z.string(), cardType: z.string() }),
  ]),
  setBy: z.object({ userId: z.uuid(), name: z.string() }).nullable(),
  setAt: z.string().nullable(),
  canChange: z.boolean(),                 // the caller passes R8 for the current target (and may set one)
  limitPerHour: z.number().int(),
  held: z.array(z.object({ cause: z.enum(['limit','setter_left','target_off','target_invalid','failed']), count: z.number().int() })),
});
```

Desk subkinds go in `packages/shared/src/testing/index.ts` `DESK_SUBKIND`: `formStartHeld: 'form_start_held'` (limit)
and `formStartRefused: 'form_start_refused'` (rights, off, invalid, failed). Both are `'notice'` in `desk/levels.ts`.

Config: `publicForms.startsPerFormPerHour` from `AOM_FORMS_STARTS_PER_FORM_PER_HOUR` (default 30), next to the existing
public-form limits in `config.ts`. Mention it in `docs/DEPLOY-OPERATOR.md` "Public forms and journey webhooks" (one line).

### 4.5 Limits (R6)

- The existing per-IP and per-form submission buckets stay exactly as they are. They run before any of this.
- The new limit is **runs or cards started per form in the last 60 minutes**, counted in the database under the per-form
  advisory lock: `count(*) WHERE form_id=$1 AND status='started' AND released_by IS NULL AND started_at > now()-1h`.
  This makes it exact across server processes and restarts.
- Over the limit the row is `held`/`limit`: the answers are kept and nothing is started. There is one
  `form-start:<formId>:limit` notice, updated with the count, and the owner starts or discards the held rows from the
  Share tab.

### 4.6 Web

- **New `apps/web/src/components/forms/FormStartPanel.tsx`** on the Share tab, between `PublishPanel` and
  `ClientLinksPanel`.
  - Heading: "When someone fills in this form".
  - A radio group: **Only keep the answers** / **Start a journey** (a journey picker from `useJourneys()`, active
    journeys only) / **Start a workflow** (a project picker limited to projects where the user is owner, then a picker
    of that project's enabled workflows, then a card type when there is more than one).
  - A Save button and the text "Set by <name> on <date>".
  - Read-only text when `canChange` is false. The server enforces the rights anyway.
  - Below it, when `held` is not empty: "N submissions are waiting (reason)" with **Start them now** and **Discard**.
  - Queries and mutations go in `apps/web/src/api/queries/public-forms.ts`.
- **`SubmissionsList`**: give each item `id="submission-<id>"`, and show the start state ("Started: <record name>"
  linking to the run, "Card <ref>", "Waiting: <reason>").
- **`JourneyInstance.tsx` References**: a `form_submission` reference with a `formId` links to
  `/forms/<formId>?tab=share#submission-<ref>`. The Share tab must open from `?tab=share`; check how `tab` is chosen in
  `FormBuilderPage` and add the query parameter if it is missing. The record name gets a small **Rename** action
  (inline input, `PATCH`).
- **Card page**: a line "From a form submission: <form title>" with the same link, when `formSubmission` is present.
- **`JourneyDesigner.tsx`**: a line "Started when someone fills in <form title>" (link to the form) when
  `startedByForms` is not empty.
- **Describe an app** (`describe-app/words.ts`, `DescribeApp.tsx`):
  - With `startsJourney`, `liveSubline` becomes "The form is published. Everyone who fills it in starts the journey."
  - `makeLiveNote` becomes "Make it live publishes the form and gives you a link people can open. When the journey starts
    with this form, everyone who fills it in starts the journey."
  - Without `startsJourney`, keep today's text.
- **Words (R11)**:
  - `apps/web/src/help/pageHelp.ts`: the Describe an app, forms (Share tab) and journeys entries.
  - `packages/shared/src/release/user-guide.ts`: forms and journeys sections. Cover the setting, exactly once, the
    hourly limit and held submissions, the rights of the member who set it, and that a personal link never starts a run.
  - Plain words: no "agent", no internal names.

### 4.7 R12, form text is data

- Answers never leave the complete route. The new code reads only ids, the published form title and timestamps.
- The record name and card title are built from the form title (written by an Admin), a number and a date.
- The workflow card is marked `card_untrusted` (`public_form`, title), so every brief shows its title inside an untrusted
  block.
- Desk notices contain the form title, counts and causes only.
- A server test (section 7, test 12) puts a unique marker in every answer and asserts that the marker appears nowhere in
  `events`, `form_starts`, `journey_records`, `cards` or `desk_items`.

## 5. Acceptance criteria mapped to the design

| AC | Where |
|---|---|
| Setting with three choices; existing forms show "Only keep the answers" | `FormStartPanel`, `FormStartTargetSet`, `form_start_targets` (no row = keep answers); the migration adds no rows |
| One public submission → one run; first wait for the same form is resolved and has no Desk send-link task | `queueFormStartIn` in the complete transaction, `processFormStart` → `startInstanceIn` → `enterServerStepIn` → `enterWaitStep` (filled, no link, no Desk) → `resolveAndAdvance` |
| Start a workflow → one card | the `processFormStart` workflow branch → `createCardIn(origin 'form')` |
| Reference with a link; value-free name; no answers stored | `JourneyRecordReferenceAdded{form_submission}` + `recordDto.formId` + web link; card `formSubmission`; name = title #seq · date; section 4.7 |
| Browser retry → one | complete route claims once (existing); `form_starts` PK `submission_id`, `ON CONFLICT DO NOTHING`; `FOR UPDATE SKIP LOCKED` + `status='pending'` in the processor |
| Late offline submission → one; not again online | the `offline` link maps to the offline request's session nonce = `origin_key`; `UNIQUE(form_id, origin_key)` |
| A personal link never starts a run | `queueFormStartIn` returns for `purpose='client'` and for offline cases with `origin_link_id` or `journey_wait_id` |
| Existing limits plus the hourly limit, answers kept, one notice, start later | section 4.5; `held-starts/start` and `discard` |
| Rights of the setter at submission; left / off / invalid → nothing started, one notice | `checkTarget` in `processFormStart`; `upsertDeskNotice` per cause |
| Only a form writer who owns the target project can set it, also through the API | `setFormStartTargetIn` checks (server); the UI only hides the control |
| Make it live sets the link in the same transaction; the live page says so | `makeAppLive` → `setFormStartTargetIn` in its transaction; `startsJourney` + words |
| Journey page shows the form; form page shows the target | `getJourney.startedByForms`; `FormStartPanel` |
| Live page, help, user guide | section 4.6, words |
| Form text never reaches an agent as instructions | section 4.7 |
| Single start path | only `startInstanceIn`, `enterServerStepIn` (the tick's code) and `resolveAndAdvance`; cards only through `createCardIn` |
| Size and split stated | section 1: large; the workflow part stays in this card, built after the journey part |

## 6. Risks and traps

1. **The complete transaction must never fail because of this feature.** `queueFormStartIn` does reads and one
   `INSERT … ON CONFLICT DO NOTHING` only. No start, rights or notice work runs in it.
2. **Order in the processor:** set `form_starts.instance_id` **before** `enterServerStepIn`, or `enterWaitStep` will not
   see the start submission and will make a link and a Desk task.
3. **`if (!step.duration) return manualWait(...)`** comes before the form branch today. The filled-form check must run
   before it.
4. **Lock order:** row `FOR UPDATE SKIP LOCKED`, then the per-form advisory lock, then `startInstanceIn` (which locks
   records and instances). Keep this order everywhere: the processor and held-starts/start.
5. **Rebuild:** `form_starts` must be in `SAVED`, with no foreign key to projection tables. `form_start_targets` must be
   in `PROJECTION_TABLES`.
6. **Notices** use the pool after the commit. A notice could be raised while a parallel release closes it. Acceptable:
   the next hold updates it again.
7. **`specify: true`** may leave a workflow card as a draft when its workflow needs more than a title. This is the same
   behaviour as a journey step card; the help text says so.
8. **Overlap with GWP-892** (same group, the Make it live flow, `DescribeApp.tsx`, `words.ts`, `app-drafts.ts`). This
   card is recorded as depending on GWP-892 so that it builds on top of it. Re-read `makeAppLive` after that merge.
9. **Observation, outside this card:** the inbound hook route starts runs as `trigger.created_by` without checking at
   call time that this member is still in the project. A later step card refuses (`not_member`), but the run itself
   starts. Suggested to the backlog, not changed here.

## 7. Tests

**Server** (DB tests next to the existing public-form and journey tests; the builder runs only the unit and DB suites):

1. No target (default, and a form that existed before): complete → `FormSubmitted`, no `form_starts` row, no instance.
2. Journey whose first step waits for the same form: one submission → one instance, wait `resolved` with `reason
   form_submitted` and `submissionId`, no `journeyWaitLink` Desk item, no client link created, instance at step 2. One
   `form_submission` reference.
3. Journey whose first step is not that form wait: one instance at step 1, reference present; the tick enters the step
   as usual (a different form → a link and a Desk task as today).
4. Workflow: one card, `origin='form'`, title `<form title> #1 · <date>`, `card_untrusted` `public_form`/title, the
   card detail has `formSubmission`.
5. Idempotency: complete posted twice (sequentially and concurrently) → one row, one run. `processFormStart` twice
   concurrently, and the sweep plus the kick → one run.
6. Offline: secure-link submission (offline case from the public link) → one run. The same page session's original
   failed submission later completed online, plus the secure-link submission → one run. An offline case from a personal
   link or a wait → no `form_starts` row; the wait resolves as today.
7. A personal link from a form wait, filled in → wait resolved, no new instance. A personal link made by hand → nothing
   started.
8. Limit (`startsPerFormPerHour=2`): third submission held/`limit`, one notice (count updated on the fourth, still one
   item). `held-starts/start` starts them past the limit; the notice closes. Discard works.
9. Rights and off at submission time: setter removed from the org or project, org role lowered to member, journey
   archived, journey invalid, workflow disabled, project archived → held with the right cause, nothing started, one
   notice per cause for many submissions. Release after the link is set by someone else starts them with the new
   setter's rights.
10. Authorisation: `PUT start-target` as a member (not admin) → 403. As an admin who is not owner of the target project
    → 403. Another org's journey → 404. A disabled workflow → 409. Changing someone else's target without owning its
    project → 403. Held start or discard without rights → 403.
11. Make it live: the leave draft → `form_start_targets` row in the same transaction. Force a failure after the link
    (e.g. the journey made invalid) → no row, draft not live. A journey whose first step is not the form → no row,
    `startsJourney:false`.
12. No answer values: marker answers never appear in `events`, `form_starts`, `journey_records`, `cards`, `desk_items`.
13. Rename: `PATCH journey-records/:id` updates `display_name`; validation 1 to 200 characters; a non-member gets 404.
14. Rebuild: a projection rebuild keeps `form_starts` and rebuilds `form_start_targets`.

**Web unit tests:**

- `FormStartPanel`: the three choices, the pickers, save, read-only without `canChange`, held actions.
- `JourneyDesigner` shows the starting form.
- `SubmissionsList` shows the start state.
- The References link and the Rename action.
- The Describe an app live text, with and without `startsJourney`.

**E2E (the tester, a new spec under `e2e/`; no existing spec changes):**

- A public visitor fills in the leave example's link after Make it live; a run waits at "Manager approves" with no Desk
  send-link task.
- Double submission → one run.
- Late submission after offline → one run.
- Hourly limit (env `AOM_FORMS_STARTS_PER_FORM_PER_HOUR` low) → Desk notice, answers kept, Start them now.
- Setter removed → notice, nothing started.
- The workflow choice makes one card.

## 8. What is not changed

- The visitor's pages and messages.
- The existing submission limits.
- The hook route.
- Personal links (they never start a run).
- `docs/DEPLOY-OPERATOR.md` beyond one line for the new environment variable.

## 9. Build order

1. Migration, events, projections, rebuild lists.
2. The setting (commands, routes, rights) with tests 10 and 14.
3. `queueFormStartIn` + processor (journey) + `enterServerStepIn` / filled wait, with tests 1, 2, 3, 5, 6, 7, 12.
4. Limit, rights, held and notices, with tests 8 and 9.
5. Make it live, with test 11.
6. The workflow branch, with test 4.
7. Rename, with test 13.
8. Web, words, help, guide, and the web tests.

Commit after each step.
