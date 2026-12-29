# GWP-833: Plain words (2/7), the Computers area of the web app

Design for the builder. Base commit `360eca71d`. Text-only refactor: no behaviour, identifier, route, test id or
stored value changes.

## 1. Question

Rewrite every visible text of the computer-related part of the web app with the agreed words, so that people read
plain words instead of internal ones. The texts to rewrite are in the Computers page, the computer card, the
add-a-computer wizard, cloud computers, the pickers, the per-computer pages, the private-space warnings and the trust
profiles shown there:

| Old word | New word |
|---|---|
| workstation | computer |
| runner, installer | the Guildwise app (the act of installing: "install", "setup") |
| sandbox, OS sandbox, dedicated user, distro (the private WSL Linux) | private space |
| agents meaning the whole group ("your agents") | your team |
| the CEO (agent) | the configured CEO name (`useCeoName()`) |
| Standard profile | Balanced (Strict stays Strict) |

Open questions from the planner: (1) is the PacksTab picker in scope, (2) where the trust profile label comes from,
(3) where the CEO name appears, (4) which files outside `components/workstations` belong here. Sections 2 and 4
answer them.

## 2. Findings

### 2.1 Where the texts live

All texts are inline JSX or string literals in the components. Four modules already hold words as data, and the
wizard and its tests share them:

- `apps/web/src/lib/installer-guide.ts`: OS options, Linux flavour notes, `guideSteps()`, `whatItDoes()`. The wizard
  renders them and `pages/SetupHub.tsx` also uses them, so the new words reach both.
- `components/workstations/uninstall-words.ts` (`U`): the uninstall panel's sentences, plus the real names
  `RUNNER_DISTRO = 'guildwise-runner'` and `RUNNER_TASK = 'Guildwise HQ runner'`, which are shown as they are.
- `components/workstations/desktop-app-words.ts` (`DESKTOP_WORDS`): mostly new words already. Only `scriptSection`
  ("Or run the installer in a terminal") is old.
