---
title: Projects
summary: Creating projects, the priority order, project types and workflows, research cards, sharing, archiving and decision policy.
keywords: [project, priority, ranking, order, code, research, workflow, card, sharing, archiving, repository, git host, github, gitlab, bitbucket, azure devops, pull request, how finished work lands, reference repositories, mcp servers, mcp, jira, confluence, plugin, external tools, read other repositories, compare repositories, several workflows, enable workflow, default workflow, project variant, customise workflow, insert step]
order: 4
---

A project is a container for cards and agents working on a shared goal. Every card belongs to one project, and agents work on the projects you let them. Each project runs on a workflow that defines how work moves through stages (Code and Research are the built-ins).

## Creating a project {#creating-a-project}

1. Click **New project** (on **Projects**, in the sidebar, the command palette or the plus on a phone; Owner and Admin only). It opens the page where you describe the project in one sentence (see [A project from one sentence](#from-one-sentence)). To fill in a form instead, click **Fill in the form yourself** at the bottom of that page.
2. Enter a **Name** and a **Key**. The key is a short code (2 to 10 characters, letters and digits, starting with a letter, like `WEB` or `DOCS`) that labels cards from this project. It is suggested from the name.
3. Choose the **Workflow**: Code, Research, or a custom workflow your organization designed.
4. Click **Create project**.

For a Code project, add its repositories afterwards in the project's settings (the gear on its board), under **Repos**: give the repository name and its address (or create a new one), and click **Add repository**. Each repository shows two branches: the **main branch** (where pull requests go; default: the repository's default branch) and the **working branch** (where finished card work is combined; it is created from the main branch when it does not exist). Finished work is committed and pushed to the working branch after review and test; change **How finished work lands** in the same settings to receive pull requests instead (see [Testing and finalization](/help/testing-and-finalization#finalization)). When the two branches differ, **Open pull request** in the repository row opens a pull request from the working branch to the main branch. Research projects need no repository.

The **git host** (GitHub, GitLab, Bitbucket, Azure DevOps or a plain git server) is detected from the address; choose another one in the **Git host** list if the address is a server we cannot recognise. One project can use repositories from different hosts. If the app lives in a folder of the repository (a monorepo, for example `src/app`), fill in **Project path** when you add it, or later with **Change** under the repository; leave it empty when the app is at the top. The development environment check, the package installs and the agents' build and test commands all run from that folder. Under **Access** you can choose how the computer reaches the repository: its default, an API token / CLI login, or an SSH key (see [SSH instead of an API token](/help/workstations-and-installer#git-hosts)). See [Git hosts](/help/workstations-and-installer#git-hosts) for connecting them. When you add a repository, the DevOps engineer clones it onto the project's computers and installs what it needs (see [New repositories and the toolchain](/help/devops-and-hygiene#setup)).

You can also click **Pick from my repositories** to list the repositories of a connected host and use one, or choose **Create a new repository**: the form then asks for what that host needs (owner for GitHub, group for GitLab, workspace for Bitbucket, organization and project for Azure DevOps).

Cards stay as drafts until you are ready to specify them. A new project goes to the bottom of your priority order.

## A project from one sentence {#from-one-sentence}

**New project** and **Start your first project** open this page (`/new`; Owner and Admin only). A Member who opens `/new` is told that starting a project is for Owners and Admins.

1. Under **What do you want to build?**, write one sentence and click **Draft the plan**, or pick a tile under **Or start from**.
2. Ada, your chief of staff, drafts the plan on your own computer, with the AI sign-in of that computer. The server never calls an AI for this and stores no git, AI or database sign-in.
3. If the sentence is too vague, Ada does not guess: she asks a question that starts with **I need to know...**. Answer it on the same screen and click **Draft the plan** again.
4. The plan has six sections: **Built with** (Ada's pick and two alternatives, each with a reason), **Code lives in** (the project name, key and repository), **Team**, **Tools to install on** your computer, **Where it runs** and **First cards**. Click a section to change it and click it again to save. An empty name, a malformed key or a key another project uses is refused with a message on the field.
5. The plan and your changes are kept as a draft: reload, sign out and back in, or click **Save and close**, and it is there when you come back. **Throw away this plan** deletes the draft and leaves nothing behind.
6. Nothing is created until you click **Start the project**. Then the plan becomes one setup job and **Setting up {name}** opens (see below); a double click starts one job. If the start is refused (for example when the Guildwise app on the computer is too old to set up a project), the message shows, the plan is kept and you can try again.

If Ada cannot reach your computer (it is offline, or the Guildwise app on it needs an update), or her answer is not a complete plan, the screen says so and offers **Try again**. **Fill in the form yourself** opens the form described above.

## Start the project: the eight steps {#start-the-project}

**Start the project** runs one setup job of eight steps (project, code, tools, starter app, first version, test copy, team, first cards); **Setting up {name}** shows them as eight lines, run in order, one at a time, each with its state, and a failed step offers **Try again**. Each line is something you used to do by hand:

1. **Create the project**: the project, its key and its board (done by Guildwise).
2. **Create the repository on GitHub**, or **Create the code folder on {computer}**, or for existing code **Copy the code to {computer}** (done on your computer).
3. **Install the tools**: the tools of the plan, as your trusted list and tool policy allow. A ticked tool that was not installed fails the step (on your computer).
4. **Create the starter app**: the starter's create command (on your computer).
5. **Save the first version**: one first commit, made as your **Commit as** name (on your computer).
6. **Start a test copy**: the starter app runs on your computer; only you can open it, at its own address (see [The address of a test copy](#test-copy-address)).
7. **Hire the team**: the crew of the plan (done by Guildwise).
8. **Hand over to the analyst**: the analyst writes the first cards of the plan (done by Guildwise).

Steps that do not apply (a project with no code, code that already exists, an empty starter, no tools ticked) show **Not needed for this project.** Your computer does its steps with its own sign-ins; Guildwise stores no git, AI or database sign-in. When a tool needs your yes, the line says **Waiting for your answer on the Desk** with **Open Desk**.

Leave the page if you like (**Save and close**): the job keeps going, and Home shows a **Setting up {name}** card with the number of steps done (or which step needs you) and **Continue** until the job is done. If your computer goes offline or the Guildwise app on it is stopped, the line waits for it and the same job carries on at that step when it is back. Nothing is made twice: no second project, repository, first commit, team or set of cards.

**When a step fails**, the job stops at that line and shows what went wrong in plain words, with:

- **Try again**: runs the step again; when it works, the job carries on with the next step by itself.
- **Skip, install it later** (tools) or **Skip, start it later** (test copy): only these two steps can be skipped; agents ask for a missing tool on your Desk when they need it. For any other step, fix what the message says and press **Try again**.
- **Ask the DevOps engineer to look** (the button shows your DevOps engineer's name): sends the failure to the DevOps engineer of that computer; you get a Desk note. The step says while they are looking and when they are done; then press **Try again**. Pressing it again while they are looking asks nothing new. Without a DevOps engineer on the computer the button is not shown.

When every line is done or skipped, the page shows **{name} is running** with **Open the project**, and the Home card goes away. A project made this way never gets the empty-repository Desk item, because the job makes the first commit itself.

## The address of a test copy {#test-copy-address}

A running test copy gets a web address that **only you, the owner of the organization, can open**: the starter app of a project, and the test copy of each card. It works from your phone on a mobile network too, not only on the same network as your computer.

- **Where you see it.** On the page that ends **Start the project** (the preview of the starter app), at the top of the project's board page, and on a card's Desk item (**Test copy**, **Open it**, **Try the change**). Each has a **Copy** button next to the address.
- **Who can open it.** Opening the address asks you to sign in to Guildwise, the same sign-in you use on your phone. Anyone else (another member, a signed-out visitor, someone you forwarded the link to) sees "Only the owner of this organization can open this test copy." and never any part of the copy. Knowing the address does not open it.
- **What it shows.** The copy runs on your computer; Guildwise passes the page through and keeps none of it. Your computer must be on and the Guildwise app on it running.
- **The states.** While the copy starts, the address is shown greyed with **Start a test copy** and "Runs on {computer}, only you can open it". When it runs, the address is a link. If it cannot, the screen says why in plain words: the copy did not start (with the reason; the starter offers **Try again**), the computer is offline, the Guildwise app on it is too old to give an address (update it), the copy has no web page, it did not start within 20 minutes, or this Guildwise server has no address for test copies yet (the person who runs the server switches it on).
- **When it stops.** The address stops showing the copy as soon as the copy stops or is removed, for everyone including you ("This test copy is not running."). A card keeps the same address for its next test copy.

## PR-only repositories {#pr-only-repositories}

A repository can be reviewed instead of built: its open pull requests are recorded for review, and no card is started for them.

In the project's settings, under **Repos**, tick **PR-only review** under the repository. Only the project owner can change it; other members see the switch but cannot change it. It is off until the owner turns it on, and can be turned off again at any time. A **PR-only** badge next to the repository name shows which repositories are reviewed this way.

About every 5 minutes, a computer that has a clone of the repository lists its open pull requests with your own git login on that computer. Each pull request opened after you turned PR-only on is recorded as **not reviewed**. Pull requests opened before that are not picked up, and neither are the pull requests that cards open: those keep going through the card's own review.

Under the switch you see the number of pull requests waiting for review and the time of the last check, or why nothing could be read (no computer has a clone, the Guildwise app needs an update, the git host is not supported yet, the computer is not signed in to the git host, or the list could not be read). This works for GitHub for now. Each recorded pull request then gets one automatic review. A reviewer reads a read-only copy of it and posts its findings together as comments, only when the review has finished, and stops after 10 minutes without posting anything partial. Reviews need a comment-only reviewer token on a computer that has the clone; until one is set, the repository shows **Reviewer token missing**. When you turn PR-only off, no new pull requests are recorded. When you turn it on again, only pull requests opened from then on are picked up.

The **Pull requests** tab of the project (next to **Board** and **Backlog**) shows each pull request and what happened to its review. A pull request shows **Reviewed** with the time and the number of comments posted, or stays **Not reviewed** when the review timed out or failed. Nothing is retried by itself.

The reviewer posts at most 1 finding per 100 changed lines, at least 1 and at most 5. The rest are held back, and **Show N held-back findings** opens them. As project owner you mark each posted finding **Useful** or **Noise** without seeing which reviewer wrote it, and the tab then shows how precise each reviewer is.

At most 20 pull requests per project are reviewed automatically each day, oldest first. The others wait in the **Queue**. The owner can change the number under **Daily automatic reviews**. The project owner, and organization Owners and Admins, can start a review by hand with **Review now**, which goes past the daily limit, or **Re-run review** after a timed-out or failed review.

In **Project settings**, **Review settings**, the owner sets a **size budget**, a **size unit** and a map from paths to risk. There are no defaults, so the size and risk checks stay off until you set them. A pull request over the budget is marked **Needs split** and its author is asked to split it. Pull requests stacked on each other are measured together. A timeout alone never sends a pull request back.

The owner can approve a size exception for an over-budget pull request. Johnny asks with a reason and you decide on your Desk. If you do not answer within 2 working days, the pull request goes to **Needs split**. A project with a size budget also gets a `size-budget` status on each open pull request on GitHub. You can make that status required on the branch on GitHub.

Once a 20-PR replay has finished, the project owner can switch on a **Second reviewer (Opus)** in **Project settings**. Both reviewers then review each pull request. Their findings are merged and the same finding is posted once. If either review times out or fails, nothing is posted. The replay, under **20-PR replay** on the **Pull requests** tab, runs both reviewers offline on 20 merged pull requests, lets you mark the findings blind, and shows the precision of each reviewer. It posts nothing to the pull requests.

## Architect settings {#architect-settings}

Under **Architect** in the project settings the owner decides whether new cards are investigated and designed by an architect before the builder starts (off by default), whether the latest main branch is merged first (on by default), and where the architect's reports go (a folder in the repository, or the knowledge vault). See [The architect](/help/architect).

## Commit as {#commit-as}

Commits made for a project carry your name, never an agent's. Under **Commit as** in the project settings the Owner (or an organization Owner or Admin) can set the name and e-mail. Empty: the repository's git setting is used, then the computer's global one. With none of the three, nothing is committed and the desk tells you.

A project can also post as a GitHub App. First an organization Owner adds the app under **Settings > Automated apps**. Then the project settings let you choose which app its agents act as. Commits, pushes, pull requests, merges, releases and comments, and ticket and issue posts, then carry the app's bot identity, and the computer refreshes the app's short-lived token by itself. The settings show the identity each repository will use and warn when the app lacks access. A project with no app selected keeps the behaviour above.

## Reference repositories {#reference-repos}

By default an agent only sees the folder of the card it is working on (and, in a chat about a project, the project's own repositories). To let a project's agents **read** other code, for example to compare two repositories or look up how a library is used, the project owner adds **Reference repositories** in the project settings:

1. Open the project's settings (the gear on its board) and go to **Reference repos**.
2. Under **Add a reference repository** pick a repository and click **Add**. The list has a **Projects** section (the repositories of the organization's other projects: organization Owners and Admins see all of them, everyone else the projects they belong to) and an **On <computer>** section for each of your computers, which lists any repository cloned there, even one that belongs to no project. Use **Remove** to take one away again.

The agents then get those repositories **read-only**, in card work and in chats, on every computer that has them cloned. They cannot change them, and secret files inside (`.env` files, keys, certificates) stay blocked. Every repository you do not pick stays blocked, as does everything else on the computer (other projects, this platform's own code). A repository you pick from a computer is opened on that computer; if it has a remote, also on your other computers that have a clone of the same remote. Nothing is added on its own. Only the project owner can change the list; other managers can see it. The agents are told which folders they can read, so they ask you to add a repository instead of searching for a setting.

## MCP servers {#mcp-servers}

External tools such as Jira or Confluence reach your agents through **MCP servers** from the Claude Code plugins installed and enabled on your computer. Agents do not see your own Claude Code setup, so each server must be handed over deliberately, and two things are needed:

1. In the project's settings, **MCP servers**, the organization **Owner** picks the server under **Grant an MCP server** and clicks **Grant** (**Remove** takes it away). Administrators and project owners who are not the Owner can read the list but not change it. If the list of servers is empty, install and enable a plugin on a connected computer; the Guildwise app reports it within a few minutes.
2. The **agent** must also have the server in its tool permissions. For a hired agent of any role, built-in ones included, the organization **Owner** switches it on under **External tools (MCP)** on the agent's card on the [Team](/help/agents#external-tools) page; a custom role can also list it ([Custom roles](/help/org-chart-and-design#custom-roles), **What it may do**, **External tools**). Without it the agent cannot call the server's tools even when the project granted it.

The agent then works with the access of your signed-in plugin, so it can reach what you can reach. A server whose tools can **write, send or delete** lets an agent change data in that service as you: each server shows a warning, so prefer read-only use and grant such servers only to roles you trust with it. The tools an agent called are listed on the card under **External tools used**. If the plugin needs a sign-in, do it once in Claude Code on the computer. The DevOps engineer is not affected by this setting.

## Workflows of a project {#workflows}

A project has one **primary** workflow (its type) and can enable more. Open the project's settings, **Workflows** (organization Owners and Admins can change it; everyone on the project can see it).

- **Enable** another workflow from the list, and tick **Default for** under the card types it should handle. A card type can be the default of one workflow only; with no default the primary workflow runs it. When a type has more than one workflow, **New card** shows a **Workflow** list.
- **Customise** (any workflow: Code, Research, Feed, the business workflows and your own; not a variant, extend the workflow it was made from) opens the workflow builder in project scope: the base steps are locked and **Insert step after ...** adds your own, either a custom step or the **Investigate & design** template (done by the architect). You can rename, move and remove the steps you added, see the flow in the diagram, walk a sample card through it with **Try a card**, and **Compare with previous** shows what your draft changes. Problems are listed at the top and on the step they are about. **Save draft** keeps your work; **Send for approval** puts the result, a **project variant**, on the owner's desk: it needs approval before any card uses it, running cards keep the version they started on, and a new version affects new cards only. When the base workflow has a newer version the row says so and **Rebase** applies your steps to it as a new draft.
- **Disable** removes a workflow from the project's choices; its open cards finish as planned. The primary workflow always stays.

The board shows the columns of every enabled workflow, a step you inserted appears where you put it, and a card on a workflow other than the primary shows the workflow's name on its tile.

New cards on the lean team workflow can stop after **Investigate & design** until the project owner approves the design. This **Design gate** is off by default. Switch it on in **Project settings**, or for one card once its design report exists. The owner reads the report on the Desk item and presses **Approve the design** to send the card to Build, or **Return to design** with a note. Designs that touch high-risk paths stop at the gate even when it is off.

When a design is over the project's size budget, the card goes back to the business analyst once, with the folders involved and suggested places to split it. The owner decides after that.

## The priority order {#ranking}

Your organization's projects are ranked: the project at the top of the **Projects** page is the most important. When an agent looks for its next card, it takes work in this order:

1. **Scheduled work** first: the cards of schedules, the scans of interests and an on-demand **Research this** (interests are not ranked; they run on their own schedule, and their budgets and the daily quiet cap limit how much they take).
2. The agent's **own rework**: cards that came back to it from review.
3. Its **focus** projects, if you set any (a gentle preference, see Team).
4. The **project order**: cards of the project higher on the page come before cards of the one below.
5. Then the card's own priority, how long it has waited, and its dependencies.

A shift that has started is never interrupted: a more important card waits for the current shift to end.

To change the order (Owner and Admins):

1. Go to **Projects**.
2. Drag a project by its grip (the dotted handle on the left) to a new place. Or press **Move up** or **Move down** on a row. With the grip focused, the up and down arrow keys move it too, and Home and End send it to the top or bottom.
3. The order saves by itself. If the projects changed since you loaded the page (someone added or archived one), the page reloads and you drag again.

Members and Guests see the order but cannot change it. Archived projects are not ranked; a restored project returns to its old place. Projects you are a guest of in other organizations are listed under **Shared with you** and are not part of your order. The hidden projects behind interests never appear here.

When you filter by department the order cannot be changed (it only makes sense for all projects): clear the filter first.

## Project types {#project-types}

**Code projects** are for building: features, bug fixes, refactors and documentation. They have stages like Spec, Build, Review, Test and Finalize. They need repositories and can run test suites and regression tests.

**Research projects** are for investigations and deep dives. They have stages like Question, Research and Fact check; a note is published once every claim is verified. They do not need repositories. Results go to the project's vault folder.

You can also create a research card in any Code project: pick the card type "research" when creating the card. It then runs on the research workflow alongside your project's own stages. Research cards count as resolved when their note is published.

## The Research tab {#research-tab}

A project gets a **Research** entry in its sidebar when it started as a research project or has published research notes. The page has three parts:

- **New research card** (top right): opens a new card with the research type.
- **In progress**: the open research cards, each with the board column it is in.
- **Published notes**: each note with the card that produced it, its date and its citations and transcripts. A note is published when the checker has verified every claim against its citations. The notes are kept in the project's vault folder, and `PROJECT.md` there lists them for the agents.

## Sharing a project {#sharing}

To let people from other organizations access a project:

1. Open the project's settings and go to **Team**.
2. Enter their email under **Invite by email** and click **Send invitation** (only the project's owner, that is the organization's Owner and Admins, sees this).
3. They must already have an account in an organization.
4. They accept in the **Project invitations** list at the top of their **Projects** page.

Once they accept, guests see the board and desk of that project, can work on its cards and can hire agents for it onto their own computers; everything else of theirs stays private. If you remove a guest, their cards are released and you inherit their agents for that project.

## Archiving {#archiving}

Archive a project you no longer use: open its settings, go to **Archive** (the Danger zone) and click **Archive project**. The dialog shows what will stop: running shifts, open cards, schedules and desk items. On archive:

- Running shifts are cancelled.
- Open cards are closed as archived.
- Schedules are turned off and desk items are dismissed.
- The project disappears from boards and project lists.

Agents hired for it keep their jobs but stop getting its work. Cards and history stay.

To restore, go to **Projects**, open the **Archived** tab and click **Restore** (or **Restore project** in the archived project's settings). Cards that were closed stay closed and schedules stay off.

To delete permanently (only for archived projects, by the project's owner):

1. Go to **Projects** and open the **Archived** tab.
2. Click **Delete permanently**.
3. Type the project key to confirm.

The project's cards, threads, schedules, desk items, repositories, members and research notes are removed from the database and cannot be recovered. The vault folder is never touched. Agents are never deleted with the project: they belong to the organization. Agents that were allowed on this project only are benched (their allowed projects list becomes empty) until you give them new projects to work on.

## Decision policy {#decision-policy}

Each card has its own decision policy, shown on the card page under **Who answers its questions**. By default only the card owner (the person who created it) can answer questions and approve decisions on it, and others see the desk item read only. To let any manager of the project answer:

1. Open the card.
2. In **Details**, under **Who answers its questions**, choose **Any manager of the project** instead of **Only the card owner**.

Only people who can manage the card (the project's owner or the card's creator) can change it.
