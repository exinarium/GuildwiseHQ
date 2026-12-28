# GWP-837: Plain words (6/7), the desktop app uses the new words

Design for the builder. Base commit `7e29e450b`. This is a text-only refactor. No behaviour, identifier, IPC
channel, unit name, file name, URL, CSS class or test id changes.

## 1. Question

Rewrite every text a person can read in the desktop app (`apps/desktop`) with the agreed words, so that it reads
naturally. That covers the setup window, the main window and footer, the tray menu and tooltip, the preflight view
and its Fix buttons, the macOS password prompt, the update banner and the error lines. The agreed words are those in
GW2-01-SPEC section 4:

| Old word | New word |
|---|---|
| workstation | computer |
| runner, installer | the Guildwise app (for the act of installing: "setup", "install") |
| sandbox, dedicated user, distro | private space |
| agents, meaning the whole group | your team (a single agent stays "agent", a plural of individual agents stays "agents") |
| CEO agent | Ada, or the name the customer gave |
| Standard and Strict profile | Balanced and Strict |

The planner left one question open: where would the desktop get the configured CEO name from? Section 2.4 answers it.

## 2. Findings

### 2.1 Where the desktop's texts live

The desktop app keeps almost all of its words as data. There are few inline literals.

| File | What it holds | Old words today |
|---|---|---|
| `src/core/words.ts` | `WORDS`, `passkeyWords`, `linkWords`, `stepTitle`, `stepSentence`, `connectedWords`, `updateWords` | 9 (listed in 4.2) |
| `src/core/fix-plan.ts` | Fix result details | 1: `'The runner did not answer.'` (line 124) |
| `src/core/involvement-step.ts` | `involvementWords`, `involvementFailure` | "Settings > Ada" (line 122), see 2.4 |
| `src/core/safety-step.ts` | `safetyWords`, `chooseFailure` | none |
| `src/core/tray-model.ts` | tray tooltip and items (all from `WORDS`) | none |
| `src/core/setup-steps.ts` | `STATE_LABELS` | none |
| `src/main/index.ts`, `src/main/updates.ts` | no visible literals. Every hit is an identifier or a comment: the IPC verb `runner`, the unit `guildwise-runner`, the label `com.guildwisehq.runner`, `WSL_DISTRO`, `installerUrl` | none |
| `src/renderer/App.tsx`, `InvolvementChoice.tsx`, `SafetyChoice.tsx`, `MaintenanceNote.tsx`, `index.html` | render the constants above. Inline: "Setting" (table header), "Guildwise setup" (title) | none |
| `apps/desktop/package.json` `description` | becomes the deb/rpm Description and the Linux menu entry's Comment | "installs and manages the runner" |
| `src/core/app-api-client.ts:94` | `AppApiError` message `the runner answered …`. **Never shown**: every caller maps the error to a reason code or to `WORDS.*` (checked: no `e.message` reaches the window, the tray or a dialog) | internal, leave it |

The desktop app has no Electron `dialog`, `Notification` or `showErrorBox` calls. Errors show as the banner, line
callouts and toasts in the window, and all of them take their words from the tables above.

### 2.2 Texts the desktop shows but does not own

**Shared constants in `packages/shared`.** The desktop renders these, and so does the web:

| Constant | Desktop use | Old words |
|---|---|---|
| `WIN_SETUP_TEXT` (`setup/windows.ts`) | Windows setup panel, `olderRunner`, `itNote` (also copied to the clipboard by `main/index.ts:351`), `featureNotFinished`, guide | `olderRunner`: "A runner is already set up in {distro}. Use the terminal installer to move it." `itNote`: "…so the agents can work in their own Linux space…" |
| `OFFICE_TEXT` (`setup/office.ts`) | the office-only choice on Windows | "Agents work there.", "Skip this PC. Agents work on a server you rent." |
| `INVOLVEMENT_WORDS` (`ceo/involvement-words.ts`) | involvement line | "Ada" and "she/her" throughout (2.4) |
| `SAFETY_CHOICE_WORDS`, `MAINTENANCE_WORDS`, `SAFETY_SETTINGS` (`safety.ts`) | safety choice, maintenance note, safety rows | "Docker, for apps your agents build and test", "a repair of hers" |

