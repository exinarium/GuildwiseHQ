# GWP-449: every role on every runtime (investigation)

Base checked: `development` at 6c6aafc4e. Investigation only: no runtime behaviour changes here. The build cards in the
`runtime-sandbox` group (GWP-441 to GWP-444) already have designs committed on their own branches. This report gives
the inventory and the matrix they depend on. It also lists the points where those designs disagree with each other or
with the safety bar below (section 8.2), so the builder can settle them before any code lands.

## 1. The question

Five roles run only on Claude Code today: the CEO, DevOps, the architect, the writer and the tester. DevOps and the CEO
also refuse Claude Code on a gateway, Bedrock or Vertex. The direct-model runtime offers the CEO chat as "Conversation
only". The goal is for every role to run on every runtime and backend Guildwise supports:

- Claude Code on a subscription, an API key or a gateway, Bedrock or Vertex;
- Codex;
- the Gemini CLI;
- opencode with any provider, including a local model such as Ollama or llama-server;
- the direct-model runtime.

To get there, each role's guarantee moves out of Claude Code's own features and into the runner. The runner then
enforces it the same way for every runtime. The safety bar stays: a role runs on a runtime only where the runner can
prove the guarantee, and a refusal names the missing guarantee, never the vendor.

Questions answered here:

1. Per role: what exactly ties it to Claude Code today (file and symbol), and which guarantee does each tie protect?
2. Per guarantee: what must the runner enforce instead, and how is that proven per runtime?
3. The role × runtime/backend matrix: today, target, and the runner capability that unlocks each cell.
4. How the proof is checked, and how refusals are worded.
5. The documentation that must change.
6. The build order and card split, mapped onto GWP-441 to GWP-444 and GWP-460 to GWP-462.
7. What cannot be enforced outside Claude Code today, and what would be needed.

## 2. Short answer

- **Most of the enforcement is already the runner's.** The rest is wired only to Claude Code. These pieces already
  work the same on every runtime:
  - the post-shift write guard (`shifts/guard.ts` `effectiveWritableGlobs`, `mayEdit`, `discardOutOfScope`);
  - the card fence (`devops/card-fence.ts`);
  - the bubblewrap harness box (`sandbox/harness-sandbox.ts`);
  - the egress proxy and its model routes;
  - the aom-only shell shim;
  - the server's CEO policy, which never reads the runtime.

  What is Claude-only is the launch code around them and a few Claude Code settings:
  - `Edit(...)` glob rules;
  - `allowAllUnixSockets`;
  - the DevOps `PreToolUse` guard hook;
  - `buildCeoSettings`;
  - the CEO full-power deny floor and permission relay.
- **Four runner capabilities unlock almost every cell.** Each one is the subject of one build card:
  1. **Write scope in the runner box** (GWP-441). The worktree is read-only; the allowed folders and existing files are
     bound writable. This covers the architect, the writer and (see 8.2-X2) the tester.
  2. **A runner-owned browser** (GWP-442). Chromium runs in a runner browser box behind `aom browser`, plus in-shell
     Playwright where the box can host it.
  3. **A runtime-neutral DevOps box** (GWP-443). The same inner and outer boxes for every CLI, a guard shell over the
     box's `bash` in place of the Claude hook, and model routes that hold gateway, Bedrock and Vertex credentials
     outside the box.
  4. **The CEO as an aom-only role everywhere** (GWP-444). The restricted profile is the shell-less chat profile every
     harness runtime already enforces, and the direct-model runtime gets typed `aom ceo` tools.
- **What stays out of reach** (section 9):
  - CEO **full-power** turns stay on Claude Code. On other runtimes an owner turn is degraded and an order turn is
    refused.
  - Codex in its **own** sandbox (macOS) can take none of the five roles.
  - On **macOS**, the runner has no harness box (owner decision d84119b7 for path-limited edit).
  - The **direct-model** runtime has no shell or edit tools, so it hosts the CEO and office roles only. Local models
    reach the code roles through opencode (OpenAI-compatible) or the Claude Code gateway (Anthropic-compatible).
- **Fix before building.** The existing designs need one shared refusal vocabulary. Today there are four formats, and
  two of them still name vendors or say "use Claude Code" (8.2-X1). There is also one gap in the tester's write scope
  between GWP-441 and GWP-442 (8.2-X2).

## 3. The guarantees

| Id | Guarantee (the words a refusal uses) | Protects | Who needs it |
|---|---|---|---|
| G0 | the base sandbox: private home, writes only in the work area, secrets hidden, network only through the allow-list, model credential outside the agent's shell | every role | every role (each runtime has it today; RUNNER.md "Sandbox parity") |
| G1 | **path-limited edit**: writes only to the role's allowed paths | the repository against a docs or test role editing product code | architect, writer (and tester: E2E globs) |
| G2 | **confined browser**: Chromium reaches only the shift's environment and test services, and no host sockets | the workstation against a browser that can open any Unix socket | tester, roles with `browser: true` |
| G3 | **a shell limited to aom** | the workstation against a role that must not run commands | shell-less roles, the CEO (restricted profile) |
| G4 | **the DevOps safety box**: approval ceiling, worktree protection, grant folders, plus a per-command guard in the outer box | the workstation and the card worktrees against the one role with machine access | DevOps |
| G5 | **the CEO full-power profile**: deny floor, command guard, permission relay to the Desk | the runner's keys and service against the Owner's own unboxed CEO turn | CEO owner and order turns |
| G6 | **model credential outside the box**: the model is reached through a runner route; no key, token or login inside | the credential against a box whose whole CLI is confined (boxed Claude Code, DevOps, full power) | DevOps, CEO full power, Claude Code in the write-scope box (G1) |
| G7 | **typed aom tools**: a runtime with no shell acts only through typed tools that call the same IPC verbs | the server checks, which must apply the same way to a tool-only model | CEO on direct-model, office roles |

