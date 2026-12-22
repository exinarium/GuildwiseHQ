# GWP-442: Browser for the tester on every runtime

Base checked: `development` at cfd8efd59.

## The question

The tester role runs only on Claude Code today. Two things are needed to run it on every runtime (Claude Code with
Anthropic, Claude Code through a gateway with a local model, opencode, Gemini CLI, Codex):

1. a browser the tester can drive on every runtime, provided and confined by the runner, not by a vendor feature;
2. role checks that refuse the tester only when a sandbox guarantee cannot be met, with the same answer from the
   server, the runner and the web.

This report answers: what form the browser takes (tool or MCP server), where it runs, how it is confined and
provisioned, how the role rule changes, and what the builder changes, file by file.

## Findings

### F1. What the tester actually uses today

- On Claude Code the tester has no special browser feature. It runs Playwright (`npx playwright test`, or a script) in
  its Bash sandbox. The only special setting is `sandbox.network.allowAllUnixSockets: true` for roles with
  `permissions.browser` (docs/RUNNER.md "Browser roles (testers) and Unix sockets"), with the socket masks that make
  up for it.
- Chromium comes from the shared cache `<toolchains>/playwright-browsers` (`toolchain/playwright.ts`), pinned by checksum
  (`pins.ts`: Playwright 1.65 uses revision 1254). `supervisor.ts:2730-2748` sets `PLAYWRIGHT_BROWSERS_PATH` and adds
  `testerBrowserNote` **only** when the cache exists and the toolchain read dirs include it. In every other case the
  tester is told nothing, and the first `playwright test` fails with "Executable doesn't exist ...
  chromium_headless_shell-1254". This is the failure the ledger records again and again (GWP-3, -5, -12, -27, -31, -33,
  -59, -61, -63).
- The runner already has its **own** verified Chromium and launches it with its own `playwright-core` (^1.65, a runner
  dependency): the PDF renderer (`storage/pdf.ts`). `runner.ts:2574 repairPdfRenderer` installs the pinned build in the
  background at runner start (`ensurePinnedTool(PLAYWRIGHT_TOOL_ID)`, checksum verified, under the tool folder pin) and
  refuses a tool folder that changed outside Guildwise (`untrusted`). This is the provisioning path the browser tool
  should reuse. It does not depend on the repository's Playwright version.

### F2. Why the harness runtimes refuse the tester

`runtimeRoleProblem` (`packages/shared/src/models/runtimes.ts:92`) refuses the tester on Codex, Gemini CLI and opencode
for **two** reasons:

- `p.browser && !g.browser` ("needs Unix sockets the sandbox does not open"). This card removes it.
- `p.allowedTools.includes('edit') && p.writableGlobs !== null && !g.pathScopedWrites`. The tester has
  `writableGlobs: ['e2e/**', 'tests/e2e/**', 'playwright/**']` (`roles/builtin.ts:560`), so it is refused by this branch
  too. That branch is **GWP-441 (BUILD A, path-limited edit)**. The acceptance "hiring a tester on opencode succeeds"
  therefore needs GWP-441 merged first. I recorded the dependency (`aom block --on dependency GWP-441`).

The browser branch is also out of date for the harness box. `harness-sandbox.ts` has no seccomp filter, so Unix sockets
already work in the box. A socket can reach only what the box binds (the IPC socket folder and the proxy socket folder),
and `--unshare-net` isolates the abstract socket namespace. So Chromium in the harness box is confined **more** tightly
than Chromium in Claude Code's sandbox with `allowAllUnixSockets`. Codex's native profile (macOS, or `sandbox: native`)
blocks `connect()` on Unix sockets and has no network, so Chromium cannot run in that shell at all.

### F3. The gateway backend does not refuse the tester

`claudeBackendRoleProblem` (shared) and `backendRoleProblem` (`apps/runner/src/adapters/claude-backend.ts:19`) refuse only
DevOps and the CEO. **A tester on `gateway:<local model>` passes the server, runner and role checks today.** What it
lacks is a browser interface that a non-Claude model can use reliably. The rule and its text exist in two copies. The
web hire forms (`HireDialog.tsx:159`, `HireSheet.tsx:141`) call `runtimeRoleProblem` only and never the backend check,
so for DevOps or the CEO on a gateway model the web and the server already disagree. That breaks requirement 6.

