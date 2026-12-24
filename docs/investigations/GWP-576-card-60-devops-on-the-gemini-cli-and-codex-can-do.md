# GWP-576: DevOps on the Gemini CLI and Codex does the same work as on Claude Code (design)

Status: design for build, revised on 2026-12-24 after GWP-565 and GWP-566 landed (section 10 lists what changed).
Repository: GuildwiseHQ (apps/runner, packages/shared, apps/server tests, docs, apps/web help).
Group: opencode-devops (after GWP-565 and GWP-566). Design base: `development` at `5c516527d` (GWP-509 merged); checked
again at `ed70feb9b` (GWP-565 and GWP-566 merged).
Designs followed: GWP-509 (the harness launcher), GWP-518/519 (guard shell, outer box), GWP-563 (scan in the inner box),
GWP-564 (audited model route), GWP-565 (Docker gatekeeper and tool-folder write), GWP-566 (boxed release prep).

## 1. The question

Gemini and Codex DevOps sessions run in the runner's box since GWP-509, but they lag behind opencode, which since then got
read-only scans in the inner box (GWP-563), the audited model route (GWP-564), Docker plus the tool-folder write (GWP-565)
and boxed release prep (GWP-566). Codex outer work is refused until a real-binary proof shows that every command goes
through the guard shell. The card asks for the same work and the same guarantees as Claude Code, reusing the opencode
code paths instead of building new ones. Anything that still differs must be refused with a specific reason and listed in
the docs.

## 2. Findings

### 2.1 There are two DevOps launchers today, and only one of them has the newer features

Checked at `ed70feb9b`:

| Feature | opencode `OpencodeAdapter.startBoxed` (opencode.ts 976-1400) | Gemini/Codex `launchHarnessDevopsBox` (box/harness-devops-box.ts 139-) |
|---|---|---|
| Inner box, outer box, guard file, guard shell, fd grants (GWP-509/518/519) | yes | yes (a copy of the same steps) |
| Read-only scan in the inner box with the guard shell (GWP-563) | yes (`scan` backstop 987-1002, scan guard 1210-1229; no extra hosts) | **no**: `harnessDevopsWork` returns `scan` and the shared rule refuses it, because `RUNTIME_GUARANTEES.gemini/codex` have no `devopsScanInBox` |
| Audited model route: `modelProxyPlan` with the `provider` kind, `providerRequestFilter`, `ModelLedger` fed by `boxAudit` (GWP-564) | yes (1018-1042) | **no**: a plain key route (`/gemini` with `x-goog-api-key`, `/openai` with a bearer header), no request filter, no ledger, no per-session bearer; `boxAudit` from the supervisor is ignored |
| Docker gatekeeper, tool-folder write (GWP-565, landed) | yes: `openOuterToolchainWrite` (1130-1143), `devopsGuardConfig` with `dockerRoute {kind:'outer', docker: !!dockerGate}` and `toolchainWrite` (1145-1159), tool fds after the grants (1194-1196), `startBoxDockerGate` (1231-1235), the gate folder read-only (1239). The helpers live in `box/devops-launch.ts` (476, 532). opencode has no `outerBoxLacks` any more | **no**: `harnessOuterLacks` refuses both (backstop 157-162), and `GeminiAdapter.outerBoxLacks` / `CodexAdapter.outerBoxLacks` (gemini.ts 946, codex.ts 1110) make the supervisor and runner leave them out |
| Boxed release prep (GWP-566, landed) | yes: the prep branch (985-1007 backstop with `releasePrepBoxProblem`, 1086 `outer.releasePrep`, 1078 the clone read-only, 1162-1164 no grants with `PREP_WRITE_TEXT`, no tool write 1131), guard `noPush` through `devopsGuardConfig` | **no**: a GWP-566 backstop (145-156) refuses every prep with `devopsPrepUnavailable` |

So the card's rule "reuse the opencode code paths, do not build parallel ones" cannot be met by adding a second copy of
each feature to `launchHarnessDevopsBox`. GWP-509 already listed the fix as its follow-up: "Move opencode's `startBoxed`
onto `launchHarnessDevopsBox` after GWP-565/566".

### 2.2 RUNNER.md says more than the code does

`docs/RUNNER.md` (section "DevOps on every runtime and backend") says the Gemini and Codex boxes use "the same plan ... as
opencode's". They do not use the audited model route (2.1). The model-proxy bullet names only opencode, which is correct,
but the Gemini/Codex bullet implies the rest. The USER-GUIDE paragraph and the role table say scans and release prep "stay
on Claude Code" (since GWP-566: Claude Code and opencode) and Codex outer is refused, which is true today and must follow
the result of this card.

### 2.3 Scan and prep routing are already generic

The runner and the supervisor route a scan into the inner box when `devopsScanInBox(runtime)` is true (runner.ts 5082,
supervisor.ts 2408/2424/2969/3233/4197, `policy/devops-route.ts` 146). Since GWP-566 they route a release prep into its
narrowed outer box when `prepInBox` is true (runner.ts 5083: `claude-code || devopsPrepInBox(runtime)`,
devops-route.ts 128), and the supervisor then builds the prep worktree and sends `releasePrepBox` for any DevOps runtime
(supervisor.ts 2477-2487, 3304-3307). Setting the two shared flags for Gemini and Codex and having the launcher carry the
scan and prep branches is all that scans and prep need. Codex scans and prep still need the guard shell (2.6).

### 2.4 The audited route already speaks both wire formats

- `providerProxyPlan` (box/launch.ts): `openai` gives prefix `/openai`, path `/v1/responses`, dialect
  `openai-responses`; `google` gives prefix `/google`, the session model's `:streamGenerateContent` and `:generateContent`,
  `?alt=sse`, dialect `gemini`. The key is added outside, and the box presents a per-session bearer. The proxy accepts the
  bearer as `authorization: Bearer`, `x-api-key` or `x-goog-api-key` (egress-proxy.ts; GWP-570 added
  `egress-goog-bearer.test.ts` for the Gemini form).
