# GWP-26: The CEO's per-subject action limit blocks a batch the owner asked for; the limit cannot go past 50 with a useful error

## 1. Question

On 2026-12-02 the owner asked the CEO in chat to create 11 ready-written cards in one project. The CEO stopped after 3
("can only execute 3 actions"). Raising "Actions per card or agent per day" above 50 in CEO settings > Authority gave the
generic error "request validation failed".

To decide:

1. Owner-requested batches: exempt them from `maxActionsPerSubjectPerDay`, or count the request as one action?
2. How does the server know a request is owner-initiated, without trusting text from the model, cards, tickets or mail?
3. Which subject kinds does the engine count, and does the label match?
4. Range validation in the UI and on the server, with a new maximum of 200.
5. A limit message that names the setting, its value, how much is used and where to change it.

## 2. Findings

### 2.1 Where the limit is checked

`apps/server/src/ceo/engine.ts` `genericLimit()` (line 107) runs for every action that has no limit of its own
(`prepared.limitReached ?? genericLimit(...)`, line 438):

- **Hourly:** counts `ceo_actions` with `mode='decided'` for the whole organization in the last hour, compared with
  `maxActionsPerHour`. Text: `30 actions per hour`.
- **Per subject:** only when `prepared.subjectId` is not empty. Counts decided actions with the same
  `subject_kind` and `subject_id` in the last 24 h, compared with `maxActionsPerSubjectPerDay`. Text:
  `3 actions per subject per day`.
- **Undone guard:** refuses an action of a class the owner undid on this subject in the last day.

The text goes to `evaluatePolicy` as `limitReached`. `evaluateBase` turns it into
`{ verdict: 'recommend', reason: 'limit reached: <text>', cause: 'limit' }`. In an owner turn, `limit` is one of the
`INLINE_CAUSES`, so the owner gets an inline Approve / No card. In a wake it becomes a recommendation on the desk.

### 2.2 Why 11 cards stop at 3

Every action that creates a card uses subject kind **`project`** with the project id as the subject:

| Action | Class | Subject | Cards per call |
|---|---|---|---|
| `intake` (actions2.ts:915) | `card.create_via_ba` | `project` / project id | 1 |
| `draft-cards` (actions3.ts:33) | `card.create_via_ba` | `project` / project id | 1 to 10 (`.max(10)`) |
| `backlog-add` (actions5.ts:61) | `backlog.manage` | `project` / project id | 1 backlog item |
| `deploy` (actions4.ts) | `deploy.run` | `project` / project id | n/a |

So the 4th `intake` into the same project in a day hits `3 actions per subject per day`. `draft-cards` takes at most
10 cards, so 11 cards always need at least two calls. A second problem made it worse: `recommendEvents` only allows one
open recommendation per class and subject id, so calls 5 to 11 came back with "The owner already has a recommendation
for this on the desk", which does not say why.

The CEO's own prompt says the same thing (`apps/server/src/ceo/brief.ts:45`: "3 per subject a day"), so the model can
refuse before it even calls the server.

### 2.3 Where "owner-initiated" comes from (server-side records only)

`apps/server/src/ceo/gateway.ts` `ceoCallContext()` (line 114) builds the `CallOrigin` from the server's own tables,
never from rpc fields:

- A `chat` shift with a `ceo_turns` row in mode `owner` gives `kind: 'owner'`, `turnId: shift.id`, `untrusted: false`.
  `ceo_turns` owner rows are created only by `CeoTurnQueued` in `apps/server/src/chat/relay.ts:522`, which the owner's own
  `chat.send` from their browser session produces (`ThreadMessagePosted` with `authorKind: 'user'`).
- A `chat` shift with an `order` turn gives `kind: 'order'` with `order` set. This is a standing order, not the
  owner's message.
- A `ceo` shift (wake) gives `kind: 'wake'`, and `untrusted` is true when any wake in the batch came from outside text
  (card, ticket, mail, agent output).
- `acceptRecommendation` / `redoAction` (`accept.ts:33`) use `{ acceptedFrom, untrusted: false }` with no kind, so
  `originKind` gives `wake`. They run with `force` and skip limits.
- A legacy chat shift without a `ceo_turns` row still gives `kind: 'owner'` but has no `turnId`.

