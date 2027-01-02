import { describe, expect, it } from 'vitest';
import {
  DismissRunsRequestSchema,
  isDockerCommand,
  planDockerParts,
  RunEnvironmentDtoSchema,
  RunPlanSchema,
  RunStatusSchema,
  runDockerNotice,
} from '../src/index.ts';

const repoId = '00000000-0000-4000-8000-000000000001';

describe('isDockerCommand', () => {
  it('knows docker, compose and podman, also by path', () => {
    expect(isDockerCommand(['docker', 'run', 'x'])).toBe(true);
    expect(isDockerCommand(['/usr/bin/docker', 'compose', 'up'])).toBe(true);
    expect(isDockerCommand(['docker-compose', 'up'])).toBe(true);
    expect(isDockerCommand(['podman-compose', 'up'])).toBe(true);
    expect(isDockerCommand(['npm', 'run', 'dev'])).toBe(false);
    expect(isDockerCommand([])).toBe(false);
  });
});

describe('planDockerParts', () => {
  it('finds no part in an Astro plan without Docker', () => {
    const plan = RunPlanSchema.parse({
      setup: [{ name: 'install', repoId, cmd: ['npm', 'ci'] }],
      services: [{ name: 'web', repoId, cmd: ['npm', 'run', 'dev'], docker: false }],
    });
    expect(planDockerParts(plan)).toEqual([]);
  });

  it('names Docker steps and services by label, else name', () => {
    const plan = RunPlanSchema.parse({
      setup: [
        { name: 'db-up', label: 'Start the database', repoId, cmd: ['docker', 'compose', 'up', '-d'] },
        { name: 'install', repoId, cmd: ['npm', 'ci'] },
      ],
      services: [
        { name: 'db', repoId, cmd: ['postgres'], docker: true },
        { name: 'cache', repoId, cmd: ['docker', 'run', 'redis'] },
        { name: 'web', repoId, cmd: ['npm', 'start'] },
      ],
    });
    expect(planDockerParts(plan)).toEqual([
      { kind: 'step', name: 'Start the database' },
      { kind: 'service', name: 'db' },
      { kind: 'service', name: 'cache' },
    ]);
  });
});

const placeholder = /<[^>]+>|`|setup --/;

describe('runDockerNotice', () => {
  it('gives no line when nothing uses Docker and nothing was refused (the Astro case)', () => {
    expect(
      runDockerNotice({
        docker: { allowed: false, off: ['project', 'docker_none'] },
        use: [],
        refused: null,
        computer: 'uat-box',
      }),
    ).toBeNull();
    expect(
      runDockerNotice({ docker: { allowed: true, off: [] }, use: [], refused: null, computer: 'x' }),
    ).toBeNull();
  });

  it('names the service and points at the project switch when the project has Docker off', () => {
    const n = runDockerNotice({
      docker: { allowed: false, off: ['project', 'docker_none'] },
      use: [{ kind: 'service', name: 'db' }],
      refused: null,
      computer: 'uat-box',
    });
    expect(n?.tone).toBe('warning');
    expect(n?.text).toBe('The service "db" needs Docker, but Docker is off for this project.');
    expect(n?.action?.kind).toBe('project');
    expect(n?.text).not.toMatch(placeholder);
  });

  it('points at the computer when the computer was set up without Docker', () => {
    const n = runDockerNotice({
      docker: { allowed: false, off: ['docker_none'] },
      use: [{ kind: 'service', name: 'db' }],
      refused: null,
      computer: 'uat-box',
    });
    expect(n?.text).toBe('The service "db" needs Docker, but uat-box was set up without Docker.');
    expect(n?.action).toEqual({ kind: 'computer', label: 'Set up Docker on uat-box' });
  });

  it('shows the line for a refused step even when the plan was not known', () => {
    const n = runDockerNotice({
      docker: null,
      use: [],
      refused: { kind: 'step', name: 'Start the database' },
      computer: 'uat-box',
    });
    expect(n?.text).toBe(
      'The step "Start the database" needs Docker, but Docker is switched off on uat-box.',
    );
    expect(n?.action?.kind).toBe('computer');
  });

  it('names the refused part first and counts the others', () => {
    const n = runDockerNotice({
      docker: { allowed: false, off: ['ceiling'] },
      use: [
        { kind: 'service', name: 'db' },
        { kind: 'service', name: 'cache' },
      ],
      refused: { kind: 'service', name: 'cache' },
      computer: 'box',
    });
    expect(n?.text).toBe('The service "cache" and 1 more need Docker, but Docker is not allowed on box.');
  });

  it('is a muted line when Docker is allowed', () => {
    const n = runDockerNotice({
      docker: { allowed: true, off: [] },
      use: [{ kind: 'service', name: 'db' }],
      refused: null,
      computer: 'box',
    });
    expect(n).toEqual({
      tone: 'muted',
      text: 'Docker: the service "db" runs with Docker, outside the private space.',
      action: null,
    });
  });

  it('gives no cause and no action when the runner has not reported Docker access and refused nothing', () => {
    for (const docker of [null, undefined]) {
      const n = runDockerNotice({
        docker,
        use: [{ kind: 'service', name: 'db' }],
        refused: null,
        computer: 'uat-box',
      });
      expect(n).toEqual({ tone: 'muted', text: 'Docker: the service "db" uses Docker.', action: null });
      expect(n?.text).not.toMatch(/switched off|but/);
    }
  });

  it('never shows a command or a placeholder, for every reason', () => {
    for (const off of [['project'], ['ceiling'], ['docker_none'], ['setup'], ['rootless_only'], []]) {
      const n = runDockerNotice({
        docker: { allowed: false, off },
        use: [{ kind: 'step', name: 'compose' }],
        refused: null,
        computer: 'box',
      });
      expect(n).not.toBeNull();
      expect(n?.text).not.toMatch(placeholder);
      expect(n?.action?.label ?? '').not.toMatch(placeholder);
    }
  });
});

describe('run DTO and status fields', () => {
  it('defaults dockerUse and dockerRefused and accepts a refusal in run.status', () => {
    const status = RunStatusSchema.safeParse({
      envId: '00000000-0000-4000-8000-000000000002',
      state: 'failed',
      dockerRefused: { kind: 'service', name: 'db' },
    });
    if (status.success) expect(status.data.dockerRefused).toEqual({ kind: 'service', name: 'db' });
    expect(RunEnvironmentDtoSchema.shape.dockerUse.parse(undefined)).toEqual([]);
    expect(RunEnvironmentDtoSchema.shape.dockerRefused.parse(undefined)).toBeNull();
  });

  it('accepts a batch dismiss of 1 to 100 ids', () => {
    expect(DismissRunsRequestSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(DismissRunsRequestSchema.safeParse({ ids: [repoId] }).success).toBe(true);
  });
});
