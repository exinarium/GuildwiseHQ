# GWP-836: Plain words (5/7), messages of the Guildwise app (runner) for people

Design for the builder. Base commit `0cde6cfa4` (origin `development`). This is a text-only refactor. No behaviour,
identifier, flag, command, file name, protocol value, stored value or hash input changes, except the one exception in
4.3 (the typed acceptance sentence also accepts its new wording).

## 1. Question

Rewrite every message of `apps/runner` that a person reads with the agreed words. That covers setup and install
output, preflight and doctor output and their fix texts, the approvals window and the installer pairing screens, and
status and error lines printed for a person.

| Old word | New word |
|---|---|
| workstation | computer |
| runner, installer | the Guildwise app (the act of installing: "setup", "install") |
| sandbox, dedicated user, distro | private space (where the OS user itself must be named: "the Guildwise app's own user `guildwise-runner`") |
| Agents as the group | your team (one agent stays "agent") |
| CEO agent | Ada, or the configured CEO name. The runner never knows the name (2.5), so it writes "your CEO". |
| Standard profile, Standard | Balanced (Strict stays Strict) |

The planner raised two open points: the wording of the typed "Standard" sentence, and where the CEO name comes from.
Sections 4.3 and 4.4 answer them.

## 2. Findings

### 2.1 Size

A non-comment grep of `apps/runner/src` and `apps/runner/admin` for
`workstation|installer|sandbox|dedicated user|distro|standard profile` hits about 340 of 560 files. "runner" alone
hits nearly every file. Most of these hits are identifiers (`workstationId`, `runnerToken`, `RunnerConfig`), log
lines, protocol values or texts for agents, and all of those stay. The hits that people read are concentrated in a
small set of modules (2.2).

About 350 runner test files contain one of the old words. Most of them are fixtures and ids. Only the tests that
assert a rewritten text fail, and the suite run finds those.

### 2.2 Where the texts for people are

| Area | Files | What a person reads |
|---|---|---|
| Terminal setup | `src/setup/setup.ts`, `trust.ts`, `screen.ts`, `choices.ts` (SetupError texts), `options.ts` (SetupError texts), `command.ts` (option help), `policy-file.ts`, `connect-terminal.ts`, `workspace.ts` (thrown text) | Every `say(...)`, `note(...)`, `p.confirm/choose/text(...)` prompt and `SetupError` message. The setup summary (`runner user`, `trust profile` rows, ~l.528-574). The commander `.description()`/`.option()` help. |
| Trust profile | `src/policy/trust-profile.ts` (`STANDARD_DESCRIPTION`, `STANDARD_ACCEPT_PHRASE`, `beyondKind`, `depsBeyondLine`), `src/policy/env-plan.ts` (`STANDARD_*` labels, `why`), `src/policy/gate.ts` (`withBeyond` summary/detail, the `reason`/`summary`/`detail` strings of holds and refusals, `SETUP_PENDING_NOTE`) | These texts reach the approvals window, `guildwise-runner approvals`, and the Desk and computer page in the web (the server shows them as they are). |
| Approvals and holds | `src/policy/approvals.ts` (refuse reasons such as `'denied on the workstation'`, the cancel hint, group lines), `src/policy/cli.ts` (the `approvals`/`approve`/`deny`/`passkey`/`policy` CLI output), `src/policy/passkey.ts`, `passkey-store.ts`, `local-command.ts` (`grantPlace` words) | Hold texts, CLI output, refusal reasons that the web shows. |
| Approvals window | `src/window/static/window.js` (all `text:` literals: installer pairing steps l.415-520, status rows `Runner version`/`Runner account` l.557-560, DevOps tool rows l.606-616/1099/1112, sign-in l.1542/1573), `src/window/api.ts` (labels and values of the settings rows l.211, 424-458), `src/window/server.ts` (JSON `error` bodies l.420/578, the `(installer)` audit target is data and stays), `src/window/cli.ts` (`approvals ...` output and errors, option help) | The local page and its CLI. `installer-pair.ts` has no visible text, only identifiers and comments, so it stays. |
| Doctor and preflight | `src/doctor/legacy.ts` (titles such as `'Runner settings'`, details, `WINDOWS_DETAIL_TAIL`, Docker lines l.351-367, l.425), `src/doctor/checks/*.ts` (`disk.ts` l.19 and others), `src/preflight/fixes.ts` (`'This fix cannot run from the runner.'`), `src/health/readiness.ts` (l.207, 237 and the other `text:` lines) | `guildwise-runner doctor` and `ready` output. The same check titles and details reach the web Computers page and the desktop app through the preflight report. |
| Other person-run commands | `src/cli.ts` (`console.log/error` output and command help; `buildProgram().description('Guildwise HQ runner')`), `src/up.ts` (l.96), `src/pair-request.ts` (`NEW_WORKSTATION_CONSEQUENCES`, thrown texts l.229/246), `src/leave-command.ts`, `src/connection/leave.ts` (the `done(...)` details), `src/unpaired.ts`, `src/pairings.ts` (thrown texts), `src/update/*.ts` (texts printed or sent as `update.detail`), `src/apps/cli.ts`, `src/signing/release-*.ts` (CLI output) | Output of commands a person types. |
| Shared busy label | `packages/shared/src/protocol/runner.ts` `SHIFT_LIMIT_SOURCE_LABEL` (`'workstation setting'`, `'runner config'`, `'runner local fallback'`), used by `shifts/supervisor.ts busyDetail` | The busy text that the web and the card thread show. GWP-833 left this map to GWP-835/836 (2.4). |
| Maintenance words | `src/policy/maintenance.ts` (l.34, 67-68: "Ada runs a named repair ...") | The setup screen item 12 and the window. |
| Admin tool | `apps/runner/admin/guildwise-admin.cjs` (`AdminError` messages, `say`/`console` output, usage text, uninstall list l.3209, migrate-user output l.1936-2021) | Run by an administrator in a terminal. |

