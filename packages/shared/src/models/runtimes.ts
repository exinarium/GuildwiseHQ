import type { AgentPermissions } from '../roles/schema.ts';
import { splitBackendModel } from './backends.ts';
import { DIRECT_RUNTIME } from './direct.ts';

/**
 * The CLI harness runtimes besides Claude Code (docs/RUNNER.md, "Sandbox parity of the other runtimes"). Each runs a vendor's
 * agent CLI on the workstation for card work and chats, inside an OS sandbox the runner (or the CLI) provides. A role may only
 * run on one of them when the sandbox keeps every guarantee the role relies on: this module is the single rule the server (hiring,
 * moving an agent, the CEO's raise-model action), the runner (at session start) and the web (pickers) share.
 */
export const CODEX_RUNTIME = 'codex';
export const GEMINI_RUNTIME = 'gemini';
export const OPENCODE_RUNTIME = 'opencode';

/** Runtimes whose agents run inside a harness sandbox with restrictions, in the order the pickers list them. */
export const CLI_HARNESS_RUNTIMES: readonly string[] = [CODEX_RUNTIME, GEMINI_RUNTIME, OPENCODE_RUNTIME];

/**
 * The CEO's guarantees, by the words its refusals use. Its restricted profile (read, its own scratch, the shell limited to aom,
 * no web or MCP) runs on every runtime that can limit the shell to aom; its full-power profile needs Claude Code.
 */
export const CEO_GUARANTEES = {
  aomShell: 'a shell limited to aom',
  fullPower: "the full-power profile (Claude Code's deny floor, guard hook and permission relay)",
} as const;
export type CeoGuarantee = keyof typeof CEO_GUARANTEES;

/** "the CEO cannot run on <where>: <guarantee> is not available (<why>)": role and runtime words only, never a credential. */
export const ceoGuaranteeProblem = (where: string, g: CeoGuarantee, why?: string): string =>
  `the CEO cannot run on ${where}: ${CEO_GUARANTEES[g]} is not available${why ? ` (${why})` : ''}`;

/**
 * The CEO's real permissions on every runtime (what `buildCeoSettings` gives it on Claude Code): read, its scratch, and a
 * shell limited to aom. The stored role says `shell`; a harness adapter must never read that as a full shell.
 */
export const CEO_EFFECTIVE_PERMISSIONS: Pick<AgentPermissions, 'allowedTools' | 'writableGlobs' | 'browser'> =
  {
    allowedTools: ['read'],
    writableGlobs: [],
    browser: false,
  };

/** Is this the DevOps engineer (the built-in role)? One spelling for every check. */
export const isDevopsRole = (role: { roleKey: string; isDevops?: boolean }): boolean =>
  role.isDevops === true || role.roleKey === 'devops';

/** Is this the CEO (the built-in role)? */
export const isCeoRole = (role: { roleKey: string }): boolean => role.roleKey === 'ceo';

/**
 * The three guarantees the DevOps engineer relies on, by the words its refusals use (docs/RUNNER.md, "DevOps boxes"). They are
 * held by the runner (its safety box, the hold of anything above the approval ceiling, the checked grant binds and the card
 * fence), never by a runtime's own settings or hooks: DevOps runs on a runtime or backend only where that box runs it.
 */
export const DEVOPS_GUARANTEES = {
  approval: 'approval ceiling',
  worktrees: 'worktree protection',
  grants: 'grant folders',
} as const;
export type DevopsGuarantee = keyof typeof DEVOPS_GUARANTEES;
const ALL_DEVOPS_GUARANTEES: readonly DevopsGuarantee[] = ['approval', 'worktrees', 'grants'];

/** A DevOps refusal: which guarantees cannot be held, and why. Every DevOps refusal is written with it. */
export function devopsGuaranteeProblem(missing: readonly DevopsGuarantee[], why: string): string {
  return `DevOps needs its ${missing.map((m) => DEVOPS_GUARANTEES[m]).join(', ')}, which cannot be held here: ${why}`;
}

/**
 * The Claude Code backends whose model calls the DevOps safety box can carry without a credential entering the box (a model
 * proxy route per backend). A gateway (a local model behind one too): its token is added by the runner's proxy outside the
 * box. Bedrock: the runner's route signs each request (AWS SigV4 or the Bedrock API key) outside the box. Vertex AI: the
 * runner mints the access token from the service account outside the box and refreshes it before it expires. Any other backend
 * is refused, naming the guarantees.
 */
export const DEVOPS_BOX_BACKENDS: readonly string[] = ['gateway', 'bedrock', 'vertex'];

