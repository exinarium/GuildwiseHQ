# GWP-518: guard shell for DevOps on opencode (design)

Status: design for build. Repository: GuildwiseHQ (apps/runner; packages/shared read only, no change expected).
Group: opencode-devops (this card first, then GWP-519, which lifts the refusals).
Parent design: `docs/investigations/GWP-443-part-of-2-0-repository-guildwisehq-apps-runner-app.md`, sections 4.2, 4.3, 4.7 (R2) and 4.8 (T5-T7). Where this report differs from it, the difference is named in section 6.

## 1. The question

Build step 4 of GWP-443: a guard shell for DevOps on opencode. Every shell command the opencode DevOps agent runs in the outer box
must go through it. It must decide with the same code, the same configuration and the same audit as Claude Code's DevOps hook
(`aom devops-guard`, `runGuardHook` → `classifyCommand`). It must name the guarantee it protects when it refuses, and it must fail
closed. Production behaviour does not change in this card: the opencode outer box stays refused until GWP-519.

## 2. Findings (base `ca800b065`)

### 2.1 What exists today

| Piece | Where | State |
|---|---|---|
| Classifier | `apps/runner/src/devops/guard.ts` `classifyCommand` (~2094) | runtime-neutral, pure apart from `deps` (git head, origin) |
| Hook entry | `guard.ts runGuardHook` (~3048), verb `'devops-guard'` in `aom/aom-cli.ts` (~2571) | reads Claude's JSON on stdin; the guard file comes from `AOM_DEVOPS_GUARD`; reports via rpc `devops.audit`, falls back to `appendAuditFile`; text `Refused by the DevOps guard (<rule>): <reason>` |
| Config load | `guard.ts loadGuardConfig` (~3028) | **not fail-closed for this card's needs.** A missing or bad file gives `defaultGuardConfig()`, which has no `cardWorktreesRoot` and no `pathGrant`, so a card worktree write or an out-of-grant write would be **allowed** |
| Audit append | `guard.ts appendAuditFile` (~2975) | swallows every error (no result) |
| Audit record | `devops/audit.ts recordDevopsAudit`, supervisor `devops.audit` (~4168) | runtime-neutral. For a boxed session (`s.boxed`, set for `devopsMode` `box` and `outside`) `inBoxAuditParams` drops in-box `refused` entries and stores `untrusted:<rule>`. `runnerRefusals` re-judges them with `s.session.guardConfig` and records `runner:<rule>` |
| Guard config builder | `ClaudeCodeAdapter.guardConfigFor` / `devopsGuard` (claude-code.ts ~1094-1201) | **still private to the Claude adapter** (GWP-443 4.2 planned the move; it was not done) |
| Outer-box orchestration | `ClaudeCodeAdapter.startBoxedSession` (~1834-2230) | Claude only. It sets `AOM_DEVOPS_GUARD`, binds `guardDir` read-only, decorates the session with `{ guardConfig, grantContext, grantFolders }` |
| Shared box helpers | `box/devops-launch.ts` | `devopsBoxProbe`, `pathSpellings`, `devopsGrantExtraDeny`, `openBoxGrants`, `boxGrantLines` |
| opencode DevOps | `adapters/opencode.ts startBoxed` (~753) | **inner box only** (`boxConfigDir(agentDir, 'inner', …)`, no `outer` plan, no guard). `opencodeDevopsRefusal` refuses `!devopsBox` with `devopsWorkProblem(…, 'outer')`, and also release prep and scans |
| opencode permission in the box | `opencodeBoxPermission` (~284) | `bash: { '*': 'allow' }` plus the role's denied prefixes. **opencode's own layer is not a guard** |
| Shell replacement | `sandbox/harness-sandbox.ts` `shellOverride` (Codex), `REAL_SHELL_IN_BOX = '/run/aom-real-bash'` | `harnessBwrapArgs` **throws** for `devopsBox` with any shim (`shellOverride`, `shimDir`, hidden files) |
| Shared guarantee words | `packages/shared/src/models/runtimes.ts` `DEVOPS_GUARANTEES`, `devopsGuaranteeProblem` | exist (planning note item 2 confirmed) |

