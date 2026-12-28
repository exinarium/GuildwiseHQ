# GWP-835: plain words in e-mails, notifications, installer output and server messages

Design for part 4 of 7 of "Plain words everywhere" (parent GWP-792). Base: `development` at 0cde6cfa4.

## 1. The question

Every text the server sends or renders for people must use the agreed words (GW2-01-SPEC section 4):

| Old | New |
|---|---|
| workstation | computer |
| runner, installer | the Guildwise app (the terminal script: "setup", see 5.2) |
| sandbox, dedicated user, distro | private space |
| Agents (the group, the page) | Team. One agent stays "agent", and plural "agents" in a sentence stays. |
| CEO agent | the configured CEO name, "Ada" only when none is set |
| Standard / Strict profile | Balanced / Strict |

That covers e-mails, desk notices raised by the server, push texts, the installer scripts' output, and error messages the web app shows as they are. Code names, database values, API fields, event names, error codes, commands, flags, file names, paths and URLs stay.

## 2. Findings

### 2.1 Size: much larger than the planning estimate

The planning note estimated 20 to 40 files. A scan of single-line string literals in `apps/server/src` that hold an old word gives **about 600 candidate lines in about 160 files**, before multi-line strings. It excludes `assistant/pack`, comments and SQL. Many of these are agent-facing or code values that stay, but several hundred are real texts for people. On top of that come the installer templates:

| Area | Candidate lines (old word in visible output) |
|---|---|
| `installer/templates/common.sh` | ~150 of 513 matching lines (the rest are variables, functions, flags, paths, comments) |
| `installer/templates/windows.ps1` | ~60 of 194 |
| `installer/templates/linux.sh`, `macos.sh` | ~25 together (mostly step titles and service lines) |
| `installer/render.ts` | 1 (the banner) |
| `mail/*`, `cloud/mail.ts`, `runner-gateway/signed-sweep.ts` (mail) | ~20 |
| `push/notifier.ts` | 2 (the offline push) |
| `commands/workstation-notices.ts`, `workstation-holds.ts`, `claude-account-notices.ts`, `provider-account-notices.ts`, `desktop-link.ts`, `workstation-setup.ts`, `workstation-retire.ts`, `workstation-serving.ts`, `cloud/service.ts`, `forms-offline.ts` and others | ~120 (desk notice titles and bodies) |
| Error messages in `commands/**`, `routes/**`, `delivery/**`, `queries/**` reached from the web | ~250 (top: `commands/agents.ts` 42, `commands/workstations.ts` 25) |

The card is **large**. It is many small edits, but they span four areas and two languages (bash and PowerShell), and a wrong edit in an installer can change behaviour. Recorded with `aom risk large`.

### 2.2 Step titles in the installers are partly machine keys

- `step "<title>"` (bash) and `Start-Step '<title>'` (PowerShell) print the title and send it as the `step` of a progress report.
- The **server** matches only `installer`, `summary`, `Paired` and `Pairing` (`commands/installer.ts:324-340`).
- The **web** matches only lowercase keys (`linux-feature`, `office`, `office-key`, `check:*`, `doctor:*`). It prints other step names as they are (`AddWorkstationWizard.tsx:472`), so they are visible text.
- The **desktop app** never sees the titles. `app_step_key()` (`common.sh:418-430`) turns titles into the keys `system`, `tools`, `admin`, `download`, `user`, `pair`, `policy`, `service`, which `apps/desktop/src/core/installer.ts:70` reads. It matches titles **by pattern** (`"Downloading the runner"`, `"Looking for an older runner"|"Runner user"`, `"Starting the runner"*`).
  - Trap: renaming a title without updating `app_step_key` in the same commit silently breaks the desktop app's six lines. The keys on the right must not change.
- The Windows script's `GWAPP` events carry titles too, but the desktop app reads only `type` (`win-script.ts:53-66`). No key there.
- Keys that must stay exactly: `installer`, `summary`, `Paired`, `Pairing`, `Connected`, `app-link`, `connected`, `doctor:*`, `check:*`, `linux-feature`, `office`, `office-key`, `Service`, `Code folders`.
  - `report "Runner" info …` (`common.sh:1065`) is matched nowhere and may become `"Guildwise app"`.
- The `summary` detail prefixes `success` and `failed: ` are parsed and must stay.

### 2.3 Strings that code compares are machine values

