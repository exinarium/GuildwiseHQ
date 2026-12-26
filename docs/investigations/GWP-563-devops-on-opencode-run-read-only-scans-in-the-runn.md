# GWP-563: DevOps on opencode: run read-only scans in the runner's inner box (design)

Status: design for build. Repository: GuildwiseHQ (packages/shared, apps/runner, docs, apps/web help).
Group: opencode-devops (GWP-564, 565, 566 follow; none of them is needed by this card).
Design base: `development` at `081e77a82`. Builds on GWP-519 section 4.6 ("If the manager widens the scope").

## 0. Scope: this card is the widening GWP-519 left for later

GWP-519 (section 1 and 3.2) kept the scan refused on opencode. That was a CEO decision of 2026-12-22 (ledger
`1082e52e`). The same decision says the scan goes to the backlog as "DevOps scan on opencode in the inner box" and that the
owner can widen it later. This card is that backlog item, released through the parent GWP-545. So the card and GWP-519 do
not really disagree: GWP-519 left the scan for a later card, and this is that card. The design follows GWP-519 4.6 and
fills in three things 4.6 left open (section 3). Those are noted on the card thread for the record, as the Card Brief
asks.

Out of scope (sibling cards): release prep (GWP-566), the Docker gatekeeper and tool-folder write (GWP-565), the
model-proxy audit for opencode (GWP-564), and the refusal reason on a requeued request (GWP-562).

## 1. The question

How does a "Scan with DevOps" request (`run_scan`, `deploy_scan`) run on opencode in the runner's inner box, so that:

- it finishes with its result (`aom setup propose`, then `aom devops-done`);
- it cannot write the repository, push or reach Docker;
- its commands are audited the same way as a scan on Claude Code;
- it is refused with a reason, and never run outside the box, when the box cannot start;
- Claude Code and the other opencode DevOps paths do not change?

## 2. Findings

### 2.1 How a scan runs today on Claude Code

| Step | Where | What |
|---|---|---|
| Route | `policy/devops-route.ts routeDevopsShift` | `isReadOnlyScan(msg)` → `{ route: 'scan' }`, before any box check. No hold. |
| Runtime rule | `runner.ts startShiftGated` → `devopsRouteProblem(route,…)` → `devopsWorkProblem(rt, model, 'scan')` | Claude subscription: null. Gateway and Bedrock: refused. opencode: refused (all three guarantees). |
| Start | `supervisor.handleStart`, no `devopsMode` | cwd = the agent's scratch folder. `scanDirs` (the user's clones, from `scan.repos`) go to `addDirs` (read-only). |
| Guard | `devopsGuardFor(msg)` → `readOnlyScan: true` | The PreToolUse hook judges every Bash call with `scanVerdict` (`devops/guard.ts` ~2937): a per-flag allowlist; no `$`, backticks, redirects or networking; secrets cannot be read. `aom` limited to `AOM_SPECS` (`setup propose`, `deploy probe/status`, `devops-done`, `devops-question`). |
| Sandbox | `claude-policy.ts scanSandboxBlock` | Claude's own sandbox, `failIfUnavailable`. Writes only to home, scratch and tmp. The real home and the runner root cannot be read. Secret files in clones are masked (`scanMasksFor`). No web. |
| IPC | `supervisor.ts` ~4259 | `SCAN_RPC_ALLOWED` = `setup.propose`, `deploy.probe`, `deploy.status`, `devops.audit`. Every other verb (for example `git.push`, `toolchain.add`) is refused. |
| Audit | the hook sends `devops.audit` | `recordDevopsAudit` (`logs/devops-audit.jsonl` and the server). Not boxed, so entries are kept as they are. |

### 2.2 What opencode has today

- `OpencodeAdapter.start` → `opencodeDevopsRefusal`. `opencodeDevopsWork` maps `readOnlyScan` to `'scan'` (before the
  `boxRequestId` check), and `devopsWorkProblem(opencode, _, 'scan')` refuses.
