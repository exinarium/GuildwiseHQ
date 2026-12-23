# GWP-509: DevOps on the Gemini CLI and Codex (design)

Step 5 of the GWP-443 design (`docs/investigations/GWP-443-part-of-2-0-repository-guildwisehq-apps-runner-app.md`,
sections 2.4, 4.2 and 4.3). Base: `081e77a82` (development).

## 1. Question

How can the DevOps engineer run on the Gemini CLI and on Codex inside the runner's DevOps safety box, with the
same guard shell as opencode (GWP-518/519), while Codex in its own sandbox stays refused with a named reason and
nothing ever runs unboxed?

## 2. Findings

### 2.1 What already exists

| Piece | Where | Reusable as is? |
|---|---|---|
| Shared rule | `packages/shared/src/models/runtimes.ts`: `RUNTIME_GUARANTEES` rows (Gemini `devopsBox: false`; Codex `devopsBox: false`, `devopsBoxNeedsHarness: true`), `devopsRuntimeProblem`, `devopsUnboxedProblem`, `devopsWorkProblem`, `runtimeRoleRefusal` | Yes. Only the two rows and the Codex own-sandbox text change |
| Box probe | `box/devops-launch.ts` `devopsBoxProbe` (sandboxMissing, bwrap, harness self-test, `probeDevopsBox`) | Yes |
| Guard shell probe | `devopsGuardShellProbe` | Yes, plus a Codex-specific login-shell check (2.4) |
| Guard shell | `box/guard-shell.ts` (`-c`, `-lc`, `-l -c` forms), `sandbox/harness-sandbox.ts` `guardShell` (binds over `/usr/bin/bash` and `/bin/bash`, real bash at `/run/aom-guard/bash`) | Yes |
| Guard | `devops/guard.ts` `runGuardShellCheck` → `guardDecision` (same classifier, guard file and audit as the hook) | Yes, plus an exact unwrap of Gemini's command wrapper (2.3) |
| Box plan, grants, guard file | `box/launch.ts` `boxSandbox`; `devops-launch.ts` `openBoxGrants`, `devopsGuardConfig`, `writeDevopsGuardFile`, `boxGrantLines`, `devopsGrantExtraDeny`, `pathSpellings` | Yes |
| The launch orchestration | `adapters/opencode.ts` `startBoxed` (lines 804-1075): inner/outer level, config dir, guard dir, grants by fd, guard file and guard shell, box plan, routes, private endpoints, `holdWriters`, cleanup, `{ guardConfig, grantContext, grantFolders }` decoration | No: it is inline in the opencode adapter. ~70 % is runtime-neutral |
| Gemini adapter | `adapters/gemini.ts` `start`/`startChat` throw `devopsUnboxedProblem` (1199, 1240); `runPrepared` builds key routes (`/gemini`, `x-goog-api-key` added outside), but always passes `hiddenFromShell` | Command builder and settings reusable; the launch is not (the DevOps box forbids the hidden-file shim) |
| Codex adapter | `adapters/codex.ts` `start`/`startChat` throw (1622, 1712); `runHarnessIn` builds the `/openai` key route and `openai_base_url`; uses `replaceShell` and `hiddenFromShell` | `buildCodexHarnessCommand` with `auth: 'key'` reusable; the launch is not (`replaceShell`/`hiddenFromShell` are refused in a DevOps box) |
| Runner routing | `runner.ts` ~5039-5082: `routeDevopsShift` (boxMissing/boxBroken), then `devopsRouteProblem(route, msg, guardShellMissingOf(msg))`; `supervisor.ts` 4152 `devopsOuterProblem` | Needs the Codex `harness` fact (2.5) |
| Server | `apps/server/src/commands/devops.ts` `alignDevopsRuntime` | Does not hard-code a runtime list: **no change** (req. 4) |

### 2.2 Credentials: an API key only

