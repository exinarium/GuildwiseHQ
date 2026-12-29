# Settings and the involvement page still say "Ada" when the CEO has another name

## Question

Since the earlier CEO-name work, the main menu, the Desk and the chats show the name the organization gave its CEO. The
Settings area (menu entry, breadcrumb, the `/settings/ada` page) and the involvement setup page still show the fixed name
"Ada". How do these places, and any other user-facing fixed "Ada" left in `apps/web/src`, get the configured name? The
same helpers must be used, "Ada" must stay the fallback, and the server, desktop app and terminal installer must
keep working unchanged.

## Findings

### The helpers that already exist

- `apps/web/src/components/ceo/useCeoName.ts`: `useCeoName()` returns `me.data?.activeOrg?.ceoName ?? DEFAULT_CEO_NAME`.
  It reads the cached `/api/auth/me` query (`useMe`), so it is available to every role and starts no new request.
  - While `me` is loading, or when there is no CEO (`ceoName: null`, see `apps/server/src/orgs/summary.ts:96`), it
    returns `'Ada'`.
  - Gap: `??` does not catch an empty string. An agent saved with the name `''` or `'  '` would come back as `''` or
    `'  '`. The server's own `ceoName()` (`apps/server/src/push/ceo-name.ts`) already does
    `r?.name?.trim() || DEFAULT_CEO_NAME`.
- `packages/shared/src/ceo/decided-for-you.ts`:
  - `DEFAULT_CEO_NAME = 'Ada'`.
  - `withCeoName(s, name)` replaces the whole word "Ada" (also in "Ada's", never inside "Adapter"). An empty name leaves
    the text unchanged.
- `apps/web/src/lib/terms.ts`: `useOrgTerms().reword(s)` = `withCeoName(rewordForOrg(s, view), ceoName)`. It reads the
  same `me` cache.

The existing pattern is to write the texts with "Ada" and swap the name when they are shown:
- `withCeoName(CONST, ceoName)` in a component.
- `t.reword(...)`.
- A name parameter with a default of `DEFAULT_CEO_NAME` (`lib/schedules.ts`, `chipText`).

`InvolvementTab` already follows this for one text, `withCeoName(X.noCeo, ceoName)`. The rest of the tab does not.

### The four named places

| Place | Today | Text with "Ada" |
| --- | --- | --- |
| `pages/settings/SettingsLayout.tsx:30` | `SETTINGS_NAV` entry `label: 'Ada'`, rendered as is in the desktop list and the phone pills | menu label |
| `components/shell/Breadcrumbs.tsx:151` | `crumbsFor` returns `{ label: 'Ada' }` for `/settings/ada` | crumb, and through `AppShell.tsx:262` (`pageName = crumbs.at(-1)?.label`) the page name in the phone header |
| `pages/settings/SettingsAda.tsx` | `INVOLVEMENT_PAGE_TITLE` (`'Ada'`), `INVOLVEMENT_PAGE_SUB`, member view `X.memberTitle`, `X.memberLine` | title, sub, member texts |
| `components/ceo/InvolvementTab.tsx` (rendered by SettingsAda) | only `X.noCeo` is wrapped | level `line`/`help` (all three levels), `V.ada` ("Ada decides", segmented options and badges), `INVOLVEMENT_KINDS_SUB`, kind `line` (`budget_extension`, `hiring`), `GW.line`, `GW.confirmTitle`, `INVOLVEMENT_ALWAYS_YOURS_SUB` (the five `INVOLVEMENT_ALWAYS_YOURS` rows have no "Ada"; `INVOLVEMENT_RELEASE_LINE` is not rendered in the web), `INVOLVEMENT_TEAM_NOTE`, `X.handToAda`, `X.seeWhatAdaDid`, `X.switchConfirmTitle`, `X.switchConfirmLine`, `X.switchConfirm`, toasts `X.savedAdaDecides`, `X.savedAskMe`, `X.savedGoWithOn`, `X.savedGoWithOff` |
| `components/ceo/LevelChangeDialog.tsx` (rendered by InvolvementTab) | none wrapped | `S.nowDecides`, `S.keep`, `S.closing` (and any other `S.*` with Ada) |
| `pages/SetupInvolvement.tsx` | none wrapped | `W.subline` ("Settings > Ada"), `W.levels[l].line`, `W.ada` (switch button text and aria-label), `W.asksYouAbout`, `W.alwaysYoursLines` (last line), `W.setLine(...)` ("Change in Settings > Ada.") |