- `components/SandboxWarning.tsx` and `lib/sandbox.ts`: the private-space warning, its lead, the consequence and
  advice sentences, and `agentWarning()`. They are shared with agent and hire dialogs (GWP-834's pages). This card
  owns them because the card names "sandbox warnings". GWP-834 gets the new sentences for free.

The words in `packages/shared` that this area renders:

- `SAFETY_CHOICE_WORDS` and `SAFETY_STATE_WORDS` (`packages/shared/src/safety.ts`) already say Balanced, Strict,
  computer and private space. The only old-looking texts are commands (`guildwise-runner setup`), which stay.
  "safety box" in `SAFETY_SETTINGS` is not on the old-word list. Leave it: the desktop app and the terminal share it.
- `SHIFT_LIMIT_SOURCE_LABEL` (`packages/shared/src/protocol/runner.ts`: "workstation setting", "runner config",
  "runner local fallback") is also used by the runner's and the server's busy messages, and their tests assert those
  words (`apps/runner/test/shift-limit.test.ts`, `apps/server/test/full-capacity-report.test.ts`,
  `shift-limit-unit.test.ts`). **Do not edit the shared map in this card.** `ShiftLimit.tsx` gets a web-only label
  map (same keys, new words). GWP-835 and GWP-836 own the shared map. Once they change it, the local map can go.

### 2.2 The trust profile (planner question 2)

- The web never prints "Standard". `SafetyChoice.tsx` shows the two presets through `presetName()` (Balanced, Strict)
  and the summary through `safetySettingsValue()`.
- The one place a runner-supplied word appears is the row `profile` of the settings table (`row?.value`). A current
  runner sends `'Balanced' | 'Strict'` (`apps/runner/src/setup/safety-rows.ts:44`). An older runner may still send
  "Standard".
- **Design:** in `SafetySheet`, show `presetName(state.preset)` for the `profile` row instead of `row?.value`. This
  is display only: the stored and reported value is unchanged. It guarantees Balanced and Strict whatever runner
  version reports. No other trust-profile text exists in this area. `ResearchThisDialog`'s "Standard" is a research
  depth, not a profile, and is not ours.

### 2.3 The CEO name (planner question 3)

Three places in this area name the CEO:

- `WorkstationModelSwitch.tsx:86-87`: "the CEO's and DevOps' included", "The CEO runs restricted on it".
- `NoClaudeSetup.tsx:123`: "Every agent on this workstation, the CEO and the …".
- `ShiftLimit.tsx:41`: "+{n} chat/CEO (not counted)".

Use `useCeoName()` from `components/ceo/useCeoName.ts`, already used by `DevOpsPanel` and `AskDevOps`. Never
hard-code "Ada". The hook's fallback (`'your CEO'`) belongs to GWP-834 ("Team, Ada, profiles"). Do not change it
here. The hook only fetches for Owner and Admin, which matches who sees these panels.

### 2.4 Texts that are data, not ours

These are out of scope by the card's constraints. Leave them and do not reword around them:

- Texts supplied by the runner or the server and shown as they are: the doctor and step details (`d.detail`,
  `s.detail`, `lastFail.detail`), the `sandboxReason` (for example `sandbox is set to "off" in the runner config`),
  the runner's approval words, and `update.detail`. GWP-836 (runner) and GWP-835 (server) own them.
- The stored computer name "Simulated workstation", seeded by `apps/server/src/simulation/host.ts:241`. It is a
  database value. `SettingsComputers.tsx:125` must stop quoting it (see 4.3). A backlog suggestion covers renaming
  the seed for new simulation organizations.
- Commands, flags, file names, config keys, URLs and help slugs: `guildwise-runner …`, `guildwise-admin uninstall`,
  `wsl -d guildwise-runner …`, `--runner-user`, `--instance`, `config.json`, `maxConcurrentShifts`, the
  `"sandbox": "required"` key, `/usr/bin/sandbox-exec`, `aom-runner`, the Windows task "Guildwise HQ runner", the
  WSL distribution `guildwise-runner`, `/help/workstations-and-installer#uninstalling`,
  `/help/install-troubleshooting`, `?from=installer`, and `SANDBOX_DOCS_URL`.
- Every `data-testid`, `id`, `htmlFor`, storage key, component and file name. The e2e specs and unit tests select
  by them. Do not change them.

## 3. Options

| Option | What | For | Against |
|---|---|---|---|
| A. Rewrite in place (recommended) | Edit each literal where it is. Keep the four existing words modules. Add a web-only shift-limit label map. | Matches the repo convention (words inline, words modules only where shared). Smallest diff per sentence. Easy to review sentence by sentence. GWP-838's check scans source files either way. | Many files touched. |
| B. One new `computer-words.ts` for the whole area | Move every string into one module. | One file to review. | A large move of unrelated strings. It conflicts with every open card that touches these components (GWP-797, GWP-813, GWP-811). It changes structure, not just words. Over-engineering for a wording pass. |
| C. Scripted replace | sed workstation→computer, and so on. | Fast. | Forbidden by the card ("not a blind replacement"). It breaks commands, test ids and grammar ("a installer", "runners" → "Guildwise apps"). |

**Recommendation: A.** Small shared helpers are allowed only where the same sentence already repeats. Example: "Not
reported yet (needs a current runner)." appears in `OrgSourceFolder` and `AgentToolchains`. They may share one
constant.

## 4. Design

### 4.1 Style rules (apply to every string)

1. **Computer.** "workstation" → "computer", "workstations" → "computers", "Workstation" in titles and labels →
   "Computer". Fix the article: "a workstation" → "a computer". Prefer "this computer" or the computer's name over
   "the machine".
2. **The Guildwise app.** It is the program on the computer. "the runner" → "the Guildwise app" (on second mention in
   the same sentence or callout: "the app"). "runner 1.4.2" → "Guildwise app 1.4.2". "Update the runner" → "Update
   the Guildwise app". Plural "runners" → "versions/installs of the Guildwise app", depending on meaning.
3. **Install, not installer.** "the installer" as the thing that installs → "the install" / "setup" / "the Guildwise
   app" by meaning:
   - "Run the installer" → "Install the Guildwise app".
   - "Installer log" → "Install log".
   - "The installer did not finish" → "The install did not finish".
   - "The installer uses apt" → "Setup uses apt".
   - Homebrew is "the usual way to add tools on a Mac", never an "installer".
4. **Private space.** "OS sandbox", "sandbox", "sandboxed", "dedicated user", "the runner's own user", "its own
   distro" or "Linux" (meaning the isolation) → "private space":
   - "runs agents without an OS sandbox" → "runs agents without a private space".
   - "to sandbox it" → "to give it a private space".
   - "the sandboxed agents" → "the agents, in their private space".

   Keep "Linux inside Windows (WSL2)" and "Guildwise's own Linux" where the text tells people what is installed. The
   WSL distribution name `guildwise-runner` stays inside commands.
5. **Team vs agents.**
   - The organization's agents as a group ("your agents", "the agents" meaning everyone) → "your team" / "the
     team", with singular verbs: "Your team keeps working".
   - Particular agents (on one computer, counted, listed, "these agents", "its agents", "{n} agents") stay "agents".
     One agent stays "agent".
6. **CEO.** Use `useCeoName()`. Write "{ceoName}" where the sentence names the CEO. Possessive: `${ceoName}'s`.
7. **Read it aloud.** Rewrite the sentence when the swap reads badly. Keep the meaning, the facts, the numbers and
   every value interpolated today.
8. **Unchanged.** Every command, flag, file, key, URL and name from 2.4, even inside a sentence. Put a command in
   `<code>` if it is already. Otherwise leave its quoting as it is.
9. **What changes.** Visible text, `title`, `aria-label`, `label`, `hint`, `placeholder`, `description`, toast texts
   and `sr-only` text. Never `data-testid`, ids, routes or the shape of props.

### 4.2 Files in scope

Hit counts are case-insensitive greps of the old words, identifiers included. Most hits are identifiers that stay.

**`apps/web/src/components/workstations/`** (all files):
AddWorkstationWizard (50), WorkstationCard (96), RetireWorkstationDialog (33), CloudWorkstations (18),
AddCloudWorkstation (10), StrandedWorkstations (9), SignedRunners (25), RunnerUpdateBadge (10), UninstallPanel (27),
uninstall-words.ts (69), ModelProviders (47), WorksFor (24), ShiftLimit (19), CheckForUpdates (16), OfficeSetup (15),
WorkstationModelSwitch (14), OrgSourceFolder (14), NoClaudeSetup (13), OfficeOnly (11), DiskSpace (10),
DesktopAppDownload (10), AgentToolchains (9), desktop-app-words.ts (8), SafetyChoice (6), PairDialog (6),
LocalEndpoints (6), ClaudeAccountsTable (4), DesktopSetupNotice (2), InstallArt (1).

**Outside that folder, part of this area:**

- `apps/web/src/lib/installer-guide.ts`: wizard steps, notes, "What will this change".
- `apps/web/src/components/SandboxWarning.tsx`, `apps/web/src/lib/sandbox.ts`: private-space warnings.
- `apps/web/src/components/WorkstationSignIns.tsx`: sign-ins on the computer card.
- `apps/web/src/components/setup/ComputerChecklist.tsx`: "Waiting for the installer to check this computer."
- `apps/web/src/components/session/WorkstationPicker.tsx` (used by `boardroom/NewBoardroomDialog.tsx` and
  `discovery/NewDiscoveryDialog.tsx`). Also these dialogs' picker-related texts:
  - NewDiscoveryDialog: the hint "Any model your workstation offers…", the label "CEO" and the hint "How many answers
    the CEO drafts…", via `useCeoName()`.
  - NewBoardroomDialog: "Your agents (they speak with their own role and memory)" → "Your team (each speaks with its
    own role and memory)", plus its `aria-label`.

  Leave the rest of those dialogs to GWP-834.
