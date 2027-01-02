import { type RoleForRuntimeCheck, type RuntimeInfo, writeLimitPlacement } from '@aom/shared';

/** Where the sandbox guidance lives (the heading "Windows: run the runner inside WSL2"). */
export const SANDBOX_DOCS_URL =
  'https://github.com/exinarium/GuildwiseHQ/blob/main/docs/RUNNER.md#windows-run-the-runner-inside-wsl2';

const CONSEQUENCE =
  'an agent could read any file your user can read, including the access key of the Guildwise app.';

/** What to do about it, by the cause the runner reported (platform, config `off`, missing tools, test override). */
export function sandboxAdvice(reason?: string | null): string {
  const r = reason ?? '';
  if (/override/i.test(r)) return 'This state is forced by a test override.';
  if (/\bwindows\b/i.test(r)) return 'Run the Guildwise app in WSL2 to give it a private space.';
  if (/bwrap|socat/i.test(r)) return 'Install bubblewrap and socat to give it a private space.';
  if (/sandbox-exec|seatbelt/i.test(r))
    return 'On macOS the Guildwise app needs /usr/bin/sandbox-exec for its private space.';
  if (/"off"/.test(r))
    return 'Set "sandbox" back to "required" in the Guildwise app\'s config.json to turn the private space back on.';
  return 'Run the Guildwise app in WSL2, or on Linux with bubblewrap and socat, to give it a private space.';
}

/** The default consequence sentence (cause unknown). */
export const UNSANDBOXED_CONSEQUENCE = `${CONSEQUENCE} ${sandboxAdvice(null)}`;

/** The consequence plus advice that fits the reported cause. */
export const unsandboxedConsequence = (reason?: string | null): string =>
  `${CONSEQUENCE} ${sandboxAdvice(reason)}`;

/** The sentence shown on an agent card: `Runs without a private space on <computer>: ...`. */
export const agentWarning = (workstation: string, reason?: string | null): string =>
  `Runs without a private space on ${workstation}: ${reason ? unsandboxedConsequence(reason) : UNSANDBOXED_CONSEQUENCE}`;

export const unsandboxedRuntimes = (runtimes: RuntimeInfo[]): RuntimeInfo[] =>
  runtimes.filter((r) => r.sandbox === 'unsandboxed');

export const unavailableRuntimes = (runtimes: RuntimeInfo[]): RuntimeInfo[] =>
  runtimes.filter((r) => r.sandbox === 'unavailable');

/** The runtime of a workstation an agent would run on, when it is unsandboxed. */
export const isRuntimeUnsandboxed = (runtimes: RuntimeInfo[], runtimeId: string): boolean =>
  runtimes.some((r) => r.id === runtimeId && r.sandbox === 'unsandboxed');

export const sandboxReasonOf = (runtimes: RuntimeInfo[], runtimeId: string): string | undefined =>
  runtimes.find((r) => r.id === runtimeId)?.sandboxReason;

/**
 * Path-limited edit (the architect, the writer): what the computer reported about the runner's write limit for this runtime.
 * `problem` is the reason the runtime cannot take the role (the rule the server refuses with); `unknown` is the non-blocking
 * note. Built on the shared rule: no second copy of it.
 */
export function writeLimitCheck(
  runtimes: RuntimeInfo[],
  runtimeId: string,
  role: RoleForRuntimeCheck | undefined,
): { problem: string | null; unknown: boolean } {
  if (!Array.isArray(role?.permissions?.allowedTools)) return { problem: null, unknown: false };
  const p = writeLimitPlacement(
    role,
    runtimeId,
    runtimes.find((r) => r.id === runtimeId),
  );
  return { problem: p?.kind === 'refused' ? p.reason : null, unknown: p?.kind === 'unknown' };
}

/**
 * A runtime option of a role picker: disabled, with the reason as its tooltip, when the computer reported no working write limit
 * for this role (the architect, the writer). Same rule as `writeLimitCheck`.
 */
export function writeLimitOption(
  runtimes: RuntimeInfo[] | undefined,
  runtimeId: string,
  role: RoleForRuntimeCheck | undefined,
): { disabled: boolean; label: string; title?: string } {
  const { problem } = writeLimitCheck(runtimes ?? [], runtimeId, role);
  return problem
    ? { disabled: true, label: `${runtimeId} (no write limit here)`, title: problem }
    : { disabled: false, label: runtimeId };
}
