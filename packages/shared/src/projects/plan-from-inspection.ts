/**
 * A plan read from a repository (bring in existing code). Everything about the stack and the tools comes from what the
 * runner found on the user's computer, never from a model: "Built with", "Code lives in" and the tools are filled in by
 * code. A repository no catalogue rule recognised keeps "Built with" empty; nothing is guessed.
 */
import { CREW_PRESETS } from '../crews/index.ts';
import {
  freeKey,
  keyFromName,
  type PlanFirstCard,
  type PlanInspection,
  type PlanRepository,
  type ProjectPlan,
  ProjectPlanSchema,
  repoSlug,
} from './plan.ts';
import { BUILT_WITH_OPTIONS, builtWithOption } from './plan-catalogue.ts';
import type { RepoInspectResult } from './repo-inspection.ts';

export type InspectionPlanInput = {
  result: RepoInspectResult;
  /** The normalized address of a git source (no sign-in, no scheme); null for a clone on the computer. */
  remote: string | null;
  workstationId: string;
  takenKeys: readonly string[];
};

export type InspectionPlanResult = { ok: true; plan: ProjectPlan } | { ok: false; reason: string };

const FIRST_CARD: PlanFirstCard = {
  title: 'Get to know the code',
  description: 'Read the repository, then write down how it is built, how to run it and what to do first.',
};

/** The inspection facts a plan keeps. The starter counts only when the catalogue has it. */
export function inspectionOf(result: RepoInspectResult): PlanInspection {
  const stacks = result.stacks.filter((s) => s.role === 'runtime').map((s) => ({ id: s.id, name: s.name }));
  const starterId =
    result.recognised && result.starter && builtWithOption(result.starter.id) ? result.starter.id : null;
  const seen = new Set<string>();
  const tools: PlanInspection['tools'] = [];
  for (const t of result.tools) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    tools.push({
      id: t.id,
      name: t.name,
      state: t.state,
      ...(t.version ? { version: t.version } : {}),
    });
  }
  return { repoName: result.repoName, recognised: result.recognised, starterId, stacks, tools };
}

export function planFromInspection(input: InspectionPlanInput): InspectionPlanResult {
  const { result } = input;
  if (!result.ok) return { ok: false, reason: 'the inspection failed' };
  const inspection = inspectionOf(result);
  const name = result.repoName.trim().slice(0, 120) || 'My project';
  const key = freeKey(keyFromName(name).length >= 2 ? keyFromName(name) : 'PRJ', input.takenKeys);
  if (!key) return { ok: false, reason: 'no valid free key' };
  const repository: PlanRepository = input.remote
    ? { kind: 'existing', remote: `https://${input.remote}`, name: result.repoName.slice(0, 200) || name }
    : { kind: 'local', name: repoSlug(name) };
  const starter = inspection.starterId ? builtWithOption(inspection.starterId) : undefined;
  const alternatives = BUILT_WITH_OPTIONS.filter((o) => !o.noCode && o.id !== starter?.id).slice(0, 2);
  const builtWith =
    starter && alternatives.length === 2
      ? {
          pick: {
            id: starter.id,
            reason: `Found in your repository${result.starter ? `: ${result.starter.evidence}` : ''}.`.slice(
              0,
              300,
            ),
          },
          alternatives: [
            { id: alternatives[0]?.id as string, reason: (alternatives[0]?.why ?? '').slice(0, 300) },
            { id: alternatives[1]?.id as string, reason: (alternatives[1]?.why ?? '').slice(0, 300) },
          ] as [{ id: string; reason: string }, { id: string; reason: string }],
          chosen: starter.id,
        }
      : { pick: null, alternatives: [] as [], chosen: '' as const };
  const crew = CREW_PRESETS.find((c) => c.id === 'product') ?? CREW_PRESETS[0];
  if (!crew) return { ok: false, reason: 'no crew' };
  const candidate = {
    version: 1 as const,
    name,
    key,
    builtWith,
    repository,
    crew: { preset: crew.id, reason: 'A starting team for code that already exists. You can change it.' },
    tools: inspection.tools.map((t) => ({ id: t.id, install: t.state === 'missing' })),
    runsOn: { workstationId: input.workstationId },
    firstCards: [FIRST_CARD],
    inspection,
  };
  const parsed = ProjectPlanSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((i) => i.message).join('; ') };
  return { ok: true, plan: parsed.data };
}
