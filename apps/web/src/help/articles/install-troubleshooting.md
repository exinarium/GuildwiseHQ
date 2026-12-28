---
title: Installing a workstation: if something goes wrong
summary: Installer troubleshooting: expired links, restart, permissions, git version, sandbox.
keywords: [install, troubleshooting, error, fix, workstation, virtualization, BIOS]
order: 19
---

The installer is safe to run again at any time: it carries on where it stopped, repairs what is broken and keeps what works. Start with the step it stopped at (the last line marked with [x]), then look for it below.

## It says the link has expired or the pairing code was refused {#link-expired}

For safety the command works for 30 minutes and its pairing code can be used once. Open Settings > Computers, click Add a computer and copy the new command. Only the newest command works: starting the wizard again cancels the earlier one.

## This page keeps saying "Waiting for you to run the command" {#waiting-for-command}

The installer has not reported in yet. Check that you ran the command on the computer that will host your agents, and that it can open this site in a browser (a company firewall or VPN may block it). If the installer printed an error, the line starting with [x] says what to fix.

## Windows asked me to restart {#windows-restart}

**With the Guildwise app:** Windows asks for permission once, only to turn on one Windows feature, and needs at most one restart.

The app says "Windows needs one restart to finish this." Save your work, then choose **Restart now**, or **Later** to restart when it suits you (the tray icon reminds you). After the restart, sign in as usual: setup opens again by itself and carries on, with no second question and no second restart. It never asks for an Ubuntu user name or password. If Windows still has not finished turning on the Linux feature after the restart, setup stops and says so; nothing is asked again. If you waited more than 30 minutes since the download, get a new link from the Add a workstation page. On a PC where WSL is already set up, the app reuses it: no permission, no restart, and your own Linux distributions are left alone.

