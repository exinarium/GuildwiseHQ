---
title: "GW2-03-DESIGN-NOTES"
kind: file
status: approved
version: 1
document_id: 7b630175-7e8a-4792-94e4-d51c0704422a
approved_at: 2026-12-16T08:05:50.174Z
tags: ["gw2"]
---
# Guildwise 2.0 design, round 2: setup, first project, approvals anywhere

Date: 2026-12-15. Written by the devbox session at the owner's request ("go through the designs tonight, redesign every screen where you need to make changes, get me a running prototype, get it ready so Guildwise can build it").

The owner answered the eight decisions in section 6 on 2026-12-15. The design as a whole is not yet signed off.

## 1. What is in this folder

| Path | What it is |
| --- | --- |
| `proto/dist/guildwise-2-prototype.html` | The running prototype. One self-contained file, no server, no AI. Opens in any browser. |
| `proto/src/`, `proto/build.py` | Its source (plain JavaScript and CSS) and the script that builds the single file. |
| `boards/index.html` | Every screen and state as an image, grouped by page, with the route and state that produce it. |
| `boards/png/` | 81 round-2 boards rendered from the prototype (computer, phone, watch). |
| `boards/png-round1/`, `round1/` | The 76 round-1 boards regenerated with the corrections in section 5, and their generator. |
| `docs/BUILD-CARDS.md` | The work split into cards Guildwise can build, in order, each self-contained. |
| `tools/e2e.js`, `tools/shots.js` | Click-through test of the prototype and the board renderer. |

## 2. The problem, measured

Read from core v1.12.2 on 2026-12-15 (file references are in the research notes at the end).

A new user today goes through about 25 manual steps from sign-up to the first agent on a card. Ten of them are in a terminal. Windows adds an administrator prompt, one to three restarts, a possible firmware setting and an Ubuntu user name and password.

The steps that hurt most, and what the code does today:

| Pain | Today |
| --- | --- |
| Installing the runner | Copy a one-line command into a terminal. Administrator password. Type the sentence `I accept the Standard profile`. Answer a screen of twelve settings. Sign in to Claude inside the terminal and type `/exit`. |
| Approvals on the computer | Copy a pairing command into a terminal, compare a fingerprint, type `yes`. |
| GitHub | Sign-in uses the GitHub command-line tool, which no installer installs. Otherwise paste a classic token, or make an SSH key and paste it into GitHub settings. The bot identity needs a GitHub App the owner creates by hand (about seven steps). |
| New repository | Possible, but hidden in project settings, and the result is a repository with only a README. |
| Tech stack | Nothing chooses, scaffolds or templates one. An empty repository raises a Desk item that makes an empty commit. |
| Knowing the team | One hint in a checklist: "A business analyst, a builder, a reviewer and a tester." Agents are hired one at a time through a nine-field form. |
| Tools | Detected from repository files. Installing is off by default, so the first card waits on a held item. System packages "are yours to install". |
| Watch | Phone notifications already carry Approve and Reject, but each opens a confirm page that needs a signed-in session. Nothing reaches a watch as a button. |

## 3. The design in one page

**Target: sign-up to a running starter app in about seven minutes, with no terminal, on Windows as well.**

1. **Setup is four steps on one page** (`/start`): connect this computer, sign in to your AI, connect your code, start your first project. Each is resumable. A fifth, optional step adds the phone and watch.
2. **One desktop app replaces the install script.** The download is tied to the sign-in, so there is no pairing code to copy. The app runs the same checks as today's installer and `doctor`, shows them as a list, and each failing line has a Fix button. On Windows it asks for administrator rights once and restarts once, then carries on by itself.
3. **One safety choice replaces the typed sentence and twelve questions.** "Balanced" or "Strict", no default selected, with the twelve settings one click away.
4. **A passkey made during setup replaces terminal pairing** for approvals on the computer.
5. **AI sign-in finds what is already there.** If Claude Code or Codex is signed in on the machine, one click reuses it. Otherwise the provider's own page opens. The screen then says how many agents the plan runs at once.
6. **GitHub with no keys.** Sign in through GitHub's device approval, using GitHub's own command-line tool that the installer brings. Choose where the team may work (default: only repositories Guildwise creates). Guildwise creates repositories. SSH stays as an advanced option. "I have no account yet" keeps the code on the computer and moves it later.
7. **A project starts from one sentence.** Ada drafts a plan the user can read in one screen: what it is built with (and why, in plain words, with alternatives), where the code lives, the team (sized to the AI plan), the tools to install, where it runs, and the first cards. One button starts it.
8. **Setting up is visible and recoverable.** Eight steps tick by: project, repository, tools, starter app, first commit, test copy, team, hand-over. A failed step says what happened and offers Try again, Skip, or Ask Atlas.
9. **It ends with something running.** The starter app on a test address, the analyst writing the first card, and the first Desk items.
10. **Decisions have two levels.** Routine ones (answer a question, approve a tool from the trusted list) can be answered from the watch, the phone lock screen or the computer, with 30 seconds to undo. Anything that changes main code, the live site or what the team can reach needs a passkey on the phone or computer; the watch can only say no or hand over.
11. **"Is everything working?" replaces the Workstations box.** One Settings page lists what the team depends on; every line that is not green has a button.

