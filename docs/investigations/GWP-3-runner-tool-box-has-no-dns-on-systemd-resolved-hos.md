# GWP-3: the runner tool box has no DNS on systemd-resolved hosts

## Question

On a default Ubuntu workstation `/etc/resolv.conf -> ../run/systemd/resolve/stub-resolv.conf`. The tool box
(`apps/runner/src/box/tool-box.ts`) starts from an empty root, binds `/usr` and `/etc` and shares the host network, but
nothing under `/run`. Inside the box the link dangles, so every lookup fails: `npm install -g pnpm@12.8.1` ends with
`EAI_AGAIN registry.npmjs.org`, and the dependency step (`pnpm install` per repository) retries for its whole 30-minute
timeout. How do we give the tool box name resolution without loosening it, fail fast when the host has no usable
resolver, and give the dependency step a plain timeout?

## Findings

1. **Only one runner-built box shares the host network namespace with `--share-net`: the tool box** (`toolBoxArgs`,
   tool-box.ts:667-689). A grep of `apps/runner/src` finds `--share-net` there only.
2. **The run sandbox already solves this** (`apps/runner/src/runs/sandbox.ts`). It binds `/` read-only, masks
   `/run/systemd` and similar paths with a tmpfs, and then `resolverMount()` (sandbox.ts:115) re-opens exactly the
   resolved resolver file read-only. A dangling or missing file gives a warning and no bind. A folder is never bound
   (resolved's sockets live next to the stub file), and neither is anything under the runner root, the home secrets or
   `/run/user/<uid>`. `apps/runner/test/run-sandbox-dns.test.ts` covers it through `sandboxCommand`. The planning note
   said nothing reaches it: that test does. Its warning text is asserted (`/^run sandbox: DNS unavailable, …/`), so the
   run sandbox's wording must stay byte-identical.
3. `resolverMount()` reasons in terms of *masked* system paths: the target counts as hidden when it lies under one of
   them. The tool box is the other way round. Everything is hidden except what it binds (`/usr`, `/etc`, the
   `/bin`/`/lib*` links, the plan's folders). So the function needs one small, optional generalisation: "a target
   outside every visible root is hidden too". It does not need a second implementation.
4. **Binding the one file is enough.** With `--share-net` the box is in the host's network namespace, so the stub
   resolver at `127.0.0.53` is reachable. In the box, glibc reads `/etc/resolv.conf` (the host's link, via the `/etc`
   bind), follows it to `/run/systemd/resolve/stub-resolv.conf`, and finds the bound file there. bwrap creates the
   missing parent folders on the box's tmpfs root. `nss-resolve` (the varlink socket) stays unavailable, and nsswitch
   falls back to `dns`. `/etc/hosts` and `nsswitch.conf` stay as they are.
5. **The timeout is already there, but it is silent.** `installDependencies` (ensure.ts:432-434) runs each step with
   `timeoutMs: 30 * 60_000`. `realExecutor` (exec.ts) passes that to execa. On a timeout execa sends SIGTERM to bwrap,
   then SIGKILL after 5 s (`forceKillAfterDelay` default). bwrap is started with `--die-with-parent` and its own PID
   namespace (`--unshare-all`), so the whole tree inside the box dies with it. But `ExecResult` has no `timedOut`
   field: the step reports `exit code 1` or a truncated npm log, and the user sees "hangs for > 10 minutes", then a
   meaningless failure.
6. **Where network steps run in the environment check** (all through `deps.exec`/`depsExec`, which are tool-box
   executors on Linux, runner.ts:2756/2765):
   - recipe-step tool installs (`ensureTool`, ensure.ts:794: this is `npm install -g … pnpm@…`);
   - `rustup toolchain install` (`ensureRustToolchain`, ensure.ts:575);
   - dependency steps (`installDependencies`, ensure.ts:432).
   The probes (`node --version`, `pnpm --version`, …) go through the same executor and need no network. The
   checksum-verified user installer (`installerExecutor`) runs outside the box and is not affected.

## Options

### A. Where the DNS check lives

| Option | For | Against |
| --- | --- | --- |
| A1. Fail every tool-box command when the resolver is unusable | trivial | breaks the offline probes; on a host without resolv.conf nothing could even be checked |
| A2. **An `ExecOptions.needsDns` flag; the tool-box executor refuses a flagged command at once** | precise; the three network call sites opt in; the probes keep working; testable with a fake base executor (it is never called) | three call sites to touch |
| A3. A precheck in `ensureEnvironment` (a `deps.dnsProblem()` hook) | one place | ensure.ts would have to know about the box; the message would be produced far from the box that causes it |

**Choose A2.** The check runs where the box is built, from the same `resolverMount()` result that decides the bind, so
the bind and the refusal can never disagree.

### B. What to bind

| Option | For | Against |
| --- | --- | --- |
| B1. **The resolved file only** (`/run/systemd/resolve/stub-resolv.conf`) | the minimum; what `resolverMount()` already returns; satisfies "only the resolver target" | if resolved replaces the file by rename, the box holds the old inode, which does not matter for a box that lives one command |
| B2. The folder `/run/systemd/resolve` | survives a rename | exposes resolved's varlink socket `io.systemd.Resolve`; `resolverMount()` refuses folders on purpose |

**Choose B1.**

### C. The shared module

Move `resolverMount()` and `under()` to **`apps/runner/src/box/resolver.ts`**. It depends only on `node:fs` and
`node:path`, so there is no import cycle: `runs/sandbox.ts` and `box/tool-box.ts` both import it.

## Recommendation and design

### 1. `apps/runner/src/box/resolver.ts` (new, moved code)

```ts
import { readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve as resolvePath, sep } from 'node:path';

export const under = (p: string, dir: string): boolean => p === dir || p.startsWith(dir + sep);

export interface ResolverMount {
  /** The real resolver file to bind read-only at the same path. */
  bind?: string;
  /** Why name resolution cannot work: `<resolvConf> <why>` (each caller adds its own prefix). */
  problem?: string;
}

/**
 * (doc comment moved from runs/sandbox.ts, plus:) `visible`: for a box built from an empty root, the roots it binds;
 * a target outside all of them is hidden like one under `systemMasked`.
 */
export function resolverMount(
  resolvConf: string,
  systemMasked: readonly string[],
  otherMasked: readonly string[],
  visible?: readonly string[],
): ResolverMount {
  const unavailable = (why: string): ResolverMount => ({ problem: `${resolvConf} ${why}` });
  // … body unchanged from sandbox.ts:123-147, with one change:
  //   const dir = systemMasked.find((m) => under(real, m))
  //     ?? (visible && !visible.some((v) => under(real, v)) ? dirname(real) : undefined);
}
```

- Every `why` string stays exactly as it is today ("points into masked …", "points at …, which does not exist",
  "does not exist", "points into a masked path (…)", "… is not a regular file", "… cannot be read").
- `runs/sandbox.ts`: delete `under` and `resolverMount`, import them from `../box/resolver.ts`, and in `bwrapSetup`
  map the result:
  `if (m.bind) args.push('--ro-bind', m.bind, m.bind); warning = m.problem ? \`run sandbox: DNS unavailable, ${m.problem}\` : undefined;`
  This gives the same arguments and the same warning text as today. `run-sandbox-dns.test.ts` and the other
  run-sandbox tests pass without edits.

### 2. The tool box (`apps/runner/src/box/tool-box.ts`)

- `ToolBoxPlan` gets a test hook: `resolvConf?: string` (default `/etc/resolv.conf`).
- New exported helper:

```ts
export const NO_DNS = 'no DNS inside the tool box';
const BOX_SYSTEM_ROOTS = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64'];

/** What name resolution needs in the tool box (empty root, `--share-net`): the resolver file to bind, or why there is none. */
export function toolBoxResolver(plan: ToolBoxPlan): ResolverMount {
  const conf = plan.resolvConf ?? '/etc/resolv.conf';
  // the folder holding resolv.conf is bound (/etc), so a plain file or a link inside /etc needs nothing
  const visible = [...new Set([...BOX_SYSTEM_ROOTS, dirname(conf)].map((p) => realOr(p) ?? p))];
  // never re-opened: the user's runtime dir and the account home (runner data, credentials)
  const other = ['/run/user', accountHome()];
  return resolverMount(conf, [], other, visible);
}
```

  (`accountHome` comes from `../toolchain/user-install.ts`, or use `userInfo().homedir` directly if that import
  creates a cycle. `realOr` already exists in tool-box.ts:228.)
- `toolBoxArgs(plan, cwd)`: after the `/bin…/lib64` loop and before `/etc/ssh`, add
  `const dns = toolBoxResolver(plan); if (dns.bind) args.push('--ro-bind', dns.bind, dns.bind);`.
  With a plain `/etc/resolv.conf` (or one linked inside `/etc`, `/usr`) the arguments are identical to today.
- `toolBoxExecutor(...).run`: before `base.run`:

```ts
if (opts.needsDns) {
  const dns = toolBoxResolver(plan);
  if (!dns.bind && dns.problem)
    return { exitCode: 1, stdout: '', stderr: `${NO_DNS}: ${dns.problem}` };
}
```

  The bwrap and npm processes are never started. Without `needsDns` (the probes), nothing changes.

Example message on the reported failure mode (dangling link):
`no DNS inside the tool box: /etc/resolv.conf points at /run/systemd/resolve/stub-resolv.conf, which does not exist`.

### 3. `ExecOptions` / `ExecResult` (`apps/runner/src/toolchain/exec.ts`)

- `ExecOptions.needsDns?: boolean`: "the command resolves host names (downloads). A box without DNS refuses it at
  once." Every executor except the tool box ignores it, so `realExecutor` and test fakes need no change.
- `ExecResult.timedOut?: boolean`: `realExecutor` sets `...(r.timedOut ? { timedOut: true } : {})`. execa 10 sets
  `timedOut` and keeps the partial output.

### 4. The environment check (`apps/runner/src/toolchain/ensure.ts`)

- New constant, exported: `export const DEPENDENCY_INSTALL_TIMEOUT_MS = 20 * 60_000;`. **20 minutes is the
  recommended default.** A cold `pnpm install` of a large monorepo (a few thousand packages) takes about 2-8 minutes on
  an ordinary link. The same step also runs `dotnet restore`, `cargo fetch` and Gradle/Maven fetches, which can reach
  10-15 minutes cold. 20 minutes keeps a margin, and the real cause of the reported hang (DNS) now fails in
  milliseconds. The builder states the value in the PR.
- `EnsureDeps.dependencyTimeoutMs?: number` (a test hook; default the constant).
- `installDependencies` (line 432): `timeoutMs: deps.dependencyTimeoutMs ?? DEPENDENCY_INSTALL_TIMEOUT_MS`, plus
  `needsDns: true`. After the run:

```ts
if (r.timedOut) {
  const last = lastLine(r.stderr) || lastLine(r.stdout) || 'no output';
  const msg = `dependency install for ${run.name} stopped after ${duration(timeoutMs)}: ${last}`;
  log(`  ${msg}`);
  out.push({ ...base, status: 'failed', detail: msg.slice(0, 500),
             fix: `Run "${step.cmd} ${step.args.join(' ')}" in ${run.localPath} to see why it is slow, then check again.` });
  break;
}
```

  `duration(ms)` gives "<n> minutes" (or "<n> seconds" under a minute, so the shortened timeout in the test reads
  well). `lastLine` is the last non-empty line, trimmed, and at most about 200 characters.
- Add `needsDns: true` to the recipe-step run in `ensureTool` (line 794) and the `rustup` run in
  `ensureRustToolchain` (line 575). Leave their 30-minute timeouts alone (out of scope).
- For a DNS refusal (stderr starts with `NO_DNS`), use a specific fix text instead of "Run … yourself":
  `Name resolution does not work on this computer: make /etc/resolv.conf point at an existing file (is systemd-resolved running?), then check again.`
  This applies in `installDependencies` and in the recipe-step branch of `ensureTool`, where `lastErr` already carries
  the message into `detail`.
- The report needs no schema change. `ToolReport.detail` (max 2000) carries the message and the `summary` repeats it
  ("Not ready: pnpm install (dependency install for app stopped after 20 minutes: …)").

### 5. Audit of the boxes with network access (for the PR description)

| Box | Network | Decision |
| --- | --- | --- |
| Tool box (`box/tool-box.ts`: recipe and deps boxes of the environment check) | `--share-net`, resolves names itself | **gets the shared resolver mount** (this card) |
| Run sandbox (`runs/sandbox.ts` `sandboxCommand`: run services, handoff checks with `network:'host'`, release docs prep, `RunManager.launch/checkLaunch`) | host network | already uses `resolverMount()`; only the import changes, the arguments are unchanged |
| Run sandbox with `network:'none'` (handoff checks, worktree preparation) | `--unshare-net` | no lookups, no change (already skipped today) |
| DevOps dependency install (`devops/dependency-install.ts`, `runDependencyChange`) | `sandboxCommand(network:'none')` + egress proxy over a Unix-socket bridge | names are resolved by the proxy in the runner process on the host: no change. Its copy-in/copy-out boxes (`--unshare-all`, no `--share-net`) have no network |
| Harness / agent / DevOps boxes (`sandbox/harness-sandbox.ts`, `box/launch.ts` `boxSandbox`, `adapters/harness-session.ts`) | `--unshare-net` + egress proxy | the proxy resolves on the host: no change |
| bwrap probes (`box/bwrap.ts` `probeBwrap`, `runs/sandbox.ts` network probe, harness-session self-test) | none / `--unshare-net` | no lookups, no change |
| `sandbox/sandbox.ts` | not a bwrap box (agent folders and environment) | not applicable |

### 6. Tests (`apps/runner/test`)

- **New `box-resolver.test.ts`**: `resolverMount()` called directly: a stub link into a masked dir binds the file; a
  plain file gives `{}`; dangling gives a problem with "points into masked"; missing gives "does not exist"; a folder
  target gives "not a regular file"; a target in `otherMasked` gives a problem. The `visible` mode: a target outside
  the visible roots binds the file, and one inside gives `{}`.
- **Tool-box DNS tests** (new `tool-box-dns.test.ts`, reusing the fake host idea of `run-sandbox-dns.test.ts`:
  `<tmp>/etc/resolv.conf`, `<tmp>/run/systemd/resolve/stub-resolv.conf`, and `plan.resolvConf` pointing at the fake):
  - (a) symlink into `<tmp>/run/systemd/resolve`: `toolBoxArgs` contains `--ro-bind <stub> <stub>`; no argument
    equals `<tmp>/run`, `<tmp>/run/systemd`, `<tmp>/run/systemd/resolve`, `/run` or `/run/user`; no `--bind` of it.
  - (b) plain file: `toolBoxArgs(planWithFake)` deep-equals `toolBoxArgs` for the same plan with a second plain fake
    (or: no argument starts with `<tmp>/run`, and the bind count equals the baseline).
  - (c) dangling: `toolBoxExecutor(spyBase, plan).run('npm', [...], { needsDns: true })` resolves with exitCode 1 and
    stderr `^no DNS inside the tool box: .*resolv\.conf points at .*, which does not exist$`, and `spyBase.run` was
    **never called**. The same call without `needsDns` does reach the base executor (the probes keep working).
- **Timeout**:
  - `exec` level: `realExecutor.run('sh', ['-c', 'sleep 30'], { timeoutMs: 300 })` returns `timedOut: true` well
    under 10 s.
  - ensure level (in `toolchain-ensure.test.ts` style): the `Machine` returns
    `{ exitCode: 1, stdout: 'Progress: resolved 10', stderr: '', timedOut: true }` for the pnpm install line;
    `dependencyTimeoutMs: 1000`. The report has `status: 'failed'` with detail
    `dependency install for app stopped after 1 seconds: Progress: resolved 10` (the exact plural wording is the
    builder's choice), and `summary` contains it. Assert that the executor received `timeoutMs: 1000` and
    `needsDns: true`.
  - Optional, real bwrap (skipIf no bwrap, like `tool-pin-lib-box-real.test.ts`): a deps box running
    `sh -c 'sleep 60 & sleep 60'` with `timeoutMs: 500` returns `timedOut` within about 6 s. This proves the box tree
    ends.
- Run the whole runner unit suite. Existing tool-box tests use `toContainEqual`/indexes, so a host with a
  systemd-resolved link (the CI or dev machine) only adds one bind and they stay green.

## Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| Symlink into /run/systemd/resolve → target `--ro-bind`, no /run, no /run/user | `toolBoxResolver` + `toolBoxArgs`; test (a) |
| Plain file → arguments unchanged | `visible` includes `dirname(resolvConf)`; test (b) |
| Dangling → "no DNS inside the tool box: <reason>" at once, npm never started | `needsDns` refusal in `toolBoxExecutor`; test (c) |
| `resolverMount()` in one place, both import it, run-sandbox tests unchanged | `box/resolver.ts`; sandbox.ts maps `problem` to the old warning text |
| Dependency step stops at its timeout, kills, plain message with the repository, shown in the check | `DEPENDENCY_INSTALL_TIMEOUT_MS`, `ExecResult.timedOut`, the message in `installDependencies`; timeout tests |
| PR lists every network box and the decision | the audit table above (copy it into the PR) |
| Ubuntu workstation: Check again installs pnpm 12.8.1, deps, Ready | the file bind makes the stub resolver reachable; manual test by the tester/owner |
| No new path beyond the resolver target; proxy unchanged | the only new argument is `--ro-bind <file> <file>`; no proxy file touched |

## Risks and limits

- **Link chains through a path the box lacks.** The bind is at the *real* path. If `/etc/resolv.conf` reached it
  through an intermediate link outside `/etc`/`/usr` (for example `-> /var/run/x` with `/var/run -> /run`), the box
  has no `/var/run` and the link would still dangle. systemd-resolved (Ubuntu, Debian, Fedora, Arch), NetworkManager
  (`/run/NetworkManager/resolv.conf`), the old resolvconf package (via `/etc/resolvconf/run`) and WSL
  (`/mnt/wsl/resolv.conf`) all link directly or through `/etc`, so this is accepted. Not required: a hop-by-hop check
  that reports such a chain as `no DNS …` could follow later.
- **The stub file is replaced by rename**: the box holds the old inode only for the life of one command. No effect.
- **Home-based resolver files are refused** (`accountHome()` is in `otherMasked`). This is deliberate (the runner data
  and credentials live there). The message names the path.
- **Children outside a box** (macOS / non-Linux, where `deps.exec` is `realExecutor`): execa kills the main process
  only. On Linux, the environment the bug is about, the box's PID namespace ends the whole tree. A process-group kill
  in `realExecutor` would touch every caller and is out of scope.
- The run sandbox's resolved-file logic is shared now: a later change to it affects both boxes. That is the point of
  sharing it, and both test files guard it.

## Manual test (tester or owner, Ubuntu with systemd-resolved)

1. Remove the hand-installed pnpm 12.8.1 from the toolchains folder and the hand-installed `node_modules`.
2. Press **Check again**: pnpm 12.8.1 installs in the tool box, the dependency step completes, Ready.
3. Optional, on a test machine: point `/etc/resolv.conf` at a missing file. Check again shows
   `no DNS inside the tool box: …` within seconds.