export interface RuntimeGuarantees {
  runtime: string;
  /** For messages: "the Gemini CLI runtime". */
  label: string;
  /** The product's short name: "Gemini CLI". */
  short: string;
  /**
   * A role without the `shell` tool can still run: the runtime has a shell that runs only `aom ...` (the way Claude Code allows
   * `Bash(aom:*)`). False: the runtime always has a full shell, so shell-less roles stay on Claude Code.
   */
  aomOnlyShell: boolean;
  /**
   * `aomOnlyShell` holds only in the runner's own harness sandbox (Codex on Linux and WSL2: the box's `bash` is a shim that runs
   * `aom ...` and nothing else); the sandbox of the same CLI on macOS (its own permission profile) always has a full shell. The
   * runner passes where it runs (`RuntimeEnvironment.harness`); the server, which does not know, lets the role through.
   */
  aomOnlyShellNeedsHarness?: boolean;
  /**
   * Chromium can run from the agent's own shell inside this runtime's sandbox (E2E suites with `playwright test`): `true` in the
   * runtime's sandbox, `'harness'` only in the runner's harness box. Informational only (the shift note): a browser role is never
   * refused for it, because the runner's own browser tool (`aom browser`, docs/RUNNER.md "Runner browser tool") serves every
   * runtime from the runner's browser box.
   */
  shellBrowser: boolean | 'harness';
  /**
   * A role that may write only some paths (`writableGlobs`) can be confined: the runner's harness sandbox mounts the worktree
   * read-only except the allowed folders and files (docs/RUNNER.md, "Path-limited edit").
   */
  pathScopedWrites: boolean;
  /**
   * The runner's DevOps safety box can run this CLI (inner and outer box, the model through the proxy, the outer box's command
   * guard). False: DevOps is refused here, naming the three guarantees.
   */
  devopsBox: boolean;
  /** The box exists only where the session runs in the runner's harness sandbox (Codex: not where it uses its own sandbox). */
  devopsBoxNeedsHarness?: boolean;
  /** The runner's DevOps safety box for this runtime is bubblewrap only (Linux, WSL2): there is none on macOS yet. */
  devopsBoxLinuxOnly?: boolean;
  /**
   * The runner's guard shell checks each command this CLI's shell runs in the outer box against the approvals (the same
   * classifier, guard file and audit as Claude Code's hook). Without it DevOps here runs in the inner box only. Whether the guard
   * shell can run on a given workstation is the runner's check (`RuntimeEnvironment.guardShellMissing`).
   */
  devopsGuardShell?: boolean;
  /**
   * The runner runs a read-only DevOps scan of this CLI in its inner box, with the guard shell holding the scan's read-only
   * allowlist and audit (needs `devopsGuardShell`). Without it a scan is refused here (it runs outside any box on Claude Code).
   */
  devopsScanInBox?: boolean;
  /**
   * The runner runs this runtime's DevOps release prep in its outer box, narrowed for release prep (no credentials, no grants,
   * no tool folder, no Docker, the release work as the only writable folder), with the guard shell (needs `devopsGuardShell`).
   * Without it release prep is refused here.
   */
  devopsPrepInBox?: boolean;
  /**
   * GWP-576: why the runner's safety box cannot carry this CLI's DevOps sessions yet, though it is built for them (`devopsBox`):
   * every DevOps session is refused with this reason, before anything is held.
   */
  devopsBoxRefused?: string;
  /**
   * GWP-650: DevOps runs only on these exact versions of this CLI (`RuntimeEnvironment.runtimeVersion`); any other, or one that
   * could not be read, is refused. No ranges.
   */
  devopsProvenVersions?: readonly string[];
  /**
   * `pathScopedWrites` holds only in the runner's own sandbox (the harness box on Linux, the Seatbelt box on macOS:
   * `RuntimeEnvironment.osWriteLimit`); the CLI's own sandbox (Codex's permission profile on macOS or with `sandbox: 'native'`)
   * has not been proven to give it. Same pattern as `aomOnlyShellNeedsHarness`.
   */
  pathScopedWritesNeedsHarness?: boolean;
}

/** The guarantee a role with a write scope relies on, as the refusals name it. */
export const PATH_LIMITED_EDIT = 'path-limited edit';

/** The refusal when the write scope cannot be enforced: it names the guarantee and the reason, never the vendor. */
export const pathLimitedEditRefusal = (reason: string): string =>
  `${PATH_LIMITED_EDIT} cannot be enforced on this computer: ${reason}`;

/** The reason when the session would run in a sandbox other than the runner's own. */
export const NOT_RUNNER_SANDBOX_REASON =
  'the sandbox this runtime uses has not been proven to keep writes inside the allowed paths, and the private space of the Guildwise app is not used for this runtime here';

