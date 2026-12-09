# Runner sandbox hardening: Claude Code version check, Gemini/opencode session folders, minimal environment inside the box

Backlog items: 0200d833-5760-4eaa-9b17-0ccb2365a559 (A), ac595ca0-9c94-454d-bd2c-9896f5d245cb (B),
8c769f13-33d2-4cba-a83c-cd435db4fe31 (C).

## Question

1. **A.** The Claude Code sandbox minimum (2.1.257) is checked by hand and rejects 2.2.0 to 2.2.256. How do we fix it with
   the existing `versionAtLeast` helper, without changing what is refused below 2.1.257?
2. **B.** Can a Gemini or opencode box write another live session's folder under `<home>/aom-sessions`, and how do we
   close it the way the Codex change did?
3. **C.** What is still missing for "minimal host env everywhere" after GWP-74 and GWP-107? Which glibc names should be
   refused by CI and stripped for deploys, and how do the two lists stay as one?

## Findings

### A. Claude Code version check

`apps/runner/src/adapters/claude-code.ts:1440-1455` (`capabilities()`):

```ts
const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(r.stdout));
...
const major = Number(m[1]);
const minor = Number(m[2]);
let ok = major > 2 || (major === 2 && minor >= 1);
if (this.cfg.sandbox !== 'off' && !(major > 2 || (major === 2 && minor >= 1 && Number(m[3] ?? 0) >= 257)))
  ok = false;
```

- With the sandbox on, `2.2.0`, `2.2.256` and also `2.3.5`, `2.10.0` fail because `patch >= 257` is applied to every
  minor of major 2. `3.x` passes.
- This is the only copy. `sandboxStatus()` (`:892`), `assertCanRun()` (`:852`) and `assertScanSandbox()` (`:858`) check
  bubblewrap/socat, not the version. `cli.ts:688` is an unrelated git version check.
- `versionAtLeast` is already imported (`:108`) and used for `SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION` (`:417`, `:440`).
- There is no reason text for the version: `capabilities()` returns `available: false` with `sandbox`/`sandboxReason`
  from `sandboxStatus()`, which does not depend on the version. "Same reason text as before" is satisfied as long as
  those fields stay as they are.
- `versionAtLeast('2.1', '2.1.257')` is `false` (missing patch = 0), the same as the old code for `2.1` without a patch.

### B. Gemini and opencode session folders

Gemini (`gemini.ts`):

- `run()` (`:1020-1027`) opens the own folder with `openSessionDir(join(geminiHomeOf(sb), AOM_SESSIONS_DIR), id)`.
- `launchSpec()` (`:961-1001`): `writable: [ghome]`, `readonly: [...toolchains, bin, script dir, install dirs, addDirs, ...ownPaths]`.
- `runPrepared` (`:1119-1122`) passes `[own.dir, instructionsFile?]` as `ownPaths`.

opencode (`opencode.ts:451-458, 555-576`): `writable: [ohome]`, `readonly: [..., own.dir]`.

`harnessMounts` / `harnessBwrapArgs` (`sandbox/harness-sandbox.ts:176-178, 207-222`) bind each existing path and then
sort the mounts by destination length (parents first). So today the box has:

```
<home>                          rw
<home>/aom-sessions/<own key>   ro    (the whole own folder, skills.json included)
```

**B3 answer: Gemini is only half protected.** The GWP-126 note is right that Gemini (and opencode) bind the whole own
folder read-only. That still holds in code (`gemini.ts:1119-1122`, `opencode.ts:574`). But the other live sessions'
folders, and `<home>/aom-sessions` itself, are writable through `<home>`. Both adapters need the change. The GWP-126 note
already said this: "Gemini and opencode share the sibling-session gap".

Neither CLI needs to write under `aom-sessions/`. The runner writes every session's own folder on the host, before the
launch (`prepareHome`, `leaseSkills`) and removes it at the end (`own.remove()`), outside the box. Neither CLI's own state
lives there: Gemini writes `.gemini/` and opencode writes `config/`, `data/`, `cache/` and `state/` under the home.

### C. Minimal environment

GWP-107 has been merged (`8aa054bd`, merge `e1f347ad`, in this base). It already did the first half of backlog item
8c769f13:

| Launch | Host env of `bwrap` today | How |
|---|---|---|
| Worktree preparation installs | minimal (PATH, HOME, LANG, LC_ALL, TMPDIR) | `checkLaunch` is always minimal; `withExtraEnv` puts `IN_PROJECT_ENV`/`TRUST_LOCKFILE_ENV` into fd 3 |
| Regression units | minimal | `checkLaunch` → `capture()` |
| Run steps, services, stop commands | minimal | `RunManager.launch` → `bwrapHostEnv` + `fdArgs` |

`minimal-host-env.test.ts:335-470` already asserts this for all three. `supervisor.ts` needs no change (and the
`minimalHostEnv: true` flags at the handoff and conflict sites are no-ops kept for compatibility).

**What is still open is the environment inside the box.** The fd-3 block (`--clearenv` + `--setenv`) is built from
`RunManager.baseEnv(true)` (`manager.ts:1337-1372`):

```ts
if (sandboxed) Object.assign(out, scrubEnv(process.env));
```

`scrubEnv` (`runs/sandbox.ts:223-237`) is a **deny-list** copy of the runner's whole environment. It drops `AOM_*`,
`CLAUDE*`/`ANTHROPIC*`, names that look like secrets (`SECRETISH`), the SSH/Docker/Kube sockets and `DBUS_*`. Anything
else goes into every sandboxed check, CI step, install, regression unit and service: `LD_PRELOAD`, `LD_LIBRARY_PATH`,
`NODE_OPTIONS`, `BASH_ENV`, `GLIBC_TUNABLES`, `MALLOC_*`, `TZDIR`, `HOSTALIASES`, `npm_config_*` from a `pnpm start`, and
any unknown variable. The existing CI test even says so ("the inner env keeps it as today", `minimal-host-env.test.ts:180`).
So the card's AC ("FOO_SECRET and LD_PRELOAD do not reach each of the three kinds of launch") is **not** met today:
`FOO_SECRET` is dropped by `SECRETISH`, but `LD_PRELOAD` reaches the child through fd 3.

What those launches really need from the host, and where it comes from today:

| Need | Today | After this card |
|---|---|---|
| `PATH` (toolchains first) | `scrubEnv` + `deps.pathDirs` | host `PATH` + `deps.pathDirs` (unchanged logic) |
| HOME, TMPDIR, XDG_*, .NET switches, `cacheEnv` | set by `baseEnv(true)` | unchanged |
| Offline package-manager env | `offlineEnv()` in `checkLaunch` | unchanged |
| Locale, time zone, CA bundles | `scrubEnv` | named: `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` (the list `installEnv` already uses) |
| Proxy (services use the host network) | `scrubEnv` | named: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` and the lower-case forms |
| Who am I (`getpass`, some build tools) | `scrubEnv` | named: `USER`, `LOGNAME`, `SHELL` |
| Toolchain roots (`DOTNET_ROOT`, `JAVA_HOME`, `GOPATH`, ...) | `scrubEnv`, only if the runner's own env had them | the registry's resolved toolchain env (`ToolchainRegistry.resolve().env`), plus host values of the `ENV_ALLOW` names that pass `checkEnvVar` |
| Playwright browsers | `deps.browsersPath` | unchanged |
| Step/service/CI/check variables | `extraEnv` | unchanged |

macOS: `ServiceLauncher.sandboxAvailable()` is `false` off Linux (`runs/sandbox.ts:269`), so every `RunManager` launch on
macOS is `off` and uses `scrubbedEnv()` / `baseEnv(false)`. This card does not change the unsandboxed path. **Gap to note
on the card:** on macOS (and Linux with the sandbox off or unavailable under `best_effort`+`allowUnsandboxed`) checks,
installs, regression units and services still get the scrubbed host env. That is a separate decision (there is no box to
protect there, only the deny-list).

### C3. glibc lists

`packages/shared/src/delivery/ci.ts:40-63` already has one shared definition:

- `GLIBC_LOADER_ENV` (`GLIBC_TUNABLES`, `GCONV_PATH`, `LOCPATH`) + `GLIBC_LOADER_ENV_PREFIXES` (`MALLOC_`) → `isGlibcLoaderEnv`
- `GLIBC_UNSECURE_ENV` (`NLSPATH`, `HOSTALIASES`, `RES_OPTIONS`, `LOCALDOMAIN`, `TZDIR`, `GETCONF_DIR`) → `isGlibcUnsafeEnv` = loader ∪ unsecure

Users:

- CI refusal: `isCiReservedEnv` → `isGlibcUnsafeEnv` (definition lint, GitHub importer, and `ciOwnEnv` in
  `ci/run-jobs.ts:28-40`). **All six are already refused by CI.**
- Toolchain registry: `checkEnvVar` → `isGlibcUnsafeEnv` (`toolchain/registry.ts:112`). Run step `--env` uses the same
  `checkEnvVar` (`manager.ts` `checkEnv`).
- Deploy strip: `isStrippedDeployVar` → **`isGlibcLoaderEnv` only** (`policy/deploy-pin.ts:85-92`). GWP-107 chose the
  four loader names on purpose ("stripping TZDIR or LOCALDOMAIN from deploys was not asked for"). This card asks for the
  same list in both places.
- The comment in `ci/run-jobs.ts:25-26` and the docstring in `deploy-pin.ts:57-60` name only the four loader names.

## Options

### A

- **A1 (recommended).** A small exported helper with named constants, used by `capabilities()`. Tested as a table, plus
  one adapter test through `capabilities()`.
- A2. Inline `versionAtLeast(m[0], '2.1.257')` in `capabilities()`. Smaller, but the boundary table could then only be
  tested through a fake binary per version.

### B

- **B1 (recommended).** Add `join(home, AOM_SESSIONS_DIR)` to the `readonly` list of both adapters, before the own
  folder. Uses the existing harness lists; the mount sort puts the parent first, so the own bind still applies.
- B2. Bind every sibling folder read-only one by one. Misses sessions that start later. Rejected.

### C1/C2 (environment inside the box)

- **C-a (recommended).** Replace `scrubEnv(process.env)` in the sandboxed branch of `baseEnv` with an allow-list
  (`sandboxHostEnv`): host `PATH`, the named locale/CA, proxy and identity variables, the toolchain env from the registry
  and the host values of the `ENV_ALLOW` toolchain-root names. One change covers every sandboxed `checkLaunch`
  (installs, regression units, handoff checks, CI steps) and every `launch` (steps, services, stop commands).
- C-b. Keep `scrubEnv` and also drop loader names (`LD_*`, `DYLD_*`, glibc, `NODE_OPTIONS`, ...). Smaller risk of
  breaking a build, but it still passes the whole host env as a fallback, which the card forbids (C2).
- C-c. A per-launch `inheritHostEnv` opt-out. Rejected: no production launch needs it, and GWP-107 removed the same kind of
  switch for the `bwrap` env as a footgun. Each launch can still be configured with `extraEnv` (explicit names and values).
  A launch that turns out to need a host variable gets it by name in `sandboxHostEnv` (or `extraEnv`), with a comment.

### C3

- **C3-a (recommended).** Add all six to the deploy strip: `isStrippedDeployVar` calls `isGlibcUnsafeEnv`, the same
  function CI refusal uses. They are in the same class as the four (they redirect file lookups of glibc: message catalogs,
  host aliases, resolver options and domain, time-zone files, getconf data). A deploy that set one of these on purpose is
  very unlikely, and the runner's own values of these names should not change how a deploy script resolves names or time.
- C3-b. Leave some out (for example `TZDIR`). Nothing in the code or the ledger needs one of them, so there is no reason
  to keep a second list.

## Recommendation

A1, B1, C-a and C3-a. Build in order A → B → C, each as its own commit; A must merge or cherry-pick on its own.

## Design

### Part A (commit 1, backlog 0200d833)

`apps/runner/src/adapters/claude-code.ts`, next to `SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION`:

```ts
/** Oldest Claude Code the runner drives at all. */
export const CLAUDE_MIN_VERSION = '2.1';
/** Oldest Claude Code with the permission/sandbox settings the runner writes (blockReadsOutsideWorkingDirectories). */
export const CLAUDE_SANDBOX_MIN_VERSION = '2.1.257';