### Who else uses the shared involvement words

`packages/shared/src/ceo/involvement-words.ts` is imported outside the web app by:
- `apps/server/src/ceo/commands.ts`, `involvement-setup.ts`, `routing.ts`
- `apps/server/src/commands/devops-ada.ts`
- `apps/desktop/src/core/controller.ts`, `involvement-step.ts`
- `apps/runner/src/setup/*.ts` and `apps/runner/src/runner.ts`

The desktop app and the terminal installer show these words before the organization's name is known to them. If the
constants became functions or changed shape, every one of these callers would have to change. That is outside the card's
scope and breaks the rule that callers must keep the same output.

### The sweep: other fixed "Ada" in `apps/web/src`

How the sweep was done:
- `grep -rnP "['\"\`>][^'\"\`]*\bAda\b" apps/web/src` for string literals.
- A second grep for JSX text lines.
- Excluded from both: tests, `help/`, `page-help-content`, `glossary`, `whats-new/entries` and comments.
- Each hit's render path was then checked for `withCeoName`/`reword`/`useCeoName`.

**Already correct (rendered through a helper), no change:**
- `components/ceo/AuthorityTab.tsx` `CLASS_NOTE` (wrapped at :228)
- `ReportingTab.tsx` hints (:143)
- `orgchart/ChartCanvas.tsx` `EDGE_LABEL` (:180)
- `lib/discovery.ts` (its consumers wrap)
- `lib/schedules.ts`
- `lib/tour.ts` (Tour.tsx wraps title and body)
- `lib/videos.ts` (SectionVideo uses `t.reword`)
- `Documents.tsx:125` and `devops/CardDevOpsRequests.tsx:69`: `agentName ?? 'Ada'` falls back on a name the server sends,
  which is correct.

**Must change (a named CEO can exist on these pages):**

| # | File:line | Text |
| --- | --- | --- |
| S1 | `components/shell/MobileTabBar.tsx:202,208` | phone tab `label="Ada"`, `aria-label="Ada is working"` (owner only) |
| S2 | `components/shell/Sidebar.tsx:197,205,214` | "Ask Ada or search" (tip, aria-label, text) |
| S3 | `components/ceo/AuthorityTab.tsx:180,184` | `INVOLVEMENT_EXTRA.authorityLink` "Open Settings > Ada", `authorityPointer` (not wrapped today) |
| S4 | `pages/desk/words.ts:22` via `Desk.tsx:807` | `DESK_WORDS.noRecommendation` |
| S5 | `pages/Desk.tsx:1611` | "Ada recommends: approve" (tool install) |
| S6 | `pages/Desk.tsx:2073` | "Ada recommends" (`RecommendedLine`) |
| S7 | `components/QaDeskItem.tsx:77`, `components/ApprovalDeskItem.tsx:151` | "Ada recommended sending it back: …" (wrap the fixed part only, see Risks) |
| S8 | `pages/Documents.tsx:79,132` | "Ada: {verdict}", "You took Ada's decision back; …" |
| S9 | `pages/Backlog.tsx:174,485` | "Ada suggests: …", "Dropped by Ada" |
| S10 | `pages/ConsultationDetail.tsx:38,53,176` | "Waiting for Ada", fallback name `'Ada'`, "Waiting for Ada's approval; …" |
| S11 | `components/DependenciesPanel.tsx:60` | "Waits for Ada" |
| S12 | `components/DesignGatePanel.tsx:102,126` | `DECIDER_WORD.ada`, "Ada decides the design." |
| S13 | `lib/ceo.ts:14,24` via `components/ceo/MemoryTab.tsx:73,185` | "decided by Ada", "Ada's decisions" |
| S14 | `components/crew/words.ts:7,21,23` via `CrewPicker.tsx:81`, `pages/Team.tsx:117`, `pages/Agents.tsx:234` | "Ada's pick", "So far it is you and Ada", empty text |
| S15 | `components/team/words.ts:23,26,54,74,78` via `components/team/AdaSuggestion.tsx` (and any other importer) | "Ada suggests: …", "Ada picks these…", "Ada's suggestion could not load.", "Paused by Ada" |
| S16 | `components/team/AdaSuggestion.tsx:109` | `<Avatar name="Ada" />` (initials and alt text) |
| S17 | `pages/project/ProjectStack.tsx:96` | "Ask Ada to change it" |
| S18 | `components/home/sections.tsx:272` | "Tell Ada what you want to build. She plans it…" |
| S19 | `components/chat/AgentTurn.tsx:164` | "Not answered: Ada gave up" |
| S20 | `pages/new-project/words.ts:12,39,65,78,79,80,132` via `NewProject.tsx`, `PlanView.tsx`, `Projects.tsx` | the CEO drafts the plan here, so the CEO exists. This flow is also reached from Projects with a named CEO. |

