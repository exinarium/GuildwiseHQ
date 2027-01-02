# GWP-519: DevOps on opencode: lift the refusals, fix the three box messages, tidy the DevOps role checks (design)

Status: design for build, revised after GWP-518 landed (section 10). Repository: GuildwiseHQ (packages/shared,
apps/runner, docs, apps/web help).
Group: opencode-devops. GWP-518 (guard shell) has merged (`c46941748`). GWP-520 (docs) comes after this card.
Design base: `development` at `ca800b065`; the assumptions were re-checked against `c46941748`.

## 0. Revision after GWP-518 landed (read first)

| # | Assumption | Holds? | What the landed code does | Change to this design |
|---|---|---|---|---|
| A1 | 518 adds an outer level to the opencode DevOps launch, reached by tests only, that throws when the shim cannot be bound | **in part** | `OpencodeAdapter.startBoxed` builds the outer box when `!devopsBox` (guard shell over `guardShellPaths()`, guard file read-only in `<configDir>.guard`, once and Always grants by fd, `outerEgress`, `guardConfig`/`grantContext`/`grantFolders` on the session). `start()` reaches it only with the test hook `OpencodeHost.outerBox`. It throws `runtime_role_refused` when no bash can be covered, and `harnessBwrapArgs` throws too. **But the Docker gatekeeper and the tool-folder write are not built: `startBoxed` refuses an outer start that carries `dockerGate` or `toolchainWrite`** ("refused, never narrowed"). | New 4.3a. The supervisor passes `toolchainWrite` to every outer run when the "download tools" tick is on, and `dockerGate` when Docker is allowed. Without 4.3a, every approved opencode job on such a workstation would be refused **after** the yes. The supervisor decides both upstream from the adapter's `outerBoxLacks()`. The adapter's refusal stays as the backstop. |
| A2 | 518 exposes a workstation probe for the guard shell | **no** | There is no named probe. `startBoxed` checks `!guardShellPaths().length` inline, and the shim needs `realShellPath()` and `selfCommand('aom')`. | Use the "if wrong" path: add `devopsGuardShellProbe()` in `box/devops-launch.ts` (4.2). `startBoxed` and `guardShellMissing()` both call it, so there is one check. |
| A3 | 518's guard tests cover the three guarantees on the opencode outer box | yes | `opencode-devops-box.test.ts` "judges the outer box commands with its own guard file": `ssh` held (approval ceiling, `aom devops-approval`), a write in a card worktree refused (`card_worktree, worktree protection`), a write outside the grants refused (`grant folders`). The approved command runs on the next start. There are also `guard-shell.test.ts` (shim), `guard-shell-sandbox.test.ts` (bwrap args, ancestor-bind order) and `devops-guard-shell.test.ts` (hook and shell decide alike, fail closed). | none |
| A4 | 518 leaves `devopsWorkProblem(opencode,'outer')`, `opencodeDevopsRefusal` and the runner gates unchanged | yes | No change in `packages/shared`, `runner.ts`, `supervisor.ts` or `devops-route.ts`. `start()` gained the `outerByHook` bypass. | Remove the `OpencodeHost.outerBox` hook and its bypass (4.2). The 518 tests that use `world({ outerBox: true })` now reach the outer box without it. The case "without it the outer start is refused" flips to "starts". |
| A5 | 518's outer launch passes `privateEndpoints` like the inner one, or not at all | yes | Both levels pass `[...store.endpoints(), ...(outer ? outerEgress.privateEndpoints : [])]`. `outerEgress.privateEndpoints` is always `[]`. | As planned: `devopsBoxPrivateEndpoints(routes, store.endpoints())`, concatenated with `egress.privateEndpoints` (kept, empty) (4.5). |
| A6 | The guard shell audits through `recordDevopsAudit`, so opencode outer commands show in the DevOps command log | yes | The shim runs `aom devops-guard --shell-check`. That sends `devops.audit` over the box's IPC socket. The supervisor records it through `recordDevopsAudit(inBoxAuditParams(...))`: allowed entries are kept as `untrusted:<rule>`, refused ones are dropped and re-judged by `runnerRefusals` with the session's `guardConfig` (recorded as `runner:<rule>`). If the runner does not answer within 15 s, the shell check refuses the command. | none for AC7. Note: the model-proxy audit (S7, `boxAudit`) is wired for Claude Code only. opencode's adapter ignores `input.boxAudit`. That is not needed for the evidence; it goes on the backlog (section 7, R6). |

Everything else below is the original design. Only 4.2, 4.3a (new), 4.5, the tests and sections 7 and 9 change.

## 1. The question

GWP-443 left DevOps on opencode in the runner's **inner** box only. Everything that needs the **outer** box (an approved
job above the ceiling, the resume of one, an `aom devops-outside` ask) is refused, because opencode had no per-command
guard. GWP-518 adds that guard (the guard shell). This card:

1. lifts the opencode refusal on the strength of the GWP-518 guard tests, and fails closed where the guard shell
   cannot run;
2. fixes the three box messages that still offer `aom devops-outside` to a session that cannot use it;
3. removes the DevOps role checks that GWP-443 left dead or duplicated;
4. decides whether the opencode DevOps box should get `privateEndpoints`;
5. proves the change end to end on devbox.

Scope (CEO decision on the card, 2026-12-22): lift for the **outer box only**. Scan and release prep keep their named
refusals on opencode. Follow-ups on the backlog: "DevOps scan on opencode in the inner box" and "Box the release-prep
shift".

## 2. Findings

### 2.1 Where opencode DevOps is refused today

