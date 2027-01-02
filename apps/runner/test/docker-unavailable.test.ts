import { describe, expect, it } from 'vitest';
import {
  DOCKER_CEILING_OFF_REASON,
  DOCKER_NO_DAEMON_REASON,
  DOCKER_SET_UP_WITHOUT_REASON,
  dockerUnavailableFor,
} from '../src/policy/docker-env.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';

const on = { docker: true };

describe('dockerUnavailableFor', () => {
  it('says the computer was set up without Docker for mode none, never that a daemon is missing', () => {
    const why = dockerUnavailableFor({ docker: 'none', ceiling: on }, 1000);
    expect(why).toBe(DOCKER_SET_UP_WITHOUT_REASON);
    expect(why).not.toContain('daemon');
  });

  it('keeps the daemon text for a mode that expects a daemon but names no socket', () => {
    expect(dockerUnavailableFor({ docker: 'shared', ceiling: on }, 1000)).toBe(DOCKER_NO_DAEMON_REASON);
    expect(dockerUnavailableFor({ docker: 'rootless', ceiling: on }, null)).toBe(DOCKER_NO_DAEMON_REASON);
  });

  it('names the ceiling first, and is null when a socket is known', () => {
    expect(dockerUnavailableFor({ docker: 'none', ceiling: { docker: false } }, 1000)).toBe(
      DOCKER_CEILING_OFF_REASON,
    );
    expect(dockerUnavailableFor({ docker: 'host', ceiling: on }, 1000)).toBeNull();
  });
});

/** The routine clean-up's container part, on a supervisor with only the Docker deps. */
async function containersOf(deps: Record<string, unknown>) {
  const sup = Object.create(ShiftSupervisor.prototype) as Record<string, any>;
  sup.deps = { dockerGate: () => null, ...deps };
  return sup.hygieneContainers('shift-1');
}

describe('the DevOps routine clean-up report', () => {
  it('has no containers part and no daemon complaint on a computer set up without Docker', async () => {
    const r = await containersOf({
      dockerSetUpWithout: () => true,
      dockerUnavailable: () => DOCKER_SET_UP_WITHOUT_REASON,
    });
    expect(r).toBeUndefined();
  });

  it('still says the daemon is missing when the Docker mode expects one', async () => {
    const r = await containersOf({
      dockerSetUpWithout: () => false,
      dockerUnavailable: () => DOCKER_NO_DAEMON_REASON,
    });
    expect(r).toEqual({ skipped: DOCKER_NO_DAEMON_REASON, removed: [], findings: [] });
  });
});
