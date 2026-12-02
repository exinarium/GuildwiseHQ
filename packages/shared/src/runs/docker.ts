import { z } from 'zod';

/**
 * Docker for a run environment: the project switch AND the workstation side. One place for the reasons and the words, so
 * the runner (refusal, line) and the web app (panel line) say the same thing.
 */

export const RUN_DOCKER_OFF = ['project', 'ceiling', 'docker_none', 'setup'] as const;
export const RunDockerOffSchema = z.enum(RUN_DOCKER_OFF);
export type RunDockerOff = z.infer<typeof RunDockerOffSchema>;

/** Whether this environment's docker/compose steps may run (outside the sandbox), and if not, every switch that is off. */
export const RunDockerAccessSchema = z.object({
  allowed: z.boolean(),
  off: z.array(RunDockerOffSchema).max(RUN_DOCKER_OFF.length).default([]),
});
export type RunDockerAccess = z.infer<typeof RunDockerAccessSchema>;

/** Where each switch is changed. */
export const RUN_DOCKER_PLACES: Record<RunDockerOff, string> = {
  project: 'Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"',
  ceiling:
    'Approvals on this computer > "The most DevOps may get" > "Docker", or `guildwise-runner setup --ceiling-docker on`',
  docker_none: '`guildwise-runner setup --docker <mode>` on the workstation',
  setup: 'finish `guildwise-runner setup` on the workstation',
};

const WHAT: Record<RunDockerOff, string> = {
  project: 'the project switch "Branch code may use Docker" is off',
  ceiling: "the workstation's Docker limit is off",
  docker_none: 'the workstation has no Docker (Docker mode "none")',
  setup: 'the workstation has not finished setup',
};

/** "the project switch … is off (change it in: …); the workstation's Docker limit is off (change it in: …)". */
export function runDockerOffText(off: readonly RunDockerOff[]): string {
  return off.map((k) => `${WHAT[k]} (change it in: ${RUN_DOCKER_PLACES[k]})`).join('; ');
}

/** The environment's Docker line; null when the runner did not say (older runner). */
export function runDockerLine(d: RunDockerAccess | null | undefined): string | null {
  if (!d) return null;
  if (d.allowed) return 'Docker: allowed (docker/compose steps run outside the sandbox)';
  return `Docker: not allowed: ${d.off.length ? runDockerOffText(d.off) : 'reason unknown'}`;
}

/** Decides it: the project switch AND every local condition. Pure, so the combinations are unit-testable. */
export function runDockerAccess(projectOn: boolean, localOff: readonly RunDockerOff[]): RunDockerAccess {
  const off: RunDockerOff[] = [
    ...(projectOn ? [] : (['project'] as const)),
    ...localOff.filter((k) => k !== 'project'),
  ];
  return { allowed: off.length === 0, off };
}
