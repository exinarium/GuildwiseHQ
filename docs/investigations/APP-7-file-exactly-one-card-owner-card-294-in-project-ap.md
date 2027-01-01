# Build and test iPhone, iPad and Watch apps on a Mac, asked for through the runner

Investigation and design proposal. Repository GuildwiseHQ (`apps/runner`, `apps/server`, `packages/shared`, a little of
`apps/web`). Nothing is built by this report. The first consumer is the companion app (`ios/` in the Guildwise Caller
repository). Android builds already run on Linux and are out of scope.

All computer names, people, hosts and addresses below are invented: the Mac is **studio-mac**, its owner is **Dana**, a second
person on the same Mac is **Lee**, the build users are `_gwapple1` and `_gwapple2`, and example addresses come from the
documentation range `192.0.2.0/24`.

## 0. Summary

| # | Question | Recommendation |
|---|---|---|
| 1 | Request path | One command, `aom apple run --kind build|phone|watch --commit <sha> [--wait <time>]`. The agent's own runner makes the source package from the commit (`git archive` from the object store, never from the worktree, never from the agent), sends it through the server to the Mac, and waits up to `--wait` in the same shift. Proof is a `test_suite_results` row (new kind `apple`) plus the log and screenshots as card attachments, written by the runners and server, never by the agent. |
| 2 | Topology | Build **(a) first: the Mac runs its own runner** and is a normal Guildwise computer. Pairing, online state, the Computers page, holds and the owner's stop switch then already exist. (b), a Mac reached over SSH from another computer, comes later as a second transport to the same broker on the Mac. |
| 3 | Capability routing | **It does not exist today** for machines. Cards carry `required_capabilities`, but they are matched against the AI runtime's skills (`shell`), not against what the computer can build. Proposal: the Mac announces `apple-runner:1` plus an `apple.report` (Xcode, simulators, disk, paused). The server chooses among the Macs the project may use, and the card shows the reason for any wait in plain words, reusing `ComputerWaitDto` / `COMPUTER_WAIT_STATES`. |
| 4 | Isolation on the Mac | **A separate non-admin build user, plus a Seatbelt profile around each run, plus a full reset after each run** (phase 1). A macOS virtual machine is an optional stronger mode later (at most 2 VMs per Mac under Apple's licence). Seatbelt alone is not enough: simulators run through launchd and CoreSimulator, which a tight profile cannot contain. |
| 5 | Sharing | Each person runs their own runner under their own macOS login and gets their own build user. One machine lock orders the runs: oldest first, alternating between people. Each person sees only their own runs and "N runs of someone else before yours". The Mac's owner stops everything with one switch (`guildwise-runner apple stop`, or the Computers page). |
| 6 | Stays with a person | Signing with a certificate, the Apple account, installing on a real phone or watch, TestFlight and the App Store. The build users hold no identity, no Apple account and no device pairing, and the broker forces signing off. With nothing to sign with, nothing can sign or publish. |
| 7 | Limits of proof | The build code runs as the user whose output becomes the report, so a pass proves "no mistake found", not "no bad intent". The reviewer still checks the build-time code in the diff (list in section 7), and every proof says so. |

The smallest useful first card (section 9, card 1) is a runner-only broker on the Mac that the owner can start by hand. It
replaces the gate outside the product with the same limits, and no server change is needed for it.

## 1. How an agent asks for a run (the request path)

### 1.1 What exists

- **The gate outside the product.** It works for one repository. It takes the source of one commit and runs one of three
  kinds on the Mac, under a separate user without admin rights: build, phone or watch. It returns a log, counts and
  screenshots. Limits: 30 minutes a run, one run at a time, 5 waiting, 40 a day, source at most 200 MB, log at most 200 KB,
  and screenshots must be real PNG files of at most 8 MB.
- **`ios/mac.sh` in the Guildwise Caller repository** is what that gate runs today, over SSH. It sends `ios/` as a tar
  stream and creates the simulators `Caller iPhone` and `Caller Watch` (paired) when they are missing. It builds with
  `xcodebuild ... CODE_SIGN_IDENTITY=- build-for-testing`, then runs `test-without-building` against `ios/mock.py`. It
  exports the attachments with `xcresulttool` and reads the counts from
  `xcresulttool get test-results summary`. The counts and screenshots there come from `xcresult`, a file written by the
  same user that ran the tests (this matters for section 7).
- **`ios/install.sh`** builds with the person's own team, with `-allowProvisioningUpdates` and
  `-allowProvisioningDeviceRegistration`, and installs on a real phone. It is for a person to run at the Mac and is out of
  scope (section 6).
- **In this repository**, the pieces to reuse are:
  - `aom test suite` → `test.suite` RPC → `TestSuiteReported` → `test_suite_results`
    (`apps/server/migrations/1910_test_suite_results.sql`; design in `docs/design/run-and-integration-tests.md` 4.6). It
    holds counts, status, commit and one attachment id per result.
  - card attachments (`apps/server/migrations/1780_card_attachments.sql`, with a one-time upload ticket per file).
  - the runner-command queue (`apps/server/src/runner-gateway/commands-queue.ts`, `enqueueRunnerCommand`).
  - the in-shift wait pattern (`aom repair status --wait`, `aom question --wait`).
  - `aom fetch-pinned`: the runner does outside the sandbox what the agent may not, and hands back only a checked result.

### 1.2 The command

```
aom apple run --kind build|phone|watch [--commit <sha>|HEAD] [--wait <minutes, default 10, at most 30>] [--json]
aom apple status [--run <id>] [--wait <minutes>] [--json]
aom apple cancel --run <id>
```

- `--commit` defaults to `HEAD` of the card worktree. The **runner**, not the agent, resolves it and checks it:
  1. It is a commit object in the card's repository.
  2. It is reachable from the card branch (`git merge-base --is-ancestor <sha> <card branch>`). The check runs with the
     runner's own git in the main clone, with `core.hooksPath=/dev/null`, and never trusts worktree config.
  3. The project has Apple runs switched on, with a recipe (1.4).
- The runner refuses any file argument. There is no `--package`, `--path` or `--recipe`. The agent chooses only the kind
  and the commit.
- Kinds are a fixed list in `packages/shared` (`APPLE_RUN_KINDS = ['build','phone','watch']`; `tablet` is a later
  addition, section 9). The recipe says which scheme and simulator each kind uses. The agent cannot change the recipe
  from the command line.
- One waiting or running run per card and kind. A second request for the same kind replaces the waiting one (newest
  commit wins), and a running one is never replaced.

### 1.3 The source package (made by the runner, never by the agent)

On the agent's computer, the runner:

1. Runs `git archive --format=tar <sha> [-- <recipe.projectPath>]` in the main clone, into the runner's own temp folder.
   The archive is made from the object store, so no file from the worktree, the agent's scratch folder or its temp
   folder can enter it.
2. Compares the file list with `git ls-tree -r --name-only <sha>`. Files that `.gitattributes export-ignore` left out are
   listed in the proof ("3 files in the commit were left out of the package by .gitattributes"). The reviewer looks at
   them (section 7).
3. Refuses symlinks that are absolute or leave the package, device files and names with `..`. It refuses the package
   when any file matches the runner's secret masks (`.env*`, `*.p12`, `*.mobileprovision`, `*.p8`, keys). These never
   belong in a commit that gets built.
4. Compresses with zstd and checks the size (limit 200 MB uncompressed by default, 8.1). It then records the
   **sha256** of the compressed package.
5. Uploads it to the server with a one-time upload ticket (the card-attachment pattern), in 8 MB chunks, to a new
   operational table `apple_run_chunks`. It is never an event and never in the event log. Chunks are deleted when the
   Mac confirms the download, or after 24 hours.

The server writes the run row (`apple_runs`, 1.6) and queues the runner command `apple.run` for the chosen Mac, with
`{runId, kind, recipe, sha256, size, commit, repoName}`. The Mac's runner downloads the chunks, checks the sha256 against
the command and gives the package to the broker (section 4) only when it matches. In topology (a), Git submodules and
Git LFS files are not in the package. The Caller app uses neither. A project that needs them gets a clear refusal until
a later card adds them.

### 1.4 The recipe (what each kind runs)

The Mac never runs a command that the agent wrote on the command line. What each kind runs comes from the project's
**Apple run settings**, which the project owner sets (Project settings > Run & test > Apple). They are stored on the
server and sent with the command:

```ts
AppleRecipe = {
  projectPath: 'ios',                                    // folder in the repository
  container: { project: 'Caller.xcodeproj' } | { workspace: string },
  kinds: {
    build: { schemes: ['Caller', 'CallerWatch'] },        // build-for-testing for each scheme
    phone: { scheme: 'Caller', device: 'iPhone 17', testPlan?: string, onlyTesting?: string[] },
    watch: { scheme: 'CallerWatch', device: 'Apple Watch Series 12 (46mm)', pairWith: 'phone' },
  },
  helper?: { cmd: ['python3', 'mock.py'], port: 8443 },  // started before tests, stopped after (mock.py today)
};
```

The broker turns this into fixed `xcodebuild` calls. The actions are `build-for-testing` and `test-without-building`, and
nothing else. The broker adds forced settings (section 6). The helper is agent-written code too. It runs inside the same
wall as the build (section 4) and is listed in section 7.

### 1.5 The answer: same shift when possible, else proof on the card

- `aom apple run` prints the queue position at once ("Run AR-7 queued on studio-mac, 1 run before it"). It then waits up
  to `--wait`: default 10 minutes, at most 30, because a run may take 30 minutes and a shift is at most 90. Keeping
  the wait short leaves room for the fix.
- When the run ends within the wait it prints the result (1.7), and the runner copies the screenshots (already checked,
  8.1) into the shift's scratch folder as `apple/AR-7/<name>.png`, so the agent can look at them.
- When the wait runs out it prints "Still running on studio-mac (about 8 minutes left). The result will be on the card;
  `aom apple status --run AR-7` shows it." The server posts the result to the card thread when it lands. The next shift
  of the card gets it in its brief ("Apple run AR-7 for commit abc1234: passed").
- The result is recorded by the server from what the **Mac's runner** reported. The agent cannot write or change it
  (`aom test suite` stays for the tester's own suites; an `apple:*` suite name is refused there).

### 1.6 Data

- `apple_runs` (operational, like `run_environments`): `id`, `ref` (AR-n per organization), `org_id`, `project_id`,
  `card_id`, `shift_id`, `agent_id`, `requested_on` (workstation), `mac_workstation_id`, `kind`, `commit`,
  `package_sha256`, `package_bytes`, `left_out_files jsonb`, `state`
  (`queued|sending|waiting_for_mac|running|passed|failed|build_failed|timeout|refused|cancelled|expired`), `queued_at`,
  `started_at`, `ended_at`, `reason`, `counts jsonb`, `log_attachment_id`, `shot_attachment_ids uuid[]`.
- Events (audience project): `AppleRunRequested`, `AppleRunEnded {runId, state, counts, commit, packageSha256}`. The end
  event feeds `test_suite_results` as `suite = 'apple:<kind>'`, `kind = 'apple'` (the CHECK gains `apple`), `commit`,
  `attachment_id` = the log. This puts the result in the card's test table next to the integration tests.
- Attachments: the log (`apple-AR-7.log`, at most 200 KB, the secrets the runner knows are removed) and each screenshot
  (`apple-AR-7-<name>.png`), with `source = 'apple-run'`.

### 1.7 Result format

Plain text (the default; `--json` gives the same fields):

```
Apple run AR-7 on studio-mac, commit abc1234, kind phone: FAILED (tests)
Built: Caller, CallerWatch (no signing)
Tests: 11 passed, 1 failed, 0 skipped, 6 min 40 s
  CallTests/testEndCall: XCTAssertEqual failed: ("Calling") is not equal to ("Ended")
Log: attachment apple-AR-7.log (38 KB, errors first)
Screenshots: 5 in apple/AR-7/ and on the card
Package: 4.2 MB, sha256 9f2c…, 0 files left out
This proves the build and tests ran for this commit; it does not prove the code is safe (see the card's review notes).
```

## 2. Topology: which Mac setup first

| | (a) The Mac runs its own runner (recommended first) | (b) The Mac is reached from another computer of the same owner (over SSH, like the gate) |
|---|---|---|
| Identity of the Mac | Paired like every computer (the owner's account), visible on the Computers page | Only a host name in a config on the other computer; the server does not know the Mac exists |
| Online, asleep, busy | The server knows from the connection (`runners.isOnline`); the runner can say "going to sleep" first (3.4) | Only "SSH failed"; asleep, off, wrong address and a broken key look the same |
| Keys | None extra; the runner's own pairing | A long-lived SSH key to the Mac's build user on the other computer, kept out of every agent's reach |
| Owner's stop switch | The Computers page and the Mac's own tray or terminal | Only on the Mac, by hand, or by removing the key |
| Sharing by two accounts (section 5) | Each person's runner is its own computer; the machine lock is local | The two other computers would each need a key and a shared lock on the Mac anyway |
| Package path | Agent's runner → server → Mac's runner | Agent's runner → SSH → Mac (no server hop) |
| Setup for the owner | Install the Guildwise app on the Mac, then one `apple setup` command (10.) | Make a user, authorise a key, set up the lock and limits by hand |
| What the product already has | Pairing, holds, `ComputerWaitDto`, Computers page, updates, the macOS Seatbelt profiles (`apps/runner/src/box/macos-profile.ts`) | Nothing. It would be new |

**Recommendation: (a) first.** Everything the design needs for the plain-words waits, the stop switch and sharing
already exists for a paired computer. (b) adds a key that the product must guard on a second machine, and it can never
say why the Mac does not answer. The Mac needs no AI sign-in and no agents; it only takes `apple.run` commands, so a
Mac that is not fast enough for agents is fine.

(b) stays useful for an owner who cannot install the Guildwise app on the Mac, for example a Mac managed by an employer.
To keep it cheap later, the **broker on the Mac is a separate program with a narrow input** (a run folder and a kind,
section 4.3). (a) calls it through `sudo -u`, and (b) would call the same program through SSH. Only the transport
differs, so none of the isolation work is done twice.

## 3. How a card finds a computer that can build for Apple

### 3.1 What the code does today (checked)

**No computer is chosen by what it can do.** In detail:

- `apps/server/src/dispatcher/candidates.ts:138`: `caps: c.required_capabilities <@ ${A.capabilities}`. The agent's
  capabilities are those of its **AI runtime** (`dispatcher.ts:265-271` takes `rt.capabilities` from
  `workstations.runtimes`; `queries/workability.ts:53` does the same). Runtimes report them in `hello` as
  `RuntimeInfoSchema.capabilities` (`packages/shared/src/protocol/runner.ts:292`), and the built-in workflows only ever ask
  for `shell` (`packages/shared/src/workflows/builtin/code.ts:116,308`). They describe the CLI, not the machine.
- `workstation_capabilities` holds the runner's **feature flags** (`runs:3`, the read-only design and design-review
  flags, `candidates.ts:163,333,344`). They gate protocol features, not tools.
- `workstations.platform` is stored from `hello.platform` (`apps/server/src/runner-gateway/handlers.ts:1509`) and used
  for display. No query selects on it.
- Toolchains are reported (`toolchains.report`, `protocol/runner.ts:2426`) for the DevOps agent and briefs. The
  dispatcher does not read them.
- `apps/runner/src/sandbox/*` builds the sandbox of the chosen computer. It never chooses a computer.
- `apps/server/src/commands/workstation-holds.ts` and `packages/shared/src/api/workstation-holds.ts` are about
  **approvals a computer holds** (`WorkstationHoldDto`, `WaitingOnWorkstation`). `ComputerWaitDto` with
  `COMPUTER_WAIT_STATES` (`sending`, `held`, `writing`, `not_connected`, `no_answer`, `refused`, `expired`) and
  `NO_ANSWER_AFTER_MS = 60_000` describes a command that waits on one **already known** computer, and
  `waitComputer()` (`workstation-holds.ts:560`) shows its name and online state only to its owner
  (`maySeeComputerHolds`). That is the right shape for the "waiting on the Mac" message, but it does not choose the Mac.
- Placement today is by project membership, repository clone, vault, worktree home and environment readiness
  (`eligibility()` in `candidates.ts`), plus the card's `home_workstation_id`.

### 3.2 Proposal

An Apple run is **not an agent shift**, so it does not go through the dispatcher. The agent keeps working on its own
(Linux) computer, and only the run goes to a Mac. This keeps the Mac out of agent placement and avoids a new
dispatcher clause.

1. **The Mac says what it can do.** A runner on `darwin` with the broker set up announces `apple-runner:1` in
   `hello.capabilities` (stored in `workstation_capabilities`). After `welcome`, and whenever something changes, it
   sends `apple.report`:
   `{xcode: '27.1', sdks: ['iphonesimulator27.1','watchsimulator27.1'], deviceTypes: [...], runtimes: [...],
   freeDiskGb, paused: boolean, stoppedByOwner: boolean, queue: {running, waiting}, limits: {...}, runsToday}`. It holds
   names and numbers only, never paths in a home folder. The server keeps the last report on the workstation row
   (`apple_report jsonb`).
2. **The project says which Macs it may use.** Project settings > Run & test > Apple: "Apple runs for this project run on
   [studio-mac ▾]". It lists the computers with `apple-runner:1` whose owner is an active member of the project, the same
   rule as the `scope` clause in `eligibility()`. The owner of a Mac can refuse a project on the Mac itself (5.3). More
   than one Mac may be ticked.
3. **Choice per run** (server, `apps/server/src/apple/route.ts`, new): from the ticked Macs, keep those that announce
   the SDK for the kind and are not stopped by their owner. Prefer online ones, then the shortest queue, then the Mac
   that built this card last (warm DerivedData is not reused across runs, but the simulators are already created). When
   none is online the run waits for the first ticked Mac that comes back. No run is ever sent to a Mac that does not
   report the kind's SDK.
4. **Later, if a whole stage must run on a Mac**, the same facts can feed a new eligibility clause
   (`appleOk: c.required_capabilities has 'apple-build' → the workstation announces 'apple-runner:1'`), reusing
   `required_capabilities` with a second, machine-level source. This is not needed for the first cards.

### 3.3 The wait shown in plain words

`apple_runs.state` maps onto the existing states, so the page component that shows `ComputerWaitDto` shows it without
new UI. The card page gets an "Apple runs" line, and the owner of the Mac also gets the computer's name and the Desk link
(the `maySeeComputerHolds` rule):

| Situation | State | What the card says (everyone) | Extra for the owner of the Mac |
|---|---|---|---|
| Sent, no answer yet | `sending` | "Sending the code to the Mac." | "… to studio-mac." |
| Mac not connected, it said it goes to sleep | `not_connected` + `reason: 'asleep'` | "Waiting for the Mac: it is asleep. The run starts by itself when it wakes." | "studio-mac went to sleep at 22:10. Wake it, or set it to stay awake on power (Computers > studio-mac > Apple builds)." |
| Mac not connected, no sleep notice | `not_connected` | "Waiting for the Mac: it is not connected (switched off, asleep or without network). The run starts by itself when it is back." | "studio-mac was last seen at 21:47." |
| Connected, no answer for 60 s | `no_answer` | "The Mac does not answer. The run stays in the queue." | "studio-mac is connected but does not answer; restart the Guildwise app there." |
| Queue | `sending` + position | "Waiting for the Mac: 2 runs before this one (about 20 minutes)." | same |
| Owner stopped Apple builds | `refused` + `reason: 'stopped'` | "The owner of the Mac stopped Apple builds. The run waits until they start them again." | "You stopped Apple builds on studio-mac. Start them again on Computers > studio-mac." |
| Daily limit | `refused` + `reason: 'limit'` | "The Mac has done its 40 runs today; it takes runs again at 00:00 (Mac time)." | same |
| No Mac at all | no computer | "No Mac can build this app yet. The owner of a Mac can set one up (Help: Apple builds)." | — |
| Queued for more than 24 h | `expired` | "The run was dropped after 24 hours without a Mac. Ask for it again." | — |

The new `reason` values (`asleep`, `stopped`, `limit`) extend the `reason` enum on `ComputerWaitComputerSchema`, which
today is `['setup']`. **Asleep**: the runner listens to the macOS power notice (IOKit "system will sleep") and
sends `runner.sleeping` before the connection drops. The server stores `sleeping_since` and clears it on the next
`hello`. While a run is active, the runner holds a power assertion (`caffeinate -i -w <broker pid>`), so the Mac does
not sleep in the middle of a run. It never wakes a sleeping Mac by itself. Wake-on-network is a later option (the cloud
computers' "wakes by itself" in `apps/web/src/help/articles/cloud-workstations.md` is the model).

The help article `apps/web/src/help/articles/desk.md` ("Waiting on a computer") gets one paragraph, and a new help topic
"Apple builds" holds the owner's checklist of section 10.

## 4. The wall on the Mac

An Xcode build runs code from the commit: Run Script build phases, scheme pre- and post-actions, Swift package plugins
and macros, test code, and the helper (`mock.py`). It all runs with the rights of the user that runs `xcodebuild`.

### 4.1 Comparison

| | Separate non-admin user | Seatbelt (`sandbox-exec`) | macOS virtual machine (Virtualization.framework, e.g. a Tart-style clone per run) |
|---|---|---|---|
| Stops reading the owner's home | Yes, if the owner's home is `700` (not the default for the top level; setup fixes it, 10.) | Yes, `deny file-read*` outside the allowed folders | Yes, the host disk is not mounted |
| Stops the keychain, Apple account and signing identities | Yes, the build user has its own empty keychain | Yes, by denying `com.apple.SecurityServer` (as the runner's profiles do, `MACH_NEVER` in `macos-profile.ts`) | Yes |
| Stops network | No by itself (the macOS `pf` firewall cannot match on a user reliably) | Yes, `deny network-outbound` except loopback | Yes, NAT with no route, or a filtering host proxy |
| Stops persistence (LaunchAgents, login items) | Partly; a reset after each run removes it (4.2) | Yes for `~/Library/LaunchAgents` writes | Yes, the clone is thrown away |
| Simulators | Work. The gate already runs phone and watch under such a user over SSH | A deny-default profile breaks them: CoreSimulator and `launchd_sim` start processes through launchd, outside the profile, and the simulated app has its own sandbox. Only a loose profile (files and network) works around `xcodebuild` | Work on Apple silicon with a recent macOS guest (hosted CI runs simulators in such VMs); confirm with a spike on the owner's Mac |
| Stops other people on the same Mac | Yes, one build user per person (section 5) | Only together with separate users | Yes |
| Setup | One admin command (create users, a `sudoers` line, folders) | None extra; the runner already writes Seatbelt profiles (`apps/runner/src/box/macos-profile.ts`) | A base image with Xcode (about 60 to 90 GB), a VM tool, an Xcode update means a new image |
| Speed | Native | Native | Close to native CPU; boot and clone add about 1 to 2 minutes; memory is split with the host |
| Disk | One DerivedData and simulator set per build user (10 to 30 GB) | None | Base image plus one clone per run (copy-on-write, but 10+ GB written per run) |
| Apple's licence | No limit | No limit. `sandbox-exec` is marked deprecated but is still shipped and used by the runner today | At most **2 extra macOS copies per Apple computer** you own or control, for software development, testing, macOS Server or personal use. More only with a written agreement from Apple; the framework refuses a third VM |

### 4.2 Recommendation

**Phase 1 (the first cards): a separate non-admin user, a loose Seatbelt profile, and a full reset after each run.**

- One build user per person who uses the Mac (`_gwapple1` for Dana, `_gwapple2` for Lee). It is hidden (UID below
  500), is not an admin, has no login password (no GUI login), and is not in the `_developer` group, so it cannot debug
  other processes. It has no Apple account in Xcode and no identity in its keychain, and setup checks
  `security find-identity -v -p codesigning` = 0.
- Each run goes in a fresh run folder in the build user's home: `~/runs/AR-7/{src,derived,results,tmp}`.
  `-derivedDataPath`, `TMPDIR` and the xcresult path all point there. DerivedData is never shared between runs or
  projects.
- A Seatbelt profile wraps the broker and everything it starts, using the same writer as the runner's other macOS
  profiles:
  - Reads: system folders, Xcode, the run folder and the build user's home. Other people's homes, `/Users/Shared` and
    the Guildwise folders are denied.
  - Writes: the run folder, the build user's `~/Library/Developer/CoreSimulator` and its caches. `~/Library/LaunchAgents`
    is denied.
  - `mach-lookup`: the Security Server and the CoreDevice / usbmuxd services (the real phone) are denied.
  - Network: outbound is denied except loopback, which the tests need for the helper.

  It must be loose enough for simulators. A spike (card 3) writes down which rules hold and which have to go.
- After each run, whatever the outcome, the broker:
  - kills every process of the build user (`pkill -KILL -u _gwapple1`);
  - shuts down and erases the run's simulators (`xcrun simctl shutdown all; simctl erase <udid>`);
  - removes the run folder;
  - resets the build user's home from a template that setup keeps in a folder only an admin can write
    (`/Library/Application Support/GuildwiseApple/home-template`). This removes anything the code left behind: login
    items, LaunchAgents, shell files, caches.
- Simulators: created once per build user and kind, from the recipe's device names, and erased after every run. An app
  or its data never survives into the next run, and never reaches another person's simulators (CoreSimulator devices are
  per user).
- Disk:
  - The broker refuses to start below a free-space floor (default 30 GB; `freeDiskGb` is in the report).
  - A run may write at most 20 GB in its folder. This is checked every 30 s and the run is stopped above it.
  - Old simulator runtimes and `~/Library/Developer/Xcode/DerivedData` of the build user are cleaned weekly.
- Network during a build: **off by default**. The Caller project uses no Swift packages, CocoaPods or Carthage, so it
  needs none. For a project that does, a later card adds a separate "resolve" step before the build, with network only
  through the runner's egress proxy to an allowlist (the package hosts in `Package.resolved`). The build and tests then
  run with network off again. The local network (`192.168.0.0/16`, `10.0.0.0/8`, `192.0.2.0/24` …) is never reachable
  from a run.
- CPU, memory and processes: the broker sets `ulimit -u` (process count) and a CPU-time limit as a backstop, and enforces
  the 30-minute wall time (8.1). It runs at lower priority (`taskpolicy -b` for build and `nice`) so the owner's own work
  stays usable.

**Phase 2 (optional, card 8): VM mode.** One ephemeral clone per run from a base image that the owner approves once,
with no host folders shared, network off, and results copied out after the VM has stopped. It is worth the cost on a
Mac shared by two people (section 5) or for an owner who wants the strongest wall. Because the licence allows two VMs,
VM mode allows at most two parallel runs per Mac. Even in a VM the code still writes its own results (section 7).

**Not recommended:** Seatbelt alone (it cannot hold simulators, and the code would run as the owner), and running as
the owner's own user (the owner's keychain, Apple account and paired phone would be one command away).

### 4.3 How the runner starts the broker without admin rights at run time

Setup, run once with the admin password (10.), installs:

- `/Library/Application Support/GuildwiseApple/broker`: owned by root and not writable by anyone else.
- A `sudoers` line such as `dana ALL=(_gwapple1) NOPASSWD: /Library/Application Support/GuildwiseApple/broker`, so
  Dana's runner may start exactly that program as exactly that user, and nothing else.

The broker takes only a run id and a kind. It reads the recipe and the package from the run folder, where the runner put
them after the sha256 check. The runner treats everything the broker writes back as untrusted input (8.1). The runner
itself never runs as the build user, and the build user cannot write anything the runner runs.

## 5. Two people who share one Mac

Dana owns studio-mac and is an admin on it. Lee has a standard macOS login on the same Mac and a separate Guildwise
account (possibly in another organization).

### 5.1 Who is whose

- **Each person runs their own Guildwise app under their own macOS login.** Each is a separate computer in Guildwise
  ("studio-mac (Dana)", "studio-mac (Lee)"). This keeps the product's rule that a computer belongs to one person and may
  work only for projects its owner is a member of (`scope` in `eligibility()`). No Guildwise account can use another
  account's computer.
- Each runner has **its own build user** (`_gwapple1`, `_gwapple2`). Dana's setup creates both, because it needs admin
  rights. Lee's runner can only `sudo -u _gwapple2` the broker.

### 5.2 What each may see

| | Dana (owner of the Mac) | Lee |
|---|---|---|
| In Guildwise, their own runs | Everything: source size, log, counts, screenshots | Same, for Lee's runs |
| In Guildwise, the other person's runs | "1 run of someone else is running, 2 waiting." No project, card, title or account name | Same |
| On the Mac | **Everything.** Dana is an admin and can read any file, Lee's source included. The design cannot prevent this, and Lee is told so when Lee's runner is set up ("the owner of this Mac can see the code that is built here") | Nothing of Dana's: homes and build users are `700`, the runs of `_gwapple1` are not readable by `_gwapple2` and the other way round |
| Stop | Everything on the Mac (5.4) | Only Lee's own runs (pause on Lee's Computers page, `aom apple cancel`) |

### 5.3 Who waits for whom

- One machine-wide lock: `/Library/Application Support/GuildwiseApple/lock`, taken with `flock` by the broker. **One
  run at a time per Mac** in phase 1. In VM mode it is two.
- Waiting tickets are files in `…/GuildwiseApple/queue/` named `<queued-at>-<run id hash>-<account hash>`. They hold no
  titles or project names. Both runners can read the names, so each can show "N before yours".
- Order: when the lock is free, the next run is the **oldest ticket of the person who ran least recently**. Two people
  who both keep asking therefore alternate, and one person alone runs oldest first.
- Limits: at most 5 waiting per person, and the daily limit is per Mac (default 40) with a per-person share that Dana
  sets (default: no one gets more than 30 while the other has runs waiting).
- Dana may refuse a project or an organization on the Mac (`guildwise-runner apple refuse --org <name>`). Lee's runs then
  say "The owner of the Mac does not build this project."

### 5.4 The owner stops everything at once

- `guildwise-runner apple stop` on the Mac, **Stop Apple builds** in the tray, or **Stop Apple builds** on Computers >
  studio-mac (Dana only):
  - writes a root-owned flag `…/GuildwiseApple/stopped`. It is written by the broker's stop mode, which Dana's `sudoers`
    line allows with the admin password;
  - kills every process of every build user;
  - shuts down all their simulators;
  - makes every runner on the Mac answer "stopped by the owner of the Mac" (3.3).
- Lee cannot start them again. Only an admin removes the flag (`guildwise-runner apple start`). The stop also works while
  the Mac is not connected to Guildwise.
- `guildwise-runner apple remove` undoes setup: it removes the build users, the `sudoers` line, the folders and the
  simulators.

## 6. What stays with a person

Kept by a person, never automated by this design:

- signing with a development or distribution certificate;
- the Apple account (Apple ID, team, App Store Connect keys);
- provisioning profiles and device registration;
- installing on a real iPhone, iPad or Watch (today `ios/install.sh`, run by a person at the Mac);
- TestFlight, notarization and the App Store.

How the design makes sure nothing can sign or publish:

1. **Nothing to sign with.** The build users have no identity in their keychain, no Apple account in Xcode and no App
   Store Connect key. Setup checks this and `apple.report` repeats the check before every run. The package refuses
   `*.p12`, `*.p8`, `*.mobileprovision` and `*.cer` (1.3). Secrets from the agent's computer never reach the Mac, and the
   Mac's runner never gives the broker any of its own settings.
2. **Forced build settings.** The broker always passes, on the command line:
   - `CODE_SIGN_IDENTITY=-`, `CODE_SIGNING_REQUIRED=NO`, `DEVELOPMENT_TEAM=` and `PROVISIONING_PROFILE_SPECIFIER=`;
   - only `-destination 'platform=iOS Simulator,…'` or `'platform=watchOS Simulator,…'`;
   - only the actions `build-for-testing` and `test-without-building`.

   Command-line settings override `.xcconfig` files, so a committed `Local.xcconfig` with a team (the Caller project
   includes it with `#include?`) has no effect. The broker never passes `-allowProvisioningUpdates`,
   `-allowProvisioningDeviceRegistration`, `archive` or `-exportArchive`. `CODE_SIGN_IDENTITY=-` is local ad hoc signing
   with no certificate. It lets the simulator run the app and cannot be installed on a device or uploaded.
3. **No real devices.** The Seatbelt profile denies the CoreDevice and usbmuxd services. The owner's checklist says not to
   leave a phone connected and trusted for the build user (10.). Pairing records belong to the owner's login, not to the
   build users.
4. **No network** during build and test (4.2), so even a key smuggled into the code has nowhere to go.
5. **Fixed kinds.** The recipe cannot name another action. A later "archive for a person" kind would produce an unsigned
   archive for the person to sign at the Mac. It is not part of this design.

## 7. What a passed run proves, and where a reviewer still has to look

The build scripts, test code and helper run as the build user, and the same user writes `xcresult`, the screenshots
and the log that the counts come from. Code with bad intent can skip tests, print "passed", write its own `xcresult`, or
put PNG files from the repository where screenshots are expected. So **a passed run proves that the code built and that
the tests the code chose to run passed. It shows the absence of mistakes, not the absence of bad intent.** VM mode does
not change this, because the results are still written inside the VM.

What the proof adds to help the reviewer (card 7):

- The list of files that `export-ignore` left out of the package (1.3).
- The test count next to the last passed run of the same kind on the card's base branch ("12 tests, base branch had
  14"). Fewer tests is a flag.
- Screenshots whose bytes equal a file in the package are flagged ("this screenshot is a file from the repository").
- The list of **build-time code changed in the diff**, taken by the server from the card's diff with fixed patterns.

What the reviewer reads in the diff, always, when an Apple run is part of the proof:

| Where | Why |
|---|---|
| `*.xcodeproj/project.pbxproj` (`shellScript` of Run Script phases), and `ios/project.py`, which writes it | Code that runs at build time |
| `*.xcscheme` (`PreActions`, `PostActions`, `TestAction` skipped tests) | Code around build and test; tests switched off |
| `*.xcconfig`, `Local.xcconfig` | Settings such as `OTHER_SWIFT_FLAGS`, plugin paths |
| `Package.swift`, `Package.resolved`, `Plugins/`, macros | Package plugins and macros run code during the build |
| Test targets (`*UITests`, `*Tests`): `XCTSkip`, removed asserts, `-only-testing` in the recipe, test plans | A pass without testing |
| The helper (`ios/mock.py`) | Runs next to the tests; decides what the app sees |
| `.gitattributes` | `export-ignore` and `export-subst` change what is built |
| Any file that writes into `results/`, `*.xcresult` or reads `TEST_RUNNER_*` variables | Forged results |
| Commits after the proven commit | The proof is for one commit only. The reviewer checks that the merged head is the proven commit, or that later commits do not touch the app's folder |

These checks are added to the review brief for projects with Apple runs switched on (card 7).

## 8. Threats

| # | Threat | How it would happen | Defences (section) | What remains |
|---|---|---|---|---|
| T1 | **Agent-written build code** does harm on the Mac | Run Script phase, scheme action, package plugin, test code or helper runs arbitrary commands | Non-admin build user, Seatbelt (files, network, keychain, devices, LaunchAgents), process kill and home reset after each run, time, disk and process limits (4.2) | A kernel or macOS bug; the owner's own files if the owner's home is not `700` (setup checks it) |
| T2 | **Source package tampering** | The agent hands over a package; files swapped between commit and package; a changed package on the way; export-ignore hides files | The runner makes the package from the object store and accepts no file from the agent; reachability check from the card branch; sha256 in the command and the proof, checked on the Mac; TLS to the server; left-out files listed (1.3) | A compromised server could send a different package to the Mac (the server is trusted for everything else too) |
| T3 | **Secrets or home folder exposure** | Build code reads `~/.ssh`, `~/.gitconfig`, the keychain, the Guildwise config or the owner's Apple account; secrets in the package; secrets in the log | Separate user, home `700` check, Seatbelt read denies, empty build keychain, no Apple account, package secret masks, the runner removes known secrets from the log before upload, no secret is sent to the Mac (4.2, 6) | Files the owner keeps in world-readable places (`/Users/Shared`, `/tmp`); the checklist says so |
| T4 | **Cross-tenant leak on a shared Mac** | Lee's build reads Dana's source, simulators, DerivedData or results; queue names reveal projects | One build user per person, homes `700`, fresh run folder and erased simulators per run, tickets without names, results only to the requesting card, Guildwise shows only "someone else" (5) | The Mac's admin sees everything (told to Lee at setup) |
| T5 | **Resource exhaustion** | Fork bomb, endless test, full disk, a flood of requests, huge logs or screenshots | 30-minute wall time, `ulimit -u`, 20 GB per run, free-disk floor, one run at a time, 5 waiting per person, 40 a day, one waiting run per card and kind, log capped at 200 KB, PNG ≤ 8 MB and ≤ 50 per run (8.1), low priority | A run can use the whole CPU for 30 minutes; the owner may lower the limits |
| T6 | **Network abuse** from a run | Send source or data out; attack the owner's local network | Network off during build and test; local ranges never allowed; a later resolve step only through the egress allowlist (4.2) | Loopback services of the owner's login (the profile allows loopback for the helper; a later card may give the helper its own port only) |
| T7 | **Forged results** | Test code writes "passed", a fake `xcresult` or stock screenshots | Counts and screenshots taken only from the run's `xcresult`; PNG checks; comparison with the base branch's count; screenshots equal to repository files flagged; review list (7) | Cannot be closed: the code writes its own results (7) |
| T8 | **Signing or publishing** | Build code calls `altool`, `notarytool` or `xcodebuild -exportArchive` | No identity, account or key anywhere the build user can reach; forced settings; no network; no devices (6) | None known |
| T9 | **A real phone or watch is used** | Build code reaches a connected, trusted iPhone | Seatbelt denies CoreDevice and usbmuxd; pairing belongs to the owner's login; checklist | A device trusted for every user (the checklist says to keep it unplugged) |
| T10 | **Persistence** between runs | LaunchAgent, login item, cron or a file in a shared cache | Reset of the build user's home from the template, process kill, no GUI login for the build user, LaunchAgents write denied (4.2) | Writes to world-writable system places such as `/Users/Shared` (denied by the profile; to confirm in the spike) |
| T11 | **The runner trusts broker output** | Malformed log, a symlink in the results, a fake PNG used to attack the viewer | The runner reads results with no symlinks followed, size caps and UTF-8 checks; a PNG must have the signature, a valid IHDR, correct CRCs and at most 16384×16384 pixels, and is re-encoded by the runner before upload (8.1) | — |
| T12 | **Someone else's commands reach the Mac** | A forged `apple.run` | Pairing and the existing command channel; the Mac checks that the run's project is one it accepts (5.3) | — |

### 8.1 Limits of the gate: keep, change or make configurable

| Limit (gate today) | Proposal | Who sets it |
|---|---|---|
| 30 minutes a run | **Keep** as the default; configurable 5 to 60 | Mac owner |
| One run at a time | **Keep** per Mac. VM mode: up to 2 (the licence limit) | Mac owner |
| 5 waiting | **Change** to 5 waiting **per person**, plus one waiting run per card and kind | Mac owner (per person) |
| 40 a day | **Keep** per Mac as the default, configurable; per-person share (5.3); the day follows the Mac's clock | Mac owner |
| Source ≤ 200 MB | **Keep** as the maximum (measured unpacked); the project may set it lower | Mac owner (maximum), project owner (lower) |
| Log ≤ 200 KB | **Keep** for the card attachment, with error and warning lines first, then the tail. The full log stays on the Mac for 7 days, readable by the Mac's owner only | Fixed |
| Real PNG only, ≤ 8 MB | **Keep**, and add ≤ 50 screenshots per run and ≤ 100 MB in total. "Real" is defined in T11 | Fixed |
| (new) Free disk floor 30 GB, 20 GB written per run | **New** | Mac owner |
| (new) A run queued 24 h without a Mac expires | **New** | Fixed |

The owner's values live in the Mac's runner config (`apple` section, written by `guildwise-runner apple setup` and
changed with `guildwise-runner apple limits`). They are shown read-only on the Computers page. The server cannot raise
them.

## 9. Follow-up cards, smallest useful first

All are in repository **GuildwiseHQ** unless the card says otherwise.

| # | Title | Scope (one line) | Depends on |
|---|---|---|---|
| 1 | Apple broker on a Mac, started by hand | `guildwise-runner apple setup|check|run|stop|start|remove` on macOS: build user, `sudoers` line, broker, run folder, the three kinds from a local recipe file, the gate's limits, reset after each run, result folder. Replaces the gate outside the product for the owner; no server change | — |
| 2 | The Mac says what it can build | `apple-runner:1` in `hello.capabilities`, `apple.report` (Xcode, SDKs, disk, paused), stored on the workstation; a read-only "Apple builds" line on Computers > the Mac; `runner.sleeping` before sleep | 1 |
| 3 | Spike: Seatbelt profile and simulators | Find the tightest profile under which build, phone and watch still pass for the Caller app on a current macOS and Xcode; write it into the broker with tests of the generated text; record what could not be denied | 1 |
| 4 | `aom apple run`: request, package, queue and proof | The agent-side command, runner-made package (`git archive`, checks, sha256, chunked upload), `apple_runs`, `apple_run_chunks`, `apple.run` command, result back, `test_suite_results` kind `apple`, attachments, screenshots in scratch, `--wait`, `status`, `cancel`; project Apple run settings (recipe) and "runs on" choice | 1, 2 |
| 5 | Waiting on the Mac in plain words | Map `apple_runs` states onto `ComputerWaitDto` (new reasons `asleep`, `stopped`, `limit`), card page line, Desk for the Mac's owner, help topic "Apple builds" with the checklist of section 10, the `desk.md` paragraph | 4 |
| 6 | Two people on one Mac | One build user per runner, the shared lock and fair ticket queue, per-person limits, `apple refuse`, owner stop from the Computers page, setup for a second login | 1, 4 |
| 7 | Review help for Apple runs | Proof extras (left-out files, test count against the base branch, screenshots equal to repository files), the list of build-time code in the diff, review-brief lines for projects with Apple runs; optional: `aom test pass` asks for a passed Apple run when the project requires it | 4 |
| 8 | Optional VM mode | Ephemeral macOS VM per run (at most 2 per Mac), base image approved by the owner, results copied out after stop; spike first on the owner's Mac | 3, 6 |
| 9 | Package resolve step with an allowlist | For projects with Swift packages: a resolve step through the egress proxy to the hosts in `Package.resolved`, then the build with network off | 3, 4 |
| 10 | iPad kind and web-page games | A `tablet` kind; a recipe template for a game that started as a web page (a small app that wraps it), tested with the same kinds | 4 |
| 11 | A Mac reached over SSH (topology b) | Same broker, SSH transport from another computer of the owner, the key kept in the runner's secret store, honest "cannot tell why the Mac does not answer" texts | 4 |
| 12 | Guildwise Caller: describe Apple runs (repository Guildwise Caller) | README: the Apple run settings for `ios/` (schemes, devices, helper); `ios/mac.sh` stays for people | 4 |

Card 1 is the smallest useful one. It gives the owner the same gate inside the product, with the reset, signing and
limit rules of this report, and cards 3, 6 and 8 harden the same program.

## 10. Steps for the owner of a Mac (plain words)

1. Use a Mac with Apple silicon, at least 16 GB of memory and at least 100 GB of free disk space.
2. Install Xcode from the App Store. Open it once, accept the licence, and let it install the iPhone and Watch
   simulators (Xcode > Settings > Components).
3. Install the Guildwise app on the Mac and add it as a computer (Computers > Add a computer). It needs no AI sign-in.
4. Open the Terminal and run `guildwise-runner apple setup`. It asks for your Mac password once. It makes a hidden
   build user, closes your home folder to other users, and checks that no signing certificate or Apple account can be
   reached by the builds.
5. Read what the setup says at the end. If it says "your home folder is open to other users", let it close it, or run
   `chmod 700 ~`.
6. Do not sign in to your Apple account as the build user, and do not copy certificates or keys to it. Signing and
   putting the app on a phone stay with you (`ios/install.sh` in the Caller project).
7. Keep your iPhone and Apple Watch unplugged from the Mac while builds run, or at least do not trust them for other
   users.
8. In System Settings > Energy (or Battery > Options), turn on "Prevent automatic sleeping when the display is off"
   while on power, if you want runs at night. The Mac stays awake by itself while a run is going. Asleep is fine
   otherwise: runs wait and start when it wakes.
9. In Guildwise, open the project's settings > Run & test > Apple, choose this Mac, and check the schemes and devices
   (for the Caller app: `Caller` on an iPhone, `CallerWatch` on a Watch).
10. Set your limits if the defaults do not suit you: `guildwise-runner apple limits` (30 minutes a run, 40 a day, 5
    waiting per person).
11. To share the Mac with someone else: give them their own standard (not admin) login on the Mac. They install the
    Guildwise app there with their own account and run `guildwise-runner apple setup` from your admin account once more
    to add their build user. Tell them that you, as the Mac's admin, can see the code that is built.
12. To stop everything at once: click **Stop Apple builds** in the Guildwise app on the Mac or on Computers > your Mac,
    or run `guildwise-runner apple stop`. It stops every run of every person right away. `guildwise-runner apple start`
    starts them again.
13. To remove it all: `guildwise-runner apple remove`. It deletes the build users and their files.

## 11. Risks and open points

- **Simulators under a tight Seatbelt profile** are not proven. The gate proves the separate user, not the profile.
  Card 3 is a spike for this reason, and a looser profile is the fallback: files and network only.
- **Package size through the server.** A 200 MB package in Postgres chunks is heavy for a small self-hosted server. The
  chunks are operational and short-lived, but the project may need a file store. Decide in card 4 after measuring. The
  Caller `ios/` folder is a few MB.
- **`sandbox-exec` is deprecated.** Apple still ships it and the runner already depends on it on macOS. If it goes away,
  VM mode (card 8) is the way out.
- **Xcode updates** change simulator device names and runtimes. `apple.report` shows them, and a recipe that names a
  device the Mac does not have is refused with a plain reason, not a failed run.
- **The Mac's admin sees everything.** This cannot be designed away on a shared Mac. It is stated to the second person
  at setup.
- **The macOS licence** allows two VMs per Mac for development and testing. More needs a written agreement with Apple.
  This design never needs more than two.

## Sources

- Apple, macOS software licence agreements (virtualisation clause, "up to two additional copies … within virtual operating
  system environments … for software development, testing …"): https://www.apple.com/legal/sla/
- Apple Developer Forums, the two-VM limit in CI: https://developer.apple.com/forums/thread/826102
- The Eclectic Light Company, "How Apple limits VMs" (the framework refuses a third VM):
  https://eclecticlight.co/2022/08/04/virtualisation-on-apple-silicon-macs-8-how-apple-limits-vms/
- Tart (macOS VMs on Virtualization.framework for CI): https://github.com/cirruslabs/tart
- CircleCI macOS executor (simulators in CI VMs, pre-booting): https://circleci.com/docs/using-macos/