## 4. Inventory: what ties each role to Claude Code today

### 4.1 Shared gates (used by every role)

| Tie | File and symbol | What it does today |
|---|---|---|
| Static guarantee table | `packages/shared/src/models/runtimes.ts` `RUNTIME_GUARANTEES` | Codex, Gemini CLI, opencode: `browser: false`, `pathScopedWrites: false`, `aomOnlyShell: true` (Codex only in the harness, `aomOnlyShellNeedsHarness`). Claude Code is "the reference" and has no entry, so it is never checked. |
| Blanket role refusal | `runtimes.ts` `HARNESS_REFUSED_ROLES = ['devops','ceo']` and `codex.ts` `CODEX_REFUSED_ROLES` | DevOps and the CEO are refused on every harness runtime, whatever their permissions. |
| The role rule | `runtimes.ts` `runtimeRoleProblem(runtime, role, env)` and `runtimeAllowsRole`; `codex.ts` `codexRoleProblem` (strict default `{ harness: false }`) | Five branches: own guard (DevOps, CEO), no shell, no shell outside the harness, browser, path-scoped writes. **Every text ends "use Claude Code"** and names the runtime by product (`g.short`). |
| Backend rule | `runtimes.ts` `claudeBackendRoleProblem(model, role)`; duplicate `apps/runner/src/adapters/claude-backend.ts` `backendRoleProblem(agent)` | DevOps and the CEO are refused on `bedrock:`, `vertex:` and `gateway:` models ("the owner's own Claude login ... use a Claude model"). |
| Server gate | `apps/server/src/commands/agents.ts` `assertRuntimeFitsRole` (hard-coded `refusedWithoutPermissions` for `devops`/`ceo`, a second copy of the rule), `sandboxGate` (the direct runtime takes business roles only), `patchAgent` | Hiring, moving and re-homing (`runtime_not_for_role`). |
| CEO raise-model | `apps/server/src/ceo/actions6.ts` raise-model `prepare` | The same two rules against the card's agents. |
| Delegation | `apps/server/src/sessions/delegate-grants.ts` (`assertGrantModel`), `apps/runner/src/delegate/delegate.ts:368` | The same rule for a grant's model. |
| Availability (not a role gate) | `apps/server/src/sessions/offer.ts` `runtimeProblem`, `harnessProblem` | Installed, signed in, key present, sandbox available. **No role tie**; listed because the card names it. It stays as is. |
| Web | `apps/web/src/components/agents/HireDialog.tsx:159`, `apps/web/src/components/team/HireSheet.tsx:141` | Call `runtimeRoleProblem` only, **not** `claudeBackendRoleProblem`. The web therefore offers DevOps on a gateway model, which the server then refuses (found by GWP-442, F3). `HireDialog` also drops `direct-model` from the runtime options. |

### 4.2 Architect and writer (G1 path-limited edit)

| Tie | File and symbol | Guarantee |
|---|---|---|
| Edit permission rules per glob | `apps/runner/src/adapters/claude-policy.ts:1038-1039` (`editRule(ctx.cwd, g)` per `writableGlobs`) | G1, Edit/Write tools only. The **shell** can still write anywhere in the worktree. |
| Refusal on harness runtimes | `runtimeRoleProblem` branch `edit && writableGlobs !== null && !g.pathScopedWrites` | G1 |
| Role globs | `packages/shared/src/roles/builtin.ts:459` (architect `['docs/**','**/*.md']`), `:581` (writer `['docs/**','*.md','**/*.md']`) | G1 scope |
| Runtime-neutral second layer (already runner) | `apps/runner/src/shifts/guard.ts` `effectiveWritableGlobs`, `mayEdit`, `outOfScope`; `discardOutOfScope` called from `shifts/supervisor.ts:3167`; violations `architect_edited_non_docs`, `writer_edited_non_docs` | Finds out-of-scope writes after the shift, on every runtime. Owner decision d84119b7: this "only detects a bad write after it happens" and **does not count as the guarantee**. |

What the runner must enforce instead: **a write scope in the runner box**. The worktree is bound read-only. Each
glob's literal folder is created on the host and bound writable. Existing files matching folder-less globs are bound
writable one by one. Merge conflicts open their files. `.git` `config` and `hooks` stay read-only. Claude Code on
Linux runs inside that box too (its own sandbox off, never nested). New files are possible only inside allowed
folders, which is stricter than today; the owner accepted this in d84119b7(3). This is GWP-441's design (`write-scope.ts`,
`HarnessSandboxInput.writeScope`, `pathLimitedEnforcement`).

Proof per runtime:

- Linux: `probeHarnessSandbox` passes (plus `probeBwrap` for Claude Code), and `writeScopeFor` returns `ok`.
- Codex in its own sandbox, and macOS in general: refused.
- A real-bubblewrap test proves the mount set, including the save-by-rename editors (trap (a) in d84119b7).

### 4.3 Tester (G2 confined browser, plus G1 for its E2E globs)

