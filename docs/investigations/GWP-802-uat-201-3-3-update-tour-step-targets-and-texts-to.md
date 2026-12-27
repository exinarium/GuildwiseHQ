# GWP-802: Tour step targets and texts for the 2.0 screens, and hiding the version-1 videos

Part 3 of UAT card 201 (GWP-786). Web only (`apps/web`). No server, `/me` or shared-schema change.
Base read: `development` at 717ded846; re-checked against 995ab27dd after GWP-800 landed (section 8).

## 1. The question

1. Does every tour step point at the element it describes on the 2.0 shell, and does its text describe the 2.0 screen?
   The UAT named three wrong ones: Home ("opens the board of the project you worked on last"), Ask DevOps (names
   "Ask followed by your CEO's name", which is a different button), and Help (target `nav-settings`).
2. How do we hide the version-1 videos in the tour and in Help, with no empty player, link or text left, so that
   a new 2.0 recording can be shown again by only marking it current?

## 2. Findings

### 2.1 Tour steps (apps/web/src/lib/tour.ts) against the 2.0 shell

What the 2.0 shell renders (AppShell + Sidebar + UserMenu, nav-config `buildNav`):

| data-tour | Where | Present |
|---|---|---|
| `nav-home`, `nav-desk`, `nav-projects`, `nav-agents`, `nav-journeys`, `nav-forms`, `nav-settings` | Sidebar `Item` (main menu + footer) | always (Journeys/Forms per role/features) |
| `nav-health` | `HealthLine` | always |
| `user-menu` | `UserMenu` trigger, bottom of the sidebar | always (drawer on a phone) |
| `palette` | top bar "Search Ctrl K" | tablet and up only |
| `page-help` | top bar "?" (`PageHelpButton`) | always (mobile header too) |
| `ask-devops` | top bar wrench button, label `terms.askDevOps` | tablet and up only |
| `platform-nav-*`, `page-help`, `platform-help` | PlatformShell header | billing/support only when the hosted extension adds them (`ext.platformNav`) |

Help in 2.0 is not in the main menu: it is a `moved` entry (Settings > More pages), in search (Ctrl K) and in the
account menu (`UserMenu`, item "Help", `data-testid="menu-help"`, `to="/help"`). There is no `nav-help` element.

Step by step (manager/member/guest order: video, welcome, home, desk, projects, agents, journeys, forms, health,
settings, palette, page-help, ask-devops, help, done):

| Step | Target | Verdict |
|---|---|---|
| `video` | none | Text promises the 3-minute video; the video shows version 1 → must not be shown (see 2.2). |
| `welcome` | none | OK. |
| `home` | `nav-home` | Target OK. **Text wrong**: 2.0 Home (`pages/Home.tsx`, GW2-01-SPEC s5.11) is "does anything need me, and is the team working": greeting, Finish setting up, the Desk banner, current project, stats, projects, Live now. It does not open a board. |
| `desk` | `nav-desk` | OK. |
| `projects` | `nav-projects` | OK (Projects page owns board, backlog, settings, ranking). |
| `agents` (title Team) | `nav-agents` | OK. |
| `journeys`, `forms` | `nav-journeys`, `nav-forms` | OK. |
| `health` | `nav-health` | Target OK. **Text slightly wrong**: says "click Add a workstation" on Computers under Settings; the 2.0 Settings > Computers button is "Add a computer" (`components/health/words.ts` `addComputer`). |
| `settings` | `nav-settings` | Target OK. **Text out of date**: the 2.0 Settings page opens on the overview and has its own menu (Computers, AI accounts, Code hosting, Tools, Phones and watches, Ada, Organization), then Your account and More pages (`pages/settings/SettingsLayout.tsx`). The current text says "Computers, Releases, ... under More pages". |
| `palette` | `palette` | OK on tablet/desktop; on a phone the element is absent and the existing grace-skip passes it. |
| `page-help` | `page-help` | OK. |
| `ask-devops` | `ask-devops` | Target OK. **Text wrong**: says "the button is Ask followed by your CEO's name". The button is "Ask DevOps" (business view: "Ask for technical help", `terms.askDevOps`), a wrench. "Ask <CEO>" is the separate `AskCeoButton` (Owner only) and the submit button inside the dialog. The card title also says "Ask DevOps" in business view while the button there reads "Ask for technical help". |
| `help` | `nav-settings` | **Target wrong** (points at Settings) and text says "Help is under Settings". |
| `done` | none | OK ("Setup not finished" exists in `HealthLine`; the setup page steps match). |
| Platform steps | `platform-nav-*`, `page-help`, `platform-help` | All exist in PlatformShell; `platform-nav-billing` and `platform-nav-support` only in the hosted build (extension). |

