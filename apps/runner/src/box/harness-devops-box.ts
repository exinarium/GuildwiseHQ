import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type DevopsWork,
  devopsGuaranteeProblem,
  devopsUnboxedProblem,
  devopsWorkProblem,
  type RuntimeEnvironment,
} from '@aom/shared';
import { toolchainReadPaths } from '../adapters/claude-policy.ts';
import {
  BRIDGE_PORT,
  devopsBoxPrivateEndpoints,
  type HarnessLaunch,
  type LaunchedHarness,
  launchInHarnessSandbox,
  SHELL_DOMAINS,
} from '../adapters/harness-session.ts';
import { type ProcessSpec, spawnSession } from '../adapters/process-session.ts';
import type { ChatStartInput, RuntimeSession, ShiftStartInput } from '../adapters/types.ts';
import type { GuardConfig } from '../devops/guard.ts';
import { holdWriters } from '../git/pushable-tips.ts';
import type { RunnerPaths } from '../paths.ts';
import { policyDir as localPolicyDir } from '../policy/store.ts';
import {
  GUARD_REAL_SHELL_IN_BOX,
  harnessMounts,
  realShellPath,
  systemRoBinds,
} from '../sandbox/harness-sandbox.ts';
import { selfCommand } from '../shims.ts';
import { accountHome, toolchainsRoot } from '../toolchain/user-install.ts';
import { CodexLatch, codexResponseGate } from './codex-exec-gate.ts';
import { boxConfigDir, type KeepRule, type RoOverlay, resetBoxDir } from './config-dir.ts';
import {
  type BoxDockerGate,
  boxGrantLines,
  devopsGrantExtraDeny,
  devopsGuardConfig,
  type OpenedGrants,
  type OpenedToolchainWrite,
  openBoxGrants,
  openOuterToolchainWrite,
  PREP_WRITE_TEXT,
  pathSpellings,
  releasePrepBoxProblem,
  startBoxDockerGate,
  writeDevopsGuardFile,
} from './devops-launch.ts';
import { impliedHosts, sshThroughProxy } from './egress-allow.ts';
import type { GrantContext } from './folder-check.ts';
import { GUARDED_MARKER, stripShellStartupEnv, writeDevopsGuardShell } from './guard-shell.ts';
import {
  type BoxPlanInput,
  boxSandbox,
  MODEL_UPSTREAM,
  type ModelCredential,
  type ModelProxyPlan,
  modelProxyPlan,
} from './launch.ts';
import { boxAuditOf, ledgerAuditOptions } from './model-audit.ts';
import { codexDeclaredFunctions } from './model-filter.ts';
import { type LedgerCommandOf, type LedgerDialect, ModelLedger } from './model-ledger.ts';
import { boxPath, identityOf, pinGitCommandScope, writeBoxToolPins } from './tool-pins.ts';

type DevopsShiftInput = Pick<ShiftStartInput, 'kind' | 'boxRequestId' | 'devopsBox' | 'devopsGuard'>;

/**
 * GWP-509/563/576: the DevOps work a shift start asks of a harness CLI (opencode, the Gemini CLI, Codex); `unboxed`: a DevOps
 * shift with no box request, or a read-only scan that is not boxed in the inner box. One mapping for every harness CLI.
 */
export function harnessDevopsWork(input: DevopsShiftInput): DevopsWork | 'unboxed' {
  if (input.kind === 'release_prep' || input.devopsGuard?.shiftKind === 'release_prep') return 'prep';
  // GWP-563: a read-only scan runs only in the inner box; one that is not boxed there is refused as unboxed
  if (input.devopsGuard?.readOnlyScan) return input.boxRequestId && input.devopsBox ? 'scan' : 'unboxed';
  if (!input.boxRequestId) return 'unboxed';
  return input.devopsBox ? 'box' : 'outer';
}

/**
 * GWP-509/576: why a DevOps shift cannot run on this harness CLI as asked, naming the guarantee, or null. The inner box, the
 * outer box (with the runner's guard shell, where it can run here), a read-only scan in the inner box and release prep in its
 * narrowed outer box run where the shared table and the guard shell allow them; nothing ever runs unboxed. The same rule the
 * runner applies before it holds anything (devopsWorkProblem).
 */
