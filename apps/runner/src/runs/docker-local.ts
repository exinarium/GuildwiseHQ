import type { RunDockerOff } from '@aom/shared';
import type { Policy } from '../policy/schema.ts';

/**
 * The workstation side of a run environment's Docker: empty = allowed here. Same switch as the DevOps Docker gate
 * (`ceiling.docker`), and only with a Docker mode other than `none` and setup done.
 */
export function localRunDockerOff(p: Pick<Policy, 'ceiling' | 'docker' | 'setupDone'>): RunDockerOff[] {
  const off: RunDockerOff[] = [];
  if (!p.setupDone) off.push('setup');
  if (p.docker === 'none') off.push('docker_none');
  if (!p.ceiling.docker) off.push('ceiling');
  return off;
}