What stays the same: the runner does the work on the user's machine with the user's accounts; the cloud binds and shows; credentials stay sealed to the workstation; agents never hold the git access. Nothing in this round needs the server to call a model or hold a customer credential.

## 4. Screens

81 boards, all reachable in the prototype. `boards/index.html` shows each one. Routes are the prototype's.

| Page | Boards | Routes |
| --- | --- | --- |
| First run | 19 | `/welcome`, `/start`, `/start/computer` (download, Windows prompt, restart, safety choice, passkey, connected, virtualization off, no administrator rights, macOS), `/start/ai` (found, provider window, capacity), `/start/github` (start, device approval, scope, connected) |
| New project | 9 | `/new` (one sentence, plan, stack, team, tools, setting up, failed step, running, blocked until setup) |
| Work | 22 | `/home` (empty, first day, busy), `/desk` (question, tool, access with passkey, passkey sheet, empty, release, dark), `/projects`, `/project/:key` (overview, board, stack and tools, where it runs), `/team` (crew, empty, hire), `/ada`, `/journeys`, `/apps` |
| Settings | 9 | `/settings` (health, health with a problem), `computers` (normal, offline), `ai`, `code`, `tools`, `devices`, `org` |
| Phone and watch setup | 3 | `/start/devices` |
| Phone | 13 | The same routes at 390 px, plus the lock-screen notification |
| Watch | 6 | Face with complication, question, tool approval, approved with undo, "needs the phone", all clear |

States drawn that round 1 lacked: empty (Home, Desk, Projects, Team), failure (install step, computer offline, virtualization off, no administrator rights), and waiting (provider window, device approval).

### Changes to the shell

- Main navigation: Home, Desk, Projects, Team; under "Business": Journeys, Apps and forms; then Settings. "Agents" is called "Team". The lime button is "New project".
- The Workstations box is gone from the sidebar (SPEC answer 1). A one-line health link takes its place.
- Phone tab bar: Home, Projects, Ada, Desk, Team, and the lime plus for a new project.
- Costs are shown as share of the AI plan used, not dollars, because a subscription sign-in has no metered price (review brief 1.3).

## 5. Round-1 boards: what happens to each

Corrected and regenerated (`round1/`, images in `boards/png-round1/`):

| Board | Correction |
| --- | --- |
| All app boards | Sidebar follows the new navigation; Workstations box replaced by the health link. |
| `desk`, `ceo`, `authority`, `desk-ada-panel` | The expense is $6,400, over Ada's $5,000 limit, so it reaches Sam. Before, $2,400 was "over $1,000" while Ada's limit was $5,000. |
| `jd-a-*`, `jd-b-*` | The false check "no path for exactly 5 days" is replaced by a real one. Step count reads "6, and 3 inside branches" everywhere. |
| `s-home`, `s-workstations` | Agree with each other: Studio Mac and Build PC online, Cloud VPS offline two days. |
| `vault-postgres` | Host is reachable from outside; "Workstation only" names a machine that is online. |
| `form-designer` | Subtitle matches the layout; the nonsensical rule on the date field is replaced; working days skip weekends and public holidays. |
| `landing` | "Pricing" and "Free hosting" become "Free and open"; demo card and button label make sense. |

Replaced by round-2 boards (keep round 1 only for reference):

