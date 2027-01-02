# GWP-443: DevOps on every runtime and backend (design)

Status: design for build. Repository: GuildwiseHQ (apps/runner, apps/server, packages/shared, apps/web docs, docs).
Group: runtime-sandbox (build after GWP-441 and GWP-442 in the group order; all three touch `packages/shared/src/models/runtimes.ts` and the box code).

## 1. The question

Can the DevOps engineer run on every runtime (Claude Code, opencode, Gemini CLI, Codex) and every Claude Code backend
(Claude subscription, gateway including a local model, Bedrock, Vertex)? It can if its three guarantees (approval ceiling,
worktree protection, grant folders) are held by the runner and its box rather than by Claude Code settings, hooks or the
owner's own Claude login. Which checks can then be relaxed? What does each runtime and backend still lack, and what must
any remaining refusal say?

### About the investigation this card follows

No report of a separate "DevOps on every runtime" investigation exists in `docs/investigations/`, in the project vault
(`projects/gwp/docs`) or in the ledger. The only investigation in the group is GWP-449, which is still queued. Section 2
of this report therefore records the enforcement-location findings that the card expects from that investigation, so
the builder has them. If GWP-449 later decides an enforcement point differently, its decision wins for that point.

## 2. Findings: where the guarantees are enforced today

### 2.1 DevOps request shifts and chat turns are already in a runner-built box (quiet approvals)

`docs/RUNNER.md` "DevOps boxes (quiet approvals)", `apps/runner/src/policy/devops-route.ts`, and
`ClaudeCodeAdapter.startBoxedSession` (`apps/runner/src/adapters/claude-code.ts` around lines 1795-2185):

- **The inner box** is the default for every DevOps request shift and every DevOps chat turn. It is built by the runner
  with bubblewrap: `--unshare-all`, `--disable-userns`, `--cap-drop ALL`, `--unshare-net` behind the egress proxy, an
  empty root that is remounted read-only last. Only the request folder, the box config dir and tmp are writable, plus
  the "Always" grant folders bound by a checked fd. The project clones are read-only. Card worktrees are not mounted at
  all. There is no Docker, no AI login and no guard hook. Anything more needs `aom devops-outside`, which ends the
  session; the runner then holds the same job as one `devops.task`.
- **The outer box** runs only after a local yes (passkey or owner approval) for exactly that job (R2), or for its resume
  within the C2 rule. It adds the once and Always write grants (fd binds, `recordGrantFolder` first), the toolchain
  write, Docker only through the gatekeeper (`box/docker-proxy.ts`), the project's git remotes and deploy targets on the
  egress, and `~/.ssh` and `~/.gitconfig` read-only. Card worktrees are bound **read-only** (`boxSandbox`, `outer.cardWorktrees`).
- **The model proxy** (`box/launch.ts modelProxyPlan`, `sandbox/egress-proxy.ts` routes): the box gets a per-session
  bearer, never a credential. The proxy adds the API key, OAuth token or login token outside the box.
- **The card fence** (`devops/card-fence.ts`, supervisor `s.cardFence`, about line 3536) snapshots every card worktree at
  the start of every DevOps shift. Anything changed there is refused and reverted. This happens in the supervisor and
  does not depend on the runtime.
- **The local ceiling** (`policy.json ceiling`: Docker, extra folders, test-container internet) is applied by
  `runner.ts narrowShift` and the `devops.ceiling:*` steps before routing. This is runner code and does not depend on
  the runtime.

### 2.2 What is Claude-specific

| Piece | Where | Claude-only because |
|---|---|---|
| Box launch (plan, grants, Docker gate, toolchain write, egress, model route) | `ClaudeCodeAdapter.startBoxedSession`, `openGrants`, `grantAvoid`, `grantExtraDeny`, `openToolchainWrite`, `spellings` | private methods of the Claude adapter |
| `boxMissing()` (the box can start here) | `ClaudeCodeAdapter.boxMissing` | other adapters do not implement it; `runner.ts boxMissing(msg)` answers "the X runtime has no safety box" |
| Outer-box command guard (refuses commands that leave the workstation without an approved command, plus the T2/T9/T10 rules) | `devopsGuard`/`guardConfigFor` + a Claude Code PreToolUse hook (`aom devops-guard`) | a Claude Code settings hook. The code calls it "defence in depth" in the outer box, because the mount plan is the boundary |
| Model route | `modelProxyPlan` for a Claude subscription credential only | no gateway, Bedrock or Vertex credential kind |
| Backend sessions | `startShiftSession`: `if (input.boxRequestId && isDevops && !bk) startBoxedSession` | a backend DevOps session would go **unboxed** (it is refused earlier by `backendRoleProblem`) |
| Read-only scan | Claude Code's own sandbox settings (`assertScanSandbox`) | Claude sandbox settings |
| Release prep (`kind: release_prep`, route `asBefore`) | unboxed Claude session with the guard hook | hook |

