---
title: "GW2-01-SPEC"
kind: file
status: approved
version: 1
document_id: 198227f4-de4f-4c21-9eab-abef763e253d
approved_at: 2026-12-16T08:06:18.776Z
tags: ["gw2"]
---
# Guildwise 2.0 spec: setup, first project, decisions anywhere

Version: draft 2, 2026-12-15. Status: the owner answered the eight open decisions on 2026-12-15 (section 8); the spec as a whole is not yet signed off.
Companion files: GW2-02-SCREENS (what every screen says), GW2-03-DESIGN-NOTES (why), GW2-04-BUILD-CARDS (the work), GW2-prototype.html (the running reference), GW2-boards-*.pdf (pictures).

## 1. Purpose

A new user gets from sign-up to a running starter app with a working team in about seven minutes, on Windows, macOS or Linux, without opening a terminal. After that, decisions reach them on their computer, phone or watch.

The product idea does not change: a team of AI agents run like an organization, on the user's own computer, with the user's own AI plan.

## 2. Who it is for

- **The new owner.** Runs a business of one to five people, or builds their own products. May not know git, SSH, WSL or what a tech stack is. Has an AI plan (Claude, ChatGPT or Gemini) or will get one.
- **The technical owner.** Knows all of that and wants to choose for themselves. Every automatic choice must be changeable, and the terminal installer stays.

## 3. What does not change (rules for every requirement)

- G1. Agents work on the user's computer through the runner. The server makes no model calls for an organization.
- G2. AI sign-ins, git access, secrets and keys are stored sealed on the user's computer. The server relays, and never holds them in readable form.
- G3. Agents never hold git access. The runner pushes for them.
- G4. Agents work inside the sandbox ("private space"). Native Windows without a sandbox stays opt-in only.
- G5. The server decides what a Desk item is and what may approve it. Nothing a notification, phone or watch sends is trusted for that.
- G6. Saying no never needs a passkey. Saying yes to anything that changes main code, a live site, or what the team can reach always does.
- G7. Everything the new flow does can still be done the old way (terminal installer, SSH keys, hiring one agent at a time).

## 4. Words

| In the product | Means | Technical name today |
| --- | --- | --- |
| Computer | A machine agents work on | Workstation |
| Guildwise app | The desktop app that installs and manages the runner | Runner, installer |
| Private space | Where agents work, separated from the user's files | Sandbox, dedicated user or distro |
| Team | The agents | Agents |
| Ada | The chief of staff | CEO agent |
| Desk | Decisions that are the user's | Desk |
| Balanced, Strict | The two safety presets | Standard, Strict profile |
| Stack | What a project is built with | (new) |
| Crew | A preset team for a project | (new) |
| Routine, Needs your passkey | The two levels of a decision | (new) |

## 5. Requirements

Each requirement names the screens (boards) that show it and the cards that build it.

### 5.1 Setup hub

- S1. After sign-up a new organization lands on a page with four steps: Connect this computer, Sign in to your AI, Connect your code, Start your first project. A fifth, optional step: Add your phone and watch. *(fr-02; A3)*
- S2. Each step shows one of: to do, current, done. A done step shows real values (computer name, account, plan capacity). *(fr-19; A3)*
- S3. The user can leave at any point and resume. Home shows "Finish setting up" until the four steps are done. *(w-01; A3)*
- S4. The page says what is installed on the computer, what stays on the computer, and what Guildwise holds. *(fr-02; A3)*
- S5. Signing up with GitHub is offered and fills in the identity for step 3. *(fr-01; A9)*

### 5.2 Connect this computer

