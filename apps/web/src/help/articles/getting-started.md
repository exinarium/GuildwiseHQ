---
title: Getting started
summary: Signing up or in, the guided tour, the setup page, the sidebar, the command palette and keyboard shortcuts.
keywords: [video, tutorial, training, sign up, login, password, tour, get started, setup hub, setup page, setup, sidebar, command palette, keyboard shortcuts, help panel, ask devops, privacy, terms, legal]
order: 1
---

When you sign in for the first time, Guildwise HQ shows you around and introduces the main areas you will work in. You can replay the tour any time from the Help page.

## The overview video {#overview-video}

If you want the whole picture first, the **Overview** video is a tour of about twelve minutes: the team of agents, the board, your desk, Discovery and the Boardroom, computers, control and releases. The section videos in Help then teach each area in depth.

## The training video {#training-video}

On the **Help** page, the **Getting started** video is a spoken tutorial of under three minutes. A friendly voice takes you from an empty organization to a team of agents at work while you watch it happen on screen:

1. **The setup page:** a new organization opens on the setup page, with what is left to do. Each step ticks itself off.
2. **Add a computer:** on **Computers**, **Add a computer** asks where your agents run, gives you one command to copy and shows the progress live.
3. **Create a project:** **New project** opens the page where you describe it in one sentence and Ada drafts the plan; **Fill in the form yourself** there opens the form with a name and a short key, and you add the repository in the project settings.
4. **Hire a lean team:** on **Team**, **Hire agent** for each role, with the project selected under **Where may this agent work**. A lean team has seven roles: a business analyst, a planner, an architect, a builder, a pre-reviewer, a reviewer and a tester.
5. **Create a card and talk to the BA:** **New card** at the top of the sidebar, then **Specify**; or open the chat, pick the business analyst and ask in plain words. The analyst can turn the conversation into cards.
6. **Answer on the Desk:** when an agent needs a decision it lands on the **Desk**, and the number in the sidebar tells you. Pick an option and choose **Answer**.
7. **Watch the board:** the card moves from column to column by itself as the agents plan, design, build, review and test.
8. **Help and shortcuts:** **Help** under Settings, the guided tour, and Ctrl K to jump anywhere.

The captions show everything the voice says and are on by default; use the **CC** button on the player to turn them off. Under the video, each step is a button that jumps to that part.

The same video is the first step of the guided tour: press **Next: take the tour** when you are done, and the video pauses.

## Videos {#videos}

There are 30 short videos, one per screen, in the Help centre and on the website. Each runs one to two minutes, with a voice-over and captions.

## Your settings {#your-settings}

**Settings** (sidebar, bottom) opens on **Is everything working?**: one line for each thing your team depends on (computers, AI account, code hosting, tools, phone and watch, approval passkey), with one button on each line that is not green. The menu beside it opens **Computers**, **AI accounts**, **Code hosting**, **Tools**, **Phones and watches** and **Organization**. **More pages** lists every page that is not in the main menu, and **Your account** is your own account: your picture, your time zone, **Notifications** (push notifications on your devices, with quiet hours), the **Monday briefing**, **Two-factor login** (**Set up**), the weekly blog digest and expert mode for code changes. The time of the CEO's daily report is not here: the Owner sets it on the CEO's **Reporting & alerts** tab. Organization-wide settings are on **Organization**, under More pages.

## First login {#first-login}

There are two ways in:

- **Start your own organization.** If you use a hosted service, click its sign-up button on the website and fill in your organization name, your name, email and a password (12 or more characters), then open the link in the confirmation email. If you run Guildwise HQ yourself, the platform account invites people to start an organization (see the self-hosting guide).
- **Join with an invitation.** Open the invitation email. It comes from the Owner or an Admin of the organization you join (or from the platform administrator for a new organization). Click the link and choose your name and a password. If you already have an account, sign in instead and confirm.

After you sign in you land in the app, and the guided tour starts. For a new sign-up that is right after the card is saved: until then the tour, the setup page and What's new wait.

## Forgot your password {#forgot-password}