### 2.3 Which guarantee holds where (Linux)

| Guarantee | Inner box | Outer box | Depends on Claude Code? |
|---|---|---|---|
| Approval ceiling | Held by the box: nothing above the ceiling exists in it. `aom devops-outside` (runner IPC) leads to a held `devops.task` and a local yes, and only that job runs in the outer box | The job is the approved one; Docker and folders are narrowed to the ceiling. **Per command**, commands that leave the workstation (`ssh` to a deploy target, which is reachable from the outer box with `~/.ssh` bound) are refused without an approved command **only by the hook** | Inner: no. Outer per-command: yes (the hook) |
| Worktree protection | Not mounted; clones read-only; card fence | Bound read-only; clones read-only; ref fence (`fdFence`) for clones inside writable grants; card fence | No |
| Grant folders | Always folders by checked fd; root read-only | Once and Always by checked fd, `recordGrantFolder` before the bind; root read-only | No (the launch code is in the Claude adapter, the mechanism is not) |

**Conclusion (the enforcement decision):** the three guarantees are held by the runner-built box, the runner's routing
and hold (`routeDevopsShift`, `narrowShift`, `approved-requests`, `devops-outside`, `devops-approval` judged in the
supervisor against `session.guardConfig`), the Docker gatekeeper, the egress proxy, the fd grant binds with the grant
record, and the post-shift card fence. None of this needs Claude Code. Two things are missing for other runtimes:
(1) the box launch must be usable by every adapter; (2) the outer box's per-command check of commands that leave the
workstation needs a runner-owned enforcement point that a runtime cannot ignore. That point is the **guard shell**
(section 4.3): the runner binds it read-only over the box's `bash`. On Claude Code the hook stays exactly as it is.

### 2.4 The runtimes and backends

| Runtime / backend | Platforms | Model traffic in a box | Verdict |
|---|---|---|---|
| Claude Code, subscription | Linux/WSL2 (bwrap), macOS (Seatbelt box) | `modelProxyPlan` (as today) | unchanged |
| Claude Code, gateway (including a local model) | as above | new route: upstream = the gateway's `baseUrl`, the gateway token added outside. A local gateway is allowed as a private upstream when the credential is the workstation's own (same rule as opencode's `openai-compatible`) | allow |
| Claude Code, Bedrock | as above | new route: `ANTHROPIC_BEDROCK_BASE_URL` points at the proxy with `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`. The proxy adds `Authorization: Bearer` (Bedrock API key) or signs SigV4 (access keys; `storage/s3-sign.ts signV4`) | allow |
| Claude Code, Vertex | as above | new route: `ANTHROPIC_VERTEX_BASE_URL` points at the proxy with `CLAUDE_CODE_SKIP_VERTEX_AUTH=1`. The proxy adds a Google access token minted outside from the service account (`direct/google-sa.ts`) | allow |
| opencode | Linux only (`detectOpencode`) | already through egress routes, keys never in the sandbox (`opencodeRoute`); a local model through `openai-compatible` | allow (box + guard shell) |
| Gemini CLI | Linux only | API key through a route; the CLI's own Google login cannot enter a box (it needs the nested hidden-file shim, which a DevOps box forbids) | allow with an API key; a login only: box missing "needs a Gemini API key for DevOps on this computer" (a workstation park, as Claude's `NEEDS_API_KEY`) |
| Codex | Linux/WSL2 runner harness; macOS uses its own sandbox | API key through a route; a ChatGPT login only, as Gemini | allow in the harness; **refused** where it runs in its own sandbox (`env.harness === false`) |

## 3. Options compared

