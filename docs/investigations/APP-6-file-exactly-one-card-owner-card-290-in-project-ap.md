# Journey step "Send a message": one e-mail to the person who filled in the starting form

Design for owner card 290 (base `development`, checked at 0cc58a535). Size: **large** (about 1,400 to 1,800 changed lines
of product code plus about 1,000 of tests, across shared, server, web, one migration and the docs).

## 1. The question

A run that a public form started (GWP-893, `commands/form-starts.ts`) cannot write to the person who filled in the form:
no step sends mail outside the organization and the run holds no address. The owner wants a generic step **Send a
message**: a subject, a text with placeholders from answers the owner picked, at most one fixed https link, sent to the
address from one e-mail field of the starting form, either after a person reads it (default) or by itself. It must be
limited, never sent twice, safe against header and link injection, and it must keep personal data out of logs, events,
notifications and Desk titles.

## 2. Findings in the code

| Area | What is there | What it means |
|---|---|---|
| Form answers | `public-forms/routes.ts` complete route holds `body.data.answers` in memory only. It writes them to the firm's storage (answers JSON/HTML through the runner) and then, in one transaction, appends `FormSubmitted` (references only) and calls `queueFormStartIn`. The server keeps no answer. | **The only moment the server can read the address and the placeholder answers is the complete route.** They must be captured there (encrypted), or read back from the firm's storage through the runner at send time (slow, needs the computer online). |
| `commands/form-starts.ts` | `queueFormStartIn(tx, …)` inserts a `form_starts` row (`pending`) in the complete transaction; `processFormStart` starts the run with `startInstanceIn` in its own transaction; held rows (`limit`, `setter_left`, …) start later or are discarded. `form_starts` is an operational table (in `SAVED` of `projections/rebuild.ts`). | The snapshot goes on `form_starts` (encrypted) and moves to the run in `processFormStart`, in the transaction that creates the run. |
| Precedent for a stored visitor address | `public-forms/offline.ts` keeps the visitor's e-mail as `email_enc = encryptFor(ctx, OFFLINE_EMAIL_PURPOSE, id, email)` and clears it when the case closes (`commands/forms-offline.ts closeCase`); `showOfflineEmail` decrypts on request and never puts it in a Desk item. | Same pattern: `encryptFor` with a purpose and the row id as AAD, cleared in the closing transaction. |
| `auth/secrets.ts` | `encryptFor(ctx, purpose, aad, plain)` / `decryptFor`: AES-256-GCM, key derived from `AOM_SECRET_KEY` (or the DB key) and the purpose, AAD authenticated. | A ciphertext copied to another run does not open (AAD = instance id): a defence against "wrong address". |
| Step model | `packages/shared/src/journeys/schema.ts`: `JourneyStepSchema` is a discriminated union on `kind` (`workflow`, `wait`, `gate`, `webhook_call`, `pr_review`); step schemas in `steps-wait.ts`; rules in `steps-validate.ts` (`allowedOn`, `serverStepCycle`); `validateJourney` errors block **starting** a run ("Saving is allowed with errors (a draft); starting an instance needs none"). | A new union member `send_message`. Hard input rules (link, placeholders, no recipient key) are zod refusals at save; "cannot go live" rules are validation errors. |
| Go-live | `commands/journeys.ts validationFor(db, project, def)` is the single gate: `startInstanceIn` (manual, hook and form starts) refuses with `journey_invalid`; `processFormStart` holds with `target_invalid`; `makeAppLive` refuses; the designer shows `validation.errors` by `stepId`. | The mail and reply-address checks go into `validationFor` as validation errors on the step: they block every start path and show on the step in the designer. |
| Server steps | `journeys/executors.ts EXECUTORS` (wait, gate, webhook_call, pr_review); `journeys/enter.ts enterServerStepIn` enters a step that has no row yet (it checks `journey_waits`, `journey_webhook_calls`, `pr_review_step_waits`); `journeys/tick.ts` has the same NOT EXISTS list and then runs `callDue` etc. `webhook-calls.ts` is the closest analogue (a row, a due sender, attempts, `advanceIn(…,'done')` / `advanceIn(…,'cancelled',null,'failed')`). | New executor + new row table, **added to both "has a row" lists** (trap: otherwise the tick enters the step again). |
| Gate / Desk | `journeys/gates.ts` uses `deskQuestion` (QuestionRaised, addressee, ids-only `data`) and `resolveJourneyApprover` / `mayDecideGate` (`approvers.ts`). Web: `components/JourneyDeskItem.tsx` renders journey subkinds. | Review mode = a gate-like Desk question whose body is fetched from a preview endpoint; nothing personal in the Desk event. |
| Desk notices | `delivery/notices.ts raiseDeskNotice / upsertDeskNotice / closeDeskNotice` keyed by `subject_key` (one **open** item per key). | For "exactly one item per limit and window" a dismissed item must not be raised again in the same window: claim the key in a table first (section 5.6). |
| Mailer | `mail/mailer.ts createMailer(...).send(msg): Promise<void>`; From always `AOM_MAIL_FROM`'s address, a display name may be chosen; `sensitive` turns SendGrid tracking off; errors logged with kind, count, `smtpCode`, **`smtpReply` (clipped raw SMTP text)**. `withSimulationPrefix` wraps it. Test transport `test/helpers/mail-transport.ts captureTransport()` keeps the raw MIME. | `send` returns no SMTP result: add an optional receipt method. **Existing leak:** a relay reply such as `550 5.1.1 <jane@x.com>: Recipient address rejected` is logged as `smtpReply`; redact addresses there. |
| Mail layout | `mail/layout.ts brandedMail` adds the product logo, "Guildwise HQ" and three footer links (site, privacy, terms). `mail-reply.ts revealedMarkers` refuses mail to outside people that names Guildwise, AI or agents. | A journey message cannot use `brandedMail` (it would carry more than one link and the product name). New plain layout. Reuse `revealedMarkers` on the owner's text. |
| Mail configured | `config.ts`: `AOM_SMTP_URL` defaults to `smtp://127.0.0.1:1025`, `AOM_MAIL_FROM` defaults to `Guildwise HQ <noreply@aom.local>`; `configWarnings` already warns when From has no address. There is no "mail is set up" flag. The e2e setup sets `AOM_SMTP_URL` explicitly (Mailpit). | New derived flag `outboundMail.ready` = `AOM_SMTP_URL` set explicitly **and** `AOM_MAIL_FROM` has an address **and** the operator switch `AOM_JOURNEY_MAIL` is not `false`. |
| Run end | Instance statuses: `running`, `waiting`, `stuck`, `completed`, `cancelled`. Ends: `advanceIn` appends `JourneyInstanceCompleted`; `cancelInstanceIn` appends `JourneyInstanceCancelled` with reason `user`, `wait_timeout`, `gate_timeout`, `escalation`. A failed step without a handoff leaves the run `stuck` (it can still be continued or cancelled). Projections run inside the append transaction (`pg-event-store.ts`). | Delete the address in the projector of both end events (atomic, one place). "Expired" = cancelled by `wait_timeout` / `gate_timeout`. "Failed" = stuck: the sweep deletes the address after 30 days stuck (section 5.2). |
| AI drafts | `app-draft/check.ts` sanitises AI-made journeys: refuses `pr_review`, clears webhook headers, credentials and URLs the user did not type. | Refuse `send_message` in an AI draft (the owner adds it in the designer): no AI output sets a link, a field or a mode. |
| Outside reply path | `mail-reply.ts` already mails outside people as the organization with a per-org hourly cap (30). | Same tone and rules; separate counters (different table). |

