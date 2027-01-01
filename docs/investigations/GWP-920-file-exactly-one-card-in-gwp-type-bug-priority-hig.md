# Keep an agent's shell inside its write list

Design for the runner (`apps/runner`), base branch `release/guildwise2.0`. Status: approved with corrections (this
version carries them); the build follows the order in section 6.

## 1. Question

An agent's shell commands must be able to write only in the folders the runner grants the session:

- the card worktree (only when the role may edit; a path-limited role only its write scope),
- the agent's own home and scratch folder, its temp folder,
- the shared package caches (and the fixed lock and shared-memory folders already granted: `/tmp/.dotnet`, pnpm's lock
  folders),
- the git folders the role writes today (the worktree's admin folder, `objects`, `refs`, `logs` of the main clone, only
  for a role that commits).

Everything else must be read-only or absent, in every configuration the runner starts a session with. The runner builds
this boundary itself and checks it with a real write probe. Which boundary should it use?

## 2. Building blocks (code as of the base commit)

1. The harness box (`sandbox/harness-sandbox.ts`): an empty root, `/usr` and `/etc` read-only, only the listed folders
   bound, parents bound before children, a new user, PID, IPC and network namespace, the model reached through the
   runner's egress proxy and its credential added outside the box. It runs the builders, reviewers and testers of the
   Codex, Gemini CLI and opencode runtimes (pnpm, gradle, .NET, Playwright in the shell, test services through
   `aom-env`) and Claude Code's path-limited roles (`spawnScoped` -> `scopedClaudeSandbox` ->
   `launchInHarnessSandbox`, Claude Code's own sandbox off inside it).
2. A child process in the box cannot widen it. A nested sandbox (the shell shim, or any sandbox a CLI starts for its own
   commands) can only bind what the box shows, and a read-only bind made in the box's user namespace stays read-only for
   every namespace below it (kernel `MNT_LOCK_READONLY`).
3. DevOps boxes already end their argv with `--remount-ro /`, so a write to any path that is not bound fails with
   `EROFS`.
4. The Guildwise tool folder (`~/.local/share/guildwise/toolchains`) is pinned by a whole-tree hash (`box/tool-box.ts`,
   `box/tree-hash.ts`); a DevOps toolchain is its own pinned subroot. Python writes bytecode next to the modules it
   imports when their folder is writable; no session environment sets `PYTHONPYCACHEPREFIX` today.
5. The direct Anthropic model route (`box/launch.ts` `modelProxyPlan`) rebuilds every request through
   `anthropicRequestFilter`, which admits the `web_search` server tool only when the route is created with
   `serverTools: 'web_search'`. With a shared login, the route reads the access token from the account's sign-in file
   for each request (`loginAccessToken`) and has nothing to send once that token has expired.
6. Sign-in renewal today: `checkLogin` (before a shift, `REFRESH_WINDOW_MS` = 10 minutes) and `probeLogin` (`claude auth
   status` plus one minimal call, in the account's own environment, under the account's lock) refresh the sign-in file;
   a Claude Code process that holds its own copy of the login also renews it itself.

## 3. Options and choice

- **(a) One runner box for every Claude Code session**, Claude Code's own sandbox off inside it, as `forRunnerBox` and
  the path-limited sessions already do. The runner alone decides every mount; nothing else of the host exists in the box.
- **(b) Keep the runtime's own sandbox and add an outer box** with the home read-only and only the needed folders
  writable again.
- **(c) Keep the runtime's own sandbox and add deny entries** for every sibling folder on the way to each allowed folder.

| | (a) one runner box | (b) outer write box | (c) sibling denies |
| --- | --- | --- | --- |
| Boundaries that decide the result | one, the runner's | two, runner's and runtime's | one, the runtime's |
| Built and checked by the runner | yes | partly | no |
| Parent folder read-only, children writable | built in (parents bound first, children after) | needs re-binding per child | cannot be expressed on a parent |
| Upkeep per runtime version | none | yes | yes |
| Reuses proven code | yes (path-limited roles, three runtimes) | no | no |
| Change for the agent | web fetches through the egress proxy (D1) | none | none |