`sessions/turns.ts:65` compares runner errors with `'workstation offline'` and `'runner stopped'`. Strings like these come from the Guildwise app, and changing them breaks retries. Rule for the builder: before changing a string, search `apps/*/src` and `packages/*/src` (not tests) for its exact text. If code compares or matches it anywhere (TS, SQL `LIKE`, bash `case`, PowerShell `-match`), it is a machine value and stays. Only two such comparisons turned up (`turns.ts:65`, and `app_step_key` above); a desk-title `LIKE` was not found.

E2E: `e2e/tests/workstation-disk-guard.spec.ts:22` looks for a desk item containing `Low disk space on ${NAME}`. That title has no old word, so keep it word for word. `e2e/tests/installer.spec.ts:156-162` posts its own fake step `'Downloading the runner'` and reads it back. It keeps passing whatever the scripts say, so no spec change is needed (an optional fixture refresh for the tester).

### 2.4 The CEO name

- **Push texts already do it right.** `deskPushText` takes `adviserName` from `CEO_NAME_SQL` (`push/ceo-name.ts`) and falls back to `'Ada'` (`watch-text.ts:25,219`). Every caller selects `ceo_name`: `notifier.ts:177,313`, `follow-up.ts:187`, `desk-actions.ts:115`, `watch/prompts.ts:31`, and `direct-answers.ts:331` through `loadDeskItemForPush`.
- **E-mails do not.**
  - `mail/ceo.ts:7-11` headings say "Your CEO needs you", "Urgent: your CEO needs to tell you something" and "A task you gave your CEO is done". The note says "From X, your CEO. Notification settings are on the CEO page."
  - `ceo/notify.ts:156` and `ceo/report.ts:366-367` fall back to `'Your CEO'`.
  - `ceo/report.ts:47-54` already has a private `ceoNameOf()` with the right `'Ada'` fallback.
  - The fallback line "Generated by the server: your CEO was not available." appears in `mail/ceo.ts:79` and `ceo/report.ts:108`.
- `push/watch-text.ts:29` (test push text "the advice of your CEO") names no CEO. It is a per-user test with no organization, so it stays.

### 2.5 "guild of AI agents"

`mail/templates.ts:24,28,83,84`: "your guild of AI agents" is the product tagline, and plural "agents" in a sentence is allowed (GWP-832 4.5). It stays. The same goes for `blog-mail.ts:39`.

### 2.6 Words already settled elsewhere (reuse, do not invent)

- Runner setup already asks "Balanced or Strict" (`apps/runner/src/setup/trust.ts:114`, `safety-rows.ts:44`). The installer note at `common.sh:1792` still says "Standard".
- The 2.0 words in shared code: "the private space", "the agents' private space" (`shared/ceo/involvement-words.ts`, `desk/levels.ts`), "The Guildwise app on X is too old" (`shared/bootstrap/words.ts:253`), "Add a computer" and Settings › Computers (`render.ts:205`).
- GWP-832's phrasebook (help) is on its branch. This design uses the same choices so help can quote the installer lines: "the installer" becomes "setup", and "WSL distribution" becomes "its own Linux inside WSL2".

### 2.7 Overlapping cards

| Card | State | Overlap | Decision |
|---|---|---|---|
| GWP-796 installer waits (Linux, Mac) | test | Many `common.sh`/`linux.sh`/`macos.sh` output lines | **Dependency recorded**: build after it merges and keep its new wait wording, reworded with the new words. |
| GWP-799 commands shown in texts | review | Server and installer texts that print a command | **Dependency recorded**. Its commands stay exactly as it leaves them. |
| GWP-797, GWP-814 installer-wait follow-ups | held | `windows.ps1` and wizard texts | No dependency: they are held and would stall this card. Whichever lands second rewords the other's new lines with the phrasebook (section 5). |
| GWP-833/834 web | design or build | Web labels this card quotes ("Add a computer", "Computers", the Team page, Settings labels) | Read the label from the web code at build time. If GWP-834 has not renamed a label yet, describe the place without quoting the old label. |
| GWP-836 runner, GWP-837 desktop | planning | Texts the Guildwise app prints, including server messages on `/api/runner/*` | Out of scope here (section 3). |
| GWP-838 automatic check | design | Scans the same paths | Already depends on this card. |

## 3. Scope: what counts as "a text the server sends or renders for people"

**In scope (change):**