A DevOps box never holds a login or key (S5/S10, `harnessBwrapArgs` refuses `hiddenFromShell`/`shimDir`/`shellOverride`
in a DevOps box, so a login file could not even be hidden from the shell). Both CLIs already support a key that the
runner's egress route adds outside the box:

- Gemini: route `/gemini` → `generativelanguage.googleapis.com`, header `x-goog-api-key` (gemini.ts 1127-1137); the CLI
  gets a stand-in `GEMINI_API_KEY` and the bridge base URL (`buildGeminiCommand` with `auth: 'key'`).
- Codex: route `/openai` → `api.openai.com`, `authorization: Bearer <key>` (codex.ts 1551-1561); the CLI gets
  `forced_login_method=api`, `openai_base_url=http://127.0.0.1:<bridge>/openai/v1` and a stand-in `CODEX_API_KEY`.

GWP-443 (2.4) and the GWP-449 owner answer ("DevOps on vendor-login-only CLIs parks") settle it: a Google login or a
ChatGPT login is never used for DevOps; with no key, `boxMissing` names it and the request parks like opencode's
missing provider.

### 2.3 How each CLI starts its shell (what the guard shell sees)

- **Gemini CLI** (upstream `packages/core/src/utils/shell-utils.ts`, `getShellConfiguration`): always `bash -c <script>`
  found on `PATH` (never `$SHELL`, no `-l`). `/usr/bin/bash` is covered by the guard shell. **But** the tool wraps the
  model's command (`packages/core/src/tools/shell.ts`, `wrapCommandForBackgroundPIDs`, non-Windows):

  ```
  _bgpids_file='<os.tmpdir()>/gemini-shell-XXXXXX/bgpids.tmp'
  (
    trap 'jobs -p > "$_bgpids_file"' EXIT
  <the model's command, trimmed>
  )
  __code=$?
  exit $__code
  ```

  Judged as is, the guard would see this script: an approved command (`approvedCommands`, exact match) would never
  match, and the audit entry would differ from opencode/Claude Code. That breaks AC1 ("same refusal text and audit
  entry"). The guard must unwrap this exact form before judging (design 3.4).
- **Codex**: runs commands through the runner user's login shell from the passwd entry (with `allow_login_shell=false`:
  `<shell> -c <command>`; `-lc` where it is a login call), and the unified exec tool (on by default on Linux) takes a
  command string for the same shell. The existing harness relies on "Codex starts `/bin/bash` by its absolute path"
  (`replaceShell`). If the owner's login shell is zsh, Codex would start `/usr/bin/zsh -c ...`, which the guard shell
  does not cover. That must fail closed (design 3.5).

### 2.4 Codex in its own sandbox

`CodexAdapter.sandboxKind()` is `native` on macOS (`auto`) or when `runtimes.codex.sandbox: "native"`. There, no
runner box exists around Codex and the guard shell cannot be put in front of its shell: refuse, naming all three
guarantees, the reason and the way out (AC3).

### 2.5 Where the refusal for Codex-native must come from

Today `devopsRouteProblem` only receives `guardShellMissing`, never `harness`. So for Codex-native the runner would
route first: either `boxMissing` gives a reason, which `routeDevopsShift` turns into "DevOps cannot work on this
computer yet ... run `guildwise-runner setup` again" plus a Desk "fix the box" step (wrong advice), or it gives none
and an approved/held job could be offered before the adapter refuses at start. The runner must know `harness` for the
agent's runtime **before** routing.

### 2.6 Overlapping cards

- GWP-565 (opencode outer box: Docker gatekeeper and tool-folder write) is queued in build and GWP-566 (release prep in
  the opencode outer box) depends on it; both change `opencode.ts` `startBoxed`. Refactoring that function here would
  conflict with both. Do not touch `opencode.ts`.