On the sign-in page click **Forgot your password?** and type your email. We send a link that works once and expires after an hour. Choose a new password (12 or more characters); you are signed out everywhere else, then sign in with the new one. If you use two-factor login you still enter your code. We answer the same way for every address, so the page never tells whether an email has an account. Platform administrators can use it too. If nothing arrives, check your spam folder, or ask your Owner or an Admin for a temporary password (they find it under **Organization, Members**); you then choose your own password when you sign in.

Every account belongs to an organization. There are no standalone accounts except for the platform administrator.

## The tour {#the-tour}

The first time you sign in, Guildwise HQ starts a guided tour. It covers the main menu (Home, Desk, Projects, Team), the health line, Settings, search, the page help and Help. The tour takes you to each area, shows you what is there and what you can do.

You can play the tour again any time: open **Help** (your account menu, Settings > More pages, or Ctrl K) and click **Replay the tour** (or press Ctrl K and choose **Take the tour**). The tour is shown once. If you close it half way it does not come back by itself; **Help** offers to resume it where you stopped. After an update, the [What's new](/help/whats-new) window tells you what changed; it never opens on top of the tour.

## The setup page {#get-started}

A new organization opens on the setup page (`/start`). It takes you through four steps, in order, and remembers where you stopped: leave at any time, and when you come back (or reload) it carries on at the first step that is not done.

1. **Connect this computer**: install one app; it checks and fixes everything it needs (see [Computers and the Guildwise app](/help/workstations-and-installer#add-a-workstation)). The terminal setup and the other ways to add a computer still work.
2. **Sign in to your AI**: use the Claude, ChatGPT or Gemini plan you already pay for. The sign-in stays on your computer.
3. **Connect your code**: sign in to GitHub (or another code host) once on your computer. SSH keys and repositories you already added count too.
4. **Start your first project**: Owners and Admins do this step; for Members it shows "An Owner or Admin does this step."

**Add your phone and watch** is optional: it lets you approve from your phone or wrist, and it never holds the setup up.

Each step opens the screen that completes it. You never tick anything yourself: a step shows as done as soon as it is true, whoever did it and wherever, with a line of what was set up (for example "Sam’s PC is connected and passed 6 checks."). The page follows along while your computer installs or signs in, so it updates without a reload. A step that is under way shows **Waiting**; a step that went wrong shows **Failed** with what happened and a **Fix** button that opens the screen to try again.

When the four are done the page says **You are set up.** and offers **Go to Home**. Until then, **Home** shows a **Finish setting up** card with your progress and **Continue**, and the bottom of the sidebar shows **Setup not finished**; both lead back to the setup page. They disappear once the four steps are done (the optional phone and watch does not count).

### Questions while a project is set up {#project-setup-questions}

After **Start the project**, the project's own setup page shows its eight steps. When a step needs your yes, for example to install Node.js on your computer or to prepare the test copy there, the question appears in that step's row: what is asked, why the step needs it, on which computer, and **Approve** and **Not now**. You answer it right there; you do not need to go to the Desk.

- **Before we start** lists, at the top, everything the plan already knows it will need (the tools of the starter and preparing the environment), one line each. **Approve all** answers the lines that only need a click; each line can still get its own **Not now**. A line that needs your passkey keeps its own **Approve with passkey**, and after **Approve all** the focus moves to it, so you go through them one after another. Preparing the environment is asked when the test copy starts (step 6).
- **Passkey and the computer itself**: an answer that needs your passkey opens the same passkey sheet as on the Desk. An answer that can only be given on the computer says exactly what to open there; the row moves on by itself once you answered it there.
- **After a yes** the setup goes on by itself: the row says what is happening (for example "Installing Node.js on Pieter's Mac...") and then the next step starts. **Try again** is only for a step that really failed.
- **Not now** first says what will not work without it. Where the project can do without it, the setup carries on and ends in **Ready**, naming what is missing; where it cannot, it says what you can still do and offers **Ask again**.
- It is the same item as on the Desk, so answering in one place closes it in the other. While the setup page is open, these questions do not also ring on your phone or count on **Home**. If you leave the page, they wait on the Desk as usual, each with **Back to the setup**.

## The sidebar {#the-sidebar}

The left side of the app holds the main menu. From the top:

- The organization switcher, which lets you change organizations if you belong to several.
- **Ask Ada or search**: opens the command palette (Ctrl K), where you can search or ask Ada (Owner).
- **New project** (Owner and Admin) or **New card** (everyone else).
- **Home**, **Desk** (questions waiting for you, with their number), **Projects** (every project, with its board, backlog and settings) and **Team** (your agents: hire one at a time, by role).
- **Business**: **Journeys** and **Apps & forms**.
- The **health line**: one line that says whether everything works. **Everything is running**; **1 thing to check** (or more) when a computer is offline or an approval waits on one of your computers, which opens Computers; or **Setup not finished**, which opens the setup page.
- **Settings**: your own account, and under **More pages** every page that is not in the main menu: the current project's Board, Backlog, Environments and Research; Intake, Discovery, Boardroom and Automations; Computers (where your agents run, with the terminal setup; SSH keys are on **Code hosting**), Org chart, CEO, Roles & workflows, Releases, Integrations, Metrics, Costs and Organization; Interests, Ledger, Documents, Vaults and Capabilities; and Help. Pages for Owners and Admins only are listed only for them.
- Your name opens the user menu with theme, **Your settings**, **Help**, **Contact us**, **My requests** and **Log out**.

The bar at the top of every page has the search box (the command palette), the **?** button (what is on this page), **Ask** followed by your CEO's name (Owner only, see [Your CEO](/help/your-ceo)) and **Chat** (see [Chat with agents](/help/chat-with-agents)).

On a phone, the bar at the bottom has **Home**, **Projects**, **Ada** (the Owner's chat with the CEO; **Chats** for everyone else), **Desk** and **Team**, and the round **+** button, which offers a new project, a card or intake, and a chat. The **Menu** button at the top right opens the whole sidebar, with the health line, Settings and Log out.

## Command palette {#command-palette}

Press **Ctrl K** (Windows, Linux) or **Cmd K** (macOS) anywhere in the app to open the command palette: a search box that finds pages, actions and help topics.

Type what you are looking for: "board", "new card", "contact", or the name of a project, card or agent. It finds every page, also the ones under Settings > More pages, by its new and its old name: "Computers" finds Computers, "Agents" finds Team and "Forms" finds Apps & forms. Results appear as you type and include actions, pages, projects, cards, agents and desk items. Press Enter to go to the first result, or use the arrow keys to pick one.

As the Owner, once you type something the first result is **Ask Ada: <your text>**. Press Enter (or click it) to open Ada's chat with your text in the message box, ready to send: it is not sent until you send it. To open a search result instead, pick it with the arrow keys or click it.

## Keyboard shortcuts {#keyboard-shortcuts}

Press **?** anywhere (when you are not typing in a field) to see a list of all keyboard shortcuts. A few essential ones:

- **Ctrl K** or **Cmd K**: open the command palette.
- **n**: create a new card.
- **g** then **b**: go to the board.
- **g** then **d**: go to the desk.
- **g** then **a**: go to agents.
- **g** then **p**: go to projects.
- **g** then **w**: go to computers.
- **g** then **i**: go to interests.
- **/**: search cards (focuses the board search, or opens the command palette).

## What's on this page {#page-help}

Many pages in Guildwise HQ have a **What's on this page** panel. Open it with the **?** button in the top bar (or choose **What is on this page** in the command palette). The panel lists every control and area of the page and what it does: useful when you first visit a page or need a reminder about a button.

The panel also links to related help articles if you want to read more.

## Privacy and terms {#privacy-and-terms}

The **Privacy policy** (`/privacy`) says what data Guildwise HQ keeps and how it is handled. The **Terms and conditions** (`/terms`) cover using the service. Both are linked from the footer of the website and from the sign-in, sign-up and invitation pages; signing up or accepting an invitation means you accept them. Questions about them go through [Contact us](/help/writing-to-us#contact-us).