- **S1 Installer output**: every line a person sees while the script runs.
  - bash: `say`, `note`, `good`, `warn`, `step`, `step_ok`, `step_warn`, `die` (both arguments), `ask_yn`, `ask_typed_yes`, `ask_text`, `ask_secret` prompts, `printf` to the terminal, `print_help`, `summary`, `help_footer`, and the **detail** (third argument) of `report`.
  - PowerShell: `Write-Host`, `Write-Info`, `Write-Good`, `Write-Warn`, `Start-Step`, `Complete-Step`, `Stop-Install` (both arguments), `Stop-Office`, `Request-Restart`, `Show-NeedsYou`, `Read-Host` prompts, the lead text of `Format-WslFailure`, and the detail of `Send-Report`.
  - The banner in `render.ts`, which people are told to read before they run the script.
- **S2 E-mails**: subject, preheader, heading, body, CTA label and note of every mail built in `mail/*`, `cloud/mail.ts`, `runner-gateway/signed-sweep.ts` (`runnerReinstallMail`), `commands/workstation-notices.ts` (mail part), `auth/security-mail.ts` and `public-forms/*`, in both html and text variants.
- **S3 Push texts**: `notifier.ts` offline push (title and body). The `deskPushText` texts have no old words; their body reuses the desk title and body from S4.
- **S4 Desk notices the server raises**: `title`, `body`, option labels and `detail` of desk items the server writes itself, mostly about computers, the Guildwise app and sign-ins. Find them with the scan in 6.1.
- **S5 Server messages shown as they are**:
  - The message (first argument) of `badRequest`, `conflict`, `forbidden`, `notFound`, `gone`, `unprocessable`, `HttpError`, and `new …Error(msg)` that reach routes under `/api/**` used by the web or phone. Not `/api/runner/**`, not the public API (`public-api/**`, `routes/public-api/**`), not `runner-gateway/**`.
  - Plain strings stored for display that the web renders as they are (for example `schedule-delivery.ts` `fail('the workstation … did not answer')` becomes `last_error`).

**Out of scope (do not change):**

- Identifiers, SQL, event names and payload keys, error **codes** (the second argument of the helpers above), push `category`, `subject` and `state` keys, desk `subkind`, API routes and fields.
- Commands, flags, environment variables, file and folder names, paths, URLs.
  - Examples: `guildwise-runner`, `aom-runner`, `--runner-user dedicated`, `--new-workstation`, `GUILDWISE_WSL_DISTRO`, `old-runner.tgz`, `install.sh`, `/contact?from=installer`.
  - The Windows task name `"$AppName runner"` (= `Guildwise HQ runner`) and the WSL name `guildwise-runner`.
- Log lines (`ctx.log.*`), audit `reason` values, code comments and `#` comments in the scripts.
- Texts for agents:
  - `assistant/pack/**`, `runner-gateway/brief.ts`, `consult-rpc.ts`, `ledger-rpc.ts`, CEO prompts, shift briefs, role instructions.
  - Desk items whose title or body an agent wrote.
- Messages on `/api/runner/**` (the Guildwise app shows those; GWP-836).
- Existing rows in the database. New notices use the new words; old ones keep theirs.
- The tagline "guild of AI agents".

## 4. Options

| | A. Rewrite in place, file by file (recommended) | B. Central word table (`words.ts` per area) with every text moved into it |
|---|---|---|
| What | Edit each literal where it is, using the phrasebook. Add one small helper for the CEO name. | Move all ~800 texts into constants files first, then rewrite. |
| Risk | Low: a text change only, local and reviewable per file. | High: hundreds of moved strings, a much larger diff, and a structural change the card forbids ("behaviour must not change"). |
| GWP-838 | Scans the source paths as they are. | Would scan the words files only, but the move is a refactor nobody asked for. |
| Installer | Must be in place: the templates are real script files with no placeholders (`render.ts:8-14`). | Not possible for the scripts. |

Option A, with one exception: the CEO name gets one shared helper (5.4), because three places get it wrong today.

## 5. Design

### 5.1 Phrasebook (rewrite the sentence, do not replace blindly)