### 2.2 Answers to the planning note's open items

1. **Refusal texts.** None of the guard's texts names a guarantee. `card_worktree` ends with `CARD_FENCE_TEXT`. `paths`, `path_denied`, `path_beyond_limit` and `path_unavailable` end with `grantedNote`. The shell must add the guarantee name (section 4.4).
2. **Shared guarantee refusals** exist: `DEVOPS_GUARANTEES` = approval ceiling, worktree protection, grant folders.
3. **opencode's permission** allows every shell command in the box (`'*': 'allow'`). The guard shell is the only per-command check.
4. **`loadGuardConfig` is not fail-closed** for worktrees and grants (see 2.1). The shell check needs a strict loader.
5. **Shell paths.** opencode's bash tool runs `$SHELL -c <command>` through a Node/Bun `spawn(command, { shell })`. Without `SHELL` it falls back to `bash` on PATH. Setting `SHELL=/bin/bash` and binding the shim over `/usr/bin/bash` and `/bin/bash` (the non-symlink ones, as `shellOverride` does) covers both. The real-binary probe (T7b) must prove it for the installed version.

### 2.3 Traps found in the code

- **The real shell path bypasses the classifier.** `classifyCommand` treats a word as a shell by `baseName` ∈ `SHELLS` (`bash sh zsh dash ksh`). `/run/aom-real-bash -c 'ssh host'` has the base name `aom-real-bash`, so the classifier judges it `ok`. The guard shell's real bash must live at a path whose base name is `bash`. Then a top-level `/run/aom-guard/bash -c '…'` is judged like `bash -c '…'`.
- **The launcher.** `wrapInHarnessSandbox` starts the box with `/bin/sh -c '<socat bridge>; exec "$@"'` (or `REAL_SHELL_IN_BOX` with `shellOverride`). Where `/bin/sh` is bash (Fedora, Arch), the launcher would hit the shim. With a guard shell the launcher must be the real shell path.
- **Nested shells.** The hook sees only the Bash tool's top-level command. A shim over `/usr/bin/bash` would see every nested `bash -c`, for example a build script's, or `npm run`'s `sh -c` where `sh` is bash. If it judged those too, it would refuse what the hook allows (`delete_outside` inside a build script, for example). Section 4.2 adds a marker so that only the top-level call is judged.
- **The audit cannot fall back to a file in the box.** `cfg.auditFile` is `<root>/logs/devops-audit.jsonl`, which is not writable in the box. So in the box "audit reachable" means "the `devops.audit` rpc succeeded".
- **Docker and the toolchain write.** Claude's outer box starts the Docker gatekeeper and opens the toolchain write. Building those for opencode is not part of this card (section 5). An opencode outer start that asks for them must refuse, not narrow silently.

## 3. Options compared

| | A. Shim calls a new `--shell-check` mode of `aom devops-guard` (**recommended**, = GWP-443 4.3) | B. Shim talks to the runner over IPC; the runner classifies | C. opencode plugin or permission hook |
|---|---|---|---|
| Same code, file and audit as the hook | yes: same verb, same `GuardConfig` file, same `auditEntry` and `devops.audit` rpc | same classifier, but a new rpc and the runner's copy of the config (the supervisor's `runnerRefusals` already does this, but only after the fact) | no: needs plugins (`OPENCODE_DISABLE_DEFAULT_PLUGINS`), runs inside the model's process, its settings are not a guarantee |
| Tamper resistance | shim and config are read-only binds; the real shell is reachable only through a judged path | same | weak |
| New surface | one verb flag, one shim, one sandbox input | a new IPC method, which the box can call | plugin API |
| Fail closed | the shim refuses on any non-zero exit | yes | unclear |