- C1. One download per system. The download is tied to the signed-in user, so no pairing code is typed. A typed code remains as fallback. *(fr-03; A4)*
- C2. The app shows its checks as a list. Each check is ok, running, needs you, failed or waiting, with one plain sentence. A failed check offers a fix. *(fr-05; A2, A4)*
- C3. The checks are: this computer is suitable; the separation feature is on; the private space is built; safety level chosen; approval passkey created; connected to the organization. *(fr-05 to fr-08; A2)*
- C4. The app asks the system for administrator rights at most once. *(fr-04; A4, A5)*
- C5. Windows: if a restart is needed the app says so, restarts on request, and continues by itself after sign-in. Target: one restart. No Ubuntu name or password is asked. *(fr-05; A5)*
- C6. Windows: if firmware virtualization is off, the app says so in plain words, shows steps for the detected model, sends them to the user's phone, and offers "use an always-on server instead". *(fr-09; A5)*
- C7. If the user lacks administrator rights, the app offers: a note for their IT person, another computer or server, or office-work agents only. *(fr-10; A5, A12)*
- C8. Safety: the user picks Balanced or Strict by an explicit click. Neither is preselected. The detailed settings are one click away and changeable later with the passkey. Balanced equals today's Standard; Strict equals today's Strict. *(fr-06; A6)*
- C9. The user creates an approval passkey (Windows Hello, Touch ID or security key). It approves held items on that computer. No terminal pairing. *(fr-07; A7)*
- C10. The web page follows the app's progress live and can be closed. *(fr-05; A4)*
- C11. Other routes are offered and work: another computer (link by email), an always-on server, the terminal installer. *(fr-03; A4, A11)*
- C12. The terminal installer serves machines with no screen. It runs the same checks, offers the same fixes, asks the same single safety question, and never needs a second machine's browser except to approve sign-ins. *(A11)*

### 5.3 Sign in to your AI

- A1. If a supported AI tool is already signed in on the computer, offer "Use this". The agents get their own sign-in; the user's own tool keeps working. *(fr-12; A8)*
- A2. Otherwise the provider's own sign-in page opens from the app. Guildwise never sees the sign-in. *(fr-13; A8)*
- A3. An API key can be used instead. *(fr-12; A8)*
- A4. After sign-in the screen states how many agents the plan runs at once and what happens when the plan runs out (agents wait, one note, nothing charged). *(fr-14, s-05; A8)*
- A5. The runtime is installed by the app if missing. *(A8)*

### 5.4 Connect your code

- G1c. GitHub is connected by approving a code on GitHub's own page. No SSH key and no token. The installer brings GitHub's command-line tool; the user never installs or runs it. *(fr-15, fr-16; A9)*
- G2c. The user chooses where the team may work: only repositories Guildwise creates (default), chosen repositories, or all. The GitHub sign-in itself reaches all the user's repositories; the runner enforces the choice and refuses clone, push and create outside it. The screen says so. *(fr-17; A9)*
- G3c. The user chooses where new repositories are created (personal account or an organization). *(fr-17; A9)*
- G4c. Guildwise can create a repository, clone it and push to it with this sign-in. *(A9)*
- G5c. "Commit as" is filled from the GitHub profile and can be changed. *(fr-18; A9)*
- G6c. Disconnect removes the access from every computer. *(s-06; A9)*
- G7c. Without any git host account, the code can stay on the computer and move to a host later with its history. *(fr-15; A10)*
- G8c. SSH stays as an advanced route: the key is made for the user and one button opens the host's add-key page with the key filled in. *(fr-15; A9)*
- G9c. GitLab, Bitbucket and Azure DevOps follow the same pattern where they support it. *(fr-15; A9)*

### 5.5 New project

- P1. A project starts from one sentence, a starting point (website, shop, phone app, web app, API, automation, research, office work), or an existing repository. *(np-01; B4, B6)*
- P2. Ada returns a plan with six parts: built with, code lives in, team, tools, where it runs, first cards. Nothing is created yet. *(np-02; B4)*
- P3. "Built with" names one stack with a plain reason, at least two alternatives each with when to choose it, and a route for users who know what they want. *(np-03; B1, B4)*
- P4. "Team" proposes a crew, shows each agent's role in one sentence, and warns when the crew wants more agents at once than the AI plan runs. *(np-04; B3)*
- P5. "Tools" lists what will be installed on which computer, with size, and says they go into the private space. *(np-05; B2)*
- P6. "Where it runs" promises a test copy now and defers hosting until the user wants to go live. *(np-02; B7)*
- P7. Every part can be changed before starting. *(np-03 to np-05; B4)*
- P8. If setup steps 1 or 2 are not done, the new-project page says what is missing and links to it. *(np-09; A3)*
- P9. If Ada cannot plan from the sentence, she asks a question instead of guessing. *(B4)*