- GWP-520 (docs, DevOps on other backends) is done and merged: no conflict on `devops-and-hygiene.md`.
- GWP-563/564/565 touch `devopsWorkProblem`; this card changes only the two runtime rows and the Codex own-sandbox text
  in `devopsRuntimeProblem`, not `devopsWorkProblem`.

## 3. Options compared

| | A. Copy opencode's `startBoxed` into gemini.ts and codex.ts | B. New runtime-neutral launcher for the harness CLIs, used by Gemini and Codex; opencode left as is (**recommended**) | C. B, and move opencode onto it now |
|---|---|---|---|
| Duplication | ~2 × 270 lines | one module (~300 lines) plus two small CLI specs | none |
| Conflict with GWP-565/566 | none | none | high (both rewrite `startBoxed`) |
| Same guard path for every runtime (constraint) | yes, but three copies drift | yes: one launcher for two runtimes, the same guard helpers as opencode | yes |
| Risk to opencode/Claude (constraint) | none | none | medium |

Recommendation: **B**. Converging opencode onto the launcher becomes a backlog follow-up after GWP-565/566, as GWP-443
4.2 already left Claude Code on its own launch.

## 4. Design

### 4.1 Shared rule (`packages/shared/src/models/runtimes.ts`)

Rows (only these two; opencode untouched):

```ts
[CODEX_RUNTIME]: { ..., devopsBox: true, devopsBoxNeedsHarness: true, devopsGuardShell: true },
[GEMINI_RUNTIME]: { ..., devopsBox: true, devopsGuardShell: true },
```

`devopsRuntimeProblem`, the own-sandbox branch (all three guarantees now, because without the box nothing holds and
the guard cannot be put in front of the shell):

```ts
if (g.devopsBoxNeedsHarness && env.harness === false)
  return devopsGuaranteeProblem(
    ALL_DEVOPS_GUARANTEES,
    `${g.short} runs in its own sandbox on this workstation, where the runner cannot put its safety box and command guard around it: set the runner to use its own sandbox for ${g.short} (runtimes.${g.runtime}.sandbox "harness", Linux and WSL2) or pick another runtime for the DevOps engineer`,
  );
```

Result: `devopsRuntimeProblem('gemini')` → null; `('codex', {harness: true})` → null; `('codex', {})` → null (the
server does not know; the runner decides, as for the CEO); `('codex', {harness: false})` → the text above.
`codexRoleProblem` keeps its strict default `{ harness: false }`, so it still refuses DevOps (now with the new text).
`devopsWorkProblem` needs no change: Gemini and Codex-harness get `box` and `outer` (where the guard shell can run),
and `scan`/`prep` stay refused with the existing texts (`${g.short}` makes them name the right CLI). Update the doc
comment of `runtimeRoleRefusal` ("cannot host the DevOps guard") and the row comments.

Do **not** touch `packages/shared/src/index.ts` (everything is already exported), so the related-test check stays small.

### 4.2 Runtime-neutral launcher: `apps/runner/src/box/harness-devops-box.ts` (new)

Lift the runtime-neutral part of `opencode.ts` `startBoxed` into one function. Keep the order and the helpers exactly
(the opencode code is the reference, line references are to it):

```ts
export interface HarnessBoxCli {
  id: string;                     // 'gemini' | 'codex'
  short: string;                  // RUNTIME_GUARANTEES[id].short
  /** The checked binary (lookupBin on the runner's own PATH with the forbidden roots of opencode.ts boxedBin). */
  bin(): { path: string; real: string };
  installDirs(real: string): string[];          // geminiInstallDirs / codex installPaths()
  /** Writes the CLI's config into the box config dir and returns how to start it. Never a credential. */
  command(o: {
    input: ShiftStartInput | ChatStartInput; chat: boolean; level: 'inner' | 'outer';
    configDir: string; boxHome: string; tmp: string; instructionsFile: string;
    grantDirs: string[];                        // writable grant folders (Gemini: --include-directories)
  }): { args: string[]; env: Record<string, string>; stdin: string };
  /** The model route(s): the key is added outside the box. */
  routes(input): EgressRoute[];
  parser(input, chat): SessionParser;           // GeminiStreamParser / CodexStreamParser with key source
}

export async function launchHarnessDevopsBox(
  cli: HarnessBoxCli,
  input: ShiftStartInput | ChatStartInput,
  chat: boolean,
  d: { paths?: RunnerPaths; realHome: string; toolchainPaths: string[]; extraAllowedDomains: string[];
       endpoints: PrivateEndpoint[]; launch?: typeof launchInHarnessSandbox; guardShellEnv: () => RuntimeEnvironment },
): Promise<RuntimeSession>
```

