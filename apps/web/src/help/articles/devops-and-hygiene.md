---
title: DevOps and repository hygiene
summary: The DevOps engineer and Ask DevOps, approvals, conflicts, repository hygiene and saved work, the toolchain, the working branch and new repositories.
keywords: [DevOps, ask devops, chat, approval, two people, conflict, hygiene, saved work, repository, toolchain, packages, android sdk, system packages, working branch, git]
order: 7
---

Every computer has a **DevOps engineer** agent: one per machine, free and always available. It handles system tasks that agents ask for or you request directly. It is not driven by cards like other agents. Repository hygiene is a daily tidy-up that pulls the latest changes, keeps your unsaved edits safe and removes finished work from disk.

## The DevOps engineer {#devops-engineer}

You get one DevOps engineer per computer automatically. It cannot be fired, only reset (which clears its memory and working files but keeps it assigned). It does not take cards from the queue.

The DevOps engineer handles:
- Cloning and setting up projects.
- Installing tools and the project's own packages.
- Running commands, Docker builds and deploys you ask for in a chat.
- Starting containers and databases.
- Fixing conflicts between changes before they reach you.
- Pulling and pushing vault changes.
- Repository hygiene (see below).

You can ask it from the place you are working on: choose **Ask DevOps...** in the command palette (Ctrl K), or use the **Ask DevOps** button on a card, on a desk item or on the computer. The page, project, card or error you were looking at is attached (remove any chip you do not want to share), and the right computer's engineer is chosen for you when it is obvious. Requests go through your CEO: the dialog says DevOps works through the CEO now, and its button is **Ask** followed by the CEO's name. The CEO delegates to DevOps and tells you the result; you can follow it on the Computers page. See also [Chat with agents](/help/chat-with-agents).

**The safety boxes.** Every request and every chat turn of the DevOps engineer starts **inside a safety box** like a builder's, without asking you: it reads your projects, logs and settings and prepares changes, but it cannot use Docker, publish, change your code folders or reach other programs on your computer. When a request needs more, it asks once to work outside that box (`aom devops-outside`), and you get one item to approve on the computer. Your yes covers exactly that job; the very same job sent again runs without asking, anything different goes back into the box. Outside the inner box it still works in an outer box: it never sees the Guildwise app, your approvals, its keys or your AI login, and it reaches Docker only through a gatekeeper that touches Guildwise's own containers. The tick boxes in the computer's panel (install packages and tools, use Docker, write to extra paths) apply only up to the limit you set on the computer ("The most DevOps may get"). In a chat, work that needs to leave the box becomes a DevOps request. Anything it decides is outside its instructions waits for approval on the desk. A plain question from it (which branch, which option) is not an approval: it goes through the normal chain of agents first and reaches your desk only if nobody can answer. On a project that does not require your approval for merges, it resolves merge conflicts in the card's own worktree without asking.

**Writing outside the box.** In the outer box DevOps writes on your disk only in a folder you allowed for that request: "Allow once" opens that one folder (made if missing) for the whole request, and anything the request runs can write there; "Always" opens it for every DevOps request on that computer. When DevOps names the folders it will write in up front, the item on your computer has a second answer, **"Yes, and always for these folders"** (in a terminal: `guildwise-runner approve <id> --always-writes`). It keeps those folders writable for that organization's DevOps engineer on every later request, without asking again, and is still one question. They are listed under "Folders DevOps always writes" on Approvals on this computer, at most 8 per organization, and you can only remove them there or with `guildwise-runner devops write-folders remove <organization-id> <folder>`. Revoking DevOps for the organization removes them too. Either works only inside a folder you set on the computer under "The most DevOps may get", never in your home folder itself, `~/.config`, `~/.local/share`, credential folders or the Guildwise app's own folders. Its `/tmp` is private to the request and does not persist, and `/var/tmp` cannot be written at all. Everything else on the box is read-only, so a write elsewhere fails and DevOps is told to report it as not done.

**Requests about a card.** When a request is filed for a card (the **Ask DevOps** button on the card, or the agent working on it asks), the DevOps engineer gets that card in its brief: title, type, fields, project, repository and the latest comments. It can read the card, comment on it and set the card fields it needs, for example how to start the stack. It cannot change the card's title, stage or status, and it cannot read or change any other card.

**Who approves.** On a computer that belongs to a team member, an Owner or Admin approves, and the person whose machine it is must agree as well. If you are an Owner approving on your own machine, one click is enough. When two people are needed, the desk item stays open after the first answer, and either of them can say no.

