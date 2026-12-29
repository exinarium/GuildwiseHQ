# Wrong steps on the Computers, health and AI pages: design

Base: `82702fe70` (development). One builder, group `settings-shell`, after GWP-870.

## Question

Eight instructions on the Computers, health and AI sign-in pages, in three help articles and in the installer are wrong
or out of date. Each is confirmed in the code below. The design fixes each one without changing any other behaviour.

## Findings, per point

### R1 Pair dialog: the copied command cannot run

- `apps/web/src/components/workstations/PairDialog.tsx:8`: `pairCommand` builds
  `anyRunnerCommand('pair --server … --code … --name') "My computer"`. `anyRunnerCommand` is `runnerCommandText(null, …)`,
  which always returns `<runner command> pair …`. The **Copy command** button copies that text, and the
  placeholder fails in a shell.
- The line under it, `Then run <RunnerCommand w={null} sub="start" />`, always shows `<runner command> start` followed by
  `RUNNER_COMMAND_HELP`. That text says "runner command", "named runner", "the installer" and `<runner user>`.
- What works on a computer that has the Guildwise app but is not paired:
  - The installer puts a root-owned short command, `/usr/local/bin/guildwise-runner[-<name>]`, in place for the
    dedicated user (`common.sh` `install_short_command`, `apps/runner/src/setup/short-command.ts`). It runs the program
    as that user.
  - An own-account install has `~/.local/bin/guildwise-runner`.
  - So `guildwise-runner pair --server <origin> --code <code> --name "My computer"` works on the normal install. A
    named install uses `guildwise-runner-<name> pair …`.
  - The CLI takes `pair --server <url> --code <code> --name <name>` (`apps/runner/src/cli.ts:1996`).
- After pairing, the Linux system service restarts by itself (`Restart=always`, `RestartSec=10` in
  `apps/runner/admin/guildwise-admin.cjs`). The macOS LaunchDaemon only restarts when it crashes, so sometimes a
  restart is needed. The `start` line is wrong for a service install anyway: it would start a second copy in the
  foreground.
- `AddWorkstationWizard.tsx:355` also has a **Copy command** button. It copies `session.oneLiner`, which is a real
  install command, so it needs no change.

### R2 Reconnect step: own-account commands only

- `apps/web/src/components/health/ComputerHealth.tsx:21` `reconnectStep` returns
  `launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner` (Mac) or `systemctl --user restart aom-runner` (other
  systems). It is used only by `OfflinePanel` (`toast.info(reconnectStep(c))`), and it is re-exported from
  `pages/settings/SettingsComputers.tsx:39`.
- The real service names, from the templates:

| Install | Linux (`linux.sh`, `common.sh`) | macOS (`macos.sh`) |
|---|---|---|
| Normal install (dedicated user; the default for new installs and VPS) | system unit `guildwise-runner`: `sudo systemctl restart guildwise-runner` | LaunchDaemon `system/com.guildwisehq.runner`: `sudo launchctl kickstart -k system/com.guildwisehq.runner` |
| Named install (`--instance uat`) | `guildwise-runner-uat` | `system/com.guildwisehq.runner.uat` |
| Own account (`--runner-user current`, older installs) | `systemctl --user restart aom-runner` | `launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner` |

- **What the computer reports.** `HealthComputer` (`packages/shared/src/api/health.ts`) has only `platform` and
  `cloudKind`; it has no install kind. The runner reports its command in `hello.local` (`cli`, `shortCli`). The shape
  tells the install kind:
  - `sudo -u guildwise-runner[-x] -H …` or a short command `guildwise-runner[-x]`: dedicated user, instance `x`.
  - A bare absolute path: own account.
  - `wsl -d …`: WSL on Windows.

  This is built in `apps/runner/src/policy/local-command.ts` (`localCli`, `detectShortCli`).
- **The catch.** The server keeps `cli` and `shortCli` only on the live connection (`conn.local`, `localAuthorityDto`
  in `apps/server/src/queries/misc.ts:743`). Nothing stores them in the database. The reconnect step shows only for an
  **offline** computer, so the install kind would always be unknown and AC3 could never apply. HealthComputer
  therefore has to be extended, as the card allows ("extend it only if needed"): store the derived install kind at
  hello and send it with the health data.