### 2.3 What stays (out of scope by the card)

- **Log lines for developers.** `log.info/warn/error`, `this.log`, `deps.log.*`, the runner log file, and the local
  audit log action names and records (`window/audit.log`, `held/*.json`). Records already on disk are data and are
  never rewritten.
- **Texts for agents.** `src/aom/**` (the `aom` CLI output), `src/adapters/**` (prompts, sandbox placeholders, denied
  shell texts), `src/devops/guard.ts` and `src/box/**` refusals that an agent shell reads, the prompt texts in
  `src/plan/instructions.ts` and `src/review/**`, and supervisor notes written for agent sessions.
- **Developer tools.** `src/review/benchmark/cli.ts` and `src/git/release-docs-prep-*` (release-prep tooling).
- **Names.** Commands, flags and values: `guildwise-runner …`, `guildwise-runner-<instance>`, `--runner-user dedicated|current`,
  `--wsl-distro`, `--wsl-distro-name`, `aom-runner`. Files and paths: `~/.aom-runner`, `policy.json`, `config.json`,
  `com.guildwisehq.runner.plist`, `guildwise-runner.log`, `docs/RUNNER.md`. Config keys and values:
  `"sandbox": "required"`, `trustProfile: "standard"`. Environment variables: `WSL_DISTRO_NAME`, `AOM_RUNNER_*`.
  System names: the WSL distribution `guildwise-runner`, the Windows task `Guildwise HQ runner`, `/usr/bin/sandbox-exec`.
  All of these are shown as they are, in backticks where the sentence allows it.
- **Third-party words.** "GitHub Actions runner", "self-hosted runner", "test runner", "Windows Installer", the
  "Homebrew installer", and a provider's own "sandbox" environment.
- **Protocol values and codes.** `'runner'` in `FIX_RUN_AS`, `installer: 'waiting'` in the pair-state JSON,
  `signed_runner_required`, check ids (`sandbox`, `sandbox-windows-steps`) and step ids.

### 2.4 Sibling cards and overlaps

- **GWP-799 (same group, in review)** changes about 55 runner files, many of them on the same lines: `setup.ts`,
  `cli.ts`, `policy/approvals.ts`, `policy/cli.ts`, `local-command.ts`, `gate.ts`, `window/*`, `admin`,
  `readiness.ts`, `doctor/checks/passkey.ts`. It also adds `test/runner-command-texts.test.ts` and `cliHint()`.
  **This card is blocked on GWP-799** (recorded). Build on top of it, and never re-introduce a hand-written
  `guildwise-runner <verb>` where 799 put `cliHint()`/`localCommand()`.
