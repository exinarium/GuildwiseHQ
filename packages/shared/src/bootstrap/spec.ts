import { z } from 'zod';
import { CrewIdSchema } from '../crews/index.ts';
import { PLAN_AGE_BANDS, type ProjectPlan } from '../projects/plan.ts';
import { builtWithOption } from '../projects/plan-catalogue.ts';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { STARTERS, type StarterId, starterIdSchema } from '../stacks/catalogue.ts';
import { type BootstrapRepository, BootstrapRepositorySchema } from './repository.ts';

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
const int = z.number().int().min(0);

/**
 * The accepted files of a web-game upload (APP-4 card 2), frozen at start. `parts` are the stored parts (a loose file
 * or a zip; `path` is the stored name, a string only, never a path on disk); `files` are the accepted files with the
 * part they come from and the digest recorded when they were checked.
 */
export const BootstrapUploadSchema = z
  .strictObject({
    uploadId: z.uuid(),
    game: z.number().int().min(0).max(19).nullable(),
    ageBand: z.enum(PLAN_AGE_BANDS),
    parts: z
      .array(z.strictObject({ n: int, path: z.string().min(1).max(240), size: int, sha256: SHA256 }))
      .min(1)
      .max(2000),
    files: z
      .array(z.strictObject({ part: int, path: z.string().min(1).max(240), size: int, sha256: SHA256 }))
      .min(1)
      .max(2000),
  })
  .superRefine((u, ctx) => {
    const ns = new Set(u.parts.map((p) => p.n));
    if (ns.size !== u.parts.length) ctx.addIssue({ code: 'custom', path: ['parts'], message: 'parts repeat' });
    u.files.forEach((f, i) => {
      if (!ns.has(f.part)) ctx.addIssue({ code: 'custom', path: ['files', i, 'part'], message: 'unknown part' });
    });
  });
export type BootstrapUpload = z.infer<typeof BootstrapUploadSchema>;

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
  firstCards: z
    .array(z.strictObject({ title: z.string().min(1).max(120), description: z.string().max(500) }))
    .min(1)
    .max(8),
  upload: BootstrapUploadSchema.optional(),
});
export type BootstrapSpec = z.infer<typeof BootstrapSpecSchema>;

const isStarterId = (id: string): id is StarterId =>
  (starterIdSchema.options as readonly string[]).includes(id);

/** The only place that reads the plan's shapes. Visibility is always private. */
export function specFromPlan(plan: ProjectPlan, extra: { upload?: BootstrapUpload } = {}): BootstrapSpec {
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
    firstCards: plan.firstCards.map((c) => ({ title: c.title, description: c.description })),
    ...(extra.upload ? { upload: extra.upload } : {}),
  };
}