| | A. Refuse DevOps where the hook is missing (only relax the backends) | B. Every adapter launches the same runner box; outer-box per-command check by a runner guard shell (**recommended**) | C. Every adapter launches the same box; drop the per-command check in the outer box for non-Claude runtimes |
|---|---|---|---|
| Meets the ACs | No (opencode is still refused) | Yes | Not the approval ceiling: `ssh` to a deploy target would run in an approved outer box without per-command approval |
| Depends on runtime settings | No | No: the shell shim and its config are runner files, read-only in the box | No |
| Claude subscription regression | None | None if Claude keeps its own orchestration and only calls the extracted helpers | None |
| Cost | small | large (several modules) | medium |

Option D, putting the backend credential into the box environment (as unboxed backend sessions do today), was rejected.
It breaks the box rule "no AI login in a box" (S10). A shell in the box could read the claude process's
`/proc/<pid>/environ` and send an organisation's Bedrock or Vertex key to a host the outer box can reach.

## 4. Design (option B)

### 4.1 Role checks (packages/shared)

`packages/shared/src/models/runtimes.ts`:

```ts
/** The three DevOps guarantees, by the words the refusals use. */
export const DEVOPS_GUARANTEES = {
  approval: 'approval ceiling',
  worktrees: 'worktree protection',
  grants: 'grant folders',
} as const;
export type DevopsGuarantee = keyof typeof DEVOPS_GUARANTEES;

/** Roles that never run on another CLI harness whatever their permissions (the CEO's full-power profile is Claude Code's). */
export const HARNESS_REFUSED_ROLES: readonly string[] = ['ceo']; // 'devops' removed; GWP-444 owns the CEO

export interface RuntimeGuarantees {
  // ...existing fields
  /** The runner's DevOps safety box can run this CLI (inner and outer box, model through the proxy, guard shell). */
  devopsBox: boolean;
  /** The box exists only where the session runs in the runner's harness sandbox (Codex: not on macOS). */
  devopsBoxNeedsHarness?: boolean;
}
// codex: devopsBox: true, devopsBoxNeedsHarness: true; gemini: devopsBox: true; opencode: devopsBox: true

export function devopsGuaranteeProblem(missing: DevopsGuarantee[], why: string): string {
  return `DevOps needs its ${missing.map((m) => DEVOPS_GUARANTEES[m]).join(', ')}, which cannot be held here: ${why}`;
}

export function runtimeRoleProblem(runtime, role, env = {}) {
  const g = RUNTIME_GUARANTEES[runtime];
  if (!g) return null;
  if (role.isDevops || role.roleKey === 'devops') {
    if (!g.devopsBox)
      return devopsGuaranteeProblem(['approval', 'worktrees', 'grants'], `the runner's safety box cannot run ${g.short}: use Claude Code`);
    if (g.devopsBoxNeedsHarness && env.harness === false)
      return devopsGuaranteeProblem(['worktrees', 'grants'], `${g.short} runs in its own sandbox on this workstation, not the runner's safety box: use Claude Code`);
    return null; // DevOps does not go through the permission checks below: the box fixes its tools
  }
  if (HARNESS_REFUSED_ROLES.includes(role.roleKey)) return /* CEO text as today */;
  // ...the existing permission checks, unchanged (GWP-441/442 change them)
}