- `apps/web/src/components/integrations/*`: WorkstationChooser, ConnectDialog, AiRuntimeSection, SignInSession,
  IntegrationTile and McpSignInList, about 90 hits. Include them with `apps/web/src/pages/Integrations.tsx`: the
  Integrations page is per computer, reached from the computer card, and the card names "integrations" and
  "sign-ins".
- Pages reached from the computer card:
  - `pages/settings/SettingsComputers.tsx`: the simulation note and "{n} agents working" (that one stays).
  - `pages/WorkstationApprovals.tsx`.
  - `pages/WorkstationDevopsLog.tsx`.
  - The back labels `'Workstations'` → `'Computers'` in all three per-computer pages.

**Not in scope** (GWP-834 owns them). Record this on the thread:

- `capabilities/PacksTab.tsx`: the packs page's own picker (planner question 1). It is the packs feature, not the
  computers area.
- The "Workstation" select in HireDialog, HirePackAgentForm, HirePackDialog, HirePackTeamDialog, MoveAgentDialog,
  ScheduleWizard, OutputSection, StorageAddDialog, RunBranchDialog, AgentDialog, Desk and Ceo. The e2e specs
  `sharing`, `storage*`, `schedules` and `guide-screenshots:2407` select by those labels, so they move with GWP-834.
