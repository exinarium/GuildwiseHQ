# GWP-804: Remove "Ask DevOps" from the top bar and the tour

## Question

The desktop top bar still shows an **Ask DevOps** button that is not in the 2.0 design, and the first tour has a step
pointing at it. The owner confirmed both must go. Contextual Ask DevOps / Fix with DevOps entry points (cards, Desk
items, workstations, DevOps panel, Fix buttons) stay. What exactly changes, what stays, and is stored tour progress
affected?

## Findings

### Where the top-bar entry lives

`apps/web/src/components/shell/AppShell.tsx`

| Lines | What | Decision |
| --- | --- | --- |
| 4 | `Wrench` imported from `lucide-react`; used only by the top-bar button in this file | remove from the import |
| 26 | `import { AskDevOpsProvider, useAskDevOps }` | **keep** (see below) |
| 95-97 | `<AskDevOpsProvider>` wraps `Shell` | **keep**: every contextual `AskDevOpsButton` (Desk, CardDetail, DevOpsPanel) calls `useAskDevOps()`, which is a no-op without this provider |
| 104 | `const askDevOps = useAskDevOps();` | **keep**: still used by the command palette context (line 512) |
| 346-358 | the desktop top-bar button (`data-testid="ask-devops-button"`, `data-tour="ask-devops"`, `terms.askDevOps`, Wrench icon) wrapped in a stray `{ ... }` | **remove the whole block** |
| 512-513 | `onAskDevOps` / `askDevOpsLabel` passed to `CommandPalette` | **keep**: the card forbids touching the command palette (GWP-805 owns it) |

The **phone** top bar (`data-testid="mobile-topbar"`, lines 375-413) has only Back, title, `PageHelpButton`,
`LiveIndicator` and Menu. `MobileTabBar.tsx`, `Sidebar.tsx` and `nav-config.ts` have no Ask DevOps entry (the `Wrench`
in `nav-config.ts` is the icon of another nav entry, unrelated). So on phone widths there is nothing to remove; the
requirement is met by a test that asserts the absence.

### Tour

`apps/web/src/lib/tour.ts`: `ASK_DEVOPS` step (lines 235-241, `id: 'ask-devops'`, `target: 'ask-devops'`) and the
`common` list on line 361 `[PALETTE, PAGE_HELP, ASK_DEVOPS, HELP]`. The platform tour (`PLATFORM_STEPS`) does not
include it. Remove the constant and its entry in `common`. Step numbering is computed at runtime
(`Tour.tsx` `shownIndex` / `shownTotal`), so the counter is right without further changes.

Note the `PAGE_HELP` body ("The help button in the top bar...") and `HELP` stay as they are; GWP-802 (same group) owns
the rewording of tour texts for the 2.0 screens.

### Stored tour progress (mid-tour users)

The server stores `{ status, step }` per user, `step` being an **index** into the client-built list
(`apps/server/src/queries/me.ts` `tourOf`, `tour_status` / `tour_step`). The client clamps on resume
(`Tour.tsx` `resume`: `Math.min(saved.step, total - 1)`) and Help only offers Resume when `0 < step < total - 1`
(`pages/Help.tsx` lines 90-93).

Effect of removing one step at the position before `help` (manager/member list: index 12 of 15; guest: index 9 of 12):

| Saved step (old list) | Resumes at (new list) | Effect |
| --- | --- | --- |
| before `ask-devops` | same step | unchanged |
| `ask-devops` (12) | `help` (12) | lands on the step that followed it: correct |
| `help` (13) | `done` (13) | one step ahead; Help shows Replay instead of Resume (13 = total-1). Harmless |
| `done` (14) / anything larger | clamped to `done` | finishes |

No index points to a missing element and nothing can go out of range. The list already shifts the same way whenever a
user's `navIds` change (a feature switched on or off), so this is the existing, accepted behaviour. **No server change
and no data migration.** A unit test pins it (see Tests).

### Help and in-app copy that names the top-bar button

