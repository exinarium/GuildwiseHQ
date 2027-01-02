# Apple builds on a Mac

The Guildwise app can build and test iPhone and Watch apps on a Mac, on simulators only. The work is done by a hidden
build user that `apple setup` makes, so a build never runs as you and never sees your files. The design is in
`docs/investigations/APP-21-apple-builds-1-a-mac-builds-and-tests-iphone-and-w.md`; the report it follows is
`docs/investigations/APP-7-file-exactly-one-card-owner-card-294-in-project-ap.md`.

Everything here works on macOS only. On any other system every `apple` command says so and changes nothing.

## Commands

| Command | What it does |
| --- | --- |
| `guildwise-runner apple setup` | Asks for the administrator password once. Makes the hidden build user (no admin rights), installs the broker where only an administrator can change it, writes one sudo line and the mark. Lists home folders that others can open and closes them only if you answer yes. |
| `guildwise-runner apple check` | Says whether everything setup made is there and right. Changes nothing. |
| `guildwise-runner apple run <folder> --commit <commit> --kind build\|phone\|watch` | Builds or tests one commit. The source is made from the commit by git; the working folder is never read. |
| `guildwise-runner apple stop` | Ends every run at once, resets the build user and refuses new runs. Needs no network. |
| `guildwise-runner apple start` | Allows runs again after a stop. |
| `guildwise-runner apple remove` | Asks for the administrator password once and takes away everything setup made, and nothing else. |

Apple builds need the root-owned tools of the Guildwise app (`guildwise-admin`). After an update, run the setup of the
Guildwise app on the Mac once more, then `guildwise-runner apple setup`.

### Other users on the same Mac

Other tools or people may already build on this Mac as another user. Setup, run, stop, reset and remove never use,
change, reset or remove a user they did not make. Ending processes and resetting a home folder are done only for the
build user that setup made, checked by its user id and by the mark only an administrator can write, right before every
such action. If either check fails, nothing is done.

## The recipe

The recipe is a JSON file inside the commit (default `.guildwise/apple-recipe.json`). Unknown keys, paths that leave the
allowed places (`..`, absolute paths, odd characters), a bad kind or a missing kind are refused before anything runs.

```json
{
  "version": 1,
  "projectPath": "ios",
  "container": { "project": "Game.xcodeproj" },
  "kinds": {
    "build": { "targets": [{ "scheme": "Game", "platform": "iOS" }] },
    "phone": { "scheme": "Game", "device": "iPhone 17" },
    "watch": { "scheme": "GameWatch", "device": "Apple Watch Series 11 (46mm)", "pairWith": "phone" }
  }
}
```

A tablet kind and a package step are reserved for later versions: they are refused now, and adding them later needs no
change of this format or of the disk layout.

## What every run does

- Only `build-for-testing` and `test-without-building`, only simulators, signing always forced off.
- Limits on every run: 30 minutes wall time (5-60), one run at a time, at most 5 waiting, 40 runs a day, source at most
  200 MB, at least 30 GB of free disk, at most 20 GB written, at most 2000 processes, 3600 CPU seconds, lowered priority.
  Set them at setup with `--wall-minutes`, `--runs-per-day`, `--waiting`, `--disk-floor-gb`, `--run-write-gb`.
- After every run, whatever the outcome (passed, failed, timeout, stop, crash), the build user is reset: its processes
  ended, simulators erased, its home restored from a clean template. Before removing, the reset unlocks files and
  opens read-only folders of the home (`chflags -R -P nouchg`, `chmod -R -P u+rwX`). It never follows a link: a link
  where `Library`, `Library/Developer` or `Library/Developer/CoreSimulator` should be is removed itself, and what it
  points to is left alone.
- A build step that prints a very long log runs to its end; its output goes to a file in the run folder (so it counts
  for the write limit) and only the first 20 MB of it is kept.
- The result folder holds `result.json` (counts, steps, failures, state), `log.txt` (errors first) and `shots/` with
  checked pictures. What the broker writes is never trusted: links are never followed, files that are not what they
  say (a false picture) are dropped, oversize files are cut, paths outside the folder are refused.

## The Seatbelt profile

The profile is in `apps/runner/src/box/macos-apple-profile.ts`, with a test of its exact text. It is the loose profile:
`(allow default)` with denials on top, because a tight profile that still lets simulators start is not proven.