### F4. Every caller goes through one function

The server (`assertRuntimeFitsRole`/`sandboxGate`/`patchAgent`, `assertGrantModel`, `actions6.ts`), the runner
(`opencode.ts:400`, `gemini.ts:798`, `codex.ts:934` through `codexRoleProblem`, `delegate.ts:368`) and the web all call
`runtimeRoleProblem`. Nothing else reads `RUNTIME_GUARANTEES[...].browser`. `offer.ts runtimeProblem` checks only
availability, sign-in and keys, not roles. So the rule changes in one place. Callers change only to add the missing
backend check (F3).

### F5. How the agents reach the runner

Every runtime can already run `aom ...` and reach the runner's IPC (`ipc/server.ts`, a per-shift handler in
`supervisor.ts:3747`):

- Claude Code: `Bash(aom:*)`, an excluded command;
- Codex native: the `prefix_rule(["aom"], allow)` execpolicy rule runs it outside the sandbox;
- harness box (Gemini, opencode, Codex on Linux): the IPC socket is bound into the box;
- aom-only shells: the shim accepts `aom ...`.

Runner-answered verbs (`graph.*`, `env.*`, `test.suite`, `run.*`) are dispatched in `handlerFor`. MCP is different:
**no harness runtime gets MCP servers** (Gemini's admin policy denies `mcp_*` at priority 800, opencode and Codex get
none, docs/RUNNER.md parity tables). MCP servers that Claude Code or Codex native start run **outside** their vendor's
shell sandbox.

### F6. Test services, environments and the egress proxy already exist

From GWP-152 (built): the runner's egress proxy (`sandbox/egress-proxy.ts`) supports an exact loopback `testServices`
list, a domain allow-list, `privateEndpoints` and `publicEndpoints`. A local environment reaches the tester through
per-port Unix-socket forwarders (`runs/forward.ts startForwards`), which `aom-env` turns back into `localhost:<port>`
with `socat`. A deployed target exposes its hosts (`targetHosts(t)` in `testing/environment-note.ts`). All the pieces
that limit a browser's network to "the shift's environment and test services, nothing else" are already there.

### F7. Tester evidence can already go on the card

`card.attach.begin` on the server lets a tester's own card shift attach one kind of file: a suite log
(`source = 'test suite'`, `apps/server/src/commands/card-attachments.ts:288`; runner side `testing/tester-env.ts:165`,
`attachFileFromAgent`). A screenshot source fits the same exception.

### F8. The series investigation

No investigation of this series exists in `docs/investigations/` yet. GWP-449 is still queued. This design follows
GWP-152 for the harness, test-service networking and egress. If GWP-449 is recorded before the build, the builder reads
it and records any departure in the card thread.

## Options compared

### A. Interface the agent calls