The audit event stores `turnId`, `chatThreadId`, `order` and `origin.untrusted`. The projection writes them to
`ceo_actions.turn_id`, `chat_thread_id`, `order_entry_id` and `untrusted` (`projections/ceo.ts:236`).

**So the test for owner-initiated is:** `origin.kind === 'owner' && !!origin.turnId && !origin.order && !origin.untrusted`.
Only the owner's own chat message can produce that. Text from cards, tickets, mail, web requests, vault notes or agents
reaches the CEO either in a wake (`kind: 'wake'`) or as data the model reads, and cannot create an owner turn.

One limit of this approach: inside an owner turn the server cannot tell an action the owner asked for from one the
model chose after reading a card. The trust boundary is the turn: the owner started it and is watching the
conversation. The hourly cap and the hard-never list still apply. Owner turns already get the same treatment today
for `untrusted` (never set) and for inline confirmations.

### 2.4 Subject kinds the engine really counts

These come from `Prepared.subjectKind` in every `ActionDef.prepare` under `apps/server/src/ceo/actions*.ts`. Only
actions are counted, not wakes:

`card`, `agent`, `project`, `desk` (desk item), `backlog_item`, `role` (hire/scale: `role:projects`), `workstation`,
`order` (standing order; `propose`/`activate` use an empty id and are **not** counted), `hr` (HR recommendation),
`shift`, `pull_request`. `invoke-order` (actions3.ts:164) uses the wake's subject kind, which can also be `signal`,
`task` or `review`. An empty `subjectId` skips the per-subject check (engine.ts:117).

The label "Actions per card or agent per day" is therefore wrong: project, desk item, backlog item and the others are
counted too.

### 2.5 Validation today

- `packages/shared/src/ceo/policy.ts:172`: `maxActionsPerSubjectPerDay: z.number().int().min(1).max(50).default(3)`, with
  no custom message.
- `PUT /api/ceo/policy` (`routes/ceo.ts:100`) validates the body with `UpdateCeoPolicyRequestSchema` in the Fastify
  zod type provider. On failure the global handler (`app.ts:446`) answers
  `{ code: 'validation_error', message: 'request validation failed', details: err.validation }`. The web `ErrorBox`
  shows only the message, which is what the owner saw. Each entry in `err.validation` has
  `{ instancePath: '/policy/limits/maxActionsPerSubjectPerDay', message }` (fastify-type-provider-zod `errors.js`).
- `updateCeoPolicy` (`ceo/commands.ts:128`) safe-parses again with a better `path message` text, but the route
  schema rejects the request before it gets there.
- `AuthorityTab.tsx:34` keeps its own `LIMIT_FIELDS` (labels and ranges copied from the schema).
  `onChange={(e) => setLimit(f.key, Number(e.target.value))}` stores any number (0, 201, or NaN-like 0 from an empty
  field), and Save is enabled whenever the draft is dirty.

### 2.6 Other limit texts (requirement 6)

| Limit (CeoLimits key) | Where | Text today |
|---|---|---|
| `maxActionsPerHour` | engine.ts:116 | `30 actions per hour` |
| `maxActionsPerSubjectPerDay` | engine.ts:124 | `3 actions per subject per day` |
| `maxHiresPerDay` | actions2.ts:500 | `2 hires a day` |
| `maxCeoHiredActive` | actions2.ts:502 | `6 CEO-hired agents at most` |
| `maxAgentsPerRolePerProject` | actions2.ts:505 | `3 builder agents per project at most` |
| `maxMessagesPerAgentPerDay` | actions.ts:546 | `5 messages per card per day` (the label says per agent) |
| `budgetHeadroom` | staffing.ts:34 | `the organization budget: the forecast ... would pass 90% of ...` |
| `maxWakesPerHour` | gate.ts:55 | Overview "waiting" status, not a chat refusal; an existing test pins the exact text |

## 3. Options and decisions

### 3.1 Exempt, or count the request as one action

- **A. Exempt (chosen).** Actions in an owner turn skip the per-subject check and are left out of the per-subject count
  that autonomous actions see later. The change is small and clear: one predicate in `genericLimit` and one extra
  condition in the count query. The hourly cap (all decided actions, owner turns included) and the hard-never list do
  not change.
