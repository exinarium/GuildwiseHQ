import { z } from 'zod';
import { ToolPolicySchema } from '../devops/environment.ts';

/** `PUT /api/tools/policy`: the organization's rule for installing tools (Owner and Admin). */
export const SetToolPolicyRequestSchema = z.object({ policy: ToolPolicySchema });
export type SetToolPolicyRequest = z.infer<typeof SetToolPolicyRequestSchema>;

export const ToolRowSchema = z.object({
  toolId: z.string(),
  label: z.string(),
  version: z.string(),
  source: z.enum(['trusted', 'approved', 'found']),
  /** Names of this organization's projects that use the tool (other organizations' projects are not named). */
  projects: z.array(z.string()),
  state: z.enum(['installed', 'installing', 'failed']),
  failure: z
    .object({
      code: z.enum(['download_failed', 'checksum_failed', 'unsupported']),
      percent: z.number().int().optional(),
    })
    .optional(),
});
export type ToolRow = z.infer<typeof ToolRowSchema>;

/** `GET /api/tools`: the policy, what is installed on each computer and the tool requests waiting on the Desk. */
export const ToolsOverviewSchema = z.object({
  policy: ToolPolicySchema,
  canChange: z.boolean(),
  computers: z.array(z.object({ workstationId: z.uuid(), name: z.string(), tools: z.array(ToolRowSchema) })),
  waiting: z.array(
    z.object({ deskItemId: z.uuid(), title: z.string(), label: z.string(), onList: z.boolean() }),
  ),
});
export type ToolsOverview = z.infer<typeof ToolsOverviewSchema>;