**With the terminal installer:** say yes. Turning on WSL2 (Linux inside Windows) can need more than one restart (up to two for WSL2 and one more for Ubuntu). After each restart, sign in as usual: the installer opens again by itself, and Windows may ask you to allow it. If it does not come back, run the command again. If WSL2 is still not ready after that, it stops and names what is still off: turn on virtualization in the BIOS/UEFI of the PC (see [virtualization is off](#windows-virtualization)), or run `wsl --install` in PowerShell, then run the command again.

## It says virtualization is off in the BIOS/UEFI (Windows) {#windows-virtualization}

WSL2 runs Ubuntu in a small virtual machine, so the PC must have virtualization turned on in its firmware.

The Guildwise app checks this before it changes anything and shows "A setting inside this PC is switched off." with the steps for your PC's maker and model (general steps when the model is not recognised). When you started from the download link, the same steps are also e-mailed to you and sent to your phone, so you can read them while the PC restarts; setup carries on by itself when Windows starts again. Choose **I switched it on, check again** when you are back. The terminal installer stops at step 2 and says so when it is off. Open the BIOS/UEFI settings while the PC starts (often F2, F10, F12 or Del), or in Windows go to Settings > System > Recovery > Advanced start-up > UEFI firmware settings. Turn on **Intel VT-x** / **Virtualization Technology**, or **AMD SVM** / **AMD-V**, save, restart and run the installer command again. If the setting is on and it still stops, run `bcdedit /set hypervisorlaunchtype auto` in an administrator PowerShell and restart. On a virtual machine, turn on nested virtualization in its host. A PC with no such setting may have a processor that cannot run WSL2. If you cannot turn it on, the PC can still do [office work only](#office-work-only).

## Ubuntu asks me for a user name and password (Windows) {#ubuntu-user}

That is the Linux inside your PC, not your Windows login. Choose any name and a password you will remember: the installer asks for it again when it adds tools. Nothing shows on screen while you type a password; that is normal.

## It says systemd is not running {#systemd}

The runner starts by itself from a systemd service. On Windows the installer switches systemd on in Ubuntu (it writes systemd=true to /etc/wsl.conf); if you see this message, run wsl --shutdown in PowerShell and run the install command again. On a server or container without systemd the runner is started in the background only and will not come back after a restart.

## It says I need administrator rights {#administrator-rights}

Installing git, bubblewrap and socat uses your administrator (sudo) password once. Ask whoever manages your computer to install them, or to add you to the sudoers, and run the command again. On a Windows PC where you cannot get administrator rights at all, the PC can still do [office work only](#office-work-only).

On Windows, the Guildwise app checks your rights before it changes anything. Without them it shows "This PC is managed by someone else." and three ways forward: **Ask my IT person** (copies a short note saying exactly what gets switched on), **Use another computer or a server**, or **Start with office work only**. Nothing is changed on the PC. With an administrator at hand, choose **Try again as administrator**: setup needs an administrator once, to turn on one Windows feature, and after that nothing runs as administrator.

## Office work only (Windows without the Linux feature) {#office-work-only}

Some Windows PCs cannot run the Linux feature (WSL2): you have no administrator rights to turn it on, or virtualization is switched off and cannot be switched on. Such a PC can still be a workstation that does **office work only**:

- **What it does:** business agents (front desk, follow-up, billing and the other business roles) that write, research and answer. They think with an AI API key, pay per use, from any provider.
- **What it cannot do:** agents there have no access to files or tools on the PC and no shell. No coding tool (Claude Code, Codex, Gemini CLI) and no sandbox runs there. Code projects, repositories and code roles are not available on it: when you try, Guildwise explains what is needed instead of failing, and no code card is ever sent to it. Integrations that need tools (mail and others) do not run there either.
- **Your key stays on the PC.** The runner stores it on the PC only. Guildwise never receives or stores it and never calls a model for your organization.
- On the **Workstations** page the PC shows **Office work only**, with the reason and a link to the fix.

**How to choose it:** the Windows installer checks the PC before it asks for administrator rights. When the Linux feature cannot run, it does not stop: it lists numbered choices (ask your IT person, use another computer or a server, or check again), with **Start with office work only** last. Nothing is chosen for you; type the number. The Add a workstation page shows the same choices and the reason while it waits. Office work only installs a runner for your Windows user only (no administrator rights, no WSL), starts it when you sign in, and opens a page on this PC where you paste your AI API key. If the page says the key was refused, paste another and try again; no agent is made until a key works. Then the Add a workstation page offers **Meet your office agent**. If the option says it is not available, this server's runner release cannot install office work only yet: ask your administrator to update it.

**Moving to full setup later:** get administrator rights, or turn virtualization on in the BIOS/UEFI (see [virtualization is off](#windows-virtualization)), then run setup again on the same PC. When it finishes, the same workstation is no longer office only, and it gets its DevOps engineer. The API key stays in the old office runner: add it again under **Settings, AI accounts**, **Model keys** if you want it.

## git is too old {#git-too-old}

The runner needs git 2.40 or newer.

The installer upgrades it on Ubuntu (from the official git PPA) and on Debian (it builds a recent git into your home folder, which takes a few minutes). On other systems install a newer git yourself and run the command again.

## The health check "sandbox" is not "enforced" {#sandbox}

Agents (all except the DevOps engineer) run inside a sandbox so they cannot read your SSH keys or other projects. On Linux and WSL2 it needs bubblewrap and socat; on Ubuntu 24.04 and newer an AppArmor setting can block bubblewrap (the Claude Code sandboxing documentation shows the one-line fix). macOS needs nothing. Until it says enforced, agents are not scheduled on that workstation.

## Which Claude sign-in should I choose? {#claude-sign-in-choice}

A Claude subscription (Pro, Max, Team or Enterprise): you sign in with your Claude account in a browser and the agents' work counts against your plan, with no per-use bill. An Anthropic API key: you pay for exactly what the agents use. Use whatever your organization gave you. You can also choose later and run claude on that computer when you are ready; the "claude" health check shows the state.

## Docker or yt-dlp show a warning {#optional-tools}

Both are optional. Docker is only needed if your testers run containers; yt-dlp lets agents read video transcripts. For yt-dlp, run `guildwise-runner extras install yt-dlp` on the workstation (the installer's line 6 does the same). For Docker, run `guildwise-runner setup` again and change line 3, or ignore the warning.

## The Approvals page says it is not signed in, or asks me to pair {#approvals-pair}

This browser is not signed in to this runner, was forgotten, or the page moved to a new port.

**With your approval passkey (the usual way).** If the Guildwise app on that computer created an approval passkey during setup, open the page at `http://localhost:<port>` (the same number as in the `127.0.0.1` address) and click **Sign in with your approval passkey**. Windows Hello, Touch ID or your security key asks once to sign in, and once more for each approval. If there is no passkey yet, run `guildwise-runner approvals passkey add` on that computer (or use **Create your approval passkey** in the Guildwise app) and open the link it prints. A page opened at `127.0.0.1` cannot use a passkey: use the `localhost` address.

**Or pair this browser.** When the installer opened the page, compare the check text on the page with the one in the installer and type `yes` there. Otherwise click **Pair this browser**: type the large code where the installer asks for it, or, with no installer open, copy the command under **No installer open?**, paste it in a terminal on that computer and type `yes`. This always works, also without the app and without a passkey.

## The command asks for a password {#command-password}

`sudo` asks for your own password on that computer, the one you use to sign in to it. Nothing shows while you type. It is not a Guildwise password.

## The Approvals link does not open on Windows {#approvals-windows}

The link opens only in a browser on the same computer as the runner, and on Windows the runner lives inside WSL. Use the copy-paste commands from the Computers page instead.

## Approvals page could not start: another program uses port N {#approvals-port}

Stop the other program, or run `guildwise-runner approvals port <new number>` on that computer and pair the browser again.

Moving the page also forgets the approval passkey: create it again with `guildwise-runner approvals passkey add`. The copy-paste commands keep working meanwhile.

## I still need help {#still-need-help}

If the workstation is already paired, **Ask DevOps** on it can often fix the problem for you. Otherwise use [Contact us](/help/writing-to-us#contact-us) and say which system you use and which step stopped. The form attaches the details we need. For a server or Codespace, see [Cloud workstations](/help/cloud-workstations).