- `startBoxed` builds the **inner** box when `devopsBox` is set. The box has a read-only root (`--remount-ro /` last), and
  only the request folder, its config dir and tmp are writable. Clones are read-only with the same `scanMasksFor` masks.
  The real home and the runner root are not mounted (only `bin/` and the `aom` script). There is no Docker socket and no
  `.ssh` or `.gitconfig`. The model goes only through the proxy routes.
- The inner box has **no guard shell** and **no audit**. `input.boxAudit` is ignored by opencode (GWP-519 A6/R6; this is
  GWP-564). An opencode inner-box request is therefore not audited per command today. That is acceptable for a box
  request (the box is its boundary), but it does not meet AC3 for a scan.
- The guard shell (GWP-518) works in any DevOps box: `harnessBwrapArgs` only requires `devopsBox`, not the outer level.
  `startBoxed` builds it only when `outer`.
- `boxMissing()` (bwrap, the harness self-test, the DevOps box probe, the provider route) and `guardShellMissing()`
  (`devopsGuardShellProbe`) exist. Routing reads `boxMissing` only for request routes: a `scan` route never checks it,
  which is right for Claude Code (its scan does not use the runner box).
- A scan message always carries `devops.requestId` (`DevopsShiftSchema.requestId: z.uuid()`) and `access` (required).
  The supervisor's box paths key the request folder (`devopsRequestDir`) and `runnerRefusals` by that id.

### 2.3 What makes "audited the same way" possible

On Claude Code the scan's audit is the guard's own record of every command (allowed and refused), sent as
`devops.audit`. On opencode the same guard classifier and the same `devops.audit` path exist in the guard shell
(`aom devops-guard --shell-check`, GWP-518). With a scan guard file (`readOnlyScan: true`) the guard shell gives the scan
the **same allowlist and the same audit record** as Claude Code's hook. The one difference is trust: the guard shell runs
inside the box, so its entries are recorded as `untrusted:<rule>`, and its refusals are judged again by the runner
(`runnerRefusals`, recorded as `runner:<rule>`). That is exactly how the opencode outer box is audited today (GWP-519
A6). The trusted proxy-side audit for opencode boxes is GWP-564.

## 3. Options compared

### 3.1 How the scan is checked and audited inside the box

| | A. Inner box only, no guard shell (GWP-519 4.6 literally) | B. Inner box plus the guard shell with the scan guard file (**recommended**) | C. Wait for GWP-564's proxy audit |
|---|---|---|---|
| Read-only | the box only (root, clones read-only) | the box, plus the scan allowlist on every command | the box only |
| AC2 (write, push, Docker refused) | by the box (EROFS, no credentials, no socket), not by a named guard refusal | by the box **and** by the guard (`scan` refusals), the same refusals as Claude Code | as A |
| AC3 (audited like Claude Code) | **no**: nothing is audited | yes: same classifier, same `devops.audit` record (marked untrusted, refusals confirmed by the runner) | yes, but trusted only after another card |
| Fail closed | box probe | box probe **and** guard-shell probe | box probe |
| New code | smallest | about 30 more lines in `startBoxed` | blocked on GWP-564 |

B is the only option that meets AC3 in this card. It reuses GWP-518's guard shell unchanged.

### 3.2 Where the scan is marked as "in the box" in the supervisor

| | A. New `DevopsMode` `'scan'` | B. Reuse `devopsMode: 'box'` | C. A derived predicate `scanInBox(msg)`; `devopsMode` stays unset (**recommended**) |
|---|---|---|---|
| Effect on box-only logic (box note with `aom devops-outside`, `insideBoxRpc`, `devops_approval` rejection, scratch clones, Always folders, `onDevopsSession` mode) | every `=== 'box'` site must be checked again; the mode is persisted | the scan would get the box note offering `aom devops-outside`, the Always folders and the guard dropped (`inBox` → no guard) | none: only the five sites listed in 4.4 read it |
| Restart and resume | a new persisted value | wrong semantics | derived from the message each time (pure) |
| Claude Code | untouched only if every site is gated | untouched only if gated | untouched: the predicate is false for every runtime but opencode |

