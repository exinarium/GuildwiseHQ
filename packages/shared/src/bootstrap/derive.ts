import type { BootstrapSpec } from './spec.ts';
import {
  BOOTSTRAP_STEPS,
  type BootstrapJobState,
  type BootstrapStepKey,
  type BootstrapStepState,
  STEP_SKIPPABLE,
} from './steps.ts';

type StepLike = { key: BootstrapStepKey; state: BootstrapStepState };

/** Any failed step fails the job; every step done or skipped finishes it; else it is running. */
export function jobStateOf(steps: readonly Pick<StepLike, 'state'>[]): BootstrapJobState {
  if (steps.some((s) => s.state === 'failed')) return 'failed';
  if (steps.every((s) => s.state === 'done' || s.state === 'skipped')) return 'done';
  return 'running';
}

/** The first step (in order) that is not done or skipped; null when there is none. */
export function nextStepOf<T extends StepLike>(steps: readonly T[]): T | null {
  const order = (k: BootstrapStepKey) => BOOTSTRAP_STEPS.indexOf(k);
  const sorted = [...steps].sort((a, b) => order(a.key) - order(b.key));
  return sorted.find((s) => s.state !== 'done' && s.state !== 'skipped') ?? null;
}

export const canRetry = (s: Pick<StepLike, 'state'>): boolean => s.state === 'failed';
export const canSkip = (s: StepLike): boolean => s.state === 'failed' && STEP_SKIPPABLE[s.key];

/** Steps that do not apply to this plan: they start as skipped and never offer a button. */
export function stepsNotApplicable(spec: BootstrapSpec): BootstrapStepKey[] {
  const out = new Set<BootstrapStepKey>();
  const kind = spec.repository.kind;
  if (kind === 'none')
    for (const k of ['repository', 'tools', 'starter', 'commit', 'testcopy'] as const) out.add(k);
  if (kind === 'existing') {
    out.add('starter');
    out.add('commit');
    if (spec.starter.id === null) out.add('testcopy');
  }
  if (spec.starter.id === 'empty') out.add('testcopy');
  if (spec.tools.length === 0) out.add('tools');
  return BOOTSTRAP_STEPS.filter((k) => out.has(k));
}
