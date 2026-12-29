# GWP-867: offline agent tile text too faint (owner's card 235, 2.0 UAT)

## Question

On the Team page (org chart: chart view, list view, DevOps panel) the tile of an agent whose computer is offline
is drawn at 80 % opacity. Its small grey text then falls below WCAG AA 4.5:1, and the axe check of
`e2e/tests/org-chart.spec.ts` fails when the computer is off. How do we make the text readable while the tile still
looks offline, with no new colours, no layout change and no text change? Which other places in `apps/web/src` dim an
offline, paused or switched-off item that holds readable text?

## Findings

### The offline tile

`apps/web/src/components/orgchart/AgentTile.tsx:54` adds `opacity-80` to the whole `<button>` when
`agent.status === 'offline'`. Every text in the tile is drawn at 80 % over the area behind it. That is
`bg-sunken/60` over the canvas in the chart (`ChartCanvas.tsx:35`), the canvas in the list, and `bg-sunken/50` in the
DevOps panel (`DevopsPanel.tsx:22`).

The offline cues that do not use opacity are already there and stay:

- the avatar gets `grayscale` (`AgentTile.tsx:69`, passed to `Face` as `className`);
- the status line reads "Offline" with the `WifiOff` icon (`STATUS_META.offline`, tone `neutral` → `text-subtle`);
- the ring is `ring-line` (grey) instead of a status colour;
- the tile has `data-status="offline"`.

Nothing else in the chain dims the tile. `pages/OrgChart.tsx`, `ChartCanvas.tsx`, `ListView.tsx`, `DevopsPanel.tsx`
and `Face.tsx` have no opacity. The department boxes behind the chart use `bg-surface/70`, which is only a background
alpha, and the tile paints its own solid `bg-surface`. The paused CEO state uses only `border-dashed` plus the
"Paused" line (`text-warning-soft-fg`), with no opacity.

### Measured contrast (WCAG 2.x relative luminance, token values from `apps/web/src/tokens.css`)

The tile background is `bg-surface`. The "before" values blend the text and the tile at 80 % over the real backdrop
behind the tile.

| Text on the offline tile | Token | Light before → after | Dark before → after |
| --- | --- | --- | --- |
| Agent name | `text-fg` | 9.84 → 18.10 | 10.17 → 15.43 |
| Role · seniority | `text-muted` | 4.66 → 7.71 | 5.77 → 8.33 |
| "Offline" status line | `text-subtle` | **3.70** → 5.62 | **4.01** → 5.53 |
| Computer name (11 px) | `text-subtle` | **3.70** → 5.62 | **4.01** → 5.53 |

The values are the same within 0.05 in the chart, list and DevOps backdrops. 3.70 matches the 3.7:1 the card
reports. The "after" values equal the design system's own table (`docs/design/ui/design-system.md` §1.2:
subtle on surface 5.6 / 5.5). Removing the opacity alone therefore meets 4.5:1 in both themes, and no colour token
needs to change.

### Opacity audit of `apps/web/src`

I grepped every `opacity` in `apps/web/src` (`*.tsx`, `*.ts`, `*.css`) and checked each one. The list below covers
every hit. "Before" is text at that opacity over its own background; "after" is the same text without the opacity.

**In scope, under 4.5:1, to fix (remove the opacity, keep the cue that does not use opacity):**

| File:line | Component / state | Readable text | Before L / D | After L / D | Cue that stays |
| --- | --- | --- | --- | --- | --- |
| `components/orgchart/AgentTile.tsx:54` | Agent tile, computer offline (`opacity-80`) | name, role, "Offline", computer name | 3.70 / 4.01 (subtle) | 5.62 / 5.53 | grey avatar, "Offline" + WifiOff icon, grey ring |
| `components/shell/OrgSwitcher.tsx:128` | Org switcher item, org suspended or cancelled (`opacity-70`, an enabled button) | org name (`fg`), role · status (`subtle`) | subtle 3.00 / 3.37; on the active row's `bg-sunken` 2.79 / 3.19 | 5.62 / 5.53; on sunken 4.93 / 5.06 | the words " · suspended" / " · cancelled" |
| `pages/Ledger.tsx:268` | Retired ledger entry (`opacity-60` on the whole entry) | meta line (`subtle`), body (`fg`), `muted` text, "Retired" badge | subtle 2.49 / 2.81, muted 2.90 / 3.80, fg 4.74 / 6.22, neutral badge 2.99 / 4.16 | subtle 5.62 / 5.53, badge 8.50 / 8.78; linked (`bg-brand-soft`) subtle 4.75 / 4.69 | "Retired" badge, the retire reason, no Retire button |
| `pages/Agents.tsx:462` | Agent card: own model line while a workstation override is on (`line-through opacity-60`), i.e. the own model is switched off | runtime · model · effort · computer (`subtle`, mono 12 px) | 2.49 / 2.81 | 5.62 / 5.53 | `line-through`, the override badge (line 459), the `title` |
| `components/schedules/ScheduleWizard.tsx:131` | Action tile the chosen trigger rules out (`opacity-60` on the whole disabled tile-radio) | the reason "Not available with this trigger." (`muted`) | 2.94 / 3.72 | 7.71 / 8.33 | `opacity-60` moves to the icon and the title only (title `fg` at 60 %: 4.84 / 6.14); `cursor-not-allowed`, `disabled` |

