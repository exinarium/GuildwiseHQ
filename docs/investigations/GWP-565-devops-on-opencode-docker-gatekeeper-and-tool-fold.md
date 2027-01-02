# GWP-565: DevOps on opencode: the Docker gatekeeper and the tool-folder write in the outer box (design)

Status: design for build. Repository: GuildwiseHQ (apps/runner, docs, apps/web help and what's new).
Group: opencode-devops. This card lands before GWP-566 (release prep in the outer box), which builds on the same outer box.
Design base: `development` at `081e77a82`.
Background: GWP-519 section 4.3a (`docs/investigations/GWP-519-devops-on-opencode-lift-the-refusals-fix-the-three.md`),
GWP-518 sections 4.6 and R4 (`docs/investigations/GWP-518-devops-on-opencode-guard-shell-that-classifies-aud.md`).

## 1. The question

GWP-519 opened opencode's outer DevOps box, but without the Docker gatekeeper and the tool-folder write. Today:

- `OpencodeAdapter.outerBoxLacks()` returns `OPENCODE_OUTER_LACKS` (both pieces lacking);
- the supervisor reads it and, for opencode, sets Docker to `unavailable` with that reason and sends no `toolchainWrite`;
- the runner's hold text and `aom toolchain ensure` (M2, M3) do not offer the tool folder;
- `startBoxed` refuses an outer start that still carries `dockerGate` or `toolchainWrite` (the backstop);
- the outer guard file is built with `dockerRoute: { kind: 'outer', docker: false }` and `toolchainWrite: null`.

So an approved opencode job that needs Docker or a new tool cannot finish. This card builds both pieces in opencode's outer
box the way Claude Code's outer box has them, and then lifts the narrowing for opencode.

The planning note asked whether the two pieces need separate gates. **Yes.** They protect different things and come from
different workstation facts: Docker from the daemon and the ceiling (`dockerGate`), the tool write from the "download tools"
tick and the folder checks (`toolchainWrite`). Each one is lifted only where its own protection is built and can open on
this computer. One being unavailable never blocks the other. This is how Claude Code works today, and the existing generic
plumbing already keeps them apart (`outerBoxLacks()` returns `{ docker?, toolWrite? }`).

## 2. Findings

### 2.1 Everything upstream of the adapter is already runtime-neutral

| Piece | Where | Runtime-neutral? |
|---|---|---|
| Docker decision of an outer run | `supervisor.ts` ~2837 (`dockerDecision`, or `unavailable` from `outerBoxLacksOf(msg).docker`) | yes; the opencode branch is only the `outerBoxLacks` read |
| `dockerGate` with owner labels (request, shift, card) | `supervisor.ts` ~3294 | yes |
| `toolchainWrite` | `supervisor.ts outerToolchainWrite` ~4161 → `runner.ts toolchainWrite()` ~5500 → `tool-box.ts toolchainWriteDir` | yes; it returns null for a runtime whose `outerBoxLacks().toolWrite` is set |
| Restore point of the tool folder before an outside run | `supervisor.ts` ~3241 → `runner.ts recordMaintenancePoints` | yes (it records `tw.dir` when a write is sent) |
| The note to the model (Docker yes/switch/unavailable, the tool dir) | `devopsOutsideNote` (supervisor ~2975) | yes |
| The hold text (GitHub hosts, "write new tools in …") | `runner.ts outsideGrantLines` ~5511 | yes; reads `outerBoxLacksOf` |
| M2/M3 and `boxRefusal` of `aom toolchain ensure` | `runner.ts toolOuterProblem` ~5539 | yes; reads `outerBoxLacksOf` |
| The guard's Docker and tool-folder rules | `devops-launch.ts devopsGuardConfig` (`dockerRoute`, `toolchainWrite`), `guard.ts toolchainVerdict`, `docker_off`, `docker_unavailable`, `off_workstation` for `-H`/`DOCKER_HOST=` | yes; the guard shell (GWP-518) runs the same classifier as the hook |
| The audit of each command | guard shell → `devops.audit` → `recordDevopsAudit` (`untrusted:<rule>`, `runner:<rule>`) | yes |

So once the opencode adapter can build both pieces, removing its `outerBoxLacks()` makes the supervisor and the runner
treat opencode exactly as Claude Code. No supervisor, runner, shared or server code changes.

### 2.2 What Claude Code's outer box does (the code to reuse)

`ClaudeCodeAdapter.startBoxedSession` (claude-code.ts ~1830-2220), Linux:

1. **Tool write, before the guard file** (~1861-1891): when `level === 'outer' && input.toolchainWrite` on Linux:
   `addToolchainWriter(localPolicyDir(), shiftId)` first (the writer lock), the `afterToolchainWriter` test hook, then the pinned
   subroots read **fresh** (`new TreePins(localPolicyDir(), …, { toolchainsRoot: tw.root }).pinnedSubroots()`, REVIEW B-1), then
   the private `openToolchainWrite(tw, nl)` (~1270-1334). It checks that `<tcRoot>` and `<tcRoot>/devops` are real folders
   owned by this account and not group- or other-writable, and opens by checked fd: `devops` read-write, each `devops/<tool>`
   that holds a pinned version read-write, and each pinned `devops/<tool>/<version>` **read-only**. Any refusal closes every fd,
   drops the writer entry, logs `WARN DevOps box: no write in the tool folder: …` and runs on without the write (fail closed,
   narrowed).
2. **The guard file** gets `dockerRoute: { kind: 'outer', docker: !!input.dockerGate }` and `toolchainWrite: tcw?.write ?? null`
   (the write that really opened, with the fresh pinned list).
3. **The grant-avoid list** includes `input.toolchainWrite.root` (~1243).
4. **The Docker gatekeeper** (~2008-2032): `mkdtempSync(join(tmpdir(), 'aom-dk-'))`, `chmod 0755`, `startDockerProxy({ socketPath:
   <dir>/docker.sock, upstream, policy: { instance, bindRoots: [cwd], roBindRoots: cardWorktreeRoots(<root>/worktrees),
   containerEgress, owner } })`. On a throw the folder is removed and the start fails.
5. **The fd order**: the Desk folder grants (once and Always) first, then the tool-folder fds (`opened.push(...tcw.folders)`),
   so a grant covering the tool folder can never re-open a pinned version read-write (R2-3). `fdBinds` use
   `writable: f.writable !== false`.
6. **The plan**: the gatekeeper's folder is in `plumbingReadPaths` (read-only), `DOCKER_HOST=unix://<dir>/docker.sock` in the
   env.
7. **Egress**: GitHub's download hosts (`impliedHosts([...SHELL_DOMAINS, ...extraAllowedDomains, ...outerEgress.hosts])`), only
   when the tool write really opened.
8. **Writers**: `holdWriters` only for the writable fds.
9. **onExit**: close the gatekeeper and remove its folder; `removeToolchainWriter`.

The direct socket is never in the box: the outer plan (`box/launch.ts boxSandbox`) binds only `.ssh` and `.gitconfig` of the
real home, and `systemRoBinds()` holds no `/run`. `devops-box-runner-built.test.ts` "inside the box the gatekeeper answers;
the real socket is not there" proves it for the shared launcher (`launchInHarnessSandbox`), which opencode uses too.

### 2.3 What opencode's `startBoxed` lacks (opencode.ts ~804-1075)

- the tool write (no writer lock, no fresh pins, no fds), and `toolchainsRoot` is only in the grant-avoid list as
  `toolchainsRoot(accountHome())`;
- the gatekeeper (no proxy, no plumbing path, no `DOCKER_HOST`);
- the guard file hard-codes `dockerRoute: { kind: 'outer', docker: false }` and `toolchainWrite: null`;
- **trap 1:** `fdBinds` are all `writable: true` (~958). With the tool write, a pinned version must be a read-only fd;
- **trap 2:** `holdWriters(opened.map(...))` (~1031) counts every fd as a writer;
- **trap 3:** the env never sets `DOCKER_HOST`, and a `DOCKER_HOST` or `DOCKER_CONTEXT` in `input.env` would pass through
  `sessionEnv()` into the box. It cannot reach the real daemon there (the socket is not mounted), but it would point the
  `docker` CLI at the wrong place. The opencode outer box should always drop both and set `DOCKER_HOST` only to the gatekeeper;
- **trap 4:** `extraHosts` never get the GitHub download hosts.

### 2.4 Audit ("audited the same way as on Claude Code")

On Claude Code the Docker gatekeeper has no audit sink of its own: `startDockerProxy`'s `onRefuse` is not wired by any
caller. What is audited is:

- each `docker …` command, through the guard (hook on Claude Code, guard shell on opencode) → `devops.audit`;
- every container the gatekeeper creates, labelled with `guildwise.devops.request`, `.shift` and `.card` from
  `dockerGate.owner` (hygiene and the DevOps log use these);
- each tool-folder write, through the guard (`toolchainVerdict`: `ok` inside `devops/` outside a pinned version,
  `toolchain_fixed` elsewhere in the tool folder), plus the restore point the runner records before the run
  (`recordOutsideRun`).

All of these come for free on opencode once the adapter passes the same `dockerGate.owner`, the same guard config and the
same `toolchainWrite`. **Do not add an opencode-only gatekeeper audit**: it would make the two runtimes differ. Wiring
`onRefuse` into the DevOps log for both runtimes is a possible follow-up (section 8). The trusted model-proxy audit
(`boxAudit`, S7) for opencode is GWP-564, not this card.

## 3. Options

| | A. Extract Claude's two pieces into shared helpers; both adapters call them (**recommended**) | B. Copy the Claude code into opencode.ts | C. Keep the lacks and send the work to Claude Code |
|---|---|---|---|
| "Reuse the existing gatekeeper and tool-folder grant code" | yes: one implementation | no: two copies of security checks that can drift | n/a (the card's ask is not met) |
| Claude Code behaviour | unchanged (pure move; the existing real-bwrap tests pin it) | unchanged | unchanged |
| Size | moderate (~120 lines moved, ~80 new in opencode) | about the same, with duplication | none |
| Risk | a move mistake in Claude's path; caught by `gate-fixes-3-box`, `gate-fixes-3-units`, `devops-subscription-box-snapshot` | drift | none, but the backlog item stays open |

GWP-518 R4 already named A ("extract `startBoxDockerGate` and `openToolchainWrite` from Claude as pure moves").

## 4. Design (option A)

### 4.1 `apps/runner/src/box/devops-launch.ts`: two helpers, moved from claude-code.ts

```ts
/** gate-fixes-3 (c, B1, S4, S6): the outer box's toolchain write (moved from ClaudeCodeAdapter, unchanged). */
export interface OpenedToolchainWrite {
  write: ToolchainWrite;                                   // with the fresh pinned list
  folders: Array<OpenedFolder & { writable: boolean }>;    // devops rw, devops/<tool> rw, pinned versions ro, in bind order
  /** Removes the writer entry (idempotent). The fds are closed by whoever holds `folders`. */
  release(): void;
}

/**
 * The whole sequence of Claude's ~1861-1891 plus `openToolchainWrite` ~1270-1334: Linux only; the writer entry FIRST, then
 * `afterWriter` (test hook), then the pinned subroots read fresh, then the checked fds. Any failure closes what was opened,
 * removes the writer entry, warns and returns null (fail closed: the run goes on without the write).
 */
export function openOuterToolchainWrite(
  tw: ToolchainWrite | null | undefined,
  o: { platform: NodeJS.Platform; shiftId: string; policyDir: string; nl: NlRoots; afterWriter?: () => void },
): OpenedToolchainWrite | null;

/** The card worktrees (`worktrees/<project>/<card>`): the roots a container may bind as a whole (moved; claude-code.ts re-exports it). */
export function cardWorktreeRoots(worktrees: string): string[];

/** R4-B2: Docker for an outer box, only through the gatekeeper; its socket in a runner-owned folder bound read-only in the box. */
export interface BoxDockerGate { dir: string; socket: string; env: { DOCKER_HOST: string }; close(): Promise<void> }

/** Claude's Linux block ~2008-2032, unchanged: mkdtemp `aom-dk-`, chmod 0755, startDockerProxy with bindRoots [cwd],
 *  roBindRoots = cardWorktreeRoots(<root>/worktrees), containerEgress, owner. A throw removes the folder and rethrows. */
export async function startBoxDockerGate(
  gate: NonNullable<ShiftStartInput['dockerGate']>,
  o: { cwd: string; worktrees: string },
): Promise<BoxDockerGate>;
```

- `NlRoots` is the `{ home, policyRoot, worktrees, runnerRoot }` shape both adapters already build (`nl` in Claude, `grantCtx().nl`
  in opencode). Use the type `openCheckedFolder` already takes.
- `ClaudeCodeAdapter` calls both helpers on Linux: `tcw = openOuterToolchainWrite(input.toolchainWrite, { platform:
  this.host.platform ?? process.platform, shiftId: input.shiftId, policyDir: localPolicyDir(), nl, afterWriter:
  this.host.afterToolchainWriter })`, `dropWriter()` becomes `tcw?.release()`, and the Docker block becomes
  `docker = await startBoxDockerGate(input.dockerGate, { cwd: input.cwd, worktrees: join(root, 'worktrees') })`. Keep the order
  of every step, the WARN texts and the `catch` around the writer (today a throw in `addToolchainWriter` or `TreePins` is
  caught and narrows). **The macOS path (`startMacBoxedSession`) is not touched**: it has no `chmod` and no tool write.
- Move `cardWorktreeRoots` and keep `export { cardWorktreeRoots } from '../box/devops-launch.ts'` in claude-code.ts (no
  importer outside it today, but it is exported).

### 4.2 `apps/runner/src/adapters/opencode.ts`

**Remove** `OPENCODE_OUTER_LACKS`, `OpencodeAdapter.outerBoxLacks()` and the backstop in `startBoxed` (~807-812). opencode now
builds both pieces, so nothing is lacking, like Claude Code, which has no `outerBoxLacks`. Keep the
`devopsWorkProblem(…, 'outer', guardShellEnv())` check right after it. Update the doc comments of `startBoxed` and
`opencodeDevopsRefusal` (they say "Docker and the tool-folder write are not built for opencode yet").

Add `afterToolchainWriter?: () => void` to `OpencodeHost` (test hook, same words as Claude's).

In `startBoxed`, outer level only (`shift && outer`), in this order:

1. **Tool write, before the guard file.**
   ```ts
   const nl = { home: this.realHome(), policyRoot: localPolicyDir(), worktrees: join(root, 'worktrees'), runnerRoot: root };
   const tcw = shift && outer
     ? openOuterToolchainWrite(shift.toolchainWrite, { platform: this.host.platform ?? process.platform,
         shiftId: shift.shiftId, policyDir: localPolicyDir(), nl, afterWriter: this.host.afterToolchainWriter })
     : null;
   ```
   Reuse `nl` inside `grantCtx()` (it builds the same object today). Add `...(shift?.toolchainWrite ?
   [shift.toolchainWrite.root] : [])` to the grant-avoid list, as Claude does.
2. **The guard config**: `outerGuardConfig` passes `dockerRoute: { kind: 'outer', docker: !!s.dockerGate }` and
   `toolchainWrite: tcw?.write ?? null`, for both the `base` and the final `cfg`.
3. **The Docker gatekeeper**, inside the existing `try`, after the guard file and before the plan:
   `docker = shift && outer && shift.dockerGate ? await startBoxDockerGate(shift.dockerGate, { cwd: input.cwd, worktrees:
   join(root, 'worktrees') }) : undefined`.
4. **The fds**: `opened = [...always, ...once, ...(tcw?.folders ?? [])]` (grants first, then the tool folder, R2-3).
   `fdBinds: opened.map((f, i) => ({ fdIndex: 3 + i, real: f.real, writable: f.writable !== false }))` (**trap 1**).
   `holdWriters(opened.filter((f) => f.writable !== false).map((f) => f.real))` (**trap 2**). The existing `finally` closes
   them all after the spawn.
5. **The plan**: `plumbingReadPaths: [guardDir, ...boxReadOnly, ...(docker ? [docker.dir] : [])]` in the final
   `boxSandbox(...)` call (the grant-avoid plan stays without it; the folder is under tmp, which a grant can never be).
6. **The env** (outer only): `delete env.DOCKER_HOST; delete env.DOCKER_CONTEXT;` then `if (docker) Object.assign(env,
   docker.env)` (**trap 3**). The inner box keeps its env as today.
7. **Egress**: `extraHosts: [...this.cfg.extraAllowedDomains, ...(egress?.hosts ?? []), ...(tcw ? impliedHosts([...SHELL_DOMAINS,
   ...this.cfg.extraAllowedDomains, ...(egress?.hosts ?? [])]) : [])]` (**trap 4**).
8. **Cleanup**. `onExit`: after `harness.cleanup()`, `await docker?.close()` and `tcw?.release()`, in the same `finally` as
   the guard folder. In the `catch` of a failed start: `await docker?.close()`, `tcw?.release()`. If the tool write opened
   but a later step before the `try` throws (the `base` guard config, `openBoxGrants`), close `tcw.folders` and release.
   Simplest: open the tool write right before the `try` and move the grant opening inside it, or wrap the pre-`try` part
   in its own `try` that releases on a throw. The builder picks one; a test covers a failed start (4.5, O6).

The inner box and chats get neither piece (no `toolchainWrite`, no `dockerGate` reach them: the supervisor sends both for
`devopsMode === 'outside'` only). Add a one-line assertion in `startBoxed` that an inner start never opens either.

### 4.3 What does not change

- `supervisor.ts`, `runner.ts`, `adapters/types.ts` (`outerBoxLacks?` stays on the interface: it is the generic way for a
  future runtime, such as the Gemini and Codex boxes, to say a piece is missing, and the GWP-519 tests drive it with a
  scripted adapter), `packages/shared`, the server, the web app.
- `box/tool-box.ts`: `toolchainWriteDir`, `addToolchainWriter`, `removeToolchainWriter`, `TreePins` are reused as they are.
  `toolBoxWritable`, `toolBoxArgs`, `toolBoxExecutor` and `ToolBoxPlan` are the recipe box, not the outer box. They are not
  touched (the card's "affected areas" lists them, but nothing there needs a change).
- `box/docker-proxy.ts`: unchanged.
- Claude Code's outer box: the same steps in the same order, through the moved helpers.

### 4.4 One small guard text (shell only)

Add `toolchain_fixed: 'grants'` to `GUARD_RULE_GUARANTEE` (guard.ts ~2997). The guard shell's refusal of a write outside
`devops/` in the tool folder then names **grant folders**, like the other write refusals. The hook text is unchanged
(`guardRefusalText`), and the "every rule in the table is a rule of the guard" test keeps passing. Optional, but it makes AC2's
refusal name its guarantee.

### 4.5 Where a piece is still missing (AC3)

Each piece is lifted on its own, only where its protection opens:

| Situation | Docker | Tool write | Where |
|---|---|---|---|
| Daemon and ceiling Docker on, request allows Docker | through the gatekeeper | — | `dockerDecision` → `gate` |
| No daemon, or the ceiling has Docker off | unavailable with the reason: the note says so, the guard refuses `docker` as `docker_unavailable` naming the reason and the approval ceiling | — | `dockerDecision` → `unavailable` |
| Request does not allow Docker | the switch: the guard asks for `--switch docker` (`docker_off`) | — | `dockerDecision` → `switch` |
| Tick on, setup done | — | `devops/<tool>/<version>` writable, pinned versions read-only | `toolchainWrite()` + `openOuterToolchainWrite` |
| Tick off | — | no write: the hold text and the note do not offer it; a write in the tool folder is refused by the guard (path rules, "grant folders") and by the box (read-only) | `toolchainWriteDir` → null |
| Tick on, but the folder check fails (group-writable, foreign owner, a link) | — | the grant is dropped with a WARN, no fds, no GitHub hosts, no `toolchainWrite` in the guard; writes there are refused as above | `openOuterToolchainWrite` → null |
| A runtime whose outer box lacks a piece (`outerBoxLacks()`) | unavailable with the runtime's reason | not sent, not offered; M2/M3 name the reason | unchanged GWP-519 plumbing |

All of these are the Claude Code behaviour today, now on opencode too. No new refusal text.

### 4.6 Data model and API

No server, schema, event or wire change. Runner internal: `openOuterToolchainWrite`, `OpenedToolchainWrite`,
`startBoxDockerGate`, `BoxDockerGate` (new exports of `box/devops-launch.ts`); `cardWorktreeRoots` moved there (re-exported);
`OpencodeHost.afterToolchainWriter` (test hook) added; `OPENCODE_OUTER_LACKS` and `OpencodeAdapter.outerBoxLacks` removed;
`GUARD_RULE_GUARANTEE.toolchain_fixed` added.

### 4.7 Docs (only the lines this card makes false)

- `docs/RUNNER.md` ~2014 and ~2030 (matrix rows): drop "(no Docker or tool-folder write there yet)". ~4405 (the opencode
  bullet): replace the "opencode's outer box has no Docker gatekeeper and no tool-folder write yet …" sentence with: the outer
  box reaches Docker only through the runner's gatekeeper and writes new tools only in the DevOps tools folder, as on Claude
  Code (the same helpers). ~4407 (Tests): name O1-O3, O7 and the renamed runner cases.
- `docs/USER-GUIDE.md` ~2463: the same cell as RUNNER.md ~2030.
- `apps/web/src/help/articles/devops-and-hygiene.md` ~43: drop "opencode's outer box has no Docker and cannot add tools to the
  tool folder yet, so those jobs need Claude Code"; say that after your yes, Docker (through the gatekeeper, when Docker is on
  for the request) and new tools in the DevOps tools folder (with "download tools" on) work on opencode as on Claude Code.
- What's new: a new `apps/web/src/whats-new/entries/<date>-devops-opencode-docker-tools.md` in the format of
  `2026-12-22-devops-runtime-refusals.md` (title, date, `audience: owner`, `help: /help/devops-and-hygiene#devops-engineer`):
  "DevOps on opencode can now use Docker and install tools after your yes".

## 5. Tests

Unit tests run without a network. The real-bwrap ones skip without bubblewrap, as `gate-fixes-3-box.test.ts` does.

| # | File | What |
|---|---|---|
| O1 | `apps/runner/test/opencode-devops-box.test.ts` (fake launch) | **Docker.** Start a fake upstream (an `http` server on a unix socket in tmp that answers `_ping` with `OK` and records each request). `startOuter({ dockerGate: { upstream, instance: 'i', containerEgress: false, owner: { requestId: 'out1', shiftId: 's1' } }, devopsGuard: {…, access: { …ACCESS, allowDocker: true } } })`. Assert: the launch's `sandbox.readonly` holds the gatekeeper folder and never `writable`; `cmd.env.DOCKER_HOST === unix://<that folder>/docker.sock`; a request on that socket reaches `_ping` (`OK`), `GET /v1.45/info` gets 403 from the gatekeeper; a `POST /containers/create` that the gate allows reaches the upstream with the `guildwise.devops.request=out1` and `guildwise.devops.shift=s1` labels (see `docker-proxy-labels.test.ts` for a body the gate accepts); the guard file has `access.allowDocker: true` and `dockerSwitchOnly: true`; after the session the folder is gone and the socket refuses. **Without** `dockerGate`: no `DOCKER_HOST` in the env even when `input.env` has `DOCKER_HOST` and `DOCKER_CONTEXT`, `access.allowDocker` false in the guard, no gatekeeper folder. The inner box (`devopsBox: true`) never gets either. |
| O2 | same file | **Tool write.** A tool folder in tmp-home (as `gate-fixes-3-box`'s `outerRun`: `devops/old/1.0` pinned through `TreePins` in a policy dir set by `AOM_RUNNER_POLICY_DIR`, folders 0755). `startOuter({ toolchainWrite: { root: tc, dir: tc/devops, pinned: [] } })` with `afterToolchainWriter` reading the writer lock. Assert: the lock holds `s1` during the start and is gone after the session; `fdBinds` = the Always grant first, then `devops` (rw), `devops/old` (rw), `devops/old/1.0` (**writable: false**); the guard file's `toolchainWrite` = `{ roots: [tc], dirs: [tc/devops], pinned: [tc/devops/old/1.0] }` (the fresh read, not the empty snapshot); `extraHosts` contain `GITHUB_ASSET_HOSTS` (`release-assets.githubusercontent.com`); `holdWriters` got only the writable folders (check through `grantFolders`/the writer record the existing tests use). **Broken grant** (`chmod 0775` on `tc`): the session starts, no tool fds, no `toolchainWrite` in the guard, no GitHub asset hosts, the lock is released. |
| O3 | same file | **Guard decisions on the launched config** (`runGuardShellCheck`, as the GWP-518 test "judges the outer box commands" does): `mkdir -p <tc>/devops/jq/1.7` → 0; `touch <tc>/node/x` → 2, `toolchain_fixed` (and "grant folders" with 4.4); `touch <tc>/devops/old/1.0/x` → 2; `docker ps` → 0 with Docker allowed, 2 `docker_off` (switch) without; `docker -H unix:///var/run/docker.sock ps` and `DOCKER_HOST=unix:///var/run/docker.sock docker ps` → 2. Every row is reported to the audit sink. |
| O4 | same file | **Flip** the GWP-518/519 case "refuses Docker and the tool-folder write in the outer box …" into O1/O2 (it now starts). **Replace** the `outerBoxLacks` assertion in "opencodeDevopsWork maps …" with `expect('outerBoxLacks' in w.adapter).toBe(false)` (like Claude Code). Drop the `OPENCODE_OUTER_LACKS` import. |
| O5 | same file | **Failed start leaves nothing behind**: a `dockerGate` whose `upstream` is fine but a `launch` hook that throws → the gatekeeper folder is removed, the writer lock is released, every fd is closed (no `/proc/self/fd` growth, or the folder's `opened` stubs see `close`). |
| O6 | `apps/runner/test/opencode-devops-runner.test.ts` | Keep the three "with the guard shell" cases: they test the **generic** lacks path through `BoxScripted.outerBoxLacks()`. Rename `LACKS` to runtime-neutral wording, say so in the describe title ("a runtime whose outer box lacks Docker and the tool write"), and fix the file's header comment. **New**: a `BoxScripted` with no `outerBoxLacks`, policy `{ toolInstall: true, docker: 'rootless' }` (or the setup `quiet-approvals-runner.test.ts` ~1140 uses for a gate), an approved opencode job with `allowDocker: true` → the outer input carries `dockerGate` (with `owner.requestId`) and `toolchainWrite.dir === <toolchains>/devops`; the note says "Docker: yes, through the runner's Docker gatekeeper" and names the tool dir; `outsideGrantLines(msg)` contains "write new tools in"; `toolchainEnsure` M2 offers `aom devops-outside`. Same with the ceiling's Docker off → `dockerGate` absent, `devopsGuard.dockerUnavailable` set (the reason). |
| O7 | new `apps/runner/test/opencode-devops-outer-real.test.ts` (real bwrap; skip without it) | Through `OpencodeAdapter.start` with the real `launchInHarnessSandbox` (no `launch` hook) and a fake opencode binary (`host.boxedBin`) that runs probes and exits. (1) **Docker**: a fake daemon socket outside the box; in the box `curl --unix-socket "$gate" …/_ping` → `OK`, `…/info` → 403, `test -e <real socket>` → hidden. (2) **Tool folder**: the `PROBES` of `gate-fixes-3-box.test.ts` (new version written; pinned version not written, not added to, not renamed, not removed; `<tc>/node` not writable). **Trap**: the fake CLI is started by the box's launcher, never through the guard shell, but a `#!/bin/sh` script on a host where `/bin/sh` is bash would hit the shim, which refuses a non-`-c` call. Give the fake CLI the shebang `#!/run/aom-guard/bash` (it only runs inside the box) or make it a node script. The probes run directly, not through `$SHELL -c`: they test the box boundary; the guard decisions are O3. |
| O8 | `apps/runner/test/devops-guard-shell.test.ts` | Add T-table rows for a config with `toolchainWrite` and `dockerRoute` outer + Docker on: the O3 rows. The hook and the shell must decide alike (the existing loop asserts it). If 4.4 is built, add `toolchain_fixed` to the "shell names the guarantee" assertions. |
| R1 | regression (Claude Code) | Unchanged and green: `gate-fixes-3-box.test.ts` (real bwrap, writes through the moved helper), `gate-fixes-3-units.test.ts`, `gate-fixes-3-runner.test.ts`, `devops-box-runner-built.test.ts` (gatekeeper in the box, real socket hidden), `devops-subscription-box-snapshot.test.ts`, `claude-guard.test.ts`, `devops-guard*.test.ts`, `quiet-approvals-runner.test.ts` (Docker gate on the outer start), `maintenance-verbs.test.ts`. |
| R2 | regression (GWP-518/519 guard tests) | `opencode-devops-box.test.ts` (all cases besides O4's two), `opencode-devops-runner.test.ts`, `guard-shell.test.ts`, `guard-shell-sandbox.test.ts`, `devops-guard-shell.test.ts`, `devops-guard-matrix.test.ts`, `devops-box-messages.test.ts`. |
| R3 | regression (tool box) | `tool-box-dns.test.ts`, `tool-pin-lib-box-real.test.ts`, `toolchain-ensure.test.ts`, `devops-install.test.ts`. Then `pnpm -C apps/runner typecheck` and the runner unit suite. |

E2E: none. `e2e/tests/devops-runtimes.spec.ts` does not cover Docker or the tool folder. No E2E spec changes.

**Manual (tester or owner, devbox, optional):** on opencode with a local model, an approved request "run `docker ps` and
install jq 1.7 into the DevOps tools folder": `docker ps` answers through the gatekeeper; the new
`devops/jq/1.7` exists; the DevOps command log has both commands (`untrusted:<rule>`).

## 6. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| 1 Docker request runs in opencode's outer box; every call through the gatekeeper; direct socket refused | 4.1 `startBoxDockerGate`, 4.2 steps 3, 5, 6 (gate folder read-only, `DOCKER_HOST` only to the gate, inherited `DOCKER_HOST`/`DOCKER_CONTEXT` dropped); the real socket is never mounted (2.2); `-H` and `DOCKER_HOST=` refused by the guard | O1, O3, O7(1), O8, R1 (`devops-box-runner-built`) |
| 2 Toolchain install writes only to the granted tool folder; writes elsewhere refused | 4.1 `openOuterToolchainWrite` (devops rw, pinned ro, fd order after the grants), 4.2 steps 1, 2, 4, 7; guard `toolchainVerdict`; 4.4 names the guarantee | O2, O3, O7(2), O8, R1 (`gate-fixes-3-box`) |
| 3 Lifted only where both protections are in place; otherwise refused with a reason | each piece is lifted on its own (section 1); `outerBoxLacks` removed for opencode because it builds both; every remaining "missing" case keeps its reason (4.5) through the unchanged generic plumbing | O1 (no gate), O2 (broken grant), O6 (lacks path, ceiling Docker off) |
| 4 Gatekeeper decisions and tool-folder writes audited as on Claude Code | the same guard config and audit path (guard shell → `devops.audit`), the same container labels (`dockerGate.owner`), the same restore point (`recordOutsideRun`); no opencode-only audit (2.4) | O1 (labels), O3 (audit entries), O6 (`toolchainWrite` sent, so `recordOutsideRun` gets the dir) |
| 5 Tool-box, guard-shell and Claude Code DevOps tests still pass | pure moves (4.1); Claude Code untouched otherwise (4.3) | R1, R2, R3 |

## 7. Risks

- **K1 Move mistake in Claude Code's path.** The extraction touches the code that opens writable fds into the tool folder.
  Mitigation: keep the step order, the WARN texts and the catch exactly; `gate-fixes-3-box.test.ts` (real bwrap, B-1 race,
  R2-3) and `devops-subscription-box-snapshot.test.ts` must pass unchanged. If bubblewrap is not available in the builder's
  sandbox, say so in the handoff so the tester runs them.
- **K2 fd order and writability in opencode.** A pinned version bound read-write would let the box change an approved tool.
  Mitigation: traps 1 and 2 in 4.2; O2 asserts `writable: false` on the pinned fd; O7 proves it with bwrap.
- **K3 Leaks on a failed start** (a gatekeeper socket folder, a writer lock that blocks `toolchain approve` until the next
  runner start). Mitigation: 4.2 step 8; O5.
- **K4 Textual conflicts.** GWP-564 (model-proxy audit) and GWP-563 (scan in the inner box) edit `startBoxed` too. Same
  builder, same group. GWP-566 builds on this card and comes after it.
- **K5 Docs say "not yet".** RUNNER.md, USER-GUIDE.md and the help article say opencode's outer box has no Docker and no tool
  write. They become false with this card (section 4.7).

## 8. Recommendation and follow-ups

Build in this order: 4.1 (moves, then R1 green), 4.2 (opencode), 4.4, the tests O1-O8, the regression set, then the docs.

Size: about 120 moved lines, about 80 new lines in opencode.ts, about 30 removed, about 350 lines of tests (one new
real-bwrap file), and docs. It touches security-relevant fd and socket code in two adapters, so it is recorded as large.

Follow-ups (not this card; the BA decides):

- Wire `startDockerProxy`'s `onRefuse` into the DevOps log for both runtimes, so a refused Docker API call shows next to the
  command that made it.
- The macOS outer box of Claude Code has no tool-folder write (unchanged here).
