# GWP-764: Five wrong texts on screens (design)

Target branch: `development`. Repository: GuildwiseHQ. Base commit `aeb0ac9b4`.

## Question

Five texts or links on screens are wrong. Four are plain text or link changes. The fifth ("Nothing here needs a
terminal" on the setup page `/start`) needs a condition: show the sentence only when the server offers the desktop app,
because without it the computer step shows a Terminal command. The card says to use the data the setup page already
has, and to take it from the setup hub data rather than add a new request.

## Findings

### 1. Settings, AI accounts: "Add an AI account"

- `apps/web/src/pages/settings/SettingsSections.tsx:47-53` (`SettingsAi`, board s-05):
  `action={{ label: S.aiAdd, to: '/workstations' }}`. The label comes from `SECTION_WORDS.aiAdd`
  (`apps/web/src/components/health/words.ts:47`).
- The reference link is `apps/web/src/components/integrations/AiRuntimeSection.tsx:538`:
  `/start/ai?workstation=<id>`. That section knows its computer; Settings does not.
- `/start/ai` (`apps/web/src/pages/ai-signin/AiSignIn.tsx:46-82`) already copes with no `workstation` parameter: it
  takes `workstations[0]` and, when there is more than one computer, shows its own "Sign in on" chooser
  (`UNDRAWN.signInOn`), which writes `?workstation=` back. With no computer it says `UNDRAWN.noComputer`.
  So the plain target `/start/ai` is right, and the existing chooser covers the several-computers case. No new chooser.
- The second link in the same section (`Today`, "Open Computers" to `/workstations`) is correct as it is. Leave it.
- No unit test covers `SettingsAi` today (`settings-org-frame.test.tsx` renders only `SettingsOrg`;
  `settings-health.test.tsx` covers the overview and Computers). `team-page.test.tsx:475` checks the Team page's
  `CapacityPanel` link (to `AI_SETTINGS`), which is another screen and stays as it is.

### 2. "What each plan allows" (`/ai/plans`)

- `PLAN_RULES_PLACEHOLDER` in `apps/web/src/components/ai-capacity/words.ts:34-36`, used once in
  `apps/web/src/pages/AiPlans.tsx:60` as `PLAN_RULES_PLACEHOLDER(words.name)` (the names come from
  `AI_PLAN_PROVIDER_WORDS`: Claude, ChatGPT, Gemini).
- Unit test asserting the old text: `apps/web/src/test/ai-capacity.test.tsx:161-171`.
- **E2E spec asserting the old text:** `e2e/tests/platform.spec.ts:282`
  (`toContainText('Not written yet.')`). Builders may not edit E2E specs; recorded as an e2e-change for the tester.
- `docs/investigations/GWP-263-…md:467` quotes the old placeholder as history; leave it.

### 3. Interest form: "Run now" to "Run scan"

- `apps/web/src/components/interests/InterestForm.tsx:137`: `Only when I press Run now`. The buttons are "Run scan"
  (`InterestCard.tsx:153`, `InterestDetail.tsx:113`, help entry `page-help-content.ts:433`).
- The help article repeats the old label: `apps/web/src/help/articles/interests.md:25`
  ("…or tick **Only when I press Run now** for manual scans."). Update it to match.
- `apps/web/src/api/queries/interests.ts:120` has a code comment `"Run now" (a scan)`; change it to `"Run scan"` for
  consistency (comment only).
- Do **not** touch the Automations "Run now" texts (`Automations.tsx`, `BriefPlaybooks.tsx`, `ScheduleWizard.tsx`,
  `RunHistory.tsx`, `lib/schedules.ts`, `automations-and-integrations.md`, `page-help-content.ts:353`): that is a
  different screen whose button really is "Run now".
- No unit test covers the label. `e2e/tests/interests.spec.ts:173` uses the test id `interest-manual`, not the text,
  so it keeps working.

### 4. Apple Watch hint (`/start/devices`)

- `DEVICE_WORDS.appleWatchHint` in `apps/web/src/lib/device-words.ts:48-49`, rendered at
  `apps/web/src/pages/StartDevices.tsx:143`.
- No test asserts the old text (`device-pairing.test.tsx` renders `StartDevices` but not this line).
- "Apple Watch answers" and "Phones and watches" are the real names of the panel and the Settings section
  (`device-words.ts:90`, `SettingsLayout.tsx:27`), so the new text names real places.
- The help article `phones-and-watches.md:27` already says the right thing. The `/start/devices` page help
  (`page-help-content.ts:1483`) is not wrong; leave it.
- `appleWatchChip: 'Shows, tap to open'` is not in scope (the card does not ask for it).

### 5. "Nothing here needs a terminal" (`/start`)

- The sentence is the end of `HUB_COPY.lead` (`apps/web/src/components/setup/hubCopy.ts:6`), rendered in
  `apps/web/src/pages/SetupHub.tsx:53` while the setup is not done.
- The computer step links to `/workstations?add=1` (`HUB_LINKS.computer`, `apps/server/src/queries/setup-hub.ts:62`).
  That wizard (`AddWorkstationWizard.tsx:65`) guesses the system with `detectOs(navigator)`
  (`apps/web/src/lib/installer-guide.ts:24`) and shows `DesktopAppDownload`, which calls
  `useDesktopRelease(os)` (`GET /api/desktop/release/:os`) and renders **nothing** when `available` is false, so only
  the terminal installer is left. Availability is **per system**: a hand-made test build (`latest.json`) may carry
  only some systems, and a signed manifest lists files per OS.
- **The setup hub data does not carry this today.** `SetupHubSchema` (`packages/shared/src/api/setup.ts:105-117`) has
  steps, counts, `resumeAt` and `landOnStart` only; `apps/server/src/queries/setup-hub.ts` and
  `setup-checklist.ts` never read the desktop release. The web side knows it only through `useDesktopRelease`, which
  the setup page does not call.
- Server side, `desktopRelease(config, os)` in `apps/server/src/installer/desktop-release.ts:249` answers "is a file
  offered for this system" (the same function the public route `routes/installer.ts:131` uses). It goes through
  `loadDesktopRelease`, which is cached on the manifest and signature mtimes and the file list; a repeat call costs a
  few `stat`s and one `readdir`.

## Options for item 5

| | A. Web reads the existing release query | B. Setup hub carries the systems on offer (recommended) |
|---|---|---|
| What | `SetupHub.tsx` calls `useDesktopRelease(detectOs(navigator))` and shows the sentence when `available` | Server adds `desktopSystems: InstallerOs[]` to the hub; web checks `desktopSystems.includes(detectOs(navigator))` |
| New request from /start | Yes, one extra cached GET (same query key as the wizard) | None |
| Matches the card constraint | No ("rather than adding a new request") | Yes ("take it from the existing setup hub data") |
| Accuracy | Exact: same question the computer step asks | Exact: same function the route uses, same OS guess as the wizard |
| Size | ~10 lines web | ~40 lines (shared schema, server facts, web), plus tests |
| Overlap with GWP-763 | None | Touches `setup-hub.ts` / `setup-checklist.ts`, which GWP-763 also edits (other lines: `HUB_LINKS.project` and the checklist links). Same builder, same group, so it is a sequential edit, not a conflict |

A single server-wide boolean ("any desktop release") was considered and rejected: with a test build for Windows only,
a Linux visitor would read "Nothing here needs a terminal" and then get a Terminal command. The list of systems costs
the same and is exact.

## Recommendation and design

Do items 1 to 4 as plain text or link changes; do item 5 with option B.

### Item 1

`apps/web/src/pages/settings/SettingsSections.tsx`:

```tsx
<Frame title={S.aiTitle} sub={S.aiSub} action={{ label: S.aiAdd, to: '/start/ai' }}>
  <Today text={S.aiBody} to="/workstations" label={S.openComputers} />
</Frame>
```

Only the `action.to` changes. No `?workstation=` (Settings has no computer in hand); `/start/ai` picks the first one
and shows its own chooser when there are several.

### Item 2

`apps/web/src/components/ai-capacity/words.ts`: keep the export name (one caller; renaming is optional, e.g. to
`PLAN_RULES`, if the builder also updates `AiPlans.tsx` and the test import) and drop the "To be replaced" comment:

```ts
/** The rules line under each provider on "What each plan allows". */
export const PLAN_RULES_PLACEHOLDER = (provider: string) =>
  `Read the terms of ${provider} before agents use a personal plan. They decide what is allowed, and they can change.`;
```

Exact wording from the card, straight quotes not needed (no apostrophe left).

### Item 3

- `InterestForm.tsx:137`: `Only when I press Run scan`.
- `help/articles/interests.md:25`: `…or tick **Only when I press Run scan** for manual scans.`
- `api/queries/interests.ts:120` comment: `/** "Run scan" and "Research this". */`.

### Item 4

`apps/web/src/lib/device-words.ts`:

```ts
appleWatchHint:
  'Shows each decision. A tap opens it on your iPhone. To answer on the watch itself, add Apple Watch answers under Settings, Phones and watches.',
```

### Item 5

**Shared schema** (`packages/shared/src/api/setup.ts`, `SetupHubSchema`): add

```ts
/** The systems this server offers the desktop app for (none: the computer step shows the terminal installer). */
desktopSystems: z.array(InstallerOsSchema).max(3).optional(),
```

`InstallerOsSchema` is in `./installer.ts`. Optional so an older server, and every existing fixture, still parses;
absent means "none", which hides the sentence (the safe side: never claim no terminal when unsure).

**Server facts** (`apps/server/src/queries/setup-hub.ts`):

- `SetupHubFacts` gets `desktopSystems?: InstallerOs[]` (optional, so the 25 `buildSetupHub` calls in
  `apps/server/test/setup-hub.test.ts` keep compiling).
- `buildSetupHub` returns `desktopSystems: f.desktopSystems ?? []` (always present from this server).

**Server query** (`apps/server/src/queries/setup-checklist.ts`, `hubFacts`): compute the list with the existing
function, nothing new on disk:

```ts
import { InstallerOsSchema } from '@aom/shared';
import { desktopRelease } from '../installer/desktop-release.ts';
…
const desktopSystems = (
  await Promise.all(
    InstallerOsSchema.options.map(async (os) => ((await desktopRelease(ctx.config, os)) ? os : null)),
  )
).filter((os): os is InstallerOs => os !== null);
…
return { …, desktopSystems };
```

`desktopRelease(config, os)` with no pick is exactly what `GET /api/desktop/release/:os` answers for the wizard's
first view (Linux with no arch/pkg chosen). `ctx.config` has the release fields (`routes/installer.ts:131` passes
the same). If the builder prefers, wrap it in `try/catch` returning `[]`, so a broken release folder never breaks the
setup checklist (`loadDesktopRelease` already returns `{ ok: false }` instead of throwing for bad manifests, but
`readFileSync` on a racing delete can throw).

**Web** (`apps/web/src/components/setup/hubCopy.ts`, `apps/web/src/pages/SetupHub.tsx`):

```ts
// hubCopy.ts
lead: 'About seven minutes. You can stop anywhere and carry on later.',
noTerminal: 'Nothing here needs a terminal.',
```

```tsx
// SetupHub.tsx
import { detectOs } from '../lib/installer-guide.ts';
…
const desktop = hub.desktopSystems?.includes(detectOs(navigator)) ?? false;
…
<p className="mt-1 text-base text-muted">
  {done ? HUB_COPY.doneLead : desktop ? `${HUB_COPY.lead} ${HUB_COPY.noTerminal}` : HUB_COPY.lead}
</p>
```

(A small pure helper in `hubCopy.ts`, e.g. `hubLead(desktop: boolean)`, is fine too and is easier to unit-test.)
Use the same `detectOs(navigator)` guess as the wizard, so the page and the computer step agree.

No help text names the terminal sentence (`page-help-content.ts` `/start` entry and `getting-started.md` are fine).

### Out of scope, noted for the builder

- `apps/web/src/help/articles/ai-runtimes.md:22` and `apps/server/src/assistant/pack/topics/ai-runtimes.md:5` say
  "Nothing needs a terminal" about **Sign in to your AI**, which is true (the runner signs in); leave them.
- The "New project" ways in, `/new`, `HUB_LINKS.project` and the checklist links belong to GWP-763 (same group).
  Keep this card's edits in `setup-hub.ts` / `setup-checklist.ts` to the new `desktopSystems` lines, and in
  `apps/web/src/test/setup-hub.test.tsx` to new test cases, so both cards merge cleanly.

## Tests

| Acceptance criterion | Test |
|---|---|
| AC1 "Add an AI account" opens `/start/ai` | New case (e.g. in `apps/web/src/test/settings-org-frame.test.tsx`, which already renders a section in a `MemoryRouter`): render `<SettingsAi />`, assert `getByRole('link', { name: 'Add an AI account' })` has `href` `/start/ai`, and "Open Computers" still goes to `/workstations`. The several-computers chooser is existing behaviour of `AiSignIn`; if no test covers it, add one rendering `AiSignIn` at `/start/ai` with two workstations from the mocked `useIntegrationWorkstations` request and assert the "Sign in on" select lists both. |
| AC2 `/ai/plans` text | Adjust `apps/web/src/test/ai-capacity.test.tsx:161-171`: for Claude, ChatGPT, Gemini assert `Read the terms of ${name} before agents use a personal plan. They decide what is allowed, and they can change.`, and `document.body.textContent` does not match `/Not written yet/`. E2E `e2e/tests/platform.spec.ts:282` recorded for the tester. |
| AC3 Interest form | New case (render `InterestForm` in the existing interests unit test file if any, else a small new one): the `interest-manual` checkbox label reads `Only when I press Run scan`; the form's text has no `Run now`. |
| AC4 Apple Watch hint | Assert in `apps/web/src/test/device-pairing.test.tsx` (it already renders `StartDevices`) that the exact new hint is shown, or a unit assert on `DEVICE_WORDS.appleWatchHint`. |
| AC5 terminal sentence | `apps/web/src/test/setup-hub.test.tsx`: two new cases on `SetupHubPage` with `fresh()` plus `desktopSystems`: (a) `desktopSystems` holds the OS `detectOs(navigator)` gives in jsdom (stub `navigator.userAgent`/`platform` with `vi.spyOn`/`vi.stubGlobal`, or simply list all three systems) → `Nothing here needs a terminal.` shown; (b) `desktopSystems: []` (and absent) → not shown, rest of the lead still shown. Server: in `apps/server/test/setup-hub.test.ts` assert `buildSetupHub` passes `desktopSystems` through (`['windows']` in, `['windows']` out; absent in, `[]` out) and the result still parses with `SetupHubSchema`. Optionally a `hubFacts`/`getSetupChecklist` test with a temp `desktopReleaseDir` holding a `latest.json` for one system, if such a fixture already exists in `apps/server/test` (see the `desktop-release` tests). |
| AC6 existing tests adjusted | `ai-capacity.test.tsx` (old placeholder). No other unit test asserts the old texts (checked with grep for each old string). |

Run: `pnpm -C apps/web test` for the touched files, and the server `setup-hub.test.ts`. The E2E suites are for the
tester.

## E2E change for the tester

`e2e/tests/platform.spec.ts:282`: replace `toContainText('Not written yet.')` with
`toContainText('Read the terms of Claude before agents use a personal plan.')`.

## Risks

- Item 5 reads the release folder on every setup-checklist request (polled every 60 s from Home, faster while a step
  is under way). `loadDesktopRelease` is cached; the cost is a few `stat`s and a `readdir`. Acceptable; a broken
  folder must yield `[]`, never a failed checklist.
- `detectOs` guesses; a phone or tablet visitor is guessed as macOS or Linux. The wizard makes the same guess, so the
  page and the step agree; the person can still switch the system in the wizard.
- Group overlap with GWP-763 on `setup-hub.ts`, `setup-checklist.ts` and `setup-hub.test.tsx`: different lines and
  separate test cases.