| Option | For | Against |
|---|---|---|
| A1. A runner-owned **stdio MCP server**, registered in each adapter's config | Structured tool schema; a screenshot can come back as an image | Four different registration paths (`--mcp-config`, `OPENCODE_CONFIG_CONTENT.mcp`, Gemini settings plus an admin-policy exception to the `mcp_*` deny, Codex `-c mcp_servers`). Opens MCP on runtimes that deliberately have none. Tool names differ per CLI (`mcp__browser__navigate`, `browser_navigate`, ...), so tester instructions would branch. Claude Code and Codex native start MCP servers **outside** their sandbox, so the browser would still need the runner's own box. |
| **A2. An `aom browser <action>` command**, answered by the runner over the existing IPC | Works today on every runtime and in every sandbox mode (F5), aom-only shells included. Identical text on every runtime, so the instructions do not branch. No new attack surface in the adapters. Testable once in the supervisor and once per adapter (the command passes each adapter's policy). | Text output, not a typed schema (fine for coding agents and for local models, which drive shells well). A screenshot is a file path; models with an image reader can open it. |
| A3. Both | Best of both | Twice the surface; the instructions branch again |

**Recommendation: A2.** "Registered in each adapter" becomes "allowed by each adapter's existing `aom` rule, with a test
per adapter". This departs from the card's wording (requirement 3 says "registers the browser tool or MCP server ... in
each adapter"). The reason is on the card thread. An MCP facade can be added later on top of the same `BrowserService`
(backlog suggestion).

### B. Where Chromium runs

| Option | For | Against |
|---|---|---|
| B1. Inside the agent's own sandbox (a browser daemon started from the agent's shell) | Same network namespace as a dev server the agent started | Impossible in Codex native (no Unix sockets, no network). In Claude Code every Bash call has its own network namespace, so a daemon dies or is cut off. A daemon in the agent's sandbox needs the runner's `node_modules` bound in. Different on every runtime. |
| **B2. In a runner-owned "browser box"**: bubblewrap with the same namespace flags as the harness box, network only through an egress proxy limited to the shift's environment and test services, filesystem limited to the pinned browser (read-only) and a runner-private profile folder. Driven by the runner's `playwright-core` over CDP pipes. | Same on every runtime. Strictly **narrower** than the agent's sandbox: no worktree, home, caches, secrets, IPC or registries. Reuses `harnessBwrapArgs`/`systemRoBinds`, `startEgressProxy`, `startForwards` and the pinned browser. | Linux only (bubblewrap and socat, like the harness runtimes). A server the agent starts itself in its shell is not reachable from the browser box. That is the same limitation Claude Code has today across Bash calls; such a server is reachable with in-shell Playwright. |
| B3. Chromium in the runner process without a box | Simple | Forbidden: it widens access beyond the sandbox |

**Recommendation: B2 for the tool, on every runtime.** Separately, in-shell Playwright for E2E suites stays where the
runtime can host it: Claude Code (unchanged) and the harness box (Gemini CLI, opencode, Codex on Linux; nothing new is
opened, F2). On Codex native it is not available, and the shift says so at start.

Per runtime, for the card thread (acceptance 5):

| Runtime | `aom browser` (the browser tool) | `playwright test` in the agent's shell |
|---|---|---|
| Claude Code (Anthropic or gateway), Linux | runner's browser box | Claude Code's sandbox (unchanged) |
| Claude Code, macOS | not available (no bubblewrap); said at start | Claude Code's sandbox (unchanged) |
| opencode, Gemini CLI | runner's browser box | the runner's harness box |
| Codex, harness (Linux default) | runner's browser box | the runner's harness box |
| Codex, native (macOS, or `sandbox: native`) | runner's browser box on Linux; not available on macOS | not possible (sockets and network blocked); said at start |

### C. Role rule

| Option | For | Against |
|---|---|---|
| C1. Keep a browser guarantee and refuse where neither the runner box nor the vendor sandbox can host Chromium | Strict | Contradicts requirement 4 ("say so at start"). The server cannot know the workstation (the Q68 pattern lets it through), so the server and the runner would disagree more often. |
| **C2. Remove the browser refusal.** The browser guarantee (confinement) holds by construction, because a browser runs only in the browser box or inside a sandbox that already confines the agent. Whether a browser **can be provided** is a provisioning fact, stated at shift start. | Server, runner and web agree (no environment needed). The tester's other guarantees stay enforced. | A tester on a workstation with no browser at all (Codex native on macOS) is hired and told at start. That is what the ledger already accepts for testers without a browser. |

**Recommendation: C2**, plus one shared message format that names the guarantee for every remaining refusal, and one
combined check (runtime and backend) used by all callers.

## Design

### 1. `packages/shared/src/models/runtimes.ts`

- `RuntimeGuarantees.browser: boolean` becomes **`shellBrowser: boolean | 'harness'`**: "Chromium can run from the
  agent's own shell inside this runtime's sandbox (E2E suites)". It is **informational** (the shift note) and is no
  longer a gate. Values: codex `'harness'`, gemini `true`, opencode `true`. Update the doc comments at the top of the
  module and on `runtimeRoleProblem`.
- Add the guarantee names (exported, for tests and docs):

```ts
export type RoleGuarantee = 'own_guard' | 'aom_only_shell' | 'path_scoped_writes';
export const ROLE_GUARANTEE_TEXT: Record<RoleGuarantee, string> = {
  own_guard: 'its own guard and full workstation access',
  aom_only_shell: 'a shell limited to aom',
  path_scoped_writes: 'writes limited to certain paths',
};
export interface RoleRefusal { guarantee: RoleGuarantee; message: string }
/** The verdict with the unmet guarantee; runtimeRoleProblem returns its message (every caller keeps its string). */
export function runtimeRoleRefusal(runtime: string, role: RoleForRuntimeCheck, env: RuntimeEnvironment = {}): RoleRefusal | null
```

