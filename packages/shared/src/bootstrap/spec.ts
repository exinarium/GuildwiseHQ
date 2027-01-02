import { z } from 'zod';
import { CrewIdSchema } from '../crews/index.ts';
import { type ProjectPlan, planCrewRoles } from '../projects/plan.ts';
import { builtWithOption } from '../projects/plan-catalogue.ts';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { STARTERS, type StarterId, starterIdSchema } from '../stacks/catalogue.ts';
import { type BootstrapRepository, BootstrapRepositorySchema } from './repository.ts';

/** The job's frozen inputs, snapshotted from the plan at start. */
export const BootstrapSpecSchema = z.strictObject({
  projectName: z.string().min(1).max(120),
  projectKey: z.string().min(1).max(20),
  workflowKey: z.string().max(80).optional(),
  workingBranch: z.literal('main'),
  commitAs: CommitAsSchema.optional(),
  repository: BootstrapRepositorySchema,
  builtWith: z.strictObject({ id: z.string().max(60), name: z.string().max(120) }),
  starter: z.strictObject({ id: starterIdSchema.nullable() }),
  tools: z
    .array(z.strictObject({ id: z.string().max(60), version: z.string().max(40), label: z.string().max(80) }))
    .max(40),
  workstationId: z.uuid(),
  crewId: CrewIdSchema,
  /** People per role the owner approved on the plan; setup staffs exactly these (reused first). Absent: a job from before the counts. */
  crewRoles: z
    .array(
      z.strictObject({ roleKey: z.string().regex(/^[a-z_]{2,40}$/), count: z.number().int().min(1).max(5) }),
    )
    .max(20)
    .optional(),
  firstCards: z
    .array(z.strictObject({ title: z.string().min(1).max(120), description: z.string().max(500) }))
    .min(1)
    .max(8),
});
export type BootstrapSpec = z.infer<typeof BootstrapSpecSchema>;

const isStarterId = (id: string): id is StarterId =>
  (starterIdSchema.options as readonly string[]).includes(id);

/** The only place that reads the plan's shapes. Visibility is always private. */
export function specFromPlan(plan: ProjectPlan): BootstrapSpec {
  const chosen = plan.builtWith.chosen;
  const starter = isStarterId(chosen) ? STARTERS.find((s) => s.id === chosen) : undefined;
  const option = builtWithOption(chosen);
  const wanted = new Set(plan.tools.filter((t) => t.install).map((t) => t.id));
  const tools = (starter?.tools ?? [])
    .filter((t) => wanted.has(t.tool))
    .map((t) => ({ id: t.tool, version: t.version, label: t.name }));
  const r = plan.repository;
  const repository: BootstrapRepository =
    r.kind === 'new'
      ? { kind: 'github', owner: r.owner, name: r.name }
      : r.kind === 'none'
        ? { kind: 'none' }
        : r;
  const workflowKey = option?.workflowKey ?? undefined;
  return {
    projectName: plan.name,
    projectKey: plan.key,
    ...(workflowKey ? { workflowKey } : {}),
    workingBranch: 'main',
    repository,
    builtWith: { id: chosen, name: option?.name ?? chosen },
    starter: { id: starter ? starter.id : null },
    tools,
    workstationId: plan.runsOn.workstationId,
    crewId: plan.crew.preset,
    crewRoles: planCrewRoles(plan)
      .filter((r) => r.count > 0)
      .map((r) => ({ roleKey: r.roleKey, count: r.count })),
    firstCards: plan.firstCards.map((c) => ({ title: c.title, description: c.description })),
  };
}