**Exempt: labels or parts of disabled form controls (the card excludes them, and WCAG 1.4.3 exempts inactive
components):**

| File:line | What | Note |
| --- | --- | --- |
| `components/agents/ProjectAccess.tsx:100` | label of a disabled checkbox (`blocked` → `disabled`) | exempt, unchanged |
| `components/orgsettings/InviteDialog.tsx:90` | label of the disabled "Admin" radio | exempt, unchanged |
| `components/schedules/ScheduleWizard.tsx:990` | project select locked while editing (`pointer-events-none opacity-70`) | a locked form control; its label and value are `fg` and read 6.84 / 7.99 at 70 % (no hint for this action), so above 4.5; unchanged |
| `components/cards/MoveToSheet.tsx:127` | disabled button for the current stage | exempt, unchanged |
| `components/interests/InterestCard.tsx:27` | label of the active switch, disabled when not manageable or archived (`opacity-80`) | exempt; the text is `fg` and reads 9.67 / 10.17 at 80 % anyway; unchanged |
| `components/environments/Choice.tsx:34`, `crew/CrewPicker.tsx:66`, `orgsettings/OrgModePicker.tsx:33`, `ui/Menu.tsx:61` (`data-[disabled]`), every `disabled:opacity-*` | disabled controls | exempt, unchanged |

**Not a dimmed state, out of scope:**

- `components/forms/FormCanvas.tsx:147` and `components/ProjectRankList.tsx:160`: the item being dragged, only during
  the drag.
- `pages/Agents.tsx:420`: an icon-only button on the avatar, faded until hover; no text.
- `components/chat/AgentTurn.tsx:115,196`: actions hidden until hover (`opacity-0`), not dimmed.
- `components/ui.tsx:328`: a spinner icon.
- `components/hr/Charts.tsx:45,118`, `components/auth/AuthFrame.tsx:18`, `components/auth/LoginArt.tsx:7`, the
  `index.css` animations and `lib/secure.ts:32`: graphics, animations or a hidden helper.
- `pages/project/ProjectOverview.tsx:80,82`, `pages/ProjectEnvironments.tsx:491`,
  `components/workstations/AddWorkstationWizard.tsx:159,190`, `components/discovery/PhaseStepper.tsx:46`,
  `components/discovery/QuestionCard.tsx:93,130`, `components/ui/Chips.tsx:27`: opacity used as a text tone on a
  coloured background in its normal state, not as an offline, paused or off cue. The card does not cover these, so
  they are not changed here.

## Options

1. **Remove the opacity only** (recommended). All tile text goes to ≥ 5.5:1 in both themes. The offline look stays
   through the grey avatar, the grey ring and the word "Offline". No new colour, layout or text.
2. Keep the opacity and darken the offline text with stronger tokens (for example `text-muted` instead of
   `text-subtle`). This leaves the name and badges dimmed, needs a different class for each status, and the card asks
   for the opacity to go. Rejected.
3. Swap the opacity for a different tile background (`bg-sunken`). That is a new visual treatment and close to a
   design change, and subtle on sunken is only 4.93. Rejected.

## Design (to build)

### Product changes (apps/web only, class removals only)

1. `apps/web/src/components/orgchart/AgentTile.tsx`: delete the line `agent.status === 'offline' && 'opacity-80',`
   from the button's `cx(...)`. Keep the `grayscale` on `AgentAvatar` and everything else.
2. `apps/web/src/components/shell/OrgSwitcher.tsx`: delete `suspended && 'opacity-70',` (line 128). Keep the
   `suspended` variable, which still adds " · {status}" to the role line.
3. `apps/web/src/pages/Ledger.tsx:268`: drop the `${retired ? 'opacity-60' : ''}` part of the class string, so it
   becomes something like ``className={`px-4 py-4 ${linked ? 'bg-brand-soft ring-2 ring-brand' : ''}`}``. Keep
   `data-retired`, the "Retired" badge and the reason.
4. `apps/web/src/pages/Agents.tsx:462`: change the suffix from `' line-through opacity-60'` to `' line-through'`.

No server, shared, token, layout or text change. In total this is about 4 changed lines of product code plus tests.

### Data model / API

Unchanged.

### Tests (builder: unit; tester: E2E)

Web unit tests live in `apps/web/src/test/` (vitest + Testing Library + jsdom). There is no `orgchart` test yet.

