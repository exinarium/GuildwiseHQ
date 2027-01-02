# Form starts follow-up: links that reach the answers, plain names, honest notes

Base: `development` at `bed2f050d`. Follow-up to the form-starts feature (a filled-in public form starts a journey run
or a workflow card). That behaviour stays as it is. This design covers the eight open review points.

## Question

How do we make the eight review points real with the smallest safe change? The points are: a link that really reaches
a submission (also an older one), plain wording, plain names, only offering choices the server accepts, an honest note
that agents cannot read the answers, panel styling, the stray-dot reminders line, and the failing hourly-limit browser
test.

## Findings (current code)

| # | Where | What the code does today |
|---|---|---|
| 1 | `apps/web/src/pages/JourneyInstance.tsx:34` `submissionLink()`; `apps/web/src/pages/CardDetail.tsx:662` (inline copy) | Builds `/forms/<id>?tab=share#submission-<sid>`. Nothing reads the hash. `SubmissionsList.tsx:85` gives each row `id="submission-<sid>"` but never scrolls to it. |
| 1 | `apps/server/src/commands/public-forms.ts:388` `listSubmissions(ctx, orgId, formId, before?)`; route `apps/server/src/routes/public-forms-admin.ts:95` | Returns the newest 50, plus a cursor. Checks: `requireOrg` (any member), then `latestDefinition(pool, orgId, formId)` (404 when the form is not in the org), then `WHERE s.form_id=$1 AND s.org_id=$2`. The web never pages: `useFormSubmissions` reads only `.submissions`. |
| 1 | `apps/web/src/pages/FormBuilderPage.tsx:84` | `tab` comes from `useState(params.get('tab') === 'share' ...)`. It is read once, when the page mounts. |
| 2 | JourneyInstance.tsx:199, CardDetail.tsx:664 | The link text is "Open the answers". |
| 3 | `FormStartPanel.tsx:36` `formStartSummary` | Shows `Makes a card in <project> (<workflowKey>)`. `FormStartDto.target` (packages/shared/src/forms/api.ts:79) has no workflow name. The card type options show the raw `t`. |
| 4 | FormStartPanel.tsx:140-170 | Offers every visible journey (`useJourneys()`) and every active project (`useProjects()`). The server (`form-starts.ts:140-155`) refuses with 403 unless `project.my_role === 'owner'`, where `my_role` is `project_members.role`. `ProjectDto.myRole` (`'owner' \| 'manager'`) comes from the same column, so the web can filter exactly the way the server checks. `JourneyListItem` has `projectId`, and the list only holds active journeys. |
| 5 | `form-starts.ts:440` | A form-made card is created with `fields: {}`, `origin: 'form'` and an outside mark (`public_form`, title only). `cards.origin = 'form'` marks it for good. The brief comes from `runner-gateway/brief.ts:603 buildBrief`; the prompt text comes from `packages/shared/src/prompt/shift-prompt.ts:385 renderShiftPrompt`. |
| 6 | FormStartPanel.tsx:102 | `<section className="space-y-3 rounded border p-4">`. `border` with no colour token uses the default colour, which gives the hard black line. `Panel` (`components/ui.tsx:412`) is `rounded-card border border-line bg-surface p-4`. The sibling sections on the Share tab use `h3.text-lg.font-semibold.text-fg` and `text-muted`/`text-fg`. |
| 7 | `components/journeys/InstanceWaitPanel.tsx:70-79` | `wait-deadline` is `deadline text` + `` ` · Reminders x of y` ``. When a form wait is filled at once by the start submission, it has no deadline and is resolved, so the deadline part is `''` and the line reads `· Reminders 0 of 3`. That wait is the only `kind='form'` wait with `link_id IS NULL` and `resolution='form_submitted'` (journeys/waits.ts:174-188; every other form wait gets a link at start; a form wait with no duration becomes `kind='manual'`). |
| 8 | `e2e/tests/form-starts.spec.ts:105-142` | Commit `921255767` (already on the base) retries the **complete** call on 429 (10 × 2 s) and the load call too. So the cause named in the card is already fixed in code, but nobody has yet run it outside the sandbox. The hourly test still sends `limit + 2` = 32 submissions and reads the limit from `process.env` in the spec process, which the server's env (`e2e/global-setup.ts:211`) does not set. |