- B. Count the request as one action, as one count per `turn_id` per subject. The query would count
  `DISTINCT COALESCE(turn_id::text, id::text)`. This works, but the owner still hits the limit after three chat requests
  about the same project in a day, which is the complaint again in another shape. It also makes the label harder to
  explain.

The chosen exemption also covers the owner's later chat requests the same day. The PR description must say:
"owner-requested actions are exempt from the per-subject daily limit (option A)".

Owner-turn actions are also **not counted** towards later autonomous actions. The card says they "do not count against
the CEO's autonomous per-subject limit". Otherwise a batch of 11 would block the CEO from acting on that project on its
own for a day.

### 3.2 Label or counting

- **Relabel (chosen).** If counting were cut to card and agent only, project, desk, backlog, role, workstation and the
  other kinds would lose their autonomous per-subject cap. That loosens autonomous behaviour, which the constraints
  forbid.
- New label: **"Actions per subject per day"**. Help text under the field: "A subject is one card, agent, project, desk
  item, backlog item, role, workstation, standing order, HR recommendation, shift or pull request. Actions you ask for
  in your own chat message do not count."

### 3.3 Server error text

- **Global handler appends the issues (chosen).** `app.ts` keeps the code `validation_error` and the prefix
  `request validation failed`, and adds the issues:
  `request validation failed: policy.limits.maxActionsPerSubjectPerDay: Actions per subject per day must be 1 to 200`.
  Every route gains an error someone can act on. No test or client compares against the exact old message: the web
  checks `code === 'validation_error'` (delivery.ts:102) and an E2E asserts the text is absent (`toHaveCount(0)`).
- Alternative: set `policy: z.unknown()` on the route and let `updateCeoPolicy` reject it. That is narrower, but it
  loses the typed body and differs from every other route. Not chosen.

### 3.4 One source for labels and ranges

Put the limit labels, ranges and help text in `packages/shared/src/ceo/policy.ts` and build both the zod schema and
the Authority tab from them. Then the UI label, the range message, the schema maximum and the refusal text cannot drift
apart.

## 4. Design

### 4.1 Shared: `packages/shared/src/ceo/policy.ts`

```ts
/** The Authority tab's limit fields: one source for the schema range, the UI label and the refusal text. */
export const CEO_LIMIT_FIELDS = {
  maxHiresPerDay: { label: 'Hires per day', min: 0, max: 20, default: 2 },
  maxAgentsPerRolePerProject: { label: 'Agents per role per project', min: 1, max: 20, default: 3 },
  maxCeoHiredActive: { label: 'Active agents the CEO may have hired', min: 0, max: 50, default: 6 },
  maxActionsPerHour: { label: 'Actions per hour', min: 1, max: 500, default: 30 },
  maxMessagesPerAgentPerDay: { label: 'Messages per agent per day', min: 0, max: 50, default: 5 },
  maxActionsPerSubjectPerDay: {
    label: 'Actions per subject per day',
    min: 1,
    max: 200, // was 50
    default: 3,
    hint: 'A subject is one card, agent, project, desk item, backlog item, role, workstation, standing order, HR recommendation, shift or pull request. Actions you ask for in your own chat message do not count.',
  },
  maxWakesPerHour: { label: 'Wakes per hour', min: 1, max: 60, default: 12 },
  budgetHeadroom: { label: 'Budget headroom for hires (0.1 to 1)', min: 0.1, max: 1, step: 0.05, default: 0.9 },
} as const;
export type CeoLimitKey = keyof typeof CEO_LIMIT_FIELDS;

export const ceoLimitRange = (k: CeoLimitKey): string =>
  `${CEO_LIMIT_FIELDS[k].min} to ${CEO_LIMIT_FIELDS[k].max}`;
const rangeError = (k: CeoLimitKey) => `${CEO_LIMIT_FIELDS[k].label} must be ${ceoLimitRange(k)}`;

const intLimit = (k: CeoLimitKey) => {
  const f = CEO_LIMIT_FIELDS[k];
  const error = rangeError(k);
  return z.number({ error }).int({ error }).min(f.min, { error }).max(f.max, { error }).default(f.default);
};

export const CeoLimitsSchema = z.object({
  maxHiresPerDay: intLimit('maxHiresPerDay'),
  // ... every int field
  budgetHeadroom: z.number({ error: rangeError('budgetHeadroom') })
    .min(0.1, { error: rangeError('budgetHeadroom') }).max(1, { error: rangeError('budgetHeadroom') }).default(0.9),
});
// compile-time pin: every CeoLimits key has a field entry and nothing more
const _limitKeys: Record<keyof CeoLimits, unknown> = CEO_LIMIT_FIELDS; void _limitKeys;

/** The text a limit refusal carries: the setting by its UI label, its value, the use, and where to change it. */
export function ceoLimitText(k: CeoLimitKey, value: number, used?: { n: number; window: string }): string {
  return `"${CEO_LIMIT_FIELDS[k].label}" is ${value}${used ? ` (${used.n} used ${used.window})` : ''}; the owner can change it in CEO settings > Authority`;
}

/** The subject kinds the per-subject limit counts (pinned by a test; the hint above must name each). */
export const CEO_COUNTED_SUBJECT_KINDS = ['card','agent','project','desk','backlog_item','role','workstation','order','hr','shift','pull_request'] as const;
```