export function harnessDevopsRefusal(
  runtime: string,
  input: DevopsShiftInput,
  env: RuntimeEnvironment = {},
): string | null {
  const work = harnessDevopsWork(input);
  return work === 'unboxed' ? devopsUnboxedProblem(runtime, env) : devopsWorkProblem(runtime, '', work, env);
}

/**
 * GWP-564/576: the refusal of a DevOps box whose audited model route (the request filter and the model ledger) cannot be
 * built. DevOps never falls back to another route.
 */
export function modelRouteRefusal(provider: string, why: string): Error {
  return new Error(
    `runtime_role_refused: ${devopsGuaranteeProblem(['approval'], `the runner could not set up the audited model route for ${provider || 'the provider'} (${why}), and DevOps never runs without it`)}`,
  );
}

/** GWP-576: the audited model route of a session: the provider credential, the ledger's dialect and shell tools. */
export interface HarnessModelRoute {
  provider: string;
  cred: ModelCredential;
  /** The upstream of an Anthropic-format credential (absent: Anthropic's). */
  upstream?: string;
  dialect: LedgerDialect;
  shellTools: readonly string[];
  commandOf?: LedgerCommandOf;
  /**
   * GWP-622: the Codex route: the Responses filter's Codex profile and a response gate that checks and records each tool call
   * (the `exec` form) before the box gets it. Only Codex sets it.
   */
  codex?: boolean;
}

/** GWP-576: why the audited route of `m` cannot be built (a dry plan without an observer), or null. */
export function modelRouteProblem(
  m: HarnessModelRoute | { provider: string; problem: string },
): string | null {
  if ('problem' in m) return m.problem;
  try {
    modelProxyPlan(m.cred, m.upstream ?? MODEL_UPSTREAM, { serverTools: 'none' });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'the model route could not be built';
  }
}

/** What the box needs to know about one CLI. Never a credential: the model's key is added by the egress route. */
export interface HarnessBoxCli {
  /** The runtime id (`opencode`, `gemini`, `codex`). */
  runtime: string;
  /** The runtime's short name, as the refusals name it. */
  short: string;
  /** The checked binary (looked up on the runner's own PATH). */
  bin(): { path: string; real: string };
  /** The CLI's install folders, read-only in the box. */
  installDirs(real: string): string[];
  /** Why the box cannot start for this agent (bubblewrap, the box, a key, the model route), or null. */
  boxMissing(agent: { model: string; orgId?: string; account?: string }): string | null;
  /** The runner's guard-shell environment for this CLI (`guardShellMissing`, `harness`). */
  guardShellEnv(): RuntimeEnvironment;
  /** GWP-576: the audited model route of this session, or why there is none. */
  modelRoute(
    input: ShiftStartInput | ChatStartInput,
  ): HarnessModelRoute | { provider: string; problem: string };
  /**
   * GWP-654: what of the box's config dir survives the reset at the start of a box (the resumed session's data only; nothing
   * without `resume`). Everything else, the box home included, is deleted, so no file left by an earlier turn (a plugin, a
   * hook, a config entry, a shell startup file) is loaded by the CLI at this start.
   */
  keepState(resume?: string): KeepRule;
  /** Writes the CLI's config into the box's config dir (pointing it at `plan`'s route and bearer) and returns how to start it. */
  command(o: {
    input: ShiftStartInput | ChatStartInput;
    chat: boolean;
    outer: boolean;
    scan: boolean;
    prep: boolean;
    configDir: string;
    boxHome: string;
    tmp: string;
    /**
     * GWP-654: the runner's read-only folder beside the config dir (`<configDir>.ro`), emptied at every start: the CLI's config
     * layers the runner writes there cannot be changed from inside the box.
     */
    roDir: string;
    /** The instructions (the agent's, plus the box's grant lines). */
    instructions: string;
    /** The writable grant folders bound in the box. */
    grantDirs: string[];
    /** The audited model route: its prefix behind the bridge port, and the per-session bearer the box presents. */
    plan: ModelProxyPlan;
    /**
     * GWP-665: the tool pins (`writeBoxToolPins`: git, npm, pnpm, curl, docker ... pointed at runner files in `<roDir>/tools`).
     * The launch adds them to the CLI's environment; a CLI whose commands do not inherit it (Codex) passes them on itself.
     */
    toolEnv: Record<string, string>;
  }): {
    args: string[];
    env: Record<string, string>;
    stdin: string;
    files: string[];
    /** GWP-654: folders inside the writable request folder the box hides behind an empty tmpfs (a CLI's workspace config). */
    maskDirs?: string[];
    /** GWP-665: files and folders in the config dir bound read-only over themselves for the turn (`roOverlay`). */
    roOverlays?: RoOverlay[];
    /** GWP-665: folders reset to their keep rule at exit and on a failed start (Codex: only the rollouts stay). */
    resetAtExit?: Array<{ dir: string; keep: KeepRule }>;
  };
  /** The stream parser of a session; `ledger` is the proxy's view of auth failures and limits (outside the box). */
  session(
    input: ShiftStartInput | ChatStartInput,
    chat: boolean,
    ledger: ModelLedger,
  ): Pick<
    ProcessSpec,
    'parseLine' | 'usage' | 'contextTokens' | 'exitError' | 'failureText' | 'authFailure' | 'usageLimit'
  >;
}

