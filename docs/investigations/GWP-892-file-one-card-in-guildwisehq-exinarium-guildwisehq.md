# Describe an app: the look of the boards, the CEO's own name, one plain-word fix and the draft cleanup

Design for the follow-up to Describe an app. It covers the two pages (first page and draft page), the CEO name, one
server message and one rule in `checkAppDraft`. Base: `development` at `136c834cd`.

## The question

1. How do the two pages get the look of `describe-1.png` and `describe-2.png` (in
   `docs/design/v2/GW2-round1-boards-corrected.zip`) using only the existing 2.0 pieces?
2. How does the Form panel show the form read only without a second form renderer?
3. Where does the CEO name come from, and which texts change?
4. What fixes the failing `plain-words-notices.test.ts`?
5. How does `checkAppDraft` clear a draft's logo image and a workflow step's playbook?

## Findings

### Boards

- **describe-1** (first page). A dark rounded block across the full content width, with a large white heading "What
  should the app do?" and a lighter line under it. Under that is one white card holding the label "Your idea", the
  text field, the row "Try:" with three pill buttons, and then "Start from a template" (secondary) and "Draft the app"
  (primary), aligned right. Under the card is a blue information box with an icon. "Your drafts" is not on the board,
  so it stays under the box.
- **describe-2** (draft page). The page header ("Draft: …", the line under it, and actions on the right), then a warning
  box "Needs your answer", then a 2×2 grid of panels:
  - **Form: Leave request**: "Open form designer" in the panel header, and the fields as they will look (label, input,
    and "Reason (optional)").
  - **Journey**: rows with a kind icon, "1. Submit form" and a small grey second line.
  - **Who does what**: rows with an icon (a person, or a robot for an agent), the name in medium weight, and what they
    do in small grey text.
  - **Cards and screens**: rows with an icon (inbox, phone, database), the name, and a small second line.

  Each row has a top border, like a list inside the panel.

  Some board contents do not exist in the product: the phone line, the data table and Slack. GWP-891 deliberately left
  them out (`cardsAndScreens` has "No data table, no phone line"), so only the look is copied, not those rows. The note
  text on the board is also different. Keep `W.note`, because the e2e spec asserts it word for word and the card says to
  keep behaviour.

### Code as it is (`136c834cd`)

| Area | File | State |
|---|---|---|
| First page | `apps/web/src/pages/describe-app/DescribeApp.tsx` | `PageHeader` and a `max-w-2xl` column. The note is a `<p>` with an `Info` icon. |
| Draft page | `apps/web/src/pages/describe-app/AppDraftPage.tsx` | Panels "The form" (field list with type badges), "The journey steps" (`<ol>` with a kind badge, and the web hook URL in `step-url-<id>`), "Who does what" (`who: what`) and "Cards and screens" (plain strings). |
| Texts | `apps/web/src/pages/describe-app/words.ts` | `failureText(..., 'ada_paused')` returns `'Ada is paused. Resume her to draft.'`. |
| Fixed Ada | `AppDraftPage.tsx:201` | `Ada is drafting on {computer}…` |
| CEO name | `apps/web/src/components/ceo/useCeoName.ts` | `useCeoName()` gives the configured name or `DEFAULT_CEO_NAME` (Ada). It reads `me.activeOrg.ceoName`. The New project page uses `useCeoName()` (`NewProject.tsx:172/238/317`) with `withCeoName` from `@aom/shared`. |
| Form renderer | `apps/web/src/components/forms/FormRenderer.tsx` | One renderer with `mode: 'preview' \| 'public'`. It is used by the form designer preview and the public page. It has no read-only mode. Its outer `<form>` has a card border, `max-w-xl`, a header (`h2` title) and a Submit button. |
| Server message | `apps/server/src/commands/app-drafts.ts:398` | `throw conflict('draft_not_question', 'Ada did not ask a question')`. The test regex `(?<!Settings > )\bAda\b` (`plain-words-notices.test.ts:96`) refuses it. No test asserts this message. |
| Cleanup | `packages/shared/src/app-draft/check.ts` `checkAppDraft` | It clears storage ids, web hook headers, credentials and `signWith`. It does nothing yet for `settings.logo` or a workflow step's `playbook`. |
| Schemas | `forms/schema.ts:119`: `logo: {imageId: uuid, alt} \| null` (default null). `journeys/schema.ts:42`: `WorkflowStep.playbook?: {key, name}` | `imageId` is required inside `logo`, so the only valid "cleared" state is `logo = null`. |
| Shared UI | `components/ui.tsx` (`PageHeader`, `Panel`), `ui/Callout.tsx` (tones info, warning, danger, success, each with its own icon) | There is no dark title block. The `--ink` tokens (`bg-ink`, `text-ink-strong`, `text-ink-fg`, `bg-ink-active`) exist and are used by `AuthFrame` and `PlatformShell`. |
| Step icons | none | No kind-to-icon map exists. `Desk.tsx` has a local `KIND_ICON` map in the same style. |

