/**
 * Bring in existing code: the runner reads a repository on the user's computer and says what it is built with, which
 * tools that needs and whether each is on this computer. The server only relays the request and stores the answer.
 * Every schema is strict: an extra field (a token, a password, an AI key) is refused, never silently dropped.
 */
import { z } from 'zod';
import { ForgeKindSchema } from '../forge/index.ts';
import { remoteUrlError } from '../safe.ts';

export const REPO_INSPECT_CAPABILITY = 'repo-inspect:1';

export const RepoInspectSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('git'),
    url: z
      .string()
      .min(1)
      .max(2000)
      .refine((u) => remoteUrlError(u, false) === null, {
        message: 'use https://host/path, ssh://host/path or git@host:path, with no user name or password',
      }),
    forge: ForgeKindSchema.optional(),
  }),
  /** A clone on the user's computer, named by the key the runner reported in its catalogue (never a path). */
  z.strictObject({ kind: z.literal('local'), localKey: z.string().min(1).max(500) }),
]);
export type RepoInspectSource = z.infer<typeof RepoInspectSourceSchema>;

export const RepoInspectPayloadSchema = z.strictObject({
  requestId: z.uuid(),
  source: RepoInspectSourceSchema,
});
export type RepoInspectPayload = z.infer<typeof RepoInspectPayloadSchema>;

export const INSPECT_FAILURES = [
  'not_found',
  'no_access',
  'outside_limit',
  'clone_failed',
  'empty',
  'no_local_clone',
  'timeout',
  'offline',
  'outdated',
  'bad_answer',
] as const;
export const InspectFailureSchema = z.enum(INSPECT_FAILURES);
export type InspectFailure = z.infer<typeof InspectFailureSchema>;

export const InspectedStackSchema = z.strictObject({
  id: z.string().max(60),
  name: z.string().max(100),
  evidence: z.string().max(300),
  /** `support` stacks (Docker, Playwright) add tools but never make a repository "recognised" alone. */
  role: z.enum(['runtime', 'support']),
});
export type InspectedStack = z.infer<typeof InspectedStackSchema>;

export const InspectedToolSchema = z.strictObject({
  id: z.string().max(60),
  name: z.string().max(100),
  stack: z.string().max(60),
  state: z.enum(['present', 'missing']),
  version: z.string().max(60).optional(),
  note: z.string().max(300).optional(),
});
export type InspectedTool = z.infer<typeof InspectedToolSchema>;

export const InspectedStarterSchema = z.strictObject({
  id: z.string().max(60),
  name: z.string().max(100),
  evidence: z.string().max(300),
});

export const RepoInspectResultSchema = z.strictObject({
  ok: z.boolean(),
  failure: InspectFailureSchema.optional(),
  /** A plain sentence; git output is redacted. */
  message: z.string().max(500).optional(),
  repoName: z.string().max(200),
  stacks: z.array(InspectedStackSchema).max(30).default([]),
  starter: InspectedStarterSchema.nullable().default(null),
  /** True when at least one runtime stack was found. */
  recognised: z.boolean(),
  tools: z.array(InspectedToolSchema).max(60).default([]),
});
export type RepoInspectResult = z.infer<typeof RepoInspectResultSchema>;

export const RepoInspectionDtoSchema = z.object({
  id: z.uuid(),
  workstationId: z.uuid(),
  workstationName: z.string(),
  state: z.enum(['pending', 'done', 'failed']),
  source: z.enum(['git', 'local']),
  repoName: z.string(),
  remoteUrl: z.string().nullable(),
  result: RepoInspectResultSchema.nullable(),
  failure: InspectFailureSchema.nullable(),
  message: z.string().nullable(),
  createdAt: z.string(),
});
export type RepoInspectionDto = z.infer<typeof RepoInspectionDtoSchema>;

/** Body of `POST /api/orgs/:orgId/repo-inspections`. */
export const RepoInspectionCreateSchema = z.strictObject({
  workstationId: z.uuid(),
  source: RepoInspectSourceSchema,
});
export type RepoInspectionCreate = z.infer<typeof RepoInspectionCreateSchema>;