export interface HarnessBoxDeps {
  paths?: RunnerPaths | undefined;
  realHome: string;
  toolchainPaths: string[];
  extraAllowedDomains: string[];
  /** The owner's private endpoints (only the ones the box's routes go to are opened). */
  endpoints: string[];
  launch?: ((l: HarnessLaunch) => Promise<LaunchedHarness>) | undefined;
  proxyTest?: HarnessLaunch['proxyTest'];
  platform?: NodeJS.Platform | undefined;
  /** Test hook: runs after the tool folder's writer entry is recorded. */
  afterToolchainWriter?: (() => void) | undefined;
}

/**
 * GWP-509/576: the one DevOps launcher of the harness CLIs (opencode, the Gemini CLI, Codex): a DevOps request shift or chat
 * turn in the runner's safety box.
 *
 * - The inner box (GWP-443): an empty read-only root, only the request folder, the box's config dir and tmp writable, the
 *   remembered Always folders bound by their checked fd; the project's clones read-only; no card worktrees, no Docker.
 * - The outer box (GWP-518, approved work): the real home read-only, the card worktrees read-only, once and Always folders by
 *   fd, and the DevOps guard shell over the box's bash, so every command the CLI's shell runs is judged by the same guard,
 *   guard file and audit as Claude Code's hook. GWP-565: Docker only through the runner's gatekeeper and the DevOps tools
 *   folder write, each only where its own protection opens (the same helpers as Claude Code's outer box).
 * - A read-only scan (GWP-563): always the inner level, no grants, Docker, tool write or outer egress, and the guard shell
 *   holding the scan allowlist.
 * - Release prep (GWP-566): the outer box narrowed for it (no grants, tool folder, Docker, credentials or ssh; the clone
 *   read-only).
 * - The model only through the audited model route (GWP-564): the request filter and the model ledger that writes the DevOps
 *   audit; no key or login in the box, and no other route.
 *
 * Never `hiddenFromShell`, `replaceShell`, an aom-only shell or a write scope: a DevOps box refuses them. Fails closed.
 */