### Tests that pin the current page

- **Web** (`apps/web/src/test/describe-app.test.tsx`):
  - Line 168 asserts the panel titles `'The form', 'The journey steps', …`. That is a text change, so the builder updates
    it.
  - Line 275 `getAllByText('Approval')`: the step kind word must stay in the DOM (it can be `sr-only`).
  - Line 297 `findAllByRole('combobox')[0]` must still be the first question control. The question sections must stay
    above the panels, because the form preview adds a disabled `<select>` for dropdown fields.
  - Line 193 `step-url-hook1` must hold the full URL.
- **E2E** (`e2e/tests/describe-app.spec.ts`):
  - Lines 206/212 use the heading role "What should the app do?". The title must stay an `h1`/heading.
  - Line 226 checks `describe-note` with `toHaveText` of the exact note.
  - Lines 272/616 check the panel titles. These change (see the e2e change below).
  - Line 300 checks the heading "Needs your answer" inside `needs-answer`. It must stay a real heading.
  - Lines 276–278 check that the panels contain "Number of days", "Manager approves" and "HR approves".
  - Line 255 checks `Ada is drafting on <computer>`. The e2e organization keeps the built-in CEO name (Ada), so this
    stays true with `useCeoName`. The tester confirms it.
  - Lines 619–629 check at 390 px that the panels share one x position, that there is no sideways scroll, and that the
    buttons fit inside the width.

## Options

### J2: form preview

| Option | For | Against |
|---|---|---|
| A. A third mode `'readonly'` in `FormRenderer` | One renderer. The same field controls, labels, help and file lines as the public page. It is small: wrap the fields in `<fieldset disabled>`, and hide the header, the Submit button and the error summary. | A small change in a shared component. The `preview` and `public` modes must stay byte-identical in behaviour. |
| B. A new list in `AppDraftPage` that draws inputs itself | No change to the forms code | A second renderer, which the card forbids |
| C. Embed `FormRenderer mode="preview"` as it is | No change | It can be typed into and submitted ("Preview only: nothing was sent"), it has a duplicate header and card border, and it shows `*` instead of "(optional)" |

**Choice: A.**

### J3/J4: second lines and icons

| Option | For | Against |
|---|---|---|
| A. Work out the kind and the second line in the web from the draft steps; give the shared rows a `kind` | Uses data the page already has. Shared stays the one place for wording. | A small shared change (additive fields) |
| B. Parse the existing strings ("Desk task: …") in the web | No shared change | Fragile string parsing |

**Choice: A.** The fields are additive. Existing callers (only `AppDraftPage` and the shared tests, which use `.map`
and `.join` on the names) keep working.

### K: CEO name

`useCeoName()`, the same hook as the New project page. `useConfiguredCeoName()` falls back to "CEO" and the New project
page does not use it. The words become functions of the name, so no text holds the fixed word.