- **GWP-827 (same group)** works on the commands in fix hints. Keep its commands. Change only the words around them.
- **GWP-829** changes `doctor/reporter.ts`, which has no old words; this card does not touch it. **GWP-821** changes
  the texts in `integrations/login-runtimes.ts`. Leave that file to GWP-821 (it has no old words that people read
  beyond its own scope).
- **GWP-833** reads the runner's safety row for the profile through `presetName()`. It leaves to 835/836 the doctor
  details, `sandboxReason`, the approval words, `update.detail` and `SHIFT_LIMIT_SOURCE_LABEL`.
- **GWP-834** owns the shared constants that the web shows (`safety.ts`, `involvement-words.ts`,
  `MAINTENANCE_WORDS`). **Do not reword those here.** The runner prints them as they are (`trust.ts` already uses
  `SAFETY_CHOICE_WORDS`/`INVOLVEMENT_WORDS`).
- **GWP-835** owns the server's texts and the installer shell templates. The busy map in 2.2 is in `packages/shared`.
  This card takes it (the runner is the main user), unless GWP-835 has already changed it when this card is built;
  in that case keep 835's words.
- **GWP-838** (the automatic check) depends on this card and can reuse the word list and the allow-list in 4.6.

### 2.5 The CEO name

The runner has no source for the CEO's name. `SetupOffersWire` carries `orgName` and `devopsAgentName`, but no CEO
name. Today's hard-coded "Ada" in texts for people:

- `setup.ts:281` and `:295`: "Change what comes to you in Settings > Ada."
- `policy/maintenance.ts:67-68`: "Ada runs a named repair …"
- `devops/repair/words.ts`: refusal texts. They go to the DevOps or CEO shift, so they are texts for agents and stay.

### 2.6 A trap: hold texts are part of a held item's version

`heldVersion()` (`policy/held.ts:441`) hashes `summary`, `detail` and `ranWithout` for items that are not
shift.start. `approvals.ts:287-310` re-summarises every held command item with the current runner's gate. After an
update, an item held by the older version therefore gets a new version once, and an open passkey challenge is issued
again. This already happens whenever a hold text changes in a release. It fails closed: the window answers 409 "This
item changed; look again", and nothing runs without a new yes.

`commandHash`, the pins and the action hashes (`actionHash(kind, fields)`) do not include any text, so no approval
binding changes. **Do not change `heldVersion`, `actionHash` or `commandHashOf`.** List the one-time re-ask in the
handoff (risk R2).

### 2.7 Readers that match runner text

- `busyDetail` keeps the prefix "N shifts already running (limit N)" because readers match it. Change only the label
  after "source:".