| Tie | File and symbol | Guarantee |
|---|---|---|
| Unix sockets for Chromium | `claude-policy.ts`: `sandbox.network.allowAllUnixSockets: true` for `permissions.browser`, compensated by masks of `/run/*`, docker and agent sockets (RUNNER.md "Browser roles (testers) and Unix sockets") | G2. On Claude Code the browser **is** the agent's shell. |
| Refusal on harness runtimes | `runtimeRoleProblem` branch `p.browser && !g.browser` | G2 |
| Second refusal on harness runtimes | the G1 branch, through the tester's `writableGlobs` (E2E globs, resolved by the runner in `effectiveWritableGlobs`: `roleKey === 'tester'` uses `e2eGlobs`) | G1 |
| Browser provisioning | `apps/runner/src/shifts/supervisor.ts` around 2730-2748 (`PLAYWRIGHT_BROWSERS_PATH`, `testerBrowserNote` only when the cache is readable) | not a guarantee: availability |

The `browser: false` reason is out of date for the harness box. `harness-sandbox.ts` installs no seccomp filter, so
Unix sockets already work inside the box. `--unshare-net` also isolates the abstract socket namespace (the X server's
`@/tmp/.X11-unix` is unreachable). Chromium in the harness box is therefore confined **more** tightly than Chromium in
Claude Code's sandbox with `allowAllUnixSockets` (GWP-442 F2 found the same).

What the runner must enforce instead (GWP-442):

- **`aom browser <action>`**, answered by the runner. Chromium runs in a runner-built browser box: bubblewrap, the
  pinned Chromium mounted read-only, a private profile, and network only to the shift's environment and test services.
  This works on every runtime that can run `aom`.
- **In-shell Playwright** stays where the agent's sandbox can host it: Claude Code, and the harness box on Linux.
- The browser check is removed as a gate. Confinement holds by construction, and the shift note states availability.

The tester's E2E write scope must ride on GWP-441's box (see 8.2-X2). Proof: the browser box probe (bubblewrap, the
pinned browser present and not changed outside Guildwise) decides availability. G1 is proven as in 4.2.

### 4.4 DevOps (G4 safety box, G6 credential outside the box)

| Tie | File and symbol | Guarantee |
|---|---|---|
| Blanket refusal | `HARNESS_REFUSED_ROLES`, `CODEX_REFUSED_ROLES`; adapters `codex.ts:1447` and `:1508`, `gemini.ts:1179` and `:1194`, `opencode.ts:624` and `:639` (`kind === 'devops'`, `isDevops` throws in `start`/`startChat`) | G4 |
| Backend refusal | `claudeBackendRoleProblem`, `backendRoleProblem` (called from `ClaudeCodeAdapter.backendSession`, `claude-code.ts:1677`) | stated as "the owner's own Claude login". The real reason is G6: the boxed Claude Code gets no credential, and the model proxy has no backend credential kind. |
| The box launch | `ClaudeCodeAdapter.startBoxedSession` (`claude-code.ts:1795` on), `openGrants`, `grantAvoid`, `grantExtraDeny`, `openToolchainWrite`, `boxMissing` | G4. The mechanism is runner code (bubblewrap, fd binds, the ceiling, the Docker gatekeeper). Only the launch lives in the Claude adapter. |
| Model route | `apps/runner/src/box/launch.ts` `modelProxyPlan`, `ModelCredential` (`api_key`, `oauth_token`, `login` only), `MODEL_UPSTREAM = 'https://api.anthropic.com'`, `anthropicRequestFilter`; `claude-code.ts` `modelCredential`, `NEEDS_API_KEY` | G6. This is why DevOps works only on a Claude subscription or an Anthropic key. |
| Per-command guard | `apps/runner/src/devops/guard.ts` (the classifier), wired as a Claude Code `PreToolUse` hook (`aom devops-guard`, `claude-policy.ts`; `devopsGuard`/`guardConfigFor` in `claude-code.ts`) | the G4 approval ceiling per command in the outer box (ssh to a deploy target needs an approved command). |
| Read-only scan, release prep | `assertScanSandbox` (Claude sandbox settings); release prep unboxed with the hook | G4 for those two shift kinds |
| Runtime-neutral already | `devops/card-fence.ts` (supervisor and `chat.ts fenceStart/fenceEnd`), `policy/devops-route.ts`, `runner.ts narrowShift`, the Docker gatekeeper `box/docker-proxy.ts`, the egress proxy | G4 worktree protection, ceiling, grants |

What the runner must enforce instead (GWP-443 option B):

- **One box launcher for every adapter**: the plan, grants, Docker gate, toolchain write and egress, moved out of the
  Claude adapter.
- **A guard shell.** The runner's shim is bound read-only over the box's `bash` (and `sh`). It runs the same
  `guard.ts` classifier before every command, so the per-command check no longer depends on a CLI honouring a hook.
- **Model routes for every credential kind**, added outside the box:
  - gateway: base URL plus bearer or x-api-key; a local gateway is a private upstream only when the credential is the
    workstation's own;
  - Bedrock: bearer key, or SigV4 signing done by the proxy;
  - Vertex: an access token minted outside from the service account;
  - opencode keys and the Codex and Gemini API keys: through the existing harness routes.
- **A CLI whose login cannot leave the box** (Gemini Google login, Codex ChatGPT login) parks with "needs an API key
  for DevOps on this computer". That is the same park as `NEEDS_API_KEY` today.

Proof per runtime, all at session start, failing closed into the existing `devops_blocked` park:

- `probeBwrap` (0.8.0 or newer, `--bind-fd`), `probeHarnessSandbox` and `probeDevopsBox` pass;
- a credential the proxy can carry exists for this runtime or backend;
- the guard shell is bound over every shell path of the box (a self-check of the argv);
- real-bubblewrap tests in the style of `devops-box-real.test.ts` and `aom-only-shell.test.ts`.

### 4.5 CEO (G3 restricted, G5 full power, G6, G7)