export function claudeBackendRoleProblem(model, role) {
  if (splitBackendModel(model) === null) return null;
  if (role.isDevops || role.roleKey === 'devops') return null; // the box's model route carries the backend credential
  if (HARNESS_REFUSED_ROLES.includes(role.roleKey)) return /* CEO text as today */;
  return null;
}
```

- The DevOps branch returns **before** the permission checks on purpose. The box fixes DevOps's tools (`read`, `edit`,
  `shell`, no web, no browser), so GWP-441 and GWP-442 can change the generic checks without touching DevOps.
- `codex.ts`: `CODEX_REFUSED_ROLES` follows `HARNESS_REFUSED_ROLES` (now `['ceo']`). `codexRoleProblem` keeps its
  strict default `{ harness: false }`, so a Codex caller that does not know where it runs refuses DevOps with the
  "own sandbox" text. The runner adapter passes the real value.
- `apps/runner/src/adapters/claude-backend.ts backendRoleProblem`: make it a thin wrapper over the shared
  `claudeBackendRoleProblem(agent.model, agent)`, one rule, so DevOps passes and the CEO keeps today's text. Its message
  no longer mentions "the owner's own Claude login" for DevOps.
- The server and web need no logic change. `assertRuntimeFitsRole`, `sandboxGate`, `patchAgent`,
  `delegate-grants assertGrantModel`, `ceo/actions6.ts`, `DelegateRunner.run`, `HireDialog` and `HireSheet` all call
  the shared functions. Update their doc comments ("the roles that work with the owner's own login" now means the CEO
  only). `sessions/offer.ts runtimeProblem` does not call these functions: the builder checks it for a hard-coded
  DevOps-on-Claude rule and aligns it if there is one.

### 4.2 A runtime-neutral DevOps box launcher (apps/runner)

New module **`apps/runner/src/box/devops-launch.ts`**. Move these out of `ClaudeCodeAdapter` without changing what
they do (pure moves; Claude Code calls them from the new place):

- `guardConfigFor` → `devopsGuardConfig(paths, realHome, guard, kind, sandbox, dockerRoute, toolchainWrite, grants)`
- `openGrants` → `openBoxGrants(paths, input, cfg, ctx, alwaysPaths)` (keeps `recordGrantFolder` before the bind,
  `MAX_GRANTS`, nesting, refusals)
- `grantAvoid`, `grantExtraDeny`, `openToolchainWrite`, `spellings`, `grantLines`, `writeGuardFile` (the part of
  `devopsGuard` that writes `devops-guard.json`)
- the probe sequence of `boxMissing()` (bwrap 0.8+, harness sandbox, `probeDevopsBox`) as `devopsBoxProbe(platform, pathVar)`

Then add **`launchDevopsBox(rt: BoxedRuntime, input: ShiftStartInput | ChatStartInput, deps)`**. It is the
orchestration of `startBoxedSession` (Linux) without the Claude parts: level (inner when `devopsBox`, else outer), config
dir, guard dir and launch dir, the toolchain writer, grants, the Docker gatekeeper, the box plan (`boxSandbox`), egress
(`extraHosts`, `outerEgress`, `impliedHosts` only when the toolchain write was opened), `launchInHarnessSandbox`,
`holdWriters`, the `onExit` cleanup, and the session decoration `{ guardConfig, grantContext, grantFolders }`. The
supervisor uses that decoration at lines ~6830, 6913 and 7038 for the `devops-approval` judgement, so it must be set for
every runtime.

```ts
export interface BoxedRuntime {
  id: string;                                  // 'opencode' | 'gemini' | 'codex'
  bin(): { path: string; real: string };       // checked like ClaudeCodeAdapter.boxedBin (lookupBin + forbiddenRoots)
  installDirs(binReal: string): string[];      // read-only binds of the CLI install (opencodeInstallDirs, ...)
  /** Routes that carry the model calls; no credential ever enters the box. Null + reason: box missing. */
  modelRoutes(input): { routes: EgressRoute[]; usage?: () => Usage } | { missing: string };
  /** Writes the CLI's config inside configDir/home (XDG folders) and returns how to start it. */
  command(input, o: { level: BoxLevel; configDir: string; boxHome: string; instructions: string }): { args: string[]; env: Record<string,string>; stdin?: string };
  parser(input): { parseLine; usage; contextTokens; resultError; authFailure; usageLimitText? };
  /** Absolute paths the CLI starts its shell by (for the guard shell, outer box). */
  shellPaths: string[];                        // e.g. ['/bin/bash', '/usr/bin/bash']
}
```

- `boxSandbox` keeps its input, with `claudeBin` renamed to `cliBin` (one call site; the "checked absolute path" rule
  is unchanged). The plan stays the same for every runtime: no Claude Code settings file is needed or written for a
  non-Claude box.
- **Claude Code keeps its own `startBoxedSession`.** It only switches to the extracted helpers. This is the regression
  guard for AC8: the argv, env and settings of a Claude subscription box must be byte-identical (see 4.8 T9).
  Converging Claude onto `launchDevopsBox` is a later clean-up, not part of this card.

Each harness adapter (`opencode.ts`, `gemini.ts`, `codex.ts`):

- `boxMissing(agent?)`: `devopsBoxProbe(...)`. Then, for Codex, `sandboxKind() !== 'harness'` gives "Codex runs in its
  own sandbox on this computer, not the runner's safety box". Then the model route: no credential the proxy can carry
  gives "needs a <provider> API key for DevOps on this computer (the safety box never holds a login)".
- `start(input)`: replace today's blanket refusal (`if (input.devopsGuard || input.kind === 'devops' || input.kind === 'ceo') throw`) with:
  - `input.agent.isDevops && (input.boxRequestId || input.devopsBox)` → `launchDevopsBox(this.boxed, input, ...)`;
  - a read-only scan (`devopsGuard.readOnlyScan`) → the **inner** box (read-only clones; at least as strict as the Claude scan sandbox);
  - `kind === 'release_prep'` → refuse with `devopsGuaranteeProblem(['approval'], 'release prep runs outside the safety box under Claude Code\'s command guard: use Claude Code for the DevOps engineer that prepares releases')`
    (it stays a remaining refusal; see 4.7 R4);
  - any other DevOps shift without a box (no `boxRequestId`) → refuse, naming the three guarantees. Never run DevOps
    unboxed on these runtimes;
  - the CEO: unchanged (GWP-444).
- `startChat`: `input.devopsBox === true` → `launchDevopsBox` (inner). An unboxed DevOps chat stays refused with the
  guarantee text.
- In the box, the CLI's own permission layer is opened, not trusted. The box is the boundary, as Claude's `boxWorkDirs`
  is. opencode: `bash: {'*': 'allow'}` (the role's denied prefixes stay), `edit: 'allow'`, `external_directory: 'allow'`
  (otherwise a write to a grant folder outside the cwd is refused by opencode itself), `webfetch`, `websearch` and
  `codesearch` `deny`. Gemini and Codex get the same in their own syntax. This loosens nothing: the mount plan, the
  egress and the guard shell decide.
- `runner.ts` needs no routing change. `boxBroken(msg)` is true for any adapter that implements `boxMissing` and returns
  a reason. So a box that cannot start on these runtimes is **refused and parked** (`devops_blocked`, cause `box`),
  never held for an unboxed run. Keep that: add a unit test (4.8 T3).

### 4.3 The guard shell (outer box, non-Claude runtimes)

The approval ceiling's per-command part, for a runtime without Claude Code hooks:

- A runner-written shim `devops-guard-shell` (a bash script whose interpreter is the real bash, bound at
  `REAL_SHELL_IN_BOX`) is bound **read-only** over each path in `rt.shellPaths`, and `SHELL` is set to `/bin/bash`.
  Allow it in `harnessBwrapArgs`: today a DevOps box refuses any `shellOverride` ("starts no nested sandbox"). Add a
  `guardShell?: { shim; real; paths }` input that a DevOps box accepts. It binds only, with no nested sandbox.
- Behaviour: when it is called as `bash -c|-lc|-ic <command>`, it runs
  `"$REAL_SHELL_IN_BOX" -c 'exec aom devops-guard --shell-check'` with the command on stdin. The new verb mode
  classifies the command with `classifyCommand` and the read-only `AOM_DEVOPS_GUARD` file. That is the same code, the
  same file, the same audit (`devops-audit.jsonl` + `devops.audit`) and the same refusal text as the hook. Exit 0 means
  `exec "$REAL_SHELL_IN_BOX" "$@"`. Exit 2 means it prints the refusal on stderr and exits 126. Any other invocation
  (a script file, interactive) goes straight to the real shell, as the hook only sees Bash tool commands.
- Approved commands pass exactly as with the hook (`approvedCommands` in the same config). After a refusal the agent
  asks `aom devops-approval --command "<exact>"`. The runner holds it (passkey or owner) and the resume carries
  `devops.approval.commands`. Nothing in this flow or in `DevopsApprovalData` changes.
- Inner box: no guard shell, the same as Claude's inner box (no guard). The box is the ceiling there.
- Strength: the same as the hook ("a guardrail for an agent that follows its instructions"). The boundary remains the
  box plus the runner hold. The model process cannot change the shim or its config: both are read-only binds outside
  the writable set. Document this honestly in RUNNER.md.
- If a runtime starts its shell by a path the shim does not cover, the real-binary probe in the tests (4.8 T7) fails.
  In that case the outer box for that runtime is refused with
  `devopsGuaranteeProblem(['approval'], '<runtime> starts its shell where the runner cannot guard it')`. That is a
  remaining refusal, not a silent gap.

### 4.4 Claude Code on a backend, in the box

- `startShiftSession`: change `if (input.boxRequestId && input.agent.isDevops && !bk)` to drop `!bk`. A backend DevOps
  session goes into the box like a subscription one, and `startBoxedSession(input, account, bk)` picks the model route
  from `bk`. Same for `startChat` with `devopsBox`. The unboxed backend DevOps fallback (`dockerRoute: { kind: 'none' }`)
  goes away.
- `ModelCredential` (`box/launch.ts`) gets backend kinds. `modelProxyPlan` builds their routes. In every case the box
  gets only a per-session bearer, and the route's `allowPaths` is limited to the agent's own model.
  - `{ kind: 'gateway'; baseUrl; token?; authStyle; source }`: upstream `baseUrl` (keep its path prefix; `allowPaths` =
    base path + `/v1/messages` and `/v1/messages/count_tokens`), header `authorization: Bearer` or `x-api-key` per
    `authStyle`, `allowPrivateUpstream: source !== 'org'`, `orgSourced: source === 'org'` (a local model on this
    machine works; an organisation's private endpoint still needs a private-endpoint entry). The box env is
    `ANTHROPIC_BASE_URL` = route and `ANTHROPIC_AUTH_TOKEN` = bearer, plus the model pins and
    `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` from `backendProcessEnv`, **without** its credential keys. Keep
    `anthropicRequestFilter`. Check with a fake gateway that it passes what Claude Code sends when
    `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` is set.
  - `{ kind: 'bedrock'; region; bearerToken? | accessKeyId+secretAccessKey(+sessionToken); baseUrl? }`: upstream
    `https://bedrock-runtime.<region>.amazonaws.com` (or `baseUrl`). `allowPaths`: `/model/<id>/invoke`,
    `/model/<id>/invoke-with-response-stream` and `/model/<id>/count-tokens` for the agent's model id
    (URL-encoded as Claude Code sends it). Auth is the bearer header, or SigV4. For SigV4 add
    `signRequest?(method, url, headers, body: Buffer) => Record<string,string>` to `EgressRoute`, applied **after** the
    filter, over the exact bytes sent (`strictStringify(body)`). Use `storage/s3-sign.ts signV4` with service
    `bedrock`. The box env is `CLAUDE_CODE_USE_BEDROCK=1`, `ANTHROPIC_BEDROCK_BASE_URL` = route,
    `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`, `AWS_REGION` and the model pins. The bearer goes in a header the route checks
    (`x-api-key` or `authorization`); check which header Claude Code sends when auth is skipped, and if it sends none,
    add one with `ANTHROPIC_CUSTOM_HEADERS`. Bedrock bodies carry `anthropic_version` and no `model`: give the filter a
    Bedrock variant.
  - `{ kind: 'vertex'; region; projectId; serviceAccountJson }`: upstream `https://<region>-aiplatform.googleapis.com`
    (`aiplatform.googleapis.com` for `global`), `allowPaths` for
    `/v1/projects/<p>/locations/<r>/publishers/anthropic/models/<m>:rawPredict`, `:streamRawPredict` and count-tokens.
    The header is `authorization: Bearer <token>` through `dynamicHeaders`. The token is minted outside the box from
    the service account (`direct/google-sa.ts`, scope `https://www.googleapis.com/auth/cloud-platform`), cached, and
    refreshed asynchronously before expiry, because `dynamicHeaders` is synchronous; the first token is minted before
    the launch. No key file is written for a boxed session (`writeVertexKey` only for unboxed sessions). The box env is
    `CLAUDE_CODE_USE_VERTEX=1`, `ANTHROPIC_VERTEX_BASE_URL` = route, `CLAUDE_CODE_SKIP_VERTEX_AUTH=1`,
    `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID` and the model pins.