/**
 * A role that may edit only some paths of its worktree: the architect, the writer, a custom role with a non-empty
 * `writableGlobs`. An edit role with no write path at all (the business roles, which work in their own scratch folder) is
 * not one: its sandbox and permissions are unchanged. The tester (its E2E folders, browsers) has its own rules.
 */
export const isPathLimitedEdit = (r: RoleForRuntimeCheck): boolean =>
  r.permissions.allowedTools.includes('edit') &&
  Array.isArray(r.permissions.writableGlobs) &&
  r.permissions.writableGlobs.length > 0 &&
  r.roleKey !== 'tester' &&
  !r.permissions.browser;

/** Whether a computer proved the runner's write limit for a runtime (`RuntimeInfo.writeLimit`). Absent is `unknown`. */
export type WriteLimitState = 'proven' | 'not_working' | 'unknown';

/** The runtimes whose shifts check the write limit at start (the CLI runtimes); the others report nothing about it. */
export const WRITE_LIMIT_RUNTIMES: readonly string[] = ['claude-code', ...CLI_HARNESS_RUNTIMES];

/** A role the write-limit rule applies to: path-limited edit, never DevOps or the CEO (same test as `osWriteLimit`). */
export const needsWriteLimit = (role: RoleForRuntimeCheck): boolean =>
  !role.isDevops && role.roleKey !== 'devops' && !isCeoRole(role) && isPathLimitedEdit(role);

/** What a runtime report says about the write limit; absent (an older runner, not checked yet) is unknown. */
export function writeLimitOf(r: { writeLimit?: WriteLimitState; writeLimitReason?: string } | undefined): {
  state: WriteLimitState;
  reason?: string;
} {
  const state = r?.writeLimit ?? 'unknown';
  return r?.writeLimitReason ? { state, reason: r.writeLimitReason } : { state };
}

/**
 * Placing `role` on a runtime with this report: `refused` (with the reason) when the computer reported the write limit not
 * working, `unknown` when nothing is known (not blocking: the shift start decides), null when it is proven, the role does not
 * need it or the runtime has no such check. One rule for the server and the web.
 */
export function writeLimitPlacement(
  role: RoleForRuntimeCheck,
  runtime: string,
  report: { writeLimit?: WriteLimitState; writeLimitReason?: string } | undefined,
): { kind: 'refused'; reason: string } | { kind: 'unknown' } | null {
  if (!needsWriteLimit(role) || !WRITE_LIMIT_RUNTIMES.includes(runtime)) return null;
  const { state, reason } = writeLimitOf(report);
  if (state === 'proven') return null;
  if (state === 'unknown') return { kind: 'unknown' };
  return { kind: 'refused', reason: reason ?? pathLimitedEditRefusal(OS_WRITE_LIMIT_MISSING_REASON) };
}

/** "<computer>: <runtime> cannot run this agent: <reason>". */
export const writeLimitRefusal = (workstation: string, runtimeLabel: string, reason: string): string =>
  `${workstation}: ${runtimeLabel} cannot run this agent: ${reason}`;

/** The non-blocking note when the computer has not reported its write limit. */
export const WRITE_LIMIT_UNKNOWN_NOTE =
  "This computer has not reported yet whether it can keep this agent's writes inside its allowed paths. The hire goes ahead; if it cannot, the agent's shifts are refused when they start.";

/**
 * GWP-650: a Codex DevOps session asked for a tool, a namespace or an exec script the runner does not allow: the call did not
 * run, and the session ends with this text and the reason (the ledger and the DevOps audit hold the detail).
 */
export const CODEX_DEVOPS_TOOL_FORM_REFUSED =
  'the Guildwise app refused a Codex tool call in a DevOps box because it is not on the allow list (a tool or namespace other than the allowed tools in functions, or an exec script outside the checked form), so it did not run';

/**
 * The Codex versions whose real program passed the DevOps proof on a devbox (codex-devops-guard-real.test.ts, 24 Dec 2026:
 * every command through the guard shell and the audited route, a refused command without effect). Exact versions only: a
 * new version needs a new proof and a change here.
 */
export const CODEX_DEVOPS_PROVEN_VERSIONS: readonly string[] = ['0.163.0', '0.180.0'];

/** A version string the refusal may show (x.y.z with an optional pre-release/build part); anything else reads as unknown. */
const SHOWN_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;