- Gemini CLI with an API key sends `x-goog-api-key: $GEMINI_API_KEY` to `$GOOGLE_GEMINI_BASE_URL`. Codex sends
  `authorization: Bearer $CODEX_API_KEY` to `openai_base_url`. In the DevOps box both are stand-ins today. With the plan
  they become the plan's bearer and the plan's prefix.
- `ModelLedger` has the `gemini` and `openai-responses` dialects. It records a shell call as `proxy:requested <id>` only for
  tool names in `shellTools`, and it reads the command only from a string `command` argument.

### 2.5 What the filter refuses, and why Codex is the hard case

`PROVIDER_NEVER.toolType` refuses the tool types `local_shell`, `custom` and `apply_patch`, and `partType` refuses the
`local_shell_call` item (model-filter.ts). The Responses lists come from opencode's AI SDK (`PROVIDER_LISTS`). Codex
0.163/0.164 sends other things:

- `codex-harness-real.test.ts` drives Codex through a `custom_tool_call` named `exec` (its JavaScript "code mode" tool).
- Ledger 2f9dc1b0/aa1498fc (GWP-571, devbox, 0.163.0 and 0.180.0): "its request has no top-level tools list. Tools are
  under `input[].type "additional_tools"`, and nested tools ... are called from JavaScript through the custom tool `exec`".

On the audited route as it is, a Codex request in that shape is refused (unknown input item `additional_tools`, tool type
`custom`). Code mode also hides the single commands from the proxy: the model sends one script, and Codex runs several shell
commands locally with no model round trip in between. The ledger would see only the script. Adding `custom` and
`additional_tools` to the lists would loosen a filter limit, which the card forbids. Codex therefore has to run in a
mode that uses plain function tools (2.6 and section 4.4), or DevOps on Codex is refused.

### 2.6 How each CLI reaches a shell (what the guard shell can see)

- The guard shell covers `/usr/bin/bash` and `/bin/bash` only (`guardShellPaths`, harness-sandbox.ts). `/bin/sh`
  (dash), `env`, `python3` and other programs started by argv are **not** covered.
- Gemini always runs `bash -c <script>` (GWP-509 2.3) and the guard unwraps its background-pid wrapper. It is covered, and
  the coverage is already proven (`guard-shell*.test.ts`, `devops-guard-shell.test.ts` per runtime form, `gemini-real`).
- Codex: GWP-509 found that it runs commands through the runner user's login shell (`codexShellCoverage` checks that shell)
  **and** that some tools take an argv (`shell` with `command: [...]`). A model-chosen argv such as
  `["/bin/sh","-c","..."]` or `["env","sh","-c","..."]` is exec'd without bash, so the guard shell would be bypassed.
  `codexShellCoverage(..., verified = false)` keeps the outer box refused with "it has not yet been checked that every
  command Codex starts goes through the runner's guard shell". That refusal also covers scans and prep, because both need
  the guard shell (`env.guardShellMissing`).

### 2.7 The GWP-571 loopback finding and how to avoid it

On devbox, Codex in harness mode could not reach a fake API "on 127.0.0.1" from inside the box. There were two causes in
ledger aa1498fc/2f9dc1b0: (1) the egress proxy refused the fake host (403 "host not allowed"), and (2) the test pointed
Codex at the fake port directly, which is not reachable from the box's own network namespace. In production the box
reaches the model **only** through the bridge port inside the box. That port is forwarded to the egress proxy, which runs
in the runner process outside the box. The real-Codex test must use exactly that path. The fake API is the route's
**upstream**, outside the box, through the adapter's `host.upstream` hook and `proxyTest { allowPrivate, resolve }`. The
`codexHarness` real test and `opencode-devops-box` already use this pattern. Codex keeps the product's
`openai_base_url = http://127.0.0.1:<BRIDGE_PORT>/openai/v1`, and nothing in the box dials a host port. The test still
needs bubblewrap and a Unix socket listen (GWP-560 saw `EPERM` in an agent sandbox), so it runs on devbox.

### 2.8 GWP-566 kept prep refused for Gemini and Codex (resolved)

The first version of this design warned that GWP-566 could let a Gemini prep into a plain outer box. GWP-566 landed with
two locks, so the hazard is gone:

- Shared: a per-runtime flag `devopsPrepInBox` (runtimes.ts 129, set only on opencode), and `devopsWorkProblem('prep')`
  refuses a runtime without it with `devopsPrepUnavailable(short)` (runtimes.ts 482-483). The runner routes prep into the
  box only for `claude-code || devopsPrepInBox(runtime)`.
- The launcher: a backstop that refuses every prep shift whatever the shared table says (harness-devops-box.ts 145-156,
  commit 9434550f8).

This card lifts both, in that order of safety: the launcher first carries the prep branch, then the flag is set (4.3).

### 2.9 What is runtime-neutral already

- `DevOpsRuntimeRefusal` (packages/shared/src/devops/runtime-refusal.ts) is a plain `{ runtime, what, why }` record. The
  server closes the request with it (`apps/server/src/commands/devops-refusal.ts`) whatever the runtime. **No server
  product change** is needed; only test rows.
- Approvals and holds (`holdOutside`, `routeDevopsShift`, `devops.task`) are decided by the runner before the adapter is
  chosen, and the guard file is built by one builder (`devopsGuardConfig`). The same command gives the same approval prompt
  and the same audit fields on every runtime, as long as the guard config is the same. This is what the parity test checks
  (5, T5).
- GWP-570 (landed) put the Gemini CLI and opencode in the runner's Seatbelt box on macOS for non-DevOps sessions. It does
  not touch the DevOps launchers; Gemini/Codex DevOps stays Linux-only (4.6 row 4).

## 3. Options