### 5.6 Setting up a project

- B1r. "Start the project" runs as one job with visible steps: create the project, create the repository, install the tools, create the starter app, save the first version, start a test copy, hire the team, hand over to the analyst. *(np-06; B5)*
- B2r. Each step shows waiting, running, done or failed. A failed step says what happened in plain words and offers Try again, Skip (where safe) and Ask Atlas. *(np-07; B5)*
- B3r. The job survives closing the page and restarting the runner. *(B5)*
- B4r. It ends on a page that shows the running starter app at a test address only the owner can open, who is working, and the first Desk items. *(np-08; B5, B7)*
- B5r. A project created this way never raises the "empty repository" Desk item. *(B5)*

### 5.7 Tools

- T1. Tools are installed for the user, inside the private space, with pinned versions. *(B2)*
- T2. A trusted list covers what the starter stacks need, about 30 tools, kept current by the team. *(B2)*
- T3. Policy per organization: install from the trusted list and ask for anything else; always ask; never install. *(s-07; B2)*
- T4. A tool request outside policy is a Desk item that says who needs it, why, its size, and whether it is on the trusted list. *(w-05; B2, C1)*
- T5. Settings lists installed tools per computer and which project needs each. *(s-07; B2)*

### 5.8 Team

- M1. Crews: solo builder, product crew, full crew. One action hires a crew. *(np-04; B3)*
- M2. The DevOps agent still comes with each computer. *(np-04; B3)*
- M3. The Team page shows what each agent is doing, Ada's suggestion (or "nobody else yet"), and AI plan capacity. *(w-16; D5)*
- M4. Hiring one agent asks for role, name and project. Model, effort and computer are under "more" with defaults. *(w-18; D5)*
- M5. With no project, the Team page says a project will propose the team. *(w-17; D5)*

### 5.9 Decisions

- D1. Every Desk item has a level: Routine or Needs your passkey. The item shows the level and one sentence why. *(w-04 to w-06; C1)*
- D2. Routine: questions, plan approvals, tool installs from the trusted list, retries. Needs your passkey: every merge to the main branch, releases, secrets and access, new rights for an agent, spending, deletion, and everything that needs step-up today. *(C1)*
- D3. A routine item can be answered from a notification button without opening the app. This is on once a phone is added and can be turned off. The answer can be undone for 30 seconds and the agent is not released until then. *(p-05; C2)*
- D4. A passkey item's notification offers Review and Not now only. *(p-06; C2)*
- D5. Approving a passkey item asks for a passkey bound to the exact version shown. If the version changed, the approval is refused and the item is shown again. *(w-07, p-04; C3)*
- D6. Each item shows Ada's recommendation and the reason. *(w-04; D3)*
- D7. History lists each decision with the device it was made on. *(D3)*
- D8. With nothing waiting, the Desk says so and says where the next decision will reach the user. *(w-08; D3)*

### 5.10 Phone and watch

- W1. A phone is added by scanning a code: it signs in with a passkey, offers install, and asks for notifications. *(d-01; C4)*
- W2. The user chooses what the wrist may decide: routine decisions (on unless changed) or nothing. *(d-03; C4)*
- W3. Watch, routine item: who asks, the question in one or two lines, the answers. After answering: confirmation and Undo. *(wt-02 to wt-04; C2, C6)*
- W4. Watch, passkey item: Open on phone, Not now. *(wt-05; C2, C6)*
- W5. Watch face shows how many decisions wait, or "All clear". *(wt-01, wt-06; C6)*
- W6. Wear OS and Galaxy Watch get the buttons from the installed Android web app. Apple Watch shows the decision and a tap opens the iPhone; buttons on Apple Watch are not part of 2.0. *(d-02; C5)*
- W7. Quiet hours hold routine items; anything blocking a release still comes through. *(s-08; C4)*
- W8. If an iPhone companion app is built later, "Approve" is never its first button, so a double tap cannot approve. *(C6, parked)*