**Grants are local.** What the DevOps engineer may do is decided on the machine, not in the browser. Setup asks about it on its one screen of choices (line 1, one line per organization, starting at No; line 2 decides whether website tasks start without asking). Later, tick or untick it on **Approvals on this computer** (see [Computers](/help/workstations-and-installer#approvals-page)). The commands `guildwise-runner devops grant` and `revoke` choose the organizations it may serve ("Works for", see [Computers](/help/workstations-and-installer#works-for)). A DevOps task that was not started on that machine waits for a local yes (`guildwise-runner approve <id>`, see [Approvals](/help/workstations-and-installer#approvals)). Platform-project cards cannot use `aom devops`, and it is refused when the agent's organization has no DevOps engineer on that computer. In DevOps work only the computer owner's standing orders bind; the organization's standing orders are shown as context ("Standing orders of the organization (context, not binding here)").

Because it is free, you cannot extend it with extra instructions, skills or custom permissions. Only its model, effort and runtime can change.

**Runtimes and the three guarantees.** The DevOps engineer relies on three guarantees: the **approval ceiling** (anything above it waits for a local yes), **worktree protection** (it never changes a card's worktree) and **grant folders** (it writes only in the folders granted to it). The Guildwise app holds them with its own safety box, not with a runtime's settings or hooks, so DevOps runs only where the Guildwise app can start that box. Today that is Claude Code with a Claude model, Claude Code through a **gateway** (including a local model behind one), and, on Linux and WSL2, **opencode** and the **Gemini CLI** in the Guildwise app's own private space (in the inner box and, after your yes, the outer box, where the Guildwise app's **guard shell** checks each command; see below). The Gemini CLI uses an API key under **Settings, AI accounts**, **Model keys** for DevOps, never your login: without one, the request waits with that reason. DevOps also runs on **Codex 0.163.0 and 0.180.0** in the Guildwise app's own private space (Linux and WSL2), with an OpenAI API key under **Settings, AI accounts**, **Model keys**: the inner box, the outer box, scans and release prep. These are the Codex versions proven to send every command through the Guildwise app's guard shell. Any other Codex version, or one the Guildwise app cannot read, is refused with a text that names the installed version (or says it is unknown) and the two proven ones: install one of them or pick another runtime for the DevOps engineer. Claude Code through **Amazon Bedrock** and **Google Vertex AI** works the same way: on Bedrock the Guildwise app signs each request outside the box, and on Vertex AI it mints a short-lived access token from your service account outside the box and renews it before it expires, so a long job keeps working; the key never enters the box. On a gateway the Guildwise app's model proxy adds the gateway's token outside the box: the box gets a one-session stand-in, never the token or the gateway's address, and only the two model paths of the gateway are reachable. A gateway of this computer may be local or on your network; an organization's gateway needs a public https address or a private endpoint you allowed.

Hiring or moving the DevOps engineer elsewhere is refused, and the refusal names the guarantees that cannot be held and why:

- Codex in its own private space (as on macOS, or `sandbox: native`): the Guildwise app cannot put its safety box and command guard around it, so none of the three can be held. Pick another runtime for the DevOps engineer. This refusal comes before anything is held or asked.
- Codex in the Guildwise app's own private space (`runtimes.codex.sandbox: "harness"`, Linux and WSL2) on a version other than 0.163.0 or 0.180.0, or one the Guildwise app cannot read: refused in every box, naming the installed version and the proven ones. On a proven version, a Codex tool call the Guildwise app does not allow (a tool or namespace outside its allowed `functions` tools, or an exec script outside the checked form) does not run, and the session ends with the reason.
- DevOps on opencode and the Gemini CLI (Linux and WSL2): on these runtimes, DevOps requests and chats run in the inner box (no card worktrees, the project's clones read-only, only the request folder and the remembered "Always" folders writable, the model key added outside the box). After your yes, work that needs more (an approved job, or a request asking to work outside the box) continues in the outer box, where a guard shell checks each command: a command above the approval ceiling waits for you, and writes in a card's worktree or outside the granted folders are blocked. As on Claude Code, their outer box can use Docker through the Guildwise app's gatekeeper (when Docker is on for the request) and install new tools in the DevOps tools folder (with "download tools" on); approved tool versions stay read-only. Release prep runs in the outer box narrowed for it: the release work is its only writable folder, the project's clone is read-only, it gets no git credentials, no Docker, no tool folder and no network besides the model, the release branch is frozen and every push is refused (the Guildwise app commits the files and pushes the release work itself). A read-only repository scan (**Scan with DevOps**) runs in the inner box: the project's clones are read-only, it gets no write folders, no Docker and no push, and the guard shell checks and logs each command against the same read-only list as on Claude Code. It needs the safety box and the guard shell on that computer: when the box cannot start, the scan is refused with the reason and nothing runs outside the box. What differs on the Gemini CLI: it runs on Linux and WSL2 only, needs an API key under **Settings, AI accounts**, **Model keys** (add one there; your login is never used), sends its model calls through the Guildwise app's audited model route, and has no web search in its box. On a computer where the guard shell cannot run, scans and work outside the inner box are refused, naming the approval ceiling and the reason. These refusals come at once, before anything waits for your yes, so you are never asked to approve a job the runtime would then refuse. The tidy-up routine runs no AI session and works on every runtime.
- A DevOps chat on a gateway model: chats are not put into the box on a backend model yet. Requests (**Ask DevOps**) are, in the inner box and, after your yes, the outer box. Release prep runs in the outer box narrowed for it, as on a Claude model; the read-only repository scans run outside any box and are refused on a gateway model, naming the three guarantees, before anything is held.
- **With the computer switch on** ("Run every agent on one backend", see [Computers](/help/workstations-and-installer#model-override)): DevOps runs on the switch's backend through Claude Code, an opencode DevOps engineer too. On a gateway, Bedrock or Vertex AI its requests run in the box, and its chats, release prep and scans are refused. Nothing falls back to Claude.

A Guildwise app that is handed a DevOps session it cannot put into the box refuses it with the same words; DevOps never runs outside the box.

## The DevOps command log {#devops-log}

Every command a DevOps shift ran is logged. The computer owner sees all of them on that computer's log page, the organization Owner sees those of the organization's shifts on **Organization > DevOps commands**, and the platform sees counts only.

## The DevOps queue {#devops-queue}

Requests are served in this order: first those somebody is waiting on (a card parked on the request, an agent still working on that card, or a card held at Test deploy), then any request older than 30 minutes, then the rest by arrival. One engineer runs one request at a time; while that run is 5 minutes old or more, a second one may start for a waited-on request of another card, so a short setup request does not wait behind a long run. A parked card tells you where its request stands, for example "number 2 of 3 in the DevOps queue" or "running now".

A request that waits for your yes on the computer (Approvals on this computer) does not hold up the others: it takes no slot, and the next request runs. Only a request of the same card (or the same job asked again) waits for it, and the card says which request it is waiting for. Nothing is approved for you; the held request still needs your yes there.

## When two branches conflict {#conflicts}

Conflict work now happens inside the safety box, in a copy of the repository the Guildwise app makes for it; when DevOps reports **Resolved:**, the Guildwise app itself moves the real branch forward, and only onto a conflict it saw.

If a card's branch conflicts with the working branch (before testing or when finishing), or hygiene cannot combine your working branch with its remote, the DevOps engineer **tries to fix it first**, on a temporary branch, and runs the build and tests before it moves anything. You can see it happen: a note on the card, a notice on your desk and the request in the computer's list. The card then goes to Rework so review and testing run again. If two attempts do not work, the conflict goes to your desk as an item for you to decide.

**The checks before the move.** Before the Guildwise app moves a branch onto DevOps's resolution, it checks it:

- **The safety guards first.** A resolution that puts back an earlier state of the branch (undoing work), or that deletes a large number of files, is always set aside, whatever the checks say.
- **Dependencies, offline.** The Guildwise app checks the resolution out in a separate folder, fills its submodules from the copies of those repositories already on the computer, and installs the project's dependencies from the computer's shared package store. Nothing is downloaded: the check folder has no network.
- **Then the project's checks** (lint, format, typecheck). A check that runs and **fails** sets the resolution aside. A check that **cannot run** (its tool is missing, the offline install could not finish, or the computer cannot close the check folder off from the rest of the machine) does not stop the move: the Guildwise app applies the resolution, names each check that did not run and why in the DevOps result and on the card, and review and testing run those checks again.

**When a resolution is set aside**, the branch does not move. The DevOps result and a notice on your desk say **set aside** (never "Resolved"), give the reason (which check failed or which guard tripped) and name the **quarantine branch** that keeps the resolution, `refs/guildwise/quarantine/...` in the repository's copy on that computer; `git -C <repository> log -1 <that branch>` shows it. The card goes back to Rework (or Build) and DevOps tries again; after two attempts the conflict comes to your desk.

Builders can also run `git rebase` in their own checkout of a card to tidy up their branch.

## Repository hygiene {#hygiene}

Once a day per computer by default, the Guildwise app tidies the repositories on that machine. It is a **fixed routine**, not an AI: with "Tidy the code folders every day" ticked on the computer it runs without asking you; otherwise each run waits for your yes. It deletes on the git host only branches this computer pushed itself, and only clones inside the computer's code folders. On the **Computers** page, open the computer and find **Repository hygiene**: **Run** sets how often (off, every hour, every 6 hours, every 12 hours, daily or weekly) and **Run hygiene now** starts a run at once. For each repository it:

- Fetches and pulls the latest changes.
- Stores any unsaved edits of yours in a **git stash** (`git stash list`, "saved work ...") on your machine, so nothing is lost. Nothing is pushed, no branch is added, your files stay exactly as they are, and nothing lands on main by surprise.
- Pushes commits that have not been pushed yet.
- Removes branches and worktrees (temporary checkouts) of finished cards.
- Pull requests are pushed to the git host as `<prefix>/<ticket>` (project setting "Pull request branch prefix", default `feature`).

The panel shows the last and next run and any open findings.

Files that look like passwords or keys (`.env` files, `*.pem`, names with *key* or *secret*) are never copied; the notice on your desk names them. Hygiene never force-pushes and never throws work away.

If hygiene finds a conflict, an authentication failure, or a missing clone, it does not force anything. These show as failures in your BA's daily report until a later run finds the repository clean.

When a project has an app selected under **Commit as** (see [Projects](/help/projects#commit-as)), the pushes and fetches of repository hygiene, and the DevOps engineer's git work for that project, run as that app too. If the app cannot be used, the request fails and the desk gives the reason.

## New repositories and the toolchain {#setup}

When you add a repository in **Project settings, Repositories**, the DevOps engineer of each computer of the project puts it there. Pick **An existing repository** and it is cloned into the computer's first repository folder (`guildwise-runner repos add`); a folder that already holds something else is never overwritten. Pick **Create a new repository**, choose the git host and fill in what it asks (for example owner and name, and the visibility), and the DevOps engineer creates it there with that computer's login for the host, then clones it. The computer must be connected to the host first (see [Git hosts](/help/workstations-and-installer#git-hosts)). Under each repository you see **Cloning**, **Cloned on <computer>** or **Failed: <reason>** with **Try again**.

When the Guildwise app creates a card's worktree it also installs the project's packages there before the agent starts (within 5 minutes; a failure is noted on the card and the agent is told). **Submodules are not filled**: an agent that needs them asks DevOps. The computer's `prepareWorktrees` setting turns this off.

Before the first build work on a new project, the DevOps engineer checks that the tools the repository needs are installed (from the repository's **Project path** when the app lives in a folder of it; see [Projects](/help/projects)): .NET and the MAUI workloads, Node and its package manager, Python, Docker, Go, Rust, Java and more. It installs what is missing with the computer's package manager (apt, dnf, yum, pacman, zypper or apk on Linux, Homebrew on Linux and macOS, winget or Chocolatey on Windows) only if you ticked **Install packages and tools** (and **Docker**, **Elevated privileges** where needed). Once the tools are in place it also installs **the project's own packages** (pnpm, yarn, npm or bun install; Python packages into the project's own environment; .NET restore; Go, Rust, Maven, Ruby and PHP packages), and for Android and .NET MAUI projects it installs the **Android SDK** (command-line tools, platform tools, and the Android version and build tools the project needs). Every step is logged where you can read it. Next to every tool that is missing or blocked, and next to a repository that failed to clone, there is a **Fix** button (see [Fix with DevOps](#fix)). Until the computer is ready, **every agent's card in that project** waits there with the reason on the card, and **Project settings, Development environment** shows each tool, what is missing and how to fix it, with **Check again**. If the setup needs your help or fails, a notice appears on your desk (once), and it disappears when the computer is ready.

## Fix with DevOps {#fix}

Next to every item that failed or is missing there is a **Fix** button: a tool of the **Development environment** (missing, failed or needs access), a ticked right on the Computers page that failed **Verify now**, and a repository under **Repositories** that failed to clone. Click it and the DevOps engineer of that computer gets a request with the error text, the computer, the project and the repository, so you do not have to describe the problem yourself.

The status appears next to the item:

- **Requested**: waiting in the DevOps engineer's queue (it works on one request at a time).
- **DevOps is working on it**.
- **Needs your approval on the desk**: the fix is outside what you allowed, or destructive. Approve it on the desk and it continues.
- **Done**: the check runs again by itself (the environment check, the rights check or the clone). **Check again** runs it by hand.
- **DevOps could not fix it**: read its answer on the Computers page, then use **Fix again** or fix it yourself with the "How to fix" text.

Only the project owner sees Fix on the project settings. A fix that needs a password, a token or a system package is never done by the engineer: it tells you what to do.

## Rights {#rights}

A ticked right is checked on the machine itself. On the Computers page each ticked right shows **verified** or **failed** with the reason and how to fix it (for Docker: run setup again so the Guildwise app gets its own rootless Docker; for installs: the Guildwise app's toolchains folder must be writable). **Verify now** checks again.

The DevOps engineer has no sudo (removed in Guildwise 1.10.0). It installs stack tools only in the Guildwise app's own home (`~/.local/share/guildwise/toolchains`), each checked against the vendor's checksum. A system package (Ruby, PHP, a library) is your job: the tool check shows the exact command to run. The sealing key id on the page (provider keys and test accounts are sealed with it) matches `guildwise-runner doctor` on the machine.

## The working branch {#working-branch}

The **working branch** is where finished work is combined: the repository's default branch (usually `main`) unless you name another such as `develop`, which is created from the **main branch** (where pull requests go; default: the repository's default branch) and pushed when it does not exist. Both are shown in the project's repository settings. Guildwise confirms it for you automatically the first time it sees the repository, so you are not asked. The rest of this section describes what you see with **expert mode** on (Settings, Expert mode for code changes); with it off, branch names stay out of sight and you only see plain results such as "Your change is live on main".

When a repository has no confirmed working branch and Guildwise cannot tell the default (project settings show **not confirmed**), the DevOps engineer does not commit, pull or push in it. Instead, it asks you on the desk: **Which branch is the working branch of `<repository>`?**

When the repository has uncommitted changes waiting, the question is pinned and blocking; otherwise it is an ordinary question. Answer it by picking a branch from the options or typing its name. If the repository has exactly one branch (or its default branch is known), that one is preselected as the suggestion; nothing is stored until you answer. Your answer is stored for the repository.

If the working branch does not exist in the clone yet, you are not asked: when the next card starts, the Guildwise app creates the branch from the repository's default branch (`origin/HEAD`, else the only branch, else `main` or `master`), pushes it, and the card shows "Created working branch X from Y". Only if it cannot tell the default branch, or the push is refused (a protected repository, no access), does the question reach your desk, with the reason.

A repository added without a branch stays unconfirmed: `main` is never assumed. If an agent's computer cannot start a card because the working branch does not exist there, the same question appears on the desk, linked to the card, naming the repository's default branch (for example `master`). There is one open question per repository however many cards fail, and a branch you confirmed is never changed without your answer.

When something changes (for example a new phase is created), the DevOps engineer asks again ("Keep `<branch>` as the working branch...?") so you can keep or change it.

You can also set or change it any time in **Project settings**, under **Repos**: use **Set** or **Change** on the repository row.

## Creating a new repository {#new-repository}

Agents cannot create repositories themselves: their private space has no login for your git host. You can create one on any host yourself from the project settings (see above). When an agent needs a new repository, it asks, on GitHub, GitLab, Azure DevOps or Bitbucket Cloud:

1. The BA or DevOps engineer asks with `aom repo create`, naming the git host and the repository the way that host does: `owner/repo` (GitHub), `group/subgroup/project` (GitLab), `organization/project/repo` (Azure DevOps) or `workspace/repo` (Bitbucket Cloud).
2. The request appears on your desk as **Create repository `<name>`**, with the git host shown.
3. You review it and click **Create repository** (or **Reject**).

On approval, your Guildwise app creates the repository using your own login for that git host (the one saved under Connect on the Computers page), pushes an initial commit to `main`, clones it on the computer, and tells the server. The project gains the repository with `main` as the working branch. Agents are then told so they can continue.

Only the organization's Owner and Admins can approve. Your computer must be connected to that git host (for GitHub, `gh` must be installed and logged in). The DevOps engineer can help with the connection: it starts a browser sign-in and shows you the address and code, but it never asks for or types a token; if one is needed it tells you what to run.

If something goes wrong (for example the computer is not connected to that git host yet), an alert lands on your desk. Fix the cause and click **Retry**: the same request tries again, and if a repository of that name was already created but left empty, it will be used.

**Dismiss** closes the alert and leaves the request failed; the agent can ask again.