- `boxMissing()` becomes `boxMissing(agent?: { model; orgId?; account? })`. For a backend model the credential check is
  "the backend is set up here" (`providers.getBackend`), not `modelCredential()`. `runner.ts boxMissing(msg)` and
  `boxBroken(msg)` pass `msg.agent` (+ `orgId`, `account`), and so does `supervisor.ts` line ~2121.
- Usage: stamp it with `stampBackendUsage` from the proxy ledger (`ModelLedger`). A gateway model gives
  `gateway:<model>` and no cost, as today.

### 4.5 Data model and API

- No server schema, migration or event change. `DevopsApprovalData`, `DevOpsAccessSchema`, the ceiling values and the
  hold and passkey flow are unchanged.
- `packages/shared`: `DEVOPS_GUARANTEES`, `devopsGuaranteeProblem`, `RuntimeGuarantees.devopsBox`/`devopsBoxNeedsHarness`;
  `HARNESS_REFUSED_ROLES = ['ceo']`.
- Runner internal: `RuntimeAdapter.boxMissing(agent?)`, the `EgressRoute.signRequest`, the new `ModelCredential` kinds
  and the guard-shell input of the harness sandbox.

### 4.6 Docs

- `docs/RUNNER.md`: "DevOps boxes (quiet approvals)" (every runtime; the guard shell; backend routes), "Sandbox parity
  of the other runtimes" (the DevOps row), "Claude Code on Bedrock, Vertex AI or a gateway" (DevOps is allowed; no
  credential in the box), "Threat model" (the guard shell is a guardrail, like the hook). Mark "DevOps shifts are
  unsandboxed (before quiet approvals)" as history, if the builder confirms that only release prep still runs unboxed.