- `health/words.ts`, `CeoChatExtras.tsx`, the tour and the help.

### 4.3 Wording of the key strings

Use these exactly where an e2e spec or many tests depend on them. Elsewhere they are a model for the style.

**Wizard (`AddWorkstationWizard.tsx`):**

| Now | New |
|---|---|
| title "Add a workstation" | "Add a computer" |
| description "A workstation is a computer of yours that runs your agents. …" | "Connect a computer of yours for your team to work on. This takes about ten minutes and you do not need to know anything about servers." |
| "Where should your agents run?" / aria "Where agents run" | "Where should your team work?" / "Where your team works" |
| local sub "…, with the installer" | "Windows, Mac or Linux, with the Guildwise app" |
| server sub "Agents keep working while your laptop is closed." | "Your team keeps working while your laptop is closed." |
| "1. Which computer will run your agents?" | "1. Which computer will your team work on?" |
| Windows note | "On Windows your team works inside WSL2, Microsoft's built-in Linux, in a private space of its own. Setup takes care of it for you." |
| "Name for this workstation (optional)" | "Name for this computer (optional)" |
| "2. Run the installer on that computer" | "2. Install the Guildwise app on that computer" |
| "Already have the runner on this computer?" | "Already have the Guildwise app on this computer?" |
| "· runner {v}" | "· Guildwise app {v}" |
| no-release callout | "This server has no download of the Guildwise app yet, so the install cannot finish. Ask your platform administrator to publish a release." |
| stage "The installer is running on your computer" | "The Guildwise app is installing on your computer" |
| "Installer log" | "Install log" |
| "The installer did not finish" | "The install did not finish" |
| "Read the installer help" | "Read the install help" |
| `DESKTOP_WORDS.scriptSection` | "Or install it from a terminal" |

**`installer-guide.ts`:**

- Flavour notes: "Setup uses apt to add git, bubblewrap and socat." (same for dnf and pacman).
- "…the password… you need it when setup adds tools."
- "Your team works with Claude. … Setup explains both; …"
- Windows permission text: "…whether setup may make changes… setup carries on by itself…".
- Linux permission text: "…to install git and the tools for the private space."
- Mac permission text: "…to install Homebrew, the usual way to add tools on a Mac."
- `whatItDoes`:
  - "Downloads the Guildwise app from this server and checks its checksum."
  - "Starts the Guildwise app as a background service that comes back after a restart."
  - "Runs the health check (guildwise-runner doctor) and reports it to this page."
  - The task line keeps the name in quotes: '…and adds a start-up task named "Guildwise HQ runner" so Ubuntu stays
    running…'.
  - "Then runs the Linux setup inside Ubuntu: … yt-dlp in the Guildwise app's own folder …".
  - "Installs a launchd agent so the Guildwise app starts at login and restarts if it stops."