/** Does this Claude Code version meet the runner's minimum for this sandbox mode? */
export function claudeVersionSupported(version: string, sandbox: SandboxMode): boolean {
  if (!versionAtLeast(version, CLAUDE_MIN_VERSION)) return false;
  return sandbox === 'off' || versionAtLeast(version, CLAUDE_SANDBOX_MIN_VERSION);
}
```

In `capabilities()`, replace `const major/minor`, the `let ok = ...` and the sandbox `if` with:

```ts
this.cliVersion = m[0];
let ok = claudeVersionSupported(m[0], this.cfg.sandbox);
```

The rest (`sb.state === 'unavailable'`, `anyUsable`, the returned `version: m[0]`, `sandbox`, `sandboxReason`) stays.
`versionAtLeast(v, '2.1')` is the same test as the old `major > 2 || (major === 2 && minor >= 1)`, so nothing changes
for the base minimum or for `sandbox: 'off'`. `SandboxMode` is exported by `adapters/claude-policy.ts:36`.

Tests (`apps/runner/test/claude-args.test.ts`, which already tests `instructionArgs` versions, or a new
`claude-version.test.ts`):

1. Table on `claudeVersionSupported(v, 'required')`: `2.0.999` false, `2.1.256` false, `2.1` false, `2.1.257` true,
   `2.1.300` true, `2.2` true, `2.2.0` true, `2.2.100` true, `2.2.256` true, `2.3.0` true, `2.10.0` true, `3.0.0` true.
   With `'off'`: `2.1.0` true, `2.0.999` false. Add a one-line comment that the `2.2.x` rows fail on the old comparison
   (`patch >= 257` applied to every minor).
2. Through `capabilities()`: the fake-binary pattern of `claude-auth.test.ts:277-337` (`AOM_CLAUDE_SMOKE=1`, a credentials
   file in `home`, the fake prints `<v> (Claude Code)` for `--version`), with
   `ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'best_effort', allowUnsandboxed: true })` and `pathVar` pointing at an
   empty folder in the adapter host. Then `sandboxState` is `unsandboxed`, so the version gate is the only thing that
   decides. `2.2.0`, `2.2.256`, `3.0.0` → `available: true`. `2.1.256`, `2.0.999` → `available: false`, and
   `sandbox`/`sandboxReason` equal what the same adapter reports for `2.1.257` (the reason did not change).

### Part B (commit 2, backlog ac595ca0)

`apps/runner/src/adapters/gemini.ts`, `launchSpec()`, in the `readonly` array, before `...ownPaths`:

```ts
// the folder of all sessions is read-only: another live session's own folder (its skills.json) cannot be created,
// changed or removed from this box; the own folder is its own (read-only) bind below it
join(ghome, AOM_SESSIONS_DIR),
...ownPaths,
```

`apps/runner/src/adapters/opencode.ts`, `runIn()`, the `readonly` array, before `own.dir`:

```ts
// the folder of all sessions is read-only: another live session's folder cannot be changed from this box
join(ohome, AOM_SESSIONS_DIR),
// GWP-77: the session's own files, a read-only bind inside the writable home
own.dir,
```

`AOM_SESSIONS_DIR` is already imported in both files. The own folder keeps its mode (read-only, as today). The mount sort
in `harnessBwrapArgs` puts `<home>` (rw), then `<home>/aom-sessions` (ro), then `<home>/aom-sessions/<key>` (ro). The path
exists at launch because `openSessionDir` created the own folder inside it. Folders the runner creates later for other
sessions show up read-only in the box. Do not change `codex.ts`, `claude-code.ts` or `read-only-dirs.ts`
(`sandboxReadEntries` is for reference folders with secret masking, not for this).

Tests:

1. `gemini-adapter.test.ts` and `opencode-adapter.test.ts`: capture the `HarnessLaunch` through `host.launch` (as the
   existing tests do) and assert `l.sandbox.readonly` contains `join(<home>, 'aom-sessions')` and the own folder, and
   that `l.sandbox.writable` is unchanged (`[home]`). Then build `harnessBwrapArgs({ ...l.sandbox, proxySocket, bridgePort: 3128, hiddenFromShell: [] })`
   and assert the index of `--ro-bind <home>/aom-sessions` is below the index of the own folder's `--ro-bind`, and both
   are after `--bind <home>`.
2. Real bwrap (skipped without bwrap, like `codex-adapter.test.ts:1520-1580`), for each adapter: create a sibling
   `<home>/aom-sessions/other.x/skills.json` on the host, start a waiting session, build the args and run a shell script
   in the box. Expect: reading the own `skills.json` works; writing, appending, truncating, removing and renaming over
   the sibling's `skills.json` all fail; `mkdir <home>/aom-sessions/forged` and `touch <home>/aom-sessions/new` fail;
   `mv` of the own folder fails; writing in the own folder still fails as today (read-only). Check on the host that the
   sibling file is unchanged and nothing new exists under `aom-sessions`.

### Part C (commit 3, backlog 8c769f13)

#### C1/C2: allow-list environment inside the box

1. `apps/runner/src/runs/sandbox-env.ts` (dependency-free leaf): move the locale/CA list here and add the proxy and
   identity lists:

   ```ts
   /** Locale, time zone and CA settings a sandboxed process may take from the runner's environment. */
   export const HOST_LOCALE_CA_ENV = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'] as const;
   /** The workstation's proxy (services use the host network). */
   export const HOST_PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'] as const;
   /** Who the process runs as (getpass, some build tools). */
   export const HOST_IDENTITY_ENV = ['USER', 'LOGNAME', 'SHELL'] as const;
   ```

   `devops/dependency-install.ts:530` `PASS` becomes `HOST_LOCALE_CA_ENV` (import it; same names, no behaviour change).
   The install box keeps its own proxy and does not take `HOST_PROXY_ENV`.

2. `apps/runner/src/runs/sandbox.ts`, next to `scrubEnv` (keep `scrubEnv` for the unsandboxed path and its other users):

   ```ts
   /**
    * What a sandboxed check, install, CI step, regression unit or service takes from the runner's environment: named
    * variables only, never a copy of the whole environment (no LD_*, glibc, NODE_OPTIONS or unknown variables).
    * HOME, TMPDIR, the caches and the offline switches are set by the caller.
    */
   export function sandboxHostEnv(parent: NodeJS.ProcessEnv, toolchainEnv: Record<string, string> = {}): Record<string, string> {
     const out: Record<string, string> = {};
     if (parent.PATH) out.PATH = parent.PATH;
     for (const k of [...HOST_LOCALE_CA_ENV, ...HOST_PROXY_ENV, ...HOST_IDENTITY_ENV]) {
       const v = parent[k];
       if (v) out[k] = v;
     }
     // toolchain roots the owner set for the runner (JAVA_HOME, DOTNET_ROOT, ...), checked like a registered toolchain's
     for (const k of ENV_ALLOW) {
       const v = parent[k];
       if (!v) continue;
       try { checkEnvVar(k, v); out[k] = v; } catch { /* not a plain tool path: left out */ }
     }
     // the registered and detected toolchains (already checked by the registry) win over the runner's own values
     Object.assign(out, toolchainEnv);
     return out;
   }
   ```

   `ENV_ALLOW` and `checkEnvVar` come from `toolchain/registry.ts` (already imported there for `SECRETISH`).

3. `apps/runner/src/runs/manager.ts`:
   - `RunManagerDeps`: add `toolchainEnv?: () => Record<string, string>` ("variables of the registered and detected
     toolchains, already checked by the registry").
   - `baseEnv(sandboxed)`: in the sandboxed branch replace `Object.assign(out, scrubEnv(process.env))` with
     `Object.assign(out, sandboxHostEnv(process.env, this.deps.toolchainEnv?.() ?? {}))`. The PATH merge with
     `pathDirs`, `PLAYWRIGHT_BROWSERS_PATH` and the fixed sandbox values stay after it, as now. The unsandboxed branch
     does not change.
   - Add a comment at `baseEnv` saying there is deliberately no way to inherit the whole host environment: a launch that
     needs more passes it by name (`extraEnv`, or a named entry in `sandbox-env.ts` with the reason).
   - `bwrapHostEnv`, `checkLaunch` and `launch` need no other change. `bwrapHostEnv` keeps reading `baseEnv(true).PATH`.
4. `apps/runner/src/runner.ts:1216`: wire `toolchainEnv: () => this.toolchains.resolve().env` next to `pathDirs`.
5. `supervisor.ts`, `toolchain/prepare-worktree.ts`, `checks/regression-units.ts`, `checks/run.ts`: **no change**.
   GWP-107 already routes all three launch kinds through `checkLaunch`/`launch`. This keeps the card clear of GWP-168,
   which edits `supervisor.ts` around `conflictPreMoveChecks`.

Opt-outs: none. No launch is known to need a host variable outside the lists above. If the real install in a fresh
worktree (AC, test plan 6) fails for a missing variable, add that name to the right list in `sandbox-env.ts` with a
comment saying which tool needs it, and record it on the card. Do not add a fallback to the whole env.

#### C3: one glibc list for refusal and strip

- `apps/runner/src/policy/deploy-pin.ts`: import `isGlibcUnsafeEnv` instead of `isGlibcLoaderEnv`, and use it in
  `isStrippedDeployVar`. Update the docstring of `STRIPPED_DEPLOY_ENV`: "plus every glibc variable a CI job may not set
  either (`isGlibcUnsafeEnv`: GLIBC_TUNABLES, GCONV_PATH, LOCPATH, MALLOC_*, NLSPATH, HOSTALIASES, RES_OPTIONS,
  LOCALDOMAIN, TZDIR, GETCONF_DIR)".
- `apps/runner/src/ci/run-jobs.ts:25-27`: update the comment to name `isGlibcUnsafeEnv` (no code change; `ciOwnEnv`
  already uses `isCiReservedEnv`).
- `packages/shared/src/delivery/ci.ts`: no code change. Keep `isGlibcLoaderEnv` exported (shared package API). Optional:
  in the `GLIBC_UNSECURE_ENV` comment say that deploy stripping uses the same list.

#### Tests for C

`apps/runner/test/minimal-host-env.test.ts`:

1. Extend `MARKERS`/`stubMarkers` with `FOO_SECRET=1`, `NODE_OPTIONS=--require=/x.js`, a non-empty `LD_PRELOAD` (for
   example `libnone-test.so`; the tests use `fakeSpawn`, nothing real is loaded) and the six glibc names. Note that
   `LD_PRELOAD` is stubbed as `''` today, which proves nothing for an allow-list that skips empty values.
2. In the three GWP-107 tests (worktree preparation installs, regression units, run step and service launch), also assert
   that no marker is in `setenvs(fd3)` (today they only check the `bwrap` env). This is the AC "does not reach each of
   the three kinds of launch".
3. In the same tests, stub `LANG=en_US.UTF-8`, `HTTPS_PROXY=http://proxy.test:3128`, `JAVA_HOME=/opt/jdk` and give the
   `RunManager` a `toolchainEnv: () => ({ DOTNET_ROOT: '/opt/dotnet' })` dep. Assert in fd 3: `PATH` starts with the
   toolchain bin, `npm_config_cache` (from `cacheEnv`), `LANG`, `HTTPS_PROXY`, `JAVA_HOME`, `DOTNET_ROOT`.