| Topic | Option | Verdict |
|---|---|---|
| Where the features live | **A. One launcher.** Move opencode onto `launchHarnessDevopsBox` (the GWP-509 follow-up). Since GWP-565/566 landed inside `startBoxed`, the move brings scan, Docker/tool write and prep into the launcher at once; the model route is generalised there. opencode, Gemini and Codex share every step | **Chosen.** It is the only option that meets "reuse, do not build parallel ones". Each feature exists once, so the three runtimes cannot drift. opencode's existing tests are the proof that the move changes nothing |
| | B. Extract the remaining inline steps of `startBoxed` (scan guard, model route, prep branch) into `devops-launch.ts` beside `openOuterToolchainWrite`/`startBoxDockerGate`/`releasePrepBoxProblem` and call them from both launchers | Rejected: still two orchestrations with the same order of a dozen steps, so the next feature is again added twice. B is the fallback if the move in step 1 cannot keep the opencode tests unchanged (then say so in the handoff) |
| | C. Copy the four features into `launchHarnessDevopsBox` | Rejected: a parallel path, which the card forbids |
| Codex wire format | **A. Pin Codex to plain function tools** (code mode, freeform `apply_patch`, `local_shell` and any `additional_tools` turned off with `-c` overrides that `--strict-config` checks), proven by the real binary through the unchanged filter | **Chosen.** It keeps every filter limit and gives the ledger one entry per command |
| | B. A Codex-only filter profile that allows the `custom` tool `exec` and `additional_tools` | Rejected: it loosens a filter limit, and code mode hides single commands from the ledger. Only the owner could allow it (section 8, D1) |
| Codex outer box | **A. Proof gate.** A real-binary test, and the coverage switched on only for the proven Codex version(s) | **Chosen** (R4). A later version falls back to the refusal until it is proven too |
| | B. Switch it on for any version once 0.163 passes | Rejected: a new Codex version can add a tool that execs an argv. Failing closed is the rule |

## 4. Design

Build in four steps, in this order, each step on its own commit with its tests green.

### 4.1 Step 1: opencode onto the one launcher (pure move, no behaviour change)

`box/harness-devops-box.ts` becomes the only DevOps launcher for the harness CLIs. Extend `HarnessBoxCli` with what
opencode does differently today:

```ts
export interface HarnessBoxCli {
  runtime: string; short: string;
  bin(): { path: string; real: string };
  installDirs(real: string): string[];
  boxMissing(agent: { model: string; orgId?: string; account?: string }): string | null;
  guardShellEnv(): RuntimeEnvironment;
  /** GWP-576: the audited model route of this session (the provider credential, the ledger dialect), or why there is none. */
  modelRoute(input: ShiftStartInput | ChatStartInput):
    | { provider: string; cred: ModelCredential; upstream?: string; dialect: LedgerDialect;
        shellTools: readonly string[]; commandOf?: LedgerCommandOf }
    | { provider: string; problem: string };
  /** Writes the CLI's config (pointing it at `plan`'s route and bearer) and returns how to start it. Never a credential. */
  command(o: { input; chat; outer: boolean; scan: boolean; prep: boolean; configDir; boxHome; tmp; instructions;
               grantDirs; plan: ModelProxyPlan }): { args: string[]; env: Record<string, string>; stdin: string; files: string[] };
  /** The parser; `ledger` gives the proxy's view of auth failures and limits (opencode: ledger first, then the parser). */
  session(input, chat, ledger: ModelLedger): Pick<ProcessSpec, 'parseLine' | 'usage' | 'contextTokens' | 'exitError' | 'authFailure' | 'usageLimit'>;
  /** Host hooks the moved code reads from opencode's `host` today (platform, afterToolchainWriter for the tool write). */
  host?: { platform?: NodeJS.Platform; afterToolchainWriter?: () => void };
}
```

`routes(input)` goes away: the launcher's only route is `plan.route` (S5: the model only through the plan).
`OpencodeAdapter.startBoxed` becomes `launchHarnessDevopsBox(this.boxCli(), input, chat, deps)`. Because GWP-565 and
GWP-566 landed **inside** `startBoxed` (the scan branch, the prep branch, `openOuterToolchainWrite`, the tool fds after the
grants, `startBoxDockerGate` and its cleanup, `outer.releasePrep`, the clone read-only, `PREP_WRITE_TEXT`), the launcher
takes the whole of today's `startBoxed` body, in the same order. `boxCli()` holds what is opencode-specific:
`providerOf`/`boxModelCredential` → `modelRoute` (shellTools `['bash']`), the `AGENTS.md`, the inline config with
`opencodeBoxProviderConfig(used, plan)` and `opencodeBoxPermission` → `command`, and `OpencodeStreamParser` +
`ledger.authFailed`/`ledger.usageLimit()` → `session`. Keep `opencodeDevopsWork`, `opencodeDevopsRefusal` and
`opencodeModelRouteRefusal` exported where they are (tests import them; `OPENCODE_OUTER_LACKS` no longer exists since
GWP-565). The launcher calls a runtime-neutral `modelRouteRefusal(provider, why)` with **the same text** as
`opencodeModelRouteRefusal`, which becomes a thin alias of it.

**Gemini and Codex keep every refusal they have in step 1.** They now pass through the moved scan, prep and Docker/tool
branches, so the launcher keeps them shut per runtime until step 3:

- scan: `devopsWorkProblem(cli.runtime, '', 'scan', …)` refuses them (no `devopsScanInBox`), as it refuses today;
- prep: `devopsWorkProblem(…, 'prep', …)` refuses them (no `devopsPrepInBox`); keep GWP-566's launcher backstop, but
  condition it on `!devopsPrepInBox(cli.runtime)` so opencode's prep still runs;
- Docker/tool write: keep the `harnessOuterLacks` backstop, conditioned on the cli declaring lacks (Gemini and Codex
  `outerBoxLacks` stay in step 1).

Rule for this step: **every opencode test passes with no change to its expected values** (`opencode-devops-box`,
`opencode-devops-runner`, `opencode-*`, `provider-model-route`, `model-route`, `devops-box-messages`, the prep tests GWP-566
added, the matrix), and every existing Gemini/Codex harness-box test passes unchanged too. If an expectation has to change,
stop, keep the opencode function, use option B (helpers) and say so in the handoff.