| File | Line | Change |
| --- | --- | --- |
| `apps/web/src/help/articles/devops-and-hygiene.md` | 23 | drop "click **Ask DevOps** in the top bar,". Suggested: "You can ask it from the place you are working on: choose **Ask DevOps...** in the command palette (Ctrl K), or use the **Ask DevOps** button on a card, on a desk item or on the workstation." Rest of the paragraph unchanged |
| `apps/web/src/help/articles/chat-with-agents.md` | 34 | replace "The quickest way in is **Ask DevOps** in the top bar, which attaches the page you are on." with "The quickest way in is **Ask DevOps** on a card, a desk item or the workstation (or **Ask DevOps...** in the command palette), which attaches what you are looking at." |
| `apps/web/src/help/articles/getting-started.md` | 86 | the top-bar list becomes: the search box (the command palette), the **?** button (what is on this page), **Ask** followed by your CEO's name (Owner only, see `AskCeoButton`) and **Chat**. Keep the links; move the DevOps link out or drop it. Do not describe colours or other GWP-803 changes |
| `apps/web/src/help/articles/getting-started.md` | 54 | the tour summary lists "**Ask DevOps** for help with your workstation" as a tour stop: remove that item |
| `apps/web/src/whats-new/entries/2026-10-10-ask-devops.md` | 7 | "Click Ask DevOps in the top bar, the command palette, ..." → drop "the top bar,". The What's new list is reachable from Help (`/help/whats-new`), so it counts as in-app help; a minimal wording fix, keep title and date |
| `docs/USER-GUIDE.md` | 1106 | same sentence as devops-and-hygiene.md; drop the top-bar mention. `docs/guide/guide.html` is generated from it: run `node docs/guide/assemble-guide.mjs` (no PDF build needed) or apply the identical one-line edit to `guide.html` |

Checked and **left unchanged**: `help/page-help-content.ts` line 536 is the **card page's** Ask DevOps button
(contextual, stays) and line 1227 is the DevOps panel on the workstation (stays); `getting-started.md` line 4 keyword
`ask devops` (still a valid search word, the article mentions the palette entry); `your-ceo.md` line 70 is the **Ask**
(CEO) top-bar button, not DevOps; `board-and-cards.md`, `desk.md`, `workstations-and-installer.md`,
`install-troubleshooting.md` describe contextual buttons.

### What must keep working (no change)

`components/devops/AskDevOps.tsx` (provider, dialog, `AskDevOpsButton`, `useAskDevOps`), `components/DevOpsPanel.tsx`,
`pages/Desk.tsx` (Ask DevOps about this), `pages/CardDetail.tsx` (two buttons, incl. the phone actions sheet),
`components/devops/FixWithDevOps.tsx` and its users, the palette entry, `terms.askDevOps` in
`packages/shared/src/orgs/terms.ts` (still used by the palette label, the dialog title and the default button label).
Nothing in this list loses a caller.

### Unused code after the change

Only the `Wrench` import in `AppShell.tsx`, the `ASK_DEVOPS` constant in `tour.ts`, and the `'ask-devops'` target in the
tour test helper. `useAskDevOps`, the provider and `terms.askDevOps` stay used.

## Options

1. **Remove the button and the step; keep the provider, hook and palette entry (recommended).** Smallest change, meets
   every requirement, respects the "do not touch the palette" constraint and GWP-805's ownership.
2. Also remove the palette entry. Rejected: the card explicitly excludes the command palette; that is GWP-805's call.
3. Move the provider down into the pages that use it. Rejected: the dialog must survive page-level re-renders and is
   used by three unrelated pages; the shell is the right owner.
4. Re-key stored tour progress by step id (server change). Rejected: the index model already tolerates list changes
   (clamping, and navIds already shift it); a migration is not justified for one removed step near the end.

## Design (for the builder)

### Product changes

1. `apps/web/src/components/shell/AppShell.tsx`: delete lines 346-358 (the `{ <button ... ask-devops-button ...> }`
   block) and `Wrench` from the lucide import. Leave the provider, `useAskDevOps` and the palette context alone.
2. `apps/web/src/lib/tour.ts`: delete `ASK_DEVOPS`; `const common = [PALETTE, PAGE_HELP, HELP];`.
3. Help and copy edits from the table above.

### Unit tests (vitest, `apps/web/src/test`)