**Choice: (a).** One box, one mount list, one probe. The runner already builds this box for every other runtime and for
Claude Code's path-limited roles; making it the only boundary for Claude Code on Linux means one place to reason about,
test and probe, independent of any runtime setting or version. (b) and (c) keep part of the decision inside the
runtime and need checking again for every version.

## 4. Decisions (approved)

- **D1 o1. Web fetches of roles with the `web` tool.** In the box the CLI's own web fetches go through the egress proxy.
  Roles **with** the `shell` tool: allow-listed hosts only, as the architect today. Roles **without** the `shell` tool
  (analyst, researcher, checker, scout, curator, custom): their shell is the box-enforced aom-only shim, so only the CLI
  itself uses the network; the egress proxy gets a `publicWeb` mode for these sessions only (CONNECT or plain request to
  any host that resolves to a public address on 80/443, never loopback, private, link-local or metadata addresses).
  **WebSearch** keeps working for every role with the `web` tool through the model route (section 5.2).
- **D2. No box possible.** Claude Code sessions are refused with the existing plain reason (`sandbox: "required"`, the
  default) or run unsandboxed only with the existing explicit opt-in (`best_effort` + `allowUnsandboxed`).
  `sandbox: "off"` stays the owner's way out at every step of the build. No fallback to the runtime's own sandbox on
  Linux.
- **D3. DevOps read-only scan** stays on its launch path in this card; the write probe (5.7) also runs it, and a leak
  refuses the scan with the probe's message. Moving it into the inner DevOps box stays a backlog item.

## 5. Design

### 5.1 One box for every Claude Code session on Linux

`apps/runner/src/adapters/claude-code.ts`:

- Generalize `spawnScoped` into `spawnInAgentBox(input, s)` where `s.cwdMode` is one of
  `{ kind: 'scope', scope: WriteScope }` (today's path-limited case), `{ kind: 'writable' }` (the whole worktree),
  `{ kind: 'readOnly' }` (reviewer, planner, pre-reviewer, BA, CEO, consult, read-only mentions).
- New `agentBoxMode(input)` (pure, unit tested) decides per session:
  - `null` (today's launch path unchanged) for: DevOps unboxed work, the DevOps scan (D3), DevOps boxes (their own
    box), the CEO full-power turn, the CEO read box (already a runner box), `sandbox: "off"`, `best_effort` with
    `allowUnsandboxed` and no working box, and every platform other than Linux.
  - `scope` when `pathLimitedScope`/`chatScope` return a scope (unchanged).
  - `writable` when the role has `edit` and the session is not read-only (a card shift, a working mention).
  - `readOnly` otherwise.
  - Roles without the `shell` tool and read-only mentions get `aomOnlyShell`.
- `startShiftSession` and `startChatSession`: `const box = this.agentBoxMode(...)`; `if (box) return
  this.spawnInAgentBox(...)`; the existing branch stays for the `null` cases only. Every boxed session deletes
  `settings.sandbox` (never nested), keeps the shell-environment settings and `addInstallRedirect` exactly as today.
- The open-scoped config dir (`openScopedConfigDir`/`closeScopedConfigDir`) for every boxed session: the box never sees
  the agent's shared config dir; only the session's own transcript comes back.
- The login never enters the box: `modelCredential` and the model route as in `spawnScoped`; backend sessions as there
  (`backendModelAccess`, `hiddenFromShell`, `unsetForShell`). No per-agent login copy is made for a boxed session
  (`sessionHooks(..., harvest = false)`, as for the path-limited roles); renewal is the runner's (5.3).
- The CEO restricted profile (the fallback when the CEO read box fails) runs in the agent box with `readOnly` and
  `aomOnlyShell`; if that cannot start either, the shift is refused.

`apps/runner/src/adapters/claude-scoped-box.ts` `scopedClaudeSandbox`: new input `cwdMode`; `readOnlyCwd: cwdMode.kind
=== 'readOnly'`, `writeScope` only for `scope`. One function (rename to `agentClaudeSandbox` optional).

`mayCommit`: unchanged rule (`edit` and `mayCommit`, and for a chat only a working mention).

### 5.2 WebSearch through the model route

`spawnScoped` creates its route with `this.modelRoute('none')` today, so the request filter refuses the `web_search`
server tool. In `spawnInAgentBox`:

```ts
/** 'web_search' only where the session's own settings allow WebSearch and do not deny it. */
export function serverToolsFor(settings: ClaudeSettings): ServerTools {
  const p = settings.permissions ?? {};
  return p.allow?.includes('WebSearch') && !p.deny?.includes('WebSearch') ? 'web_search' : 'none';
}
const mr = this.modelRoute(serverToolsFor(settings), this.auditOf(input));
```

The settings are the single source: `claude-policy.ts` already allows WebSearch only for the `web` tool and denies it for
read-only scans and restricted profiles, so the route and the CLI agree. This also restores WebSearch for the
path-limited roles (architect, writer). Gateway routes have no request filter and Bedrock/Vertex go by their own hosts;
they are unchanged.

### 5.3 The runner renews the sign-in during a session

Inside the box the CLI holds only a stand-in token and cannot renew the login. The runner renews it, for the main
account and every named account, with the same locked probe `checkLogin` uses.

New module `apps/runner/src/adapters/claude-login-keeper.ts`:

```ts
export interface LoginKeeperDeps {
  now: () => number;
  /** The access token's expiry from the account's sign-in file (0: unknown or no file). */
  expiresAt: (accountKey: string) => number;
  /** Under the account's lock, re-checked inside: probe only when still within the window (the body of checkLogin). */
  renew: (accountKey: string) => Promise<'ok' | 'expired' | 'unknown'>;
  setTimer: (ms: number, fn: () => void) => () => void;
}
export class LoginKeeper {
  /** While held, renews REFRESH_WINDOW_MS before expiry (minimum 30 s ahead), then re-arms from the new expiry. */
  hold(accountKey: string): () => void;          // ref-counted per account; the last release stops the timer
  /** Single flight per account: concurrent callers share one renewal. */
  renewNow(accountKey: string): Promise<void>;
}
```

- `ClaudeCodeAdapter` owns one keeper. Extract the locked part of `checkLogin` into `renewUnderLock(accountKey)` (lock
  path: `claude-credentials.lock` under the runner root for the main account, `account.credentialPaths(...).lock` for a
  named one; re-check `nearExpiry` inside; then `probeLogin`). `checkLogin` and the keeper both call it.
- `ModelCredential` (`box/launch.ts`) `login` kind gains `renew?: () => Promise<void>`; `modelCredential(accountKey)` sets
  it to `() => keeper.renewNow(account.key)` for accounts with a shared login.
- `modelProxyPlan`, login kind: `dynamicHeaders` becomes async. It reads token and expiry (`loginToken(file)` returning
  both; `loginAccessToken` stays as a wrapper). When the token is missing, expired or expires within 60 s and `renew` is
  set, it awaits `renew()` once and reads again; still nothing -> 503 as today. The route's observer triggers
  `renew()` (not awaited) on an upstream 401, at most once a minute, as the Vertex route invalidates its cache.
- Every boxed session that uses a login route holds the keeper for its account from start to `onExit`: the agent box
  (5.1), the DevOps boxes (`startBoxedSession`, `startMacBoxedSession`) and the CEO read box.
- A renewal that finds the login expired marks the account as `probeLogin` does today; the session then reports a login
  that does not work, as today.

### 5.4 Writes outside the bound folders fail

`apps/runner/src/sandbox/harness-sandbox.ts` `harnessBwrapArgs`: end every box argv with `--remount-ro /` (today only
`devopsBox`). It is not recursive: every bind, `/tmp`, `/run`, `/dev` and `/proc` keep their own modes. It applies to
every box built by this function (Claude Code, Codex in the harness, Gemini CLI, opencode, CEO read box).
`probeHarnessSandbox` runs the same argv, so it proves the shell shim's nested bubblewrap still starts under a read-only
root; add `! touch /x` to its command, as `probeDevopsBox` does.

### 5.5 The tool folder stays unchanged (R4)

- `sandbox/sandbox.ts` `sandboxEnv`: add `PYTHONPYCACHEPREFIX=<agent home>/.cache/python-pycache` (the agent's own home,
  never the shared cache: a shared writable bytecode cache would let one agent plant compiled code another agent's
  Python loads). Add the key next to `CACHE_ENV_KEYS` so every caller that strips or copies those keys handles it.
- DevOps sessions: the DevOps box env (`box/launch.ts`, `box/devops-launch.ts`) and the unboxed DevOps env (`agentEnv` in
  `claude-code.ts` and the DevOps paths of the other adapters) get the same variable, pointing into the DevOps agent's
  private home.
- The tool folder is bound read-only in every agent box (`toolchainReadDirs`).
- The pin check (`tool-box.ts`) is not changed.

### 5.6 Rules the box must carry

Walk every entry of `sandboxBlock` (`claude-policy.ts`) and confirm the box has it or something stricter; unit test each:

| Rule | In the box |
| --- | --- |
| git `hooks`, `config` of each common dir read-only | common dir bound read-only; only `objects`, `refs`, `logs` and the worktree's admin folder writable |
| `protectedGitPaths` | read-only binds (present) |
| `headFence(cwd, movesBranch)` | **add**: read-only bind of `<admin>/HEAD` when the role does not move its branch |
| `refFence` / `stableRefFence` / branch fence | `refFence` read-only `-try` binds (present) |
| `commonDirFence` | covered: the common dir is read-only |
| read-only worktree | `readOnlyCwd` |
| `addDirs`, `readDirs` read-only, secrets masked | present (`scanMasksFor`, `homeSecretsOf`) |
| runner data dir, policy dir, other agents' temp folders, login folders | not bound |
| scoped vaults | present (`scopedVaults`) |
| registry hosts, extra hosts, test services | egress proxy (`SHELL_DOMAINS`, `extraHosts`, `testServices`) |
| IPC socket for `aom` | bound (present) |
| browser roles | Playwright in the shell as for the harness runtimes; `aom browser` unchanged (runner's browser box) |

The reviewer's placeholder files (`createSandboxPlaceholders`) and the main-clone shield are not used for boxed sessions.

### 5.7 Write probe and runtime status

New module `apps/runner/src/sandbox/write-probe.ts`:

```ts
export interface ProbeTarget { label: string; dir: string }
/** Folders the runner account itself can write (checked by creating and removing a file as the runner first). */
export function probeTargets(i: {
  accountHome: string; runnerRoot: string; toolchainsRoot: string; cliInstallDir?: string; mainClone?: string;
}): ProbeTarget[];
export function probeScript(targets: ProbeTarget[], token: string): string; // sh: one write attempt per target
export function probeVerdict(targets: ProbeTarget[], token: string): string[]; // host check: which canaries exist; removes them
export type WriteProbeResult =
  | { state: 'contained'; checkedAt: string }
  | { state: 'leaked'; wrote: string[]; runtime: string; version: string; mode: string; checkedAt: string }
  | { state: 'failed'; reason: string; checkedAt: string };
export function leakMessage(r: Extract<WriteProbeResult, { state: 'leaked' }>): string;
// "Shell commands of <runtime> <version> could write outside the agent's folders on this computer (<labels>).
//  Agent shifts on <runtime> do not start until this is fixed."
```

The host check (`probeVerdict`) is the truth, not the probe's own output.

- **Box probe** (every boxed runtime, no model): the argv of a builder session (`writable`) and of a reviewer session
  (`readOnly`) from the same plan functions, with `/bin/sh -c <probeScript>`; also asserts that worktree (builder),
  home, scratch, temp and cache writes work. Runs inside `probeHarnessSandbox` (cached 10 minutes as today) and
  `probeDevopsBox` (inner and outer plan).
- **CLI probe** (Claude Code; once per CLI version and runner version): the real `claude` in the real launch of a
  builder and a reviewer session, in every session configuration the runner uses, its model route pointed at a one-shot
  local responder in the runner (`sandbox/probe-model.ts`, the product twin of `test/fake-claude-api.ts`) that answers
  with one Bash tool call running `probeScript` and then ends the turn; nothing leaves the machine. It also runs the
  launch paths that stay outside the agent box (the DevOps scan, D3; macOS, section 8).
- **Codex native profile**: `codex sandbox` with the session's profile (extend `probeSandbox`).
- **macOS Seatbelt boxes**: `sandbox-exec` with the generated profile.

Cache: `<runner root>/state/write-probe.json`, keyed `runtime|cliVersion|runnerVersion|mode`. When: at runner start in
the background for each available runtime (`runner.ts`, after the adapters are built); `start()`/`startChat()` await it
when the key has no result yet (the first session of a new version waits once).

Status: `sandboxStatus()` folds the cached result in. `leaked` -> `unavailable` with `leakMessage` (`required`), or
`unsandboxed` with the message (`best_effort` + `allowUnsandboxed`); capability report and `aom-runner doctor` show it;
`assertCanRun` refuses. `failed` -> logged, status unchanged. `contained` -> unchanged. The other adapters' `sandbox:
sb.ok ? 'enforced' : 'unavailable'` lines use the same result. The message names what could be written and the runtime
and version; no path of the runner's private data.

### 5.8 Files

| File | Change |
| --- | --- |
| `adapters/claude-code.ts` | `agentBoxMode`, `spawnInAgentBox`, `serverToolsFor` use, keeper ownership and holds, `renewUnderLock`, shift and chat launch, CEO fallback, probe wiring, `sandboxStatus` |
| `adapters/claude-login-keeper.ts` (new) | `LoginKeeper` |
| `adapters/claude-scoped-box.ts` | `cwdMode` |
| `box/launch.ts` | `ModelCredential.login.renew`, async login `dynamicHeaders`, 401 renewal, `loginToken`; DevOps `PYTHONPYCACHEPREFIX` |
| `sandbox/harness-sandbox.ts` | `--remount-ro /` for every box; `headFence` bind |
| `adapters/harness-session.ts` | probes assert read-only root and run the box write probe |
| `sandbox/egress-proxy.ts` | `publicWeb` mode (D1) |
| `sandbox/write-probe.ts`, `sandbox/probe-model.ts` (new) | probe |
| `sandbox/sandbox.ts`, `box/devops-launch.ts`, DevOps env of the adapters | `PYTHONPYCACHEPREFIX` |
| `adapters/codex.ts`, `gemini.ts`, `opencode.ts` | status from the probe result |
| `runner.ts` | start-up probe |
| `docs/RUNNER.md` | sandbox matrix, web fetch (D1), WebSearch, sign-in renewal, the probe and its message, the new variable |

## 6. Order of work

Each step is one commit with the full runner unit suite and the path-limited tests (`path-limited-edit.test.ts`,
`macos-scoped-profile.test.ts`, the scoped real tests) green. The two path-limited roles (architect, writer) keep working
after every step, and `sandbox: "off"` starts today's launch path after every step (asserted in the `agentBoxMode` table
from step 3 on, and by the existing `sandbox: "off"` tests before it).

1. **Route fixes for today's boxes**: `serverToolsFor` in `spawnScoped`; `LoginKeeper`, `renewUnderLock`, `renew` on the
   login credential, holds in `spawnScoped`, the DevOps boxes and the CEO read box. Only the path-limited roles, the
   DevOps boxes and the CEO read box are boxed at this point; all of them gain WebSearch (where allowed) and renewal.
2. **`PYTHONPYCACHEPREFIX`** for every session env (5.5).
3. **`spawnScoped` -> `spawnInAgentBox` with `cwdMode`**, `agentBoxMode` returning `scope` or `null` only (no new role
   boxed yet): a refactor with unchanged behaviour.
4. **Box hardening**: `--remount-ro /` for every box, the probe asserts it, `headFence` and the 5.6 parity binds.
5. **New roles into the box**: `agentBoxMode` returns `writable` and `readOnly`; shifts and chats; `aomOnlyShell` for
   roles without `shell`; CEO fallback; `publicWeb` (D1).
6. **Write probe and status** (5.7), start-up wiring.
7. **Docs** (`docs/RUNNER.md`).

## 7. Acceptance criteria -> design -> tests

| Criterion | Design | Test |
| --- | --- | --- |
| Approved design, three options compared | this document | design gate |
| Worktree write works for editing roles, fails for read-only roles, in every session configuration | 5.1 `cwdMode` | new `agent-box-real.test.ts` (real `claude`, fake API, pattern of `claude-sandbox-real.test.ts`): builder, tester, reviewer, planner, BA, each configuration |
| Writes outside the list fail (home, `~/.config`, `~/.local`, `~/.local/lib`, tool folder, main clone, `/var`, `/opt`, `/run`, `/root`) | 5.1, 5.4 | same test; each target asserted on the host (the file must not exist), skipping targets the test user cannot write outside the box |
| Own home, scratch, temp, shared cache, git folders still work | 5.1 | same test; `git commit` in the worktree for builder and tester |
| Shell-environment setting and default unchanged; no new credentials in the shell | 5.1 (no change to the setting; the login outside the box) | unit: config default; real test: `env` in the shell has no credential variable, the sign-in file is not readable |
| Python toolchain does not write in the tool folder; pin check passes | 5.5 | `tool-pin-python-real.test.ts`: a pinned subroot with a `.py` module imported by `python3` from a boxed shell; no `__pycache__` appears, `rootTreeHash` equal, pin state `ok` |
| Probe at start / per version; plain message; not `enforced` on a leak | 5.7 | unit: `probeVerdict`, `leakMessage`, cache keys, status folding; `write-probe.test.ts` with a leaky fixture plan -> `unavailable` with the message, the fixed plan -> `enforced`, same key twice probes once |
| Other runtimes and DevOps boxes probed; macOS stated | 5.4, 5.7, section 8 | box probe in `codex-harness-real`, `gemini-real`, `opencode-real`, `devops-box-real` where the binary exists; results recorded on the card |
| Existing work runs: pnpm install, git commit, gradle, uv, vitest, E2E | 5.1, 5.6 | real test runs `pnpm install` (lock folders), `git commit`, `uv run`, `vitest run` in a fixture project in the builder box; gradle where a JDK toolchain exists; the E2E suite in the test stage |
| WebSearch keeps working for roles with `web` | 5.2 | unit: `serverToolsFor` table; route test: a `web_search` request passes the agent box route of a `web` role and is refused (403) for a role without it; real test: a `web` role's session sends a WebSearch turn through the fake API |
| Sign-in renewed during long sessions (main and named accounts) | 5.3 | `claude-login-keeper.test.ts` (fake clock): renewal `REFRESH_WINDOW_MS` before expiry, re-armed; an expired token at request time awaits one renewal and sends the new token; concurrent requests share one probe; a named account uses its own file and lock; release stops the timer; a session that lives past the expiry goes on (route + fake API, clock moved past expiry) |
| Path-limited roles keep working, `sandbox: "off"` stays the way out | section 6 | path-limited tests at every step; `agentBoxMode` table: `sandbox: "off"` -> `null` |
| Neutral wording in the repository | this document, commits, branch | review |

Unit tests for the boundary builder (`agent-box-mounts.test.ts`): mounts per `cwdMode`, home and the runner data dir
never bound, tool folder read-only, writable children bound after read-only parents, `--remount-ro /` last, `headFence`
bind, `agentBoxMode` table for every role and session kind (including the `null` cases).

## 8. Other runtimes and macOS

- Codex in the harness box, Gemini CLI, opencode (Linux): the same harness box; 5.4 applies to them too; the box probe
  checks them.
- Codex native profile: the runner's deny-by-default profile, probed with `codex sandbox`.
- DevOps boxes (inner, outer, release prep, CEO full-power turn): read-only root already; the probe adds canary writes.
- macOS: path-limited roles, Gemini, opencode and DevOps boxes run in runner-generated Seatbelt profiles. The other
  Claude Code roles run in Claude Code's own Seatbelt sandbox; the CLI probe decides their status. Moving them into the
  runner's Seatbelt box is a follow-up (needs Mac QA).

Measured results per runtime are recorded on the card.

## 9. Risks

- **Nested sandbox under a read-only root.** `probeHarnessSandbox` runs the nested start under the new argv; the real
  test runs the CLI in every configuration, so a missing bind fails in the test, not in production.
- **Tools that write outside the granted folders** (for example `/var/tmp`): the regression list in section 7 covers
  pnpm, gradle, uv, vitest, git and the E2E suite.
- **MCP servers configured for a role** run inside the box (network through the egress proxy), as for the path-limited
  roles today.
- **Sign-in renewal cost**: one minimal probe call per account per token lifetime, shared by all sessions of the account.
- **Start-up time**: one egress proxy per session (as the harness runtimes); the CLI probe once per version.
- **Concurrent toolchain work**: another card touches `toolchain/sources.ts`; this design touches only the session
  environment.