GWP-834's design (section 2.4 and 4.3) says that GWP-834 owns the shared texts the web shows, explicitly
`setup/windows.ts`, `setup/office.ts`, `safety.ts` and `ceo/involvement-words.ts`. It also says that 836 and 837 must
not reword those constants again. To avoid two cards editing the same lines, **this card depends on GWP-834**
(recorded). Once GWP-834 has merged, the builder checks the desktop-used fields above. Some fields are rendered
**only** by the desktop (`WIN_SETUP_TEXT.olderRunner`, `WIN_SETUP_TEXT.itNote`), so GWP-834's builder may have
skipped them. The builder rewrites only the fields that still carry an old word, using the texts in 4.3.

**Runner-supplied data (GWP-836's).** This includes preflight check titles and details (`check.title`,
`check.detail`), `guildwise-admin fix` result details, installer progress details (`installView`), safety row labels
and values, and the runner's reason `detail`s. The desktop shows them as they arrive. It must not reword them or
filter them. The current runner sends Balanced/Strict for the profile row (`apps/runner/src/setup/safety-rows.ts`).
The preview table only exists on runners that already speak Balanced/Strict, so the desktop never shows "Standard".
Nothing changes for it here.

**Fix hints** come from `packages/shared/src/preflight/fixes.ts` (GWP-834, and also GWP-827/GWP-799). The desktop
renders them unchanged.

### 2.3 The Guildwise app talking about itself

The desktop **is** the Guildwise app. Its window already calls the background service plain "Guildwise": "Guildwise
is running", "Guildwise is stopped", "Guildwise could not start.", "Guildwise is not set up yet.", and the tray tooltip
"Guildwise: …". So the sentence "The Guildwise app did not answer" would be odd inside the app itself. GWP-832's
guide gives the rule: contrast the window with the background program instead of using two names. Inside the desktop
app:

- the background program is **Guildwise** (as the state words already say);
- the program as a whole, in text aimed at another place (the web page, the server), is **the Guildwise app**;
- the program as something someone installs or updates is **the app** on second mention (already used: "the app
  keeps running version …").

### 2.4 The CEO name (planner's question)

- The desktop gets organization data only from the runner's loopback app API. The involvement report
  (`AppInvolvementSchema`) carries `orgId`, `orgName`, `level`, `devopsOffer` and `rows`. **It has no CEO name.**
- The runner gets it from the server's setup offers (`SetupOffersWireSchema` in
  `packages/shared/src/protocol/security.ts`, built in `apps/server/src/commands/setup-offers.ts`, stored by
  `apps/runner/src/setup/offers.ts`). **These do not carry the CEO name either** (only the DevOps agent's name).
- So the desktop cannot know a configured name today. To pass it through, four modules would change: the server
  query, the shared wire schema, the runner's offers file and app API, and the desktop schema. That is a protocol
  addition, and this card's constraints rule it out ("API … fields … must NOT change"; "Behaviour must not change").
  The runner's terminal setup has the same gap (`trust.ts`, `setup.ts`: "Settings > Ada"), so this is one cross-module
  feature, not a desktop text.

**Decision:**

- In this card the desktop keeps **"Ada"**. That is the default CEO name and the same fallback GWP-834 adopts
  (`DEFAULT_CEO_NAME = 'Ada'`).
- The desktop writes no new CEO text, and it never writes "CEO", "your CEO" or "she/her" for Ada.
- A backlog suggestion covers carrying the name: setup offers → runner app API → desktop and terminal setup, then
  `withCeoName()` at render.
- The desktop's own CEO texts are only `involvementFailure('closed')` ("…Change it in Settings > Ada.") and what it
  shows from `INVOLVEMENT_WORDS` (GWP-834's). There are no other CEO mentions in `apps/desktop/src`.

## 3. Options

| Option | What | For | Against |
|---|---|---|---|
| **A. Rewrite in place (recommended)** | Edit each string where it is: `words.ts`, `fix-plan.ts`, `package.json`. Shared fields only if GWP-834 left them. | Smallest diff. Follows the convention (desktop words already live in `words.ts`). Keeps the `undrawn` markers. Easy to review sentence by sentence. | Needs GWP-834 merged first for the shared fields. |
| B. Also rewrite the shared constants now, without waiting | The desktop card edits `setup/windows.ts`, `setup/office.ts` and the others. | No wait. | Conflicts with GWP-834, which owns those lines by its approved design and will reword the same strings. Double work and a merge conflict. |
| C. Scripted swap | sed `runner→Guildwise app` and so on. | Fast. | The card forbids it. It would break `runnerNoAnswer` keys, the `runner` IPC verb, `guildwise-runner` names and the grammar. |

Recommendation: **A**, with the dependency on GWP-834.

## 4. Design

### 4.1 Style rules (the same as GWP-833/834, plus 2.3)

1. "workstation" → "computer"; "Workstations page" → "Computers page".
2. "runner" → "Guildwise" for the background program inside the app (2.3); "signed runners" → "signed versions of the
   Guildwise app"; "the terminal installer" → "the terminal setup".
3. "sandbox", "dedicated user", "distro", "Linux space" (meaning the isolation) → "private space". Keep "Linux" where
   the text says what is installed ("the Linux feature", "in Linux").
4. "the agents" or "agents" as the whole group → "your team", with singular verbs and "it/its" ("Your team works in
   its own private space"). Individual agents stay "agents".
5. CEO: see 2.4. Keep "Ada"; never "the CEO"; repeat the name instead of "she/her" in any sentence you touch.
6. Keep every `// undrawn` marker on the lines that have one, and keep the `undrawn` header in `words.ts`. Drawn step
   titles that change keep no marker, and the report lists them for the owner (section 7).
7. Never touch identifiers: the keys (`runnerNoAnswer` stays as a key), the `runner` IPC verb in `preload/index.ts`
   and `main/index.ts`, `RunnerBar`, the `runner`/`runner-*` CSS classes, the `older-runner` phase, `WSL_DISTRO`,
   `guildwise-runner`, `com.guildwisehq.runner`, `installerFile`/`installerUrl`, `/install/app/`, the fix-plan
   `runAs: 'runner'` and `plan.runner`, the `signed_runner_required` code, and the progress step id `sandbox`. Comments
   may stay as they are. They are developer text and out of scope.

### 4.2 Exact new texts (desktop-owned)

`apps/desktop/src/core/words.ts`:

| Key | Today | New |
|---|---|---|
| `WORDS.runnerNoAnswer` | The runner did not answer. | Guildwise did not answer. |
| `WORDS.installPromptMac` | Enter your password once, to create the agents' separate account. | Enter your password once, to create your team's separate account. |
| `WORDS.linkFallback` | Type the code from the Workstations page instead. | Type the code from the Computers page instead. |
| `passkeyWords.failed('unavailable')` | The runner did not answer. Nothing was saved. | Guildwise did not answer. Nothing was saved. |
| `linkWords.failed('signed')` | This server accepts only signed runners. Set up this computer again from the Workstations page. | This server accepts only signed versions of the Guildwise app. Set up this computer again from the Computers page. |
| `stepTitle('separation','win32')` | Turn on the Windows feature that keeps agents separate | Turn on the Windows feature that keeps your team separate |
| `stepTitle('separation','darwin')` | Create a separate account for the agents | Create a separate account for your team |
| `stepTitle('separation','linux')` | Install the sandbox and a separate account for the agents | Install the tools and the separate account that keep your team apart |
| `stepTitle('private-space')` | Build the agents' private space | Build your team's private space |
| `stepSentence('separation','win32')` | Agents work in their own Linux space. They cannot see your documents or your Windows files. | Your team works in its own private space, in Linux. It cannot see your documents or your Windows files. |
| `stepSentence('separation', other)` | Agents cannot see your documents or your own account. | Your team cannot see your documents or your own account. |

Optional comment fix (no behaviour): the `updatesPaused` trailing comment "the runner's wording" may become "the same
wording as the Guildwise app's own". It is a comment only.

`apps/desktop/src/core/fix-plan.ts:124`: `'The runner did not answer.'` → use `WORDS.runnerNoAnswer` (import from
`./words.ts`), so the two places cannot drift apart. Check first that `fix-plan.ts` has no import cycle with
`words.ts`. `words.ts` imports only types, so there is none. If you prefer no new import, write the literal
`'Guildwise did not answer.'`.

`apps/desktop/src/core/involvement-step.ts:122`: no change (2.4). "Settings > Ada" stays, because Ada is the default
name. Add the backlog item's id to the handoff.

`apps/desktop/package.json` `description`: "The Guildwise desktop app: installs and manages the runner on this
computer" → **"The Guildwise app: sets up this computer for your team and keeps it connected"**. The sandbox may
refuse writes to `package.json`. If the Edit tool is refused, do not install anything and do not ask for a package
change. Say so in the handoff, and the line stays for a follow-up. The rest of the card does not depend on it.

### 4.3 Shared fields the desktop shows (only if GWP-834 left them)

After `aom git merge-main` (GWP-834 merged), check these fields. Change a field only if it still carries an old word:

| Field | New text if still old |
|---|---|
| `WIN_SETUP_TEXT.olderRunner(distro)` | `An older Guildwise app is already set up in ${distro}. Use the terminal setup to move it.` |
| `WIN_SETUP_TEXT.itNote` | "…so your team can work in its own private space in Linux, cut off from Windows. After that, nothing runs as administrator." (the rest unchanged) |
| `OFFICE_TEXT.noAdmin.otherComputerDetail` | Your team works there. You still run everything from this PC. |
| `OFFICE_TEXT.virtualization.serverDetail` | Skip this PC. Your team works on a server you rent. |

`OFFICE_TEXT.office.detail` ("Agents that write, research and answer…") describes individual office agents, not the
group, so it stays. `officeRefusal()` is not used by the desktop (web and server only), so it is GWP-834's.

If GWP-834 already changed them, take its words as they are. Do not reword them again (GWP-834's rule).
`INVOLVEMENT_WORDS`, `SAFETY_CHOICE_WORDS`, `MAINTENANCE_WORDS` and `SAFETY_SETTINGS` are GWP-834's. The desktop
takes them as they are.

### 4.4 Tests

The baseline on `7e29e450b` is `pnpm --dir apps/desktop exec vitest run`: 16 files, 272 tests, all passing.

1. **Update the existing literal assertions:**
   - `test/core.test.ts:53`: the Windows separation sentence → the new sentence.
   - `test/core.test.ts:60`: `'Create a separate account for the agents'` → `'Create a separate account for your team'`.
   - `test/windows-flow.test.ts:707`: `'Skip this PC. Agents work on a server you rent.'` → GWP-834's merged text. If
     GWP-834 already updated this desktop test, leave it.
   - The other tests compare against `WORDS.*` and follow by themselves. The fixture detail "The sandbox may now
     create its private space." (`core.test.ts:314,324`) is runner output used as test data. Leave it.
2. **New `test/plain-words.test.ts`** (covers AC 1 and guards against regressions):
   - Collect every visible desktop text: all string values of `WORDS`; `passkeyWords.create(os)` for the three
     systems, plus `waiting`, `opened`, `done('X')`, `doneNoName`, and `failed(r)` for every reason including an
     unknown one; `linkWords.*` for every reason; `stepTitle`/`stepSentence` for every `PreflightStepId` × the three
     systems; `connectedWords(os,'X')`; `updateWords.*`; `safetyWords.*`, `chooseFailure` for `closed` and
     `not_paired`; `involvementWords.*`, `involvementFailure` for its three codes; `STATE_LABELS`; the tray model for
     every `ServiceState` (tooltip and labels); `WIN_SETUP_TEXT.olderRunner('Ubuntu')`, `WIN_SETUP_TEXT.itNote`,
     `WIN_SETUP_TEXT.featureNotFinished`; the `OFFICE_TEXT` strings; the fix-plan detail when the runner does not
     answer (call the planner with a `runnerFix` that rejects).
   - Assert that none matches
     `/\b(workstations?|runners?|installers?|sandbox(e[sd])?|dedicated user|distros?|standard profile)\b/i`, and that
     none contains "the agents", "Agents work", "agents'" or "the CEO".
   - Allowed: nothing in this list (the desktop shows no command or file name in these texts). If a later text must
     show `guildwise-runner`, put it in an explicit allow-list with a comment.
3. A tray test (if `trayModel` has none that asserts the words) is not needed. The texts are unchanged, and
   `plain-words.test.ts` covers them.
4. Run `pnpm --dir apps/desktop exec vitest run` (unit tests only) and `pnpm --dir apps/desktop exec tsc --noEmit`
   (or the package's typecheck script). Also run `pnpm --dir packages/shared exec vitest run` **only if** you edited a
   shared field in 4.3. No E2E: the desktop app has no E2E specs, and the help E2E (`e2e/tests/desktop-app.spec.ts`)
   quotes the window words "Fix all", "Try again as administrator", "Set up this computer" and "Pairing code", which
   do not change.

### 4.5 Risks

- **Conflict with GWP-834 on shared texts.** This is handled by the dependency and the "only if left" rule in 4.3.
- **Conflict with GWP-827/GWP-799 (fix hints).** No desktop file is shared with them. A merge of main before the
  build is enough.
- **Drawn words changed.** The separation and private-space step titles and the separation sentences are drawn on
  fr-04/fr-11. The card overrides the boards (Agents → Team). Section 7 lists them so the owner can check them at UAT.
- **Linux step title length.** The new Linux title is longer. The step list wraps already (CSS `.steps`), so there is
  no layout change. Check it in the manual pass.
- **`package.json` write refused.** See 4.2. This is not a blocker.

## 5. Acceptance criteria → design

| Criterion | Where |
|---|---|
| 1. No visible text of the desktop app uses workstation, runner, installer, sandbox, dedicated user, distro or "Standard profile", except a command or file name | 4.2 (desktop-owned texts), 4.3 (shared fields after GWP-834), 2.2 (runner data is GWP-836's), test 4.4.2 |
| 2. Sentences read naturally | 4.1 rules, exact texts in 4.2/4.3, 2.3 (how the app names itself) |
| 3. Desktop tests asserting these texts are updated and pass | 4.4.1, 4.4.4 |
| Requirement: Agents (group) → Team | `stepTitle`/`stepSentence`/`installPromptMac` (4.2), office texts (4.3) |
| Requirement: CEO → configured name | 2.4: not reachable on the desktop without a protocol addition. "Ada" (default) stays, and a backlog item covers it |
| Requirement: Standard → Balanced | Already Balanced/Strict everywhere in the desktop (`presetName`, runner rows) (2.2) |

## 6. Files to change

- `apps/desktop/src/core/words.ts`
- `apps/desktop/src/core/fix-plan.ts`
- `apps/desktop/package.json` (`description` only, if writable)
- `apps/desktop/test/core.test.ts`, `apps/desktop/test/windows-flow.test.ts` (if still old)
- `apps/desktop/test/plain-words.test.ts` (new)
- Only if GWP-834 left them: `packages/shared/src/setup/windows.ts`, `packages/shared/src/setup/office.ts` (the
  fields in 4.3)

No change: `main/index.ts`, `preload/index.ts`, `renderer/*.tsx`, `tray-model.ts`, `installer.ts`,
`windows-flow.ts`, `windows-setup.ts`, `controller.ts`, `safety-step.ts`, `involvement-step.ts`. Their visible
words come from the files above, and their old-word hits are identifiers or comments.

## 7. For the owner at UAT (drawn words that change)

- Step 2 on Windows: "Turn on the Windows feature that keeps your team separate"
- Step 2 on a Mac: "Create a separate account for your team"
- Step 2 on Linux: "Install the tools and the separate account that keep your team apart"
- Step 3: "Build your team's private space"
- Under step 2 on Windows: "Your team works in its own private space, in Linux. It cannot see your documents or your
  Windows files."
- Under step 2 on a Mac and Linux: "Your team cannot see your documents or your own account."
- The background program is called "Guildwise" inside the app ("Guildwise did not answer.").
- The CEO stays "Ada" in the desktop until the name is carried to the computer (backlog).