B would be stronger against forged entries, but the supervisor already re-judges boxed refusals (`runnerRefusals`) and drops in-box `refused` entries. So A gives the same trusted record as Claude's outer box today. C fails the "runner-owned enforcement point" rule of GWP-443.

## 4. Design (option A)

### 4.1 One decision function for the hook and the shell (guard.ts)

Split `runGuardHook` so both entries share the decision and the audit. The hook's behaviour stays byte-identical.

```ts
/** The guard's decision on one command and its audit record (shared by the Claude hook and the guard shell). */
export async function guardDecision(o: {
  command: string; cfg: GuardConfig; cwd: string; now: () => Date;
  report: (e: DevopsAuditEntry[]) => Promise<boolean>; deps?: GuardDeps;
}): Promise<{ verdict: GuardVerdict; entry: DevopsAuditEntry; recorded: boolean }> {
  let verdict: GuardVerdict;
  try { verdict = classifyCommand(o.command, o.cfg, o.cwd, o.deps); }
  catch { verdict = { decision: 'refused', rule: 'guard_error', reason: 'the DevOps guard could not judge this command' }; }
  const entry = auditEntry(o.cfg, o.command, verdict, o.now());
  let sent = false;
  try { sent = await o.report([entry]); } catch { sent = false; }
  const recorded = sent || (!!o.cfg.auditFile && appendAuditFile(o.cfg.auditFile, entry));
  return { verdict, entry, recorded };
}
export function appendAuditFile(file: string, entry: DevopsAuditEntry): boolean  // now returns whether it wrote
export const guardRefusalText = (v: GuardVerdict) => `Refused by the DevOps guard (${v.rule}): ${v.reason ?? 'not allowed'}`;
```

- `runGuardHook` keeps its own JSON parsing and early returns. It calls `guardDecision` and **ignores `recorded`**, as today. It uses `guardRefusalText`.
- **Classifier throw.** Today a throw in `classifyCommand` escapes `runGuardHook`, the verb fails, and Claude Code treats a hook that fails with an exit code other than 2 as "carry on". To keep the hook unchanged, catch only in the shell path: give `guardDecision` a `catchErrors` flag, or wrap it in the shell function. Do not change what the hook does on a throw in this card. Note it as a follow-up suggestion: the hook should fail closed too.
- New `loadGuardConfigStrict(file): GuardConfig | null`. It returns null when `file` is unset, unreadable, not JSON, or lacks `sessionRef` or `kind`. `loadGuardConfig` stays as it is for the hook.

### 4.2 The verb mode and the shim

**Verb.** `aom devops-guard --shell-check` (aom-cli.ts, same handler key). The command is read raw on stdin and the cwd is `process.cwd()`. The deps are the same as the hook's (`headBranch`, `originUrl`), and `report` is the same rpc. The new function:

```ts
export async function runGuardShellCheck(o: {
  command: string; cfg: GuardConfig | null; cwd: string; now?: () => Date;
  report: (e: DevopsAuditEntry[]) => Promise<boolean>; deps?: GuardDeps;
}): Promise<{ code: 0 | 2; stderr: string }>
```

- `cfg === null` → code 2, `Refused by the DevOps guard (guard_unavailable, approval ceiling, worktree protection, grant folders): its configuration could not be read, so nothing runs in this box. Say the command was not run.` Also try one report with `sessionRef: 'unknown'`; the supervisor rebinds it.
- An empty or whitespace command → code 0 with no audit, the same as the hook.
- `verdict.decision === 'refused'` → code 2, `stderr = shellRefusalText(verdict)` (4.4).
- Allowed but `!recorded` → code 2, `Refused by the DevOps guard (audit_unavailable, approval ceiling): the command could not be recorded in the DevOps audit, so it was not run.`
- Otherwise code 0.
- Give the rpc a time limit (about 15 s) so a hung runner refuses instead of hanging the agent.

