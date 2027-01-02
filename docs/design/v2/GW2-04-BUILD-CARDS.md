---
title: "GW2-04-BUILD-CARDS"
kind: file
status: approved
version: 1
document_id: 16174443-8ffa-4ed7-ba52-d72c81146349
approved_at: 2026-12-16T08:05:35.884Z
tags: ["gw2"]
---
# Guildwise 2.0, round 2: build cards

Date: 2026-12-15. Card briefs for the GWP project, in build order. They follow the owner's answers of 2026-12-15 (spec, section 8). Nothing is on the board yet.

**How to use this.** Each card stands alone, because agents cannot read files outside the repository. Card A1 puts the design set into the repository; every later card refers to boards by name under `docs/design/v2/boards/` and to routes in `docs/design/v2/prototype.html`.

**Rules for every card.**
- The runner does the work on the user's machine. No card may make the server call a model, or store a git, AI or database credential on the server.
- User-facing words follow the prototype: Team, Computers, private space, Balanced and Strict, Desk.
- Every screen ships with its empty, waiting and failed state as drawn.
- Sizes: S is under a day of agent work, M a few days, L a week or more and should be split by the architect.

**Parked.** One card, C6, is marked ⛔: the owner decided not to build it now.

---

## Phase A. Setup without a terminal

### A1. Add the 2.0 design set to the repository (S)
Copy the prototype, board images, board index and both design documents to `docs/design/v2/`. Add a short README that says how to open the prototype and that it is the reference for 2.0 screens.
Done when: the folder is in the repository and the prototype opens from a checkout with no network.

### A2. Preflight checks as data (M)
Today `guildwise-runner doctor` prints text. Make every check a typed record: id, title, plain-language detail, state (ok, running, needs_you, failed, waiting), and an optional fix id. Add `doctor --json`. Add the missing checks: git host sign-in, AI runtime sign-in, virtualization (Windows), free disk, approval passkey present.
Done when: `doctor --json` returns the list on Linux, macOS and WSL2; each check has a unit test for ok and failed; the text output is unchanged.
Boards: `fr-05`, `s-01`.

### A3. Setup hub replaces the checklist (M)
New route `/start` with four steps (computer, AI, code, first project) and the optional phone-and-watch step, driven by an extended `setup-checklist` query. Steps are resumable and show a done line with real values. Home shows a "Finish setting up" card until the four are done.
Done when: a new organization lands on `/start`; each step links to its screen; finishing a step updates the hub without reload; the old checklist component is removed.
Boards: `fr-02`, `fr-19`, `w-01`, `p-13`. Depends on: A2.

### A4. Guildwise desktop app: shell and pairing (L)
A small signed desktop app for Windows, macOS and Linux that installs and manages the runner. It shows the preflight list from A2 with a Fix button per line, runs fixes with one elevation, sits in the tray or menu bar and updates itself. The download link carries a one-time pairing token (30 minutes, as today), so the user copies no code; the 6-character code stays as a fallback.
Split suggestion: (a) app shell and preflight view, (b) pairing by link, (c) signed builds and updates per system.
Done when: on a clean machine of each system, download, open, approve one system prompt, and the web page shows "connected" without a terminal.
Boards: `fr-03`, `fr-04`, `fr-08`, `fr-11`. Depends on: A2.

### A5. Windows: one prompt, one restart, resume (L)
One elevated helper turns on the Windows feature and installs the dedicated distribution without the Ubuntu name-and-password prompt. If a restart is needed, register a resume entry so setup reopens and continues after sign-in. Before starting, check firmware virtualization; if off, show the guide for the detected model and send it to the user's phone. If the user has no administrator rights, show the three ways forward (IT note, another machine, office work only).
Done when: tested on a clean Windows 11 machine: at most one prompt and one restart; the virtualization-off and no-rights cases show the drawn screens; an existing WSL install is reused.
Boards: `fr-05`, `fr-09`, `fr-10`. Depends on: A4.