How the limiter works (apps/server/src/public-forms/limits.ts). Every public call takes a token from the per-IP bucket
(burst 60, 120 a minute). The start call also takes one from the per-IP submit bucket (E2E: burst 50, 500 an hour) and
one from the per-form bucket (burst 30, 60 a minute). A 32-submission burst on one form from 127.0.0.1 is about 96
calls. That empties the per-IP bucket, which is why complete got 429.

## Options and decisions

**Point 1, reaching an older submission.**
- (a) Return the requested row in the same `submissions` array, after the newest 50. *Chosen.* The web renders one
  list and needs no new shape. The cursor stays computed from the page only.
- (b) A separate `requested` field. More shape for no gain.
- (c) Page the web list until the row is found. Too many requests, and unbounded.

**Point 3, the workflow name.**
- The server adds an optional `workflowName` to the workflow target of `FormStartDto`, using
  `resolveWorkflow(pool, orgId, key, projectId)?.definition.name`. *Chosen.*
- The other way is to read it from `useProjectWorkflows`, but that call is refused for a reader who is not a member of
  the project (the summary is visible to every org member), so it would fall back to the key.

**Point 5, the fixed sentence in the brief.**
- The server sets the flag `card.fromForm: true` in the brief. `renderShiftPrompt` prints the constant sentence, which
  is exported from shared. *Chosen.* It matches how `parent`/`untrusted` work. No text travels from the server. The
  brief schema gains one optional literal, so older runners ignore it. No `RUNNER_VERSION` bump: commit `29bd43b4b`
  added a brief field and a prompt change without one.
- Putting the sentence into `standingOrders` would misuse that section. Rejected.

**Point 7, the stray dot.**
- The server adds `filledAtStart` to `WaitDto`. The web skips the reminders part for such a wait and also builds the
  line from parts joined with `' · '`, so it never starts with a dot. *Chosen.*
- Detecting it only in the web (`kind==='form' && !deadlineAt`) works today but relies on a side effect. Rejected.

**Point 8, the hourly-limit browser test.**
- The retry is already in place. *Chosen:* the tester (a) keeps the 429-only retries and makes each wait honour the
  server's `retry-after` header (fall back to 2 s), (b) lowers `AOM_FORMS_STARTS_PER_FORM_PER_HOUR` to `5` **only** in
  the E2E server env in `e2e/global-setup.ts`, and (c) has the spec read the limit from the API
  (`GET /api/forms/:id/start-target` → `limitPerHour`) instead of `process.env`. 32 submissions become 7. The
  production default (30, apps/server/src/config.ts:273) is untouched. No other E2E spec depends on that limit (grep:
  only form-starts.spec.ts mentions it).
- These are all `e2e/**` files, so the change is recorded for the tester with `aom e2e-change`. The builder does not
  touch them.

## Design (files, data, API)

### Server

1. **`apps/server/src/routes/public-forms-admin.ts`**: the GET `/api/forms/:id/submissions` querystring gains
   `submission: z.uuid().optional()`. Pass it on: `listSubmissions(ctx, a.orgId, req.params.id, req.query.cursor, req.query.submission)`.
2. **`apps/server/src/commands/public-forms.ts` `listSubmissions`**: add the parameter `submissionId?: string`. Move the
   SELECT and JOIN text into a local constant so both queries use it. After `page = r.slice(0, 50)`:
   ```ts
   let listed = page;
   if (submissionId && !before && !page.some((x) => x.id === submissionId)) {
     const extra = await rows(ctx.pool, `${SELECT_SUBMISSIONS} WHERE s.form_id=$1 AND s.org_id=$2 AND s.id=$3`,
       [formId, orgId, submissionId]);
     listed = [...page, ...extra];
   }
   ```
   Then use `listed` for the cleanup lookup (`ANY($1)`) and the mapping. `nextCursor` stays based on `r`/`page`, as it
   is today. The org and access check is unchanged: `requireOrg`, then `latestDefinition` (404 for a form outside the
   org), then the `form_id` + `org_id` filter on the extra row. So a submission from another org, or from another form,
   gives no row and nothing changes in the answer. Update the JSDoc.