/** Why DevOps cannot run on this version of a runtime with proven versions, or null for a proven one (exact match only). */
export function devopsVersionProblem(
  short: string,
  proven: readonly string[],
  version: string | null,
): string | null {
  if (version !== null && proven.includes(version)) return null;
  const list = proven.join(' and ');
  const what =
    version !== null && SHOWN_VERSION.test(version)
      ? `${short} ${version} is installed here`
      : `the ${short} version here is unknown (the Guildwise app could not read it)`;
  return `${what}, but DevOps runs only on ${short} ${list}, the versions proven to send every command through the Guildwise app's guard: install one of them or pick another runtime for the DevOps engineer`;
}

/** What each runtime's sandbox can and cannot give a role. Claude Code is the reference and is not listed. */
export const RUNTIME_GUARANTEES: Readonly<Record<string, RuntimeGuarantees>> = {
  [CODEX_RUNTIME]: {
    runtime: CODEX_RUNTIME,
    label: 'the Codex runtime',
    short: 'Codex',
    // Q68: in the runner's harness sandbox the box's bash is the aom-only shim (docs/RUNNER.md, "Codex without a shell")
    aomOnlyShell: true,
    aomOnlyShellNeedsHarness: true,
    shellBrowser: 'harness',
    pathScopedWrites: true,
    pathScopedWritesNeedsHarness: true,
    // the runner launches Codex in its DevOps safety box (inner, and outer with the guard shell) only in its harness sandbox
    devopsBox: true,
    devopsBoxNeedsHarness: true,
    devopsBoxLinuxOnly: true,
    devopsGuardShell: true,
    // GWP-576: scans in the inner box and release prep in the narrowed outer box, both behind the guard shell (refused where
    // the runner's guard shell does not cover every command Codex starts: `guardShellMissing`)
    devopsScanInBox: true,
    devopsPrepInBox: true,
    // GWP-650: DevOps runs only on the Codex versions proven on a devbox; any other, or an unreadable one, is refused
    devopsProvenVersions: CODEX_DEVOPS_PROVEN_VERSIONS,
  },
  [GEMINI_RUNTIME]: {
    runtime: GEMINI_RUNTIME,
    label: 'the Gemini CLI runtime',
    short: 'Gemini CLI',
    aomOnlyShell: true,
    shellBrowser: true,
    pathScopedWrites: true,
    // the runner launches the Gemini CLI in its DevOps safety box: the inner box, and the outer box with the guard shell
    devopsBox: true,
    devopsBoxLinuxOnly: true,
    devopsGuardShell: true,
    // GWP-576: a read-only scan runs in the inner box, release prep in the narrowed outer box, both with the guard shell
    devopsScanInBox: true,
    devopsPrepInBox: true,
  },
  [OPENCODE_RUNTIME]: {
    runtime: OPENCODE_RUNTIME,
    label: 'the opencode runtime',
    short: 'opencode',
    aomOnlyShell: true,
    shellBrowser: true,
    pathScopedWrites: true,
    // the runner launches opencode in its DevOps safety box: the inner box, and the outer box with the guard shell
    devopsBox: true,
    devopsBoxLinuxOnly: true,
    devopsGuardShell: true,
    // a read-only scan runs in the inner box with the guard shell
    devopsScanInBox: true,
    // release prep runs in the outer box, narrowed for it, with the guard shell
    devopsPrepInBox: true,
  },
};

/** Does the runner run this runtime's read-only DevOps scans in its inner box (opencode, the Gemini CLI, Codex)? False for Claude Code. */
export const devopsScanInBox = (runtime: string): boolean => {
  const g = RUNTIME_GUARANTEES[runtime];
  return g?.devopsScanInBox === true && g.devopsGuardShell === true;
};

/** Does the runner run this runtime's DevOps release prep in its outer box (opencode, the Gemini CLI, Codex)? False for Claude Code. */
export const devopsPrepInBox = (runtime: string): boolean => {
  const g = RUNTIME_GUARANTEES[runtime];
  return g?.devopsPrepInBox === true && g.devopsGuardShell === true;
};

/** Why release prep cannot run on a runtime whose safety box cannot narrow itself for it yet (`devopsPrepInBox` absent). */
export const devopsPrepUnavailable = (short: string): string =>
  `${short}'s safety box cannot narrow itself for release prep yet (no git credentials, the release work as its only writable folder): use Claude Code or opencode for the DevOps engineer that prepares releases`;