- `apps/web/src/help/articles/devops-and-hygiene.md`: DevOps runs on any runtime and backend, how the three guarantees
  are held, and the remaining refusals (Codex in its own sandbox; release prep on a non-Claude runtime; a login-only
  Gemini or Codex parks until an API key is added).
- What's new: an entry in `apps/web/src/whats-new/entries.ts` (and `help/articles/whats-new.md` if entries are mirrored
  there; follow the existing pattern).

### 4.7 Risks

- **R1 Claude regression (AC8).** Pure moves only, and the Claude orchestration is kept. Pin it with T9.
- **R2 Guard-shell coverage.** A CLI might start its shell by `/bin/sh` or through `$SHELL`. T7 probes every real binary
  that is installed. A miss leads to the "approval ceiling" refusal for that runtime's outer box, never a silent pass.
  Do not shim `/bin/sh` by default: build scripts use it, and the hook never saw them either.
- **R3 Backend routes are the largest new code** (SigV4, Vertex tokens, a Bedrock body filter). Order: gateway first (it
  is the e2e target), then Bedrock, then Vertex. Each has a known-answer or fake-upstream test.
- **R4 Release prep.** It is a DevOps-agent shift that is not boxed (the hook guard, GWP-223). On a non-Claude runtime it
  is refused at start with the approval-ceiling text. The builder checks `apps/server/src/release/docs-prep-tasks.ts`
  `PREP_TASK_KINDS` to see whether any prep task goes to the DevOps engineer. If one does, keep the refusal, document it,
  and file a backlog suggestion: "box the release-prep shift".