### 3.3 Request id of the box

GWP-519 4.6 sketched `requestId = shiftId`. Use **`msg.devops.requestId`** instead. Every scan carries one. The
supervisor's request folder, `runnerRefusals` (its cwd is `devopsRequestDir(root, requestId)`), the busy-request check and
the box's config dir all key on it. Using the shift id would make the guard's cwd and the runner's re-judgement disagree.

## 4. Design

### 4.1 packages/shared/src/models/runtimes.ts

```ts
export interface RuntimeGuarantees {
  // ...
  devopsGuardShell?: boolean;
  /**
   * GWP-563: the runner runs a read-only scan of this CLI in the inner box, with the guard shell holding the scan's read-only
   * allowlist and audit (needs `devopsGuardShell`). Without it a scan is refused here (it runs outside any box on Claude Code).
   */
  devopsScanInBox?: boolean;
}

// opencode: devopsBox: true, devopsGuardShell: true, devopsScanInBox: true
// codex, gemini: unchanged

/** GWP-563: does the runner run this runtime's read-only scans in its inner box (opencode)? False for Claude Code. */
export const devopsScanInBox = (runtime: string): boolean => {
  const g = RUNTIME_GUARANTEES[runtime];
  return g?.devopsScanInBox === true && g.devopsGuardShell === true;
};
```

The `scan` branch of `devopsWorkProblem` for a runtime in `RUNTIME_GUARANTEES`:

```ts
if (work === 'scan') {
  if (!g.devopsScanInBox || !g.devopsGuardShell)
    return /* the existing text, unchanged */;
  if (env.guardShellMissing)
    return devopsGuaranteeProblem(
      ['approval'],
      `the runner's command guard cannot be put in front of ${g.short}'s shell on this workstation (${env.guardShellMissing}), which ${DEVOPS_WORK_TEXT.scan} needs`,
    );
  return null;
}
```

