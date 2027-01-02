# GWP-233: Preflight checks as data (`doctor --json`)

Runner only (`apps/runner`), plus one shared type in `packages/shared` and the doctor section of `docs/RUNNER.md`.

## 1. Question

`guildwise-runner doctor` prints text lines from one long function (`apps/runner/src/cli.ts`, `doctor()`, lines 668-897).
The setup screens (fr-05), the desktop app and the Settings health page (s-01) need the same checks as data. How do we
turn every check into a typed record, add `doctor --json`, add five checks (git host sign-in, AI sign-in, free disk,
approval passkey, virtualization), and keep the text output byte-identical?

## 2. Findings

### 2.1 What doctor prints today (in order)

All lines go through a local `line(ok: boolean | 'warn', name, detail)` which prints
`` `${ok === true ? 'ok  ' : ok === 'warn' ? 'warn' : 'FAIL'}  ${name}: ${detail}` `` and sets `failed` on `false`; the
exit code is 1 when any line was `false`.

| # | Line name | Source | Condition |
|---|---|---|---|
| 1 | `node` | `process.version` | always |
| 2 | `git` | `gitVersion()` | always |
| 3 | `config` | `loadConfig(paths.config)` | always |
| 4 | `clamd` | `clamdClient(addr).ping(3000)` | `config.uploadScan.enabled` |
| 5 | `PDF renderer` (status), `PDF renderer` (old `browsers` folder) | `chromiumPdfRenderer().status()`, `existsSync` | always / folder exists |
| 6 | `server connection` | `connectionLine(paths.status)` | when it returns a line |
| 7 | `claude` | `claude --version` (10 s) | always |
| 8 | `sandbox`, `windows` + six `'       '` step lines, `test service`/`test services`, `handoff checks` | `sandboxDoctorLines()` in `adapters/claude-policy.ts` (calls `testServiceDoctorLines`, `handoffCheckDoctorLines`) | sandbox always; steps on win32 when not enforced; services when `status.json` has them |
| 9 | `test service shm` | `shmDoctorLines()` in `box/test-service-shm.ts` | recorded services and not win32 |
| 10 | `docker` (CLI) | `docker --version` | always |
| 11 | `pinned fetch` | `PgpTool.discover()` | always |
| 12 | `yt-dlp`, `yt-dlp (not used)` | `ytDlpDoctorLines()` in `toolchain/extras.ts` | always / per leftover copy |
| 13 | `docker` (daemon) | policy `docker` + `daemonIsRootless` | not win32 |
| 14 | `devops box` | `probeBwrap()` | linux |
| 15 | `docker` (T12) | `t12Warning()` | not win32, docker not `none`, warning present |
| 16 | `sealing key` | `RunnerKeys` | always |
| 17 | `repos`, `repo` (one per broken clone) | `scanAllRepos(config.repoRoots)` | config loaded |
| 18 | `server CA` | `caLine(loadInstanceCa())` | config loaded, line present |
| 19 | `server` | `healthFetch(/api/health)` (8 s timeout) | config loaded |
| 20 | `pairing <id>` / `server (<label>)` | other pairings | config loaded, per other pairing |