"If the element is not present the step is skipped" (AC1) **already works**: `Tour.tsx` skips a step whose
target does not turn up within `TOUR_TARGET_GRACE_MS` (1 s), leaves it out of the counter, and Back passes it
(tests in `tour.test.tsx` "a step whose element is not on the page"). No new mechanism is needed for targets;
the gap is a test that proves every target exists in the rendered 2.0 shells (AC5).

The `NAV_STEPS` entries that are not in `SIDEBAR_ORDER` (board, backlog, workstations, ceo, ...) are never shown
in 2.0; they are left alone (no step uses them).

### 2.2 Videos

- Registry: `lib/videos.ts` `SECTION_VIDEOS` (36 entries). `published` means "the files are recorded" (the
  registry tests assert it equals the files existing). Every reader goes through `publishedVideo`, `videoForNav`,
  `videosForArticle`, `videoForPath`, except **`GettingStartedVideo` (Help home and the getting-started article),
  which is not gated at all**: it shows whenever the media manifest lists the slug.
- Which videos are version 1: **all of them.** Every file under `media/videos/` was last committed on 2026-11-22 or
  before; the 2.0 navigation shell landed on 2026-12-16 ("Rebuild the navigation shell: main menu, health line,
  phone tabs and More pages on Settings"). No recording has been made of the 2.0 screens. This matches the card
  ("The videos show version 1"). The planner's open question "which videos" is answered by the repository.
- Where videos (or text about them) reach the user:
  1. Tour: the `video` step (player + text "Watch the 3-minute getting-started video ... Watch it now"), and the
     section video inside a step card (`videoForNav(step.videoNav ?? step.id)`; the platform welcome uses
     `videoNav: 'platform'`).
  2. Help home: `<GettingStartedVideo />` at the top.
  3. Help article `getting-started`: `<GettingStartedVideo />` above the text; section videos after headings via
     `videosForArticle`; and prose that exists only for videos: `## The overview video {#overview-video}`,
     `## The training video {#training-video}` (8-chapter list), `## Videos {#videos}` ("There are 30 short
     videos"), plus video sentences in `## The tour {#the-tour}` ("Its first step is the getting-started video ...",
     "you can watch the video again any time from Help").
  4. Every other article with a section video (via `videosForArticle`).
  5. Page help panel: `PageVideo` "Watch the video" button; and the `/help` page-help entries "Getting started
     video" and "Tour replay ... It starts with the getting-started video" (`help/page-help-content.ts`).
  6. What's new (Help > "See what's new", and the popup): `2026-10-10-tour-starts-with-video.md` and
     `2026-10-10-training-video.md` promise the video and link to `#the-tour` / `#training-video`.
- The registry test "points every section video at ... a real Help anchor" requires each entry's `help` anchor
  to exist as a heading, so the video headings must stay in the markdown (hide at render time, do not delete).

## 3. Options compared

### 3.1 How to mark a video as "shows version 1"

| Option | How | For | Against |
|---|---|---|---|
| A. Unpublish (`published: false`) | flip the existing flag | zero new code | Breaks the meaning of `published` (files exist) and its test; `GettingStartedVideo` is still ungated; re-showing means remembering which were "real" unpublished ones. |
| B. Boolean `current` per entry | `current: false` on all | simple | Next redesign (3.0) needs a manual sweep of 36 flags again. |
| **C. `screens` version per entry + one `CURRENT_SCREENS` constant** (recommended) | `screens: 1` on every entry, `CURRENT_SCREENS = 2`; shown when `published && screens >= CURRENT_SCREENS` | Re-showing a video = set `screens: 2` in the commit that adds the new recording (same place the recording task flips `published` today). A future redesign hides everything by bumping one constant. `published` keeps its meaning and test. | One more field on 36 entries. |
| D. Version in the media manifest | `media/build-manifest.mjs` writes the version | data lives with the files | Touches the media image build (another release path, GWP-121 constraints); out of scope for a web bug. |

### 3.2 How the tour leaves out the video step

| Option | For | Against |
|---|---|---|
| Remove `VIDEO` from `tourSteps()` when hidden | simplest | Shifts every saved step index by one (`me.user.tour.step` is an index): a tour in progress at deploy time, and GWP-800's "continue after reload", would resume one step off. The card says step order/IDs used for resuming stay valid. |
| **Keep the list; treat the step as unavailable** (recommended) | Indices unchanged; reuses the existing `missing` mechanism (left out of the counter, passed by Next/Back) | A few lines in `TourProvider` where the skipped set is reset, where the tour starts, and in the continue offer's label. |

### 3.3 Help target

| Option | For | Against |
|---|---|---|
| **`user-menu` (the account menu, which holds Help)** (recommended) | Exists on every 2.0 layout (sidebar, rail, phone drawer); one click from Help; no new UI | Lights the menu, not the Help item itself; the text must say so. |
| Add a Help entry to the sidebar footer (`nav-help`) | Literal "points at Help" | Reverses the 2.0 navigation decision (Help moved to More pages); product/owner decision, touches nav tests and the video registry "one nav per video" rule. Not for a bug card. |
| Open the account menu during the step and light `menu-help` | Exact | Radix DropdownMenu is modal; it fights the tour dialog's focus and GWP-800's open-window detection. Fragile. |
| `page-help` / Ctrl K | exists | Already used by other steps; misleading. |

## 4. Recommendation and design

### 4.1 `apps/web/src/lib/videos.ts`

```ts
export interface SectionVideoEntry {
  ...
  /** Set to true in the commit that adds the recorded files. */
  published: boolean;
  /**
   * The product screens the recording shows (1 = before the 2.0 navigation). Shown only when it is at least
   * CURRENT_SCREENS; a new recording of the current screens sets it to CURRENT_SCREENS.
   */
  screens: number;
}

/** The screens version the app has now; recordings of older screens are kept but not shown. */
export const CURRENT_SCREENS = 2;

/** Recorded, and recorded on the current screens. */
const shown = (e: SectionVideoEntry | undefined): e is SectionVideoEntry =>
  !!e && e.published && e.screens >= CURRENT_SCREENS;
```

- Add `screens: 1` to all 36 entries (no exceptions: see 2.2).
- `publishedVideo`, `videoForNav`, `videosForArticle`, `videoForPath` use `shown(e)` instead of `e.published`.
  Keep the exported names (fewer call-site changes); update their doc comments and the file header to say
  "published and on the current screens".
- Help sections that exist only for videos, hidden while none of their videos is shown:

```ts
/** Help sections (`article#anchor`) that only talk about videos: shown while at least one of these videos is. */
const VIDEO_SECTIONS: Record<string, () => string[]> = {
  'getting-started#overview-video': () => [OVERVIEW_SLUG],
  'getting-started#training-video': () => [GETTING_STARTED_SLUG],
  'getting-started#videos': () =>
    Object.keys(SECTION_VIDEOS).filter((s) => s !== OVERVIEW_SLUG && s !== GETTING_STARTED_SLUG),
};

/** The anchors of an article's video-only sections that are hidden now. */
export function hiddenHelpSections(article: string): ReadonlySet<string> { ... }
/** Whether a help link (`/help/slug#anchor` or `slug#anchor`) points into a hidden video-only section. */
export function isHiddenHelpRef(ref: string): boolean { ... }
```

### 4.2 Video players

- `components/help/GettingStartedVideo.tsx` `GettingStartedVideo`: gate like `SectionVideo`:
  `const info = useVideoInfo(publishedVideo(GETTING_STARTED_SLUG) ? VIDEO_INFO_URL : null);` → no request and
  `null` render while hidden. `useVideoInfo` and `VideoPlayer` are unchanged.
- `components/tour/TourVideo.tsx`: already uses `publishedVideo`; nothing to change beyond the new predicate.
- `components/help/SectionVideo.tsx` (`SectionVideo`, `PageVideo`): already gated; the "Watch the video" button
  disappears by itself because `videoForPath` returns undefined.

### 4.3 Tour (`lib/tour.ts`, `components/tour/Tour.tsx`)

**Unavailable steps.** In `tour.ts`:

```ts
/** A step that cannot be shown now: the video step while the getting-started video is hidden. */
export const stepUnavailable = (s: TourStep): boolean => !!s.video && !publishedVideo(GETTING_STARTED_SLUG);
```

In `TourProvider` (as GWP-800 left it; see section 8 for the paths it has now):

```ts
const unavailable = useMemo(() => new Set(steps.filter(stepUnavailable).map((s) => s.id)), [steps]);
/** The first step at or after `i` that can be shown (the index list never changes, so saved steps stay valid). */
const shownFrom = (i: number) => (unavailable.has(steps[i]?.id ?? '') ? nextFrom(i, 1, unavailable) : i);
```

(`nextFrom` is declared after the auto-start effect today; hoist it, or write `shownFrom` with its own loop, so
the effects can call it.)

- Every `setMissing(new Set())` becomes `setMissing(new Set(unavailable))`, including the initial `useState`.
  After GWP-800 there are three: the auto-start timer, `start`, and `resume`.
- Auto-start (the `TOUR_SETTLE_MS` timer) and `start()`: `const first = shownFrom(0)`; `setIndex(first)`;
  `persist('in_progress', first)`.
- `resume()`: `from = shownFrom(Math.min(saved.step, total - 1))`. GWP-800's Continue button calls `resume`, so
  this covers the continue-after-reload path too.
- **Continue offer label** (added after GWP-800 landed): `ContinueOffer` is given `step={Math.min(saved.step,
  total - 1) + 1}` and `total={total}`, the raw index and list length. With the video step hidden that reads
  "step 4 of 15" while the card it opens says "Step 3 of 14". Compute the offer's numbers the way the card counter
  does, leaving unavailable steps out: `from = shownFrom(Math.min(saved.step, total - 1))`,
  `step = steps.slice(0, from).filter((s) => !unavailable.has(s.id)).length + 1`,
  `total = steps.filter((s) => !unavailable.has(s.id)).length`. The `onStop` path keeps persisting the raw
  `saved.step` (indices stay the stored truth).
- If `shownFrom` returns -1 (all unavailable; cannot happen with today's lists) do not open.
- Result: the tour opens on Welcome as "Step 1 of N-1", Back on Welcome is hidden (no earlier shown step), the
  counter and the continue offer leave the video out, saved indices are unchanged. When the video is marked current
  again the step comes back with no tour code change.
- The section video in a step card (`videoForNav(...)`) disappears by itself through the predicate.

**Texts and targets** (keep every `id`, the order and `SIDEBAR_ORDER`; keep texts short and plain):

- `home` body: "Where you start: what is waiting for you on the Desk, how your current project is doing, and
  which agents are working right now. While setup is not finished it also shows Finish setting up."
  `more` stays `getting-started#the-sidebar`.
  (GWP-806 may add "Start your first project" to Home; the text above stays true. If 806 lands first, keep it.)
- `health` body: replace "Computers, under Settings, is where you add one: click Add a workstation and the wizard
  sets it up." with "To add a computer, open Settings, Computers and click Add a computer." Rest unchanged.
- `settings` body: "Is everything working, with one line for each thing your team depends on, and the menu for
  Computers, AI accounts, Code hosting, Tools, Phones and watches and the Organization. More pages lists every
  page that is not in the main menu (Releases, the Ledger, Help and the rest); Your account holds your picture,
  notifications and two-factor login." `more` stays `getting-started#your-settings`.
- `ask-devops`: title stays "Ask DevOps" in tour.ts, but `Card` shows `t.askDevOps` for this step (same pattern
  as the existing `step.id === 'vaults' ? t.vaultsPage` line), so business view reads "Ask for technical help"
  like the button. Body: "This button (the wrench) in the top bar asks the DevOps engineer of your computers to
  install a tool, fix the setup or run a command. Your CEO passes the request on and tells you the result. You
  can also ask from a card, a desk item or a computer: what you are looking at is attached."
  (No "Ask followed by your CEO's name".)
- `help`: `target: 'user-menu'`, `drawer: true` (unchanged), title "Help centre" (the tab name on the Help
  page), body: "Help is in your account menu, here at the bottom of the menu: click your name, then Help. It is
  also under Settings, More pages, and in search (Ctrl K). It has the articles, a glossary, what is new, this
  tour again and a way to write to us. Small ? buttons next to the harder controls open the matching article."
  `more` stays `getting-started#the-sidebar`.
- `video`: text unchanged (it only shows when the video is current again).
- `WORKSTATION_OFFER` unchanged (it opens the "Add a workstation" wizard on /workstations, whose title still
  says workstation; GWP-801 owns that window).
- Platform steps unchanged.

### 4.4 Help page (`pages/Help.tsx`, `help/Markdown.tsx`)

- `Markdown` gets an optional `hide?: ReadonlySet<string>`: a heading whose id is in it is skipped together with
  every block after it up to the next heading of the same or a higher level (a `##` hides its `###`s).
- `ArticleView`: `const hidden = hiddenHelpSections(article.slug)`; pass `hide={hidden}` to `Markdown`; filter
  the "In this article" list: `toc.filter((h) => !hidden.has(h.id))`.
- `Results` (search): `hits.filter((h) => !isHiddenHelpRef(h.to))` so a search for "video" never opens a hidden
  section. (Article-level hits stay.)
- A link straight to `/help/getting-started#training-video` while hidden opens the article top (the scroll
  effect finds no element; no error). Nothing in the app links there while hidden (tour `video` step and the
  What's new entry are hidden too).
- Help home: `<GettingStartedVideo />` renders nothing while hidden (4.2). `TourCard` text has no video mention.

### 4.5 Help article text (`help/articles/getting-started.md`)

Move every video sentence into a video-only section so it hides and comes back with the video:

- `## The tour {#the-tour}`: drop "Its **first step is the getting-started video** described above, right in the
  tour card, with captions and the chapter buttons; press **Next: take the tour** (or **Skip tour**) when you are
  done, and the video pauses. If the video is not available the step shows a short text instead." and "and you
  can watch the video again any time from **Help**". Also fix the next sentence for 2.0: the tour covers "the
  main menu (Home, Desk, Projects, Team), the health line, Settings, search, the page help, **Ask DevOps** and
  Help" (not "the board ... intake from external systems"), and "open **Help** (your account menu, Settings >
  More pages, or Ctrl K)". Keep whatever GWP-800 added there about the continue offer.
- `## The training video {#training-video}`: append "The same video is the first step of the guided tour: press
  **Next: take the tour** when you are done, and the video pauses." (Its chapter list describes the version-1
  screens; it is hidden with the video and is rewritten when the 2.0 video is recorded.)
- Front matter `summary` "The training video, signing up or in, ..." → "Signing up or in, the guided tour, the
  setup page, the sidebar, the command palette and keyboard shortcuts." (summary is shown on the Help home list).
- Leave the three video headings and their anchors (the registry test needs them).

### 4.6 Page help (`help/types.ts`, `help/page-help-content.ts`, `components/help/PageHelpPanel.tsx`)

- `PageHelpControl` gets `video?: string` ("shown only while this video is").
- `/help` entry "Getting started video": add `video: 'getting-started'`.
- `/help` entry "Tour replay": text "Take the guided tour again: it walks through the main menu and the top bar."
- `PageHelpPanel`: `help.controls.filter((c) => !c.video || publishedVideo(c.video))`.
- Check any other page-help text that says "Watch the video" (none found besides these).

### 4.7 What's new (`whats-new/entries.ts`, `components/whatsnew/WhatsNew.tsx`, two entries)

- `WhatsNewEntry` gets `video?: string`; `parseEntry` reads a `video:` front-matter value (kebab-case slug).
- `2026-10-10-tour-starts-with-video.md` and `2026-10-10-training-video.md`: add `video: getting-started`.
- `WhatsNew.tsx`: in `useAllWhatsNew` and in the popup's list (`WhatsNewHost`), drop entries with `video` whose
  `publishedVideo(video)` is undefined. Do not change the "seen" storage: a hidden entry is simply not offered;
  when the 2.0 video is marked current it may appear in the popup for people who never saw it, which is correct.
  (GWP-800 changed one line in `WhatsNew.tsx`, the popup's wait for the tour; keep it.)
- Filter in the component, not in `entries.ts`: the entry files are also read by the server for the public
  release notes (`apps/server/src/blog/releases.ts`, entriesDir `web/src/whats-new/entries`). Check that its
  front-matter parser ignores the new `video:` key (it should; add one assertion in the server's existing
  release-notes test only if it does not). The public release notes keep these two old entries: they describe
  a past release, not the app.

### 4.8 Files changed (summary)

| File | Change |
|---|---|
| `apps/web/src/lib/videos.ts` | `screens` field on all entries, `CURRENT_SCREENS`, `shown()` predicate in the four lookups, `hiddenHelpSections`, `isHiddenHelpRef` |
| `apps/web/src/components/help/GettingStartedVideo.tsx` | gate `GettingStartedVideo` on `publishedVideo(GETTING_STARTED_SLUG)` |
| `apps/web/src/lib/tour.ts` | home, health, settings, ask-devops, help texts; help target `user-menu`; `stepUnavailable` |
| `apps/web/src/components/tour/Tour.tsx` | seed `missing` with unavailable steps; auto-start/start/resume land on the first shown step; continue offer numbers leave unavailable steps out; ask-devops title from `t.askDevOps` |
| `apps/web/src/help/Markdown.tsx` | `hide` prop |
| `apps/web/src/pages/Help.tsx` | pass `hide`, filter TOC and search hits |
| `apps/web/src/help/articles/getting-started.md` | 4.5 |
| `apps/web/src/help/types.ts`, `help/page-help-content.ts`, `components/help/PageHelpPanel.tsx` | 4.6 |
| `apps/web/src/whats-new/entries.ts`, `components/whatsnew/WhatsNew.tsx`, two entry files | 4.7 |
| tests | section 6 |

No asset is deleted. No server change. AppShell and PlatformShell code are unchanged (targets already exist).

## 5. Risks

1. **GWP-800 overlap in `Tour.tsx`.** Landed (section 8). Its paths are the settle-timer auto-start, `start`,
   `resume` (used by the Continue button) and the offer label; all four are covered in 4.3 and by the tests in 6.2.
2. **Help step lights the account menu, not a "Help" item.** Deliberate (3.3). If the owner wants a visible Help
   entry in the sidebar, that is a navigation change for a separate card; the step then only changes `target`.
3. **GWP-804 (queued) may remove Ask DevOps from the top bar and the tour.** If it lands, it deletes the step;
   this card's text fix is small and does not block it. If 804 lands first, skip the ask-devops text change.
4. **Mobile**: `palette` and `ask-devops` are not in the phone header; they are skipped after the 1 s grace as
   today (AC1 holds). Not changed here.
5. **Hidden section rendering**: the `hide` rule must stop at the next heading of the same or higher level, or a
   following real section disappears. Covered by a test.
6. **Existing tests expecting videos** (`section-videos.test.tsx` "every published video on its three places",
   "finds a video by nav id ... for every section", `getting-started-video.test.tsx`, the video parts of
   `tour.test.tsx`) now need the video marked current inside the test (the `publish()` helper sets
   `screens = CURRENT_SCREENS` too, and is restored in `afterEach`). GWP-800's continue-offer tests in
   `tour.test.tsx` assert "You were at step 3 of" (saved index 2) and "step 2 of" (saved index 1); with the video
   hidden by default these become "step 2 of" and "step 1 of" (or mark the video current in those tests and keep
   the numbers). Add one test for the hidden case either way.
7. **E2E**: `e2e/tests/tour.spec.ts` expects the video as step 1 (title "Watch the 3-minute getting-started video",
   "Step 1 of"), "Step 4 of" after resuming step 3, and the old step titles; GWP-800's continue-offer spec lines
   count the same way. Recorded as an e2e-change for the tester (builders may not edit E2E specs).
   `e2e/video/*.spec.ts` (recording specs) are not affected.

## 6. Tests (unit/component, `apps/web/src/test`)

### 6.1 New `tour-targets.test.tsx` (AC1, AC5: every step's target exists in the rendered 2.0 shell)
- Render `AppShell` on a desktop viewport the way `releases-badge-shell.test.tsx` does (fetch mock for `/me`,
  desk, setup, etc.; `tour: { status: 'dismissed' }` so the tour does not open), for an Owner, a Member and a Guest
  (`tourRoleOf`). For each `tourSteps(role, navIds)` step with a `target`, assert
  `document.querySelector('[data-tour="<target>"]')` is not null, and that the help step's target is the element
  whose menu holds `menu-help` (open the user menu and find `menu-help`, then check it is inside the menu of the
  `user-menu` trigger).
- Phone viewport: the `drawer: true` targets exist inside the opened drawer; `palette` and `ask-devops` are
  absent (documenting that they are skipped).
- Render `PlatformShell` with a super admin; mock `ext.platformNav` with the billing and support entries
  (`vi.mock('../extension/index.ts', ...)`) and assert every `PLATFORM_STEPS` target exists.
- Static: no step targets `nav-settings` except the settings step; the help step targets `user-menu`.

### 6.2 `tour.test.tsx` (AC1, AC2, AC3, video part of AC4)
- Update "Help is anchored on Settings" → "the Help step points at the account menu that holds Help".
- Texts: Home body does not contain "board of the project" and mentions the Desk and the current project; Ask
  DevOps body does not contain "Ask followed by"; in a business-view org the card title is "Ask for technical
  help"; Help body says "account menu"; health body says "Add a computer"; settings body mentions "More pages".
- With the getting-started video hidden (default registry): auto-start (after `TOUR_SETTLE_MS`) opens on Welcome
  with "Step 1 of N-1" and no Back; Help "Replay" the same; resume from a saved step 3 shows the step with id
  `steps[3].id` and the counter "Step 3 of"; after a reload at saved step 3 the continue offer says "You were at
  step 3 of N-1" and Continue opens that same step with that counter; saved indices persisted are the unchanged
  list indices; no `tour-video`, no `getting-started-player`, no text "video" in the card.
- Existing video tests: mark the getting-started video current inside the test (helper) and keep them.

### 6.3 `section-videos.test.tsx` (AC4)
- New: "every video records the screens it shows, and version-1 recordings are hidden": all entries have
  `screens` = 1 today; `publishedVideo`, `videoForNav`, `videosForArticle`, `videoForPath` return nothing for each.
- New: "marking a recording current shows it again": set `screens = CURRENT_SCREENS` on `desk` → all four find it
  (replaces the publish/unpublish half of the existing test; keep the unpublish half).
- New: with everything hidden, rendering `Help` home and the `getting-started` article (MemoryRouter + manifest
  serving every slug) shows no `<video>`, no `*-player`, no `getting-started-video`, no `section-video-*`, no
  "Watch the video", no heading "The training video"/"The overview video"/"Videos" and no TOC entry for them; the
  next section ("Your settings") is still shown.
- New: the tour card for a step with a section video (e.g. a `desk` step, and the platform welcome) renders no
  `tour-video`.
- New: `PageVideo` on `/desk` renders nothing (no button).
- Update the "three places" loop and "finds a video ... for every section" to mark each slug current first.

### 6.4 Other
- `getting-started-video.test.tsx`: hidden by default (no fetch made), shown when marked current.
- `help.test.tsx`: search for "training video" gives no hit into `#training-video`; the `/help` page help has no
  "Getting started video" row while hidden.
- What's new: `useAllWhatsNew`/popup leave out the two `video: getting-started` entries while hidden;
  `parseEntry` reads `video`.

Run `pnpm -C apps/web test` (unit only) and the web typecheck/lint. Leave `e2e/**` to the tester.

## 7. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| Each step highlights its element on 2.0; missing element → step skipped | 4.3 (help → `user-menu`, all other targets verified in 2.1); skip already in `Tour.tsx` | 6.1, existing "a step whose element is not on the page" |
| Home text, Ask DevOps names the real button, Help points at Help | 4.3 | 6.2 |
| All remaining texts match 2.0 | 4.3 (health, settings); others verified in 2.1 | 6.2 |
| Version-1 videos not shown in tour or Help; no empty player, link or text | 4.1, 4.2, 4.3 (unavailable step), 4.4–4.7 | 6.2, 6.3, 6.4 |
| Automated tests: targets exist in rendered shell; version-1 videos not rendered | 6.1, 6.3 | — |
| Req. 4: re-show without code rework beyond marking current | `screens: 2` on the entry; sections, page-help row, What's new entries and tour step return by themselves | 6.3 "marking a recording current shows it again" |

## 8. Assumptions about GWP-800, checked after it landed (995ab27dd)

Checked against commit 94735dbbf (`Tour.tsx`, `TourContext.tsx`, `lib/windows.ts`, `WhatsNew.tsx`,
`tour.test.tsx`) and `git log` of `lib/tour.ts`, `lib/videos.ts`, `components/tour/*`, `GettingStartedVideo.tsx`.

1. **Holds.** The saved position is still an index: `persist('in_progress', from)` with `from` an index into
   `tourSteps(role, nav)`, read back as `saved.step`. `lib/tour.ts` was not touched (ids, order, targets unchanged).
2. **Holds, with one addition.** `missing`, `nextFrom` and the skipped-step counter are unchanged. The new
   auto-start (a `TOUR_SETTLE_MS` timer once the screen is clear) and `start` both do `setMissing(new Set())`,
   `setIndex(0)`, `persist(..., 0)`; the Continue offer calls `resume()`, which does the same with the saved step.
   So the rule "seed `missing` with unavailable steps and land on the first shown step" applies to auto-start,
   `start` and `resume` as designed. **Addition:** the new `ContinueOffer` shows "You were at step N of M" from the
   raw index and list length, which with the video hidden is one more than the card counter it opens to. 4.3 now
   computes those numbers leaving unavailable steps out (and 5.6/6.2 cover the tests). `nextFrom` is declared after
   the auto-start effect; `shownFrom` must be usable there (hoist or own loop).
3. **Holds.** `lib/windows.ts` counts `[role="dialog"]` / `[role="alertdialog"]` that are not closed and not marked
   `data-tour-ui`; the tour card and the offer carry `data-tour-ui`, and the watcher only runs while the tour is not
   active. The Help step lights the `user-menu` trigger (a button, not a dialog) and opens nothing.
4. **Holds.** GWP-800 changed no step text and no video component (`tour.ts`, `videos.ts`, `TourVideo.tsx`,
   `GettingStartedVideo.tsx` unchanged). Its one-line `WhatsNew.tsx` change (popup waits for the tour) is kept.