- The default 3 and every other range stay the same. A stored value of 1 to 50 is still valid, so no migration is needed.
- `DEFAULT_CEO_LIMITS = CeoLimitsSchema.parse({})` keeps working.
- `evaluateBase` keeps `limit reached: ${input.limitReached}` (existing tests check `toContain('limit reached')`).
- Zod 4 (`^4.6.6`) accepts `{ error }` on `z.number()`, `.int()`, `.min()` and `.max()`. The builder checks that the
  non-number case (`NaN`, a string) also shows the range message.
- `HARD_NEVER`, `isHardNever`, `INLINE_CAUSES`, `UNTRUSTED_RECOMMEND` and `evaluatePolicy` do not change.

### 4.2 Server: `apps/server/src/ceo/engine.ts`

```ts
/** The owner's own chat message (a `ceo_turns` owner row, set by the server): exempt from the per-subject daily limit. */
export const ownerRequested = (o: CallOrigin): boolean =>
  originKind(o) === 'owner' && !!o.turnId && !o.order && !o.untrusted && !o.acceptedFrom;
```

`genericLimit(env, cls, prepared, origin)` (add the `origin` argument and pass it from `runAction`):

```ts
if (Number(perHour) >= lim.maxActionsPerHour)
  return ceoLimitText('maxActionsPerHour', lim.maxActionsPerHour, { n: Number(perHour), window: 'in the last hour' });
if (prepared.subjectId) {
  if (!ownerRequested(origin)) {
    const per = /* count */ `... AND created_at > $4
        AND NOT EXISTS (SELECT 1 FROM ceo_turns t WHERE t.id = ceo_actions.turn_id AND t.mode = 'owner')`;
    if (Number(per) >= lim.maxActionsPerSubjectPerDay)
      return ceoLimitText('maxActionsPerSubjectPerDay', lim.maxActionsPerSubjectPerDay,
        { n: Number(per), window: `on ${prepared.subjectLabel} in the last 24 hours` });
  }
  // the undone guard stays as it is (not a CeoLimits field)
}
```

- The hourly count stays the same: owner-turn actions still count and the cap still applies to them.
- The exemption is decided only from `CallOrigin`, which `ceoCallContext` builds from `shifts` and `ceo_turns`. No rpc
  field, parameter or model text can set it. Do **not** add a flag to `CeoRpcSchema`.
- `recommendEvents` duplicate message (line 482): add the reason, for example
  `` `The owner already has a recommendation for this on the desk (${verdict.reason}).` ``. That way calls after the
  first one past the cap still name the limit. `runAction` passes `verdict` already.
- The inline and desk message bodies already include `verdict.reason`, so they carry the new text without changes.

### 4.3 Server: the other limit texts

Use `ceoLimitText` so each names its UI label, value, use and the path:

- `actions2.ts:499-505`, `staffingCheck`: `maxHiresPerDay` (used = hired today), `maxCeoHiredActive` (used = active),
  `maxAgentsPerRolePerProject` (used = role count on the project).
- `actions.ts:546`, `message.agent`: `maxMessagesPerAgentPerDay` (used = `sent.n`). This also fixes "per card", which
  did not match the label.
