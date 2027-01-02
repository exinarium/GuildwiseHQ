---
title: Organizations and roles
summary: Four roles, what each can do, members, invitations, guests, temporary passwords, suspension and the platform area.
keywords: [organization, owner, admin, member, guest, roles, invitations, temporary password, reset password, suspended, paused, platform, super admin, support emails, landing assistant, ask guildwise]
order: 2
---

An organization is your workspace: it owns your projects, agents, the board, the desk, the ledger and the vaults. Everyone in Guildwise HQ works inside an organization in one of four roles.

## Roles {#roles}

Each role has different permissions. Here is what each can do:

- **Owner**: Everything an Admin can do, plus invite Admins, change roles, require two-factor login, reset an Admin's password or a member's two-factor login, manage billing where a hosting service provides it, and hand ownership to an Admin. There is exactly one Owner per organization.
- **Admin**: Create projects, invite Members and remove them, manage vaults, design roles and workflows, hire and fire any agent, set budgets, and see the plan and limits. Admins can also give a Member a temporary password (see below). Admins cannot invite Admins, change roles, reset another Admin's password or change the organization's security settings.
- **Member**: Work in the projects they were added to: create cards, hire agents onto their own computers for those projects, and answer the desk items they are allowed to (by default only on cards they own).
- **Guest**: Not a member. Has access to one or more projects that were shared with them. Guests see nothing at organization level.

Only the Owner and Admins create projects and add people to the organization. Members and guests cannot do either.

### Small crews {#small-crews}

A crew does not need every role to finish a card. When nobody on the project does a step, another member of the crew
takes it: the BA writes the planning note, the reviewer also tests, and the builder writes the docs. Without an
architect there is no design step. When you hire the missing role later, the next card that reaches that step goes to
it, with no setting to change. The builder of a card never reviews or tests that same card. If a card still waits for a
role nobody on the team has, the board says so with a Hire button, and Ada raises it once on the Desk.

### How many people per role {#crew-size}