APP-5 (owner card 289, same group) adds a submission-read step to the same union and touches `forms/public.ts`. There
is no code dependency: this card does not need APP-5 merged. Both add a member to `JourneyStepSchema`, `allowedOn`,
`kindOf`, the `JourneyStepEntered.kind` enum and the web step lists; the builder works APP-5 first in the same session,
so the second one merges the one-line additions. **No block recorded.**

## 3. Options compared

### 3.1 Where the address and the placeholder answers come from

| Option | For | Against |
|---|---|---|
| **A. Snapshot in the complete route**: the e-mail field and the picked answers of the target journey's send steps, encrypted on `form_starts`, moved to the run when it starts, deleted when the run ends | Works with the firm's computer offline; one small encrypted blob; the card asks for the address "copied to the run"; data minimised to the fields a step uses | The journey version at submission decides the fields; a held start released after the journey changed may lack a field (the step then fails with a clear reason) |
| B. Read the answers JSON from the firm's storage through the runner at send time | No copy of answers on the server | Sending depends on the computer being online; a runner round trip per message; the address would still have to be on the run (card) |
| C. Snapshot all answers | Simple | Stores far more personal data than needed |

**Recommendation: A.**

### 3.2 Exactly once against at most once

SMTP has no idempotency: a crash after the relay accepted the DATA and before our commit cannot be told apart from a
crash before. The card forbids a second send, so the design is **at most once per idempotency key**: the message row is
claimed (`sending`, committed) **before** SMTP; a row found in `sending` after a restart is never sent again, it becomes
`unknown` and a person is told. Transport failures that certainly happened before the message was handed over are
retried under the same key and the same `Message-ID`.

### 3.3 Review mode: what the Desk item holds

| Option | For | Against |
|---|---|---|
| Put the rendered text in the Desk event | Simple | The event store keeps it for ever; Desk items feed notifications. Violates the personal-data rule |
| **Desk item with ids only; the web fetches the rendered preview from an authorised endpoint; approval carries the preview's hash** | Nothing personal in events or notifications; what the person read is what is sent (hash check) | One more endpoint |

**Recommendation: the second.**

### 3.4 Limits

Database counts under a per-organization advisory lock (like GWP-893's hourly form-start limit), not the in-memory
token buckets of `public-forms/limits.ts`: they must hold across processes and restarts and they decide persistent
state (held messages). Fixed windows (clock hour, UTC day) so "one Desk item per limit and window" is well defined.

## 4. Threats and defences (requirement 8)

### T1. Using Guildwise to send unwanted mail (spam, relay abuse)

The attack: a stranger fills in a public form with a victim's address (and text in a name field), so the firm's
journey mails the victim; or a tenant on the hosted server builds a journey to mail many people.

- **Recipient only from the starting form's e-mail answer**, one address, no free-text recipient, no CC/BCC, no list.
  A journey started by hand or by a webhook has no address: the step fails with "no e-mail address on this run".
- **Review first is the default**: a person reads the finished text before anything goes out.
- **Limits** (section 5.6): per run 5, per journey 20 per clock hour, per organization 100 per UTC day, plus an optional
  server-wide cap for the hosted operator (`AOM_JOURNEY_MAIL_SERVER_PER_HOUR`, default 0 = off). Over a limit nothing is
  sent and one Desk item is raised per limit and window.
- The form's existing abuse guards stay in front: proof of work, per-IP and per-form submission buckets, and GWP-893's
  form-start hourly limit (`AOM_FORMS_STARTS_PER_FORM_PER_HOUR`, default 30).
- **Content is the owner's**: subject and body are written by the owner in the designer; answers only fill picked
  placeholders, each cut to 200 characters; no attachments; the owner's text may not name Guildwise, AI or agents
  (`revealedMarkers`, the rule of `mail-reply.ts`).
- **Operator switch** `AOM_JOURNEY_MAIL=false` turns the step off on a server (the designer then says mail is not set
  up, and running steps fail with a clear reason, section 5.5).
- No open relay: the server only talks to its configured relay; From is always `AOM_MAIL_FROM`'s address (enforced in
  `createMailer`); the organization only picks the display name (its own name) and a **verified** Reply-To.

### T2. Form text that becomes a header or a link

- **Headers**: the subject is rendered, then every control character (`\p{Cc}`, including CR, LF, TAB), U+2028/U+2029
  and the bidi overrides become a space; whitespace collapses; at most 200 characters. To and Reply-To pass
  `isPlainMailbox` (one bare address, section 5.4). The From display name (organization name) gets the same cleaning
  and is handed to nodemailer as `{ name, address }` (encoded there). No header is ever built from an answer; the only
  extra headers are fixed (`Message-ID`, `Auto-Submitted` in automatic mode, `X-SMTPAPI` from `sensitive`).