- **New `apps/web/src/test/org-chart-agent-tile.test.tsx`** (the card's "next to AgentTile", following the repository
  convention of putting tests in `src/test/`). Render `AgentTile` with an `OrgChartAgent` fixture (type in
  `@aom/shared`; `avatarSeed` set, `workstation: { id, name: 'Budget Box', online: false, unpaired: false }`,
  `status: 'offline'`).
  - Assert that the tile and every descendant have no class matching `/(^|\s|:)opacity-/` and no inline `opacity`
    style (walk `tile.querySelectorAll('*')` plus the tile itself; check `className` (SVG `className` is an object,
    so use `getAttribute('class') ?? ''`) and `style.opacity`).
  - Assert that the text "Offline" and the computer name are rendered.
  - Assert the grey avatar: `await screen.findByTestId('face')` has the class `grayscale`. `Face` renders initials
    until the face style has loaded, so await the face or call `loadFaceStyle('notionists')` first, as
    `avatar-picker.test.tsx` does.
  - Online case (`status: 'idle'`, `workstation.online: true`): no `grayscale` on the face, no opacity, no "Offline"
    text, so the online tile is unchanged and distinguishable.
  - Paused case (`paused`): `border-dashed` and "Paused" still shown, no opacity (guards the paused CEO).
- **`apps/web/src/test/ledger-edit.test.tsx`**, in the existing "retires the entry and lists it ..." case: assert
  that the retired row's `className` has no `opacity-` (next to the existing `ledger-retired` assertion). Optionally
  reword the comment "greyed out" to "marked Retired".
- **Agents page**: in a test that already renders the Agents page (for example the setup of
  `agent-workstation-removed.test.tsx` or `crew-agents-page.test.tsx`), add an agent with `workstationOverride` and
  assert that `agent-model` has `line-through` and no `opacity-` class.
- **OrgSwitcher**: render it (or the shell, as `mobile-shell.test.tsx` does) with a suspended org in `me.orgs`, open
  the popover, and assert that the suspended item shows "· suspended" and has no `opacity-` class.
- **E2E (tester, existing spec, recorded with `aom e2e-change`)**: in `e2e/tests/org-chart.spec.ts`, run the axe
  check with an agent's computer offline, in the light and the dark theme, on the chart view and the list view.
  - Take the computer offline with `stopRunnerAndWait(api)` from `e2e/support/runner.ts`. It is a no-op wait when
    no runner is connected.
  - Then assert `tile(page, 'Bud')` has `data-status="offline"`, so the test proves the offline state.
  - Switch the theme the way `menu-colours.spec.ts` does (`document.documentElement.dataset.theme = 'dark' | 'light'`,
    or the `guildwise-theme` localStorage key before `goto`).
  - Run `new AxeBuilder({ page }).include('main').analyze()` and expect no serious or critical violations.
    `color-contrast` is "serious", so the existing filter catches it.
  - `main` also contains the DevOps panel, so it is covered too.
  - Put the new test after the existing list-view test, so the earlier tests keep their online state.

### Acceptance criteria → design

| Criterion | Met by |
| --- | --- |
| No opacity on the offline tile or on any ancestor or child holding text (chart, list, DevOps) | change 1; one component serves all three hosts; ancestors checked (none dim); unit test walks the tile |
| Every tile text ≥ 4.5:1 in light and dark | measured after the change: 5.62 / 5.53 minimum (table above); E2E axe in both themes |
| Grey avatar and the word Offline stay | `grayscale` and `STATUS_META.offline` untouched; unit test asserts both and the online contrast case |
| Axe check passes with a computer offline, light and dark | E2E change recorded for the tester |
| Handoff lists the other places with contrast, fixes those under 4.5 | audit tables above; changes 2–4 with their tests |
| No new colours, layout or texts | only class removals; no token, markup or string change |

### Risks

- **Offline is less striking.** With full opacity, the offline tile differs from an online one by the grey
  (greyscale) avatar, the WifiOff icon and the word "Offline", which is the cue the card asks for. Working,
  blocked and needs-a-new-workstation agents also have a coloured ring. An idle online agent has the same grey ring
  but a coloured face and "Idle".
- **Ledger retired entries look like live ones apart from the badge.** The "Retired" badge, the reason and the
  missing Retire or Edit actions stay, and retired entries only appear behind "Show retired". Accepted by the card
  ("keep the existing non-opacity cue").
- **E2E state.** Stopping the runner in `org-chart.spec.ts` affects later tests in the same file. Only the Settings
  link test follows, and it does not need the runner. Other spec files start their own runner (`startRunner`), as
  `stopRunnerAndWait` documents.
- **Collision.** GWP-834 (web wording) may touch `Ledger.tsx` or `Agents.tsx` text. These edits are class-only, so a
  conflict would be trivial.

### ScheduleWizard reason line (fixed in this card)

`ScheduleWizard.tsx:131` showed, on a disabled option, the reason why it cannot be chosen at 2.94 / 3.72. The reason
is information a person needs, so it is fixed here: the opacity is kept on the icon and the title only, and the reason
reads 7.71 / 8.33.