The plan for a new project lists every role with a count and a one-line reason. Guildwise works out the least the
workflow needs (for code: a BA, a planner, an architect, a builder, a pre-reviewer, a separate reviewer and a tester;
a writer when Docs is on) and Ada may only propose more, such as a second builder when two first cards can be built
side by side. You can change any count with the buttons; setup hires exactly that, and people already in your
organization with time to spare join first. The plan says how many people can work at the same time on your computer
and AI plan, and that a bigger team takes turns. With two reviewers the pre-reviewer never does the final review of the
same card; with one, the card says the same person did both. A role a workflow step needs and nobody has is enough
reason for Ada to hire one, but that hire counts against her daily and total limits. Only the team you approved does
not count, including a hire that brings a role back to the count you approved.
When cards keep waiting for a busy role while the computer and AI plan have room, the Team page suggests adding one
person to that role and quotes the numbers (cards waiting and for how long, each person's busy share, the room left);
people Ada adds that way do count against her limits. Nobody is removed by it.

## Switching organizations {#switching-organizations}

You can belong to several organizations. Each browser tab can work in a different organization.

At the top of the sidebar, you see the name of the organization the current tab is working in. Click it to see your other organizations and switch. If you are a guest on a project from another organization, that project's name carries a "Guest" label showing which organization it belongs to.

## Members and invitations {#members-and-invitations}

To manage people in your organization, open **Organization** at the bottom of the sidebar, then the **Members** tab (Members see the list but cannot change it). These tabs are for Owner and Admins: **Invitations**, **Guests**, **E-mail inbox**, **Project links** (the links between projects that you assert; suggestions from the code are not sent to Guildwise HQ), **Model providers**, **Plan & limits** and **Audit log**. The **Billing** tab appears only on a hosted service and is for the Owner.

**Members** lists everyone with their role. The Owner can change roles and remove people. Admins can remove Members. When someone is removed, their agents go back to the Owner and need a new home (**Re-home** on the agent's card), and any cards they held are released back to the queue. Anyone except the Owner can leave the organization on their own (**Leave organization** on the **General** tab); the Owner must hand over ownership first (**Transfer ownership**).

The **Invitations** tab shows pending and past invitations. You can **Resend** or **Revoke** one. To invite someone:

1. On the **Members** tab, click **Invite member**.
2. Enter their **Email** and choose their **Role** (Member or, as Owner, Admin).
3. Pick which **Projects** they start on (Members only; you can change this later with **Change projects** on their row).
4. Click **Send invitation**. They receive an email with a link; people without an account create one.

Invitations have limits: 20 per organization per hour, 50 per person inviting per day, 50 pending per organization, and **Resend** 3 an hour per invitation. Over a limit you see "invite_limit" or "pending_invitations_cap"; wait or **Revoke** old ones. An address on the platform's block list is refused. If you invite a platform administrator's address, it is listed as normal but no email is sent.

When someone accepts an invitation, a **Works for** box asks whether their computers may work for your organization. It is ticked for a new organization they create and off when they join as a member. See [Computers](/help/workstations-and-installer#works-for).

Everyone can reset their own password with **Forgot your password?** on the sign-in page (see [Getting started](/help/getting-started#forgot-password)). If a member cannot get the reset email, the Owner or an Admin can open the actions menu on their row and choose **Email a reset link**. This is the main action: it mails the member a reset link that names your organization (3 an hour per person). The other action, **Reset password**, gives you a temporary password to copy and pass on yourself (it is shown once and the member is mailed a notice without it). Both need **Confirm it's you**.

A member who also has access in another organization (a personal organization counts) cannot have their password or two-factor login reset by you: the reset is refused (`member_has_other_access`), because the account is theirs in every organization. Use **Email a reset link**. For two-factor login the member recovers it themselves: see [Two-factor login](/help/two-factor#owner-reset).

The rest applies to a temporary password. The member is signed out everywhere and chooses their own password at the next sign-in. An Admin can do this for Members only; the Owner can do it for Members and Admins. Nobody resets their own password this way; they use **Forgot your password?** on the sign-in page. Their account is one account for every organization, so the new password applies in their other organizations too.

The Owner can change an Admin or Member's role from the role selector on their row. On a hosted service your plan may limit how many members you can have; the **Plan & limits** tab shows it.

## Transferring ownership {#ownership-transfer}

The Owner hands over ownership with **Transfer ownership** on the **General** tab, and approving it needs **Confirm it's you**. A transfer requested by the platform needs the Owner's consent: the Owner and all Admins are mailed. The Owner opens the link (page `/org-transfer/:id`) and chooses to approve (sign-in and **Confirm it's you** needed) or veto (no sign-in needed). With no answer it happens after 7 days' notice, but never automatically when the organization has deploy targets. It is void if the Owner changed meanwhile and expires after 30 days.

## DevOps commands {#devops-commands}

The Owner sees the commands the organization's DevOps shifts ran on the **DevOps commands** tab of **Organization** (organization settings). The platform sees counts only, and the owner of a computer sees everything on that computer's own log. See [DevOps](/help/devops-and-hygiene#devops-log).

## Removing a member: offboarding {#offboarding}

The remove dialog lists an **offboarding checklist** and, once the person is removed, a report shows what was done:

- Notification links of this organization are revoked. If it was their **last** organization, they are signed out everywhere, their computers are unlinked and their notification devices removed; otherwise those stay.
- The organization's packs come off their computers and sealed pack credentials are deleted. The organization's key is cleared from their computers (rotate it if you do not trust them: an unlinked machine never gets the command).
- Their agents and cards go to the Owner. Sessions and organization packs they owned move to you (to the Owner when they left).
- Private chats and private packs are kept for **30 days**, then deleted.

## Audit log {#audit-log}

**Organization, Audit log** (Owner and Admins) downloads what people did as **CSV** or **JSON** for a date range (up to a year) and optionally one person. It lists actions, not message text, and masks anything that looks like a secret. Each export is itself recorded.

## Guests {#guests}

Guests are people from other organizations who have access to one or more of your projects. You invite a guest by sharing a project with them. To do this:

1. Open the settings of the project you want to share and go to **Team**.
2. Enter their email address under **Invite by email** and click **Send invitation**.
3. They must already have an account.
4. They accept in the **Project invitations** list at the top of their **Projects** page.

A guest hired on a shared project can see and work on that project only, regardless of their allowed projects in their home organization. If you remove them from the project, any cards they held on it are released.

The **Guests** tab under **Organization** shows who from other organizations has access to your projects.

## Suspension {#suspension}

A platform administrator can suspend your organization. Running shifts finish and nothing new starts. Scheduled actions are skipped and recorded. A banner at the top explains the suspension.

Only the Owner can still sign in, with read access plus organization settings and member management. To resume, the administrator reactivates the organization and everything continues where it stopped. On a hosted service, an organization paused because of billing shows a banner that says what to do.

## Platform area {#platform-area}

Platform administrators sign in at the same address but see only the **Platform** area instead of organizations. The Platform area has these entries: **Organizations**, **Invitations**, **Accounts**, **Billing**, **Support**, **Blog**, **API keys** (keys for outside tools that use `/api/v1`), **Guildwise apps** (pause the automatic Guildwise app updates), **Platform team** (which organization and project receive the platform's own bugs and reports), **Inbound mail** (whether inbound e-mail works and what arrived in the last 24 hours), **Security** and **Audit log**. Administrators can view and manage all organizations, accounts, invitations, billing, the blog and support requests. They never see a specific organization's cards, desk or vaults. Since 1.10.0 they also cannot read or change an organization's projects, cards, computers, secrets, vaults or Guildwise app commands, and they have no reach into the platform team's bugs and pins. Their powers are the organization's details, plan, limits and dates, suspend, reactivate and cancel, invitations, deactivating users, sending a reset mail, the audit log, the Guildwise app update switch, the blog and video. Which organization is the platform team is set by the server (`AOM_PLATFORM_TEAM_ORG_ID`, `AOM_PLATFORM_TEAM_PROJECT_ID`); the **Platform team** page is read-only. The **Security** page is described in [Account security](/help/account-security#security-page).

When the platform changes a feature of your organization, the Owner gets a desk item and an email, and the **Plan & limits** tab says **set by the platform** next to it. A change of the support address mails the previous addresses. [Contact us](/help/contact) if you need a platform administrator.

### Support emails {#console-emails}

Everything that reaches the platform area by **Contact us** is also emailed to the support address set on **Platform, Support**: new requests, Contact us messages from visitors, and a person's reply on a request. Two more emails are switches on the same page, off until you turn them on: **new organizations and sign-ups**, and **platform audit events**. The person who wrote in gets an automatic reply with their reference and when to expect an answer (within 24 to 48 hours). See [Writing to us](/help/writing-to-us).

### The landing-page assistant {#landing-assistant}

The public landing page can show a small **Ask Guildwise** chat that answers questions about the product. It is paid by Guildwise (the server needs an Anthropic API key), answers in English only, cannot see any account or data, and keeps no conversations, only counts. It answers only from a reviewed list of product facts (the plans and prices included) and an outline of these help articles, never promises discounts, dates or anything not written there, and sends people to Contact us for sales, support, legal and account questions. On **Platform, Support** a platform administrator sees a panel with a **Turn off** / **Turn on** button, today's message count and the spend against the daily budget (two dollars a day by default; change it with **Daily budget** in the same panel). When the budget is used up the chat says so and the landing page offers Contact us until the next day (UTC).

## Who reads consultations

The Owner and Admins read every consultation of the organization. A member reads a consultation only when they are on every project it touches; a consultation without a project is for the Owner and Admins only. An agent reads the consultations it took part in, and those whose every project it may work on.
