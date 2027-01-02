# Guildwise HQ: User Guide

*Many hands. One master.*

Guildwise HQ is a place where you run a team of AI agents the way you would run a small company. You write down what you want. The agents do the work. They stop and ask you whenever a decision is really yours to make.

This guide is for people who have never worked with AI agents before. You do not need to be a programmer to read it. Where a technical word is unavoidable, it is explained the first time it appears and again in the glossary in chapter 2.

**How to use this guide**

- New here? Read chapters 1 to 3. They take about half an hour, and chapter 3 gets you from an invitation to your first working card in about 15 minutes.
- Then read the chapter for your role: chapter 4 for Owners and Admins, chapter 5 for Members, chapter 6 for Guests, chapter 7 for the platform administrator (the person who runs the Guildwise HQ service itself).
- Chapter 8 shows four everyday workflows from start to finish. Chapter 9 helps when something goes wrong. Chapters 10 and 11 cover Contact us and frequently asked questions.
- Inside the app, the **Help** page has short articles on every topic. This guide points to them like this: *In the app: Help, "Budgets and costs"*. The same articles open from the small **?** hints next to many headings.

<!-- toc -->
**Contents**

- [1. What Guildwise HQ is](#1-what-guildwise-hq-is)
  - [1.1 The idea in one minute](#11-the-idea-in-one-minute)
  - [1.2 What you do and what the agents do](#12-what-you-do-and-what-the-agents-do)
  - [1.3 Where the agents run](#13-where-the-agents-run)
- [2. Key ideas](#2-key-ideas)
  - [2.1 The words you will meet](#21-the-words-you-will-meet)
  - [2.2 How a card travels](#22-how-a-card-travels)
  - [2.3 Who is allowed to do what](#23-who-is-allowed-to-do-what)
- [3. Getting started in 15 minutes](#3-getting-started-in-15-minutes)
  - [3.1 Accept the invitation and sign in (2 minutes)](#31-accept-the-invitation-and-sign-in-2-minutes)
  - [3.2 Turn on two-factor login (3 minutes)](#32-turn-on-two-factor-login-3-minutes)
  - [3.3 Take the tour (1 minute)](#33-take-the-tour-1-minute)
  - [3.4 Add a workstation (5 minutes)](#34-add-a-workstation-5-minutes)
  - [3.4a Connect your integrations](#34a-connect-your-integrations)
  - [3.4b Add a GitHub App for your organization](#34b-add-a-github-app-for-your-organization)
  - [3.4c Approvals on this computer](#34c-approvals-on-this-computer)
  - [3.5 Hire your first agents (2 minutes)](#35-hire-your-first-agents-2-minutes)
  - [3.6 Create your first project (1 minute)](#36-create-your-first-project-1-minute)
  - [3.6a Bring in existing code](#36a-bring-in-existing-code)
  - [3.6b Start from a game you made as a web page](#36b-start-from-a-game-you-made-as-a-web-page)
  - [3.7 Create your first card (2 minutes)](#37-create-your-first-card-2-minutes)
  - [3.8 Watch it happen](#38-watch-it-happen)
- [4. For Owners and Admins](#4-for-owners-and-admins)
  - [4.1 Your organization](#41-your-organization)
  - [4.1a Tools](#41a-tools)
  - [4.2 Members, invitations and guests](#42-members-invitations-and-guests)
  - [4.3 Projects](#43-projects)
  - [4.3a Project vaults and the code map](#43a-project-vaults-and-the-code-map)
  - [4.3b The project backlog](#43b-the-project-backlog)
  - [4.3c PR-only repositories](#43c-pr-only-repositories)
  - [4.3d Hard size check on pull requests](#43d-hard-size-check-on-pull-requests)
  - [4.4 Agents, hiring and allow-lists](#44-agents-hiring-and-allow-lists)
  - [4.5 The desk, the ledger and standing orders](#45-the-desk-the-ledger-and-standing-orders)
  - [4.6 Budgets and costs](#46-budgets-and-costs)
  - [4.7 The org chart, roles and workflows](#47-the-org-chart-roles-and-workflows)
  - [4.8 Automations and integrations](#48-automations-and-integrations)
  - [4.9 Interests](#49-interests)
  - [4.10 Phases and follow-ups](#410-phases-and-follow-ups)
  - [4.11 Your CEO reports to you](#411-your-ceo-reports-to-you)
  - [4.12 Testing, finalizing and risk](#412-testing-finalizing-and-risk)
  - [4.13 Conversion, the Research tab and research cards](#413-conversion-the-research-tab-and-research-cards)
  - [4.14 Archive and delete](#414-archive-and-delete)
  - [4.15 Security and two-factor login](#415-security-and-two-factor-login)
  - [4.16 Plan and limits](#416-plan-and-limits)
  - [4.17 Billing](#417-billing)
  - [4.18 Chatting with agents](#418-chatting-with-agents)
  - [4.19 Cloud workstations: a VPS or a Codespace](#419-cloud-workstations-a-vps-or-a-codespace)
  - [4.20 The architect: investigate and design](#420-the-architect-investigate-and-design)
  - [4.21 Run a branch to try it](#421-run-a-branch-to-try-it)
  - [4.22 Your CEO](#422-your-ceo)
  - [4.22a Handoff checks: lint, format, typecheck and unit tests](#422a-handoff-checks-lint-format-typecheck-and-unit-tests)
  - [4.23 Integration tests run by the tester](#423-integration-tests-run-by-the-tester)
  - [4.24 When the Claude usage limit is reached](#424-when-the-claude-usage-limit-is-reached)
  - [4.24a Claude accounts per project](#424a-claude-accounts-per-project)
  - [4.24b AI runtimes and accounts per provider](#424b-ai-runtimes-and-accounts-per-provider)
  - [4.24c How many agents your AI plan runs at once](#424c-how-many-agents-your-ai-plan-runs-at-once)
  - [4.25 How many shifts a workstation runs at once](#425-how-many-shifts-a-workstation-runs-at-once)
  - [4.26 The lean team workflow (code version 6)](#426-the-lean-team-workflow-code-version-6)
  - [4.27 Environments and deploying with a recipe](#427-environments-and-deploying-with-a-recipe)
  - [4.28 Releases](#428-releases)
  - [4.29 Metrics](#429-metrics)
  - [4.30 Your settings](#430-your-settings)
  - [4.31 Storage connections](#431-storage-connections)
  - [4.32 Forms, public links and personal links](#432-forms-public-links-and-personal-links)
  - [4.33 Journeys: a whole process on one record](#433-journeys-a-whole-process-on-one-record)
  - [4.33a Describe an app](#433a-describe-an-app)
  - [4.34 The API: scoped keys for your own tools](#434-the-api-scoped-keys-for-your-own-tools)
- [Discovery: from an idea to a PRD](#discovery-from-an-idea-to-a-prd)
- [Boardroom: a debate with a Chair](#boardroom-a-debate-with-a-chair)
  - [Choosing providers and models for Discovery and Boardroom](#choosing-providers-and-models-for-discovery-and-boardroom)
  - [Other runtimes and model providers for agents](#other-runtimes-and-model-providers-for-agents)
  - [Capabilities and packs](#capabilities-and-packs)
  - [Starter gallery](#starter-gallery)
  - [Playbooks and the / menu](#playbooks-and-the--menu)
- [5. For Members](#5-for-members)
  - [5.1 What you can do](#51-what-you-can-do)
  - [5.2 Your first day](#52-your-first-day)
  - [5.3 Good habits](#53-good-habits)
- [6. For Guests](#6-for-guests)
  - [6.1 Accepting the invitation](#61-accepting-the-invitation)
  - [6.2 What you can do as a Guest](#62-what-you-can-do-as-a-guest)
  - [6.3 What you cannot do](#63-what-you-cannot-do)
- [7. For the platform administrator](#7-for-the-platform-administrator)
  - [7.1 First sign-in and two-factor login](#71-first-sign-in-and-two-factor-login)
  - [7.2 Organizations](#72-organizations)
  - [7.3 Invitations: starting a new organization](#73-invitations-starting-a-new-organization)
  - [7.4 Accounts](#74-accounts)
  - [7.5 The Support inbox](#75-the-support-inbox)
  - [7.6 The audit log](#76-the-audit-log)
  - [7.7 The blog, API keys and social sharing](#77-the-blog-api-keys-and-social-sharing)
  - [7.8 Simulation organizations, demos and deleting them](#78-simulation-organizations-demos-and-deleting-them)
  - [7.9 Platform team: Guildwise repairs itself](#79-platform-team-guildwise-repairs-itself)
  - [7.10 Billing](#710-billing)
  - [7.11 API keys](#711-api-keys)
  - [7.12 Runners](#712-runners)
  - [7.13 Inbound mail](#713-inbound-mail)
  - [7.14 Security](#714-security)
- [8. Everyday workflows](#8-everyday-workflows)
  - [8.1 A feature, from intake to deploy](#81-a-feature-from-intake-to-deploy)
  - [Reopening a finished card](#reopening-a-finished-card)
  - [8.2 From research to a project](#82-from-research-to-a-project)
  - [8.3 Setting up interests without being flooded](#83-setting-up-interests-without-being-flooded)
  - [8.4 Controlling spend](#84-controlling-spend)
- [9. Troubleshooting](#9-troubleshooting)
  - [9.1 The installer](#91-the-installer)
  - [9.2 The runner is offline](#92-the-runner-is-offline)
  - [9.3 A card is backing off](#93-a-card-is-backing-off)
  - [9.4 A budget pause](#94-a-budget-pause)
  - [9.5 A missing working branch](#95-a-missing-working-branch)
  - [9.6 Two-factor recovery](#96-two-factor-recovery)
  - [9.7 Other things you may see](#97-other-things-you-may-see)
- [10. Contact us](#10-contact-us)
- [11. Frequently asked questions](#11-frequently-asked-questions)
- [Appendix A. Where to find things](#appendix-a-where-to-find-things)
  - [The section map](#the-section-map)
  - [Questions you may have](#questions-you-may-have)
- [Appendix B. More documentation](#appendix-b-more-documentation)

<!-- /toc -->

## 1. What Guildwise HQ is

### 1.1 The idea in one minute

Imagine you hire a small team: someone who builds, someone who checks the work, someone who tests it, and an assistant who keeps notes and reports to you. Each of them can work on several things, but they cannot read your mind. When they are unsure, they ask. When something is risky, they wait for your go-ahead.

Guildwise HQ is that team, made of AI agents. It gives you:

- a **board** that shows every piece of work and where it stands, from left to right;
- a **desk**, which is your inbox of decisions: questions, approvals and go-aheads that only you can give;
- **agents** with names, faces and roles, who do the actual work on one of your own computers;
- a **memory** (the ledger) that remembers every decision, so nobody asks you the same thing twice;
- **reports and limits**: a daily report from your CEO, monthly spending budgets, and loop protection, so the team cannot run away with your money or your patience.

![The board of a project, with cards moving from left to right](guide/assets/board-hero.jpg)

### 1.2 What you do and what the agents do

| You | The agents |
| --- | --- |
| Say what you want, in plain words, as a card | Turn it into a proper specification, build it, review it, test it |
| Answer questions on the desk | Ask when they cannot decide, and carry on once you answer |
| Approve risky steps (merging big changes, posting to a ticket, spending beyond a budget) | Wait for your approval and never go around it |
| Choose the team, the budgets and the rules | Follow them, and report if something does not fit |

### 1.3 Where the agents run

Guildwise HQ itself is a website you sign up for. The agents do their work on a machine you choose, called a **workstation**: your own PC, a Mac or a Linux machine, a server you rent (a VPS), or a GitHub Codespace (4.19). Your code, your passwords and your files stay on that machine and in your own repositories. The Guildwise HQ website only holds the board, the desk and the records. A small helper program called the **runner** (installed in the next chapters with a guided installer) connects the workstation to the website.

> **Good to know:** the AI itself is Claude. You sign in to Claude once on your workstation, either with your own Claude subscription or with an API key. The agents' work is billed by Claude to you (a subscription uses your plan, an API key is pay-as-you-go). Guildwise HQ estimates and limits that spend for you (see chapter 4.6).

## 2. Key ideas

Read this chapter once. Everything else builds on these words.

### 2.1 The words you will meet

| Word | What it means |
| --- | --- |
| **Organization** | Your company's space in Guildwise HQ. It holds the people, projects, agents, workstations and records. You can belong to more than one. |
| **Owner, Admin, Member, Guest** | The four roles a person can have. The Owner runs the organization, Admins help manage it, Members work in the projects they are added to, Guests are visitors from another organization who can work in one shared project. |
| **Project** | A body of work with its own board, for example "Web shop". A *code* project builds software. A *research* project looks things up and writes notes. |
| **Card** | One piece of work with its requirements and acceptance criteria ("what done looks like"). A card moves across the board until it is done. |
| **Board** | The columns of a project. Each column is a stage of the work. |
| **Agent** | One AI team member: a **role** (such as builder or reviewer), a **seniority** (junior or senior), a face, a name and a track record. |
| **Allow-list** | The projects an agent may work on. An agent only ever gets cards from projects on its list. |
| **Workstation** | A computer of yours where agents run. |
| **Runner** | The small program on a workstation that does the agents' work and talks to the website. |
| **Shift** | One stretch of work by one agent on one card. You will see the word in logs and reports. |
| **Desk** | Your inbox of decisions. |
| **Ledger** | The shared memory: decisions, standing orders and requirements, searchable. |
| **Standing order** | A rule every agent reads at the start of every shift, such as "write a unit test for every change". |
| **BA** | The business analyst agent, a spec writer. It drafts and specifies cards from your requests and tickets, answers what it can from the ledger and finishes finished work. It does not report to you: your CEO does. |
| **CEO** | The agent you talk to first. Every organization has exactly one, built in. It watches the floor, handles routine items before they reach your desk and writes you a daily report (4.22). |
| **Architect** | An optional senior agent that investigates and designs a card before the builder starts, or answers a question in a written report. Off until a project turns the design step on (4.20). |
| **DevOps engineer** | A free agent that looks after one workstation: installs tools, keeps your repositories tidy, starts and stops things. |
| **Vault** | A folder of notes (a git repository) that is synced to your workstations: your organization's knowledge base, or one project's own notes. |
| **Priority order** | The order of your projects on the Projects page, most important first. Agents serve the project higher up first. |
| **Automation** | A trigger plus one action, for example "every Monday at 07:00, create a card" or "when a card reaches Review, create a follow-up". Called a schedule before October 2026. |
| **Interest** | A topic you follow, such as "AI news". Agents look for new items on a schedule and deliver them to your desk. |
| **Phase** | A named slice of a project ("Phase 2: autosave") that you ship and check together, followed by steps such as deploy and regression run. |
| **Budget** | A monthly spending limit on a project (or an interest). |
| **Form** | Questions a client answers without a login, built under Work > Forms and shared by a public address or a personal link (4.32). |
| **Storage connection** | Your own OneDrive, Google Drive, S3, folder or vault that forms and journeys write files to; the sign-in stays on your workstation (4.31). |
| **Journey** | One whole process made of your workflows linked by handoffs, working on one shared record (4.33). |
| **Handoff** | A rule that says where a journey goes when a step is done or cancelled. |
| **Wait / Gate** | A journey step that pauses for time, a date, a form or a webhook (wait), or asks a person to approve or reject (gate). |

The in-app glossary is at **Help, Glossary**.

### 2.2 How a card travels

A card in a code project goes through the same stages every time. You do not have to push it along. The agents do.

1. **Spec**: the card is written down: context, requirements, acceptance criteria. You (or the BA) write it. Until it is specified it is a draft.
2. **Design (optional)**: when the project (or the card) asks for it, an architect investigates the code and writes a design first (4.20). Off by default.
3. **To do and Build**: a builder takes the card and works on a branch of your repository.
4. **Review**: a reviewer reads the change and either approves or sends it back (rework). The reviewer also tries to break the change (an *adversarial* review: callers, edge cases, old data and clients, security, performance) and writes a short **risk analysis** with an overall risk of **low, medium or high**: what else could break, concrete failure scenarios, what was and was not verified, and what to do about it. The risk badge and the analysis are on the card page (**Reviewer risk analysis**). A **medium** or **high** risk passes the reviewer's "what to test by hand" on to the tester and to the manual QA steps. A **high** risk also makes the merge wait for your approval on the desk, even if the project lets large merges through without it. A review can be sent back as a likely **regression** (it would break something outside the card). Reviewers run at high effort on purpose, and the automatic suggestions (HR and the CEO) never lower a reviewer's effort or model; only you can.
5. **Test**: a tester runs the tests in the test plan. A failure sends the card back to Build as rework with the failure evidence; after the fix it goes through review and Test again.
6. **Finalize**: the BA completes the card the way the project says: committed and pushed to the working branch with no pull request, or as a pull request for you to approve (4.4, *How finished work lands*).
7. **QA (optional, on by default)**: the person who started the card tests it, with test steps an agent wrote (4.12, *Manual QA*).
8. **Done**.

If anyone gets stuck or needs a decision, the card turns to **Blocked** and a question appears on your desk.

![The same card in different columns, from To do to Done](guide/assets/board-left.jpg)

**Around the board.** The project's page has two tabs, **Board** and **Backlog** (4.3b). The header shows the project's cost this month against its budget, **New card**, and for Owners and Admins **Pause project** (4.6). Filter chips narrow the board, for example **Blocked**, **Rework**, **Waiting for my QA (n)** and **Waiting for my approval (n)**. On a phone the same controls sit behind **Filters** and **Project actions**, and the columns are an accordion.

> **In the app:** Help, "Board and cards" (`/help/board-and-cards`) and "Testing and finalization" (`/help/testing-and-finalization`).

> **In the app:** watch the video "The Board and your cards" (Help, "Board and cards", `/help/board-and-cards#reading-the-board`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 2.3 Who is allowed to do what

In short: **Owners and Admins manage**, **Members work** in the projects they were added to, **Guests work** in the one project that was shared with them, and the **platform administrator** only runs the service and never sees your work. Chapter 4 to 7 have the details for each role.

> **In the app:** Help, "Organizations and roles" (`/help/organizations-and-roles`).

## 3. Getting started in 15 minutes

By the end of this chapter you have: a working login with two-factor protection, a workstation connected, a small team hired, a project and your first card moving across the board.

> **Before you start:** you need an invitation email or your own sign-up (below), a computer to use as a workstation (it can be the one you are on now; a VPS or a GitHub Codespace works too), and a Claude account. A Claude subscription (Pro, Max, Team or Enterprise) is the easiest. An API key works too.

> **In the app:** watch the video "Getting started with Guildwise HQ" (Help, "Getting started", `/help/getting-started#training-video`). It is also the first step of the guided tour.

### 3.1 Accept the invitation and sign in (2 minutes)

1. Open the invitation email. It comes from either the **platform administrator** ("start your organization": you become its Owner) or from the **Owner or an Admin** of an existing organization ("join Acme": you become a Member or Admin). Invitations work for 7 days.
2. Click the link. Type your name and choose a password of at least 12 characters, then confirm it.
3. You land inside the app. If you already had an account, sign in instead and confirm.

![Accepting an invitation](guide/assets/invite-accept.jpg)

If the link says the invitation is no longer valid, it has expired, was used already, or was withdrawn. Ask the person who invited you to send a new one.

**No invitation? Sign up yourself.** On a hosted service, its website may let you sign up yourself: click its sign-up button and enter your organization name, your name, email and a password. Open the link in the confirmation email to confirm your email and you are signed in and land on the setup page. You are the Owner of the new organization.

![An invitation link that no longer works](guide/assets/invite-invalid.jpg)

**Forgot your password?** On the sign-in page click **Forgot your password?**, type your email and we send a link (it works once and expires after an hour). We answer the same way whether or not the email has an account, so nobody can find out who is registered. If your account has two-factor login, the reset page also asks for a code from your app or a recovery code, and shows how many tries are left (5 wrong codes end the link). You can ask for at most 5 reset links a day. Choose a new password (at least 12 characters); every other place you were signed in is signed out, and we email you that your password changed. Then sign in as usual: if you use two-factor login you still enter your code. A platform administrator can also send you this link (7.4). Platform administrators may use it too (their two-factor code is still asked at the next sign-in). If the email never reaches you, your organization's Owner or an Admin can give you a temporary password instead (4.15).

Visitors who are not signed in see the landing page, with **Log in** and a sign-up button, a link to the blog, and a small **Ask Guildwise** chat that answers questions about the product.

![The landing page](guide/assets/landing.jpg)

The footer links the **Privacy policy** and the **Terms and conditions**. The sign-in and invitation pages remind you that signing in or creating an account means you accept them.

To sign in later, go to the sign-in page, type your email and password, and press **Sign in**.

![The sign-in page](guide/assets/login.jpg)

A wrong email or password always gives the same message, so nobody can use the page to find out who has an account.

![A wrong password](guide/assets/login-error.jpg)

**Sign-in protection.** After 5 wrong answers on one address (a wrong password, a wrong two-factor code, a wrong answer to **Confirm it's you** or a wrong reset code), sign-in for that address pauses for 15 minutes. Each further lock doubles the pause, up to 60 minutes. Addresses nobody has registered behave the same way. Too many failures from one network address are paused too. You see "too many attempts" with the time to wait. While your account is locked, a browser you signed in with during the last 30 days still works, and finishing a password reset clears the lock. We email you when your account is locked, and when your password was right but the code was wrong.

**New-device mail.** When you sign in from a browser we have not seen, we email you the time and network address, so you can spot a sign-in that was not you. There is no mail for your very first sign-in, or for the first one after the upgrade to 1.10.0. Your server's operator can limit these mails to platform administrators or switch them off. Change your password at once if the mail was not about you.

**Two-factor login may be required.** If the platform requires two-factor login and you have not set it up, the app shows **Secure your account** (**Set up two-factor login to continue.**) after you sign in. Nothing else in the app works until you finish (3.2). On Guildwise Cloud every new sign-up does this before it can create an organization or reach billing.

### 3.2 Turn on two-factor login (3 minutes)

Two-factor login means that after your password you also type a six-digit code from an app on your phone. Even if somebody learns your password, they cannot get in. It is strongly recommended for everybody, and your Owner may require it. The platform may require it too: on Guildwise Cloud it is always required, and a self-hosted server can switch the requirement on (7.14). When it is required, the **Secure your account** page leads you through the same steps.

1. Open your avatar menu at the bottom of the sidebar and choose **Your settings**.
2. On that page, in the **Two-factor login** panel, press **Set up**. Type your password, scan the QR code with an authenticator app (any one will do, for example Google Authenticator, Microsoft Authenticator or 1Password), type the first six-digit code and press **Turn on two-factor login**.
3. You are shown **ten recovery codes, once**. Save them in a password manager or print them. Each code works one time, if you lose your phone.

![Setting up two-factor login](guide/assets/security-2fa.jpg)

> **Watch out:** the recovery codes are the only quick way back in if you lose your phone. Without them you recover by email, which takes 24 hours (9.6). Save them now.

> **In the app:** Help, "Two-factor login" (`/help/two-factor`).

### 3.3 Take the tour (1 minute)

The first time you sign in, a short guided tour highlights the main areas and tells you what each is for. The tour is different for each role. You can skip it and replay it any time from **Help**; a tour you closed half way does not come back by itself, but **Help** offers to resume it.

The tour walks down the sidebar in order, one step for every entry you have (Board, Backlog, Environments, Research, Desk, Intake, Automations, Projects, Agents, Org chart, CEO, Roles & workflows, Workstations, Releases, Integrations, Metrics, Costs, Interests, Ledger, Vaults, Settings and Organization), then shows the search, the page help, **Ask DevOps** and Help. It takes about three minutes. Appendix A lists the tour step of every section.

The tour starts with the training video: its first step is **Watch the 3-minute getting-started video**, with the player (captions and chapter buttons) in the tour card; press **Next: take the tour** to carry on (the video pauses). The same video is on the **Help** page as **Getting started**, a spoken tutorial of under three minutes: the setup page, adding a workstation, a project and its repository, hiring a lean team, a first card and a talk with the business analyst, answering on the Desk, the board moving by itself, and where Help and Ctrl K are. If the video file is missing, the first step shows a short text instead.

![The first step of the tour](guide/assets/tour-1.jpg)

After an update, a window called **What's new in Guildwise HQ** opens the next time you sign in and lists the changes meant for your role, newest first. Click **Got it** to close it; it is remembered for your account, so it does not come back on another device. It never opens on top of the tour, and a brand-new account does not see changes from before it existed. To read the list again, open **Help** and choose **See what's new**.

Three things worth knowing from the start:

- **Search and jump anywhere:** press **Ctrl+K** (on a Mac **Cmd+K**) to open the command palette. Type a project, card, page or action ("contact", "new card") and press Enter.
- **The ? hints:** small question-mark buttons next to headings open the matching help article in a side panel, without leaving your page.
- **On a phone:** the whole app works on a phone. Open the menu with the button at the top left.

![The command palette](guide/assets/palette.jpg)

> **The setup page.** A new organization opens on the setup page (`/start`): four steps (connect this computer, sign in to your AI, connect your code, start your first project) and the optional **Add your phone and watch**. Each step opens the screen that does it and ticks itself as soon as it is true, with a line of what was set up; a step under way shows **Waiting**, one that went wrong **Failed** with what to do. Leave any time: it carries on at the first step not done. Until the four are done, **Home** shows **Finish setting up** and the sidebar **Setup not finished**, both leading back. The terminal installer, SSH keys and hiring one agent at a time work as before.

### 3.4 Add a workstation (5 minutes)

A workstation is the computer where your agents will work. The guided installer sets everything up for you.

1. Open **Workstations** in the sidebar and click **Add a workstation**.
2. **Choose where your agents run**: **My computer** (the rest of this section), **A VPS (SSH)** or **GitHub Codespaces** (section 4.19). For your own computer, **pick the system**. The page guesses from your browser (Windows, Linux or macOS). Change it if the machine that will run the agents is a different one. Windows runs the agents inside WSL2, Microsoft's built-in Linux, and the installer turns it on for you. You may also type a name for it ("Office PC").
3. **Copy the command** with the copy button, or choose **Download the script** if you would like to read it first. The command contains a link that is valid for 30 minutes and a one-time pairing code. It never contains a password.
4. **Run it on that computer.** Open a terminal (on Windows, PowerShell), paste the command and press Enter. Say yes when it asks for permission. Windows may ask you to restart, possibly more than once (up to twice to turn on WSL2 and once more for Ubuntu). After each restart, sign in: the installer opens again by itself; if it does not, run the command again. WSL2 needs virtualization (Intel VT-x, AMD-V or SVM) turned on in the PC's BIOS/UEFI settings: if it is off, the installer says so at step 2; turn it on, restart and run the installer again. If WSL2 is still not working after that, the installer stops and says what is still off.
5. **Let it deal with an older runner.** The first thing the installer does is **Looking for an older runner**. If it finds a runner from before Guildwise 1.10.0 (running or not), it stops it and moves its files into a quarantine folder, `~/.guildwise-quarantine/<date and time>/`, with a `MANIFEST.txt` listing what was moved. It never reads or reuses the old token, keys, sudo password, settings or clones. You may delete the folder after a look. If you had given sudo to the old runner, change this user's password now. Use `--legacy remove` to delete the old install instead of quarantining it.
6. **Choose how much DevOps may do without asking, then look at the one screen of choices.** The installer then runs `guildwise-runner setup` for you. It first asks one question: Standard or Strict (see "Standard or Strict" below). Type `I accept the Standard profile` to choose Standard, or press **Enter** for Strict. Then it shows one screen with every choice, named in plain words, and the safe answer is already filled in. Press **Enter** to accept it as it is, or type the number of a line (like `1a`) to change that one line. Your answers are stored on the computer and never come from the server. The text below explains each line.
7. **Watch the page.** It shows "Waiting for you to run the command", then the installer starting, the computer pairing, and then health checks one by one (Node, git, Claude, the sandbox, Docker, yt-dlp, your repositories, the server). On Linux (and Windows through Ubuntu) the last step is **Preparing your projects**: the installer waits, up to 15 minutes, while this computer clones your projects' repositories and prepares their development environment (tools, then the dependency installs). Each project gets its own line. The installer ends with one of:
   - **"… is ready."** Everything checked out and every project is ready (or there are no projects yet). You do not need to type any more commands.
   - **"… is installed, but these are still missing:"** followed by one line per problem in plain words, with how to fix it (for example *Docker is not available to the runner*, a repository that could not be cloned, or a step that waits for your yes on Approvals on this computer). Fix each as its line says; the computer carries on by itself, you do not run the installer again.
   - **"… is installed and still preparing your projects."** It took longer than 15 minutes. The computer carries on by itself; follow it on the Workstations page (Development environment).

**Windows with the Guildwise app.** Instead of the command, you can download the Guildwise app on the Add a workstation page and open it. It sets up Windows without a terminal:

- It first checks the PC, before it changes anything: the Windows version, memory and free space, whether you may approve changes on this PC, and whether virtualization is on in the BIOS/UEFI.
- **"Windows asks once."** Windows asks for your permission one time, only to turn on its Linux feature (WSL2). Everything else runs as you, without asking again.
- **"Windows needs one restart to finish this."** If Windows needs a restart, choose **Restart now**, or **Later** (the tray icon reminds you). After the restart, sign in as usual: setup opens again by itself and carries on, with no second question and no second restart. The entry that reopens it is for your Windows account only, is never run as administrator, and is removed when setup finishes, fails or is cancelled.
- It never asks for an Ubuntu user name or password: Guildwise gets its own Linux, with its user made for you. If WSL is already set up on the PC, the app reuses it (no permission, no restart) and leaves your own Linux distributions alone.
- **"A setting inside this PC is switched off."** When virtualization is off, the app shows the steps for your PC's maker and model (general steps if the model is not recognised). If you started from the download link, the same steps are e-mailed to you and sent to your phone once, so you can read them while the PC restarts into its settings. Then choose **I switched it on, check again**.
- **"This PC is managed by someone else."** When your Windows account may not approve changes, the app changes nothing and offers three ways forward: a note to send to your IT team, set up another computer, or office work only on this PC.
- **"Choose how careful to be."** Instead of the typed sentence and the screen of choices, the app asks one question with two buttons: **Balanced** (what the terminal calls Standard, marked "Most people choose this") and **Strict**. Neither is selected for you, and **Continue** stays greyed out until you click one. **See the 12 settings behind this choice** shows what each choice sets, without changing anything. Balanced and Strict write exactly what Standard and Strict write in the terminal. If the choice is not saved, the app says "Your choice was not saved." and nothing changes on the computer. After setup, change it in **Settings, Computers** with the approval passkey of that computer (see "Standard or Strict" below).
- The Add a workstation page follows the app: it shows the restart, virtualization or rights notice while the app waits for you, and drops it once setup carries on.

See also the help articles *Windows asked me to restart*, *It says virtualization is off* and *No administrator rights*. The terminal installer above still works as before.

**Pair with a code.** If you would rather not paste the long command, use **Pair with a code** at the top of the Workstations page (or **Pair with a code** on an empty page, or **Pair it with a code instead** at the bottom of the wizard). Press **Generate pairing code**, then run the command it shows on the machine that will host your agents; the page updates when the runner connects.

![The installer wizard, step 1: choose the computer](guide/assets/installer-choose.jpg)

![The installer wizard, step 3: the command to run](guide/assets/installer-command.jpg)

![The installer wizard while it works: pairing and health checks](guide/assets/installer-progress.jpg)

The installer asks only what it must: your password once to install system tools, whether you want the optional extras (Docker only if your tests run containers), and how Claude should sign in. The installer also installs yt-dlp, a small tool that lets agents read the transcripts of videos and podcasts. It is one line on the screen of choices (line 6, Yes by default) and goes into the runner's own folder, never into the rest of your computer. Your code lives in `~/src`; the installer asks about the folder only in expert mode (Settings) or with `--choose-folders`. It explains the two ways in plain words. Choose **Claude subscription** if you have one: you sign in with your Claude account in a browser. Choose **API key** if you would rather pay for exactly what the agents use.

**The one screen of choices.** `guildwise-runner setup` can be run again at any time, as the runner's own account: the command, with the right `sudo -u` part, is shown in the app (it refuses to run as root). This is what you will see. The names are your own organizations and projects:

![The installer's one screen of choices, with the safe answers filled in](guide/assets/installer-choices.jpg)

**Standard or Strict.** Before the screen, setup asks "How much may DevOps do on this computer without asking you?" and lists exactly what Standard would allow here:

- download the tools your projects need, only with a published checksum, into the runner's own folder;
- clone and write in new folders inside the runner's code folder (which is also added to the folders DevOps may be given);
- install the dependencies (`pnpm install` and the like) of the project repositories listed by name, without their install scripts unless line 5 allows them;
- use Docker only through the gatekeeper on this computer;
- let your organization's DevOps helper (named) work on this computer, and turn on "Install packages and tools" for it.

Everything else still asks you: deploys, recipe changes, release packaging and signing, secrets, writes outside the code folder, tools without a checksum, and repositories added later. Type `I accept the Standard profile` exactly to accept all of it with one answer; with Standard, a new workstation prepares a pnpm + Docker project without any further yes or command. Press **Enter** (or type anything else) for **Strict**: everything asks, as before, and nothing is written. The website cannot choose Standard for you, and an unattended install (`--yes`) is always Strict. On the screen that follows, line 0 shows the profile; every other line can still be set back (for example a helper to No). Run setup again later to add repositories that were added since: they are listed, and the same sentence adds exactly those.

**Changing it later.** In the web app, **Settings, Computers** shows each of your computers with **Careful by default** (Standard is called **Balanced** there, for example "Balanced · 12 settings") and a **Safety settings** button with the two choices and the twelve settings. A change you make there is only a request: the computer holds it as **Change the safety settings** until you touch its approval passkey on its Approvals page (section 3.4c), or approve it in its terminal. A refused, cancelled or expired request changes nothing and says **Nothing changed.** with the reason. Someone who only has your signed-in browser cannot loosen these settings.

Each line, in plain words. Everything here can be changed later on the Approvals page (section 3.4c) with the approval passkey of that computer, except the Docker line, which needs a terminal. Settings, Computers asks for the same changes, except Docker, video transcripts and the browser for end-to-end tests.

- **Line 0, how much DevOps may do without asking.** **Standard** or **Strict**, as chosen above. Type `0` to type the sentence again (under Strict) or to go back to Strict (under Standard).

- **Line 1, DevOps helpers.** A DevOps helper is an agent that installs tools and runs commands on your computer. This line lists each organization of yours that has one, with your role and the helper's name. The answer starts at **No**. Type `1a` and then `y` to let that helper work on this computer, outside the safety box (the protected area where agents normally work). An organization without a helper shows `no helper yet` and cannot be chosen.
- **Line 2, when the website asks a helper for something.** **Ask me first** (safe) means each task waits for your yes on this computer. The other answer lets them start without asking.
- **Line 3, Docker.** Docker runs your apps in small isolated boxes for testing. The default is **Its own private Docker**, one for the runner. You can choose **No Docker**. The Docker that is already on the computer gives the runner full control of the computer, so you must type `root-equivalent` to choose it. A rootless Docker of another user can be shared after you type `shared-daemon`; runners that share one can each control the other's containers. On a Mac, when Docker Desktop is found, the line starts at Docker Desktop: pressing Enter shows a warning about the folders it shares and asks you to type `root-equivalent`; anything else gives No Docker.
- **Line 4, publishing your apps.** **Ask me first**, or **Never from this computer**.
- **Line 5, install scripts.** Some code projects come with scripts that run when you install them. Each project is listed by name and starts at **No**. They run outside the safety box, so say yes only for projects you trust.
- **Line 6, video transcripts.** Installs yt-dlp in the runner's own folder (**Yes** by default). If you said No, or it failed, run `guildwise-runner extras install yt-dlp` later on the computer. It downloads one pinned, checked version. It never uses a copy found elsewhere on the computer.
- **Line 7, tools your projects need.** The tools your projects need (Node.js, Python and the like) are installed checked and pinned, in the agents' private space, never system-wide and never on your own account. The line shows **Trusted list without asking** under Standard and **Asks you each time** under Strict; below it the screen says "Your organization chooses the rest in Settings, Tools" (4.1a). Typing `7` asks whether the DevOps helpers may install tools: your answer sets the switch **Install packages and tools** for this workstation on the Workstations page. Change it later with `guildwise-runner devops install on|off`, on the Approvals page, or on the Workstations page. (This line replaces the former lines 7 and 8. The download tick of the old line 8 is still on the Approvals page and still set by `--tool-install on|off`.)
- **Line 9, tidy the code folders every day.** The daily tidy-up of your code folders runs as a fixed routine, without an AI and without asking you: it saves unfinished work and removes only branches this computer pushed itself. It starts at **Yes** (only where never chosen). With **No**, each tidy-up waits for your yes.
- **Line 10, the most DevOps may get from a click on the website.** You decide once, on this computer, the most a click on the website can give DevOps: **10a Docker** (default **Yes**; only Guildwise's own containers, through a gatekeeper) and **10b internet for test containers** (default **No**; most test services, such as databases and mail catchers, need none). Extra folders are chosen on the Approvals page only (none by default). A click on the website can then allow DevOps up to this limit, never past it; anything above it says "needs a change on your computer".
- **Line 11, browser for end-to-end tests.** Downloads the browser your end-to-end tests use (Playwright Chromium, about 100 MB) now, into the runner's shared browser cache, checked against a pinned checksum, so the first tester shift does not wait for it. It starts at **No**, and shows **Installed** when it is already there. If Chromium's system libraries are missing, you see one message with the command for the machine owner; setup still finishes and installs no system packages. With No, the development environment check installs it when a project needs it, or run `guildwise-runner setup --with-playwright-browser` later. The line appears only where this runner version has a pinned browser for your platform.
- **After a reinstall.** If the organization's DevOps helper changed (a new workstation, or a newly hired helper), line 1 shows "(replaces an old helper)" and moves your yes to the current helper. The Approvals page shows an old permission with a **Use the current helper** button.

Lines 1 and 5 are left out when the server offers nothing for them. After you press Enter you see a short summary, then the Claude sign-in. `--yes` alone picks the safe answers above.

Other things setup settles for you:

- **The runner's user.** A dedicated `guildwise-runner` user (Linux and macOS) or a dedicated WSL distribution (Windows) is the default, or your own user.
- **Its own clones.** The runner works only in its own clones of your repositories, under its own home folder, never in your folders. Work reaches you through git.
- **No sudo.** The runner never gets sudo. The installer asks for your password once and installs a baseline of packages in that one go; the DevOps engineer installs stack tools only in the runner's home, and other system packages are yours to install. Nothing asks for GitHub.

Some steps need root; setup prints them as `sudo /usr/local/lib/guildwise/guildwise-admin ...` for you to run. Scripted installs use flags such as `--runner-user dedicated|current`, `--devops-orgs none|<names>`, `--devops-requests ask|auto`, `--allow-scripts <projects>`, `--with-ytdlp` or `--no-ytdlp`, `--with-playwright-browser` or `--no-playwright-browser`, `--tool-install on|off`, `--hygiene run|ask`, `--ceiling-docker on|off`, `--container-egress on|off`, `--docker rootless|host|shared|none`, `--skip-baseline`, `--yes` and `--legacy quarantine|remove` (`docs/RUNNER.md`).

**Your own sign-in stays yours.** The installer asks how the runner's own account signs in to Claude, in the same run. Type `1` for a Claude subscription (you finish in a browser), `2` for an API key, or `s` to do it later.

**Offline install.** If you want to check the package yourself, download it and run the installer with `--from-file`. The installer script itself still comes from your server, so you trust the server the first time.

**Reinstall required.** If the platform requires signed runners (7.14), a workstation whose runner is older than Guildwise 1.10.0 or unsigned is unlinked. Its card on the Workstations page says **Reinstall required**; press the button to open **Add a workstation** and run the new command. The wizard says "Runners from before Guildwise 1.10.0 are refused here." You cannot pair the old runner again, and the owner gets one email about it. On a self-hosted server where **Only signed runners** is off (the default), nothing like this happens: existing runners keep working and, with auto-update on, move to the runner that ships with Guildwise 1.10.0 by themselves, normally within about a day. That runner starts in "setup pending": sandboxed card shifts keep running, but DevOps, deploys and other unsandboxed steps wait until you run `guildwise-runner setup` once on that machine.

**The runner refuses to start.** If the runner's user is root-equivalent (root, passwordless sudo, the docker group or the socket of another Docker daemon it can write) or its files can be written by others, and the server requires signed runners, it stops with exit code 78 and the Workstations page shows the reason and the fix. On a server that does not require signed runners it only warns.

**DevOps works in a safety box.** Every request to a DevOps helper first runs inside a safety box like a builder's, without asking you: it can look at your projects, read logs and prepare changes, but it cannot use Docker, publish, change your code folders or reach other programs on your computer. When a request needs more, the helper asks once to work outside the box, and you get one item to approve. Your yes covers exactly that job: if the website sends the very same job again, it runs without asking; anything different goes back into the box. Even outside the inner box the helper stays in an outer box: it never sees the runner, your approvals, its keys or your AI login, and it reaches Docker only through the gatekeeper. The boxes never hold your AI login or keys: the runner adds them on the way out (your Claude login, a gateway's token, or opencode's provider key). With a Claude subscription this is checked on your first test; if it does not work there, DevOps needs an API key on that computer and says so. Which runtimes and backends DevOps can run on, and which work each one takes, is in the DevOps row of the table under **Other runtimes and model providers for agents**.

**CEO full-power turns** now run in the outer box too, with their own settings folder: your own Claude plugins, MCP servers and skills no longer load in them, only what Guildwise gives them.

**Held items and approvals.** The runner no longer believes everything the server sends. Some things wait for a yes on the workstation itself: new deploy scripts, recipe changes, vault setup, secret and provider-key changes, release signing and DevOps tasks not started on that machine. The website never approves them for you. Instead it shows a box with three parts:

1. **One sentence** saying what it would allow.
2. **The command**, in a grey box.
3. **A Copy button.**

Click **Copy**, open a terminal on the workstation, paste, and press Enter. The terminal shows exactly what will run and asks you once more. The same box shows on the Workstations page, on the Desk and on the card, and the runner's log prints the same command. Some items can also be approved with a passkey from the Desk: a redeploy at a new commit of a deploy target that is pinned to its commit (3.4c), a recipe change, internet for one test-services recipe, an environment setup made only of checksum-verified tool downloads and script-free dependency installs with a pinned lockfile, and a group of such items (see 4.15).

![A step waiting on the workstation: one sentence, the exact command and a Copy button](guide/assets/workstation-local-step.jpg)

![The same step as a notice on the Desk](guide/assets/desk-local-step.jpg)

> **Watch out:** a Guildwise command always starts with `sudo -u guildwise-runner` or with the runner's own path (it ends in `guildwise-runner`). If a command asks you to do something else, such as run a link or a long script, do not paste it. Ask in **Contact us**.

You can also list what waits with `guildwise-runner pending`, and then use `guildwise-runner approve <id>` or `guildwise-runner deny <id>`. Or use the Approvals page below.

**Cancel and retry a DevOps request.** A DevOps request that is not needed any more (for example you fixed the problem yourself) does not have to wait for a yes on the workstation. Press **Cancel request** on it, in any of four places: the card page (DevOps requests), the request's item on the Desk, the DevOps requests list on the Workstations page, or the Approvals page. When the request waits together with an environment step in one grouped approval (for example "Set up App: install Chromium, run DevOps outside the box"), the grouped item shows a **Cancel request** for the DevOps request in it: cancelling it removes only that request, and the environment step keeps waiting for its own yes. Only the workstation's user and an Owner or Admin of the organization see the buttons. The workstation drops the held item within one poll, stops a shift that is waiting on it and never asks about that request again; the card thread says "Cancelled by <name>". Cancelling a request that is already finished does nothing and says so. The terminal route `guildwise-runner deny <id>` on the workstation does the same and shows as cancelled in Guildwise.

**A request that is no longer needed.** A request that waits for your yes is re-checked by DevOps in the safety box after 30 minutes, then every 2 hours, and also right before it runs after your yes. If what it asks for is already in place (for example you fixed the problem yourself), DevOps closes it as **No longer needed** with what it checked. Nothing is run and you are not asked. **Retry** asks again. On a computer without the safety box, the check happens only after the yes. DevOps in the box cannot look at Docker; such a request is judged from the thread and the card comments.

A failed or cancelled request has a **Retry** button in the same places. Retry runs the same request again as a new attempt, with the same text, workstation and card, and keeps the earlier history in the request's thread. Retry approves nothing: if the new attempt needs a yes, it is held and asked again. Some requests cannot be retried from there (a merge-conflict attempt, a run environment, scheduled hygiene); the button is replaced by a line saying where to ask again.

### 3.4a Connect your integrations

Once the workstation is paired, open **Integrations** in the sidebar (or the **Integrations** button on the workstation's card). With several workstations you choose one first. Each tile is one connection with its status: *Connected*, *Not connected*, *Refused*, *Expired*, *Needs sign-in*, *Unreachable*, *Tool missing* or *Not needed*; it also shows who it is signed in as, the scopes (missing ones in amber), when it expires and when it was last checked. **Connect**, **Replace**, **Test** and **Remove** are on the tile; "How to set it up" lists the steps with links to where the token is made, and "From a terminal" gives the command for a machine without a browser.

![The Integrations page: pick a workstation](guide/assets/integrations-index.jpg)

![The Integrations of one workstation: each connection is a tile with its status](guide/assets/integrations.jpg)

What you type is **sealed in your browser** with a key that belongs to that workstation (the page shows the key id; `guildwise-runner doctor` shows the same id) and only the workstation can open it. Guildwise relays it and cannot read it; it is checked with the provider on the workstation and saved there only when the provider accepts it. If you would rather never send a credential from the browser, run `guildwise-runner integrations allow-web off` on the workstation: the page then says it is turned off there and you use the terminal commands.

- **Claude Code.** *Sign in with your Claude subscription*: **Connect**, open the link, sign in at claude.ai, copy the code the page shows and paste it back. The workstation keeps a year-long token and switches to it by itself; agents wait no longer for a login that expired. Or paste an **Anthropic API key** (best for a cloud workstation), or a token made elsewhere with `claude setup-token`. A subscription is for your own use. There is one Claude tile for each account of the workstation: the main account and one for every project account (4.24a). Add another with **Connect another account**.
- **GitHub.** Use **Connect GitHub** on the workstation's Git hosts (below, *Connect GitHub*). The older ways still work: *Sign in with a code* on this page, or paste a classic personal access token (`repo`, `read:org`, `gist`).
- **GitLab, Azure DevOps.** Paste a personal access token (GitLab: `api` and `write_repository`; Azure DevOps: an organization-scoped token with Code read and write and Project and Team read). GitLab shows the expiry.
- **Bitbucket Cloud.** Your Atlassian e-mail and an API token with the five Bitbucket scopes the tile lists. A refusal names the missing scope.
- **Jira.** The base URL, your Atlassian e-mail and a classic API token ("Create API token", not "with scopes"). Leave the e-mail empty for a Data Center personal access token.
- **MCP servers** (from Claude Code plugins). Each server has a tile with **Sign in** (**Sign in again** once signed in) and **Sign out**. **Sign in** opens the provider's link. When you have signed in, the provider sends you to an address that starts with `http://localhost`. If your browser is not on the workstation that page does not load: that is expected. Copy the whole address from the address bar and paste it into the field. (If the browser is on the workstation itself, it finishes by itself.)
- **SSH keys** show the status and the public key to add; create and choose keys in **Workstations**, Git hosts.

Some logins belong to the whole computer (the `gh` login, `~/.claude`, MCP sign-ins) and are shared by every pairing on it; the tile says so, and from the web they can be changed only through the computer's primary pairing. The same page is where the notices *Claude login expired* and *needs sign-in* on your desk lead to: **Sign in from the web**.

> **In the app:** Help, "Integrations" (`/help/integrations`).

> **In the app:** watch the videos "Workstations" (Help, "Workstations and the installer", `/help/workstations-and-installer#add-a-workstation`) and "Integrations" (Help, "Integrations", `/help/integrations#connect`). The page's own help panel (**?** in the top bar) has each too, under **Watch the video**.

#### Connect GitHub

You connect GitHub by approving a code on GitHub's own page. No SSH key, no token and no terminal.

1. Open **Workstations**, then **Git hosts** on the workstation's card, and choose **Connect** next to GitHub.
2. Choose **Connect GitHub**. The workstation starts GitHub's own sign-in tool and the page shows **YOUR CODE**.
3. Choose **Open GitHub**. GitHub's device page opens and the code is copied, so you can paste it if GitHub does not fill it in. Check that it matches and choose **Authorize**. GitHub names the tool "GitHub CLI".
4. The page turns to **GitHub is connected** by itself; you do not need to reload.

If it does not finish, the page says why and offers a retry: the code ran out (**Get a new code**), GitHub was not authorized (**Try again**), you cancelled (**Connect GitHub**), the sign-in tool is not on the computer yet (**Install it and try again**), or the computer could not reach GitHub (**Try again**).

**Where the sign-in lives.** The installer puts GitHub's command-line tool (`gh`, a pinned release checked against its published digest) in the runner's own folder (`~/.aom-runner/tools/gh`), with its own settings in `~/.aom-runner/secrets/gh`. It is not added to your PATH and it never reads or changes a `gh` you installed yourself or its login. A runner that was installed earlier gets the tool when it starts, or at the latest when you choose **Connect GitHub**. The GitHub access stays on that computer: Guildwise relays only the code and whether it is connected, never a token. Agents never hold this access; the computer pushes for them after review.

**Where may the team work?** Your GitHub sign-in can reach all your repositories, so the computer keeps a limit on which ones Guildwise lets the team touch. Change it any time under **Manage** next to GitHub, then **Finish**.

- **Only repositories Guildwise creates** (the default, recommended). Your existing code is untouched.
- **Repositories I choose.** Pick them from your GitHub repositories.
- **All my repositories.** Includes ones you create later.

A create, clone, fetch or push outside the limit is refused on the computer before anything reaches GitHub, also when an agent runs `git push` or `gh repo clone`. The message names the repository and the limit, for example: *"sam/website is outside where the team may work on GitHub: Only repositories Guildwise creates. Change it in Settings > Code hosting > Guildwise keeps to."* GitHub itself does not enforce this limit.

**Create new repositories in.** Pick your own account or one of your organizations. New repositories go there unless a request names another owner, and that owner must still be inside the limit. Some organizations ask an owner to approve GitHub's sign-in tool once.

**Commit as.** If no commit identity is set anywhere (project setting, repository or workstation git config), commits use your GitHub profile name and e-mail, or your GitHub *noreply* address when your e-mail is private. An identity you set yourself is never replaced.

**Disconnect** (under **Manage**) signs the workstation's own GitHub tool out and removes the stored sign-in. A GitHub tool you installed and signed in yourself is not touched: the workstation's own tool keeps its sign-in in its own folder, never in the system keychain or keyring. The page shows *not connected*; a later clone or push through that sign-in is refused with "GitHub is not connected". Your clones stay where they are, the limit goes back to **Only repositories Guildwise creates** and the default owner is cleared. Disconnect does not revoke the approval on GitHub: you can also switch it off on GitHub under **Settings > Applications**. `guildwise-runner doctor` shows a **github** line: green when signed in, red with the reason (not installed, not signed in, sign-in expired) when not.

**SSH keys (advanced).** If your company requires SSH keys or its own git server, choose **SSH (advanced)** next to GitHub. The workstation makes the key for you; **Add the key on GitHub** copies the public key and opens GitHub's *New SSH key* page, where you paste it. Existing SSH connections keep working as before.

GitLab, Bitbucket and Azure DevOps connect as before (tokens or SSH).

### 3.4b Add a GitHub App for your organization

Optional and separate from **Connect GitHub**: an app is only needed if your agents should commit as their own bot.

A GitHub App gives your agents their own bot identity (`<app>[bot]`) instead of your personal GitHub user. Only the organization **Owner** can add, test, rename or remove one; everyone else sees the app and its state but no buttons.

1. **Create the app** on GitHub: your organization's **Settings > Developer settings > GitHub Apps > New GitHub App**. No webhook is needed: untick **Active** under Webhook.
2. **Permissions** (repository): **Contents** read and write, **Pull requests** read and write, **Issues** read and write, **Metadata** read. Add **Workflows** write only if your agents must edit files in `.github/workflows`. Grant nothing else.
3. **Install it** on your organization and choose **Only select repositories**: the repositories of your projects.
4. **Generate a private key** on the app's page. GitHub downloads a `.pem` file.
5. In Guildwise open **Settings > Automated apps > Add app**. Enter a label, the App ID (or client ID) and, if you know it, the installation ID (leave it empty to pick from the installations). Choose the `.pem` file, then pick the workstations that may act as the app. Anyone who controls one of those workstations can act as the app: pick only workstations you trust with that.
6. **Save.** The key is encrypted in your browser separately for each chosen workstation; Guildwise relays it and never stores or sees it. Each workstation checks it with GitHub (signs an app token, reads the installation, mints a short-lived token and looks up the bot user) and stores it, encrypted, only when GitHub accepts it. The page then shows the bot login and the commit identity, for example `guild-bot[bot] <99001+guild-bot[bot]@users.noreply.github.com>`. A wrong key, a wrong App ID or an app that is not installed shows a clear sentence, and nothing is saved.
7. **Delete the downloaded `.pem` file** once the app is added.

Tokens are minted on the workstation when needed, refreshed before they expire and kept in memory only, so nobody signs in again while the key is valid. If a token cannot be minted (key revoked, app uninstalled, installation suspended, clock wrong, permission missing), the app's state turns to *Error* with the reason on the Settings page and on the workstation's Integrations page.

One integration is one installation: an app installed on two GitHub organizations is added twice. **Remove** deletes the key on every workstation, including workstations that are offline (they delete it when they next connect).

On a workstation without a browser, connect it from a terminal instead: `guildwise-runner apps connect github --app-id <id> --installation <id> --key-file <path>` (or `--key-stdin`; without either it asks for the key without showing it). `guildwise-runner apps list`, `apps test <instance>` and `apps remove <instance>` do the rest.

### 3.4c Approvals on this computer

Every workstation runs a small private web page where you see what the computer allows and approve what waits. It is called **Approvals on this computer**. It works only on that computer: the address starts with `127.0.0.1`, which always means "this very computer". Nobody on the internet, and no agent, can open it.

**Trust profile.** Under "What this computer allows" the page shows **Careful by default: Balanced** or **Strict** (Balanced is the Standard profile chosen during setup). Under Balanced it also lists "Dependency installs without asking": the repositories accepted during setup. **Remove** next to one makes its installs ask again; **Switch to Strict (ask for everything)** asks for everything and empties the list; **Switch to Balanced** widens it again. There is no sentence to type: each of these asks for a touch of the approval passkey of this computer. Repositories are added only by running setup again.

**How to open it**

- The installer opens it for you at the end and asks for the pairing code (below). With `--yes` it only prints the address.
- On the Workstations page, each workstation has a link **Open Approvals on this computer**. Click it on that computer. On another computer, it will not open.
- Or type the address in a browser on that computer. The installer and `guildwise-runner approvals devices` print it.

**Sign in with your approval passkey.** If you created an approval passkey in the Guildwise app during setup (Windows Hello, Touch ID or a security key), open the page at `http://localhost:<port>` and click **Sign in with your approval passkey**. Each approval asks for one touch and is bound to that exact item; refusing needs no touch. Remove it on the page under **Approval passkey**, or with `guildwise-runner approvals passkey remove`. Without a passkey, pair the browser as below.

**Pair the browser once.** The first time, the page says **Pair this browser**. This is so that only you, on this computer, can change what it allows.

1. Click **Pair this browser**. The page shows a short code (like `K7M2-Q9`) and a command.
2. Click **Copy** and paste the command into a terminal on this computer. It looks like `guildwise-runner approvals pair K7M2-Q9`.
3. The terminal shows a fingerprint, 8 letters and digits, and the name of your browser. Check it matches the one on the page, then type `yes`.
4. The page opens by itself. The code works for 10 minutes. If it ran out, click the button again.

The code is not a password, so it is fine that it shows in the terminal history. The real key never leaves your browser.

![The page that asks you to pair this browser](guide/assets/approvals-signin.jpg)

You pair once per browser and per instance. The page stays signed in while you use it, and signs in again quietly after 30 minutes of nothing or after the runner restarts. See which browsers are paired with `guildwise-runner approvals devices`, and remove one with `guildwise-runner approvals forget <fingerprint>` (or `--all`).

**The top bar.** It always says **Approvals on this computer**, the **instance** and the Guildwise server. An instance is a separate runner on the same computer, for example one for testing. If the instance is anything other than `prod` (your real one), the bar is **yellow-orange**, so you never mix up a test window with the real one.

**Each part of the page**

![This computer: version, server, instance, account, Docker, what is running now, setup](guide/assets/approvals-status.jpg)

- **This computer.** The runner's version, which Guildwise server it is paired with (and whether it is **Connected**), the instance, the account the runner uses, Docker, what is working now, and whether setup is **Finished**. If setup is **Not finished**, the page shows the command to run.
- **Waiting for your yes.** Each held item, with what it is, who asked and until when it waits. Click **Look and approve** to see the full detail in a window, then **Yes, approve**, or click **Deny**. One item at a time: there is no "approve all". For a publish, you can tick **also allow unchanged re-publishes** (the "pin"). Items that can only be approved in a terminal show their command with a Copy button.

![An item waiting for your yes, with its full detail](guide/assets/approvals-waiting.jpg)

- **What this computer allows.** Tick boxes for the same choices as the installer screen: each DevOps helper, whether website tasks start without asking, tool downloads without asking (the former setup line 8, now only here and in `--tool-install`), the daily tidy-up without asking (line 9), install scripts per project, publishing (and pins, which you can forget), approved release formats and passkeys. The safety settings among them (the helpers, website tasks, tool downloads, the tidy-up, install scripts, publishing and The most DevOps may get) ask for a touch of the approval passkey of this computer; a browser paired with a code is asked to sign in with the passkey first, and without one they change only with `guildwise-runner setup`. The other ticks take effect at once. Every change is written to a log on the computer. While tool downloads and the tidy-up were never chosen, a **New: fewer questions** box points at them.
- **Pinned publishes must also match the exact version.** Under publishing there is one tick per deploy target this computer has published to (its name, environment and project; a target you ticked that has not published here since shows as "not seen on this computer"), plus **Every target, also new ones**. For a ticked target, a pinned publish of a new version waits again: a passkey from the Desk can approve it (it shows as a redeploy at a new commit), or you approve it on the computer. For an unticked target, a pinned publish runs for any new version of the same command, as it always did. A changed publish command (another script, host or target) always waits for your yes on the computer, ticked or not. While **Every target** is on, the per-target ticks show ticked: untick **Every target** first, then tick the targets you want. In a terminal: `guildwise-runner deploy pin-commit on --target <id or name>` (and `off`), `guildwise-runner deploy pin-commit on|off` for every target, and `guildwise-runner deploy settings` lists each target and its setting. A runner that had the single "pinned to the commit" switch on keeps it for every target after the update; off stays off. Nobody is asked to approve anything again.
- **Pinning a production deploy.** You may now approve the production publish with the pin and tick only the production target: unchanged re-publishes still run by themselves, and every new version for production waits for a passkey. The test site stays unticked, so a merge to it publishes by itself.
- **The most DevOps may get.** The limit of line 10: Docker, internet for test containers, and the extra folders a click on the website may give DevOps (none by default). Folders are checked by where they really are, so a link inside an allowed folder cannot open a private one, and your private folders (your home folder as a whole, settings, keys) are always refused. When a click on the website asked for more, the Desk says "needs a change on your computer" and links here (the link opens this section with nothing filled in; you choose the change yourself). The Desk shows one notice per folder (or for Docker), whatever the number of requests that asked, and it closes by itself once the limit covers the folder. What the Desk says when DevOps cannot work at all is in section 4.5, "When DevOps cannot work on a workstation".
- **When an item changed.** If a newer request replaced an item while you were reading it, **Yes, approve** says "This item changed; look again" and nothing is approved. Look again and approve the new text. The terminal's `approve` does the same.

![What this computer allows: tick boxes, and what can only be changed in a terminal](guide/assets/approvals-allows.jpg)

- **Changed only in a terminal.** Settings that are too important for a web page: the Docker mode, unsigned updates, release signing keys, CEO full power, package registries and the runner account. The page shows each current value and the exact command to run.

> **Good to know:** a headless computer (no screen) has no browser. Use the copy-paste commands from the Workstations page or `guildwise-runner pending` instead. Everything the page does can be done in the terminal.

> **Good to know:** you can run the same command again at any time, with a fresh link from **Add a workstation**. It repairs a broken installation and upgrades the runner. When the link comes from the same account, it keeps the **same workstation**: its agents, its DevOps engineer, the DevOps switches and the permission you gave on the computer all stay. If the link is for a different account, or the old workstation was unlinked, the installer stops and explains first: a **new** workstation would be created, with a new DevOps engineer and every switch off. It goes on only when you type `yes` (or add `--new-workstation`); `--yes` does not answer this question.

**The runner updates itself.** Once installed, the runner checks once a day (and a few minutes after it starts) whether the server offers a newer version. It downloads and checks it, then waits until no agent is working on that workstation before restarting into it, so a running job is never cut short (after about six hours of being busy it updates anyway). A rebuild of the same version also counts when it is signed and newer: the runner then installs it, and the Workstations page shows the runner version with its build, for example `runner 1.10.2 (build a1b2c3d4)` (the version alone for a runner that reports no build). The page also shows, when there is something to know, a label: *Update pending*, *Updating*, *Update failed*, *Update rolled back* (the new version did not connect within a few minutes, so the runner went back to the previous one by itself), *Updates paused* (a platform administrator paused automatic updates) or *Updates by hand* (this runner was not started by the installer's service). Platform administrators pause and resume automatic updates under **Runners** in the platform area. To not wait for the daily check, press **Check for updates** next to the runner version: the runner looks right away and the page tells you the result (*Up to date*, *Update found: installs when idle*, *Updates are paused* ...). It still waits until no agent is working before it restarts. The button needs runner 0.1.34 or newer and a connected workstation; an older runner checks by itself once a day. You can still run the install command again at any time, and set `AOM_RUNNER_AUTO_UPDATE=0` for the runner to switch updating off on one computer. Updates from an official or own-key build are signed, and the runner checks the signature before it installs; it never goes to a version below its floor. Running the install command again reinstalls the runner and keeps the same workstation (see the box above). That is how you reinstall when the platform requires signed runners (**Reinstall required**); such a workstation was unlinked, so there the installer asks before it creates a new one. On a server with that setting off you do not need to: the runner upgrades itself as before.

If something goes wrong, the installer says what happened and links to the install help and to **Contact us**. Chapter 9.1 covers the usual problems.

> **In the app:** Help, "Workstations and the installer" (`/help/workstations-and-installer`) and "Installing a workstation: if something goes wrong" (`/help/install-troubleshooting`).

> **In the app:** watch the video "Workstations" (Help, "Workstations and the installer", `/help/workstations-and-installer#add-a-workstation`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 3.5 Hire your first agents (2 minutes)

**Not sure who to hire? Hire a crew.** Open **Agents** and click **Hire a crew**. Pick one of three crews and click **Hire the crew**: every agent of the crew is hired in one step. The names, the models and the computer are chosen for you.

| Crew | When to use | Who is in it | Runs at once |
| --- | --- | --- | --- |
| **Solo builder** | One builder and a reviewer. For small sites and scripts. | Margaret (Business analyst), Linus (Builder), Edsger (Reviewer) | 1 |
| **Product crew** (*Ada’s pick*) | Spec, design, build, review, test. The default for an app people will pay for. | Margaret, Olga (Architect), Linus, Edsger, Barbara (Tester) | 3 |
| **Full crew** | Adds a second builder and a writer. | Margaret, Olga, Linus, Grace (Senior builder), Edsger, Barbara, Hopper (Writer) | 5 |

A name that is already used in your organization is replaced by the next free name. The crew works on your own computer (the one that is connected first) and on the project you pick; Owners and Admins may choose **Any project**. The hire is all or nothing: if one agent cannot be hired (no permission, no computer, a computer that cannot run agents safely) nobody is hired and one message says why. The DevOps engineer of the computer comes with it, as described below. On a brand new organization with no project and no agents the Agents page says **So far it is you and Ada**: start a project and Ada proposes the team it needs.

The dialog shows **Your AI plan**: how many agents your AI plan runs at once. When the crew wants more, the crew shows **More than your plan runs at once** and the plan says "This crew wants 5. With your plan they take turns, so it is slower, not more expensive." The agents are still hired; they take turns. Guildwise adds no AI charge. When Guildwise cannot read your plan, the card says **Not known yet** and shows no warning. Hiring one agent at a time, below, stays as it is.

You need at least a builder, a reviewer and a tester to get a card from idea to done. The BA is also strongly recommended. New projects use the lean team workflow (4.26), which also uses a planner, an architect and a pre-reviewer: hire those too for the intended cost, until then the architect plans and the reviewer does the pre-review.

1. Open **Agents** and click **Hire agent**.
2. Choose a **Role**: *Builder* writes the change, *Reviewer* checks it, *Tester* runs the tests, *BA* writes cards (your CEO writes the reports), *Writer* documents, *Planner* does a short code-research pass before design, *Pre-reviewer* checks the basics before the review. A senior *Architect* designs every card on the lean team workflow (4.20, 4.26). Choose **Seniority**: seniors take larger and riskier work and may review large changes. Pick the **Workstation** where the agent runs.
3. Choose where the agent may work: **Any project**, or **Selected projects** (the allow-list). For now keep the project you will create next, or any project.
4. Choose the **Runtime** (the AI engine the agent uses), the **Model** and the **Effort** (how hard it thinks) : a bigger model or a higher effort is smarter and costs more; a smaller one is fast and cheap. A good start is a stronger model for builders and BAs and a lighter one for reviewers and testers. Give the agent a **Name**. The name generator suggests unused names; pick a theme or type your own.
5. Click **Hire**. Repeat for each role.

![Hiring an agent](guide/assets/dlg-hire.jpg)

> **Tip:** two builders and one each of reviewer, tester and BA is a comfortable first team. Large changes need two different senior reviewers, so hire a second senior reviewer when you get to bigger work. Review and Finalize need seniors.

Each workstation also gets a free **DevOps engineer** automatically. You never hire or fire it.

> **In the app:** Help, "Agents" (`/help/agents`).

> **In the app:** watch the video "Your agents" (Help, "Agents", `/help/agents#hiring`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 3.6 Create your first project (1 minute)

**From one sentence (Ada drafts the plan).** With no projects yet, the Projects page says **No projects yet** and offers
**Start your first project** (you can also open `/new` directly). Owners and Admins only.

1. Under **What do you want to build?**, write one sentence (for example "A booking site for my dog-grooming salon, with
   text reminders and a deposit at booking.") and click **Draft the plan**, or pick a tile under **Or start from** (A
   website, An online shop, A phone app, A web app, An API, An automation, Research, no code, Office work, no code).
2. **Ada is drafting the plan.** Ada, your chief of staff, works on your own computer: the request goes to the Guildwise
   app there and her AI sign-in on that computer does the thinking. The server never calls an AI for this and stores no
   git, AI or database sign-in. The steps show what is happening: reading what you asked for, checking what your computer
   can run, choosing a stack and a team.
3. If the sentence is too vague to plan from, Ada does not guess: she asks one question that starts with **I need to
   know...**. Answer it on the same screen and click **Draft the plan** again.
4. **Here is the plan for {name}.** The plan has six sections. Click a section (**Change**) to open it, change it, and
   click it again (**Close**) to save. The change is checked first: an empty name ("Name is required"), a malformed key
   or a key another project uses ("This key is already used by another project.") keeps the section open with the
   message on the field.
   - **Built with**: Ada's pick (marked **Ada's pick**) and two alternatives, each with its reason. **I know what I
     want** lists every option. Changing it changes the tools, and a no-code choice needs no repository.
   - **Code lives in**: the **Project name** and **Key**, then a new private repository, a repository you already have,
     or keeping the code on your computer for now.
   - **Team**: the crew (Solo, Product or Full) and who is in it.
   - **Tools to install on {computer}**: what will be installed in the agents' private space; switch off any you do not
     want now.
   - **Where it runs**: a test copy on your computer now; with more than one computer you can choose which.
   - **First cards**: the first cards with a title and a short description; add, change or remove them.
5. The plan is kept as a draft with your edits. Reload the page, sign out and back in, or click **Save and close**: the
   same plan is there when you come back to `/new`. **Throw away this plan** deletes the draft and leaves nothing behind.
6. Nothing is created until you click **Start the project**. Then the plan becomes one setup job with eight steps and
   **Setting up {name}** opens (see below). A double click sends one request and starts one job. If the start is
   refused (for example when the Guildwise app on the computer is too old to set up a project), the message shows above
   the button, the draft is kept, and you can click **Start the project** again.

If Ada cannot reach your computer (it is offline, or the Guildwise app on it needs an update), or her answer is not a
complete plan, the screen says so and offers **Try again**. Nothing of a broken plan is shown.

#### Start the project: the eight steps

**Start the project** on the plan makes one job with eight lines, and opens **Setting up {name}**. Each line is something
you used to do by hand. Leave the page if you like (**Save and close**): the job keeps going, and Home shows a
**Setting up {name}** card with "{n} of 8 steps done" (or "{step} needs you" when a step failed) and **Continue** until
it is finished.

| # | Line | What happens | Where |
| --- | --- | --- | --- |
| 1 | Create the project | The project, its key and its board are made. | Guildwise |
| 2 | Create the repository on GitHub (or Create the code folder on {computer}) | A private repository, or a folder kept on your computer. For existing code: Copy the code to {computer}. | Your computer |
| 3 | Install the tools | The tools of the plan, as your trusted list and your tool policy allow. A ticked tool that was not installed fails the step. | Your computer |
| 4 | Create the starter app | The starter's create command runs in the tool box. | Your computer |
| 5 | Save the first version | One first commit ("Initial commit"), made as your Commit as name, pushed to the repository. | Your computer |
| 6 | Start a test copy | The starter app runs on your computer; only you can open it. | Your computer |
| 7 | Hire the team | The crew of the plan is hired. | Guildwise |
| 8 | Hand over to the analyst | The analyst writes the first cards of the plan. | Guildwise |

The test copy of the starter gets a web address that only you, the owner, can open, also from your phone. It shows as a
preview on the **{name} is running** page, at the top of the project's board page, and (for a card's test copy) on the
card's Desk item. See the help article **Projects**, "The address of a test copy", for the states and what to do when it fails.

The steps run in this order, one at a time. Steps that do not apply to a project (a project with no code, code that
already exists, an empty starter, no tools ticked) show **Not needed for this project.** and never need you. Nothing
sign-in related is stored by Guildwise: your computer does the work with its own sign-ins. When a tool needs your yes,
the line says **Waiting for your answer on the Desk ({n})** with **Open Desk**.

**If your computer goes offline or the runner is stopped**, the line says "Waiting for {computer} to come back online.
The step carries on by itself." When it is back, the same job carries on at the step it was on; nothing is made twice
(no second project, repository, first commit, team or set of cards).

**When a step fails** the job stops at that line. The line shows what went wrong in plain words (for example "The browser
for tests did not download." or "The Go was not installed.") and its buttons:

- **Try again** runs that step again; when it works the job carries on with the next step by itself. Every failed step
  offers it.
- **Skip, install it later** (the tools) or **Skip, start it later** (the test copy) skips the step and the job carries
  on. Only these two can be skipped; agents ask for a missing tool on your Desk when they need it, and you can start a
  test copy from the project later. The other steps (project, repository, starter, first version, team, hand-over)
  cannot be skipped: fix what the message says, then **Try again**.
- **Ask Atlas to look** sends the failure to the DevOps engineer on that computer; you get a Desk note.

When all eight lines are done (or skipped), the page shows **{name} is running** with the code, what it is built with,
the team and the tools installed, and **Open the project**. The Home card goes away.

A project made this way never shows the "empty repository" Desk item, because the job makes the first commit itself.
Projects made with the **New project** dialog work as before, one agent can still be hired at a time, and the terminal
installer and SSH keys are unchanged.

**Set it up yourself (the New project dialog).** The **New project** button and dialog work as before:

1. Open **Projects** and click **New project** (Owners and Admins only).
2. Give it a **Name** and a short **Key** (for example `WEB`; card references look like `WEB-1`). Choose the **Workflow**: **Code** for software, **Research** for investigations, or a custom workflow your organization designed. Click **Create project**.
3. For a code project, open the project's **Settings** (the gear on the Projects page) and, under **Repositories**, add your repository: a name and the address of your code (or create a new one). The git host (GitHub, GitLab, Bitbucket, Azure DevOps or a plain git server) is detected from the address, and you can pick another one. If the app lives in a folder of the repository (a monorepo, `src/app`), fill in **Project path**; leave it empty when the app is at the top. Each repository has a **Main branch** (where pull requests go) and a **Working branch** (where finished work is combined), both the repository's default branch unless you change them; finished work is committed and pushed to the working branch automatically after review and test, and you can change **How finished work lands** in the same settings (see 4.4). A research project needs no repository.

![The new project dialog](guide/assets/dlg-new-project.jpg)

> **In the app:** Help, "Projects" (`/help/projects`).

> **In the app:** watch the video "Projects and their settings" (Help, "Projects", `/help/projects#ranking`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 3.6a Bring in existing code

**I already have code.** On `/new`, pick the **I already have code** tile instead of writing a sentence. Choose a
repository (a clone that is already on your computer, or a pasted git address). Atlas, the DevOps engineer on your computer, reads it: the file names to three folders deep and only the files
the stack catalogue's rules look at (manifests such as `package.json`, `requirements.txt`, `pyproject.toml`, `Gemfile`,
`composer.json`, `go.mod`, and version files such as `.nvmrc`). A pasted address is
cloned into a temporary folder on your computer (latest version only) and removed again. The server never calls an AI for
this and never sees a git, AI or database sign-in; an address with a user name or password is refused.

The result opens the same plan screen as a project from one sentence. **Built with** shows what was found (for example
*Next.js web app*, with **Found in your repository: Node.js**), and the tools that stack needs are marked **Installed** or
**Not installed** on your computer. Nothing is installed or changed until **Start the project**. A repository that no catalogue
rule recognises (also one with only a Dockerfile or an end-to-end test setup) is said to be unrecognised: **Built with**
stays empty, nothing is guessed, and you choose with **I know what I want**. If the repository cannot be read (not found, no access,
empty, the folder is gone, the computer is offline or its Guildwise app is too old, or getting the code stopped) you see
**Atlas could not read** it with the reason, and **Try again** and **Back**. Help article: *Bring in existing code*.

### 3.6b Start from a game you made as a web page

**I already have it as a web page.** On `/new`, pick this tile and drop your game: one HTML file, a folder or a zip.
Guildwise checks the files and shows what it found (pages, pictures, sounds, scripts, things the game loads from the
internet, files that are missing or left out). Nothing is created yet.

Under the summary, **Make it an app** starts the project:

- **Two or more games** in one upload: choose **Start {n} projects** (one project for each game; each gets the files in
  its own folder plus the shared files that sit in no game's folder) or **It is one app** (one project with every file).
  Nothing is sent before you choose. With one project per game you plan and start the first game; the setting-up page
  then offers **Next: plan {title}** for the next one.
- Add a sentence about your game if you like (it may stay empty) and click **Draft the plan**.

Ada drafts the plan only from what Guildwise counted (numbers of files by kind, what is loaded from the internet, missing
files, whether the game remembers progress) and the page titles and start pages, which she treats as data. The text
inside your files never reaches Ada or any other AI.

The plan shows **Your game**, **Where your game is kept** (**On {computer}**, the default, or **In your private
GitHub**), **For ages** (5 and under, 6 to 8, 9 to 11; you must pick one before **Start the project**), what it is built
with (a web game in an app shell, for iPhone, iPad and Android), the team and the first cards.

Underneath, "on this computer" is a repository kept by the runner on that computer; "in your private GitHub" is a new
private GitHub repository (never a public one). On **Start the project** the setting-up page runs the usual steps. The
first commit holds exactly your checked files, byte for byte, under `game/`, plus a short `README.md`; every file is a
plain file (no executable bit, no links). The server checks the stored files again at Start and the runner checks every
file against the digest recorded when it was checked, before anything is written. If one byte changed on the way,
nothing is saved and the page says **Your game files changed on the way**: start over from **New project** and check
your game again.

There is no preview of the game in this version: a game page inside Guildwise could still reach the internet in some
browsers.

#### Add files to your game later

A project started from your game files shows a **Game files** part on its project page: every upload, newest first,
with when it was made, who made it, what kind it was and how many files it had, and whether it is being added, added or
could not be added. **Add files** (Owner and Admin) asks what you are adding:

- **A newer version of the whole game**: all the files of the game. Files that are not in it any more are taken out.
- **Extra pictures and sounds**: only new or changed files. Nothing is taken out.

After you pick a folder or a .zip (the same limits as the first upload), you see what is new, what changed and (for a
newer version) what will be taken out. Nothing is sent until you press **Send to the team**; **Cancel** changes nothing.
The same files as last time show "Nothing new" and nothing is sent. The team's own work on the game is kept: your files
are added on top of your last upload and brought into their work by a card.

### 3.7 Create your first card (2 minutes)

1. Open the project's board and click **New card**.
2. Fill in the form. Be concrete, as if you were briefing a new colleague:
   - **Title:** what it is ("Show the last login time on the profile page").
   - **Context:** why it matters.
   - **Requirements:** what must be done.
   - **Acceptance criteria:** how you will know it is done, one line each.
   - **Affected areas, Constraints, Test plan:** what to touch and not to touch, and how to check it.
   - **How it lands:** you do not need to choose. Finished work goes where the project's **How finished work lands** setting says (committed and pushed to the working branch, or as a pull request you approve). With expert mode on (see 4.4) the form also offers a per-card **Completion action**.
3. Click **Specify**. The card moves to **To do** and the agents pick it up. If a required field is missing, the form tells you which. Use **Save draft** if you want to finish later. Through the API, a card created with `specify: true` that lacks required fields is still saved as a draft, and the answer says so: `specified: false`, a `message` and the `missing` fields.

![The New card form](guide/assets/card-new.jpg)

![The form tells you which fields are still missing](guide/assets/card-new-missing.jpg)

> **Tip:** you do not have to write it all yourself. Open a chat with the BA ("Chat" button on the desk), say what you want in your own words, and the BA drafts and specifies the cards for you.

**Attachments.** A card can carry files: screenshots, a design (SVG, PDF), a spec, a log. On the New card form use **Attachments, Add files**; on an open card use the **Attachments** section (drag files in or choose **Add files**; images show as previews; **Download** and **Remove** are on each file). The card owner and the project owner can add and remove files; every member of the project can look and download. Limits: 20 MB per file, 100 MB and 50 files per card; images, SVG, PDF, zip, Office files and text are accepted, programs and scripts are refused. Builders, reviewers and testers get the files as read-only copies next to their shift and can look at them (an agent can view an image), so say in the card what each file shows. The BA attaches the files of a Jira ticket to the cards it drafts and says which went where.

### 3.8 Watch it happen

Within a minute the card moves to **Build**. A builder works on it, then a reviewer, then a tester. Open the card to follow along: the **Live shift** panel shows what the agent is doing right now, **Handoffs** shows the notes agents leave for each other, and **Timeline** records every step.

![A card in the middle of a shift](guide/assets/card-live.jpg)

When an agent needs a decision, the card turns **Blocked** and the question appears on your **Desk**. Answer it and work continues. When the card is done, the card says where the change went: *"Your change is live on main"*, or *"Waiting for you to merge the pull request"* if the project works with pull requests.

![A question waiting on the desk](guide/assets/desk-question.jpg)

You now have a working team. The rest of this guide is for when you want more: more control, more automation, or more safety.

## 4. For Owners and Admins

The **Owner** runs the organization: there is exactly one, and the Owner can hand the role to someone else. **Admins** are appointed by the Owner and help manage. This chapter covers everything the two roles do. Where something is only for the Owner, it says so.

| | Owner | Admin |
| --- | --- | --- |
| Create projects, add people to projects, change project settings | yes | yes |
| See every project of the organization | yes | yes |
| Invite Members | yes | yes |
| Invite, promote or demote Admins; change roles | yes | no |
| Remove Members | yes | yes |
| Remove Admins | yes | no |
| Hire, change and fire any agent, widen an agent's permissions | yes | yes |
| Set budgets, see Costs | yes | yes |
| Design roles, workflows and departments | yes | yes |
| Org-wide automations, interests quiet cap | yes | yes |
| Talk to and configure the CEO | yes | read its page and activity log, pause it |
| See plan and limits | yes | yes |
| Require two-factor login for everybody | yes | no |
| Hand over ownership | yes | no |

### 4.1 Your organization

Open **Organization** at the bottom of the sidebar. The tabs are **General**, **Members**, **Invitations**, **Guests**, **E-mail inbox**, **Project links**, **Plan & limits** and (Owner only) **Billing**. The **General** tab shows the organization's name (rename it here), who the Owner is and **Your role**, the security switch for two-factor login (4.15), **Transfer ownership** (Owner, asks for your password) and **Leave organization**. Where the platform offers it, a **Share diagnostic data** switch lets the CEO send general research topics to Guildwise (4.22); it is not yet available to customer organizations.

![Organization settings: General](guide/assets/org-general.jpg)

**Project links.** Owners and Admins find the **Project links** tab on the same page (Organization, then **Project links**). Here you tell Guildwise how your projects belong together: add a link between two projects, or between a project and something outside Guildwise (type its name). A link says that one **depends on**, **uses** or **is related to** the other, with an optional note. **Remove** takes a link away. The CEO reads these links, with the project names, to decide which project a request is for. The tab lists only the links you add. What the code suggests stays on your workstation: the CEO can show those suggestions in chat, and they count only after you add the link here.

![The Project links tab of the organization](guide/assets/org-project-links.jpg)

If you belong to several organizations, the **organization switcher** at the top of the sidebar shows which one this browser tab works in. A different tab can work in a different organization. Projects of an organization where you are only a guest carry a "Guest" label.

> **In the app:** watch the video "Your organization" (Help, "Organizations and roles", `/help/organizations-and-roles#members-and-invitations`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

**Software view and Business view.** A view changes what Guildwise shows and the words it uses; it never switches anything on or off. Every organization has every feature (repositories, builders, reviewers, testers, DevOps, packs by git URL, business roles, rule packs, Brief playbooks, inbound webhooks and every card type). The **General** tab has the organization's **Default view**: **Software view** (the default) or **Business view**; Owners and Admins change it, and the Owner can pick it when the organization starts. Each person can choose their own view from the **user menu** (Software view, Business view, or the organization default), and that choice wins for them. Switching is instant and changes nothing else: no data, projects, repositories, agents, deploys or cards are touched. In the Business view the words are plainer (Rules & decisions, Knowledge, Ask for technical help), the business card types, roles and project types come first with the software ones under **More**, test environments and releases leave the menu (their addresses show a note with a button to the Software view), and a project's repositories sit in a closed fold. Workstations stay, because the runner still has to be installed. To start building software from the Business view, open a project's board and press **Build something**: it lists a workstation, a repository (by making the project a software project) and a builder, and links to each existing screen. Every change of the default view is recorded in the organization's audit history.

### 4.1a Tools

Agents need tools to do their work: Node.js, Python, Go and so on. Guildwise installs them for you, on each computer, inside the agents' private space and never on your own account. You do not install anything yourself. Owners and Admins find **Tools** in the sidebar's organization group (`/settings/tools`).

**When an agent needs a tool.** Choose one (Owners and Admins; a Member sees the choice but cannot change it):

- **Install from the trusted list, ask me for anything else** (Recommended, and what an organization starts with). The trusted list holds the tools the starter stacks need, each checked and pinned by Guildwise. Those install with no question; anything else comes to your Desk.
- **Always ask me.** Each request comes to your Desk and watch.
- **Never install.** Agents work with what is there and tell you what is missing.

The computer has the last word: a computer set to Strict (3.4) asks for every tool whatever you choose here, one Desk item per tool. The website can make a computer stricter, never looser.

**On your Desk.** A request is one Desk item, headed **Tool install**, that names the tool, its version and the project. A tool on the trusted list comes with a recommendation to approve. **Approve** lets the computer install exactly that tool and version and check the project again; **Not now** leaves the work waiting and says that you said no. An item marked **Needs your passkey** (a tool off the trusted list on a Strict computer) cannot be approved from the website: approve it on the computer with your passkey.

**What the page shows.** **Waiting for you** lists the open requests; **Decide** opens the item on your Desk. Below it, each computer lists its tools with the version and the projects of your organization that use them: **Up to date**, **Installing**, or **Did not install** with the reason (the download failed, the checksum did not match, or the tool is not available for that computer). When a tool did not install, nothing was installed. With nothing installed yet the page says "Nothing yet. Tools are installed when a project needs them, inside the agents' private space."

How a tool gets onto the trusted list is in [TRUSTED-TOOLS.md](TRUSTED-TOOLS.md).

> **In the app:** Help, "Tools" (`/help/tools`).

### 4.2 Members, invitations and guests

On **Organization, Members** you see everybody with their role.

![The Members tab](guide/assets/org-members.jpg)

**To invite someone:** click **Invite member**, type their email, choose the role (**Member**, or **Admin** if you are the Owner) and, if you like, the projects they should start on, then **Send invitation**. They receive an email with a link that works for 7 days. Invitations are limited: 20 per organization an hour, 50 per person who invites a day and 50 waiting at once (you see a "limit" message when you reach one), and a single invitation can be resent 3 times an hour. An address on the platform's block list is refused, and inviting a platform administrator's address works like any other but sends no mail. On the **Invitations** tab you can see pending and past invitations, resend one or revoke one.

![Inviting a member](guide/assets/dlg-invite.jpg)

![The Invitations tab](guide/assets/org-invitations.jpg)

**Consent at accept.** When somebody accepts, they see what joining means for their workstations. Under **Works for** they can tick whether their own workstation may serve your organization. It is on by default when they start a new organization and off when they join as a member. A workstation only works for organizations its owner owns or has switched on under **Works for** on the Workstations page; moving an agent onto a member's workstation needs that member's consent.

**Resetting a member.** You cannot reset the password or the two-factor login of a member who also has access to another organization (a personal organization counts): you would be changing their account everywhere. Use **Email a reset link** on their row instead (3 an hour per person; the mail names your organization and needs **Confirm it's you**). For a refused two-factor reset the member recovers it themselves with **Lost your authenticator?** (9.6). Every admin reset emails the member.

**To change a role or remove a person:** use the role selector and the remove button in the Members list. When somebody is removed, their agents are handed to you and any cards those agents held go back into the queue. Anyone except the Owner can leave an organization. The Owner must hand over ownership first (**General, Transfer ownership**, which asks for your password).

**Removing a person runs an offboarding checklist.** The remove dialog lists it before you confirm, and a report shows what was done. Notification links of this organization are revoked; the organization's packs come off their workstations and the sealed copies of pack credentials are deleted; the organization's key is cleared from their workstations (rotate it if you do not trust them: a machine that is unlinked never receives the clear command); their agents and cards go to the Owner; Discovery and Boardroom sessions and organization packs they owned move to **you** (to the Owner when they left or were deactivated); private chats and private packs are kept for **30 days** and then deleted. If this was the person's last organization, they are also signed out everywhere, their workstations are unlinked and their notification devices removed; if they still belong to another organization, those stay.

**Audit log export.** **Organization, Audit log** (Owner and Admins) downloads what people did in the organization as CSV or JSON, for a date range (up to a year at a time) and optionally one person. It holds actions (decisions, changes, additions, removals, exports), not message text, and anything that looks like a secret is masked. Each export is itself recorded. Consultations (agents asking each other or Ada) appear in the export with their start and end only.

**Consultations.** The same page has a **Consultations** panel: every conversation agents had with each other or with Ada, newest first. Search by project, card (the card it is about and the asking card), agent (who asked or who answered), text or outcome; **Load more** shows the next page. A row opens the consultation's page: the question, who asked whom and why they were chosen, the limits, every turn and the outcome. Outside text (a ticket, a log) keeps its **outside text** badge. Anything that looks like a secret is masked. Nothing on it can be edited or deleted. The Owner and Admins see every consultation of the organization; a member sees one only when they are on every project it touches; anyone else gets "not found". An outcome others need goes to the ledger with a **from a consultation** link back: when the answering agent marks it with `aom consult answer|decide --share` (or Ada closes a group with `--share`), when two agents agree on the order of their cards, or when an Owner or Admin presses **Record in the ledger** on the consultation's page (it names the projects that will see the text). An automatic entry is written only for a consultation that touches one project. Before a new consultation opens, an entry that is practically the same question is shown first, so the same question is not asked twice (`aom consult ask --force` asks anyway). The daily report has a **Team consultations** section with the outcome of each consultation that ended since the last report, never the conversation, and a **Read the conversation** link.

**API keys.** **Organization, API keys** (Owner and Admins) lists the keys that let a script or tool use the public API. Only the Owner creates a key, and only after confirming it is them. A key has a required name, a list of scopes (what it may do), the projects it may reach and an expiry date (90 days by default, at most a year). The full key is shown **once**, in the create dialog: copy it then, because it can never be read again, by you or by the API. Guildwise keeps only a one-way hash and a short prefix, so a key is recognised in lists by its prefix. A key acts as its own named operator, `api-key:<name>`, shown with an **API key** badge, and never as you or the person who created it. A key can never do what only the Owner can do (owner decisions, owner-only Desk items, security approvals, managing members or other keys). **Revoke** (with a confirmation) takes effect on the next request. Revoked and expired keys stay in the list with their status. Each key shows when it was last used, and **Audit** shows its creation, revocation, expiry, refused uses and every request it made. The same entries are in the audit log export. How to use a key, with worked examples: 4.34.

**Guests** are people from other organizations who work in a project you shared. The **Guests** tab lists them and the projects they can reach (see 4.3, sharing a project).

![The Guests tab](guide/assets/org-guests.jpg)

> **In the app:** Help, "Organizations and roles" (`/help/organizations-and-roles`).

> **In the app:** watch the video "Your organization" (Help, "Organizations and roles", `/help/organizations-and-roles#members-and-invitations`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.3 Projects

**Create a project** as in chapter 3.6. A new project goes to the bottom of your priority order (see below). Everything about a project lives in its **Settings** (the gear on the Projects page).

**Put your projects in order.** The **Projects** page lists your organization's projects, most important first. When an agent looks for its next card, it takes work in this order: scheduled work first (schedules, interest scans and an on-demand **Research this**), then cards that came back to it for rework, then the **project order** (the card of the project higher up first), and then the card's own priority, how long it has waited and its dependencies. An agent's **focus** projects (4.4) are a gentle preference ahead of the order. A shift that has started is never interrupted: a more important card waits for it to end.

Owners and Admins change the order by **dragging** a project by its grip (the dotted handle on the left), or with the **Move up** and **Move down** buttons on each row. With the grip selected, the up and down arrow keys move it as well, and Home and End send it to the top or the bottom. The order saves by itself. Members and Guests see the order but cannot change it. Archived projects are not ranked, and the hidden projects behind interests never appear: interests run on their own schedule and are not ranked.

![The Projects page in priority order](guide/assets/projects-ranked.jpg)

> **Good to know:** There is no work/personal split any more. "Personal" simply means your own organization: keep personal projects in it, or in an organization of your own that you switch to. If your organization had a personal vault and personal projects from before, they were merged for you: the projects sit below your work projects in the order they had, and the personal vault's files are under `personal/` in the organization vault. The desk note you received says what happened.

![Project settings](guide/assets/project-settings.jpg)

What you will find there:

- **Repos:** the code the agents work on, with its git host, its **Main branch** and **Working branch** (4.4) and its **Project path**: the folder of the repository the app lives in (empty: the repository root). The owner can change the path with **Change**, and how the repository is reached (**Access**: the workstation default, an API token / CLI login, or an SSH key); the development environment check, the package installs and the agents' build and test commands then run from that folder. After changing it, click **Check again** under the development environment. In expert mode each repository also has **Component version rules** (4.4). The owner can also switch a repository to **PR-only review** (4.3c); a **PR-only** badge then shows next to its name. Research projects need none.
- **Reference repositories:** other repositories your agents may **read**, in card work and in chats, so they can compare code or look up how something is done elsewhere. The owner picks them under **Add a reference repository**: the repositories of the organization's other projects (organization Owners and Admins see every project's repositories, everyone else the projects they belong to, listed under **Projects**), or **any repository cloned on one of your workstations**, even one that is not in a project (listed under **On <workstation name>**; a clone without a remote shows as "no remote"). **Remove** takes one away. Nothing is added on its own: only what you pick is opened. The agents get them read-only on every workstation that has them cloned: they cannot change them, and secret files inside (`.env` files, keys, certificates) stay blocked. Every repository you do not pick stays blocked, and so does everything else on the workstation, including this platform's own code.
- **MCP servers:** external tools such as Jira or Confluence for your agents, taken from the **Claude Code plugins** installed and enabled on your workstation (the runner reports them; nothing secret is sent). Only the **organization Owner** can grant a server to a project, under **Grant an MCP server**; **Remove** takes it away; everyone on the project can read the list. Two things are needed before an agent can use a server: the grant here **and** the server in the agent's tool permissions, either through a custom role (Organization, Roles, "What it may do", "External tools") or, for any hired agent including the built-in roles, the **External tools (MCP)** switches on its card on the Agents page (see "External tools (MCP)" under the Agents page; only the Owner can switch them on). Agents then work with the access your signed-in plugin has, so a server whose tools can write, send or delete lets an agent change data in that service as you. Each server carries a warning (judged from its tool names when they are known, otherwise a general one): prefer read-only use and grant such servers only to roles you trust with it. The tools an agent called are listed on the card under **External tools used**. The DevOps engineer is not affected. Claude.ai connectors and servers you added by hand are not offered yet.
- **Code map for agents:** the status of the project's code map, and **Index again** (4.3a).
- **Architect:** whether new cards are investigated and designed before they are built (off by default), whether the latest main branch is merged first (on by default) and where the architect's reports go (4.20).
- **Commit as:** the name and e-mail every commit of the project carries, so the work reads as yours. Read-only work (planning, reviews) never needs one. Leave it empty to use the repository's own git setting, then your workstation's global one. The page shows which one each workstation uses; with none set, nothing is committed and the desk says so. Agents never commit under their own names.
- **Sign off commits (DCO):** a switch in the same panel, off by default. When it is on, every new commit made in the project's repositories ends with exactly one line `Signed-off-by: <name> <e-mail>`, with the same name and e-mail as the commit's author: the app's bot user, or the **Commit as** identity. It covers agent work, merges, rebases, syncs of main, release, docs-prep and submodule-pin commits, saved work and the first commit of a new repository. It is needed for repositories that check the Developer Certificate of Origin on pull requests (for example a DCO workflow that fails a pull request when a commit has no sign-off). Each repository in the repository list of the project settings has its own **Sign off commits (DCO)** choice: **Inherit** (the default, follow the project switch), **On** or **Off**; the repository's choice wins over the project's, and the row shows the value in effect. When a repository asks for a sign-off (the workstation found a DCO workflow, `.github/dco.yml` or a similar rule) and the value in effect is off, the row suggests turning it on. The project Owner and organization Owners and Admins change it. Turning it on does not change commits that already exist. With the switch off, commits are exactly as before; the only sign-offs then are the ones releases already added on their own for a repository that asks for a DCO (4.28).
- **Post as an app:** when the project posts to a GitHub repository as a GitHub App (3.4b), everything the work does on that repository is the app's bot user, not you: commits (agent work, merges, rebases, syncs of main, release and submodule-pin commits, the first commit of a new repository) carry `<app>[bot]` as author and committer, and pushes, fetches, pull requests, review comments and release calls use the app's short-lived token. The workstation asks for a fresh token before each push or GitHub call, so a shift that runs for hours never needs you to sign in again. A repository the app does not cover keeps the Commit as identity and your own login. When the app cannot get a token (uninstalled, suspended, key revoked), the step stops with the app's name and the reason, and nothing is pushed under another name. The repository's remote must use https: an `ssh` remote stops the shift before anything is committed and says so. If branch protection refuses a push, the card names the rule and what the bot needs (a bypass on the ruleset, or Contents write). The same holds for the DevOps engineer: when a project has an app selected, its repository tidying, fetches, pushes and the git and GitHub work it does for a card run as the app too, and a request it cannot run as the app fails with the reason instead of falling back to your login.

![The Commit as panel in the project settings](guide/assets/commit-as.jpg)
- **How finished work lands:** **Commit and push to the working branch** (the default; no pull request) or **Pull request I approve** (4.4).
- **Team:** who works in the project (see below).
- **Merging:** the setting **Merge large changes without my approval** (off by default). Read chapter 4.12 before turning it on.
- **Simultaneous shifts:** an optional cap on how many shifts may run at once in this project.
- **Workflows:** which workflows the project runs and your own steps in them (4.7).
- **Claude account:** a second Claude subscription for the project (4.24a).
- **Owner approval after the review:** two switches, *High-risk cards* and *Large cards* (both on by default), and *Every card* (4.26).
- **Review settings** (project Owner only): the **size budget**, the **unit** it is measured in (*changed lines*, added plus removed, or *changed files*) and the **path-to-risk map**, which gives paths a class of low, medium or high. A folder such as `apps/server/src/auth` covers everything under it, and `*` and `**` work as in .gitignore. Nothing is set by default. Until a value is set, the checks that need it stay inactive and say what is missing, for example *inactive: no size budget set*. The highest class of any path a change touches wins. A declared class can raise it but never lower it.
- **Design gate:** off by default. When it is on, every card stops after Investigate & design until you approve its design. High-risk designs always stop there.
- **Manual QA before done:** whether a finalized card waits for a person's test (4.12).
- **Testing and decisions:** testing without an environment (4.5), keeping the project's decisions at project level, and **Full test run after each card** (4.26).
- **Pull request branch prefix** and **Remove finished card branches:** how a pull request branch is named and whether finished branches are tidied up (4.4).
- **Budget** (4.6), **Phases** (4.10), **Environments** (4.27), **Stage** (4.13) and **Archive** (4.14). The page has jump chips at the top for Basics, Stage, Workflows, Repos, Phases, Environments, Reference repos, Merging, Review settings, Budget, Team and Archive.

**Who answers a card's questions.** By default only the card's creator answers them. On the card page you can let any project member answer (**Who answers its questions**).

**Project types.** A **code** project follows Spec, Build, Review, Test and Finalize. A **research** project follows Question, Research, Fact check and Publish and writes its results as notes into the project's vault folder. Your organization can also design its own workflows (4.7).

**Adding people to a project.** Only Owners and Admins add people. Add an organization member under **Team** in the project settings. They get access at once. To share with somebody from another organization (a guest), type the email of an existing account in **Invite by email** and click **Send invitation**. They accept in the **Project invitations** inbox on their Projects page, and they only ever see this project. There are no guests without an organization. Someone with no account must be invited as a Member of your organization instead.

> **Watch out:** removing a person from their last project hands their agents back to you (they need a new home on one of your workstations). Cards those agents held go back into the queue.

**Vaults.** A vault is a folder of notes. Most are git repositories that sync to your workstations; a project's vault can also be a local folder (see "Project vaults and the code map" below). Agents read it (never write it directly) in card work, chats, questions and the BA's tasks. There are two kinds: the **organization vault** (your organization's knowledge, including your interests under `interests/`, shared among Owners and Admins) and a **project vault** (shared with the project's members). Agents read a project's git vault first, then the organization vault, then the project's local folder. Register git vaults under **Vaults** in the sidebar. The address must not contain a password or token. Use an SSH key or a credential helper on the workstation instead.

![Vaults](guide/assets/vaults.jpg)

> **In the app:** Help, "Projects" (`/help/projects`) and "Ledger and vaults" (`/help/ledger-and-vaults`).

> **In the app:** watch the video "Projects and their settings" (Help, "Projects", `/help/projects#ranking`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.3a Project vaults and the code map

**Every project has a vault.** It is created with the project. A vault is one of two kinds of storage:

- **Git (recommended).** A git repository. The vault sync commits and pushes it, so a copy lives on your git host.
- **Local folder.** A folder on the Owner's primary workstation (the first one you paired). Nothing syncs it and it has no
  other copy. The Vaults page says so. Back it up yourself: copy it to a second disk or a private repository on a schedule.
  A folder inside OneDrive, iCloud, Dropbox or Google Drive is only as safe as that sync tool.

To move a local vault to git, register a git repository for the project. The folder is kept (renamed, not deleted) and the
repository is cloned in its place. If the Owner has no workstation yet, the vault is created when the first one connects.

> **Good to know:** Guildwise uses the git vault for knowledge first, then the organization vault, then the local folder.

**The code map.** Each project can have a map of its code and docs (a project graph). A workstation that holds the
repository builds it, and it is kept in the project vault under `graph/`. Agents use it to find where a thing is and what
touches it, so they read fewer files. A card's brief gets a short "Graph context" section when the map knows the card's
areas, and agents can ask the map with `aom graph` (where is it, what calls it, what does a change reach).

The map is built when a workstation that holds the repository connects and the project has no map yet, after each merge, and when you press **Index again**
in project settings (under **Code map for agents**). The panel shows, per repository, one of: *not indexed yet*,
*indexing*, *indexed* (with the number of nodes and links, the modules, the commit and the time) or *could not index*. A
failure names its cause: no workstation holds a clone, the vault is not reachable from the workstation, the working branch
has no commit yet, the model usage limit was reached (it is tried again), or the indexer stopped (see the workstation's log).
Building the map uses no model, so it costs no tokens.

> **Trust:** Your code and its code map stay on your workstation and in your project vault. They never go to Guildwise HQ.
> The server keeps only the status shown in the panel (counts, the commit, the time) and the work it already tracks (cards,
> decisions, merges). Nothing derived from your code, not even a module name, is sent.

To measure whether the map saves tokens, one card in five runs without it for four weeks after a project's first index. See
"Code map: what it saved" under 4.6.

> **In the app:** watch the video "Vaults" (Help, "Ledger and vaults", `/help/ledger-and-vaults#vaults`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.3b The project backlog

Every project has a **Backlog** tab next to its **Board**. It is your list of wanted work that is **not in development yet**: nothing on the backlog is worked on by an agent, becomes a card, appears on the board or creates a desk item until you send it to the BA.

![The backlog of a project](guide/assets/backlog.jpg)

**Add and edit.** Type a title in the quick-add field and press **Enter** (or **Add**, which is there for touch screens). The item is **Open**, priority **Normal**, with no tags, not starred, and its source is you. **Edit** opens the title, description (what you want), priority (Critical, High, Normal, Low) and tags. The **star** marks an item to look at soon. **Drop** sets the item to **Dropped**. Done is set only by sending; reopening a dropped item is not possible. Only **Owners and Admins** of the organization manage the backlog (add, edit, star, drop, send); every member of the project, guests included, can read it.

**Find things.** Search looks in the title, description and tags. Filter by tag, priority, flagged, source (you or an agent) and status; the filters combine. The list shows **Open** items only until the status filter includes Done or Dropped. Sort by priority (Critical first, newest first within a priority) or by **Newest** (newest first). Items an agent suggested show the agent's name and the card it was working on.

**Send to BA.** **Send to BA** on an Open item starts a normal BA intake for the project from its title and description, exactly as if you had started it yourself. The priority maps to the card's priority (Critical 1, High 3, Normal 5, Low 8), and the priority and the tags are written at the end of the card's context. The new card goes on the board. When it exists, the item becomes **Done**, links to the card (find it with the **Done** status filter) and leaves the default list. If the intake cannot be created (for example no BA is hired, or the project is archived) the item stays Open and you see the error. Select several items and use **Send {n} to the BA** (for example "Send 3 to the BA") to send them in one go: each becomes its own card; the ones that fail stay Open and are named.

**Linked to a card.** When the BA creates or edits a draft card through intake, the draft can name open backlog items of the same project that the card will close (`backlogItemIds`; `removeBacklogItemIds` removes a link on update). Linking the same item twice does nothing. If any id is unknown, closed or from another project, the whole request fails with an error and nothing is linked (on create, the card is not created either). A linked item shows **Closes with** and the card reference on the Backlog page, and the card's detail shows a **Backlog items** list. When the card finishes (done), each linked item that is still Open is **Dropped** automatically; the history names the card ("Dropped when GWP-12 finished"). If the card is cancelled, its items are unlinked and stay Open. When a linked card is split, every child card carries the same links, and an item drops only after all its non-cancelled cards have finished. An item you dropped by hand earlier is left alone.

**Suggestions from agents.** An agent that finds a follow-up outside its card can add it to the backlog (`aom backlog suggest`) instead of putting it on the board. The agent and its card are recorded by the server. An agent can only add (at most 5 per shift); it cannot edit, star, drop or send. Suggestions create no desk item; the CEO's **daily report** lists the new ones since the previous report under **New backlog suggestions from agents** (project, title, priority, agent, card) and leaves the section out when there are none.

**Through the CEO.** In the CEO chat you can say "add X to the backlog of project P" or "send the flagged ui items to the BA". The CEO uses `aom ceo backlog add | list | update | send`: `add` needs a project and a title (optional description, priority, tags, flag); `list` filters by project, tag, priority, flagged and status (default Open) with an optional text search; `update` changes the title, description, priority, tags or flag of one item by id, or drops it; `send` sends one item by id or all Open items that match the filters (at least one filter is required, at most 25 at once) and prints the card or the reason for each item. The web page and the CEO work on the same data and follow the same rules.

> **In the app:** Help, "Board and cards" (`/help/board-and-cards`), section "The project backlog".

> **In the app:** watch the video "The project backlog" (Help, "Board and cards", `/help/board-and-cards#backlog`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.3c PR-only repositories

A repository can be reviewed instead of built: its open pull requests are recorded for review, and no card is started for them.

- **Switching it on or off:** in **Project settings**, **Repos**, tick **PR-only review** under the repository. Only the project owner can change it; other members see the switch but cannot change it. It is off unless the owner turns it on, and the owner can turn it off again at any time. A **PR-only** badge next to the repository name shows which repositories are reviewed this way.
- **Which pull requests are recorded:** about every 5 minutes, a workstation that has a clone of the repository lists its open pull requests with your own git login on that workstation. Each pull request opened after you turned PR-only on is recorded as **not reviewed**. Pull requests opened before that are not picked up. Pull requests that cards open (cards whose completion is *Open a pull request*) are recorded too. Their review is an advisory second opinion, posted as a comment, next to the card's own Review stage, which it never changes. The review reads that card's acceptance criteria. Card pull requests are not part of a size stack and are never sent back as Needs split.
- **On a repository the board also builds:** PR-only review can be switched on for a repository the board also builds. Cards keep being built as before; only the open pull requests are recorded and reviewed.
- **What you see:** under the switch, the number of pull requests waiting for review and the time of the last check, or why nothing could be read (no workstation has a clone, the runner needs an update, the git host is not supported yet, the workstation is not signed in to the git host, or the list could not be read).
- **Git hosts:** this works for GitHub for now.
- **Reviewer token:** reviews need a comment-only reviewer token on a workstation that has the clone (DevOps sets it with `guildwise-runner reviewer-token set`). Until one is set, the repository shows **Reviewer token missing** under the switch and no review runs; the token itself is never entered in the browser or stored on the server.
- **Reviews:** see "PR-only reviews" below. The **Pull requests** tab of the project shows each pull request and what happened to its review.
- **Turning it off** stops new pull requests being recorded or queued for review. When you turn it on again, only pull requests opened from then on are picked up.

#### PR-only reviews

Once a PR-only repository has a reviewer token (see above), each recorded pull request gets one automatic review.

- **Who reviews:** a reviewer run on a workstation that has the clone and the token. It uses the Sonnet model and reads a read-only copy of the pull request; it cannot change the repository.
- **Time limit:** a run stops after 10 minutes.
- **When comments appear:** only when the run has finished. The findings are posted together as one review, so you never see half a review.
- **Reviewed:** the pull request shows **Reviewed** with the time, the reviewer, how long the run took and how many comments were posted, with a link to the review on GitHub.
- **How many findings are posted:** at most one finding per 100 changed lines (added plus removed), rounded up: at least 1, at most 5. Findings are ordered by severity (high, medium, low), then by the reviewer's own order. Findings past the limit are not posted to the pull request and are not thrown away: on the **Pull requests** tab the pull request shows **Posted X of Y findings**, and **Show N held-back findings** opens them.
- **Marking findings (useful or noise):** on the **Pull requests** tab, **Show N posted findings** lists what the reviewer posted. The project owner marks each one **Useful** or **Noise** with one tap. Until you mark a finding you do not see which reviewer or model produced it, and neither the pull request comment nor the tab says so (the tab shows the reviewer once every posted finding of that pull request is marked), so your mark is not influenced by who wrote it. You can change a mark with **Change**. Held-back findings are not marked. **Reviewer precision** (open it at the top of the tab) is useful findings divided by posted findings, per reviewer, for this project. Unmarked findings count as posted, so mark them all for a true figure. The marks are also the input to the 20-PR replay that sets the precision target.
- **Not reviewed:** if the run times out or fails, nothing is posted and the pull request stays **Not reviewed**. The **Pull requests** tab says which it was, and shows the error when there is one. A timed-out or failed review is not retried by itself and sends nothing back to anyone; it is only run again by hand.
- **Daily cap and queue:** at most 20 pull requests per project are reviewed automatically each day (the owner changes the number under **Daily automatic reviews** in Project settings, 1 to 100). One pull request counts once, however many automatic runs it had that day; a run that timed out or failed still counts. A day is midnight to midnight in the organization Owner's time zone (UTC when none is set). Pull requests past the limit stay **Not reviewed** and wait in the **Queue** on the **Pull requests** tab, which also shows today's count as **n/20**. The next day the queue is reviewed oldest first by the day the pull request was opened; on the same day the smaller pull request (fewer changed lines) goes first, and one of unknown size goes last. A pull request that cannot run (no reviewer token, the runner needs an update, no workstation online) is shown as **Blocked** and does not use a slot. **Review now** (see the next point) starts a review at once, past the limit; it is not counted and adds to your spend.
- **Reviewing a pull request by hand:** the project Owner, and an organization Owner or Admin (the people who set the daily limit), see **Review now** or **Re-run review** on an open, **Not reviewed** pull request: in the Queue for a waiting one, and on the pull request itself after a failed or a timed-out run. After a timeout the button says **Re-run review** and the new run is recorded as a re-run of the one that timed out; the pull request then says **Re-run of the run that timed out at** the time that run started. A review started by hand starts at once, even when today's automatic reviews are used up, shows as **Started by hand** and is not counted toward the limit. It is extra spend you choose. The result follows the run: comments posted and **Reviewed**, or **Not reviewed** again after a timeout or a failure; nothing is retried by itself. A start can be refused when a review of that pull request is already running, when no reviewer workstation is ready (token, runner version, offline), or when the page is out of date (refresh and try again). Members who are not owners see no button.
- **Where to look:** **Pull requests** next to **Board** and **Backlog** in the project. It appears when a repository of the project is PR-only.

##### Second reviewer (Opus)

A second, deeper reviewer (Opus) can review each pull request together with the first one (Sonnet).

- **Switch on:** in **Project settings**, **Second reviewer (Opus)**. Only the project owner changes it. It stays off, and the switch cannot be turned on, until a 20-PR replay in which both reviewers reviewed pull requests has finished (see the next section). Switching it off is always possible; a review that is already running keeps its reviewers.
- **Both run at the same time**, each with its own 10-minute limit, on the same workstation. That workstation's runner must be up to date; if it is not, the pull request waits as blocked and is never reviewed by one reviewer instead.
- **One combined review:** when both runs are done, their findings are combined and posted as one review. The same issue found by both (same file and the same line, or lines a few apart with a similar title) is posted once. The findings limit (1 per 100 changed lines, at most 5) applies to the combined list, and the review text is a short neutral line, so neither reviewer shows.
- **If either run times out or fails:** nothing is posted by either reviewer, the pull request stays **Not reviewed** and shows which run failed. It is not tried again by itself; you can review it by hand. If the two runs looked at different commits (the pull request changed meanwhile), the review is tried again with a new pair, up to 3 times.
- **The daily limit:** a pair counts as one of the automatic reviews of the day. Switching Opus on roughly doubles the model spend per reviewed pull request, while the daily limit stays the same.
- **Marks and precision:** a finding that both reviewers found counts for both reviewers' precision, once each. Reviewers are shown only after you have marked every posted finding.
- **By hand:** a review you start by hand uses both reviewers while the switch is on.

##### Review settings per repository

In **Project settings**, under **Daily automatic reviews**, the panel **Review settings per repository** lets the project owner tune the review of each PR-only repository. Other members see the values but cannot change them. A repository without settings shows "Not set: this repository is reviewed as before" and is reviewed exactly as described above; **Reset** returns a repository to that state.

- **Triggers and branches:** which events start a review (pull request opened or updated, merge into a branch, on a schedule, by hand), which target branches of pull requests are reviewed (the main branch, any branch, or a list of names) and which branch's merges are reviewed. These are stored for the review workflow; until it uses them, PR-only repositories keep being reviewed as described above.
- **Finding kinds:** which kinds are posted (defect, criteria, scope, bloat, test; all on by default) and a cap per kind (0 to 5; empty uses the default). A turned-off kind is never posted and is left out of the summary's **Checked** line and its counts; its findings are kept as held back. A cap replaces the kind's default limit (defects: 1 per 100 changed lines; other kinds: 2), but a review never posts more than 1 finding per 100 changed lines of one kind, up to 5.
- **Model and effort:** the model and effort of the first reviewer (default: Sonnet with the model's own effort). The effort list follows the model; a model without effort levels hides it. A workstation whose runner is not up to date still reviews, with the model's default effort.
- **Refused values:** an unknown kind, a negative cap or one above 5, an unknown model or an effort the model does not offer are refused with a message naming the field, for example `capPerKind.bloat: the cap cannot be negative`.

What stays at the project level:

| Setting | Level | Rule |
|---|---|---|
| Daily automatic reviews | project | Unchanged; counts automatic reviews across all repositories of the project. |
| Second reviewer (Opus) | project | Unchanged; a repository's model and effort apply to the first reviewer only. |
| Model, effort | repository | Override the first reviewer; not set = Sonnet with the model's default effort. |
| Posted kinds, cap per kind | repository | As above; not set = today's limits. |
| Triggers, branches | repository | Read by the review workflow; not set = every open pull request, any target branch. |

**REVIEW.md house rules.** When the reviewed repository has a `REVIEW.md` at its root, the reviewer reads it as house rules for the review: from the head of the pull request, or from the base branch when the head has none. The summary's **Checked** line then ends with "house rules from REVIEW.md", noting when it came from the base branch, was shortened, or is edited by the change itself. Only the first 16 KB is used; a longer file is cut at a line end with a note saying so. A missing REVIEW.md is not an error. The file only guides what the reviewer reports and how: it cannot make a review approve or block anything, change which kinds are posted or how many, turn off the redaction of secrets, or make the reviewer leave out a finding about security, data, money, sign-in, concurrency, migrations or large deletions.

#### Size check and needs split

- **What it checks:** the size of each recorded pull request against the project's **size budget**, in the project's **size unit** (changed lines or changed files). It is inactive until both are set in Project settings, and the pull request shows **Size check inactive: no size budget set** until then.
- **Stacked pull requests are one:** a pull request whose base branch is the branch of another open pull request is stacked on it. A stack is measured together: each pull request counts only its own changes and the sizes are added up. Pull requests that cards open are not part of a stack.
- **Over the budget means Needs split:** the pull request, and every pull request in its stack, shows **Needs split**. It is not reviewed, and a comment review on each pull request asks the author to split it (the page shows **Author notified**, or why not). The author is told on the pull request itself, so it reaches them whether or not they use GuildWise. No decision is needed from you and nothing is added to your Desk. Equal to the budget is within it.
- **Back within the budget:** when the pull request (or the stack) is within the budget again, for example after the author splits it, it goes back to **Not reviewed** and is reviewed as usual.
- **A timeout alone never sends a pull request back:** when a review times out, the size check decides. Over the budget: **Needs split**. Within the budget, after the first timeout: it stays **Not reviewed** and nothing else happens.
- **Timed out twice:** when your **Re-run review** times out again and the pull request is within the budget (or the size check is inactive), it stays **Not reviewed**, you get a **timed out twice** item on your Desk, and the pull request says **Timed out twice**. You decide: re-run the review, or leave it. If you do nothing for 2 working days you get one reminder; nothing changes by itself. Re-running, or closing the Desk item, ends the wait. If it is over the budget when the second timeout happens, it goes to **Needs split** straight away.

#### Size exceptions

- **Johnny asks, with a reason:** for a pull request that is over the budget and has been sent back (**Needs split**), Johnny (the CEO agent) can ask you to let it stay as one pull request. A request without a reason of at least 20 characters is refused. Johnny keeps its own audit note apart; the reason you read is the one he gives you.
- **You decide on the Desk:** the item shows the reason, the size against the budget (for example *1,240 of 800 changed lines, 155%*), a link to the pull request, and **Approve** or **Reject** with an optional note. There is no Dismiss and no Snooze. The pull request shows **Size exception pending**.
- **Approved:** the pull request is an approved exception. It is reviewed as usual and the size check lets it pass up to the approved size. If it grows past that size, the exception no longer covers it and it goes to **Needs split** like any other.
- **Rejected:** the pull request goes back to **Needs split** and its author is told on the pull request.
- **No answer lapses it:** if you do not answer within **2 working days** (Monday to Friday in your time zone, the same days as the other reminders), the request lapses, the pull request goes to **Needs split**, and the author is told. **You are not reminded**, and Johnny cannot approve it.
- **History:** the **Size exceptions** list on the Pull requests page keeps every request with its reason and outcome (approved, rejected, lapsed, withdrawn when the pull request closed), so you can review what you accepted.

#### 20-PR replay and ending the rollout

Before the second, deeper reviewer (Opus) reviews live pull requests, you measure both reviewers offline. On the **Pull requests** tab choose **20-PR replay**, pick a PR-only repository and select **Start replay**. The 20 most recently merged pull requests are taken (pull requests from cards are left out; the repository needs at least 20), and your workstation reviews each one with Sonnet and with Opus: 40 reviews, each with the usual 10-minute limit, one after the other, after any live reviews. **Nothing is posted** to the pull requests and no reviewer token is needed.

When all reviews are done, mark each finding **Useful** or **Noise**, one at a time. Findings over the findings cap are held back, as on live pull requests: you can open them, but they are not marked or counted. You do not see which reviewer wrote a finding until every finding is marked. The time each finding takes you to mark is recorded (at most 10 minutes per finding, so breaks do not count).

When the last finding is marked the replay is finished and shows, per reviewer, the precision (useful ÷ findings that would have been posted) and your marking time: in total, per pull request, and as an estimate in hours per week. Use these figures to type your **targets** for reviewer precision and baseline review effort (hours per week), and select **Save**. The fields start empty: the targets are yours, not computed. Saving the targets ends the rollout. You can change the targets later.


### 4.3d Hard size check on pull requests

The hard size check puts a status named `size-budget` on every open pull request of the project's GitHub repositories, as soon as the project has a size budget and a size unit. Make that status required on the branch and GitHub will not merge an over-budget pull request. It is separate from PR-only review: it covers every open pull request, including the ones your cards open.

- **What the status says:** the size, the budget and the unit, every time.
  - Over the budget: failed, "Over budget: 700 changed lines, budget 600 changed lines".
  - Within the budget: passed, "Within budget: 420 changed lines, budget 600 changed lines".
  - Over the budget with an approved size exception: passed, "Passed by owner exception: 700 changed lines, budget 600 changed lines".
  - Not measured yet: pending, "Size not measured yet".
- **Stacked pull requests are one:** a pull request whose base branch is the branch of another open pull request is measured together with it, each counting its own changes. When the stack is over the budget in total, every pull request in it fails, with the same numbers and the stack in the message, for example "(stack #12 #13)".
- **No budget, no check:** a project without a size budget and unit posts nothing, so nothing fails or blocks.
- **How fresh it is:** the status follows the pull request within about 5 minutes of a push, and at once after you save new review settings or answer a size exception.

**Owner setup, in this order:**

1. Set the **size budget** and **size unit** in **Project settings**, **Review settings**. The line "Hard size check" under them tells you whether the status is being posted and, if not, why.
2. On GitHub, create a fine-grained personal access token: **Resource owner** is the owner of the repositories, **Repository access** is only the project's repositories, **Repository permissions** is **Commit statuses: Read and write** and nothing else. Write down its expiry date.
3. On a workstation that has the clone, run `guildwise-runner status-token github` (add `--host <host>` for GitHub Enterprise Server). The token is read from a hidden prompt, kept encrypted on that workstation and never sent to the server. `--status` shows which hosts have one and `--remove` deletes it. This is not your git login and not the reviewer token.
4. Wait until an open pull request shows the `size-budget` status (about 5 minutes at most).
5. On GitHub, open **Settings**, **Rules**, **Rulesets** (or the branch protection rule) for the working branch, turn on **Require status checks to pass** and add `size-budget`. GuildWise never changes branch protection for you.
6. Recommended: under **Settings**, **Actions**, **General**, set **Workflow permissions** to **Read repository contents**, so a workflow cannot write the same status.

**Once it is required:**

- Cards of that repository land as pull requests and get the status too. A card pull request that is over the budget has to be split.
- An over-budget pull request cannot be merged until it is split, or until you approve a size exception for it (see "Size exceptions"). Exceptions are available for reviewed (PR-only) pull requests, and an approval holds up to the approved size: a pull request that grows past it fails again.
- If no workstation with the clone and the token is online, GitHub shows the status as "Expected" and the pull request waits. This fails closed on purpose.
- When the token expires, no new status is posted. Create a new token and run the command again.

**Removing the budget:** pull requests of a repository that had the check get a passing "Size check inactive: no size budget set" status, so a rule you forgot to remove does not block merging. Remove the required status on GitHub as well.

### 4.4 Agents, hiring and allow-lists

Agents belong to the organization, not to a single project. For each agent you decide where it may work: its **allow-list**. The agent is only offered cards from those projects.

![The Agents page](guide/assets/hr.jpg)

**Crews.** **Hire a crew** hires a whole preset team in one call: **Solo builder** (3 agents, runs 1 at once), **Product crew** (5 agents, runs 3 at once) or **Full crew** (7 agents, runs 5 at once). Each agent gets its role's own default model, the crew's computer is yours (connected first), and the agents may work on the project you picked only (Owners and Admins can pick **Any project**). A Member can hire a crew for a project they are on, with the same rights as hiring one agent; every agent goes through the same checks as a single hire, including the sandbox check (an unsandboxed computer asks for your confirmation once for the whole crew). If one agent cannot be hired, none is, and the message names the agent and the reason. **Your AI plan** counts the agents your AI sign-ins run at once (a Claude plan 3, an API key 4, ChatGPT and Gemini 2 each, added across accounts) from what your computers already report; the server never reads or stores the sign-in and never asks a model. When the crew wants more than that, you see **More than your plan runs at once**: the crew still works, its agents take turns. When a plan cannot be sized the card says **Not known yet** and no warning is shown. Your CEO hires a crew with `aom ceo act hire-crew --crew solo|product|full --projects KEY` (4.22), under the same hiring limits as `hire`, counting the whole crew.

**Hiring** one agent works as described in 3.5. Hiring has a few more options:

- **Where may this agent work?** **Any project** (Owners and Admins only) or **Selected projects**, ticked one by one. Hiring needs at least one project (or **Any project**): an empty list is refused. Later, when you remove the last project of an agent in its **Projects** dialog, the agent is **benched**: it takes no work until you give it projects again. A star next to a project means *preferred*: when two cards are waiting, the agent takes the starred project's card first.
- **Seniority** decides who may review large changes and who handles harder work.
- **Effort and Model:** how hard the agent thinks. Higher costs more.
- **Skills:** extra know-how, such as "Playwright" or "database migrations".

**Changing an agent.** On the agent's card use **Projects** (the allow-list), **Change model**, **Change role**, **Pause** (and **Resume**) and **Fire**. A paused agent takes no new work; the card says "Paused" or "Paused by the CEO". An agent that lost its home (for example when its owner left) shows **needs rehome**: press **Re-home** to give it to someone. Owners and Admins can also press **Move to workstation** on any agent (on the Agents page, or in the agent's card on the Org chart), and the manager who hired an agent can move it too. The agent moves to another workstation of the organization, for example when its computer is offline or was unpaired; it keeps its name, history, projects, runtime and model, and the dialog says so when the new workstation lacks its runtime. A move is refused while the agent is in a running shift: wait until it ends or stop it. Claims the agent still holds without a shift go back to the queue as part of the move. A DevOps engineer can only be moved by an Owner or Admin, only off an unpaired workstation, and only to a workstation that has no DevOps engineer (one DevOps engineer per workstation); the dialog warns before you confirm. A card that was pinned to the old workstation stays there until an agent on that workstation (or **Re-home** on the card) picks it up. **Move all agents.** When a workstation is offline or removed, an Owner or Admin presses **Move all agents from this workstation** (Workstations and Agents pages). A hiring manager gets the same button for an offline or removed workstation and moves only the agents they hired. The dialog previews who **Will move** and who is **Blocked** and why (in a running shift, one DevOps engineer per workstation, workstation limit reached, runtime missing on the target, the CEO moves on the CEO page), then lists who moved; a blocked agent has its own **Move** button. Your CEO can do the same for you (`aom ceo act move-agents-off`, 4.22). An agent marked **needs rehome** can be re-homed even if its old shift was never ended. A small button on the face re-rolls it. Firing releases the cards the agent holds back to the queue with the last handoff, deletes the agent's private sandbox, and retires the name. The agent's history stays in the records. A fired name is never reused.

![Changing an agent's allowed projects](guide/assets/dlg-allowlist.jpg)

**Agents follow their role.** An agent always works with the current version of its role: when a role gets a new version (a built-in update, or a custom role you approve), the agents in that role pick up its new permissions and instructions. What you changed on one agent yourself (extra blocked commands, narrowed tools, external tools) stays. The card shows "Follows role Builder v4" and lists those changes of its own.

**Describe the agent you need.** **Agents > Describe the agent you need** turns one sentence into a drafted role. The Analyst writes the draft on your own workstation (about a minute; its cost is booked like a chat): name, purpose, instructions, tools, a suggested model, and skills and playbooks that exist in your registry. You edit all of it in a review step; **What it may do** is clamped to what you may grant (an Owner or Admin: read, edit, shell and web; anyone else: read only, with a note of what was left out). **Continue to hire** opens the normal hire dialog with the draft as a new chat-only role (it works in chats, sessions and mentions, not on the board). Nothing is hired until you press **Hire**; suggested playbooks you can run are granted to the new agent at that point.

**Mentioning an agent in a card.** In a card's thread type **@** and pick an agent (**@una what is left to test?**). The agent runs a small chat turn about the card on its own workstation and posts the answer as a reply in the thread. When an Owner or Admin mentions it, a Claude Code agent whose role can edit or run commands may do so in the card's working folder, within what that person may grant (never the web, a browser or other tools; it does not push, merge or delegate); when anyone else mentions it, it only reads. It works only while the card is free: with a shift holding the card, another agent already working on it from a comment, or a runner older than 0.1.60, it reads and answers, and says why. A card with a mention at work is not picked up until the mention is done (30 minutes at most). Its cost is booked to the card, so the project budget and the provider cap apply. Owners and Admins can mention any agent allowed on the project; other project members only agents whose manager switched on **Project members may mention this agent** (**Who may mention it** on the agent's card; off by default). A mention is refused, with a note in the thread, when the agent's workstation is offline, the project is paused or over its budget, another agent is still answering on that card, or you reached the limit of 5 per card and 20 in all per hour.

**External tools (MCP).** Each agent card has an **External tools (MCP)** section: one switch per plugin MCP server your workstations report, with a plain-language note and the same warning as in the project settings (a server that can write, send or delete lets the agent change data in that service as you; prefer read-only use). This is how a built-in agent such as the business analyst, the builder or the architect gets Jira or Confluence, since built-in roles have no external tools of their own. Everyone who can see the agent reads the switches; only the **organization Owner** can change them (Administrators and the hiring manager get a clear refusal, but may still switch a server off). The server must **also** be granted to the project (project settings, MCP servers), otherwise the agent cannot use it. The DevOps engineer has no such section and cannot be given external tools.

**Each agent card also shows** what the agent costs this month and in total, how many cards it finished, its bounce rate (how often review sent its work back) and its current work.

**Recommendations.** The Agents page suggests changes based on how the team performs: a different model, hiring another reviewer, or a standing order. You can apply them in one click, or **Dismiss** one, or **Dismiss all (N)**.

![Recommendations on the Agents page](guide/assets/hr-recs.jpg)

**Safety.** Agents run inside a sandbox on the workstation, so they cannot read your whole disk. The DevOps engineer is the exception: it works as you (below). Some computers cannot offer a sandbox (for example plain Windows). The app then shows an amber warning on the workstation, on each affected agent and in the Hire form, and hiring onto that machine needs an explicit confirmation. Prefer a workstation with a sandbox (Linux, macOS, or Windows with WSL2). A Windows PC that cannot run WSL2 at all (no administrator rights, or virtualization switched off) can still do **office work only**: business agents that write, research and answer on an AI API key, with no access to files or tools on the PC and no shell. The Workstations page marks it **Office work only** with the reason; code projects, repositories and code roles are not available there, and the app explains what is needed instead of failing. The API key stays on the PC. Run setup again once the Linux feature works and the same workstation becomes a full one (see Help, Installer troubleshooting, "Office work only").

![The unsandboxed warning when hiring](guide/assets/dlg-hire-unsandboxed.jpg)

**The DevOps engineer.** Each workstation has one, free of charge. It installs tools, starts containers, pulls and pushes vault changes and keeps repositories tidy (next section). You can only reset it, never fire it, and only change its model and effort.

**Ask DevOps from where you work.** Choose **Ask DevOps...** in the command palette, or use the button on a card, a desk item or the workstation. The page, project, card or error you were looking at is attached (remove what you do not want to share) and the right workstation's engineer is chosen for you when it is obvious. The dialog says "DevOps works through <CEO name> now": press **Ask <CEO name>** and your CEO chat opens with the question filled in; the CEO hands it to DevOps and tells you the result (4.22). The DevOps engineer works as you on your machine and is not sandboxed, in a chat as in a shift: a command, a Docker build or a deploy you ask for runs right away. The tick boxes on the workstation (install, Docker, sudo, paths) are instructions and limits for the automatic tool setup, not a physical barrier. On a team member's workstation an approval needs an Owner or Admin and the machine's user (one person can be both).

**Questions and approvals from DevOps.** The DevOps engineer asks for **approval** (`aom devops-approval`) only for something destructive or outside its granted access. A plain question (which branch, which option, what is missing) is asked with `aom devops-question` and is an ordinary question: it goes to a senior agent or the BA, then the CEO, and reaches your desk only when nobody before you can answer; the request carries on with the answer. When the card's project does not require your approval for merges ("Merge large changes without my approval" is on and the owner approval policy is not "always"), the DevOps engineer resolves merge conflicts in the card's own worktree without asking, and the server approves such a request by itself ("Auto-approved: the project does not require approval for merges"); deleting branches, force-pushing and resetting shared branches are always asked.

**A request about a card.** When a request is filed for a card (from the card's **Ask DevOps** button, or by the agent working on it), the DevOps engineer gets the card in its brief: title, type, fields, project, repository and the latest comments. It can read that card, comment on it and set the card's fields it needs (for example how to start the stack), and nothing else: it cannot change the title, stage or status, and it cannot read or change any other card.

**The DevOps queue.** Requests that somebody is waiting on (a card parked on the request, the agent still working on that card, a card held at Test deploy) are served first, then any request older than 30 minutes, then the rest in order. While a DevOps run is 5 minutes old or more, a second one may start for a waited-on request of another card, so a short setup request does not wait behind a long run. A parked card says where its request stands ("number 2 of 3 in the DevOps queue" or "running now"). When the runner creates a card's worktree it installs the project's packages there before the agent starts (within 5 minutes; a failure is noted on the card); submodules are not filled, so an agent that needs them asks DevOps.

> **In the app:** Help, "Agents" (`/help/agents`).

#### How finished work lands (and expert mode)

Every project repository has two branches, and the settings name both under the repository:

- The **main branch** is where pull requests go. By default it is the repository's default branch (usually `main`); the owner can name another one with **Change**.
- The **working branch** is where finished card work is combined. It can be the same branch as the main branch (the default, so you can ignore the difference), or another one such as `develop`. If the working branch does not exist yet, Guildwise creates it from the main branch and pushes it when the first card starts; the repository row says when it will be created and, afterwards, when it was and from which branch. If the push is refused, the card says so and the desk asks you, naming the branch, with the reason from the git host.

Agents always work on a card branch of their own. **How finished work lands** (per project, and per card in expert mode) decides what happens to that card branch when the work is reviewed and tested:

| Completion action | What happens | Pull request |
| --- | --- | --- |
| **Commit and push to the working branch** (the default; stored as `merge`) | The card branch is merged into the working branch and the working branch is pushed. | None. |
| **Pull request** (`pr`) | The card branch is pushed and a pull request is opened into the working branch (that is the main branch when you use one branch), for you to review and merge. | Card branch to working branch. |

A card follows its project: it has no completion action of its own unless a person sets one on that card (expert mode, at any time before it is finalised). Agents, the BA included, never set it. When you change the project setting, every card that has not set its own, open or not yet started, follows the change; a card with its own action keeps it. In expert mode choose **Project default** on the card to go back to following the project.

When the working branch is not the main branch, the work reaches the main branch the way you choose: in the repository row of the project settings the owner clicks **Open pull request: develop to main**, and the workstation opens a pull request from the working branch to the main branch through the git host (or reports that there is nothing new to open). This is deliberately a project action and not part of every card, so a release is reviewed once, not per card.

**Ship release.** When a release pull request is opened, or the working branch is ahead of the main branch, Guildwise prepares one **Ship release** item on the project owner's desk per repository (**Prepare release** in the repository row does it on request; **Refresh** on the item reads the repository again). A workstation reads the repository without changing it: it fetches the branches and tags, then looks at the commits and files since the last release tag (`vX.Y.Z`). The item shows a **recommended version** and its reason: major for a BREAKING entry, a breaking change footer or a `!` commit; minor for Added entries or `feat` commits; patch otherwise (for example "minor: 3 Added entries, no breaking changes"). The base is the newest release tag of the repository (also a tag on the main branch that the working branch has not merged back yet) or the newest dated version in CHANGELOG.md, whichever is higher; with neither it is 0.0.0. The item shows it as "Last release: v1.8.0" (or "Last release: 1.9.0 (from CHANGELOG.md; newest tag v1.8.0)", or "No release yet"), and the recommendation is always higher than it. You can accept it or type another version; it must be a semantic version, higher than the newest release tag (and than a newer CHANGELOG.md version) and not already tagged, and a refused value says why under the field, naming that tag. The server refuses such a version too. The **changelog preview** shows the Unreleased section as it will read under `## [x.y.z] - <today>`, with an intro line for the component versions. Each component rule whose files changed since the last tag shows its bump, for example `runner 0.1.62 -> 0.1.63 (17 files changed under apps/runner/)`; the default is patch and you can raise it per component. The bump starts from the version at the newest release tag, so a version already raised by hand is shown as already set and is not raised twice, and a component is never proposed below its released version (released at 2.3.0, it gets at least 2.3.1). A rule with no changed files shows as unchanged. **Submodules:** when the repository has submodules, the item lists each one; a submodule that points at another repository of the same project is compared with that repository's latest release tag, for example `core: behind - pinned abc1234 (contains 1.7.2), latest release 1.8.0`. While a submodule is **behind** or **not on a release tag** (an untagged commit after the latest tag), **Approve release** is greyed out with the reason and the fix, and the server refuses the approval and a Retry too: bump the submodule to that tag in this repository, then press **Refresh**. A pre-release tag counts as the latest release. A submodule outside the project, or pointing at a repository with no release tags, shows as **not checked**; one that could not be checked (no clone of that repository on the workstation, a failed fetch) shows as **unknown** with the reason, as a warning that does not block. A Retry after the release commit was pushed (land, tag, publish) is not checked again. Without a CHANGELOG.md the recommendation uses the commits alone and the notes are the commit titles, which you can edit on the item. Only the project owner can approve. Approving makes the **release commit**: a workstation that has the repository moves the Unreleased entries under `## [x.y.z] - <date>` in CHANGELOG.md (an empty Unreleased stays above it, and the intro line gets `Runner 0.1.64.` or `Runner 0.1.63 (unchanged).`), raises the version file of every component whose files changed, commits it as `chore(release): x.y.z` with the project's commit identity (signed off when the repository asks for a DCO) and pushes it to the working branch, so the open release PR carries it. The version files keep every byte apart from the version (final newline, line endings), and the CHANGELOG ends with exactly one newline. Before committing, the workstation runs the repository's own biome or prettier on the files the release commit changes (only those): what it can fix is part of the commit, and the item's notes say which command ran on which files, or that the check was skipped (no biome or prettier configuration, or the program is not installed on that workstation). A problem it cannot fix shows as **Release stopped** at commit with the file and the tool's output; nothing is pushed: fix it on the working branch, then **Retry**. If no workstation with the repository is online, the approval is refused and the item stays open. If a step fails (a rejected push, a missing version file, a pattern that does not match) a **Release stopped** item shows the step and git's message: **Retry** continues from that step and never makes a second commit; **Dismiss** abandons this release, removes the unpushed release commit the workstation kept for a Retry (also when the workstation is offline: it is removed when it reconnects), and a new proposal can follow. Retry on the item of a dismissed release is refused with the reason. If the workstation goes offline, is removed or loses the request while it prepares the release commit, the release shows as **Release stopped** at prepare after a few minutes, with Retry and Dismiss; while the workstation is still working on it, nothing is offered. If the commit was already pushed, Retry recognises it and makes nothing twice. Nothing is force-pushed, tagged or published at that point. **After the release PR is merged** (or, when the project lands work without pull requests, when Guildwise merges the release commit into the main branch itself; a protected main falls back to a release PR), Guildwise puts an annotated tag `vX.Y.Z` on the merge commit with the message `<release name> x.y.z` and pushes it, then creates the release: on GitHub a release titled the same, with that version's changelog section as notes and marked latest (unless a higher version exists); on GitLab through the Releases API. Azure DevOps, Bitbucket and plain git have no release pages: the tag is pushed and the notice says that no release page was created. Until the PR is merged the repository row says it is waiting. Nothing is tagged or released unless you approved the item, an existing tag or release is reported and never moved or edited, and a tag on another commit stops the release with a message. If the tag push or the release fails, a **Release stopped** item (and **Retry** on the repository row) shows git's or the forge's message; Retry continues from that step and creates nothing twice. The **release name** (expert mode, under each repository) is the `<Project name>` of the tag and the title; it defaults to the project name, and GuildwiseHQ uses `Guildwise HQ`. The repository row shows the last release with its tag and release page links, and the state: preparing, pushed, waiting for the merge, tagged, or stopped.

If the working branch is protected on the code host (it refuses direct changes), Guildwise notices, opens a pull request for the card instead, and switches the project to pull requests with a note on the card. A large change that would be committed to the working branch waits for your approval on the desk first (see 4.12).

You see plain outcomes on cards: *"Goes into the working branch after review and test"*, *"Your change is live on the working branch"*, *"Waiting for you to merge the pull request"* (with the working branch's name when it is not main). When two changes clash, the DevOps engineer tries to fix it first and leaves a note on the card.

If you know git and want the details, turn on **Expert mode for code changes** in **Settings** (it is per person and off by default; it only changes what you see). It brings back the per-card completion action (commit and push to the working branch, or pull request), branch names and commit hashes, **Mark merged** on the phase page, and the questions about keeping or changing the working branch for a new intake or phase. The main and working branch rows in the repository settings are shown to everyone.

Expert mode also shows **Component version rules** under each repository in the project settings (4.3). A rule says which part of the code has its own version: it has a **name**, one or more **path globs** (`*`, `**` and `?`, relative to the repository root, like `apps/runner/**`), a **version file** (a path inside the repository, no `..`) and a **pattern**, a regular expression with exactly one capture group around the version, like `RUNNER_VERSION = '(.*)'` for `apps/runner/src/version.ts`. A release bumps the version file of a rule when a file matching one of its globs changed since the last release; only the first match of the pattern is changed and the rest of the file stays as it was. Names must be different within a repository. Only the project owner can change the rules, and a refused rule says which part is wrong. The GuildwiseHQ repository comes with the runner rule; a GuildwiseHQ repository added later needs it added here. Other repositories start with none, and then a release only gets the release version. The rules feed the **Ship release** item (below).

#### Repository hygiene and the working branch

Once a day per workstation the DevOps engineer tidies the project repositories on that machine: it fetches and pulls, **stores any uncommitted edits of yours in a git stash** (`git stash list` shows `saved work <date>: N file(s) not committed`; it stays on your machine, is never pushed and adds no branch; your files are left exactly as they are and nothing reaches main by surprise) and removes branches and worktrees of cards that are finished and merged. Files that look like passwords or keys (`.env*`, `*.pem`, names with *key* or *secret*) are never copied; the notice on your desk names them. Hygiene never force-pushes and never discards anything. Change the time or switch it off in the workstation's **Repository hygiene** panel on the Workstations page, or start it with **Run hygiene now**.

![Repository hygiene on the Workstations page](guide/assets/ws-hygiene.jpg)

**The working branch is the repository's default branch** unless you name another, confirmed automatically the first time Guildwise sees the repository. You are asked on the desk (*Which branch is the working branch of this repository?*) only when the default cannot be told. The owner can change it in the project settings (**Change**) and you are asked again when a new intake or phase starts ("keep `main` as the working branch?").

![The desk asks which branch is the working branch](guide/assets/desk-branch.jpg)

Card branches only go to the git host when the card needs them (a pull request, or "push the branch"). A pull request goes out as `<prefix>/<ticket>`, for example `pieter/DCPL-4276`: the prefix is the project setting **Pull request branch prefix** (empty: `feature`), the ticket is the Jira key the card came from, else the card reference (`-2`, `-3` if the name is taken). Rework pushes to the same branch and pull request. Your local card branch keeps its name; with "Commit and push to the working branch" only the working branch is pushed. Hygiene also deletes the branch of a **done or cancelled** card, on the host, on the workstation and its worktree, once its work is in the working branch (merged, rebased or cherry-picked) or its pull request is merged (a declined pull request alone does not delete a branch that holds unmerged commits). Open pull requests, branches with work found nowhere else and branches of open or reopened cards are never touched. The card records each deletion and your desk gets one notice per run. Turn it off with **Remove finished card branches** in the project settings.

What hygiene cannot resolve, it does not force. For a conflict while pulling, the DevOps engineer first tries to resolve it on a temporary branch and runs the tests (you get a notice; after two attempts it goes to your desk). Changes on the wrong branch, a failed login, a missing clone, or a leftover worktree with uncommitted work are not forced either. These appear under Failures in your CEO's daily report until a later run finds the repository in order.

> **In the app:** Help, "DevOps and repository hygiene" (`/help/devops-and-hygiene`).

> **In the app:** watch the video "Your agents" (Help, "Agents", `/help/agents#hiring`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

**What it may do.** **What it may do** on an agent's card shows, in one place, its tools, the repositories and projects it can reach, its provider and which key pays, who it may delegate to (including what its role gives it and what you excluded), its playbooks, skills and packs, what it has cost and the budgets that apply. Below that are its **approval gates**: switch on **Ask me before** merge and push, deploy, delegation or running a playbook, and that action pauses and lands on your Desk as an approval; the agent goes on after you approve it (once per approval; it is told to carry on and try the same command again). Outbound updates always ask. You can also gate **pack scripts**: the agent then gets no script copied into its folder and each script file of a pack is handed over only after you approve it (needs runner 0.1.60 or newer). No agent has a gate until you set one. Whoever manages the agent can switch a gate on; only an Owner or Admin switches it off. The CEO keeps its own policy.

**Packs say what they need.** A pack or one of its skills, personas or playbooks can declare scopes (such as `shell`, `web`, `commit`). When you grant one to an agent that lacks a scope, you see what is missing and must choose **Grant anyway**; granting does not give the agent the permission.

### 4.5 The desk, the ledger and standing orders

The **Desk** is where every question and approval reaches you. Cards do not move past a question until you answer.

![The Desk](guide/assets/desk.jpg)

Every open item is either **Waiting on you** or **For your information**. An item waits on you when a card, deploy or release cannot move until you act: a blocking question on a card that is still in progress, or an approval (approve design, merge, approve deploy, approve release, a hold on your computer) whose decision is still pending. Each waiting item says what it holds, for example "answer question" on GWP-45. Everything else is for your information: alerts, progress notes, summaries, non-blocking questions, and items whose card has moved on. The app badge, the push notifications and the CEO's summaries count only Waiting on you items (snoozed items stay out, as before).

An item stops waiting on you by itself when what it held moves on. When its card is merged, done or cancelled, a question or environment problem stays open as For your information with a note such as "GWP-45 merged at 01:57, no longer needs you" (in your organization's time zone). An item that holds several cards keeps waiting until all of them have moved on. An approval or gate that was decided elsewhere (for example the card left the approval step, or was merged without the merge approval) is closed by the system, with the reason as its answer. Each release and system close is recorded in the item's history.

**On the board.** A card that waits on you shows **Waiting on you: <action>** (approve design, merge, answer question, and so on; with several items the actions are joined, for example "Waiting on you: merge / answer question"). The link opens that Desk item, or the Desk filtered to the card when several items wait (the **Only <card>** chip at the top clears that filter). Cards whose items are only for your information show nothing. The marker goes away without a reload when you answer, dismiss or snooze the item, or when the card moves on by itself (for example it is merged). The status badge of a merge waiting for approval says **Awaiting merge approval** for everyone; the marker is the only "you" claim on a card.

An agent can wait for an answer without losing its work, and an agent's answer can say **keep this card parked until** something happens. If the same question is asked again on a card with nothing changed, the card is parked with a back-off and you get one item about it instead of another round of questions. A card that uses up its passes, review rounds or shifts (small 2 / 2 / 10, medium 3 / 2 / 15, large 4 / 3 / 25, adjustable per project) goes to its architect first and reaches you only if the architect cannot resolve it. Cards that already existed when stop-loss was introduced are counted from that day, not from their whole history; a card the crash-loop breaker has already parked does not get a second stop-loss item, and a stop-loss question about mostly crashed shifts names the crashes and the last error.

The Desk shows two sections. **Waiting on you** comes first; each item in it says what it holds, for example "Holds GWP-45: merge" or "Holds release 2.4: approve release". When nothing waits, it says "Nothing is waiting on you". **For your information** comes below it; an item that stopped waiting on its own shows its note there ("GWP-45 merged at 01:57, no longer needs you"). Each section shows its count, and the header reads "N waiting on you · M for your information". The filter chips narrow both sections: **All**, **Blocking** (only Waiting on you), **Questions**, **Approvals**, **Notices**, **Handled by CEO** and **CEO decisions**. **Handled by CEO** shows the items your CEO answered or passed on.

**Dismiss and Mark all as read.** An item for your information that only tells you something has a **Dismiss** button: one click closes it as read, and the message that follows has **Undo**. **Mark all as read** in the For your information header does this for every such item the section shows, within the active filter, in one click and without a confirmation; the message says how many were marked ("3 items marked as read") and **Undo** brings the whole batch back. It never touches an item that is waiting on you, even if that item started waiting a moment before: the server checks again. Items whose Dismiss would decide something (a stopped release that Dismiss abandons, a batch question, a mapping or working-branch question, a DevOps engineer's question that Dismiss would refuse, an approval) keep their own buttons and stay. A non-blocking question is for your information, so Dismiss and Mark all as read decline it as a single Dismiss did before; restore it if that was a mistake. A waiting question has **Decline** instead (with a confirmation: the asker is told you declined), and a waiting approval keeps its own Approve and Reject.

**Restore.** Items you dismissed stay under **Answered and closed**, marked **Dismissed**, with a **Restore** button. Restore puts the item back on the Desk in the section it belongs in now (an item whose card has moved on comes back for your information, with its note); it never blocks a card again. When the same thing happens again after you dismissed an item (the same kind of item about the same card, deploy or release), a new item shows on the Desk; the old one then cannot be restored, because the new one already tells you.

Each desk item says **what kind it is** (Question, DevOps approval, Merge approval, Outbound update, Digest to rate, Alert, and so on; the CEO's morning report is an Alert titled "Daily report <date>", 4.11), **who asked and what they were doing**, the **question** with options and a **recommendation**, and **how many cards are waiting**. To answer, click an option or type your own answer, optionally add it to the ledger, and click **Answer**. When your CEO has a recommendation, **Accept recommendation** answers with exactly what it recommends.

![A question with options and a recommendation](guide/assets/desk-question.jpg)

**When DevOps cannot work on a workstation.** DevOps work never loops on a missing permission. Instead you get one item per cause, and the waiting requests keep their place; nothing is cancelled and nothing is retried every few seconds.

- **The DevOps grant is missing, or the DevOps box cannot start on that computer.** One item, "DevOps cannot work on <workstation>: <what is missing>", shows the command to paste into a terminal on that computer (for a box that cannot start: fix what it names, then run `guildwise-runner setup`) and how many requests wait. It has no approve button, because only a step on that computer can fix it; **Hide** only hides it. Once the grant is back, the requests go on by themselves within about a minute, in their original order, and the item closes itself.
- **A server switch is off** ("Install packages and tools", "Docker", "Writable paths outside the agent sandbox"). One item per switch and, for writable paths, per folder. When more requests wait for the same thing, the item says "<n> more requests wait for the same switch". Turning the switch on (or **Always allow**) lets all of them go on. **Allow once** and **Reject** apply to the command shown only; the item then moves on to the next waiting request, with its own command.
- **A folder is above the limit set on the computer** ("Extra folders a Desk click may give DevOps"). One notice per folder, or for Docker, naming Approvals on this computer, "The most DevOps may get". The request runs without that folder; the notice closes by itself when the limit covers it.

**Journey items and client links.** A journey puts items on the desk (4.33): an approval **gate** (**Approve**, or **Reject** with a note), a wait that timed out (**Extend**, **Continue now**, **Go to step**, **Cancel the journey**), a task "Send this link to ..." for a form link, and a notice when a journey is stuck. When a client's form could not be sent because your workstation was offline, one item per case shows the client, **Link sent at**, **Link expires** and **Resend link** (4.32).

![A journey approval on the desk](guide/assets/desk-journey.jpg)

**CEO decisions.** When your CEO decides something on its own that you would otherwise have been asked (it answers a question routed to it, or decides a matter you delegated, such as which working branch a repository uses), the decision appears under **CEO decisions** at the bottom of the Desk, and under its own filter chip. It is information, not a request: it never sends a notification, is not blocking and is not counted in "open" or in the badge on the Desk tab. Each one shows what was asked, the CEO's decision and reason, the card, the time and "CEO decision · <name>". **Acknowledge** marks it read (the memories the decision relied on gain a little confidence); **Acknowledge all** marks every open CEO decision read in one go. **Correct** is for a decision that was wrong: write what the right decision is. The CEO adds it to its memory at once ("Owner corrected: ... (was: ...)"), the CEO and the BA then discuss it in exactly three turns. The BA analyses it (why the instinct was wrong, which signal it missed, a proposed rule) and assesses the consequences: what already happened because of the wrong decision, with the fix work proposed as concrete cards (nothing is created yet). The CEO replies in its own words: it agrees or disagrees, says what it got wrong and records the lesson (a disagreement is recorded for you, your correction always stands), and comments on the proposed cards. The BA then adjusts the proposal and creates the fix cards in the right projects (drafted by the BA, in the specify stage, linked to the decision and to the original card; on a paused project they are created but do not start). The item shows the discussion as a small timeline and the chip changes from "Under review" to "Lesson recorded · N fix cards". If the BA concludes that no fix work is needed and the CEO does not object, no cards are created. If the CEO does not reply within two hours (it is paused, offline or over budget) the lesson is recorded without it, marked "recorded without the CEO", and the BA still creates the cards it proposed. None of this sends a notification or needs anything from you. Where the decision can be undone (the Owner only), **Apply the correction now** also re-opens the question on your desk. Owners and Admins can acknowledge and correct; decisions taken before this feature existed are not listed.

When you answer you can also record it in the **ledger** as a **requirement** (a permanent rule), a **standing order** (an instruction every agent reads at the start of every shift) or a **decision** (a one-time choice kept for history). That is how the team learns: the next agent who is about to ask the same thing finds your answer first, and the desk shows "similar decision in the ledger".

The **Ledger** page lists everything and is searchable, and has a **Project** filter. Organization-wide standing orders can only come from the Owner and Admins. A project owner adds project-wide ones.

**Editing a standing order.** Press **Edit** on a standing order in the Ledger to change its title or text; the people who may add it may edit it (the Owner and Admins for an organization-wide one, the project's owner for a project one). The order keeps its place, shows *edited* with who and when, and **History** lists every earlier wording. Agents are briefed from the Ledger each time, so the new wording reaches their next shift or chat, and the copy in the vault's `standing-orders.md` is rewritten to match. Every agent follows the standing orders as binding rules that override its usual habits: builders, reviewers and the BA, and also the DevOps engineer (for its requests, repository hygiene, running a branch and its chats), which receives the organization's orders plus those of the projects involved. Decisions and requirements cannot be edited, only replaced.

**Retiring an entry.** Press **Retire** on an entry in the Ledger and give a reason when it is a one-off order, a duplicate, or a rule that a setting now replaces. A retired entry is kept for the record (switch on **Show retired** to see it greyed out, with its reason), but no agent is briefed with it and a search no longer finds it. The same people who may edit an entry may retire it, the BA can retire one (`aom ledger retire <id> --reason "..."`), and so can the CEO (as a recommendation until you let it decide).

**Review dates.** An entry (a decision, requirement or standing order) can carry a **review date**: the day you want to look at it again. Set it in the **Add entry** form, or later with **Review date** on the entry (you can change or remove it). A date in the past is refused. When the day comes the entry shows **Review due**, and the **Due for review** filter lists only those. The entry keeps binding agents; nothing is retired or hidden because a date passed. From a due entry you can **Confirm** it (and pick the next review date, or none, which removes the marker), **Edit** it (a standing order; for a decision, change its review date), or **Retire** it. Your CEO also lists due entries in its brief and raises them with you. The date is the server's calendar day (UTC).

**Duplicates and contradictions.** When you save a standing order the ledger compares it with the live ones. A near-duplicate is refused with a pointer to the existing order (hyphens, plurals, articles and small word endings do not make an order different: "user-facing copy" and "the user facing copies" are the same order); the form offers **Merge into the existing order instead**, which puts the new wording into that order. An order that looks like it says the opposite of another one (the same subject, one asks and the other forbids) is saved but marked **May contradict another order**, and one desk item asks you or the BA to retire or reword one of them.

**Decisions stay with their project.** An answer on a card is a decision of that card's project. HR and the CEO never turn it into an organization-wide order; only you can promote one (the **organization-wide** switch when you answer). For a project that must keep its decisions to itself, such as the platform project, switch on **Keep this project's decisions at project level** in its settings: the switch is then refused on its questions and HR leaves its questions out when it looks for patterns.

![The ledger](guide/assets/ledger.jpg)

> **In the app:** Help, "Your desk" (`/help/desk`) and "Ledger and vaults" (`/help/ledger-and-vaults`).

**Approve from the notification.** A push for an approval has **Approve** and **Reject** buttons, and a push for a question with options has its first two options (phones show two at most; the notification itself opens the Desk for the rest). A button opens a small page that asks you to sign in, shows the item and waits for you to press the button: nothing happens just from opening it. The link works once, for 15 minutes, only for you. It is not offered for code approvals (you see the diff first) or items that need more input. Every use is on the audit log.

#### Testing without an environment

In the project settings, **Test without an environment** replaces the old "Test mode" and "Test Environment" standing orders (which contradicted each other). Off (the default): when a card needs a test environment and none is ready, it waits for DevOps to start one. On: the tester runs what it can without an environment and records in its note that none was used.

To run a test copy of your app next to the one already running (moved ports), see **Two copies side by side (moved ports)** under Your app.

> **In the app:** watch the videos "Your Desk" (Help, "Your desk", `/help/desk#desk-items`) and "The Ledger" (Help, "Ledger and vaults", `/help/ledger-and-vaults#ledger`). The page's own help panel (**?** in the top bar) has each too, under **Watch the video**.

**Reminders for open items.** A question, approval, escalation or digest rating that stays open for **3 days** (the period is an organization setting under **Settings > General > Reminders for open items**; 0 turns it off) reminds the person it is waiting for (the person it is addressed to, else the card's owner, else the project's owners, else the Owners and Admins). They get a notification on their devices (category **Reminders for open items**, on by default) and the item shows **Reminded**. It repeats at most once per period. An item that sits with an agent is handed back to the agent once instead. **Snooze** on an item hides it from your own desk, from the desk counts and from the app badge for 1 day to 2 weeks, and holds your reminders back. When the time is up it comes back by itself and reminds you as before. Snooze is personal: everyone else who can see the item still sees it and is still reminded. Your snoozed items are under the **Snoozed** filter on the desk, which shows when each one comes back and has **Unsnooze** to bring it back at once. An item also comes back early when it changes in a way that needs you again: it is escalated, it is asked again, it is merged with a question that blocks more work, it is reopened, or it starts blocking its card. A size exception cannot be snoozed. Reports (daily reports, BA reports, CEO notices) are never chased.

**Reminders for items waiting on you.** A pull request that waits for you (it timed out twice within its size budget, it waits for you to start a review by hand, or it needs your approval to spend past the daily review limit) reminds you once when you have not acted for **2 working days**. Working days are Monday to Friday in your own time zone (set under your profile; UTC if none); public holidays are not skipped. A wait that starts on a Saturday or Sunday counts from Monday morning. You get a notification on your devices (category **Reminders for open items**) and a reminder on your Desk, the same on a phone or a computer. Nothing else changes: the pull request stays **not reviewed** until you act, and acting on it removes the reminder. A size exception request is different: it lapses after 2 working days with no reminder.

**Industry bundles (business view).** On **Rules & decisions**, **Industry bundles** opens the accounting and law bundles. A bundle installs everything one industry needs in one action: its rule pack, playbooks (added switched off: turn them on in Schedules), knowledge templates and sample data (both land in **Documents** as drafts, the sample data titled "Sample:"), and its journey templates, which are always in the Journeys gallery. Open a bundle to preview it: rules that may contradict or repeat your own rules are flagged, and items you already have are marked. Owners and Admins can **Install bundle** and **Uninstall bundle**; members see the list and the preview only. With more than one active project, choose the project the playbook cards are made in before installing. Uninstalling removes only what the bundle added and nobody edited; anything your organization created or edited is kept and listed in the result.

#### Phones and watches

**Settings > Phones and watches** shows where decisions reach you, and what each device may decide.

- **Add a phone by scanning a code.** Choose **Add a device**. The page **Decide from your phone and your wrist** shows a code. **1. Scan with your phone**: it opens Guildwise, signs you in with your passkey and offers “Add to Home Screen”. Then allow notifications. On the phone tap **Use passkey**, then **Add to Home Screen** (offered only when the app is not installed; on iPhone use Share, then “Add to Home Screen”) and **Allow notifications**. The computer shows “{name} is connected.” and the phone appears in the list without a reload. A code works once and for five minutes; a new code ends the old one. An expired or used code says "This code has expired or was already used. Show a new code on your computer." and adds nothing. In the installed iPhone app, sign in with **Sign in with a passkey**.
- **Your watch.** **2. Approve from your watch**: routine decisions get Approve and Not now buttons on your wrist; anything that changes your main code, your live site or what the team can reach shows “Open on phone” and asks for your passkey. **Wear OS and Galaxy Watch**: **Turn on**, nothing to install. **Apple Watch**: shows each decision, a tap opens it on your iPhone.
- **What each device may decide.** **Passkey · may decide everything** (a computer with your passkey), **Passkey for sign-in · routine decisions only** (a phone added by scanning a code: its passkey signs you in, but items that need your passkey, such as code merges and releases, are still approved with the passkey of your computer) or **No passkey · routine decisions only**. **Remove** takes a device off; a phone added by scanning is also signed out and its passkey stops working. A phone that signed in but never allowed notifications is listed under **Signed in, no notifications**, with **Remove**. Showing a code first asks you to confirm it's you. A password reset or change, a two-factor recovery and leaving your last organization end every phone passkey (a change keeps the device you made it on).
- **What your wrist may decide.** **Routine decisions** (On unless you change it): answer questions, approve plans, tool installs from the trusted list, retries, all undoable for 30 seconds. **Nothing: just tell me**: notifications carry only **Review**; you decide on the phone. It is the same setting as **Answer from notifications**. Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting.
- **Quiet hours.** Hold routine decisions between your start and end times (your own time zone). Anything blocking a release still comes through. When quiet hours end, the held decisions that still wait on you are sent (at most five); the rest show as waiting on the Desk.
- **Send a test.** To all devices or one; the test carries the buttons your wrist policy allows and changes nothing.

##### Apple Watch answers

Answer routine decisions on your Apple Watch with the Guildwise Shortcut: **Yes**, **No**, **Not now**, or a spoken answer. The steps to build the Shortcut are in [docs/watch/README.md](watch/README.md).

- **Add.** On your iPhone, **Settings > Phones and watches > Add Apple Watch answers**. Name the watch (it starts as "{first name}'s Apple Watch"), choose **Confirm it's you** and use your passkey. The watch key is shown once: **Copy watch key** and paste it into the Shortcut's **Watch key** question. The key and the copied text clear after 60 seconds (Universal Clipboard may share it with your other Apple devices). Run the Shortcut once on the watch; the sheet then says "{label} is connected · routine decisions only". On a computer without a passkey the panel says **Do this on your iPhone**. One watch per person and organization: adding a new one replaces the old key.
- **What the watch may decide.** Routine Desk items only, with the same choices as the notification's buttons (Approve or Send back on a design approval). Never anything that needs a passkey today: code merges, releases, secrets, spending, deletion, rights and finishing anyway. Those show their text with **Not now** only, and the server refuses a Yes or No for them whatever the watch sends. With **Nothing: just tell me**, every answer but Not now is refused.
- **How an answer goes.** Each answer is held 30 seconds, with **Undo** on the watch and on the phone ("Answered from your watch"), then applied through the same path and checks as an answer on the Desk. The card thread says "Decided by {name} from your watch", and **What you decided** shows the words and the watch.
- **Life and renewal.** A watch key ends after 30 days, or after 14 days without use, whichever comes first; you get a reminder a week before. The row shows "last used" and "ends". **Renew** needs your passkey on the phone and gives 30 more days; the key itself stays the same.
- **Remove.** **Remove** (a confirm, no passkey) stops the key at once; an answer still inside its 30 seconds is not sent.
- **Limits and the alarm.** At most 20 answers an hour and 60 a day per watch. Going over is refused and turns the key off, and your phone gets a notification; so do five refused answers in a row. Add the watch again to go on.
- **A lost watch.** Remove it on your phone at once. Removing the passkey it was added with, anything that ends your phone passkeys (such as a password reset), and leaving the organization also turn it off. Keep a passcode and wrist detection on: the watch must be personal.

The runner's own approvals-page pairing (`guildwise-runner approvals pair`) is separate and works as before.

### 4.6 Budgets and costs

Every shift records what it used (input, output and cache tokens and the model). The server turns that into money at the **list prices** of the models, in US dollars, and shows it in your organization's currency. These are estimates of what the work costs, not an invoice. Chats count too: to the project when the chat is about a card or project, otherwise to **Org overhead**.

**Where spend shows:**

- the **Costs** page (Owners and Admins): spend by project, agent, model and day for any date range, with an **Export CSV** button;
- the **project settings** and the **board header** ("$9.00 of $10.00 this month");
- each **agent card**, each **card** and each **phase**;
- the **CEO's daily report** (older daily reports, written by the BA, stay on the desk).

![The Costs page](guide/assets/costs.jpg)

**Monthly budgets.** In the project settings, **Monthly budget** sets a limit for the project. (An interest has its own budget on its Settings tab, 4.9.) The month runs from the 1st to the end of the month in your time zone.

![The Monthly budget panel](guide/assets/budget-panel.jpg)

- **At 80%** you get one notice on the desk and a line in the daily report. Work carries on.
- **At 100%** the project is **paused**. Running shifts finish, but nothing new starts. Cards wait in the queue. A banner on the board says so, and a desk item offers **Raise budget** (the pause lifts as soon as the new amount is above the spend) or **Override for this month** (work resumes until the 1st).
- **On the 1st** the month starts again from zero.

![The board banner when a project is over budget](guide/assets/budget-banner.jpg)

Setting a budget below what was already spent pauses the project at once. Members can see the progress but not change it. Guests see only that a project is paused.

**Pausing a project by hand.** An organization Owner or Admin can press **Pause project** in the board header (optionally with a reason). Nothing new starts on the project until an Owner or Admin presses **Resume project** on the banner: no card is claimed at any stage, and the BA, DevOps and question shifts, scheduled runs and interest scans for it wait. Shifts already running finish, and cards keep their place in the queue. People can still view and edit cards, create new ones, answer questions and change settings; agents pick the work up at resume. Scheduled runs that fall due during the pause are skipped (they are not made up afterwards), while cards that arrive by e-mail, webhook or a trigger are created and wait in the queue. Everyone on the project sees the banner (who paused it, when, why) and a **Paused** badge in project lists; only Owners and Admins see the buttons. Agents and the CEO cannot pause or resume.

**Cost by cause.** Each card on the board shows what it has cost so far. Behind it, the cost of a card (and of a day) is split by what the shift was spent on: working, asking (a shift that ended with a question), answering (a colleague's question), reviewing, re-review after a conflict (a review done again because a rebase conflict reset it) and rejected (the runner turned the shift away). Prices are the list prices of October 2026 (Sonnet 5.5 $2 / $10 per million tokens, Opus 5.5 $4 / $20, cache reads at 10%, writes at 1.25x, or 2x when the runner reports a one-hour cache write). A shift that reported and was then stopped counts as reported, and a crashed shift is priced from the usage the runner reports afterwards.

**What the agents delivered (the value report).** The panel of this name at the top of the Costs page: "This month: 42 cards, ~168 hours of work, $84 usage, ~80x return", the change against last month, and **Next best actions** (cards that have not moved for days, agents that fail often, projects with no work). The hours are an estimate of what a person would have needed, by card type; Owners and Admins can change them under **Adjust the estimates**. **Export value report (CSV)** downloads it.

![The value report at the top of the Costs page](guide/assets/value-report.jpg)

**Code map: what it saved.** The Costs page has a panel with this name. It compares finished cards that ran with the code map
against the one card in five that ran without it (the holdout, chosen by a hash of the card's id, for four weeks after a
project's first index). For each group it shows the cards, the median billed input tokens with the middle half, and the
median searching before the first edit and the median number of search calls. Only numbers are kept.

The panel states a saving (the panel then states the measured difference in billed input tokens, with the likely range) only when all of these
hold:

- at least 10 finished cards in each group;
- the likely range of the difference lies entirely below zero, so chance does not explain it;
- no quality measure is worse with the map: rework rounds, changes requested, tester failures, days to done, or cost per
  card.

Otherwise the panel says why no saving is claimed (for example "not enough finished cards yet", or "the cards with the
map did worse on a quality measure"). Until then it shows the numbers only.

**Monday briefing.** Every Monday at 08:00 (organization time) you get an e-mail with what was finished, what waits on you, what is blocked and the health of your agents and workstations; Owners and Admins also get spend against budget and the value report. Switch it off under **Settings, Monday briefing**.

**Currency.** On the Costs page, in the **Currency and prices** panel, type a three-letter currency code and how many units make one US dollar (for example `EUR` and `0.92`). Changing the rate changes how history is shown, not what was recorded.

> **In the app:** Help, "Budgets and costs" (`/help/budgets-and-costs`).

> **In the app:** watch the video "Costs and budgets" (Help, "Budgets and costs", `/help/budgets-and-costs#monthly-budgets`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.7 The org chart, roles and workflows

**Org chart** (sidebar, Organization) shows who works for you and who answers whom, as a tree: you at the top, then your CEO (always there), then the BAs, then each department with its seniors above its juniors. The lines are the **escalation path**: a question goes to the colleague its topic names (the card's architect for design questions, the BA for requirements, the builder for code, the DevOps engineer for environment problems), else to a senior of the same role, then to the BA, then to your CEO, then to your desk. Each tile shows the agent's face, name, role, what it is doing and its workstation. Click an agent for its card. **List** shows the same as grouped lists (the default on a phone). The **Allowed on project** filter shows only the agents that may work on one project. The **Workstations and DevOps** panel lists the machines and their DevOps engineers, and **Hire a BA** appears on the chart when you have none.

![The org chart](guide/assets/org-chart.jpg)

**Roles & workflows** (sidebar, Organization) lets you extend the team beyond the built-in roles. The page itself is titled **Organization** and has the tabs Roles, Workflows, Departments and **Design with the BA**.

- **Roles.** Built-in roles (builder, reviewer, tester, writer, architect and others) cannot be removed, but you can extend them with extra instructions, skills and standing orders (**Extend**). You can also design **custom roles** with a guided form in sections: name and purpose, instructions and rules, **what it may do** (plain-language switches such as change files, run commands, search the web or commit, each with a risk note; reading all organization repositories is for the Owner only), the model and effort, seniority and skills, and a checklist of the **steps of your custom workflows** it can take. Problems are explained in plain words beside each section, and **Preview what the agent is told** shows the instructions an agent with the role would get, from a sample card, without running anything. The BA can still draft a role for you to check in the form.
- **Workflows.** A workflow is a list of steps with a role for each, and a route for success and for sending work back. Design your own, for example a support-triage flow, in the **workflow builder** (below). The BA checks that every step can be reached and every failure ends somewhere.
- **Departments** group roles by function so you can filter the board and the Agents page.
- **Design with the BA.** On that tab click **Start a design chat** and the BA interviews you and drafts the role or workflow. It needs a BA that is allowed on any project, and Owners and Admins can use it.

Everything you design is **submitted to the desk for your approval** before it can be used.

**The workflow builder.** **New custom workflow** (Workflows tab) opens a template gallery: Blank, Simple review, Request, do, check, Content (draft, edit, publish), Support reply, or a **copy of a built-in** workflow (Code or Research; the copy does not keep the built-in's special behaviour, such as tests opening bug cards, and the builder lists what it left out). Then you work on the page:

- **Steps** (left): for each step a name, what to do and what "done" looks like, **who does it** (a role), the information it needs first, **When finished, go to**, **If it is not good enough, send back to**, and **Only when** a yes-or-no answer applies. Add, move up or down, and remove steps with buttons (no dragging). **Information the card carries** defines the fields of the card.
- **Diagram and Try a card** (right): the diagram redraws as you edit, and **Try a card** walks a card through the steps with the answers you tick and marks the path on the diagram. It also warns when no agent with a step's role is hired.
- **Things to fix**: every problem in plain words, pinned to its step; problems block **Save and send for approval**, tips do not. A role must list a step among the steps it may take before it can work it.
- **Ask the BA**: a chat beside the builder that gets an outline of your current draft.
- **Versions**: each save is a draft of the next version; **Compare with previous** shows what changed step by step. After a version is approved its steps keep their internal names for good, so renaming a step never breaks roles or running cards; **Edit as new version** starts the next one.
- **Advanced: table editor** keeps the original table with ids and events.

![The design chat: the BA asks what it needs to know](guide/assets/org-design-chat.jpg)

![Roles in the organization designer](guide/assets/org-roles.jpg)

![Designing a workflow](guide/assets/org-workflows.jpg)

**More than one workflow per project, and your own steps in a built-in workflow.** A project runs on one workflow by default (its type). In the project's settings, **Workflows** (organization Owners and Admins) you can:

- **Enable more workflows** next to the project's own, for example a support workflow in a code project. Tick **Default for** a card type to make that workflow the one new cards of that type use. When a card type has two choices, the **New card** form shows a **Workflow** list so you can pick; cards that are already running always finish on the version they started on. Disabling a workflow does not touch its open cards.
- **Customise a workflow for this project.** Click **Customise** on any workflow (Code, Research, Feed, a business workflow such as Quote, or an approved custom workflow of yours). This opens the workflow builder in project scope: the steps of the base workflow are listed locked and cannot be changed; use **Insert step after ...** to add your own, for example a custom security check after Build, or the **Investigate and design** template (done by the architect) after Test. A custom step has a name, the role that works it and what done means. You can rename, move up or down and remove the steps you added. The builder checks the steps as you work and lists every problem in plain words at the top and on the step it is about; the diagram shows the flow, **Try a card** walks a sample card through the steps, and **Compare with previous** lists what your draft changes against the approved version (or the base workflow for a first draft). **Save draft** keeps your work; **Send for approval** puts the new version on your desk; **nothing changes for any card until the owner approves it**. A new version affects new cards only. When the base workflow gets a newer version, the project shows "code v2 available" and **Rebase** (in the list and in the builder) re-applies your steps on it as a new draft.
- Ask the **BA in a design chat** to do the same: it drafts a project variant with `aom org workflow variant`, you approve it on the desk, then enable it in the project's settings.

**Steps for a person (approval and QA).** In the workflow builder choose **A person approves it on the desk** as the kind of step, say who approves (the Owner, the project owner, the person who started the card or a named member) and which earlier step a send back returns to. The card waits in the step's column and shows on that person's desk; **Approve** moves it on, **Send back** needs a comment, which the earlier step reads as a review comment, and the card comes back to the approval after the rework. The Owner and Admins can always decide. **A person tests it** is the same for manual QA (pass, skip or send back). A project's customised workflow can insert an approval step after any step too.

**A step that starts another workflow (sub-workflows).** A step of a custom workflow can start a card in another workflow instead of being worked by an agent. In the workflow builder choose **Start another workflow** as the kind of step (or ask the BA in a design chat to draft it). The step names the workflow, the project (the same one, or another project of your organization where that workflow is enabled and where the card's owner is a member), which fields to pass on (from a field of the card, a fixed value or a text with placeholders) and, while waiting, which to bring back, whether the new card starts queued or as a draft, whether the step **waits** or **carries on**, and what happens when the new card is cancelled. A waiting card sits in the step's column with a line such as "Waiting for SUP-12 (Translate) in project Web, now in Review"; when the new card finishes, the card takes the step's **done** route and the chosen fields are copied back, and when the new card is cancelled it takes the **failed** route. A card that carries on moves at once. The new card says "Started by" its parent, and the card page has a **Sub-workflows** panel. Cancelling a waiting card cancels only that card unless you tick **Also cancel the card it is waiting for** in the cancel window (shown only when you may cancel that card). A manager who moves a card back into a step whose earlier new card still runs makes the card wait for that card again; no second card is started. Nesting is limited to three levels, a workflow cannot start itself (directly or through others), and both are checked when the workflow is saved. When a step cannot start its card (too deep, workflow not enabled in that project, not a member of it, a field that no longer exists) the card is **Blocked** and a notice lands on your desk; fix the cause, acknowledge the notice and the step is tried again.

A role that works an inserted step must be allowed to claim it: the roles that already work a base step (the builder on Build, and so on) keep working it, while a step you add needs a role that claims it (a custom role naming the step, or the architect for steps named `investigate...`).

> **In the app:** Help, "Organization chart and design" (`/help/org-chart-and-design`) and "Projects" (`/help/projects#workflows`).

> **In the app:** watch the videos "The org chart" (Help, "Organization chart and design", `/help/org-chart-and-design#org-chart`) and "Roles and workflows" (Help, "Organization chart and design", `/help/org-chart-and-design#custom-workflows`). The page's own help panel (**?** in the top bar) has each too, under **Watch the video**.

### 4.8 Automations and integrations

An **automation** (called a schedule before October 2026) is *a trigger and one action*. Open **Automations** in the sidebar and click **New automation**. A three-step wizard asks **When**, **What** and **Details**. The old address `/schedules` still opens the page.

![The automations page](guide/assets/schedules.jpg)

**When (the trigger):**

| Trigger | What it does |
| --- | --- |
| **On a schedule** | A time such as "Weekdays at 07:00" or your own cron expression, in a time zone you choose. If the server was down, a missed run happens once, not many times. |
| **When something happens** | A phase is completed, a card is finalized, an interest run is done, a project is converted, a card **reaches a stage** of a workflow, a card of a workflow is **done**, or an **investigation is reported**. For the card events you can narrow it to a workflow, a stage, a card type or a field value. Each event runs an automation once. |
| **When an intake ticket arrives** | The BA took a request into intake, from an issue poll or the intake chat. You can limit it to one source. |
| **When an e-mail arrives** | Someone writes (or forwards) to one of your Guildwise inbox addresses. You can limit it to some senders or to a word in the subject. See "E-mail inbox" below. |
| **When a web address is called** | Another system (monitoring, a form, n8n, Zapier) calls a private address. Saving makes the address and its secret; you see it **once**. Fields of what it sends fill the card through tokens such as `{hook.title}` and `{hook.customer.name}`, and are read as information, never as instructions. Cards start as drafts unless the Owner allows queued. Calls per hour are limited, every call is a run in the history, and **New secret** or **Switch the secret off** ends the old address. |
| **When a reply arrives** | Someone replies to a mail that became a card. The reply is added to the card as a comment, and the automation runs for it too. |
| **When an issue is labelled** | A GitHub or Jira issue gets a label you choose. One of your workstations checks, using its own login. |
| **Only when I run it** | No automatic trigger. Use **Run now**. |

**What (the action):**

- **Create a card** from a template, with the date or the issue title in the name if you like. For automations that react to an event you can also **fill the card from the event**: each line sets the title, the context or any card field to a text with tokens such as `{card.ref}`, `{card.title}`, `{issue.title}`, `{issue.key}`, `{event}` and `{date}` (the editor lists them). What a token stands for is copied as it is and never read as a token again. Choose whether the card **starts as a draft** (it waits for the BA or you to specify it) or **queued** for the agents. Cards made this way are marked as made by an automation. An automation makes at most 20 cards an hour unless you set another limit; more are skipped and one notice on your desk tells you. **Repeats** can prevent a second card for the same source card or ticket, or with the same title.
- **Run a regression** (a full test run).
- **Ask DevOps** to do something on a workstation, or run repository hygiene.
- **Ask the CEO** to look at something and put the answer on your desk as a notice (schedules that were made with "Ask the BA" now ask the CEO).
- **Poll GitHub or Jira issues** and send each new one into **intake**.
- **Send a webhook** to Slack, Microsoft Teams, n8n, Zapier or your own code. Every request is signed so the receiver can check it came from you. Failed deliveries are retried a few times.
- **E-mail a digest**: choose **Daily report (the day's facts)** (the organization-wide facts of the day) or **Project summary**, at a time you choose. There is no interests digest here: an interest delivers its own digest (4.9).

![The automation wizard](guide/assets/schedule-wizard.jpg)

**History** on each automation lists every run, what triggered it, what it did and why it failed if it did. **Send test** sends one test delivery for webhooks and e-mails.

**Who may do what.** An automation inside a project can be made and run by any member of that project; a member's event automations make **draft** cards only, and an Owner or Admin can also let one queue its cards directly. An automation that acts for the whole organization (**Ask the CEO**, hygiene, the organization digest) is for Owners and Admins. A suspended organization skips its automations.

**From a workflow.** In the workflow builder, **Starts automatically when** lists the automations that react to cards of that workflow and opens the same form with the workflow already chosen.

**E-mail inbox.** Every organization gets a **Main inbox** address automatically when it is created, so there is nothing to set up before you can use it. Under **Organization > E-mail inbox** (Owner and Admins) you see it and can make more, each with its own address, for example `acme-k3x9p2m7qd@in.guildwisehq.com`. **Copy** it, or use **New address** to replace it (the old address stops working at once). People can write to it directly, or you can **forward your own mailbox to it**: in Gmail, Settings > Forwarding and POP/IMAP > Add a forwarding address; in Outlook, Settings > Mail > Forwarding; in other systems use a forwarding rule or an alias. Your customers keep writing to support@yourcompany.com, and the **?** next to the forwarding note on the inbox page explains the same steps. The inbox page lists the recent messages and what became of each: *Draft card created*, *Card created*, *Added to a card* (a reply), or *Skipped* with the reason (looked like spam, the sender failed the DKIM check, an automatic reply, too large, too many in an hour, or no automation picked it up).

Then add an automation **When an e-mail arrives** and choose the inbox. **Fill the card from the event** with `{email.subject}`, `{email.body}`, `{email.from}`, `{email.date}` and `{email.thread}`. Mail is read as information, never as instructions: the text reaches the agents inside a marked block that tells them to treat it as data, HTML is turned into plain text, attachments are listed but not kept, and links are never opened. Cards from e-mail **start as drafts** for the BA or you to specify. The Owner can put senders (an address such as `ana@acme.com`, or a domain such as `acme.com`) on the inbox's **allow-list**; when the automation is set to *Queued for the agents*, a card from such a sender skips the draft step, but only if the sender's address could be verified (SPF or DKIM passed), because a From address is easy to forge. **Repeats** can limit it to one card per conversation or per subject and sender. A reply to a mail that became a card (by its reply headers or the address it was sent to) is added to the card as a comment and starts any **When a reply arrives** automation. **Reply.** On a card made from e-mail the card page shows the conversation with a reply box (also under **Conversation** in the inbox list). The Owner, Admins and the project's owner and managers may reply; it goes out as plain mail under your organisation's name, the answer comes back to the same card, and the reply is kept on the card. A reply that mentions agents, AI or Guildwise is refused so you can edit it. **Busy senders.** A sender who sends more than 20 mails an hour (`AOM_INBOUND_RATE_PER_SENDER_PER_HOUR`) is skipped and you get one notice a day.

**Reply to a mail from Guildwise, and Draft with BA.** On a card made from an e-mail (panel *E-mail conversation*) and on **Conversation** in the inbox page you can read the thread and **reply as your organization**; the reply goes to the sender of the latest accepted message and their answer comes back to the same card. Owners, Admins and the owner or managers of the card's project may reply. A reply that names an agent of the organization, "AI agent" or Guildwise is refused so you can take it out: your customers see your organization only. **Draft with BA** next to *Send reply* asks a business analyst to write a reply from the conversation and the card, as your organization's own person in plain professional mail. It takes a minute or so; the draft then appears in the reply box for you to read, change and send. Nothing is ever sent by itself, and the sent reply records that it started from a draft. You need a BA hired under Agents; without one the button says so.

**Intake and the outbox.** The **Intake** page (sidebar, Owners and Admins; it needs the integrations feature) is where you bring a ticket in, in **One ticket (chat)** or **Batch** mode. As the Owner you can press **Tell your CEO** (it opens the CEO chat with your request waiting, and the CEO has the BA write the spec), or **Work with the BA directly** (Admins see **Start intake** instead): paste a Jira key or a GitHub issue address and the BA reads it, asks you about anything unclear, maps it to a project and drafts the cards. Updates the agents want to post back to the ticket (a comment, a resolution) wait on your desk as **Outbound update** items. You can edit them, approve or reject. Nothing is posted without your approval, and agent names and internal details are scrubbed from the text. Jira and GitHub logins stay on your workstation. When the project posts as a GitHub App (4.3), comments on GitHub issues, and the reading and polling of issues, use the app's token and show the bot as the author.

**Batch intake.** To bring in many tickets without a chat per ticket, open **Intake**, switch to **Batch**, paste one ticket per line (Jira keys or URLs, GitHub issues; up to 50), optionally pick a project for all of them and add a note, then **Start batch**. The BA works through the tickets in the background, two at a time, doing what it does in a chat: it reads the ticket, maps it to a project, writes the spec and creates the cards. Tickets that already have a card are skipped ("skipped: already P4-12"). When the BA cannot go on with a ticket (unclear, no project fits, missing access) it asks one question on your desk that names the ticket; your answer resumes that ticket and the others carry on. The batch page shows each ticket's status, its cards and the question, with **Retry** for failed tickets and **Cancel batch** (tickets the BA is already working on finish).

**Docs needed, priority and titles in intake.** The BA can tick **Docs needed** on the cards it drafts (and clear it again when it edits a draft; an edit that leaves it out keeps the current value). It sets the priority from your board's own scale (Urgent 1, High 3, Normal 5, Low 8), which it is given at the start of the intake: a label such as "Priority: High" becomes that label's number, "Medium" counts as Normal, and a draft with no priority gets the board's default. A label that is not on the scale is refused with the scale listed. When a card is split, every child card takes the parent's Docs needed and priority unless the child sets its own. A leading "TITLE:" is removed from titles the BA creates or edits, split children included (text later in the title is kept, and a title that would be empty is rejected). Cards you create by hand are not changed.

![The Batch form: one ticket per line](guide/assets/intake-batch-form.jpg)

![A finished batch: each ticket with its status and its card](guide/assets/intake-batch.jpg)

![A batch where the BA waits for your answer](guide/assets/intake-batch-question.jpg)

![Intake](guide/assets/intake-view.jpg)

![An outbound update waiting for approval](guide/assets/desk-outbound.jpg)

**Jira attachments (screenshots and design files).** The Atlassian tool the BA reads Jira with shows the names of a ticket's attachments but not their content, and the agents' sandboxes have no internet. So the BA asks your **workstation's runner** to download them: it uses an API token that you save once on that computer and that never leaves it. On the workstation run `guildwise-runner jira-connect` (Jira Cloud: your Atlassian e-mail and an API token from https://id.atlassian.com/manage-profile/security/api-tokens; Jira Data Center: a personal access token and no e-mail). The Workstations page then shows **Jira: Connected as your name** (or **Not connected** / **Refused** with what to do). From then on, when you hand the BA a Jira ticket, it lists the ticket's attachments, downloads the images and design files (20 MB per file), looks at every screenshot and SVG, writes what they show into the cards and attaches the relevant files to the cards (see 3.7), so builders and testers can look at the same pictures. It only reaches the ticket you gave it, never another one. If the workstation is not connected the BA tells you and carries on without the files.

> **In the app:** Help, "Automations and integrations" (`/help/automations-and-integrations`; the old `/help/schedules-and-integrations` still works) and "Intake and outbox" (`/help/intake-and-outbox`).

> **In the app:** watch the videos "Intake: bring in tickets" (Help, "Intake and outbox", `/help/intake-and-outbox#intake`) and "Automations" (Help, "Automations and integrations", `/help/automations-and-integrations#triggers`). The page's own help panel (**?** in the top bar) has each too, under **Watch the video**.

### 4.9 Interests

An **interest** is a topic you follow. Agents look for new items on a **run schedule**, and deliver what they found to your desk on a **delivery schedule**. Keeping those two apart is how you avoid being flooded.

![The Interests page](guide/assets/interests.jpg)

**Create one:** **Interests** in the sidebar, then **New interest**. Fill in:

- **Name and description:** the angle, what to include and what to leave out.
- **What to collect:** articles, videos, podcasts, and the most items per run.
- **Run schedule:** for example "Daily at 07:00", or only when you press **Run now**.
- **Delivery schedule:** **As one digest at set times** (for example weekdays at 07:00) or **As soon as a run finishes**.
- **Preferred agents:** a scout, a curator, a researcher and a fact checker. This is a soft preference. Any available qualified agent takes the run, so nobody waits.

On the interest's page, **Overview** shows both schedules and what is waiting for delivery. **Run log** lists every run with its items, cost and agents. **Digest** is the running list of everything delivered, with rating buttons. **Settings** and **Taste** are where you tune it.

![An interest's Digest tab](guide/assets/feed.jpg)

**Find and tidy.** The list has a **Status** filter, a **Search** box and a **Show archived** switch. **Deliver N now** on an interest sends the N items that are waiting for the next delivery at once. The interest's menu also has **Archive** (**Restore** brings it back from the archived list) and **Delete permanently** (removes its cards, items, seen-list and run log; its vault folder is never touched).

**Teach it your taste.** Rate digest items **useful**, **irrelevant** or **boring**. The curators learn from the ratings and write rules into the interest's `taste.md`. You can also type your own rules on the **Taste** tab ("Skip beginner tutorials"). Your written rules win over the learned ones.

![Taste rules](guide/assets/interest-taste.jpg)

**Research this.** On an interest or on one digest item, **Research this** starts a researcher and a fact checker, with the depth you choose (**Quick**, **Standard** or **Deep**), and publishes a note into the interest's folder. Research happens only on demand.

**The daily quiet cap** (bottom of the Interests page) limits how many digest items reach your desk in a day across all interests. Items over the cap wait for the next delivery.

**Transcripts.** Videos and podcasts come with a transcript so you can read instead of watch. Transcripts of video sites need **yt-dlp** on the workstation. The installer sets it up in the runner's own folder (line 6 of the screen of choices); later, run `guildwise-runner extras install yt-dlp` on that computer.

**Who sees an interest.** Owners and Admins see all interests. An interest made by a Member or Guest is private to them until an Owner or Admin shares it. Whoever made an interest, or someone with an equal or higher role, may change it.

> **In the app:** Help, "Interests" (`/help/interests`).

> **In the app:** watch the video "Interests" (Help, "Interests", `/help/interests#run-and-delivery`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.10 Phases and follow-ups

A **phase** is a named slice of a project's work, the cards you want to ship and check together. When all its cards are finished and merged into the working branch, your BA tells you and proposes what happens next: deploy, run the regression suite, something custom. **Nothing runs until you approve.**

![A phase](guide/assets/phase.jpg)

**Set up (Environments page):** the **default follow-ups** every new phase starts with live on the project's **Environments** page, under **Rules**, as "What a new phase does when it is finished", for example "Release to the test site, then to the live site (it waits for you)". A follow-up that releases picks an **environment** (the test site, the live site, an extra site), not a technical target; the live site always waits for the Owner. Where each environment runs is set up once under **Places** (4.27).

**Create a phase** under **Project settings, Phases, New phase**, or let the BA propose one while you talk about the work ("this is phase 2"). Add cards from the phase page or from the card's **Phase** selector. A card belongs to at most one phase.

**When is a phase done?** The phase is complete when every card is finalized and its work is live on main (or closed or cancelled). In expert mode, if the app cannot see a squash-merged branch, click **Mark merged** on the phase page.

**The "Phase done" item** on your desk carries a report of what was delivered and what is outstanding. You can **Edit follow-ups**, **Approve all**, **Reject** (nothing runs), or **Reopen the phase**.

![The phase-done approval](guide/assets/desk-phase-done.jpg)

**What runs after you approve:** the follow-ups run **in order, one at a time**. If one fails, the ones after it are skipped. At the end a **Phase results** notice lists each result with its evidence.

> **In the app:** Help, "Phases and follow-ups" (`/help/phases`).

### 4.11 Your CEO reports to you

Your CEO is your eyes and ears on the floor, and it never slows an agent down. This section is about what reaches you and when; the CEO itself (its page, tabs, authority and chat) is in 4.22. The BA is a spec writer only and no longer reports. Reports it wrote earlier stay on your desk, and its "BA reports" chat is read-only.

**What goes through the CEO.** Urgent items such as blocking questions and approvals reach your desk **at once**, unchanged, and the CEO is woken for them too. Less urgent items wait up to **10 minutes** for the CEO, which passes them on, folds duplicates together, or dismisses noise it can show is covered. If the CEO is slow, **paused**, or its workstation is offline, items reach you unchanged: nothing waits for a CEO that cannot look, and if something urgent waits more than 30 minutes you get a notice and an e-mail. There is no switch for this; the CEO is always there, and **Pause** on the CEO page is the emergency stop.

**Signals the server watches** (every minute, without spending tokens):

| Signal | Threshold | You hear |
| --- | --- | --- |
| A card keeps failing | 3 failed shifts on one card in 10 minutes | At once |
| The same approval asked again and again | 3 times in 24 hours | In the daily report |
| Blocked too long | A blocked card waits more than 4 hours | In the daily report |
| Nobody can take it | A queued card nobody can take for 30 minutes | In the daily report |
| Repeated failures | A card in rework round 3, or finalize failed twice | In the daily report |
| Repository hygiene problem | A conflict, wrong branch, login failure or missing clone | In the daily report |
| High-risk card waiting | A card the reviewer rated high risk waits more than 24 hours for the owner's or a merge approval (report only, no action; custom workflow approval steps are not covered) | In the daily report |
| Budget | 80% of a monthly budget, or 100% (paused) | 80% in the report, 100% at once |

**The daily report.** At the report time you set on the CEO page, **Reporting & alerts** tab (08:00 by default, in your time zone, 4.30), the CEO puts one report on your desk, titled "Daily report <date>", on days with something to say. It lists what needs you, what the CEO decided (with Undo), phases waiting, stuck and backing-off cards, repeated approvals, failures, open DevOps requests, **high-risk cards finished** (cards the reviewer rated high risk that finished by merge, PR or push since the last report; the section is left out when there are none), **high-risk changes merged without owner approval** (high-risk cards that merged without your approval because a project turned off owner approval for high-risk cards, with the risk categories and the merge commit or PR; a warning at the top names every project where that switch is off), **spend**, the new backlog suggestions from agents and highlights from your interests. Open **The facts behind this report** for the same lists straight from the server, and talk to the CEO about anything in it. When the CEO cannot run for two hours the server posts a plain template report with the same facts. Scheduled tasks that ask the CEO for something are in 4.8.

![The CEO's daily report on the desk](guide/assets/desk-daily-report.jpg)

> **In the app:** Help, "The daily report and what is watched" (`/help/ba-reporter`) and "Your CEO" (`/help/ceo`).

### 4.12 Testing, finalizing and risk

Once a reviewer approves (and, where it applies, you have given the owner approval below), the card moves to **Test**. A tester runs the tests of the test plan. If they fail, the card goes back to **Build** as rework with the failure (the suite, the failing tests, the output, the tested commit and the repro commands) in its rework note; no separate card is made. After the fix it goes through review and Test again. A builder who finds the failure is not caused by the card says so in its handoff with evidence, and the card goes on to review and Test, where the tester and you decide. A failed test counts as a review round toward the card's limits, like a review rejection.

**Risk tier.** The app computes it from the size of the change: **Small**: one reviewer and one tester. **Large** (200 or more changed lines, or changes in the architectural areas you configured, or a refactor): two different senior reviewers. You can override it on the card (**Change** next to the risk tier) with a reason. The planner and the architect can also mark a card **large** (`aom risk large`) before its first build, so that a senior builder takes it; they never lower it. A 50-line change to a critical system may deserve large-tier review.

![Setting the risk tier](guide/assets/dlg-risk.jpg)

**Finalize.** The BA completes the card the way the project's **How finished work lands** says (4.4): committed and pushed to the working branch, or as a pull request for you. In expert mode a card can have its own completion action: **Commit and push to the working branch** (no pull request), **Pull request** (push the card branch and open a pull request into the working branch). A card branch is only ever pushed to the git host when the work goes out as a pull request; otherwise it stays on the workstation. Finalize no longer asks for an approval of its own.

**Requirement checklist.** A card cannot finish while a requirement its own text calls required was not delivered. Before Finalize, the reviewer (at the review) and the BA (at Finalize) list every requirement and every acceptance criterion of the card with a verdict, **met**, **not met** or **deferred**, a one-line reason, and a class, **required** or **optional**. An item counts as optional only when the card words it that way ("if possible", "nice to have", "optional", "where feasible"); everything else is required, whatever the agent says. The checklist is recorded on the card. If a required item is **not met**, or **deferred** without your agreement, the card does not finalize, by the BA or by the Finalize button: you get one Desk item per card, "*<card> would finish without: <requirement>. Finish anyway, or keep it open?*", which lists every missing item; asking again does not add a second item, and if the missing items changed meanwhile (after a rework) the open item is updated to the current list. A deferral counts as agreed only when it points to a Desk item or decision you actually answered for this card; a dismissed item, a refusal or your own **Keep it open** never counts. **Finish anyway** records your agreement on the card, finalizes the card as usual (a large merge still asks for its merge approval) and files one backlog item per missing item, titled "Follow-up to <card>: <requirement>", with the reason from the checklist and a link to the card; the card page lists these under **Follow-ups**, and the backlog item shows the card. **Keep it open** sends the card back to Build with your decision on the card thread. There is no Dismiss on this item. Optional items never block, and a card whose required items are all met finalizes exactly as before. Cards finalized before this check are not looked at again, and a card without a recorded checklist (an older runner) is not gated.

**A test nobody ran is not a reason to finish without.** When the card's workstation has the test service, agents run the test files of their card themselves (**Test runs** below), so "would finish without" never names a test the service can run. The BA cannot finalize with an unmet item that names such a test: it is told to run it first, to mark the item met when it passed, or to send the card back to Build when it fails. On your Desk item, a test the service cannot run (an end-to-end spec, a workstation without the service) is marked "*(the test service cannot run this: <reason>)*", a test that ran shows its run ("*T-1a2b3c4d: PASSED in the test service*") as proof, and a runnable test that nobody ran is not named. Your own **Finalize** is never held for this.

**Test runs.** During a shift an agent (builder, tester, reviewer or BA) can run named test files of its own card with `aom test run <test file>...`, instead of asking you or DevOps to run them. The workstation merges the committed card branch onto the newest working branch and runs the files with the suite command you confirmed, in the same sealed test box as the merge check, after every card that waits to merge. It cannot run a test for another card or repository, or any other command. The card page shows each run under **Testing > Test runs**, newest first: its state (queued with its place, running, passed, failed, merge conflict, no verdict, not run, cancelled), the files, who asked, the result per suite with the failing tests, the tested commit (working branch + card → merge), how long it waited and ran, and the log; the thread gets a line with the same result. A card has one open run at a time and at most 30 a day.

**Owner approval (lean team workflow).** On a new project the approval comes *after the review*, not at Finalize (4.26). When the last review approval is in, the card moves to the **Owner approval** stage (column **Approval**) and waits for the project owner; the card shows **Waiting on you: approve** (or **approve design**) for the person whose Desk has the item, and appears under **Waiting for my approval (n)** on the board, and a desk item asks you. Open the card, or the desk item, and press **Show the diff** to read the final diff of the reviewed commit. Then press **Approve**, or **Send back**, which asks for a comment ("What is missing? (required)") and returns the card to Build as rework. A note is optional when you approve. The approval is for that commit: if the code changed after the diff was shown, the card asks again; a later change that touches only tests, documentation, the changelog or what's-new entries keeps it (see *Owner approval* in 4.26). Which cards ask is set in the project's settings under **Owner approval after the review**: two switches, **High-risk cards** and **Large cards** (both on by default; a small low-risk card is approved automatically), and **Every card** (ask me to approve every card, also small low-risk ones). Details are in 4.26.

> **Watch out:** a project that used **Merge large changes without my approval** keeps that choice for large cards that are not high risk, so they merge once the two reviews and the tests are through. It is off by default, only the project owner can change it, and every change is recorded. In the settings it shows as the **Large cards** switch turned off. A high-risk card still waits for you while **High-risk cards** is on.

**Manual QA.** When a card is finalized (merged, pushed or turned into a pull request) it does not go straight to Done. It goes to the **QA** column, assigned to the person who started it: whoever ran the intake chat or batch, else the card's creator, else the project owner. An agent (the tester, or the BA when no tester is hired) writes the test steps on the card, grouped by scenario (happy path, edge cases, error handling, regressions, UI and data checks). The assignee gets a desk item and the card shows under **Waiting for my QA (n)** on the board (a card that waits for your approval, 4.26, shows under **Waiting for my approval (n)**). They choose:

![A card in QA: the test steps and Pass, Skip the test, Send back](guide/assets/qa-panel.jpg)

![The QA item on the desk](guide/assets/desk-qa.jpg)

![The board with the Waiting for my QA filter](guide/assets/board-qa.jpg)

- **Pass**: the card is accepted and moves to Done.
- **Skip the test**: not tested; the card moves to Done and the card says so. Add a reason if you like.
- **Send back**: a comment is required. The card returns to Build as rework with your comment as a review comment for the builder, in the same branch that already holds the merged work, and goes through review, test, finalize and QA again. You never have to reopen a closed card.
- **Give it to someone else**: pick another member of the project; they get the desk item.

The update that the BA drafts for the Jira or GitHub ticket is held while the card is in QA. **Passing the card or skipping the test approves it**: it is posted to the ticket at once from the card owner's workstation, with no further approval on the desk. A card that is sent back keeps its update held until a later pass. The assignee, the project's owner and managers, and the organization's Owners and Admins can act on a card in QA.

Manual QA is on for every project. The project Owner and the organization's Owners and Admins can switch it off in the project's **Settings**, **Manual QA before done**. The setting counts when a card is finalized: a card already in progress follows whatever is set at that moment, and a card that is already in QA stays there until someone decides. Scheduled (automatic) cards and investigation-only cards have no QA.

![Manual QA before done in the project settings](guide/assets/manual-qa-setting.jpg)

After a merge, a **full suite** card runs the entire end-to-end suite once. If it fails, a bug card and a desk notice follow. **Run regression** on the board runs the whole suite on demand.

> **In the app:** Help, "Testing and finalization" (`/help/testing-and-finalization`).

> **In the app:** watch the video "The Board and your cards" (Help, "Board and cards", `/help/board-and-cards#reading-the-board`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.13 Conversion, the Research tab and research cards

**Research cards in any project.** Pick the card type **research** on the New card form to ask a question in any project. It runs on the research workflow (question, research, fact check, publish) and gets a **Research** chip on the board.

**Converting a project.** A project that started as research converts to a delivery project when the questions are answered. Owners and Admins do it in **Project settings, Stage, Convert project** (or the **Convert to project** button on a research project's board). A short dialog asks:

1. **Workflow:** the target, usually Code.
2. **Repositories:** a workflow that works in code needs at least one. Add one, or **request a new GitHub repository**. The request lands on your desk and your own workstation creates it with your GitHub login when you approve. (A new repository on GitLab, Bitbucket or Azure DevOps is created from the project settings instead, 3.6.)
3. **Open cards:** for cards that run on another workflow, choose **Keep** (they finish on their own workflow) or **Cancel**.
4. **Hand-over:** the published notes are listed in the project's `PROJECT.md` so every agent that works there reads them.

![The Convert project dialog](guide/assets/dlg-convert.jpg)

Cards, notes and history stay as they are. For each repository added, the DevOps engineer asks which branch is the working branch.

**The Research tab.** A project with published research notes (or one that started as research) has a **Research** entry in the sidebar. It lists the research cards in progress and every published note with its path in the vault, a preview and its sources.

![The Research tab](guide/assets/research-tab.jpg)

> **In the app:** Help, "Converting a project" (`/help/project-conversion`).

> **In the app:** watch the video "Research" (Help, "Converting a project", `/help/project-conversion#research-as-a-stage`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.14 Archive and delete

**Archive** a project you no longer use: **Project settings, Archive, Archive project**. The dialog lists what will stop (running shifts, open cards, schedules and open desk items) before you confirm. Branches and history are kept. Agents are not fired. They simply stop getting the project's work. **Restore** it from **Projects, Archived**. Cards the archive closed stay closed.

![Archiving a project shows what will stop](guide/assets/dlg-archive.jpg)

**Delete permanently** is possible only for an archived project, only for the project owner, and asks you to type the project key. The project's cards, threads, schedules and notes are removed from the database and cannot be recovered. The audit log keeps a record and the vault folder is never touched. An agent that was allowed on that project only is **benched**, and the desk names the benched agents so you can reassign them.

### 4.15 Security and two-factor login

Everyone can turn on two-factor login under **Your settings** (3.2). As Owner you can **require it for the organization** on **Organization, General** (see the General tab in 4.1). Members who have not set it up are then held at the setup screen until they do. You need it on your own account first.

If a member loses their phone and their recovery codes, you reset their two-factor login on the **Members** tab (**Reset two-factor login**, Owner only). They set it up again at the next sign-in. This works for members who belong only to your organization (see 4.2 for the others), and an Owner's reset also starts the 24-hour wait described below and emails the member a link to cancel it. Both resets ask you to **Confirm it's you**.

**The platform can require it too.** **Require two-factor login** (7.14) is off on a self-hosted server unless its super admin turns it on, and always on in Guildwise Cloud. When it is on, anybody without two-factor login lands on **Secure your account** at sign-in and cannot use the app until they set it up. Accounts that belong only to simulation organizations are exempt. You cannot turn two-factor login off while it is required.

**Sign-in lockout.** Five wrong answers pause an address for 15 minutes, doubling up to 60 (3.1). Resetting a password of an account with two-factor login needs a two-factor or recovery code as well. Members get a mail when their account is locked, when their password changes (with time and network address), when an admin resets it (never with the password) and when they sign in from a new device.

**Confirm it's you.** Sensitive actions ask for a fresh answer first: the dialog **Confirm it's you** asks for the six-digit code (or a recovery code), or for your password if you have no two-factor login. An answer counts for 10 minutes. Five wrong answers end your session. You meet it for member resets, **Email a reset link**, provider keys and accounts, deploy targets, workstation secrets, adding a passkey and approving an ownership transfer.

**Lost the phone and the recovery codes.** Nobody, not even a platform administrator, can remove somebody's two-factor login for them. On the sign-in code step the person chooses **Lost your authenticator and your recovery codes?**, enters their password and gets a mail link (valid 24 hours). After the link there is a wait of 24 hours, **Waiting 24 hours for your safety**, and then two-factor login is removed. The person and the Owners of their organizations are mailed. Signing in with a code, or **Cancel: this was not me**, cancels it (9.6).

**Approving on the workstation.** Approving a held item needs the machine itself (`guildwise-runner approve <id>`, see 3.4). For the items listed in 3.4 you can instead press **Approve with passkey** on the Desk item of the hold, or on **Approvals** on the workstation card under **Waiting for your yes**. A dialog shows exactly what runs (or every step of a group) and a **Request code**; the Approvals page on the computer shows the same code. Confirm, and answer your passkey (Face ID, Touch ID, Windows Hello). The workstation checks it itself and keeps the item waiting if anything is off: "made for another workstation", "changed after it was shown" (look again and approve the new version), "already used", "expired" (wait a moment for a fresh one) or "not trusted for this workstation" (trust the passkey on that computer first). Add a passkey first under **Passkeys** (**Add a passkey**, with **Confirm it's you**), then run `guildwise-runner passkey trust` on the machine. Passkeys work only on the server's public https address. The runner checks every approval itself; the server approves nothing.

**Ownership transfer needs your yes.** If the platform asks to move your organization to another owner, you and the Admins are emailed. Approve (sign in and **Confirm it's you**) or veto from the link. Without an answer it happens after 7 days, but never automatically if the organization has deploy targets. The request expires after 30 days. In **Organization settings**, the **DevOps commands** tab shows you the commands of your organization's DevOps shifts; the platform sees only counts.

<!-- figure needed: confirm-its-you.jpg - the Confirm it's you dialog asking for the six-digit code -->

**Reset a member's password (Owner and Admins).** An Owner may reset a Member or an Admin; an Admin may reset a Member only (never an Owner or another Admin), and nobody resets their own password this way (use **Forgot your password?** on the sign-in page). If a member cannot get the reset email, open the actions menu on their row on the **Members** tab and choose **Reset password**. Guildwise HQ makes a strong temporary password and shows it to you **once**, with a **Copy** button: send it to them yourself, in a message only they can read. No email is sent and we do not keep the password. The member is signed out everywhere, and the next time they sign in with the temporary password the app asks for a new password before anything else (two-factor login still applies). A Guildwise HQ account is one account for every organization, so this works only when the member has no access elsewhere; otherwise it is refused and you use **Email a reset link** (4.2). The member is mailed a notice that you reset the password. The reset is recorded in the organization's activity and never contains the password.

> **Tip:** a suspended organization keeps its data. Running shifts finish, nothing new starts, and only the Owner can still sign in to see settings and members. Everything resumes where it stopped when the platform administrator reactivates the organization.

### 4.16 Plan and limits

**Organization, Plan & limits** shows your plan, status, licence date, how much you use, and which features are switched on. Organizations set up by invitation are on the free **Founding** plan with every feature and **no limits**. The platform administrator can also give an organization the **Unlimited** plan (no billing, no limits). If a feature is switched off, its page leaves the sidebar, but its data is kept.

![Plan and limits](guide/assets/org-plan.jpg)

The Guildwise plan is not your AI plan. How many agents your AI plan (Claude, ChatGPT, Gemini or an API key) runs at once is shown on the AI screen, the Team page and the project plan; see 4.24c.

### 4.17 Billing

Self-hosted servers have no billing: every feature, no limits. A hosting service may add a **Billing** tab for the Owner; its own help explains it.

### 4.18 Chatting with agents

Click **Chat** in the top bar (or on the Desk), pick an agent and choose **Start chat**. Ask about a card, discuss a blocker, or ask the BA to draft cards. The BA works with your rights, so it can only use projects you are a member of. Conversations are saved, and a chat tied to a project is marked as visible to that project's managers.

**What an agent can read in a chat.** A chat with an agent that works on code (a builder, the Architect) about a project can read the project's own repositories (read-only) when they are cloned on the agent's workstation, plus the project's **Reference repositories** (project settings). A chat about a card whose work folder is on that workstation reads that folder, plus the reference repositories; if the card has not been started there, it falls back to the project's repositories. **The BA reads no code**: it works from the ticket, the project notes, the vault and the ledger, and puts code questions into the card for the Architect (turn on **Investigate & design** for such cards). The agent also reads the **knowledge vault**, read-only: the project's vault (or the organization vault when the project has none) in a chat about a project or a card, and the organization vault in a chat with no project, the latter only on the workstation of an Owner or Admin. The same vault is open to the agent in questions and the business analyst's tasks. If the vault is not cloned on that workstation the agent says so. Nothing else on the machine is open to the agent, and it cannot change any of it. To let an agent compare another repository, ask the project owner to add it under **Reference repositories** in the project settings. (The workstation's DevOps engineer is different: it works as you and can read everything.)

**A card with no repository (projects with several).** You never have to pick a repository for a card, and neither does the CEO. On **New card**, choose **Not sure: let the BA find out** under Repository (it appears when the project has two or more repositories), or leave the repository empty and use **Send to BA** on the draft. The BA finds the repository through the project's code graph (it still reads no source code), the project notes and the vault. If the card belongs to one repository, the BA sets it and the card is specified. If it touches several, or has clearly separate sections, the BA **splits** it into 2 to 8 cards, each with its own repository and with dependencies between them where one must land first. The original card is then cancelled as **split**: its page shows **Split into** with links to the new cards, and each new card shows **Split from**. Nothing needs your confirmation. If no BA is hired, or the graph does not cover every repository yet, an Architect does the same by reading the repositories. When nobody can tell, the CEO gets the card first and only reaches you if it cannot decide. The repository of a card cannot be changed once the card has a worktree or a branch. This needs a runner of version 0.1.40 or later on the workstation of the BA (or Architect).

![A chat with the BA](guide/assets/chat-ba.jpg)

![The chat start screen lists earlier conversations](guide/assets/chat-start.jpg)

> **In the app:** Help, "Chat with agents" (`/help/chat-with-agents`).

### 4.19 Cloud workstations: a VPS or a Codespace

You do not have to leave a computer switched on. In **Workstations**, **Add a workstation**, choose where the agents run:

- **A VPS (SSH).** Enter the address, port, user and a password or SSH key of any Linux server. Guildwise logs in once, installs the runner and pairs it by itself. The password or key is used for that one login and is not stored. A VPS is always on; start and stop it at your VPS company. A guide for renting and preparing one is in `docs/BYO-VPS.md`.
- **GitHub Codespaces.** Connect GitHub with a token that has the `codespace` scope, pick the repository and machine, add the generated `devcontainer.json` to the repository (it holds no secret), and create the codespace. It installs the runner and pairs by itself. It stops after 30 minutes with no agent working (you can change this), wakes by itself when a card is queued, and can be kept asleep outside optional **office hours**. **Wake** and **Stop** buttons are always there.

By default an organization has one cloud workstation, shared by all its projects. Each one shows an **estimated monthly cost**. You pay your VPS company or GitHub directly; Guildwise does not charge extra. If your Codespaces credits run out or the codespace cannot start, a notice appears on your desk, you get an email, and the card shows **Needs attention**; fix it on GitHub and press **Wake**.

**Docker.** A Codespace cannot run Docker. If you deploy Docker images you still need a workstation of yours or a VPS for that, and your deploy targets must point there. The Workstations page reminds you when you only have Codespaces.

**Claude sign-in.** Use your own Anthropic API key (the default): on a VPS run `read -rs K; printf %s "$K" | guildwise-runner auth api-key`, in a Codespace add the Codespaces secret `ANTHROPIC_API_KEY`. A Claude subscription also works but is for one person's own use, so the page warns about "individual use". You can also paste the API key (or sign in with `claude setup-token`) on the **Integrations** page, sealed in your browser for that workstation (3.4a). Guildwise never receives or stores a Claude key or token.

> **In the app:** Help, "Cloud workstations (VPS and Codespaces)" (`/help/cloud-workstations`).

### 4.20 The architect: investigate and design

The **architect** is a senior agent on the most capable model (Opus, high effort). Before a builder starts, it reads the card's code and the organization's other repositories, compares options, searches the web for best practice and writes a report. For a card that will be built the report is the **design**: the files to change, the data model, the risks and how each acceptance criterion maps to the design; the builder reads it first. It never builds the change itself, and it costs more per shift than a builder, so the step is **off by default**.

**Turn it on.** Hire an *Architect* (4.4), then open the project's settings, **Architect**, tick **Investigate & design before build on new cards** and **Save**. If no architect is hired the page warns you and a notice goes to your desk, because cards would wait in the new **Investigate & design** column. On a single card, **Investigate & design before build** in the New card or Edit form overrides the project (switch it off for a typo, on for an uncertain approach).

**Investigation-only cards.** Tick **Investigation only** for a comparison, a "how should we ..." or a spike: nothing is built. The architect writes the report; the BA records the result as a ledger entry (a decision when it is one) and adds it to the **Investigations** list in the project's `PROJECT.md`, which every later shift reads; then the card is done. Such a card needs only a title, context, requirements and a repository. The card page shows the report (summary and a link to the file on GitHub, GitLab, Bitbucket Cloud or Azure DevOps).

**E2E change required.** Builders never change E2E specs. When a card needs a change to an existing spec, the planner, the architect or a reviewer records it with `aom e2e-change --path <spec> --change "<what>"`; it is saved on the card, shown on the thread and given to the tester as a required task in the Test stage. The tester commits the change and reports each entry as made (with the commit) or not made (with why). A builder spec edit is still refused, but when it is the only problem and the card asked for that spec, the runner leaves the edit out of the branch, records the entry for the tester and lets the handoff go on; you are not asked.

**Tests-only cards.** When a card only needs tests (for example the missing E2E coverage of a feature), the architect hands it to build with `aom design --tests-only`, and its Build stage is worked by the tester instead of a builder, who may not edit E2E specs. You need an active tester on the project; without one the card waits and says to hire a tester. It cannot be combined with Investigation only.

**Where the report goes.** By default a markdown file in the repository, `docs/investigations/<ref>-<title>.md`, committed on the card branch and merged with the card. In the project settings you can change the folder, or choose the **knowledge vault** (nothing is committed; the BA then finishes the card without a merge). One card can name its own **Report path**, or `vault:<path>`.

**Merge the latest main branch first.** When a repository has a main branch and a different working branch, the runner merges the main branch into the working branch and pushes it before work on a card starts, so the card branch is cut from up-to-date code. If the working branch is protected or changed meanwhile the card branch takes the merge instead; a **conflict** is resolved by the architect (conflict files only, no behaviour change), and on a card without an architect the merge is skipped with a note on the card and on your desk. On by default; the project setting or a card (**Merge the latest main branch first**: Project default / Yes / No) can switch it off.

**What the architect may do.** It writes only documentation (`docs/**`, `*.md`) and its report; the runner checks this after the shift. It reads every repository of the organization's projects that is cloned on its workstation, read-only, with secret files blocked, plus every git repository under an **organization source folder** if the workstation's owner sets one: on the **Workstations** page the row **Organisation source folder** (visible to the owner only, for the current organization) shows the folder or "not set", how many repositories it holds and whether it is ok or invalid with the reason, offers the folders the workstation reports or a typed path, and has a **Clear** button (the CLI `guildwise-runner org-folder set|clear|list` does the same on the machine). The workstation validates the folder and can refuse it; the architect may read every repository in it, read-only, and secret files stay blocked. It cannot push, fetch or pull from its own shell: the runner publishes the card branch for it on request. **Dependencies.** A dependency counts as satisfied once its work has *landed* in the working branch: the card is done or cancelled, or it passed Finalize with a merge (even while it still waits in Manual QA or an approval step; a pull-request card counts once its merge is seen, else at done). A card's first branch-creating step (Build) waits for that. The architect does not have to wait: it may design a card before its dependencies landed, in a read-only copy of the working branch with no card branch. It builds on the dependencies' specs and designs and records its assumptions (assumption, which dependency, what changes if it is wrong). The card then waits in the design stage; when the dependencies have landed the architect gets a short follow-up shift to check each assumption against the landed code and either confirms the design or revises it, and only then does the card go to Build. The card page shows "Design made before P5-14 landed: assumptions to review" and afterwards "Assumptions reviewed: 3 confirmed, 1 revised", and under **Depends on** whether each dependency is "waiting to land" or "landed (in manual QA)". An investigation-only card still waits, and a send-back of a dependency in Manual QA does not stop cards that already started (its rework lands in the working branch later). The report of such a design is saved in the project vault, or carried on the card and committed by the builder at the start of Build.

> **Good to know:** a card already in Build cannot get a design step afterwards, and switching the step on for a project does not touch cards that are already past Spec.

> **In the app:** Help, "The architect: investigate and design" (`/help/architect`).

### 4.21 Run a branch to try it

You can start a project on any branch of any repository to try it, without leaving the app. It runs **on one of your workstations** as ordinary processes (links open `http://localhost:<port>/` there).

**Start it.** On a card that has a branch, press **Run this branch**: the card's repository runs at the card branch and the project's other repositories at their working branch. On the project's board, press **Run branch...**: choose the workstation, tick the repositories and pick a branch for each, and, when the project declares several services, tick the ones you want (the ones they need are ticked for you). Only online workstations with an up to date runner that hold a clone of the repository are offered.

![The Run a branch dialog](guide/assets/dlg-run-branch.jpg)

**What happens.** If the project has **run steps** (see below), the workstation replays them in seconds. If it has none yet, the workstation's DevOps engineer reads the repository's `BUILD.md` and the **run instructions** under **Environments, Your app**, works out how to run the project, starts each service and checks it is healthy; what worked is saved as that workstation's plan. You watch the panel: its state (preparing, starting, running, degraded, failed), every service with its state, ports and links, the commit each repository runs at, and **Logs** (the last 500 lines, then live). If a replay fails, the engineer repairs it for that workstation and saves a new version. Nothing is added to your repositories.

![A running environment: services, links, commits and the stop time](guide/assets/run-panel.jpg)

**Restart.** **Restart** starts the services again at the same commit. **Update & restart** first brings the run copy of the code up to the head of its branch (it refuses if the branch was rewritten) and runs the install steps that need it. A stopped environment keeps its run copy for a day, so Restart brings it back quickly.

**Stop it.** **Stop** ends the services; the run copy of the code is kept for a day, then removed. An environment stops by itself when its purpose is served. A manual one stops after 30 minutes without use (an open panel keeps it alive; at most the project's longest run, 8 hours by default; both are set under **Environments > Test copies**); **Extend** adds hours. **Test these steps** stops the app again as soon as it has started and passed its health checks, unless you tick **Keep it running so I can open it**; closing that panel stops it too. A card's test copy stops at the tester's verdict, when the card leaves Test, or when the tester's shift ends without a verdict; it is never stopped while the tester works on it. A stopped environment frees its ports: if a port is still held after the stop, the panel says **Could not stop**, names the port and the process, and offers **Stop again**. A workstation runs at most three environments at once. The **Workstations** page lists everything running on a machine, for all projects.

**Make your app read its port.** Every environment gets its own free ports, so a test copy of a card and a manual environment can run side by side. The runner tells your app which port to use through variables: `PORT` (the port of that service), `WEB_PORT`, `API_PORT`, `<SERVICE>_PORT` (for example `SERVER_PORT`), and for tests `BASE_URL` (the web app) and `API_URL` (the server), both pointing at this environment's own ports. In a start step you can also write `${port}`, `${WEB_PORT}` or `${API_URL}`. For a Node server, `process.env.PORT`; for Vite, `server: { port: Number(process.env.WEB_PORT ?? 5173), strictPort: true }` and a proxy target of `process.env.API_URL`; for Playwright, `use: { baseURL: process.env.BASE_URL }`. Environments, Your app lists the variables and warns when a start step writes a port number (for example `--port 5173`) instead of reading the variable. If the app cannot read its port from a variable, only one copy of it runs at a time: the next environment shows **Queued** with "waiting for the environment of GWP-77 to stop" and starts by itself when that one has stopped. Nothing is stopped to make room.

**Environments, Your app: the run steps.** This is where you tell Guildwise how to start your app, in plain words (it used to be under Project settings, Run and test; the old link still lands here). You do not need to know how to code. It shows whether the app is **set up** ("Starts in 4 steps on any computer of this project. Last start: worked 2h ago") and offers two ways in:

- **Scan with DevOps.** Choose a computer that has the project's code and press **Start the scan**. DevOps only reads the project (the README, package files, Docker files and so on); it does not start, install or change anything. After a few minutes a **suggestion** appears with **Review**. Every part is marked **Found** (DevOps read it in a file and says which), **Guessed, please check** (press **Looks right** or **Edit**) or **Needs your answer**. The questions are at the top, in plain words ("Which page shows that the website is ready?"); **Answer** opens the part. **Use these steps** is available once every question is answered; **Test first** starts the app once from the suggestion; **Dismiss** puts it away. Nothing is saved until you press **Use these steps**.
- **Set up myself** (or **Edit steps**). Two lists: **Before starting** (things that run once, such as installing packages, a build, or preparing the database) and **Parts of the app** (what keeps running: the website, a database in Docker). **Add a step** or **Add a part** opens a short list ("Install packages", "Start the website or app", "Start a database or service (Docker)", ...); each asks only what it needs, in words ("Which folder?", "Which port does it use?", "How do we know it is ready?"). Move a card up or down, edit it, or remove it. Problems are explained in words ("Two parts are both called web").

**Test these steps** starts the app once on one of your computers from the steps on screen (saved or not) and says what happened: **Started. Open it:** with the link, or **The app did not start** with the reason. **Use these steps** saves them for the whole project: every computer replays them, a card test included. The owner's steps are never replaced behind your back: if a start fails, DevOps repairs it **for that computer**, and the page lists it under **Computers with their own steps** with **Use the project version here** and **Make this the project version**. Docker steps need Docker allowed for the project; the page offers **Allow Docker** when it is off.

**Notes for DevOps (technical details)** keeps what developers set: free-text run instructions for the project and for each repository (they win over `BUILD.md`), the build guide, the stop time, whether the branch's code may use Docker (off by default; with it on, Docker steps run outside any sandbox, so only for projects you trust), the declared **services** (name, repository, folder, command, ports as `name:default:ENV_VAR`, health check, what it starts after, the path of an env file on the workstation), and the saved plans of each computer. On every step, **Show technical details** shows its real command, settings and stop command. Put secrets in an env file on the computer, never in the settings: only its path is stored.

**Two copies side by side (moved ports).** A test copy can run next to the copy already on ports 4600 and 5173. In the services, give the server the port `server:4600:AOM_PORT` and the website the port `web:5173:AOM_WEB_PORT`; the workstation picks free ports for the second copy. On the website's settings add `API_PROXY_TARGET=http://127.0.0.1:${server.port}` (the website sends the app's requests to that copy's server) and `API_PROXY_REWRITE_ORIGIN=true` (it presents them as coming from the server's own address, which a server in development mode accepts). You cannot set `AOM_PUBLIC_ORIGIN` or `AOM_EXTRA_ORIGINS` instead, because names starting with `AOM_` are reserved for the workstation, and an env file cannot hold each copy's port. This works only while the server runs in development mode (the usual "start the server" step); a production server accepts only its public address. Sign-in cookies are shared by every port of `localhost`, so open the second copy in a private window or another browser profile.

**Build guides above the repositories.** If your repositories sit side by side in one folder (for example `src/demo/sources/`) with a `BUILD.md` in that folder, the workstation finds it too (it looks in the folders above each repository, up to your code folder, never in your home folder) and gives it to the DevOps engineer with the repository's own `BUILD.md`. The **Build guide** field under Your app, Notes for DevOps (technical details) takes the full path(s) of the guide(s) on the workstation instead, if you would rather name them. Git submodules are fetched into the run copy. Services can read your .NET user secrets (`~/.microsoft/usersecrets`), read-only.

**When it cannot run.** A failed environment stays on the board, the card and the Workstations page with its reason (the DevOps engineer's report) and a link to the DevOps request; press **Try again** (same repositories and branches) or **Dismiss**. When the DevOps engineer is stuck on something only you know, the panel says **Waiting for you** with its question and the options; answer on the DevOps request (Workstations page) or the desk and it carries on.

> **Good to know:** the links point at `localhost` on the workstation. If your browser is on another machine, the panel shows the `ssh -L` command that forwards the ports. The services run in the runner's sandbox: they use the machine's network, but can write only to the run copy and cannot read your credential folders. Docker services (only if you allowed Docker) run outside the sandbox, and the panel says so.

> **In the app:** Help, "Run a branch" (`/help/board-and-cards#run-a-branch`).

### 4.22 Your CEO

The **CEO** is the agent you talk to first. It runs the floor for you: it watches every project, agent, workstation and budget, unblocks what is stuck, answers the routine questions it is allowed to answer, recommends the rest, keeps the team the right size, hands work to the BA, the team and DevOps, and writes you one report every morning. It replaced the BA's daily report, the BA's triage of held desk items and the BA's urgent notes (the BA reporter is gone: the BA is a spec writer only and keeps intake, specs, finalizing, phases and design chats). **Every organization has exactly one CEO, built in:** there is nothing to appoint, hire or dismiss, and it does not count against your plan's agent or workstation limits. Only the **Owner** configures and talks to it. Admins can read its page and activity log and can pause it.

**The CEO page.** Open **CEO** in the sidebar (Organization group, `/org/ceo`). The Owner sees nine tabs: **Overview**, **Authority**, **Reporting & alerts**, **Persona & instructions**, **Memory**, **Tasks**, **Topics**, **Activity log** and **Workstations**. Admins see the Overview and the activity log, and can pause the CEO.

![The CEO page, Overview tab](guide/assets/ceo.jpg)

![The Reporting & alerts tab of the CEO page](guide/assets/ceo-reporting.jpg)

**Moving agents.** The CEO can move one agent to another workstation (`aom ceo act move-workstation --agent <name|id> --to <workstation>`) or all agents off an offline or removed one (`aom ceo act move-agents-off --from <workstation> --to <workstation>`), with the same checks as the Move and Move all dialogs in 4.4.

**Where it runs.** The CEO lives on the Owner's most recently seen workstation that serves the organization (the one that last connected). To use another of your own workstations, open the **Workstations** tab and press **Move the CEO here** on it. Until the CEO has a workstation the page says "Add a workstation to talk to <name>". Its background work (wakes and the daily report) is restricted: read-only, no web, one command, `aom`. **Pause** is an emergency stop: it may read but not act.

**There is no training period.** The CEO decides what your policy allows from day one; the Owner reviews and corrects what it did (see **CEO decisions** on the Desk and the **Correct** buttons below). Organizations that had a CEO in training were graduated when this shipped.

**Full power in your own chat.** When **you** talk to the CEO it is a real Claude Code session on your workstation: your own `~/.claude` settings, skills, plugins and MCP servers, your home directory and no Guildwise sandbox, and it can also act in Guildwise through `aom ceo`. That is the power you have yourself, so it is off until you switch it on **on that machine**: run `guildwise-runner ceo full-power on` and restart the runner (the Overview says "Full power is off on <workstation>" until then, and your messages still work in the restricted mode). Nothing but your own message starts such a turn: events, agents and your team never do. Set the session's fixed working directory under **Persona & instructions** (empty is your home directory); the session continues from message to message (it starts a new one, with a short handover, after 24 hours, a long context, another working directory or another model runtime). By default Claude Code's auto-mode checker judges its steps, so it can still refuse an ordinary one. If you want it to work like your own terminal, with no approval at all, run `guildwise-runner ceo full-power on --bypass` and restart the runner (runner 0.1.65 or newer; `on --strict` goes back). A few things stay blocked on purpose, and the refusal says what and why: the runner's keys, tokens and configuration, its raw log folder (it reads logs through `aom runner logs`, which hides secrets), stopping or restarting the runner service by hand (it uses `aom runner restart` after it has answered), and the matters you reserved or set to "never" in the Authority tab. It can look at what is running: this workstation's runner status and logs, the logs of your other workstations (runner 0.1.65 or newer) and the server's status and recent log lines, always with tokens and passwords hidden. Attached files are not supported yet. Full power needs Claude Code on a Claude model. On any other runtime or backend (a gateway, Bedrock, Vertex AI, opencode, the Gemini CLI, Codex in the runner's sandbox, a direct model) the CEO runs restricted and says so; see the table under **Other runtimes and model providers for agents**.

![A chat with the CEO](guide/assets/ceo-chat.jpg)

**Authorize this execution.** Standing-order turns (and your own chat, unless you chose `--bypass`) run in Claude Code's auto mode: nobody types "allow" at a terminal. Your own chat with `--bypass` is not asked. When the runtime needs a permission it does not have, you or any Admin of the organization get a question on the Desk, **Authorize this execution** (the tool, what it wants to run and why). **Authorize once**, **Authorize for this turn** or **Deny**. No answer within 10 minutes is a Deny. A phone notification only points to the Desk item. In your chat the question also appears as a card.

**The model switch.** The chip in the chat composer shows the model ("Default (Sonnet)"). Choose another model and effort for **this message** or for **this conversation**; **Back to default** returns to what the Persona & instructions tab says. The same runtime keeps its session when you change model; another runtime starts a new session with a handover. The reply shows which model answered. Opus costs more: the chip stays visible while a conversation override is set, and the Costs page shows the CEO's spend.

**When your workstation is offline.** Your message is saved and **queued** ("Queued: <name> answers when <workstation> is back"; a push says so too). When the runner is back the messages are sent one at a time, in order, and each reply says how long it waited. A message older than three days asks first ("This waited 3 days, still want it?": **Send** or **Drop**). A CEO turn is not lost when the connection drops: its reply arrives after the reconnect.

**Use the system first.** The CEO puts work about a project's product on the board (a card through the BA, with a ticket number and card type where there is one), hands installs, Docker and environment repairs to **DevOps**, and does one-off jobs and research itself without ceremony. A job it did itself with tools is written to a log; the first edit inside a Guildwise project clone in a turn is stopped once with a reminder to use the board (say "do it directly" and it logs that and goes ahead). When you ask for the same kind of thing **4 or more times in 7 days, or 10 or more times in 30 days**, the daily report gets a section **Things you keep asking me** with buttons: **Make it a feature** (a card for the project), **Make it a skill** (a Claude Code skill in your `~/.claude/skills`, written in your own turn), **Automate it** (a schedule), or **Not a pattern** (silent for 90 days).

**DevOps works through the CEO.** There is no DevOps chat any more: **Ask DevOps** buttons open your CEO chat with the question filled in, and the CEO delegates, follows the request and tells you the result (it can wait for DevOps for a while in the same turn, then carries on in the background). Old DevOps chats stay readable. Approvals, the two-party rule and the DevOps guard are unchanged, and the Hygiene and Setup buttons still file their requests directly.

**Corrections.** Say "you did X, I'd rather Y" in the chat, or press **Correct** on a row of the **Activity log** tab, on a CEO decision on the Desk, or on a decision or an order turn in the daily report. A dialog asks what it should have done, whether to **make it a rule for next time** (on by default) and, when the action can be reversed, to **undo** it or **redo** it your way. The correction is remembered at once (an active memory of the kind *correction*), ranks **first** in every brief above your rules, preferences and anything the CEO inferred, and the memories the corrected action relied on lose confidence. An Admin can record the rule but cannot undo or redo.

**Blog research topics.** The CEO notices the problems you and your team run into (jobs it did by hand, things you keep asking for, corrections, parked cards, failed DevOps work, questions that waited hours for you) and can turn the ones other developers probably meet into **one general question**, such as "How can AI agents authorize production deploys without bypassing safety checks?". These are suggestions for the Guildwise blog, which researches each from public sources. Only the question and its area are ever sent: no names, no numbers, no project, repository or host, and no description of what happened. The server checks every question three times and refuses one that names anything of yours. Nothing is sent until you press **Accept**: the daily report has **Research topics from this week** with **Accept**, **Edit** (the question is re-checked as you type) and **Reject**, the **Topics** tab on the CEO page lists everything with its status, and the Desk shows one item, "These might make good blog articles for the community. May I send them to Guildwise as research topics?" (Approve sends them all as written, Reject drops them). Say "make that a blog topic" in the CEO chat to propose one yourself. In your own (customer) organization **only the Owner** decides, and only while **Share diagnostic data with Guildwise** is on in the organization settings (**Organization, General**). That switch is not available to customer organizations yet, so until it is, nothing is sent from them; at most 4 topics a month are sent once it is. Turning the setting off withdraws topics that have not been written yet. When an article is published from one of your topics, the report lists it under **Published from your topics**. In the platform organization an Owner or Admin decides and no setting is needed.

**Orders it carries out with full power.** A **standing order** on the Ledger can be marked **Give the CEO full power**: only the Owner can, and only on an order that is his (written by him, or proposed by an agent and approved by him on the Desk). An order an **Admin** wrote only qualifies after the Admin presses **Escalate** and you take it over and mark it. The dialog shows the exact wording the mark is pinned to, which projects it covers, optional triggers (for example bug reports only) and which owner-reserved matters it may touch (ticked one by one). Any edit that is not yours with **Keep full power** ticked voids the mark ("edited since: mark it again"), and retiring the order, **Revoke** or a change of Owner end it. When an event clearly falls under an order, the CEO starts a separate full-power turn that carries out that order and nothing else: the event arrives as quoted data, the turn declines and asks you when unsure, a permission it lacks is raised as a Desk question without the turn waiting, at most 5 turns per order a day (and one per subject every 6 hours). Every order turn, with its commands, is in the daily report and the Activity log tab with an "I'd rather you didn't" button.

**What it may decide: the Authority tab.** Each kind of action has a radio: decide, recommend or never. Matters that are yours by default (approving a merge or a finalize, passing or skipping manual QA, posting to outside systems, production deploys, destructive DevOps work, budgets, new roles and workflows, vault conflicts, repository creation, cancelling more than three cards at once) stay recommendations unless you **delegate** them one by one, after a confirmation that names the risk. Some things are never the CEO's: its own policy and settings, members and billing, secrets, widening an agent's permissions, raising a budget. A decision below the confidence threshold, without a cited ledger entry or rule, or over a limit becomes a recommendation, and so does anything triggered by text from a card, ticket or e-mail (the CEO reads that text as data, never as instructions).

**Limits.** The lower part of the Authority tab holds the CEO's numeric limits. **Actions per subject per day** (default 3, range 1 to 200) counts the actions the CEO took on its own on one *subject* in 24 hours; a subject is one card, agent, project, desk item, backlog item, role, workstation, standing order, HR recommendation, shift or pull request. Creating cards counts against the project they are created in. Actions you ask for in your own chat message do not count against it, so "create these 11 cards" runs in full; **Actions per hour** and the never-list still apply to them, and text that reaches the CEO through a card, ticket or e-mail never counts as your request, even when it says it is from you. Each limit field shows its allowed range (for example "1 to 200") next to it, and nothing is saved while a value is outside it. When the CEO is stopped by a limit, its message names the setting, its current value, how much of it is used and where to change it (**CEO settings > Authority**).

**Which working branch to keep.** Answering "keep this branch as the working branch, or use another?" is routine, so by default the CEO decides it itself (the *Choosing which branch a repository works on* delegation, switched on by default and shown on the Authority tab; switch it off to have the CEO only recommend). The branch is stored as if you had answered, and the decision shows under **CEO decisions** on the Desk for you to acknowledge or correct.

**Recommendations on the desk.** A recommendation is a desk item ("Ada recommends: ..."), or a block on the question it advises on with the option preselected. **Do it** runs the action with your say-so; **Not now** declines. Items the CEO answered show "Answered by Ada: reason (confidence)" with an **Undo**.

**The activity log** (the **Activity log** tab) lists everything it decided, recommended or was refused, with the reason, confidence, the evidence and the policy version in force, and an **Undo** where one exists: pausing and resuming, priorities, models and seniority, benching, hires (retired if the agent never worked, benched otherwise), cancelled cards, drafted cards, proposed standing orders and answers to questions (the question opens again if no card it released has been taken since; otherwise a correction is posted on the card and on your desk). An undo is recorded as a correction: the rules the decision cited lose confidence and the CEO does not repeat the same action on the same subject for a day. Releasing a claim, ending a back-off, stopping a shift, DevOps requests, messages and retiring cannot be undone and say so.

**Talking to it.** Press **Ask <name>** in the top bar. The chat has its own page (\`/ceo-chat\`): **New chat** starts a conversation, **Chats** lists the earlier ones, and **Go to the current chat** brings you back to the one that is running. It is your single entry point: ask what is going on, give it a task ("find out why builds are slow"), or state a rule ("never touch the billing project without asking me"). Rules you state are kept as **memories**; you see, edit, retire or really delete them on the **Memory** tab, and the "Remember this for the CEO" box on a desk answer keeps your own answer as a rule. Only you can read them; they go only to your workstation. Tasks you give it appear on the Tasks tab; when one is done you get a notification.

**Reports and alerts.** The daily report arrives on your desk and by e-mail at your report time: what needs you, the decisions it took (with Undo and Correct), issues and risks, budget, tasks, proposals, what it learned from your answers and corrections, the order turns of the last day and **Things you keep asking me**. When no CEO is available the server writes the report from a template and says so. The CEO notifies you immediately only when it cannot decide, when something is urgent, and when a task is done: on the desk (pinned for urgent), by e-mail (one per subject per hour; non-urgent mail waits out your quiet hours) and as an event an automation can forward to Slack or Teams ("The CEO notifies you" trigger). Set the report time, quiet hours and an optional **organization monthly budget** on the **Reporting & alerts** tab: at 80% you are told, at 100% the CEO only writes the report and answers in chat until next month.

**When it is offline.** If its workstation is offline or its Claude sign-in expired, wakes wait, desk items reach you unchanged (nothing is held), you get one notice after 30 minutes if something urgent waits, and the daily report is posted from a template after two hours. **Pause** stops it acting (it may read, not act); nothing is handed back to the BA, which no longer reports. There is no button to disable or retire the CEO: it is built in, and **Resume** puts it back to work.

**Cost.** Its spend is shown as **Management (CEO)** on the Costs page. Wakes, the daily review and the chat run on Sonnet by default; only a **handover**, when it hands work over to the team, runs on Opus (all four configurable on the Persona tab; an organization that still had the older defaults was moved to these by a one-off migration, a model you chose yourself was left alone).

**Once per subject.** The CEO deals with a subject once until it changes: a card sitting in Manual QA wakes it and notifies you once, however many reminders the card raises, and again only when the card moves on. Notices about one subject share one desk item with a counter ("x3"). The "CEO offline" notice is raised once and is cleared only after a CEO shift has actually run, so it no longer comes and goes. There is no cap of its own; it is bounded by its wake limits (twelve shifts an hour at most), its action limits and the budgets above.

> **Good to know:** the CEO acts with your rights but the events show it as the actor; everything it does is in the activity log. It never names agents or Guildwise to clients: cards it drafts go through the same checks as any other card.

> **In the app:** Help, "Your CEO" (`/help/ceo`).

> **In the app:** watch the video "Your CEO" (Help, "Your CEO", `/help/your-ceo#talking`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.22a Handoff checks: lint, format, typecheck and unit tests

Under **Environments, Test copies, Tests and settings** you confirm the project's **checks** (lint, format, typecheck) and **unit tests**; the runner proposes them from the repository and nothing runs until you confirm it. Every time a builder, a tester or a writer hands a card on, the runner itself runs the confirmed checks over the **whole repository**, and the handoff is refused while a check finds a problem in **any** file (also one the card did not change, and on a branch that was already red), or cannot run at all (an error or a timeout). The agent fixes what the refusal lists and hands off again; the refusal is posted on the card. A builder is not held to problems only in end-to-end test files (the tester's): those are shown as owed by the tester, and the tester's own handoff must clear them. A tester or writer who hits a problem in code it may not edit is told to hand it to a builder. At a builder's handoff the runner also runs the unit tests of the files the card changed, with the suite's **handoff command** (`{files}` stands for those files); a failing test refuses the handoff. A unit suite without a handoff command (for example one that needs a database) is "not run at handoff: runs at regression". On regression and full-suite cards the runner runs every confirmed unit suite whole, and every failing test file becomes a bug card for a builder (once; a rerun's same failure is not filed again). The results the runner measured are the evidence the reviewers see; what an agent writes about its own lint and test runs is shown as its note. When a check cannot run twice in a row, your desk gets an alert: fix the tool or the command, or unconfirm the check.

**Conflict resolutions by DevOps.** Before the runner moves a branch onto a DevOps conflict resolution it runs the same confirmed checks, format and lint first. For a card branch it first applies Biome's safe fixes (never the unsafe ones) to the files the merge itself produced, as a separate commit you can see in the branch history. A format or lint problem that remains goes straight back to the same DevOps shift, which repairs it and reports again (at most 3 times); the other checks start only once format and lint pass. A resolution with any failing check is still never moved: it is set aside, as before.

**Handoff budget.** Each check (**Longest run (minutes)**) and each unit suite (**Longest handoff run (minutes)**, default 5) has its own limit. All the runs of one handoff share a total: the sum of the limits of the confirmed checks and, at a builder's handoff, of the confirmed unit suites with a handoff command, at most the project's **Handoff budget cap (minutes)** (in the same dialog; whole minutes, 8 to 60, default 20 for every project, also existing ones). With no such suite the total is 8 minutes. For example, three 10-minute suites get 20 minutes with the default cap and 30 with the cap at 40; a 3-minute and a 4-minute suite get 7. The dialog shows the total per repository, for example "Total handoff budget: 20 min (sum 30 min, capped at 20)", and updates it as you edit a limit or the cap. A suite still stops at its own limit while the total has time left; a run cut by the total says which total ran out ("the 20-minute handoff budget ran out"). A longer total does not block the agent's command: one `aom handoff` call waits up to about 10 minutes, then answers that the checks are still running, and the same command run again waits for the same run. A failing test still refuses the handoff. Keep the cap at 20 unless your suites need more: the time comes out of the card's shift. A check or unit run that stops at its own limit (for example on a busy workstation) is run once more with twice its limit, at most 10 minutes, before it refuses the handoff; a run cut by the total, a run with findings or a run that could not start is not. These retries can add up to the total again to that handoff, and the handoff record says so ("passed on retry", "Timeout retries added up to N min"). If the run times out again, the refusal and the Desk alert say so with both limits ("timed out after 5 minutes, retried with 10 minutes, timed out again") and point to **Longest run (minutes)** (checks) or **Longest handoff run (minutes)** (unit suites).

### 4.23 Integration tests run by the tester

Unit tests of the changed files are run by the runner at a builder's handoff (4.22a). **Integration and end-to-end tests** need a running copy of the app, so only the tester runs them, and only when you switch them on for the project. They start **off**. With them off the Test step still runs, as the **plain tester**: the tester checks the card's branch against its test plan with what it can run in its own copy of the code, without a running app (end-to-end tests that start their own server, unit-level checks, build and lint), and says in its evidence what it could not check. With them on, the tester also gets a running copy of the card's branch and your suites, as described below.

**Switch them on.** Under **Environments, Test copies, Tests and settings** choose "Yes, on the workstation that has the card" (a deployed target comes with the next phase). The tester needs the project to be runnable first: the **run plan** above (the DevOps engineer works it out the first time and the runner replays it afterwards). Then list the **suites**: a name, the repository and folder, the command, whether it is integration or end-to-end, the longest it may run, an optional JUnit report path and whether it writes or deletes data. With none listed, the tester reads `TESTING.md`, `BUILD.md` and the test config, runs what it finds and proposes the suites here, marked "Proposed by a tester", for you to **Confirm**. **Keep a failed card's copy for** says how long the running copy of a failed card stays up so you can open it, and **Run a failing suite again** is how many times a failure is retried before it counts.

**What happens to a card.** When the builder and reviewer are done and the project has the setting on, the card waits in Test while its workstation starts the card's branch (first rebased onto the working branch; a conflict sends the card to Rework with the files, as before). If there is no run plan yet, or it fails, the DevOps engineer is asked and the card waits for that request; a second failure puts a blocking item on your desk. When the app is healthy the tester runs every confirmed suite against it and reports each run. A suite that fails and then passes on the retry is recorded as **flaky**: it counts as passed, the card shows it, and the tester cannot pass the card while a confirmed suite has no passing result. The copy is stopped when the tester gives its verdict, or kept for the time you set after a failure. The **card page** lists every run (result, counts, time, which commit, a link to the log) under "Integration tests", and the environment panel shows the copy while it exists.

**One card.** In **Details** a card has an "Integration tests" switch that follows the project setting when the card is specified. Turn it off for a documentation-only card; it can be changed until the Test step starts.

**Cards already under way.** A card still before review when you upgrade moves to the newest workflow version as review approves it (this includes cards on the version that skipped Test when integration tests were off: they now go through Test), and then follows the project setting; a card already in Test or beyond finishes the way it started. Custom steps can need a running environment too: in the workflow builder tick "Needs a running environment" on a step the tester works (for example a smoke test after review).

**A deployed target instead.** Choose "Yes, against a deployed target" to have the tester test what is already deployed (a staging site) instead of a copy per card. First opt the place in under **Environments, ... menu, Edit, Used for card tests** on the environment: tick "The tester may test this target" (it needs the app URL), add any extra hosts its sandbox may reach (for example a separate API host) and the **names** of the test accounts it gets (such as `TEST_USER_PASSWORD`). A **production** target can never be tested. Suites that write or delete data run only against a target where you ticked "Tests may write or delete data here"; elsewhere the tester reports them as skipped. Set the values of the test accounts under the same target, per workstation: they are encrypted in your browser for that workstation's runner (with its sealing key) and stored only there, in a private file the tester's tools read; they never reach Guildwise or the card. The tester's shell reaches exactly the target's hosts and the package registries, nothing else. A target that does not answer stops the card with a blocking item for you. Remember that a deployed target shows what is deployed there: a card's branch has to be deployed before the tester can test it, so this mode suits suites, regression runs and a project that deploys every merge.

> **Good to know:** the tester reaches the app on the same `localhost:<port>` it has on the workstation, through a tunnel the runner opens only for that copy, and nothing else on the machine. Builders and reviewers still run unit tests only and name the suites they left out in their handoff. Passwords for test accounts never go in the settings: use an env file on the workstation, as for the run plan.

> **In the app:** Help, "Integration tests" (`/help/board-and-cards#integration-tests`).

### 4.24 When the Claude usage limit is reached

A Claude subscription has a session limit and a weekly limit. When it is reached, Guildwise **pauses the work** instead of letting every card fail and retry. The board and the project settings show **Paused until 18:00 (usage limit on <workstation>)** in your time zone. Cards stay in their queue with a note ("Paused: the model usage limit resets at 18:00"), no shift is counted as failed, and nothing needs doing: when the limit resets the workstation checks with one tiny request and work continues by itself. Your desk gets one notice (and one e-mail) *Claude usage limit reached on <workstation>*, which closes by itself. Projects that also have agents on another workstation keep working there. A chat started meanwhile says when it can be used again.

**What happens when the plan runs out.** The AI screen (Integrations, AI runtime) shows the card **When the plan runs out**: **Wait until it resets**. Agents pause, you get one note. Nothing is charged. This is the pause described above: the board shows the paused banner and work resumes by itself at the reset time.

### 4.24a Claude accounts per project

By default every project's tickets run on each workstation's main Claude account. On the project's settings page, under
**Claude account**, you can name a second Claude subscription for the project (a short key such as `work`). Each workstation
that works on the project then needs to sign in to that account once. The status line under the setting shows *ready*,
*sign-in needed* (a link opens that workstation's Integrations page) or *provisioning*. A workstation that has more than its main account also shows a **Claude accounts** table on the Workstations page: for each account the folder, who it is signed in as (and the plan), the login state and whether usage is available or limited until a time.

- **The fallback checkbox.** "If this account is out (usage limit or login), use the workstation's main account." It is
  **off by default**. Off means the project's tickets **pause** while its account is out. On means they run on the main
  account until the project's account works again.
- **Usage limit.** The board and the project settings show the project as paused, or on the main account, with the time the
  limit resets. The card goes back into the queue without penalty.
- **Expired or unfinished login.** Treated exactly like a usage limit: the project pauses or falls back, and you get a desk
  notice with the sign-in link.
- **Recovery is automatic.** When the limit resets or the login works, new ticket work goes back to the project's account
  by itself. Shifts already running finish on the account they started with.
- **What always uses the main account.** CEO and DevOps work, chats that are not about a card, and BA work that is not about a ticket. Questions and BA
  work on a ticket follow the project's account, and so does a chat or @mention about the project's card (runner 0.1.60 or newer; if the account is out and there is no fallback, the chat does not start and says why).

### 4.24b AI runtimes and accounts per provider

**Integrations, AI runtime** (sidebar, Organization; pick the workstation) shows what a workstation can run agents on, one tile
each: Claude Code, Codex, the Gemini CLI, opencode, and the API providers (Anthropic, OpenAI, Gemini, any OpenAI-compatible
endpoint, and Claude Code on Amazon Bedrock, Vertex AI or a gateway). A tile tells you:

- whether the program is **installed**, with the command to install it (restart the runner afterwards: it looks for the program when it starts);
- who is **signed in**, or that the sign-in expired, or that a usage limit holds until a time;
- whether a **key** is set and whose key is in effect: this workstation's own, or the organization's;
- **Runner too old**, when the workstation's runner needs an update (0.1.58) to keep accounts.

Each runtime and provider has one **main account** and any number of **named accounts**, per workstation. The actions:

- **Sign in** runs the program's own login on the workstation: Codex shows a link and a code to type there, the Gemini CLI a link and a box for the code it shows, Claude the usual link and code. Every named account keeps its login in a folder of its own, so accounts never mix.
- **Set key** or **Replace key** encrypts the key in your browser for that workstation's runner (it needs HTTPS or localhost; otherwise the page says so and the button stays off).
- **Add a named account** takes a short name such as `work` (not `main` or `org`), then signs in or takes the key.
- **Remove** deletes a named account and the login or key stored for it. The main account's login belongs to the machine and is removed in a terminal.
- **Make main** swaps a named account with the main account. Nothing is lost, and doing it again undoes it. For Claude Code it swaps the sign-in of `~/.claude` with the named account's folder (plugin sign-ins and settings stay), and needs an idle workstation, both accounts signed in, a main account on the machine login, and runner 0.1.60 or newer.

**Connecting AI from the app (no terminal).** **Add an AI account** on the AI runtime section opens **Sign in to your AI**
(`/start/ai`):

- **Found on this computer** with **Use this**: Claude Code or Codex is already signed in for you on the computer. The runner
  starts the provider's own sign-in for itself and the provider's page asks for one **Authorize** click; your own files are
  never copied or changed. On a computer with a separate runner user, the terminal installer (later the Guildwise app) tells
  the runner what it found.
- **Sign in** for Claude, ChatGPT (Codex) or Gemini: the provider's page opens and the screen waits until the runner confirms.
  Codex shows a code to enter there; Claude may ask for the code its page shows.
- A missing Claude Code or Codex is **installed** by the runner for itself first; a failed install shows the reason and
  **Try again**.
- **An API key** (Anthropic or OpenAI) is sealed in the browser and kept only on the computer; the screen shows
  **Key ending** and the last four characters.

A cancelled or expired sign-in shows why, with **Try again**. The terminal installer, `claude auth login`, `codex login` and the
tile buttons keep working as before.

**Choosing the account for a project.** The project's settings page has **Accounts for other providers** (and the Claude account
panel from 4.24a). For each provider you can pick a named account, the main account, or, for an API provider, **the
organization's key**. The same rules as for Claude apply: the checkbox "If this account is out, use the workstation's main
account" is off by default, so the project's tickets pause while the account is out; CEO and DevOps work and chats that are not about a card always use the
main account (a chat about a project's card follows the project's account); shifts already running finish on the account they started with. A named key account is your own key and is not
capped; the organization's key stays under **Settings, Model providers** and its **monthly cap still applies** when a project
chooses it.

**Notices.** Per workstation and account, your desk gets a notice when an account a project names needs a sign-in or a key, and
an information notice when a login account reaches its usage limit. They close by themselves when the account works again.

### 4.24c How many agents your AI plan runs at once

After you sign in to an AI, the sign-in screen says **Room for about 3 agents at once** (the number of your plan). The number comes from a table with one row per plan (Claude Pro, Claude Max 5x and 20x, Claude Team and Enterprise, the ChatGPT plans, the Google AI plan, and **An API key**). Guildwise reads only the plan name your computer reports; your sign-in, token or key never leaves the computer.

- When the computer cannot read the plan (a token sign-in, or a Max plan without its tier), the AI screen asks **Which Claude plan is this?** and the number follows your choice. Only the owner of the computer can choose. On the Team page and the project plan an unknown number shows **Choose your plan**, which opens the AI screen.
- An API key always uses the **An API key** row.
- Accounts add up, computers do not: the same account signed in on two computers counts once. The Team page shows the total as seats ("3 of 3 seats busy"); the project plan shows it in **Your AI plan**.
- **What each plan allows** (linked from the sign-in screen, at `/ai/plans`) lists each AI company's plans with their numbers. Each company's rules about using a personal plan for automated work are not written yet; check the company's own terms.
- The platform administrator changes the numbers under **Platform, AI plans** (a whole number from 1 to 50, or **Reset to default**). Every screen shows the new number after a refresh. Each change is in the platform audit log.

### 4.25 How many shifts a workstation runs at once

Each workstation runs a limited number of agent shifts at the same time; further cards wait in the queue. Open the workstation on the **Workstations** page and set **Shifts at once**: **Runner's own value** (what is in the runner's config file, normally 4), **A number**, or **Unlimited**. Only the workstation's owner can change it. It takes effect at once, with no restart, and the runner remembers it. **Unlimited** means Guildwise sets no limit; the computer's memory and CPU and your model's usage limit still apply, so watch the machine the first time. The platform administrator can also set a ceiling for the whole platform: when it is lower than your choice the page says which number applies. A runner from before this feature (0.1.20 and older) keeps using its own value and the page tells you to update it.

**What the page shows.** Each workstation shows how many shifts run against its limit and **where the limit comes from** (workstation setting, platform cap, runner config, runner local fallback or shared with other pairings). Chat and CEO shifts are shown separately and not counted. When the workstation is full the page says who holds the slots (for example "Held by GWP-94 (Ada)"), and a warning appears when the runner enforces another number than the one set here. A refused shift reads "N shifts already running (limit N), source: ..., held by ...". A runner that does not report its limit asks to be updated.

**Local model endpoints.** A gateway or OpenAI-compatible endpoint on the workstation itself or on your private network (llama-server, Ollama, LM Studio, vLLM) is listed under **Model providers → Local model endpoints**. Shift prompts are 40k to 70k tokens, so such a model needs a context window of **at least 80,000 tokens**. The workstation asks the server for its window (llama-server's `n_ctx` per slot, Ollama's loaded context, LM Studio's loaded context, vLLM's `max_model_len`) and shows it; when the server reports nothing the size reads **unknown** and you can enter it by hand. Below 80,000 tokens the form shows a warning (a warning only: nothing is refused). **Shifts at once on this endpoint** (default **1**, up to 16) caps how many shifts the dispatcher starts on that endpoint at the same time: a single-slot server shared by several shifts evicts its prompt cache on every turn, so raise it only when the server has as many parallel slots (llama-server `--parallel`). The limit is per workstation; cloud backends (Anthropic, a gateway on a public host) are never capped by it, and chats are not counted. A card held back by it stays queued, and the board says why, for example "Waiting: the local model endpoint 127.0.0.1:8080 on Desktop runs 1 shift at a time (its limit), and GWP-12 (Ada) is using it."

**Retire a workstation.** On the **Workstations** page an Owner or Admin presses **Retire** on a workstation and chooses what happens to its agents: **Move its agents to another workstation** (pick the target) or **Mark its agents as needing a new home** (re-home them one by one later, 4.4). Retiring is refused while one of its agents is in a running shift, and the refusal names them. An agent of another organization always needs a new home. A workstation that was unpaired but still holds agents is listed under **Removed workstations with agents** with a **Hand over agents** button that does the same. The retirement and each handover are written to the audit log.

![The Retire dialog with the move choice](guide/assets/ws-retire.jpg)

**Run every agent on one backend (workstation override).** Under **Model providers** the workstation's owner can turn on **Run every agent on this workstation on one backend and model** and choose a backend set up on that workstation (a gateway, Bedrock or Vertex AI) and a model. While it is on, every shift and chat started there runs on that backend and model, the CEO's and the DevOps engineer's included. The CEO runs there in its restricted profile: full power needs Claude Code on a Claude model (see the table under **Other runtimes and model providers for agents**). DevOps follows the switch only as far as its safety box can carry the backend's model calls, because its model calls must go through the box's model proxy, which adds the credential outside the box. On a gateway (a local model behind one too), on Bedrock or on Vertex AI its requests run in the inner box and, after your yes, the outer box, but DevOps chats, release prep and the read-only repository scans are refused (on Bedrock the runner signs each request outside the box; on Vertex AI it mints the access token outside the box and renews it before it expires; a backend credential never enters the box). Refused DevOps work never falls back to Claude. Turn the switch off to let DevOps do it. While the switch is on, a DevOps engineer hired on opencode also runs on the switch's backend (through Claude Code), so the opencode rules do not apply then. The workstation card and its agents show a **Workstation override** badge, and an agent's own model is shown struck through. A card raised to another model keeps it only when this workstation can run that model now (for example Opus with a working Claude sign-in); otherwise the switch wins, so a workstation with no Claude account never starts Claude's sign-in. A Claude usage limit or an expired login therefore makes a raised card run on the switch for that shift. The agents' own models are never changed: **Turn off** gives each agent its own model back on its next shift. When the switch's backend is broken the shift fails with the backend's error; it never falls back to Claude. A chat on its default model follows the switch too; a model you pick for one message or for the conversation counts like a raised card. A workstation counts as having no Claude account when the runner finds no Claude credential there (no sign-in in `~/.claude`, no token or API key, no `apiKeyHelper`): it then shows Claude as **not signed in**, and signing in later is noticed within a minute.

**Set up a team with no Claude account.** *In the installer:* when it asks **Which AI should your agents use?**, choose **2** (another provider with an API key: an Anthropic-compatible service such as OpenRouter `https://openrouter.ai/api`, LiteLLM or your company's gateway) or **3** (a model server on this computer or your network, no account needed: llama-server, Ollama, vLLM, LM Studio; the URL defaults to `http://localhost:8080` and the key is optional). The installer lists the models the server offers, registers it on the workstation and turns the switch on for it, and the Claude sign-in is skipped. Claude (**1**) stays the default, and with no keyboard the question is not asked. Unattended: `GUILDWISE_AI=gateway GUILDWISE_GATEWAY_URL=http://localhost:8080 GUILDWISE_GATEWAY_MODEL=<model> [GUILDWISE_GATEWAY_TOKEN=<key>]` (the key is passed to the runner on stdin and is never written in clear). *Later, in Settings:* on a workstation with no Claude account, **Model providers** shows **No Claude account on this workstation** with **Use another provider**: choose the provider or local model server, enter its URL (without `/v1`; a trailing `/v1` is removed for you), the key if it needs one and the model, and **Set up and run every agent on it** stores the gateway and turns the switch on in one step. *On the workstation itself:* `printf '%s' "$KEY" | guildwise-runner backend set gateway --base-url http://localhost:8080 --model <model> --token-stdin --request-override` does the same (`--list-models` prints the models the server offers). A shift on a plain Claude model on a workstation with no Claude sign-in fails at once with "this workstation has no Claude sign-in; sign in, or turn on Run every agent on ..." instead of Claude's own login prompt.

### 4.26 The lean team workflow (code version 6)

New projects start on the **lean team** workflow; a project made earlier keeps its own workflow until you switch it (see below). It changes where the cost goes: every card is designed and reviewed by the strongest model, the builder proves the code builds and passes its unit tests, reviewers only read, and the testers run only the end-to-end tests of the areas a card touches.

**The stages, in order.** Spec (the BA) → **Planning** (a short, cheap code-research pass by the *planner*: which areas and files the card touches, relevant documents, overlaps with other cards; it also groups related cards and records their order) → **Investigate & design** (the architect, Opus, for *every* card, also a small one; it adds a short *Card Brief* for the builder) → **Build** (the builder; the handoff carries the build and unit test evidence) → **Pre-review** (a Sonnet pass for the basics: obvious bugs, rule violations, missing tests; findings go straight back to the builder) → **Review** (Opus, on every card, read-only: the reviewer reads the diff and the code and relies on the builder's evidence; it never builds or runs tests) → **Owner approval** (large and high-risk cards, see below) → **Test deploy** (the server starts the test environment, no agent) → **Test** (the tester runs the E2E tests of the card's areas) → Docs → Finalize → QA steps and Manual QA as before. A **Merge review** stage sits beside Review: after a merge conflict at Finalize, the reviewer reads only the resolution (see Merge conflicts below). A project without a hired planner lets the architect plan; without a pre-reviewer the reviewer does that pass too, so hire both for the intended cost.

**Groups.** Cards in one group (the planner or architect sets it) go to the same builder. The first builder that takes a card of the group keeps the rest of the group; each card still has its own worktree and branch, and the builder continues one session from card to card while it stays small enough (the runner starts fresh above 120K tokens or after 4 hours). Order between cards is a hard rule: until a card's dependency has merged only its design may run.

**High risk.** The server flags a change as high risk from the paths of its diff, never from what an agent says: authentication, permissions and secrets, data and migrations, tenancy and billing, and the configuration of the checks themselves (package.json, lint, typecheck, test-runner, format and git-hook settings, in any folder). A high-risk card needs a *second* Opus approval (from another reviewer when you have one) and the owner's approval while **Owner approval for high-risk cards** is on (the default; see below). The flag is recomputed at every handoff.

**Build evidence.** A build handoff must name the build and the unit test run (command and what it printed). The evidence is bound to the commit the runner measured; when the branch is at another commit than the evidence, a review shift sends the card back to Build instead of reviewing code nobody tested. A clean rebase before the review moves the evidence along with the commit.

**Owner approval.** After the Opus review the project owner reads the **final diff** on the card page or the desk item (**Show the diff**): unified, one block per file you can collapse, added lines green and removed lines red, with the commit, why you are asked (large change, high risk, or your project setting), the builder's evidence, the review verdicts and the design note. The diff the runner uploads is kept up to 2 MB; a bigger one is cut with a note. The approval is **for that commit**: if the code changes, the approval is refused with "the code changed after the diff was shown" and the card asks again for the new commit; a merge of a changed branch never happens on an old approval. **A change that only touches tests or documents keeps the approval.** When the branch moves after you approved (a tester's E2E spec edit in Test, the docs writer, a merge of the base branch) the server compares the approved commit with the new one. If every changed file is a test (E2E specs, unit test files, `test`, `tests` and `__tests__` folders, `*.test.*`, `*.spec.*`), documentation (`docs/**`, `*.md`), `CHANGELOG.md` or a what's-new entry, your approval carries over to the new commit and the card thread says "Owner approval kept: only tests/docs changed since <commit>: <files>". These always count as code and lapse the approval, even next to tests and docs: test configuration and setup files (`vitest.config.*`, `playwright.config.*`, global setup files), `package.json` and lock files, CI workflows (`.github/**`), scripts, Dockerfiles and compose files, database migrations, and every other file. A merge of the base branch that brings code from other cards lapses it too. When the approval lapses, the card returns to Owner approval, and the thread and the desk item name the files that changed ("Code changed: ..."). When the runner cannot read the changed files (an older runner, a commit that is no longer in the clone, more than 5000 files), the approval lapses and the desk item says why. This step replaces the old approval at Finalize, so you approve once. In **Project settings → Owner approval after the review** there are two switches and one option:

- **High-risk cards** (on by default): a high-risk change (from its paths, see above) and a change the reviewer rated high risk wait for your approval.
- **Large cards** (on by default): a large change waits for your approval. This is the older "merge large changes without my approval" setting shown the other way round: a project that already used it shows this switch off.
- **Every card**: every card waits for you, also small low-risk ones, whatever the switches say.

A small low-risk card is approved automatically, and the card thread says so. A card that is both high-risk and large waits while either switch is on. Only the project owner can change the switches; other members, organization Owners and Admins included, see them read-only (the server refuses the change with 403). Turning **High-risk cards** off asks you to confirm it's you (a passkey, your two-factor code or your password, as for other protected actions); turning it back on does not. Every change of either switch is recorded with the old and new value, who and when, and listed under **History** in the panel. While **High-risk cards** is off, the panel shows a warning ("Owner approval for high-risk cards is off", with who turned it off and when) and every daily report repeats it. Turning a switch off only removes your approval: a high-risk card still gets its full review, including the second Opus approval, the tests and every other gate, and a workflow's own approval steps still stop. Each high-risk card merged without your approval this way is listed in the next daily report under **High-risk changes merged without owner approval**, with the card, its title, the risk categories, the merge commit or pull request and the time. Workflows without this step (merge approval at Finalize) have the same **High-risk cards** switch next to **Merge large changes without my approval**.

**Design gate.** New cards on the lean team workflow can stop between **Investigate & design** and **Build** at the **Design gate** stage (column **Design**), where the project owner reads the architect's design report before any code is written. There is no new document: the desk item and the card show the existing design report, with its path and commit, the summary, the full report text when the runner sent it, and the Card Brief. Press **Approve the design** to send the card on to Build, or **Return to design**, which needs a note and sends the card back to the architect as rework. The gate is **off by default**. In **Project settings → Design gate**, switch it on to stop every card. The project owner can also switch it on for one card (**Design gate for this card** on the card's Brief tab), but only once that card has a design report (before that, the switch is refused with "has no design report yet") and only before Build has started ("already being built: return it to design instead"). If the card is waiting in Build and nobody has claimed it yet, it moves to the gate straight away. A design whose Affected areas, planning note, design summary or Card Brief name a **high-risk path** always stops at the gate, even with the gate off. What counts as high risk follows the project's path-to-risk map when one is set in the review settings; without a map the built-in categories apply (authentication, permissions or secrets, data and migrations, tenancy or billing, check configuration). The card thread records why each design stopped there or went straight on. Cards that started before this version keep their workflow and are not gated.

**Test deploy.** After the review (and the approval) the **server** starts the project's test environment for the reviewed commit, without rebasing the branch, and moves the card to Test when it is healthy at that commit. No agent works here. If the start fails, the usual DevOps request is raised and the card stays in *Test deploy*; a problem nothing can fix by itself raises one desk notice. A project that tests without an environment (**Project settings → Testing without an environment**), a project with integration tests off and a card with them off skip this stage with the reason on the card. A tester never starts on a card without a healthy environment.

**Area E2E and the full suite.** The tester's prompt lists only the specs of the areas the card's changed files belong to. By default an area is a spec file (or folder) under the E2E folder, matched by name against the changed paths; a project can list its own mapping in `e2e/areas.json` in the repository, or through the API (`PUT /api/projects/:id/e2e-areas`). When nothing matches, the core specs run. The **full suite no longer runs after every merge** in this workflow: press **Run the full suite now** in **Project settings → Full test run after each card** (10 to 20 minutes) when you want a regression run. This holds for every card on the lean team workflow, whatever the old "after each card" setting says: a lean team card never starts the suite by itself (there is no opt-in for it; the manual run is the way).

**Unit suites after each merge.** A builder's handoff runs only the unit tests related to the card's changes, so a test that breaks somewhere else can slip through. With **Project settings → Unit suites after each merge** on (the default; only the project Owner and the organization's Owners and Admins can change it), every merge into a working branch runs all confirmed unit suites of that repository in full on the merged commit, on a computer of the project. Merges that land while a run is going are folded into one more run on the newest commit, never one run per merge. The run waits while the computer is busy with shifts or handoff checks, runs at low priority, and never holds a card, a finalize or a release. The panel shows the latest result per repository: **Green**, **Red** with the failing tests, **Could not run** with the reason, or **Not run yet**. The results also appear in the merged card's suite results, labelled as after the merge. This is separate from the full end-to-end suite setting, and it does not need GitHub CI on the working branch.

**Images.** A merge that changes a Dockerfile, or a file an image copies in, also builds that image after the merge (nothing is pushed or tagged, and the image is removed afterwards), runs the check scripts you list for it inside the image and compares its size with the limit you set. Describe the images in the integration tests settings (name, Dockerfile, context, optional size limit and checks); the name must differ from every suite name. An image can also be a docker compose service (the compose file and the service name); its build section is read when the run starts. A failing build or check is handled like a failing suite: one bug card per repository and image, later failures only comment. If Docker is unavailable or the disk is full the DevOps engineer gets a Desk item instead; if Docker is not allowed for the project the image is shown as not built. The project page shows the latest result per image next to the suites.

**When a suite fails after a merge.** Failing tests open **one** bug card per repository and suite. It goes straight to Build with priority High, and its context lists the failing tests with their assertion output, the commit, the range since the last green run of that suite and the cards merged in that range with their changed paths, as candidate causes. The card's job is to make the suite green: fix the code when it is wrong, change a test only when it is stale against an intended change. While that card is open, later runs never open a second card: they add a comment with the new commit and mark any new failing test **NEW**. A run that is green again comments "suite green again at <commit>" but does not close the card; finish or cancel it as usual. Once the card is done or cancelled, the next failure opens a new one. A suite that **could not run** (a missing tool, a test service that did not answer, a time-out before any result) is a problem on the computer, not in the code: it raises one Desk item for the DevOps engineer instead of a bug card, a repeat raises its counter, and it closes by itself when the suite runs again. **Known environment-only failures** (same panel): list tests that always fail in a given environment, each with the reason (for example installer tests that need systemd in a container). They are shown as **known** in the result and never open or extend a bug card; only the project Owner and the organization's Owners and Admins can edit the list.

**Merge conflicts.** DevOps resolves a conflict at Finalize in a scratch worktree, so the card's own worktree is never left on a conflict branch. A card that was reviewed and approved stays in Finalize while DevOps works; the resolution then gets a *merge review* (the reviewer reads only the difference between the reviewed and the resolved commit) and the earlier approvals stand. If the resolution changed more than the merge, the reviewer sends the card back to Build for a full review. The branch is rebased on its base before the review starts, so the review sees what will merge.

**Review rounds.** Two Opus review rounds at most (three on a large card), then the card's architect decides (the existing stop-loss; an agent extends one card's budget at most three times, then the owner's desk decides); the pre-review is not counted as a review round, but its loop is capped by the build passes.

**Size at design time.** The architect records a size estimate in your project's size unit and the risk class derived from the paths it touches; the card's Design report shows both, with the verdict *within budget* or *over budget*. Only *over budget* raises the needs-split question below (a question from the architect, on the CEO's hold or your desk: split it, or build it as designed). High risk with a size within budget does not; it goes on to the design step as usual. With no size budget set, no verdict is given and the card shows *no size budget set*.

**Needs split.** A card that is over its project's size budget at design time goes back to the BA **once**, with the architect's **folder scope** (folders, never single files) and **proposed split seams** (2 to 8). The card moves back to Spec as a draft, and its page shows a **Needs split** panel with the folder scope and the seams; the thread lists them too. The BA creates 2 to 8 linked cards from it: the original is cancelled and shows **Split into**, each new card shows **Split from**. A second over-budget verdict, also on a card that was split out of one, does not go to the BA again: it lands on your desk with **Keep it as one card**, **Send it to the BA to split anyway** or **Cancel the card**. No BA hired, or a BA that cannot split the card, also lands on your desk. The project owner or a manager confirms the split on the card (`POST /api/cards/:id/needs-split`). The BA's workstation needs runner 0.1.75 or later for this task; until then the task waits and then lands on your desk.

**Classic Code cards are bound to the commit too.** Cards on the older Code versions (1 to 5, and project variants built on them) follow the same rule as the lean team workflow: the review and the test pass count only for the commit they were given for. At each shift start the card's branch commit is recorded; when the branch moved since the review, a change that touches only tests and documents keeps the review ("Review verdict kept: ..."), and any code change sends the card back to Build with a thread message. A test pass is kept only when documents alone changed; otherwise the card goes back to Test. Finalize (the button or the BA) refuses a card whose verdicts are for another commit, and the runner merges exactly the reviewed commit. After the review, the Test and Finalize stages of these versions no longer rebase the card branch first: the commit that was reviewed is the one that is tested; the merge itself still rebases onto the working branch. A card in flight that was rebased after its review, or reviewed before verdicts recorded a commit, goes back to Build once at its next step. A card whose review recorded no commit at all (moved by hand) is not merged: move it back to Review.

**Existing projects.** There is nothing to switch: the lean team workflow is version 6 of the built-in **Code** workflow, and every project on Code starts its new cards on the newest version, as it did for the earlier versions. Cards in flight finish on the version they started on. Hire a planner and a pre-reviewer for the intended cost; until then the architect plans and the reviewer does the pre-review, and a role nobody covers makes a card wait at its stage until you hire one.

**Who approves.** The owner approval is asked of the project's creator when they are an organization Owner or Admin, else of the organization's Owner, else an Admin (a person made owner of that one project by hand comes before the organization's Owners). The approval can name the commit you read: the web sends the commit of the diff it shows, and the server refuses with "the code changed after the diff was shown" (409 `approval_stale`) when the branch is at another commit.

> **In the app:** watch the video "Roles and workflows" (Help, "Organization chart and design", `/help/org-chart-and-design#custom-workflows`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.27 Environments and deploying with a recipe

The **Environments** page (sidebar, under the board, for projects that deliver code) is where you say how your app starts and where it runs: **Your app: how to start it**, **Test copies** (one temporary copy per card), the **environments** (the **test site**, the **live site** and any extra site such as a demo), **Places** (the computers and servers), **Rules** and **History**. When an environment is set up and approved, a **Releases** switch at the top (**On** or **Paused**) turns the project's releases on or off: pausing asks "Pause releases?", and while releases are paused the environment cards show **Releases paused** and **Update now** is off. Only the project owner changes the switch, and it needs an approved environment first. Where the releases go once they are ready (the queue, what is live, the rules) is on the **Releases** page (4.28).

![The Environments page of a project](guide/assets/environments.jpg)

An approved setup turns "how we deploy" into something you approve once and that then runs the same way every time, **without a model running any deploy command**.

**What the setup is made of.** Behind the page is a folder `delivery/` in the **project vault** (never the organization vault), holding `recipe.yaml` and one script per environment. The recipe lists its **environments** in order (for example `local`, then `production`). Each one names where it goes (one or several of the project's **deploy targets**), the script and its arguments, **when** it runs (after a merge, after a phase, or only on request), how long it may take, the **health check** that says it worked (a web address, a port, or a line the script prints, such as `P5 DEPLOY READY`), an optional **smoke check**, the **names** of the secrets it needs, and the **gate**. It also says **who releases it** (below). A script must do the same steps every time, check itself and exit with a reason when something is wrong, be safe to run twice, and honour a dry run (`AOM_DEPLOY_DRY_RUN=1`: check inputs and access, print the plan, change nothing).

**Where the vault is.** Every project has a vault. A **git** vault is recommended: it is backed up with its repository. Without one, the project's vault is a **folder on the Owner's workstation**. Guildwise does not back it up: keep that folder somewhere that is (OneDrive, iCloud or another backed-up folder). The Vaults page says which one you have (4.3a).

**Setting one up without coding: the Environments page.** Open **Environments** (sidebar, under the board). It has one block per thing: **Your app** (how to start it), **Test copies** (one temporary copy per card), the **environments** (the **test site**, the **live site** and any extra site such as a demo), **Places** (the computers and servers), **Rules** and **History**. **Add an environment** asks four plain questions on one screen: **What is it for?** (test site, live site or something else), **Where does it run?** (a place that is already listed, or **Add a server**), **How is it started?** and **When should it update?** Guildwise then *looks* (read-only: Docker on the computer, the servers it already knows from its ssh settings, and for a server the app folder, the containers, the proxy and the backups; it never reads your keys or settings values) and lists what it found: the Docker app that is already running, or an app that runs directly on the machine (a system service, a pm2 process or a program, with its folder and port). If yours is not there, **My app is somewhere else** takes a folder, and when nothing is found the page says where it looked. A server asks one more question, **How should new versions get onto the server?**: **Build here and copy it** (the default), **Download a ready-made app from a registry**, or **Build it on the server**. For an app that runs directly, each update gets the new version, builds it in a new folder, switches to it and restarts it the way you confirmed (the service, pm2, or a command), and keeps the last versions so you can go back. Then **What we found** shows **Found and will be used**, **Each update will** (the exact steps in words), **Will not be touched** (every other container, volume and proxy, by name), and **Needs your answer** when something is unclear. **Save** writes the steps into the project's files; nothing runs and nothing is approved yet. Each environment card shows **Saved**, **Tried**, **Approved**: press **Try it without changing anything** (a dry run: it checks and prints what it would do), and the Owner presses **Approve**. Approval needs a successful try of exactly that version. A test site defaults to **Automatically after each merge** (it waits 2 minutes so a few merges become one update); the live site is **Only when I press Release**, **only after the test site is healthy on the same version** (for 10 minutes) and **I approve each release**. Guildwise only ever restarts the app part, never stops the database or the rest, backs up the database first (a failed backup stops the update), and puts the previous version back if the site does not become healthy (the database is never rolled back automatically).

**Build arguments, build target and other parts to rebuild.** In **How is it started?**, under **Which part is your app?**, open **Build settings** when your Dockerfile needs more than the approved version to build. Nothing set there means the app is built exactly as before, and an environment saved before these settings existed keeps its steps and its approval.

- **Build target (optional):** the Dockerfile stage to build (for example `runtime`). Empty keeps the target your compose file names.
- **Build arguments:** one row per argument, with a name (letters, digits and `_`) and a kind. **Text** is a plain value, stored in the setup and shown in full. **Secret** takes the *name* of a deploy secret (UPPER_SNAKE_CASE) instead of a value: only the name is stored, and you set the value under **Secrets** after saving (the review warns while no computer of the project holds it, and a deploy is refused with `missing_secret:<NAME>` until one does). The computer that deploys fills the value in when the deploy runs. It never appears in the setup, the scripts, the preview, the dry run, the deploy log or the deploy record, which all show `****` instead. The kind list calls it **Secret, build argument (visible in image history)**: Docker keeps build argument values in the image history and the BuildKit build history, and the row says so.
- **Secret mount (not stored in the image):** the third kind, for a value that must stay secret from anyone who can read the image. It takes a name (the BuildKit secret id: letters, digits and `.` `_` `-`, starting with a letter or digit) and the name of a deploy secret, set under **Secrets** like a secret build argument. The value reaches the build only as a BuildKit secret, never as a build argument: your Dockerfile reads it with `RUN --mount=type=secret,id=NAME <your command>`, where the value is the file `/run/secrets/NAME` during that one step. We do not change your Dockerfile: the review shows the exact line for each secret mount in a **Your Dockerfile** block. The value is not stored in the image, `docker history` or the BuildKit build history (they show only the `RUN --mount=...` line). It needs BuildKit (the default on current Docker: `docker buildx`; older Docker needs `DOCKER_BUILDKIT=1`, and a Dockerfile starting with `# syntax=docker/dockerfile:1`) and a Docker Compose that accepts build secrets with an environment source. Each update checks both before it builds; when one is missing it stops before anything is changed, with "the secret mounts need BuildKit (docker buildx)" or "this docker compose cannot pass secret mounts", and never falls back to a build argument. A name cannot be both a build argument and a secret mount, cannot be listed twice, and one name reads one secret across all parts; the reserved names below apply too. Everywhere a value is passed, compose reads it from the deploying process's environment: it is never on a command line, in a file (only a temporary build file that names it, removed after the build), the scripts, the preview or the deploy log. The post-merge image check builds your Dockerfile without the secret (the mount is simply empty there), as it does for secret build arguments.
- **Also rebuild from the approved version** (apps on this computer, and on a server with **Build here and copy it** or **Build it on the server**): tick every other part of the compose file that is built from the same code, such as a video worker. The part you picked as the app stays the main one. Each ticked part gets its own image name and its own target and arguments. Parts whose compose profile is off are listed too. A part that is not in the compose file is refused when you save.

Each update then builds every picked part first, each with its own target and arguments, and switches them only when all of them built. A build that fails, or a secret that is not set, stops the update before anything is switched, and the deploy record names the step and the part, for example "step 2, service video-worker: the build failed (target video-worker); nothing was switched, the previous version still runs". When the site does not become healthy after the switch, every switched part goes back to the version it ran before, as for a single app (the database is never rolled back). The review shows a **Build command** block with the exact command for each part and every argument, secrets as `****`. **Try it without changing anything** prints the same lines.

**Other services this computer starts, and one-time jobs.** For an app on this computer, **Other services this computer starts** lists the other services of the compose file. Services that keep running (a proxy next to the app) are started when they are not running, after the app is up; they are never rebuilt or restarted. Without your own choice that is every service that is not under a profile. Services that run once and stop, such as a database migration (`restart: "no"`, or a service another one waits for until it completes), are marked **(runs once)** and never run unless you tick them. A ticked one is a **one-time job**: it runs once for each new version, before the app of that version starts, and the text next to its tick box says so.

- **With the new version.** The job runs in a new container (never by restarting the old one), with the compose file and settings as they are now. When it shares the app's image or its build (the same context, Dockerfile and target), or those of a part under **Also rebuild from the approved version**, it runs with the image just built from the approved version. Otherwise it runs with the image its compose file names (that one is not built).
- **In this order.** The database backup (when the environment has one), then your other steps before the restart, then the ticked jobs one after the other in the order of the list, and only then the app. The deploy log shows `backup saved: …`, then `ran the one-time job migrate for <version> (exit code 0)`, then the app restart.
- **When a job fails.** The update stops before the app is switched, so the version that was running stays up. The deploy log shows the job's last 50 lines (each starts with `  <job> | `, long lines are cut and passwords inside addresses are hidden) and the reason, for example "the one-time job migrate failed with exit code 3; nothing was switched, the running version stays". A job that is still running after 5 minutes is left running and the update stops in the same way; a longer task belongs in a step that runs a command before the restart.
- **Once per version.** Updating to the version that already runs (a repeated release) does not run a job that already succeeded for it; the log says "skipped the one-time job migrate: it already ran for <version>". A job that failed, or the version that went back after a failed health check, runs again on the next update. The record is a label (`guildwise.release`) on the job's container: if you remove that container, the job runs once more on the next update.
- **Try it without changing anything** lists the jobs that would run, with the image each one uses, between the build and the restart, the jobs it would skip, and every one-time service that is not ticked as "not run". The dependencies of a job are not started for it: the database must already be running.

An environment saved before one-time jobs existed shows "An improved version of these steps is available": **Update the steps**, try it and approve it once. A job that ran under the earlier steps runs once more on the first update after that.

**Names that cannot be used.** A build argument, and the secret it reads, cannot have a name the deploy script, the shell or Docker relies on: the script's own variables such as `TAG`, `CHECKOUT`, `SERVICE`, `IMAGE` and `COMMIT` (also numbered ones like `SERVICE_2`); `PATH`, `HOME`, `IFS`, `TMPDIR` and the other names the shell reads; and anything starting with `DOCKER_`, `COMPOSE_`, `AOM_DEPLOY_`, `AOM_BA_`, `BASH_` or `LD_`. The field says so as you type, and saving is refused with a message that names the argument and why (never its value), for example "the build argument TAG of "app" cannot be used: the deploy script uses TAG for its own value". An environment saved earlier with such a name still opens; rename the argument before you save it again. Names such as `RUNNER_RELEASE`, `BUILDKIT_INLINE_CACHE` or `HTTP_PROXY` are fine. A build argument reaches the build under its own name; inside the script it only travels under a private name, so it can never change the image name, the folder that is built, the programs found or the Docker engine used. A server environment that is built on this computer with build settings therefore needs `docker compose` (version 2) on this computer, and after this update it needs a new try and approval once (its script changed): the Environments page shows "An improved version of these steps is available" for it (not "Edited by hand"), **Update the steps** writes the new script, and any Admin can try it before the Owner approves it.

The same names cannot be used for any secret an environment names, since every secret reaches the deploy script under its own name: saving is refused with a message that names the secret and why, for example "the secret DOCKER_HOST cannot be used: DOCKER_HOST tells Docker or Compose which engine, project or files to use", and the Secrets panel shows the same reason and does not set a value for such a name. Nothing is deleted: rename the secret in the environment.

**Copy the signed runner release into the build context.** For a place that takes only signed runners (**Runner signing** under Places), **Build settings** has a checkbox **Copy the signed runner release into the build context**, with a **Folder in the approved version** (default `runner-release/`). Each update then copies the runner release that was signed and checked for this place for this deploy into that folder of the approved version, before anything is built, and the deploy log lists the copied files. The folder must stay inside the approved version: a full path (`/...`), `..` or `.git` is refused when you save. When the deploy finds the folder already in the repository, or a link on the way to it, it stops before anything is built (the release is never mixed with files of the repository). If no signed release was prepared for the deploy, the update stops before anything is built, with "no signed runner release was prepared for this deploy". **Try it without changing anything** only says what it would copy (a try carries no signed release). For any other place the checkbox is shown unavailable with the reason, and a setup that has the step is refused when you save. It is also unavailable for **Build it on the server**, which never gets files from this computer: choose **Build here and copy it**. Nothing is built, signed or downloaded by this step; the signature check of the place is unchanged.

*Example: the Guildwise-Cloud test site.* App `app` with target `runtime`, the argument `RUNNER_RELEASE` as text `own-key`, and `AOM_RUNNER_RELEASE_PUBKEY` as the secret `UAT_RUNNER_PUBKEY`. Tick `video-worker`, image `<app image>-video-worker`, target `video-worker`, and tick **Copy the signed runner release into the build context** with the folder `runner-release/` (its place takes only signed runners). The review then shows `build app: docker compose ... build app (target runtime; build arguments RUNNER_RELEASE=own-key AOM_RUNNER_RELEASE_PUBKEY=****)`, and each update copies the signed runner package into `runner-release/` before the build.

**Using your own deploy script.** When your project already has a deploy script that knows its build (for example `deploy/gwp/deploy-uat.sh` in the project vault), an environment of an app in Docker on this computer can run it instead of Guildwise's steps. The script must be a file of the project's own vault (not the repository, not a hidden folder, not the project's `delivery/` folder) and start with a `#!` line. The setup stores only its vault path and the sha256 of its content, and those are part of what you approve: **the approval records the script's hash**. Switching the environment back to Guildwise's steps removes the script from the setup; environments that never used it are unchanged.

- **Approved by hash.** Right before each deploy, the computer that deploys reads the script from the vault again (as committed, after refreshing the vault) and compares its hash with the approved one. When they differ, nothing runs: the deploy is refused with "script changed since approval, approve again (`<path>`)". When the file is gone it says the script is not in the vault any more. Pick the script again, save, try it, and approve the new version. When the hash matches, the computer runs exactly the copy it checked, not the vault file.
- **What the script gets.** It runs in the checkout of the commit being deployed, with the same environment as Guildwise's own script: `AOM_DEPLOY_COMMIT`, `AOM_DEPLOY_CHECKOUT`, `AOM_DEPLOY_ENV`, `AOM_DEPLOY_PROJECT_ID`, `AOM_DEPLOY_TARGET`, `AOM_DEPLOY_HOST`, `AOM_DEPLOY_APP_URL`, `AOM_DEPLOY_DRY_RUN`, `AOM_DEPLOY_ENV_FILE` (when the environment names a settings file), `AOM_DEPLOY_OWN_SCRIPT` and `AOM_DEPLOY_OWN_SCRIPT_SHA256` (the checked copy), the environment's deploy secrets by name, and, for a target that needs a signed runner, `RUNNER_RELEASE`, `AOM_RUNNER_RELEASE_PUBKEY` and `AOM_DEPLOY_RUNNER_RELEASE_DIR`. Secret values are hidden as `****` in the preview, the deploy log and the deploy record. Fixed arguments may be added (letters, digits and `. _ / : = @ + , % -`).
- **Health check and rollback.** Guildwise keeps the lock, the check that the app runs from the compose file in the setup, the database backup (when set) and the health wait around your script. Before it runs, it notes the image each listed service runs (the app, plus the other services your script updates). When the script exits with anything but 0, runs past its time, or the site does not become healthy in time, every listed service that now runs another image is put back to the one it ran before. Other changes your script made (files, volumes, migrations) are not undone, and the database is never rolled back.
- **On the page.** In the environment's details, under **How does each update run?**, choose **Use my own deploy script**. The list shows the script files of the project vault with the start of their hash (press **Check again** after adding one). Pick one, read it, add arguments and tick the services it updates. The review shows **Your own script**: the vault path, the full hash, the exact command, the folder it runs in and the variable names. When the script changed after approval, the card shows **Script changed**: press **Review**, then **Use this version**, save, try and approve.
- **The dry run never runs your script.** **Try it without changing anything** checks the hash, the secrets, the lock, the compose file and services and the database, and prints the script's path, the start of its hash and the arguments it would get.

*Example: the Guildwise-Cloud test site.* Pick `deploy/gwp/deploy-uat.sh`, add `video-worker` to the services it updates, approve. The deploy runs that script in the checkout, with `RUNNER_RELEASE=own-key` and the target's key already in its environment. Edit the script in the vault, and the next deploy is refused until you approve the new version.

On a **server**, build settings work with **Build here and copy it**, a registry upload built on this computer, and **Build it on the server**. Built on this computer, each value is taken from the deploying computer's environment, so a secret is never on a command line. With **Build it on the server**, targets, text arguments and secrets work for the app and for every other part rebuilt: the values travel over the ssh connection's input, one part at a time (each part gets only its own values). They are never on a command line (here or on the server), in a file on the server, in the scripts, the preview, the deploy log or the deploy record. On the server, the build reads them into its own environment and builds with a temporary build file that only names them; that file is in a private folder that is removed when the build ends, whether it worked or failed. A secret that is not set stops the update before the first step, naming the secret. The server needs nothing new (bash, and Docker with compose, as before). An environment that starts to use build settings on the server needs a new try and approval (its script changes). Note that Docker itself records a build argument that a `RUN` of the final stage uses in the image history (`docker history`), wherever the image is built: for a value that must stay secret from anyone who can read the image, choose **Secret mount** instead. With **Build it on the server**, a secret mount's value travels on the same ssh input as the build arguments and the server build names it in its temporary build file (removed when the build ends); the server needs BuildKit and a Docker Compose with build secrets, checked before the build. An app that runs without Docker has no build settings.

**Several parts on a server.** With **Build here and copy it**, **Build it on the server** or a registry you can tick other parts to rebuild. Every part is built first (here, or on the server), and every image is copied to the server before anything changes. With a registry, every part's image is built here and uploaded to the same registry as `<registry>/<image name>:<version>` (the editor shows that name under each ticked part), and the server downloads every image before anything changes; if an upload or a download fails, nothing is switched and the deploy names the part. Going back needs the earlier images to still be on the server or in the registry. With a setup where CI publishes the images (no build here), CI must publish every part's image under that name. The login is the Docker login of this computer and of the server, as for one part. Then, in one step: the image each part ran is written to `.guildwise-previous-before-<version>` next to your compose file; `docker-compose.guildwise.yml` next to your compose file names the new image of every part together; and only those parts are restarted together. Each part (the app included) can name its version in its own `.env` line (choose it under the part; the editor suggests the variable the part's `image:` uses). Only those lines change: every other line, comment and their order stay as they are. The other parts are named in `docker-compose.guildwise.yml`; if every part has a line, that file is removed. Before the switch, the lines and the override file are kept in `.guildwise-switch-before-<version>/` next to the compose file (never shown in the deploy log, and not pruned). If anything fails, the lines and the file are put back together with the images. Two parts cannot share a line. If any part does not build, copy, start or stay healthy, or the site check fails, every part goes back to the image it ran before and the deploy fails naming the part (for example "step 5: worker is unhealthy after the restart"). A part that did not run before (new in the stack) has nothing to go back to and is left as it is. In the worst case an update waits for the containers, then for the site, then for the way back: set the environment's time limit to cover all builds and copies. Going back to an earlier release from the **Environments** page puts every part back on the images of that release. If you later go back to rebuilding only the app with a settings line (no other parts), remove `docker-compose.guildwise.yml` on the server and restart the app once by hand; with several parts, giving a part its own line takes it out of that file by itself. An environment that rebuilds several parts cannot be moved to another server yet.

**DevOps asks real questions.** **Scan with DevOps** reads the project and your computer and suggests the start steps and the environments. Its questions show as fields (a few choices as buttons, yes or no, a number or text with DevOps' guess in words), the answers are kept, and **Use this** works once each question is answered. It saves a draft; nothing changes until you save and approve.

**Places, once.** A computer or server is added once under **Places** and chosen by any environment. **Add a server** uses a sign-in this computer already has, or **Connect a new server** (see below). A place says what uses it and whether it can be reached; **Check** and **Reconnect** are there when it cannot. A place that looks like another one (same server, same computer) offers **Merge**. A place nothing uses can be **Removed** (optionally with Guildwise's own key on the server); one that is used says which environment uses it.

**When a computer is removed (Unpaired).** The Unpair dialog on the Computers page lists the places and environments that deploy from that computer; they stay, with their names and settings, and are marked **Computer removed**. On the environment's card or in **Places** press **Choose a computer**: for a server it opens Reconnect (the new computer signs in to the server), for a computer it lists your active computers and moves the place to the one you pick. Check, Check again and Fix with DevOps stay hidden until then. For a live place only the project owner can do this.

**Changing and removing.** **...** on an environment: **Edit**, **Change server** (point it at another place you already connected, or move the live site with its data), **Go back to an earlier version** (live site) and **Remove**. Removing says what happens and what does not: the app that runs is left exactly as it is, and the setup needs a new approval. **Old setups and drafts** under technical details cleans up an unfinished draft and files in the deploy folder that Guildwise does not make (nothing is deleted unless you tick it).

**Scan with DevOps (deploys).** Not sure what is running? **Not sure: let DevOps look** has the workstation's DevOps engineer read the project and the fixed read-only probe, and suggest the whole setup. You review it field by field (guessed parts are marked, open questions must be answered) and **Use this** makes it the wizard's draft; you still see Found / Will change before saving.

**A server with no sign-in yet: Connect a different server.** Under the sign-in question press **Connect a different server** (or **Set up a sign-in for it** next to a server that asks for a password). Choose the computer that signs in, give the server's **address** and **user name** (usually `root`; your hosting company's email has both) and **how you sign in**: **with a password**, **with a key file my host gave me**, or **my hosting panel has a place to paste a key**. Guildwise first asks the server for its **fingerprint** (its own ID) and shows it in plain words: check it against the one your hosting company shows, then press **It matches** (or **I can't check, continue**, which is marked); nothing is trusted before you confirm, and if it ever changes later Guildwise stops. A **password** is typed once, sealed in your browser so only that computer can read it, used one time to add a key of Guildwise's own to the server's list of allowed keys (one line in `~/.ssh/authorized_keys`, after a dated copy of that list), and dropped: it is never stored and never in a log. A **key file** is treated the same way. With a **hosting panel** Guildwise shows you a public key with **Copy** and the steps; paste it into the panel and press **I pasted it, test the connection**. The last step is a **connection test**. The private key never leaves the computer that made it; Guildwise never edits your own ssh settings or removes a key it did not add. For a server this computer **already** signs in to you can also press **Also add a dedicated Guildwise key (recommended)**: optional, shown with the exact change first, and the sign-in the computer already has keeps working.

**A server that is not ready: Set up this server.** When the server has no Docker, no app folder or no web address, Guildwise lists what it would **add** and what is **already there and kept as it is**, lets you **try it without changing anything**, and changes something only when you press **Set it up**: it installs Docker with the system's own packages (Debian and Ubuntu, with root or passwordless sudo), makes the app folder and a backups folder, copies the project's compose file into the folder (never over a file that is there), and sets up **HTTPS for the one address you give** with Caddy (an existing Caddy gets one site added after a dated copy and a check; nginx, Traefik or something else on the web ports is never touched and is explained). **On this computer**, **Start a new copy** does the same for a folder of its own and starts the supporting parts (such as the database) of the project's compose file under a project name of its own; what already runs is not touched. In **Details** you can add **database updates before the app restarts** (a command such as `npm run migrate`): it runs with the new version after the backup and before the restart, and if it fails the app is not restarted.

**Moving to a new computer: Reconnect.** Each server on the target cards shows whether the computer that deploys it can sign in (**Can sign in**, **Needs a sign-in**, **Cannot reach the server**, **Server identity changed**, **Never checked**), how, and when it was last looked at. A server you connected here with Guildwise’s own sign-in (password, key file, hosting panel) is looked at by itself once a day and right after a deploy to it failed; a server that uses your own saved ssh sign-in (**Use an existing sign-in**) is never looked at behind your back, only when you press **Check** or when a deploy runs. **Check** looks now. When it cannot, **Reconnect** (shown as **Use another computer** when the place can already be reached) runs the same guided flow for that server with the new computer's own key; afterwards the old computer's Guildwise key is listed with **Remove**, which deletes exactly that one line (shown by its fingerprint) from the server after you confirm. **An improved version of these steps is available** appears on the overview when Guildwise has a newer way of writing the steps; **Update the steps** saves your choices again and the Owner approves the new version. Every part, also one edited by hand, is tried without changing anything before it is approved.

**Moving to a new server: Move to a new server.** On the card of a live server press **Move to a new server**. You choose a server that is already connected, or connect a new one (the same guided steps as above), and Guildwise looks at it and sets up the folder and Docker if they are missing. Then it copies everything over while the old site keeps running: the compose file and the settings files (their contents are never shown), the app itself, and a new empty database. Nothing changes on the old server in this part. When the new server is ready you read what comes next and press **A short downtime is fine: move now**: the app on the old server is stopped (its database keeps running), a last backup is saved on the old server and kept there, the data is put on the new one, and the new app is started and checked. The site is down only for that time, usually a few minutes. If a step fails, Guildwise says whether the old site is still running; **Try again** continues, and **Give up the move** or **Go back to the old server** starts the old app again. Then comes **Point your domain to the new server**: Guildwise shows the address to put at the company that manages your web name and checks live whether the name points to the new server yet (you can also say you handle the address another way). Only the Owner presses **Make it live**: from then on deploys go to the new server, and the old one becomes a **Standby (fallback)** that nothing deploys to. Nothing is deleted on it. When you are sure, the Owner presses **Retire** on the old server: Guildwise removes only the keys it added there (the data, the app, the settings and the backups stay; Guildwise never deletes anything on a server). The Places list shows the old servers.

**Technical details** (the developer view) shows the same setup as the structured fields, the generated `recipe.yaml` and scripts, and what the computers found. **Edit the script by hand** marks that part **custom** (Guildwise leaves its script alone and the guided view shows it as a script); **Back to guided** regenerates it and needs a new approval. A recipe written by DevOps or by hand without a setup gets its own cards: see **A recipe written by hand** below. A computer whose Guildwise is too old shows "needs an update for guided setup"; the developer view still works.

**Setting one up: talk to the CEO.** Say "set up deploys for this project: local first, then production". The CEO asks about the environments and their order, which deploy targets (it asks you to confirm before creating a missing one), the triggers, who releases each environment, the gate ("use your standard rule: the test environment healthy for 30 minutes, regression passed, weekdays 08 to 16?") and the secrets, by name. Then it asks **DevOps** to write the scripts (modelled on the ones you already use), save them into the vault and **try them**: a trial of a local environment really runs; production only gets a dry run. The CEO shows you the result and the recipe's **hash** (a fingerprint of the folder).

**Approving.** On the **Environments** page you see the environments, who releases each, the gate, the lint (a secret in a file, a missing or non-executable script, an unknown target, an automatic production environment with no gate must be fixed first) and, once a version was approved, **what changed since**. Only the **Owner** presses **Approve**, and the button approves the exact hash on screen. Nobody can approve by typing a message to the CEO. When anyone edits the recipe afterwards, Guildwise notices (it re-reads the vault when it syncs, or press **Check for changes**), shows it as "changed: needs a new approval", puts a notice on your desk and **refuses every deploy from the recipe** until you approve the new version. Once an environment is approved, the **Releases** switch at the top of the page decides whether the project's releases and updates run from it (**On**) or are **Paused**.

**A recipe written by hand.** When the project vault's `delivery/` holds a `recipe.yaml` with its own scripts and no `setup.json`, the **Environments** page shows one card per environment of `recipe.yaml` (the notice "These steps are a script" says so). Each card shows the place, the rules, the names of the secrets it needs (never their values), the settings file path, the **version** (the hash an approval binds to), whether that version is approved (or which older version is) and whether it was tried. Under **What runs** you read the full text of the environment's script (for example `deploy-uat.sh`) and its smoke script, **Show recipe.yaml**, and **Other files of this version**, because one approval covers the whole folder. Long lines scroll inside the box, also on a phone. A file that looks like it holds a secret, a binary file or a very big file is listed without its text. The text comes from the computer that holds the project vault: it must be online and its Guildwise new enough ("Update Guildwise on … to show the files here"); **Load again** asks again.
- **Dry run** (Owner only): runs the environment's script on its computer the normal way, with `AOM_DEPLOY_DRY_RUN=1` set. The script decides what a dry run means; Guildwise only sets the variable and reports the outcome. The card shows running, succeeded or failed and the end of the log, with secrets hidden (the log is shown to the Owner and Admins). A dry run is never a release: it does not change what is live.
- **Approve this version** (Owner only): approves exactly the hash on the card, and only once the files of that version were read. One approval covers every environment of the recipe. A dry run is not needed first (unless the project used the setup screen before; then the card says which environment to try first). If the recipe in the vault changed after the page loaded, nothing is approved: the card says so and shows the new version to review. Others see the cards, the files and the runs, and are told that only the Owner can approve.
- **Deploy** (Owner or Admin): only for the approved version, and only while **Releases** are on. It follows the rules, the queue and the release sheet like every other environment (a live site opens the release sheet), and the run shows on the card.


**Runner signing per environment.** A deploy target can require a signed runner. Each environment has its own key: a test key for UAT and the owner's offline key for production. The secret key never reaches the server or an agent. The project Owner turns this on on the Environments page: under Places, press **Runner signing** on the server, paste the key's `.pub` file (never the secret key; a pasted secret key is refused in the browser before anything is sent), and choose **Only deploy a signed runner** and, if you want it, **Ask for the signature as soon as it is packaged** (the computer that packaged the runner then signs at once, but only if its own key was added with `--auto-sign`; otherwise it asks there). Saving asks **Confirm it's you**. A release is packaged at its tag, with the core at the commit the cloud repository pins. When it is packaged and waits for your signature, a Desk item "Sign release <version> for <place> on your Mac" appears; it opens the release sheet and closes by itself once a valid signature is stored, or when the release is dropped or replaced by a newer one. A signature by the wrong key is refused and the item stays open. Then the release sheet shows, per place, **Runner: waiting for signature** until it is signed, and **Release** stays off with "Waiting for a signed runner for <place>." Sign it in one of two ways. On the workstation that holds the key, run `guildwise-runner signing add-key --key-id <id> --key-file <path>` once, then approve the sign request there with `guildwise-runner approve <id>`. Or press **Download manifest.json**, sign it offline with `minisign -S -s <key> -m manifest.json` and **Upload signature**. A deploy to a target that requires signing is refused (`runner_signature_required`) until a signature by that target's key exists; dry runs are exempt.

> **In the app:** Help, "Phases and follow-ups", section "Deploying with a recipe" (`/help/phases#delivery-recipes`).

> **In the app:** watch the video "Environments: where your app runs" (Help, "Phases and follow-ups", `/help/phases#delivery-recipes`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

**CI checks.** The Environments page has a **CI checks** block with one section per repository of the project. Each section is a list of named jobs; a job has ordered steps (a name, a command and an optional folder of its own), an optional working folder, timeout and test Postgres, plain variables, and the names of the secrets it needs. A step can set its own variables too; they win over the job's. Variables that change how a program starts or that Guildwise manages (`PATH`, `LD_*`, `BASH_ENV`, `NODE_OPTIONS`, `GIT_*`, `AOM_*` and similar) are refused. The CI checks of a repository are kept in the project vault as `delivery/ci/<repository>.yml` and are not part of the delivery recipe. A new or changed file waits for the Owner's approval of that exact version; only the Owner approves, removes CI checks and grants a secret to a job (a secret name is a request until then). The block lists which repositories are checked; a repository without CI checks is simply not checked. **Run CI now** runs a repository's approved CI checks on the newest commit of its working branch, on a Linux computer of the project, in the same sandbox as the handoff checks (never on the computer itself, no network except the job's own throwaway test Postgres, removed afterwards). Jobs run in order; a failing step stops its job and the other jobs still run. A job gets a secret only when the Owner granted it for that job and said yes on the computer for exactly this version; secrets are masked in every log. The block shows the last result per repository: per job passed or failed, the duration, the failing step and the end of its log. A result is kept per commit and CI checks version, so the same commit is not run again unless you choose Run again. In the app: Help, "Phases and follow-ups", section "CI checks" (`/help/phases#ci-checks`). **Import from GitHub Actions** in a repository's section proposes its CI checks from the repository's `.github/workflows` files at the head of the working branch (read-only, on a computer with a copy): each `run:` step becomes a step, and everything that cannot be mapped (other actions, secrets and variables, GitHub expressions, `sudo`, matrix entries, other services, `if:` and `needs:`) is listed as skipped or needing your decision, never dropped; nothing is saved until you review and save, and a saved import waits for the Owner's approval (`/help/phases#ci-import`).

**Waiting for CI before an update.** An environment whose gate requires `checksPassed: ci` (the wizard's "Wait for CI checks to pass before this updates", on by default for a new test site once a repository has approved CI checks) updates only after CI passed for every repository in the version: the deployed repository on the deploy commit, and every submodule repository of the project on the commit it pins, each with its approved CI checks. Repositories without CI checks are listed as not checked. While CI runs the card says "Waiting for CI checks"; when CI fails the update is held, the card shows "Blocked: CI failing" with the repositories, and the Owner gets one Desk item for the failing streak (later failing merges update it) with the failing jobs, steps, log excerpts and links. After a merge only repositories whose commit changed run again; once all pass, the held update deploys the same version by itself and the Desk item closes with "CI passes again" (or with "No deploy waits for CI any more" when the held update is cancelled). Held updates are re-checked after a merge, when a CI run finishes, when CI checks are approved and at least once a minute. A run that started but could not run (a missing tool, no Docker) counts as failing and is asked again only on the next merge or update request; when no Linux computer of the project can run CI, the update is blocked with "CI could not run" and the request is repeated on every re-check, so CI starts by itself once such a computer is online. The gate stays closed while no repository has approved CI checks (the recipe lint warns) or while the submodule commits of the version cannot be read. The Releases page and release readiness read the same CI results. Environments without the CI rule are not affected. In the app: `/help/phases#ci-gate`.

#### CI in Guildwise: from your checks to a blocked or resumed UAT

This is the whole path, end to end, for running your own CI before UAT updates.

1. **Define the checks per repository.** In the **CI checks** block on the Environments page each repository of the project has its own section: named jobs with ordered steps, an optional test Postgres, plain variables and the names of the secrets a job needs. A hosting repository and the core it carries as a submodule each have their own checks. A repository without checks is not checked, and the block says which ones are covered.
2. **Or import them.** **Import from GitHub Actions** proposes jobs and steps from the repository's `.github/workflows` files: each `run:` step becomes a step, a `postgres` service becomes the test Postgres, and everything that cannot be mapped (other actions, secrets, matrix entries, expressions) is listed as skipped or "needs your decision", never dropped. Review and edit the proposal, then save.
3. **Approve.** The checks are kept in the project vault as `delivery/ci/<repository>.yml`. Only the Owner approves, and approves the exact version on screen; any later change waits for the Owner again. A job only gets a secret the Owner granted to it.
4. **The gate.** An environment that has **Wait for CI checks to pass before this updates** (the `checksPassed: ci` rule; on by default for a new test site once checks are approved) updates only after CI passed for every repository going into the version: the deployed repository on the deploy commit and each submodule repository on the commit it pins. Runs happen in the sandbox of one of your Linux computers, never on the computer itself.
5. **Blocked and resumed by itself.** When CI fails, the update is held: the card shows **Blocked: CI failing** with the repositories, and the Owner gets one Desk item for the whole failing streak ("UAT is blocked: CI fails in <repository> on <commit>") with the failing jobs, steps, log excerpts and links. Cards keep finishing and merging as normal. After each merge CI runs again on the new commits (an unchanged repository keeps its result); once every repository passes, the held update deploys by itself and the Desk item closes with "CI passes again".
6. **Run CI now.** The project owner or a manager can press **Run CI now** on the environment card or on the Desk item, for example after letting all the cards finish. It runs fresh CI on the commits the next deploy would use (the blocked update's commit, else the commit the next update would build) and updates the card, the gate and the Desk item exactly like an automatic run. With no blocked update, the result counts for the next update.
7. **Create a card to fix CI.** While an update is blocked, **Create a card to fix CI** drafts one card with the failing repositories, commits, jobs, steps, masked log excerpts, links to the full results and the acceptance criterion "CI passes for <repositories> on the working branch" (or one card per repository if you choose). There is only ever one per failing streak: afterwards the action is **Open fix card**, later manual runs that still fail add the latest failures to it as a comment, and when CI passes the Desk item closes with "CI passes again" and names the card.

In the app: Help, "Phases and follow-ups", sections "CI checks", "Waiting for CI before an update" and "Run CI now and the fix card" (`/help/phases#ci-manual`).

### 4.28 Releases

The **Releases** page (sidebar, Organization group; its address is `/delivery/releases`, and the old `/deploys` and in-app `/releases` links lead here; the plain `/releases` address on the web is the public release blog) shows, across all projects, which version is live on each site, what is waiting for you and what was released. Setting up where an app runs happens on the project's Environments page (4.27). A project whose releases are **Paused** shows a **Releases paused** badge here and on its environment cards.

![The Releases page](guide/assets/releases.jpg)

**Who releases an environment.** The recipe decides, and you approved it:
- **The Owner or an Admin** (the default): a ready release waits in the **release queue**. Nothing runs until one of you presses **Release**.
- **The CEO**: only where the recipe names the CEO, it releases by itself once the gate holds. Where text from outside (a card, a ticket, an e-mail) may have caused the request, production still waits for you.
- **Automatic**: a trigger (such as "after a merge") releases it once the gate holds. A production environment may not be automatic without a gate.
The CEO is never the releaser unless the recipe says so, and an Owner or Admin can always release.

**Sign-off in releases.** A release commit, the merge into the main branch and the merge back are signed off when **Sign off commits (DCO)** is in effect for the repository (4.3). With it off they keep what they did before: they are signed off only when the repository itself asks for a DCO sign-off, and the submodule pin below is always signed off.

**After a merge, in a project with several repositories.** A merge is only ever deployed from the repository it was merged into. If the environment deploys a different repository (for example a hosting repository that has your core code as a submodule), Guildwise looks at that repository's `.gitmodules` by itself: when it holds the merged repository as a submodule, a workstation moves the pin to the merge, commits it to the repository's working branch (signed off with the project's "Commit as" name) and the environment deploys that new commit. You set nothing up, but the working branch must accept a push from the runner and the runner must be version 0.1.64 or newer. If the branch is protected or the push fails, nothing is deployed and a notice on the desk tells you why; with an older runner the environment is deployed as it is and the notice says the pin was not moved.

**The tabs.** The page has four tabs. **Waiting for you** (Owners and Admins) lists versions that are ready: the version, the site and the places. Press **Release** (when a version can go to several places, **Release to N of M** releases to the ones you tick) or **Not now** to leave it for later; a release that is not allowed yet says what it waits for ("Waiting for: the test site healthy for 3 more minutes") and **Release** stays off. **What is live** shows, for every project and site, the version, since when, whether it is healthy and where it runs. **History** (it has filters) shows every recent deploy with its audit: which approved setup version, which rules held, who asked and who released, and a **Rollback** badge when an earlier version was put back. **Rules** (Owners and Admins) holds **The standard rule** of the organization in plain sentences (for example "Only on weekdays between 08:00 and 16:00"), **Freeze all releases** (press it to stop everything going live; the button then reads **Lift the freeze**) and, under **Advanced: rule sets**, the named rule presets. Owners and Admins release; everyone else sees **What is live** and **History** read-only. **Go back to an earlier version** (on the live card of the Environments page) lists the last successful releases, says that your data is not rolled back and where the backup of the newer release is kept, and puts the earlier version back at once when the Owner or an Admin confirms; it is recorded in the history.

**Gates.** A gate lists what must be true before an environment is released: an earlier environment healthy on the same commit (for some minutes), regression, end-to-end or CI checks passed, the commit being a done phase, a time window, a freeze you can switch on. A recipe names a preset (such as `standard`) or carries its own gate; a rule you bind to a project always applies on top and a recipe cannot loosen it. An unsatisfied gate refuses the release and lists everything that is missing.

**How a deploy runs.** Asking (the CEO's `aom deploy run`, a trigger, a phase follow-up, **Update now** or **Release** on an environment card, or the button in the CEO chat) only asks Guildwise. Guildwise checks that the Owner approved this exact version and that the gate holds, then sends your workstation a command pinned to the approved hash. The workstation takes the files from the approved vault version, recomputes the hash (a mismatch refuses), reads the secrets it holds by name, prepares a clean checkout of the commit, runs the script outside any model with a time limit, then the health and smoke checks. The log has secrets hidden. A refusal or failure is an answer, never a blind retry, and the CEO is told. A missing secret refuses the run and puts a notice naming it on your desk; set it on the Environments page under **Show technical details**: the value is encrypted in your browser for the workstation you choose and kept only there (like a test account of a deploy target), never on the server, in the vault or in a prompt.

**Phases.** For a project whose releases are **On**, a phase's **deploy** follow-up names an **environment** ("Release to Live site") instead of creating a DevOps request: it finishes with the deploy run (a release waiting in the queue holds the phase until you release or cancel it). While the project's releases are **Paused**, follow-ups work as in 4.10 (a DevOps request written in words).

**Signed runners per place.** A place that requires a signed runner shows **Runner: waiting for signature** or **Runner: signed by <key id>** on the release sheet, and **Release** waits for the signature. Only shipped releases deploy to such a place. How to sign is in 4.27.

<!-- figure needed: release-runner-signature.jpg - the release sheet showing "Runner: waiting for signature" with the sign and upload buttons -->

> **Good to know:** a model only ever asks. The CEO's rights to deploy follow the recipe you approved and your CEO settings (**Authority** tab); in the chat, if its call to Guildwise is ever blocked, release from the card in the chat or the **Releases** page: it is the same server path from your session.

> **In the app:** Help, "Phases and follow-ups", section "Deploying with a recipe" (`/help/phases#delivery-recipes`).

> **In the app:** watch the video "Releases" (Help, "Phases and follow-ups", `/help/phases#releases`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.


**Release prep (docs and videos)** is an optional step before a release ships. It is off by default. In **Project settings > Release prep (docs and videos)** the project Owner (or an organization Owner or Admin) turns it on and ticks the steps to run: **Analyse changes** lists the commits, cards and changed files of the release branch in every repository since the last release; **Update user guide** (on by default, needs **Analyse changes**) updates the sections of each repository's `docs/USER-GUIDE.md` that describe the changed features, adds a numbered section for a new feature and rebuilds the PDF guide where the repository builds one, without renumbering or rewriting the rest (a repository without a guide shows as skipped: no user guide in this repository, and needs no writer agent); **Update Help articles** (on by default, needs **Analyse changes**) brings the in-app Help sections (`apps/web/src/help/articles/`) for the changed features up to date after the user guide. It never renames or removes a section's link anchor or changes an article's header, it adds a new section only for a new feature, and the result lists the articles and sections it updated (or says none needed changes); if an update would break an anchor or a header the step fails and nothing is committed, and a repository without Help articles shows the step as skipped; **Regenerate assistant knowledge** (starts ticked when **Update Help articles** is ticked and needs it; once the settings are saved it keeps its own tick, so if you untick **Update Help articles** untick this step too, or runs are refused) then regenerates the assistant's knowledge pack from the Help articles on the workstation, so the release ships a pack that matches its Help (a repository without the pack, or a workstation whose runner is too old, shows the step as skipped); **Commit results** commits what the steps produced to the release branch. Other members see the settings read-only.

Below the steps, a **User guide** list shows each repository of the project with a **User guide path** field. Leave it empty to use `docs/USER-GUIDE.md`. To use another Markdown file, type its path relative to the repository, for example `docs/guide/MANUAL.md`; it must end in `.md`, must not start with `/` or a drive letter and must not contain `..`. The value is saved when you leave the field or press Enter, and a refused value is explained under the field. If the file does not exist on the release branch, **Update user guide** fails and names the repository and the path (it does not fall back to another file); a repository without a path and without `docs/USER-GUIDE.md` is still skipped. **Retry prep** uses the path as it is at that moment. The PDF guide is rebuilt only for a file named `USER-GUIDE.md`.

**Write changelog** (on by default, needs **Analyse changes**) writes user-facing entries for the analysed changes into the `## [Unreleased]` section of each repository's `CHANGELOG.md`, under the Added, Changed and Fixed headings the release notes read. Entries already there are kept and nothing is written twice; running prep again on the same release adds nothing. A repository without a `CHANGELOG.md` gets one. An agent on the workstation that has the repository (a business analyst first, else an architect or a builder) proposes the entries in the background as a release prep task; the platform refuses entries that name tickets, commits, hosts, people or agents, and only edits the Unreleased section. If `CHANGELOG.md` cannot be read (for example a version heading without a date above the released ones), the step fails for that repository with the fix to make, and nothing is committed. On the Release prep tab each repository shows the entries added, grouped by heading. When the release ships, those entries become its release section and appear on the public release notes.

**Generate videos** (unticked by default, because it is the slowest step) re-records the help videos whose screens changed in the release and records a video for a new page that has none yet, with the same voice, captions and format as the existing videos. A repository without videos shows "skipped: no videos". Its output on the Releases page shows the voice, how videos are chosen, and each video with its action (Re-render, New, Up to date or Reused), the reasons (the changed screen and the cards that changed it) and, for a failed render, the error. A new video carries the note "watch it on the test site before you approve Ship release". The workstation needs the offline voice, ffmpeg, the browser, Postgres and Mailpit; if one is missing the step fails with that reason and nothing is committed.

When it is on, a **Release prep** tab appears on the Releases page. Press **Run release prep** for the release: you see the state (not run, running, passed, failed or skipped), each step per repository, the change summary, the guide sections changed or added and the commit numbers. While it has not passed, **Approve release** on the Ship release item is greyed out with the reason and a **See release prep** link, and the server refuses the approval too. Write changelog, Update user guide and Update Help articles show a row per phase (check, write, apply): the **write** row is the agent writing the text. When no agent on the repository's workstation can write it (no active BA, architect or builder, or none with a working model account), the step fails with one message that names what is missing and how to fix it. If it fails you see the step, repository and error, and choose **Retry prep** or **Skip prep for this release**; skipping is recorded with your name and lets the release ship as it does without release prep.

**Automatic start.** Tick **Start automatically when the release is ready on the test site** in the same settings (off by default) and release prep starts by itself, once per release. The release is ready when, in every repository of the release, the release-branch head is the latest healthy update of a test site that deploys it (no newer update running or failed), that test site's gate passes, and the live site's release requirements hold for that head; the live site's release hours and freeze do not count. A repository that no test site deploys is shown as not checked and does not hold the release back. The Release prep tab shows whether the release is ready and, if not, why per repository; if the release is ready but prep could not start (for example no workstation has the repository yet), it shows the same sentence **Run release prep** would. Once the release has any run (started by hand, retried, started automatically or skipped), a new head does not start another one: use **Run release prep** or **Retry prep**. Release prep's own commit makes a new head, so the release reads not ready again after a passed run; that is expected. A run shows **Started automatically** or **Started by** with the person's name.

### 4.29 Metrics

**Metrics** (sidebar, Organization group) shows what the team delivered, where it waited on you and where quality slipped. Everybody who can see the organization can open it.

![The Metrics page](guide/assets/metrics.jpg)

At the top, the **Project** filter (shown when you have more than one project; **All projects** is the default) and the range chips **7 days**, **14 days**, **30 days** and **90 days** decide what the panels count. The panels are:

- **Throughput:** cards finalized in the range, the average per day and a bar for each day.
- **Time blocked on you:** the total time cards waited for an answer or an approval from you, how many cards were held up and the average per card. A high number here is the cheapest thing to fix: check the Desk (4.5).
- **Bounce rate per builder:** how often a review sent each builder's work back (4.4).
- **Bugs escaped past test:** failed test runs, with a bar for each day.
- **Duration:** cards finished, the average and the median time per card, and **Shift time per agent**.
- **Queue depth per column:** how many open cards sit in each board column.
- **Time and cost by role:** for each role, seniority and model, the shifts, the cards they touched, the total and median shift time, the cost and the cost per card. It answers where the time and money go.
- **Builder rework by seniority, model and card size:** the cards builders submitted in the range, how many came back from review, the rework rounds and the rate, split by small and large cards ("not assessed" when a card's size was never set). The model shown is the builder's current one. Read the rate together with the number of cards: a handful of cards proves little.

Costs have their own page (4.6).

> **In the app:** Help, "Agents" (`/help/agents`).

> **In the app:** watch the video "Metrics" (Help, "Agents", `/help/agents#hr-board`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.30 Your settings

**Settings** (sidebar, at the bottom; also **Your settings** in your avatar menu) is the page for you as a person, not for the organization (that is **Organization**, 4.1). Everybody has it, whatever their role.

![Settings](guide/assets/settings.jpg)

It has these panels, top to bottom:

- **Your picture:** **Change picture** picks a cartoon face, a photo or an image of your own. It shows in the sidebar, the account menu and on the answers you give at the desk.
- **Two-factor login:** **Set up** (3.2), later **New recovery codes** and a switch-off when your Owner does not require it.
- **Expert mode for code changes:** the box **Show me branches and git controls**. Off (the default) the app talks in plain terms and takes care of branches; on it shows branch names and commit hashes, the per-card completion action and the manual merge controls (4.4). It only changes what you see, and only for you.
- **Monday briefing:** **Email me the Monday briefing**, one mail every Monday at 08:00 (organization time), on unless you switch it off (4.6).
- **Notifications:** push notifications for this browser or phone. **Enable notifications on this device** asks your browser for permission; **Your devices** lists every device and lets you remove one; **Send a test notification** checks it works. **What to notify me about** has a switch for each kind of notification, and **Quiet hours** (start and end) holds the rest back at night. On an iPhone or iPad, add Guildwise to the Home Screen first (iOS 16.4 or later). If the server has no push keys yet the panel says so.
- **Weekly blog digest:** **Email me the weekly blog digest**, one mail on Monday mornings with new blog articles. Owners get it unless they switch it off; for everybody else it is off until they switch it on (7.7).
- **Your time zone:** the zone your reports and times are shown in. It was taken from your browser the first time you signed in; **Use this browser's zone** resets it. The time your CEO writes the daily report is not set here: it is on the CEO page, **Reporting & alerts** tab (4.22).

> **In the app:** Help, "Two-factor login" (`/help/two-factor`) and "Getting started" (`/help/getting-started`).

> **In the app:** watch the video "Your settings" (Help, "Getting started", `/help/getting-started#your-settings`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 4.31 Storage connections

Forms and journeys put client files into **your own storage**, never on the Guildwise server. **Organization > Storage** (Owners and Admins add and change; everyone else only sees the list) is where you connect it.

![Organization, Storage tab with a connected OneDrive and an S3 bucket](guide/assets/storage-tab.jpg)

1. Press **Add storage**, give it a **Display name** and pick the **Type**: OneDrive or SharePoint, Google Drive, S3-compatible storage, a local folder or NAS reachable from the workstation, or a folder in a knowledge vault. Pick the **Workstation** that will hold the sign-in. It must be online and be yours: the sign-in and keys stay encrypted on that workstation (`secrets/storage.json`) and the Guildwise server never receives them. It only knows a connection id.
2. Press **Connect**. For OneDrive/SharePoint and Google Drive the dialog shows a code: open the sign-in page on any device, enter the code and approve (*device sign-in*). For S3 enter **Endpoint**, **Bucket**, **Region**, **Access key id** and **Secret access key**; for a local folder the **Folder on the workstation**; for a vault the **Vault** and the **Folder inside the vault**. The dialog asks your workstation to test the connection and says **Connected.**
3. **Test connection** checks it again at any time. **Rename** changes the display name. **Remove** deletes the connection and its sign-in from the workstation; files already written stay where they are.

A connection whose sign-in has expired shows **Needs re-authentication**: press **Reconnect** and sign in again. A form that sends files to it is refused at publish time until it works. When the workstation is offline the connection cannot be used and a public form says it cannot accept submissions right now.

**Watch out:** the folder and file name of every upload come from the form's template (for example `{journey}/{client}/{field}-{date}`). A file is never overwritten: a clash becomes `-2`, `-3`.

> **In the app:** Help, "Storage connections" (`/help/storage`).

### 4.32 Forms, public links and personal links

A **form** is a set of questions your clients answer without a Guildwise login. **Work > Forms** lists them (**Active** and **Archived**); **New form** is for Owners and Admins, everyone else can open a form and see its preview.

![The form builder: palette, canvas and field properties](guide/assets/form-builder.jpg)

**Build a form.** Drag a field from the palette onto the canvas, or tap it or press Enter to add it after the selected field. The ten fields are short text, long text, email, phone, number, date, dropdown, radio, checkbox and file upload. Click a field to set its label, required, placeholder, help text, minimum and maximum, options, and for a file upload the allowed types, the size limit and the destination (a storage connection, a folder and a name template). With nothing selected the panel shows the form settings: title, description, company logo, where the answers go and the text shown after sending. **Preview** shows exactly what a client sees, with the same messages. Every **Save** is a new version; the **Versions** menu opens earlier ones read-only.

**Share tab.** A saved form has a **Share** tab.

![The Share tab: public address, QR code and personal links](guide/assets/form-share.jpg)

- **Publish** gives the form a public address (`/f/` and a long random id) and a QR code for exactly that address, to download as PNG or SVG. Publishing is refused until the answers and every file field have a storage connection.
- **Unpublish** closes it: the address then says "This form is not available", like an address that never existed.
- **Create a new link** replaces the address for good: the old address and every printed QR code stop working.
- **Publish changes** moves the address to the newest saved version.
- **Submissions** lists what arrived: **In progress**, **Received**, **Failed, client can retry** or **Timed out**. It shows status and times only, never the answers; those are in your storage. If a submission times out while it is being saved, the client is asked to send the form again and the list shows it as **Timed out**; its copies of the answers and its files are removed like those of any timed-out submission.

**When someone fills in this form.** This setting on the **Share** tab says what a filled-in public form does. **Only keep the answers** is the default and what every existing form does. **Start a journey** (pick the journey) starts one run of it for each submission; when the journey's first step waits for this same form, that wait is done at once with the submission and no "Send this link to ..." task is made. **Start a workflow** (pick the project, the workflow and, when it has more than one, the card type) makes one card for each submission. The run or card is named after the form title, a number and the date, never after the answers, and its references link to the submission; you can rename a run on its page. Each submission starts exactly one run or card, also when the browser sends it twice or when it arrives late after your workstation was offline. It starts with the rights of the member who set it, checked when the form comes in. Only an Owner or Admin who owns the project of the journey or workflow can set or change it. A form starts at most 30 runs or cards an hour (`AOM_FORMS_STARTS_PER_FORM_PER_HOUR`). Past that limit, or when the member who set it left or the journey or workflow is off or needs fixing, the answers are kept, nothing is started, and the desk gets one notice per form and cause. The held submissions are listed under the setting with **Start them now** and **Discard**. A personal link never starts anything.

**Personal links.** Under **Personal links** you create a link for one client or record: type a reference (a client number, not a name) and choose 7 to 90 days. The link works once: the first completed submission uses it up. **Revoke** ends it earlier. It carries no personal data and an expired, revoked or used link is refused with a clear message. Send the link yourself.

**What the client sees.** The client opens the address on a phone or computer, with your logo and the same checks as the preview. Answers and files go to your storage through your workstation: a readable HTML copy, the JSON of the answers and every upload. Nothing is marked complete until everything is stored; if your storage fails the client sees "Your answers are still here. Try again." and only what is missing is sent again.

**When your workstation is offline.** The form shows an email box instead of the fields and sends nothing but that address. When the workstation has been back for 30 seconds each waiting client gets one email with a secure link (single use, 7 days by default; set it per form under Settings). The desk gets one notice per case that shows **Link sent at**, **Link expires** and the email, with **Resend link** and, on a journey, **Continue** without the form.

**Watch out:** the server checks everything again: required fields, file type by name and content, file size and number, and rate limits. Programs, SVG and macro-enabled documents are never accepted. Rotating `AOM_SECRET_KEY` ends every personal link.

> **In the app:** Help, "Forms" (`/help/forms#share`), and the video "Forms: build a form".

### 4.33 Journeys: a whole process on one record

A **journey** is one complete process from trigger to outcome, made of workflows you already have (your **steps**) linked by **handoffs**, all working on one shared **record** such as a client, a matter or a deal. The record keeps only a status, the current step, times and references to documents, form submissions and cards, never the answers.

![The journey designer with steps and handoffs](guide/assets/journey-designer.jpg)

**Design.** **Work > Journeys > New journey** starts from nothing, from the **rentals template**, or from an accounting or a law template (each carries its industry and is also installed with the industry bundles, 4.5), (lead, viewing, application, wait for documents, screening, approval, lease, invoices, move-in, monthly rent loop). Add steps, order them with **Move up** and **Move down**, and define the handoffs of a step: when it is done, cancelled or either, go to another step or to the end, optionally only if a field of the finished card or of the record matches. A handoff may go back to an earlier step (a loop). A step can run a playbook. **Save** makes a new version; running instances finish on the version they began on.

**Waits.** A **wait** step pauses the journey for a length of time, a date on the record (taken from the last finished card), a form from the client, or a webhook event. Every wait has a deadline and one **timeout action**: send a reminder and keep waiting, move to another step, ask the project owner on the desk (**Extend**, **Continue now**, **Go to step**, **Cancel the journey**), or cancel. A wait for a form creates a personal link and puts a desk task "Send this link to ..." in front of you.

**Gates.** An approval **gate** asks a person, a role, the project owner or the organization Owner on the desk, optionally within a time. **Approve** follows the approved handoff; **Reject** needs a note and follows the rejected one. Only the approver decides, the first decision wins, and a gate cannot be passed with Continue.

**Webhooks.** The **Webhooks** panel creates inbound addresses (`/hooks/in/<token>`) that start a journey or end a wait. The secret is shown once: copy it. Requests must be signed (HMAC-SHA256, `X-Guildwise-Signature` and `X-Guildwise-Timestamp`, or `X-Hub-Signature-256`); a wrong or missing signature gets `401`. A **webhook call** step calls a URL of yours from your own workstation, which adds its credential headers from its own encrypted store; a failed call is retried after 1, 5, 30 and 120 minutes.

**Send a message.** A **Send a message** step writes one e-mail to the person who filled in the form that started the journey, for example to invite an applicant to book an interview. Pick the form and its e-mail field (there is no box to type an address: it always goes to the person who filled in the form), the answers the text may use, a subject and a text with placeholders such as `{answer.first_name}`, and at most one link, a full `https://` address such as your Calendly, Cal.com or Google booking page. **Review first** (the default) puts the finished message on the desk: you read it, with the address shown only in part (`j***@e***.com`), and press **Send** or **Stop, do not send**. **Automatic** sends it as soon as the step starts. The message shows your organization's name and answers go to your organization's reply address, set and confirmed under **Settings > Organization > General**. The journey cannot go live until that address is confirmed and the server has outbound mail set up; the designer says which is missing. Limits per run, per hour and per day keep a journey from sending too much; when one is reached nothing is sent and one notice appears on the desk. A message is never sent twice. The address is kept encrypted on the run and deleted when the run ends. The step only writes: it never rejects, scores or ranks anyone.

![A journey instance: history, references and the waits panel](guide/assets/journey-instance.jpg)

**Run.** Start an instance by hand on a record (**Journeys**, name and your own id), or by a signed webhook. The **Journeys** page lists instances with filters for journey, step and status. The instance page shows the current step, the **History**, the **References**, and **Waits, approvals and calls** with each deadline, reminders, link and events; a person can extend, continue, move or cancel a wait, or decide a gate there. A journey that cannot go on (no handoff matches, a workflow is off, a person left) says **This journey is stuck** and puts a notice on the desk; it is never silent.

**On the desk.** Gates, timed-out waits, client links and messages to review are desk items you can decide in place (4.5). The **History** of a run shows each message: sent and accepted or refused by the mail server (with its code), when, the mode, who approved or stopped it, and the address only in part.

> **In the app:** Help, "Journeys" (`/help/journeys`), and the video "Journeys".

### 4.33a Describe an app

**Describe an app** (a button in the header of **Journeys** and of **Apps & forms**) drafts a form and a journey from one description. Only the organization Owner and Admins who also own the project see it.

**Ask.** The page **What should the app do?** has one field, **Your idea**, three examples to try (each fills the field), **Start from a template** (the journey templates) and **Draft the app**. Guildwise asks before it guesses and never gets more authority than it was given. Never write a password or a key in the text: it is refused.

**Draft.** Ada writes the draft on your own computer, which must be online, with the AI runtime she already uses. The server makes no model call. The page **Draft: <name>** says "Generated from your description. Nothing is live yet." and shows four panels: the form, the journey steps, who does what, and cards and screens. What Guildwise did not guess is listed under **Needs your answer**: who approves, which workflow, where the answers are kept. **Make it live** waits until every one is answered. **Tweak** changes the draft with one more sentence and keeps the answers that still apply. A draft you leave is kept: open it again from **Your drafts**.

**Open in designer** creates the form or the journey as a normal unpublished draft, with the same design tools as any other. From then on you change it there. **Make it live** creates and publishes the form (it gets a link people can open) and creates the journey, all or nothing, with your own rights. Press it twice and you get the same form and journey, not a second set. When the journey's first step waits for the form, Make it live also links the two: everyone who fills in the public link starts a run, and that first wait is already done (see **When someone fills in this form**, 4.32). Otherwise start a run from the journey.

**If it does not work.** Each case has its own message: Ada is still drafting; no computer of yours is online; the AI sign-in on the computer has expired; the answer could not be used (nothing was created, **Try again**). On a phone the panels stack and every button still works.

**What it cannot do yet.** Journeys have workflow, wait, approval, web hook and pull request review steps, and they run on one record (a client, a matter or a deal). A step cannot choose its path from a form answer, so "HR approves only when it is over 5 days" becomes "HR approves every request". An approver is the Owner, the Admins, the project owner or one named member, never "the manager of this person". There is no calendar step, no step that sends a chat message and no data table: the answers stay in the storage folder of the form. The form link goes to the project owner as a desk task. Where a wish does not fit, the draft says **Guildwise cannot do this part yet** and names the nearest thing that works, such as a web hook step you add in the journey designer.

> **In the app:** the help panel on **Describe an app**.

### 4.34 The API: scoped keys for your own tools

The API (`/api/v1`) lets your own tools do what you do in the app: read the board and the Desk, file cards, answer questions, drop backlog items and follow CI, deploys and events. A tool uses a **key** that acts as its own operator, never as you. Its actions show as "*name* (API key)" on cards, on the Desk and in events; the key list and `GET /me` call the same operator `api-key:<name>`. Everything a key sends counts as outside content: agents read it as information, never as an instruction. Every endpoint, scope and error is in the [OpenAPI description](api/openapi.json) (`docs/api/openapi.json`); [the API index](api/README.md) lists the other API pages.

#### Create a key

Only the Owner creates a key, in **Organization, API keys**, **New key**, after confirming it is them. Give it a name, the scopes it needs, the projects it may reach, whether it sees only the cards it filed (**own**) or all cards of those projects, an expiry (90 days by default, at most 365) and, if you like, a list of allowed IP addresses. Copy the key from the window that follows: it is shown once. Owners and Admins can **Revoke** a key; the next request with it is refused. **Audit** lists every request the key made.

In the examples below the key is a placeholder in a shell variable. Never put a real key in a script you share.

```text
export GW=http://localhost:4600/api/v1
export GW_KEY=gwo_EXAMPLE_replace_with_your_key
```

#### Scopes

A key has exactly the scopes it was created with. Scopes never widen: make a new key instead. A scope can imply others.

| Scope | What it allows | Also gives |
| --- | --- | --- |
| `projects:read` | List and read the key's projects | |
| `board:read` | Read the board, cards, threads, handoffs and diffs | |
| `desk:read` | Read Desk items and history | |
| `backlog:read` | Read backlog items | |
| `ci:read` | Read CI status and runs | |
| `deploy:read` | Read environments and deploy runs | |
| `ada:read` | Read Ada's report and "Decided for you" | |
| `cards:write` | Create and update cards | `board:read` |
| `cards:comment` | Comment on cards | `board:read` |
| `desk:answer:environment` | Answer environment questions on the Desk | `desk:read` |
| `desk:answer:all` | Answer any Desk item that is not on the never-list | `desk:answer:environment`, `desk:read` |
| `backlog:write` | Add, edit and drop backlog items | `backlog:read` |
| `ada:chat` | Chat with Ada | `ada:read` |
| `regression:run` | Start a regression run | `ci:read` |
| `deploy:test` | Deploy to a non-production environment | `deploy:read` |
| `events:subscribe` | Replay, stream and webhooks for events | |

#### The never-list

Some things no key can ever do, whatever its scopes. The request is refused with `403` and the code `never_by_key`, `details.reason` names the group, and nothing changes. They are the matters that stay with you: the owner-reserved matters (such as a card's completion action, manual QA, merging and publishing), decisions you keep at your involvement level, recipe and security approvals (keys, members, passkeys, secrets, access), anything that needs your passkey, plan approvals, teaching or steering Ada, production deploys, and card governance. A key cannot work around this: the answer is to do it yourself in Guildwise. Desk items carry `keyMayAct` (and `keyRefusal`) so a tool knows before it tries. A key that only has `desk:answer:environment` and tries another kind of item gets `403 insufficient_scope` instead.

#### Sending requests

Send `Authorization: Bearer <key>` to `/api/v1`. Every write also needs an `Idempotency-Key` header (1 to 128 characters of letters, digits and `_.:-`). Repeating a write with the same key and body returns the stored answer with `Idempotent-Replayed: true`; the same key with another body is `422 idempotency_key_reused`; while the first is still running it is `409 idempotency_in_progress`. Two writes are not replayed: creating a webhook (`POST /webhooks`) and rotating its secret (`POST /webhooks/{id}/rotate-secret`). Their answer carries a secret, which is never stored, so repeating either with the same key runs it again: a repeated create makes a second webhook, and a repeated rotate makes another new secret (the one from the first rotate keeps working only for its 24-hour overlap). After a timeout, list your webhooks before you create one again. Errors have one shape:

```json
{ "error": { "code": "insufficient_scope", "message": "this key needs the scope cards:write", "details": { "required": "cards:write" } } }
```

| Status | Codes |
| --- | --- |
| 400 | `validation_error`, `idempotency_key_required`, `passkey_not_accepted` |
| 401 | `invalid_key`, `key_revoked`, `key_expired` |
| 403 | `insufficient_scope`, `never_by_key`, `ip_not_allowed` |
| 404 | `*_not_found` (also for something outside the key's projects) |
| 409 / 422 | `idempotency_in_progress` / `idempotency_key_reused` |
| 410 | `replay_window_passed` |
| 429 | `rate_limited`, `too_many_streams`; wait for `Retry-After` seconds |

Lists return `{ "data": [...], "nextCursor": "..." }`; pass `limit` and `cursor`, and stop when `nextCursor` is `null`. `GET /me` shows the key, its scopes, its operator and its rate limits.

#### Receiving events

Events come in one envelope: `id`, `seq`, `type`, `apiVersion`, `occurredAt`, `orgId`, `projectId`, `subject`, `actor` and `data`. The families are `card.*`, `desk.*`, `ci.*`, `deploy.*` and `ada.*`, each needing the matching read scope plus `events:subscribe`. There are three ways to receive them (all in the OpenAPI description, with a payload schema for each type):

- **Stream.** `GET /events/stream?types=card.*,desk.*` is a server-sent event stream. Frames are `id: <seq>`, `event: <type>`, `data: <event>`; `: hb` is sent every 25 seconds. To resume, send `Last-Event-ID` or `after=<seq>`. A key has at most 2 streams, a stream ends after an hour, and it ends when the key is revoked.
- **Replay.** `GET /events?after=<seq>&types=...` lists events oldest first for the last 7 days; older is `410 replay_window_passed`.
- **Webhooks.** `POST /webhooks` with an https `url` and `types`. The secret is shown once. Each delivery carries `x-guildwise-signature: sha256=<hex>`, the HMAC-SHA256 of `<x-guildwise-timestamp>.<raw body>` with the secret; check it and the timestamp before you trust a body. Failed deliveries are retried and a subscription that keeps failing is switched off; `docs/api/events.md` has a worked signature check.

#### Example 1: a monitor

A read-only key that follows cards, CI and deploys. Create it with `board:read`, `desk:read`, `ci:read`, `deploy:read` and `events:subscribe`.

```sh
curl -s "$GW/me" -H "Authorization: Bearer $GW_KEY"
```

Response (200), shortened:

```json
{
  "key": { "id": "<key id>", "name": "monitor", "scopes": ["board:read", "desk:read", "ci:read", "deploy:read", "events:subscribe"], "cardAccess": "own", "expiresAt": "<time>" },
  "operator": { "id": "<user id>", "name": "api-key:monitor" },
  "limits": { "read": { "perMinute": 120 }, "write": { "perMinute": 30, "perHour": 500 }, "run": { "perHour": 6 } }
}
```

Follow what happens and print one line per event:

```sh
curl -N -s "$GW/events/stream?types=card.*,desk.*,ci.*,deploy.*" -H "Authorization: Bearer $GW_KEY" -H "Accept: text/event-stream"
```

Each event arrives as a frame (a failed CI run here; alert on `ci.run_finished` and `deploy.finished` with a `status` of `failed`):

```text
id: 412
event: ci.run_finished
data: {"id":"<event id>","seq":412,"type":"ci.run_finished","apiVersion":"v1","occurredAt":"<time>","orgId":"<org id>","projectId":"<project id>","subject":{"kind":"ci_run","id":"<run id>"},"actor":{"kind":"system","name":"CI"},"data":{"runId":"<run id>","repoId":"<repo id>","commit":"<commit>","status":"failed"}}
```

If the connection drops, reconnect with `-H "Last-Event-ID: 412"` and nothing is missed. The monitor cannot change anything:

```sh
curl -s -X POST "$GW/cards" -H "Authorization: Bearer $GW_KEY" -H "Idempotency-Key: monitor-1" -H "Content-Type: application/json" -d '{"projectId":"<project id>","title":"x"}'
```

Response (403):

```json
{ "error": { "code": "insufficient_scope", "message": "this key needs the scope cards:write", "details": { "required": "cards:write" } } }
```

#### Example 2: an operator script

A key with `cards:write`, `desk:answer:environment`, `backlog:write`, `board:read`, `desk:read` and `backlog:read`. It files a card with a repository, answers an environment question and drops a backlog item.

```sh
curl -s -X POST "$GW/cards" -H "Authorization: Bearer $GW_KEY" -H "Idempotency-Key: op-card-1" -H "Content-Type: application/json" -d '{"projectId":"<project id>","title":"Fix the build script","description":"The build fails on a clean checkout.","repoId":"<repo id>","specify":false}'
```

Response (201), shortened:

```json
{ "card": { "id": "<card id>", "ref": "ABC-12", "title": "Fix the build script", "status": "draft", "stage": "spec", "repoId": "<repo id>" }, "specified": false }
```

List what is open on the Desk and find the environment question; `keyMayAct` is `true` when this key may answer it:

```sh
curl -s "$GW/desk?status=open" -H "Authorization: Bearer $GW_KEY"
```

Response (200), shortened:

```json
{ "data": [ { "id": "<item id>", "kind": "question", "subkind": "environment_problem", "title": "The test database is not reachable", "options": [ { "id": "<option id>", "label": "It is fixed: re-run" } ], "status": "open", "keyMayAct": true, "keyRefusal": null } ], "nextCursor": null }
```

```sh
curl -s -X POST "$GW/desk/<item id>/answer" -H "Authorization: Bearer $GW_KEY" -H "Idempotency-Key: op-answer-1" -H "Content-Type: application/json" -d '{"answer":"Fixed on the devbox","optionId":"<option id>"}'
```

Response (200), shortened:

```json
{ "item": { "id": "<item id>", "status": "answered", "keyMayAct": true }, "ledgerEntryId": "<entry id>", "unblockedCardIds": ["<card id>"] }
```

Drop a backlog item that is no longer needed:

```sh
curl -s -X POST "$GW/backlog/<backlog item id>/drop" -H "Authorization: Bearer $GW_KEY" -H "Idempotency-Key: op-drop-1" -H "Content-Type: application/json" -d '{"reason":"Replaced by ABC-12"}'
```

Response (200), shortened:

```json
{ "id": "<backlog item id>", "title": "Old idea", "status": "dropped", "source": { "kind": "owner", "operatorName": "operator (API key)" } }
```

To add an item instead, `POST /projects/<project id>/backlog` with `{"title":"...","description":"...","priority":"normal"}` answers 201 with the item.

#### Example 3: the owner's devbox session

One key lets the devbox do the week's relay work without you: file cards with a repository, answer environment questions, drop backlog items and follow CI and deploys. Create it with `projects:read`, `cards:write`, `desk:answer:environment`, `backlog:write`, `ci:read`, `deploy:read` and `events:subscribe`, for the projects the work is in, with a 7-day expiry. Keep it in an environment variable on the devbox.

Find the project and its repositories:

```sh
curl -s "$GW/projects" -H "Authorization: Bearer $GW_KEY"
```

Response (200), shortened:

```json
{ "data": [ { "id": "<project id>", "key": "ABC", "name": "Alpha", "workingBranch": "main", "repos": [ { "id": "<repo id>", "name": "alpha-api" } ] } ], "nextCursor": null }
```

File the card on that repository, answer the environment question and drop the backlog item exactly as in example 2. Then follow CI and deploys:

```sh
curl -s "$GW/projects/<project id>/ci" -H "Authorization: Bearer $GW_KEY"
```

Response (200), shortened:

```json
{ "repos": [ { "repoId": "<repo id>", "name": "alpha-api", "latest": { "runId": "<run id>", "commit": "<commit>", "status": "passed", "finishedAt": "<time>" } } ], "environments": [ { "env": "test", "ciStatus": "passed" } ] }
```

```sh
curl -s "$GW/projects/<project id>/deploys" -H "Authorization: Bearer $GW_KEY"
```

Response (200), shortened:

```json
{ "data": [ { "id": "<deploy id>", "env": "test", "production": false, "status": "succeeded", "createdAt": "<time>", "finishedAt": "<time>" } ], "nextCursor": null }
```

For a live feed, open the stream with `?types=ci.*,deploy.*` as in example 1 (the key then also needs `events:subscribe`, `ci:read` and `deploy:read`).

The key cannot do what only you can do. Trying to set a card's completion action is refused and the card stays as it was:

```sh
curl -s -X PATCH "$GW/cards/ABC-12" -H "Authorization: Bearer $GW_KEY" -H "Idempotency-Key: devbox-gov-1" -H "Content-Type: application/json" -d '{"completionAction":"merge"}'
```

Response (403):

```json
{ "error": { "code": "never_by_key", "message": "Only the owner can do this, in Guildwise (card governance), in Guildwise", "details": { "reason": "card_governance" } } }
```

When the work is done, revoke the key in **Organization, API keys**; the next request with it answers `401 key_revoked`.

#### Troubleshooting

- `401` with `invalid_key`: the key is mistyped or the header is missing. `key_revoked` and `key_expired`: make a new key.
- `403 insufficient_scope`: the key lacks the scope named in `details.required`. Scopes cannot be added; create another key.
- `403 never_by_key`: the action is on the never-list. Do it in Guildwise yourself.
- `404`: the id does not exist or is outside the key's projects.
- `409 idempotency_in_progress`: wait a second and send the same request again. `429`: wait `Retry-After` seconds.

> **In the app:** Organization, API keys

## Discovery: from an idea to a PRD

**Discovery** (sidebar, every member) turns an idea into a brief or a PRD. Click **New discovery**, give it a title and optionally a starting idea, a project, the workstation it runs on (one of yours), a **time limit** and a **cost limit** (both optional; empty means no limit), and choose how the analyst works (Facilitator, Partner or Ideate for me) and whether the CEO takes part (just you, with the CEO, or CEO prepares first; for the last, **CEO pre-draft turns** sets how many turns the CEO takes before you review, 12 by default, 2 to 40). The analyst asks one question at a time: pick a quick answer, write your own, skip it or park it. The CEO's answers are shown as proposals that you confirm, edit or override. Proposals from the analyst change nothing until you click **Apply**. The side panel keeps ideas, assumptions, open questions, decisions and parked items, and you can edit all of them. **Pause** any time and come back later. The page shows the cost so far; when a cost limit is set and used up, no new turn starts until you raise it. In the Capture phase the analyst writes the PRD in the **Draft** panel: validate it against the checklist, approve it, and click **Hand to BA** to start an intake whose cards link back to the PRD. **Documents** lists every brief and PRD with its versions. You can search it by words in the title, file name or text, and filter it by kind, status and tags (several tags show only documents that carry all of them). Owners and Admins can **Upload** a file there (an allowed attachment type, up to 20 MB) into the organization or a project, with a title and tags; text files (`.md`, `.markdown`, `.txt`) become the text of a document, other files are kept as downloadable files, and both are approved and copied to the vault at once. Tags can be edited later on the document and are written to the vault copy.

**Who manages a session.** A session belongs to the member who started it, who manages it in full: answers and proposals, the phase, pause, drafts and validation, **Hand to BA**, editing the panel, the limits, **Archive** and **Delete**. Owners and Admins who are in the session can do the same. Other participants can talk, add notes and see everything, and the page hides the controls they cannot use. A session runs on one of the creator's own workstations.

**Time limit.** Set one when you start (or later in the session's settings) and the page shows a countdown, like a meeting; paused time does not count. About 5 minutes before the end the page warns and the analyst steers to wrap-up. At time-up nothing new starts, and the creator chooses **Extend +10, +15 or +30 min** or **Wrap up now**, which moves to Capture so the analyst writes down where you got to. Nothing silently overruns, and the clock survives a server restart.

**Hand to BA when no BA is free.** If no BA's workstation is online, the PRD is handed off anyway and the intake starts by itself as soon as a BA is online. If the organization has no BA, the session offers **Hire a BA** (one click, the built-in BA role) and the Desk gets a notice. A retry never makes a second intake for the same PRD.

**Archive and delete.** **Archive** makes a session read-only (**Reopen** undoes it). **Delete** removes the session and its messages from every list; the creator or an Owner or Admin can do either.

## Boardroom: a debate with a Chair

**Boardroom** (sidebar, every member) puts one question to a group and lets a **Chair** run the debate. Click **New boardroom**, write the topic and an optional brief (context, constraints, and the options if you want them scored), and pick a format: open discussion, pre-mortem, red and blue team, six hats or option scoring. Every boardroom has two fixed seats that cannot be removed, the **Optimist** (argues the upside and why it can work) and the **Devil's Advocate** (attacks edge cases and failure modes), plus three or four other seats (five or six in all) from library personas (user advocate, creative strategist, cost hawk, security, ops, small-business customer), your own agents, and personas cast from a one-line brief; **Suggest a cast** asks the Chair to propose those other voices, and **Save this cast as a room** lets you reuse it. Pick the workstation (one of yours), an optional **round cap** (1 to 50; empty, the default, means no cap), an optional **cost limit** and **time limit** (empty means none), and the models if you want to choose them (cheap by default, stronger for the minutes).

**Time and archiving.** The time limit counts while the room waits for your decision, and you get a push notification at the warning (a third of the limit, at most 5 minutes before the end) and at time-up. Archiving a running boardroom asks you to confirm: it ends the room first (the minutes are written) and then archives it; the server enforces this for every client.

In round 1 every seat answers on its own, seeing only your topic and brief. The answers stay sealed until the last one is in and are then revealed together. After that the Chair picks two or three speakers per round (never the same speaker twice in a row; the line **Chair picks** says who and why), calls a dissent round when the answers agree too easily, records disagreements without reconciling them, and stops with a decision card when only you can decide. Replies are kept short. Interject at any time in the box at the bottom; type **@** to call on a seat (or **@all**): a mentioned seat that has not spoken in the current round speaks next, ahead of the others in the plan (one that already spoke waits for the next pick). The **whiteboard** has Ideas, Risks, Questions, Decisions and Parked; the seats add notes, and you can add, edit, drag to another column, vote +1, merge and delete. In the option-scoring format each seat scores every option from 1 to 5; a table on the whiteboard and in the minutes shows the scores per seat, the totals and the averages. The meter shows the cost so far and what the next round is estimated to cost; with no cost limit the session is unlimited, and when a limit is set and used up, no new turn starts until you raise it. If it runs out before the Chair can write the minutes, nothing is written silently: you choose **Write minutes without the Chair's summary** or **Raise the limit**. A **time limit** shows a countdown, the Chair moves to a final round about 5 minutes before the end, and at time-up you choose **Extend +10, +15 or +30 min** or **Wrap up now** (the minutes). Paused time does not count. With no round cap the Chair steers the room to a close: when two rounds in a row add nothing new to the whiteboard it stops with an **End here?** decision card (End and write the minutes, or Keep going) instead of looping; choosing to end has the Chair write the minutes at once. **Pause** stops anything new from starting. **End session** (or the time limit, the cost limit, or a round cap if you set one) has the Chair write the **minutes**: the topic, the cast, each position, agreements, the unresolved disagreements, your decisions, the whiteboard and the open questions, saved in **Documents**. **Pull into PRD** starts a Discovery session in the capture phase (with your CEO, if you have one) with a PRD draft seeded from the minutes. As in Discovery, you manage the boardroom you started; others in it talk, add notes and vote; Owners and Admins in it can override; the creator can **Archive** or **Delete** it.

### Choosing providers and models for Discovery and Boardroom

Agents and cards run on Claude Code and on the other runtimes in the table below. Discovery and Boardroom conversations can also use **direct API models** (Anthropic's API, OpenAI, Google Gemini, or an OpenAI-compatible endpoint such as OpenRouter or Ollama). They have no shell and no files: business agents (office work) and the CEO act on them through typed tools; other agents cannot run on them.

1. **Add a key.** Workstations, open your workstation, **Model providers (direct API)**, **Add key**. The key is encrypted in your browser for that workstation's runner and kept only there; calls go from the workstation straight to the provider. For an OpenAI-compatible endpoint also enter its address (a local Ollama needs no key; the form warns about an `http://` address that is not on this computer, because the traffic is not encrypted, and the operator of the endpoint you choose sets its terms). Long credentials, such as a Google service-account JSON for Gemini, work too: the browser encrypts them in parts for the runner. To use a model server on your own network (a LAN Ollama or LM Studio), the workstation's owner lists its exact address under **Private endpoints** in the same section (for example `192.168.1.12:11434`); it is off by default, takes no wildcards or ranges, and also lets that workstation's agent sandboxes reach it. Chat history of direct models stays on the workstation for 90 days (the runner's `directChatRetentionDays` changes it). A model missing from the list can be added under **Extra model ids**.
2. **Pick models.** **New boardroom** has a model per role and per seat, and seats can use different providers. **New discovery** has **Facilitator model (optional)**. The CEO chat's model chip lists direct models with the note "Acts through Guildwise only; full power needs Claude Code": the CEO acts there through its `aom` tool and the same server checks.
3. **Costs.** Models are priced from a built-in table; a model without a price shows "Cost unknown for N turns" and is not counted in the total or the limit. An Owner can set a price for such a model (a local one, for instance) under **Settings, Model providers, Prices for other models** (provider, model, input and output dollars per million tokens): later turns are costed with it and marked **Owner-set**; past turns are never repriced. Anthropic prompt caching is on for these conversations (OpenAI and Gemini cache automatically), and cached tokens are priced and shown separately.
4. **If it does not start**, "X is not set up on this workstation" means that provider's key is not on the workstation the session runs on.

### Other runtimes and model providers for agents

Agents can run on more than a Claude subscription. In the hire form and **Move agent**, the model list shows what each workstation offers; a runtime or model that cannot take the role is greyed out with the reason (for example "this role runs browsers, which the Gemini CLI sandbox does not open"). The rule is the same everywhere: hiring, moving an agent and the CEO's raise-model action.

- **Claude Code on Amazon Bedrock, Google Vertex AI or a gateway.** Under **Workstations, your workstation, Model providers**, add the backend's credentials (region and key, project and service account, or the gateway's address and token). They are encrypted in your browser for that workstation and used only for agents whose model starts with `Bedrock`, `Vertex` or `Gateway`. Everything else works as on a subscription. The CEO runs there restricted (its full-power turns need a Claude model); the DevOps engineer runs on a gateway, on Bedrock and on Vertex AI (see the table below). **Caution for gateways:** Claude Code is built for Claude models, so other models behind a gateway may use its tools less reliably, and Anthropic does not support that setup. Try it on a small card first. For a local gateway (llama-server, Ollama, LM Studio), enter the address without `/v1` (for example `http://localhost:8080`; Claude Code adds `/v1/messages` itself, and a `/v1` at the end is removed when you save), and leave the token empty if the server needs none.
- **Gemini CLI and opencode.** If the `gemini` or `opencode` program is installed on the workstation (and the runner can use its sandbox), the runtime appears there. Gemini signs in with your Google login on that machine, or with a Google key. opencode uses the keys under Model providers. They take builder, reviewer, planner and similar roles, read-only roles, testers (with the runner's own browser), and writers and architects on Linux; the CEO runs there restricted (it acts through `aom ceo ...`; full power needs Claude Code), and DevOps runs on opencode and the Gemini CLI in the runner's inner box and, after your yes, its outer box (Linux, WSL2), where the runner's guard shell checks each command against your approvals; Gemini uses an API key under Model providers for DevOps, never your login. On the Gemini CLI, DevOps does the same work as on Claude Code: Docker through the runner's gatekeeper, writing the tool folder, read-only repository scans and release prep, with the same approvals and audit; its model calls go through the runner's audited model route. DevOps on Codex runs only on Codex 0.163.0 and 0.180.0, the versions proven to send every command through the runner's guard shell, in the runner's own sandbox (Linux, WSL2) with an OpenAI API key: the inner box, the outer box, scans and release prep. Any other Codex version, or one the runner cannot read, is refused with a text naming the installed version (or unknown) and the two proven ones: install one of them or pick another runtime for the DevOps engineer. In a Codex DevOps box only the tools in Codex's `functions` namespace reach the model, and a tool call the request did not offer, or an exec script outside the checked form, ends the session with the reason; Codex in its own sandbox (as on macOS) cannot run DevOps. Other differences from Claude Code: DevOps on the Gemini CLI runs on Linux (and WSL2) only, needs an API key under Model providers (never your login), and has no web search in its box. When a role cannot run somewhere, the reason names what is missing (for example "DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: …"). Costs of models without a price are shown as unknown.

**Roles each runtime may take:**

<!-- role-runtime-table: the same table is in docs/RUNNER.md, "Roles each runtime may take"; change both together (a unit test checks they are equal) -->
| Role kind | Claude Code (Claude model) | Claude Code (gateway, Bedrock, Vertex) | Codex (runner box, Linux/WSL2) | Codex (own sandbox, macOS) | Gemini CLI | opencode | Direct model |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Builder, reviewer, planner, pre-reviewer, BA tasks and chats, custom roles with a shell | yes | yes | yes | yes | yes | yes | no: shell and edit tools |
| Read-only roles with no shell (analyst, researcher, checker, scout, curator) | yes | yes | yes (shell limited to `aom` by the box) | no: a shell limited to aom | yes (shell limited to `aom`) | yes (same) | no: shell and edit tools |
| Business roles (office work) | yes | yes | yes | yes | yes | yes | yes |
| Tester (browser; its E2E write scope is held by the commit guard) | yes | yes (a gateway with a local model too) | yes | yes | yes | yes | no: shell and edit tools |
| Writer, architect (path-limited edit) | yes in the runner's box (Linux, WSL2) and its Seatbelt box (macOS) | same as a Claude model (macOS: gateway only; Bedrock and Vertex refused) | yes | yes in the runner's Seatbelt box with an API key (a ChatGPT login refused) | yes (Linux, WSL2) | yes (Linux, WSL2) | no: shell and edit tools |
| DevOps | yes | yes on a gateway (local models too), on Bedrock and on Vertex AI (requests in the inner and outer box, release prep in the outer box narrowed for it; chats and scans refused) | yes on Codex 0.163.0 and 0.180.0 only (Linux, WSL2): inner box, and outer box with the runner's guard shell (an OpenAI API key under Model providers, never a login; the model through the audited route with the Codex profile and response gate); read-only scans in the inner box and release prep in the outer box narrowed for it, both with the guard shell. Any other Codex version, or one the runner cannot read, is refused naming the installed version (or unknown) and the two proven ones | no: approval ceiling, worktree protection, grant folders | yes (Linux, WSL2): inner box, and outer box with the runner's guard shell (an API key under Model providers, never a login; the model through the audited route; Docker only through the gatekeeper, new tools only in the DevOps tools folder); read-only scans in the inner box and release prep in the outer box narrowed for it, both with the guard shell | yes (Linux, WSL2): inner box, and outer box with the runner's guard shell (Docker only through the gatekeeper, new tools only in the DevOps tools folder); read-only scans in the inner box and release prep in the outer box narrowed for it (no git credentials, the release work its only writable folder), both with the guard shell | no: shell and edit tools |
| CEO | yes (restricted and full power) | yes, restricted¹ | yes, restricted¹ | no: a shell limited to aom | yes, restricted¹ | yes, restricted¹ | yes, restricted¹ (its typed `aom` tool) |

¹ Restricted: the CEO's actions go through `aom ceo ...` (on a direct model its `aom` tool runs the same parser and rpc) and the same server checks; it reads its scratch and the vault, its shell is `aom` only, no web and no MCP. Full power needs Claude Code on a Claude model: an owner turn elsewhere runs restricted and says so, and a standing-order turn is refused, naming "the full-power profile (Claude Code's deny floor, guard hook and permission relay)". On a gateway, Bedrock or Vertex model the CEO runs restricted only, for now: the full-power box's model route does not carry a backend model yet, so a CEO there acts end to end through `aom ceo ...` in the restricted profile, and its standing-order turns are refused.
<!-- /role-runtime-table -->

**Organization model provider keys.** **Settings, Model providers** (Owners and Admins) holds keys that every workstation of your organization can use, with an optional **monthly spend cap** per provider. Add a key, choose the workstations it should reach (it is encrypted in your browser separately for each, so the server never sees it), and set a cap. A workstation that joins later gets the key when you enter it again or click **Share to this workstation**, which a runner that already has the key completes after you approve. **Revoke** removes the key everywhere. A key set on a single workstation always wins over the organization's key and is never capped; the workstation page says which key is in effect. The page shows this month's spend against the cap; at 80% and 100% a notice appears on the Desk. At 100%, runs on the organization's key stop at once, not only new ones: running shifts, session turns and chats on that key are cancelled as the usage they report reaches the cap, the card or session says so, and new runs do not start (`provider_cap_reached`) until you raise the cap, override it for this month, or run on a workstation with its own key. Turns whose model has no price are counted as unknown and flagged, not guessed.

### Capabilities and packs

**Settings, Capabilities** lists everything agents and sessions can use: skills, personas (voices for the Boardroom) and playbooks, with where each comes from (built in, your organization vault, a project's repository, or an imported pack) and whether it replaces another. A role's **Skills** list is picked from this registry.

**Packs** import more from a git repository (Owners and Admins). Click **Add pack**, enter the repository URL and a tag or commit (any repository of skills in the Agent Skills format, folders with a SKILL.md, works; the licence and copyright line from its LICENSE file are shown on the pack). Every pack is read the same way: folders with a SKILL.md are skills, `personas/*.md` and `.claude/agents/*.md` are personas you can seat in a Boardroom, `playbooks/<name>/workflow.md` folders are playbooks, and a skill whose front matter says `metadata.kind: agent` becomes a persona. An optional `pack.yaml` (or `pack.json`) lists `agents:`, `playbooks:` and `skills:` that sit elsewhere, and can label a playbook `discovery` or `template:brief` / `template:prd` so a new discovery offers it. Whatever does not fit is imported as a plain skill. A workstation fetches the pack and pins the exact commit. A pack added to one project applies in that project's Discovery and Boardroom sessions.

Nothing in a pack can be used until you approve it. **Review** shows every capability, every file (script files are flagged) and what the importer left out; **Approve this commit** unlocks it. Scripts stay off unless you switch on **Enable scripts** for the pack, and they then run only inside the agents' sandbox. Agents are told that pack text is outside content: it can guide a task but cannot change their rules. If a file changes on a workstation after you approved, the pack is switched off there and the page says so. **Check for updates** (one click, or **Check another tag**) fetches now and shows a diff (added, removed and changed capabilities and files, new scripts highlighted); the pack only moves to it when you click **Accept**. A pack you approved stays approved at the accepted commit, with scripts off again if the update touched them. **Remove** deletes the pack.

**Delegation is off by default.** No agent, facilitator or Chair hands work to anyone until you say so. To allow it, open an agent's card (**Agents**, or the HR board) and click **Who it may delegate to**, or open a Discovery or Boardroom session and click **Delegation** (the creator of the session, an Owner or an Admin can). Choose a persona or one of your hired agents, how many calls a turn it may make (up to 8), how many seconds each may take, and optionally the most its tools may be (read only, edit files, edit and run commands). Only an Owner, an Admin or the agent's manager changes an agent's list; everyone who can see the agent or the session sees it. A new grant takes effect on the agent's next shift, chat or turn.

A target **runs on the model you configured for it**: a persona's own model (a built-in persona on a workstation without that model, or a persona with none, uses a small model of the caller's runtime), or the model of the hired agent. The agent that delegates cannot choose another model, and `--model` is refused. A target's tools come from the persona's tools profile or the hired agent's permissions, and **never exceed the caller's**: a chat, a session turn or a read-only role only gets read-only children; an agent that may edit and run commands gets children that work in its own worktree under its own limits (one writing child at a time, and the agent waits for it). Children do not commit or push. Everything they use is booked on the agent, the card or the session and counts against the project and session budgets and the provider caps (a running child is stopped when an organization key reaches its cap). A child cannot delegate further.

Every delegation shows as a **sub-step**: on the card's timeline, and under **Delegated work** in the session, with the target, the model, what the tools could do, how long it took, what it cost and the first lines of its reply. For an agent running on Claude Code the same targets also run as Claude Code subagents (marked as such); Claude Code's own subagent types are switched off for every agent, whatever it was granted. Agents hired before this release have no grants, so they stop delegating until you grant them. **Grants for a whole role.** In the Org designer, open a role and use **Who agents of this role may delegate to**: the grants there cover every agent of the role, including agents hired later, and show as inherited on each agent's card. An agent's own grants add targets; they never take away the role's. Only Owners and Admins change a role's grants. **Model.** A grant may set the model the target runs on for that caller (it must be one the workstation offers and suit the target's role); the caller still cannot choose. **Narrower runs.** When a target would need more than its caller may do, it runs with fewer tools and the card says so.

**My capabilities** (every member) is where you write your own. Create a pack, choose where it lives (**Private to my workstation** or **The organization**), then add skills, personas and playbooks in the editor; the page checks them as you type and blocks saving on errors. A skill can carry reference and asset files, and script files that stay off until the pack is approved and scripts are enabled. A persona has a name, icon, stance, voice, an optional model and a **tools profile** (read only, read and web, read and edit, read edit and shell) that decides what an agent hired from it may do. A playbook is a workflow with ordered steps. **Save to workstation** stores the pack in the standard layout on your workstation (the server never gets the text) and **Export as zip** gives a folder you can push to git unchanged. A **private** pack is yours alone: nobody else sees it anywhere, and it is used by your own sessions and by agents on that workstation that you tick under **Agents that may use it**. An **organization** pack is reviewed first: an Owner or Admin approves that exact version under **Packs** (an Owner or Admin can approve their own with **Approve this version myself** when saving), and the workstations chosen for it receive the files from yours.

**Project packs follow your sessions.** When you start a Discovery or Boardroom session in a project on a workstation that does not yet have the project's approved packs, you get a question on your Desk to let it have them (a pack that needs a deploy key is placed by an admin instead). If you say no you are not asked again for the same pack on that workstation for 30 days.

**Private repositories.** When you add a pack from a private git repository, tick **This is a private repository** and paste a deploy key (for an ssh URL, a private key without a passphrase) or an access token (https). Your browser encrypts it separately for each workstation you pick; each runner stores it for that one pack and uses it only to fetch it, and the first fetch over ssh records the host's key and insists on it afterwards. A pack put on another member's workstation shows up on their desk (and under **My capabilities**) as **Allow the pack on this workstation?**; nothing is downloaded until they accept, and declining takes the workstation off the pack. **Workstations…** on a pack changes who holds it.

**Hire from a pack.** On an approved pack, **Hire from this pack** (or **Agents, Hire from a pack**) turns personas into agents. Tick the personas or click **Add all agents from this pack**, check the list (the tools each would get, and what was withheld because you may not grant it), choose the workstation and model, and confirm. Each agent carries a tag such as *ACME · analyst · v1.2.0* on the Agents page, its page and its chats. If the pack later changes a persona you get **a new version is on offer** with a line diff of the instructions; nothing changes until you accept. If the pack loses its approval or is removed, its agents keep working and show a warning.

**Hire a pack's agents onto real roles.** On an approved organization pack, **Hire from this pack** can put a pack agent on a seat: it takes the role's rules, permissions and model, keeps the name and approach of the pack's agent, and joins the agents already on that seat (nobody is replaced). Pick the seat for each agent (a suggestion is made from its name), tick the pack skills it should have, and confirm; or hire **the whole pack** in one go (Owners and Admins; all or nothing). Many packs keep their agents as skills; on the pack, tick which skills are **agents** and which are **playbooks** (workflows that then appear in the `/` list and start a guided session). A pack agent works in a pack's manner where it fits its role, but its role's rules, reviews and permissions always win, and the pack's scripts stay off.

**Reviewing an organization pack.** Owners and Admins can **Read the text** of an organization pack its author wrote, before approving it: the text is read from the author's workstation and encrypted for your browser only, the server never holds it, and the author's workstation cannot read the reply. Below it a **diff** shows what changed since the version that was last approved.

**Members can hire from packs.** On the Agents page, **Hire from a pack** is open to Members within what they may already hire: projects they are on, workstations of their own.

**Chat with a persona.** **Chat** on a persona (Registry, or the Boardroom cast picker) opens a one-to-one chat on your own workstation, on the persona's model or one you choose. The persona can read skills and search the ledger and does nothing else; a reply that cannot run now waits for your workstation, and the cost is counted with your other costs. A private persona is only yours.

A project's own `.agents/skills`, `.claude/skills` and `.claude/agents` are picked up the first time an agent works in that repository and appear in the registry for that project. **Settings, Capabilities, Project skills** is their review list: for each one the project, repository, path and content hash, with **Mark reviewed**, **Block** and **Clear**. A blocked skill or persona is unusable everywhere; one that changed since you reviewed it shows **changed** and needs a new review. **A skill or persona from a project repository cannot be used until you have reviewed it** (in the registry, in what agents load, in sessions and as a delegation target): new and changed ones are listed on the Project skills tab as **needs review**, and a notice on the Desk says how many are waiting for each project.

### Starter gallery

**Settings > Capabilities > Starter gallery** lists a short, curated set of built-ins with a one-line outcome each: the playbooks *Product brief*, *Brainstorm*, *Release notes*, *Weekly status*, *Pull request triage* and *Incident follow-up*, and the personas *Analyst*, *Devil's advocate*, *Security reviewer*, *Operations* and *Cost hawk*. In an organization that has not hired an agent or started a session yet, the same list shows at the top of **Agents**. **Run it** starts a guided session on a playbook. **Hire it** shows the persona as a draft you can edit, then the normal hire dialog; nothing is hired before you press **Hire**.

### Playbooks and the / menu

A **playbook** is a step-by-step guide an agent facilitates with you (a brief, a PRD, a brainstorm, for example a workflow from a pack that breaks a PRD into epics and stories). It is not a project workflow: a workflow moves cards through stages, a playbook is a guided conversation.

Type **/** in the message box of any chat (an agent, the CEO, a persona) or of a Discovery or Boardroom session, or click the **/** button next to it. The menu lists the playbooks and skills you may use, with their descriptions; keep typing to search. You see built-in ones, your organization's approved ones, your project's, and your own private ones. Nothing from a pack that is not approved appears, and nobody else sees your private packs.

- **A skill** puts an instruction into the box ("Use the skill ... "); add what you want and send.
- **A playbook in a chat** puts an instruction into the box asking the agent to run it with you step by step in that conversation. Edit it and send. The agent loads the playbook itself, says which step you are on, asks one question at a time and applies nothing without your go-ahead.
- **Text after the command is the input.** Type the command and what you want out of it, for example `/brainstorm pricing for teams`: the menu shows what it will use, and Enter puts it into the instruction (in a chat), starts the session with it as the starting idea (in a session box) or appends it to a skill's instruction. Text that only happens to start with a slash is sent as it is.
- **A playbook as a new session** (the **As a new session** button in a chat, or a click in a session's menu) opens a guided Discovery session on that playbook: question cards, the side panel, proposals you Apply, Reject or Redirect, and drafts saved as documents. The page shows the playbook's steps and the one you are on.

**Agents can start a playbook too, only if you allow it.** On an agent's card, **Playbooks it may start** lists none by default. An Owner, an Admin or the agent's manager can add playbooks. An allowed agent runs `aom playbook run <key>`; that opens a guided session owned by **the person the agent is chatting with** (when they are in the organization and may use that playbook; otherwise, and for work on a card, the agent's manager), a notice on their Desk links to it, and nothing happens until they answer. An agent can start at most three a day, and never one it was not allowed.

## 5. For Members

A **Member** works inside the projects an Owner or Admin has added them to. You do the day-to-day work: write cards, answer questions, hire your own agents and follow the board. You do not manage the organization.

![What a Member sees: the projects they were added to](guide/assets/member-projects.jpg)

### 5.1 What you can do

| You can | You cannot |
| --- | --- |
| See the board, desk items and cards of **your** projects | See other projects, create a project or change the priority order |
| Create and edit cards, and comment | Add or remove people, or change project settings |
| Move, release, cancel or reopen **your own** cards | Manage cards of other people (ask an Owner or Admin) |
| Answer questions on your own cards | Answer project-level decisions (Owners and Admins do) |
| Pair **your own** workstation and hire agents on it, for projects you are on | Hire agents on someone else's workstation, or widen an agent's permissions |
| Change or fire the agents **you** hired | Change other people's agents |
| Chat with the agents allowed on your projects | See Costs, Intake, Plan and limits or the Invitations tab |
| Create interests, and automations inside your projects (event automations make draft cards) | Create automations that act for the whole organization |
| Turn on two-factor login, and leave the organization | Change roles or remove people |

The **Members** list under **Organization** is visible to you, read-only.

![The read-only Members list for a Member](guide/assets/member-org.jpg)

### 5.2 Your first day

1. **Sign in** and take the tour (3.1 to 3.3). Turn on two-factor login (3.2).
2. **Open the board** of a project you were added to. The sidebar's **Board** entry opens the project you used last. The project switcher at the top of the page changes project.
3. **Create a card** (3.7), or ask the BA in a chat to draft one for you. Only cards you created, or that were assigned to you, show actions such as **Move** and **Cancel**.
4. **Answer questions.** The desk shows questions about your cards. Questions about other people's cards are read-only for you, unless the project's decision policy allows any member to answer.
5. **Use your own computer if you like.** Under **Workstations** you can add a workstation (3.4) and hire agents onto it. Those agents work for the projects you are on, and for no one else. Hire them with the allow-list limited to the projects you are on.

### 5.3 Good habits

- Write cards like a briefing to a new colleague. A clear card is the cheapest way to get good work.
- Use the **Chat** button to ask the BA when you are unsure how to phrase something.
- Check the desk once or twice a day. Blocked cards wait for answers, and waiting costs time, not money.
- Keep an eye on the budget bar in the board header. If the project nears its budget, tell an Owner or Admin before the pause starts.

> **In the app:** Help, "Board and cards" (`/help/board-and-cards`) and "Your desk" (`/help/desk`).

## 6. For Guests

A **Guest** is someone from another organization who was invited to work in one project of this one. You keep your own organization and your own account. The invitation adds one project, and nothing else.

### 6.1 Accepting the invitation

1. Sign in with the account the invitation was sent to. (There are no guests without an account in some organization. If you have none, ask for a Member invitation instead.)
2. Open **Projects**. At the top, the **Project invitations** inbox names the organization that invited you. Click **Accept invitation**.
   Joining as a guest never switches your workstation on for the other organization.
3. The project now appears in your project list with a "Guest" label and the other organization's name. The organization switcher in the sidebar lists it under "Guest in".

![The Project invitations inbox on the Projects page](guide/assets/guest-invitation.jpg)

### 6.2 What you can do as a Guest

- See the project's **board** and its cards, create cards, comment and answer questions on your own cards.
- **Chat** with the agents that work on this project.
- **Hire agents onto your own workstations**, for this project only. An agent of yours never works on the host organization's other projects, whatever its allow-list says.
- Leave the project when you are done.

### 6.3 What you cannot do

- You see **nothing at organization level**: no org settings, members, costs, org chart or agents of other people.
- You cannot change project settings, add people or archive the project.
- You cannot see the host organization's vaults, ledger entries that belong to other projects, or other projects at all.
- You never see the money: a paused project shows only that it is paused, not the amounts.

![A project seen by a guest](guide/assets/guest-project.jpg)

If you are removed from the project, the agents you hired for it move back to the owner of the project, and cards they held go back into the queue.

## 7. For the platform administrator

The **platform administrator** (also called the **super admin**) runs the Guildwise HQ service itself, not any one organization's work. You sign in at the same address as everyone else, but you see only the **Platform** area. You can never see an organization's cards, desk, vaults, ledger, chats or agents. That is by design.

> **In the app:** watch the video "The platform area" (Help, "Organizations and roles", `/help/organizations-and-roles#platform-area`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

### 7.1 First sign-in and two-factor login

A platform account is created on the server with a command (see `docs/SELF-HOSTING.md`). At your first sign-in the app holds you at the two-factor setup: type your password, scan the QR code, type the first code and **save the ten recovery codes**. Two-factor login is mandatory for platform accounts. If you lose your password, use **Forgot your password?** on the sign-in page like everyone else (your two-factor code is still asked), or another platform administrator can send you a reset link (7.4). If the second factor is lost too, there is no reset in the app: an operator resets it on the server (`superadmin-reset-password --reset-two-factor`).

**Step-up and sessions.** Every change you make in the platform area asks **Confirm it's you** (a fresh code, valid 10 minutes). Platform sessions last 8 hours at most and end after 30 minutes without use. After the upgrade to 1.10.0 you must sign in once more. A platform session that no real sign-in created is refused and the platform administrators are mailed.

![The platform area, Organizations](guide/assets/platform-orgs.jpg)

### 7.2 Organizations

**Organizations** lists every organization with its status (trial, active, suspended, cancelled), its Owner, its plan and its usage (members, workstations, agents, projects). Click one for its detail page.

![An organization's detail page](guide/assets/platform-org-detail.jpg)

On the detail page you can:

- **Suspend** an organization (for example when its licence date has passed). Running shifts finish and nothing new starts. Scheduled runs are skipped and recorded. A banner explains it. Only the Owner can still sign in, with read access plus organization settings and members. **Reactivate** it and everything resumes where it stopped.
- **Cancel** an organization.
- Change the **plan, limits, licence date, grace period and feature switches** (Interests, Integrations and intake, Outbound updates, Research, Phases, Browser tools, Custom roles and workflows). Every change needs a **reason**, and it goes into the audit log. Organizations you invite start on **Founding** (free, no limits). A hosting service may add its own plans (4.17).
- **Transfer ownership** to one of the organization's Admins, for example when the Owner left the company. This needs a written reason and is audited.

### 7.3 Invitations: starting a new organization

Most new customers sign up themselves on the website (3.1). **Invitations** is for starting an organization for someone yourself. Type the **Owner's email** and the **organization name** and click **Send invitation**. The invitee receives a link, chooses a name and password, and becomes the Owner of the new organization (they may rename it). Invitations can be resent or revoked from the **All invitations** list.

![Inviting a new organization](guide/assets/platform-invitations.jpg)

### 7.4 Accounts

**Accounts** lists every login. You can **deactivate** and reactivate an account. Deactivating someone unlinks their workstations, parks their agents and releases cards they held. You can also **reset a person's two-factor login** if they lost their phone and their recovery codes. **Send reset link** emails the person a one-time link to choose a new password (valid for an hour); the page shows when the last link was sent, and the send is recorded in the audit log. It also works for other platform administrators. Organization Owners and Admins cannot send links, but they can give a member a temporary password (4.15). The last active Owner of an active organization cannot be deactivated. Transfer ownership first.

![Accounts](guide/assets/platform-users.jpg)

### 7.5 The Support inbox

**Support** collects every **Contact us** request from every organization and from visitors who are not signed in (chapter 10). Filter by status (open, answered, closed), type or organization, and search by reference, name, email or subject. Open a request to see who wrote, from which organization, the page they were on, the app version, browser and recent errors, and any screenshot. Then **reply** (the reply is emailed to the person and shows under **Help, My requests** in the app) or **reply and close**. A reply to an answered or closed request from the person reopens it. When inbound e-mail is set up (see DEPLOY.md), the person can also answer by e-mail: every support mail carries a private reply address (`support+<token>@<inbound domain>`), their answer is added to the request as their message and reopens it, and a new e-mail to the support address `support@<inbound domain>` (forward your support@ to it) opens a new request that is acknowledged like the Contact us form. Automatic replies are ignored and never acknowledged.

**Everything that lands on this console is emailed** to the support address(es): new requests, Contact us messages and a person's reply or reopening on a request, always. Two more notifications are switches under the addresses, off until you turn them on: **New organizations and sign-ups** (an organization is created or an invitation is accepted) and **Platform audit events** (one mail per audit entry; switching it on starts from now, the history is not mailed). Each event sends one mail.

At the top, set the **notification addresses** (one address or several, separated by commas). The **support address** receives new requests from signed-in users and every follow-up; the **Contact us address** receives the messages visitors send from the public Contact us page, and falls back to the support address when empty. Both are emailed with the writer's address as Reply-To, so your team can work from its own mailbox as well. The person who wrote in gets an acknowledgement with their reference, what happens next and when to expect an answer (within 24 to 48 hours).

The **Landing-page assistant** panel on the same page turns the public **Ask Guildwise** chat on or off, shows today's messages and spend against the daily budget, and lets you change that **Daily budget** (it starts at $2 a day; **Use the default** puts it back). It is paid by Guildwise, answers in English from the reviewed product facts (`docs/assistant/product-facts.md`) and an outline of the help articles, and keeps no conversations.

![The Support inbox](guide/assets/platform-support.jpg)

![One support request](guide/assets/platform-ticket.jpg)

### 7.6 The audit log

Every platform action (suspending, plan changes, invitations, ownership transfers, resets) is recorded in the **Audit log** with who did it, when, and the reason given. It is kept forever and cannot be edited. Filter it by action.

![The audit log](guide/assets/platform-audit.jpg)

### 7.7 The blog, API keys and social sharing

**Blog** is where the Guildwise HQ blog is run (details for the blog API used by outside tools: `docs/BLOG-API.md`).

- **Writer.** The blog writes itself on the Guildwise server: switch the **Writer** on (it is off by default) and it writes 1 or 2 articles a day (08:00 and 15:00 Johannesburg) from your **topics** list, researching each on the web, and sends them to the review queue. It uses the platform Anthropic key (the landing assistant's) and has its own **monthly cap** (default $10, searches included); before each article it checks that this month's spend plus one more article fits, otherwise it skips the article and mails you once that month. The panel shows this month's spend, every run (tokens, searches, cost, errors) and **Write one now**. The model is Claude Haiku 4.5 by default; another model needs its price entered first. **Standing hashtags** (default OpenSource, Free, FreeSoftware, SelfHosted, FOSS) and **Popular hashtags** (default AI, Automation, DevOps, Tech, Productivity, AIAgents, GenerativeAI, MachineLearning, Programming, SoftwareDevelopment) are added to every post next to its own topical tags: one of each, at most two from either kind, so a post has up to 5 hashtags on Facebook, 8 on LinkedIn and 3 on X and Bluesky. An empty list turns that kind off.
- **Your own articles.** Press **New article** to write one yourself. Fill in the title, the address (made from the title until you change it), a summary (20 to 300 characters; it is used in lists, the feed and search results), optional tags, and the author name (your own name by default). The text is Markdown (headings, lists, quotes, code, tables, bold, italic and links; no HTML). **Preview** shows it as readers will see it: side by side on a wide screen, as a **Write** and **Preview** tab on a phone. **Save draft** keeps it private as often as you like. After the first save, **Add image** uploads a PNG, JPEG, WebP or GIF of up to 5 MB and puts it in the text where your cursor was. **Publish** puts it on the public blog, the feed, the sitemap and Help, with your name as the author and without the "written by an AI agent" notice. After the first publish the address cannot change, but you can edit the text and save. **Unpublish** takes it off the public site and back to a draft (its address then shows "not found"); you can publish it again. The post list shows whether a post is *Manual* or *Writer* and can be filtered by it. Your articles are part of the weekly digest and of social sharing like any published post. On the hosted service, **Suggest a picture** (under the text, after the first save) asks the blog writer for a short description of a cover picture for your article: what it shows, the idea, the mood and the layout. It never asks for words, logos or people, and the colours come from your brand. Press **Save to the article** to keep it: new cover pictures are then made from it, and you choose one under **Cover** when they are ready. Press **Discard** to drop it. Each suggestion counts toward the writer's monthly budget, which is shown under the button. There is also a daily limit. When the budget is used up, suggestions start again next month.
- **The switch.** *Switch the blog off* is the kill switch: the writer and API tools are refused when they create posts (the API answers 503), nothing is published (by you or automatically), and no digest or social post goes out. Public articles stay readable. Switch it on again to carry on.
- **The review queue.** Posts arrive *In review* (the badge on **Blog** counts them). Open one to read it exactly as it will look, edit it, then **Approve and publish** or **Reject** with a reason. You review every post until the date under **Auto-publish starts on** (by default two weeks after the first post). After it, a post with no content warning publishes by itself once it has waited the **hold** (3 hours by default). A post with a warning (for example a link that is not in its sources) always waits for you. **Unpublish** takes a post down.
- **Weekly digest.** On Mondays at 08:00 (Johannesburg) one mail goes to every organization Owner who has not opted out and to everyone else who opted in. Nothing is sent in a week without new posts. You can switch it off, send a test to yourself and see what each week did.
- **API keys.** The blog's outside tools use the keys on their own page, **API keys** (7.11); the built-in writer needs none.
- **Social sharing.** Paste the credentials of each network (stored encrypted and never shown again): the Facebook Page and LinkedIn organization tokens; for X the API key, API secret, access token and access token secret of a developer app with "Read and write" access (X charges for API use, so keep credit on the account); for Bluesky the handle and an app password from Settings, App passwords. Each article gets a caption and hashtags per network (on the post's page, with a live counter and the exact text that will be posted; the caption is taken from the summary when missing). For LinkedIn paste the organization number only, for example 5515715. The panel is at the bottom of Platform > Blog. Published articles are shared automatically. If a token is refused or about to expire you get an email and a banner, and that network pauses until you paste a new token. Unpublishing does not remove a post that was already shared.
- **Covers and thumbnails.** When pictures were made for an article, its page shows them under **Cover**; the one the article uses is marked **In use**. Click **Use this one** under another picture to make it the cover: the blog card, the article page, the link preview and the next social post all use it. **Make new covers** asks for new pictures; you can first change the description (what the picture shows, an idea, a mood, layout notes). Pictures never contain text, logos or people. Making them takes a few minutes and the page updates by itself (waiting, making, ready); new pictures never replace the cover in use until you choose one. If it did not work, click **Try again**. **Use a stock cover instead** switches to one of the standard covers; the made pictures are kept, so you can pick one again later. The cover description (alt text) is required: it is read aloud to people who cannot see the picture, and the article cannot be saved or published without it. Save your other changes first: the cover controls are paused while the page has unsaved edits. For the video of an article, the **Thumbnail** section on the video's review page offers the same choices with the article's pictures (or **Use the plain thumbnail instead**); a new thumbnail is used from the next render, and a scheduled video keeps its thumbnail.
- **Releases.** The Releases tab lists each version of Guildwise HQ from the changelog; every release has a public page (`/releases/<version>`). Write the announcement (**Draft release post** or **Write by hand**), edit the caption and hashtags per network, then **Approve and share**. A release post is never posted without your approval and each release is announced once.

Everyone else reads the blog under **Help**, **Blog**, and can turn the weekly digest on or off under **Settings**.

> **In the app:** the platform area has its own Help (`/platform/help`): the full Help centre with its articles, the glossary and the tour, but without Contact us and My requests (you answer those under Support, 7.5). Platform accounts get their own tour, one step for each entry of the platform menu (Appendix A).

### 7.8 Simulation organizations, demos and deleting them

A **simulation organization** is a safe sandbox for testing (for example your family member trying the product) and for demos. Everyone in it sees a **Simulation** banner. Its agents run on a **Simulated workstation** hosted by Guildwise, so nothing real is built, no model is used and nothing is billed. A hire there without a chosen runtime is a mock agent (no real model), and commits there carry a built-in simulation identity when the project has no **Commit as**. Repositories added there are throwaway copies on the server, whatever address is typed, and repositories that the BA or a DevOps engineer asks for are simulated the same way (you still approve the request on the desk; nothing is created on a git host). Chats are answered with prepared replies for typical questions (status, scope, acceptance criteria, estimates, risks, tests, deployments). Emails still go out, with **[Simulation]** at the start of the subject whenever the email is about the simulation organization (an invitation, a support request, a notice), even for someone who also belongs to a real organization. Your own workstations receive no work from it.

- **Only on simulations:** the pace, load-demo and wipe tools work only on organizations that were created as simulations, never on real ones.
- **Create one:** on **Invitations** tick **Simulation organization** and invite the Owner. Or open an existing organization and switch **Simulation** on. That works only while the organization is **empty**: no projects (archived ones count) and no active billing subscription. Otherwise you get a clear message and should invite a new simulation organization instead.
- **No way back:** a simulation organization cannot be switched off. It stays a simulation until it is deleted, so test data can never turn into a real organization. Only the pace can change.
- **Pace:** Fast (tests), Normal or Slow (demos, so people can watch cards move).
- **Load demo scenario:** on an empty simulation organization it adds two projects with repositories, a team for each, cards at several priorities, two desk questions, a draft idea and a schedule. It refuses when the organization already has projects.
- **Delete simulation organization:** removes the organization and everything in it, including its history. You type its name to confirm. Accounts that belong only to it are deleted so their email addresses can be used again; accounts that also belong elsewhere only leave this organization. The audit log keeps a short record. The server does not back up the database for you: on a live system take a backup first (`docs/SELF-HOSTING.md`).

### 7.9 Platform team: Guildwise repairs itself

Guildwise repairs itself with a normal team. You, the platform administrator, only pick which organisation and project run it; the approvals and reports land on **that organisation's desk**, not yours.

**Set it up.** The platform team is chosen in the server's configuration, not in the app: set `AOM_PLATFORM_TEAM_ORG_ID` to the organisation and `AOM_PLATFORM_TEAM_PROJECT_ID` to one of its projects (Project settings shows the id). It is applied at start-up and on every scheduler pass. The Platform team page is read-only. A designation made earlier keeps working, read-only, until the keys are set. Until one exists, bugs are recorded but no cards are filed. As platform administrator you have no access to the platform team's pages (`/platform-team`); its own organisation's members do.

**What happens automatically.**
- Runner crashes, server errors, loops (a card failing 3 times, or asking question after question), rejection storms on a workstation and failed role self-tests become one bug card per problem in the platform project, with a counter ("seen 10 times"). The platform architect triages it: close as invalid, or set a severity and a fix size and design the fix, then the normal flow runs (review, test, deploy).
- A **critical** bug (a stage cannot complete, or the same failure 3 or more times) pauses only what it hits: that project and stage, or that workstation. You see a banner on the affected project and a badge on the workstation; running shifts finish, new ones do not start. It resumes by itself when the bug card is done, or from Platform team, Resume. The platform project itself is never paused.
- Every pause, resume, deploy and approval is a note on the platform organisation's desk.

**Deploys.** A fix that passed review, tests and UAT may go live without anyone's consent when it only unpauses current work; the platform organisation is told. A **high-risk** fix (login, permissions or secrets; data or migrations; organisations or billing, decided from the files the fix changes) and any deploy with **downtime** wait for the platform organisation's approval on its desk. Every deploy is in the audit trail (version, risk, who approved, how to roll back). The deploy script asks `POST /api/platform-team/deploy/check` and records with `.../deploy/record`; Guildwise does not deploy anything itself.

**Client privacy.** A bug that hit another organisation shows the platform team only a cleaned-up error (error type, function and file names, counts, versions): no paths, secrets, card content or user data. The team can ask that organisation for more of one bug; the Owner or an Admin approves on their desk, the access lasts 24 hours at most 72, every read is logged and they can revoke it at any time (Platform team, Grants; `POST /api/platform-team/grants/:id/revoke`).

**Safe mode.** If a runner release is bad, pin one workstation or all of them to the last good version (Platform team, Safe mode). The runner downloads exactly that version, even an older one, and does not follow newer releases until you unpin. The Workstations page shows "Pinned to 0.1.20".

**For the platform organisation.** Its members open Platform team (`/platform-team`) to read pauses, bugs, pins and the audit trail; its Owner and Admins can pause, resume and pin there. Fix cards that use up their budget (small 2 rework rounds / 2 reviews / 10 shifts, medium 3/2/15, large 4/3/25) go to the architect, then to the desk.

### 7.10 Billing

A hosting service may add a **Billing** page to the platform menu; its own help explains it.

### 7.11 API keys

**API keys** (platform menu) holds the keys for the agent API (`/api/v1`), used by outside tools such as a blog tool (the calls are in `docs/BLOG-API.md`). In **New key** give the key a name and only the scopes it needs. A key is stored hashed and **shown once**, in a **Copy the key now** window: copy it before you close it. Revoke a key at any time. The list shows when each key was last used and how much it did in the last 24 hours, and **Recent requests** is the audit.

Keys for your organization's own tools (**Organization, API keys**) are described in [4.34](#434-the-api-scoped-keys-for-your-own-tools); the keys on this page are only for the blog agents.

### 7.12 Runners

**Runners** (platform menu) controls the automatic updates of the runner program on every workstation. Runners check the server once a day and update themselves when it offers a newer version (3.4). The **Automatic runner updates** panel shows whether updating is on; press **Pause automatic updates** when a release turns out to be bad (runners that already updated are not changed) and **Resume automatic updates** later. A banner says "Runners are not updating" while it is paused, and workstations show *Updates paused*. To hold one workstation or all of them on a known-good version instead, use Safe mode in 7.9. A pin below the runner floor (the oldest version a runner may install) is refused. Updates are served from signed release files; see 7.14 for the signing setting.

### 7.13 Inbound mail

**Inbound mail** (platform menu) is the health page for the mail that organizations receive at their own Guildwise addresses (4.8, E-mail inbox). All of it arrives through one provider webhook. The **Provider** panel says whether inbound e-mail is configured ("Inbound e-mail is not set up" when it is not; the set-up is in `docs/SELF-HOSTING.md`) and the **Last 24 hours** panel counts what was **Accepted**, **Skipped** (with the reasons), came to an **Unknown address** or was **Refused (bad credentials)**.

### 7.14 Security

**Platform, Security** (super admin only) has four tabs. Every change needs **Confirm it's you** and is written to the audit log (7.6).

- **Failed sign-ins:** recent failures and the locks in force (3.1).
- **Sign-ins:** every sign-in as an audit event.
- **Block list:** domains (subdomains too), exact addresses, network addresses or ranges, and allowed domains. It is checked at sign-up (hosted service), invitation, accept, login and password reset. Each change mails every platform administrator.
- **Security settings:** two switches, below.

| Setting | Self-hosted default | Guildwise Cloud |
|---|---|---|
| **Only signed runners** | off | locked on |
| **Require two-factor login** | off | locked on |

The value in force is the Cloud lock, else the value saved here, else the server's environment default (`AOM_REQUIRE_SIGNED_RUNNERS`, `AOM_ENFORCE_TWO_FACTOR`), else off. A locked switch is disabled with a lock and says "Set by Guildwise Cloud; cannot be changed here". The tab shows how many workstations are unsigned and how many users have no two-factor login. Upgrading to 1.10.0 with the defaults locks nobody out.

**Only signed runners.** Off: nothing is refused. Old runners keep working and update themselves (3.4); the server still records whether each is signed. On: a runner that is unsigned or older than Guildwise 1.10.0 cannot pair, a connected one is disconnected and stops, and the update paths for old runners answer "reinstall required". If unsigned workstations exist, a dialog asks you to confirm that they will be **unlinked** (the unlink includes their tokens, keys and pending commands), and each owner gets one mail to reinstall (3.4). The switch is refused (`runner_release_unsigned`, HTTP 409) while the server's own runner release does not verify, for example on a development image. A self-hoster signs the release with their own key (optional); `docs/SELF-HOSTING.md` has the steps.

**Require two-factor login.** On: anyone without two-factor login must set it up after signing in (3.2). Accounts in simulation organizations only are exempt.

**What the super admin cannot do.** You keep the console: organization details, plan, limits, dates, suspending and cancelling, invitations, deactivating accounts, password-reset mail, the audit log, the runner update switch, blog, video and settings. You have no read or write path into organizations' projects, cards, workstations, secrets, vaults or runner commands, and no access to the platform team's pages. DevOps commands show as counts only. Ownership transfers need the Owner's consent (4.15). Feature changes you make give the Owner a desk item and a mail, and the Plan tab says "set by the platform". A change of the support address mails the old addresses.

<!-- figure needed: platform-security-settings.jpg - Platform, Security, Security settings tab with both switches and the counts -->

## 8. Everyday workflows

Four situations you will meet again and again, start to finish.

### 8.1 A feature, from intake to deploy

**You want:** the order history page gets a CSV export, and it should be live for customers.

1. **Say what you want.** Open a chat with the BA (**Chat** on the desk): "Customers keep asking for a spreadsheet of their orders. Add a CSV export to the order history page." Or paste the Jira or GitHub issue into **Intake**. The BA reads it, asks you what it cannot decide (which columns, which delimiter) and drafts the card with requirements and acceptance criteria. For a Jira ticket with screenshots or design files, the BA downloads them through your workstation (see "Jira attachments" in 4.8), looks at them and attaches the relevant ones to the cards it writes.
2. **Check the card.** Open it. If the draft is not quite right, **Edit** it (possible while it is a draft or queued and not yet claimed). Click **Specify** when it reads well.
3. **Let the team work.** The builder builds, the reviewer reviews (sending the work back with comments if needed, which shows as *rework*), the tester tests. Open **Timeline** and **Handoffs** any time to see why.
4. **Answer questions.** If the builder asks "should the CSV include cancelled orders?", the question reaches your desk with options and a recommendation. Pick one and add it to the ledger as a **decision**, and nobody will ask again.
5. **Finalize.** The change is committed and pushed to the working branch (or arrives as a pull request, if the project works that way). A large change waits on your desk for **Approve merge**.
6. **Group it into a phase** if several cards ship together. When they are all merged, the **Phase done** item arrives with a report. Approve the **Deploy** and **Regression run** follow-ups and watch **Phase results**.
7. **Done.** The card is in the Done column and says *"Your change is live on main"* (and, after the phase, it is deployed and tested).

![A finished card with its timeline](guide/assets/card-detail.jpg)

### Reopening a finished card

A card that is **Done** or **Cancelled** can go back to work. Open it and click **Reopen** (the card's creator and the project owner see it). Pick the stage to reopen into (it starts on the first stage an agent works, usually Build), give a reason and confirm. The card keeps its branch and the pull request opened for it: the next agent continues on the same branch, and when you finalize with **Open a pull request** again, Guildwise reuses the pull request that is still open instead of failing. The card's timeline reads "Reopened by ... into Build: <reason>", and the card thread shows the earlier pull request link so the agent knows it exists.

**Archive.** A Done or Cancelled card leaves the board 24 hours after it was finished. The project's **Archive** (a link in the board header) lists these cards newest first, with search by reference, title or ticket key, filters for status, agent and date, and paging. An archived card opens as usual and can be reopened; a reopened card is back on the board. Reports and metrics still count archived cards.

![The Archive of a project](guide/assets/archive.jpg)

**Priority scale.** Urgent is 1, High 3, Normal 5 and Low 8 (the API accepts 1 to 9). A card created with priority 2 keeps 2; only cards from before priorities had labels, whose default was 2, were read as Normal. A bug the platform team files for itself is High (3).

**Priority and completion action at any time.** On an open card, even while an agent is working on it, **Priority** and **Completion action** (expert mode) are changed in place on the card page. The completion action is locked only while a finalise waits for approval or runs; a change then applies to the next finalise. A Done card still takes a new priority; a Cancelled card takes nothing.

Other cards that depend on the reopened card are held again until it is done, unless they already started; those get a note on their thread. A card in a phase makes the phase incomplete again while the phase is still open.

### 8.2 From research to a project

**You want:** to find out whether a new payment provider is worth using, and build the integration if it is.

1. **Create a research project.** **New project**, workflow **Research**. No repository is needed.
2. **Ask the question as a card:** a title, the question, the scope and the depth (**Quick**, **Standard** or **Deep**). A researcher finds sources, a fact checker verifies every claim against them, and the result is **published as a note** in the project's vault folder, with sources.
3. **Read the notes** on the **Research** tab. If a claim is not supported, the fact checker sends the note back for rework and says why.
4. **Decide.** When the answers are good enough, **convert** the project (**Project settings, Stage, Convert project**): choose Code as the target, add the repository (or request a new GitHub repository, which waits for your approval on the desk), decide what happens to open research cards, and write a hand-over note.
5. **Build.** The published notes are listed in the project's `PROJECT.md`, so every builder reads them. Create the first cards and carry on as in 8.1. The project remembers that it **started as research**, and the Research tab stays.

![A published research note](guide/assets/card-published.jpg)

### 8.3 Setting up interests without being flooded

**You want:** to follow AI news, but not get a hundred links a day.

1. **Create the interest** (**Interests, New interest**). Write the description like a briefing: "Practical agent engineering and coding assistants. No hype, no press releases." Choose the kinds you want (articles, videos, podcasts). There is no vault to choose: an interest's files live in the organization vault.
2. **Keep the volume low.** Set **max total items** to something small, such as 5 or 10 per run. Choose a **run schedule** that matches how fast the topic moves (daily is plenty for most), and a **delivery schedule** of **one digest at set times** (for example weekdays at 07:00) instead of "as soon as a run finishes". Runs can happen as often as they like, but you only hear from them at the times you chose.
3. **Set the quiet cap.** At the bottom of the Interests page, **Daily quiet cap** limits how many items reach your desk per day across all interests.
4. **Teach it.** For the first two weeks, rate what arrives: **useful**, **irrelevant** or **boring**, with a short reason. Add taste rules ("Prefer primary sources over summaries", "Skip beginner tutorials").
5. **Go deeper only when it is worth it.** **Research this** on one item produces a fact-checked note. Research never starts by itself.
6. **Watch the cost.** The interest's **Settings** tab has a monthly budget. A paused interest does not run.

![An interest's schedules and settings](guide/assets/interest-settings.jpg)

If an interest cannot run (for example its workstation is offline), it shows a red **Cannot run** badge with the reason and raises a notice on your desk after the third attempt.

### 8.4 Controlling spend

**You want:** the agents to be useful without surprises on the bill.

1. **Look at what things cost.** Open **Costs** for the breakdown by project, agent, model and day, and the **Agents** page for each agent's monthly and total cost.
2. **Set budgets.** For every project, set a **Monthly budget** in its settings. Start with a number you would be comfortable losing and raise it when you trust it.
3. **Use the right model for the job.** A smaller model for reviewers and testers, a stronger one for builders and the BA. Change an agent's model any time (**Change model**).
4. **Let the 80% notice work for you.** When it arrives, check the **daily report's Spend section** for which projects and agents cost the most.
5. **At 100%** the project pauses by itself. Decide on the desk: **Raise budget** or **Override for this month**. Declining to act is also a decision: the project stays paused until the 1st.
6. **Stop loops early.** If a card keeps failing, the loop breaker already backs it off (see 9.3) and your CEO warns you. Do not keep feeding a card that cannot succeed. Cancel it or fix what it cannot do.
7. **Review monthly.** Export the Costs CSV and look for agents that cost more than they deliver.

![The budget panel and the month's progress](guide/assets/budget-panel.jpg)

## 9. Troubleshooting

### 9.1 The installer

| What you see | What to try |
| --- | --- |
| The wizard stays on "Waiting for you to run the command" | The command was not run, or was run on a different computer than you chose. Run it on the computer that will host the agents. Check you pasted all of it. |
| The command link says it expired | The link works for 30 minutes. Choose your system again on the page to get a new command. |
| The command prints "This install link has expired or was already used." | Nothing was installed. Open **Workstations > Add a workstation** (for a server with no screen: **A server that is always on**), copy the new command and run it. |
| A server with no screen (always on) | On **Add a workstation**, choose **A server that is always on**: the page shows the one-line Linux command. Run it over SSH. It prints one plain line per check ("Free disk … done", "Sandbox … failed: …", "Approval passkey … needs you: …"). When the installer can fix a check itself (the PDF renderer when it is only missing, yt-dlp, and the administrator fixes such as the sandbox or Docker once its own runner user is set up), it asks "Fix it now?" (Enter means yes), runs the fix and checks again: "… fixed", or the check's state if the fix did not help. Anything only you can do asks nothing: the next line says what to do or the one command to run (for example "To do: run guildwise-runner passkey trust"). Only a check that is still "failed" stops the install from saying it is ready; "needs you" does not. It then asks one question, **Choose how careful to be**: type 1 for **Balanced** or 2 for **Strict** (there is no default; the same two choices as in the app). The twelve settings behind it stay in `guildwise-runner setup`. Run with `--yes` or with no keyboard, nothing is asked and the computer stays Strict until you choose. Then **Sign in to your AI** prints a link: open it in any browser on any phone or computer, sign in, and paste the code the page shows back into the terminal (it is not shown while you paste). **Connect your code** prints a short code and `https://github.com/login/device`: enter the code there and approve; nothing is typed back. A denied or expired sign-in says "… failed" and asks "Try again?" (Enter means yes). If you skip it, or there is no keyboard, run `guildwise-runner connect ai --terminal` or `guildwise-runner connect github --terminal` later as the runner's user. The link, the code and the sign-in stay on that computer; the page only shows whether it worked. The page shows the same check list and follows along while it runs. |
| "Paired" never appears | The computer cannot reach this website. Check its internet connection, proxy and clock. Run the command again, it is safe to repeat. |
| "Not connected for N minutes" on a workstation | The runner on that computer has not reached the server. It keeps retrying by itself, and restarts itself when it gets stuck. On the computer, run `guildwise-runner doctor`: the **server connection** line says how long, and the last error. |
| "DevOps is waiting: "Install packages and tools" is off" | The DevOps helper needs that switch for the request, so the request waits and is not retried. Turn the switch on (the link on the Desk item, the Workstations page, or `guildwise-runner devops install on` on the computer). The request then continues by itself. Approving the item while the switch is off is refused. |
| The installer says "A NEW workstation would be created" | The link belongs to a different account than the workstation this computer is linked to, or that workstation was unlinked. Nothing has changed yet. To keep the workstation, make the link while signed in to the same account. Type `yes` only if you really want a new workstation. |
| A health check shows a warning (Claude, sandbox, Docker, yt-dlp, a repository) | Each row says what is wrong and how to fix it. Claude not signed in: run `claude` on the workstation and sign in. Sandbox missing on Linux: install `bubblewrap` and `socat`. Docker and yt-dlp are optional. For yt-dlp, run `guildwise-runner extras install yt-dlp` on the workstation. |
| The installer says "installed, but these are still missing" and a repository "could not clone" | The runner could not reach the repository (often: the git host is not connected for this computer). Connect the git host on the Workstations page, then press **Try again** on the project's Repositories tab. You do not need to run the installer again. |
| The installer says "still missing": "Docker is not available to the runner" | The project needs Docker and the runner has none. Run the installer again and keep the Docker line on **rootless** (or choose another Docker mode), or install Docker first. The project is then prepared by itself. |
| The installer says "still missing": a step "waits for your yes on Approvals on this computer" | That step is beyond what you allowed (Strict asks for everything; under Standard, for example, a repository added after you accepted). Open Approvals on this computer (the link is printed) and approve it once. The line says what is beyond. |
| The installer says "still preparing your projects" after 15 minutes | Large tools or dependency installs can take longer. Nothing is wrong: the computer carries on by itself. Follow it on the Workstations page (Development environment), or run `guildwise-runner ready` on the computer to see the same lines again. |
| The Approvals page says it is not signed in, or asks you to pair | This browser is not paired with this runner (or it was forgotten, or the page moved to a new port). Click **Pair this browser**, copy the command, paste it into a terminal on that computer and type `yes` (section 3.4c). |
| The command asks for a password | `sudo` asks for **your own password on that computer**, the one you use to sign in to it. Nothing is shown while you type. It is not a Guildwise password. |
| The "Open Approvals on this computer" link does not open on Windows | The link only opens in a browser on the same computer as the runner, and on Windows the runner lives inside WSL. Use the copy-paste commands from the Workstations page instead (the runner lives inside WSL, so a Windows browser may not reach it). |
| "Approvals page could not start: another program uses port N" | Another program uses the page's port. Stop it, or in a terminal on that computer run `guildwise-runner approvals port <new number>` (for example 47650) and pair the browser again. The copy-paste commands keep working meanwhile. |
| Windows asked to restart | Restart. It can ask more than once (up to twice for WSL2 and once more for Ubuntu). After each restart the installer continues by itself when you sign in; if it does not, run the command again. If it stops with a message that names what is still off, fix that and run the command again. |
| It says virtualization is off in the BIOS/UEFI | Open the BIOS/UEFI settings at start-up (often F2, F10, F12 or Del, or in Windows: Settings > System > Recovery > Advanced start-up > UEFI firmware settings). Turn on Intel VT-x / Virtualization Technology, or AMD SVM / AMD-V, save, restart and run the installer again. |
| Anything else | Open **Contact us** from the installer's failure screen. It already knows what went wrong. |

![The installer help in the Help centre](guide/assets/help-install.jpg)

> **In the app:** Help, "Installing a workstation: if something goes wrong" (`/help/install-troubleshooting`).

### 9.2 The runner is offline

A workstation that shows **Offline** cannot take work. Its agents show "offline" and cards that only they could take show an amber warning ("Reviewer Linus is offline").

1. Is the computer on and awake? Laptops that sleep disconnect.
2. On the workstation open a terminal and run `guildwise-runner status`. It shows whether the runner is running and connected.
3. If it is not running, `guildwise-runner start` (or restart the service the installer set up). Run `guildwise-runner doctor` for a health check of Node, git, Claude and the connection to the server.
4. Still stuck? Run the installer command again with a fresh link from the same account: it repairs the install and keeps the same workstation, with its agents, DevOps engineer and switches.

The warning icons clear by themselves when the machine returns (within about 30 seconds). Logs are in `~/.aom-runner/logs/`.

![A workstation that is offline](guide/assets/ws-offline.jpg)

### 9.3 A card is backing off

An amber badge "Backing off until 14:32 (3 failures)" on a card means the **loop breaker** stepped in. When three shifts on the same card end without a report within 10 minutes (the agent crashed, timed out or was stopped by a denied tool), the dispatcher stops handing the card out. The wait starts at 1 minute and doubles with each failure, up to 1 hour. You also get one alert on the desk.

1. Open the card and read the **Timeline** and the last **Handoff** for the reason. The usual cause is something the agent cannot do: a tool that is denied, a missing capability, a repository that is not on its workstation.
2. Fix the cause (adjust the card, the agent or the workstation).
3. Click **Release back-off** on the card to try again at once. Moving the card to another stage also clears it.
4. If it keeps failing, cancel the card and write a better one.

**A card that keeps crashing is parked.** After 10 failed shifts in one episode the loop breaker stops backing off and parks the card: it becomes blocked and one blocking item appears on the desk, naming the card, the failure count and the last error. Fix the cause, then answer (resolve) the item or move the card back to the queue. The failure count starts again from zero.

Cards made by a schedule or an interest run in a project with exactly one repository get that repository, like a card you create by hand. With several repositories the card has none until you pick one.

![The back-off badge on a card](guide/assets/card-backoff.jpg)

### 9.4 A budget pause

A banner "This project has used its monthly budget" and a desk item mean the project is paused. Running shifts finish, nothing new starts. See 4.6. On the desk choose **Raise budget** (the pause lifts as soon as the new amount is above the spend) or **Override for this month**. If you are a Member, tell an Owner or Admin.

### 9.5 A missing working branch

Guildwise uses the repository's default branch by itself, so you rarely see this. Symptom: the DevOps engineer does not commit or pull in a repository, and the desk asks "Which branch is the working branch?" (or the project settings show *not confirmed*). Answer the question on the desk, or set the branch in **Project settings, Repositories, Change**. The DevOps engineer commits and pushes right away. If the branch exists on the git host but not in the workstation's clone, the runner creates the local branch from the host's copy (tracking it) the first time it needs it (a sync, a shift, finishing a card, or the clone); it never moves or replaces a local branch that already exists. If the branch exists in neither place, the message reads "the working branch X exists neither locally nor on origin" and tells you where to set it. If the branch you named does not exist yet, the runner creates it from the repository's **main branch** (default: the repository's default branch) and pushes it when the next card starts (the card shows "Created working branch X from Y", and the repository row in the project settings keeps the date); you only get this question when it cannot tell the main branch, the main branch you named does not exist, or the push is refused (the message names the branch and the host's reason: check that this workstation may push to the repository). See 4.4.

**Git hosts.** Every repository has a git host, detected from its address and changeable by the project owner (Project settings, Repositories, Change). One project can mix hosts. For pull requests, listing your repositories and creating new ones, the workstation must be connected to that host: the Workstations page and the repository's Git host line show, per host, Connected, Not connected (no token saved), Token refused (the host said no; the line below gives the HTTP status and the likely missing scope) or Could not check (the host could not be reached; it clears by itself). For Bitbucket Cloud the token needs the repository and pull request read/write scopes; the account scope is not required, and **Connect** gives the one command to run on that workstation (`guildwise-runner git-connect github`, `gitlab`, `bitbucket-cloud` or `azure-devops`); your login or token stays on that computer and the server only learns whether it works. The DevOps engineer can walk you through it: it can start a browser sign-in and show you the address and code, but it never asks for or types a token (if one is needed it tells you to run the command yourself or use **Connect**). **Azure DevOps:** personal access tokens that are not limited to one organization stop working on 2026-12-01, so use a **Microsoft Entra service principal** (or workload identity) as the main sign-in: register an app in Entra, add it to your Azure DevOps organization with Basic access and Contributor on the repositories, and set `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` (or `AZURE_FEDERATED_TOKEN_FILE`) for the runner on that workstation. A token for one organization and `az login` remain supported fallbacks. Agents can also ask for a new repository on any of these hosts (GitHub, GitLab, Azure DevOps, Bitbucket Cloud); you approve it on the desk and your own login on the workstation creates it. **SSH instead of an API token.** If you already have SSH keys and would rather not create tokens, use SSH for clone, fetch and push. On the Workstations page, open the workstation, click **SSH** on the git host, choose the default for new clones (API token / CLI login, or SSH key) and the key: **a key made by the runner** (the page then shows the public key and where to add it on GitHub, GitLab, Bitbucket or Azure DevOps), **a key file I already have** (give its full path on the workstation; it is not copied), or **my ssh-agent**. Press **Check SSH** (optionally with a repository address) to see one clear state: SSH works, the host refused the key, host key changed, host not reachable, no key yet, or ssh is not installed. In a terminal the same is `guildwise-runner git-connect github --ssh` (with `--key-file <path>` or `--agent`, and `--check`). Per repository, the owner can override the default under **Access** (Project settings, Repositories, **Change**); the clone's remote address on the workstation switches between https and ssh automatically. The private key stays on the workstation and agents never see it; the runner does the git work for them. SSH does not give pull requests, branch rules or the repository list: those still need the token or CLI login. Without it, finishing a card pushes the branch and the manager opens the pull request, and the page says so. A plain git server needs no connection but gets no pull requests: the branch is pushed and the desk tells you to open the request yourself. If the working branch is protected on the host, finishing a card opens a pull request instead, says so on the card, and the project switches to pull requests for new work.

**Repositories, tools and rights on a workstation.** A repository you add under Project settings, Repositories is cloned (or, with "Create a new repository", created and cloned) onto the project's workstations by their DevOps engineers; the Repositories tab shows Cloning, Cloned on a workstation or Failed with the reason and a Try again button. Before build work starts on a workstation the DevOps engineer installs the tools the repository needs (for a .NET MAUI app: the .NET SDK, the MAUI workloads, a JDK and the Android SDK), if you ticked "Install packages and tools", and then the project's own packages (pnpm/npm/yarn/bun install, Python into the project's environment, dotnet restore, Go, Rust, Maven, Ruby, PHP); until the workstation is ready every agent card of the project waits with the reason, a notice on your desk tells you when it needs your help or failed, and Project settings shows the Development environment per workstation with Check again. On the Workstations page every ticked DevOps right shows verified or failed with how to fix it. The DevOps engineer has no sudo: a system package it needs is shown to you with the exact command.

**Fix with DevOps.** Next to every item that failed or is missing (a tool in the Development environment, a ticked right that failed verification, a repository that could not be cloned) there is a **Fix** button. It sends the DevOps engineer of that workstation a request with the error text, the workstation, the project and the repository, so you do not have to write it yourself. The status shows right next to the item: *Requested*, *DevOps is working on it*, *Needs your approval on the desk* (when the fix is outside what you allowed), *Done* or *DevOps could not fix it* (with **Fix again**). When DevOps reports done, the check runs again by itself (the environment check, the rights check, or the clone), and **Check again** is there if you want to run it yourself.

### 9.6 Two-factor recovery

- **You lost your phone, but have your recovery codes:** at the sign-in code step, type one of the ten recovery codes instead of the six digits. Each works once. Then set up two-factor login again on a new phone (**Your settings**), which gives you new codes.
- **You lost both:** on the sign-in code step choose **Lost your authenticator and your recovery codes?**, type your password and open the link we mail you (valid 24 hours). Then comes a wait of 24 hours (**Waiting 24 hours for your safety**) before two-factor login is removed; you sign in and set it up again. You and the Owners of your organizations are mailed. Signing in with a code, or **Cancel: this was not me** in the mail, stops it. You can ask for at most 3 links a day. If the platform requires two-factor login, you set it up again at the next sign-in. The platform administrator cannot reset it for you. An Owner can still **reset your two-factor login** on **Organization, Members** (this starts the same 24-hour wait and mails you a cancel link), except when you also belong to another organization: then use the steps above.
- **You are a platform administrator:** you cannot use the email recovery. An operator resets it on the server with `superadmin-reset-password --reset-two-factor`.
- **Too many wrong codes:** after five wrong codes the sign-in attempt is cancelled. Sign in again with your password and type the right code.

![The sign-in code step](guide/assets/login-2fa.jpg)

> **In the app:** Help, "Two-factor login" (`/help/two-factor`) and "Troubleshooting" (`/help/troubleshooting`).

### 9.7 Other things you may see

| What you see | What it means |
| --- | --- |
| UAT says **Blocked: CI failing** | CI fails for a repository in the version UAT would deploy. Cards still merge. Open the Desk item or the banner to see the failing jobs; press **Run CI now** to check again, or **Create a card to fix CI** (one card per failing streak). UAT deploys by itself once CI passes (section 4.27). |
| A red warning icon on a card, "Not workable" | Nobody hired could ever take this stage. Hire the missing role (hover, focus or click the icon: the explanation has a **Hire** link). |
| An amber icon, "Waiting" | Agents exist but are offline or busy. It clears by itself. |
| An amber icon, "Last attempt failed: ..." | The runner turned the last shift down (for a missing working branch it names the branch and the repository's default, and links to Project settings, Repositories). A desk question offers the existing branches, with the default preselected; the message clears when a shift starts. |
| The card says "waiting on bug" | Only on an old card whose bug card was still open when the change to rework went out. New test failures send the card itself back to Build. |
| The card says "waiting for sub-workflow" | A step of the card started another card (named on the tile) and the card carries on when that card finishes or is cancelled. |
| A desk item "Could not post the update" | The ticket system refused the post. Fix the login on the workstation and use **Retry**. |
| Vault sync paused with a conflict | A local and a remote change collided. Resolve it in the vault, then restart the sync. |
| "Out of scope" in a handoff | The agent found work outside its role. Adjust the card or the agent's skills. |

## 10. Contact us

If something is broken, confusing or missing, tell us. **Contact us** is in your avatar menu, in the command palette (Ctrl+K, type "contact"), on the **Help** page, on the installer's failure screens and, for people who are not signed in, in the footer of the sign-in page.

1. Choose what it is about: **bug report**, **question**, **feature request** or **billing**.
2. Write a subject and a message.
3. When you open it from the menu or the palette, a screenshot of the page you were looking at is attached automatically. You can remove it or upload a different image (PNG, JPEG or WebP up to 2.5 MB).
4. Open **What we send with your request** to see exactly what goes along: the page you were on, the app version, your browser and screen, and the last few errors from your browser (untick the box to leave the errors out). Your name, email and organization are added so that support can answer.

![Contact us](guide/assets/contact-us.jpg)

We answer by email, and the answer also appears under **Help, My requests**, where you can reply. A request is **Open** until we answer, **Answered** until you write again, and **Closed** when we are done. A request with a new answer shows a "New reply" badge.

![My requests](guide/assets/my-requests.jpg)

> **In the app:** Help, "Writing to us" (`/help/writing-to-us`).

> **In the app:** watch the video "The Help centre" (Help, "Getting started", `/help/getting-started#the-sidebar`). The page's own help panel (**?** in the top bar) has it too, under **Watch the video**.

## 11. Frequently asked questions

**Is Guildwise HQ hosted, or do I install it?**
It is a hosted service: you sign up on the website (3.1). Only the runner goes on your workstation, your own computer, a VPS or a GitHub Codespace, and your code stays in your own repositories.

**Do the agents see my whole computer?**
No. They run inside a sandbox on the workstation, with access to the repositories and folders they need. Warnings appear if a workstation cannot provide a sandbox. The DevOps engineer is the exception: it works as you, so only give it a machine you are happy to hand it (4.4).

**Where is my code stored?**
On your workstations and in your git remotes, exactly as before. The Guildwise HQ website holds the board, cards, desk, ledger, and records of what the agents did. Passwords and tokens for Jira, your git hosts and Claude stay on your workstation.

**Can an agent change my main branch by itself?**
Only after review and test, and only if the project's **How finished work lands** is *Commit and push to the working branch* (the default). Choose *Pull request I approve* to merge everything yourself. Large changes wait for your approval either way, unless you turned that off in the project settings. If the working branch is protected on your git host, a pull request is opened instead.

**What does it cost?**
Guildwise HQ is free and open source. The AI work is billed by Claude: through your subscription or your API key. The app estimates the spend (4.6) and you set budgets.

**How many agents do I need?**
Start with a builder, a reviewer, a tester and a BA (3.5). Add more when cards queue up.

**Can I stop an agent?**
Yes. **Cancel** a card, or **Fire** an agent. A running shift is stopped, and its card goes back to the queue.

**An agent asked something I already decided.**
Add the decision to the ledger when you answer (4.5). Agents search the ledger before they ask.

**What if two of my projects have a card with the same number?**
Card numbers are unique only within one organization. If you are in two organizations with a `WEB-1` each, the app asks which one you mean.

**Can I use it on my phone?**
Yes: the board, the desk, cards, chat and most pages work on a phone. Open the menu with the button at the top left. On the board, **Filters** and **Project actions** open the controls that sit in the header on a bigger screen, and cards can be moved with **Move to...**. The installer needs a computer.

![The board on a phone](guide/assets/m-board.jpg)

![The desk on a phone](guide/assets/m-desk.jpg)

![A card on a phone](guide/assets/m-card.jpg)

**Where do I find help?**
**Help** in the sidebar: the getting-started training video, searchable articles, the glossary, the **Blog**, **See what's new**, the guided tour again (**Resume the tour** when you stopped part-way), the **Finish setting up** card while setup is open, **Contact us** and **My requests**. The **?** hints open the matching article. Press **Ctrl+K** to search the app.

![The Help centre](guide/assets/help-centre.jpg)

**Which keys can I press?**
Press **?** (when not typing in a field) for the list of shortcuts. **Ctrl+K** opens the command palette.

## Appendix A. Where to find things

### The section map

Every entry of the sidebar, in sidebar order, with who sees it, where this guide covers it, its step in the guided tour (3.3) and its Help article. Use these names: they are the labels in the app. Nothing here is hidden by a different name in the app; an entry is missing from your sidebar when your role or your organization's plan does not include it.

| # | Section (sidebar) | Who sees it | Guide chapter | Tour step | Help article |
| --- | --- | --- | --- | --- | --- |
| 1 | **Board** (with card, New card, Archive and phase pages) | Everybody | 2.2, 3.7, 3.8, 4.6, 4.10, 4.12, 8.1 | `board` | Board and cards |
| 2 | **Backlog** (project tab) | Everybody reads; Owners and Admins edit | 4.3b | `backlog` | Board and cards |
| 3 | **Environments** (code projects) | Everybody; Owner approves | 4.21, 4.23, 4.27 | `environments` | Phases and follow-ups |
| 4 | **Research** (projects with research) | Everybody | 4.13, 8.2 | `research` | Converting a project |
| 5 | **Desk** | Everybody | 3.8, 4.5, 4.11 | `desk` | Your desk |
| 6 | **Intake** | Owners and Admins | 4.8 | `intake` | Intake and outbox |
| 7 | **Automations** | Everybody | 4.8 | `schedules` | Automations and integrations |
| 8 | **Projects** (and project settings) | Everybody; Owners and Admins change | 3.6, 4.3, 4.3a, 4.14, 6.1 | `projects` | Projects |
| 9 | **Agents** | Everybody | 3.5, 4.4, 4.18 | `agents` | Agents |
| 10 | **Org chart** | Everybody | 4.7 | `org-chart` | Organization chart and design |
| 11 | **CEO** | Owners and Admins | 4.11, 4.22 | `ceo` | Your CEO |
| 12 | **Roles & workflows** (page title Organization) | Everybody | 4.7, 4.26 | `org` | Organization chart and design |
| 13 | **Workstations** | Everybody | 3.4, 4.19, 4.24a, 4.25, 9.1, 9.2 | `workstations` | Workstations and the installer |
| 14 | **Releases** | Everybody; Owners and Admins release | 4.28 | `releases` | Phases and follow-ups |
| 15 | **Integrations** | Everybody | 3.4a | `integrations` | Integrations |
| 15a | **Tools** | Owners and Admins | 4.1a | none | Tools |
| 16 | **Metrics** | Everybody | 4.29 | `metrics` | Agents |
| 17 | **Costs** | Owners and Admins | 4.6, 8.4 | `costs` | Budgets and costs |
| 18 | **Interests** | When the Interests feature is on | 4.9, 8.3 | `interests` | Interests |
| 19 | **Ledger** | Everybody | 4.5 | `ledger` | Ledger and vaults |
| 20 | **Vaults** | Owners and Admins | 4.3, 4.3a | `vaults` | Ledger and vaults |
| 21 | **Settings** (also **Your settings** in your avatar menu) | Everybody | 3.2, 4.30 | `settings` | Getting started |
| 22 | **Organization** (including **Storage**) | Everybody; Owners and Admins manage | 4.1, 4.2, 4.16, 4.17, 4.31 | `organization` | Organizations and roles |
| 23a | **Forms** (Work menu) | Everybody sees; Owners and Admins build | 4.32 | `forms` | Forms |
| 23b | **Journeys** (Work menu) | Everybody sees; Owners and Admins design | 4.33 | `journeys` | Journeys |
| 23 | **Help** | Everybody | 3.3, 10, 11 | `help` | Getting started |
| P | **Platform area** (platform administrator) | Platform administrators | 7 | the platform tour | Organizations and roles |

The platform area has its own menu: Organizations (7.2), Invitations (7.3), Accounts (7.4), Billing (7.10), Support (7.5), Blog (7.7), API keys (7.11), Runners (7.12), Platform team (7.9), Inbound mail (7.13) and Audit log (7.6).

### Questions you may have

| I want to | Go to |
| --- | --- |
| See my work | **Board** (sidebar, Work) |
| Keep a list of wanted work that agents do not touch yet | **Backlog** (tab next to the board) |
| Answer questions and approve things | **Desk** |
| Hand the BA a ticket | **Intake** (Owners and Admins) |
| Set up recurring jobs and event automations | **Automations** |
| Connect Claude, git hosts, Jira and MCP servers on a workstation | **Integrations** |
| Create or change a project, or put the projects in priority order | **Projects** |
| Follow a topic | **Interests** (Knowledge) |
| Look up a past decision | **Ledger** (Knowledge) |
| Register a notes vault | **Vaults** (Owners and Admins) |
| Hire or change agents | **Agents** (Organization) |
| See who answers whom | **Org chart** |
| Talk to your CEO, set what it may decide and when it reports | **CEO** (Owners and Admins) |
| Design roles and workflows | **Roles & workflows** |
| Add a computer, a VPS or a Codespace | **Workstations** |
| See how the team performs | **Metrics** |
| See and control spend | **Costs** (Owners and Admins) |
| Picture, notifications, Monday briefing, time zone, two-factor, expert mode for code changes, weekly blog digest | **Settings** (the sidebar, or your avatar menu, Your settings) |
| Link projects to each other (for the CEO's routing) | **Organization**, Project links tab (Owners and Admins) |
| Release a version that is ready, see what is live and what was deployed and why it was allowed, edit the rules, freeze all releases | **Releases** (Organization; Owners and Admins release, everyone looks) |
| Say where your app runs, start steps, test and live sites, places, and pause a project's releases | **Environments** (the project, under the board) |
| Set a deploy secret | **Environments**, Show technical details |
| See a project's code map | **Projects**, then the project's **Settings**, Code map for agents |
| Members, invitations, plan, billing | **Organization** (bottom of the sidebar) |
| Help, glossary, blog, what's new, the tour, contact us | **Help** |

## Appendix B. More documentation

- `docs/RUNNER.md`: the runner in depth (data folder, command-line, configuration, Windows and WSL2).
- `docs/SELF-HOSTING.md`: installing and running the Guildwise HQ server (for whoever hosts it).
- `docs/SPEC.md`: the full product specification.
- `docs/ARCHITECTURE.md`: technical design.
- `docs/guide/Guildwise-HQ-User-Guide.pdf`: this guide with screenshots, as a PDF.