- A grep of `apps/server/src`, `apps/web/src` and `packages/shared/src` for the hold and refusal phrases ("beyond
  Standard", "not part of the Standard", "denied on the workstation", "setup pending") found no matching code. Only
  comments, tests and help text matched.
- The builder repeats this check for every changed text that crosses the protocol: grep the old substring in
  `apps/server/src`, `apps/web/src`, `apps/desktop` and `packages/shared/src`, excluding tests. If code (not a test)
  matches on it, keep the matched part and note it in the handoff.

## 3. Options

| Option | What | For | Against |
|---|---|---|---|
| A. Rewrite in place (recommended) | Edit each literal where it is. Keep the words modules that already exist (`trust-profile.ts`, `maintenance.ts`, `repair/words.ts`, the window's `passkeyWords`). Add no central dictionary. | Matches the convention of the repository and of GWP-832/833/834. Each sentence can be reviewed where it lives. | Many files are touched. |
| B. A new `runner-words.ts` for every text | Move all texts for people into one module. | One file to review. | A structural refactor of hundreds of strings. It conflicts with GWP-799/827/829/821, and the card asks for text changes only. |
| C. Scripted replace | sed over the words. | Fast. | Forbidden by the card ("not a blind replacement"). It breaks commands, flags, ids, hashes and grammar. |

Tests:

| Option | What | Verdict |
|---|---|---|
| T1. Source scan of `apps/runner/src` | Regex over string literals. | Rejected here. It cannot tell a log line or an agent text from a text for people without hundreds of exceptions. That is GWP-838's design problem. |
| T2. Output scan (recommended) | A small helper that runs the person-facing renderers with fixtures (setup, doctor, window, trust profile, holds, CLI help, admin usage) and asserts that their output has no old word outside names. | It checks exactly what people read, its exception list stays short, and it catches a text that comes back. |

## 4. Design (A + T2)

### 4.1 Style rules for the runner (apply them per sentence)

1. **computer.** "workstation" becomes "computer", "this workstation" becomes "this computer", "the Workstations page"
   becomes "the Computers page" (the web label, `Settings › Computers`). "machine" may stay where it already reads
   well ("on this machine").
2. **the Guildwise app.** The program is "the Guildwise app". In the same sentence or block, the second mention is
   "the app".
   - "the runner" becomes "the Guildwise app".
   - "this runner" becomes "the Guildwise app on this computer".
   - "the runner's own folder" becomes "the Guildwise app's own folder".
   - "runner code folder" becomes "the Guildwise app's code folder".
   - "Runner version" becomes "Guildwise app version".
   - "Restart the runner" becomes "Restart the Guildwise app".
   - Several installs ("runners that share a daemon") become "Guildwise apps that share a daemon", or "each Guildwise
     app" where that reads better.
   - "runner key" becomes "the Guildwise app's key".
   - "unsigned runner updates" becomes "unsigned updates of the Guildwise app".
3. **setup, not installer.** "the installer" (the terminal script) becomes "setup", or "the setup in your terminal"
   where it must be told apart from the window. For example:
   - "Type this code where the installer asks for it" becomes "Type this code where setup asks for it in your terminal".
   - "No installer open?" becomes "Setup not running?".
   - "The installer is no longer waiting" becomes "Setup is no longer waiting".
   - "(installer only)" in option help becomes "(setup script only)".
4. **private space.**
   - "sandbox" / "sandboxed" / "outside the sandbox" become "private space" / "inside the private space" / "outside
     the private space".
   - "unsandboxed steps" becomes "steps outside the private space".
   - "the safety box" is not on the old-word list and stays (GWP-833 kept it; the window and the web share it).
   - "dedicated user" / "runner user" become "the Guildwise app's own user" when the OS account is meant and needed
     (admin steps, `--runner-user`), with the name in backticks: "the Guildwise app's own user `guildwise-runner`".
     Where only the isolation is meant, use "private space": "Give the Guildwise app its own private space, the user
     `guildwise-runner` (recommended)?".
   - "the WSL distro the runner lives in" becomes "the WSL Linux of the Guildwise app".
5. **Balanced.** Every visible "Standard" that names the profile becomes "Balanced". For example:
   - "the Standard profile" becomes "Balanced", or "the Balanced choice".
   - "beyond Standard" becomes "beyond Balanced".
   - "not part of the Standard profile" becomes "not covered by Balanced".
   - "1) keep Standard" becomes "1) keep Balanced".
   - "Beyond the Standard trust profile on this computer:" becomes "Beyond Balanced on this computer:".

   The stored value `standard`, the enum, `trustProfile`, the API action `trust.profile` with `profile: 'standard'`,
   and the identifiers `STANDARD_*` / `acceptStandard` stay. Renaming identifiers is out of scope.
6. **Team, CEO.** "your agents" as the whole group may become "your team" where it reads better; it is not required.
   One agent stays "agent". Never write a hard-coded "Ada" in a text the runner prints (4.4).
7. **Names stay.** Every command, flag, value, path, file, environment variable and system name in 2.3 stays as it is.
   Where a sentence shows one, put it in backticks if the text allows it. Window texts are plain text, so they keep
   the name without backticks.
8. **Rewrite, do not swap.** Fix articles, plurals and verbs, for example "an unsandboxed …" becomes "… without a
   private space". Keep the meaning. Add no new facts, and keep the line lengths of the terminal screen (the setup
   screen is column-aligned in `screen.ts`).

Examples from the code:

| Today | Rewritten |
|---|---|
| `This fix cannot run from the runner.` (`preflight/fixes.ts:26`) | `The Guildwise app cannot run this fix itself.` |
| `runner: not connected to the server. Fix: check the network, then run guildwise-runner doctor` (`readiness.ts:207`) | `Guildwise app: not connected to the server. Fix: check the network, then run guildwise-runner doctor` (keep 799's command builder if it is there) |
| `projects: none for this workstation yet (…)` | `projects: none for this computer yet (…)` |
| `Runner settings` (doctor title) | `Guildwise app settings` |
| `The runner is not running, so it is not connected now.` | `The Guildwise app is not running, so it is not connected now.` |
| `Off: this runner does not use Docker.` | `Off: the Guildwise app on this computer does not use Docker.` |
| `${keyId} (the Workstations page shows the same id)` | `${keyId} (the Computers page shows the same id)` |
| `Full steps: docs/RUNNER.md, "Windows: run the runner inside WSL2".` | `Full steps: docs/RUNNER.md (the Windows section).` (the doc heading is a developer document; do not quote it) |
| `Run the runner as its own dedicated user guildwise-runner (recommended)?` | `Give the Guildwise app its own private space, the user guildwise-runner (recommended)?` |
| `The runner works only in its own clones under ${clones}; …` | `The Guildwise app works only in its own clones under ${clones}; …` |
| `No DevOps helper is offered for this workstation yet.` | `No DevOps helper is offered for this computer yet.` |
| `"Download checksum-verified tools into the runner's own toolchains folder."` | `"Download checksum-verified tools into the Guildwise app's own toolchains folder."` |
| `a DevOps run outside the safety box is not part of the Standard profile` | `a DevOps run outside the safety box is not covered by Balanced` |
| `setup pending: run \`guildwise-runner setup\` on the workstation first` | `setup pending: run \`guildwise-runner setup\` on this computer first` (command as 799 builds it) |
| `deploys are off on this workstation (policy.json deploy: "off")` | `deploys are off on this computer (policy.json deploy: "off")` |
| `release packaging (R30): runs repository code OUTSIDE the sandbox, as you` | `release packaging (R30): runs repository code OUTSIDE the private space, as you` |
| `denied on the workstation` / `not approved on the workstation within 24 hours` | `denied on the computer` / `not approved on the computer within 24 hours` |
| `this runner does not know its workstation id: approve it on the workstation` | `the Guildwise app on this computer does not know the computer's id: approve it on the computer` |
| `Press Cancel … (Desk, card or Workstations page)` | `Press Cancel … (Desk, card or Computers page)` |
| window `Runner version` / `Runner account` | `Guildwise app version` / `Account the Guildwise app uses` |
| window `This browser is not paired with this runner (or it was forgotten).` | `This browser is not paired with the Guildwise app on this computer (or it was forgotten).` |
| window `Open this page at the 127.0.0.1 address the runner shows.` | `Open this page at the 127.0.0.1 address the Guildwise app shows.` |
| window `Turn on "…" on the website: Workstations page, this computer, DevOps engineer.` | `… on the website: Computers page, this computer, DevOps engineer.` |
| server `The approvals page moved to another port. Restart the runner and open the new link.` | `… Restart the Guildwise app and open the new link.` |
| api `A private Docker shared with another runner on this computer` | `A private Docker shared with another Guildwise app on this computer` |
| api `Accepts that the runner has full control of this computer` | `Accepts that the Guildwise app has full control of this computer` |
| `buildProgram().description('Guildwise HQ runner')` | `description('The Guildwise app')` (the program name `aom-runner` stays) |
| admin `the runner user does not need read access to itself` | `the Guildwise app's own user does not need read access to itself` |
| admin `${mounts[0]} is still mounted inside ${u.home} (rootless Docker or a sandbox)` | `… (rootless Docker or a private space)` |
| busy map `workstation setting` / `runner config` / `runner local fallback` | `computer setting` / `Guildwise app setting` / `Guildwise app fallback` (keys unchanged; `platform cap` and `shared with other pairings` stay) |

### 4.2 Scope rule: which strings to change

A string is in scope when a person can read it. That means one of:

- terminal output of a command a person runs (2.2);
- `--help` text;
- the approvals window;
- a text the runner sends that the web, the desktop app or the Desk shows: doctor and preflight check titles,
  details and fixes, readiness lines, hold summaries, details and reasons, safety rows, the busy label,
  `update.detail`, and refusal reasons of approvals.

Everything in 2.3 stays. When a string is read both by an agent and by a person (for example a hold reason that also
lands in a shift), treat it as text for people.

Supervisor notes written only into agent sessions are out of scope. Do not chase `shifts/supervisor.ts`,
`runs/manager.ts`, `chat/chat.ts`, `adapters/**`, `aom/**`, `devops/guard.ts` or `box/**` beyond the busy label.
Those files are mostly agent and log texts. Name in the handoff any text for people found there and left unchanged.

### 4.3 The typed acceptance sentence (planner question 1)

Decision (no owner input needed: the card says "display name becomes Balanced", and the value stays):

```ts
// trust-profile.ts
/** What the owner types to choose Balanced (exact, case-sensitive). The older sentence is still accepted. */
export const STANDARD_ACCEPT_PHRASE = 'I accept Balanced';
/** The 1.x sentence, still accepted so an owner who follows older instructions is not refused. Never shown. */
export const STANDARD_ACCEPT_PHRASE_OLD = 'I accept the Standard profile';
export const isStandardAcceptance = (typed: string): boolean =>
  typed === STANDARD_ACCEPT_PHRASE || typed === STANDARD_ACCEPT_PHRASE_OLD;
```

- `setup/trust.ts:91` uses `isStandardAcceptance(typed)`. The prompts show only the new sentence:
  `Type "I accept Balanced" to choose Balanced, or press Enter for Strict:`.
- Both checks stay exact and case-sensitive, with no flag, no environment variable and no server field. The safety
  property ("only a person at this keyboard") is unchanged.
- Why also accept the old sentence: behaviour must not change for someone who types the sentence from older
  instructions (docs/RUNNER.md is a developer document and out of scope, so it may still show the old sentence).
- The window has no typed sentence (A6: it asks for the passkey) and already says "Balanced", so it needs no change.
- Tests in `setup-trust-profile.test.ts`, `trust-profile.test.ts`, `safety-presets*.test.ts`, `window-page.test.ts`
  and `window-server.test.ts` that type or show `STANDARD_ACCEPT_PHRASE` use the constant. Add one case where the old
  sentence is still accepted and one where a different sentence is refused (Strict).

### 4.4 The CEO name (planner question 2)

The runner does not receive the configured CEO name (2.5). Adding it to `SetupOffersWire` would touch the server and
the protocol for two sentences, which is beyond a text card. So the runner writes no name:

- `setup.ts:281`: `Involvement: ${title} for ${orgName}. You can change what comes to you later on the website, in Settings for your CEO.`
  The same pattern applies to l.295.
- `policy/maintenance.ts:67-68`: "Your CEO runs a named repair of a card branch or worktree when DevOps is stuck,
  offline or itself the problem."
- Keep the maintenance sentence (l.34) in line with `MAINTENANCE_WORDS` (GWP-834 owns it). If 834 has reworded
  "Ada" there, use the same words.
- `devops/repair/words.ts` texts go to shifts and stay.

### 4.5 The shared busy label

In `packages/shared/src/protocol/runner.ts`, change only the values of `SHIFT_LIMIT_SOURCE_LABEL`. The keys stay.

- Update the runner tests that assert the label (`test/shift-limit.test.ts`), and the server tests that assert the
  same words (`apps/server/test/full-capacity-report.test.ts`, `shift-limit-unit.test.ts`). That is a test-only change
  in the server.
- GWP-833's web-only label map then shows the same words. Do not touch the web.
- If GWP-833 has not merged yet and `ShiftLimit.tsx` still reads the shared map, also update the expected words in
  `apps/web/src/test/shift-limit.test.tsx` (test only). Check `hygiene.test.tsx` and `sandbox.test.tsx` too: they
  match one of the phrases, but they may only mention it in a fixture.

### 4.6 Tests (T2): `apps/runner/test/plain-words.test.ts` (new) plus updated tests

Helper (in the test folder, so GWP-838 can import or copy it):

```ts
/** Old words a person must not read in the Guildwise app's messages. */
export const OLD_WORDS =
  /\b(workstations?|runners?|installers?|sandbox(?:es|ed)?|unsandboxed|dedicated user|distros?|ceo agent|standard profile)\b/i;
/** "Standard" as the profile's name (case-sensitive, so plain "standard input" is not a hit). */
export const OLD_PROFILE_NAME = /\bStandard\b/;
/** Names that may show an old word (commands, users, files, flags, env vars, system names). Each with its reason. */
const NAMES: RegExp[] = [
  /`[^`]*`/g,                                      // anything in backticks is a name or command
  /\bguildwise-runner(?:-[a-z0-9-]+)?\b/g,         // the command, the app's own user, instance users, the WSL distribution
  /\baom-runner\b|\.aom-runner\b/g,                // program name and data folder
  /--[a-z][a-z0-9-]*/g,                            // flags (--runner-user, --wsl-distro)
  /\b[A-Z][A-Z0-9_]{2,}\b/g,                       // env vars (WSL_DISTRO_NAME, AOM_RUNNER_HOME)
  /(?:~|\.{0,2})?\/[\w.@/-]+/g,                    // paths (/usr/bin/sandbox-exec, ~/Library/…runner.plist)
  /\b[\w.-]+\.(?:md|json|plist|log|pem|service)\b/g,  // file names
  /Guildwise HQ runner/g,                          // the Windows task name
];
export function oldWordsIn(text: string): string[] { /* strip NAMES, then collect OLD_WORDS matches per line */ }
```

Notes on the helper:

- `oldWordsIn` collects the matches of both regexes after the names are stripped.
- Any exception beyond `NAMES` goes into a short `ALLOWED` array of `{ text, reason }` entries. A third-party term
  such as "GitHub Actions runner" is a typical entry.

Cases. Each case renders real output with the fixtures the existing tests already use, then expects
`oldWordsIn(output)` to equal `[]`:

1. **Setup.**
   - `standardBlock()` for Strict and for Balanced, with and without new repositories (fixtures from
     `setup-trust-profile.test.ts`).
   - `safetyQuestionLines()`, `involvementQuestionLines()`, and the screen lines of `screen.ts`.
   - A guided run and a classic run of `runSetup` with the fake deps of `setup.test.ts`/`setup-guided.test.ts`,
     collecting every `say`/`note`/prompt text, the summary and the printed admin steps.
   - The help of the `setup` command.
2. **Trust profile and holds.**
   - Every value of `STANDARD_DESCRIPTION`.
   - `beyondKind()` for each kind under Balanced, and `depsBeyondLine('x')`.
   - The `env-plan` labels for each branch.
   - `withBeyond()` output.
   - The summary, detail and reason of each gate decision in the fixtures of `policy-gate.test.ts`.
3. **Approvals window.**
   - `gwApprovals.renderState`, `pairSteps`, `installerSteps` (waiting, refused) and `headerText` over the fixtures
     of `window-page.test.ts`, scanning the rendered `textContent`.
   - The JSON `error` bodies of `window/server.ts` (`window-server.test.ts`).
   - The settings rows from `window/api.ts`.
4. **Doctor, preflight, readiness.**
   - The lines of `doctor-golden.test.ts`/`doctor-lines.test.ts` (titles, details, fix texts).
   - The `runnerFix` refusal text.
   - Each `readiness.ts` line from `readiness.test.ts`.
5. **CLI help.** Walk `buildProgram()` recursively and scan each command's `helpInformation()`. Flags and values are
   stripped by `NAMES`.
6. **Admin tool.** The usage text and a sample of `AdminError` messages via the existing harness of `admin-tool.test.ts`.
7. **Planted check.** Assert that `oldWordsIn('Restart the runner')` and `oldWordsIn('not part of the Standard profile')`
   are non-empty. Assert that `oldWordsIn('run \`guildwise-runner setup\` as guildwise-runner-uat')` is empty.

Existing tests: update every assertion of a rewritten text to the new text. Do not loosen an assertion to `toContain`
of a smaller part. Keep the tests that assert commands and names (GWP-799's `runner-command-texts.test.ts`, the
`admin-short-command` and `local-command` tests) exactly as they are.

Run the runner unit suite in the foreground with a hang limit:
`pnpm --filter ./apps/runner exec vitest run`. Run the server tests touched in 4.5 one by one. Do not run the
real-sandbox (`*-real.test.ts`, `*.sshd.test.ts`) or E2E suites; they are for testers. If a test already fails on
the base commit, note it once.

### 4.7 Order of work (one commit per step, each step's tests green)

1. Rebase or merge onto development once GWP-799 has merged (blocked on it). Read 799's changes to the same files first.
2. `trust-profile.ts`, `env-plan.ts`, `gate.ts`, `approvals.ts`, `policy/cli.ts`, `maintenance.ts`, plus 4.3 and their
   tests.
3. `setup/**` and its tests.
4. `window/**` (window.js, api.ts, server.ts, cli.ts) and its tests.
5. `doctor/**`, `preflight/fixes.ts`, `health/readiness.ts` and their tests (the golden output).
6. `cli.ts`, `up.ts`, `pair-request.ts`, `leave-command.ts`, `connection/leave.ts`, `pairings.ts`, `update/**`,
   `apps/cli.ts`, `signing/**` (CLI output only).
7. `admin/guildwise-admin.cjs` and the admin tests.
8. The shared busy label (4.5).
9. `plain-words.test.ts` (4.6), then the full runner unit suite.

## 5. Risks

- **R1: conflicts with GWP-799/827/829/821.** Mitigated by the block on 799 and the file split in 2.4. On conflict,
  keep the other card's commands and code and redo only the words.
- **R2: one-time re-ask of open held items after the update (2.6).** Expected, and it fails closed. Do not "fix" it
  by changing `heldVersion`. Say it in the handoff and the release note.
- **R3: a reader matching runner text.** Mitigated by 2.7. The busy prefix stays.
- **R4: meaning drift in long setup and admin texts.** Rewrite sentence by sentence and read each changed block whole.
  Keep the setup screen columns aligned (`screen.ts` pads labels), and check the guided and classic output in the test
  snapshot.
- **R5: the scope is open-ended ("runner" is everywhere).** The rule in 4.2 bounds it. Any text for people left in
  out-of-scope files is named in the handoff, not chased.
- **R6: the typed sentence.** Showing a new sentence while accepting the old one is the only input change. Both are
  exact matches, as before.

## 6. Acceptance criteria and the design

| AC | Covered by |
|---|---|
| 1. No message of the runner for people uses workstation, runner, installer, sandbox, dedicated user, distro or "Standard profile", except where a command or file name is shown | 4.1 style rules, 4.2 scope, 4.3 Balanced sentence, 4.5 busy label. Enforced by `plain-words.test.ts` cases 1 to 6 (4.6), with names stripped by `NAMES`. |
| 2. Log lines for developers or agents, command names and flags unchanged | 2.3 and 4.2. Logs, `aom/**`, adapters and prompts are not touched. GWP-799's `runner-command-texts.test.ts` and the existing command tests stay green. Hash functions are untouched (2.6). |
| 3. Sentences read naturally | 4.1 rule 8 and the examples. The reviewer reads each changed block. |
| 4. Runner unit tests asserting these messages are updated and pass on Linux, macOS and Windows CI | 4.6: updated assertions and the new test, with no platform-specific paths in the helper. The full runner suite runs in the build shift; CI covers macOS and Windows. |

## 7. Not in this card (for the handoff)

- Texts that the runner writes only into agent sessions (supervisor notes, `aom` output). They are texts for agents
  and out of scope.
- Server texts (GWP-835) and web texts (GWP-833/834).
- `docs/RUNNER.md` and `apps/runner/README.md`, which are developer documents. They may still show the old typed
  sentence, and 4.3 accepts it.
- Putting the configured CEO name into the runner's setup offers, if the owner wants the name in terminal texts later.
  This would be a protocol and server change.