**Computer card (`WorkstationCard.tsx`):**

- Version chip: "Guildwise app {v} (build {b})". Tooltip: "Guildwise app build packaged {date}".
- Pin tooltip: "Safe mode: the platform team pinned the Guildwise app on this computer to {v}…".
- Paused tooltip: "…paused new work on this computer…".
- Attention tooltip: "Something on this computer needs attention (private space, sign-in). Show the details."
- Button: "Move all agents from this computer".
- Shift-limit hint: "Change the limit below, or set maxConcurrentShifts in the Guildwise app's config.json".
- Private-space warning: "On {name}, the {runtime} runtime runs agents without a private space ({reason}):
  {consequence}".
- Unpair dialog:
  - description: "This computer stops working for you: the Guildwise app on it loses its access and shuts down."
  - list item (polish.spec): "Its access key stops working: the Guildwise app there stops and says it was unpaired."
  - "Its agents wait until you give them a new home. To use this computer again, pair it with a new code."

**`lib/sandbox.ts` and `SandboxWarning.tsx`** (the shared private-space warning; sandbox.spec):

- `CONSEQUENCE`: "an agent could read any file your user can read, including the access key of the Guildwise app."
- `sandboxAdvice`:
  - override: unchanged.
  - windows: "Run the Guildwise app in WSL2 to give it a private space."
  - bwrap/socat: "Install bubblewrap and socat to give it a private space."
  - macOS: "On macOS the Guildwise app needs /usr/bin/sandbox-exec for its private space."
  - "off": 'Set "sandbox" back to "required" in the Guildwise app\'s config.json to turn the private space back on.'
  - default: "Run the Guildwise app in WSL2, or on Linux with bubblewrap and socat, to give it a private space."
- `agentWarning`: "Runs without a private space on {computer}: …".
- `SandboxWarning` lead: "Warning: no private space." Docs link: "How to run the Guildwise app in WSL2".
- `SandboxUnavailable` default: "the private space cannot start".

**Retire and stranded** (workstation-retire, computers-redirect, guide-screenshots):

| Now | New |
|---|---|
| form `aria-label` "Retire workstation" | "Retire computer" |
| "Checking the workstation…" | "Checking the computer…" |
| "This also unpairs the computer: its token is revoked and the runner stops." | "This also unpairs the computer: its access key is revoked and the Guildwise app there stops." |
| "This workstation has no agents. It is retired directly." | "No agents work on this computer. It is retired straight away." |
| "Move its agents to another workstation" | "Move its agents to another computer" |
| "Pair another workstation first." | "Pair another computer first." |
| "the new workstation" / "that workstation" | "the new computer" / "that computer" |
| "I understand these agents run without an OS sandbox on {t}" | "I understand these agents run without a private space on {t}" |
| "Removed workstations with agents" | "Removed computers that still have agents" |
| "Move all agents from this workstation" | "Move all agents from this computer" |

Unchanged: "{n} agents to hand over", "Mark its agents as needing a new home…", "Retiring is not possible while these
agents are working", "Hand over agents of {name}", and the toast "{name} retired: 2 agents moved to …". These name
particular agents (rule 5).

**Signed releases (`SignedRunners.tsx`):**

- "From {since}, this server accepts only signed releases of the Guildwise app, so it unpaired {this computer|these
  computers}. The old version can no longer …"
- Button: "Reinstall the Guildwise app".
- Install note: "Versions of the Guildwise app from before {since} are refused here. This install removes an old
  version from your …".

**Cloud:**

- "Cloud workstations" → "Cloud computers".
- '"Add a workstation"' → '"Add a computer"'.
- "…unpairs the runner" → "…unpairs its Guildwise app".
- "…install the Guildwise runner and pair itself" → "…install the Guildwise app and pair itself".
- "This organization already has a cloud computer."
- "How does your team sign in to Claude?"

