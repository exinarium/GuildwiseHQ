import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type DevopsWork,
  devopsGuaranteeProblem,
  devopsPrepUnavailable,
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
} from '../adapters/harness-session.ts';
import { type ProcessSpec, spawnSession } from '../adapters/process-session.ts';
import type { ChatStartInput, RuntimeSession, ShiftStartInput } from '../adapters/types.ts';
import type { GuardConfig } from '../devops/guard.ts';
import { holdWriters } from '../git/pushable-tips.ts';
import type { RunnerPaths } from '../paths.ts';
import { policyDir as localPolicyDir } from '../policy/store.ts';
import type { EgressRoute } from '../sandbox/egress-proxy.ts';
import {
  GUARD_REAL_SHELL_IN_BOX,
  harnessMounts,
  realShellPath,
  systemRoBinds,
} from '../sandbox/harness-sandbox.ts';
import { selfCommand } from '../shims.ts';
import { accountHome, toolchainsRoot } from '../toolchain/user-install.ts';
import { boxConfigDir } from './config-dir.ts';
import {
  boxGrantLines,
  devopsGrantExtraDeny,
  devopsGuardConfig,
  type OpenedGrants,
  openBoxGrants,
  pathSpellings,
  writeDevopsGuardFile,
} from './devops-launch.ts';
import { sshThroughProxy } from './egress-allow.ts';
import type { GrantContext } from './folder-check.ts';
import { GUARDED_MARKER, writeDevopsGuardShell } from './guard-shell.ts';
import { type BoxPlanInput, boxSandbox } from './launch.ts';

type DevopsShiftInput = Pick<ShiftStartInput, 'kind' | 'boxRequestId' | 'devopsBox' | 'devopsGuard'>;

/**
 * GWP-509: the DevOps work a shift start asks of a harness CLI (the Gemini CLI, Codex); `unboxed`: a DevOps shift with no box
 * request. The same mapping as opencode's (opencodeDevopsWork).
 */
export function harnessDevopsWork(input: DevopsShiftInput): DevopsWork | 'unboxed' {
  if (input.kind === 'release_prep' || input.devopsGuard?.shiftKind === 'release_prep') return 'prep';
  if (input.devopsGuard?.readOnlyScan) return 'scan';
  if (!input.boxRequestId) return 'unboxed';
  return input.devopsBox ? 'box' : 'outer';
}

/**
 * GWP-509: why a DevOps shift cannot run on this harness CLI as asked, naming the guarantee, or null. The inner box and the outer
 * box (with the runner's guard shell, where it can run here) run; release prep and a scan run outside any box and are refused;
 * nothing ever runs unboxed. The same rule the runner applies before it holds anything (devopsWorkProblem).
 */
export function harnessDevopsRefusal(
  runtime: string,
  input: DevopsShiftInput,
  env: RuntimeEnvironment = {},
): string | null {
  const work = harnessDevopsWork(input);
  return work === 'unboxed' ? devopsUnboxedProblem(runtime, env) : devopsWorkProblem(runtime, '', work, env);
}

/** GWP-509: what the outer DevOps box of a harness CLI cannot provide yet (the supervisor leaves both out; the launch refuses them). */
export function harnessOuterLacks(short: string): { docker: string; toolWrite: string } {
  return {
    docker: `${short}'s outer box has no Docker gatekeeper yet`,
    toolWrite: `${short}'s outer box cannot write the tool folder yet`,
  };
}

/** What the box needs to know about one CLI. Never a credential: the model's key is added by the egress route. */
export interface HarnessBoxCli {
  /** The runtime id (`gemini`, `codex`). */
  runtime: string;
  /** The runtime's short name, as the refusals name it. */
  short: string;
  /** The checked binary (looked up on the runner's own PATH). */
  bin(): { path: string; real: string };
  /** The CLI's install folders, read-only in the box. */
  installDirs(real: string): string[];
  /** Why the box cannot start for this agent (bubblewrap, the box, a key), or null. */
  boxMissing(agent: { model: string; orgId?: string; account?: string }): string | null;
  /** The runner's guard-shell environment for this CLI (`guardShellMissing`, `harness`). */
  guardShellEnv(): RuntimeEnvironment;
  /** Writes the CLI's config into the box's config dir and returns how to start it. */
  command(o: {
    input: ShiftStartInput | ChatStartInput;
    chat: boolean;
    outer: boolean;
    configDir: string;
    boxHome: string;
    tmp: string;
    /** The instructions (the agent's, plus the box's grant lines). */
    instructions: string;
    /** The writable grant folders bound in the box. */
    grantDirs: string[];
  }): { args: string[]; env: Record<string, string>; stdin: string; files: string[] };
  /** The model route(s): the key is added outside the box. */
  routes(input: ShiftStartInput | ChatStartInput): EgressRoute[];
  /** The stream parser of a session. */
  session(
    input: ShiftStartInput | ChatStartInput,
    chat: boolean,
  ): Pick<ProcessSpec, 'parseLine' | 'usage' | 'contextTokens' | 'exitError' | 'authFailure' | 'usageLimit'>;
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
}