Steps (as opencode 804-1075): outer = shift without `devopsBox`; outer backstop refuses `dockerGate`/`toolchainWrite`
(`devopsGuaranteeProblem(['approval'], ...)`) and `devopsWorkProblem(cli.id, '', 'outer', guardShellEnv())`; config
dir via `boxConfigDir`; guard dir `${configDir}.guard`; `boxSandbox` plan with `claudeBin: bin.real`,
`cliInstallDirs`, `plumbingReadPaths` (guard dir for outer); grants via `openBoxGrants` + `devopsGuardConfig`
(`dockerRoute: { kind: 'outer', docker: false }`, `toolchainWrite: null`); `writeDevopsGuardFile` and
`writeDevopsGuardShell` (real shell `GUARD_REAL_SHELL_IN_BOX`, `selfCommand('aom')`); `sandboxPlan.guardShell =
{ shim, real: realShellPath() }` for outer only; instructions = `instructionsMarkdown` + `boxGrantLines`; env gets
`AOM_DEVOPS_GUARD` and `GIT_SSH_COMMAND = sshThroughProxy(BRIDGE_PORT)` for outer, and `delete env[GUARDED_MARKER]`;
`launchInHarnessSandbox({ routes, cliHosts: [], extraHosts, privateEndpoints: devopsBoxPrivateEndpoints(...) +
outerEgress, publicEndpoints, sandbox: sandboxPlan, cmd })` with **no** `hiddenFromShell`, `unsetForShell`,
`replaceShell`, `aomOnlyShell`, `shimDir` or `writeScope`; `holdWriters`; `spawnSession({ otherBranchesFenced: true,
inheritEnv: false, extraFds, input: stdin, ... })`; cleanup removes the guard dir; decorate the session with
`guardConfig`, `grantContext`, `grantFolders` (the supervisor's `devops-approval` judgement reads them). Close the fds in
`finally`.

Also export `harnessOuterLacks(short)` returning
`{ docker: \`${short}'s outer box has no Docker gatekeeper yet\`, toolWrite: \`${short}'s outer box cannot write the tool folder yet\` }`
(the same words as `OPENCODE_OUTER_LACKS`, which stays where it is).

### 4.3 Gemini (`apps/runner/src/adapters/gemini.ts`)

- `GeminiHost`: add `boxProbe?`, `guardShellProbe?`, `boxedBin?`, `pathVar?` (same test hooks as `OpencodeHost`).
- `devopsKey(orgId?, account?)`: `this.store?.get('google', orgId, account)` (workstation key over organization key),
  whatever `authMode` says (the login never enters the box; `authMode` keeps governing every other session).
- `boxMissing(agent?)`: not Linux → `'the Gemini CLI runs only on Linux here'`; `devopsBoxProbe(platform, pathVar)`;
  with an agent and no key → `'the Gemini CLI has no Google Gemini key on this workstation for DevOps: add one under
  Workstations > Model providers (the safety box never holds a Google login or a key)'`.
- `guardShellMissing()`: `devopsGuardShellProbe()`. `outerBoxLacks()`: `harnessOuterLacks('Gemini CLI')`.
- `start`: after `assertRole` (which now passes DevOps), replace the throw with the opencode pattern:
  `if (input.devopsGuard || input.kind === 'devops' || isDevopsRole(input.agent)) { const r =
  harnessDevopsRefusal(GEMINI_RUNTIME, input, this.guardShellEnv()); if (r) throw ...; return
  launchHarnessDevopsBox(this.boxCli(), input, false, ...) }`. `harnessDevopsRefusal` is `opencodeDevopsRefusal`
  generalised (same `opencodeDevopsWork` mapping: prep, scan, unboxed, box, outer); put it in the new module, do not
  edit opencode's.
- `startChat`: DevOps with `devopsBox === true` → inner box; otherwise keep the `devopsUnboxedProblem` refusal.
- Before the launch: check the key again (`boxMissing(agent)`), throw `the safety box for DevOps cannot start on this
  computer: <reason>` as opencode does.
- `boxCli().command`: HOME = box home; `.gemini/settings.json` = `geminiSettings({ auth: 'gemini-api-key' })`;
  session defaults file + instructions file (`geminiSessionSettings`, the instructions file name) under the config dir;
  policy file `geminiBoxPolicy(perms, 'devops')`: `run_shell_command` allow with the role's denied prefixes
  (`deniedShellPrefixes`) as deny rules, write/edit tools allow, `web_fetch` and `google_web_search` deny, no ask rules
  (an ask is a refusal in headless mode); `buildGeminiCommand({ auth: 'key', includeDirs: grant folders + clones,
  ghome: box home, policyFile, sessionEnv: { ...sessionEnv, HOME, TMPDIR: tmp }, bridgePort: 3128 })`. No skills lease,
  no login copy, no `harvestLogin`. Routes: the existing `/gemini` key route (and `host.upstream` in tests).

### 4.4 Codex (`apps/runner/src/adapters/codex.ts`)

- `CodexHost`: add `boxProbe?`, `guardShellProbe?`, `boxedBin?`, `pathVar?`, `loginShell?: () => string`.
- `devopsKey(orgId?)`: `this.cfg.apiKey` (runtimes.codex.apiKey), else `this.host.store?.get('openai', orgId)`,
  whatever `authMode` says.
- `boxMissing(agent?)`: `sandboxKind() !== 'harness'` → `devopsRuntimeProblem(CODEX_RUNTIME, { harness: false })`
  (fail closed for every caller of `boxMissing`); then `devopsBoxProbe`; then no key →
  `'Codex has no OpenAI key on this workstation for DevOps: add one under Workstations > Model providers or set
  runtimes.codex.apiKey (the safety box never holds a ChatGPT login or a key)'`.
- `guardShellMissing()`: `devopsGuardShellProbe()`, then **the login-shell check**: `(host.loginShell ??
  (() => userInfo().shell ?? ''))()` must resolve (realpath) to a path in `guardShellPaths()` or to the same file as
  `realShellPath()`; else `"Codex starts commands with this computer's login shell (<shell>), which the runner's guard
  shell does not cover: make bash the runner user's login shell"`. Fail closed: outer work is refused naming the approval
  ceiling and this reason; the inner box still runs (it has no guard, as on every runtime).
- `devopsEnvironment()`: `{ harness: this.sandboxKind() === 'harness' }` (new optional `RuntimeAdapter` method, 4.5).
- `outerBoxLacks()`: `harnessOuterLacks('Codex')`.
- `start`/`startChat`: as Gemini, with the prefix `codex_role_refused:` kept (the adapter's convention), and the
  refusal computed with `{ harness, ...guardShellEnv }`. `assertRole` already passes `harness`.
- `boxCli().command`: CODEX_HOME = `<configDir>/codex` (fresh, no `auth.json` ever copied in), `AGENTS.md` there with
  the instructions, `rules/aom.rules` = `codexRules(perms, 'devops', true)` (the denied prefixes, defence in depth);
  `buildCodexHarnessCommand({ auth: 'key', web: false, codexHome, cwd: requestDir, shellEnv: { ...shellEnv(input),
  ...proxyEnv(BRIDGE_PORT), HOME: boxHome, TMPDIR: tmp }, bridgePort: BRIDGE_PORT })` (`sandbox_mode =
  danger-full-access`: the box is the boundary). Pin the shell path for the guard: verify against the installed Codex
  (real-binary test, 4.7) which tool runs commands in `codex exec` and add the `-c` overrides that keep every command on
  `<login shell> -c|-lc <command>` (for example the unified-exec feature flag, if its `shell` argument lets the model
  pick another shell). `--strict-config` makes an unknown key fail the start, which is fail closed. Routes: the existing
  `/openai` key route.

### 4.5 Runner wiring (`types.ts`, `runner.ts`, `supervisor.ts`, `policy/devops-route.ts`)

- `RuntimeAdapter`: add `devopsEnvironment?(): Pick<RuntimeEnvironment, 'harness'>` (absent: `{}`).
- `devopsRouteProblem(route, msg, guardShellMissing, env = {})` and `devopsOuterProblem(msg, guardShellMissing,
  env = {})`: merge `env` into the `RuntimeEnvironment` they pass to `devopsWorkProblem`. Existing callers and tests keep
  working.
- `runner.ts`: a private `devopsEnvOf(msg)` = `adapter.devopsEnvironment?.() ?? {}`; pass it in the two calls
  (`devopsRouteProblem` ~5078, `outerProblem` ~5535). **Before** `routeDevopsShift` (~5039), refuse at once when
  `devopsRuntimeProblem(msg.agent.runtime, devopsEnvOf(msg))` is not null:
  `this.supervisor.refuseStart(msg.shiftId, \`runtime_role_refused: ${p}\`)` and return, so Codex-native never gets
  the "fix the box, run setup" text or a Desk step, and nothing is held (AC3, "refused before it starts").
- `supervisor.ts` 4152: pass the same env.
- No server change: `alignDevopsRuntime` does not hard-code runtimes. (It also does not ask the shared rule; that is
  older than this card: backlog suggestion.)

### 4.6 Guard (`apps/runner/src/devops/guard.ts`)

`unwrapCliShellForm(command): { command: string; extraWrite?: string } | null`: recognises **only** Gemini's exact
wrapper (anchored regex on the whole string: the `_bgpids_file=<single-quoted absolute path ending in
/gemini-shell-[A-Za-z0-9]{6}/bgpids.tmp>` line, `(`, the fixed `trap 'jobs -p > "$_bgpids_file"' EXIT` line, the
body, `)`, `__code=$?`, `exit $__code`). In `runGuardShellCheck` (the shell path only; the hook never sees this form):

1. If it matches, judge the body with `guardDecision` (so the decision, rule, audit entry and approved-command match are
   exactly those of the same command on opencode or Claude Code), **and** judge the wrapper's own write as a synthetic
   `: > '<bgpids path>'` with `classifyCommand` (no audit line for it); either refusal refuses the whole command. A
   `_bgpids_file` path outside the write roots (an agent writing the wrapper itself to truncate a file) is refused.
2. No match: judge the string as is (today's behaviour; a changed wrapper fails closed: approved commands do not
   match, the classifier judges every part).

### 4.7 Tests (the builder writes them; unit only)

| Test file | What | AC |
|---|---|---|
| `packages/shared/test/devops-guarantees.test.ts` | replace "Gemini and Codex refuse every kind" (198-206) with: Gemini and Codex-harness → `box`/`outer` null, `scan`/`prep` named; Codex `{harness:false}` → names all three, "own sandbox", `runtimes.codex.sandbox`, "another runtime"; Codex `{}` → null; flags `devopsGuardShell` true | AC6 |
| `role-guarantees.test.ts` row 92, `codex-runtime.test.ts` 106/112, `role-runtime-docs.test.ts` | Gemini DevOps → null; codexRoleProblem default still refuses; the docs table cells follow the rule | AC6, AC8 |
| `apps/runner/test/devops-guard-matrix.test.ts` 108-136 | add `gemini` and `codex` (harness) agents to the matrix: same results as opencode for every route; Codex native refused for every route | AC1-AC3 |
| `guard-shell.test.ts`, `guard-shell-sandbox.test.ts` | `describe.each` over the invocation forms: opencode `-l -c`, Codex `-c` and `-lc`, Gemini `-c` with the wrapper; same refusal (exit 126, text), same allowed run, same marker behaviour | AC5 |
| `devops-guard-shell.test.ts` | the T-table run once per runtime form (`describe.each`): hook vs shell give the same decision, rule and audit entry; Gemini-wrapped commands audit the inner command; an approved command matches when wrapped; a wrapper whose `_bgpids_file` points into a card worktree is refused; a near-miss wrapper is judged as is | AC1, AC5 |
| new `gemini-devops-box.test.ts`, `codex-devops-box.test.ts` (from `opencode-devops-box.test.ts`) | inner box plan (no worktrees, no key/login in env or files, route adds the key, prompt on stdin, `hiddenFromShell` empty); outer box with the guard shell, guard file read-only, grants by fd and recorded; inner box never gets the guard shell; box missing → refusal, nothing launched; guard shell missing → outer refused; no key → `boxMissing` names it; Codex native → refusal text; Codex non-bash login shell → `guardShellMissing` reason; Docker/tool write refused in outer | AC1-AC4 |
| new `gemini-devops-runner.test.ts`, `codex-devops-runner.test.ts` (from `opencode-devops-runner.test.ts`) | approved outside job starts in the outer box; outside ask held without tool lines; without the guard shell both refused with no hold; Codex native refused before routing: `runtime_role_refused`, no `approvals.held`, no `devops.box` Desk step | AC2-AC4 |
| `devops-box-messages.test.ts` | the box note and `outsideWay` with the new outer-problem texts (Codex login shell) | AC1 |
| `gemini-adapter.test.ts`, `codex-adapter.test.ts` (724-727) | DevOps no longer refused wholesale: unboxed DevOps start still refused with `devopsUnboxedProblem`; every non-DevOps case unchanged | AC7 |
| `devops-subscription-box-snapshot.test.ts`, `opencode-devops-*.test.ts` | run unchanged (Claude Code and opencode regression) | constraint |
| `gemini-real.test.ts`, `codex-harness-real.test.ts` (skipped without the binary) | a real CLI in the outer box: the top-level command reaches the guard shell (an `echo` lands in the audit), Gemini's wrapper is the recognised form, Codex runs through bash | AC1, AC2 |

Integration/E2E: none; the manual Linux check in the card's test plan stays with the tester or owner.

### 4.8 Docs

- `docs/RUNNER.md`: the role × runtime table (line 2030) **and** the identical table in `docs/USER-GUIDE.md` (2463):
  Codex box cell and Gemini cell become "yes (Linux, WSL2): inner box, and outer box with the runner's guard shell (an
  API key under Model providers, never a login; no Docker or tool-folder write there yet); release prep refused
  (approval ceiling), scans refused (all three)"; Codex own-sandbox cell stays "no: approval ceiling, worktree
  protection, grant folders". The summary row at 2014; the Codex paragraphs at 1913 and 1928; "DevOps on every runtime
  and backend" (4399-4407: a Gemini/Codex bullet, the "Still refused" bullet keeps only Codex-native and Vertex, the
  Tests bullet); the **Runtimes** config section (566+): under Codex and Gemini, "DevOps uses the provider key, never
  the login; Codex DevOps needs `sandbox` harness (auto on Linux) and bash as the login shell for the outer box".