/** Where a runtime runs, for the guarantees that depend on it. */
export interface RuntimeEnvironment {
  /** The session runs in the runner's own harness sandbox (false: the CLI's own sandbox, as Codex does on macOS). Unknown: absent. */
  harness?: boolean;
  /**
   * The runner's operating-system write limit for path-limited edit can start here (bubblewrap on Linux and WSL2, Seatbelt on
   * macOS). Unknown (the server, the web): absent.
   */
  osWriteLimit?: boolean;
  /**
   * Why the guard shell cannot run on this workstation (the runner probes it), or absent when it can or the caller does not
   * know (the server). Only read for work outside the inner box on a runtime with `devopsGuardShell`, and for a read-only scan on a
   * runtime with `devopsScanInBox` (the scan's allowlist and audit sit in the guard shell).
   */
  guardShellMissing?: string;
  /**
   * The runtime's version as this computer read it (`RuntimeInfo.version`); null when it could not be read. Absent: the caller
   * does not know (the web picker, a server path without the workstation's report); the runner always sets it for a runtime
   * with `devopsProvenVersions`. Exact comparison, no ranges.
   */
  runtimeVersion?: string | null;
  /** The runner's operating system (`process.platform`). Absent: unknown (the server, the web); only 'darwin' changes an answer. */
  platform?: string;
}

/** Why the DevOps engineer cannot run on a runtime whose DevOps box exists on Linux only, on a Mac (`devopsBoxLinuxOnly`). */
export function devopsMacRuntimeText(runtime: string): string {
  const short = RUNTIME_GUARANTEES[runtime]?.short ?? runtime;
  return `The DevOps engineer cannot run on ${short} on a Mac yet. Use Claude Code.`;
}

/** The reason when the runner's write limit for path-limited edit cannot start on this workstation. */
export const OS_WRITE_LIMIT_MISSING_REASON =
  "the Guildwise app's operating-system write limit (bubblewrap on Linux, Seatbelt on macOS) cannot start here";

export interface RoleForRuntimeCheck {
  roleKey: string;
  isDevops?: boolean;
  permissions: Pick<AgentPermissions, 'allowedTools' | 'writableGlobs' | 'browser'>;
}

/** The guarantees a role may need from a runtime; every refusal names the one that cannot be met. */
export type RoleGuarantee = 'own_guard' | 'aom_only_shell' | 'path_scoped_writes';

export const ROLE_GUARANTEE_TEXT: Readonly<Record<RoleGuarantee, string>> = {
  own_guard: "the Guildwise app's DevOps safety box",
  aom_only_shell: 'a shell limited to aom',
  path_scoped_writes: 'writes limited to certain paths',
};

/** A refusal: the unmet guarantee and the message the callers show ("<role> needs <guarantee>; <runtime> cannot provide it because <reason>"). */
export interface RoleRefusal {
  guarantee: RoleGuarantee;
  message: string;
}

/**
 * Why an agent with this role and these permissions cannot run on `runtime`, with the guarantee that cannot be met, or null when
 * it can (or when the runtime is not one with restrictions: Claude Code, the mock). The sandbox of a harness runtime gives a
 * private home, a worktree-only write area, a read allow-list and (Gemini, opencode) a domain allow-list for the network, but it
 * cannot host the CEO's full-power profile (the DevOps engineer runs in the runner's safety box where `devopsRuntimeProblem`
 * allows it), and, for a runtime with `aomOnlyShell: false`, remove the shell
 * tool. Browser roles are not refused: the runner's browser tool runs in its own browser box on every runtime, and whether a
 * browser can be provided on the workstation is said at shift start. The tester's write scope (the project's E2E folders) is
 * held by the runner's commit guard on every runtime, as on Claude Code, whose sandbox does not limit shell writes either. The
 * runner applies the same rule at session start.
 */