- **Links and HTML**: the whole rendered text is HTML-escaped (`esc`) after substitution; the HTML part has exactly one
  `<a>`, the owner's fixed link. Answer values are also **defused**: in URL-, host- and address-shaped substrings a
  WORD JOINER (U+2060) goes after each `.`, `:`, `/` and `@`, so mail programs that turn text into links do not link
  them (both parts). The owner's subject and body may not contain a URL (`http(s)://`, `www.`): the only link is the
  link field (this is the "second link" refusal). The link field takes one absolute `https:` URL, no user or password,
  a host name with a dot (no IP literal, no `localhost`), no `{` or `}`, no whitespace, at most 2,000 characters.
- Placeholders are plain text: no token can render markup, a link or a header; unknown tokens are refused at save.

### T3. A wrong or spoofed address

- The address is the one the person typed into the form's e-mail field (validated by the form on submission, then
  by `isPlainMailbox`: ASCII only, one `@`, no quotes, commas, semicolons, angle brackets, parentheses or spaces,
  domain with a dot, at most 254 characters). Otherwise the run gets no address and the step fails with a reason.
- The owner picks **which** e-mail field; the step names the form, and at send time the run's snapshot must come from
  that same form (else "the run was not started by this form").
- Encrypted with the instance id as AAD: a value copied to another run does not decrypt ("wrong run").
- Review mode shows the address masked (`j***@e***.com`); the approval carries the preview hash, which includes a hash
  of the address, so the message sent is the one the person saw.
- **Reply-To is verified**: the organization's reply address only counts after someone clicked the confirmation link
  mailed to it (section 5.7). A tenant cannot make replies go to an address it does not control.
- No agent, playbook, AI output or API can set or change the recipient or the link (section 5.3).

### T4. A run that loops or retries into repeated sends

- **Idempotency key** `<instanceId>:<stepId>:<visit>` (run + step + attempt of the step; a retry of a refused step or
  a loop back is a new visit, counted by the per-run limit). `journey_messages.idem_key` is UNIQUE; the executor checks
  it before it creates a message.
- **Claim before send** (section 3.2): `queued` → `sending` is committed before SMTP; a stale `sending` becomes
  `unknown`, never sent again; a repeated approval finds the message no longer in `review` and does nothing.
- `Message-ID` is deterministic from the key (`threading.ts mailDomain`), so even a relay-level duplicate is one message
  to the receiving mail program.
- `serverStepCycle` does **not** count `send_message` as a pause: a loop of server steps with a send step and no wait
  or gate is a validation error. `MAX_STEP_VISITS` / `MAX_INSTANCE_VISITS` still apply. The per-run limit (5) is the
  last stop; it fails the step and raises one Desk item for the run.

### Personal data and "a person decides"

- No event, Desk title or body, notification, log line or card holds the full address or an answer. Events carry ids,
  the step, the mode, the result code and the **masked** address. The preview is rendered on request, `Cache-Control:
  no-store`, for the reviewers only.
- The step makes no decision about the person: it has no condition on answers, no score, no ranking, and it never
  rejects anyone by itself. Whether a message goes out in review mode is a person's click; which message is sent is the
  owner's template. Answers are never passed to an agent or a playbook by this step.
- Candidate text (and any hidden text in an uploaded PDF) is never read by this step: it only copies the picked field
  values as strings; nothing of it reaches a prompt.

## 5. Design

### 5.1 Shared schema (`packages/shared/src/journeys/steps-message.ts`, new; exported from `schema.ts`)

```ts
const FieldId = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);        // the forms FieldId
export const SEND_MESSAGE_LIMITS = { subject: 200, body: 5000, fields: 10, linkLabel: 80, value: 200 } as const;
/** `{answer.<fieldId>}` and `{org.name}` only. */
export const MESSAGE_TOKEN = /\{([a-z]+(?:\.[a-z][a-z0-9_]{0,39})?)\}/g;

export const MessageLinkSchema = z.strictObject({
  url: z.string().max(2000).superRefine(httpsLinkProblem),          // section 4 T2; message names the rule broken
  label: z.string().trim().max(80).default('').refine(noBracesNoUrl),
});

export const JourneySendMessageStepSchema = z
  .strictObject({                                                   // strict: a `to`/`recipient`/`email` key is refused
    id: StepIdSchema, label: z.string().min(1).max(120), position: Position.optional(),
    kind: z.literal('send_message'),
    formId: z.uuid().nullable().default(null),                      // the form whose submission starts the run
    emailField: FieldId.nullable().default(null),                   // its e-mail field: the only recipient source
    fields: z.array(FieldId).max(10).default([]),                   // answers the owner picked for placeholders
    subject: z.string().max(200).default(''),
    body: z.string().max(5000).default(''),
    link: MessageLinkSchema.nullable().default(null),
    mode: z.enum(['review', 'automatic']).default('review'),
    reviewer: JourneyApproverSchema.optional(),                     // review mode; default project owner
  })
  .superRefine(messageTextProblems);   // unknown token, {answer.x} with x not in `fields`, a URL in subject/body,
                                       // control characters in the subject
```

- `JourneyStepSchema` and the `JourneyStep` type gain the member; `getJourneyStep` unchanged.
- Existing definitions never have this kind, so every stored journey, template, app draft and industry bundle parses
  as before (the strictness is on the new member only).
- `allowedOn('send_message') = ['done', 'failed', 'cancelled', 'any']`. `kindOf` return type,
  `JourneyStepEntered.kind` enum (events/journey.ts) and `EXECUTORS` gain `send_message`.
- `serverStepCycle`: `send_message` is a server step and never a pause (T4).
- `ValidateOptions` gains (omitted: not checked, as today):
  ```ts
  outboundMail?: { ready: boolean; replyAddress: boolean };
  formFields?: Record<string, Array<{ id: string; type: FormFieldType }>>; // published forms of send steps
  ```
  Errors in `validateJourneyWaitsAndGates` (new block, with `stepId`):
  `no_form`, `no_email_field`, `email_field_invalid` (not an `email` field of that form), `field_invalid` (a picked
  field missing or of type `file` / `long_text`), `no_subject`, `no_body`, `mail_not_configured`, `no_reply_address`,
  `no_done_handoff`; warnings `no_failed_handoff` and `form_not_published`.