- `docs/USER-GUIDE.md` 2451 paragraph.
- `apps/web/src/help/articles/devops-and-hygiene.md`: line 37 lists Gemini and Codex (harness) with opencode; line 41
  becomes "Codex in its own sandbox (as on macOS, or `sandbox: native`): the runner cannot put its box and command guard
  around it; switch the runner to its own sandbox for Codex or pick another runtime"; add "Gemini and Codex use an API
  key under Model providers for DevOps, never your login; without one, the request waits with that reason"; line 43
  generalised from opencode to "opencode, the Gemini CLI and Codex" where it describes the outer box.
- New `apps/web/src/whats-new/entries/<build date>-devops-on-gemini-and-codex.md` (`audience: owner`, `help:
  /help/devops-and-hygiene#devops-engineer`). Edit the first bullet of `2026-12-22-devops-runtime-refusals.md` (do not
  rename the file) to say Gemini and Codex now run DevOps in the box (see the newer entry) and Codex in its own sandbox
  stays refused. `2026-12-23-devops-on-bedrock.md` does not mention Gemini/Codex: no change.

## 5. Risks

1. **Gemini's wrapper changes between versions.** Mitigation: exact recogniser, fixture test, real-binary test; a
   changed form fails closed (judged as a whole). Consider raising `GEMINI_MIN_VERSION` only if the form is missing in
   0.65.