export function runtimeRoleRefusal(
  runtime: string,
  role: RoleForRuntimeCheck,
  /** Where the runtime runs, when known (the runner knows; the server does not and passes nothing). */
  env: RuntimeEnvironment = {},
): RoleRefusal | null {
  // path-limited edit on any runtime (Claude Code included): the runner's OS-level write limit must be able to start here
  if (
    env.osWriteLimit === false &&
    !role.isDevops &&
    role.roleKey !== 'devops' &&
    !isCeoRole(role) &&
    isPathLimitedEdit(role)
  )
    return {
      guarantee: 'path_scoped_writes',
      message: pathLimitedEditRefusal(OS_WRITE_LIMIT_MISSING_REASON),
    };
  const g = RUNTIME_GUARANTEES[runtime];
  if (!g) return null;
  // DevOps returns before the permission checks: where the box runs it, the box fixes its tools
  if (isDevopsRole(role)) {
    const message = devopsRuntimeProblem(runtime, env);
    return message === null ? null : { guarantee: 'own_guard', message };
  }
  // the CEO is aom-only everywhere (its stored shell is never given): the browser and path checks below do not apply to it
  if (isCeoRole(role)) {
    if (!g.aomOnlyShell)
      return { guarantee: 'aom_only_shell', message: ceoGuaranteeProblem(g.short, 'aomShell') };
    if (g.aomOnlyShellNeedsHarness && env.harness === false)
      return {
        guarantee: 'aom_only_shell',
        message: ceoGuaranteeProblem(
          `${g.short} here`,
          'aomShell',
          `${g.short} runs in its own sandbox on this computer, not the Guildwise app's private space`,
        ),
      };
    return null;
  }
  const p = role.permissions;
  if (!p.allowedTools.includes('shell') && !g.aomOnlyShell)
    return {
      guarantee: 'aom_only_shell',
      message: `this role has no shell and needs ${ROLE_GUARANTEE_TEXT.aom_only_shell}; ${g.label} cannot provide it because it always gives the agent a full shell`,
    };
  if (!p.allowedTools.includes('shell') && g.aomOnlyShellNeedsHarness && env.harness === false)
    return {
      guarantee: 'aom_only_shell',
      message: `this role has no shell and needs ${ROLE_GUARANTEE_TEXT.aom_only_shell}; ${g.label} cannot provide it on this computer because it runs in its own sandbox here, which the Guildwise app cannot limit to aom`,
    };
  if (isPathLimitedEdit(role)) {
    // the runner's sandbox enforces the write scope (it decides at session start whether it can be built here)
    // (Codex on macOS uses its own sandbox, but the runner's Seatbelt box replaces it for these roles where it can start)
    if (
      !g.pathScopedWrites ||
      (g.pathScopedWritesNeedsHarness && env.harness === false && env.osWriteLimit !== true)
    )
      return { guarantee: 'path_scoped_writes', message: pathLimitedEditRefusal(NOT_RUNNER_SANDBOX_REASON) };
    return null;
  }
  // the tester's scope is the project's E2E folders, held by the commit guard (see above)
  if (role.roleKey === 'tester') return null;
  // every other edit role with a write scope (an empty one) keeps its answer: refused on these runtimes
  if (p.allowedTools.includes('edit') && p.writableGlobs !== null)
    return {
      guarantee: 'path_scoped_writes',
      message: `this role may write only certain paths and needs ${ROLE_GUARANTEE_TEXT.path_scoped_writes}; ${g.label} cannot provide it because its sandbox cannot limit writes to files that do not exist yet`,
    };
  return null;
}

/**
 * Why the DevOps engineer cannot run on `runtime`, or null when the runner's safety box runs it there (Claude Code, the mock and
 * any runtime with `devopsBox`). The refusal names the guarantees that cannot be held. Runtime adapters use it for a DevOps
 * shift or chat they are handed, so that a DevOps session never runs outside the box.
 */
export function devopsRuntimeProblem(runtime: string, env: RuntimeEnvironment = {}): string | null {
  const g = RUNTIME_GUARANTEES[runtime];
  if (!g) return null;
  if (!g.devopsBox)
    return devopsGuaranteeProblem(
      ALL_DEVOPS_GUARANTEES,
      `the Guildwise app's safety box does not run ${g.short} yet, and ${g.short}'s own settings cannot hold them: use Claude Code`,
    );
  if (g.devopsBoxLinuxOnly && env.platform === 'darwin') return devopsMacRuntimeText(runtime);
  if (g.devopsBoxNeedsHarness && env.harness === false)
    return devopsGuaranteeProblem(
      ALL_DEVOPS_GUARANTEES,
      `${g.short} runs in its own sandbox on this computer, where the Guildwise app cannot put its safety box and command guard around it: set the Guildwise app to use its own private space for ${g.short} (runtimes.${g.runtime}.sandbox "harness", Linux and WSL2) or pick another runtime for the DevOps engineer`,
    );
  if (g.devopsProvenVersions && env.runtimeVersion !== undefined) {
    const v = devopsVersionProblem(g.short, g.devopsProvenVersions, env.runtimeVersion);
    if (v) return devopsGuaranteeProblem(ALL_DEVOPS_GUARANTEES, v);
  }
  if (g.devopsBoxRefused) return devopsGuaranteeProblem(ALL_DEVOPS_GUARANTEES, g.devopsBoxRefused);
  return null;
}

/**
 * The refusal a harness adapter gives a DevOps shift or chat it cannot put into the runner's safety box: never run DevOps
 * outside it. Names the guarantees (the runtime's own reason first, when it has one).
 */
export function devopsUnboxedProblem(runtime: string, env: RuntimeEnvironment = {}): string {
  const short = RUNTIME_GUARANTEES[runtime]?.short ?? runtime;
  return (
    devopsRuntimeProblem(runtime, env) ??
    devopsGuaranteeProblem(
      ALL_DEVOPS_GUARANTEES,
      `this ${short} session would run outside the Guildwise app's safety box`,
    )
  );
}

