import type { AgentPermissions } from '../roles/schema.ts';
import { splitBackendModel } from './backends.ts';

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

/** Roles that never run on another CLI harness whatever their permissions (their guard and full-power profiles are Claude Code's). */
export const HARNESS_REFUSED_ROLES: readonly string[] = ['devops', 'ceo'];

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
   * `pathScopedWrites` holds only in the runner's own harness sandbox; the CLI's own sandbox (Codex's permission profile on
   * macOS or with `sandbox: 'native'`) has not been proven to give it. Same pattern as `aomOnlyShellNeedsHarness`.
   */
  pathScopedWritesNeedsHarness?: boolean;
}

/** The guarantee a role with a write scope relies on, as the refusals name it. */
export const PATH_LIMITED_EDIT = 'path-limited edit';

/** The refusal when the write scope cannot be enforced: it names the guarantee and the reason, never the vendor. */
export const pathLimitedEditRefusal = (reason: string): string =>
  `${PATH_LIMITED_EDIT} cannot be enforced on this workstation: ${reason}`;

/** The reason when the session would run in a sandbox other than the runner's own. */
export const NOT_RUNNER_SANDBOX_REASON =
  "the sandbox in use has not been proven to keep writes inside the allowed paths, and the runner's own sandbox is not used for this runtime here";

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
  },
  [GEMINI_RUNTIME]: {
    runtime: GEMINI_RUNTIME,
    label: 'the Gemini CLI runtime',
    short: 'Gemini CLI',
    aomOnlyShell: true,
    shellBrowser: true,
    pathScopedWrites: true,
  },
  [OPENCODE_RUNTIME]: {
    runtime: OPENCODE_RUNTIME,
    label: 'the opencode runtime',
    short: 'opencode',
    aomOnlyShell: true,
    shellBrowser: true,
    pathScopedWrites: true,
  },
};

/** Where a runtime runs, for the guarantees that depend on it. */
export interface RuntimeEnvironment {
  /** The session runs in the runner's own harness sandbox (false: the CLI's own sandbox, as Codex does on macOS). Unknown: absent. */
  harness?: boolean;
}

export interface RoleForRuntimeCheck {
  roleKey: string;
  isDevops?: boolean;
  permissions: Pick<AgentPermissions, 'allowedTools' | 'writableGlobs' | 'browser'>;
}

/** The guarantees a role may need from a runtime; every refusal names the one that cannot be met. */
export type RoleGuarantee = 'own_guard' | 'aom_only_shell' | 'path_scoped_writes';

export const ROLE_GUARANTEE_TEXT: Readonly<Record<RoleGuarantee, string>> = {
  own_guard: 'its own guard and full workstation access',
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
 * cannot host the DevOps guard or the CEO's full-power profile, and, for a runtime with `aomOnlyShell: false`, remove the shell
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
  const g = RUNTIME_GUARANTEES[runtime];
  if (!g) return null;
  if (role.isDevops || HARNESS_REFUSED_ROLES.includes(role.roleKey))
    return {
      guarantee: 'own_guard',
      message: `the ${role.roleKey} role needs ${ROLE_GUARANTEE_TEXT.own_guard}; ${g.label} cannot provide it because its sandbox has no DevOps guard or full-power profile`,
    };
  const p = role.permissions;
  if (!p.allowedTools.includes('shell') && !g.aomOnlyShell)
    return {
      guarantee: 'aom_only_shell',
      message: `this role has no shell and needs ${ROLE_GUARANTEE_TEXT.aom_only_shell}; ${g.label} cannot provide it because it always gives the agent a full shell`,
    };
  if (!p.allowedTools.includes('shell') && g.aomOnlyShellNeedsHarness && env.harness === false)
    return {
      guarantee: 'aom_only_shell',
      message: `this role has no shell and needs ${ROLE_GUARANTEE_TEXT.aom_only_shell}; ${g.label} cannot provide it on this workstation because it runs in its own sandbox here, which the runner cannot limit to aom`,
    };
  if (isPathLimitedEdit(role)) {
    // the runner's sandbox enforces the write scope (it decides at session start whether it can be built here)
    if (!g.pathScopedWrites || (g.pathScopedWritesNeedsHarness && env.harness === false))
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
 * Claude Code through Bedrock, Vertex or a gateway uses a credential the runner holds, which the CEO's full-power turns and the
 * DevOps engineer (the owner's own Claude login, the owner's whole machine) cannot take. Every other role (the tester included)
 * may use one. The runner's `backendRoleProblem` returns the same text.
 */
export function backendRoleRefusal(
  role: Pick<RoleForRuntimeCheck, 'roleKey' | 'isDevops'>,
): RoleRefusal | null {
  if (role.isDevops || HARNESS_REFUSED_ROLES.includes(role.roleKey))
    return {
      guarantee: 'own_guard',
      message: `the ${role.roleKey} role needs ${ROLE_GUARANTEE_TEXT.own_guard}; a Bedrock, Vertex or gateway credential cannot provide it because the role works with the owner's own Claude login`,
    };
  return null;
}

/** The backend rule for an agent's model; null when the model is not a backend model. */
export function claudeBackendRoleProblem(
  model: string,
  role: Pick<RoleForRuntimeCheck, 'roleKey' | 'isDevops'>,
): string | null {
  if (splitBackendModel(model) === null) return null;
  return backendRoleRefusal(role)?.message ?? null;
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