/**
 * GWP-509: a DevOps request shift or chat turn of a harness CLI in the runner's safety box, the same plan as opencode's
 * (adapters/opencode.ts startBoxed): the inner box (only the request folder, the config dir and tmp writable, Always folders by
 * their checked fd; no worktrees, no Docker) or, for approved work, the outer box with the DevOps guard shell over the box's
 * bash, so every command the CLI's shell runs is judged by the same guard, guard file and audit as Claude Code's hook. The
 * model only through the proxy's routes (no key or login in the box). Never `hiddenFromShell`, `replaceShell`, an aom-only
 * shell or a write scope: a DevOps box refuses them. Fails closed.
 */
export async function launchHarnessDevopsBox(
  cli: HarnessBoxCli,
  input: ShiftStartInput | ChatStartInput,
  chat: boolean,
  d: HarnessBoxDeps,
): Promise<RuntimeSession> {
  const shift = chat ? undefined : (input as ShiftStartInput);
  const outer = shift !== undefined && !shift.devopsBox;
  const lacks = harnessOuterLacks(cli.short);
  // GWP-566 backstop: this box has no release-prep narrowing (credentials, remotes and ssh stay in its outer box), so a
  // release prep never reaches it, whatever the shared table says
  if (
    shift &&
    (shift.kind === 'release_prep' || shift.releasePrepBox || shift.devopsGuard?.shiftKind === 'release_prep')
  )
    throw new Error(
      `runtime_role_refused: ${devopsGuaranteeProblem(['approval'], devopsPrepUnavailable(cli.short))}`,
    );
  if (shift && outer) {
    // the supervisor sends neither (outerBoxLacks); this is the backstop
    if (shift.dockerGate || shift.toolchainWrite)
      throw new Error(
        `runtime_role_refused: ${devopsGuaranteeProblem(['approval'], `${shift.dockerGate ? lacks.docker : lacks.toolWrite}: use Claude Code for it`)}`,
      );
    const refusal = devopsWorkProblem(cli.runtime, '', 'outer', cli.guardShellEnv());
    if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
  }
  const missing = cli.boxMissing({
    model: input.agent.model,
    ...(input.orgId ? { orgId: input.orgId } : {}),
    ...(input.account ? { account: input.account } : {}),
  });
  if (missing) throw new Error(`the safety box for DevOps cannot start on this computer: ${missing}`);
  const bin = cli.bin();
  const requestId = 'shiftId' in input ? (input.boxRequestId as string) : `chat-${input.chatId}`;
  const agentDir = dirname(input.sandbox.home);
  const configDir = boxConfigDir(agentDir, outer ? 'outer' : 'inner', requestId);
  const tmp = join(input.sandbox.tmp, requestId);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  // the outer box's guard file and guard shell sit beside the config dir, read-only in the box
  const guardDir = `${configDir}.guard`;
  if (outer) rmSync(guardDir, { recursive: true, force: true });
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
    plumbingReadPaths: outer ? [guardDir, ...boxReadOnly] : boxReadOnly,
    claudeBin: bin.real,
    cliInstallDirs: cli.installDirs(bin.real),
    toolchainReadDirs: toolchainDirs,
    cloneDirs: input.readDirs ?? [],
    ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
    ...(outer
      ? {
          outer: {
            devopsTools: join(root, 'devops-tools'),
            cardWorktrees: join(root, 'worktrees'),
            realHome: d.realHome,
          },
        }
      : {}),
  };
  const grantCtx = (): GrantContext => {
    const plain = boxSandbox(planBase);
    return {
      roots: shift?.ceilingRoots ?? [],
      nl: {
        home: d.realHome,
        policyRoot: localPolicyDir(),
        worktrees: join(root, 'worktrees'),
        runnerRoot: root,
      },
      avoid: [
        ...new Set([
          ...harnessMounts(plain).map((m) => m.dest),
          ...plain.readonly,
          ...plain.writable,
          configDir,
          tmp,
          input.cwd,
          ...(outer ? [guardDir] : []),
          ...systemRoBinds(),
          ...toolchainDirs,
          toolchainsRoot(accountHome()),
        ]),
      ],
      accountHome: accountHome(),
      extraDeny: devopsGrantExtraDeny(),
    };
  };
  let grants: OpenedGrants | undefined;
  let grantContext: GrantContext | undefined;
  let guard: { cfg: GuardConfig; file: string; shell: string } | undefined;
  let grantDirs: string[] = [];
  let pathGrant: NonNullable<GuardConfig['pathGrant']> | undefined;
  const outerGuardConfig = (s: ShiftStartInput, dirs: string[], pg: NonNullable<GuardConfig['pathGrant']>) =>
    devopsGuardConfig({
      paths: d.paths,
      realHome: d.realHome,
      guard: s.devopsGuard,
      kind: 'shift',
      sandbox: s.sandbox,
      dockerRoute: { kind: 'outer', docker: false },
      toolchainWrite: null,
      grants: { dirs, pathGrant: pg },
    });
  const always = shift ? (shift.alwaysWriteFolders ?? []) : [];
  if (shift && outer) {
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
  const opened = outer ? [...(grants?.always ?? []), ...(grants?.once ?? [])] : (grants?.always ?? []);
  let files: string[] = [];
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
    }
    const boxPlan = boxSandbox({
      ...planBase,
      ...(opened.length
        ? { fdBinds: opened.map((f, i) => ({ fdIndex: 3 + i, real: f.real, writable: true })) }
        : {}),
    });
    const sandboxPlan = guard
      ? { ...boxPlan, guardShell: { shim: guard.shell, real: realShellPath() } }
      : boxPlan;
    const cmd = cli.command({
      input,
      chat,
      outer,
      configDir,
      boxHome,
      tmp,
      instructions: `${input.instructionsMarkdown ?? ''}${boxGrantLines(grants, boxHome, d.realHome)}`,
      grantDirs: opened.map((f) => f.real),
    });
    files = cmd.files;
    const env: Record<string, string> = { ...cmd.env };
    if (guard) {
      // for the agent's information (the guard shell has the file baked in); git over ssh only through the egress proxy
      env.AOM_DEVOPS_GUARD = guard.file;
      env.GIT_SSH_COMMAND = sshThroughProxy(BRIDGE_PORT);
    }
    // the marker that lets a nested shell skip the guard is never in the CLI's environment
    delete env[GUARDED_MARKER];
    const routes = cli.routes(input);
    const egress = outer ? shift?.outerEgress : undefined;
    // only the owner's entries the box's model routes go to (never the rest of the list)
    const privateEndpoints = [
      ...devopsBoxPrivateEndpoints(routes, d.endpoints),
      ...(egress?.privateEndpoints ?? []),
    ];
    const harness = await (d.launch ?? launchInHarnessSandbox)({
      routes,
      // S5: no direct line to any model service; the model only through the routes
      cliHosts: [],
      extraHosts: [...d.extraAllowedDomains, ...(egress?.hosts ?? [])],
      ...(privateEndpoints.length ? { privateEndpoints } : {}),
      ...(egress?.endpoints.length ? { publicEndpoints: egress.endpoints } : {}),
      ...(d.proxyTest ? { proxyTest: d.proxyTest } : {}),
      sandbox: sandboxPlan,
      // the install is bound by its real folder: start it by its checked real path
      cmd: { bin: bin.real, args: cmd.args, env },
    });
    // a folder the box binds writable that lies in a git clone makes this session a writer there
    const releaseWriters = await holdWriters(opened.map((f) => f.real));
    const session = spawnSession({
      otherBranchesFenced: true,
      bin: harness.command.bin,
      args: harness.command.args,
      cwd: input.cwd,
      env: harness.command.env,
      inheritEnv: false,
      ...(opened.length ? { extraFds: opened.map((f) => f.fd) } : {}),
      input: cmd.stdin,
      ...cli.session(input, chat),
      ...(input.logFile ? { logFile: input.logFile } : {}),
      onExit: async () => {
        try {
          await harness.cleanup();
        } finally {
          for (const f of files) rmSync(f, { recursive: true, force: true });
          if (outer) rmSync(guardDir, { recursive: true, force: true });
          await releaseWriters();
        }
      },
    });
    // the guard the runner wrote, kept in memory for the runner's own judgement of a held or refused command
    return guard
      ? Object.assign(session, {
          guardConfig: guard.cfg,
          ...(grantContext ? { grantContext } : {}),
          ...(grantDirs.length ? { grantFolders: grantDirs } : {}),
        })
      : session;
  } catch (err) {
    for (const f of files) rmSync(f, { recursive: true, force: true });
    if (outer) rmSync(guardDir, { recursive: true, force: true });
    throw err;
  } finally {
    // the child holds its own copies of the fds after spawn
    for (const f of opened) f.close();
  }
}