/**
 * GWP-443: DevOps work by where it runs. `box`: a request in the runner's inner safety box. `outer`: work outside the inner
 * box after a yes (an approved job, a resume of one, work whose box cannot start), which relies on a command guard checking
 * each command against the approvals. `scan`: a read-only scan, outside any box on Claude Code, in the inner box with the guard
 * shell on a runtime with `devopsScanInBox`. `prep`: release prep, in the outer box narrowed for it (no credentials, the
 * release work as its only writable folder), with the command guard. (The tidy-up routine runs no AI session and is not judged here.)
 */
export type DevopsWork = 'box' | 'outer' | 'scan' | 'prep';

/** The DevOps engineer, for the backend rule of a DevOps work check. */
const DEVOPS_ROLE = { roleKey: 'devops', isDevops: true } as const;

/** The words a refusal uses for the work. */
const DEVOPS_WORK_TEXT: Record<Exclude<DevopsWork, 'box'>, string> = {
  outer: 'work outside the inner safety box',
  scan: 'a read-only scan',
  prep: 'release prep',
};

/**
 * Why an agent on `runtime` with `model` cannot do this DevOps work, naming the guarantee, or null. The runner asks it before
 * it holds anything for approval (it never asks for a yes the runtime would then refuse), and the adapters refuse the same
 * work at start. Claude Code on a Claude model: every kind, as before. A runtime the safety box runs (opencode): the inner box,
 * and the outer box where the runner's guard shell checks each command (`devopsGuardShell`, and the guard shell can run on this
 * workstation: `env.guardShellMissing`); a read-only scan in the inner box with the guard shell holding its allowlist and audit
 * (`devopsScanInBox`, and the guard shell can run here); release prep in the outer box narrowed for it, with the guard shell
 * (`devopsPrepInBox`, and the guard shell can run here). Claude Code on a backend the box carries (a gateway, Bedrock or Vertex
 * AI): the inner and the outer box (its command guard runs in the outer box) and release prep (in the outer box), not a scan,
 * which runs outside any box.
 */
export function devopsWorkProblem(
  runtime: string,
  model: string,
  work: DevopsWork,
  env: RuntimeEnvironment = {},
): string | null {
  const g = RUNTIME_GUARANTEES[runtime];
  if (g) {
    const p = devopsRuntimeProblem(runtime, env);
    if (p) return p;
    if (work === 'box') return null;
    if (work === 'scan') {
      if (!g.devopsScanInBox || !g.devopsGuardShell)
        return devopsGuaranteeProblem(
          ALL_DEVOPS_GUARANTEES,
          `${DEVOPS_WORK_TEXT.scan} runs outside the Guildwise app's safety box, and ${g.short}'s own settings cannot hold them: use Claude Code for it`,
        );
      // the scan runs in the inner box; its read-only allowlist and audit sit in the guard shell, which must run here
      if (env.guardShellMissing)
        return devopsGuaranteeProblem(
          ['approval'],
          `the Guildwise app's command guard cannot be put in front of ${g.short}'s shell on this computer (${env.guardShellMissing}), which ${DEVOPS_WORK_TEXT.scan} needs`,
        );
      return null;
    }
    if (work === 'prep' && !(g.devopsPrepInBox && g.devopsGuardShell))
      return devopsGuaranteeProblem(['approval'], devopsPrepUnavailable(g.short));
    // work === 'outer' | 'prep': the outer box, where the runner's guard shell checks each command (GWP-518)
    if (!g.devopsGuardShell)
      return devopsGuaranteeProblem(
        ['approval'],
        `${g.short} starts its shell where the Guildwise app cannot check each command against the approvals yet, which ${DEVOPS_WORK_TEXT[work]} needs: use Claude Code for it`,
      );
    if (env.guardShellMissing)
      return devopsGuaranteeProblem(
        ['approval'],
        `the Guildwise app's command guard cannot be put in front of ${g.short}'s shell on this computer (${env.guardShellMissing}), which ${DEVOPS_WORK_TEXT[work]} needs`,
      );
    return null;
  }
  if (runtime !== 'claude-code') return null;
  const b = splitBackendModel(model);
  if (b === null) return null;
  const backend = claudeBackendRoleProblem(model, DEVOPS_ROLE);
  if (backend) return backend;
  if (work === 'box' || work === 'outer' || work === 'prep') return null;
  return devopsGuaranteeProblem(
    ALL_DEVOPS_GUARANTEES,
    `${DEVOPS_WORK_TEXT[work]} on a backend model would run outside the Guildwise app's safety box, which alone carries the backend's model calls; DevOps requests run in the box`,
  );
}