- Helpers in the same file, unit tested: `messageTokens`, `httpsLinkProblem`, `maskAddress('jane.doe@example.com') →
  'j***@e***.com'` (first character of the local part, `***@`, first character of the first domain label, `***`, the
  last label), `isPlainMailbox`, `cleanHeaderText`, `defuseLinks`.
- `app-draft/check.ts`: `if (s.kind === 'send_message') return { ok: false, reason: 'Step "…" is a kind the draft
  cannot use.' }` (like `pr_review`).
- `DESK_SUBKIND` (`testing/index.ts`) + `desk/levels.ts`: `journeyMessageReview: 'journey_message_review'` (question),
  `journeyMessageLimit: 'journey_message_limit'` (notice), `journeyMessageUnknown: 'journey_message_unknown'` (alert).

### 5.2 Data model: migration `apps/server/migrations/3087_journey_messages.sql`

```sql
-- The outside person's contact of a run started by a form: the address and the answers its Send a message steps use.
-- encryptFor(purpose 'journey-contact', aad = instance id) of {"formId","email"|null,"answers":{field:value}}.
-- OPERATIONAL (in SAVED). No FK to projection tables (a rebuild's TRUNCATE ... CASCADE would empty it).
CREATE TABLE IF NOT EXISTS journey_run_contacts (
  instance_id   uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  form_id       uuid NOT NULL,
  submission_id uuid NOT NULL,
  data_enc      text NOT NULL,
  created_at    timestamptz NOT NULL
);
-- The same blob between the submission and the start (aad = submission id). Cleared when moved, discarded or old.
ALTER TABLE form_starts ADD COLUMN IF NOT EXISTS contact_enc text NULL;

-- One row per message (projection of the JourneyMessage* events).
CREATE TABLE IF NOT EXISTS journey_messages (
  id            uuid PRIMARY KEY,
  org_id uuid NOT NULL, project_id uuid NOT NULL, journey_id uuid NOT NULL, instance_id uuid NOT NULL,
  visit int NOT NULL, step_id text NOT NULL,
  idem_key      text NOT NULL UNIQUE,                       -- <instance>:<step>:<visit>
  mode          text NOT NULL CHECK (mode IN ('review','automatic')),
  status        text NOT NULL CHECK (status IN ('review','queued','held','sending','accepted','refused','unknown','stopped','failed')),
  hold_reason   text NULL CHECK (hold_reason IN ('journey_hour','org_day','server_hour')),
  fail_reason   text NULL,                                  -- a code, never text from the relay
  masked_to     text NULL,
  desk_item_id  uuid NULL,
  approved_by   uuid NULL, approved_at timestamptz NULL, stopped_by uuid NULL,
  tries         int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NULL,
  claimed_at    timestamptz NULL,                           -- counted by the limits from here
  smtp_code     int NULL, smtp_status text NULL,            -- 250 / "2.0.0"; never the reply text
  finished_at   timestamptz NULL,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS journey_messages_due ON journey_messages (next_attempt_at) WHERE status IN ('queued','held');
CREATE INDEX IF NOT EXISTS journey_messages_sending ON journey_messages (claimed_at) WHERE status='sending';
CREATE INDEX IF NOT EXISTS journey_messages_org ON journey_messages (org_id, claimed_at) WHERE claimed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS journey_messages_journey ON journey_messages (journey_id, claimed_at) WHERE claimed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS journey_messages_instance ON journey_messages (instance_id, visit);

-- "One Desk item per limit and window": the first hit claims the key (operational, in SAVED).
CREATE TABLE IF NOT EXISTS journey_message_limit_hits (
  subject_key text PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL
);

-- The organization's reply address (projection of OrgReplyAddress* events).
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS reply_address text NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS reply_address_verified_at timestamptz NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS reply_address_pending text NULL;
```

- `journey_messages` in `PROJECTION_TABLES`; `journey_run_contacts` and `journey_message_limit_hits` in `SAVED` with
  `restoreWhere: 'org_id IN (SELECT id FROM organizations)'`. Check the `organizations` columns are rebuilt by the org
  projector (add them to its upsert if it rewrites the row).
- **Address lifecycle.** In `projections/journeys.ts`, the `JourneyInstanceCompleted` and `JourneyInstanceCancelled`
  handlers also run `DELETE FROM journey_run_contacts WHERE instance_id=$1` (inside the append transaction; idempotent,
  so replay-safe). "Expired" is the cancel with `wait_timeout` / `gate_timeout`. A `stuck` run (a failed step with no
  handoff) is not over, but `sweepJourneyContacts` (in `journeyTick`) deletes the contact of a run stuck for more than
  `AOM_JOURNEY_CONTACT_STUCK_DAYS` (default 30) and of any instance that no longer exists or has ended (belt and
  braces). `form_starts.contact_enc` is set to NULL when the row starts (moved), is discarded, or is held for more than
  30 days (in `sweepFormStarts`).

### 5.3 Capture on form start (`commands/form-starts.ts`, `public-forms/routes.ts`)

- `queueFormStartIn(tx, s)` gains `ctx` and `answers: Record<string, unknown>` (the complete route passes
  `body.data.answers`). Only when the target is a journey: load its **current** definition, take the `send_message`
  steps with `formId === s.formId`, collect `emailField` and `fields`. If none, store nothing. Else build
  `{ formId, email: isPlainMailbox(v) ? v.trim() : null, answers: { id: String(v).slice(0, 1000) } }` (arrays joined
  with ", ", objects and files skipped) and insert `contact_enc = encryptFor(ctx, 'form-start-contact', submissionId,
  JSON.stringify(blob))` with the row. Still reads and one insert: it cannot fail the visitor's submission (wrap the
  encryption in try/catch and store NULL on error, logging ids only).
- `processFormStart`, journey branch, right after `startInstanceIn` and before `enterServerStepIn`: decrypt
  `contact_enc`, insert `journey_run_contacts` with `encryptFor(ctx, 'journey-contact', instanceId, blob)`, and set
  `form_starts.contact_enc = NULL`, in the same transaction.
- `discardHeldFormStarts`: also `contact_enc = NULL`.
- Nothing else writes `journey_run_contacts`: no route, no event, no runner command, no agent tool. `StartInstanceBody`
  stays strict and has no contact. This is the recipient lock.

### 5.4 Runtime (`apps/server/src/journeys/messages.ts`, new)