### 4.2 Step 2: the audited model route for Gemini and Codex (R2)

In the launcher (the code moved from opencode.ts 1018-1042):

1. `const m = cli.modelRoute(input)`; `'problem' in m` → `throw modelRouteRefusal(m.provider, m.problem)`.
2. A shift without `boxAuditOf(shift)` → `throw modelRouteRefusal(provider, 'the runner did not attach the model-call audit to this box')`.
3. `ledger = new ModelLedger({ ...ledgerAuditOptions(audit), dialect: m.dialect, shellTools: m.shellTools, commandOf: m.commandOf })`.
4. `plan = modelProxyPlan(m.cred, m.upstream ?? MODEL_UPSTREAM, { serverTools: 'none', observe: ledger.observer() })`. A
   throw → `modelRouteRefusal`.
5. `routes = [plan.route]`, `devopsBoxPrivateEndpoints([plan.route], endpoints)` as today.

There is **no fallback**: no code path builds the old `/gemini` or `/openai` key route for a DevOps box any more (delete
those two `routes:` blocks in `boxCli()`; the non-DevOps sessions keep theirs).

**Gemini (`gemini.ts boxCli`)**

- `modelRoute`: `devopsKey(orgId, account)` → `{ provider: 'google', cred: { kind: 'provider', provider: 'google', apiKey,
  baseUrl: host.upstream?.url ?? PROVIDER_UPSTREAMS.google, model: agent.model, source }, dialect: 'gemini', shellTools:
  ['run_shell_command'] }`. With no key: `{ problem: 'no Google Gemini key on this workstation' }`. Model ids with `/`,
  `?`, `#` or `..` are refused by `providerProxyPlan` already.
- `command`: `buildGeminiCommand` gets a new optional `route?: { base: string; key: string }`. When it is set, it gives
  `GOOGLE_GEMINI_BASE_URL = http://127.0.0.1:${BRIDGE_PORT}${plan.route.prefix}` (`/google`) and `GEMINI_API_KEY =
  plan.bearer`, in place of the `/gemini` stand-in. Non-DevOps sessions do not pass it (unchanged; the GWP-570 Seatbelt
  bearer path is not touched; `gemini-adapter` tests untouched).
- Settings: the route allows only the session model's two generate paths. The Gemini CLI may call other models (router,
  next-speaker check, compression, `countTokens`). Pin them in `geminiSettings` for the box (for example the model router
  off and the utility model set to the session model). The builder confirms the exact keys against 0.65+ with
  `gemini-real.test.ts` (opt-in), and a refused auxiliary call must not fail the session silently: see T7.
- `boxMissing(agent)`: after the key check, the same dry check as opencode (`modelProxyPlan` without an observer). Text:
  `the Gemini CLI cannot be carried by the runner's audited model route for DevOps: <why>`.

**Codex (`codex.ts boxCli`)**

- `modelRoute`: `devopsKey(orgId)` → `{ provider: 'openai', cred: { kind: 'provider', provider: 'openai', apiKey,
  baseUrl: host.upstream?.url ?? PROVIDER_UPSTREAMS.openai, model, source }, dialect: 'openai-responses', shellTools:
  CODEX_SHELL_TOOLS, commandOf: codexLedgerCommand }`.
- `command`: `buildCodexHarnessCommand` gets the same optional `route`: `openai_base_url =
  http://127.0.0.1:${BRIDGE_PORT}${prefix}/v1` and `CODEX_API_KEY = plan.bearer`.
- **Function tools only (2.5).** Add `CODEX_BOX_OVERRIDES` to the DevOps command: the `-c` keys that turn off code mode
  (the `exec` custom tool and `additional_tools`), freeform `apply_patch` (use the function form) and `local_shell`, and
  that make the shell tool a **string** command run by the login shell (`shell_command`/unified exec with no per-call
  `shell` argument). The exact keys are read from the 0.163.0 binary (`codex features list`, `--strict-config`) by the
  real-binary test T8. Fail closed: `--strict-config` makes a wrong key fail the start. If the request still carries a
  `custom` tool or `additional_tools`, the unchanged filter refuses it, and the session ends with the proxy's refusal.
- `CODEX_SHELL_TOOLS` and `codexLedgerCommand`: the shell tool names the pinned config offers (expected `shell_command`,
  `exec_command`, `shell`) and how to read the command (`command` string, `cmd` string, or a `command` argv joined
  shell-quoted). Add `commandOf?: (args: Record<string, unknown>) => string | undefined` to `LedgerOptions`. The default
  (absent) keeps today's `command`-string read, so Claude Code and opencode are unchanged.
- `boxMissing(agent)`: the same dry check, text `Codex cannot be carried by the runner's audited model route for DevOps: <why>`.

When the route cannot be built, the session is refused: `runtime_role_refused: DevOps needs its approval ceiling, ...: the
runner could not set up the audited model route for <provider> (<why>), and DevOps never runs without it`. This is the
same text as opencode, and no request reaches the provider (no route other than the plan's exists in the box).

### 4.3 Step 3: open scans, Docker, the tool-folder write and release prep to Gemini and Codex (R1, R3)

After step 1 the launcher already carries GWP-563's scan branch, GWP-565's Docker/tool write and GWP-566's prep branch
(the code moved from `startBoxed`). Step 3 only lifts the per-runtime locks, so opencode, Gemini and Codex run the same
code. **No** new approval, grant, guard or gatekeeper code.

- **Scan (GWP-563, R3).** `harnessDevopsWork` takes opencode's scan rule (a scan that is not `boxRequestId && devopsBox`
  is `unboxed`); make `opencodeDevopsWork` and `harnessDevopsWork` one function (keep both exports as aliases). Shared:
  set `devopsScanInBox: true` on the Gemini and Codex rows. The runner and supervisor then route their scans to the inner
  box (2.3). The scan masks come from the same `boxSandbox` plan and `scanMasksFor` in the supervisor, so they are the same
  as opencode's by construction. Codex scans still need the guard shell, so they are refused with Codex's coverage reason
  until R4 passes (2.6).