- Help articles:
  - `troubleshooting.md:19` gives `systemctl --user restart aom-runner`, and says "log out and in again" on macOS.
    Both are wrong for the normal install.
  - `troubleshooting.md` lines 33 and 35 have the same `systemctl --user stop|start aom-runner` problem, in the same
    "Offline / runner" troubleshooting area.
  - `cloud-workstations.md:56`: a VPS is installed as root/unattended (`apps/server/src/cloud/service.ts`), which means
    dedicated, so `systemctl --user restart aom-runner` is wrong there.

### R3 AI sign-in: "Next: connect your code" opens AI accounts

- `pages/ai-signin/AiSignIn.tsx:562`: `<Link to={settingsLink('ai', { computer: workstationId })}>{DRAWN.next}</Link>`.
- The setup hub's code step links to `/settings/code` (`apps/server/src/queries/setup-hub.ts:69`, `HUB_LINKS.code`).
  So **the code step of the setup page is Settings > Code hosting**: one target serves both cases.

### R4 Retire after uninstall

- `uninstall-words.ts:159` `retireBefore` says "…but it cannot tell Guildwise. Afterwards, retire". It is used only in
  `UninstallPanel.tsx:156` (`retire(U.retireBefore, U.retireAfter)` renders `before {name} <Link>{after}</Link>`).
  The card also names RetireWorkstationDialog and WorkstationCard, but they do not import these words.
- `workstations-and-installer.md:393` says the same.
- `guildwise-admin uninstall` now runs `guildwise-runner leave <pairing> --json` for each server. If a server cannot be
  told, it prints "retire it … by hand" (`apps/runner/admin/guildwise-admin.cjs:3031-3402`, `retireByHandLine`).

### R5 Health footnote

- `components/health/words.ts:10` `footnote` is rendered only at `pages/settings/SettingsOverview.tsx:43`.
- `words.ts` is also imported by `AddRepoForm.tsx`, which does not use `footnote`.

### R6 Help path

- `workstations-and-installer.md:28` says "(sidebar: Organization)". The same article already uses
  **Settings > Computers** (lines 305 and 378).
- `budgets-and-costs.md:57` has the same old path. It is outside this card and is filed as a backlog suggestion.

### R7 Installer hints

- `common.sh:1584`, AI step: `"$(connect_later ai) (or on the Computers page)"`.
- `common.sh:1618`, desktop-app install: `"Skipped: sign in from the Guildwise app or the Computers page later."`.
  This is the same AI sign-in hint.
- The code step (`common.sh:2009-2011`) already says "(or in the app under Settings > Code hosting)" and "Skipped:
  connect your code under Settings > Code hosting." It needs no change, and the existing tests
  (`installer-easy-setup.test.ts:355`, `installer-waits.test.ts:377,386`) pin it.
- The comment at `common.sh:1951` ("leaves the code host to the Computers page") is a comment only. Updating it is
  optional.

### R8 CEO name

- `pages/Desk.tsx:146-147`: `FILTERS` is a module constant with `'Handled by CEO'` and `'CEO decisions'`.
- `components/shell/Breadcrumbs.tsx:86,141,142`: `/org/ceo` gives `CEO`, and `/ceo-chat` and `/ceo-chat/:threadId`
  give `CEO chat`.
- `pages/Ceo.tsx:42,49`: `<PageHeader title="CEO" />` in the loading and error states. Line 84: `<Tabs label="CEO">`.
  The page title of the loaded state already uses the agent name.
- The helper `components/ceo/useCeoName.ts` returns `activeOrg.ceoName ?? DEFAULT_CEO_NAME` (`'Ada'`).
  `activeOrg.ceoName` is `null` when no CEO is hired (`packages/shared/src/api/orgs.ts:67`). **AC11 conflicts with
  the helper as it is:** "with no name configured, they still read 'CEO'", but the helper falls back to 'Ada'.