### 5.11 Shell and health

- H1. Navigation: Home, Desk, Projects, Team; Business: Journeys, Apps and forms; Settings. Phone: Home, Projects, Ada, Desk, Team and a plus button. *(w-02, p-01; D1)*
- H2. The sidebar shows one line of health instead of the Workstations box. *(w-02; D1)*
- H3. Settings opens on "Is everything working?": computers, AI account, code hosting, tools, phone and watch, approval passkey. Each line that is not ok has a button that fixes it. *(s-01, s-02; D4)*
- H4. A computer that is offline says since when, what is waiting for it, and offers reconnect or moving its work. *(s-04; D4)*
- H5. Home shows: decisions waiting, the current project, agents working, share of the AI plan used today, computers, cards done this week, projects, live work. With no project it offers to start one. *(w-01 to w-03; D2)*
- H6. Usage is shown as a share of the AI plan, not as money, when the sign-in is a plan. *(w-02, s-05; D2)*
- H7. Every list screen has an empty state that says what will appear there and how to start. *(w-01, w-08, w-11, w-17)*

## 6. Not in this spec

Journey designer, form designer, describe-an-app, data vaults, the authority matrix, templates, business hours. They keep their round-1 designs. Hosting the live site is deferred to its own design.

## 7. Measures

- Time from sign-up to a running starter app on a clean Windows 11 machine: target under 10 minutes, of which under 3 minutes is the user doing something.
- Terminal commands typed by the user: 0.
- Manual steps from sign-up to first agent working: from about 25 today to under 10.
- Share of new organizations that reach a running project within a day.
- Median time a routine Desk item waits for an answer.

## 8. Decisions made by the owner (2026-12-15)

1. **Installer:** a desktop app, and the terminal installer is improved alongside it, because a desktop app cannot serve machines with no screen (servers). Both run the same checks and fixes.
2. **Safety level:** one explicit click between Balanced and Strict, neither preselected. The typed sentence goes.
3. **GitHub:** the installer bundles GitHub's own command-line tool and signs in through it. No Guildwise-owned GitHub App. The sign-in can reach all the user's repositories, so the limit on where the team works is kept by Guildwise on the computer, not by GitHub.
4. **One-tap answers from a notification:** for routine decisions only, on by default once a phone is added, with 30 seconds to undo. The user can turn it off.
5. **Routine** means questions, plan approvals, tool installs from the trusted list and retries. Merges are never routine.
6. **Apple Watch:** no iPhone companion app for now. Android watches get buttons; Apple Watch shows the decision and a tap opens the phone. Card C6 is parked until the owner decides again.
7. **Trusted tool list:** small, only what the starter stacks need (about 30 tools), kept current by the team through GWP cards.
8. **Words:** Team, Computers, Balanced and Strict, private space.

Also decided the same day, outside this spec's cards:
- Database sign-ins for data vaults are sealed to a computer the user chooses, like every other sign-in. The server never holds them. (This replaces the earlier "encrypted store by default" answer.)
- On a Windows PC where the Linux feature cannot be turned on, "office work only" is offered as a fallback: business agents with no file or shell access, on an AI API key (card A12).

## 9. Not verified

- Notification buttons from the Android web app on a real Wear OS watch (C5).
- One restart on Windows (A5).
- Whether each AI provider allows a personal plan to run unattended agents.
- Reusing an existing AI tool sign-in for the runner's own user (A8).
- The starter create commands (B1 verifies each).