**Executor `enterSendMessageStep(ctx, tx, inst, def, run)`** (in `EXECUTORS`; `configured()` in `enter.ts` returns true
for the kind; `journey_messages` added to the "has a row" check in `enterServerStepIn` **and** to the NOT EXISTS list of
`journeyTick`):

1. If a row with the idem key exists, return `[]`.
2. Preconditions that a person can fix → `throw new Refused(reason, detail)` (stuck + Desk alert + retried after the
   alert is acknowledged, as today): `mail_not_configured`, `no_reply_address`. Add both to the `JourneyStepRefused`
   reason enum and `REASON`.
3. Preconditions that no retry fixes → create the message with `status='failed'` and `failReason`, and the caller
   advances: `no_address` (no contact, no e-mail, or a snapshot from another form) and `missing_answer`.
   `enterServerStepIn` already post-processes appended events (the filled form wait); add: a `JourneyMessageCreated`
   with `failReason` → `advanceIn(ctx, tx, inst, def, run, 'cancelled', null, 'failed', REASON_TEXT[failReason])`.
4. Otherwise append `JourneyMessageCreated { messageId, instanceId, visit, stepId, journeyId, mode, idemKey, maskedTo }`
   with `status` `review` (plus a `deskQuestion` with subkind `journeyMessageReview`, addressee from
   `resolveJourneyApprover(step.reviewer ?? { kind: 'project_owner' })`, text "A message from step "<label>" waits for
   you to read and send it." and `data: { messageId, instanceId, stepId }`) or `queued` (automatic, `next_attempt_at =
   now`, kicked after commit).

**Render `renderJourneyMessage({ step, orgName, replyTo, contact })`** (pure, in `mail/journey-message.ts`):

- Values: `answers[id]` → NFC, control characters and bidi overrides to a space, collapse, trim, cut to 200 with `…`,
  `defuseLinks`. A picked field missing from the snapshot → `missing_answer`.
- `subject = cleanHeaderText(fill(step.subject)) || orgName`, at most 200.
- `text` = the filled body, a blank line, `"<label or 'Open the link'>: <url>"` when there is a link, then
  `"— <org>"` and `"Replies to this e-mail go to <org> (<reply address>)."`
- `html` = a plain page (no images, no product name, no footer links): every paragraph `esc()`-ed, one button
  `<a href="esc(url)">esc(label)</a>` with the same URL as escaped text inside the same anchor, the same footer lines.
- `hash = sha256(subject, text, html, sha256(address))`.
- The `MailMessage`: `to` (checked again by `isPlainMailbox`), `subject`, `text`, `html`,
  `from: "<cleaned org name> <AOM_MAIL_FROM address>"` (the mailer only honours the display name), `replyTo` (the
  verified reply address), `messageId: <jm.<sha256(idemKey) first 32 hex>@mailDomain(config)>`, `headers:
  { 'Auto-Submitted': 'auto-generated' }` in automatic mode only, `sensitive: true` (no click tracking rewriting the
  link), `kind: 'journey.message'`, `orgId`.

**Preview and decision** (routes in `routes/journeys.ts`, commands in `journeys/messages.ts`):

- `GET /api/journey-messages/:id` → `{ status, mode, stepLabel, maskedTo, fromName, replyTo, subject, text, link,
  contentHash, canDecide, approvedBy, result }`. Rendered on request from the pinned journey version and the contact;
  `Cache-Control: no-store`. Who: the resolved reviewers (as `mayDecideGate`) and the project owner. 404 otherwise.
  After the run ended (contact gone) it returns the status without content.
- `POST /api/journey-messages/:id/send { contentHash }` (strict body). In one transaction: lock the message; not
  `review` → return the current state (a repeated click does nothing); not a reviewer → 403; the caller is an API-key
  operator user → 403 ("a person decides"); re-render, hash differs → 409 `message_changed`; else append
  `JourneyMessageApproved { messageId, by }` (status `queued`, `next_attempt_at = now`), resolve the Desk item, kick the
  sender after commit.
- `POST /api/journey-messages/:id/stop { note? }`: same rights; `review`/`queued`/`held` → `JourneyMessageStopped
  { messageId, by }`, resolve the Desk item, `advanceIn(…, 'cancelled')` (no outcome: the "cancelled" handoff).

**Sender `sendDueMessages(ctx, projectId?)`** (in `journeyTick`, and kicked after approval / automatic creation):
for each due `queued` or `held` message, `sendOne(ctx, id)`:

1. **Tx 1 (claim)**: `SELECT … FOR UPDATE SKIP LOCKED` where status in (`queued`,`held`) and due; `lockInstance(tx,
   instance, visit, 'waiting')` — gone or moved → `JourneyMessageStopped { reason: 'run_moved' }`. Re-check mail ready
   and reply address (else fail the step with the reason). `pg_advisory_xact_lock(hashtext('journey-mail:' || org))`
   (plus `'journey-mail:server'` when the server cap is on). Count claimed messages (`claimed_at IS NOT NULL`) for each
   limit (section 5.6). Per-run reached → `JourneyMessageFailed { reason: 'run_limit' }` + `advanceIn(…, 'failed')` +
   notice. Another limit reached → `JourneyMessageHeld { reason, until: window end }` + notice; return. Else decrypt the
   contact, render (failure → fail the step), append `JourneyMessageClaimed { messageId, try }` (status `sending`,
   `claimed_at`). **Commit.**
2. **SMTP**, outside any transaction: `ctx.mailer.sendWithReceipt?.(msg) ?? ctx.mailer.send(msg)`.
3. **Tx 2 (result)**: lock the message; status must still be `sending`. Append `JourneyMessageSent { messageId,
   instanceId, visit, stepId, mode, result: 'accepted'|'refused', smtpCode?, smtpStatus?, maskedTo, approvedBy? }`.
   If the instance is still waiting at this visit: accepted → `advanceIn(…, 'done')`; refused →
   `advanceIn(…, 'cancelled', null, 'failed', 'The mail server refused the message (<code>).')`.
   A transport failure that certainly happened before the message was handed over (connection or greeting failure,
   authentication failure, a 4xx to MAIL FROM or RCPT TO; check the `command` / `code` values in nodemailer's
   `smtp-connection` and keep the rule conservative) → `JourneyMessageRetry { try, nextAttemptAt }` back to `queued`,
   backoff 1, 5, 30 minutes, at most 4 tries, then `refused`. A definite 5xx → `refused`. Anything else → `unknown`.
4. **Stale claims**: `settleStaleSending` (in `journeyTick`) turns `sending` rows older than 10 minutes into
   `JourneyMessageSent { result: 'unknown' }`, raises one `journeyMessageUnknown` alert ("The server stopped while it
   was sending; the message may have gone out. It is not sent again."), and advances with `failed`. Never a resend.

**Cancel**: `cancelInstanceIn` calls `stopMessagesIn(tx, ctx, inst)`: every `review`/`queued`/`held` message of the
instance gets `JourneyMessageStopped { reason: 'run_cancelled' }` and its Desk item is dismissed. A message already
`sending` records its result in Tx 2 without advancing.

**Events** (`packages/shared/src/events/journey-waits.ts`, instance stream, all with ids, codes and the masked address
only): `JourneyMessageCreated`, `JourneyMessageApproved`, `JourneyMessageStopped`, `JourneyMessageHeld`,
`JourneyMessageClaimed`, `JourneyMessageRetry`, `JourneyMessageSent`, `JourneyMessageFailed`. Projector in
`projections/journey-waits.ts` (as the webhook call rows), `ON CONFLICT (idem_key) DO NOTHING` on create.

### 5.5 Mail readiness (`config.ts`)

```ts
AOM_JOURNEY_MAIL: bool(true),                                  // operator switch
AOM_JOURNEY_MAIL_PER_RUN: int default 5,
AOM_JOURNEY_MAIL_PER_JOURNEY_HOUR: int default 20,
AOM_JOURNEY_MAIL_PER_ORG_DAY: int default 100,
AOM_JOURNEY_MAIL_SERVER_PER_HOUR: int default 0,               // 0 = no server-wide cap (hosted: set it)
AOM_JOURNEY_CONTACT_STUCK_DAYS: int default 30,
// config.journeyMail = { ready, perRun, perJourneyHour, perOrgDay, serverPerHour, contactStuckDays }
ready = journeyMailOn && !!rawEnv.AOM_SMTP_URL?.trim() && !!senderOf(config.mailFrom)
```

`rawEnv` is the unparsed environment (the zod default hides whether the URL was set). Say in `configWarnings` when the
switch is on but mail is not ready ("Send a message steps cannot go live: set AOM_SMTP_URL and AOM_MAIL_FROM").
`validationFor` passes `outboundMail: { ready: config.journeyMail.ready, replyAddress: !!org.reply_address_verified_at }`
and `formFields` for the forms of send steps (`form_versions` of the published version). `validationFor` needs `ctx`
or the config: give it an options argument and update every caller (`getJourney`, `createJourneyIn`, `saveJourney`,
`startInstanceIn`, `form-starts.checkTarget`, `makeAppLive`; grep for the rest). It also runs `revealedMarkers` on each send step's
subject, body and link label (`reveals_internals` error). The same check runs on self-hosted and hosted servers: it
reads only the server's own config and the organization row.

### 5.6 Limits and the one Desk item

| Limit | Scope and window | Counted | Over it |
|---|---|---|---|
| `run` | one run, its whole life | messages of the instance with `claimed_at` set | the step fails (`run_limit`); never retried |
| `journey_hour` | one journey, clock hour (UTC) | claimed in `[date_trunc('hour', now), +1h)` | held until the next hour |
| `org_day` | one organization, UTC day | claimed in the day | held until the next day |
| `server_hour` | the whole server, clock hour (only when set) | claimed in the hour | held until the next hour |

- All counts run in Tx 1 under the organization's advisory lock (and the server one when the cap is on), so two
  processes cannot both take the last slot.
- **One Desk item per limit and window**: subject key `journey-mail-limit:<limit>:<scopeId>:<windowStart ISO>` (the
  instance id for `run`). In Tx 1, `INSERT INTO journey_message_limit_hits … ON CONFLICT DO NOTHING RETURNING 1`; only
  when a row came back, raise the notice after commit (`raiseDeskNotice`, subkind `journeyMessageLimit`, project of the
  message). Further hits in the same window only update the open item's count (`upsertDeskNotice`, never a second
  item, and nothing at all once it was dismissed). Title: "Messages paused: <journey name> reached its hourly limit"
  (journey name and counts only). When the window ends and the held messages go out, close the notice.
- Held messages go out in creation order when their window has room; the tick picks them by `next_attempt_at`.

### 5.7 The organization's reply address

- Events (`events/org.ts`): `OrgReplyAddressRequested { orgId, address, by }` (pending), `OrgReplyAddressVerified
  { orgId, address }`, `OrgReplyAddressCleared { orgId, by }`. Projector sets the three `organizations` columns
  (the verified address replaces the old one only on verification).
- `PUT /api/org/reply-address { address }` (Owner and Admins; `isPlainMailbox`; needs mail ready, else 409): appends
  the request and mails a confirmation link (`signValue(ctx, 'org-reply-address', `${orgId}.${sha256(address)}.${exp}`)`,
  48 hours) in a plain mail that names the organization. `POST /api/public/reply-address/confirm { token }` checks the
  signature, expiry and that the pending address still has that hash, then appends `OrgReplyAddressVerified`. A web
  page `/confirm-reply-address?token=` posts it. `DELETE /api/org/reply-address` clears it. `GET` returns
  `{ address, verified, pending }` to Owner and Admins.
- The address is the firm's own business address, set by an Admin: it may be in org events (it is not data of the
  person outside).

### 5.8 Mailer changes (`mail/mailer.ts`, `mail/simulation.ts`)

- `MailReceipt = { smtpCode: number | null; smtpStatus: string | null; accepted: boolean }` parsed from nodemailer's
  `info.response` ("250 2.0.0 …") and `info.rejected`. `Mailer.sendWithReceipt?(msg): Promise<MailReceipt>` (optional,
  so the nine test fakes keep compiling); `createMailer` implements `send` through it; `withSimulationPrefix` forwards it.
- In the error log, `smtpReply` has e-mail-shaped tokens replaced by `[address]` (this closes an existing leak for
  every mail kind). Errors thrown to the caller keep `responseCode`; the journey sender stores only the code and the
  enhanced status (`/\b[245]\.\d{1,3}\.\d{1,3}\b/`), never the reply text.

### 5.9 Web

- `lib/journeys.ts`: the new kind in the palette ("Send a message"), label and default step
  (`mode: 'review'`, empty texts). `StepEditor.tsx`: the badge and the `failed`/`cancelled` handoff choices as for
  `webhook_call`.
- `StepSettings.tsx` → `MessageSettings`: form picker (published forms; the forms that start this journey, from
  `getJourney.startedByForms`, first), **"Send to: the e-mail field"** picker (only `email` fields of that form: there
  is no text box for an address), "Answers you can use" (multi-select of the form's other fields, up to 10; inserts
  `{answer.<id>}`), subject, body, link (URL + label, with the rule in the help text), mode radio **Read it first, then
  send (recommended)** / **Send by itself**, reviewer picker (reuse the gate's approver picker). The step's validation
  issues show as today; `mail_not_configured` and `no_reply_address` show as a box on the step with a link to
  Organization > General for the reply address.
- `JourneyDeskItem.tsx`: subkind `journey_message_review` → fetch the preview; show From name, "To: j***@e***.com",
  Reply-To, subject, text and the link as plain text; buttons **Send** (posts the hash) and **Don't send**.
  Add the subkind to `JOURNEY_DESK_SUBKINDS`.
- `InstanceHistory.tsx` (data from `getInstance`: LEFT JOIN `journey_messages` by instance and visit, plus the
  approver's display name): "Message sent · accepted (250) · automatic" or "· approved by Ana", "refused (550)",
  "not sent: stopped by …", "paused: hourly limit", "may have gone out (server stopped)", the time and the masked
  address.
- `OrgSettings.tsx` General tab: "Reply address for messages to people outside" (set, pending "check your mailbox",
  verified, remove). New page for the confirmation link.
- Words: `help/pageHelp.ts` (journeys), `packages/shared/src/release/user-guide.ts` (journeys section: the step, the
  two modes, limits, reply address, what is stored and when it is deleted). Plain words, no internal names.

### 5.10 Docs

- `docs/SELF-HOSTING.md` section 10, new "Messages to people outside (journeys)": set `AOM_SMTP_URL` and
  `AOM_MAIL_FROM` on a domain you control; publish SPF for the relay (`v=spf1 include:<relay> -all` or the relay's
  documented record), let the relay sign with DKIM for that domain, publish DMARC (`p=quarantine` once reports are
  clean); `AOM_SECRET_KEY` set (the contact is encrypted with it); the limit variables and `AOM_JOURNEY_MAIL`. Any
  SMTP server works, including the one that already sends the invitations; nothing paid is needed.
- Hosted: the same variables on the existing relay; the sender domain with SPF, DKIM and DMARC; set
  `AOM_JOURNEY_MAIL_SERVER_PER_HOUR`; the `sensitive` flag keeps click tracking off so the link is not rewritten.
- `docs/ARCHITECTURE.md`: a short subsection in the journeys part (the step, the contact table, the state machine,
  at-most-once).

## 6. Acceptance criteria mapped to the design

| AC | Where |
|---|---|
| Designer offers the step with subject, body, picked placeholders, one https link, the e-mail field, review (default) or automatic | 5.1 schema; 5.9 `MessageSettings` |
| No recipient field; API/playbook/agent cannot set recipient or link; stored step unchanged | strict schema (a `to`/`recipient` key → 400 on save); 5.3 only `processFormStart` writes the contact; the pinned journey version is what is rendered; send/stop bodies strict; `app-draft/check.ts` refuses the kind; no agent tool or runner command touches it |
| Link: one absolute https URL, no placeholder; other schemes, a second link, a placeholder refused on save | `MessageLinkSchema` + `messageTextProblems` (URL in subject/body) → 400 with the message |
| Address encrypted at rest on the run; not in rows, API, logs, notifications | 5.2 `journey_run_contacts.data_enc` via `encryptFor`; API returns `maskedTo` only; events masked; 5.8 log redaction |
| Address deleted when the run ends (completed, cancelled, failed, expired) | 5.2 projector delete on Completed/Cancelled (expired = timeout cancel), stuck > 30 days sweep |
| Review: Desk item with rendered message and masked recipient; nothing sent before approval; stop sends nothing and is recorded | 5.4 executor + preview + send/stop; `JourneyMessageStopped` |
| Automatic: sent once when the step starts | 5.4 executor `queued` + kick + claim |
| Per-run, per-hour, per-org limits; one Desk item per limit and window | 5.6 |
| Restart, retry, repeated approval never send twice; key checked before sending | idem key UNIQUE + executor check; claim before SMTP; stale `sending` → `unknown`; approve only from `review` |
| CR/LF or header text cannot add headers; URLs/HTML in answers are escaped text, never a link | 4 T2; `cleanHeaderText`, `isPlainMailbox`, `esc`, `defuseLinks`, one anchor |
| Names the organization; Reply-To the org address; cannot go live without it; designer explains | From display name; 5.7; `no_reply_address` validation error on the step |
| History: sent/refused, time, step, mode, approver, SMTP result, masked address | `JourneyMessageSent` + `journey_messages`; `getInstance`; `InstanceHistory` |
| Server without mail: designer shows it on the step and go-live is blocked, self-hosted and hosted | 5.5 `ready` + `mail_not_configured` error |
| Design names the four threats, self-hosted and hosted needs, no paid service | section 4; 5.10 |
| One browser e2e ends with the message in the test mailbox | section 7 (tester) |
| No log line, notification, Desk title or card holds the address or answers | events and Desk texts hold ids, names of steps and journeys, masked address; 5.8; privacy test |

## 7. Tests

**Shared** (`packages/shared`, vitest):
- Schema: a definition with a `send_message` step parses; a `to`, `recipient` or `email` key is refused; link with
  `http:`, `javascript:`, `data:`, `ftp:`, `https://user:pw@x.com`, `https://10.0.0.1`, `https://localhost`,
  `https://x.com/{answer.name}` refused with the message; a URL in the subject or body refused ("a second link");
  `{answer.x}` with x not in `fields` and an unknown `{token}` refused; control characters in the subject refused.
- Every existing template, app-draft and industry-bundle test passes unchanged (run the whole shared suite).
- `validateJourney`: each new error and warning; `serverStepCycle` with a send step in a loop without a pause.
- Helpers: `maskAddress`, `isPlainMailbox` (quotes, commas, CR/LF, two `@`, non-ASCII, 255 characters),
  `cleanHeaderText`, `defuseLinks`, `messageTokens`.
- `app-draft/check.ts` refuses a draft with the kind.

**Server** (DB tests with `captureTransport`, asserting on the raw MIME):
1. Capture: a form start stores `form_starts.contact_enc`; the raw row does not contain the address or the marker
   answers; after the start the contact is on `journey_run_contacts` (raw check: ciphertext only), `contact_enc` is NULL.
   A journey without a send step for that form stores nothing.
2. Address removal: one test each for completed, cancelled by a person, cancelled by `wait_timeout` (expired), and stuck
   for 31 days (failed) → no row. Discarding a held start clears `contact_enc`.
3. Automatic: exactly one mail; To, Subject, Reply-To, From display name, one `<a>`, `Message-ID` deterministic,
   `Auto-Submitted`; the run moves on `done`; history accepted with 250 and the masked address.
4. Review: nothing sent before approval; preview returns the rendered text and the masked address; send → one mail;
   stop → none, `stopped` recorded, `cancelled` handoff. Approval by a non-reviewer → 403; by an API-key user → 403;
   with a stale hash → 409.
5. No double sending: (a) approve twice (sequential and concurrent) → one mail; (b) crash simulation: claim committed,
   transport never called, stale sweep → `unknown`, no mail, one alert; (c) transport succeeds, then Tx 2 throws (stub)
   → stays `sending` → later `unknown`, exactly one mail total; (d) the tick and the kick race → one mail; (e) a
   retryable connection error then success → one mail, same `Message-ID`; (f) `enterServerStepIn` twice for the same
   visit → one message row, one Desk item.
6. Limits, one test each (`perRun=1`, `perJourneyHour=1`, `perOrgDay=1`, `serverPerHour=1` via config): over the
   limit nothing is sent; exactly one Desk item for that limit and window after three more attempts; dismissing it and
   trying again in the same window raises none; the next window sends the held message (fake clock) and a new hit in
   the new window raises one new item.
7. Header injection: answers `"x\r\nBcc: evil@x.com"`, `"x\nSubject: y"`, U+2028 in subject and body placeholders →
   the raw message has one To, no Bcc, one Subject; the recipient answer with CR/LF is rejected (no address).
8. Link injection: answers `https://evil.com`, `<a href="https://evil.com">x</a>`, `javascript:alert(1)`,
   `<script>` → the HTML part has exactly one `<a` (the owner's link), the values appear escaped and defused in both
   parts.
9. Recipient lock: save a journey with a `recipient` key → 400 and the stored version unchanged; `StartInstanceBody`
   with a contact → 400; a manual start → the step fails with `no_address`; a snapshot from another form → `no_address`.
10. Go-live gates: `validationFor` errors `mail_not_configured` (config not ready) and `no_reply_address` (not
    verified); `startInstanceIn` refuses; `processFormStart` holds `target_invalid`; `makeAppLive` refuses.
11. Reply address: request → confirmation mail; confirm with a good token → verified; expired, altered, or for an
    address changed since → refused.
12. Privacy: capture the logger and the notification sender during tests 3 to 8: no full address, no marker answer.
    `events`, `desk_items` and `journey_messages` contain no full address and no marker. The mailer's `smtpReply` log
    redacts an address in a 550 reply.
13. Rebuild: a projection rebuild keeps `journey_run_contacts` and `journey_message_limit_hits` and rebuilds
    `journey_messages`.

**Web** (vitest): `MessageSettings` (no recipient input, e-mail field picker only lists e-mail fields, link error
text, mode default review), the Desk item preview (masked address, Send posts the hash, Don't send), the history lines,
the reply-address panel.

**E2E (tester, a new spec under `e2e/tests/`, no existing spec changes)**: as the card's test plan: owner sets and
confirms the reply address (the confirmation mail in Mailpit), builds a journey started from a public form with a send
step in review mode, a visitor fills in the form, the reviewer sends on the Desk, the test finds the message in Mailpit
(subject, placeholders, the one https link, the From name, Reply-To) and the run history shows "accepted" with the
masked address.

## 8. Risks and traps

1. **The "has a row" lists**: `enterServerStepIn` and `journeyTick` must know `journey_messages`, or the tick enters
   the step again (the idem-key check is the second guard).
2. **Claim commit before SMTP.** Never send inside Tx 1; never resend a `sending` row.
3. **`queueFormStartIn` must never fail the submission**: encryption in try/catch; reads and one insert only.
4. **No FK from `journey_run_contacts` to projection tables**; it is in `SAVED`.
5. **`validationFor` signature change**: update every caller (section 5.5) and keep its result shape.
6. **Strict schema only on the new member**; do not make the union or other members strict.
7. **`brandedMail` is not used** for this mail (product name and footer links).
8. **Relay reply text** can hold the address: store codes only; redact in the mailer log.
9. **Approval by API-key users** must be refused (a person decides).
10. Fixed windows allow up to twice a limit across a window boundary; accepted and documented.
11. **Overlap with APP-5** in `schema.ts`, `allowedOn`, `kindOf`, the event enum and the web step lists (group order,
    APP-5 first). Re-read them after APP-5's changes.

## 9. What is not changed

The visitor's pages; the form-start limits and rights; webhook, gate and wait steps; `brandedMail` and the other mail
templates; the inbound mail feature. A confirm-your-address field on forms and offering the organization's Guildwise
inbox as the reply address are possible follow-ups, not part of this card.

## 10. Build order

1. Shared: schema, helpers, validation, events, subkinds, app-draft refusal, with the shared tests.
2. Migration, projections (`journey_messages`, org columns, contact delete), rebuild lists.
3. Config readiness, mailer receipt and log redaction, `validationFor` options.
4. Capture in `queueFormStartIn` / `processFormStart` (tests 1, 2).
5. Executor, render, sender, stale sweep, cancel (tests 3, 5, 7, 8, 9).
6. Review preview and decisions (test 4), limits and notices (test 6).
7. Reply address (test 11), go-live gates (test 10), privacy and rebuild tests (12, 13).
8. Web, words, docs.