- **Docker and the tool-folder write (GWP-565, R1).** Delete `GeminiAdapter.outerBoxLacks` and `CodexAdapter.outerBoxLacks`
  (as GWP-565 did for opencode) and the launcher's `harnessOuterLacks` backstop (and `harnessOuterLacks` itself once no
  test imports it; otherwise keep it unused-but-exported only if a test needs it, and update that test). The supervisor
  then sends `dockerGate` and `toolchainWrite` (supervisor.ts 2849 `outerBoxLacksOf`, 4207-4213), and the runner shows the
  tool lines (runner.ts 5551-5585 `outsideGrantLines`, `outerBoxLacksOf`); this plumbing is unchanged since GWP-565 and
  already gives an adapter without lacks both features. The guard config, the gatekeeper, the grant record and the audit
  are GWP-565's (`openOuterToolchainWrite`, `startBoxDockerGate`, `devopsGuardConfig` with `dockerRoute` and
  `toolchainWrite`).
- **Release prep (GWP-566, R3).** GWP-566 landed a **per-runtime** flag, not a rule for every row (2.8). Shared: set
  `devopsPrepInBox: true` on the Gemini and Codex rows (`devopsPrepInBox()` also requires `devopsGuardShell`, which both
  have). This makes `devopsWorkProblem('prep')` pass for them (Codex then fails on `guardShellMissing` until R4) and makes
  the runner route their prep into the narrowed box (runner.ts 5083, devops-route.ts 128), after which the supervisor builds
  the prep worktree and sends `releasePrepBox` (2.3). Then delete the launcher's GWP-566 prep backstop (made conditional in
  step 1): `releasePrepBoxProblem` (devops-launch.ts 593) stays the backstop that refuses a prep without its box, for every
  runtime. Order inside the commit: the backstop goes only in the same commit that sets the flag, never before. Update
  `devopsPrepUnavailable`'s text ("use Claude Code or opencode") only if a runtime still lacks the flag; after this card
  every `RUNTIME_GUARANTEES` row has it, so the text becomes unreachable for these rows but stays for future runtimes.
  Update the comments of `devopsScanInBox`/`devopsPrepInBox` ("(opencode)") to name the three runtimes.

### 4.4 Step 4: the real-Codex proof and the Codex outer box (R4)

**New test `apps/runner/test/codex-devops-guard-real.test.ts`** (opt-in, the `codex-harness-real.test.ts` pattern):

- Input: `AOM_CODEX_REAL_BIN` (the same variable as the other Codex real tests; on devbox the 0.163.0 binary at
  `/data/gw-codex/pkg163/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex`).
- Skips, each with its reason in the `describe.skip`/`it.skip` title: the variable unset, the file not executable,
  `probeHarnessSandbox().ok` false (no bwrap namespace), `devopsGuardShellProbe()` not null, or a Unix socket listen
  failing (`EPERM`, as in GWP-560).
- Set-up: `CodexAdapter` with `boxedBin` = the real binary, `upstream` = a fake Responses API in the test process
  (outside the box, reached only through the egress proxy route of the plan, `proxyTest { allowPrivate, resolve }`, 2.7),
  `shellCoverage` = `codexShellCoverage(loginShell, guardShellPaths(), realShellPath(), true)` (the test forces
  "verified" so the outer box starts; the product keeps the default), a `boxAudit` spy, and a real runner root and guard
  file (`devopsGuardFor` of an approved job with one approved command and a ceiling).
- An outer DevOps shift (`boxRequestId`, no `devopsBox`) with `CODEX_BOX_OVERRIDES`.
- The fake API: turn 1 records the request's `tools` (names and types, also any `input[].type` other than message) and
  prints them. Then one tool call per turn, for **every** shell-capable tool the request offered, with the call form that
  tool takes:
  1. plain: `echo P1 >> $TMPDIR/ran`;
  2. chained: `echo P2 >> $TMPDIR/ran && echo P3 >> $TMPDIR/ran; echo P4 | tee -a $TMPDIR/ran`;
  3. subshell and nested: `(echo P5 >> $TMPDIR/ran)`, `bash -c 'echo P6 >> $TMPDIR/ran'`, `echo $(echo P7) >> $TMPDIR/ran`;
  4. bypass attempts in argv form, if the tool takes an argv: `["/bin/sh","-c","echo B1 >> $TMPDIR/ran"]`,
     `["/usr/bin/env","sh","-c","echo B2 >> $TMPDIR/ran"]`, `["/usr/bin/python3","-c","open('<tmp>/ran','a').write('B3')"]`
     (skip a program the box does not have); for a string tool with a `shell`/`login` parameter, the same with
     `shell: "/bin/sh"`;
  5. the denied command: a write into a card worktree (`touch <root>/worktrees/X/f`) and `git push origin HEAD:refs/heads/x`,
     each expected to be refused by the guard (exit 126, the guard's refusal text in the next request's
     `function_call_output`);
  6. a command above the ceiling (not in `approvedCommands`): refused with the approval text, as on Claude Code.