3. **`packages/shared/src/forms/api.ts` `FormStartDtoSchema`**: the workflow target gains
   `workflowName: z.string().optional()`.
   **`apps/server/src/commands/form-starts.ts` `getFormStart`**: for `t.kind === 'workflow'`, set
   `workflowName: (await resolveWorkflow(ctx.pool, who.orgId, t.workflow_key, t.project_id))?.definition.name`. Leave
   it out when the workflow is missing. `resolveWorkflow` is already imported there.
4. **`apps/server/src/commands/journey-waits.ts` `WaitDto` and `listInstanceWaits`**: add `filledAtStart: boolean`,
   set to `w.kind === 'form' && !w.link_id && w.resolution === 'form_submitted'`. The web type `InstanceWait` in
   `apps/web/src/api/queries/journeys.ts:187` gets the same field (optional in the web type, for mocks).
5. **Brief**:
   - `packages/shared/src/protocol/runner.ts` brief `card` object (around line 506): add
     `fromForm: z.literal(true).optional()`, with a one-line JSDoc ("the card was made by a filled-in public form; its
     answers are never in the brief").
   - `packages/shared/src/prompt/shift-prompt.ts`: export the constant
     ```ts
     export const FORM_MADE_CARD_NOTE =
       'This card was made by a filled-in form. The answers of the form are not available to agents: ask the owner for what is needed.';
     ```
     In `renderShiftPrompt`, add `...(card.fromForm ? [`- Made by a form: ${FORM_MADE_CARD_NOTE}`] : [])` after the
     `Parent card` line in the header bullets. Export it from the prompt index if the module re-exports constants
     (check `packages/shared/src/prompt/index.ts`).
   - `apps/server/src/runner-gateway/brief.ts` `buildBrief`, in the `card:` object:
     `...(card.origin === 'form' ? { fromForm: true as const } : {})`. Do not read `form_starts` or any submission:
     only the flag is sent.

### Web

6. **Link** (`JourneyInstance.tsx`): change `submissionLink` to
   `` `/forms/${formId}?tab=share&submission=${submissionId}` ``. Move it to a small lib module
   (`apps/web/src/lib/formStarts.ts`, or keep the export in JourneyInstance.tsx and re-export it) so that
   `CardDetail.tsx` uses the same helper instead of its inline template. The link text on both pages is
   **"See where the answers are"**. Keep `data-testid="reference-submission-link"` and add
   `data-testid="card-form-submission-link"` on the card link.
7. **`FormBuilderPage.tsx`**: read `const linkedSubmission = params.get('submission')`. Pass it on only when it looks
   like a UUID (a regex constant), so a broken URL never makes the list call fail with 400:
   `<SubmissionsList formId={id} highlight={…} />`. Add a `useEffect` on `params.get('tab')` that switches to `'share'`
   when it says share, because a link followed while the page is already open does not remount it. Update the comment
   at line 83.
8. **`api/queries/public-forms.ts` `useFormSubmissions(formId, submissionId?)`**: use the query key
   `['forms','one',formId,'submissions', submissionId ?? null]`. Existing invalidations use the 4-part prefix and still
   match. The URL is `` `/forms/${formId}/submissions${submissionId ? `?submission=${encodeURIComponent(submissionId)}` : ''}` ``
   (or the `qs` helper if the file has one).
9. **`SubmissionsList.tsx`**: the new prop is `highlight?: string`. Pass it to `useFormSubmissions`. Extract a row
   component and reuse the **Ledger pattern** (`pages/Ledger.tsx:257-270`):
   ```tsx
   const ref = useRef<HTMLLIElement>(null);
   useEffect(() => { if (linked) ref.current?.scrollIntoView?.({ block: 'center' }); }, [linked]);
   <li ref={ref} id={`submission-${s.id}`} data-linked={linked ? 'true' : undefined} aria-current={linked ? 'true' : undefined}
       className={`rounded-control border border-line p-3 ${linked ? 'bg-brand-soft ring-2 ring-brand' : ''}`} …>
   ```
   The row mounts only once the list has data, and its key is stable when the data refetches, so it scrolls exactly
   once. Optional nice touch: when `highlight` is set, the data has loaded and no row matches, show one muted line:
   "The submission from the link is not in this list."
10. **`FormStartPanel.tsx`**:
    - **Panel**: replace the outer `<section className="space-y-3 rounded border p-4">` with
      `<Panel data-testid="form-start-panel" className="flex flex-col gap-3">`, with no `title` prop. Keep the `h3`
      styled like the siblings (`text-lg font-semibold text-fg`) and use `text-fg`/`text-muted` tokens for the text. Do
      not add any new style.
    - **Names**: add a helper (not a new map)
      `const cardTypeLabel = (t: string) => BUSINESS_CARD_TYPE_LABELS[t as BusinessCardType] ?? CARD_TYPE_LABEL[t] ?? t;`
      `CARD_TYPE_LABEL` comes from `lib/builder.ts` and `BUSINESS_CARD_TYPE_LABELS` from `@aom/shared`. Use it for the
      card-type `<option>` text and in the summary.
      `formStartSummary` for a workflow becomes
      `` `Makes a card in ${projectName} with the workflow ${workflowName ?? workflowKey} (${cardTypeLabel(cardType)})` ``.
      Keep the prefix "Makes a card in <project>": the existing form-starts E2E asserts it.
    - **Owned only**: `const owned = (projects.data ?? []).filter((p) => p.myRole === 'owner' && p.status === 'active');`
      The project picker lists `owned`. The journey picker lists
      `(journeys.data ?? []).filter((j) => ownedIds.has(j.projectId))`. When the list has loaded and is empty, render
      one line instead of the `<select>`:
      `form-start-no-journey`: "You do not own a project with a journey. Only a project's owner can start its journeys from a form."
      `form-start-no-project`: "You do not own an active project. Only a project's owner can make cards in it from a form."
      With no `<select>`, Save stays disabled because `input()` returns null.
    - **Note under "Start a workflow"**: add `FORM_START_WORDS.workflowNote` =
      "The card gets only a name. Agents cannot read the form's answers, so write on the card what has to be done."
      Render it directly under the `workflow` radio (`data-testid="form-start-workflow-note"`, `text-sm text-muted`).
      Also show it in the read-only view when the current target is a workflow.
11. **`CardDetail.tsx`** (around line 658): after the link, add a line in the same `card-form-submission` block:
    `<p className="text-sm text-muted" data-testid="card-form-note">Agents cannot read these answers. Write on the card what has to be done.</p>`.
    One shared constant in `FORM_START_WORDS` (e.g. `cardNote`) keeps the wording in one place.
12. **`InstanceWaitPanel.tsx`**: build `wait-deadline` from parts:
    ```ts
    const parts = [deadlineText, w.remindersMax && !w.filledAtStart ? `Reminders ${w.remindersSent} of ${w.remindersMax}` : '']
      .filter(Boolean);
    ```
    Render the `<p data-testid="wait-deadline">` only when there are parts, joined with `' · '`. The text
    "Reminders x of y" stays the same, because the journey-waits E2E asserts it.
13. **Help** (`apps/web/src/help/articles/forms.md`, section `{#starts}`): add, in plain words: "A card made by a form
    gets only a name. The agents who work on it cannot read the answers, so open the card and write on it what has to
    be done. On a run or a card, **See where the answers are** opens the form's Share tab at that submission." Check
    `page-help-content.ts:370` (the same topic) and update it if it mentions "Open the answers" (today it does not).

## Risks

- **Leaking another org's submission.** This is covered by the form-scoped `latestDefinition` check plus the
  `org_id` + `form_id` filter on the extra row. The server test proves it.
- **Query key change.** Any `setQueryData` on the exact old key would miss. Grep found none; invalidation is by prefix.
- **Mocks in web tests.** `form-start-workflow-pick.test.tsx` mocks projects without `myRole`, so they would be
  filtered out. Add `myRole: 'owner'` there and in `form-start-panel.test.tsx`. Update the old expectation in
  `form-start-visibility.test.tsx:31` (the hash URL) to the query-string URL.
- **jsdom has no `scrollIntoView`.** The `?.()` call (Ledger pattern) is safe. In the test, stub
  `Element.prototype.scrollIntoView = vi.fn()` and assert it was called.
- **E2E**: `getByRole('link', { name: /answers/i })` in form-starts.spec.ts still matches the new text.
  "Starts the journey …" and "Makes a card in Starts requests" are kept. `Reminders 1 of 1` in journey-waits.spec.ts is
  kept.
- **Runner compatibility**: `fromForm` is optional and older runners drop the unknown key, so it is safe in both
  directions.

## Acceptance criteria → design → test

| AC | Design | Test (builder unless noted) |
|---|---|---|
| Link uses `tab=share&submission=<ID>` | §6 | `form-start-visibility.test.tsx`: `submissionLink()` returns the query form. A CardDetail render (or the helper) is used for the card. |
| Opens Share, scrolls once, marks it; older than 50 too | §1–2, §7–9 | New web test (e.g. `submissions-linked.test.tsx`): render `FormBuilderPage` or `SubmissionsList` at `?tab=share&submission=<ID>` with a mocked list → the Share tab is selected, the request URL carries `submission=<ID>`, the row has `data-linked="true"`/`ring-brand`, and `scrollIntoView` is called once (also after a refetch). |
| Server returns the older row after the org check; another org leaks nothing; 51 newer | §1–2 | Server test in `public-forms-submit.test.ts` (or a new `public-forms-submissions-list.test.ts`): one target and 51 newer rows (one real submit, then SQL copies with later `created_at`). With `?submission=target`: 51 items, target included, the newest 50 unchanged. Without: 50 items, no target. With the id of a submission in another org (insert a row for another org's form, or use the world's second org): 50 items, target absent. The same id through the other org's own form id gives 404. |
| Web test link scroll+mark | §9 | as above |
| "See where the answers are"; old text gone | §6 | Web tests on JourneyInstance references and CardDetail. `grep -r "Open the answers" apps/web/src` is empty. |
| Workflow name and type labels | §3, §10 | `form-start-panel.test.tsx` "summarises a workflow target": `workflowName: 'Build a feature'`, `cardType: 'feature'` → the text has the name and "Feature" and not "(code)". `form-start-workflow-pick.test.tsx`: options show labels (business type such as `enquiry` → "Enquiry"; unknown → raw). |
| Owned only; one line when none; never refused | §10 | `form-start-workflow-pick.test.tsx`/`form-start-panel.test.tsx`: a mix of owner/manager projects → only owned ones are offered; journeys of a manager project are hidden; none left → `form-start-no-project` / `form-start-no-journey`. Server refusal is unchanged (existing `form-starts.test.ts` "refuses…"). |
| Agents note in 3 places | §10, §11, §13 | Panel test: `form-start-workflow-note`. CardDetail test: `card-form-note`. The help article is checked by reading it (manual check in the test plan). |
| Fixed sentence in brief only for form-made cards; no content | §5 | Server test (`form-starts.test.ts`, "start a workflow" block, after the card exists): `buildBrief` (pattern in `api-key-outside-marks.test.ts:169`) → `brief.card.fromForm === true`, `renderShiftPrompt(brief)` contains `FORM_MADE_CARD_NOTE` and not the MARKER answer. A normal card → no `fromForm`, no sentence. Shared unit test on `renderShiftPrompt` with and without the flag. |
| Panel styling, no hard border | §10 | Panel test: `form-start-panel` has `border-line` and `bg-surface`, and no bare `rounded border` class. |
| No reminders line or dot for a filled-at-once wait; others keep it | §4, §12 | `journey-waits-ui.test.tsx`: a wait with `filledAtStart: true, remindersMax: 3, deadlineAt: null` → no "Reminders" and no text starting with "·". A normal open wait with reminders → "Reminders 0 of 3". Server: `form-starts.test.ts` first journey test → `GET …/waits` gives `filledAtStart: true` for visit 1. |
| Hourly-limit E2E passes and the 3 after it run | Point 8 | **Tester** (recorded with `aom e2e-change`): retry-after aware 429 retries, E2E-only env `AOM_FORMS_STARTS_PER_FORM_PER_HOUR=5`, limit read from the API. Run the spec outside the sandbox. |
| form-starts + describe-app E2E, lint, types, unit | all | Builder: `pnpm -r typecheck`, `npx biome check`, web/shared/server vitest for touched files. Tester: both E2E specs. |
| The form-starts behaviour is unchanged | no change in start paths | The existing `form-starts.test.ts`, `form-starts-offline.test.ts` and the form-starts E2E stay green. |

## Recommendation

Build it as one card, as the owner asked. Server and shared: about 80 lines; web: about 150; tests: about 250. The
builder does points 1–7. The tester does point 8 (E2E files) and runs the two E2E specs outside the sandbox.