| Place | What it refuses on opencode | After this card |
|---|---|---|
| `runtimes.ts devopsRuntimeProblem` | nothing (`RUNTIME_GUARANTEES.opencode.devopsBox: true`) | unchanged |
| `runtimes.ts runtimeRoleRefusal` (DevOps branch) | nothing (calls `devopsRuntimeProblem`) | unchanged |
| `runtimes.ts devopsWorkProblem(opencode, _, w)` | `outer`: approval ceiling ("opencode starts its shell where the runner cannot check each command…"); `scan`: all three guarantees; `prep`: approval ceiling | `outer`: **null** (the runtime has the guard shell); `scan` and `prep`: unchanged (section 3.2) |
| `policy/devops-route.ts devopsRouteProblem` → `runner.ts` ~4842 | routes `outside` and `hold` of a request (work `outer`) | allowed, except where the guard shell cannot run on this workstation (fail closed, 4.3) |
| `runner.ts holdOutside` ~5296 (backstop) | every `aom devops-outside` that reaches the runner | same rule as above |
| `supervisor.ts devopsOutside` ~5545 | the ask in the box | same rule as above |
| `opencode.ts opencodeDevopsRefusal` (from `start`) | `!devopsBox` (outer, except with the 518 test hook), scan, prep, no `boxRequestId` | outer is started in the outer box; the rest unchanged; the hook is removed |
| `opencode.ts startBoxed` (518) | an outer start with `dockerGate` or `toolchainWrite`; a host with no bash to cover | kept as the backstop; the supervisor no longer sends either to opencode (4.3a); the bash check moves into the probe (4.2) |
| `opencode.ts startChat` | an unboxed DevOps chat | unchanged (chats are inner box only, as on Claude Code) |

The **server** and **web** do not refuse DevOps on opencode today. Hiring, `assertRuntimeFitsRole`, `sandboxGate` and
the pickers call `runtimeRoleProblem` / `agentPlacementProblem`, which already return null for DevOps on opencode.
`e2e/tests/devops-runtimes.spec.ts` already expects DevOps on opencode with no refusal. So the lift is a runner and
`devopsWorkProblem` change only. No server code changes.

### 2.2 The box messages that offer the outside path

`aom devops-outside` (`OUTSIDE_HINT`) appears in six runner messages. Three are already gated on "can this runtime work
outside the inner box" (`outerProblemOf` / `devopsWorkProblem(..., 'outer')`):

- `devopsBoxNote(outerProblem)` (`devops/requests.ts` ~261; supervisor ~2768);
- `boxRefusal(what, outerProblem)` (supervisor ~3944, ~4038; runner ~5720);
- `devopsOutside` usage text (supervisor ~5547): only reached after the gate.

**The three that are not gated**, so they offer `aom devops-outside` to an opencode session that cannot use it (the
backlog item):

| # | Where | Text today |
|---|---|---|
| M1 | `apps/runner/src/shifts/supervisor.ts` ~7486 (an `aom devops-approval` from inside the box is rejected) | "You work inside the safety box: an approval is not asked from here. If the request needs something the box does not allow, run \`aom devops-outside …\`." |
| M2 | `apps/runner/src/runner.ts` ~5741 (`toolchainEnsure`, a catalogued tool the project does not need, no repository) | "\<Tool\> is not needed by this project: use \`aom devops-outside …\`" |
| M3 | `apps/runner/src/runner.ts` ~5775 (`toolchainEnsure`, the ensure report has no such tool) | same text as M2 |

No unit test pins these texts today (grep of `apps/runner/test` and `e2e`).

**Margaret's tension, resolved.** Once the outer refusal is lifted, `outerProblemOf(opencode)` becomes null. The gated
messages then offer `aom devops-outside` to opencode. That is **correct**: on opencode, as on Claude Code, the yes
continues the request in the runner-built **outer box** (with the guard shell). It does not run it unboxed.
`routeDevopsShift`'s only unboxed path (a `hold` when the box is missing but "not broken") cannot be reached by
opencode, because `OpencodeAdapter.boxMissing` exists, so `boxBroken` is true whenever the box is missing and the
request is refused and parked (`cause: 'box'`). So "do not offer the outside (unboxed) path" means two things:

1. every box message decides the way out from **one** rule (the same outer problem). Where the outer box cannot run
   (no guard shell on this workstation, or a runtime or backend without one), it never names `aom devops-outside` and
   says what to report instead;
2. where the way out is offered, the text says that the yes continues **in the outer safety box**. It never says "outside
   the box" in a way that suggests an unboxed run.

M2 and M3 are about installing a tool, and on opencode the outer box cannot write the tool folder (A1, 4.3a). So their
way-out problem is the outer problem, or else the adapter's tool-write lack (4.4).

### 2.3 The DevOps role checks left after GWP-443

- `HARNESS_REFUSED_ROLES` is `[]`. Its branch in `runtimeRoleRefusal` (runtimes.ts 244-248) can never fire.
  `CODEX_REFUSED_ROLES` (codex.ts 58) aliases it. Neither is read by any non-test file in apps/ or packages/ (grep).
- `backendRoleRefusal` (runtimes.ts 391-400): its first condition is `role.isDevops || HARNESS_REFUSED_ROLES…`. The only
  production caller is `claudeBackendRoleProblem`, which handles DevOps **before** calling it. So it always returns null
  in production. It is reached directly only from `claude-backends.test.ts:372` and `role-guarantees.test.ts:81`. Its
  message ("works with the owner's own Claude login") is the stale wording GWP-443 retired.
- `ROLE_GUARANTEE_TEXT.own_guard` ("its own guard and full workstation access") is used only by those two dead
  messages. Its `RoleGuarantee` key `own_guard` is still the tag of the DevOps branch of `runtimeRoleRefusal`.