export async function launchHarnessDevopsBox(
  cli: HarnessBoxCli,
  input: ShiftStartInput | ChatStartInput,
  chat: boolean,
  d: HarnessBoxDeps,
): Promise<RuntimeSession> {
  const shift = chat ? undefined : (input as ShiftStartInput);
  const scan = shift?.devopsGuard?.readOnlyScan === true;
  // a scan is always the inner level
  const outer = shift !== undefined && !shift.devopsBox && !scan;
  // the levels with the guard shell: the outer box, and a scan in the inner box
  const guarded = outer || scan;
  // GWP-566: a release prep runs in the outer box narrowed for it (judged by the shift's kind, not its level: a prep asking
  // for the inner box is refused by the backstop below)
  const prep = shift !== undefined && harnessDevopsWork(shift) === 'prep';
  const prepBox = prep ? shift?.releasePrepBox : undefined;
  if (shift && scan) {
    // GWP-563 backstop: a read-only scan gets no write grant, no Docker, no tool write and no outer egress
    if (
      !shift.devopsBox ||
      shift.alwaysWriteFolders?.length ||
      shift.onceWriteFolders?.length ||
      shift.dockerGate ||
      shift.toolchainWrite ||
      shift.outerEgress
    )
      throw new Error(
        `runtime_role_refused: ${devopsGuaranteeProblem(['grants'], 'a read-only scan gets no write grant, Docker, tool write or outer network: it runs only in the inner box')}`,
      );
    const refusal = devopsWorkProblem(cli.runtime, '', 'scan', cli.guardShellEnv());
    if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
  }
  if (shift && prep) {
    // GWP-566 backstop: before any folder, tool write or gatekeeper is opened
    const problem = releasePrepBoxProblem(shift);
    if (problem) throw new Error(`runtime_role_refused: ${devopsGuaranteeProblem(['approval'], problem)}`);
  }
  if (shift && outer) {
    const refusal = devopsWorkProblem(cli.runtime, '', prep ? 'prep' : 'outer', cli.guardShellEnv());
    if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
  }
  const missing = cli.boxMissing({
    model: input.agent.model,
    ...(input.orgId ? { orgId: input.orgId } : {}),
    ...(input.account ? { account: input.account } : {}),
  });
  if (missing) throw new Error(`the safety box for DevOps cannot start on this computer: ${missing}`);
  // GWP-564/576: the model only through Claude Code's model proxy plan (one route: the model's provider), fed into the ledger
  // that writes the DevOps audit; a shift never runs without it, and there is no other route
  const m = cli.modelRoute(input);
  if ('problem' in m) throw modelRouteRefusal(m.provider, m.problem);
  const audit = shift ? boxAuditOf(shift) : undefined;
  if (shift && !audit)
    throw modelRouteRefusal(m.provider, 'the runner did not attach the model-call audit to this box');
  const ledger = new ModelLedger({
    ...ledgerAuditOptions(audit),
    dialect: m.dialect,
    shellTools: m.shellTools,
    ...(m.commandOf ? { commandOf: m.commandOf } : {}),
    ...(m.codex ? { gatedCalls: true } : {}),
  });
  // GWP-622: the Codex route's filter profile and response gate share one latch: after a refusal nothing more goes upstream
  const latch = m.codex ? new CodexLatch() : undefined;
  let plan: ModelProxyPlan;
  try {
    plan = modelProxyPlan(m.cred, m.upstream ?? MODEL_UPSTREAM, {
      serverTools: 'none',
      observe: ledger.observer(),
      ...(latch
        ? {
            profile: 'codex' as const,
            latch,
            // GWP-650: a function call must match a tool the request offered (its namespace included)
            responseGate: (_status, _headers, sent) =>
              codexResponseGate({ ledger, latch, declared: codexDeclaredFunctions(sent) }),
          }
        : {}),
    });
  } catch (e) {
    throw modelRouteRefusal(
      m.provider,
      e instanceof Error ? e.message : 'the model route could not be built',
    );
  }
  const bin = cli.bin();
  const requestId = 'shiftId' in input ? (input.boxRequestId as string) : `chat-${input.chatId}`;
  const agentDir = dirname(input.sandbox.home);
  const configDir = boxConfigDir(agentDir, outer ? 'outer' : 'inner', requestId);
  const tmp = join(input.sandbox.tmp, requestId);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  // GWP-654: at every start, every level: the config dir (the box home included) is reset to the resumed session's data, so
  // nothing a turn left there (a plugin, a hook, a config entry, a shell startup file) is loaded by the CLI at this start
  resetBoxDir(configDir, cli.keepState(input.resumeSessionId));
  // GWP-654: the runner's config layers the CLI reads, beside the config dir and read-only in the box (written per start)
  const roDir = `${configDir}.ro`;
  rmSync(roDir, { recursive: true, force: true });
  mkdirSync(roDir, { mode: 0o700 });
  // the guard file and guard shell (outer box, scan) sit beside the config dir, read-only in the box: the session cannot
  // rewrite them
  const guardDir = `${configDir}.guard`;
  if (guarded) rmSync(guardDir, { recursive: true, force: true });
  const boxHome = join(configDir, 'home');
  mkdirSync(boxHome, { recursive: true, mode: 0o700 });
  const root = d.paths?.root ?? dirname(dirname(agentDir));
  const script = selfCommand('aom').at(-1);
  const aomReadPaths = [d.paths?.bin ?? join(root, 'bin'), ...(script ? [dirname(script)] : [])];
  const toolchainDirs = toolchainReadPaths(
    [...d.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
    process.execPath,
    d.realHome,
  );
  const boxReadOnly = 'shiftId' in input ? (input.boxReadOnly ?? []) : [];
  const planBase: BoxPlanInput = {
    level: outer ? 'outer' : 'inner',
    requestDir: input.cwd,
    configDir,
    tmp,
    aomReadPaths,
    plumbingReadPaths: guarded ? [guardDir, roDir, ...boxReadOnly] : [roDir, ...boxReadOnly],
    claudeBin: bin.real,
    cliInstallDirs: cli.installDirs(bin.real),
    toolchainReadDirs: toolchainDirs,
    // GWP-566: release prep reads its clone (the worktree's objects and admin dir) read-only
    cloneDirs: [...new Set([...(input.readDirs ?? []), ...(prepBox ? [prepBox.clone] : [])])],
    ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
    ...(outer
      ? {
          outer: {
            devopsTools: join(root, 'devops-tools'),
            cardWorktrees: join(root, 'worktrees'),
            realHome: d.realHome,
            ...(prep ? { releasePrep: true as const } : {}),
          },
        }
      : {}),
  };
  const nl = {
    home: d.realHome,
    policyRoot: localPolicyDir(),
    worktrees: join(root, 'worktrees'),
    runnerRoot: root,
  };
  const grantCtx = (): GrantContext => {
    const plain = boxSandbox(planBase);
    return {
      roots: shift?.ceilingRoots ?? [],
      nl,
      avoid: [
        ...new Set([
          ...harnessMounts(plain).map((x) => x.dest),
          ...plain.readonly,
          ...plain.writable,
          configDir,
          tmp,
          input.cwd,
          ...(guarded ? [guardDir] : []),
          roDir,
          ...systemRoBinds(),
          ...toolchainDirs,
          toolchainsRoot(accountHome()),
          ...(shift?.toolchainWrite ? [shift.toolchainWrite.root] : []),
        ]),
      ],
      accountHome: accountHome(),
      extraDeny: devopsGrantExtraDeny(),
    };
  };
  // the remembered Always folders (shifts only: a chat has no grants), with the same checks and record as Claude Code's
  let grants: OpenedGrants | undefined;
  let grantContext: GrantContext | undefined;
  let guard: { cfg: GuardConfig; file: string; shell: string } | undefined;
  let grantDirs: string[] = [];
  let pathGrant: NonNullable<GuardConfig['pathGrant']> | undefined;
  // gate-fixes-3 (B1, REVIEW B-1), GWP-565: the outer box's tool-folder write, before the guard file (the writer entry first,
  // then the pinned subroots read fresh); null where the "download tools" tick is off or the folder checks fail. The inner box,
  // release prep and chats never get it (the supervisor sends `toolchainWrite` and `dockerGate` for outside runs only).
  const tcw: OpenedToolchainWrite | null =
    shift && outer && !prep
      ? openOuterToolchainWrite(shift.toolchainWrite, {
          platform: d.platform ?? process.platform,
          shiftId: shift.shiftId,
          policyDir: localPolicyDir(),
          nl,
          ...(d.afterToolchainWriter ? { afterWriter: d.afterToolchainWriter } : {}),
        })
      : null;
  const dropToolWrite = () => {
    for (const f of tcw?.folders.splice(0) ?? []) f.close();
    tcw?.release();
  };
  // the outer box's guard configuration: the same builder and the same Docker route and tool write as Claude Code's
  const outerGuardConfig = (s: ShiftStartInput, dirs: string[], pg: NonNullable<GuardConfig['pathGrant']>) =>
    devopsGuardConfig({
      paths: d.paths,
      realHome: d.realHome,
      guard: s.devopsGuard,
      kind: 'shift',
      sandbox: s.sandbox,
      dockerRoute: { kind: 'outer', docker: !!s.dockerGate },
      toolchainWrite: tcw?.write ?? null,
      grants: { dirs, pathGrant: pg },
    });
  const always = shift ? (shift.alwaysWriteFolders ?? []) : [];
  try {
    if (shift && prep) {
      // GWP-566: release prep opens no grant folder (its worktree, the cwd, is its only writable work folder, never recorded)
      pathGrant = { roots: [], boxHome, deny: devopsGrantExtraDeny(), unavailable: PREP_WRITE_TEXT };
    } else if (shift && outer) {
      // the outer box: once (re-derived from the approved commands by the guard) and Always folders, then the guard file
      // with exactly the folders the box binds (the same order and builder as Claude Code's outer box)
      const spell = (p: string) => pathSpellings(p, d.realHome);
      pathGrant = { roots: (shift.ceilingRoots ?? []).flatMap(spell), boxHome, deny: devopsGrantExtraDeny() };
      grantContext = grantCtx();
      const base = outerGuardConfig(shift, [], pathGrant);
      if (!base) throw new Error('the DevOps guard could not be attached to the outer box');
      grants = openBoxGrants(
        shift,
        base,
        grantContext,
        shift.alwaysWriteFolders ?? shift.devopsGuard?.access?.allowedPaths ?? [],
        d.paths?.root,
      );
      grantDirs = [...grants.always, ...grants.once].map((f) => f.real);
    } else if (always.length && shift) {
      grants = openBoxGrants(shift, undefined, grantCtx(), always, d.paths?.root);
    }
  } catch (err) {
    dropToolWrite();
    rmSync(roDir, { recursive: true, force: true });
    throw err;
  }
  // gate-fixes-3 (R2-3, S6): the tool-folder fds come after every Desk folder grant, so a grant covering the tool folder can
  // never re-open a pinned version read-write (bubblewrap applies the fd binds in this order)
  const opened: Array<OpenedGrants['always'][number] | OpenedToolchainWrite['folders'][number]> = outer
    ? [...(grants?.always ?? []), ...(grants?.once ?? []), ...(tcw?.folders.splice(0) ?? [])]
    : (grants?.always ?? []);
  // R4-B2: Docker only through the gatekeeper (started below, closed with the session or on a failed start)
  let docker: BoxDockerGate | undefined;
  let files: string[] = [];
  let resets: Array<{ dir: string; keep: KeepRule }> = [];
  const resetAll = (list: Array<{ dir: string; keep: KeepRule }>) => {
    for (const r of list) resetBoxDir(r.dir, r.keep);
  };
  try {
    if (shift && outer && pathGrant) {
      const cfg = outerGuardConfig(shift, grantDirs, pathGrant);
      if (!cfg) throw new Error('the DevOps guard could not be attached to the outer box');
      const file = writeDevopsGuardFile(guardDir, cfg, 'shift');
      const shell = writeDevopsGuardShell(guardDir, {
        realShell: GUARD_REAL_SHELL_IN_BOX,
        guardFile: file,
        aom: selfCommand('aom'),
      });
      guard = { cfg, file, shell };
    } else if (shift && scan) {
      // GWP-563: the scan's guard: the read-only allowlist and audit, its scratch the request folder (the devops-done check)
      const cfg = devopsGuardConfig({
        paths: d.paths,
        realHome: d.realHome,
        guard: shift.devopsGuard,
        kind: 'shift',
        sandbox: { home: boxHome, scratch: input.cwd, tmp },
        dockerRoute: { kind: 'none' },
        toolchainWrite: null,
      });
      if (!cfg?.readOnlyScan) throw new Error('the DevOps scan guard could not be attached to the box');
      const file = writeDevopsGuardFile(guardDir, cfg, 'shift');
      const shell = writeDevopsGuardShell(guardDir, {
        realShell: GUARD_REAL_SHELL_IN_BOX,
        guardFile: file,
        aom: selfCommand('aom'),
      });
      guard = { cfg, file, shell };
    }
    // REVIEW S5: a card worktree is only ever bound read-only into a container (devops-launch.ts)
    if (shift && outer && shift.dockerGate)
      docker = await startBoxDockerGate(shift.dockerGate, {
        cwd: input.cwd,
        worktrees: join(root, 'worktrees'),
      });
    const boxPlan = boxSandbox({
      ...planBase,
      // the gatekeeper's folder (its socket) read-only in the box; the real daemon socket is never bound
      ...(docker ? { plumbingReadPaths: [...(planBase.plumbingReadPaths ?? []), docker.dir] } : {}),
      ...(opened.length
        ? {
            fdBinds: opened.map((f, i) => ({
              fdIndex: 3 + i,
              real: f.real,
              // a pinned tool version is bound read-only
              writable: f.writable !== false,
            })),
          }
        : {}),
    });
    const identity = identityOf(input.env);
    const toolEnv = writeBoxToolPins({ roDir, boxHome, ...(identity ? { identity } : {}) });
    const cmd = cli.command({
      input,
      chat,
      outer,
      scan,
      prep,
      configDir,
      boxHome,
      tmp,
      roDir,
      instructions: `${input.instructionsMarkdown ?? ''}${boxGrantLines(grants, boxHome, d.realHome, prep ? PREP_WRITE_TEXT : undefined)}`,
      grantDirs: opened.filter((f) => f.writable !== false).map((f) => f.real),
      plan,
      toolEnv,
    });
    files = cmd.files;
    resets = cmd.resetAtExit ?? [];
    // GWP-654: a CLI's workspace config folder in the request folder, hidden behind an empty tmpfs (never writable on the host)
    const maskedOnly = cmd.maskDirs?.length ? { ...boxPlan, maskDirs: cmd.maskDirs } : boxPlan;
    // GWP-665: the CLI's own config files and code folders, read-only for the turn
    const masked = cmd.roOverlays?.length ? { ...maskedOnly, roOverlays: cmd.roOverlays } : maskedOnly;
    const sandboxPlan = guard
      ? { ...masked, guardShell: { shim: guard.shell, real: realShellPath() } }
      : masked;
    const env: Record<string, string> = { ...cmd.env };
    // GWP-665: every tool a command runs reads the runner's config, never a file a command of this turn wrote into the box
    // HOME; a CLI's own read-only XDG_CONFIG_HOME (opencode, under roDir) is kept
    const ownXdg = env.XDG_CONFIG_HOME?.startsWith(`${roDir}/`) ? env.XDG_CONFIG_HOME : undefined;
    Object.assign(env, toolEnv, ownXdg ? { XDG_CONFIG_HOME: ownXdg } : {});
    pinGitCommandScope(env);
    if (env.PATH !== undefined)
      env.PATH = boxPath(env.PATH, [configDir, tmp, input.cwd], outer ? [join(root, 'devops-tools')] : []);
    if (guard) {
      // for the agent's information (the guard shell has the file baked in); git over ssh only through the egress proxy, and
      // only in the outer box (a scan has no push)
      env.AOM_DEVOPS_GUARD = guard.file;
      // GWP-566: release prep never pushes and has no ssh path at all
      if (outer && !prep) env.GIT_SSH_COMMAND = sshThroughProxy(BRIDGE_PORT);
    }
    // the marker that lets a nested shell skip the guard is never in the CLI's environment
    delete env[GUARDED_MARKER];
    // GWP-623: nothing in the CLI's environment makes a guarded bash run a startup file or an imported function
    if (guard) stripShellStartupEnv(env);
    if (outer) {
      // R4-B2: the outer box reaches Docker only through the gatekeeper; an inherited daemon address or context never passes
      // into the box
      delete env.DOCKER_HOST;
      delete env.DOCKER_CONTEXT;
      if (docker) Object.assign(env, docker.env);
    }
    const routes = [plan.route];
    const egress = outer && !prep ? shift?.outerEgress : undefined;
    // GWP-519: only the owner's entries the box's model routes go to (never the rest of the list)
    const privateEndpoints = [
      ...devopsBoxPrivateEndpoints(routes, d.endpoints),
      ...(egress?.privateEndpoints ?? []),
    ];
    const harness = await (d.launch ?? launchInHarnessSandbox)({
      routes,
      // S5: no direct line to any model service; the model only through the routes
      cliHosts: [],
      // a scan gets no extra hosts (as Claude Code's scan sandbox)
      extraHosts: scan
        ? []
        : [
            ...d.extraAllowedDomains,
            ...(egress?.hosts ?? []),
            // gate-fixes-3 (b, S1): GitHub's download hosts, outer box only, and only when the tool-folder write really
            // opened (the "download tools" tick and the folder checks): a dropped grant gets no hosts either
            ...(tcw
              ? impliedHosts([...SHELL_DOMAINS, ...d.extraAllowedDomains, ...(egress?.hosts ?? [])])
              : []),
          ],
      ...(privateEndpoints.length ? { privateEndpoints } : {}),
      ...(egress?.endpoints.length ? { publicEndpoints: egress.endpoints } : {}),
      ...(d.proxyTest ? { proxyTest: d.proxyTest } : {}),
      sandbox: sandboxPlan,
      // the install is bound by its real folder: start it by its checked real path
      cmd: { bin: bin.real, args: cmd.args, env },
    });
    // gate-fixes-2 S13: a folder the box binds writable that lies in a git clone makes this session a writer there
    const releaseWriters = await holdWriters(opened.filter((f) => f.writable !== false).map((f) => f.real));
    const dk = docker;
    const cleanupFiles = files;
    const cleanupResets = resets;
    const session = spawnSession({
      otherBranchesFenced: true,
      bin: harness.command.bin,
      args: harness.command.args,
      cwd: input.cwd,
      env: harness.command.env,
      inheritEnv: false,
      ...(opened.length ? { extraFds: opened.map((f) => f.fd) } : {}),
      input: cmd.stdin,
      ...cli.session(input, chat, ledger),
      ...(input.logFile ? { logFile: input.logFile } : {}),
      onExit: async () => {
        try {
          await harness.cleanup();
        } finally {
          for (const f of cleanupFiles) rmSync(f, { recursive: true, force: true });
          resetAll(cleanupResets);
          if (guarded) rmSync(guardDir, { recursive: true, force: true });
          rmSync(roDir, { recursive: true, force: true });
          await releaseWriters();
          tcw?.release();
          await dk?.close();
        }
      },
    });
    // the session owns the gatekeeper from here (closed in onExit)
    docker = undefined;
    // B5: the guard the runner wrote, kept in memory for the runner's own judgement of a held or refused command
    return guard
      ? Object.assign(session, {
          guardConfig: guard.cfg,
          ...(grantContext ? { grantContext } : {}),
          ...(grantDirs.length ? { grantFolders: grantDirs } : {}),
        })
      : session;
  } catch (err) {
    for (const f of files) rmSync(f, { recursive: true, force: true });
    resetAll(resets);
    if (guarded) rmSync(guardDir, { recursive: true, force: true });
    rmSync(roDir, { recursive: true, force: true });
    await docker?.close();
    tcw?.release();
    throw err;
  } finally {
    // the child holds its own copies of the fds after spawn
    for (const f of opened) f.close();
  }
}