- Message templates. They name the guarantee, carry no "use Claude Code", and **keep the substrings the existing tests
  match** (`guard`, `no shell`, `cannot limit to aom`, `certain paths`), so other roles' tests stay green unchanged:
  - own_guard: `` `the ${roleKey} role needs its own guard and full workstation access; ${g.label} cannot provide it because its sandbox has no DevOps guard or full-power profile` ``
  - aom_only_shell (the runtime always has a shell): `` `this role has no shell and needs a shell limited to aom; ${g.label} cannot provide it because it always gives the agent a full shell` ``
  - aom_only_shell (`aomOnlyShellNeedsHarness`, `harness === false`): `` `this role has no shell and needs a shell limited to aom; ${g.label} cannot provide it on this workstation because it runs in its own sandbox here, which the runner cannot limit to aom` ``
  - path_scoped_writes: `` `this role may write only certain paths; ${g.label} cannot provide it because its sandbox cannot limit writes to files that do not exist yet` `` (GWP-441 owns whether this branch still applies. If GWP-441 already changed the branch, keep its condition and use this format.)
- **Delete the `p.browser && !g.browser` branch.** The branch order and every other condition stay as they are, so
  other roles get the same verdicts.
- Backend: add `backendRoleRefusal(role: {roleKey; isDevops?}): RoleRefusal | null` (guarantee `own_guard`, text
  `` `the ${roleKey} role needs its own guard and full workstation access; a Bedrock, Vertex or gateway credential cannot provide it because the role works with the owner's own Claude login` ``).
  `claudeBackendRoleProblem(model, role)` = `splitBackendModel(model) ? backendRoleRefusal(role)?.message ?? null : null`.
- Add the one combined check for every caller:

```ts
/** Runtime rule plus the Claude Code backend rule: what the server, the runner and the web all ask. */
export function agentPlacementProblem(runtime: string, model: string | undefined, role: RoleForRuntimeCheck, env: RuntimeEnvironment = {}): string | null {
  return runtimeRoleProblem(runtime, role, env) ?? (runtime === 'claude-code' && model ? claudeBackendRoleProblem(model, role) : null);
}
```

`runtimeAllowsRole` stays. `codex.ts codexRoleProblem` stays a one-line delegate (no change, apart from tests).

### 2. Callers (same verdict everywhere)

- `apps/runner/src/adapters/claude-backend.ts`: `backendRoleProblem(agent)` returns `backendRoleRefusal(agent)?.message ?? null` (one text, from shared).
- `apps/server/src/commands/agents.ts assertRuntimeFitsRole`: keep the structure; it already calls both checks. Only the texts change, through shared.
- `apps/server/src/ceo/actions6.ts`, `sessions/delegate-grants.ts assertGrantModel`: use `agentPlacementProblem` where they now call the two checks separately, or only one of them.
- `apps/web/src/components/agents/HireDialog.tsx` and `components/team/HireSheet.tsx`: `runtimeProblem = agentPlacementProblem(effectiveRuntime, model.trim(), {...})`. HireSheet uses the chosen model. This closes the F3 gap. The text is shown as today (`errs.runtime`); no new UI.
- Runner adapters (`opencode.ts`, `gemini.ts`, `codex.ts`), `delegate.ts`: no code change. They get the new rule through shared.

### 3. The runner browser: `apps/runner/src/browser/` (new)