| Round 1 | Replaced by |
| --- | --- |
| `newproj-1` to `newproj-4` | `np-01` to `np-08` |
| `hire-sheet`, `hire-done`, `agents` | `w-16` to `w-18` |
| `home`, `desk`, `desk-passkey`, `desk-approved`, `desk-dark` | `w-01` to `w-09`, `w-22`. The round-1 merge detail (diff, tests, risk analysis, confidence) stays for merge items; round 2 adds the level, the other item kinds and the empty state. |
| `s-home`, `s-workstations`, `s-providers`, part of `s-integrations` | `s-01` to `s-08` |
| `phone-home`, `phone-desk`, `phone-desk-passkey`, `phone-project`, `phone-ada`, `phone-agents` | `p-01` to `p-13` |
| `projects`, `project-overview`, `environments` (first-time state) | `w-10` to `w-15` |
| `sign-in` | `fr-01` |

Carried unchanged, still open from the review brief (not redrawn tonight): journey designers A and B, describe-an-app, form designer, data vaults, authority matrix, approver view, templates, business hours, test reliability, releases, costs, platform admin. The brief's larger concerns about them (hero example, scope, engine gaps) stand.

The vault boards now keep the database sign-in on a computer the user chooses, following the owner's answer of 2026-12-15.

## 6. Decisions, as answered by the owner on 2026-12-15

| # | Question | Answer |
| --- | --- | --- |
| 1 | Desktop app as the installer | Yes, and improve the terminal installer too: a desktop app cannot serve machines with no screen. |
| 2 | Safety choice | One explicit click, Balanced or Strict, neither preselected. |
| 3 | GitHub sign-in | Bundle GitHub's own command-line tool. No Guildwise GitHub App. |
| 4 | One-tap answers from a notification | Routine decisions only, on by default, 30 seconds to undo. |
| 5 | What is routine | Questions, plan approvals, trusted tool installs, retries. Merges never. |
| 6 | iPhone companion app | Not now. Android watches first; decide later. |
| 7 | Trusted tool list | Small (about 30 tools for the starter stacks), kept by the team. |
| 8 | Words | Team, Computers, Balanced and Strict, private space. |

Two earlier questions were answered the same day: data-vault database sign-ins are sealed to a computer the user chooses (not a server store), and "office work only" is offered as a fallback on Windows PCs that cannot run the Linux feature.

What answer 3 changes in the design: GitHub's own tool signs in with access to all the user's repositories, so "where may the team work" is a limit Guildwise keeps on the computer, not one GitHub enforces. The screens say so. The access does not expire by itself.

What answer 6 changes: the watch boards show a Wear OS watch. Apple Watch shows the decision and a tap opens the iPhone.

## 7. Not verified

- Notification buttons from an installed Android web app on a Wear OS watch. Expected to work, since Chrome posts ordinary Android notifications; not tested on a device. Card C5.
- "One restart" on Windows. Today's installer can need up to three. One is the design target for a single elevated helper with a resume-after-restart entry; not tested.
- Whether each AI provider allows a personal plan to drive unattended agents (review brief, concern 8). The AI screen links to "what each plan allows"; the content is not written.
- Detecting and reusing an existing Claude Code sign-in for the dedicated runner user. Today macOS uses `claude setup-token`; the one-click version is a design assumption.
- The prototype was tested by an automated click-through in desktop Chromium and by looking at the renders. It was not tried on a real phone or watch.

## 8. Where the facts came from

- Today's install, AI sign-in, git access, tools and doctor: `docs/USER-GUIDE.md`, `docs/RUNNER.md`, `apps/server/src/installer/templates/`, `apps/runner/src/setup/`, `apps/runner/src/integrations/github.ts`, `apps/runner/src/toolchain/`, `apps/web/src/components/workstations/AddWorkstationWizard.tsx`, `apps/server/src/queries/setup-checklist.ts`.
- Projects, roles, Desk, push: `apps/web/src/pages/Projects.tsx`, `apps/server/src/commands/projects.ts`, `packages/shared/src/roles/builtin.ts`, `apps/web/src/components/agents/HireDialog.tsx`, `packages/shared/src/events/desk.ts`, `apps/server/src/push/`, `apps/web/public/sw.js`, `apps/server/src/routes/desk.ts`.
- Watch and platform behaviour: WebKit's note on Web Push for home-screen apps (mirrors to Apple Watch, no action buttons), Apple's watchOS notification-action documentation (iPhone app actions are forwarded to the watch), Android's Wear notification guide, Chrome's notification-actions note (two actions).
- "Grok Bot" (xAI, beta August 2026) is the product the owner most likely meant: named always-on agents with a chief-of-staff agent routing to specialists, each on a cloud computer, on a paid plan. Guildwise's difference is that the work runs on the user's own machine and plan. Worth copying: role cards, chief-of-staff routing, texting an agent like a colleague.