## Recommendation and design

### 1. First page (J1, J5): `DescribeApp.tsx`

- Drop `PageHeader`. Call `usePageTitle(W.askTitle)` (from `../../lib/usePageTitle.ts`), because `PageHeader` set the
  tab title.
- Title block, local to the page, built only from tokens:

  ```tsx
  <section data-testid="describe-hero" className="mb-4 rounded-card bg-ink bg-linear-to-br from-ink-active to-ink px-5 py-6 sm:px-7">
    <h1 className="text-2xl font-semibold tracking-tight text-ink-strong sm:text-3xl">{W.askTitle}</h1>
    <p className="mt-1.5 max-w-3xl text-base text-ink-fg">{W.askLead}</p>
  </section>
  ```

  If the gradient utility does not render as expected under Tailwind 4.3, plain `bg-ink` is fine. Do not add new colour
  values.
- One card: `Panel` without a title. It holds, in this order:
  - the Project `Select` (only when the person owns more than one project)
  - the `TextArea` (label, `data-testid="idea"`, `error` and placeholder unchanged)
  - the Try row (`flex flex-wrap items-center gap-2`, buttons `example-<id>`, which may get `rounded-full`)
  - the button row `flex flex-wrap justify-end gap-2`, with `from-template` first and `draft-the-app` second. On a
    phone they may take `max-sm:flex-1`.
  - the "Computers" link when there is no computer
- The note: `<Callout tone="info" data-testid="describe-note">{W.note}</Callout>`. Its text content stays exactly
  `W.note`, because the e2e spec uses `toHaveText`.
- Remove `max-w-2xl`. The page takes the full content width.
- "Your drafts": keep the same `section` (`aria-label`, `data-testid="your-drafts"`, `h2`), links, badges and
  `discard-<id>` buttons, under the note. It may sit in a `Panel` with the same `h2`. Let the rows wrap
  (`flex-wrap`), so a long name and the Discard button fit at 375 px.

### 2. Draft page (J2–J5, K): `AppDraftPage.tsx`

**Header and status**

- Keep `PageHeader`, all buttons and their test ids, and `make-live-note`.
- **Drafting**: `W.drafting(ceoName, computer)` → `` `${name} is drafting on ${computer}…` ``. The phase line stays.
- **Question state**: the Callout `title` becomes `W.asks(ceoName)` → `` `${name} asks:` ``. The question text goes in
  the body (`<p data-testid="question-text">{d.question}</p>`), with the same answer field and button under it.
- **Failed**: `failureText(d.failure, computer, ceoName)`. `ada_paused` →
  `` `${name} is paused. Start ${name} again on the Team page, then try again.` `` This drops "her", because a custom
  name has no known pronoun. It matches the New project page's "Start her again on the Team page" with the pronoun
  removed.
- `const ceoName = useCeoName();` must be called before the early returns for loading and error (hook order).

**Needs your answer**

Keep `<section data-testid="needs-answer">` and its `<h2>Needs your answer</h2>`, but render it inside
`<Callout tone="warning">` (the `h2` goes in the Callout children, not in `title`, so it stays a heading). Keep it
above the panels. `AnsweredQuestions` is unchanged.

**Panels**

Keep the `data-testid="panels"` grid `grid-cols-1 md:grid-cols-2 gap-4`. Use `Panel padding="none"` for the list
panels, so the rows can have their own `border-t` like the board.

**Form panel (J2)**

- Title: `` `Form: ${draft.form.settings.title}` ``.
- `actions`: the existing `open-form` button ("Open form designer", same condition and behaviour) or the existing
  `In the designer` link.
- Body: `<FormRenderer definition={draft.form} mode="readonly" />`.

**`FormRenderer` `mode: 'readonly'`**

- The type becomes `'preview' | 'public' | 'readonly'`.
- The root is a `<form noValidate onSubmit={(e) => e.preventDefault()} aria-label={settings.title} data-testid="form-readonly" className="flex flex-col gap-4">`.
  It has no card border, no `max-w`, no `Header`, no error summary and no Submit button.