The card's list also names "policy store, admin command, automated-app integrations". Doctor prints no line of its
own for these today: the policy store is only read inside line 13 (and line 9's socket), and `setup/admin-command.ts`
and `integrations/automated-app.ts` are not called by doctor. They get no records in this card (AC "every check that
doctor prints today" is met by rows 1-20). I will note this in the card thread.

### 2.2 Consumers of the text format

The installer (`apps/server/src/installer/templates/common.sh`, `run_doctor`, line 1448) parses each line by its
prefix `ok    `, `warn  `, `FAIL  `, reports `doctor:<name>` per line to the wizard, and fails the install when any
line starts with `FAIL  `. So:

- the prefix format must stay exactly `ok  `/`warn`/`FAIL` + two spaces;
- a new line must only print `FAIL` for a real fault (a slow network must never fail an install). This drives the
  timeout rule in 3.5.

### 2.3 Sources for the new checks

- **Git host sign-in.** `gitConnections(env, hosts)` in `forge/index.ts` returns one `GitConnection` per connectable
  provider and host (`state: connected | not_connected | unavailable`, `account`, `method`, `problem`, `ssh`). It is
  what the Workstations page shows. The `ssh` part (`sshInfo`) carries the last recorded SSH check
  (`secrets/git-ssh.json`). `checkSsh()` in `forge/ssh.ts` runs `ssh -T git@<host>` (30 s) and classifies the
  answer. A runner set up the old way (keys in `~/.ssh`, ssh remotes, no `git-ssh.json`) is only visible through its
  repository remotes and a live `ssh -T`. `headlessEnv(paths).forge` already builds the `ForgeEnv` (token store, SSH
  settings) for CLI commands.
- **AI sign-in.** `headlessAdapters(paths)` (`integrations/headless.ts`) builds the Integrations-page adapters
  without a running runner. `adapters.get('claude-code').status('')` asks `claude auth status --json` (15 s, no model
  call) or reads the saved token's metadata; `codex` and `gemini` (`LoginRuntimeIntegration.status`) read the login
  files only. States come from `INTEGRATION_STATES` (`connected`, `not_connected`, `expired`, `unavailable`, ...).
  None of them returns a token value.
- **Approval passkey.** Trusted passkeys are `policy.passkeys` (`policy/schema.ts`, `TrustedPasskeySchema`, with
  `workstationId`); offered but not yet trusted ones are `PasskeyStore.offers()` (`policy/passkey-store.ts`).
  `passkeyList()` in `policy/cli.ts` shows both.
- **Free disk.** `health/disk.ts` has `freeBytes(path)` (statfs) and `MIN_DATA_FREE_BYTES` (1 GiB), below which the
  runner refuses every shift (`disk_full`).
- **Virtualization.** No source exists. Nothing in the runner detects WSL either.

### 2.4 Shared package

`packages/shared` (`@aom/shared`) already holds the cross-app runner types the web and server import
(`forge/index.ts`: `GitConnectionSchema`, `SSH_CHECK_STATES`; `integrations/schema.ts`: `INTEGRATION_STATES`), all as
zod schemas plus inferred types, exported from `src/index.ts`. The runner imports `@aom/shared` already. That is the
home of the record type.

### 2.5 Design words (GW2-01-SPEC section 4, GW2-02-SCREENS)

- C2: "Each check is ok, running, needs you, failed or waiting, with one plain sentence. A failed check offers a fix."
- C3 / fr-05 step titles: "Check this PC", "Turn on the Windows feature that keeps agents separate", "Build the
  agents' private space", "Create your approval passkey", "Connect to <organization>".
- s-01 health lines: "Computer", "AI account" ("Claude signed in, ..."), "Code hosting" ("GitHub connected, ..."),
  "Tools", "Phone and watch", "Approval passkey" ("Created on Sam's PC").
- fr-09: "A setting inside this PC is switched off. It is called virtualization and only you can switch it on, in the
  screen that appears before Windows starts."
- Section 4: sandbox = "Private space", workstation = "Computer".
- Section 5 gives no free-disk numbers.

## 3. Options and decisions

### 3.1 How text and JSON come from one evaluation

- A. Keep `line()` and also push a record next to each call. Rejected: two parallel outputs inside one 230-line
  function. Nothing tests it, and nothing guarantees they agree.
- B. **Chosen.** Each check is a function that returns `Evaluated` items: the public record plus the legacy text
  lines it prints. One `evaluateDoctor(probes)` runs them in the fixed order. `renderText()` prints the lines,
  `renderJson()` prints the records, and `exitCodeOf()` reads the records. All probes are injected, so a golden test
  can run the whole doctor against a fixed stub.

```ts
// apps/runner/src/doctor/types.ts (runner-internal)
import type { PreflightCheck } from '@aom/shared';
export type LegacyOk = boolean | 'warn';
export interface TextLine { ok: LegacyOk; name: string; detail: string }   // == today's DoctorLine
export interface Evaluated { record: PreflightCheck; lines: TextLine[] }    // lines.length >= 1
```

Mapping: `true -> ok`, `'warn' -> needs_you`, `false -> failed`. The reverse mapping for new checks:
`ok -> 'ok  '`, `failed -> 'FAIL'`, everything else (`needs_you`, `waiting`, `running`) -> `'warn'`. Text and exit
code therefore stay identical for the legacy lines: a record is `failed` exactly when its line was `false`.

### 3.2 Record type (shared)

New file `packages/shared/src/preflight/index.ts`, exported from `packages/shared/src/index.ts`:

```ts
export const PREFLIGHT_STATES = ['ok', 'running', 'needs_you', 'failed', 'waiting'] as const;
export const PreflightStateSchema = z.enum(PREFLIGHT_STATES);
export type PreflightState = z.infer<typeof PreflightStateSchema>;

/** `<check-id>` or `<check-id>:<instance>`; both parts kebab-case. */
export const PREFLIGHT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?::[a-z0-9]+(?:-[a-z0-9]+)*)?$/;

export const PreflightCheckSchema = z.object({
  id: z.string().max(120).regex(PREFLIGHT_ID_RE),
  title: z.string().min(1).max(80),
  detail: z.string().max(600),
  state: PreflightStateSchema,
  fixId: z.string().max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
});
export type PreflightCheck = z.infer<typeof PreflightCheckSchema>;

export const PREFLIGHT_REPORT_VERSION = 1;
export const PreflightReportSchema = z.object({
  version: z.literal(PREFLIGHT_REPORT_VERSION),
  checks: z.array(PreflightCheckSchema).max(500),
});
export type PreflightReport = z.infer<typeof PreflightReportSchema>;

/** Stable ids (contract for the UI cards; never rename). */
export const PREFLIGHT_CHECK_IDS = [ /* the list in 3.3 */ ] as const;
export const PREFLIGHT_FIX_IDS = [ /* the list in 3.4 */ ] as const;
```

Instance ids. Several checks print one line per item (test services, broken repos, other pairings, leftover yt-dlp
copies). Each gets `<check-id>:<instance>`, where `<instance>` is a kebab slug: lowercase, every run of
`[^a-z0-9]` -> `-`, trimmed, at most 60 characters, and `x` when the slug comes out empty. The part before `:` is the
stable contract. After all checks have run, a final pass makes ids unique by adding `-2`, `-3`, ... to the instance
part (to the id itself for a check with no instance). The `state` is in the enum by the type.

### 3.3 Check ids, titles and fixes

Titles use section 4 / s-01 / fr-05 words where the screens have them. For the technical checks the screens do not
show, they are neutral. Legacy `detail` is the legacy line detail verbatim (redacted, see 3.6). Legacy state follows
the mapping in 3.1.

| id | title | text line name(s) (unchanged) | fixId (only these) |
|---|---|---|---|
| `node` | Node.js | `node` | |
| `git` | Git | `git` | |
| `config` | Runner settings | `config` | |
| `upload-scanner` | Upload scanner | `clamd` | |
| `pdf-renderer` | PDF renderer | `PDF renderer` | `install-pdf-renderer` when not ready (`guildwise-runner pdf-renderer install`) |
| `pdf-renderer-old-folder` | PDF renderer | `PDF renderer` (old folder) | |
| `server-connection` | Connected to the organization | `server connection` | |
| `claude-cli` | Claude Code | `claude` | |
| `sandbox` | Private space | `sandbox` | |
| `sandbox-windows-steps` | Private space on Windows | `windows` + the six continuation lines (ONE record, 7 text lines; detail = first step + " Full steps: docs/RUNNER.md, \"Windows: run the runner inside WSL2\".") | `install-wsl2` |
| `test-service:<project>-<name>` | Test service | `test service` | |
| `test-services` | Test services | `test services` (none declared) | |
| `handoff-check:<project>-<name>` | Handoff checks | `handoff checks` | |
| `handoff-check-socat` | Handoff checks | `handoff checks` (socat missing) | |
| `test-service-shm:<project>-<name>` | Test service shared memory | `test service shm` | |
| `docker-cli` | Docker | `docker` (version) | |
| `pinned-fetch` | Pinned downloads | `pinned fetch` | |
| `yt-dlp` | yt-dlp | `yt-dlp` | `install-yt-dlp` when not ok |
| `yt-dlp-unused:<n>` (n = 1, 2, ...) | yt-dlp | `yt-dlp (not used)` | |
| `docker-daemon` | Docker | `docker` (daemon) | |
| `devops-box` | DevOps safety box | `devops box` | |
| `docker-server-stack` | Docker | `docker` (T12) | |
| `sealing-key` | Sealing key | `sealing key` | |
| `repos` | Repositories | `repos` | |
| `repo-broken:<path>` | Repository | `repo` | |
| `server-ca` | Server certificate | `server CA` | |
| `server-health` | Connected to the organization | `server` | |
| `pairing-config:<id>` | Other organization | `pairing <id>` | |
| `pairing-server:<id>` | Other organization | `server (<label>)` | |
| **new** `free-disk` | Disk space | `disk space` | `free-disk-space` when not ok |
| **new** `git-host-sign-in` | Code hosting | `code hosting` | `connect-code-hosting` / `add-ssh-key` |
| **new** `ai-runtime-sign-in` | AI account | `AI account` | `sign-in-ai` / `install-ai-runtime` |
| **new** `approval-passkey` | Approval passkey | `approval passkey` | `create-approval-passkey` / `trust-approval-passkey` |
| **new** `virtualization` (Windows/WSL only) | Windows feature that keeps agents separate | `virtualization` | `turn-on-virtualization` / `turn-on-windows-feature` / `upgrade-to-wsl2` |

The new lines come after all legacy lines (after the pairings), in the order of the table, and print in the same
format: `` `${prefix}  ${name}: ${detail}` ``.

### 3.4 New checks: behaviour

Each new check is a pure function of injected probes (`doctor/checks/*.ts`), wrapped in `withTimeout()` (3.5).

**`free-disk`.** Probe `freeBytes(paths.root)` (the pairing's data directory volume). Constants in
`health/disk.ts` (next to the existing ones):

```ts
export const FREE_DISK_FAIL_BYTES = MIN_DATA_FREE_BYTES;   // 1 GiB: below it no shift starts (disk_full)
export const FREE_DISK_WARN_BYTES = 10 * 1024 ** 3;       // 10 GiB: stacks, images and worktrees need room
```

`free < FAIL` -> `failed`; `FAIL <= free < WARN` -> `needs_you`; `free >= WARN` -> `ok` (both bounds inclusive on the
lower side). Detail: `"<n> GB free on the drive that holds the runner's data."` (1 decimal; MB under 1 GB), plus for
`failed`: `" No agent can start until at least 1 GB is free."`, and for `needs_you`: `" Free some space; projects
need about 10 GB."`. If statfs throws -> `waiting`, `"The free space could not be measured."`. The section 5 spec has
no numbers. The builder notes the chosen 1 GB / 10 GB in the card thread.

**`git-host-sign-in`.** Probes: `gitConnections(hosts)` (the ForgeEnv from `headlessEnv(paths).forge`), the scanned
repos (reuse the `scanAllRepos` result from legacy row 17; when config failed, none), and `checkSsh(host, provider)`.

1. In-use hosts = hosts of the scanned repos' remotes (`parseRemote`), plus hosts with a saved token
   (`tokens.list()`), plus hosts in `git-ssh.json`, plus every host whose connection is `connected`.
2. A host is signed in when its connection is `connected` (cli, token or service principal), **or** SSH works for it:
   the recorded `ssh.check.state === 'ok'`, or else (when the host has ssh remotes or ssh settings) a live
   `checkSsh()` returns `ok`. A runner set up the old way with SSH keys is therefore `ok`. The live `ssh -T` sends
   no secret anywhere; it only talks to the git host.
3. State:
   - `ok` when there is at least one in-use host and every one is signed in. Detail is built from the s-01 words:
     `"GitHub connected as octo."`, `"gitlab.example.com connected over SSH."`, joined.
   - `needs_you`, fixId `connect-code-hosting`, when no host is in use or signed in (`"No code hosting is connected
     yet."`), or some in-use host is not connected (`"<Label> (<host>) is not connected."` plus its `GitConnection.detail`
     where present).
   - `needs_you`, fixId `add-ssh-key`, when the only problem is SSH `no_key` / `not_authorized` (G8c route).
   - `failed`, no fixId, on SSH `host_key` (the host key changed: a safety stop, not a sign-in).
   - `unreachable` (SSH or `problem: 'unreachable'`) -> `waiting`, `"<host> could not be reached; check again."`.
   Never put `keyPath` or `publicKey` into the detail.

**`ai-runtime-sign-in`.** Probes: `aiStatus(kind)` = `headlessAdapters(paths).adapters.get(kind)?.status('')` for
`claude-code`, `codex`, `gemini`.

1. Considered runtimes: `claude-code` always (it is the default runtime); `codex` / `gemini` only when the config has
   their block with `enabled !== false`.
2. Status `unavailable` (not installed or blocked) means not installed. Claude is dropped from the list when it is
   not installed and another considered runtime is `connected`.
3. State:
   - `ok` when every considered, installed runtime is `connected` (and there is at least one). Detail:
     `"Claude signed in."` / `"Claude signed in as a@b.c; Codex signed in."` (s-01 words; the account e-mail is not a
     credential and is already reported to the server today).
   - `needs_you`, fixId `sign-in-ai`, when any installed considered runtime is `not_connected`, `expired`,
     `needs_sign_in` or `refused`. Detail: `"Claude is not signed in."` / `"The Claude sign-in expired."`.
   - `needs_you`, fixId `install-ai-runtime`, when no considered runtime is installed (A5).
   Do not call `test()` or any probe that makes a model call. Do not read or log the token: only `state`,
   `account` and `method` of the status are used.

**`approval-passkey`.** Probes: `policy()` (`new PolicyStore().get()`), `passkeyOffers()`
(`new PasskeyStore().offers()`), and the selected pairing's `config.workstationId`. Put the reading in one function
`trustedPasskeysFor(workstationId)` (in `doctor/checks/passkey.ts`), so GWP-249/259 change one place if the store
moves.

- Trusted for this computer = `policy.passkeys` where `!k.workstationId || k.workstationId === workstationId`.
- `ok`: `"Created on this computer."` (s-01 "Created on <computer>"); with more than one: `"<n> approval passkeys work
  on this computer."`.
- `needs_you`, fixId `trust-approval-passkey`, when none is trusted but an offer for this workstation waits:
  `"A passkey was created and waits for your yes on this computer (guildwise-runner passkey trust)."`.
- `needs_you`, fixId `create-approval-passkey`, otherwise: `"No approval passkey yet. Create one to approve held items
  on this computer."`.
- Policy unreadable (throws) -> `failed`, `"The approval settings of this computer cannot be read."`. On win32, where
  doctor does not read the policy today, use the same calls inside try/catch.

**`virtualization`** (emitted only on Windows or WSL). Probes: `platform`, `osRelease()` (read
`/proc/sys/kernel/osrelease`, `null` on error), `env.WSL_DISTRO_NAME`, and on win32 `windowsVirt()`.

- `isWsl = platform === 'linux' && (!!env.WSL_DISTRO_NAME || /microsoft/i.test(osRelease ?? ''))`. Not win32 and not
  WSL: **no record and no line**. Native Linux and macOS never show it.
- WSL: `/microsoft-standard|wsl2/i` in osrelease -> `ok`, `"On: agents work in their own Linux space (WSL 2)."`.
  Otherwise (WSL 1, e.g. `4.4.0-19041-Microsoft`) -> `needs_you`, fixId `upgrade-to-wsl2`, `"This Linux space runs
  WSL 1, which cannot keep agents separate. Convert it to WSL 2."`.
- Native win32: one `powershell.exe -NoProfile -NonInteractive -Command` (15 s) returning JSON
  `{h: (Get-CimInstance Win32_ComputerSystem).HypervisorPresent, f: (Get-CimInstance Win32_Processor |
  Select -First 1).VirtualizationFirmwareEnabled}`, plus `wsl.exe --status` (exit 0 = installed). Read `h` first:
  while a hypervisor runs, Windows reports `VirtualizationFirmwareEnabled` as false.
  - `h && wsl` -> `ok`.
  - (`h || f`) and not `wsl` -> `needs_you`, fixId `turn-on-windows-feature`, `"Windows needs the feature that keeps
    agents separate. Turning it on needs one restart."`.
  - not `h` and `f === false` -> `needs_you`, fixId `turn-on-virtualization`, with the fr-09 sentence: `"A setting
    inside this PC is switched off. It is called virtualization and only you can switch it on, in the screen that
    appears before Windows starts."`.
  - probe failed -> `waiting`.

Fix ids (`PREFLIGHT_FIX_IDS`): `install-pdf-renderer`, `install-wsl2`, `install-yt-dlp`, `free-disk-space`,
`connect-code-hosting`, `add-ssh-key`, `sign-in-ai`, `install-ai-runtime`, `create-approval-passkey`,
`trust-approval-passkey`, `turn-on-virtualization`, `turn-on-windows-feature`, `upgrade-to-wsl2`.

### 3.5 Timeouts and `waiting`

- Legacy probes keep their own existing timeouts (execa 10 s, clamd 3 s, shm 2 s, health 8 s). Wrapping them would
  change legacy text.
- Each new check runs under `withTimeout(fn, ms, onTimeout)`. On timeout the record is `waiting` with
  `"<title> did not answer within <n> seconds; check again."`, and its text line prints `warn`. Constants:
  `DISK_TIMEOUT_MS = 5_000`, `GIT_HOST_TIMEOUT_MS = 30_000` (covers gh/glab/az status and one `ssh -T`),
  `AI_SIGN_IN_TIMEOUT_MS = 20_000`, `PASSKEY_TIMEOUT_MS = 5_000`, `VIRTUALIZATION_TIMEOUT_MS = 20_000`.
- Run the five new checks concurrently (`Promise.all`) after the legacy ones, and emit them in table order.
- `waiting` means "no answer could be had; check again". It never sets the exit code and never prints `FAIL`, so a
  slow network cannot fail an installer run (2.2). `running` is reserved for live consumers. Doctor never emits it.

### 3.6 Secrets

- New checks never read secret values into their output: they only use `GitConnection.{state,account,method,problem}`,
  `ssh.check.state`, `IntegrationStatus.{state,account}`, counts of passkeys, and byte counts.
- Defence in depth: `renderText` and `renderJson` pass every `detail` through `redactSecrets()` from
  `apps/runner/src/secrets/redact.ts` (registered secrets plus token shapes, URL credentials, `key=value`). With the
  golden fixture this changes nothing. It only alters a line that would have printed a secret-shaped string.
- Secret test: seed a fake token (`ghp_` + 36 chars, and a Claude `oauthToken` `sk-ant-oat01-...`) into a temp
  `secrets/git-tokens.json` / `secrets/claude.json` and into the stubbed status/error texts. Then assert it occurs in
  neither `renderText` nor `renderJson` output.

### 3.7 `--json` and stdout

- `doctor` gets `.option('--json', 'print the checks as one JSON document (version 1)')`, and
  `doctor(opts: { dataDir?; pairing?; json?: boolean })`.
- In JSON mode, while the checks run, `console.log`, `console.info` and `console.debug` are routed to stderr
  (save the originals and restore them in `finally`). Then exactly one write:
  `process.stdout.write(JSON.stringify(PreflightReportSchema.parse({ version: 1, checks }), null, 2) + '\n')`.
  The logger already writes to stderr (`log.ts`).
- Exit code (both modes): `process.exitCode = checks.some(c => c.state === 'failed') ? 1 : 0` (only set to 1, as
  today).

## 4. Recommendation and design

### 4.1 Files

New, `apps/runner/src/doctor/`:

- `types.ts`: `TextLine`, `Evaluated`, `stateOfLegacy()`, `prefixOf(state)`.
- `ids.ts`: `slug()`, `instanceId(base, key)`, `uniqueIds(evals)`.
- `probes.ts`: the `DoctorProbes` interface and `realProbes(ctx)`. All I/O lives here: node version, gitVersion,
  loadConfig, clamd ping, pdf status, exists, connectionLine, `exec(bin, args, timeoutMs)` for
  claude/socat/docker/powershell/wsl, sandboxState, recordedTestServices, probeLocalPort, shm containers,
  PgpTool.discover, ytDlpDoctorLines, policy, daemonIsRootless, probeBwrap, t12Warning, sealing key id,
  scanAllRepos, loadInstanceCa, healthFetch, other pairings' configs, freeBytes, gitConnections, checkSsh, aiStatus,
  passkey offers, osRelease, env, platform.
- `legacy.ts`: the 20 legacy rows of 2.1, moved out of `cli.ts` without changing a string. They call the existing
  helpers (`sandboxDoctorLines`, `shmDoctorLines`, `ytDlpDoctorLines`, `connectionLine`, `caLine`, `tlsHint`,
  `pdfStatusText`, `t12Warning`, ...) and map each `{ok,name,detail}` to an `Evaluated` with the id/title of 3.3.
  Keep `sandboxDoctorLines`' return value as it is (other tests use it), and split the windows-steps lines in
  `legacy.ts` by their names (`windows` and `'       '`).
- `checks/disk.ts`, `checks/git-host.ts`, `checks/ai-sign-in.ts`, `checks/passkey.ts`, `checks/virtualization.ts`.
- `run.ts`: `evaluateDoctor(probes)`, `renderText(evals): string[]`, `renderJson(evals): string`, `exitCodeOf(evals)`,
  `withTimeout`.

Changed:

- `apps/runner/src/cli.ts`: `doctor()` shrinks to building the probes, then evaluate, then print. Add the `--json`
  option at the registration (about line 1922).
- `apps/runner/src/health/disk.ts`: the two threshold constants.
- `packages/shared/src/preflight/index.ts` (new) and `packages/shared/src/index.ts` (export).
- `docs/RUNNER.md`, doctor command reference (about line 1201): `doctor --json`, the output shape, field meanings,
  the five states and their text prefixes, the id grammar and the id and fix-id lists of 3.3/3.4, the thresholds and
  timeouts, and "exit 1 when any check failed".

### 4.2 Build order (keeps the golden test honest)

1. Extract the legacy body into `doctor/legacy.ts` + `probes.ts` + `run.ts`, records and text only, no new checks.
   Add the golden test now: two fixed stub environments (one all-ok, one covering warn and FAIL branches: windows
   steps, test services with handoff and shm lines, docker shared, broken repo, server CA refused, one other
   pairing). The expected text is written from today's literal strings in `cli.ts` / helpers, so it pins today's
   output. Also run the existing `cli.test.ts` doctor test (it spawns the CLI and expects `ok    git`, `ok    server`).
2. Add the five new checks and their lines, appended after the legacy lines. The golden test then asserts that the
   legacy part is unchanged and that the new lines follow.
3. Add `--json`, the shared schema and the docs.

### 4.3 Tests (`apps/runner/test/`)

- `doctor-golden.test.ts`: the two stub environments, using `renderText(await evaluateDoctor(stub))`. The prefix of
  the expected output must equal today's lines byte for byte, and the new lines come after it.
- `doctor-json.test.ts`: `renderJson` parses, `PreflightReportSchema` accepts it, `version === 1`. Ids are unique and
  match `PREFLIGHT_ID_RE`, every state is in `PREFLIGHT_STATES`, every fixId is in `PREFLIGHT_FIX_IDS`, and every
  legacy line maps to a record. Plus one CLI spawn (`doctor --json --data-dir <tmp>`): stdout is only the JSON
  (`JSON.parse(stdout)` succeeds).
- `doctor-checks.test.ts`: per new check, ok and needs_you/failed, plus:
  - disk boundaries at `FAIL - 1`, `FAIL`, `WARN - 1`, `WARN`, and a statfs throw;
  - git host: gh connected -> ok; nothing -> needs_you `connect-code-hosting`; SSH only (no `git-ssh.json`, ssh
    remotes, live `checkSsh` ok) -> ok; `not_authorized` -> `add-ssh-key`; `host_key` -> failed;
  - AI: claude connected -> ok; not_connected -> needs_you `sign-in-ai`; expired; codex-only signed in with claude
    not installed -> ok; nothing installed -> `install-ai-runtime`;
  - passkey: trusted -> ok; offer only -> `trust-approval-passkey`; none -> `create-approval-passkey`; another
    workstation's passkey does not count;
  - virtualization: linux (no WSL) and darwin -> no record; WSL2 osrelease -> ok; WSL1 -> needs_you; win32 matrix
    of `h`/`f`/`wsl`;
  - timeout: a probe that never resolves -> `waiting`, a `warn` line, exit code unaffected (fake timers).
- Legacy per-check ok/failed: the existing helper tests cover the helpers (`extras.test.ts`, `sandbox-state.test.ts`,
  `doctor-connection.test.ts`, `doctor-instance-ca.test.ts`, test-services). Add one ok and one failed/needs_you case
  per legacy id in a table-driven test over `legacy.ts` with stubbed probes.
- `doctor-secrets.test.ts`: as in 3.6.

### 4.4 Acceptance criteria mapping

| Criterion | Design |
|---|---|
| `doctor --json` prints `{version:1, checks}` with nothing else on stdout | 3.7. Linux, macOS and WSL2 use the same code path; virtualization is the only platform branch |
| record fields; states; unique ids | 3.2 schema, `uniqueIds()`, JSON test |
| every legacy check appears as a record | 3.3 table, `legacy.ts` maps every line; JSON test |
| new checks on all three platforms; virtualization on Windows/WSL2 only | 3.4; virtualization test |
| not-signed-in git host / AI / missing passkey -> `needs_you` with fixId | 3.4; checks tests |
| text unchanged, byte for byte, new lines appended | 3.1 mapping, 4.2 order, golden test |
| unit test ok and failed per check | 4.3 |
| no secret in JSON or text | 3.6; secrets test |
| docs | 4.1, docs/RUNNER.md |

## 5. Risks and notes

- **Overlapping cards.** GWP-247 (git sign-in without keys, in build), GWP-262 (AI sign-in), GWP-249/259 (passkey)
  change the state these checks read. The checks read through the shared, already-used readers (`gitConnections`,
  the integration adapters' `status()`, one `trustedPasskeysFor()`), so those cards stay compatible as long as they
  keep reporting through them. There is no code dependency, so no block is recorded. Whichever card lands second
  merges a small conflict at most (this card does not edit those readers).
- **The installer reads the text.** The new lines are named `disk space`, `code hosting`, `AI account`,
  `approval passkey` and `virtualization`. The installer reports them to the wizard as `doctor:<name>`. On a fresh
  install, code hosting, AI and passkey print `warn` (not set up yet). Only a disk under 1 GB (or a changed SSH host
  key) prints `FAIL`, which fails the install as it should.
- **`cli.test.ts` spawns the real doctor.** The new checks run real probes there, bounded by the timeouts in 3.5
  (worst case about 30 s). If that is too slow for the suite, the builder lets the probes be shortened by
  `AOM_DOCTOR_TIMEOUT_SCALE` for tests only, or stubs them. Do not drop the spawn test.
- **Native Windows** is not a supported runner host (the installer runs inside WSL2). The win32 virtualization branch
  is for the later desktop app. It cannot be run on the Linux CI, so it is tested with the stubbed probes only.
- **`claude auth status`** inside a sandboxed or blocked environment: `realClaudeBlocked()` makes the status
  `unavailable`, which is treated as not installed (3.4).
- **Rare cases go to the card thread, not the backlog:** the card names admin command, automated-app and policy store
  checks that doctor never printed; WSL1 detection relies on the osrelease string.
