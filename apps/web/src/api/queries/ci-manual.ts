import type { CiFixCardsResponse, CiFixSplit, RunCiNowResponse } from '@aom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { post } from '../client.ts';
import { statusKey } from './environments.ts';

/** Run CI now and the fix card of an environment: both refresh the environment status and the Desk. */
function useInvalidate(projectId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: statusKey(projectId) });
    void qc.invalidateQueries({ queryKey: ['desk'] });
  };
}

const base = (projectId: string, env: string) =>
  `/projects/${projectId}/delivery/environments/${encodeURIComponent(env)}/ci`;

export function useRunCiNow(projectId: string) {
  const done = useInvalidate(projectId);
  return useMutation({
    mutationFn: (env: string) => post<RunCiNowResponse>(`${base(projectId, env)}/run`, {}),
    onSuccess: done,
  });
}

export function useCreateCiFixCard(projectId: string) {
  const done = useInvalidate(projectId);
  return useMutation({
    mutationFn: (v: { env: string; split: CiFixSplit }) =>
      post<CiFixCardsResponse>(`${base(projectId, v.env)}/fix-card`, { split: v.split }),
    onSuccess: done,
  });
}

/** The toast after Run CI now: what runs, and what is not checked or could not start. */
export function runCiNowText(r: RunCiNowResponse): string {
  if (r.alreadyRunning) return 'CI is already running for this environment.';
  const started = r.targets.filter((t) => t.state !== 'refused');
  const refused = r.targets.filter((t) => t.state === 'refused');
  const parts = [
    started.length
      ? `Running CI for ${started.map((t) => `${t.repoName} (${t.shortSha})`).join(', ')}.`
      : 'No CI run could start.',
  ];
  if (r.notChecked.length) parts.push(`Not checked: ${r.notChecked.join(', ')}.`);
  if (refused.length)
    parts.push(
      `Could not start: ${refused.map((t) => `${t.repoName}${t.reason ? ` (${t.reason})` : ''}`).join(', ')}.`,
    );
  return parts.join(' ');
}