2. **Codex runs a command outside bash** (another login shell, a tool argument that picks a shell, a direct argv exec).
   Mitigation: the login-shell check, the pinned `-c` overrides and the real-binary test; if the builder cannot prove
   that every Codex command reaches the guard shell, Codex keeps `devopsGuardShell` but `guardShellMissing()` returns
   the reason, so outer work on Codex is refused (inner box only) and the builder says so in the handoff. Never ship an
   unproved outer box.
3. **The guard's strength** is the hook's (a guardrail for an agent that follows its instructions); the boundary is the
   box, the egress proxy, the fd grants and the hold. RUNNER.md already says so for opencode; say it for the two new CLIs.
4. **Conflicts** with GWP-565/566: avoided by not touching `opencode.ts`. Follow-up: move opencode onto the new launcher.
5. **`runner.ts` early refusal** must run only for DevOps shifts (the same branch as `routeDevopsShift`), never for other
   kinds; the matrix and runner tests cover it.

## 6. Acceptance criteria → design

| AC | Design |
|---|---|
| Gemini DevOps starts in the box with the guard shell; same refusal text and audit | 4.1 rows, 4.2 launcher, 4.3, 4.6 unwrap; tests 4.7 rows 4-7 |
| Codex harness DevOps boxed and guarded the same way | 4.1, 4.2, 4.4 (login shell, pinned overrides), 4.7 |
| Codex own sandbox refused before start, reason and way out | 4.1 text, 4.4 `boxMissing`/`devopsEnvironment`, 4.5 early refusal |
| Box or guard shell missing → named refusal, never unboxed | `boxMissing` (4.3/4.4) → park; `guardShellMissing` → outer refused; unboxed DevOps start refused by `harnessDevopsRefusal` |
| Guard / guard shell tests pass for both runtimes | 4.7 `describe.each` over the runtime forms |
| Shared rule accepts Gemini and Codex-harness, refuses Codex-own; unit tests for all three | 4.1, 4.7 row 1 |
| Non-DevOps roles unchanged | only the DevOps branches of `start`/`startChat` change; adapter tests unchanged |
| Help article, RUNNER.md (Runtimes), what's-new | 4.8 |

## 7. Follow-ups (backlog)

- Move opencode's `startBoxed` onto `launchHarnessDevopsBox` after GWP-565/566.
- `alignDevopsRuntime` should pick a runtime the shared DevOps rule accepts.
- Docker gatekeeper and tool-folder write for the Gemini and Codex outer boxes (as GWP-565 does for opencode).