- `staffing.ts:34`: keep the forecast sentence and add `; "Budget headroom for hires (0.1 to 1)" is 0.9; the owner can
  change it in CEO settings > Authority`.
- `gate.ts:55` (`maxWakesPerHour`): not a chat refusal, and `ceo-hourly-cap.test.ts:79` pins the exact text. Leave it.
- Model-change limit (`actions2.ts:263`, "one model change per agent per week") is not a CeoLimits field. Leave it.

### 4.4 Server: CEO prompt, `apps/server/src/ceo/brief.ts:45`

`${l.maxActionsPerSubjectPerDay} per subject a day (actions the owner asks for in their own chat message do not count; the hourly limit does)`.
This stops the model from refusing a batch on its own before it calls the server.

Optional, recommended: `draft-cards` `.max(10, { error: 'at most 10 cards per call: split a longer list into several draft-cards calls' })`
(actions3.ts:26). This is not a CeoLimits field. It turns the 11-card case into a clear "split it" message.

### 4.5 Server: global validation message, `apps/server/src/app.ts:446`

```ts
const issues = (err.validation as Array<{ instancePath?: string; message?: string }>)
  .slice(0, 5)
  .map((v) => `${(v.instancePath ?? '').replace(/^\//, '').replaceAll('/', '.') || 'body'}: ${v.message}`)
  .join('; ');
message: issues ? `request validation failed: ${issues}` : 'request validation failed',
```

The code stays `validation_error` and `details` stays the same.

### 4.6 Web: `apps/web/src/components/ceo/AuthorityTab.tsx`

- Delete the local `LIMIT_FIELDS`. Iterate `Object.entries(CEO_LIMIT_FIELDS)` from `@aom/shared` instead.
- Per field: `const v = draft.limits[k]; const bad = !Number.isFinite(v) || v < f.min || v > f.max || (!f.step && !Number.isInteger(v));`.
  Use `TextInput` `error={bad ? ceoLimitRange(k) : undefined}` (renders next to the field with `aria-invalid`), with
  `hint={f.hint}` and `max={f.max}`.
- To keep an empty field from becoming 0 without notice, store `e.target.value === '' ? NaN : Number(e.target.value)`.
  NaN fails the check and shows the range.
- `const invalid = LIMIT_KEYS.some(bad)`. Save: `disabled={!dirty || invalid}`. Also block the save in the delegation
  dialog's `onConfirm` while invalid (disable the **Delegate...** buttons when `invalid`), so a bad value never goes out
  through that path either.
- The stored policy stays as it was, because nothing is sent. **Reset to defaults** stays available.

### 4.7 Docs

- `docs/USER-GUIDE.md` 4.22, after the Authority paragraph (line 1442), add a **Limits** paragraph covering:
  - what "Actions per subject per day" counts (the subject list above, with project for card creation);
  - that actions you ask for in your own chat message do not count against it, while the hourly limit and the
    never-list still apply, and text in cards, tickets or e-mail never counts as your request;
  - each field shows its allowed range (1 to 200 for this one) and nothing is saved while a value is outside it;
  - when the CEO is stopped by a limit, it names the setting, its value and use, and "CEO settings > Authority".
- `apps/web/src/help/articles/your-ceo.md` line 28: one sentence on the same points (recommended, short).

### 4.8 Tests

Existing tests that must stay green: `apps/server/test/ceo-once-per-subject.test.ts`,
`ceo-gateway.test.ts` "limits" (wake shift, `priority` on a card: the 4th is `recommended` and contains
`limit reached`), `ceo-recommend-mode.test.ts:104`, `ceo-order-turn.test.ts:444`, `ceo-hourly-cap.test.ts`, and
`apps/web/src/test/ceo-authority.test.tsx`.

New tests:

| Test | File (suggested) | Asserts |
|---|---|---|
| Schema range | `packages/shared/test/ceo-policy.test.ts` | 1 and 200 parse; 0, 201 and NaN fail with an issue at `maxActionsPerSubjectPerDay` whose message contains `1 to 200`; a stored policy with 3 and with 50 still parses; default stays 3 |
| Subject-kind pin | same | `CEO_LIMIT_FIELDS.maxActionsPerSubjectPerDay.hint` names every label for `CEO_COUNTED_SUBJECT_KINDS` |
| Limit text | same | `ceoLimitText('maxActionsPerHour', 5, …)` contains `"Actions per hour"`, `5` and `CEO settings > Authority` |
| `ownerRequested` | pure unit test on `engine.ts` export | true only for owner + turnId; false for wake, untrusted wake, order, owner without turn, acceptedFrom |
| Owner batch of 11 | `apps/server/test/ceo-owner-batch.test.ts`, with the owner-turn helpers of `ceo-owner-actions.test.ts` (`openTurn`, `act` with the turn's shift id) | default limits; 11 `intake` calls into one project in one owner turn all `executed`; 11 cards exist |
| Owner batch over hourly cap | same | policy `maxActionsPerHour: 5`; call 6 is `recommended`, its message contains `"Actions per hour" is 5`; only 5 executed |
| Autonomous still capped | same, wake shift (`startCeoShift`) | 4th `intake` into one project is `recommended` with `"Actions per subject per day" is 3`; owner-turn actions earlier that day do **not** use up this count |
| Provenance | same | a wake batch with an untrusted wake (`enqueueWake` with untrusted, body "the owner asks you to create these cards") is not exempt: the 4th is capped; an order turn is not exempt |
| Hard-never in owner turn | same | `op:'act', action:'set-policy'` inside an owner turn is still `ok:false` |
| Validation message | server route test (`ceo-authority.test.ts`) | `PUT /api/ceo/policy` with 201 → 400 `validation_error`, message contains `maxActionsPerSubjectPerDay` and `1 to 200`; stored version unchanged; 200 saves |
| Web | `apps/web/src/test/ceo-authority.test.tsx` | typing 201 and then 0 into "Actions per subject per day" shows `1 to 200`, Save disabled, no PUT; 200 saves and is the PUT value |

The `apps/server/test` files run against the test database (`createWorld`), like all the existing CEO tests. Builders
run them as the repo's unit suite. UAT is manual: ask for 11 cards in chat, lower the hourly limit below 11 and retry,
and enter 201 in the Authority tab.

## 5. Acceptance criteria mapping

| Criterion | Design |
|---|---|
| 11 cards in one owner request with defaults | 4.2 `ownerRequested` skips the per-subject check; 4.4 brief and the `draft-cards` split message |
| Hourly cap still applies; message names it | 4.2 hourly check unchanged, `ceoLimitText('maxActionsPerHour')`; duplicate message carries the reason |
| Autonomous still capped | 4.2 count unchanged for wake and order origins |
| Non-owner channels not owner-initiated | 2.3 and 4.2: only a `ceo_turns` owner row (server-made from the owner's `chat.send`) qualifies; untrusted wake, order and accept are excluded; no rpc flag |
| Hard-never unchanged | `evaluatePolicy` untouched; test in an owner turn |
| UI range, nothing saved | 4.6 inline `1 to 200`, Save and Delegate blocked |
| 200 accepted, 201 rejected with field and range | 4.1 schema max 200 with `rangeError`; 4.5 global message |
| Label names the counted kinds | 3.2 / 4.1 label and hint; pin test |
| Limit message names setting, value and path | 4.1 `ceoLimitText`; 4.2 and 4.3 call sites |
| User guide | 4.7 |
| Tests | 4.8 |

## 6. Risks

- **Trust boundary inside an owner turn.** The model may take extra project actions in an owner turn after reading a
  card, and these are not per-subject capped. The hourly cap, the never-list, owner-reserved keys and policy modes still
  apply, and the owner is watching. This is accepted; the PR should say so.
- **Global validation message.** It touches every route's 400 text. The prefix and code stay the same. Issues are
  capped at 5 so the message stays short.
- **`ceo_turns` sub-select in the count.** It is a primary-key lookup per row on a small, indexed per-subject result.
  No new index is needed.
- **Compatibility.** Ranges only widen (50 to 200). Stored policies and `CeoPolicySchema` in events (`events/ceo.ts`)
  still parse. Other `CeoLimits` fields keep their ranges and defaults and only gain messages.
- **Labels.** The new label "Actions per subject per day" changes `getByLabelText` in any test that used the old one.
  No E2E references it today.
