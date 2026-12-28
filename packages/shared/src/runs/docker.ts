import { z } from 'zod';
import { runnerCommandText } from '../security/runner-command.ts';

/**
 * Docker for a run environment: the project switch AND the workstation side. One place for the reasons and the words, so
 * the runner (refusal, line) and the web app (panel line) say the same thing.
 */

export const RUN_DOCKER_OFF = ['project', 'ceiling', 'docker_none', 'setup'] as const;
export const RunDockerOffSchema = z.enum(RUN_DOCKER_OFF);
export type RunDockerOff = z.infer<typeof RunDockerOffSchema>;

/** At most this many reasons in one report (room for reasons a newer runner adds). */
const RUN_DOCKER_OFF_MAX = 16;

/** A reason as reported: a known one, or one a newer runner added (kept as sent and shown with a generic line). */
export const RunDockerOffReportedSchema = z.union([RunDockerOffSchema, z.string().max(100)]);

/** Whether this environment's docker/compose steps may run (outside the sandbox), and if not, every switch that is off. */
export const RunDockerAccessSchema = z.object({
  allowed: z.boolean(),
  off: z.array(RunDockerOffReportedSchema).max(RUN_DOCKER_OFF_MAX).default([]),
});
export type RunDockerAccess = z.infer<typeof RunDockerAccessSchema>;

/**
 * Builds the runner command of the workstation for a subcommand: `cliHint` in the runner, the workstation's reported
 * command on the web. The default is the placeholder form, for where the workstation's command is not known.
 */
export type RunnerCommandFor = (sub: string) => string;
const unknownRunnerCommand: RunnerCommandFor = (sub) => runnerCommandText(null, sub).text;

/** Where each switch is changed, with that workstation's own runner command. */
export function runDockerPlaces(cmd: RunnerCommandFor = unknownRunnerCommand): Record<RunDockerOff, string> {
  return {
    project: 'Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"',
    ceiling: `Approvals on this computer > "The most DevOps may get" > "Docker", or \`${cmd('setup --ceiling-docker on')}\``,
    docker_none: `\`${cmd('setup --docker <mode>')}\` on the workstation`,
    setup: `finish \`${cmd('setup')}\` on the workstation`,
  };
}

const WHAT: Record<RunDockerOff, string> = {
  project: 'the project switch "Branch code may use Docker" is off',
  ceiling: "the workstation's Docker limit is off",
  docker_none: 'the workstation has no Docker (Docker mode "none")',
  setup: 'the workstation has not finished setup',
};

const isKnownOff = (k: string): k is RunDockerOff => (RUN_DOCKER_OFF as readonly string[]).includes(k);

/** One reason's words; a reason this version does not know gets a plain line with the reason as sent. */
function offText(k: string, cmd: RunnerCommandFor): string {
  if (isKnownOff(k)) return `${WHAT[k]} (change it in: ${runDockerPlaces(cmd)[k]})`;
  const name = k.trim() || 'unnamed';
  return `Docker is switched off ("${name}", a reason this version does not know yet)`;
}

/** "the project switch … is off (change it in: …); the workstation's Docker limit is off (change it in: …)". */
export function runDockerOffText(
  off: readonly string[],
  cmd: RunnerCommandFor = unknownRunnerCommand,
): string {
  return off.map((k) => offText(k, cmd)).join('; ');
}

/** The environment's Docker line; null when the runner did not say (older runner). */
export function runDockerLine(
  d: RunDockerAccess | null | undefined,
  cmd: RunnerCommandFor = unknownRunnerCommand,
): string | null {
  if (!d) return null;
  if (d.allowed) return 'Docker: allowed (docker/compose steps run outside the sandbox)';
  return `Docker: not allowed: ${d.off.length ? runDockerOffText(d.off, cmd) : 'reason unknown'}`;
}

/** Decides it: the project switch AND every local condition. Pure, so the combinations are unit-testable. */
export function runDockerAccess(
  projectOn: boolean,
  localOff: readonly RunDockerOff[],
): { allowed: boolean; off: RunDockerOff[] } {
  const off: RunDockerOff[] = [
    ...(projectOn ? [] : (['project'] as const)),
    ...localOff.filter((k) => k !== 'project'),
  ];
  return { allowed: off.length === 0, off };
}