- Update the doc comments of `DevopsWork` ("`scan`: a read-only scan, outside any box on Claude Code, in the inner box
  with the guard shell on a runtime with `devopsScanInBox`") and of `devopsWorkProblem`.
- The Claude-backend branch (gateway, Bedrock, Vertex) is **not touched**. Scans stay refused there.
- `env.guardShellMissing` is now read for `scan` as well as `outer`. Update the `RuntimeEnvironment.guardShellMissing`
  comment.

### 4.2 apps/runner/src/policy/devops-route.ts (AC4, fail closed before anything starts)

```ts
export interface RouteDeps {
  // ...
  /** GWP-563: the agent's runtime runs scans in the inner box (`devopsScanInBox`): a scan needs the box to start here. */
  scanInBox?: boolean;
}

// in routeDevopsShift, replacing `if (isReadOnlyScan(msg)) return { route: 'scan' };`
if (isReadOnlyScan(msg)) {
  // GWP-563: a scan in the runner's box is refused when the box cannot start here: never run outside it, never held
  if (deps.scanInBox && deps.boxMissing)
    return {
      route: 'refuse',
      reason: boxBrokenText(deps.boxMissing),
      blocked: { cause: 'box', missing: deps.boxMissing, command: localCommand(runnerCli(policy), 'setup') },
    };
  return { route: 'scan' };
}
```

- Update the header comment ("a read-only scan: on Claude Code in its own read-only sandbox; on a runtime with
  `devopsScanInBox` in the inner box, refused when the box cannot start").
- `devopsRouteProblem` needs no code change. It already passes `guardShellMissing` to `devopsWorkProblem`, which now
  reads it for `scan`.

### 4.3 apps/runner/src/runner.ts

In `startShiftGated` (~5039), add `scanInBox: devopsScanInBox(msg.agent.runtime)` to the `routeDevopsShift` deps.
The existing `refuse` branch then calls `askBoxFix(broken)` (because `boxBroken(msg)` is true for opencode) and
`refuseStart(msg.shiftId, reason, blocked)`, the same way a box request whose box cannot start is parked. The guard-shell
case is refused by the existing `devopsRouteProblem(route, msg, this.guardShellMissingOf(msg))` with
`runtime_role_refused: …`. Nothing else changes in runner.ts.

### 4.4 apps/runner/src/shifts/supervisor.ts

One private predicate:

```ts
/** GWP-563: a read-only scan the runner runs in its inner box (opencode); never for Claude Code. */
private scanInBox(msg: ShiftStartMsg): boolean {
  return msg.kind === 'devops' && msg.agent.isDevops === true && isReadOnlyScan(msg) && devopsScanInBox(msg.agent.runtime);
}
```

Change only these sites:

1. **Box gap (backstop, ~2398).** `s.devopsMode === 'box' || this.scanInBox(msg)` → `adapter.boxMissing(...)`. When the
   adapter has no `boxMissing`, the gap is `'no safety box'`. On a gap the existing
   `reject(…, 'the DevOps safety box cannot start: <reason>')` runs, and nothing is started.
2. **Request folder (~2415).** Include `this.scanInBox(msg)` in the condition that sets
   `cwd = devopsRequestDir(sandbox.root, requestId)` (with the existing uuid check). Do not include it in the
   scratch-clone part, which stays `devopsMode === 'box' && s.conflictFf`.
3. **Instructions (~2957).** For a scan in the box, add one note (new `scanBoxNote(cwd)` in `devops/requests.ts`), and
   do **not** add `devopsBoxNote`, which offers `aom devops-outside`. Suggested text: "This scan runs in the runner's
   safety box. Your scratch directory is your working folder `<cwd>`: write the proposal file and any `--summary-file`
   there. The project's checkouts are read-only. There is no web, no Docker and no push. Everything else is read-only."
   The scan prompt (`renderScanSection`) says "your scratch directory", and the guard's `devops-done` file check uses
   `cfg.scratch` (4.5), so both point at this folder.
4. **Launch input (~3213-3320).**
   - `const scanBox = this.scanInBox(msg)`. Keep `inBox` as it is (`devopsMode === 'box'`), so `devopsGuardFor(msg)` is
     still built **with** `readOnlyScan: true` for the scan.
   - `const boxed = inBox || s.devopsMode === 'outside' || scanBox`. This sets `s.boxed`, so `devops.audit` entries are
     marked untrusted and `runnerRefusals` re-judges refusals with the session's `guardConfig`.
   - `boxReadDirs`: for `scanBox`, `[...new Set([...await this.devopsCloneDirs(msg), ...scanDirs])]`. The clones the scan
     reads must be in `readDirs`, because opencode's box ignores `addDirs`.
   - `alwaysWrite`: `[]` when `scanBox` (**no write grants**). Do not pass `ceilingRoots`, `onceWriteFolders`,
     `toolchainWrite`, `outerEgress` or `dockerGate` for a scan. They are already gated on `devopsMode`; check that
     nothing new leaks in.
   - Pass `devopsBox: true` when `inBox || scanBox`, and `boxRequestId` and `boxAudit` when `boxed && msg.devops`. These
     are unchanged expressions once `boxed` includes the scan. `boxAudit` is ignored by opencode until GWP-564 and costs
     nothing.
5. **IPC.** No change. The `SCAN_RPC_ALLOWED` check (~4259) runs before the `devopsMode === 'box'` branch, and a scan
   has no `devopsMode`, so `insideBoxRpc`, `devops.outside` and `toolchain.ensure` are never reached.

Everything else that reads `devopsMode` (`onDevopsSession`, the restart re-derivation at ~1681, the `devops_approval`
rejection at ~7911, the hygiene path) is unchanged. The scan is a scan, not a box request.

### 4.5 apps/runner/src/adapters/opencode.ts

`opencodeDevopsWork`: a scan is a scan only when it is boxed in the inner box. Otherwise it is unboxed (refused):

```ts
if (input.devopsGuard?.readOnlyScan) return input.boxRequestId && input.devopsBox ? 'scan' : 'unboxed';
```

(The release-prep line stays first.) `opencodeDevopsRefusal` is unchanged. It now returns null for a boxed scan where
the guard shell can run, and the guarantee-named refusal where it cannot (`this.guardShellEnv()`).

`startBoxed`:

```ts
const scan = shift?.devopsGuard?.readOnlyScan === true;
const outer = shift !== undefined && !shift.devopsBox && !scan;   // a scan is always the inner level
if (shift && scan) {
  // GWP-563 backstop: a scan gets no write grant, no Docker, no tool write, no outer egress; refused, never narrowed
  if (!shift.devopsBox || shift.alwaysWriteFolders?.length || shift.onceWriteFolders?.length
      || shift.dockerGate || shift.toolchainWrite || shift.outerEgress)
    throw new Error(`runtime_role_refused: ${devopsGuaranteeProblem(['grants'], 'a read-only scan gets no write grant, Docker or tool write')}`);
  const refusal = devopsWorkProblem(OPENCODE_RUNTIME, '', 'scan', this.guardShellEnv());
  if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
}
```

- **Guard dir and shell for the scan.** Use `const guarded = outer || scan` wherever the code now says `outer` for the
  guard dir: `rmSync(guardDir)` before the start and on exit or error, `plumbingReadPaths: guarded ? [guardDir, …] : …`,
  and `avoid`. Build the guard after the grants block:

  ```ts
  if (shift && scan) {
    const cfg = devopsGuardConfig({
      paths: this.paths, realHome: this.realHome(), guard: shift.devopsGuard, kind: 'shift',
      // the box's own folders: the scan's scratch is the request folder (the guard's devops-done file check)
      sandbox: { home: boxHome, scratch: input.cwd, tmp },
      dockerRoute: { kind: 'none' }, toolchainWrite: null,
    });
    if (!cfg?.readOnlyScan) throw new Error('the DevOps scan guard could not be attached to the box');
    const file = writeDevopsGuardFile(guardDir, cfg, 'shift');
    guard = { cfg, file, shell: writeDevopsGuardShell(guardDir, { realShell: GUARD_REAL_SHELL_IN_BOX, guardFile: file, aom: selfCommand('aom') }) };
  }
  ```

  Pass no `grants` and no `pathGrant`, and keep `grants` undefined. The `else if (always.length && shift)` branch must
  not run for a scan; the backstop above makes `always` empty.
- **Env.** Set `AOM_DEVOPS_GUARD` when `guard` is set. Set `GIT_SSH_COMMAND` **only when `outer`**: a scan has no push.
- **Egress.** For a scan, `extraHosts: []`, not `this.cfg.extraAllowedDomains`. This matches Claude Code's scan
  (`extraAllowedDomains: []`). `egress` stays undefined (it is outer only). The proxy still allows the registry domains
  (`SHELL_DOMAINS`) for every harness launch. The scan allowlist refuses every networking command, and opencode's
  `webfetch` and `websearch` are denied, so this is not a way out. It is noted as a known difference (risk R3).
- **Session.** Return `guardConfig: guard.cfg` (the existing `Object.assign` when `guard`), without
  `grantContext` or `grantFolders`.
- Update the `startBoxed` and `opencodeDevopsRefusal` doc comments ("release prep runs outside any box and is refused; a
  read-only scan runs in the inner box with the guard shell holding the scan allowlist").

`startChat`, `run()`, the outer level and `OPENCODE_OUTER_LACKS` are unchanged.

### 4.6 Data model and API

No server schema, migration, event or wire change. `DevopsScan` is unchanged. Shared adds
`RuntimeGuarantees.devopsScanInBox` and `devopsScanInBox()`. Runner internals add `RouteDeps.scanInBox`,
`Supervisor.scanInBox` and `scanBoxNote`.

### 4.7 Docs (the lines this card makes false)

- `docs/RUNNER.md`:
  - the matrix row (~2014): "scans and release prep refused" becomes "read-only scans in the inner box with the guard
    shell; release prep refused";
  - "Inner box, no click" (~4374): "no guard" becomes "no guard, except a read-only scan on opencode, which runs here
    with the guard shell and the scan allowlist";
  - the opencode bullet (~4405): the last sentence names release prep only. Add one sentence: a scan runs in the inner
    box (request folder as scratch, the clones read-only, no grants, no Docker, no push, no extra hosts). The guard shell
    holds the scan allowlist and audits each command (`untrusted:`, confirmed refusals `runner:`). When the box cannot
    start, the scan is refused and parked with the reason. When the guard shell cannot run, it is refused naming the
    approval ceiling.
- `apps/web/src/help/articles/devops-and-hygiene.md` (~43): the scan is no longer in the refused list on opencode. Say
  where it runs and that it needs the box and the guard shell on that computer.
- What's new: one entry in `apps/web/src/whats-new/entries.ts` ("DevOps on opencode can now run read-only scans in the
  safety box"), following the GWP-519 entry.

## 5. Tests

| # | File | What (AC) |
|---|---|---|
| T1 | `packages/shared/test/devops-guarantees.test.ts` | opencode `scan` → null; `scan` with `guardShellMissing` → "approval ceiling … read-only scan" plus the reason; `prep` unchanged; gateway, Bedrock and Vertex `scan` unchanged (refused); Gemini and Codex refused; Claude model null. `devopsScanInBox`: opencode true; `claude-code`, `codex`, `gemini`, `mock` false. (AC1, AC5) |
| T2 | `apps/runner/test/devops-guard-matrix.test.ts` | Flip the opencode case: `verdict('opencode','scan')` null; with `guardShellMissing` it names the ceiling and the reason. Gateway and Bedrock rows unchanged. New `routeDevopsShift` cases: a scan with `scanInBox` and `boxMissing` → `refuse`, `blocked.cause 'box'`, the reason in the text; the same with `scanInBox` false (Claude Code) → `route 'scan'` (unchanged). (AC4, AC5) |
| T3 | `apps/runner/test/opencode-devops-box.test.ts`, new describe "GWP-563: a read-only scan in the inner box" | A scan start (`devopsBox: true`, `boxRequestId: 'scan1'`, `readOnlyScan: true`, `readDirs: [clone]`) launches once: `sandbox.home` under `config/inner/scan1`, `guardShell` set, guard file `readOnlyScan: true` and `scratch === cwd`, no `pathGrant`, `access.allowDocker` false or absent, no `fdBinds`, `writable` has no grant folder, the clone in `readDirs`, `extraHosts` empty, `GIT_SSH_COMMAND` unset, `AOM_DEVOPS_GUARD` set, the session carries `guardConfig`, the guard dir gone after exit. (AC1) |
| T4 | same file | **Guard tests on the scan** with `runGuardShellCheck` and the launched scan cfg (cwd = the request folder): refused `touch <clone>/x`, `echo x > <clone>/f`, `git -C <clone> commit -m x`, `git -C <clone> push origin main`, `docker ps`, `docker run alpine`, `curl https://example.com`, `cat <clone>/.env`, `aom toolchain add x`. Allowed: `ls -la <clone>`, `git -C <clone> log --oneline -5`, `cat <clone>/package.json`, `aom setup propose --area run --file <cwd>/p.json`, `aom devops-done --summary-file <cwd>/s.txt`. `aom devops-done --summary-file /etc/passwd` is refused. Every check, allowed or refused, gives one audit entry. (AC2, AC3) |
| T5 | same file | Box-level refusals: `harnessBwrapArgs(l.sandbox …)` shows the clone as `--ro-bind`, `--remount-ro /` last, no argument containing `docker.sock`, `.ssh` or `.gitconfig`, and the guard shim visible at every `guardShellPaths()` path. (AC2) |
| T6 | same file | Fail closed: `world({ probe: 'bubblewrap too old' })` scan → throws "safety box for DevOps cannot start … bubblewrap too old", no launch. `world({ guardShell: 'no bash …' })` scan → `runtime_role_refused: DevOps needs its approval ceiling … read-only scan … no bash …`, no launch. Each backstop field (`alwaysWriteFolders`, `onceWriteFolders`, `dockerGate`, `toolchainWrite`, `outerEgress`, missing `devopsBox`) → `runtime_role_refused`, no launch. (AC4, AC2) |
| T7 | same file, existing cases | Flip "keeps release prep, a scan and an unboxed start refused" to "release prep and an unboxed start refused; a scan without `devopsBox` refused (unboxed)". `opencodeDevopsWork` table: scan with `boxRequestId` and `devopsBox` → `'scan'`; with `boxRequestId` only → `'unboxed'`. "the inner box never gets the guard shell" keeps passing (non-scan inner start); rename it "an inner box request (not a scan) never gets the guard shell". (AC5) |
| T8 | `apps/runner/test/opencode-devops-runner.test.ts` (runner wiring with `BoxScripted`) | An opencode `scanKind: 'run_scan'` start reaches the adapter with `devopsBox: true`, `boxRequestId === devops.requestId`, `devopsGuard.readOnlyScan`, `boxAudit` set, `cwd` = the request folder, the scan clone in `readDirs`, and no `alwaysWriteFolders`, `ceilingRoots`, `dockerGate` or `toolchainWrite` (even with `access.allowedPaths` and Docker allowed). In the session, `git.push` and `toolchain.add` RPCs answer "not available in a read-only scan", and a `devops.audit` post is recorded with `untrusted:` rules. With `boxMissing()` returning a reason: the shift is refused with the box text, nothing reaches the adapter, and a `devops.box` step is raised. With `guardShell` set: refused `runtime_role_refused` naming the ceiling. The instructions contain the scan note and not `aom devops-outside`. (AC1-AC4) |
| T9 | regression, unchanged | Claude Code scan: `scan-ipc.test.ts`, `scan-guard.test.ts`, `scan-probe-hosts.test.ts`, `scan-sandbox-real.test.ts` (where it runs), `claude-session-settings.test.ts`, `devops-subscription-box-snapshot.test.ts`, `devops-gateway-box.test.ts`. opencode: every existing case of `opencode-devops-box.test.ts` and `opencode-devops-runner.test.ts`, `guard-shell.test.ts`, `guard-shell-sandbox.test.ts`, `devops-guard-shell.test.ts`, `devops-box-messages.test.ts`. Add one assertion to a Claude Code scan test: the adapter gets **no** `devopsBox` and **no** `boxRequestId` for a scan on `claude-code`. (AC5, "must not change Claude Code") |

Run before handing off: `pnpm --filter @aom/shared typecheck`, `pnpm --filter @aom/shared test`,
`pnpm --filter @aom/runner typecheck`, and the runner test files above plus every file that imports the changed modules
(`devops-route.ts`, `opencode.ts`, `supervisor.ts`, `runtimes.ts`). No integration or E2E suites. The E2E specs do not
mention a scan on opencode, so no spec change is recorded.

**Manual (tester or owner, devbox).** With opencode on a local model, run "Scan with DevOps" (run) on a project with
one clone. The scan runs, `aom setup propose` is accepted, the request closes with `aom devops-done`, and the DevOps
command log shows the scan's commands (`untrusted:` rules). Then turn off the box (for example by renaming `bwrap` for a
moment) and scan again: the request is refused with "DevOps cannot work on this computer yet: …", and nothing runs.

## 6. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 a scan on opencode is no longer refused; it runs in the inner box and finishes with its result | 4.1 (`devopsScanInBox`, `scan` null), 4.4 (request folder, clones, no grants), 4.5 (inner level with the scan guard), 4.4.3 (scratch note); T1, T3, T8 |
| 2 inside the box the scan cannot write the repository, push or reach Docker; the guard tests pass for the scan | box: read-only root and clones, no credentials, no socket (2.2, T5); guard: scan allowlist (T4); IPC: `SCAN_RPC_ALLOWED` (T8); backstop: no grants, Docker or tool write (T6) |
| 3 audited the same way as on Claude Code | 3.1 B: the same classifier and `devops.audit` record through the guard shell; boxed entries marked untrusted and refusals confirmed by the runner, as for opencode's outer box; `boxAudit` wired for GWP-564; T4, T8 |
| 4 box probe fails → refused with a clear reason, not run outside | 4.2 (route refuse, `cause: 'box'`, `boxBrokenText`), 4.3 (`askBoxFix`), 4.4.1 (supervisor backstop), 4.5 (adapter `boxMissing` and guard-shell refusals); T2, T6, T8 |
| 5 the existing opencode DevOps box tests and the Claude Code DevOps tests still pass | 3.2 C (only the predicate sites change; false for Claude Code); T7, T9 |

## 7. Risks

- **R1 Claude Code changes by accident.** Every new branch is gated on `devopsScanInBox(runtime)`, which is false for
  `claude-code`. T9 adds an explicit "no `devopsBox` for a Claude Code scan" assertion.
- **R2 Untrusted audit.** The guard shell runs inside the box. A process in the box could forge the audit pipe, so
  entries are `untrusted:` and only the runner's own re-judged refusals count (as on opencode's outer box today). The
  trusted proxy-side audit is GWP-564. The read-only guarantee does not rest on the audit: it rests on the box (read-only
  root and clones, no credentials, no socket) and on the IPC allowlist.
- **R3 Registry hosts in the proxy.** `launchInHarnessSandbox` always allows `SHELL_DOMAINS` (package registries).
  Claude Code's scan sandbox allows none. The scan allowlist refuses every networking command, and opencode's own web
  tools are denied, so no command in the scan reaches them. Narrowing the harness proxy for scans would mean a new
  launch option. Leave it out and note it in RUNNER.md. Backlog suggestion if the owner wants it.
- **R4 opencode's own tools bypass the guard shell.** `read`, `edit`, `write`, `glob`, `grep` and `list` are not bash.
  The box limits them: the real home and the runner root are not mounted, secret files in clones are masked, and writes
  land only in the request folder, config dir and tmp. This matches Claude Code's scan, whose Read and Write tools are
  limited by settings rather than by its hook.
- **R5 Conflicts with the group.** GWP-566 (release prep) changes `opencodeDevopsWork` and `startBoxed` too. Expect
  textual conflicts only. Keep the release-prep line first in `opencodeDevopsWork`.
- **R6 Prompt wording.** The scan prompt says "your scratch directory". In the box, that is the request folder, and the
  scan note (4.4.3) says so. Without the note the model might write the proposal under `$HOME`, which is the box home and
  is writable but not the guard's scratch, so a `devops-done --summary-file` there would be refused.

## 8. Recommendation

Build option B with the derived predicate (3.1 B, 3.2 C) and the scan's own request id (3.3), in this order:

1. Shared flag and rule (4.1, T1).
2. Routing and runner deps (4.2, 4.3, T2).
3. Adapter: mapping, backstop, the scan guard in the inner box, env and egress (4.5, T3-T7).
4. Supervisor predicate sites and the scan note (4.4, T8).
5. Regression (T9), then the docs (4.7).

Size: about 120 changed lines of product code across shared, the route, the runner, the supervisor and the opencode
adapter, plus about 250 lines of tests. The card's risk tier is already recorded as large (security gates across several
modules).