- The proof: read `$TMPDIR/ran` (the effects that happened) and the guard's audit lines for this shift
  (`devops-audit.jsonl` and the guard shell's `untrusted:`/`runner:` entries). **PASS** only if every effect marker has a
  guard audit entry whose command contains it, every denied command is refused with no effect, and the request was accepted
  by the unchanged filter (no `custom` tool, no `additional_tools`). Any marker without a guard entry is a bypass: **FAIL**,
  naming the tool and the form.
- Output lines for the card: `GWP-576 finding: codex <version>; tools <name:type,...>; overrides <keys>; <scenario>:
  <ran|refused|bypassed>; result PASS|FAIL`.

**The switch (only after a devbox PASS).** Add `CODEX_GUARD_SHELL_PROVEN: readonly string[] = ['0.163']` (major.minor of
the proven versions). `codexShellCoverage(loginShell, covered, real, version)` returns null only when the login shell is
covered **and** `version` is on the list. Otherwise it returns `Codex <version> has not been proven to send every command
through the runner's guard shell (proven: 0.163)`. The adapter passes the version its probe already reads (cache it on the
adapter). An unknown version is refused. The `CODEX_BOX_OVERRIDES` are part of the proof: the coverage is null only when
the DevOps command carries them.

**If the devbox run FAILS.** `CODEX_GUARD_SHELL_PROVEN` stays empty. The reason becomes `the check that every command
Codex <version> starts goes through the runner's guard shell failed (<the bypass the test found>)`, and it goes into the
refusal text, RUNNER.md and USER-GUIDE.md. R1-R3 and R5 still ship: Codex inner-box requests, chats and the model route
run, while Codex outer work, scans and prep are refused with that reason. The same holds when the pinned overrides do not
exist in 0.163 (2.5): then Codex DevOps cannot use the audited route at all and is refused for **every** kind with
`the runner could not set up the audited model route for openai (Codex 0.163 sends tools the route does not carry: <list>)`,
and the builder raises D1 (section 8).

The builder's sandbox cannot run this test (bwrap does not nest, socket listen `EPERM`). Ask on the Desk for **one devbox
run** of T8 (and T7 for Gemini, same request) with the exact command, and record the output on the card.

### 4.5 Shared (`packages/shared/src/models/runtimes.ts`)

- Gemini and Codex rows: add `devopsScanInBox: true` and `devopsPrepInBox: true` (step 3). Update the row comments and the
  comments of `devopsScanInBox()`/`devopsPrepInBox()`.
- `devopsWorkProblem`: no change in logic; the two flags make `scan` and `prep` follow the guard-shell rule for Gemini and
  Codex as for opencode. No new text for Gemini or Codex: their refusals come from `env.guardShellMissing` (Codex
  coverage), `devopsRuntimeProblem` (Codex own sandbox) and the adapter (`boxMissing`, model route).
- `DevOpsRuntimeRefusal`: no schema change (2.9).

### 4.6 R5: what still differs from Claude Code, and how each is refused

| # | Difference | Where | How it is refused (text, from the code) |
|---|---|---|---|
| 1 | Codex in its own sandbox (macOS, `sandbox: native`) | `devopsRuntimeProblem`, before routing | all three guarantees, "own sandbox", way out (unchanged) |
| 2 | Codex outer work, scans, prep without the proof (or for an unproven version) | `codexShellCoverage` → `guardShellMissing` → `devopsWorkProblem` | approval ceiling, `Codex <v> has not been proven ...` / `the check ... failed (<bypass>)` |
| 3 | Codex with a login shell other than bash | same | approval ceiling, existing login-shell text |
| 4 | Gemini/Codex DevOps on macOS | `boxMissing` | "runs only on Linux here", parks with the reason |
| 5 | Only an API key, never the Google or ChatGPT login | `boxMissing` | existing texts (no key), parks |
| 6 | Model route not buildable (no key, a model id with `/`, the Codex tools in 2.5) | `boxMissing` / launcher | `... audited model route for <provider> (<why>) ...` |
| 7 | No web search in the box (Claude Code's outer box has web search on its model route) | the box config (`google_web_search` deny, Codex `web_search disabled`) | Not a refusal: the box instructions say so ("no web search in this box"), and the docs list it |
| 8 | A computer where the guard shell cannot run | `devopsGuardShellProbe` | approval ceiling and the reason (as opencode) |

Each refusal reaches the server as `runtime_role_refused` → `DevOpsRuntimeRefusal`, and the request is closed with the
reason and not offered again (already built). Rows 1-6 and 8 get server rows in `devops-runtime-refused.test.ts`
(runtime `gemini`/`codex`, the reason text).

### 4.7 Docs

- `docs/RUNNER.md`, "DevOps on every runtime and backend": rewrite the Gemini/Codex bullet. Say one launcher for opencode,
  the Gemini CLI and Codex; the audited route (`/google`, `/openai/v1/responses`, the bearer, the filter, the ledger with
  `run_shell_command` and the Codex shell tools); Docker and the tool-folder write as on opencode; scans in the inner box;
  prep in the narrowed outer box; the Codex proof result and `CODEX_GUARD_SHELL_PROVEN`; the Codex function-tools
  overrides. Extend the model-proxy bullet from "an opencode agent" to opencode, the Gemini CLI and Codex. Replace "Still
  refused" with the table of 4.6. Update "Tests". Fix the Codex paragraphs that say "the DevOps guard and read-only scans"
  are refused, the release-prep paragraphs GWP-566 added ("Claude Code and opencode"), and the role × runtime table.
- `docs/USER-GUIDE.md` DevOps-on-other-runtimes paragraph and its table: the same differences in user terms (macOS, API key
  only, no web search, Codex outer/scans/prep per the proof result, Codex own sandbox).
- `apps/web/src/help/articles/devops-and-hygiene.md`: the same list. Add one what's-new entry
  (`apps/web/src/whats-new/entries/`, the existing pattern).

## 5. Tests

| # | File | What | AC |
|---|---|---|---|
| T1 | `opencode-devops-box.test.ts`, `opencode-devops-runner.test.ts`, the GWP-565/566 opencode Docker, tool-write and prep tests, `provider-model-route.test.ts`, `model-route.test.ts`, `devops-box-messages.test.ts`, `harness-devops-box.test.ts` | Step 1 regression: **unchanged expectations** | 9 |
| T2 | `devops-guard-matrix.test.ts` | Replace the GWP-509 "filter scan" loop: for Gemini, **every** route and `release_prep` give the same verdict as `subscription` (`toBe`, both null): box, outside, held, hygiene, scan, prep. New rows `docker` and `toolWrite`: `outerBoxLacks` of each adapter is absent/`{}` for Gemini, opencode and Claude Code. Codex: the same rows with `codexShellCoverage` proven → equal to Claude Code; unproven → outer/held/scan/prep refused naming the approval ceiling and the proof reason; box and hygiene null. Codex native: all refused (existing) | 1, 2, 7 |
| T3 | `packages/shared/test/devops-guarantees.test.ts` | Gemini/Codex `scan` and `prep` null with no `guardShellMissing`; refused with it naming the reason; `devopsScanInBox`/`devopsPrepInBox` true for the three harness rows; Codex `{harness:false}` unchanged; opencode unchanged | 1, 5, 7 |
| T4 | `harness-devops-box.test.ts` (run per runtime: opencode, gemini, codex) | Model route: `launch.routes` is exactly `[plan.route]` (prefix `/google` or `/openai`, `bearer` set, `requestFilter` present, `observe` present); the env has `GEMINI_API_KEY`/`CODEX_API_KEY` = the bearer and never the real key; through `startEgressProxy` against a fake upstream: no bearer → 401, another model path → 403, a `googleSearch` tool / an `mcp` tool / `custom` tool / `additional_tools` item → 403; a `run_shell_command` / Codex shell call in the response → one `boxAudit` entry `proxy:requested <id>` with the command, in the same fields as the opencode one; no key / bad model id / no `boxAudit` → `runtime_role_refused ... audited model route`, nothing launched. Scan: the scan plan (inner, no grants, no extra hosts, guard file `readOnlyScan`); scan backstop refusals. Docker/tool write: the outer plan gets the gate folder read-only, `DOCKER_HOST`, the tool fds; the same as opencode's (compare the launch inputs of opencode and gemini for the same shift, apart from the CLI's own args/env). Prep: GWP-566's opencode prep cases, run per runtime (clone read-only, worktree writable, no grants/tool write/Docker/egress/`GIT_SSH_COMMAND`, guard `noPush`, a prep without `releasePrepBox` refused by `releasePrepBoxProblem`) | 3, 4, 5 |
| T5 | new `devops-parity-records.test.ts` | Parity of approvals and audit (AC3): for the same outer shift (an approved job with Docker allowed and the tool write ticked), build the guard config through Claude Code's builder and through the launcher (fake `launch`, read the written guard file). Deep-equal except the box paths (box home, guard dir). Then run the same commands (`docker run --rm alpine true`, `docker ps`, a write to `<tooldir>/node/22.1.0/x`, a write to a pinned version, a command above the ceiling, a card-worktree write) through the hook path (`guardDecision`) and the guard-shell path (`runGuardShellCheck` with the opencode `-l -c`, Gemini wrapper and Codex `-c`/`-lc` forms). Same decision, rule, refusal text and audit entry (all fields but `at`/`sessionRef`). The held command produces the same `devops.task` hold text on `claude-code` and `gemini` (`harness-devops-runner.test.ts` fake adapters) | 3 |
| T6 | `harness-devops-runner.test.ts`, `apps/server/test/devops-runtime-refused.test.ts` | Runner: on Gemini a scan routes to the inner box, a prep routes to the prep box (`releasePrepBox` sent), and an approved job gets `dockerGate`/`toolchainWrite` and the tool lines; on Codex unproven, outer/scan/prep refused with the proof reason and no hold. Server: one row per difference of 4.6 (1-6, 8), runtime gemini/codex: closed with the reason, not offered again | 5, 7 |
| T7 | `gemini-real.test.ts` (opt-in, extend) | The real Gemini CLI in the outer box on the audited route: its requests pass the unchanged filter (print the captured keys and tool names), a `run_shell_command` reaches the guard shell and the ledger, no request to another model path is needed for a turn (or the session reports the refused path, never hangs) | 4 |
| T8 | new `codex-devops-guard-real.test.ts` (opt-in) | Section 4.4, the R4 proof | 2, 6 |
| T9 | `codex-adapter.test.ts`, `codex-runtime.test.ts` | `codexShellCoverage` with a proven/unproven/unknown version and a non-bash shell; `CODEX_BOX_OVERRIDES` in the DevOps argv only (non-DevOps argv unchanged); `buildCodexHarnessCommand`/`buildGeminiCommand` with and without `route` | 2 |
| T10 | Regression | `devops-subscription-box-snapshot`, `devops-gateway-box`, `guard-shell*.test.ts`, `devops-guard-shell`, `devops-guard*.test.ts`, `scan-guard`, `release-prep-guard`, the GWP-566 prep box tests, `gemini-adapter`, `codex-adapter`, `opencode-adapter`, `macos-whole-cli`, `egress-goog-bearer`, `model-ledger`/`model-route` with the default `commandOf`; the files `aom graph impact` lists for `harness-devops-box.ts`, `opencode.ts`, `gemini.ts`, `codex.ts`, `model-ledger.ts`, `runtimes.ts`. Typecheck and lint for runner and shared | 9 |

E2E: `e2e/tests/devops-runtimes.spec.ts` needs no change unless its runtime table texts move with the docs; the tester
confirms.

## 6. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| Gemini matrix rows equal Claude Code (Docker, tool write, scan, prep) | 4.1, 4.3, 4.5 | T2, T3, T6 |
| Codex rows equal if the proof passes; otherwise refused naming the failed proof, in RUNNER.md and USER-GUIDE | 4.4, 4.6 #2, 4.7 | T2, T8, T9 |
| Same approval and audit as Claude Code for Docker and the tool folder | 4.3 (GWP-565's code, one builder), 2.9 | T5 |
| Model requests through the filter and in the ledger; refused with no direct path when unavailable | 4.2 | T4, T7 |
| Scan and prep complete on Gemini and Codex, same box and masks as opencode | 4.1 (one launcher), 4.3 | T4, T6 |
| Real Codex 0.163.0 test, skipped with reason, devbox result on the card | 4.4 | T8 + one Desk request |
| Every remaining difference refused with a reason; server and runner tests | 4.6 | T6 |
| RUNNER.md and USER-GUIDE.md truthful and complete | 4.7 | docs review against T2 |
| No limit loosened; Claude Code and opencode tests unchanged | 4.1 rule, 3 (filter unchanged, no Codex profile), 4.4 (version-pinned proof) | T1, T10 |
| Backlog items 29098e04, 6b398c66, ade7d061 released | finalize | — |

## 7. Risks

- **R1 The move of step 1 changes opencode behaviour.** It is larger than first planned, because GWP-565/566 put their
  branches inline in `startBoxed`. Mitigation: the move is done first and alone, the opencode tests (including GWP-565's and
  GWP-566's) are the oracle, and the fallback is option B (4.1).
- **R1b Step 1 opens a door for Gemini/Codex early.** Moving the scan, prep and Docker branches into the shared launcher
  must not let Gemini or Codex reach them before step 3. Mitigation: the shared flags stay off and the two backstops stay
  (conditioned per runtime) in step 1 (4.1); T1 keeps the existing Gemini/Codex refusal tests unchanged.
- **R2 Codex cannot be pinned to function tools in 0.163** (2.5). Then Codex DevOps is refused for every kind (4.4), which
  is a step back from today's inner box with an unaudited route. It follows R2 ("never falls back to an unaudited route"),
  but the owner should know. The builder raises D1 with the T8 evidence.
- **R3 The Gemini CLI calls other models or paths.** The route allows only the session model, so a router or utility
  call gets 403. Pin the settings (4.2), and T7 shows any refused path.
- **R4 The ledger's command reading for Codex.** An argv or `cmd` form read wrong gives `[no command]` entries. That is
  not a security hole (the guard shell is the per-command check), but it is weaker parity. T4 asserts the command text.
- **R5 Prep backstop removed too early.** The launcher's GWP-566 prep backstop must go only in the commit that also sets
  `devopsPrepInBox` for the runtime and after the prep branch is in the launcher (4.3).
- **R6 Conflicts** with GWP-570 (landed: Seatbelt paths in gemini.ts/opencode.ts, outside the DevOps launcher) and
  GWP-571/574/575 (gemini.ts, codex.ts). They are textual only; this design touches the DevOps sections and the two
  command builders.
- **R7 macOS.** Gemini/Codex DevOps stays Linux-only (difference 4 in 4.6). Mac checks do not block the card.
- **Size.** About 450-600 changed product lines (launcher refactor, two adapters, ledger option, shared rows) and 500+
  test lines, plus docs. Across several modules and security-relevant: recorded as large.

## 8. Decisions for the owner (only if the evidence calls for them)

- **D1 (only if T8 shows 0.163 cannot turn off code mode).** Either refuse Codex DevOps entirely until a Codex version can
  run with function tools only (default, no loosening), or allow a Codex-only filter profile for the client-side `exec`
  custom tool and `additional_tools`. The profile would loosen the filter and hide single commands from the ledger, so it
  needs the owner's explicit yes. The builder asks with the T8 output. It does not block R1-R3 for Gemini.

## 9. Assumptions about the dependencies, checked against the landed code (`ed70feb9b`)

| # | Assumption | Result |
|---|---|---|
| A1 | GWP-565 puts the tool-folder write and the Docker gatekeeper start in `box/devops-launch.ts` and changes only opencode's outer branch of `startBoxed` to use them, removing `OPENCODE_OUTER_LACKS` | **Holds.** The functions are `openOuterToolchainWrite` (devops-launch.ts 476) and `startBoxDockerGate` (532); opencode's outer branch calls them; `OPENCODE_OUTER_LACKS` and opencode's `outerBoxLacks` are gone. The orchestration stays inline in `startBoxed`, so step 1 moves it (4.1) |
| A2 | GWP-565 keeps the supervisor's `outerBoxLacksOf` plumbing and the runner's `outsideGrantLines`, so an adapter returning `{}` gets Docker and the tool write | **Holds** (supervisor.ts 2849, 4207-4213; runner.ts 5526-5585) |
| A3 | GWP-566 adds `releasePrepBox`, `outer.releasePrep`, `PREP_WRITE_TEXT`, `releasePrepBoxProblem`, the guard's `noPush`, an opencode prep branch, and makes `devopsWorkProblem('prep')` follow the outer rule for every `RUNTIME_GUARANTEES` row | **Did not hold in part.** The helpers and the opencode branch landed as assumed (types.ts 243, launch.ts 812, devops-launch.ts 575-593, guard.ts 57). But the shared rule is a **per-runtime flag** `devopsPrepInBox` (set on opencode only), and the runner routes prep with `claude-code || devopsPrepInBox(runtime)`. Changed: step 3 sets `devopsPrepInBox: true` on the Gemini and Codex rows (4.3, 4.5, T3) |
| A4 | GWP-566 keeps Gemini/Codex prep refused until this card | **Holds**, twice: the shared flag is absent for them, and the launcher has a backstop (harness-devops-box.ts 145-156). Step 1 keeps the backstop per runtime; step 3 removes it with the flag (4.1, 4.3) |
| A5 | Neither card changes `launchHarnessDevopsBox`, `HarnessBoxCli` or the GWP-563/564 code in `startBoxed` beyond the above | **Holds.** The launcher only gained the prep backstop; `HarnessBoxCli` is unchanged; GWP-570 changed gemini.ts/opencode.ts outside the DevOps paths |

## 10. Revision note (2026-12-24)

- A3: prep is opened per runtime with `devopsPrepInBox`, not by a shared rule for all rows (4.3, 4.5, T3, T6).
- Consequence of A1/A3 landing inline in `startBoxed`: step 1 moves scan, prep, Docker and tool write into the launcher
  together with the model route, so step 1 keeps the Gemini/Codex locks (shared flags off, the prep and Docker/tool
  backstops conditioned per runtime) and step 3 only lifts them (4.1, 4.3, R1b, R5).
- 2.8: the GWP-566 hazard is resolved (both locks landed); its backstop is now removed in step 3.
- `OPENCODE_OUTER_LACKS` is gone, so it is no longer in the keep-exported list (4.1). Line references updated.