- **`status.ts`**: `runnerBrowserStatus()`. Move `resolveBrowser` out of `storage/pdf.ts`; `pdf.ts` then calls it, with no
  behaviour change. It adds the box check (`process.platform === 'linux'`, `bwrap` and `socat` on PATH; reuse
  `probeHarnessSandbox`'s pieces) and a cached `missingChromiumLibraries` result.
  Result: `{ ready: true, executablePath, browserVersion } | { ready: false, reason: 'platform'|'no_box'|'unpinned'|'missing'|'installing'|'untrusted'|'libraries', detail }`.
- **`scope.ts`**: `BrowserScope` and `browserScopeFor(...)`, built by the supervisor at shift start from facts it
  already has:
  - local environment: the environment's ports (as `startForwards` gets them, with the same `allowed()` callback);
  - allowed test services (`allowedServices(testDecisions)` as `testServiceDomain` strings);
  - deployed target: `targetHosts(t)`, plus the target URL's `host:port` as `publicEndpoints` when the port is not
    80/443, plus `privateEndpoints` **only** where an entry matches a target host (the owner's list intersected with
    the target, never the whole list).

  `urlProblem(url, scope)`: only `http:`/`https:` (and `about:blank`); the host is loopback with a port in scope, or a
  target host. Otherwise the refusal lists what is reachable. This is the clear message; the box and the proxy are
  what enforce it.
- **`box.ts`**, pure and unit-tested:
  - `browserBoxArgs(...)` returns bwrap args. Reuse `harnessBwrapArgs` with a minimal input:
    cwd/home/scratch/tmp = the runner-private session folder, `readonly: [<browser revision folder>]`, no readDirs,
    gitDirs, IPC or caches, `proxySocket` = the browser proxy's socket. The result has `--unshare-net`, a new user, PID
    and IPC namespace, and `--die-with-parent`.
  - `chromeLauncherScript(...)` is the `executablePath` Playwright starts. It is a sh script that `exec`s bwrap. Inside
    the box: the proxy bridge `socat TCP-LISTEN:3128 ... UNIX-CONNECT:<proxy sock>`, one listener per environment port
    (`UNIX-CONNECT:<private forward dir>/<port>.sock`), one per test service (`PROXY:127.0.0.1:<host>:<port>,proxyport=3128`,
    as `TEST_SERVICE_BRIDGE`), then `exec <chrome-headless-shell> "$@"`.
  - Start every background `socat` with `3>&- 4>&-`. Playwright talks to Chromium over `--remote-debugging-pipe` on
    fds 3 and 4, and a socat that kept them would hide Chromium's exit.
- **`service.ts`**: `BrowserService`. One session per shift, launched on first use and serialised per shift. For each
  session:
  - a runner-private 0700 folder from `mkdtemp(tmpdir(), 'aom-br-')` holding the launcher, the profile and the proxy
    socket. **Never** a folder the agent can write: the launcher runs outside any sandbox.
  - its own egress proxy (`startEgressProxy({ socketPath, allowedHosts: targetHosts, testServices, publicEndpoints,
    privateEndpoints, onDeny })`; `onDeny` adds a "refused host" line to the console log);
  - its own `startForwards(<private dir>, envPorts, allowed)`. Do **not** bind the agent's `tmp/env` folder: the agent
    can swap it for a symlink before bubblewrap resolves it.
  - Launch with `loadPlaywright` (as in `pdf.ts`) and `chromium.launchPersistentContext(<private>/profile, { executablePath: launcher, headless: true, acceptDownloads: false, proxy: { server: 'http://127.0.0.1:3128' }, args: [...LAUNCH_ARGS] , viewport: 1280x800 })`. Proxy bypass covers loopback by default.
  - Collect `console` (error and warning), `pageerror` and `requestfailed`, capped at 200 entries.
  - Close when idle for 10 minutes, at shift end (`close(shiftId)`) and at runner stop. A crashed browser is relaunched
    on the next call with a "the browser restarted" line.
  - If an install is in flight (`status.reason === 'installing'`), wait up to 120 s on first use, then answer with the
    reason.
- **`rpc.ts`**: one RPC method `browser` with `op` (like `ceo`), checked with zod. Defaults: 15 s per action, at most
  60 s. Output is capped at 20,000 characters with a "[cut]" line, then redacted (`redact` plus the environment's
  secret values, as `tester-env.ts` does). Ops:

| `aom browser ...` | What it does |
|---|---|
| `open <url>` | `urlProblem`, then `page.goto` (`waitUntil: 'load'`). Prints the HTTP status, final URL, title and the first lines of the snapshot. A redirect to a host outside the scope fails at the proxy and is reported. |
| `snapshot [--text]` | The accessibility snapshot `page.locator('body').ariaSnapshot()` (YAML), or `innerText` with `--text` |
| `click <selector>` | `page.locator(sel).click()`. Selectors are Playwright selectors (`text=`, `role=button[name="Save"]`, css) |
| `fill <selector> <value>` / `type <selector> <text>` / `press <key>` | `fill`, `pressSequentially`, `keyboard.press` |
| `wait <selector>` or `wait --text "<t>"` `[--timeout <s>]` | `locator.waitFor` / `getByText(t).first().waitFor` |
| `screenshot [--name <n>] [--full-page] [--no-attach]` | PNG into `$AOM_E2E_DIR/browser/<n>-<time>.png` (the shift's artefacts). It is also attached to the card (source `browser screenshot`, at most 20 per shift). Prints the path and the attachment name. |
| `console [--all]` | Console errors and warnings, page errors and failed requests since the last call (`--all`: since the page opened) |
| `status` | Whether the tool is available (or why not), what it can reach, the browser version |
| `close` | Ends the browser session (a new one starts on the next call) |

  Writing the screenshot (the runner writes into a folder the agent can write): sanitise the name (`safeFileName` in `testing/tester-env.ts`, exported for this).
  Create `browser/` and refuse it if `lstat` shows a link. Check that its `realpath` is inside the shift's tmp. Open
  the file with `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`. Attach from that file with `attachFileFromAgent` (roots: that
  folder).

  **No op reads a host file** (no `setInputFiles`, no `file://`, no upload). If one is added later, it may only read
  from the agent's writable folders, resolved as above.
- **`aom/aom-cli.ts`**: the `browser` command and its line in the help text. `packages/shared/src/protocol/ipc.ts`: add
  `'browser'` to the RPC methods (and its params schema, if that is the pattern used).

### 4. `apps/runner/src/shifts/supervisor.ts`

- A shift may use the browser when `browserShift(msg) = msg.kind === 'card' && !msg.agent.isDevops && msg.agent.permissions.browser === true`.
  This is the tester and any role with "runs browsers".
- At start (around `:2728`): build the scope and register it with `BrowserService` (no launch yet). Compute
  `runnerBrowserStatus()`. If the build is missing but pinned, start the same deduplicated ensure as
  `repairPdfRenderer` (one run at a time).
- In `handlerFor`: `if (req.method === 'browser') return browserShift(s.msg) ? this.browser.rpc(s, req.params) : { ok:false, error:'`aom browser` is for card shifts of roles that run browsers' }`.
  Delegates and read-only scans already refuse unknown methods; keep it that way.
- At shift end, wherever the forwards and the E2E scratch are cleaned: `this.browser.close(shiftId)`.
- **The note, for every runtime.** It replaces `testerBrowserNote` (`sandbox/test-services.ts:245`) with
  `browserNote({ tool, shell })`. It is always added for a browser shift, never conditionally:
  - tool available: the `aom browser` commands above and what they can reach (the environment, its test services; a
    server you start yourself in your shell is not reachable by it), with screenshots as evidence;
  - tool not available: one plain line with the reason (`no_box`: "the runner's browser needs Linux with bubblewrap
    and socat"; `missing`/`installing`; `libraries`: "missing system libraries <list>; the owner has the install command
    on the Development environment page"; `untrusted`). Add a progress line with the same text (`addProgress(s,'status', ...)`)
    so the card thread shows it at start;
  - in-shell browser: `PLAYWRIGHT_BROWSERS_PATH` text as today when `browsersPath` is set. Otherwise one line with the
    reason: no shared cache, or the runtime's shell cannot launch Chromium (`shellBrowser` false, or `'harness'` without
    the harness, i.e. `adapter.usesEgressProxy?.() !== true`). That line tells the tester to record browser suites as
    not run, with that reason, and not to run `playwright install`.
- Leave the `browsersPath` condition (`:2731`) as it is: it does not widen the read list.

### 5. Server: `apps/server/src/commands/card-attachments.ts`

Extend the tester exception (`:288`): `p.data.source === TEST_SUITE_SOURCE || p.data.source === BROWSER_SCREENSHOT_SOURCE`.
Put both source strings in shared (`attachments/`) so the runner and the server use one constant. Nothing else changes
(same card, claim and role checks, same size limit).

### 6. Docs

- `docs/RUNNER.md`:
  - a new section "Runner browser tool (`aom browser`)" next to "Browser roles (testers) and Unix sockets": what it is;
    the browser box (namespaces, read-only browser, private profile, no worktree, home, caches, secrets or IPC);
    network (only the shift's environment ports, declared test services and the deployed target's hosts, through its
    own egress proxy); screenshots and attachments; provisioning (the runner's pinned Chromium for its own
    playwright-core, installed at runner start and by `guildwise-runner setup --with-playwright-browser`, checksum
    verified, never `playwright install`); the per-runtime table from option B; what the shift says when there is no
    browser.
  - Parity tables (Codex, "Sandbox parity of the other runtimes"): the row "Browser roles" becomes "browser tool: the
    runner's browser box; in-shell Chromium: harness box yes, Codex native no".
  - "Roles each runtime may take": the Tester row reads yes everywhere, apart from the path-limited-edit row of
    GWP-441. Rewrite the "Restrictions chosen" paragraph and the Q68 bullet that list "roles with browser".
  - State the message format "<role> needs <guarantee>; <runtime> cannot provide it because <reason>".
- `docs/ARCHITECTURE.md:2917, 2925`: `browser` becomes `shellBrowser` (informational); the browser roles are no longer
  refused.
- `docs/USER-GUIDE.md:2206`: Gemini CLI and opencode can take testers. Line 382: the browser also serves the tester's
  browser tool.

## Data model and API

No database migration. New or changed shapes:

- shared: `RuntimeGuarantees.shellBrowser` (replaces `browser`), `RoleGuarantee`, `ROLE_GUARANTEE_TEXT`,
  `RoleRefusal`, `runtimeRoleRefusal`, `backendRoleRefusal`, `agentPlacementProblem`, the `BROWSER_SCREENSHOT_SOURCE`
  constant, and the `browser` IPC method;
- runner: `browser/*` and the `aom browser` command.

The server's API is unchanged apart from the accepted attachment source. The refusal texts change. The verdicts change
only for the browser branch.

## Risks

- **Sandbox escape through the launcher or the bound folders.** The launcher, the profile and the proxy socket live
  only in a runner-private 0700 folder. Nothing in the box is agent-writable. Forwards are the browser's own.
  Screenshots are written with `O_NOFOLLOW|O_EXCL` after a realpath check. Tests below.
- **CDP pipes through bubblewrap.** Playwright needs fds 3 and 4 to reach Chromium, and the socat children must not
  hold them. Verify with the real binary (opt-in test). If the pipes are lost, the fallback is
  `chromium.launchServer` inside the box with a WebSocket on a private Unix socket, at more cost.
- **/dev/shm in the box.** bubblewrap's `--dev` gives a small `/dev/shm`. Playwright passes `--disable-dev-shm-usage`;
  keep it.
- **Pages that load third-party hosts** (fonts, CDNs, SSO) fail in the browser box. This is the same rule as the
  agent's shell. The refused hosts show in `aom browser console`; document it.
- **macOS** has no browser box (Claude Code testers there keep in-shell Playwright). Backlog suggestion: a macOS
  browser box with a sandbox-exec profile.
- **Order with GWP-441.** It edits the same `runtimes.ts` branch and the harness files. The dependency is recorded;
  build after it merges.
- **Local-model reliability** with Playwright selectors. The snapshot output prints `role`/`name` pairs, so the tester
  can write `role=button[name="..."]`. The note gives two examples.

## Tests (for the builder)

Unit, `packages/shared` (vitest):

- `harness-runtimes.test.ts`, `codex-runtime.test.ts`: the tester (`browser: true`, no `writableGlobs`, or with
  GWP-441's support) returns null on codex (harness true/false/unknown), gemini and opencode.
- A table test: every role in `BUILTIN_ROLES` × every runtime × each env gets the same allow/refuse as a frozen copy of
  the old rule, except tester/browser. This is the regression table.
- Each refusal names its guarantee (`ROLE_GUARANTEE_TEXT[...]` is in the message, "Claude Code" is not).
- `claudeBackendRoleProblem('gateway:qwen3-coder', tester)` returns null; DevOps and the CEO are still refused.
- `agentPlacementProblem` equals the union of the two checks.
- Update the existing `/browsers/` expectations for the tester to `null`.

Unit, `apps/runner`:

- `claude-backends.test.ts`: `backendRoleProblem({roleKey:'tester'})` returns null, and its text equals the shared one.
- `browser-scope.test.ts`: `urlProblem` (scheme; loopback port in or out of scope; target host; `127.0.0.2`,
  `[::ffff:127.0.0.1]`, `file:`, `chrome:`) and the private-endpoint intersection.
- `browser-box.test.ts`: the args contain `--unshare-net` and no worktree, home, cache, IPC or secrets path; the browser
  folder is read-only; the launcher closes fds 3 and 4 for the socat children; the launcher's folder is not under the
  agent's dirs.
- `browser-rpc.test.ts`, with a fake page: ops, timeouts, the output cap, redaction, and the screenshot writer refusing
  a pre-planted symlink and a `browser` link.
- `browser-status.test.ts` and `pdf` tests still green: no box (platform), missing, untrusted, libraries.
- `supervisor` tests: the note on each path (tool available or not, shell browser yes or no per runtime, with a fake
  adapter's `usesEgressProxy`); the progress line when there is no browser; the `browser` RPC refused for a builder,
  DevOps, a delegate and a scan; `close` at shift end.
- Per adapter (`claude-args`, `opencode-adapter`, `gemini-adapter`, `codex-adapter` tests): a tester shift's generated
  policy lets `aom browser open http://127.0.0.1:5173/` through (Claude `Bash(aom:*)`, opencode permission table,
  Gemini admin policy, Codex execpolicy rule).
- Opt-in real test `browser-box-real.test.ts` (`AOM_BROWSER_REAL=1`, needs bwrap, socat and the pinned build): open a
  local forward port, click, take a screenshot; a non-allowed host fails at the proxy; `file:///etc/passwd` is refused;
  a host path outside the box (for example the runner's data dir) does not exist in the box.

Server and web:

- `office-workstation.test.ts` stays green.
- `codex-runtime.test.ts` (server): `tester` moves from the refused list to the accepted one (with GWP-441). The writer
  stays refused unless GWP-441 changes it.
- Add hiring a tester on `opencode` and `gemini` (with a fake report) and on `claude-code` with `gateway:<model>`: 201.
- `card-attachments` test: the tester's own card accepts `browser screenshot`; another source, or another role, is
  refused.
- `HireDialog`/`HireSheet` tests: the tester on opencode shows no error; DevOps with a `gateway:` model shows the
  backend text (new consistency).

Not runnable by the builder; left for the tester and UAT (acceptance 3, 4, 5): the end-to-end runs on the DevBox with
opencode, the Claude Code gateway with a local model, Codex and Gemini CLI. Each records in the card thread which
sandbox hosted the browser: per the table in option B, the tool is always in the runner's browser box.

## Acceptance criteria mapped to the design

| Criterion | Design |
|---|---|
| Hire a tester on opencode | §1 removes the browser branch. The path branch is GWP-441 (dependency). |
| Hire a tester on Claude Code gateway + local model | Already allowed (F3). §1/§2 lock it with tests and make the web check the backend too. |
| opencode and gateway testers work a small card end to end with the browser | §3 `aom browser` (open, click/fill, screenshot as an attachment), §4 note; E2E on DevBox by the tester |
| Codex and Gemini end to end, with the sandbox recorded | Same tool. The table in option B is what the thread records. |
| Browser cannot reach forbidden hosts or paths | §3 box (`--unshare-net`, only private folders bound), its own proxy limited to the scope, `urlProblem`; real test |
| No silent failure for a missing Chromium | §3 status, install at start, §4 note and progress line for both the tool and the shell |
| The four checks return null for the tester; refusals name the guarantee | §1, §2 |
| Server, runner and web agree | §1 `agentPlacementProblem`, §2 callers |
| Other roles unchanged; existing tests pass | §1 keeps the branch order and substrings; regression table test |
| Docs | §6 |

## Follow-ups (outside this card)

- An MCP facade over `BrowserService`, for runtimes whose models prefer typed tools (backlog suggestion).
- A macOS browser box (sandbox-exec profile).
