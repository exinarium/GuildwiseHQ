import { z } from 'zod';

/** The eight steps of "Start the project", in order (GW2-01-SPEC section 5). */
export const BOOTSTRAP_STEPS = [
  'project',
  'repository',
  'tools',
  'starter',
  'commit',
  'testcopy',
  'crew',
  'handover',
] as const;
export const BootstrapStepKeySchema = z.enum(BOOTSTRAP_STEPS);
export type BootstrapStepKey = z.infer<typeof BootstrapStepKeySchema>;

/** Only these may be skipped (from the failed state): the team works without them. */
export const STEP_SKIPPABLE: Record<BootstrapStepKey, boolean> = {
  project: false,
  repository: false,
  tools: true,
  starter: false,
  commit: false,
  testcopy: true,
  crew: false,
  handover: false,
};

/** Where a step is done: by the server, by the runner on the user's computer, or as a test copy run. */
export const STEP_WHERE: Record<BootstrapStepKey, 'server' | 'runner' | 'run'> = {
  project: 'server',
  repository: 'runner',
  tools: 'runner',
  starter: 'runner',
  commit: 'runner',
  testcopy: 'run',
  crew: 'server',
  handover: 'server',
};

/** The steps the runner does (one `bootstrap.step` command each). */
export const RUNNER_STEPS = ['repository', 'tools', 'starter', 'commit'] as const;
export const RunnerStepSchema = z.enum(RUNNER_STEPS);
export type RunnerStep = z.infer<typeof RunnerStepSchema>;

export const BootstrapStepStateSchema = z.enum(['waiting', 'running', 'done', 'failed', 'skipped']);
export type BootstrapStepState = z.infer<typeof BootstrapStepStateSchema>;
export const BootstrapJobStateSchema = z.enum(['running', 'failed', 'done']);
export type BootstrapJobState = z.infer<typeof BootstrapJobStateSchema>;

/** The runner announces this when it can do `bootstrap.step`. */
export const BOOTSTRAP_CAPABILITY = 'bootstrap:1';
/** The runner announces this when its starter step can put the files of a web-game upload in place. */
export const BOOTSTRAP_UPLOAD_CAPABILITY = 'bootstrap:2';
