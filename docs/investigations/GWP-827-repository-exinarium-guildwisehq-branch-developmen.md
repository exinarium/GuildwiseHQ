# GWP-827: shared texts show the runner command of the computer they are about

Revised against the landed code: GWP-799 is merged in `development` (base 96186fec0). The first version of this design
was written against the unmerged GWP-799 branch and proposed a `{runner}` token with two new fillers. GWP-799 then
fixed most of the shared texts itself, using a different convention, in commit f2c1d3279. This revision keeps only
the work that is still open and follows GWP-799's convention.

## Question

GWP-799 fixed the runner command texts in `apps/*`. The texts in `packages/shared/src` must also show the command of the
computer they are about. The caller passes that command in. Where it is not known, the text shows the GWP-799
placeholder and help line. The guard test must scan `packages/shared/src` and find nothing.

## Findings (landed code)

### 1. What GWP-799 provides

- `packages/shared/src/security/runner-command.ts` is the shared builder module. It is exported from the package index
  and excluded from the guard. It exports:
  - `RUNNER_COMMAND_PLACEHOLDER = '<runner command>'`
  - `RUNNER_COMMAND_HELP`
  - `RunnerCliInfo { cli?, shortCli? }`
  - `runnerCliPrefix(info)`
  - `runnerCommandText(info, sub) -> { text, known }`
- The runner's hint source is `apps/runner/src/policy/local-command.ts`. It has `runnerPrefix`, `hintText`, `cliHint(sub)`
  (memoised per process) and `resetCliHint(prefix)` (the test seam). `hintText(null, sub)` returns
  `<runner command> <sub> (<RUNNER_COMMAND_HELP>)`.
- The web helpers are in `apps/web/src/components/workstations/RunnerCommand.tsx`: `useWorkstationCli(id)`,
  `useSoleWorkstationCli()`, `runnerCommandString(w, sub)` (text only, no help), `runnerCommandHelp(w)`
  (`' ' + help` or `''`), `anyRunnerCommand`, and the `<RunnerCommand>` component.
- **The shared convention GWP-799 chose:** `RunnerCommandFor = (sub: string) => string`, declared in
  `packages/shared/src/runs/docker.ts`. A shared text takes a function that builds "the runner command of that computer
  for `sub`":
  - the runner passes `cliHint`, which adds the help line itself when the command is unknown;
  - the web passes `(sub) => runnerCommandString(ws, sub)`.

  The `{runner} ` token survives only as the registry `cli` template that `integrationCli()` fills.

### 2. Status of the card's places in `packages/shared/src`