- The fields are wrapped in `<fieldset disabled className="contents">`. That natively disables every input, select,
  textarea, radio, checkbox and file input, so nothing can be typed, chosen or sent.
- Labels: a required field shows no star. A field that is not required shows ` (optional)` after the label (in the
  `label` and in the `legend` for radio and checkbox), as on the board. `preview` and `public` keep the star exactly as
  today.
- Dropdowns: a closed disabled `<select>` hides its choices. In `readonly` mode, add under it
  `<p className="text-sm text-muted" data-testid={`choices-${field.id}`}>Choices: {options.join(', ')}</p>`. Radio and
  checkbox already list their options.
- `onChange` and `onBlur` are never called (the controls are disabled). No state logic changes.
- Keep `pub` logic as `mode === 'public'`, so `readonly` takes no public-only path.

**Journey panel (J3)**

- Title "Journey", with the existing `In the designer` link as the action.
- An `<ol>` of rows `flex items-start gap-3 border-t border-line px-4 py-3` (the first row has no border), each with
  `data-testid="journey-step-<id>"` and `data-kind={s.kind}`.
- Icon: a local `STEP_ICON: Record<string, LucideIcon>`, with `aria-hidden`:
  - `gate` → `UserCheck`
  - `wait` → `Hourglass` (`ClipboardList` when `waitFor.kind === 'form'`)
  - `workflow` → `Workflow`
  - `webhook_call` → `Webhook`
  - anything else → `CircleHelp`

  Next to it, `<span className="sr-only">{stepKindWord(s.kind)}</span>`. That keeps the web test's
  `getAllByText('Approval')` working and gives screen readers the kind.
- First line: `` `${i + 1}. ${s.label}` `` (`text-sm font-medium`).
- Second line (`text-xs text-muted`, `data-testid="step-line-<id>"`): `stepLine(s, d.choices)`, a new pure function in
  `words.ts`:
  - **gate**: `approverName(s.approver, members)`, which gives "Not chosen yet" when no approver is set (see the shared
    section below).
  - **wait**: the form wait is `` `Waits for the form, up to ${durationWords(s.duration)}` ``. Without a form it is
    `` `Waits ${durationWords(s.duration)}` ``. With no duration it is `'Waits until the condition is met'`.
    `durationWords({amount, unit})` gives "1 day", "2 days", "3 hours", "1 week" (singular when the amount is 1). It is a
    new small function in `words.ts`.
  - **workflow**: the workflow name from `d.choices.workflows` by `workflowKey`. Without a key, "Not chosen yet".
  - **webhook_call**: keep the existing `data-testid={`step-url-${s.id}`}` element, with `break-all`, and the text
    `` `${W.sendsTo} ${s.url}` `` (the full address). With no URL, "Address not given yet".

**Who does what (J4)**

Rows have the same structure as the journey rows: icon, `r.who` (`text-sm font-medium`), and `r.what` (`text-xs
text-muted`, first letter shown in upper case). The icon comes from the new `r.kind`:

- `person` → `User`
- `role` → `Users`
- `workflow` → `Bot`
- `computer` → `Laptop`
- `unset` → `CircleHelp`

**Cards and screens (J4)**

Rows from the new shared `cardsAndScreenRows(draft)` (`{kind, name, what}`). Icons:

- `form` → `ClipboardList`
- `desk_task` and `desk_question` → `Inbox`
- `card` → `SquareKanban` (or `LayoutGrid`)
- `run` → `Route`

**Phone (J5)**

The grid is already one column under `md`. The rows use `min-w-0` and `[overflow-wrap:anywhere]` on the texts, and the
URL keeps `break-all`. Inside the panels, `inputCls` is `w-full`. Check that nothing has a fixed width.

### 3. Texts: `words.ts`