| Old | New, as it reads naturally |
|---|---|
| workstation / a workstation / workstations | computer / a computer / computers |
| the Workstations page, Add a workstation (page/button) | the Computers page (Settings › Computers), **Add a computer** |
| cloud workstation | cloud computer |
| new workstation (pairing) | new computer |
| the runner (the program on the computer) | the Guildwise app |
| runner X.Y.Z / runner version | Guildwise app X.Y.Z / version of the Guildwise app |
| the runner release (manifest, signature, archive) | the Guildwise app release (its manifest, signature, archive) |
| signed runners / unsigned runner | signed releases of the Guildwise app / an unsigned Guildwise app |
| "Only signed runners" (setting) | quote the label the web shows at build time. If GWP-834 has not renamed it, say "this server accepts only signed releases of the Guildwise app" without quoting the label. |
| the old runner / an older runner | the old Guildwise app / an older Guildwise app (an older install) |
| the runner's Docker / its rootless Docker | the private space's own Docker / its own rootless Docker |
| the installer (the terminal script, self-reference) | setup / this setup / the setup command ("run the setup command again") |
| the Linux installer (run inside WSL) | the Linux setup |
| sandbox / sandboxed / outside the sandbox | private space / inside the private space / outside the private space |
| dedicated user / runner user | the private space (its own user account `guildwise`). Shown names stay names. |
| WSL distribution / distro | its own Linux (inside WSL2); the name `guildwise-runner` stays as a name |
| Agents (group or page), on the Agents page | Team, on the Team page |
| "Agents and workstations" (heading) | "Team and computers" |
| CEO agent / your CEO (as a name) | the configured name (5.4) |
| Standard (profile) | Balanced |
| "Agents cannot start work there" | keep: plural "agents" in a sentence is fine |

Write the name in code style (backticks in mails and desk bodies) where a command, flag or file is meant. Keep the sentence grammatical: articles ("a computer"), plurals, possessives ("the Guildwise app's settings"), capitals at a sentence start ("The Guildwise app …").

### 5.2 S1 Installer output (`apps/server/src/installer/**`)

**Step titles and the desktop map: change both in one commit.**

| bash title today | New title | `app_step_key` key (unchanged) |
|---|---|---|
| Looking for an older runner | Looking for an older Guildwise app | `user` |
| Downloading the runner | Downloading the Guildwise app | `download` |
| Runner user | Private space | `user` |
| Installing the runner | Installing the Guildwise app | `download` |
| Pairing with ${APP_NAME} | (unchanged) | `pair` |
| Starting the runner and checking everything | Starting the Guildwise app and checking everything | `service` |
| all other titles | unchanged (no old word) | |

The new `app_step_key` patterns:

```bash
app_step_key() {
  case "$1" in
    "Checking this"*) printf 'system' ;;
    "Installing the baseline"|"Installing Node"*|"Xcode"*|"Homebrew"|"Checking Docker") printf 'tools' ;;
    "Administrator rights"*) printf 'admin' ;;
    "Downloading the Guildwise app"|"Installing the Guildwise app"|"Installing Claude Code"|"Installing the PDF renderer") printf 'download' ;;
    "Looking for an older Guildwise app"|"Private space") printf 'user' ;;
    "Pairing with"*|Paired|Connected) printf 'pair' ;;
    "Setting local permissions") printf 'policy' ;;
    "Starting the Guildwise app"*) printf 'service' ;;
    *) printf '%s' "$1" ;;
  esac
}
```

Windows titles: "Creating the runner's own Linux ($DedicatedDistro)" becomes "Building the private space (its own Linux, $DedicatedDistro)". "Running the Linux installer inside …" becomes "Running the Linux setup inside …". "Looking for an older runner" becomes "Looking for an older Guildwise app". "Turning on systemd in Ubuntu (so the runner can start by itself)" becomes "… (so the Guildwise app can start by itself)". No code keys on these.

**Representative rewrites.** The builder rewrites every S1 line the same way.