**Shim** (new pure generator, for example `devopsGuardShellScript(o)` in `sandbox/harness-sandbox.ts` next to `shellShimScript`, or in a new `box/guard-shell.ts`). It is written by the runner into `guardDir`, next to the guard JSON, mode 0555. All paths are baked in as single-quoted literals: reject quotes and newlines, as `shellShimScript` does. Nothing is looked up on PATH and nothing is read from the environment except the marker.

```bash
#!/run/aom-guard/bash
# the outer box's shell: the runner checks each command of the CLI before it runs
REAL='/run/aom-guard/bash'
if [ "${AOM_DEVOPS_GUARDED:-}" = 1 ]; then exec -a "$0" "$REAL" "$@"; fi   # nested: inside an already checked command
orig=("$@"); cmd=""; mode=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|--login|--noprofile|--norc) shift ;;
    -c|-lc|-cl) shift; [ "$#" -ge 1 ] && { mode=c; cmd="$1"; shift; } ; break ;;
    *) break ;;
  esac
done
refuse() { printf '%s\n' "$1" >&2; exit 126; }
[ "$mode" = c ] && [ "$#" -eq 0 ] || refuse 'Refused by the DevOps guard (approval ceiling): the shell was started in a way the runner cannot check.'
printf '%s' "$cmd" | AOM_DEVOPS_GUARD='<guard file>' '<node>' '<aom script>' devops-guard --shell-check
rc=$?
[ "$rc" -eq 0 ] || { [ "$rc" -eq 2 ] && exit 126; refuse 'Refused by the DevOps guard (guard_error, approval ceiling): the check could not run.'; }
export AOM_DEVOPS_GUARDED=1
exec -a "$0" "$REAL" "${orig[@]}"
```

(Pseudocode. The builder sets the exact exit codes and texts. On exit 2 the verb has already printed the refusal on stderr.)

- `selfCommand('aom')` gives the `<node> <script…>` argv. Use the same words as Claude's `guardCommand()`; they are already reachable in the box through `aomReadPaths` and the node dir.
- `exec -a "$0"` keeps `sh` mode when `/bin/sh` is a link to bash.
- **The marker** `AOM_DEVOPS_GUARDED` is set only after a check, so it lives only in descendants of a checked command. The CLI process never has it: the adapter deletes it from `cmd.env` and a test asserts that. A command cannot set it for its own top-level check. `AOM_DEVOPS_GUARDED=1 bash -c 'ssh h'` is itself judged first, and the classifier judges the inner `bash -c`.
- **Stricter than the GWP-443 text on purpose.** A top-level call that is not exactly `[-l…] -c <command>` is refused (fail closed), not passed through. With the marker, scripts and `bash x.sh` run by a checked command are nested and pass, as with the hook. So only an unknown way of starting the shell by the CLI itself is refused, and a change in a future opencode version shows up as a refusal, not a silent gap.

### 4.3 The sandbox input (harness-sandbox.ts, harness-session.ts)

```ts
/** The real bash inside a box whose bash is the DevOps guard shell; its base name is `bash`, so the guard judges a call to it. */
export const GUARD_REAL_SHELL_IN_BOX = '/run/aom-guard/bash';
// HarnessSandboxInput:
/** DevOps outer box only: the guard shell bound read-only over the box's bash; the real bash only at GUARD_REAL_SHELL_IN_BOX. */
guardShell?: { shim: string; real: string };
/** The bash paths the guard shell covers on this host (non-symlink /usr/bin/bash, /bin/bash). */
export function guardShellPaths(): string[]
```

- `harnessBwrapArgs`: accept `guardShell` only with `devopsBox`. Throw when it is given without `devopsBox`, together with `shellOverride` or `shimDir`, or when `guardShellPaths()` is empty. Push `--ro-bind real GUARD_REAL_SHELL_IN_BOX`, then `--ro-bind shim p` for each covered path, after the system dirs, as `shellOverride` does. `--remount-ro /` stays last.
- `wrapInHarnessSandbox`: the launcher is `GUARD_REAL_SHELL_IN_BOX` when `guardShell` is set.
- `launchInHarnessSandbox`: with `l.sandbox.guardShell`, set `env.SHELL = '/bin/bash'` and delete `env.AOM_DEVOPS_GUARDED`.
- Codex's `shellOverride` and `REAL_SHELL_IN_BOX` stay unchanged.

