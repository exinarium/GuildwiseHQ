# GWP-799: every text shows the runner command that works on that computer

> **Revision after GWP-798 landed (2026-12-28).** Assumptions 1, 4 and 5 hold. Assumptions 2 and 3 did not hold
> as written, and the design below is updated to match the landed code:
> - The marker line is `# guildwise-runner-command v<n> user=<user>`. It names the user only, not the program path.
>   GWP-798 also ships the runner-side check, `shortCommandInPlace(username, deps)` in
>   `apps/runner/src/setup/short-command.ts` (regular file, not a link, uid 0, not group/other writable, marker for this
>   user, Linux/macOS only, false under WSL and for a person). `detectShortCli` is now a thin wrapper around it and does
>   no file check of its own (section 4). The admin tool already has `isOurCommand(sys, L)`; `runnerCmd` reuses it (section 7).
> - The installer variable is `SHORT_COMMAND`: empty until `install_short_command` succeeds, then `${RUNNER_NAME}`.
>   There is no `SHORT_CMD_OK`/`SHORT_CMD_NAME`. `install_short_command` runs right after `place_runner_release`, before
>   Claude Code, pairing and setup, so most later texts can show the short form. `runner_cmd()` uses `SHORT_COMMAND` (section 7).
>   GWP-798 already switched the `summary` line and owns the two warnings in `install_short_command` (they already show
>   the full form `sudo -u ${RUNNER_NAME} -H ${BIN_DIR}/guildwise-runner <command>`, which works because `BIN_DIR` is the
>   runner user's absolute `~/.local/bin` once `setup_runner_user` has run).
> - docs/RUNNER.md now has a "The short command" paragraph (GWP-798). Section 8 links to it and does not repeat it.
>   Line 1268 (`sudo -u guildwise-runner-uat -H guildwise-runner setup`) is still there and is still fixed by this card.

## Question

Guildwise tells people to type `guildwise-runner <subcommand>`, or `sudo -u <runner user> -H guildwise-runner …`.
On a computer with a dedicated runner user, that fails: the program is in the runner user's `~/.local/bin`, which is
not on the person's PATH or on sudo's `secure_path`. GWP-798 installs a root-owned per-runner command in
`/usr/local/bin` (`guildwise-runner`, `guildwise-runner-<instance>`). This card makes every text show the command
that works for that computer and that runner. It uses the short command when it is in place and the full sudo form
when it is not, and adds a guard test that stops new broken texts.

## Findings

1. **A builder already exists, and the reported prefix is already on the wire.**
   `apps/runner/src/policy/local-command.ts` `localCli()` builds `sudo -u <user> -H <passwd home>/.local/bin/guildwise-runner`
   for a dedicated user, the absolute path for the person's own account, and the `wsl -d …` form under WSL.
   `Runner.buildHello` already sends `hello.local.cli` (`packages/shared/src/protocol/security.ts` `HelloLocalSchema`,
   parsed with `.optional().catch(undefined)` in `protocol/runner.ts:2292`, so a bad `local` is dropped, not the whole hello).
   The server keeps it only on the live connection (`registry` → `queries/misc.ts` `localAuthorityDto` → `WorkstationDto.localAuthority.cli`).
   It is `null` once the workstation is offline. The web does not use it yet: no page reads `localAuthority.cli`.
2. **Held items and local steps already work.** `Approvals` builds `approve`/`deny`/step commands from `deps.cli`, and
   `localCommandOk` checks them on the server (devops.ts, devops-park.ts, workstation-holds.ts, workstation-notices.ts,
   queries/desk.ts). Those commands show the full sudo form, which works but is not the short form AC1 asks for.
3. **Two defects in the builder and grammar:**
   - `localCli()` falls back to the bare `BARE_CLI = 'guildwise-runner'` when the grammar refuses the CLI (for example a
     home with a space). For a dedicated user that bare form never works.
   - `LOCAL_CLI_RE` / `splitCli` (`packages/shared/src/security/local-steps.ts`) accept `sudo -u guildwise-runner -H guildwise-runner`,
     a bare program after sudo, which never works. They do not accept the bare `guildwise-runner-<instance>` short command.
   - `Approvals.notify` (approvals.ts:427) falls back to `` `guildwise-runner approve ${id}` ``.
   - `workstation-notices.ts:419` falls back to `cli ?? 'guildwise-runner'`.
4. **Most broken texts are hand-written literals.** About 500 matches of `guildwise-runner <word>` outside tests. Most are
   in docs (RUNNER.md 145, USER-GUIDE.md 39, guide.html 30, SELF-HOSTING.md 19) or in code comments. The rest are in user-facing strings:
   - runner: cli.ts ~20, policy/cli.ts ~20, runner.ts, policy/*, forge/*, external/jira.ts, setup/setup.ts, connect-terminal.ts:51, window/static/window.js:183/1102
   - installer: common.sh ~30, linux.sh/macos.sh 1 each (pdf-renderer)
   - admin: guildwise-admin.cjs, including the only literal `sudo -u ${to.name} -H guildwise-runner setup` (line ~1908 after GWP-798; was 1725)
   - server: devops-park.ts, devops-cancel.ts, claude-account-notices.ts, passkeys.ts:431, workstation-notices.ts:419, ceo/actions3.ts, ceo/diagnostics.ts
   - web: WorkstationApprovals.tsx (7), Workstations.tsx (pairCommand, "Then run guildwise-runner start"), GitConnections.tsx (179, 348), Integrations.tsx (87, 179), ClaudeAccountPanel, JiraStatusLine, RepoReviewerTokenStatus, ReviewSettingsPanel, CeoChatExtras, ReleaseSigning, CloudWorkstations, lib/relay.ts, lib/integrations.ts, lib/workstations.ts (offline notice), page-help-content.ts.
   The owner's broken line (`sudo -u guildwise-runner-uat -H guildwise-runner approvals passkey add`) is not in the code
   as a whole. A person built it by adding sudo to a documented bare form, so docs and help also need the explanation.
   Line numbers in common.sh and guildwise-admin.cjs moved by GWP-798 (+~20 and +~180); the builder finds the texts by search, not by number.
5. **The runner user's home differs per platform.** The admin tool creates the dedicated user with home `/var/guildwise-runner`
   (`/var/<user>` for a named instance) on macOS (`MAC_HOME`, guildwise-admin.cjs), and `/home/<user>` on Linux.
   The card's "/Users/… on macOS" is not right. The builder must use the passwd home (it already does: `os.userInfo().homedir`), never a guessed one.
6. **Server feature flags exist** (`welcome.features`, `serverFeatures` in runner.ts:2012). Use one so a new runner never
   sends a short-form command to an older server, whose grammar would refuse it.
7. **Pages for a computer that is not paired yet** (pair command, "Then run … start", the wizard's "Already have the runner"
   path, project-level panels such as reviewer/status tokens) have no reported command. They need a fallback that cannot
   be pasted by mistake. The wizard's `CommandBox` shows the installer one-liner, not a runner command, and needs no change.
8. **`apps/desktop`** uses `guildwise-runner` as a WSL distro and unit name, and `windows.ps1` is WSL-only. Both stay out of the
   "no bare literal" rule. They still fall under the "no sudo + bare name" rule.
9. **(GWP-798, landed)** `apps/runner/src/setup/short-command.ts` exports `SHORT_COMMAND_DIR`, `SHORT_COMMAND_MARKER_RE`,
   `shortCommandName(username)` (the name for a dedicated user, null for a person), `shortCommandPath(username)` and
   `shortCommandInPlace(username = currentUser(), deps?)`. Nothing calls `shortCommandInPlace` yet. The wrapper runs the program
   directly when called as the runner user, otherwise `sudo -u <user> -H -- <program>`. So the short command also works
   inside the runner user's own shell, and gives nobody new rights.

## Options

| | A. Runner reports prefix; one shared builder for all texts (recommended) | B. Server/web derive the command from platform + instance | C. Only docs and help change; keep literals |
|---|---|---|---|
| Correct per computer and runner | yes, the runner sees its own user, home and the /usr/local/bin file | guesses home and instance; wrong for own-account installs and macOS homes | no |
| Older runners | fall back to the reported full `cli` (1.10.0+), else to a placeholder with help | same guess | n/a |
| Matches the existing R18 rule (runner builds commands, server only shows them) | yes | no | n/a |
| Size | large but mechanical | similar, less correct | small, fails AC1–AC6 |

## Recommendation and design

Option A. One shared module builds every command text from the reported values. The runner reports a full prefix and a short prefix.
A guard test fails on broken literals.

### 1. Shared: `packages/shared/src/security/runner-command.ts` (new, exported from the package index)

```ts
/** The per-runner command GWP-798 installs in /usr/local/bin: same name as the runner user. */
export const SHORT_CLI_RE = /^guildwise-runner(?:-[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?)?$/;
export const RUNNER_COMMAND_PLACEHOLDER = '<runner command>';
/** Shown wherever the command of a computer is not known (not paired, runner older than 1.10.0). */
export const RUNNER_COMMAND_HELP =
  'The runner command is guildwise-runner (guildwise-runner-<name> for a named runner) once the installer has updated the computer. ' +
  'Before that it is sudo -u <runner user> -H <its home>/.local/bin/guildwise-runner. Settings › Computers shows the exact command of each computer.';

export interface RunnerCliInfo { cli?: string | null; shortCli?: string | null }

/** The prefix a person types on that computer, or null when unknown. */
export function runnerCliPrefix(info: RunnerCliInfo | null | undefined): string | null {
  if (info?.shortCli && SHORT_CLI_RE.test(info.shortCli)) return info.shortCli;
  // the bare 'guildwise-runner' an older runner reported as a fallback never works for a dedicated user
  if (info?.cli && info.cli !== 'guildwise-runner' && localCliOk(info.cli)) return info.cli;
  return null;
}
/** `<prefix> <sub>`, or `<runner command> <sub>` when unknown (never a bare literal). */
export function runnerCommandText(info: RunnerCliInfo | null | undefined, sub: string): { text: string; known: boolean }
```

Keep `SHORT_CLI_RE` in line with the instance-name rule the admin tool and `isDedicatedUser` use (`guildwise-runner` or
`guildwise-runner-<instance>`). Add a test that every name `shortCommandName()` accepts for a valid instance matches `SHORT_CLI_RE`.

`sub` is a fixed string written by the caller, such as `passkey trust` or `git-connect github --ssh`. It must contain no shell metacharacters.
Assert this with a small token check (`/^[A-Za-z0-9 ._:\/@=<>|-]+$/`) and throw in tests if it fails.

### 2. Grammar (`local-steps.ts`)

- `splitCli`, n = 1 case: accept `SHORT_CLI_RE` (bare `guildwise-runner` or `guildwise-runner-<instance>`) in place of only `'guildwise-runner'`.
- After `sudo -u … -H` or `wsl -d … --`, accept only an absolute path (`PATH_RE`). The bare `sudo … -H guildwise-runner` is refused from now on.
  No runner ever sent that, so this cannot break anything.
- Update `LOCAL_CLI_RE` and the header comment to match. Add `local-steps.test.ts` cases: short default, short `-uat`, sudo + bare refused,
  `guildwise-runner-UAT` refused, `guildwise-runner-` refused.

### 3. Protocol (additive)

- `HelloLocalSchema`: `cli` stays the **full** form (an older server keeps accepting it). Add
  `shortCli: z.string().regex(SHORT_CLI_RE).optional().catch(undefined)`, present only when the runner verified its /usr/local/bin command.
  Make `cli` optional (`.optional()`) so a runner that cannot build a full form (see 4) can still send `windowPort`.
- `packages/shared/src/protocol/runner.ts`: `export const SHORT_CLI_FEATURE = 'short-cli:1'`, announced by the server in the welcome
  `features` list (`runner-gateway/handlers.ts:1597`). The runner puts the short prefix into **commands it sends to the server**
  (held items, local steps) only when the server has this feature. Free-text messages may always use it, because nothing checks them against the grammar.
- `WorkstationDto.localAuthority`: add `shortCli: z.string().nullable().optional()`. Add a new field, not a change of meaning.

### 4. Runner (`apps/runner/src/policy/local-command.ts` stays the one source)

- `detectShortCli(ctx, deps?)` **(revised)**: a thin wrapper over GWP-798's check, no file logic of its own:
  ```ts
  import { shortCommandInPlace, shortCommandName, type ShortCommandDeps } from '../setup/short-command.ts';
  export function detectShortCli(ctx: CliContext, deps?: Partial<ShortCommandDeps>): string | null {
    if (ctx.wsl) return null;                       // keep the wsl -d form (assumption 5)
    const name = shortCommandName(ctx.username);    // null for a person (assumption 4)
    return name && shortCommandInPlace(ctx.username, deps) ? name : null;
  }
  ```
  `shortCommandInPlace` already checks regular file (lstat, not a link), `uid === 0`, `(mode & 0o022) === 0`, a 4 KiB
  head read with `O_NOFOLLOW`, the marker for **this** user, Linux/macOS only, and WSL. The marker names no program
  path, so there is no path check. None is needed: the file is root-owned and not writable by the runner, and
  `command install` rewrites a changed copy on the next installer run. Read-only check, no new rights. Tests inject
  `deps` exactly as `apps/runner/test/short-command.test.ts` does (it builds the file with `admin.shortCommandText`).
- `localCli(ctx)` returns `string | null`. Remove `BARE_CLI` and the bare fallback. Callers handle `null` the way they handle a missing cli
  (Approvals already sends no command when `cli` is absent).
- `runnerCli(policy, env)` stays the full form (WSL-aware). New `runnerPrefix(policy, env, { short: boolean })` returns `detectShortCli(ctx) ?? runnerCli(...)` when `short` is true.
- `cliHint(sub: string): string`: the one function every runner message and CLI hint uses. It is memoised per process and returns
  `${runnerPrefix(policy-from-disk-if-readable, env, {short:true})} ${sub}`, or `${RUNNER_COMMAND_PLACEHOLDER} ${sub}` with `RUNNER_COMMAND_HELP` when there is no prefix.
  The runner process and the CLI both run as the runner user, so `currentCliContext()` is right in both. Keep the demo branch
  (`AOM_MOCK_RUNNER_USER`) giving the full demo form.
- `Runner`: `localCliText()` keeps the full form for `hello.local.cli`. A new `localShortCli()` sends `shortCli`. Recompute both at every hello,
  not once per process, so an installer update that adds the command is seen on the next connect.
  `Approvals` deps `cli` becomes a getter `cli: () => string | undefined` returning `shortCli` when `serverFeatures.has(SHORT_CLI_FEATURE)`,
  else the full form. On welcome, after `serverFeatures` changes, re-send held items and steps once so their commands use the new prefix.
- `Approvals.notify` (approvals.ts:427): replace the `guildwise-runner approve` fallback with `cliHint('approve ' + id)`. The local log may show the short form.
- `window/server.ts:350` (local approvals page) and `startApprovalsWindow`: use the short prefix when detected (the page is local, with no server grammar involved).
  `window/static/window.js:183/1102`: take the prefix from the page data the server already gives it (`cli`), not a literal.
- Replace every user-facing literal in runner sources with `cliHint('<sub>')`: cli.ts (connectCommand, start, pair/status/repos/relay/jira/
  whatsapp/accounts/integrations/ceo messages), policy/cli.ts, setup/setup.ts (it already uses `localCli`; switch to the short-aware helper),
  setup/connect-terminal.ts:51, window/cli.ts (approvals passkey add/list/remove help, line 272), forge/*, external/jira.ts,
  adapters/claude-account-provision.ts, chat/chat.ts, browser/status.ts, ceo/profile.ts, apps/commands.ts, toolchain/extras.ts,
  repo/create.ts, health/readiness.ts, devops/dependency-install.ts, connection/client.ts, config.ts, git/release-format.ts, policy/*.
  Usage lines such as `use: guildwise-runner ceo full-power on|off|status` become `` `use: ${cliHint('ceo full-power on|off|status')}` ``.

### 5. Server

- Migration `apps/server/migrations/<next>_workstation_local_cli.sql`: `ALTER TABLE workstations ADD COLUMN local_cli text, ADD COLUMN local_short_cli text;`
- `handlers.ts:1475` (hello UPDATE): store `local?.cli ?? null`, `local?.shortCli ?? null`. Store null as well, so an older runner clears a stale short form.
- `localAuthorityDto`: `cli: conn?.local?.cli ?? row.local_cli ?? null`, `shortCli: conn?.local?.shortCli ?? row.local_short_cli ?? null`.
  An offline workstation then still shows its command (needed for the offline notice "run … doctor").
- Texts about one workstation build through `runnerCommandText({cli, shortCli}, sub)`: devops-park.ts:94/97, devops-cancel.ts:31,
  claude-account-notices.ts:148/153, passkeys.ts:431, workstation-notices.ts:419 (drop `?? 'guildwise-runner'`), ceo/actions3.ts:348,
  ceo/diagnostics.ts:42. Add a small server helper `runnerCliInfo(ctx, workstationId)` (live connection first, then the row).
- The server re-checks runner-built commands with `localCommandOk`. That stays, and now also accepts the short prefix (section 2).

### 6. Web

- New component `apps/web/src/components/workstations/RunnerCommand.tsx`: `<RunnerCommand w={w} sub="passkey trust" />`.
  It calls `runnerCommandText(w?.localAuthority, sub)`. When known: `<code>` plus the existing Copy button. When unknown:
  `<runner command> passkey trust` in `<code>` with no Copy button, plus `RUNNER_COMMAND_HELP` as a muted line.
  A string variant `runnerCommandString(w, sub)` is for toasts and plain-text props.
- Use it in: WorkstationApprovals.tsx (85, 87, 245, 361, 389), Workstations.tsx (`pairCommand` and line 723: no workstation yet, so
  the placeholder form; pairCommand gets a `w?` argument), GitConnections.tsx (179, 348), Integrations.tsx (87, 179),
  lib/integrations.ts:71, lib/workstations.ts:22 (offline notice takes `w`), lib/relay.ts (29, 32), ClaudeAccountPanel,
  JiraStatusLine, RepoReviewerTokenStatus, ReviewSettingsPanel (no workstation: placeholder), CeoChatExtras (it has the workstation
  name; look up its DTO), ReleaseSigning, CloudWorkstations, installer-guide.ts:108 (describe it as "the runner health check (doctor)").
  `api/queries/workstations.ts` needs no change beyond the DTO type.
- page-help-content.ts: generic help. Write "the runner command of that computer (Settings › Computers shows it)" plus the
  subcommand, or the short form with "(`guildwise-runner-<name>` for a named runner)".

### 7. Installer (`common.sh`, `linux.sh`, `macos.sh`) and admin tool

- common.sh **(revised)**: one function `runner_cmd()`:
  ```bash
  # The command a person types for this runner: the short one once install_short_command placed it, else the full form.
  runner_cmd() {
    if [ -n "${SHORT_COMMAND}" ]; then printf '%s' "${SHORT_COMMAND}"
    elif [ -n "${RUNNER_AS}" ]; then printf 'sudo -u %s -H %s/guildwise-runner' "${RUNNER_NAME}" "${BIN_DIR}"
    else printf '%s/guildwise-runner' "${BIN_DIR}"; fi
  }
  ```
  `SHORT_COMMAND` is GWP-798's variable (set to `${RUNNER_NAME}` by `install_short_command` on exit 0, else empty).
  `BIN_DIR` is the runner user's absolute `<home>/.local/bin` after `setup_runner_user` (common.sh ~909), or the person's own.
  Every text uses `$(runner_cmd) <sub>`. That covers the texts at (pre-GWP-798 numbers, now about +20) 1182, 1205, 1408, 1414, 1438, 1452, 1461, 1511, 1661, 1670, 1671, 1712–1714, 1726, 1736, 1776,
  1807, 1811, 1865–1869, plus linux.sh:219 and macos.sh:141. Messages *about* a verb ("This runner version has no guildwise-runner setup")
  become "has no setup command". Process calls (`"${BIN_DIR}/guildwise-runner" setup`) do not change.
  Do **not** touch what GWP-798 owns: `install_short_command` (its two warnings already show a working full form) and the
  `summary` lines that branch on `SHORT_COMMAND` (they may switch to `$(runner_cmd)` only if that keeps the same output).
  Texts printed before `install_short_command` runs (before "Installing the runner") show the full form. That is correct, because they work as shown.
- guildwise-admin.cjs **(revised)** (self-contained, runs as root): add `runnerCmd(sys, L, u, sub)` that returns
  `${L.user} ${sub}` when `isOurCommand(sys, L)` (GWP-798's existing check: regular file, root-owned, marker naming `L.user`),
  else `sudo -u ${u.name} -H ${path.posix.join(u.home, '.local/bin/guildwise-runner')} ${sub}`. Never on WSL (`isWsl(sys)`: full/wsl form).
  Use it for the user-facing runner command texts (line numbers after GWP-798): the broken `sudo -u ${to.name} -H guildwise-runner setup`
  literal in migrate-user (1908), the `policy record-shared-docker` hint (1213–1215, already a working full form), the
  migrate-user `as` texts (~1737) and the signing hint (1914). Process calls (`asRunner`, 2366) and the wrapper text in
  `shortCommandText` (902) stay as they are; so do `commandInstall` and `isOurCommand`. The pre-GWP-798 "recogniser regex at 3265"
  is not in the landed file any more (only the unit-name regexes at 2569–2570, which are not commands); nothing to change there.

### 8. Docs and help (generic texts: the short form is allowed, with the explanation)

- New help section `## The runner command {#runner-command}` in `apps/web/src/help/articles/workstations-and-installer.md`. It says:
  - the short command per runner (`guildwise-runner`, `guildwise-runner-<name>`)
  - where it comes from (installed by the installer in /usr/local/bin, runs the runner as its own user, no new rights)
  - the full form for a computer the installer has not updated yet: `sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner …`
    on Linux, `/var/guildwise-runner/...` on macOS, `guildwise-runner-<name>` user and home for a named runner
  - that Settings › Computers shows the exact command of each computer
  - that re-running the installer adds the short command
  Link it from #approvals, #passkeys, #runner-updates and #local-permissions.
- docs/RUNNER.md **(revised)**: GWP-798 added the paragraph "**The short command.**" under "Two runners on one machine". Do not
  duplicate it. Add a two-line pointer near the top of RUNNER.md ("Commands in this document: see The short command; before the
  installer has updated a computer use `sudo -u <runner user> -H <home>/.local/bin/guildwise-runner …`"). Fix line 1268
  (`sudo -u guildwise-runner-uat -H guildwise-runner setup` becomes `guildwise-runner-uat setup`).
- Same short section in docs/USER-GUIDE.md, apps/runner/README.md, and the assistant pack topic install-troubleshooting.md.
  The other docs lines may keep `guildwise-runner <sub>`: on an updated computer they work as shown for the default runner, and the section explains the rest.

### 9. Guard test: `apps/runner/test/runner-command-texts.test.ts`

It scans files tracked by `git ls-files` (fall back to a recursive walk when git is unavailable) under the repo root.
- **Rule 1, everywhere** (all of apps/, packages/, docs/, README*, scripts/, excluding `docs/investigations/**`, `docs/benchmarks/**`,
  `CHANGELOG.md` and `**/test/**`): no `sudo\s+(?:-u\s+\S+\s+)?(?:-H\s+)?(?:--\s+)?guildwise-runner(?:-[a-z0-9-]+)?(?=[\s`'"]|$)` (sudo followed by a bare
  program name, with or without `-u`/`-H`/`--`). This covers AC5. GWP-798's wrapper text (`exec /usr/bin/sudo -u '${user}' -H -- '${program}'`)
  does not match: the program there is an absolute path in quotes.
- **Rule 2, product strings**: in apps/runner/src/**, apps/runner/admin/**, apps/server/src/** (not `assistant/pack/**/*.md`,
  not `installer/templates/windows.ps1`), and apps/web/src/** (not `help/**`, `whats-new/**`, `test/**`):
  - .ts/.tsx/.js/.cjs: parse with the TypeScript compiler API (root devDependency `typescript`; confirm it resolves from apps/runner,
    else use a small literal extractor). Visit StringLiteral, NoSubstitutionTemplateLiteral, Template head/middle/tail and JsxText.
    Comments are therefore never flagged.
  - .sh templates: lines whose first non-blank character is not `#`.
  - Flag `(?<![\w/.-])guildwise-runner(?:-[a-z0-9-]+)? +(?:<SUBCOMMANDS>)\b`. `SUBCOMMANDS` is the runner's top-level verbs.
    Export them as a const array from cli.ts (or a small `cli-verbs.ts`) so the guard and the CLI share them. This avoids hits on a user name
    such as "runs as guildwise-runner and…".
  - Allowed: the builder modules (local-command.ts, runner-command.ts, setup/short-command.ts) and a line comment `// runner-command-text: <reason>` on the line before a hit.
  Excluded: apps/desktop.
- The failure message lists `file:line: text` and says "use cliHint()/runnerCommandText()/runner_cmd".
- **Planted string**: an `it()` runs the same scanner on an in-memory sample (`'Run `guildwise-runner passkey trust`'` in a .ts snippet, and
  `sudo -u guildwise-runner-uat -H guildwise-runner approvals passkey add` in a .md snippet) and expects hits. This proves the guard can fail (AC6).
  The builder also shows a scratch run in the handoff.

### Files and size

shared (2 files + tests), runner (~30 files, mostly one-line swaps), server (~9 + migration), web (~18), installer (3), admin (1), docs (~6), guard (1).
Well over 200 changed lines across several modules, so the card is **large**. Suggested build order inside the card, one commit each:
(1) shared grammar + builder + protocol + tests, (2) runner detect/report + Approvals getter + hints, (3) server store/serve/texts,
(4) web component + pages, (5) installer + admin texts, (6) docs/help, (7) guard test last, once the tree is clean.

## Acceptance criteria mapping

| AC | Design |
|---|---|
| 1 short form on Linux/macOS, default and named | `detectShortCli` over `shortCommandInPlace` (4) → `hello.local.shortCli` (3) → `localAuthority.shortCli` (5) → `RunnerCommand` (6); runner hints `cliHint` (4); installer `runner_cmd` over `SHORT_COMMAND` (7); help section (8). Tester pastes on real machines. |
| 2 not updated → full sudo form with real user/home | `cli` full form from the passwd home (macOS `/var/<user>`, Linux `/home/<user>`); `runner_cmd` fallback; admin `runnerCmd`. |
| 3 two runners, no cross-talk | the prefix is per runner user and per workstation row; the marker check is per user; DTO per workstation; test with two DTOs (`guildwise-runner` and `guildwise-runner-uat`). |
| 4 reported in workstation report; older runner never gets a broken short form | additive `shortCli`; `runnerCliPrefix` ignores a bare `cli`; placeholder + help when unknown; `SHORT_CLI_FEATURE` gate for server-checked commands. |
| 5 no `sudo -u … -H guildwise-runner` | grammar tightened (2); literals fixed (admin migrate-user, RUNNER.md 1268); guard rule 1. |
| 6 guard fails on a planted string, passes on branch | guard test (9) with in-memory planted samples. |
| 7 help explains short + fallback | help section `#runner-command` (8) + a web/help test asserting the anchor and both forms. |

## Tests (builder)

- shared: `local-steps.test.ts` (grammar cases above), new `runner-command.test.ts` (`runnerCliPrefix` short > full > bare-ignored > null;
  `runnerCommandText` known and placeholder; the sub-token check).
- runner: `local-command.test.ts` covers `detectShortCli` by injecting `ShortCommandDeps` (as `short-command.test.ts` does):
  - in place for `guildwise-runner` and `guildwise-runner-uat` (file built with `admin.shortCommandText`)
  - marker for another user, foreign file, a person's account, WSL → null (the file details are already covered by `short-command.test.ts`; do not repeat them)
  - `localCli` returns null where it returned `BARE_CLI` (update line 70)
  Also: buildHello carries `local.cli` and `local.shortCli` (runner-instances.test.ts); Approvals uses short only with `SHORT_CLI_FEATURE`;
  connect-terminal.test.ts and window/cli help use `cliHint`; `Approvals.notify` fallback.
- server: hello stores `local_cli`/`local_short_cli`; `localAuthorityDto` serves them offline; notices use the reported prefix and the placeholder when null.
- web: `RunnerCommand` renders short / full / placeholder (no Copy on placeholder); WorkstationApprovals with two workstations shows each its own;
  offline notice; GitConnections SSH command.
- installer: extend `apps/server/test/installer-short-command.test.ts` (or `installer-render.test.ts`): the rendered script defines `runner_cmd`,
  it prints `SHORT_COMMAND` when set and the `sudo -u … -H <abs>/guildwise-runner` form when not, and there is no literal `guildwise-runner <verb>` outside comments.
- admin: `runnerCmd` with the fake system of `admin-short-command.test.ts` (ours present / absent / foreign / other user's marker).
- Leave for the tester: manual paste on Linux and macOS with default and `uat` runners, before and after the installer update.

## Risks

- **Old server + new runner**: commands sent to an old server stay in the full form because of the feature gate. `shortCli` is ignored by its zod object (not strict).
- **New server + old runner**: no `shortCli`. The full `cli` is shown; a bare `cli` is ignored and the placeholder shown instead.
- **Stale short form** after an uninstall: the hello clears it and the workstation is retired anyway.
- **A changed wrapper**: the marker names no program path, so a root-owned file with our marker but another program counts as in place.
  Only root can write it, and the installer restores it; not a rights issue.
- **False positives in the guard**: the verb list keeps them low. The escape comment exists, but reviewers should challenge each use.
- **Merge conflicts**: GWP-796/797 touch common.sh, and GWP-777/779/781 touch the help article and protocol. Keep each edit small and the protocol additive.
- **macOS home**: never write `/Users/<runner user>` in a text. The admin tool uses `/var/<user>`.

## Assumptions about GWP-798 (checked against the landed code, 2026-12-28)

1. **Holds.** The command file is `/usr/local/bin/<runner user name>`, a regular root-owned 0755 file written by
   `guildwise-admin command install` (`writeRootFile(..., 0o755)`), not a symlink.
2. **Revised.** The marker line is `# guildwise-runner-command v<n> user=<user>` (`SHORT_COMMAND_MARKER_RE`, kept equal in
   the admin tool and `apps/runner/src/setup/short-command.ts` by a test). It names the user only, not the program path. The runner
   check already exists as `shortCommandInPlace`; `detectShortCli` wraps it, and admin `runnerCmd` reuses `isOurCommand`.
3. **Revised.** The installer variable is `SHORT_COMMAND` (empty, or `${RUNNER_NAME}` after `install_short_command` exits 0).
   It is placed in the "Installing the runner" step, right after `place_runner_release`, before Claude Code, pairing and setup.
   `runner_cmd()` uses `SHORT_COMMAND`; GWP-798 already handles the summary line and its own warnings.
4. **Holds.** Own-account installs get no short command (`install_short_command` returns when `RUNNER_AS` is empty;
   `shortCommandName` returns null for a person).
5. **Holds.** WSL is skipped by the installer (`IN_WSL`), the admin tool (`isWsl`) and `shortCommandInPlace` (`wsl`). The `wsl -d` form stays.