- **GWP-870 already touches these files** (branch `guildwise/gwp-870-…`, in build):
  - `useCeoName` now uses `ceoName?.trim() || DEFAULT_CEO_NAME`.
  - `crumbsFor(…, terms, ceoName = '')` gets a sixth parameter, passed from `Breadcrumbs` and `AppShell`.
  - `Desk.tsx` imports `useCeoName` and `withCeoName`.

  The `/org/ceo` and `/ceo-chat` crumbs and the Desk `FILTERS` are left to this card.

## Options considered

- **R1: keep the RunnerCommand placeholder and hide only the copy button.** This fails AC1 (the shown command still
  cannot run). **Chosen instead:** the pair dialog stops using `anyRunnerCommand` and `RunnerCommand` and builds the
  literal short command itself. The many other callers of `RunnerCommand`, `runnerCommandString` and
  `runnerCommandHelp` keep working; only the help text changes wording.
- **R2: guess the install kind from the platform or version.** Not allowed ("must not guess"). Reading
  `localAuthority` in the web does not work either, because it is null for offline computers. **Chosen:** store the
  install kind the runner reported at hello, and send it in `HealthComputer.install`. Store the derived kind, not the
  raw `cli`: the raw `cli` holds the person's home path, which the health page does not need.
- **R8 fallback: (a)** a second read of `me.activeOrg.ceoName` in each page; **(b)** one raw reader in the helper
  module that `useCeoName` itself is built on. **Chosen: (b).** It is still one way to read the name, as the card
  requires.

## Design

### R1 Pair dialog

`apps/web/src/components/workstations/PairDialog.tsx`:

```ts
const INSTANCE_RE = /^[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/; // same rule as SHORT_CLI_RE / --instance
/** The pairing command as typed on a computer that has the Guildwise app (its short command), never a placeholder. */
export function pairCommand(code: string, origin: string = location.origin, instance?: string): string {
  if (instance !== undefined && !INSTANCE_RE.test(instance)) throw new Error('not an install name');
  const program = instance ? `guildwise-runner-${instance}` : 'guildwise-runner';
  return `${program} pair --server ${origin} --code ${code} --name "My computer"`;
}
```

You can reuse `SHORT_CLI_RE` from `@aom/shared` on `guildwise-runner-${instance}` instead of a new regex.

The dialog shows the following.

1. The `<pre data-testid="pair-command">` holds `pairCommand(code)`, with the **Copy command** button (unchanged
   behaviour, real text).
