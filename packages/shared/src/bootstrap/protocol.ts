import { z } from 'zod';
import { ToolPolicySchema } from '../devops/environment.ts';
import { DevOpsAccessSchema } from '../events/devops.ts';
import { CommitAsSchema } from '../repo/commit-identity.ts';
import { starterIdSchema } from '../stacks/catalogue.ts';
import { BootstrapErrorCodeSchema, BootstrapFactsSchema } from './errors.ts';
import { BootstrapRepositorySchema } from './repository.ts';
import { BootstrapUploadSchema } from './upload.ts';
import { RunnerStepSchema } from './steps.ts';

/** `bootstrap.step`: one machine step of a bootstrap job. The payload holds no sign-in; the runner has its own. */
export const BootstrapStepPayloadSchema = z.object({
  jobId: z.uuid(),
  step: RunnerStepSchema,
  attempt: z.number().int().min(1),
  projectId: z.uuid(),
  projectKey: z.string(),
  projectName: z.string(),
  repository: BootstrapRepositorySchema,
  workingBranch: z.string().max(250),
  commitAs: CommitAsSchema.optional(),
  starter: z.object({ id: starterIdSchema }).optional(),
  repoName: z.string().max(200).optional(),
  tools: z
    .array(z.object({ id: z.string().max(60), version: z.string().max(40) }))
    .max(40)
    .optional(),
  orgId: z.uuid().optional(),
  toolPolicy: ToolPolicySchema.optional(),
  access: DevOpsAccessSchema.optional(),
  repoId: z.uuid().optional(),
  repoRemoteUrlNormalized: z.string().max(500).optional(),
  /** The starter step of a project from a web-game upload only: the files to put in place and their digests. */
  upload: BootstrapUploadSchema.optional(),
});
export type BootstrapStepPayload = z.infer<typeof BootstrapStepPayloadSchema>;

/** The answer: a code and facts, never free text, so no credential or path reaches the server. */
export const BootstrapStepResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    held: z.literal(true).optional(),
    facts: BootstrapFactsSchema,
    /** The repository step only: the https remote, or the bare path of a local repository. */
    remoteUrl: z.string().max(500).optional(),
  }),
  z.object({ ok: z.literal(false), code: BootstrapErrorCodeSchema, facts: BootstrapFactsSchema }),
]);
export type BootstrapStepResult = z.infer<typeof BootstrapStepResultSchema>;
