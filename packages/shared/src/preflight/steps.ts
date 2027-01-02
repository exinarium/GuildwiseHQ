import type { PreflightCheck } from './index.ts';

/**
 * The six drawn setup steps, each with the check ids it gathers. Titles and sentences are screen words and live with each
 * screen; this is only the grouping. Records that no step names are listed under "More checks".
 */
export const SETUP_STEPS = [
  { id: 'computer', checks: ['free-disk', 'node', 'git', 'config'] },
  { id: 'separation', checks: ['virtualization', 'sandbox-windows-steps'] },
  { id: 'private-space', checks: ['sandbox', 'devops-box', 'docker-daemon', 'sealing-key'] },
  { id: 'safety', checks: [] },
  { id: 'passkey', checks: ['approval-passkey'] },
  { id: 'connected', checks: ['server-connection', 'server-health', 'server-ca'] },
] as const satisfies readonly { id: string; checks: readonly string[] }[];

export type PreflightStepId = (typeof SETUP_STEPS)[number]['id'];

/** The check id of a record id (`repo-broken:web` → `repo-broken`). */
export function checkIdOf(recordId: string): string {
  const i = recordId.indexOf(':');
  return i < 0 ? recordId : recordId.slice(0, i);
}

export interface GroupedChecks {
  steps: { id: PreflightStepId; checks: PreflightCheck[] }[];
  /** Every record no step names, in report order. */
  more: PreflightCheck[];
}

/** Group a report's records under the drawn steps; nothing is dropped and nothing is copied. */
export function groupChecks(checks: readonly PreflightCheck[]): GroupedChecks {
  const owner = new Map<string, PreflightStepId>();
  for (const step of SETUP_STEPS) for (const id of step.checks) owner.set(id, step.id);
  const steps = SETUP_STEPS.map((s) => ({ id: s.id as PreflightStepId, checks: [] as PreflightCheck[] }));
  const more: PreflightCheck[] = [];
  for (const check of checks) {
    const stepId = owner.get(checkIdOf(check.id));
    const step = stepId ? steps.find((s) => s.id === stepId) : undefined;
    if (step) step.checks.push(check);
    else more.push(check);
  }
  return { steps, more };
}