**Pickers:**

- `WorkstationPicker`: label "Computer". Empty: "You have no computer yet. Add a computer first: a session runs on
  one of your own computers." Hint: "The session runs on one of your own computers."
- `Integrations.tsx`:
  - "No computer yet", "Add a computer first; you manage its integrations here."
  - "Choose the computer whose logins and tokens you want to manage."
  - "Guildwise app {v}" / "Guildwise app version unknown".
  - "Update the Guildwise app to {min} or newer to connect from here…"
  - "Turned off on this computer (guildwise-runner integrations allow-web on)".

**Uninstall (`uninstall-words.ts`):**

- Keep `RUNNER_DISTRO`, `RUNNER_TASK` and every command builder.
- `instanceLabel`: "Install name (only if it was installed with --instance)".
- "…Agents and the Guildwise app's private space cannot start it."
- "Another named install of the Guildwise app on this computer is not touched."
- "only the Guildwise app's own files go".
- `unregister`: "Remove Guildwise's own Linux:".
- "…also any named install of the Guildwise app there. It never touches your other Linux systems in WSL."
- The "Other runners on this PC…" line: "Other installs of the Guildwise app on this PC can share Guildwise's own
  Linux and its start-up task: they stay. To remove them too, uninstall each one, then use the steps for the install
  without a name."

**Simulation note (`SettingsComputers.tsx`):** "This is a simulation organization. Its team works on a simulated
computer that Guildwise hosts. Your own computers do not receive any work from it." No `<strong>` name.

**Shift limit (`ShiftLimit.tsx`):**

- Local labels:

  ```ts
  const SOURCE_WORDS: Record<ShiftLimitSource, string> = {
    workstation_setting: 'computer setting',
    platform_cap: 'platform cap',
    runner_config: "the Guildwise app's config.json",
    local_fallback: "the Guildwise app's own fallback",
    pairing_budget: 'shared with other pairings',
  };
  ```

- "The Guildwise app enforces …".
- "This version of the Guildwise app does not report the limit it enforces: update it."
- The option and hint "Guildwise app's own value".
- "…at most {cap} shifts per computer…".
- "This version of the Guildwise app is too old to use the setting…".
- "+{n} chats with {ceoName} (not counted)".