### A6. One safety choice (M)
Replace the typed sentence and the twelve-line screen with two presets, Balanced (today's Standard) and Strict, chosen by an explicit click with no default. The twelve settings stay reachable from "See the 12 settings" and from Settings, Computers. Changing them later needs the approval passkey on that computer.
Done when: both presets produce exactly today's Standard and Strict configurations (test compares the files); the terminal `setup` command still works.
Boards: `fr-06`. Depends on: A4.

### A7. Approval passkey during setup (M)
Create a passkey (Windows Hello, Touch ID, or a security key) in the desktop app during setup and register it for held items on that computer. This replaces pairing the local Approvals page through a terminal command and fingerprint check.
Done when: a held item can be approved with the passkey on a machine that never ran `approvals pair`; the terminal pairing still works.
Boards: `fr-07`, `w-07`. Depends on: A4.

### A8. AI sign-in from the app (M)
Detect an existing Claude Code or Codex sign-in on the machine and offer "Use this", which gives the runner user its own sign-in through the provider's supported route. Otherwise open the provider's sign-in page from the app. Install the chosen runtime if missing. After sign-in, show how many agents the plan runs at once (a table per plan, editable by the operator) and what happens when the plan runs out.
Done when: Claude and one other provider can be connected with no terminal; an API key path exists; the capacity number appears on the AI screen, the Team page and the project plan.
Boards: `fr-12` to `fr-14`, `s-05`. Depends on: A4.
Open: which plans allow unattended use; the "what each plan allows" page needs content.

### A9. Git host sign-in with no keys (M)
The installer brings GitHub's command-line tool into the runner's private space (today no installer does, so sign-in fails with "not installed"). Sign-in is the tool's device approval, started from the app or the web page: the user sees a code, approves on GitHub, and never touches the tool. Because this sign-in can reach all the user's repositories, the runner keeps the limit the user picks (only repositories Guildwise creates, chosen ones, or all) and refuses clone, push and create outside it. Also: default owner for new repositories, "Commit as" filled from the GitHub profile, and disconnect that signs the tool out. Keep SSH as "advanced" with one button that opens the git host's add-key page with the key filled in. GitLab, Bitbucket and Azure DevOps follow with their own tools where they have one.
Done when: on a clean machine a user connects GitHub in under a minute with no terminal, and a repository is created, cloned and pushed to; a push to a repository outside the chosen limit is refused with a clear message (test); the doctor check from A2 goes green; disconnect removes the sign-in.
Boards: `fr-15` to `fr-18`, `s-06`. Depends on: A2.

### A10. Keep code on this computer (S)
A project may start with a local repository when no git host is connected. Connecting one later pushes the history and switches the project over.
Done when: a project created with "keep it on this computer" runs cards; connecting GitHub afterwards moves it with history.
Boards: `fr-15`, `np-02`. Depends on: A9.

### A11. Terminal installer for machines with no screen (M)
A desktop app cannot run on a server. Bring the one-line installer up to the same level: it uses the checks from A2 and offers each fix, asks the single safety question from A6 instead of the typed sentence and twelve lines, pairs from the link with no code to copy, signs in to the AI and to GitHub by showing a code to approve in any browser, and prints one plain line per step. The web page follows along live, as it does for the app. This is also the "always-on server" route on the setup screen.
Done when: a fresh Ubuntu server with no screen goes from the one-line command to "connected", AI signed in and GitHub connected, with no question other than the safety level and the sign-in approvals; the web page shows the same check list as for the app.
Boards: `fr-03`, `fr-05`. Depends on: A2, A6, A9.

### A12. Office work only, as a fallback on Windows (M)
When a Windows PC cannot run the Linux feature (no administrator rights, or virtualization that cannot be switched on), offer "Start with office work only": business agents that run with no file or shell access at all, on an AI API key. Code projects stay unavailable on that PC and the screen says so. Shown only as a fallback, never as the default.
Done when: on such a PC a user reaches a working business agent with an API key and no Linux feature; starting a code project there explains what is needed instead of failing.
Boards: `fr-10`. Depends on: A5, A8.

## Phase B. A project from one sentence

### B1. Stack catalogue (M)
A shared, typed list of starters. Each has: id, name, one-line tag, a plain-language "why" and "when not", parts, tools with pinned versions, the non-interactive create command, files that identify it in an existing repository, and how to start a test copy. First twelve: Next.js, Astro, Vite and React, SvelteKit, Expo, Django, FastAPI, Rails, Laravel, .NET web API, Go, empty repository. Verify every create command in the sandbox; do not trust the list in the design notes.
Done when: a test creates each starter in the sandbox and starts it.
Boards: `np-03`, `w-14`.

### B2. Toolbox and trusted list (L)
Tools install inside the runner's private space through one manager with pinned versions and checksums. A trusted list ships with the tools the twelve starters need, about 30. It is kept small on purpose and kept current by the team: add a short page on how a tool gets onto the list and how versions are bumped. Policy per organization: install from the trusted list and ask for the rest (default under Balanced), always ask, never. A request outside policy becomes a Desk item of kind "tool". Replaces setup lines 7 and 8.
Done when: starting a Next.js project on a clean machine installs its tools with no question under Balanced and with one Desk item each under Strict; Settings, Tools lists what is installed and for which project.
Boards: `np-05`, `w-05`, `s-07`. Depends on: A6, B1.

### B3. Crews and capacity (M)
Three presets (solo builder, product crew, full crew) as shared data: roles, when to use, how many run at once. A command that hires a whole crew in one step, with names, models and workstation chosen by defaults. The plan screen warns when a crew wants more seats than the AI plan runs at once.
Done when: one call hires a crew; Team shows them; the warning appears for the full crew on a three-seat plan.
Boards: `np-04`, `w-16`, `w-17`. Depends on: A8.

### B4. Ada drafts the project plan (L)
From one sentence (or a picked starting point, or an existing repository), the chief-of-staff agent on the user's runner returns a typed plan: name, key, stack with reason and two alternatives, repository choice, crew, tools, where it runs, first cards. The web screen shows it as six sections that open to edit. Nothing is created until "Start the project".
Done when: three test sentences (a booking site, a phone app, a research digest) each give a valid plan; every section can be changed; the plan survives a reload; a sentence Ada cannot plan gives a clear "I need to know…" question instead of a guess.
Boards: `np-01` to `np-05`, `p-10`, `p-11`. Depends on: B1, B3.

### B5. Project bootstrap as one tracked job (L)
"Start the project" runs eight steps as one job with a state per step: create project, create repository (or local folder), install tools, create the starter, first commit, start a test copy, hire the crew, hand over to the analyst with the first cards. Each step can be retried or skipped where safe. Progress shows on the setup page and on Home. The empty-repository Desk item goes away for projects created this way.
Done when: the booking-site plan reaches "running" on a clean machine; killing the runner mid-job and restarting resumes it; a forced tool-download failure shows the drawn failed state and Try again works.
Boards: `np-06`, `np-07`, `np-08`. Depends on: A9, B2, B3, B4.

### B6. Bring in existing code (M)
Pick a repository; DevOps identifies the stack from the catalogue's rules, lists the tools it needs and what is missing, and produces the same plan screen with "Built with" filled in from what was found.
Done when: three sample repositories (Next.js, Django, an unknown stack) each give a sensible plan; the unknown one says so plainly.
Boards: `np-01`. Depends on: B4.

### B7. Test copy with an address (M)
The starter and every card's test copy get an address only the owner can open, shown on the ready screen, the project page and Desk items.
Done when: the address opens the running starter from the owner's phone and from no one else's.
Boards: `np-08`, `w-12`, `w-15`. Depends on: B5.

## Phase C. Decide anywhere

### C1. Two levels for Desk items (M)
Classify every Desk item on the server as routine or passkey, from its kind and what it touches, never from anything the client sends. Table: routine = questions, plan approvals, tool installs from the trusted list, retries; passkey = every merge to main, releases, secrets and access, grants, spending, deletion, and everything that needs step-up today. Show the level on the item with one sentence saying why.
Done when: every existing item kind has a level and a test; the level shows on Desk on computer and phone.
Boards: `w-04` to `w-06`, `w-09`, `p-03`.

### C2. One-tap answer from a notification (M)
For routine items only: a notification button applies the answer without opening a page, using the existing single-use, user-bound, 15-minute token. The answer can be undone for 30 seconds; the agent is not released until then. Passkey-level items get "Review" and "Not now" only. "Not now" never needs a passkey. On by default once a phone is added; one switch in Settings turns it off.
Needs a security review before merge: this removes today's "nothing happens until you press the button" page for routine items.
Done when: on Android and desktop Chrome a routine item is answered from the notification with the app closed; undo works; a passkey item cannot be approved this way (test); every outcome is in the audit log.
Boards: `p-05`, `p-06`. Depends on: C1.

### C3. Passkey for passkey-level items on the phone (M)
Approving a passkey-level item asks for a WebAuthn passkey bound to the item's hash, on phone and computer. Replaces the password or code step-up for these items.
Done when: a merge and a release can be approved on a phone with Face ID or fingerprint; a changed commit after the prompt is refused as stale.
Boards: `w-07`, `p-04`. Depends on: C1.

### C4. Devices and wrist policy (M)
Settings, Phones and watches: list of devices, what each may decide, the wrist policy (routine, or nothing), quiet hours, "Send a test". Phone pairing by QR code that signs in with a passkey and offers install.
Done when: a phone can be added by scanning; the policy changes which buttons a notification carries; quiet hours hold routine items.
Boards: `d-01` to `d-03`, `s-08`. Depends on: C2.

### C5. Wear OS check on a real watch (S)
Test card, no code expected: confirm that the two notification buttons from the installed Android web app appear and work on a Wear OS watch and a Galaxy Watch. Record what the user must switch on.
Done when: a short test note with photos or a screen recording is attached to the card.
Depends on: C2.

### C6. iPhone companion app for Apple Watch buttons (L) ⛔ parked
Parked by the owner on 2026-12-15: Android watches first, decide later. Draft only; do not start.
A minimal native iPhone app whose only job is notifications with Approve and Not now, which the watch shows without a watch app. It needs the server to send through Apple's push service and an Apple developer account. Separate repository. Order of buttons: Not now is never first, so a double tap cannot approve.
Done when: the owner takes it out of the park and scopes it. Until then, Apple Watch shows the decision and a tap opens the iPhone (part of C2 and C4).
Boards: `wt-01` to `wt-06`.

## Phase D. Shell and screens

### D1. Navigation and shell (M)
Sidebar: Home, Desk, Projects, Team; Business: Journeys, Apps and forms; health link; Settings. Phone tab bar: Home, Projects, Ada, Desk, Team and the plus button. The Workstations box leaves the sidebar. Existing pages not in the new navigation stay reachable from Settings or the palette until their own cards.
Boards: `w-02`, `p-01`.

### D2. Home (M)
Greeting, "N things need you" banner, current project, four stats (agents working, AI plan used today, computers, cards this week), projects, live now. Empty state for an organization with no project.
Boards: `w-01` to `w-03`, `p-01`. Depends on: D1.

### D3. Desk (M)
List and one item at a time. Item shows who asks, the question, Ada's recommendation, actions, level. Empty state "Nothing needs you". History of decisions with the device each was made on.
Boards: `w-04` to `w-09`, `p-02`, `p-03`. Depends on: C1, D1.

### D4. Settings: is everything working? (M)
Overview lists the preflight checks from A2 for the whole organization with a fix per line. Sections: Computers, AI accounts, Code hosting, Tools, Phones and watches, Organization. A computer that is offline says since when, what waits for it, and offers reconnect or moving its work.
Boards: `s-01` to `s-09`, `p-12`. Depends on: A2, D1.

### D5. Team and hire (S)
Team grid with what each agent is doing, Ada's suggestion, capacity. Hire sheet reduced to role, name and project, with model, effort and computer under "more".
Boards: `w-16` to `w-18`, `p-08`. Depends on: B3, D1.

### D6. Project page (M)
Tabs: Overview, Board, Stack and tools, Where it runs. "Where it runs" explains test copies, test site and live site, and does not ask for hosting until the user wants to go live.
Boards: `w-12` to `w-15`, `p-07`. Depends on: B1, B7, D1.

---

## Suggested order

1. A1, A2, D1, then A3 and D4: visible progress with no new installer.
2. A9 and B1 to B5: the largest pain after install (git access, stack, team, tools) can ship on today's installer.
3. A6, then A11: the terminal installer improves first, because it needs no signed builds and serves servers.
4. A4, A5, A7, A8, A10, A12: the desktop app.
5. C1 to C5, then D2, D3, D5, D6.
6. C6 stays parked.

Step 2 before step 3 is deliberate: it removes the SSH keys, the empty repository and the team guesswork for every existing user, and does not wait on signed installers for three systems.

## Not in these cards

Journey designer, form designer, describe-an-app, data vaults, authority matrix, templates, business hours. They keep their round-1 designs and the open points in the review brief.