It holds, for `xcodebuild`, build scripts, package plugins and test runners started directly:

- no reading of homes under `/Users`, other volumes, the Guildwise folders or the Guildwise app's home;
- no writing outside the build user's home, its temp folders and the devices; no LaunchAgents;
- no keychain service and no real-device services;
- no network beyond this Mac.

It does **not** hold:

- Processes launchd starts for the build (the simulator service, the simulated app and its helpers) are outside it. The
  app inside the simulator **can reach the network**.
- Everything it does not name is allowed (`allow default`), including reading world-readable system files.
- Servers that other users run on this Mac's loopback are reachable.
- It does not make results honest: the build writes its own counts and pictures. A pass shows no mistake was found, not
  that the code is safe.

## Steps for a test on a real Mac

For the owner side. It does not hold up anything else. Use a Mac with Apple silicon, Xcode opened once, and iPhone and
Watch simulators installed, plus a repository with a recipe as above.

0. **Update the tools.** Run the setup of the Guildwise app again. *You see:* the root-owned tools installed.
1. **Another user first.** Use a standard user that other tools build with, or make one. Note `id -u <name>` and start
   `sudo -u <name> sleep 3600 &`. *You see:* the process in `ps -U <name>`.
2. **Setup.** `guildwise-runner apple setup`. *You see:* one password question; lines for the build user `_gwapple1`, the
   broker and the sudo line; "signing identities the build user can reach: 0"; a list of open home folders and a
   question. Answer `n`. *You see:* "Nothing was changed"; `ls -ld /Users/*` is unchanged.
3. **Check.** `guildwise-runner apple check`. *You see:* every line "ok", with "simulator service: own". **If it says
   "other" or "none", stop and report it:** simulators do not start when the build user is reached through sudo on this
   Mac. (A standard user without a login window was measured to start simulators when reached over SSH; through sudo it
   is not proven. The one place to change how the broker is started is `brokerArgv` in `apps/runner/src/apple/commands.ts`
   plus the sudo line in `guildwise-admin`.)
4. **A build run.** `guildwise-runner apple run <folder> --commit <commit> --kind build`. *You see:* "passed" and a result
   folder with `result.json` and `log.txt`, no `shots`.
5. **A phone run.** `... --kind phone`. *You see:* counts, and pictures in `shots/` that open in Preview.
6. **A watch run.** `... --kind watch`. *You see:* counts for the watch scheme.
7. **Network off.** Commit a build script that fetches a web address, run `--kind build`. *You see:* the build fails on
   the network, the log says so near the top.
8. **Stop halfway.** Start a phone run; in a second terminal run `guildwise-runner apple stop`. *You see:* the run ends
   within seconds as "stopped"; `ps -U _gwapple1` shows nothing (also the helper processes CoreSimulatorService,
   cfprefsd and others, which stay alive with parent 1 after a run and are ended by user id); a new run is refused.
9. **Start.** `guildwise-runner apple start`, then a build run. *You see:* it runs.
10. **Reset.** After any run: `sudo ls -la /Library/GuildwiseApple/people/1/home`. *You see:* only `Library` and `runs`
    (empty), no `LaunchAgents`.
11. **The other user is left alone.** *You see:* the process from step 1 still running, its home unchanged, the same
    user id.
12. **Remove.** `guildwise-runner apple remove`. *You see:* one password question; `dscl . -read /Users/_gwapple1` fails;
    `/Library/GuildwiseApple` and `/etc/sudoers.d/guildwise_apple_1` are gone; the other user and its process remain.
13. **A user setup did not make.** Make a standard user called `_gwapple1` by hand, run `guildwise-runner apple setup`.
    *You see:* a message that the user was not made by setup and is left alone. Delete that user by hand.

## What was not tested on a Mac

Every real macOS call: `dscl`, `dseditgroup`, `dsmemberutil`, `sudo` and the sudo line, `visudo`, `pgrep`, `pkill`,
`sandbox-exec` and the profile, `nice`, `ulimit`, `tar`, `simctl`, `xcodebuild`, `xcresulttool`, `security`, `chflags`,
`chmod`, `du`; the watcher that checks the write limit every 30 seconds during a long step; the simulator service under `sudo`; the network denial; the reset on a real home; the timing of stop; and all of the steps
above. The tests run on Linux with a fake of the small macOS interface (`apps/runner/test/apple/fake-mac.ts`).