**Everything else** (ModelProviders, WorksFor, CheckForUpdates (`OLD_RUNNER_HINT` → "Guildwise app 0.1.34 or newer
needed. It checks for updates by itself once a day."), OfficeSetup ("in the setup window"), WorkstationModelSwitch
(badge "Computer override: {label}"), OrgSourceFolder, NoClaudeSetup ("Which AI should your team use?"), DiskSpace,
AgentToolchains ("Tools the agents can use in their private space…"), LocalEndpoints, PairDialog ("…the computer
your team will work on", "…when the Guildwise app connects"), WorkstationApprovals, WorkstationDevopsLog,
WorkstationSignIns ("see the help of the Guildwise app"), the integrations components): apply rules 4.1. PairDialog's
example `--name "My workstation"` is a value inside a command. Change it to `--name "My computer"` (an example name
only, not a command or flag).

## 5. Tests

**Unit tests (builder).** These suites under `apps/web/src/test` render the in-scope modules. Update every asserted
text that changes, and add assertions for the new wording where a suite has none for a changed sentence:

- add-workstation, workstations-page, computers-page
- retire-workstation-dialog, move-all-agents (button text), cloud-workstations
- signed-runners, runner-updates, check-for-updates, shift-limit, disk-space
- org-source-folder, agent-toolchains, local-endpoints, office-only, office-setup, office-refusals
- no-claude-setup, workstation-model-switch, model-providers, provider-runtimes, ai-runtimes
- works-for, safety-choice, sandbox, computers-uninstall
- desktop-app-download, desktop-app-release, desktop-setup-notice, computer-checklist
- integrations, sign-in-state, claude-account-panel, forge-hosts, gateway-base-url, settings-health

Also grep all of `apps/web/src/test` for each changed sentence. `lib/sandbox.ts` texts are asserted by agent and hire
tests too.

New tests:

- `safety-choice`: the profile row shows "Balanced" when the runner reports `value: 'Standard'` with
  `preset: 'balanced'`.
- One test per CEO-name site: it shows the configured name, not "CEO".
- One scan test over the rendered wizard, card and retire dialog: no `/workstation|runner|installer|sandbox|distro/i`
  in `textContent` outside `<code>`/`<pre>`. This is a cheap stand-in until GWP-838's check lands.

Run: `pnpm --filter web test` (unit only).

**E2E (tester, recorded with `aom e2e-change`).** Spec file names stay.

- `workstation-retire.spec.ts`:
  - form name `Retire workstation` → `Retire computer` (lines 93, 248).
  - `This workstation has no agents` → `No agents work on this computer`.
  - `/Move its agents to another workstation/` → `/Move its agents to another computer/`.
  - `Removed workstations with agents` → `Removed computers that still have agents`.
- `computers-redirect.spec.ts:135,137`: the same form name and no-agents text.
- `guide-screenshots.spec.ts:2801`: the form name `Retire computer`.
- `polish.spec.ts:235`: `runner token stops working` → `access key stops working`.
- `sandbox.spec.ts:63-64`: `without an OS sandbox` → `without a private space`; `runner token` → `access key`.
- Then run these and fix any text assertion they reveal: workstation-leave, workstation-disk-guard,
  workstation-model-switch, computers-uninstall, installer, desktop-app, safety-choice, sandbox-leftovers,
  local-endpoints, office-only, pairing, boardroom, discovery.

Not affected:

- `installer.spec.ts`'s "Could not download the runner" (server text, GWP-835).
- `settings-health`, `tour` and `ceo-chat` texts (GWP-834).
- The "Workstation" select labels in `sharing`, `storage*`, `schedules` and `guide-screenshots:2407` (GWP-834's
  dialogs).

## 6. Risks and order

- **Size.** More than 40 files and several hundred changed lines. Recorded as large.
- **Conflicts.** GWP-797 (wizard progress labels, the same strings) and GWP-813 (Integrations page restructure) edit
  the same lines. The card says to build after the round, so this card is blocked on both. Merge `development` before
  building and keep both intents: their new texts get the new words. GWP-811 touches `ClaudeAccountsTable.tsx` (4
  hits only). Merge on conflict.
- **Shared modules.**
  - `lib/sandbox.ts` and `SandboxWarning.tsx` are rewritten here. GWP-834 must not rewrite them again.
  - The `useCeoName` fallback and `SHIFT_LIMIT_SOURCE_LABEL` are not touched here (GWP-834 and GWP-835/836).
  - GWP-838's exception list must include the names in 2.4.
- **Test ids.** A builder may be tempted to rename `data-testid="workstation-*"`. Don't: the e2e specs select by
  them.
- **Hidden texts.** `aria-label`, `title` tooltips, `Spinner label`, `sr-only`, toasts and `hint` props are easy to
  miss. Grep each file for every old word after editing.

## 7. Acceptance criteria

| Criterion | Design |
|---|---|
| No visible text in this area uses the old words, except commands and file names | 4.1 rules, applied to the full file list in 4.2. The exceptions are listed in 2.4. The scan unit test (section 5) and the manual grep check it. |
| Trust profiles shown as Balanced/Strict, stored value unchanged | 2.2: the presets already use `presetName()`. The profile row now uses `presetName(state.preset)`. No stored value changes. Covered by the new safety-choice test. |
| Sentences rewritten to read naturally | 4.1 rules 5 to 7 and the worked sentences in 4.3. Review reads each diff hunk aloud. |
| Unit and e2e tests updated and passing, spec names unchanged | Section 5: the unit suites for the builder, the e2e change list for the tester. |