- Add `drafting: (name: string, computer: string) => …`, `asks: (name: string) => …`, `durationWords` and `stepLine`.
- Change `failureText(f, computer, ceoName)`.
- Wording rules: no fixed CEO name, no "her" or "his".
- `DescribeAppButton.tsx` uses only `W.button`. Keep the `W` keys it reads.

### 4. Shared: `packages/shared/src/app-draft/check.ts`

**M: cleanup in `checkAppDraft`**

```ts
// A logo image and a playbook are never the draft's to choose: the owner sets them in the designers.
formDef.settings.logo = null;            // next to the storage clearing (line ~178)
// in the step loop, workflow branch:
delete s.playbook;
```

`logo.imageId` is required by `FormSettingsSchema`, so clearing it means `logo = null`. That is also the schema default
and what every sample draft already has. Nothing else changes. Because `toDto`, `applyAppDraftResult`, `makeAppLive` and
the runner (`apps/runner/src/app-draft/draft.ts`) all go through `checkAppDraft`, the rule applies everywhere. Update
the doc comment above `checkAppDraft`, which lists what is dropped.

**Panel helpers (additive)**

- `export function approverName(a: JourneyApprover | undefined, members): string`, with the logic moved out of
  `whoDoesWhat` (`undefined` → "Not chosen yet"). `whoDoesWhat` uses it.
- `whoDoesWhat` rows get `kind: 'person' | 'role' | 'workflow' | 'computer' | 'unset'`:
  - the form wait row "Project owner" → `role`
  - "The person on the record" → `person`
  - a gate → `unset` without an approver, `person` for a member, `role` otherwise
  - a workflow → `workflow`
  - a web hook → `computer`
- `export function cardsAndScreenRows(draft): { kind: 'form' | 'desk_task' | 'desk_question' | 'card' | 'run'; name: string; what: string }[]`.
  The `name` values are exactly today's strings. Suggested `what` texts:
  - form → "Where people send a request"
  - desk task → "Tells the project owner to send the link"
  - desk question → "Asks the approver to decide"
  - card → "A workflow works it on the board"
  - run → "Shows where each request is"

  `cardsAndScreens(draft)` stays, as `cardsAndScreenRows(draft).map((r) => r.name)`, so existing callers and tests are
  unchanged.
- Export the new names from `app-draft/index.ts` if it re-exports explicitly.

### 5. Server (L): `apps/server/src/commands/app-drafts.ts:398`

```ts
throw conflict('draft_not_question', 'there is no question to answer');
```

