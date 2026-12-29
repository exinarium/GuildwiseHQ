---
title: Troubleshooting
summary: Day-to-day problems: offline computers, missing handoffs, vault conflicts, mismatched agents, waiting projects and cloud computers.
keywords: [troubleshooting, problem, workstation, agent, vault, conflict, fix]
order: 23
---

Here are solutions to common day-to-day problems in Guildwise HQ.

## A computer shows "Offline" {#workstation-disconnected}

A computer you just linked shows **Being set up** until the setup on it has finished and the Guildwise app has connected for the first time; that is not Offline. If it still shows after 30 minutes, run the setup command on that computer again.

The Guildwise app process stopped or the connection timed out. On that computer, check the state:

```
guildwise-runner status               # shows process state and connection
guildwise-runner doctor               # checks node, git, claude, docker, server connectivity
```

The guided setup runs the Guildwise app as a service. Restart it with the command that fits how it is installed (the health page shows the one for that computer when it is known):

- **The usual install** (the Guildwise app has its own user): on Linux `sudo systemctl restart guildwise-runner`, on a Mac `sudo launchctl kickstart -k system/com.guildwisehq.runner`. A named install adds its name: `guildwise-runner-<name>` on Linux, `system/com.guildwisehq.runner.<name>` on a Mac.
- **Installed in your own account** (older installs, or `--runner-user current`): on Linux `systemctl --user restart aom-runner`, on a Mac `launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner`.
- **Windows**: sign in to the PC again; the Guildwise app starts with it.

If you run the Guildwise app by hand, `guildwise-runner start` runs it in the foreground. The log is in `~/.aom-runner/logs/runner.log`.

## An agent finished but I do not see a handoff {#no-handoff}

The shift may have run past its time limit (an hour by default; the server stops it) or the Guildwise app crashed. Check:

- **Board**: the card should be back in its queue with the last handoff attached.
- **Computers**: is the Guildwise app connected?
- **Logs**: check `~/.aom-runner/logs/shifts/<shiftId>.jsonl` to see what happened.

## "The Guildwise app is running: stop it first" {#rotate-token}

When rotating the Guildwise app's token to refresh the connection:

1. Stop the Guildwise app: on the usual Linux install `sudo systemctl stop guildwise-runner` (`systemctl --user stop aom-runner` if it runs in your own account), or press Ctrl+C if you run it in a terminal.
2. Rotate the token: `guildwise-runner rotate-token`.
3. Start it again: `sudo systemctl start guildwise-runner` (`systemctl --user start aom-runner` in your own account, or `guildwise-runner start`).

## Vault sync is paused with a conflict {#vault-conflict}

Vault sync stops if a local change conflicts with a remote change. Open **Vaults** in the sidebar, find the vault (it shows **Sync paused: conflict** and the conflicting files), and resolve it:

1. Fix the conflicting file(s) in the clone on your computer (in Obsidian, VS Code, or your text editor) and commit.
2. Click **I resolved it, resume**.
3. Sync restarts.

This usually happens when you and an agent edit the same file at the same time. Merge the changes.

## Card does not match available agents {#card-no-match}

The repository must be listed under the computer, and the agent must have the role and computer assigned. Check:

- **Computers**: open the computer on the Computers page and see if the repository is listed under **Repositories**.
- **Team**: go to the agent's card and check its computer, role, seniority and allowed projects (**Projects**).