2. A `<p data-testid="pair-command-help">` line in place of the `Then run <RunnerCommand …>` line and the `aom-runner`
   sentence, for example:
   > Run it in a terminal on that computer, where the Guildwise app is installed. For a named install, put its name
   > after guildwise-runner, for example `guildwise-runner-uat pair …`. If the terminal does not find the command, use
   > **Add a computer** instead: it installs the Guildwise app and pairs it in one step. This page updates when the
   > Guildwise app connects; if it has not after a minute, restart it ([A computer shows "Offline"](/help/troubleshooting#workstation-disconnected)).

   Keep the named form as text with no copy button (`<name>` stays only in prose, or use the example `uat`). Remove
   the imports of `anyRunnerCommand` and `RunnerCommand` from this file. Use a `Link` to the help article, as
   `UninstallPanel` does.

`packages/shared/src/security/runner-command.ts` `RUNNER_COMMAND_HELP`: new wording with no bare "runner" or
"installer" outside a command and no `<runner user>`. For example:

```ts
export const RUNNER_COMMAND_HELP =
  'The command is guildwise-runner (guildwise-runner-<name> for a named install) on a computer set up with a recent version of the Guildwise app. ' +
  'On an older setup it is sudo -u <its user> -H <its home>/.local/bin/guildwise-runner. Settings › Computers shows the exact command of each computer.';
```

This constant is embedded by the runner, the server and the web. Every test that builds its expectation from the
constant keeps passing. Update the tests that quote it literally:

- `packages/shared/test/runner-command.test.ts:54-55` (`<runner user>`)
- `apps/web/src/test/claude-account-panel.test.tsx:208`
- `apps/runner/test/runner-command-prompts.test.ts:37`
- e2e `e2e/tests/runner-command.spec.ts:24` (`HELP` regex; tester)
- any snapshot under `packages/shared/test/__snapshots__/devops-instructions` that embeds it: run the shared tests and
  check them.

Optionally fix the stale comment at the top of the file ("placeholder and the help line").

### R2 Install kind on health, and the reconnect step

1. **Shared derivation** (`packages/shared/src/security/runner-command.ts`, next to `runnerCliPrefix`; export it from
   the package index):
   ```ts
   export type RunnerInstallKind = 'system' | 'own' | 'wsl';
   export interface RunnerInstall { kind: RunnerInstallKind; instance: string | null }
   /** How this computer's Guildwise app is installed, from the command it reported; null when it reported none. */
   export function runnerInstallOf(info: RunnerCliInfo | null | undefined): RunnerInstall | null
   ```
   Rules:
   - A valid `shortCli` (`SHORT_CLI_RE`) gives `system`, with the instance taken from the part after
     `guildwise-runner-`.
   - Otherwise a valid `cli` (`localCliOk`):
     - `wsl -d …` gives `wsl`, with the instance from `-u guildwise-runner-x` if present.
     - `sudo -u guildwise-runner[-x] -H …` gives `system`, with that instance.
     - A bare absolute path gives `own`.
   - The bare `guildwise-runner` that older runners report, or anything else, gives `null`.
2. **Store it.** Add a new migration (the next free number after merging development; today the last is
   `3082_tool_hold_check.sql`):
   ```sql
   ALTER TABLE workstations
     ADD COLUMN IF NOT EXISTS runner_install text CHECK (runner_install IS NULL OR runner_install IN ('system', 'own', 'wsl')),
     ADD COLUMN IF NOT EXISTS runner_instance text;
   ```
   In `apps/server/src/runner-gateway/handlers.ts:1501`, add both to the hello `UPDATE workstations SET …` from
   `runnerInstallOf(msg.local)`. A hello without `local` (an older runner) stores `null`, so the value is never stale.
3. **Send it.** `HealthComputerSchema` gets
   `install: z.object({ kind: z.enum(['system','own','wsl']), instance: z.string().nullable() }).nullable().optional()`
   (optional, so the existing fixtures stay valid). `apps/server/src/queries/org-health.ts` selects
   `w.runner_install, w.runner_instance` and sets
   `install: w.runner_install ? { kind, instance } : null`.
4. **Web** `reconnectStep(c: Pick<HealthComputer, 'platform' | 'cloudKind' | 'install'>)` in `ComputerHealth.tsx`
   keeps returning one string, still shown in the toast. Service names go in constants in that file, so the drift test
   can check them:
   - Codespaces: unchanged.
   - `platform === 'win32'` or `install.kind === 'wsl'`: the current Windows text ("Sign in to the PC; Guildwise starts
     with it.").
   - Linux with `system`: `On the computer, run: sudo systemctl restart guildwise-runner[-<instance>]`.
   - Linux with `own`: `On the computer, run: systemctl --user restart aom-runner`.
   - Mac with `system`: `On the Mac, run: sudo launchctl kickstart -k system/com.guildwisehq.runner[.<instance>]`.
   - Mac with `own`: `On the Mac, run: launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner`.
   - **Install unknown**, Linux. Both forms, and one line says which is which:
     `On the computer, run: sudo systemctl restart guildwise-runner (the usual install; a named install is guildwise-runner-<name>). If the Guildwise app runs as your own user: systemctl --user restart aom-runner.`
   - Install unknown, Mac: the same shape with the `system/…` and `gui/$(id -u)/…` forms.
   - **Platform unknown** (`null`): both systems, for example
     `Restart the Guildwise app on the computer. Linux: sudo systemctl restart guildwise-runner (or systemctl --user restart aom-runner if it runs as you). Mac: sudo launchctl kickstart -k system/com.guildwisehq.runner (or launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner if it runs as you).`
   - Any other platform string follows the Linux rules, as today.
5. **Help articles.**
   - `troubleshooting.md:19`: replace with both forms per system, saying which is which. The normal install uses the
     system service or LaunchDaemon (named: `-<name>` / `.<name>`); "runs as your own user" uses the `--user` /
     `gui/` forms. WSL2 on Windows: "sign in to the PC again", or inside the Linux, `sudo systemctl restart
     guildwise-runner`. Remove "log out and in again (macOS)".
   - Lines 33 and 35 (`rotate-token`): give the same two forms for stop and start. Same correction, docs only.
   - `cloud-workstations.md:56`: `then sudo systemctl restart guildwise-runner` (or
     `systemctl --user restart aom-runner` if the Guildwise app runs as your own user).

### R3 AI sign-in next button

In `AiSignIn.tsx`, the `SignedIn` next link goes to `settingsLink('code', { computer: workstationId })`
(`/settings/code?computer=…`). This is the setup hub's code step too (`HUB_LINKS.code === '/settings/code'`), so no
first-setup branch is needed. To make it testable, export a small pure function, for example
`export const nextAfterSignIn = (workstationId?: string) => settingsLink('code', { computer: workstationId })`.
Leave **Save and close** (line 63) on AI accounts: it is not the next step.

### R4 Retire after uninstall

`uninstall-words.ts`:

- `retireBefore`: `'It stops Guildwise, tells Guildwise that the computer leaves and forgets the pairing, so it leaves Guildwise by itself. Retire it by hand only if the computer was offline or the server is older: then retire'`
- `retireAfter`: `'on the Computers page, so its agents and cards move on.'` (keep, or shorten).

The rendered sentence stays `before {name} <link>after</link>`. The `computers-uninstall.test.tsx:381` link assertion
(`/Computers page/`) keeps working.

`workstations-and-installer.md:393`: rewrite the paragraph. **The computer leaves Guildwise by itself:** the command
tells Guildwise the computer leaves, then forgets the pairing. Only if the computer could not reach the server (offline)
or the server is older does it print which computer to retire; then go to **Settings > Computers** and click **Retire**
([Retiring a computer](#retiring)). The words "cannot tell Guildwise" must not appear anywhere.

### R5 Footnote

Remove `footnote` from `HEALTH_WORDS` (`components/health/words.ts:10`) and the
`<p className="text-sm text-subtle">{W.footnote}</p>` line in `pages/settings/SettingsOverview.tsx:43`. Leave the rest
of `words.ts` as it is (AddRepoForm uses it).

### R6 Help path

`workstations-and-installer.md:28`: `1. Go to **Settings > Computers** and click **Add a computer** …`.

### R7 Installer hints (`common.sh` hint text only)

- Line 1584: `"$(connect_later ai) (or in the app under Settings > AI accounts)"`.
- Line 1618: `"Skipped: sign in from the Guildwise app or in the app under Settings > AI accounts later."`. Plainer is fine,
  for example `"Skipped: sign in to your AI later under Settings > AI accounts."`.
- Code step: already correct, no change.

Do not touch service names or install behaviour in `linux.sh`, `macos.sh` or `common.sh`.

### R8 CEO name

1. `components/ceo/useCeoName.ts` (merge GWP-870 first; it changes this file):
   ```ts
   /** The name the organization gave its CEO, or null when it has none (no CEO hired yet). The one reader of the name. */
   export function useConfiguredCeoName(): string | null {
     const me = useMe();
     return me.data?.activeOrg?.ceoName?.trim() || null;
   }
   export function useCeoName(_enabled = true): string {
     return useConfiguredCeoName() ?? DEFAULT_CEO_NAME;
   }
   ```
   Where this card must fall back to the word 'CEO' (AC11), callers use `useConfiguredCeoName() ?? 'CEO'`. Behaviour
   for the existing `useCeoName` callers does not change.
2. `Desk.tsx`: make the two labels depend on the name, for example `label: string | ((ceo: string | null) => string)`,
   or a `filterLabel(f, ceo)` helper used where the chips render:
   - `ceo`: `ceo ? `Handled by ${ceo}` : 'Handled by CEO'`
   - `ceoDecisions`: `ceo ? `${ceo}’s decisions` : 'CEO decisions'`

   Keep the accessible chip names starting with the label (the tests match `^…`). Section headings and "N CEO
   decisions marked as read" are **not** in scope.
3. `Breadcrumbs.tsx`: reuse GWP-870's `ceoName` parameter of `crumbsFor`. If GWP-870 has not merged, add the identical
   parameter (`ceoName = ''`, sixth position, passed from `Breadcrumbs` and `AppShell`) so the merge stays trivial.
   - `/org/ceo` gives `{ label: ceoName || 'CEO' }`.
   - `/ceo-chat` and `/ceo-chat/:threadId` give `ceoName ? `Chat with ${ceoName}` : 'CEO chat'`.

   Feed it from `useConfiguredCeoName() ?? ''`, so the fallback is 'CEO', not 'Ada'. Note: if GWP-870 passes
   `useCeoName()` (which is never empty), switch both callers to `useConfiguredCeoName() ?? ''`. The `/settings/ada`
   crumb then uses `withCeoName('Ada', '')`, which gives 'Ada' and is unchanged. Do not edit the `/settings/ada` line.
4. `Ceo.tsx`: use a `label = configured ?? 'CEO'` for `PageHeader title` in the loading and error states and for
   `Tabs label`. The `useCeoName` uses in the EmptyState and skeleton text stay.
5. `lib/orgChart.ts` `(CEO)`: unchanged.

## Acceptance criteria to design

| AC | Covered by |
|---|---|
| AC1 | R1 `pairCommand` returns the literal `guildwise-runner …` (named variant via `instance`); the copy button copies only that; the named form is prose only. |
| AC2 | R1 new `RUNNER_COMMAND_HELP` and the new dialog help line. |
| AC3 | R2 `runnerInstallOf`, stored at hello, `HealthComputer.install`, the `reconnectStep` known branches. |
| AC4 | R2 the `reconnectStep` unknown-install and unknown-platform branches. |
| AC5 | R2 help edits (troubleshooting 19, 33, 35; cloud-workstations 56). |
| AC6 | R3 `settingsLink('code', …)`; it equals the hub code step. |
| AC7 | R4 words and help paragraph. |
| AC8 | R5 remove the footnote and its render. |
| AC9 | R6 Settings > Computers. |
| AC10 | R7 lines 1584 and 1618; the code step is already right. |
| AC11 | R8 `useConfiguredCeoName` with the 'CEO' fallback in Desk, Breadcrumbs and Ceo. |
| AC12 | Merge development (with GWP-870) before starting and before handoff; leave the `/settings/ada` lines and `SettingsAda.tsx` as they are. |
| AC13 | Tests below. |

## Tests

New or updated unit tests:

- **R1** (`apps/web/src/test/pair-dialog.test.tsx`, new):
  - `pairCommand('K7M2-Q9', 'https://hq.example')` equals
    `guildwise-runner pair --server https://hq.example --code K7M2-Q9 --name "My computer"`, and contains no `<`.
  - With `'uat'` it starts with `guildwise-runner-uat pair`.
  - A bad instance throws.
  - Render the dialog with a mocked pairing code: `pair-command` has no `<`, and clicking Copy copies exactly that
    text (mock `copyText`).
  - The help line says "Guildwise app".
- **AC2** (`packages/shared/test/runner-command.test.ts`): `RUNNER_COMMAND_HELP` contains `the Guildwise app`. With
  command tokens removed (`/\S*guildwise-runner\S*/g`), it does not match `/\brunner\b|installer/i`. Update the old
  `<runner user>` assertion.
- **R2**:
  - `runnerInstallOf` cases in `packages/shared/test/runner-command.test.ts`: short command, named short command,
    `sudo -u …-uat -H …`, bare path, `wsl -d …`, the bare `guildwise-runner`, and null.
  - `reconnectStep` cases in `apps/web/src/test/settings-health.test.tsx`: Linux system, Linux named system, Linux own,
    Mac system, Mac named (`system/com.guildwisehq.runner.uat`), Mac own, unknown install (both forms and the "which is
    which" words), unknown platform, Windows/WSL, Codespaces.
  - A drift guard: read `apps/server/src/installer/templates/{common,linux,macos}.sh` with `fs` (as
    `computers-redirects.test.tsx` reads `docs/RUNNER.md`) and assert that `DEDICATED_SERVICE="guildwise-runner"`,
    `LABEL="com.guildwisehq.runner"`, `systemctl --user restart aom-runner` and `${LABEL}${OPT_INSTANCE:+.` are still
    there.
  - Server: an org-health test asserting that `install` follows the stored columns, and a hello test (with the
    existing gateway test harness) asserting that the columns are written. These need the database: run them if the
    server unit suite runs locally, else name them for the tester.
- **R3**: `nextAfterSignIn('w1')` equals `/settings/code?computer=w1`. Render `SignedIn` (or the page in its signed-in
  state): the **Next: connect your code** link `href` starts with `/settings/code`, not `/settings/ai`.
- **R4**: `computers-uninstall.test.tsx`: the notes contain "leaves Guildwise by itself" and "offline", and do not
  contain "cannot tell Guildwise". The `help.test.tsx`-style article checks: `workstations-and-installer.md` has no
  `cannot tell Guildwise` and no `sidebar: Organization`, and does have `Settings > Computers`.
- **R5**: `settings-health.test.tsx:292`: flip to `queryByText(/replaces the Computers box/)` being null. Assert that
  `HEALTH_WORDS` has no `footnote`.
- **R8**:
  - Desk chips with `activeOrg.ceoName: 'Cora'` read `Handled by Cora…` and `Cora’s decisions…`; with
    `ceoName: null` they read `Handled by CEO` and `CEO decisions`. Update `desk-ceo-decisions.test.tsx:243-296` to
    whichever name its `/me` mock gives.
  - `crumbsFor('/org/ceo', '', [], undefined, ORG_TERMS.dev, 'Cora')` gives `Cora`, and with `''` gives `CEO`; the
    same for `/ceo-chat`.
  - `Ceo` loading state header: the name, or `CEO`.
- **Installer**: `apps/server/test/installer-*.test.ts` must stay green. No current test quotes "(or on the Computers
  page)" or the line 1618 text; add an assertion for the new AI hint in `installer-easy-setup.test.ts` (no-keyboard
  or app-install path).

E2E changes for the tester (builders do not edit E2E):

- `e2e/tests/runner-command.spec.ts:24`: the `HELP` regex gets the new wording.
- `e2e/tests/settings-health.spec.ts:56`: the footnote is no longer visible.
- `e2e/video/desk.spec.ts:395,403` (and the narration in `e2e/video/narration/desk.ts:74,78`): the chips carry the
  seeded CEO name.
- Check the pair dialog in `e2e/video/workstations.spec.ts` (it asserts no command text today).

## Risks

- **Migration number collision** with other cards in flight: take the next free number after the last merge of
  development.
- **Own-account PATH:** `~/.local/bin` may not be on PATH in a new terminal. The help line's "if the terminal does not
  find the command, use Add a computer" covers it.
- **`RUNNER_COMMAND_HELP`** is embedded in runner output, DevOps prompts and snapshots. Only the wording changes; run
  the shared, runner and web unit suites.
- **GWP-870 overlap** in `useCeoName.ts`, `Breadcrumbs.tsx`, `AppShell.tsx` and `Desk.tsx`. Merge development after
  GWP-870 lands. Do not edit the `/settings/ada` crumb line, `SettingsAda.tsx` or the GWP-870 Desk lines.
- **Plain-words scanner (GWP-838)** scans `apps/web/src` and `apps/server/src/installer`. New texts say "the Guildwise
  app"; "runner" appears only inside commands.

## Follow-up (not in this card)

`apps/web/src/help/articles/budgets-and-costs.md:57` still says "(sidebar: Organization)". Filed as a backlog
suggestion.