The code and the helper (409 conflict) stay the same. Also make the comments at lines 2, 93 and 396 neutral ("the CEO's
own question" → "the drafting question"). The test does not require this, but it keeps the file clean.

## Tests (builder)

**Shared** (`packages/shared/test/app-draft.test.ts`, `describe('checkAppDraft')`):

1. Logo and playbook are cleared. Take `sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS)`, set
   `form.settings.logo = { imageId: CONN, alt: 'Logo' }`, and push a workflow step
   `{ kind:'workflow', id:'s9', label:'Book it', workflowKey:'support', fieldsIn:[], playbook:{ key:'pb', name:'PB' } }`.
   After `checkAppDraft`, `logo` is `null` and the `s9` step has no `playbook` key.
2. Nothing else changes. The same draft with and without the logo and playbook (with the `s9` step in both) gives
   `toEqual` results.
3. A draft without these values: `logo` stays `null`, and no step gains a `playbook`.
4. `whoDoesWhat` kinds, and `cardsAndScreenRows` names equal `cardsAndScreens`.

**Server**: the full server suite. `plain-words-notices.test.ts` turns green. If there is a test that answers when
there is no question, add or adjust one asserting 409 and the code `draft_not_question`.

**Web** (`apps/web/src/test/describe-app.test.tsx`, extended):

- **J2**: build a draft whose form has a required `short_text`, an optional `long_text` and a `dropdown` or `radio`
  field with options. Check inside `form-readonly`:
  - every label is shown
  - "(optional)" appears only on the optional field
  - the choices are shown (`choices-<id>` or the radio labels)
  - every control is `disabled`, and there is no `form-submit`
- **FormRenderer**: a small test (it can live in the existing form-renderer test file) that `preview` still shows `*`
  and Submit (a regression guard for the other modes).
- **J3**: steps gate with an approver (Owner), gate without one ("Not chosen yet"), a wait of 2 days ("Waits 2 days"),
  a form wait ("up to 7 days"), a workflow with `choices.workflows` naming it, and a web hook with a URL (full address
  in `step-url-<id>`). Check `data-kind`, "1. <label>" and each `step-line-<id>`.
- **J4**: each row of Who does what and Cards and screens has its name and its small line.
- **K**: mock `/api/auth/me` with `activeOrg.ceoName: 'Nova'`, the same pattern as `team-page.test.tsx`
  (`ceoName: 'Morgana'`). In the drafting, `failed` + `ada_paused` and question states, the text contains "Nova" and
  does not match `/\bAda\b/`. Without a configured name, it says "Ada" (the fallback).
- Update line 168 to the new titles `` `Form: ${title}` `` and "Journey". Keep every other assertion.

**E2E**: the tester updates the two panel-title loops in `describe-app.spec.ts` (recorded with `aom e2e-change`).
Nothing else in the spec needs a change if the organization's CEO is named Ada.

## Acceptance criteria and where they are met

| AC | Where |
|---|---|
| First page matches describe-1 at 1280 | §1 (title block, one Panel, info Callout, full width, Your drafts under it). The tester's screenshot. |
| Draft page matches describe-2 at 1280 | §2 (warning box, four panels with row lists). The tester's screenshot. |
| Form panel: labels, inputs, choices, (optional), read only | §2 J2 and `FormRenderer` `readonly`. Web test J2. |
| Journey: icon, number and label, second line per kind | §2 J3 (`STEP_ICON`, `stepLine`). Web test J3. |
| Who does what, Cards and screens: icon, name and line | §2 J4 and the shared `kind`/`what`. Web and shared tests. |
| 375: one column, buttons reachable, no sideways scroll | §1 and §2 J5. The e2e phone test (390) plus the tester at 375. |
| CEO name, not Ada | §2 K and §3, using `useCeoName` like New project. Web test K. |
| Neutral server message, same status and code | §5 |
| `plain-words-notices` and the server suite green | §5. The full server suite. |
| `checkAppDraft` clears the logo and playbook, with a shared test, and closes f3d882a5 | §4. Shared tests 1–3. |
| GWP-891 behaviour, test ids and rules unchanged | All existing test ids kept. Only new ids added: `describe-hero`, `form-readonly`, `choices-*`, `journey-step-*`, `step-line-*`, `question-text`. |
| e2e describe-app passes, spec changed only for text | The `aom e2e-change` for the panel titles |
| New web tests for J2, J3 and K | The Tests section |
| Screenshots at 1280 and 375 | The tester |

## Risks

- **`FormRenderer` is shared with the public form and the designer preview.** Every new branch must check
  `mode === 'readonly'`, so `preview` and `public` render exactly as before. The existing form-renderer and public-form
  tests must stay green.
- **Hook order.** `useCeoName()` must be called before `if (q.isLoading) return`.
- **Combobox order in the web test (line 297).** The needs-answer section must stay above the panels.
- **The e2e panel-title text** ("Form: Leave request"): the leave draft's form title is "Leave request" (the e2e checks
  that heading at line 392). The tester asserts the title through the draft, not a guess.
- **The board shows a phone row and a data table row that do not exist.** Do not add them. GWP-891 forbids them, and
  the e2e checks that there is no "data table".
- **The help text in `help/page-help-content.ts` still says "Ada writes the draft".** That is the help panel, not a
  Describe page, so it is out of scope here. Leave it unchanged.