| Place | Status | Detail |
|---|---|---|
| `runs/docker.ts` (3) | **done by 799** | `runDockerPlaces(cmd)`, `runDockerOffText(off, cmd)`, `runDockerLine(d, cmd)`. The `cmd` parameter defaults to the placeholder without help. Runner: `manager.ts:1399/1465` and `post-merge-images.ts:346` pass `cliHint`. Web: `RunPanel` passes `runnerCommandString(ws, …)` for `env.workstationId`. |
| `safety.ts` (2) | **done by 799** | `terminalOnly(computer, command)` and `readOnly(command)`. The web `SafetyChoice` builds the command with `runnerCommandString(ws, 'setup')` and shows the help line separately. Tested in `safety-choice.test.tsx`. |
| `devops/switch-places.ts` (1) | **done by 799** | `grantPlace(command, orgId)`. A null command gives the placeholder plus help. Its only caller, runner `gate.ts:690`, passes the runner's own `localCommand(runnerCli(policy), 'devops grant', …)`. |
| `integrations/registry.ts` (11, not in the card's 19) | **done by 799** | The `cli` values are `'{runner} …'` templates filled by `integrationCli`. The SSH method step was reworded so it holds no command. Out of scope here. |
| `external/index.ts` `JIRA_SKILL_MD` (1) | **reworded by 799, no command** | Now reads "ask the manager to run this workstation's runner command with `jira-connect` (Settings › Computers in the app shows that command)". |
| `prompt/chat.ts` (3) | **reworded by 799, no command** | The DevOps git-connect bullet, intake step 1 and the `aom source read` bullet. Each now reads "this workstation's runner command with `…` (Settings › Computers …)". |
| `prompt/devops.ts` (1) | **reworded by 799, no command** | The git-connect sentence in the Granted access block, same rewording. |
| `preflight/fixes.ts` (8) | **open** | `PREFLIGHT_FIX_HINTS` (7) and `fixCommandOf` (1) still write a bare `guildwise-runner`. The guard excludes the file explicitly, with the comment "the preflight fix hints move to the builder in their own change". |

The rewording in the last three rows passes the guard. It does not meet AC3 ("the chat and DevOps agent prompts show
that workstation's own command") or requirement 6 ("wording otherwise stays the same; only the command part changes"),
because these prompts now show no command at all. The runner always knows its own command, so these prompts should
carry it, as they did before GWP-799, with the right command.

### 3. The guard (`apps/runner/test/runner-command-texts.test.ts`)

- `RULE2_ROOTS` already includes `packages/shared/src` (GWP-799).
- The only remaining shared hits are the 8 in `preflight/fixes.ts`, which is excluded through `RULE2_EXCLUDE`.
- GWP-799 also added a planted shared check (`safety.ts` readOnly gives 1 rule-2 hit).

### 4. One web gap in "unknown → placeholder plus help line"

`RunPanel` shows the Docker line with `runnerCommandString`. When the env's workstation has reported no command, the
line shows `<runner command> setup …` without the help line. AC4 requires the help line. `runs-ui.test.tsx` has no test
with a known or an unknown workstation command.

### 5. Installer parity (`apps/server/test/installer-run-checks.test.ts`)

GWP-799 already changed this test:
- The first test sets `SHORT_COMMAND=guildwise-runner` and compares each manual line with `PREFLIGHT_FIX_HINTS[id]`.
  This works only because the table still holds the bare short form.
- A second test checks the full `/…/.local/bin/guildwise-runner doctor` form when `SHORT_COMMAND=` is empty.

### 6. Other readers of the fix table

- `PREFLIGHT_FIX_HINTS` and `fixCommandOf` are read only by:
  - runner `doctor/run.ts` `renderText`
  - shared tests (`preflight-states.test.ts:92,99-101`)
  - runner `doctor-states.test.ts:229,250-251`
  - the installer parity test
- `JIRA_SKILL_MD` is read by `prompt/chat.ts:241` and `packages/shared/test/m7.test.ts:91`.
- Desktop and app-api do not read these symbols; they use `fixWebPathOf`.
- Guildwise-Cloud and Guildwise Agents do not read them either.

## Options

| | A. Follow GWP-799's `RunnerCommandFor` callback for the remaining texts (recommended) | B. The original `{runner}` token plus `fillRunnerCommand`/`withRunnerCommand` |
|---|---|---|
| Consistent with landed shared code | yes: same shape as `runDockerPlaces(cmd)` and `runDockerOffText(off, cmd)` | no: it adds a second convention next to 799's callback |
| Runner callers | pass `cliHint` directly (the help line comes from the one runner hint source) | need a new `ownRunnerCli()` / `cliInfoOf()` with the shortCli trap |
| Size | small: fixes.ts, 3 prompt texts, 1 skill text, RunPanel help, tests | larger, and it rewrites code 799 just landed |

## Recommendation and design

Option A. Drop the `{runner}` token fillers, `ownRunnerCli` and the `MethodSteps` change from the first design.

### 1. Shared builder: `packages/shared/src/security/runner-command.ts`

- Move `export type RunnerCommandFor = (sub: string) => string;` here from `runs/docker.ts`.
  - `docker.ts` then imports the type and no longer declares it.
  - Do not re-export it from `docker.ts` as well. The package index already exports both modules, and the type has no
    path imports.
- Add the plain-text unknown form, the same as the runner's `hintText(null, sub)`:

```ts
/** Plain text (CLI output, refusals, agent prompts): the command of that computer, or the placeholder with the help line. */
export function runnerCommandHint(info: RunnerCliInfo | null | undefined, sub: string): string {
  const t = runnerCommandText(info, sub);
  return t.known ? t.text : `${t.text} (${RUNNER_COMMAND_HELP})`;
}
/** Where nothing says which computer: the placeholder with the help line. */
export const unknownRunnerHint: RunnerCommandFor = (sub) => runnerCommandHint(null, sub);
```

- Leave the default of `runs/docker.ts` (`unknownRunnerCommand`, placeholder without help) as it is. The web shows the
  help line separately (section 4), and changing that default would change web texts 799 has tested.

### 2. `packages/shared/src/preflight/fixes.ts` (the 8 open places)

- Replace the constant `PREFLIGHT_FIX_HINTS` with a function in the shape of `runDockerPlaces`:
  ```ts
  /** What the person runs or does for a fix, with that computer's own runner command (`cmd`). The installer's fix_hint prints the same text. */
  export function preflightFixHints(cmd: RunnerCommandFor): Readonly<Record<PreflightFixId, string>> {
    return {
      'install-pdf-renderer': `run ${cmd('fix install-pdf-renderer')}`,
      'install-yt-dlp': `run ${cmd('fix install-yt-dlp')}`,
      // admin and sentence entries unchanged ('run sudo guildwise-admin fix …' is not a runner command)
      'free-disk-space': `free some disk space, then run ${cmd('doctor')}`,
      'connect-code-hosting': `run ${cmd('connect github --terminal')}`,
      'sign-in-ai': `run ${cmd('connect ai --terminal')}`,
      'install-ai-runtime': `run ${cmd('connect ai --terminal')}`,
      'trust-approval-passkey': `run ${cmd('passkey trust')}`,
      …
    };
  }
  ```
- Also export `fixHintOf(fixId: string, cmd: RunnerCommandFor): string | undefined`.
- `fixCommandOf(fixId, platform, cmd: RunnerCommandFor)`:
  - runner fixes return `cmd(\`fix ${fixId}\`)`;
  - admin fixes are unchanged;
  - everything else returns `fixHintOf(fixId, cmd)`.
- `cmd` is **required** (requirement 2). There is no default here, because every caller knows which computer it is about.
- The wording is unchanged; only the command part is built.
- The doc comment on line 6 may keep `guildwise-runner fix <id>`, because the guard skips comment lines. Better to write
  "the runner command's `fix <id>`".

### 3. Prompts and the built-in Jira skill (back to the original wording, with the real command)

- `external/index.ts`:
  - `JIRA_SKILL_MD` becomes `jiraSkillMd(cmd: RunnerCommandFor): string`.
  - Step 2 returns to the pre-799 wording with the command built: ``ask the manager to run `${cmd('jira-connect')}` on
    this workstation``.
  - The rest of the skill is byte-identical. Remove the constant, because a constant would need a fixed command.
- `prompt/chat.ts` `renderChatInstructions(agent, ctx, opts)`:
  - New `opts.runnerCommand?: RunnerCommandFor`. Inside, `const cmd = opts.runnerCommand ?? unknownRunnerHint`.
  - Three texts return to their pre-799 wording with `${cmd(…)}`:
    - the DevOps bullet: ``tell the user to run `${cmd('git-connect <provider>')}` in a terminal here or use the Connect helper …``
    - intake step 1: ``ask the manager to run `${cmd('jira-connect')}` on the workstation``
    - the `aom source read` bullet: same as intake step 1
  - `renderIntakeSection` gets `cmd` as a new last parameter. The skill line becomes
    `(jiraSkill?.trim() || jiraSkillMd(cmd)).trim()`. The owner's own vault skill is passed through as it is.
- `prompt/devops.ts`:
  - `renderDevopsInstructions(brief, devops, opts: { runnerCommand?: RunnerCommandFor } = {})`.
  - The git-connect sentence returns to ``tell the user to run `${cmd('git-connect <provider>')}` or use the app's
    Connect helper``.
  - The default is `unknownRunnerHint`.
- The options are optional only because about 80 test calls use these renderers. Every runner caller passes the option
  (runner tests below).
- `<provider>` passes `SUB_RE`.
- With an unknown command the help sentence lands inside the backticks. That is the same as GWP-799's Docker places with
  `cliHint`, and on a runner it practically never happens, because the runner always knows its own `localCli`.
- Prompt structure is unchanged: the same bullets, and only the command words differ.

### 4. Runner (`apps/runner`): pass its own `cliHint`

| File | Change |
|---|---|
| `doctor/run.ts` `renderText(evals, platform?, cmd: RunnerCommandFor = cliHint)` | `fixCommandOf(e.record.fixId, platform, cmd)` |
| `chat/chat.ts:1645` (ChatManager) | `renderChatInstructions(…, { …, runnerCommand: cliHint })` |
| `devops/requests.ts:178` | `renderDevopsInstructions(brief, devops, { runnerCommand: cliHint })` |

- No change is needed in `runs/manager.ts`, `checks/post-merge-images.ts` or `policy/gate.ts`; they are done by 799.

### 5. Web (`apps/web`): the help line on the Docker line

- `components/runs/RunPanel.tsx`: after the Docker line, when `env.docker` is not allowed and `off` names a place with a
  runner command (`ceiling`, `docker_none`, `setup`), add `runnerCommandHelp(ws).trim()` when it is not empty:
  ```tsx
  {dockerHelp && <span className="block text-xs text-muted" data-testid="run-docker-help">{dockerHelp}</span>}
  ```
  This uses the same look and helper as `SafetyChoice`.
- Keep `useWorkstationCli(env.workstationId)`. The env names its computer, so never use the sole-workstation fallback
  here (the GWP-799 rule). On a project board with exactly one known computer, its envs name that computer, so its
  command shows.
- No Copy button exists on this line, and none is added.
- Desktop: no change.

### 6. Guard

- In `RULE2_EXCLUDE`, remove `/^packages\/shared\/src\/preflight\/fixes\.ts$/` and the comment above it, as the **last**
  step.
- First record in the handoff that the root alone lists the 8 hits in `fixes.ts`. Then remove the exclusion with zero
  findings.
- No `runner-command-text:` escapes.

### 7. Tests (stay exact: known command → exact text, unknown → placeholder plus help)

| Test | Change |
|---|---|
| `packages/shared/test/preflight-states.test.ts:92,99-101` | Use `preflightFixHints(k)` with `k = (s) => \`guildwise-runner-uat ${s}\``, `toBe('guildwise-runner-uat fix install-yt-dlp')` and `toBe('run guildwise-runner-uat connect ai --terminal')`. Add a case with `unknownRunnerHint`: `toBe(\`run <runner command> connect ai --terminal (${RUNNER_COMMAND_HELP})\`)`. The admin case is unchanged. |
| new cases in `packages/shared/test/` (for example `runner-command.test.ts`, if it exists, else a new file) | `runnerCommandHint` for a short command, a full `sudo -u … -H /…/guildwise-runner` command and null. `jiraSkillMd(k)` contains ``run `guildwise-runner-uat jira-connect` on this workstation``. `jiraSkillMd(unknownRunnerHint)` contains the placeholder and the help line. |
| `apps/runner/test/doctor-states.test.ts:229,250-251` | Line 229: `fixHintOf(c.fixId, cliHint)` is truthy. Lines 250-251: `resetCliHint('sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner')`, then exactly `'      to fix: run sudo -u … connect ai --terminal'`. Add a short-command case and a `resetCliHint(null)` case (placeholder plus help). Reset in `afterEach`. |
| `packages/shared/test/ba-prompts.test.ts:36-47` | Pass `runnerCommand: k`. Expect ``ask the manager to run `guildwise-runner-uat jira-connect` `` in intake step 1, in the bullet and in the built-in skill. Keep the `not.toMatch(/guildwise-runner jira-connect/)` assertion. Add a case with no option: placeholder plus help. |
| `packages/shared/test/m7.test.ts:91` | `jiraSkillMd(unknownRunnerHint)` matches `/read-only/`. |
| DevOps snapshots (`packages/shared/test/__snapshots__/devops-instructions/*.md`, 7) | The snapshot test passes `{ runnerCommand: (s) => \`guildwise-runner ${s}\` }`. The snapshot diff must show only the git-connect line, back to its pre-799 wording. Add one non-snapshot case with no option (placeholder plus help). |
| runner chat and DevOps prompt rendering | Add a ChatManager test (or extend an existing chat-instructions test) and a `devops/requests.ts` test. After `resetCliHint('guildwise-runner-uat')`, the instructions contain `` `guildwise-runner-uat git-connect <provider>` ``. |
| `apps/server/test/installer-run-checks.test.ts:233` | Keep 799's approach (`SHORT_COMMAND=guildwise-runner`) and compare with `plain(fixHintOf(id, (s) => runnerCommandText({ shortCli: 'guildwise-runner' }, s).text)!)`. `RUNNER_USER_RE` accepts `guildwise-runner`. The full-form test stays as it is. |
| `apps/web/src/test/runs-ui.test.tsx` | Mock the workstation list: (a) the env's workstation with `localAuthority.shortCli = 'guildwise-runner-uat'`: the line contains `guildwise-runner-uat setup --ceiling-docker on` and `run-docker-help` is absent; (b) the workstation is not in the list: the line contains `<runner command> setup --ceiling-docker on` and `run-docker-help` holds `RUNNER_COMMAND_HELP`; (c) only `project` is off: no help line. There is no copy button in the panel's Docker line. |
| `apps/runner/test/runner-command-texts.test.ts` | Remove the exclusion. Add a planted check: `scanText('packages/shared/src/preflight/fixes.ts', "  'x': 'run guildwise-runner doctor',")` gives 1 hit. |

## Acceptance criteria mapping

| AC | Design |
|---|---|
| GWP-799 merged first | Done: it is in `development` (`aom card facts`). |
| The places render the caller's command | docker, safety and switch-places: done by 799. fixes.ts: §2. JIRA skill, chat and devops prompts: §3. |
| A workstation with a different command sees its own | Runner: `cliHint` passed in by doctor, ChatManager and DevOps requests (§4; tests with `resetCliHint`). Web: RunPanel and SafetyChoice use `useWorkstationCli` (799, plus the §7 runs-ui test). |
| Unknown → placeholder plus help line, no Copy | `cliHint`/`unknownRunnerHint` give the help in plain text. RunPanel gets the help line (§5). SafetyChoice already shows it (799). No Copy button on any of these texts. |
| A project view with exactly one known computer shows its command | RunPanel on the project board uses the env's own workstation (§5, runs-ui case a). |
| Guard includes shared, zero findings | Shared is already in `RULE2_ROOTS`. Removing the fixes.ts exclusion (§6) leaves zero findings. |
| Old-string tests updated and equally strict | §7. |
| Full suites plus typecheck/build | Run the `packages/shared`, `apps/runner`, `apps/web`, `apps/desktop` (no change expected) and `apps/server` unit tests (installer-run-checks), and the monorepo typecheck. |

## Risks

- **Signature changes.** `PREFLIGHT_FIX_HINTS` becomes a function, `fixCommandOf` gets a required `cmd`, and
  `JIRA_SKILL_MD` becomes `jiraSkillMd(cmd)`. TypeScript finds every caller, and no sibling repository uses them.
- **Rewording again.** The three prompt texts and the skill step go back to their pre-799 wording. Show the exact
  before/after lines in the handoff.
- **Help inside backticks** when a runner's command is unknown. This matches 799's Docker places, and it is practically
  unreachable on a runner.
- **Size.** About 150-250 changed lines across shared, runner, web and tests. The card is already marked large.

## Assumption review (GWP-799 landed)

| # | Assumption | Result |
|---|---|---|
| 1 | `runner-command.ts` exports and guard exclusion | Holds. |
| 2 | `cliHint`, `hintText`, `runnerPrefix`, `resetCliHint` with a memo; the `hintText(null)` form | Holds. |
| 3 | The guard with shared added finds 30 hits | **Did not hold.** 799 added shared to `RULE2_ROOTS` itself, rewrote registry, docker, safety, switch-places, the prompts and the skill, and excluded only `preflight/fixes.ts`. The design now covers fixes.ts, the command-less rewording of the prompts and skill (AC3), and the RunPanel help gap. It follows 799's `RunnerCommandFor` convention instead of `{runner}` fillers. |
| 4 | Web `useWorkstationCli` and the other web helpers | Holds. |
| 5 | Installer parity test still compares with bare hints | **Changed by 799.** It now sets `SHORT_COMMAND=guildwise-runner` and has a full-form test. Keep that, and compare with `fixHintOf` (§7). |