| Tie | File and symbol | Guarantee |
|---|---|---|
| Blanket refusal | `HARNESS_REFUSED_ROLES`; the same adapter throws as DevOps (`kind === 'ceo'`, `roleKey === 'ceo'`) | G3 for the restricted profile; stated as "full workstation access" |
| Backend refusal | `claudeBackendRoleProblem`, `backendRoleProblem` | G6 for full power only. The restricted profile on a backend is the normal Claude sandbox with the credential scrubbed from the shell, exactly as for a builder. |
| Restricted profile | `claude-policy.ts` `buildCeoSettings` (`Bash(aom:*)`, scratch-only `Edit`, no web or MCP, empty network allow-list) | G3. On the harness runtimes the same profile is the shell-less chat profile (`aomOnlyShell`, the opencode `aom *` permission table, the Gemini admin policy, the Codex shim). |
| Full-power turn | `apps/runner/src/chat/chat.ts` `runOwnerTurn` (`:858` needs `adapter.startOwnerTurn`, which only `ClaudeCodeAdapter` (`claude-code.ts:2744`) and the mock implement): outer box, `modelProxyPlan(modelCredential())`, deny floor settings, `aom ceo guard` `PreToolUse` hook, `--permission-prompt-tool mcp__aom_permission__ask`, `--resume` per conversation | G5, G6 |
| Chat model choice | `apps/server/src/chat/ceo-turns.ts:83` `resolveTurnModel` `known` (a third copy of the rule: no harness runtime, no backend model); `apps/server/src/ceo/chat-state.ts:113` `setThreadModel` | G3, G6 |
| "Conversation only" | `apps/runner/src/adapters/direct-model.ts:258` `startChat` (`chatToolsFor` only: skills, ledger, playbook, delegate; **no `ceo` tools**); `start` refuses every kind but office `card`; `apps/web/src/components/ceo/ModelChip.tsx:117` ("Conversation only: no tools, cannot take actions.") | G7 is missing |
| Runtime-blind already | the runner IPC `ceo` rpc (`chat.ts:624`, checks `roleKey === 'ceo'`; the supervisor checks the same for `kind: 'ceo'` shifts); the server `ceo/registry.ts`, `ceo/actions*.ts` and policy never read the runtime | the CEO's authority already lives on the server |

What the runner must enforce instead (GWP-444 option A):

- **Restricted profile:**
  - the CEO is treated as **aom-only** everywhere: the harness runtimes use their aom-only shell; Codex only in the
    harness;
  - Claude Code on a backend uses `buildCeoSettings` unchanged;
  - the direct-model runtime gets typed `aom ceo` tools that run the same `runAom` parser and rpc builder in-process
    (G7), for chats and wake shifts.
- **Full power** stays a Claude Code profile. It extends to Claude Code on a gateway, Bedrock or Vertex once GWP-443's
  box routes exist (G6). On every other runtime an owner turn runs restricted with a notice, and an order turn is
  refused.

Proof:

- G3: the harness probe plus the aom-only shim (`aom-only-shell.test.ts`); on Claude Code, `buildCeoSettings`.
- G7: the direct-model tool set is built from the same verb table the server enforces.
- G5: the adapter implements `startOwnerTurn`, the local opt-in is on, and a model route exists.

## 5. Support matrix

Legend: **yes** runs; **no** refused (by the named guarantee); **—** not applicable by design. "→" separates today
from the target. Bracketed codes name the capability that unlocks the target:

- **WS**: write scope in the runner box (GWP-441)
- **BB**: browser box and `aom browser`, browser gate removed (GWP-442)
- **DB**: runtime-neutral DevOps box and guard shell (GWP-443)
- **MR**: model routes for gateway, Bedrock and Vertex in the box (GWP-441 gateway, GWP-443 Bedrock and Vertex)
- **AO**: the CEO as aom-only (GWP-444)
- **TT**: typed `aom ceo` tools on direct-model (GWP-444)
- **GR**: one guarantee-worded refusal (section 7, every card)

Columns:

- CC = Claude Code. *Sub* = subscription or Anthropic API key.
- *Gateway* includes a local Anthropic-compatible server (llama-server; Ollama's Anthropic-compatible API, version to
  be checked by GWP-461's probe).
- Codex *H* = the runner's harness (Linux, WSL2); Codex *N* = its own sandbox (macOS, or `runtimes.codex.sandbox: native`).
- opencode covers any provider, including a local OpenAI-compatible endpoint (Ollama, llama-server, LM Studio).
- Gemini CLI and opencode run on Linux and WSL2 only.

| Role | CC Sub, Linux | CC Sub, macOS | CC Gateway | CC Bedrock | CC Vertex | Codex H | Codex N | Gemini CLI | opencode | direct-model |
|---|---|---|---|---|---|---|---|---|---|---|
| **Architect** | yes (Edit globs + guard) → yes in the runner box [WS] | yes → **no**: path-limited edit cannot be enforced (d84119b7), unless the existing macOS box is proven [WS-mac follow-up] | yes → yes in the box (Linux) [WS, MR gateway] | yes → yes in the box (Linux) [WS; credential in the claude process, hidden from the shell by the nested-PID shim] | same as Bedrock | no → yes [WS] | no → no: path-limited edit [GR] | no → yes [WS] | no → yes [WS] | — no shell or edit tools [GR wording] |
| **Writer** | as architect | as architect | as architect | as architect | as architect | as architect | as architect | as architect | as architect | as architect |
| **Tester** | yes → yes; `aom browser` added; E2E write scope in the box (8.2-X2) [BB, WS] | yes → owner decision Q2 (browser box Linux-only; G1 on macOS) | yes → yes [BB, WS] | yes → yes [BB, WS] | yes → yes [BB, WS] | no → yes (in-shell Playwright in the box + `aom browser`) [BB, WS] | no → no: path-limited edit; and no in-shell browser (sockets and network blocked) [GR] | no → yes [BB, WS] | no → yes [BB, WS] | — no shell |
| **DevOps** | yes (Claude box, hook) → yes, unchanged | yes (Seatbelt boxes, Mac QA) → yes, unchanged | no → yes [MR, DB] | no → yes (bearer or proxy SigV4) [MR, DB] | no → yes (token minted outside) [MR, DB] | no → yes with an API key; ChatGPT login only: parked [DB] | no → no: the DevOps safety box cannot be built around this runtime's own sandbox [GR] | no → yes with a Gemini API key; Google login only: parked [DB] | no → yes [DB] | — no shell |
| **CEO, restricted** (wakes, chats) | yes → yes | yes → yes | no → yes [AO] | no → yes [AO] | no → yes [AO] | no → yes (aom-only shim) [AO] | no → no: a shell limited to aom cannot be enforced [GR] | no → yes [AO] | no → yes [AO] | chat "Conversation only", wakes refused → yes [TT] |
| **CEO, full power** (owner and order turns) | yes → yes | yes → yes | no → yes [MR] | no → yes [MR] | no → yes [MR] | no → owner turn runs restricted with a notice; order turn refused: the full-power profile is not available [GR] | same | same | same | same |

Notes on the matrix:

- **macOS.** The CC Gateway, Bedrock and Vertex columns behave like "CC Sub, macOS" for architect, writer and tester
  (G1 needs the Linux box). For DevOps and full power they follow the macOS Seatbelt boxes, which need Mac QA.
- **Builder, reviewer, planner and read-only roles** are not in scope. They already run everywhere except the
  direct-model runtime.

## 6. What the runner must enforce instead, and how it is proven

| Guarantee | Runner mechanism (one for every runtime) | Proven by (at session start, fail closed) | Proven in the repository |
|---|---|---|---|
| G1 path-limited edit | write scope in the harness box (`writeScopeFor`, `HarnessSandboxInput.writeScope`); Claude Code inside the same box on Linux; `aom git merge-main` aborts a conflict outside the scope | `probeHarnessSandbox` (and `probeBwrap` for Claude Code), `writeScopeFor().ok`, the platform (Linux, WSL2) | real-bubblewrap test of the mount set and of each runtime's edit tool on a file bind |
| G2 confined browser | the browser box (`aom browser`, the runner's `playwright-core` over CDP pipes, the egress proxy limited to the environment and test services); in-shell Playwright only inside the harness box or Claude Code's sandbox | not a gate (confinement holds by construction); availability from the browser box probe, stated in the shift note | browser box real test (no host socket reachable, only the test-service ports) |
| G3 shell limited to aom | the aom-only shim over the box's `bash`; the opencode and Gemini policy tables are the second layer | harness probe; `env.harness` for Codex | `aom-only-shell.test.ts` (exists) |
| G4 DevOps safety box | runtime-neutral box launcher; guard shell; the existing ceiling, grants, card fence and Docker gatekeeper | `probeBwrap`, `probeHarnessSandbox`, `probeDevopsBox`, a routable credential, guard shell bound; else the `devops_blocked` park | `devops-box-real.test.ts` style, per adapter |
| G5 CEO full power | stays Claude Code (`startOwnerTurn`); extended to backends through G6 | adapter has `startOwnerTurn`, the local opt-in, a model route | the existing full-power tests |
| G6 credential outside the box | model routes in the egress proxy for subscription, API key, gateway, Bedrock and Vertex credentials | the route exists for the credential kind | proxy route tests (key absent from the box, as `codex-harness-real.test.ts` does) |
| G7 typed aom tools | direct-model tools generated from the verb table and run through `runAom` in-process | the tool set for the turn's purpose | shared tool-table tests |

**How the proof is checked.** Keep the `runtimeRoleProblem` pattern:

- One static rule in `packages/shared` says which guarantees a runtime **can** host (`RUNTIME_GUARANTEES`, extended
  with `pathScopedWrites`, `devopsBox` and the `...NeedsHarness` flags).
- The server and the web apply it without the environment (the Q68 pattern lets a role through when the answer
  depends on where it runs).
- The runner applies it again at session start with the real environment (`env.harness`, the platform, the probes),
  and refuses with `runtime_role_refused`.

Follow-up card R1 (section 8.3) adds one improvement: the runner **reports** the guarantees it proved per runtime in
`runtimes.report`. The server's `sandboxGate` and the web pickers can then pass that report as `env`, so a refusal
shows when hiring rather than at the first shift.

## 7. Refusal wording (the safety bar)

Today every `runtimeRoleProblem` text ends "use Claude Code". The backend texts end "use a Claude model", and the
CEO-chat and adapter errors say "run on Claude Code". The four existing designs each add their own format (8.2-X1).
Proposed contract, one function in `packages/shared/src/models/runtimes.ts`:

```ts
export type RoleGuarantee =
  | 'path_scoped_writes'   // G1
  | 'aom_only_shell'       // G3
  | 'devops_box'           // G4 (ceiling, worktree protection, grant folders, command guard)
  | 'ceo_full_power'       // G5
  | 'credential_outside_box' // G6
  | 'shell_and_edit_tools';  // the direct-model runtime for code roles
export const ROLE_GUARANTEE_TEXT: Record<RoleGuarantee, string> = {
  path_scoped_writes: 'path-limited edit',
  aom_only_shell: 'a shell limited to aom',
  devops_box: 'the DevOps safety box (approval ceiling, worktree protection, grant folders)',
  ceo_full_power: 'the full-power profile (deny floor, command guard, permission relay)',
  credential_outside_box: 'a model credential kept outside the box',
  shell_and_edit_tools: 'a shell and edit tools',
};
/** "<role> cannot run here: <guarantee> cannot be enforced (<why>)". `why` names the missing runner capability. */
export function guaranteeRefusal(roleLabel: string, g: RoleGuarantee, why: string): string;
```

Rules:

- The sentence names the role, the guarantee and the missing runner capability. Examples: "the runner's sandbox is not
  available on this workstation (bubblewrap 0.8.0 or newer is missing)"; "the session would run in the runtime's own
  sandbox, which the runner does not control"; "no route can hold this credential outside the box".
- **Never a vendor or product name, and no "use X".** The picker row already shows which runtime was chosen.
- Credentials, base URLs and regions never appear in the text (as GWP-444 already says).
- The error codes stay as they are (`runtime_not_for_role` on the server, `runtime_role_refused` and
  `codex_role_refused` in the runner), so clients and tests keep matching.
- The test is a shared table test: for every role × runtime × environment cell of section 5 that is "no", the message
  contains `ROLE_GUARANTEE_TEXT[g]` and none of the product names (`Claude`, `Codex`, `Gemini`, `opencode`,
  `Anthropic`, `OpenAI`, `Google`, `Bedrock`, `Vertex`).

Texts to rewrite (all in the build cards that touch them):

- `runtimeRoleProblem`: all five branches.
- `claudeBackendRoleProblem` and `backendRoleProblem`.
- The adapter throws in `codex.ts`, `gemini.ts` and `opencode.ts` ("DevOps and CEO shifts run on Claude Code",
  "... chats run on Claude Code").
- `assertRuntimeFitsRole` prefixes (`${g.label} cannot run this agent` names the vendor's runtime; use "this runtime").
- `actions6.ts` ("cannot run on ${guard.short}").
- The `sandboxGate` direct-runtime text (already capability-worded: keep it).
- The Codex intake refusal ("needs the Jira tool (MCP), which Codex does not get") is outside these five roles; leave
  it for a later pass and note it.

## 8. Build order and card split

### 8.1 Order and why

| # | Card | Touches | Depends on | Why this place |
|---|---|---|---|---|
| 1 | **GWP-460** Gateway with no token, base URL ending in `/v1` | shared `backends.ts`, runner `claude-backend.ts`, web credential forms | none | Small. Every box route for a gateway (GWP-441, GWP-443) needs the normalised base URL and the no-token case (a route that adds no auth header). Building it first avoids building the route twice. Recommended order only; it is not a hard dependency. |
| 2 | **GWP-441** BUILD A, path-limited edit | shared `runtimes.ts`; runner `sandbox/write-scope.ts`, `sandbox/path-limited.ts`, `harness-sandbox.ts`, four adapters, a new Claude Code path-limited box file, supervisor, `git/architect-git.ts`; server and web tests; docs | none | It introduces the shared refusal vocabulary (section 7), the box write scope, Claude Code inside a runner box for non-DevOps roles, and the first non-Anthropic model route (gateway). Everything after it reuses these. |
| 3 | **GWP-442** BUILD B, tester browser | shared `runtimes.ts`; runner browser box, `aom browser`, `testing/*`, supervisor; server `card-attachments.ts`; web hire forms (combined check); docs | GWP-441 (recorded) | It needs GWP-441's write scope for the tester's E2E globs (8.2-X2) and its refusal vocabulary. |
| 4 | **GWP-443** BUILD C, DevOps | shared `runtimes.ts`, `codex.ts`; runner box launcher (out of `claude-code.ts`), guard shell, `box/launch.ts` routes (Bedrock SigV4, Vertex token, gateway), four adapters; docs | none recorded. Group order after GWP-442 because it edits the same `runtimes.ts` and `claude-code.ts` | It reuses GWP-441's route module (8.2-X4). |
| 5 | **GWP-444** BUILD D, CEO | shared `runtimes.ts`; runner adapters, `direct-model.ts` (typed `aom ceo` tools), `chat/chat.ts`; server `agents.ts`, `ceo-turns.ts`, `chat-state.ts`; web `ModelChip.tsx`; docs | GWP-443 (recorded) | Full power on a backend needs GWP-443's routes. It lands last, so it owns the final docs sentence (8.4). |
| 6 | **GWP-461** Local-model readiness (context size, per-endpoint shift cap) | server dispatcher, runner probes, web forms | GWP-460 (recommended) | It applies to every role on a local model once 2 to 5 allow them. It is not a guarantee, so it is not a gate. |
| 7 | **GWP-462** One workstation switch to a chosen backend and model | server, runner, web, installer | GWP-460 (recorded). **Add GWP-443 and GWP-444** (8.2-X9) | The switch moves *every* agent, so it must run each one through the same rule and skip, with the guarantee message, the agents that cannot move. |

GWP-441 and GWP-443 have no code dependency recorded between them. They share `runtimes.ts`, `claude-code.ts` and the
model route, and the group's single builder works them in order, which is enough. If the group is ever split across
builders, record GWP-443 → GWP-441.

### 8.2 Points to settle across the existing designs

These are conflicts or gaps between the committed designs of GWP-441 to GWP-444 and this report. Each line names the
card that should settle it.

- **X1. One refusal format** (all four; GWP-441 introduces it).
  - GWP-441 has `pathLimitedEditRefusal`.
  - GWP-442 has `RoleGuarantee`, `ROLE_GUARANTEE_TEXT` and `runtimeRoleRefusal`.
  - GWP-443 has `devopsGuaranteeProblem(...)`, whose texts end "`...cannot run ${g.short}: use Claude Code`".
  - GWP-444 has `ceoGuaranteeProblem`, whose `fullPower` text reads "Claude Code's deny floor" and which puts
    `g.short` in the sentence.

  The last two break the card's rule "never by vendor name". Use the single `RoleGuarantee` and `guaranteeRefusal` of
  section 7. GWP-442's type is the closest; extend it rather than add a fifth.
- **X2. The tester's write scope** (GWP-441 and GWP-442).
  - GWP-441's `isPathLimitedEdit` excludes the tester ("keeps its own path (browser card GWP-442)").
  - GWP-442 says the tester's path branch "is GWP-441" and only removes the browser branch.

  After both cards, the tester on opencode, Gemini CLI or Codex in the harness would either stay refused by the old
  path branch or run with a fully writable worktree. **Recommendation:** GWP-442 adds the tester to the write scope.
  `effectiveWritableGlobs` already returns the E2E globs, and E2E globs are folder globs (`e2e/**`), so they bind
  cleanly. The tester's harness and Claude Code-in-box sessions then get the same G1 box as the architect. The macOS
  part is owner question Q2.
- **X3. macOS Claude Code for path-limited roles** (GWP-441). The committed design picks `claude-native`. The owner's
  answer (ledger d84119b7) overrides it: refused on every runtime on macOS unless the existing macOS box is proven for
  the real launch, plus a BA follow-up card for a Seatbelt profile. The builder follows the ledger, not the report.
- **X4. Model routes in a box** (GWP-441 and GWP-443).
  - GWP-441 adds a gateway route, and keeps the Bedrock and Vertex credentials in the claude process. That is safe
    only because the nested shell shim runs commands in a new PID namespace, so `/proc/<claude pid>/environ` is not
    visible to them.
  - GWP-443 adds Bedrock (bearer or SigV4) and Vertex (token) routes and rejects in-box credentials for DevOps,
    because a DevOps box forbids nested sandboxes.

  Both are consistent with G6 in their own box. Put the routes in one module (`box/model-routes.ts`), created by
  GWP-441 and extended by GWP-443. GWP-441's design should say in so many words that its in-process backend
  credentials rely on the nested-PID shim.
- **X5. `HARNESS_REFUSED_ROLES`** (GWP-443 and GWP-444). GWP-443 shrinks it to `['ceo']`; GWP-444 empties or deletes
  it. Sequential, no conflict. The last one deletes it together with `CODEX_REFUSED_ROLES`.
- **X6. Three copies of the role rule on the server and runner**: the `assertRuntimeFitsRole` `refusedWithoutPermissions`
  list, the `ceo-turns.ts` `known` filter, and `backendRoleProblem`. GWP-443 and GWP-444 replace them with calls to the
  shared rule. Keep that in both designs.
- **X7. The web does not run the backend rule** (GWP-442 F3). One combined shared check, for example
  `agentRuntimeProblem(runtime, model, role, env)` that runs `runtimeRoleProblem` and then `claudeBackendRoleProblem`,
  used by `HireDialog`, `HireSheet`, `assertRuntimeFitsRole`, `actions6.ts`, delegation and the runner. GWP-442 adds it.
- **X8. A gateway route without a token** (GWP-460 with GWP-441 and GWP-443). The route must accept a credential with
  no `authToken` (no auth header) and use the normalised base URL. Covered if GWP-460 lands first (8.1 #1).
- **X9. GWP-462's switch** must respect every refusal. Record dependencies on GWP-443 and GWP-444, or have the switch
  call the combined rule per agent and list the agents it left in place, with the guarantee text.

### 8.3 Cards to add (suggestions for the BA)

| Id | Title | Modules | What it changes | Acceptance | Depends on |
|---|---|---|---|---|---|
| R1 | Runner reports the guarantees it proved per runtime | runner (`runtimes.report`), shared (`RuntimeInfoSchema`), server (`sandboxGate`, `offer.ts`), web (pickers) | Each runtime report carries `guarantees: RoleGuarantee[]` from the start-time probes; the server and web pass it as `env` to the shared rule | A tester on Codex in its own sandbox is refused when hiring, not at its first shift; the server, web and runner give the same text for every cell of section 5 | GWP-441 to GWP-444 |
| R2 | macOS: Seatbelt profile for path-limited edit (and the tester's E2E scope) | runner (`box/macos-launch.ts`), docs | A `(deny default)` profile with write regexes for the scope (Seatbelt can match paths that do not exist yet) | Real launch on a Mac: writes outside the scope fail, inside succeed; Mac QA | GWP-441; already asked of the BA by d84119b7 |
| R3 | Docs: one role × runtime matrix | docs (RUNNER.md, USER-GUIDE.md, guide.html, ARCHITECTURE.md) | Replace the per-card rows with section 5's matrix, as built | No sentence says a role "always" or "only" runs on Claude Code unless it is still true | GWP-444 (or fold into GWP-444, recommended: 8.4) |

Not proposed:

- full power on other runtimes (9.1);
- a full agent loop in the direct-model runtime (9.4);
- the Gemini and Codex logins in a DevOps box (9.3).

Each needs an owner decision first.

### 8.4 Documentation gap

| File and line (at 6c6aafc4e) | Text today | Change |
|---|---|---|
| `docs/USER-GUIDE.md:2194` (the brief said 2173; it has moved) | "Agents and cards always run on Claude Code." | "Agents and cards run on Claude Code, Codex, the Gemini CLI or opencode, wherever the runner can enforce the role's guarantees (see *Other runtimes and model providers for agents*)." Owned by GWP-444, which lands last. |
| `docs/guide/guide.html:901` | the same sentence | the same change (the HTML guide mirrors the user guide) |
| `docs/USER-GUIDE.md:2197` | the CEO chat chip lists direct models as "Conversation only" | the CEO acts on direct models through its typed tools (GWP-444) |
| `docs/USER-GUIDE.md:2205` | Bedrock/Vertex/gateway: "except the DevOps engineer and the CEO, which need your own Claude login" | remove the exception (GWP-443, GWP-444); keep the gateway caution |
| `docs/USER-GUIDE.md:2206` | Gemini CLI and opencode "cannot take testers (browser), writers and architects (limited paths), DevOps or the CEO" | the matrix of section 5, with the Linux-only note |
| `docs/USER-GUIDE.md:1707` | CEO full power "is a real Claude Code session" | still true; add that on other runtimes owner turns run restricted |
| `docs/guide/guide.html:902, 905` | mirrors of 2197 and 2205 | as above |
| `docs/RUNNER.md:1876, 1881, 1896` | Codex parity rows and "Restrictions chosen ... the role stays on Claude Code" | per GWP-441 to GWP-444 |
| `docs/RUNNER.md:1928` | "every role Claude Code can take except DevOps and the CEO (they need the owner's own login)" | GWP-443, GWP-444 |
| `docs/RUNNER.md:1978-1980, 1992-1994` | parity table and "Roles each runtime may take" table | replace with section 5 (R3, or GWP-444) |
| `docs/RUNNER.md` "Browser roles (testers) and Unix sockets", "DevOps boxes", "CEO full power", "The CEO shift" | Claude-only wording | each card its own section |
| `docs/ARCHITECTURE.md:2925` | "Runtime-agnostic role check" | the new guarantee ids and the refusal contract |
| `docs/design/discovery-boardroom-registry.md:112` | the "Conversation only" deviation | mark it superseded by GWP-444 |

## 9. What cannot be enforced outside Claude Code today

1. **CEO full power** (G5): the Owner's own `~/.claude` plugins and skills, the settings deny floor, Claude Code's
   auto-mode classifier, the `--permission-prompt-tool` relay and transcript resume are Claude Code features. To carry
   it elsewhere, the runner would need:
   - the guard shell (GWP-443) as the deny floor;
   - a runner permission relay: the guard shell classifies a command as "ask", calls `aom` to raise the Desk question
     and waits;
   - a per-runtime resume.

   Even then the profile would not be "the Owner's own setup" on another CLI. Recommended: keep it Claude-only (owner
   question Q3).
2. **Codex in its own sandbox** (macOS, or `sandbox: native`): it has a full shell that cannot be limited to `aom`,
   globs fixed at start, blocked Unix sockets, and no box the runner controls. Needed: run Codex in a runner-built
   macOS box (the same work as a macOS harness for every CLI).
3. **The Gemini Google login and the Codex ChatGPT login inside a DevOps box.** The CLI needs its login inside the box,
   and a DevOps box forbids the nested hidden-file shim. Needed: a proxy route that holds the OAuth token outside and
   refreshes it there, as the Claude `login` credential does. Not designed yet. Until then such workstations park with
   "needs an API key for DevOps".
4. **The direct-model runtime for code roles.** It has no shell, edit tools or files, by design. Hosting the
   architect, writer, tester or DevOps there would mean writing a whole agent loop and sandbox in the runner. Local
   models already reach these roles through opencode (OpenAI-compatible) and Claude Code on a gateway
   (Anthropic-compatible), inside the runner's box.
5. **macOS for the harness runtimes in general** (Gemini CLI, opencode: Linux and WSL2 only), so G1 and G3 on these
   runtimes are Linux-only.
6. **Model quality is not a guarantee.** A local or non-Claude model behind a gateway may follow tool protocols less
   reliably. That is a warning (the existing gateway caution, GWP-461's context check), never a gate, and refusals
   must not imply it.

## 10. Open questions for the owner

- **Q1. CEO on direct-model: in GWP-444, or a card of its own?** GWP-444's committed design already includes it (typed
  `aom ceo` tools through the in-process `runAom`, for chats and wakes).

  *Recommendation:* keep it in GWP-444, and split it out only if GWP-444 reaches the rework limit (the standing order
  on more than 4 rework rounds).
- **Q2. Tester on macOS.** Decision d84119b7 refuses path-limited roles on macOS until a proven box exists. The tester
  also has a write scope (E2E globs).
  - (a) Apply the same rule: the tester is refused on Mac workstations until R2. This removes E2E testing on Macs.
  - (b) Keep today's Claude Code tester on macOS (Edit globs and the post-shift guard), labelled as such, until R2.
  - (c) Refuse only the harness runtimes on macOS (as today).

  *Recommendation:* (b). The tester's write scope protects only E2E folders against a test author, a smaller risk than
  product code. Refusing it on Macs is a large regression.
- **Q3. CEO full power stays Claude Code only** (section 9.1), with owner turns on other runtimes degraded to
  restricted and order turns refused. *Recommendation:* yes.
- **Q4. DevOps on a CLI whose only sign-in is a vendor login** (Gemini Google login, Codex ChatGPT login): park with
  "needs an API key for DevOps on this computer" (GWP-443's design), or add a card for proxy-held OAuth routes.
  *Recommendation:* park now, and put the card on the backlog.
- **Q5. Refusal wording contract** (section 7): no product names and no "use X" advice in any role refusal, with the
  runtime shown by the UI instead. This changes the texts of GWP-443's and GWP-444's committed designs.
  *Recommendation:* adopt it as a standing rule for these cards.
- **Q6. Cards R1 to R3** (section 8.3): add them to the backlog, R3 folded into GWP-444. *Recommendation:* yes.