- DevOps identity is checked five ways: `role.isDevops || role.roleKey === 'devops'` (runtimes ~225, ~409), a
  hard-coded `{ roleKey: 'devops', isDevops: true }` (runtimes ~365), `isDevops === true` (opencode `assertRole`),
  `input.devopsGuard || input.kind === 'devops' || input.agent.isDevops` (opencode `start`), and
  `isDevops || roleKey === 'devops'` (opencode `startChat`).
- opencode decides its DevOps work twice. `opencodeDevopsRefusal` repeats `devopsWorkProblem`'s branches by hand
  (prep, scan, unboxed, outer). GWP-518 added a third place: the `outerByHook` comparison in `start()`.
- The runner and the supervisor each compute the outer problem their own way: `devopsWorkProblem(rt, model, 'outer')` is
  called inline in runner.ts (two places), as a module function in supervisor.ts, and through
  `devopsRouteProblem` for routing.

### 2.4 privateEndpoints in the opencode DevOps box (question 5)

Both opencode DevOps levels (after GWP-518) get the owner's **whole** private-endpoint list:
`opencode.ts startBoxed: privateEndpoints = [...store.endpoints(), ...(egress?.privateEndpoints ?? [])]`. The outer part
is always `[]`. That list is used in two places in the egress proxy (`sandbox/egress-proxy.ts`):

1. **Model routes.** An org-sourced route must find its upstream in the list (`orgCredentialEndpointProblem`, ~476). A
   workstation-sourced route (`allowPrivateUpstream`) reaches **loopback** without an entry. A LAN address
   (192.168.x, 10.x) needs an entry even through the route (`publicAddress(..., viaRoute)` exempts loopback only, ~220).
2. **Direct traffic from the box.** A plain http request or a CONNECT from **any process in the box** to a listed
   `host:port` is let through (~522, ~617). The DevOps box's `refuseHost: isModelApiHost` (harness-session.ts ~102)
   blocks only the public model API names, not a LAN model server.

