---
title: Security and safety settings
summary: Security since 1.10.0: the server security settings, the upgrade, sign-in locks, Confirm it's you, email recovery, what platform administrators cannot do, and the safety choices and approvals on a workstation.
keywords: [security, safety, 1.10.0, upgrade, sign-in lock, confirm it's you, recovery, platform administrator, signed runners, approvals, passkey, balanced, strict]
order: 5
---

## Server security settings {#settings}

Two server settings, "Only signed runners" and "Require two-factor login", are off by default on self-hosted installs and locked on in Guildwise Cloud. A platform administrator changes them on Platform > Security > Security settings.

## Upgrading to 1.10.0 {#upgrade}

Upgrading a self-hosted install to 1.10.0 locks nobody out with the defaults. Old runners keep working and update themselves, normally within about a day. It is announced as a breaking change for self-hosted installs.

## Guildwise Cloud sign-up {#cloud-sign-up}

Every Guildwise Cloud sign-up sets up two-factor login before anything else.

## Sign-in lock {#sign-in-lock}

5 wrong answers on an account pause sign-in for 15 minutes, doubling up to 60. A browser that signed in within 30 days still works. Resetting a password on a two-factor account needs a code or a recovery code.

## Confirm it's you {#confirm}

Sensitive actions ask "Confirm it's you" (an authenticator or recovery code, or the password without two-factor login); the answer counts for 10 minutes.

## Lost authenticator and recovery codes {#lost-codes}

Recovery is by email with a 24 hour wait, which the user can stop (a normal sign-in or the cancel link); the Owners of the user's organizations are mailed. Platform administrators cannot reset other users' two-factor login.

## What platform administrators cannot see {#platform-admins}

Platform administrators cannot read an organization's projects, cards, workstations, secrets or vaults.

## Choices at the end of the installer {#installer-choices}

The installer ends with one screen of choices, named after your organizations and projects, with the safe answer filled in: DevOps helpers outside the safety box, whether website tasks ask first, Docker, publishing, install scripts, yt-dlp video transcripts. Enter accepts them.

## Approvals on this computer {#approvals-page}

Each workstation has a private page, "Approvals on this computer", reachable only on that computer: it shows what the computer allows, lets the owner tick those choices and approve waiting items one at a time. A browser is paired once with a short code typed as a command on that computer.

## Waiting for a yes {#waiting}

Anything waiting for a yes shows one sentence, the exact command and a Copy button; the website itself never approves.

## Safety choice {#safety-choice}

Setup in the Guildwise app asks one question, "Choose how careful to be": Balanced (the terminal's Standard) or Strict. Neither is preselected, Continue waits for a click, and there is no sentence to type. "See the 12 settings behind this choice" shows what each sets.

## Changing the safety choice later {#change-choice}

Later changes of the choice or of the twelve settings (Settings, Computers, or the computer's Approvals page) need a touch of that computer's approval passkey, or guildwise-runner setup in its terminal.

## Runners decide locally {#runners}

A runner decides locally. Deploy scripts, DevOps work not started on the machine and install scripts need a yes on the workstation; the runner never has sudo.

## Passkey approvals {#passkeys}

Passkeys approve only routine items (redeploy, recipe change, test-services internet, a checksum-only environment check, or a group of these), each bound to that workstation and that exact request (same request code on the Desk and the machine).

## Signed runners {#signed-runners}

With "Only signed runners" on, older or unsigned runners are unlinked and must be reinstalled from the server's own installer. Signing is optional for self-hosters, who sign with their own key.