The warning icon on the card says which of these it is (see [Board and cards](/help/board-and-cards#why-a-card-does-not-move)). If you just added a repository folder to the Guildwise app, it is re-scanned when the Guildwise app connects and every 10 minutes.

## Every card of a project is waiting {#toolchain-waiting}

Before agents build on a computer, its DevOps engineer installs the tools and packages the project needs. Until that is done, every agent card of the project waits and says why. Open **Project settings, Development environment** to see what is missing and press **Fix** next to a missing tool to send the DevOps engineer to fix it (then the check runs again by itself), press **Check again** after fixing it yourself, or look on your desk for a notice that needs your help (for example a right you did not tick). See [New repositories and the toolchain](/help/devops-and-hygiene#setup).

## A cloud computer needs attention {#cloud-attention}

A Codespace that cannot start (credits or spending limit used up on GitHub) shows **Needs attention** and leaves a notice on your desk. Fix it on GitHub and press **Wake**. See [Cloud computers](/help/cloud-workstations#codespaces).

## Cards wait in Design with no architect hired {#design-no-architect}

A project has **Investigate & design before build** turned on in the **Architect** settings, but you haven't hired an architect yet. Cards move into the **Design** stage and wait because nobody can claim it.

To fix it:

1. Go to **Team** and hire an **Architect** (senior only).
2. Or, turn off **Investigate & design before build** in the project's **Architect** settings if you don't need design for now. You can turn it back on anytime.

See [The architect](/help/architect).

## Main branch merge was skipped or conflicted {#merge-main-skipped-conflicted}

When your repository has a main branch and a different working branch, the Guildwise app tries to merge the latest main into the working branch before a card's work starts (on by default).

In the project's **Architect** settings, **Merge the latest main branch first** controls this.

**Skipped** appears on the card when the architect role is not hired (the merge happens before the card's first work, so there is nobody to resolve a conflict). Answer the question on your desk to set the branch or hire an architect.

**Conflicted** means the merge went into the card branch instead (the working branch is protected or moved before the Guildwise app could finish). The architect resolves the conflict by editing the conflicted files, then `aom git merge-main` or let the Guildwise app finish the merge when the shift ends. On a card without an architect the conflict is left unresolved and the desk asks you what to do.

If the merge conflicts in files the architect may not change (outside its write scope), the Guildwise app undoes the merge and the card goes ahead on its branch as it is; the merge is tried again at the next architect shift.

See [The architect > Merge the latest main branch first](/help/architect#merge-main).

## A workflow variant is waiting for approval {#variant-awaiting-approval}

You submitted a project variant (custom steps added to Code or another workflow for one project) and it is waiting on your desk.

To approve and use it:

1. Open the **Desk** and find the item about the variant.
2. Review the variant and decide: **Approve** to let new cards use it (running cards keep the version they started on), or **Reject** to discard it.
3. Once approved, go to **Project settings, Workflows** and you will see the new version listed as pending. Enable it if it is not marked as primary.

See [Workflows of a project](/help/projects#workflows) and [Organization chart and design](/help/org-chart-and-design#variants).

## An agent says the work is out of scope {#out-of-scope}

The agent reported work outside the scope of its role. Check:

- **Shift log**: look in `~/.aom-runner/logs/shifts/<shiftId>.jsonl` to see what the agent tried to do.
- **Card thread**: read the card's comments to see what went wrong.
- **Fix it**: adjust the card spec or agent skills and try again.

## Git host says "Token refused" {#token-refused}

**Settings, Code hosting** shows **Needs attention** for a git host where you expected to be connected.

On **Settings, Code hosting**, open the host's row to see the HTTP status and the likely missing scope. Run the connect command shown in the **Connect** helper, usually with different credentials or a token with broader permissions. For Bitbucket, the documented token needs **repository** and **pull request** read/write scopes; if you only have the repository scope, git access still works but pull requests are unavailable.

## SSH says "refused the key", "host key changed" or "not reachable" {#ssh-problems}

On **Settings, Code hosting**, open the computer's **SSH** row and press **Check SSH**. The state tells you what to do:

- **The host refused the key**: the public key is not on your account at the host. Copy the public key shown there and add it (GitHub *Settings, SSH and GPG keys*; GitLab *User settings, SSH keys*; Bitbucket *Personal settings, SSH keys*; Azure DevOps *User settings, SSH public keys*), then check again. With a key file of your own, make sure the path is the private key and that it has no passphrase (the Guildwise app cannot type one; use **my ssh-agent** for a protected key).
- **No key yet**: the key file does not exist on the computer. Click **Save and create key**, or fix the path.
- **Host key changed**: the host identified itself differently than the first time. If you did not expect that (a new server, a re-installed host), stop. Otherwise remove the host's line from `secrets/known_hosts` in the Guildwise app's data folder and check again.
- **Host not reachable**: port 22 may be blocked by a firewall or a VPN. Test from a terminal on the computer with `ssh -T git@github.com`.
- **ssh is not installed**: install the OpenSSH client on the computer.

If SSH works but pull requests are not opened, that is expected: pull requests need the API token or CLI login (**Connect**). The branch is pushed and the manager opens the pull request.

## Guildwise app update rolled back {#update-rolled-back}

The Guildwise app tried to update to a new version but rolled back automatically because the new version did not connect within a few minutes. The label on the Guildwise app shows **Update rolled back**.

This usually means the new version has a bug or incompatibility with your machine's setup. Check the Guildwise app log (`~/.aom-runner/logs/runner.log`) for errors, then contact support with the log. The Guildwise app keeps running on the old version and will not try that version again on this machine.

## Working branch could not be created or pushed {#working-branch-push-failed}

A card shows **Last attempt failed: working branch 'X' could not be created or pushed** or names a reason like "protected repository".

The working branch is where finished card work is combined after review and test (see [Projects](/help/projects#reference-repos) and [Testing and finalization](/help/testing-and-finalization#finalization)). If it does not exist, Guildwise tries to create it from the main branch and push it. If the push is refused (a protected repository, no access, or an uncommitted conflict), a question waits on your desk: **Which branch is the working branch of `<repository>`?**

To fix it:

1. **On the Computers page**, open the computer and look under **Repositories** for the problematic repository.
2. If the error says the branch is protected, go to **Project settings > Repositories** and read the error under the repository. You may need to change **How finished work lands** to **Pull request** if the branch rules block direct commits.
3. If the error says no access, check the repository's **Access** setting: it must be the computer's default or an SSH key / API token the Guildwise app can use.
4. Answer the question on your desk to set which branch to use going forward. The card will then retry.

See [DevOps and repository hygiene](/help/devops-and-hygiene#working-branch) for more detail.

## An agent says it cannot read a repository {#reference-repositories-needed}

In a chat or on a card, the agent says it cannot find or read a code repository (for example to compare two or look up how something is used elsewhere).

Agents can only read the folder they are working on (their card's branch) and, in a chat about a project, the project's own repositories. To let agents read other code, the project owner adds **Reference repositories** in the project settings so they can compare or look things up. Every repository you do not pick stays blocked, along with everything else on the computer.

To fix it:

1. Open **Projects** and click the gear on the project.
2. Go to **Reference repos**.
3. Under **Add a reference repository** pick the repository the agent needs (the repositories of other projects, listed under **Projects**, or any repository cloned on a computer, listed under **On <computer>**).
4. Click **Add**.

Secret files like `.env` and keys stay blocked even in reference repositories. Agents are told which folders they can read, so they may ask you to add a repository instead of searching for a setting. See [Projects](/help/projects#reference-repos) for the full explanation.

## A project says "Paused until ..." {#usage-limit}

The Claude subscription behind the project reached its session or weekly **usage limit**.

Nothing is broken: cards wait in their queue without penalty and work continues by itself when the limit resets (shown on the board and the project page, in your time zone). You also get one notice on the **Desk**, which closes by itself. To avoid waiting, use another computer or a different Claude plan.

## The Guildwise app will not start (exit 78) {#exit-78}

The Guildwise app refused to start (exit code 78); the computer page shows why.

The Guildwise app refuses to run when its user is root-equivalent (root, passwordless sudo, the docker group or a writable Docker socket) or when its files can be written by other users. This is checked when setup asked for it or when the server requires signed Guildwise apps.

Fix it as the page says, usually by running `guildwise-runner setup` again as a normal user and choosing the Guildwise app's own user, then start the Guildwise app. See [Setting local permissions](/help/workstations-and-installer#local-permissions) and [Signed releases](/help/workstations-and-installer#signed-runners). Files writable by others can never be accepted. On a self-hosted server with **Only a signed Guildwise app** off, a self-updated Guildwise app only warns.

## "Reinstall required" {#reinstall-needed}

The server has **Only a signed Guildwise app** on, and this computer's Guildwise app is unsigned or older than Guildwise 1.10.0.

Its computer was unlinked. You may also see:

- **403 `signed_runner_required`** when pairing: the pairing code is not used up. Reinstall instead.
- **410 `reinstall_required`** from an old Guildwise app asking for an update: older versions of the Guildwise app can never update into 1.10.0 on such a server.

Click **Reinstall required** on the computer card (it opens **Add a computer**) and run the new command on the machine. Setup quarantines the old install first. See [Reinstalling the Guildwise app](/help/workstations-and-installer#reinstall).

If the first start after installing failed, fix what setup log says and run the same command again; it is safe to repeat. A Guildwise app that was cleanly stopped by the server does not restart by itself.

## "Too many attempts" {#too-many-attempts}

Your account or address is locked after wrong answers (429 `too_many_attempts`).

Wait for the time shown, or finish a password reset with a code, which clears the lock. A browser you used to sign in within 30 days still works. See [Account security](/help/account-security#lockout).

## "Set up two-factor login to continue" {#two-factor-setup-required}

The server requires two-factor login (403 `two_factor_setup_required`) and your account has none.

Set it up on the **Secure your account** page. See [Require two-factor login](/help/account-security#enforcement).

## "Confirm it's you" keeps appearing {#step-up-required}

A sensitive action needs a fresh confirmation (`step_up_required`).

Enter your authenticator code (or recovery code, or your password if you have no two-factor login) and the action repeats by itself. 5 wrong answers end the session. See [Confirm it's you](/help/account-security#confirm).

## "member_has_other_access" {#member-other-access}

The member also has access in another organization, so you cannot reset them (409 `member_has_other_access`).

Use **Email a reset link**. See [Organizations and roles](/help/organizations-and-roles#members-and-invitations).

## A deploy says "runner_signature_required" {#runner-signature-required}

The deploy target needs a Guildwise app signed with its key (409 `runner_signature_required`).

Sign it on the release screen: see [Signing the Guildwise app per environment](/help/phases#runner-signing).