### 4.4 Refusal text naming the guarantee (guard.ts)

```ts
/** The DevOps guarantee a guard rule protects (the words come from @aom/shared DEVOPS_GUARANTEES). */
export const GUARD_RULE_GUARANTEE: Readonly<Record<string, DevopsGuarantee>> = {
  off_workstation: 'approval', install_off: 'approval', docker_off: 'approval',
  card_worktree: 'worktrees',
  paths: 'grants', path_denied: 'grants', path_beyond_limit: 'grants', path_unavailable: 'grants', path_spelling: 'grants',
  // the builder walks every refuse(...) rule in guard.ts and maps the rest or leaves them out on purpose (secrets, delete floor, branches…)
};
export function shellRefusalText(v: GuardVerdict): string {
  const g = GUARD_RULE_GUARANTEE[v.rule];
  return g ? `Refused by the DevOps guard (${v.rule}, ${DEVOPS_GUARANTEES[g]}): ${v.reason ?? 'not allowed'}` : guardRefusalText(v);
}
```

The hook keeps `guardRefusalText`: Claude Code's behaviour does not change, and only the shell names the guarantee. A unit test asserts that every rule in the table appears in guard.ts, so a renamed rule fails the test.

### 4.5 Pure moves of the guard config (devops-launch.ts)

This finishes the extraction GWP-443 4.2 planned. Move without behaviour change:

- `ClaudeCodeAdapter.guardConfigFor` → `devopsGuardConfig(o: { runnerPaths; realHome; guard; kind; sandbox?; dockerRoute?; toolchainWrite?; grants? })` (spellings via `pathSpellings`).
- The file part of `devopsGuard` → `writeDevopsGuardFile(dir, cfg, kind): string`, together with `guardFileFor`, `pruneGuardFiles` and `GUARD_DIR` if they belong there.
- Optional: `grantAvoid` → `devopsGrantAvoid(plan, extras)`, so both adapters compute the folders a grant may never overlap from the plan in the same way.

Claude calls the moved functions. `devops-subscription-box-snapshot.test.ts`, `claude-guard`, `devops-guard*` and `devops-guard-for` must pass unchanged. That is the AC8 regression guard.

### 4.6 The opencode outer box (opencode.ts), still refused in production

