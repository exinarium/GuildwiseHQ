---
title: Workstations and the installer
summary: What a workstation is, the Add a workstation wizard, installing by hand, Claude sign-in, Windows and where to connect code hosts.
keywords: [workstation, installer, runner, WSL2, setup, wizard, credentials, src folder, windows task, jira, jira-connect, git host, git-connect, ssh, ssh key, github, gitlab, bitbucket, azure devops, plain git, connect, uninstall, remove, uninstalling]
order: 18
---

A **workstation** is a computer of yours (Windows, macOS or Linux) where your agents run and work on your code. The **runner** is the software on that computer that pairs with Guildwise HQ and lets agents work. The guided installer sets everything up; you do not need to know about servers. Agents can also run on a server you rent or in a GitHub Codespace: see [Cloud workstations](/help/cloud-workstations).

## What is a workstation {#what-is-a-workstation}

A workstation is your own machine: a laptop, desktop or server. It holds your git repositories and is where agents run their work. You can have one workstation or many. Each agent is assigned to one workstation and only that one.

The runner on each workstation:
- Stays connected to Guildwise HQ.
- Sandboxes agents so they cannot read your SSH keys or other projects. The DevOps engineer is the exception: it works as you (see [DevOps and repository hygiene](/help/devops-and-hygiene#devops-engineer)).
- Manages git, Docker and other tools.
- Syncs vaults (your shared knowledge base).
- Runs repository hygiene (pull the latest changes, keep your unsaved edits safe, clean up finished work).

## Add a workstation {#add-a-workstation}

First choose **where your agents should run**: **My computer** (below), **A VPS (SSH)** or **GitHub Codespaces**. The last two are explained in [Cloud workstations](/help/cloud-workstations).

On **My computer**, when this server offers it, the page first shows **Guildwise for Windows / macOS / Linux**: the [Guildwise app](#desktop-app) sets the computer up with buttons and connects it from its download link, so you copy no code. The terminal installer below it works as before.

1. Go to **Workstations** (sidebar: Organization) and click **Add a workstation** (or the button in the middle if the list is empty).
2. **Pick the system**: Windows, Linux or macOS. The page guesses from your browser; change it if needed. Optionally type a name for the workstation.
3. **Read the steps and click Copy command**: the command contains a link (works 30 minutes) and a pairing code (one time only). It never contains a password. You can also read the whole script first with **Download the script**. If 30 minutes pass, choose your system again for a new one.
4. **Run the command on that computer**: open a terminal (Windows: PowerShell), paste and press Enter. Say yes when it asks permission. Windows may ask to restart, possibly more than once; after each restart the installer carries on by itself when you sign in (or run the command again). WSL2 needs virtualization turned on in the BIOS/UEFI: see [Installer troubleshooting](/help/install-troubleshooting#windows-virtualization).
5. **Watch this page**: it shows the installer starting, pairing ("Paired as..."), then **Health checks** one by one, and finally **Ready**. The **Installer log** shows each step. If it stops, the last line marked [x] in the terminal (shown as [fail] in the log) says what to fix.

The installer asks only what it must: your password once (to install system tools), whether you want optional extras (yt-dlp for video transcripts; the browser for end-to-end tests; Docker, only if testers run containers), and how Claude should sign in. Your code lives in `~/src`; the installer asks about folders only if you turned on expert mode in Settings (or run it with `--choose-folders`). On Windows it names its start-up task "Guildwise HQ runner" and removes the older "WSL Boot" task when you run it again.

## Claude sign-in {#claude-sign-in}

The installer asks how agents should use Claude:

- **Claude subscription** (Pro, Max, Team or Enterprise): you sign in with your Claude account in a browser and work counts against your plan.
- **Anthropic API key**: you pay for exactly what agents use.

Choose whichever your organization provided. You can choose later and run `claude` on that computer any time; the health check "claude" shows the state.

## Installing by hand {#installing-by-hand}

Only needed when the guided setup is not an option:

1. Go to **Workstations** and click **Pair with a code** (or **Pair it with a code instead** in the Add a workstation window).
2. Click **Generate pairing code** and copy the command it shows. The code (`XXXX-XXXX`) is valid for 10 minutes.
3. On the computer, download or build the runner.
4. Run the pair command, add your repository folders (`guildwise-runner repos add`), and start the runner as a service.

The runner command is `guildwise-runner`; the older name `aom-runner` still works.

See the installer's help links for your system's commands. On Windows, install the runner inside WSL2 (Ubuntu): that is the only way to get a sandbox.

## Health checks {#health-checks}

While the installer runs, this page lists the health checks as they finish: Node, git, Claude, the sandbox, Docker, yt-dlp, your repositories and server connectivity.

Each shows **ok**, **warn** or **fail**. A **fail** means something is missing or broken and the line says what. A **warn** (Docker, yt-dlp) is optional.

Afterwards, a workstation's card on the **Workstations** page shows its name and runner version, whether it is **Connected** or **Offline**, and an **Unpair** button. Click the name to expand it: its runtimes (with a sandbox warning if one cannot sandbox agents), how many shifts are running, its repositories, a Code hosting and AI accounts status with a link to Settings, and the DevOps engineer panel. To run the checks again, run `guildwise-runner doctor` on that computer.

## The Guildwise app {#desktop-app}

The Guildwise app is a small desktop app for Windows, macOS and Linux that sets up and looks after the runner on your computer, without a terminal.

The runner still does all the work; the app only shows what it needs and runs its fixes.

- **The setup list.** The window, **Guildwise setup**, shows six lines: check this computer, keep the agents separate, build the agents' private space, choose how careful to be, create your approval passkey and connect to your organization, each with a short sentence on what it is for. Each line shows whether it is ok, running, needs you, failed or waiting; before the first check it says **Not checked yet.** Open a line to see the checks under it. Everything else the runner checks is under **More checks**. These are the same checks `guildwise-runner doctor` and the terminal installer run.
- **Fix and Fix all.** A line that is not green and has a fix shows **Fix**. **Fix all** runs every fix at once. Fixes that need administrator rights are collected and run behind **one** system prompt (UAC on Windows, your password on macOS, the system's own prompt on Linux); the others run without a prompt. After a fix the line is checked again. If you cancel the prompt, the lines say **Administrator rights were not given.** and nothing that needed them was changed: press **Try again as administrator**. A fix that fails shows why, with **Try again**.
- **Setting up.** On a computer without the runner, **Set up this computer** installs it behind one system prompt, starts it and checks the list.
- **Start, Stop and Restart.** The window shows whether the runner is running, stopped or could not start, with **Start**, **Stop** and **Restart**. Each asks the system prompt once, because the runner runs as its own account.
- **Tray and menu bar.** The app sits in the system tray (Windows, Linux) or the menu bar (macOS). Its item shows the runner's state and has **Open**, **Start** or **Stop**, **Restart to update** when an update is ready, and **Quit**. Closing the window keeps the app there. Some Linux desktops (GNOME without the AppIndicator extension) show no tray.
- **Connecting.** Under **Connect to your organization**, enter the server address and the **Pairing code** from the **Workstations** page, then **Connect**. The page then shows the computer connected. You can also connect from the download link instead (below).
- **Connecting from the download link.** On **Add a workstation**, press **Download and open**. The download is tied to your sign-in: it carries a one-time link that works **30 minutes** and **once**. Open the downloaded file, then press **Open the Guildwise app** on the page; the browser asks once whether to open Guildwise. The app fills in the server, sets up the computer behind one system prompt when it is not set up yet, and connects. The page waits ("Waiting for the Guildwise app"; "This page follows along; you can close it.") and shows **{computer} is connected** and **Online** as soon as the computer connects, without a reload. The link itself is never shown on the page or in the app.
- **When the link does not work.** A link that was already used, is older than 30 minutes, or comes from an earlier download (each **Download and open** makes a new link and stops the old one) shows "This download link was already used." or "This download link is older than 30 minutes." in the app. Type the code the page shows under the waiting steps ("No link? Type this code in the app: XXXX-XXXX") into **Pairing code** instead; it works for the same 30 minutes, and only one of the two can connect. **Download again** on the page makes a new link and code. An app that is already connected ignores links, and a link to a server the app does not know asks "Connect this computer to …?" first.
- **Connected.** When every line passes, the window says **<computer> is connected** and **Online**. Until the choice of how careful to be comes to the app, that line waits and the installer's safest setting applies.

The terminal installer keeps working as before.

### Downloads per system {#desktop-downloads}

The page offers the download for the system it thinks your computer runs; **Not this computer's system?** switches to another one.

- **Windows**: an installer, `Guildwise-Setup-<version>-x64.exe`. It installs for you only, so it asks no administrator question of its own.
- **macOS**: a disk image, `Guildwise-<version>-universal.dmg`, for Intel and Apple silicon. Open it and drag **Guildwise** to **Applications**.
- **Linux**: a `.deb` (Ubuntu, Debian) or a `.rpm` (Fedora), for x64 or Arm; choose under the button. Double-click it to open your software centre, or install it with your package manager. Arch and other systems use the terminal installer.

Under the button the page shows the file's **SHA-256** (copy it to compare with `sha256sum <file>`); every file's checksum is also in `SHA256SUMS` on the server. A download marked "a test build that is not signed" comes from a server that offers an unsigned test build: use it only when you know you are testing.

### The system prompt {#desktop-system-prompt}

Setting the computer up needs administrator rights once; the app asks with the system's own prompt and never with a window of its own.

- **Windows**: the user account control prompt, with **Guildwise** as the verified publisher. A brand-new version may first show "Windows protected your PC" until Windows knows it; **More info** shows the publisher **Guildwise**, then **Run anyway**.
- **macOS**: on first open, macOS confirms that you want to open an app downloaded from the internet. Then "Guildwise wants to make changes." asks for your password once.
- **Linux**: installing the package asks for your password; then the system's prompt asks once more when the app sets the computer up.

Approve it once and the app sets everything up and connects.

### How the app updates {#desktop-updates}

The app keeps itself up to date. A few minutes after it starts and then about every 6 hours it asks the server which app version is current. A newer one is downloaded and **checked before anything is installed**: the release must carry the Guildwise signature, the file must match its checksum, and on Windows and macOS it must be signed by the same publisher as the app you run. An update that fails any of these is refused ("An update was refused."): it is deleted and the app keeps running the version you have.

When an update is ready the window says "An update is ready." and the tray has **Restart to update**. Press **Restart now** (on Linux **Install now**, which asks for your password once), or leave it: after a day the app installs it by itself while its window is closed and nothing is running. Afterwards the window says "Updated to {version} on {date}." for a week. When the platform administrator pauses updates, the pause covers the app too. On Linux the app updates itself only when it was installed from the `.deb` or `.rpm`.

**The app does not update the runner.** The runner updates itself, as before ([Runner updates](#runner-updates)).

## Shifts at once {#shifts-at-once}

Open a workstation and set **Shifts at once**: the runner's own value, a number or **Unlimited**.

The machine's memory and CPU and the model usage limit still apply, and a platform ceiling, when there is one, is shown.

## Local model endpoints {#local-endpoints}

A model server on this computer or your private network (llama-server, Ollama, LM Studio, vLLM) is listed under **Model providers → Local model endpoints** with its context window, as the server reports it or as you enter it. Shift prompts are 40k to 70k tokens: below 80,000 tokens a warning appears. **Shifts at once on this endpoint** (default 1) caps how many shifts run on it together; the others wait in the queue and the board names the limit. Raise it only when the server has as many parallel slots. Cloud backends are never capped by it.

## Shared package caches {#shared-caches}

Agents of one workstation share its package caches (NuGet, npm, pnpm, pip, Gradle, Maven, Go), kept in the runner's data folder, so each package is downloaded once.

Packages already restored in your own NuGet folder are reused too, read-only. Because the agents run as the same computer user, one agent could in principle leave a modified package for another; delete the `cache` folder in the runner's data folder to start clean. .NET projects build and test inside the sandbox; if a sandbox error persists after a retry, ask the DevOps engineer to build outside it.

## Agent toolchains {#toolchains}

Agents use the tools found under your home (several .NET SDKs, Node, Go, Python, Java) and any the DevOps engineer registers.

The Computers page lists them; you can remove a registered one. A tool you want agents to have, such as .NET 10, is installed by asking DevOps.

## Windows {#windows}

**Default: WSL2** (recommended). Install the runner inside a WSL2 Ubuntu distribution and follow the Linux instructions. The installer turns on WSL2 for you; you just follow the steps. Windows may ask to restart, possibly more than once, and you run the command again if the installer does not open by itself. WSL2 needs virtualization turned on in the BIOS/UEFI: see [Installer troubleshooting](/help/install-troubleshooting#windows-virtualization). Agents run sandboxed inside WSL2 just like on Linux.

**With the Guildwise app** (no terminal). Windows asks for permission once, only to turn on one Windows feature, and needs at most one restart; after the restart and sign-in, setup opens again by itself and carries on. The runner gets its own Linux (guildwise-runner) with its user created for you, so there is no Ubuntu user name or password to choose. WSL that is already on the PC is reused, with no permission and no restart, and your own distributions are left alone. Before changing anything the app checks two things: administrator rights (without them it shows three ways forward, see [administrator rights](/help/install-troubleshooting#administrator-rights)) and virtualization (when it is off, it shows the steps for your PC's model and sends them to your phone, see [virtualization is off](/help/install-troubleshooting#windows-virtualization)). The terminal installer below keeps working as before.

**Office work only** (when the Linux feature cannot run). A Windows PC with no administrator rights, or with virtualization switched off, can still run business agents on an AI API key, with no access to files or tools and no shell. It cannot take code projects, repositories or code roles; Guildwise explains what is needed instead. The Computers page marks it **Office work only**. Run setup again once the Linux feature works and the same workstation becomes a full one. See [Office work only](/help/install-troubleshooting#office-work-only).

**Native Windows** (not recommended) cannot sandbox agents. Agents run without an OS sandbox and could read your SSH keys. The workstation shows an amber warning that cannot be dismissed. If you must run natively, set `"sandbox": "best_effort"` in the runner config.

For vault SSH keys on Windows, ensure git can find them (OpenSSH or PuTTY with Pageant).

## Git hosts {#git-hosts}

Each repository of a project has a git host: GitHub, GitLab, Bitbucket Cloud, Azure DevOps, or a plain git server.

For pull requests, the repository list and creating new repositories, the workstation must be **connected** to that host. Your login or token stays on the workstation; Guildwise HQ only learns whether it works.

Open **Settings, Code hosting**: each computer shows GitHub, GitLab, Bitbucket, Azure DevOps and SSH as Connected, Not connected or Needs attention (for example a refused token, with the HTTP status and the likely missing scope). That is the one place to connect, change and disconnect them; the computer card on the **Computers** page shows a short status with a link there. **Connect** also shows the one command to run in a terminal on that computer:

- `guildwise-runner git-connect github` opens a browser to sign in (GitHub CLI).
- `guildwise-runner git-connect gitlab` signs in with the GitLab CLI or asks for a personal access token.
- `guildwise-runner git-connect bitbucket-cloud` asks for your Atlassian e-mail and an API token (old app passwords no longer work).
- `guildwise-runner git-connect azure-devops` uses a **Microsoft Entra service principal** if the workstation has one (the best way for a team; see below), or your Azure sign-in (`az login`). As a fallback, add `--organization <name>` to paste a personal access token. Use a token for one organization: global tokens stop working on 1 December 2026.
- Add `--ssh` to any of them to use an SSH key instead of a token (see below).

Then click **Check again**.

**Connect GitHub without a terminal.** For GitHub, **Connect** opens **Connect GitHub** on the card instead. The workstation starts GitHub's own sign-in tool and the card shows **YOUR CODE** with **Copy** and **Open GitHub**. Approve the code on GitHub (it names the tool "GitHub CLI") and the card turns to **GitHub is connected** without a reload. If it does not finish, the card says why (the code ran out, GitHub was not authorized, cancelled, the sign-in tool is not on the workstation yet, or GitHub could not be reached) and offers a retry. The installer puts that tool (a pinned `gh`, checked against its digest) in the runner's own folder, not on your PATH, with its own settings, so a `gh` you installed yourself and its login are never touched. A runner installed earlier gets it when it starts or when you choose **Connect GitHub**. The access stays on the workstation; Guildwise only relays the code and the state.

Once connected, **Manage** next to GitHub shows:

- **Where may the team work?** **Only repositories Guildwise creates** (the default), **Repositories I choose** (pick them from your GitHub repositories) or **All my repositories**. The workstation refuses a create, clone, fetch or push outside it before anything reaches GitHub, also when an agent runs `git push` or `gh repo clone`, with a message that names the repository and the limit. GitHub itself does not enforce this limit.
- **Create new repositories in**: your account or one of your organizations. New repositories go there unless a request names another owner inside the limit.
- **Commits appear as**: filled from your GitHub profile (the *noreply* address when your e-mail is private), only when no commit identity is set anywhere.
- **Disconnect**: signs the workstation's own GitHub tool out. Clones stay, the limit goes back to the default and the default owner is cleared; a later clone or push says GitHub is not connected. `guildwise-runner doctor` shows a **github** line with the reason when it is not signed in.

The terminal way (`guildwise-runner git-connect github`) keeps working.

The DevOps engineer can walk you through any of these in a chat (**Ask DevOps** on the workstation). It can start a browser sign-in for you and show you the web address and code to enter; it never asks for or types a token. When a token is needed it tells you to run the command above yourself or to use the **Connect** helper.

**SSH instead of an API token.** If you already have SSH keys, you do not need a token for clone, fetch and push. On the workstation card, click **SSH** next to the git host (for GitHub it is **SSH (advanced)**):

1. Choose the **default for new clones**: API token / CLI login, or SSH key.
2. Choose the key: **a key made by the runner** (click **Save and create key**; the public key appears with the place to add it: GitHub *Settings, SSH and GPG keys*, GitLab *User settings, SSH keys*, Bitbucket *Personal settings, SSH keys*, Azure DevOps *User settings, SSH public keys*; **Add the key on ...** copies the key and opens the host's add-key page where it has one), **a key file I already have** (its full path on the workstation; it is not copied), or **my ssh-agent**.
3. Click **Check SSH**. Optionally paste a repository address to test with the real thing. You get one state: *SSH works*, *The host refused the key* (add the public key on the host), *Host key changed*, *Host not reachable* (a firewall may block port 22), *No key yet* or *ssh is not installed*.

In a terminal, the same is `guildwise-runner git-connect github --ssh` (add `--key-file <path>` or `--agent`; `--check` tests it). A repository can use the other method: the owner picks **Access** under the repository in the project settings, and the workstation switches that clone between https and ssh by itself. The private key never leaves the workstation and agents never read it.

**Jira.** The computer card has a **Jira** line: *Connected as ...*, *Not connected* or *Refused*. Agents use it to read the files attached to a Jira ticket through your workstation (see [Intake and outbox](/help/intake-and-outbox#jira-attachments)). To connect, run `guildwise-runner jira-connect` in a terminal on that workstation: it asks for your Jira address, e-mail and an API token, checks them with Jira and saves them on that computer (`secrets/jira.json`, readable by you only); the page only learns the state.

SSH only covers git itself. Pull requests, branch rules and the repository list still need the token or CLI login: with SSH only, finishing a card pushes the branch and you or the manager open the pull request by hand, and Project settings says so under the repository.

**Azure DevOps: use a Microsoft Entra service principal.** Personal access tokens that are not limited to one organization stop working on 1 December 2026, so for Azure DevOps use a service principal (an app identity in Microsoft Entra) or workload identity:

1. In Microsoft Entra register an application and create a client secret (or a federated credential for workload identity).
2. In Azure DevOps, under Organization settings, Users, add the application with Basic access, and give it Contributor on the project's repositories.
3. On the workstation set `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` for the runner (with workload identity, `AZURE_FEDERATED_TOKEN_FILE` instead of the secret), and optionally `AZURE_DEVOPS_ORGANIZATION`.
4. Restart the runner and click **Check again**: Azure DevOps shows Connected.

A personal access token for one organization and `az login` (also `az login --service-principal`) keep working as fallbacks.

A **plain git** server needs no connection, but no pull request is opened: the branch is pushed and the desk tells you to open the request yourself. If a project's main or working branch is protected on the host, finished work arrives as a pull request instead of being pushed directly (see [Testing and finalization](/help/testing-and-finalization#finalization)).

## Keep the code on this computer {#local-code}

You do not need a GitHub account to start.

When you create a code project and no git host is connected, **Code lives in** offers **Keep it on {computer} for now**. Your computer makes a git repository for the project and keeps it in a private folder of the runner; the team works on it exactly as it would on a hosted repository, and no terminal step is needed.

What it limits:

- One computer holds the code. Agents hired on other computers do not get this project's cards.
- There are no pull requests. Finished work is merged after review and test, and the project shows "Pull requests are not available until you connect a git host" where a pull request would be.
- Uninstalling the runner removes its private copy, but the clone in your repository folder still holds every commit.

To connect GitHub later, open the project's repositories and press **Connect GitHub**. If GitHub is not connected on that computer yet, you are sent to Settings, Code hosting to sign in; sign in on the computer that holds the code. Then:

1. The runner creates an empty private repository under your default owner, which counts as one Guildwise created, so **Only repositories Guildwise creates** allows it.
2. It pushes every branch and every tag, including the branches of cards that are still open. Nothing is forced.
3. When the host has exactly what the computer has, the project switches to the GitHub repository. Cards that were waiting pause while this happens and carry on afterwards; nobody has to create them again.

If something fails, for example a repository of that name already has commits, the project stays on this computer with all its history, shows the reason the host gave and offers **Try again**.

## Runner updates {#runner-updates}

The runner on a workstation keeps itself up to date.

A few minutes after it starts, and then once a day, it asks the server which runner version is current. When a newer one exists it downloads it, checks that the file is intact, and waits until no agent is working on that workstation before it restarts into the new version. It never cuts a running job short. If the workstation stays busy for a very long time (about six hours) it updates anyway.

The runner version is shown under the workstation's name. When there is something to know, a small label appears next to it:

- **Update to 0.2.0 pending**: downloaded, waiting for the agents to finish.
- **Updating**: restarting into the new version (a few seconds).
- **Update failed**: it could not install the new version (the tip on the label says why). It keeps running the old one and tries again at the next daily check.
- **Update rolled back**: the new version did not connect within a few minutes, so the runner went back to the previous version by itself. It will not try that version again on this machine.
- **Updates paused**: the platform administrator paused automatic updates. Runners stay on their version until they resume.
- **Updates by hand**: this runner was started by hand and not by the installer's service, so it cannot restart itself. Run the install command again to update it.

Every update is checked before it is installed: the runner verifies the signature on the release and never installs, or rolls back to, a version below its floor (the lowest version Guildwise 1.10.0 accepts). On a self-hosted server with **Only signed runners** off, runners from before 1.10.0 keep working and, with automatic updates on, move to the runner that ships with Guildwise 1.10.0 by themselves, normally within about a day. The new runner then starts in "setup pending": sandboxed card shifts keep running, but DevOps, deploys and other steps outside the sandbox wait until you run `guildwise-runner setup` once on that machine (see [Setting local permissions](#local-permissions)). With **Only signed runners** on, an old runner cannot update itself; it must be reinstalled (see [Reinstalling a runner](#reinstall)).

The Guildwise app does not update the runner; the runner updates itself. You do not need to do anything else. Running the install command again still upgrades a runner at any time. To switch automatic updates off on one computer, set `AOM_RUNNER_AUTO_UPDATE=0` for the runner.

**Check for updates.** Next to the runner version on the workstation card, **Check for updates** asks the runner to run its update check now instead of waiting for its timer. The usual rules still apply: it downloads and checks the new version, and waits until no agent is working before it restarts. The runner's answer appears beside the button. The button is disabled when the workstation is offline, or when its runner is too old to report updates.

## Works for {#works-for}

A workstation works only for the organizations you own when you pair it.

To let it work for another organization, switch that organization on under **Works for** on the Computers page, or tick it when you accept an invitation (on by default for an organization you create, off when you join as a member). Hiring an agent onto your own workstation switches serving on for that organization. Moving an agent onto someone else's workstation, and the automatic DevOps hire, need that person's consent. Switching an organization off marks its agents there as needing a new home and retires its DevOps engineer; it is refused while a shift of that organization runs there.

## Reinstalling a runner {#reinstall}

Reinstalling means running the **Add a workstation** command from your own server again.

The installer starts with **Looking for an older runner**: it finds an old install, stops it and quarantines it (a single archive under `~/.guildwise-quarantine/<time>/`, with a `MANIFEST.txt`; use `--legacy remove` to delete instead). Nothing of the old install is read or reused: no token, key, sudo password, policy or clone. Delete the quarantine after you have looked at it. If sudo was ever granted to the old runner, change that user's password, because the old sealed password may be known. A sealed sudo password of a 1.10.0 test install is deleted without being read.

When it is required:

- **Only signed runners** is on: a runner that is unsigned or older than 1.10.0 is unlinked and its card shows **Reinstall required** with a button that opens **Add a workstation**. It cannot be paired again in place.
- A self-hosted server with the setting off needs nothing. Old runners keep working and update by themselves.
- After a failed first start, run the install command again (see [Troubleshooting](/help/troubleshooting#reinstall-needed)).

## Setting local permissions {#local-permissions}

**In the Guildwise app, one choice.** Setup in the app asks one question, **Choose how careful to be**, with two buttons: **Balanced** and **Strict**. Neither is selected for you, and you cannot continue until you click one. **Balanced** is what the terminal calls Standard: agents may install tools from a trusted list and run tests in containers, and anything that reaches outside the private space asks you first. **Strict** asks first for every tool install and every network destination. There is no sentence to type. **See the 12 settings behind this choice** lists the twelve lines below for each choice without changing anything. After setup, change the choice or any of the twelve settings in Settings, Computers, or on the Approvals page of the computer. Both ask for the **approval passkey** of that computer, so someone who only has your signed-in browser cannot loosen them. Without a passkey, run `guildwise-runner setup` in a terminal on that computer.

**In Settings, Computers.** Each of your own computers shows **Careful by default** with its choice (for example "Balanced · 12 settings") and a **Safety settings** button (the Computers page has the same **Safety settings** fold). It opens both choices and the twelve settings as the computer last reported them; neither choice is pressed for you, and **Now** marks the current one. Docker, video transcripts and the browser for end-to-end tests change only in the terminal. Pick a choice or change a setting, then click **Ask for the passkey on** *your computer* (a computer without an approval passkey shows the terminal command instead). Nothing changes yet: the computer holds the request as **Change the safety settings** on its [Approvals page](#approvals-page), where you approve it with a touch of its approval passkey (or run `guildwise-runner approve <id>` in its terminal). The sheet says **Waiting for your approval passkey on** *your computer* while it waits, and **Changed on** *your computer* once it is applied. If the passkey was refused, nobody touched it in time, the settings changed in the meantime or the computer was offline, it says **Nothing changed.** with the reason. One request waits at a time.

At the end of the installer, `guildwise-runner setup` shows **one screen** with every choice, named in plain words, with the safe answer already filled in. Press **Enter** to accept, or type the number of a line (like `1a`) to change it. You can run setup again at any time (it refuses to run as root). Your answers stay on the machine and never come from the server. `--yes` alone picks the safe answers.

1. **DevOps helpers** (agents that install tools and run commands here), one line per organization. Starts at No.
2. **When the website asks a helper**: Ask me first (safe), or start without asking.
3. **Docker**: its own private Docker (safe), none, or the computer's Docker (full control: type `root-equivalent`).
4. **Publishing your apps**: Ask me first, or never.
5. **Install scripts** of each code project. Starts at No.
6. **Video transcripts**: yt-dlp in the runner's own folder (Yes). Later: `guildwise-runner extras install yt-dlp`.
7. **DevOps helpers may install tools**: mirrors the website's "Install packages and tools" switch.
8. **DevOps may download the tools projects need** without asking (checksum-checked, runner's own folder). Yes where never chosen.
9. **Tidy the code folders every day** as a fixed routine without asking. Yes where never chosen.
10. **The most DevOps may get from a click on the website**: 10a Docker (Yes), 10b internet for test containers (No). Extra folders: on the Approvals page only (none).
11. **Browser for end-to-end tests**: Playwright Chromium, about 100 MB, downloaded now into the runner's shared browser cache and checked against a pinned checksum, so the first tester shift does not wait for it (No). It shows **Installed** when it is already there. If Chromium's system libraries are missing, setup says so once with the command for the machine owner and still finishes; it installs no system packages. Later: the environment check installs it when a project needs it (Check again), or run `guildwise-runner setup --with-playwright-browser`.

Lines 1 and 5 are left out when the server offers nothing. Line 11 appears only where this runner version has a checksum-pinned browser for your platform. You can change all of this later on the [Approvals page of the computer](#approvals-page) with the approval passkey of that computer, except Docker, which needs a terminal. Scripted installs use `--devops-orgs`, `--devops-requests ask|auto`, `--allow-scripts`, `--with-ytdlp` or `--no-ytdlp`, `--with-playwright-browser` or `--no-playwright-browser`, `--tool-install on|off`, `--hygiene run|ask`, `--ceiling-docker on|off`, `--container-egress on|off`.

The rest of what setup settles:

- **Runner user**: a dedicated `guildwise-runner` user (Linux, macOS) or a dedicated WSL distribution (Windows), or your own user.
- **Own clones**: the runner works only in its own clones under its home folder, never in your folders. You get its work through git.
- **DevOps organizations**: which organizations the DevOps engineer may serve. Each starts as No; the server's list is only a suggestion.
- **Docker**: by default the runner gets its own rootless Docker (one per runner, never shared). If Docker is already installed and not rootless, the installer says "Docker detected, not running in rootless mode" and lets you choose: a separate rootless Docker for the runner (recommended), or the installed Docker, which gives the runner root-equivalent power, so you type `root-equivalent` (or pass `--docker host --accept-root-equivalent`). A rootless Docker of another user that is already running can be shared after you type `shared-daemon` (or pass `--docker shared --docker-socket <path> --accept-shared-daemon`); runners that share a daemon can each control the other's containers. On a Mac the installer uses Docker Desktop, after a warning that containers can read and write the folders Docker Desktop shares (by default all of /Users). If Docker Desktop is missing, the installer asks once: install it now (the installer shows the link at https://www.docker.com/products/docker-desktop/ and checks again when you press Enter), or go on without Docker (Enter, the default; `--docker none` skips the question). To add Docker later on a Mac installed without it, install and start Docker Desktop, then copy a new macOS command from the Add a workstation page and add `-s -- --docker host --accept-root-equivalent` after `bash`, so that it reads `curl -fsSL '<url>' | bash -s -- --docker host --accept-root-equivalent`. The computer keeps its workstation, and setup shows the folder-sharing warning again. On Windows the runner has its own engine inside its WSL distribution.
- **No sudo**: the runner never gets sudo. The installer asks for your password once and does all root work in that one go: it installs a baseline (build tools, git, curl, unzip, the libraries headless Chromium and Playwright need, fonts, the rootless Docker prerequisites), creates the runner user and sets up Docker. Use `--skip-baseline` if you manage packages yourself. The DevOps engineer installs stack tools (Node, Python, .NET, Java, Go, Rust, Android SDK, ...) only in the runner's own home, each checked against the vendor's checksum. Other system packages are your job: the runner tells you the exact command.
- **GitHub is optional**: nothing in the installer or setup asks for GitHub. Repositories and setup can come through Guildwise. The installer does put GitHub's command-line tool in the runner's own folder (not on your PATH; a failure there is only a warning), so you can later connect GitHub from the web page (see [Git hosts](#git-hosts)).
- **Deploy approvals**: the default for new deploy scripts.

Steps that need root are printed as `sudo /usr/local/lib/guildwise/guildwise-admin ...`. `guildwise-admin` is owned by root, installed from the verified package, and the runner can never change it. For an offline install, download the package, verify it yourself and run the installer with `--from-file`. Otherwise the installer script comes from your server and you trust it the first time. The macOS dedicated user and the Windows distribution are not yet tested on hardware.

## Browser for end-to-end tests {#e2e-browser}

Setup line 11 (opt-in) pre-installs Playwright Chromium for E2E tests.

The installer can download the browser end-to-end tests use (Playwright Chromium, about 100 MB) while it sets up the computer: it is line 11 on the screen of choices, No unless you choose it (or pass `--with-playwright-browser`). On yes it goes into the runner's shared browser cache, checked against a pinned checksum, the same way the development environment check installs it, so the first tester shift does not wait and a later Check again downloads nothing. If Chromium's system libraries are missing, setup shows one message with the install command for the machine owner and still finishes; Guildwise installs no system packages. With No, the environment check installs the browser when a project needs it. The line appears only where this runner version has a pinned browser for your platform.

## The runner command {#runner-command}

Each runner on a computer has its own short command: `guildwise-runner` for the single runner, `guildwise-runner-<name>` for a named runner (for example `guildwise-runner-uat`).

The installer places it in `/usr/local/bin`, owned by root, on Linux and macOS. It runs the runner as its own user and gives nobody new rights. Type it as yourself, for example `guildwise-runner-uat approvals passkey add`.

A computer the installer has not updated yet has no short command. There, use the full form with the runner user and its home: `sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner <command>` on Linux, `sudo -u guildwise-runner -H /var/guildwise-runner/.local/bin/guildwise-runner <command>` on macOS (for a named runner, `guildwise-runner-<name>` as the user and in the home folder). Do not type `sudo -u <runner user> -H guildwise-runner …`: sudo does not find the program by that name. Run the installer again to add the short command.

Settings › Computers and the Approvals page of each computer show the exact command of that computer and runner. The commands in this help use the short form of the single runner.

## Approvals on the workstation {#approvals}

The commands below use the short command; see [The runner command](#runner-command) for a named runner or a computer not updated yet.

The runner no longer believes everything the server sends. Some things are held until you say yes on the machine, in a terminal:

- `guildwise-runner pending` lists held items.
- `guildwise-runner approve <id>` approves one (add `--pin` to pin it). `guildwise-runner deny <id>` refuses it.

Held: new deploy scripts (unless a pin matches the exact script, environment, folder and target), recipe writes, vault setup, secret and provider-key reseals, installs that need extra paths, release signing, and every DevOps task not started on that machine. **Deploy pins** bind a deploy script to its exact command; `guildwise-runner deploy pin-commit` also binds an unattended redeploy to one commit, because otherwise it builds whatever is on the branch.

**Install scripts per repository.** Only package installs known to run no project code run by themselves (npm, pnpm, Yarn, Composer with scripts off, `go mod download`, `cargo fetch`). Others (Bundler, `dotnet restore`, Gradle, Maven, pip) need `guildwise-runner repo allow-scripts` for that repository on this machine.

The workstation page shows what is waiting: setup pending, a start-up refusal with its fix, held items. Held items also show on your [Desk](/help/desk#workstation-holds), as a number on the **Workstations** link and on the workstation's row, and on the card that waits.

**Copy-paste commands.** Each held item shows one plain sentence, the exact command in a grey box and a **Copy** button. Copy it, paste it in a terminal on the workstation and press Enter; the terminal shows what will run and asks again. The website never approves for you. A Guildwise command always starts with `sudo -u guildwise-runner` or with the runner's own path (ending in `guildwise-runner`). If a command looks different, do not paste it.

### Approvals on this computer {#approvals-page}

Each workstation runs a small private page, **Approvals on this computer**, at an address starting with `127.0.0.1` (always "this very computer"). It opens only on that computer. The installer opens it at the end; the **Open Approvals on this computer** link on the Computers page does too.

- **Pair the browser once.** At the end of the install the installer opens this page and pairs it for you: the page shows a short check text, and the installer asks "Pair the browser that shows ...?". If both show the same text, type `yes` in the installer. You type nothing on the page. Opened the page yourself? Click **Pair this browser**: it shows a code, large, with its own **Copy** button; type it where the installer asks for it. With no installer open, use the command under **No installer open?** (like `guildwise-runner approvals pair K7M2-Q9`): paste it in a terminal on that computer, check the fingerprint matches, and type `yes`. Pasting the whole command where a code is asked works too. The code works for 10 minutes. `guildwise-runner approvals devices` lists paired browsers; `approvals forget <fingerprint>` removes one.
- **The top bar** names the instance and the server. It is yellow-orange for any instance other than prod, so a test window is never mistaken for the real one.
- **The page** shows this computer's status, **Waiting for your yes** (one item at a time, with full detail; no approve-all), **What this computer allows** (tick boxes, including tool downloads and the daily tidy-up), **The most DevOps may get** (the limit a click on the website can give DevOps: Docker, test-container internet, extra folders checked by their real location) and **Changed only in a terminal** (Docker mode, signing keys and the like, each with its command).
- **The safety settings** under What this computer allows (the helpers, website tasks, tool downloads, the tidy-up, install scripts, publishing, The most DevOps may get, and **Careful by default** with **Switch to Balanced** or **Switch to Strict**) and a waiting **Change the safety settings** ask for a touch of this computer's approval passkey. A browser paired with a code is asked to sign in with the passkey first; without one, change them with `guildwise-runner setup`.
- **An item that changed** while you read it is not approved: the page says "This item changed; look again".
- **"Needs a change on your computer"** on the Desk links to **The most DevOps may get**; the link fills in nothing.
- If another program uses the page's port, the Desk says so. Run `guildwise-runner approvals port <new number>` and pair again.

## Passkey approvals {#passkeys}

On the computer itself, the **approval passkey** created during setup in the Guildwise app (Windows Hello, Touch ID or a security key) signs you in to **Approvals on this computer** at `http://localhost:<port>` and approves or refuses each held item with one touch. It stays on that computer. Pairing a browser with a terminal command is the alternative and keeps working. The rest of this section is about approving from the Desk with a passkey from the website.

The **Approvals** button on a workstation card opens the approvals page. **Waiting for your yes** lists held items. **Approve with passkey** appears only for routine items: a redeploy at a new commit, a recipe change, internet for test services, an environment check that only installs checksum-verified tools or script-free dependencies, and a group made only of these. It is on the Desk item of the hold too. Everything else shows the `guildwise-runner approve <id>` command. Grants, DevOps, install scripts, folder writes and CEO turns always need the machine. A **Change the safety settings** request can only be denied from the Desk: approve it on the computer with its approval passkey.

1. Under **Passkeys**, type a name and click **Add a passkey** (**Confirm it's you** is asked).
2. On the machine run `guildwise-runner passkey trust`. The page names the start of the credential id. The passkey is then trusted for that workstation only.
3. To remove one, use the browser if it is not yet trusted. A trusted one stays until `guildwise-runner passkey remove` on the machine.

Each passkey approval is bound to that workstation and that exact request. Before the passkey prompt, a dialog shows what runs (every step of a group) and a **Request code**; the workstation's own Approvals page shows the same code beside the item, so you can compare. The runner refuses, and keeps the item waiting, if the approval was made for another workstation, the request changed after it was shown, it was already used, it expired, or the passkey is not trusted on that workstation.

**Deny** is also on the Desk item of a request and refuses it on the workstation (runner 1.10.2 or newer). Passkeys work only on the server's public https address. The server never approves anything: the runner verifies each passkey itself.

## Signed runners {#signed-runners}

A signed runner release carries a signature (minisign) over its manifest, and the runner checks it before every update.

The server's own check at pairing cannot prove what code runs on a remote machine, so the runner's check is the real protection.

- **Official key**: Guildwise Cloud and the official image use the key published by the project.
- **Your own key**: a self-hosted server can sign its own runner release and trust only that key (`AOM_RUNNER_RELEASE_PUBKEY`). This is optional. See [Open source and self-hosting](/help/open-source-and-self-hosting#security-settings).
- **Setting**: **Platform > Security > Security settings > Only signed runners**. Off by default on self-hosted servers; locked on in Guildwise Cloud. Turning it on unlinks unsigned workstations, which then show **Reinstall required**.
- **Start-up refusal**: when the server says signed runners are required, or when setup asks for it, the runner refuses to start (exit code 78, shown on the workstation page) if its user is root-equivalent (root, passwordless sudo, the docker group, the socket of another Docker daemon it can write) or its files are writable by others. Its own rootless Docker never counts, and a shared rootless daemon you accepted at install only shows a warning. Fix it and start again; see [Troubleshooting](/help/troubleshooting#exit-78). With the setting off, a self-updated runner only warns.
- To sign a release for one deploy environment, see [Signing the runner per environment](/help/phases#runner-signing).

## Run every agent on one backend {#model-override}

Under **Workstations → Model providers**, the workstation's owner can turn on **Run every agent on this workstation on one backend and model** and pick a backend that is set up there (a gateway, Bedrock or Vertex AI) and a model. While it is on, every shift on that workstation runs on that backend and model, including the CEO's and the DevOps engineer's. The CEO runs restricted there (full power needs Claude Code on a Claude model). DevOps follows the switch on a gateway, on Bedrock or on Vertex AI for its requests only (its chats, release prep and scans are refused there); see [DevOps](/help/devops-and-hygiene). Nothing falls back to Claude. The workstation card and each of its agents show a **Workstation override** badge. A card raised to another model still runs on that model when this workstation can run it (for example Opus with a working Claude sign-in); otherwise the switch wins, so a team with no Claude account never asks for a Claude sign-in. Each agent's own model is never changed: **Turn off** gives every agent its own model back on its next shift. A chat on its default model follows the switch too; a model picked for one message or for the conversation counts like a raised card. A workstation counts as having no Claude account when the runner finds no Claude credential there (no sign-in in `~/.claude`, no token or API key, no `apiKeyHelper`); Claude then shows as **not signed in**.

**A team with no Claude account.** In the installer, answer **2** (another provider with an API key) or **3** (a model server on this computer or your network, such as llama-server, Ollama, vLLM or LM Studio; key optional) to **Which AI should your agents use?**. The installer registers it and turns the switch on, and no Claude sign-in is asked. Claude stays the default; unattended installs use `GUILDWISE_AI=gateway` with `GUILDWISE_GATEWAY_URL`, `GUILDWISE_GATEWAY_MODEL` and, if needed, `GUILDWISE_GATEWAY_TOKEN`. Later, a workstation with no Claude account shows **Use another provider** under **Settings, AI accounts**, in that computer's **Model keys**: enter the URL (without `/v1`, for example `http://localhost:8080`), the key if any and the model, and one click stores it and turns the switch on. While the switch is on, the "sign in to Claude" notice is not raised for that workstation.

## Unpairing {#unpairing}

If a workstation goes away (you sold the computer, decommissioned a server), go to **Workstations** and click **Unpair** on its card, then confirm.

Its runner token stops working and the runner shuts down, cards claimed there go back to the queue, and its agents stay on it until you retire it or move them. To use the machine again, pair it with a new code.

Unpairing does not remove Guildwise from the computer: see [Uninstalling](#uninstalling).

## Uninstalling {#uninstalling}

Unpairing or retiring a computer here does not remove Guildwise from it. One command on the computer removes the runner and everything it owns: its own user and home folder, its service, its private Docker, its certificate copy, its group and its root-owned tools. **Settings > Computers** shows the command for each of your computers under **Remove Guildwise from this computer**, with a **Copy** button.

Run the line for your system on the computer:

- **Linux, macOS**: `sudo /usr/local/lib/guildwise/guildwise-admin uninstall`
- **Named runner** (installed with `--instance uat`): `sudo /usr/local/lib/guildwise/uat/guildwise-admin --instance uat uninstall`
- **Runner that works as you** (installed with `--runner-user current`): `sudo /usr/local/lib/guildwise/guildwise-admin uninstall --user <your user name>`
- **Windows** (in PowerShell, as the Windows user who set up Guildwise): `wsl -d guildwise-runner -u root -- /usr/local/lib/guildwise/guildwise-admin uninstall`

- **It asks first.** It lists what it will remove and what stays, then asks you to type `UNINSTALL`. Add `--dry-run` to only see the list; nothing changes.
- **Work that exists only on this computer.** It names agents working now, commits that are not pushed and unsaved files in the runner's clones, and stops unless you also type `LOSE WORK`. Push or finish that work first.
- **What stays.** Homebrew, Node, git, Docker Desktop, Claude Code and your other programs, and your own folders. Another named runner on the computer and the tools it still needs are not touched. For a runner that works as your own user, only its own files and service go; you and your home folder stay. If you installed it with a different data folder, add `--data-dir <that folder>`.
- **Only an administrator can start it.** On Linux and macOS it needs your administrator password; agents and the runner's own user cannot run it.
- **Interrupted?** Run it again: it finishes what was left. Afterwards you can install again on the same computer, also with the same instance name ([Reinstalling a runner](#reinstall)).

**Then retire the computer here.** The command stops Guildwise and forgets the pairing on the computer, but it cannot tell Guildwise, also when the server could not be reached. It prints which computer to retire. Go to **Workstations** and click **Retire** on that computer ([Retiring a workstation](#retiring)), so its agents and cards move on.

**Windows: more steps.** When the command has finished:

- Remove the runner's own Linux with `wsl --unregister guildwise-runner`. This deletes everything still inside it; your own Linux distributions are never touched. If you set Guildwise up with the terminal installer, it ran inside your Ubuntu: skip this step, Ubuntu stays, without Guildwise.
- Delete the task that kept it running: `Unregister-ScheduledTask -TaskName "Guildwise HQ runner" -Confirm:$false`, or delete **Guildwise HQ runner** in Task Scheduler.
- If nothing else needs it, remove the line `vmIdleTimeout=-1` from `%USERPROFILE%\.wslconfig`.

### Removing the Guildwise app {#uninstall-app}

Removing the app does not remove Guildwise from the computer: run the command above first.

- **macOS**: Quit Guildwise from the menu bar, then drag **Guildwise** from **Applications** to the Bin. If it is still listed under System Settings > General > Login Items, remove it there.
- **Windows**: Quit Guildwise from the system tray, then open **Settings > Apps > Installed apps** (Apps & features), find **Guildwise** and choose **Uninstall**.
- **Linux**: Quit Guildwise from the tray, then run `sudo apt remove guildwise` (the .deb, Ubuntu and Debian) or `sudo dnf remove guildwise` (the .rpm, Fedora). Delete `~/.config/autostart/guildwise.desktop` so it no longer starts at login.

On Windows without WSL, only the app is removed this way.

## Retiring a workstation {#retiring}

Owners and Admins can click **Retire** on a workstation's card to hand its agents over before it goes.

Choose **Move its agents to another workstation** (pick the new one in the list) or **Mark its agents as needing a new home** (they show the Re-home action on the Agents page). Retiring also unpairs the computer, retires its DevOps engineer, and sends cards whose work lived there back to start from the base branch. It is refused while one of its agents is in a shift; the dialog names them, and you can check again when they finish. A workstation you already unpaired that still holds agents is listed under **Removed workstations with agents**: use **Hand over agents** there.