4. A unit test of `sandboxHostEnv`: only allow-listed names pass; an `ENV_ALLOW` name whose value looks like a secret is
   left out; the toolchain env wins over the host value.
5. Update the CI test comment at line 180 ("the inner env keeps it as today") since the inner env no longer copies the
   runner's env; the test can now also stub the glibc names on the host and expect them absent inside.

C3 (`packages/shared/test/ci-definition-env.test.ts` and `apps/runner/test/policy-gate.test.ts`, where GWP-107 put the
deploy-strip tests):

6. `it.each` over the six names: a CI definition that sets each one is refused with "the variable X is managed by the
   runner", and `ciOwnEnv` drops it.
7. `it.each` over the six names: `stripDeployEnv({ X: 'v', KEEP: '1' }, '/usr/bin')` drops X and keeps KEEP.
8. One drift test: for every name in `GLIBC_LOADER_ENV`, `GLIBC_UNSECURE_ENV` and `MALLOC_ARENA_MAX`,
   `isStrippedDeployVar(n)` and `isCiReservedEnv(n)` are both true.

## Data model / API

No wire, schema or config change. New exports: `claudeVersionSupported`, `CLAUDE_MIN_VERSION`,
`CLAUDE_SANDBOX_MIN_VERSION` (claude-code.ts); `HOST_LOCALE_CA_ENV`, `HOST_PROXY_ENV`, `HOST_IDENTITY_ENV`
(sandbox-env.ts); `sandboxHostEnv` (runs/sandbox.ts). New optional dep `RunManagerDeps.toolchainEnv`.