- `startBoxed(input, chat)`: `level = !chat && !input.devopsBox ? 'outer' : 'inner'`, and `boxConfigDir(agentDir, level, requestId)`.
- Outer only:
  - `guardDir = ${configDir}.guard` and `launchDir` are cleaned first, as in Claude.
  - `pathGrant` and `grantContext` are built as in Claude (ceiling roots, `devopsGrantExtraDeny`, avoid).
  - `base = devopsGuardConfig(… dockerRoute: { kind: 'outer', docker: false }, toolchainWrite: null, grants: { dirs: [], pathGrant })`.
  - `openBoxGrants(input, base, ctx, input.alwaysWriteFolders ?? allowedPaths, root)` opens **once and Always** folders as fd binds, recorded first.
  - `cfg = devopsGuardConfig(…, grants: { dirs: grantDirs, pathGrant })` and `writeDevopsGuardFile(guardDir, cfg, 'shift')`.
  - Write the shim to `guardDir/bash`.
  - Plan: `plumbingReadPaths: [guardDir, …boxReadOnly]`, `outer: { devopsTools, cardWorktrees: <root>/worktrees, realHome }`, `fdBinds`, and `guardShell: { shim, real: realShellPath() }`.
  - Env: `AOM_DEVOPS_GUARD = file` (for the agent's information; the shim does not read it), `GIT_SSH_COMMAND = sshThroughProxy(BRIDGE_PORT)`.
  - Egress: `extraHosts` plus `input.outerEgress.hosts`, `publicEndpoints` and `privateEndpoints` from `outerEgress`, plus `store.endpoints()` as today. The org-sourced model routes need those. Whether the shell should see them is GWP-519's question.
  - Box config: `opencodeBoxPermission` unchanged, plus `formatter: false` and `lsp: false` if the pinned opencode version accepts them (check with `opencode-real`). Then opencode starts no programs of its own beside its shell tool.
  - Decorate the returned session with `{ guardConfig: cfg, grantContext, grantFolders: grantDirs }`. The supervisor's `runnerRefusals`, `checkedSwitch` and devops-approval judgement need these.
  - `onExit` removes `guardDir`, `launchDir` and the instructions, and runs `releaseWriters`.
- **Fail closed.**
  - `input.dockerGate` or `input.toolchainWrite` set → throw `runtime_role_refused: ${devopsGuaranteeProblem(['approval'], 'opencode's outer box has no Docker gatekeeper or tool-folder write yet: use Claude Code for it')}`. Never narrow silently.
  - `guardShellPaths()` empty, or `SHELL` not covered → `devopsGuaranteeProblem(['approval'], 'opencode starts its shell where the runner cannot guard it')` (GWP-443 4.3).
  - The guard file not written → throw, as Claude does.
- **Still refused in production.** `opencodeDevopsRefusal` keeps every refusal. Add a test hook `OpencodeHost.outerBox?: boolean` ("Test hook: start the outer box, which `start` otherwise refuses"). Only with it does `start()` skip the `'outer'` refusal: the `!input.devopsBox` branch. The release prep, scan and unboxed refusals stay even with the hook. `devopsWorkProblem` in shared, `runner.ts` and `supervisor.ts` are untouched. GWP-519 removes the hook and lifts the refusal.
- Non-DevOps opencode sessions (`run`/`runIn`), Gemini, Codex and Claude: unchanged.

### 4.7 Data model and API

- No server, schema, event or shared change. `GuardConfig`, `DevopsAuditEntry`, `DevopsApprovalData` and the approval flow are unchanged.
- Runner internal: the `--shell-check` flag of `devops-guard`; `guardDecision`, `runGuardShellCheck`, `loadGuardConfigStrict`, `shellRefusalText` and `GUARD_RULE_GUARANTEE`; `appendAuditFile` returns a boolean; `HarnessSandboxInput.guardShell`, `GUARD_REAL_SHELL_IN_BOX` and `guardShellPaths`; `devopsGuardConfig` and `writeDevopsGuardFile`; `OpencodeHost.outerBox`.

### 4.8 Tests (unit only; the real-bwrap tests skip without bubblewrap, as `devops-box-real.test.ts` does)

- **T-table** (new `devops-guard-shell.test.ts`). One `GuardConfig` with a card worktrees root, `pathGrant` with a ceiling root and a granted folder, and `approvedCommands: []`. Rows:
  - `ssh deploy@host uptime` (above the ceiling);
  - the same with `approvedCommands: [it]`;
  - `touch <worktrees>/c1/x` (card worktree);
  - `touch /srv/other/x` (outside the grants);
  - `touch <granted>/x` (inside a grant);
  - `ls -la` (below the ceiling);
  - `/run/aom-guard/bash -c 'ssh h'`, `AOM_DEVOPS_GUARDED=1 bash -c 'ssh h'` and `sh -c 'ssh h'` (shells);
  - a command that makes the classifier throw (stub `deps.headBranch` to throw), which is a shell-only row.

  Run each row through `runGuardHook` (JSON stdin) and through `runGuardShellCheck`. Assert equal decision and rule (allow ⇔ code 0; deny ⇔ code 2) and **deep-equal reported audit entries**, with `now` fixed. Assert that the shell texts contain `worktree protection`, `grant folders` and `approval ceiling` for the matching rows, and that the hook text is unchanged (snapshot of `guardRefusalText`).
- **T-fail-closed.**
  - A missing or bad guard file gives code 2 (`guard_unavailable`).
  - Report false with no audit file, or an unwritable one, gives code 2 (`audit_unavailable`). The hook in the same case still allows (unchanged).
  - A classifier throw gives code 2.
  - `appendAuditFile` returns false on an unwritable path.
- **T-shim** (real bash, no bwrap). Generate the shim with `REAL=/bin/bash` and the real `aom devops-guard --shell-check` argv (`selfCommand`). The guard file is in tmp and `auditFile` is in tmp, so the rpc fails and the file records. Spawn `shim -c '<cmd>'` the way opencode does:
  - a refused command exits 126, prints the guarantee text, and **its side effect did not happen** (`touch` marker absent);
  - an allowed command runs;
  - an approved above-ceiling command runs after it is added to `approvedCommands`;
  - `-c` with extra args, a bare `shim` and `shim script.sh` at top level are refused;
  - with `AOM_DEVOPS_GUARDED=1` in the environment the shim execs without a check (no audit line);
  - a guard that exits 1 gives 126.
- **T-sandbox** (`harness-sandbox.test.ts`).
  - `guardShell` without `devopsBox` throws; with `shellOverride` it throws.
  - The args contain `--ro-bind <real> /run/aom-guard/bash` and `--ro-bind <shim> <p>` for each of `guardShellPaths()`, with `--remount-ro /` last.
  - The launcher word is `/run/aom-guard/bash`.
  - `launchInHarnessSandbox` sets `SHELL=/bin/bash` and drops `AOM_DEVOPS_GUARDED`.
- **T-opencode** (extend `opencode-devops-box.test.ts`, fake launch, `outerBox: true`). The outer plan:
  - card worktrees read-only, `~/.ssh` read-only, root `--remount-ro`;
  - the guard shell present, `guardDir` read-only, the guard file written with `cardWorktreesRoot`, `pathGrant.granted` = the opened folders, and `approvedCommands` from the input;
  - once and Always folders as fd binds, recorded before launch;
  - the session carries `guardConfig`, `grantContext` and `grantFolders`;
  - `AOM_DEVOPS_GUARDED` is not in `cmd.env`;
  - the inner box has **no** guard shell.

  `dockerGate` or `toolchainWrite` → refused naming the approval ceiling. Without `outerBox`, the outer start is still refused exactly as today (the existing test stays). Release prep and scan are refused even with `outerBox`.
- **T7a real bwrap** (new `opencode-devops-guard-real.test.ts`, skip without bwrap). Launch an outer plan through the real `launchInHarnessSandbox`. Use a fake CLI (a node one-liner that reads commands from stdin and runs each with `spawnSync(process.env.SHELL, ['-c', line])`) and a small fake IPC server that answers `devops.audit` (`AOM_IPC_SOCKET` + token, as the IPC tests do). Check:
  1. `ssh` above the ceiling: refused, not run;
  2. `touch <worktrees>/c/x`: refused by the guard with "worktree protection", and with the guard bypassed via a nested `bash -c` the box still gives EROFS;
  3. a write outside the grants: refused with "grant folders", and the box gives EROFS;
  4. a write inside a grant succeeds and the folder is in `grantFolders()`;
  5. `/run/aom-guard/bash -c 'ssh h'` at top level: refused.

  The fake IPC server records the entries, and they match the T-table shape.
- **T7b real opencode** (pattern of `opencode-real.test.ts`, skip when opencode is not installed): the installed opencode's bash tool really runs the shim (a refused command comes back with the guard text). This is the R2 probe.
- **Regression.** Run the full `apps/runner` unit suite and `packages/shared`. `opencode-adapter`, `opencode-devops-box`, `opencode-devops-runner`, `devops-guard*`, `claude-guard`, `devops-subscription-box-snapshot`, `devops-gateway-box`, `harness-sandbox`, `codex-hardening` (the `shellOverride` path) and `grant-record` must stay green. Recorded decision: the timeout of `packages/shared` `capabilities.test.ts` "builtin-data.ts is current" may be raised if it times out under load.

## 5. Risks and limits

- **R1 Guardrail, not boundary** (as with the hook). `bash x.sh` with a script written earlier, `python -c 'os.system(...)'` and `echo cmd | bash` pass the classifier on Claude Code too. The boundary stays the box: card worktrees read-only, the root read-only, grants by fd, the egress allow-list, and the post-shift card fence. The T-table shows identical decisions, not a stronger guard. GWP-519/520 should say this in RUNNER.md.
- **R2 Shell coverage.** A future opencode version could start its shell differently. The shim refuses unknown top-level forms, and T7b fails. `/bin/sh` is not shimmed (dash), as GWP-443 R2 says.
- **R3 Per-command cost.** One node start plus one rpc per command (the same as the hook).
- **R4 Docker and toolchain write** are not in the opencode outer box after this card. They are refused at start, naming the approval ceiling. **GWP-519 must add them before it lifts the outer refusal**, by extracting `startBoxDockerGate` and `openToolchainWrite` from Claude as pure moves, or keep them refused there. GWP-519 also decides whether the box's shell should see `store.endpoints()`.
- **R5 Hook on a classifier throw** stays "carry on" (unchanged in this card). Suggest a follow-up so the hook fails closed too.
- **R6 Overlap with GWP-519**, which edits the same `opencode.ts` lines. Same builder, same group, done in order.
- **AC from the parent card, "devbox end-to-end"**: possible only after GWP-519 lifts the refusal. It is not part of this card's unit tests.

## 6. Differences from GWP-443 (design wins unless noted)

1. A top-level shell call that is not `-c <command>` is **refused**, where GWP-443 passes it through. With the nested marker (also new here), scripts run by a checked command still pass, so decisions equal the hook's. The card's fail-closed constraint requires it.
2. The real shell is at `/run/aom-guard/bash` instead of `REAL_SHELL_IN_BOX`, so the classifier sees a shell (a bypass found in 2.3).
3. The shell refusal adds the guarantee name. GWP-443 said "the same refusal text as the hook". The card's requirement 6 asks for the guarantee name, and the hook text stays unchanged.
4. The opencode outer box has no Docker gatekeeper or toolchain write yet (refused, R4). The design's `launchDevopsBox` is not introduced: opencode keeps its own `startBoxed`, as built in GWP-443.

## 7. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| 1 above the ceiling held, not run; after approval runs | 4.1/4.2 (code 2 → exit 126 with the hook's `aom devops-approval` ask; `approvedCommands` from the input in the guard file; hold and resume unchanged) | T-table rows 1-2, T-shim, T7a(1), T-opencode (approved commands in the file) |
| 2 card worktree write blocked, names worktree protection | `card_worktree` → `worktrees` in 4.4; box ro (outer plan) | T-table, T-shim, T7a(2) |
| 3 write outside the grants blocked, names grant folders | path rules → `grants` in 4.4; fd grants, root ro | T-table, T7a(3) |
| 4 at or below the ceiling inside the grants runs | allowed → `exec` of the real shell | T-table, T-shim, T7a(4) |
| 5 every command in the audit with the hook's fields | `guardDecision` + `auditEntry` + the same rpc; boxed handling unchanged | T-table (deep-equal entries), T7a |
| 6 same classifier; identical decisions for a shared table | `guardDecision` used by both; no second classifier | T-table |
| 7 no shell that bypasses the guard | shim over every bash path; real bash only at a path the classifier judges; launcher fixed; marker only after a check; unknown forms refused; `SHELL` set | T-sandbox, T-shim, T-opencode, T7a(5), T7b |
| 8 others unchanged | hook text and flow unchanged; pure moves; production refusals kept; Codex `shellOverride` untouched | existing suites, snapshot test |
