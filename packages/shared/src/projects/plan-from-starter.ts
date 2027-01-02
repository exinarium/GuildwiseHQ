/**
 * A plan filled in from a starter the user picked in the stack catalogue (B1). The user already chose the stack, so
 * nothing needs a model: "Built with" and the tools come from the catalogue entry, the rest are fixed defaults the user
 * can change on the plan screen.
 */

import { proposeCrew } from '../crews/index.ts';
import {
  freeKey,
  keyFromName,
  PLAN_UNKNOWN_STARTER,
  type PlanFirstCard,
  type ProjectPlan,
  ProjectPlanSchema,
  repoSlug,
} from './plan.ts';
import {
  BUILT_WITH_OPTIONS,
  builtWithOption,
  isStarterId,
  planCrewPreset,
  workflowForPlan,
} from './plan-catalogue.ts';

export type StarterPlanInput = {
  starterId: string;
  workstationId: string;
  takenKeys: readonly string[];
  repoOwner: string | null;
};

export type StarterPlanResult = { ok: true; plan: ProjectPlan } | { ok: false; reason: string };

const FIRST_CARD: PlanFirstCard = {
  title: 'Decide what the first version does',
  description:
    'Write down who it is for and what the first version must do, so the team can split it into cards.',
};

export function planFromStarter(input: StarterPlanInput): StarterPlanResult {
  if (!isStarterId(input.starterId)) return { ok: false, reason: PLAN_UNKNOWN_STARTER };
  const opt = builtWithOption(input.starterId);
  if (!opt) return { ok: false, reason: PLAN_UNKNOWN_STARTER };
  const name = opt.name;
  const k = keyFromName(name);
  const key = freeKey(k.length >= 2 ? k : 'PRJ', input.takenKeys);
  if (!key) return { ok: false, reason: 'no valid free key' };
  const alts = BUILT_WITH_OPTIONS.filter((o) => !o.noCode && o.id !== opt.id).slice(0, 2);
  const [a, b] = alts;
  // the catalogue gives no crew preset per starter: the usual team for an app, as for a plan read from a repository
  const crew = planCrewPreset('product');
  const workflow = workflowForPlan(opt.id);
  if (!a || !b || !crew || !workflow) return { ok: false, reason: 'catalogue incomplete' };
  const candidate = {
    version: 1 as const,
    name,
    key,
    builtWith: {
      pick: { id: opt.id, reason: 'You picked this starting point.' },
      alternatives: [
        { id: a.id, reason: a.why.slice(0, 300) },
        { id: b.id, reason: b.why.slice(0, 300) },
      ],
      chosen: opt.id,
    },
    repository: { kind: 'new' as const, owner: input.repoOwner, name: repoSlug(name) },
    crew: {
      preset: crew.id,
      reason: 'The usual team for an app people will use. You can change it.',
      roles: proposeCrew({ workflow, docs: false, parallelFirstCards: 1 }),
      docs: false,
    },
    tools: opt.tools.map((t) => ({ id: t.id, install: true })),
    runsOn: { workstationId: input.workstationId },
    firstCards: [FIRST_CARD],
  };
  const parsed = ProjectPlanSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((i) => i.message).join('; ') };
  return { ok: true, plan: parsed.data };
}