## Risks

- **C changes what every sandboxed check, CI step and service sees.** A project whose build relied on a host variable
  outside the lists (for example `GRADLE_USER_HOME`, `PIP_INDEX_URL`, `DISPLAY`) loses it in the box. Mitigation:
  toolchain roots come from the registry and `ENV_ALLOW`; the tester runs a real install, handoff checks, regression units
  and one service (test plan 6). Fix any miss by name, never by a fallback.
- Proxy values are passed as they were before (they can hold a proxy password). This keeps today's behaviour; it does
  not widen anything.
- `SHELL`, `USER` and `LOGNAME` are passed although `RESERVED` forbids a toolchain to set them. That is fine: they come
  from the runner's own environment, not from a toolchain, and they were passed before.
- C3 strips `TZDIR`, `LOCALDOMAIN`, `RES_OPTIONS`, `HOSTALIASES`, `NLSPATH` and `GETCONF_DIR` from deploys. A deploy that set
  one of these on purpose would silently lose it. This is unlikely; write it in the commit message.
- B: if a future Gemini or opencode version wanted to write under `aom-sessions/`, it would fail with EROFS. Neither does
  today (their state folders are elsewhere in the home).
- A: none beyond the table. The parsed version string can be `2.2` (no patch), which now passes the sandbox minimum,
  correctly.