S20 contradicts the planning note, which grouped `pages/new-project/*` with the pre-CEO setup pages. These texts say
the CEO is drafting, so the CEO exists. They are also reached from Projects long after setup. The fallback is "Ada"
anyway, so wrapping them changes nothing for an organization without a named CEO.

**Deliberately left as "Ada":**
- `components/setup/hubCopy.ts:60`: the setup hub before a CEO exists (the card says keep).
- `apps/web/src/mocks/**`: mock data ("Ada Admin", a person's name). Not product text.
- `help/**`, `page-help-content`, `glossary`: help (GWP-838).
- `whats-new/entries.ts`: already rendered through `withCeoName` (GWP-834).
- Code names:
  - the route `/settings/ada`
  - `SettingsAda`, `GoWithAda*`, `AdaSuggestion`, `adaActive`, `handToAda`, `seeWhatAdaDid`
  - test ids such as `tab-ada`, `settings-ada`
  - the switch value `'ada'`
- Comments.

## Options

**A. Swap the name where the text is shown (recommended).** Keep every shared constant as it is, written with "Ada".
In the web components, wrap them with `withCeoName(text, ceoName)` using `ceoName = useCeoName()`. Plain components can
also use `t.reword`. For pure functions (`crumbsFor`), add an optional `ceoName` parameter.
- Pros:
  - This is the GWP-834 pattern.
  - No change to `packages/shared`, so the server, desktop and runner output is byte-identical (that criterion holds by
    construction).
  - No conflict with GWP-841, which touches the shared CEO helpers.
  - No new name source.
- Cons: each render site must remember to wrap. A test guard covers that (see Tests).

**B. Turn the involvement constants into functions `(name = 'Ada') => …`.** This breaks the import shape for the
server, desktop and runner callers (`INVOLVEMENT_WORDS.levels[l].line` becomes a call), widens the change to three more
apps and invites drift.
- Rejected.

**C. A second "named" copy of the words built by `withCeoName` in shared (`involvementWordsFor(name)`).** This doubles
the surface and adds a new helper.
- Not needed when A works.

## Recommendation and design (option A)

### 0. Harden `useCeoName` (one line, same helper, not a new lookup)

```ts
export function useCeoName(_enabled = true): string {
  const me = useMe();
  return me.data?.activeOrg?.ceoName?.trim() || DEFAULT_CEO_NAME;
}
```

This matches the server's `ceoName()`. It covers "a CEO without a name never shows an empty name" for every caller,
including those that print `{ceoName}` directly.

Still always pass texts through `withCeoName(text, ceoName)` rather than printing `ceoName` in place of a word.

### 1. Settings menu: `pages/settings/SettingsLayout.tsx`

Keep `SETTINGS_NAV` as data (label stays `'Ada'`, so the `settings-health.test.tsx` label-list test stays green).

In `SettingsLayout()`:

```tsx
const ceoName = useCeoName();
const label = (s: string) => withCeoName(s, ceoName);
...
{label(n.label)}            // desktop list and phone pills
```

The `/settings/ada` link and the member filter (`n.to !== '/settings/ada'`) are unchanged. Import `useCeoName` from
`../../components/ceo/useCeoName.ts`.

### 2. Breadcrumb: `components/shell/Breadcrumbs.tsx`

Add a sixth optional parameter to `crumbsFor`:
- `crumbsFor(pathname, search, projects, card?, terms = ORG_TERMS.dev, ceoName = '')`
- Row: `['/settings/ada', () => [{ label: 'Settings', to: '/settings' }, { label: withCeoName('Ada', ceoName) }]]`

With `''` the label stays "Ada" (existing `breadcrumbs.test.ts` calls stay green).

Callers:
- `Breadcrumbs` (:171): `crumbsFor(pathname, search, projects, card, t, useCeoName())`
- `AppShell.tsx:261`: pass `useCeoName()` too, so the phone header page name follows.

Both are components, so the hook is allowed at the top level. In AppShell, add the call next to `useOrgTerms()` at
:137, never inside a condition.

### 3. CEO settings page: `pages/settings/SettingsAda.tsx`, `components/ceo/InvolvementTab.tsx`, `components/ceo/LevelChangeDialog.tsx`

- SettingsAda:
  - `const ceoName = useCeoName(); const n = (s: string) => withCeoName(s, ceoName);`
  - Wrap `INVOLVEMENT_PAGE_TITLE`, `INVOLVEMENT_PAGE_SUB`, `X.memberTitle`, `X.memberLine`.
- InvolvementTab already has `ceoName`. Add the local `n` and wrap every text listed in the table above:
  - `VALUE_OPTIONS` labels: it is a module constant, so build the options inside the component, or map
    `label: n(o.label)`.
  - Both `V[value]` badges.
  - The texts inside `ConfirmDialog` (title, confirm label, body).
  - The toast messages: wrap the result of `X.savedAdaDecides(label)` etc. These hold only fixed kind labels, so
    wrapping the whole string is safe.
- `INVOLVEMENT_QUESTION`, the level titles and `INVOLVEMENT_ALWAYS_YOURS_TITLE` have no "Ada". Wrapping them anyway is
  harmless and simpler: wrap every shared involvement text rendered in these three files.
- LevelChangeDialog: add `const ceoName = useCeoName()` and wrap every `S.*` text with "Ada". It is a component, so the
  hook is fine.

### 4. Involvement setup page: `pages/SetupInvolvement.tsx`

Add `const ceoName = useCeoName()` at the top with the other hooks (before the early returns). Wrap with
`withCeoName(..., ceoName)`:
- `W.subline`
- `W.levels[l].line`
- `W.ada` (button text and aria-label)
- `W.asksYouAbout`
- each `W.alwaysYoursLines` item (keep `key={t}` on the raw text)
- `W.setLine(...)`
- `W.kindLines`, `W.neverAsked`: wrap for safety

**The words file `packages/shared/src/ceo/involvement-words.ts` is not changed.** The rendered "involvement wording"
shows the name because of the wrapping. No shared test is needed (test plan item 6 applies only if the file changes).

### 5. Sweep (S1–S20)

Same mechanism:
- In components: `useCeoName()` plus `withCeoName(CONST, ceoName)`, or `t.reword(...)` where the component already
  uses `useOrgTerms`.
- Plain functions that build a text (`triageBadge` in Backlog, `RecommendedLine`'s `who`, `memorySourceLabel`): add a
  `ceoName` argument with the `DEFAULT_CEO_NAME` default (as `lib/schedules.ts` does), or wrap their result at the
  component.

Notes per place:
- S1 MobileTabBar: `label={withCeoName('Ada', ceoLabel)}` with `const ceoLabel = useCeoName()`. Do not reuse the local
  `ceoName`: it is `null` for a disabled CEO, and the tab is still shown then. Same for the aria-label.
- S2 Sidebar: `withCeoName('Ask Ada or search', useCeoName())` in all three places. Check `RailTip`/tour ids: the testid
  `sidebar-search` stays.
- S10 ConsultationDetail: `pending.label` is a module map. Wrap at render. Line 53 `people.get(id) ?? ceoName`.
- S12 DesignGatePanel: `DECIDER_WORD[by.role]` and the "Ada decides the design." text. Wrap at render.
- S16 AdaSuggestion: `<Avatar name={ceoName} />`.
- S18 home sections: wrap the paragraph's fixed text. "She" stays (see Risks).
- S20 new-project: wrap at each render site (`NewProject.tsx`, `PlanView.tsx`, and `Projects.tsx:201`, whose empty state
  `W_EMPTY_LINE` says "Ada picks…"; also `W_LEAD` on the new-project page). For `W_CANNOT_REACH(computer)`, wrap the template result. The computer name is the user's, so build it as
  `withCeoName(W_CANNOT_REACH('{c}'), name).replace('{c}', computer)`, or simpler: change the arrow to take the CEO name
  `(computer, ceo = DEFAULT_CEO_NAME) => \`${ceo} could not reach ${computer}.\``. This file is web-only, so a parameter
  with a default is fine.

The builder must re-run the two sweep greps at the end. They must list every remaining hit in the closing note, in the
two groups the card asks for (changed / left with reason). Start from the lists in this report.

## Risks and traps

- **User text must not be reworded.** `withCeoName` replaces every whole-word "Ada". Never wrap a string that already
  contains a user-written part (S7 `reason`, `doc.ceoRecommendation.why`, card titles, computer names). Wrap the fixed
  part, then concatenate.
- **Pronouns.** Texts say "her"/"she" ("What Ada does on her own…"). The card forbids text changes beyond the name, so
  pronouns stay. Mention this in the closing note as a possible follow-up. Do not change it here.
- **Hook order.** `SetupInvolvement` and `InvolvementTab` return early. Call `useCeoName()` before the first `return`.
- **Existing tests now see a named CEO.**
  - `ceo-fixtures.tsx` `meFor()` already sets `ceoName: 'Cora'`, and `stubApi` serves it at `/api/auth/me`. Once
    SettingsAda, InvolvementTab and LevelChangeDialog swap the name, the `'Ada …'` assertions in
    `settings-ada-involvement.test.tsx` change to "Cora". Lines 90–131, 140–162, 182, 192, 208 (server message, stays),
    236, 257, 273, 355, 362–363 and others.
  - The me query loads asynchronously next to the policy query. To avoid a race:
    - Seed the cache in that test's render helper (`qc.setQueryData(meKey, meFor(role))`, as `business-terms-walk` and
      `ceo-name-words` do).
    - Then update the assertions to "Cora".
  - Do not change `meFor` to `null`: other suites rely on "Cora".
- Other suites that render touched components can also flip from "Ada" to "Cora"/"Max" if they seed a named me:
  - `settings-health.test.tsx` (nav), `setup-hub.test.tsx` (SetupInvolvement, no Ada assertions today)
  - Desk/Team/Backlog/Documents/Agents tests for S4–S20
  - Run the full web suite and fix only assertions where the fixture has a named CEO.
- **GWP-841** also edits `packages/shared/src/ceo` (`withCeoName`). This design changes nothing in shared, so there is
  no conflict.
- **GWP-838's** plain-words scan: the wrapped texts keep their wording. No new words are introduced.
- E2E specs that assert "Ada" in Settings/Sidebar would only see a different name if the E2E org has a named CEO. The
  builder does not touch `e2e/`. If the tester finds one, it is the tester's change.

## Tests (unit, vitest + Testing Library, `apps/web/src/test`)

New file `ceo-name-settings.test.tsx`:
- Use the `renderWithMe` pattern from `ceo-name-words.test.tsx`: `QueryClient` with `qc.setQueryData(meKey, me)`.
- Stub fetch for `/api/ceo/policy` and the setup checklist (reuse `stubApi` from `ceo-fixtures.tsx`, but seed `meKey`
  with `ceoName: 'Morgana'` / `null`).

Cases:
1. SettingsLayout at `/settings`:
   - With 'Morgana', the "Settings sections" nav has a link named "Morgana" with href `/settings/ada`, and no link named
     "Ada". The phone pills the same.
   - With `null`: "Ada".
   - With `'  '`: "Ada" (useCeoName hardening).
2. Breadcrumbs:
   - `crumbsFor('/settings/ada', '', [], undefined, ORG_TERMS.dev, 'Morgana').at(-1)?.label === 'Morgana'`.
   - Without the argument: 'Ada'.
   - Render `<Breadcrumbs projects={[]} />` at `/settings/ada` with 'Morgana' and check the text.
3. SettingsAda (owner, policy stub):
   - With 'Morgana': heading "Morgana", sub contains "Morgana", segmented option "Morgana decides", "Hand to Morgana...",
     "See what Morgana did", and the team note.
   - Assert `screen.queryByText(/\bAda\b/)` is null over the `settings-ada` container (`container.textContent` must not
     match `/\bAda\b/`).
   - Member view: `"Morgana's settings are for owners and admins"`.
   - Level dialog: open it and check that its text has no `\bAda\b`.
   - With `null`: heading "Ada".
4. SetupInvolvement (todo hub stub):
   - With 'Morgana': the subline says "Settings > Morgana". Open the sheet: buttons named "…: Morgana". The text of
     `setup-involvement` has no `\bAda\b`.
   - With `null`: "Settings > Ada".
5. Loading: do not seed `meKey`, and keep the `/api/auth/me` fetch pending (never-resolving promise). The settings menu
   link reads "Ada" and no nav link has an empty name.
6. Sweep: one assertion per place S1–S20 with 'Morgana':
   - Extend the existing component tests where they exist, or add small render cases in the same new file.
   - Pure helpers (`crumbsFor`, `triageBadge` if exported, `memorySourceLabel`) can be unit-tested directly.

Regression:
- Full `apps/web` unit suite, typecheck and lint.
- `packages/shared` and `apps/server` suites: they must stay green untouched (no shared change), so run them once to
  confirm.

## Acceptance criteria → design

| Criterion | Covered by |
| --- | --- |
| Settings menu reads Morgana | §1, test 1 |
| Breadcrumb reads Morgana | §2, test 2 |
| SettingsAda title and all CEO texts say Morgana, none Ada | §3 (SettingsAda + InvolvementTab + LevelChangeDialog), test 3 |
| Involvement setup page and shared wording say Morgana | §4 (wrapped at render), test 4 |
| No CEO / no name / loading shows Ada, never empty | `useCeoName` fallback + §0 trim, `withCeoName` no-op on empty, tests 1–5 |
| Same helpers, no new lookup | only `useCeoName`/`withCeoName`/`t.reword`, no new query |
| Sweep, closing note lists changed and kept | §5 S1–S20 and the "left as Ada" list above, test 6 |
| `/settings/ada` and code names unchanged | routes, `SETTINGS_NAV.to`, component, file and testid names untouched |
| Help unchanged | `help/**`, `page-help-content`, `glossary` excluded |
| Server and other callers same output | `involvement-words.ts` not changed |
| Tests added, suites green | Tests section |