| Test file | Change | Covers |
| --- | --- | --- |
| `tour.test.tsx` lines ~30-46 and ~74-90 | remove `'ask-devops'` from the expected manager and guest lists | AC2 |
| `tour.test.tsx` new `it` in "the tour steps" | for `manager`, `member`, `guest` (ALL_NAV and MEMBER_NAV) and `platform`: no step has `id` or `target` `'ask-devops'`, and no step's `title`/`body` matches `/Ask DevOps/i`; every step with a `target` is either `nav-*` for an id in the nav set, or one of the shell targets `palette` / `page-help` (and `platform-*` for the platform tour) | AC2 ("every step targets an element that exists") |
| `tour.test.tsx` `mountWithout` (~line 478) | drop `'ask-devops'` from `targets` | keeps the harness honest |
| `tour.test.tsx` new `it` | saved `{ status: 'dismissed', step: 12 }` (the old `ask-devops` index for the manager list) → Resume opens on `Help centre`; Next until the dialog closes ends `completed`. And a saved step past the end (e.g. 99) resumes on the last step and Finish completes | constraint "mid-tour users"; AC2 "completes without errors" |
| `mobile-shell.test.tsx` new `it` in "the app shell on a desktop" and one in the phone describe | after mount, `queryByTestId('ask-devops-button')` is null, `queryByRole('button', { name: /Ask DevOps/ })` is null inside `tablet-header` / `mobile-topbar`, and `document.querySelector('[data-tour="ask-devops"]')` is null (open the Menu drawer on the phone and check there too) | AC1 |
| `mobile-shell.test.tsx` (or a small new test) | inside the real `AppShell`, render a route element `<AskDevOpsButton />`, click it, `findByRole('dialog', { name: 'Ask DevOps' })` appears: proves the shell's provider still serves contextual buttons after the top-bar button is gone | AC3 |
| existing `ask-devops.test.tsx`, `business-mode.test.tsx` ("Ask DevOps on a card", "on a desk item"), `fix-with-devops.test.tsx`, `palette.test.tsx` | unchanged; must stay green | AC3, regression |
| `help.test.tsx` | if it snapshots article text, update; add an assertion that the articles `devops-and-hygiene`, `chat-with-agents`, `getting-started` do not match `/Ask DevOps.{0,40}top bar/` (the raw markdown, so `**` is inside the gap) | AC4 |

Run: the shell tests (`mobile-shell`, `card-back-shell`, `releases-badge-shell`, `safe-area`, `nav-shell`), `tour`,
`help`, `setup-hub`, `ask-devops`, `fix-with-devops`, `business-mode`, `palette`, then the full web suite.

### E2E specs (tester, not the builder)

Two existing specs assert the removed button; recorded with `aom e2e-change`:

- `e2e/tests/business-mode.spec.ts` lines 108-115: "workstations and Ask for technical help stay" checks
  `ask-devops-button` is visible with aria-label `Ask for technical help`. Change to: `ask-devops-button` has count 0;
  keep the business-words check by opening the command palette (Ctrl K) and expecting `Ask for technical help...`.
- `e2e/tests/platform.spec.ts` line 169: same visible check on `/settings/more`; change to count 0 and, if the intent
  should stay, the palette entry check.
- `e2e/tests/tour.spec.ts` only checks `Step N of` with a free total; no change expected.

### Acceptance criteria mapping

| AC | Met by |
| --- | --- |
| Top bar shows no Ask DevOps on desktop or phone | AppShell block removed; phone never had one; mobile-shell tests |
| Tour has no Ask DevOps step and completes | `ASK_DEVOPS` removed; tour tests for ids, targets, resume and completion |
| Contextual Ask DevOps / Fix with DevOps still shown and open the flow | provider kept in the shell; new in-shell dialog test plus existing card/desk/fix tests |
| Help no longer names a top-bar button | help, what's new and user-guide edits; help test |
| Automated tests | table above |

## Risks

- **Same-file overlaps.** GWP-803 edits `AppShell.tsx` (top bar, mobile top bar); GWP-800 and GWP-802 (same group,
  first-tour) edit `tour.ts`, `Tour.tsx` and `tour.test.tsx`; GWP-805 edits `CommandPalette.tsx`. Edits here are small and
  local (one JSX block, one import name, one constant, one list); merge conflicts, if any, are trivial. No ordering
  dependency is needed. Whoever lands second keeps both intents (e.g. GWP-802's reworded texts plus this removal).
- **Removing the provider by mistake** would silently break every contextual button (`useAskDevOps` falls back to a
  no-op). The in-shell dialog test guards this.
- **Business view**: the top-bar button was the only always-visible "Ask for technical help" entry. It remains in the
  palette and on cards, Desk items and workstations, which is what the owner asked for.