- **R5 Overlap with GWP-441/442/444.** All of them edit `runtimes.ts` and `harness-sandbox.ts`. The DevOps branch returns
  before the generic checks, and the CEO is left to GWP-444, so a rebase conflict is textual only.
- **R6 macOS.** opencode and Gemini are Linux-only. Codex on macOS is refused (its own sandbox). Claude Code on macOS
  keeps its Seatbelt box (unchanged, Mac QA as before). Backend routes on macOS go through the same `modelProxyPlan`
  in `startMacBoxedSession`; apply the same `!bk` change there.
- **R7 E2E on devbox (AC3)** needs host steps that a sandboxed shift cannot do: opencode installed and registered, a
  gateway in front of a local model (for example LiteLLM in front of Ollama) entered as the workstation's gateway
  backend, the DevOps grant (`guildwise-runner devops grant`), and bubblewrap 0.8 or later. The tester or owner runs it
  on devbox and records the evidence on the card.

### 4.8 Tests (unit first; the real-bwrap ones skip without bubblewrap, like `devops-box-real.test.ts`)

- **T1 shared** (`packages/shared/test/harness-runtimes.test.ts`, `codex-runtime.test.ts`): DevOps → null on opencode,
  Gemini, Codex (harness true or unknown). Codex with harness false → the text names "worktree protection" and "grant
  folders". `claudeBackendRoleProblem('bedrock:…'|'vertex:…'|'gateway:…', devops)` → null. The CEO is unchanged on
  everything. Every DevOps refusal text contains one of `DEVOPS_GUARANTEES`, and none says "full workstation access".
- **T2 runner `backendRoleProblem`**: delegates; DevOps null; the CEO as before.
- **T3 routing** (`policy/devops-route` tests): for a non-Claude adapter that has `boxMissing`, a box that cannot start
  gives `refuse` with `blocked.cause === 'box'`, never `hold` or `outside` unboxed.
- **T4 ceiling** (`devops-ceiling-steps.test.ts`): parametrise over `agent.runtime` ∈ {claude-code, claude-code with a
  gateway model, opencode, gemini, codex}. The same `devops.ceiling:*` steps are raised and the same narrowing applies.