So today a DevOps shell on opencode can reach every listed LAN `host:port` directly. That includes the LAN model server
itself, without the route, its bearer check or its path allowlist. Claude Code's DevOps boxes never allow this. The
inner box gets no private endpoints at all, and the outer box gets `outerEgress.privateEndpoints`, which is always `[]`
on purpose (`box/egress-allow.ts` ~58: "an IP literal or localhost gives NO endpoint … a LAN endpoint was a tunnel to
everything that host reaches"). Runner-bare-bin S5 says the same: "a DevOps box reaches a model service only through its
route, never by CONNECT or a plain request".

**Answer: yes, but only what the model route needs.** A local model on the LAN must keep working through its route, so
the box keeps the entries that match its routes' upstreams. Nothing else from the list is opened, and the route's own
host is refused for direct traffic. A local model on loopback (Ollama on devbox itself) needs no entry, as today. This
closes a gap between the opencode box and the Claude Code box, and it is the same rule for the inner and the outer box.

## 3. Options compared

### 3.1 The messages

| | A. Leave gated messages as they are; rewrite only M1-M3 to not offer the hint at all | B. One way-out helper used by every box message, gated by one outer rule that includes the workstation's guard shell (**recommended**) | C. Runtime-specific texts (an opencode text and a Claude text) |
|---|---|---|---|
| opencode with a guard shell | M1-M3 never offer the outer box although it works | offered, and the text says it continues in the outer safety box | offered |
| guard shell missing on this workstation | gated messages would offer it (outer problem null) → the ask is refused later | not offered; the text names the guarantee | depends on a second check |
| Claude Code | M1-M3 change | M1-M3 change only by the box wording | unchanged |
| Single source | no | yes | no |

### 3.2 How far the lift goes

| Work on opencode | Covered by the GWP-518 guard tests? | Decision |
|---|---|---|
| inner box (`box`) | n/a (already allowed) | unchanged |
| outer box (`outer`: R2 job, C2 resume, `devops-outside` after a yes) | yes: above-ceiling held, card worktree write blocked, write outside the grants blocked | **lift**, without Docker and the tool-folder write (4.3a) |
| read-only scan (`scan`) | no: on Claude Code it runs outside any box in Claude's own sandbox; opencode never runs DevOps unboxed | keep the named refusal; backlog: "DevOps scan on opencode in the inner box" |
| release prep (`prep`) | no: on Claude Code it runs unboxed under the hook; boxing it (folders, release branch, push) is a feature of its own (GWP-443 R4) | keep the named refusal; backlog: "Box the release-prep shift" |

Confirmed by the CEO on the card (2026-12-22).

## 4. Design

### 4.1 packages/shared/src/models/runtimes.ts

```ts
/** Is this the DevOps engineer (the built-in role)? One spelling for every check. */
export const isDevopsRole = (role: { roleKey: string; isDevops?: boolean }): boolean =>
  role.isDevops === true || role.roleKey === 'devops';

export interface RuntimeGuarantees {
  // ...
  devopsBox: boolean;
  devopsBoxNeedsHarness?: boolean;
  /**
   * GWP-518: the runner's guard shell checks each command this CLI's shell runs in the outer box, against the approvals
   * (the same classifier, file and audit as Claude Code's hook). Without it DevOps here runs in the inner box only.
   * Whether the guard shell can run on a given workstation is the runner's check (`RuntimeEnvironment.guardShellMissing`).
   */
  devopsGuardShell?: boolean;
}

// opencode: devopsBox: true, devopsGuardShell: true   (comment: inner and outer box; the outer box with the guard shell)
// codex, gemini: unchanged (devopsBox false; no guard shell)

export interface RuntimeEnvironment {
  harness?: boolean;
  /**
   * Why the guard shell cannot run on this workstation (the runner probes it), or absent when it can or the caller does
   * not know (the server). Only read for work outside the inner box on a runtime with `devopsGuardShell`.
   */
  guardShellMissing?: string;
}
```

`devopsWorkProblem` for a runtime in `RUNTIME_GUARANTEES` becomes:

```ts
const p = devopsRuntimeProblem(runtime, env);
if (p) return p;
if (work === 'box') return null;
if (work === 'scan') return /* unchanged text */;
if (work === 'prep') return /* unchanged text */;
// work === 'outer'
if (!g.devopsGuardShell)
  return devopsGuaranteeProblem(['approval'], `${g.short} starts its shell where the runner cannot check each command against the approvals yet, which ${DEVOPS_WORK_TEXT.outer} needs: use Claude Code for it`); // unchanged text
if (env.guardShellMissing)
  return devopsGuaranteeProblem(['approval'], `the runner's command guard cannot be put in front of ${g.short}'s shell on this workstation (${env.guardShellMissing}), which ${DEVOPS_WORK_TEXT.outer} needs`);
return null;
```

- The Claude-backend part (`runtime === 'claude-code'`) is unchanged. Replace the hard-coded
  `{ roleKey: 'devops', isDevops: true }` with a module constant `DEVOPS_ROLE`, or keep it. It is not a check.
- Gemini and Codex keep every refusal, because they have neither `devopsBox` nor `devopsGuardShell`. Per backend:
  Bedrock and Vertex keep their refusal and a gateway keeps today's answer. That code is not touched.
- Use `isDevopsRole` in `runtimeRoleRefusal` and `claudeBackendRoleProblem`.

**Tidy (section 2.3), in this file and codex.ts:**

| Remove | Why it is safe |
|---|---|
| `HARNESS_REFUSED_ROLES` and its branch in `runtimeRoleRefusal` | empty list; no non-test reader |
| `CODEX_REFUSED_ROLES` (codex.ts) and the import | alias of the empty list; no non-test reader |
| `backendRoleRefusal` | always null in production (DevOps is handled first in `claudeBackendRoleProblem`); its text is the retired "owner's own Claude login" wording. `claudeBackendRoleProblem` ends with `return null` |
| `ROLE_GUARANTEE_TEXT.own_guard` text "its own guard and full workstation access" | **reword**, do not remove: the `own_guard` key stays as the tag of a DevOps refusal (API kept); the text becomes `"the runner's DevOps safety box"`, so no text says "full workstation access" |

Before deleting, the builder greps **all** read repositories (GuildwiseHQ, Guildwise-Cloud) for each name. If
Guildwise-Cloud imports one through `@aom/shared`, keep that export as a `@deprecated` alias for one release instead of
deleting it, and say so in the handoff. `packages/shared/src/index.ts` does `export * from './models/index.ts'`, so
index.ts is not touched.

**The DevOps checks that remain** (list this on the card, AC4):

1. `isDevopsRole` (shared): the one identity check.
2. `devopsRuntimeProblem(runtime, env)`: can the runner's box run this CLI at all (`devopsBox`, harness).
3. `devopsWorkProblem(runtime, model, work, env)`: can this runtime or backend do this kind of DevOps work (box, outer,
   scan, prep), including the guard shell on this workstation.
4. `devopsUnboxedProblem(runtime, env)`: the refusal for a DevOps session handed to an adapter without a box (opencode,
   Gemini, Codex adapters).
5. `claudeBackendRoleProblem(model, role)`: DevOps on a Claude Code backend (`DEVOPS_BOX_BACKENDS`), and the runner's
   wrapper `backendRoleProblem` (claude-backend.ts, workstation override).
6. Runner: `RuntimeAdapter.boxMissing(agent)` (the box can start here: bwrap, harness, provider route), the new
   `RuntimeAdapter.guardShellMissing()` (4.2) and the new `RuntimeAdapter.outerBoxLacks()` (4.3a). All fail closed.
7. Runner: one `devopsOuterProblem(msg)` per process (runner, supervisor), used by routing, the backstop and every box
   message (4.3, 4.4).
8. opencode adapter backstops (518, kept): `startBoxed` refuses an outer start that carries `dockerGate` or
   `toolchainWrite`, or that the guard-shell probe refuses.

### 4.2 apps/runner/src/adapters/opencode.ts

Replace `opencodeDevopsRefusal` with a mapping plus the shared rule, so the adapter and the runner cannot disagree:

```ts
/** GWP-519: the DevOps work a shift start asks of opencode; 'unboxed' = a DevOps shift with no box request. */
export function opencodeDevopsWork(
  input: Pick<ShiftStartInput, 'kind' | 'boxRequestId' | 'devopsBox' | 'devopsGuard'>,
): DevopsWork | 'unboxed' {
  if (input.kind === 'release_prep' || input.devopsGuard?.shiftKind === 'release_prep') return 'prep';
  if (input.devopsGuard?.readOnlyScan) return 'scan';
  if (!input.boxRequestId) return 'unboxed';
  return input.devopsBox ? 'box' : 'outer';
}

export function opencodeDevopsRefusal(input, env: RuntimeEnvironment = {}): string | null {
  const work = opencodeDevopsWork(input);
  return work === 'unboxed'
    ? devopsUnboxedProblem(OPENCODE_RUNTIME, env)
    : devopsWorkProblem(OPENCODE_RUNTIME, '', work, env);
}
```

In `start()` (revised: GWP-518's `outerByHook` bypass and the `OpencodeHost.outerBox` hook are **removed**):

```ts
if (input.devopsGuard || input.kind === 'devops' || isDevopsRole(input.agent)) {
  const refusal = opencodeDevopsRefusal(input, this.guardShellEnv());   // fail closed, names the guarantee
  if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
  return this.startBoxed(input, false);   // 518: !devopsBox → the outer box with the guard shell
}
```

- `guardShellEnv()` = `{ guardShellMissing }` from `this.guardShellMissing()` when it returns a reason. The adapter
  repeats the runner's check on purpose: this is the last line before the launch.
- `startChat` uses `isDevopsRole(input.agent)` and is otherwise unchanged (inner only).
- `assertRole` passes `isDevops: isDevopsRole({ roleKey, isDevops })`.
- The opencode inner and outer box keep `opencodeBoxPermission`. The guard shell (GWP-518), not opencode's `bash`
  permission, is the per-command check.
- **privateEndpoints** (4.5): `startBoxed` (both levels) replaces `this.store?.endpoints() ?? []` in its
  `privateEndpoints` line with `devopsBoxPrivateEndpoints(routes, this.store?.endpoints() ?? [])`. It keeps the
  `...(egress?.privateEndpoints ?? [])` part. `run()` (non-DevOps sessions) is unchanged.

**The guard-shell probe (revised, A2).** 518 has no named probe: `startBoxed` checks `!guardShellPaths().length`
inline. Add next to `devopsBoxProbe` in `apps/runner/src/box/devops-launch.ts`:

```ts
/**
 * GWP-519: why the DevOps guard shell cannot be put in front of the box's bash on this workstation (fail closed), or null.
 * The same facts the outer launch needs: a bash the shim can cover, the real bash it runs, and the runner's `aom` entry.
 */
export function devopsGuardShellProbe(): string | null {
  if (!guardShellPaths().length) return 'no bash on this computer that the guard shell can cover';
  const real = realShellPath();
  if (real === '/bin/sh' || !isRegularExecutable(real)) return 'the real bash the guard shell runs is missing';
  const aom = selfCommand('aom');
  if (!aom.length || !aom.every(isRegularFile)) return "the runner's aom command the guard shell calls is missing";
  return null;
}
```

(`isRegularExecutable` / `isRegularFile`: small `statSync` helpers, or the existing ones in the module if there are
any.) Then:

- `OpencodeHost.guardShellProbe?: () => string | null` (test hook, like `boxProbe`).
- `OpencodeAdapter.guardShellMissing(): string | null` =
  `(this.host.guardShellProbe ?? devopsGuardShellProbe)()`.
- In `startBoxed`, replace the inline `!guardShellPaths().length` check with `this.guardShellMissing()`. The refusal
  text is the same `devopsGuaranteeProblem(['approval'], …)` and names the reason. Keep `harnessBwrapArgs`' own throw:
  it is the backstop in the sandbox layer.
- `RuntimeAdapter.guardShellMissing?(): string | null` in `adapters/types.ts`. It is absent on Claude Code, whose hook
  needs no guard shell.

### 4.3 One outer rule in the runner (routing and the backstop)

Add to `apps/runner/src/policy/devops-route.ts` (pure, unit-tested):

```ts
/** GWP-519: the workstation part of the outer rule; `guardShellMissing` from the agent's adapter. */
export function devopsOuterProblem(
  msg: { agent: { runtime: string; model: string } },
  guardShellMissing: string | null,
): string | null {
  return devopsWorkProblem(msg.agent.runtime, msg.agent.model, 'outer',
    guardShellMissing ? { guardShellMissing } : {});
}
```

and give `devopsRouteProblem(route, msg, guardShellMissing: string | null = null)` the same env for work `outer`.

- `runner.ts`: a private `outerProblem(msg)` =
  `devopsOuterProblem(msg, this.adapters.get(msg.agent.runtime)?.guardShellMissing?.() ?? null)`. Use it in
  `holdOutside` (~5296), `toolchainEnsure` (~5720, M2, M3), and pass the adapter's reason to `devopsRouteProblem`
  (~4842). An approved R2 job or a C2 resume is then refused **before** any hold when the guard shell is missing (fail
  closed, never a yes the adapter would refuse).
- `supervisor.ts`: turn the module function `outerProblemOf` (~870) into a method with the same body via
  `this.deps.adapters`. All callers (~2768, ~3944, ~4038, ~5545, and M1 ~7486) use it.

### 4.3a Docker and the tool-folder write in opencode's outer box (new, A1)

GWP-518 did not build the Docker gatekeeper or the tool-folder write for opencode. `startBoxed` refuses an outer start
that carries either one. The supervisor sets both for every outer run where the workstation allows them:

- `toolchainWrite: this.deps.toolchainWrite?.() ?? null` (supervisor ~3103). This is non-null on Linux whenever the
  "download tools" tick and setup are done.
- `dockerGate` when `s.docker.state === 'gate'` (the request allows Docker and the gatekeeper is there).

Without a change, every approved opencode job on a workstation with the tick would be refused after the owner's yes.
**Decide both upstream, from the adapter, with honest texts:**

```ts
// adapters/types.ts
/** GWP-519: what this runtime's outer DevOps box cannot provide yet, with the reason; absent: nothing missing. */
outerBoxLacks?(): { docker?: string; toolWrite?: string };

// opencode.ts: one constant, used by outerBoxLacks() and by startBoxed's backstop refusal text
const OPENCODE_OUTER_LACKS = {
  docker: "opencode's outer box has no Docker gatekeeper yet",
  toolWrite: "opencode's outer box cannot write the tool folder yet",
} as const;
```

- **Supervisor** (outer runs only, `s.devopsMode === 'outside'`): `const lacks = adapter.outerBoxLacks?.() ?? {}`.
  - Docker: when `lacks.docker` is set, `s.docker = { state: 'unavailable', reason: lacks.docker }` instead of
    `dockerDecision(...)` (~2667). This existing state already gives the right note (`devopsOutsideNote`), no
    `dockerGate`, and the guard's switch-only Docker answer.
  - Tool folder: when `lacks.toolWrite` is set, pass `toolchainWrite: null` (~3103), leave the tool folder out of
    `recordOutsideRun`'s folders (~3060), and pass `undefined` as the tool dir to `devopsOutsideNote` (~2801), so the
    note does not offer it.
- **Runner** `outsideGrantLines()` (~5275, the hold text the owner reads before the yes): take `msg` and return `''`
  when the agent's adapter lacks the tool write. The owner is then never told "write new tools in …" for a run that
  cannot.
- **Adapter** backstop (518) unchanged: an outer start that still carries `dockerGate` or `toolchainWrite` is refused.
  Use `OPENCODE_OUTER_LACKS` in its texts.

This narrows the run upstream, in the same states a workstation without Docker or without the tick already produces. It
never widens anything. A request that really needs Docker reports it in `aom devops-done`, as on a computer without
Docker. Building the Docker gatekeeper and the tool write for opencode is a backlog follow-up (section 7, R7).

### 4.4 The three messages (and one helper for all six)

In `apps/runner/src/devops/requests.ts`:

```ts
/**
 * GWP-519: the one way out every box message gives. With an outer problem: none (the guarantee, and what to report).
 * Without: the ask, and that a yes continues the request in the outer safety box (never an unboxed run).
 */
export function outsideWay(outerProblem?: string | null): string {
  return outerProblem
    ? `This request cannot leave the inner box: ${outerProblem}. ${NO_OUTSIDE_REPORT}`
    : `If the request needs something the box does not allow, run \`${OUTSIDE_HINT}\`: after one yes on this computer it continues in the outer safety box.`;
}
```

- M1 (supervisor ~7486): `rejected(\`You work inside the safety box: an approval is not asked from here. ${outsideWay(this.outerProblemOf(s.msg))}\`)`.
- M2, M3 (runner ~5741, ~5775): `` `${spec?.name ?? tool} is not needed by this project. ${outsideWay(this.outerProblem(msg) ?? this.adapters.get(msg.agent.runtime)?.outerBoxLacks?.().toolWrite ?? null)}` ``.
  This is revised for 4.3a: the outer box cannot install a tool on opencode, so M2 and M3 do not offer it there. Do the
  same for the `boxRefusal(\`toolchain ensure ${tool}\`, …)` at ~5720.
- `boxRefusal(what, outerProblem)`: keep its signature. Its no-problem branch says
  `` `\`${what}\` needs the outer safety box: \`${OUTSIDE_HINT}\` (the owner says yes once on this computer).` ``.
  Keep the substring `aom devops-outside --needs`, which `quiet-approvals.test.ts:513` pins.
- `devopsBoxNote(null)`: in the line "after the yes the request continues outside the box", say "continues in the outer
  safety box". Nothing else changes. `DEVOPS_BOX_NOTE` (Claude Code) changes by the same words only. The runner owns
  this text and no snapshot pins it. Grep the tests for "continues outside the box" before changing it.

### 4.5 privateEndpoints for the DevOps box

In `apps/runner/src/adapters/harness-session.ts` (next to the existing DevOps-box egress options):

```ts
/**
 * GWP-519: the owner's private endpoints a DevOps box may use: only those its model routes go to (a local model on the LAN),
 * never the rest of the list. Runner-bare-bin S5: the route's host is still refused for direct traffic.
 */
export function devopsBoxPrivateEndpoints(routes: readonly EgressRoute[], listed: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of routes) {
    const u = new URL(r.upstream);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    for (const e of listed) if (endpointListed(host, port, [e])) out.add(e);
  }
  return [...out];
}
```

In `launchInHarnessSandbox`, for `l.sandbox.devopsBox`: `refuseHost: (h) => isModelApiHost(h) || routeHostSet.has(normHost(h))`,
where `routeHostSet` holds the routes' upstream hostnames, normalised (lower case, no brackets, no trailing dot). The
route branch of the proxy does not call `refuseHost`, so the route keeps working. A direct CONNECT or plain request to
the model server is refused. Only DevOps boxes are affected (today only opencode's, both levels). Claude Code's DevOps
box does not use `launchInHarnessSandbox`'s `privateEndpoints` and is unchanged.

The opencode `run()` path (builders and other roles) keeps the whole list. That is the existing GWP-38.5 R2 rule for card
work and is not in this card's scope.

### 4.6 If the manager widens the scope (not the default)

- Scans: `opencodeDevopsWork` maps `readOnlyScan` to the inner box with `requestId = shiftId`, and
  `devopsWorkProblem(opencode, _, 'scan')` returns null. The supervisor's `SCAN_RPC_ALLOWED` gate stays. The supervisor
  must pass `boxAudit` for a scan too. A test shows a write to a clone fails (EROFS) and a non-scan verb is refused.
- Release prep: a separate card. It needs the release clones as once-write grants, the frozen release branch in the
  guard file, and push through the runner. Do not build it here.

### 4.7 Docs (only the lines this card makes false; GWP-520 does the rest)

- `docs/RUNNER.md`: the matrix row (~1989: "DevOps: opencode in the runner's inner box only"), "Inner box, no click"
  (~4216: drop "On a runtime that cannot work outside the inner box (opencode …)" and name the guard-shell-missing
  case instead), "Both boxes are built by the runner" (~4218: "around opencode (inner box only)"), the opencode line
  (~4245: outer allowed with the guard shell, but without Docker and without the tool-folder write; scan and release
  prep still refused, naming their guarantees; a workstation without the guard shell refuses outer work, naming the
  approval ceiling), the Tests line (~4247), and one sentence in the model-proxy bullet on the narrowed private
  endpoints (4.5).
- `apps/web/src/help/articles/devops-and-hygiene.md` (~43): rewrite the "opencode outside the inner box" bullet to match.
- What's new: one entry in `apps/web/src/whats-new/entries.ts` ("DevOps on opencode can now run approved work in the outer
  safety box"), following the existing pattern.

### 4.8 Data model and API

No server schema, migration, event or wire change. Shared: `isDevopsRole`, `RuntimeGuarantees.devopsGuardShell`,
`RuntimeEnvironment.guardShellMissing`; `HARNESS_REFUSED_ROLES`, `CODEX_REFUSED_ROLES` and `backendRoleRefusal` are
removed. Runner internal: `RuntimeAdapter.guardShellMissing?`, `RuntimeAdapter.outerBoxLacks?`,
`devopsGuardShellProbe`, `devopsOuterProblem`, `outsideWay`, `devopsBoxPrivateEndpoints`. `OpencodeHost.outerBox` is
removed and `OpencodeHost.guardShellProbe` is added (both test hooks).

## 5. Tests

| # | File | What |
|---|---|---|
| T1 | `packages/shared/test/devops-guarantees.test.ts` | per runtime and backend: opencode `box`/`outer` null; opencode `outer` with `guardShellMissing` names the approval ceiling and the reason; opencode `scan`/`prep` unchanged; Gemini, Codex (harness true/false), Bedrock, Vertex refused for every work; gateway as today; Claude model null. Remove the `HARNESS_REFUSED_ROLES` assertion (~29); keep ~63 (the unboxed text). |
| T2 | `packages/shared/test/role-guarantees.test.ts`, `ceo-runtime.test.ts`, `apps/runner/test/claude-backends.test.ts` | drop the `backendRoleRefusal`/`HARNESS_REFUSED_ROLES` assertions; assert the same behaviour through `claudeBackendRoleProblem(model, ceo)` → null and `runtimeRoleRefusal`; `isDevopsRole` table (isDevops true; roleKey devops; neither). No DevOps text says "full workstation access". |
| T3 | `apps/runner/test/devops-guard-matrix.test.ts` | the opencode case (~50) flips: `outside` and a `hold` of a request → null; with `guardShellMissing` → the approval ceiling; `scan`/`asBefore` still refused. `devopsOuterProblem` unit cases. |
| T4 | `apps/runner/test/opencode-devops-runner.test.ts` | flip the three refusal tests: an approved R2 job on opencode runs in the outer box (fake adapter records `devopsBox` absent and `boxRequestId` set); `aom devops-outside` in the box is accepted and held. New: guard shell missing (host hook) → the R2 job is refused with `runtime_role_refused` before any hold, the in-box ask is refused and the session goes on, and no message contains `OUTSIDE_HINT`. **New (4.3a):** with the tool write allowed on the workstation and Docker allowed for the request, an opencode outer start carries neither `toolchainWrite` nor `dockerGate`; its note says Docker is unavailable with the opencode reason and does not offer the tool folder; the hold text has no "write new tools" line. Claude Code still gets both (regression). |
| T5 | `apps/runner/test/opencode-devops-box.test.ts` | `opencodeDevopsWork` table. GWP-518's outer-box describe block drops `outerBox: true` (hook removed) and still passes unchanged otherwise. The case "without it the outer start is refused" flips: `start()` with `devopsBox` absent and `boxRequestId` set reaches the outer launch. With `guardShellProbe` returning a reason it throws `runtime_role_refused` naming the approval ceiling, and nothing is launched. `devopsGuardShellProbe` unit cases where the host allows (no covered bash → reason). `outerBoxLacks()` returns both reasons. 518's Docker and tool-write refusal case stays. |
| T6 | new `apps/runner/test/devops-box-messages.test.ts` | M1, M2, M3, `boxRefusal`, `devopsBoxNote`: with an outer problem, none contains `aom devops-outside` and each contains the problem and `aom devops-done`; without one, each contains the hint and "outer safety box". M1 through the supervisor's report path with a fake opencode adapter (both cases); M2/M3 through `toolchainEnsure` with a fake ensure; M2/M3 on opencode with the guard shell present still do not offer the hint (tool write lacking). |
| T7 | `apps/runner/test/private-endpoints.test.ts` (or a new `devops-box-private-endpoints.test.ts`) | `devopsBoxPrivateEndpoints`: keeps only the entries matching route upstreams (IPv4, `[::1]`, default ports); empty list → empty. A launch through `launchInHarnessSandbox` with a fake opencode route to a listed LAN `host:port` (use `proxyTest.resolve`, not `allowPrivate`, so the private check runs): the route request passes, a direct CONNECT and a plain request to the same `host:port` get 403, and a second listed endpoint gets 403. |
| T8 | GWP-518's guard tests | re-run on opencode, with only the hook removed: `opencode-devops-box.test.ts` (outer box: `ssh` held above the ceiling, card worktree write refused, write outside the grants refused, approved command runs), `guard-shell.test.ts`, `guard-shell-sandbox.test.ts`, `devops-guard-shell.test.ts`. They must pass with the refusal lifted. |
| T9 | regression | run the runner files that import the changed modules (`aom graph impact` on runtimes.ts, requests.ts, devops-route.ts, harness-session.ts, opencode.ts, devops-launch.ts, supervisor.ts), the shared tests, and `apps/server` tests that call `agentPlacementProblem` / `runtimeRoleProblem` (agents commands, delegate-grants). No index.ts change, so the shared suite is not pulled in wholesale. |

E2E: `e2e/tests/devops-runtimes.spec.ts` already expects DevOps on opencode with no refusal. No change is expected; the
tester confirms.

**End to end on devbox (AC7, manual, tester or owner).** opencode installed and registered; a local model as an
`openai-compatible` provider of the workstation (loopback Ollama needs no private-endpoint entry; a LAN server needs
one); the DevOps grant; bubblewrap 0.8 or newer. Steps:

1. Switch DevOps to opencode with the local model.
2. File a small request (e.g. "report the versions of node and pnpm in the project clone").
3. It runs in the inner box.
4. Then file one that needs the outer box (e.g. "run `ssh <deploy host> uptime`"). `aom devops-outside` is asked, it is
   held, and after the local yes it runs in the outer box. The hold text has no "write new tools" line.
5. In the outer box, an `ssh` without an approved command is refused by the guard shell. The request then asks for
   `aom devops-approval --command`; after the yes it runs.
6. Post the request refs, the commands from the DevOps command log (audit) and the result on the card. The guard shell's
   entries show as `untrusted:<rule>` (allowed) and `runner:<rule>` (refusals the runner confirmed); that is expected
   for a boxed session (A6).

## 6. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 runtimes.ts no longer refuses DevOps on opencode; backends without a guard shell keep theirs (test per backend) | 4.1 (`devopsGuardShell`, `devopsWorkProblem` outer); T1. Scan and release prep keep named refusals (3.2, CEO decision) |
| 2 a DevOps shift on opencode starts in the outer box with the guard shell, not refused by the runner | 4.2 (`start` → 518's outer level, hook removed), 4.3 (routing, backstop), 4.3a (no Docker or tool write sent); T3, T4, T5 |
| 3 none of the three box messages offers the outside path; tests assert the texts | 2.2 (M1-M3), 4.4 (`outsideWay`), 4.3 (one outer rule incl. guard shell); T6, T4 |
| 4 dead or duplicated role checks removed; remaining listed on the card | 2.3, 4.1 tidy table and "checks that remain"; T2 |
| 5 privateEndpoints answered with a reason, implemented if yes | 2.4, 4.5; T7 |
| 6 the GWP-518 guard tests still pass on opencode | T8 |
| 7 e2e on devbox with opencode and the local model, evidence on the card | section 5, last part (manual) |
| 8 apps/runner, packages/shared, apps/server unit tests pass | T9 |

## 7. Risks

- **R1 Fail open by a missing probe.** Mitigation: `devopsGuardShellProbe` (4.2) is used by `guardShellMissing()`, by
  the runner's outer rule and by `startBoxed`. T5 proves `start()` refuses when it returns a reason.
  `harnessBwrapArgs` still throws when no bash can be covered.
- **R2 Wording change on Claude Code.** `devopsBoxNote(null)`, `boxRefusal` and M1-M3 change a few words for Claude
  Code too. No snapshot pins them. Grep `apps/runner/test` for each old phrase before editing.
- **R3 Removing exports.** `HARNESS_REFUSED_ROLES`, `CODEX_REFUSED_ROLES` and `backendRoleRefusal` are public shared
  exports. Checked at design time: in Guildwise-Cloud they appear only inside its pinned copy of the core
  (`core/packages/shared/src/models/runtimes.ts`, `codex.ts`), and nothing outside that copy imports them. They follow
  when Cloud re-pins the core, so no alias is needed. Re-check if Cloud has changed by build time.
- **R4 Conflicts.** GWP-521 and GWP-522 (Bedrock, Vertex) edit `claudeBackendRoleProblem` and `DEVOPS_BOX_BACKENDS` near
  `backendRoleRefusal`. Expect a textual conflict only.
- **R5 privateEndpoints narrowing** may stop a DevOps session that today reaches a LAN service directly (not the model)
  on opencode. That is intended: it is what Claude Code's DevOps box already enforces. Say it in RUNNER.md and the
  what's-new entry.
- **R6 No model-proxy audit for opencode (A6).** The trusted proxy-side audit (S7, `boxAudit`) is wired for Claude
  Code only. On opencode the DevOps log has the guard shell's entries (untrusted, allowed) and the runner's own
  confirmed refusals. This is enough for the evidence and for the three guarantees, because the guard shell enforces
  them before the command runs. Backlog follow-up: "Model-proxy audit for opencode DevOps boxes".
- **R7 Docker and tool write on opencode (4.3a).** An approved request that needs Docker or a new tool cannot finish on
  opencode. It reports what it needs in `aom devops-done`, as on a computer without them. Backlog follow-up: "Docker
  gatekeeper and tool-folder write in opencode's outer box".

## 8. Recommendation

Build in this order:

1. Shared rule and tidy (4.1, T1, T2).
2. Probe, runner outer rule and opencode start, hook removed (4.2, 4.3, T3-T5).
3. Docker and tool write decided upstream (4.3a, T4).
4. The messages (4.4, T6).
5. privateEndpoints (4.5, T7).
6. Re-run the GWP-518 guard tests (T8) and the regression set (T9).
7. Docs (4.7).
8. The devbox end-to-end run (tester or owner).

Size: about 200-250 changed lines of product code across shared, the runner adapter, runner core, the supervisor and
egress, plus about 300 lines of tests. That is several modules and security-relevant gates, so it is recorded as large.

## 9. Assumptions about GWP-518 (checked after it landed; see section 0)

| # | Assumption | Result |
|---|---|---|
| A1 | outer level in the opencode DevOps launch, test-reachable only, throws when the shim cannot be bound | held in part: no Docker gatekeeper and no tool-folder write (refused) → 4.3a |
| A2 | a workstation probe for the guard shell | did not hold → `devopsGuardShellProbe` (4.2) |
| A3 | guard tests for the three guarantees on the outer box | held (T8) |
| A4 | refusals and runner gates unchanged | held; remove the `outerBox` test hook (4.2) |
| A5 | outer passes `privateEndpoints` like the inner, or not at all | held; same list plus the empty `outerEgress.privateEndpoints` → 4.5 |
| A6 | guard shell audits through `recordDevopsAudit` | held; S7 proxy audit missing on opencode (R6, backlog) |

## 10. Revision log

- 2026-12-23: re-checked against GWP-518 as merged (`c46941748`). A1 (in part) and A2 revised. Added 4.3a and the probe
  (4.2), removed the test hook, revised M2/M3 (4.4), added T4/T5/T6 cases and R6/R7. Line references updated.