| Where | Today | New |
|---|---|---|
| `render.ts:127` banner | `# Guildwise HQ workstation installer for Linux.` | `# Guildwise HQ setup for Linux: makes this computer ready for your team and installs the Guildwise app.` |
| `common.sh:268` help | `%s installer. Usage: install.sh [options]` | `%s setup. Usage: install.sh [options]` |
| `common.sh:501,507` | `… or run the installer as root …` | `… or run the setup command as root …` |
| `common.sh:716` | `The old runner is still running … The installer does not go on while it runs.` | `The old Guildwise app is still running … Setup does not go on while it runs.` (keep GWP-796's wording of this wait) |
| `common.sh:762` | `Old runner moved to ${dir} (old-runner.tgz …)` | `The old Guildwise app was moved to ${dir} (old-runner.tgz …)` (the file name stays) |
| `common.sh:815` | `The runner cannot run as root.` / `… or use --runner-user dedicated.` | `The Guildwise app cannot run as root.` / `… or use --runner-user dedicated.` (the flag stays) |
| `common.sh:825` | `The runner gets its own user, ${DEDICATED_USER}: no sudo, not in the docker group, its own clones …` | `The Guildwise app gets a private space: its own user account ${DEDICATED_USER}, with no sudo, not in the docker group, and its own clones of your repositories. Your folders stay yours; its work reaches you through git.` |
| `common.sh:916` | `Runner user ${DEDICATED_USER} is ready (home ${home})` | `The private space is ready (user ${DEDICATED_USER}, home ${home})` |
| `common.sh:1017-18` | `Runner ${v} downloaded and verified …` | `Guildwise app ${v} downloaded and verified …` |
| `common.sh:1165` | `Re-linked the same workstation "${name}": its agents, DevOps engineer and switches stay` | `Re-linked the same computer "${name}": its agents, DevOps engineer and switches stay` |
| `common.sh:1173-1177` | `A NEW workstation would be created …` / `Create a NEW workstation? …` | `A NEW computer would be created …` / `Create a NEW computer? …` (and "keeps its workstation" becomes "stays the same computer"; the flag `--new-workstation` stays) |
| `common.sh:1184,1192` | `… on the Add a workstation page …` | `… with Add a computer (Settings › Computers) …` |
| `common.sh:1408,1466,1515` | `Which AI should your agents use?` / `Your agents run on Claude. The runner has its own account …` | keep "your agents" / `… The Guildwise app has its own account on this computer (${RUNNER_NAME}) …` |
| `common.sh:1424,1427` | `… later under Workstations > Model providers.` / `Your runner is too old …` | `… later under Computers › Model providers.` (read the real label from the web) / `Your Guildwise app is too old …` |
| `common.sh:1760` | `… DevOps, deploys and other steps outside the sandbox wait, and sandboxed work keeps running.` | `… DevOps, deploys and other steps outside the private space wait; work inside the private space keeps running.` |
| `common.sh:1792` | `(Standard, accepted by typing one sentence, or Strict: …)` | `(Balanced, accepted by typing one sentence, or Strict: …)` |
| `common.sh:2192-2204` summary | `The runner runs as ${RUNNER_NAME} and works in its own clones …` / `Next: … then hire an agent onto this workstation.` | `The Guildwise app works in its private space (user ${RUNNER_NAME}) on its own clones …` / `Next: … then hire an agent onto this computer.` |
| `common.sh:1065` | `report "Runner" info "existing runner ${before}"` | `report "Guildwise app" info "existing Guildwise app ${before}"` |
| `linux.sh:378` / `macos.sh:252` | `The runner is connected to …`; `report "Connected" ok "runner connected"` | `The Guildwise app is connected to …`; `report "Connected" ok "Guildwise app connected"` (the key `Connected` stays) |
| `windows.ps1:880` | `$AppName: set up this PC as a workstation` | `$AppName: set up this PC as a computer for your team` |
| `windows.ps1:712-713` | `The runner works only in its own clones inside $DedicatedDistro …` | `The Guildwise app works only in its own clones inside its private space ($DedicatedDistro) …` |
| `windows.ps1:1018` | `… the default is a separate guildwise-runner distribution` | `… the default is a private space of its own (guildwise-runner)` |

Other old words in the installers:
- "Contact us: …?from=installer" keeps its URL.
- "Help: …#install-troubleshooting" keeps its URL.
- Comments (`#`) may keep old words: they are developer text. Exception: the `render.ts` banner, which is the text people are told to read.

### 5.3 S2 and S3 E-mails and push

| File | Change |
|---|---|
| `mail/briefing.ts:95` | `heading('Agents and workstations')` becomes `heading('Team and computers')`. |
| `mail/security-notices.ts:46-58` | Subject: `A new computer was added to your account`. Heading: `New computer added`. Facts: `['Computer', name]`, `['Platform', …]`, `['Host name', hostname]` ("Computer name" would now be ambiguous). Body: `A computer was just linked to your account as "${name}". It can run work for the organizations you switch on for it.` The function name `newWorkstationMail` stays. |
| `cloud/mail.ts:15-20` | `Your cloud computer "${name}" is not running.` / `Cards that need this computer wait until it runs again.` / `You receive this because you set up this cloud computer.` |
| `runner-gateway/signed-sweep.ts:235-245` (mail only, not the `/api/runner` errors at 126/141) | Subject: `Reinstall the Guildwise app on ${one name or "N computers"}`. Preheader: `This server now accepts only signed releases of the Guildwise app: your old one was removed.` Heading: `Your computer needs a fresh install of the Guildwise app`. Body: unpaired "the computers below"; facts label `Computer`; `Open the Computers page and add the computer again: setup stops the old Guildwise app, moves its files into a quarantine folder and installs the signed one. Never reuse the old files. If you had given the old app sudo, change your computer password.` Note: `… because a computer of yours ran an unsigned or outdated Guildwise app.` |
| `commands/workstation-notices.ts` (mail and desk) | See 5.5. |
| `push/notifier.ts:613-614` | title `'Computer offline'`. body `` `${w.name} is not connected, so agents cannot start work there.` `` Category `runner_alerts`, subject `ws-offline:…` and state stay. |
| `mail/ceo.ts` | See 5.4. |
| `mail/templates.ts`, `blog-mail.ts`, `layout.ts`, `mailer.ts`, `sender.ts`, `inbound/*` | No change (tagline and plural agents only). `templates.ts:504` is a comment. |

### 5.4 The CEO name (AC2)

One helper, in the module that already owns the CEO name:

```ts
// apps/server/src/push/ceo-name.ts
/** The name a CEO has before the customer gives one (GW2-01 section 4). */
export const DEFAULT_CEO_NAME = 'Ada';
/** The organization's CEO name: the configured agent name, or Ada when none is set. */
export async function ceoName(db: Queryable, orgId: string): Promise<string> {
  const r = await one<{ name: string }>(
    db,
    `SELECT a.name FROM agents a JOIN ceo_settings c ON c.agent_id = a.id WHERE c.org_id=$1`,
    [orgId],
  ).catch(() => null);
  return r?.name?.trim() || DEFAULT_CEO_NAME;
}
```

Use it in these places:
- `ceo/report.ts`: replace the private `ceoNameOf` with the import. The query and behaviour are the same. At `:365-367`, `'Your CEO'` becomes `await ceoName(ctx.pool, orgId)`. At `:108`, "your CEO was not available" becomes `${name} was not available`; the name is in scope where the fallback report is built, or pass it in.
- `ceo/notify.ts:155-156`: `'Your CEO'` becomes `await ceoName(ctx.pool, orgId)`. That function already holds `ceo.agentId`; either form gives the same name.
- `push/watch-text.ts:25`: `DEFAULT_ADVISER` becomes an import of `DEFAULT_CEO_NAME` (same value).
- `mail/ceo.ts`: the headings become functions of the name.

  ```ts
  const kindHeading = (kind: Kind, name: string): string =>
    ({ needs_you: `${name} needs you`, urgent: `Urgent: ${name} needs to tell you something`,
       task_done: `A task you gave ${name} is done` })[kind];
  ```

  - Note: `` `From ${ceoName}. Choose which of these mails you get: ${origin}/org/ceo` ``. Use the address of the CEO page as it is at build time, without quoting a page label GWP-834 may rename.
  - The fallback line `Generated by the server: ${ceoName} was not available.`
  - `KIND_HEADING` keys stay as the `kind` type (`keyof typeof …` becomes an explicit union `'needs_you' | 'urgent' | 'task_done'`).

Before writing, check that `Queryable` and `one` are importable in `push/ceo-name.ts`. Today it holds only a SQL string, and `report.ts` imports them from `../db/sql.ts`. Never hard-code "Ada" in a text where `ceoName()` is available.

### 5.5 S4 Desk notices (and their push bodies)

Rewrite title, body and option labels with the phrasebook. The main files and their texts:

- `commands/workstation-notices.ts`:
  - `Claude login expired on ${computer}`: keep the title. In the body, "set the token in the runner config" becomes "save the token in the Guildwise app's settings". If GWP-799 left a command there, keep that command.
  - `Waiting on ${computer}: …`: no change.
  - `Approvals page could not start on …`: keep, and the command in it stays.
  - The broken clone body: "the runner finds the clone healthy again" becomes "the Guildwise app finds …". The file pattern `*.claude-sandbox-quarantine-*` stays, because it is a file name.
  - `Low disk space on ${computer}: …`: keep the title exactly (E2E 2.3). In the body, "the runner's data" becomes "the Guildwise app's data", and "the runner deletes nothing itself" becomes "the Guildwise app deletes nothing itself".
- `commands/workstation-holds.ts`, `claude-account-notices.ts`, `provider-account-notices.ts`, `desktop-link.ts`, `workstation-setup.ts`, `workstation-retire.ts`, `workstation-serving.ts`, `runner-telemetry.ts`, `cloud/service.ts`, `forms-offline.ts`, `schedule-delivery.ts`, `platform-team/detectors.ts` (platform admin desk) and the rest of the list in 6.1.

Desk subkinds, `subject` dedupe keys and `data` fields stay.

### 5.6 S5 Error messages

- Rewrite the message (first argument) only; the code (second argument) stays.
- Lowercase sentence style stays as the file uses it. Example: `'workstation not found'` becomes `'computer not found'`.
- Work file by file from the scan in 6.1, top files first: `commands/agents.ts`, `workstations.ts`, `workstation-setup.ts`, `workstation-serving.ts`, `runs.ts`, `workstation-retire.ts`, `sharing.ts`, `provider-keys.ts`, `devops.ts`.
- Skip anything only the Guildwise app or an agent receives (3, out of scope).
- If a message names a page or button, use the web label as it is at build time.

### 5.7 Tests (builder)

Update every server test that asserts a changed text; search the test folder for each old string you change. Known ones:
- `installer-render.test.ts` (banner), `installer-help.test.ts` (`… installer. Usage`), and `installer-legacy.test.ts`, `installer-relink.test.ts`, `installer-wsl.test.ts`, `installer-office.test.ts`, `installer-app-mode.test.ts`, `installer-simple-mode.test.ts`, `installer-short-command.test.ts`, `installer-claude-signin.test.ts`, `installer-ai-provider.test.ts` (lines and step titles).
- `push.test.ts`, `notifier-reconnect.test.ts` (`Runner offline`), `push-watch-text.test.ts`.
- `signed-runner-sweep.test.ts` (reinstall mail), `cloud-workstations.test.ts` (mail), `low-disk-notice.test.ts`, `workstation-holds.test.ts`, `workstation-hold-group-text.test.ts`, `p3-ceo-notices.test.ts`, `ceo-*` mail tests, `digest.test.ts`/briefing.

New or extended tests, one per acceptance criterion:

1. **Installer, plain words** (AC1): a new `apps/server/test/installer-plain-words.test.ts`.
   - Render `renderBash('linux')`, `renderBash('macos')` and `renderPowerShell(...)` with fixed params.
   - Extract the visible-output lines: lines that call the functions listed in S1, plus the banner lines.
   - For each line, remove `--flags`, `$VARS`/`${VARS}`, quoted command examples after `run:`/`Run:`/`use:`, URLs, and the names `guildwise-runner`, `aom-runner`, `old-runner.tgz`, `Guildwise HQ runner`, `install*.sh`/`.ps1`.
   - Then assert no match for `/\b(workstations?|runners?|installers?|sandbox(es|ed)?|dedicated user|distros?|ceo agent)\b/i`, and no `\bStandard\b` next to "Strict".
   - Keep a short `ALLOWED` array with a reason per entry.
   - GWP-838 may later replace this with its repository-wide check.
2. **Desktop keys unchanged** (regression for 2.2): in the same file, run `app_step_key` for each new title. Run it with `bash -c` on the rendered `common.sh` function only, or with a table test that greps the `case` patterns. Assert that the keys `user`, `download` and `service` come out for "Private space", "Downloading the Guildwise app" and "Starting the Guildwise app and checking everything".
3. **Mails** (AC1, AC4): render `newWorkstationMail`, `briefingMail` (with health items), `cloudProblemMail`, `runnerReinstallMail` and `ceoNotifyMail`/`ceoReportMail`. Assert the new subject and heading, and no old word in `text` or `html`.
4. **CEO name** (AC2):
   - `ceoNotifyMail({ ceoName: 'Mira', kind: 'needs_you' })` gives heading `Mira needs you` and subject `Mira: …`.
   - `ceoName()` returns the configured name, and `'Ada'` with no CEO row (DB test next to `p3-ceo-notices.test.ts`).
   - `deskPushText` with `adviserName: 'Mira'` says "Mira advises" (exists; keep), and with `null` says "Ada advises".
5. **Push** (AC1): the offline push title is `Computer offline` (`notifier-reconnect.test.ts`).
6. **Unchanged contracts** (AC3): the existing tests that post `installer`, `summary`, `Paired` and `Pairing` steps (`installer.test.ts`, `desktop-progress.test.ts`) and assert error **codes** must pass unchanged. Do not edit their expectations.

Run: `pnpm --filter @aom/server test` (or the package's test script) with a hang limit. The server unit suite needs the test database the suite already uses; if part of it needs services the sandbox lacks, name those files in the handoff.

### 5.8 Order of work (one commit per slice, each slice green)

1. CEO name helper and mails (5.3, 5.4) with their tests. Small, and it settles AC2.
2. Installer templates and `render.ts` (5.2) with tests 1 and 2. Build after GWP-796 and GWP-799 have merged (dependencies recorded).
3. Desk notices and push (5.5, 5.3 push).
4. Error messages (5.6), file by file.

If the build runs long, slices 1 to 3 cover the card's acceptance criteria as written: e-mails, desk and push texts, installer output. Slice 4 is the "plus error messages" part of the requirements. If it does not fit, the builder says so in the handoff rather than skipping files silently, and the CEO can move slice 4 to its own card.

## 6. Builder aids

### 6.1 The scan (read-only; run it, do not commit it)

```bash
# visible-text candidates in server TS (single-line; also read multi-line template strings in the files it lists)
grep -rnE "workstation|[Rr]unner|installer|sandbox|dedicated user|distro|\bAgents\b|CEO agent|Standard" apps/server/src --include=*.ts \
  | grep -vE "apps/server/src/assistant/pack|runner-gateway/(brief|consult-rpc|ledger-rpc)\.ts|^\S+:\s*(\*|//|/\*\*)" \
  | grep -E "['\`\"][^'\`\"]*(workstation|[Rr]unner|installer|sandbox|dedicated user|distro|Agents|CEO agent|Standard)"
# installer output candidates
grep -nE "^\s*(say|note|good|warn|step|step_ok|step_warn|die|ask_[a-z]+|printf)\b|\b(say|note|good|warn|step_ok|step_warn|die) \"" apps/server/src/installer/templates/*.sh \
  | grep -iE "workstation|runner|installer|sandbox|dedicated user|distro|agents|standard"
grep -nE "Write-(Host|Info|Good|Warn)|Start-Step|Complete-Step|Stop-(Install|Office)|Request-Restart|Read-Host|Format-WslFailure" apps/server/src/installer/templates/windows.ps1 \
  | grep -iE "workstation|runner|installer|sandbox|distro|agents|standard"
```

For each hit, decide: text for people (change it), a name, command, flag, path or key (keep it), or text for agents (keep it).

### 6.2 Checklist per changed string

- It is not compared anywhere (2.3 search).
- It is not a step key from 2.2, not an error code, not a push key.
- The sentence reads naturally aloud.
- In both html and text variants of a mail.
- In both bash and PowerShell when the same message exists in both.

## 7. Risks

- **Breaking the desktop app's install lines** by renaming a step title without `app_step_key`. Mitigation: 5.2 table, test 2.
- **Changing a machine value** (`turns.ts:65`-style). Mitigation: 2.3 rule and 6.2 checklist.
- **Shell or PowerShell quoting.**
  - New apostrophes ("the Guildwise app's") inside single-quoted PowerShell strings must be doubled (`''`).
  - In bash, a new `'` inside a single-quoted `printf` format breaks the script. Prefer wording without an apostrophe there.
  - Run `bash -n` on the rendered scripts (the existing installer tests already parse them) and keep the templates ASCII only. `render.ts` keeps the generated PowerShell pure ASCII, but the template body is not escaped, so never type a typographic quote into `windows.ps1`.
- **Merge conflicts with GWP-796/797/814** in the templates. Mitigation: dependency on GWP-796 and GWP-799; held cards reword after (2.7).
- **Labels quoted from the web drift** (Computers › Model providers, the CEO page). Mitigation: read labels from the web code at build time, or link to the address instead of quoting a label.
- **Diff size**: many hundreds of changed lines. Mitigation: four slices (5.8), each with its tests.

## 8. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1. No e-mail, desk/push text or installer output uses an old word, except commands and file names | Scope 3 (S1 to S4, plus S5); phrasebook 5.1; rewrites 5.2, 5.3, 5.5; tests 5.7 #1, #3, #5 |
| 2. Notifications and e-mails that name the CEO use the configured name (Ada by default) | 5.4 `ceoName()` + `DEFAULT_CEO_NAME`; `mail/ceo.ts` headings; fallbacks in `notify.ts`/`report.ts`; push already correct (2.4); test 5.7 #4 |
| 3. API field names, event names and error codes unchanged | Scope 3 "out of scope"; step keys 2.2; codes 5.6; test 5.7 #6 |
| 4. Mailer, push and installer unit tests updated and pass | 5.7 |

## 9. Follow-ups (not this card)

- Messages the server sends on `/api/runner/**` that the Guildwise app prints (for example `routes/installer.ts:315,351`, `signed-sweep.ts:126,141`): GWP-836 should decide whether the app shows them as they are and reword them with this phrasebook.
- `push/watch-text.ts:29` test push text "your CEO" stays (no organization context).