- **T5 launcher plan** (`devops-launch.test.ts`, pure): for opencode inner and outer, the card worktrees are absent
  (inner) or read-only (outer), Always and once grants are fd binds with `recordGrantFolder` called before them, the
  root is `--remount-ro`, no Claude settings file is written into the config dir, the guard shell is bound only in the
  outer box, and the session carries `guardConfig`, `grantContext` and `grantFolders`.
- **T6 guard-shell verb**: `aom devops-guard --shell-check`: `ssh host` without approval is refused with the hook's
  text; with an approved command it is allowed; a write into a card worktree is refused; a write into a grant folder
  is allowed; each case writes one audit line.
- **T7 guard matrix, real bwrap**, per runtime with a fake CLI binary that runs the commands it is given through the
  same shell path as the real CLI: (1) above-ceiling `ssh` in the outer box is refused and not run; (2) `touch` in a
  card worktree fails (EROFS) and the card fence finds nothing to revert; (3) a write outside the grants fails (EROFS);
  (4) a write inside a grant succeeds and the folder is in `devops-grant-folders.json`. Plus, when the real binary is
  installed (pattern of `opencode-real.test.ts`), a probe that its shell tool really runs the shim.
- **T8 model routes**: a gateway to a fake upstream on localhost (bearer swapped, path allowlist, private upstream only
  for the workstation's own credential); a Bedrock SigV4 known-answer test and a bearer test; Vertex with a fake token
  endpoint (header injected, refresh before expiry, no key file written).
- **T9 Claude regression**: for a subscription DevOps agent, the argv, env (credentials masked), settings and guard file
  of the inner and outer box are byte-identical to before (snapshot taken on the base commit first). The existing
  `devops-box-runner-built`, `claude-guard`, `devops-guard*`, `devops-card-fence*` and `grant-record` tests pass unchanged.
- **T10 server**: the agents command tests hire and patch DevOps on opencode, and on Claude Code with `gateway:…`,
  `bedrock:…` and `vertex:…` models, through `assertRuntimeFitsRole` and `sandboxGate`; `delegate-grants` accepts them;
  the CEO is still refused.
- Integration and E2E (tester): AC3 on devbox (R7).

## 5. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 opencode hire accepted (dialog, server, adapter) | 4.1 (shared rule used by HireDialog, HireSheet, server), 4.2 (`OpencodeAdapter.start` boxes instead of refusing); T1, T10 |
| 2 gateway with a local model, Bedrock, Vertex accepted | 4.1 `claudeBackendRoleProblem` and `backendRoleProblem`; 4.4 boxed backend routes; T1, T2, T8, T10 |
| 3 e2e on devbox (opencode, gateway with a local model) | 4.2 + 4.4; manual on devbox (R7), evidence on the card |
| 4 above the ceiling held, decided by the runner | inner box + `devops-outside` hold (2.1), `narrowShift` and ceiling steps (T4), the guard shell in the outer box (4.3, T6, T7) |
| 5 card worktree and protected paths blocked by the box | mount plan (absent or read-only, ref fence), card fence; T5, T7 |
| 6 outside the grants blocked, inside recorded | fd grants + `recordGrantFolder` in the shared launcher; T5, T7 |
| 7 remaining refusals name a guarantee | `devopsGuaranteeProblem` for Codex in its own sandbox, release prep, unboxed shifts and an uncovered shell; T1 |
| 8 Claude subscription unchanged | Claude keeps its orchestration, pure moves; T9 |
| 9 docs, help, what's new | 4.6 |

## 6. Recommendation

Build option B in this order:

1. The shared rule (4.1) with its tests.
2. Extract the helpers from the Claude adapter (pure moves) and run T9.
3. `launchDevopsBox` and the opencode adapter.
4. The guard shell.
5. Gemini and Codex.
6. Claude backends in the box: gateway, then Bedrock, then Vertex. Gateway: done (GWP-443). Bedrock: done (GWP-521).
   Vertex: done (GWP-522): route `/vertex`, the access token minted per boxed session from the service account in runner
   memory and refreshed on demand 5 minutes before it expires (an upstream 401 drops it), `dynamicHeaders` may be async (a
   mint failure is a 502 naming the reason, never the credential), no key file for a boxed session. With GWP-519, GWP-520,
   GWP-521 and GWP-522 every GWP-443 follow-up is covered.
7. Docs.

The change is large: several modules, more than 200 lines, and the security-relevant box code.