- File overlap: none with GWP-168 (no `supervisor.ts` change).

## Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| A: 2.2.0, 2.2.100, 2.2.256, 3.0.0 available with the sandbox on | `claudeVersionSupported` | A table + `capabilities()` test |
| A: 2.1.256, 2.0.999 unavailable, same reason; 2.1.257 available | same; `sandbox`/`sandboxReason` untouched | A table + `capabilities()` compares reason fields |
| A: only `versionAtLeast(..., '2.1.257')`, no hand-written comparison | `major`/`minor` removed from `capabilities()` | review |
| A: test fails against the old comparison | 2.2.x rows | A table |
| B: write to sibling skills.json and create under aom-sessions fail | ro bind of `<home>/aom-sessions` | B real-bwrap test |
| B: own folder unchanged, session runs | own bind unchanged (ro) and after the parent | B unit + real-bwrap test, existing adapter tests |
| B: unit test of bind and order | `readonly` list + `harnessBwrapArgs` index order | B unit test |
| C: three kinds minimal by default; FOO_SECRET and LD_PRELOAD do not reach | host env already minimal (GWP-107); fd-3 env now allow-listed (`sandboxHostEnv`) | C tests 1-3 |
| C: existing tests pass; real install works | no caller change | full runner unit suite; tester: test plan 6 |
| C: glibc decision, refused and stripped, test each | all six; `isStrippedDeployVar` → `isGlibcUnsafeEnv` | C tests 6-8 |
| Backlog ids on card and commits | one commit per part, id in each message | — |

## Notes for the card

- B3: Gemini is not fully protected. Its own folder has been a read-only bind since GWP-77 (`gemini.ts:1119-1122`), but
  sibling folders are writable through `<home>` (`launchSpec` `writable: [ghome]`, no bind of `aom-sessions`). Both
  adapters get the change.
- C1: GWP-107 already made the `bwrap` host env minimal for all three launch kinds. This card closes the remaining part:
  the environment inside the box.
- C3 decision: all six glibc names are refused by CI (already, via `isGlibcUnsafeEnv`) and are now stripped for deploys
  through the same function.
- macOS gap: `RunManager` has no sandbox on macOS, so these launches keep the scrubbed host env there (unchanged).