/** `runtimeRoleRefusal`'s message: what every caller shows. */
export const runtimeRoleProblem = (
  runtime: string,
  role: RoleForRuntimeCheck,
  env: RuntimeEnvironment = {},
): string | null => runtimeRoleRefusal(runtime, role, env)?.message ?? null;

/** Should the picker offer this runtime for the role at all (a quick yes/no for the web)? */
export const runtimeAllowsRole = (runtime: string, role: RoleForRuntimeCheck): boolean =>
  runtimeRoleProblem(runtime, role) === null;

/**
 * The backend rule for an agent's model; null when the model is not a backend model. Claude Code through Bedrock, Vertex or a
 * gateway uses a credential the runner holds. The DevOps engineer runs on a backend once the safety box carries that backend's
 * model calls (`DEVOPS_BOX_BACKENDS`); until then its refusal names the guarantees. Every other role (the tester and the CEO's
 * restricted profile included) may use one; the CEO's full-power turns are decided by `ceoFullPowerProblem`. The runner's
 * `backendRoleProblem` returns the same text.
 */
export function claudeBackendRoleProblem(
  model: string,
  role: Pick<RoleForRuntimeCheck, 'roleKey' | 'isDevops'>,
): string | null {
  const b = splitBackendModel(model);
  if (b === null) return null;
  if (isDevopsRole(role))
    return DEVOPS_BOX_BACKENDS.includes(b.backend)
      ? null
      : devopsGuaranteeProblem(
          ALL_DEVOPS_GUARANTEES,
          `the Guildwise app's safety box cannot carry a ${b.backend} credential yet, and it never enters the box: use a Claude model`,
        );
  return null;
}

/**
 * Where a CEO full-power turn (an owner turn or a standing-order turn) can run: Claude Code on a Claude model (the box's model
 * route carries this computer's Claude credential), and the mock. Elsewhere an owner turn runs restricted and says why, and an order turn is refused
 * with this text.
 */
export function ceoFullPowerProblem(runtime: string, model?: string): string | null {
  if (runtime === 'mock') return null;
  if (runtime === 'claude-code') {
    const b = model ? splitBackendModel(model) : null;
    // the full-power box's model route carries this computer's Claude credential only, for now: a backend turn runs restricted
    return b
      ? ceoGuaranteeProblem(
          `Claude Code on ${b.backend}`,
          'fullPower',
          "the full-power box's model route does not carry a backend model yet",
        )
      : null;
  }
  return ceoGuaranteeProblem(RUNTIME_GUARANTEES[runtime]?.short ?? runtimeShortName(runtime), 'fullPower');
}

const runtimeShortName = (runtime: string): string => (runtime === 'direct' ? 'a direct model' : runtime);

/** The words the direct-model runtime refuses an agent with (sandboxGate): it has no shell, no files and no edit tools. */
export const DIRECT_RUNTIME_ROLE_TEXT =
  'the direct API models have no shell or edit tools, so an agent cannot run on them: pick them for a Discovery or Boardroom seat instead';

/**
 * The direct-model runtime as an agent's home runtime: business roles (office work) and the CEO (its actions are the typed
 * `aom` tool over the same runner IPC); every other role keeps today's text.
 */
export function directRuntimeRoleProblem(role: {
  roleKey: string;
  isDevops?: boolean;
  business?: boolean;
}): string | null {
  if (role.isDevops) return DIRECT_RUNTIME_ROLE_TEXT;
  if (isCeoRole(role) || role.business) return null;
  return DIRECT_RUNTIME_ROLE_TEXT;
}

/**
 * Why the DevOps engineer cannot have `runtime` as its home runtime, or null when it can: the model-only runtime never (no
 * shell, no files), any other runtime by `devopsRuntimeProblem`. The server passes no environment (it does not know whether
 * Codex runs in the runner's sandbox); the runner's shift-start check still refuses that case.
 */
export function devopsHomeRuntimeProblem(runtime: string, env: RuntimeEnvironment = {}): string | null {
  if (runtime === DIRECT_RUNTIME) return directRuntimeRoleProblem({ roleKey: 'devops', isDevops: true });
  return devopsRuntimeProblem(runtime, env);
}

/**
 * The one placement check (runtime rule plus the Claude Code backend rule) the server, the runner and the web all ask, so they
 * give the same verdict for the same runtime, model and role.
 */
export function agentPlacementProblem(
  runtime: string,
  model: string | undefined,
  role: RoleForRuntimeCheck,
  env: RuntimeEnvironment = {},
): string | null {
  return (
    runtimeRoleProblem(runtime, role, env) ??
    (runtime === 'claude-code' && model ? claudeBackendRoleProblem(model, role) : null)
  );
}
