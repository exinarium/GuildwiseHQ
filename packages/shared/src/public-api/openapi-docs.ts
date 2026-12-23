import { z } from 'zod';
import { ADA_MESSAGE_STATUSES, type PostAdaMessageResponse, type PublicThreadMessage } from './ada.ts';
import type { PublicApiOperation } from './operations.ts';
import type {
  PublicAdaReport,
  PublicBacklogItem,
  PublicBoard,
  PublicCard,
  PublicCardSummary,
  PublicCardThreadMessage,
  PublicCiRun,
  PublicCiStatus,
  PublicDecision,
  PublicDeployRun,
  PublicDeskHistoryEntry,
  PublicDeskItem,
  PublicDiff,
  PublicEnvironment,
  PublicHandoff,
  PublicProject,
  PublicProjectSummary,
} from './read.ts';
import type { PublicRegressionRunResponse, PublicTestDeployResponse, PublicTestDeployRun } from './runs.ts';
import { API_SCOPES } from './scopes.ts';
import type { WebhookDeliveryDto, WebhookSubscriptionDto } from './webhook-policy.ts';

/**
 * What the OpenAPI document needs beyond the operation table and the routes' own request schemas: a summary, the
 * success status and the response schema of every operation. The public response types are TypeScript interfaces, so
 * each one has a zod mirror here, checked against the interface in both directions at compile time (`pnpm typecheck`
 * fails when an interface changes and its mirror does not).
 */

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const same = <T extends true>(): T => undefined as unknown as T;

const nullable = <T extends z.ZodType>(s: T) => s.nullable();
const iso = z.string().meta({ format: 'date-time' });

export const PublicProjectSummarySchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  status: z.string(),
  workingBranch: nullable(z.string()),
  repos: z.array(z.object({ id: z.string(), name: z.string() })),
});
same<Same<z.output<typeof PublicProjectSummarySchema>, PublicProjectSummary>>();

export const PublicProjectSchema = PublicProjectSummarySchema.extend({
  phases: z.array(z.object({ id: z.string(), ref: z.string(), name: z.string(), status: z.string() })),
  board: z.object({ stages: z.array(z.string()) }),
});
same<Same<z.output<typeof PublicProjectSchema>, PublicProject>>();

export const PublicCardSummarySchema = z.object({
  id: z.string(),
  ref: z.string(),
  title: z.string(),
  status: z.string(),
  stage: z.string(),
  priority: z.number(),
  repoId: nullable(z.string()),
  assignee: nullable(z.object({ agentId: z.string(), name: z.string() })),
  blocked: z.boolean(),
  updatedAt: iso,
});
same<Same<z.output<typeof PublicCardSummarySchema>, PublicCardSummary>>();

export const PublicBoardSchema = z.object({
  columns: z.array(
    z.object({
      stage: z.string(),
      label: z.string(),
      cards: z.array(PublicCardSummarySchema),
      nextCursor: nullable(z.string()),
    }),
  ),
});
same<Same<z.output<typeof PublicBoardSchema>, PublicBoard>>();

export const PublicCardSchema = PublicCardSummarySchema.extend({
  description: nullable(z.string()),
  requirements: nullable(z.string()),
  acceptanceCriteria: z.array(z.string()),
  affectedAreas: nullable(z.string()),
  constraints: nullable(z.string()),
  testPlan: nullable(z.string()),
  type: z.string(),
  riskTier: nullable(z.string()),
  completionAction: z.unknown().meta({ description: 'The completion action as stored; read only for keys.' }),
  groupId: nullable(z.string()),
  dependencies: z.array(
    z.object({ cardId: z.string(), ref: z.string(), title: z.string(), status: z.string() }),
  ),
  blockers: z.array(z.object({ deskItemId: z.string(), title: z.string() })),
  branch: nullable(z.string()),
  pullRequestUrl: nullable(z.string()),
  createdBy: z.string(),
  createdAt: iso,
  outsideContent: z.object({ fields: z.boolean(), title: z.boolean() }),
  fields: z.record(z.string(), z.unknown()),
  docsNeeded: z.boolean(),
  designNeeded: z.boolean(),
  investigationOnly: z.boolean(),
  mergeMainFirst: nullable(z.boolean()),
  integrationTests: nullable(z.boolean()),
});
same<Same<z.output<typeof PublicCardSchema>, PublicCard>>();

export const PublicCardThreadMessageSchema = z.object({
  id: z.string(),
  kind: z.string(),
  authorKind: z.string(),
  authorName: nullable(z.string()),
  body: z.string(),
  createdAt: iso,
  outside: z.boolean(),
  truncated: z.literal(true).optional(),
  bodyLength: z.number().optional(),
});
same<Same<z.output<typeof PublicCardThreadMessageSchema>, PublicCardThreadMessage>>();

export const PublicHandoffSchema = z.object({
  id: z.string(),
  stage: z.string(),
  outcome: z.string(),
  by: nullable(z.string()),
  note: z.string(),
  createdAt: iso,
  truncated: z.literal(true).optional(),
  bodyLength: z.number().optional(),
});
same<Same<z.output<typeof PublicHandoffSchema>, PublicHandoff>>();

export const PublicDiffSchema = z.object({
  base: z.string(),
  head: z.string(),
  truncated: z.boolean(),
  filesTruncated: z.boolean(),
  files: z.array(
    z.object({
      path: z.string(),
      additions: z.number(),
      deletions: z.number(),
      patch: z.string().optional(),
      patchTruncated: z.literal(true).optional(),
    }),
  ),
});
same<Same<z.output<typeof PublicDiffSchema>, PublicDiff>>();

export const PublicDeskItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  subkind: nullable(z.string()),
  title: z.string(),
  body: z.string(),
  bodyTruncated: z.literal(true).optional(),
  options: z.array(z.unknown()),
  level: nullable(z.string()),
  levelReason: nullable(z.string()),
  cardRef: nullable(z.string()),
  projectId: nullable(z.string()),
  createdAt: iso,
  status: z.string(),
  keyMayAct: z
    .boolean()
    .meta({ description: 'Whether this key may answer the item (false: a never-list item).' }),
  keyRefusal: nullable(z.string()).meta({ description: 'The never-list code when keyMayAct is false.' }),
});
same<Same<z.output<typeof PublicDeskItemSchema>, PublicDeskItem>>();

export const PublicDeskHistoryEntrySchema = z.object({
  id: z.string(),
  kind: z.string(),
  subkind: nullable(z.string()),
  title: z.string(),
  projectKey: nullable(z.string()),
  cardRef: nullable(z.string()),
  decision: z.string(),
  decidedAt: iso,
});
same<Same<z.output<typeof PublicDeskHistoryEntrySchema>, PublicDeskHistoryEntry>>();

export const PublicBacklogItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  status: z.string(),
  priority: z.string(),
  tags: z.array(z.string()),
  flagged: z.boolean(),
  source: z.object({
    kind: z.string(),
    operatorName: z.string().optional(),
    cardRef: nullable(z.string()).optional(),
  }),
  linkedCards: z.array(z.object({ id: z.string(), ref: z.string(), status: z.string() })),
  createdAt: iso,
});
same<Same<z.output<typeof PublicBacklogItemSchema>, PublicBacklogItem>>();

export const PublicCiRunSchema = z.object({
  id: z.string(),
  repoId: nullable(z.string()),
  repoName: z.string(),
  commit: z.string(),
  trigger: z.string(),
  status: z.string(),
  requestedAt: iso,
  finishedAt: nullable(iso),
  durationMs: nullable(z.number()),
  jobs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      durationMs: z.number(),
      failingStep: nullable(z.object({ name: z.string(), index: z.number() })),
      secrets: z.array(z.object({ name: z.string(), supplied: z.boolean() })),
    }),
  ),
});
same<Same<z.output<typeof PublicCiRunSchema>, PublicCiRun>>();

export const PublicCiStatusSchema = z.object({
  repos: z.array(
    z.object({
      repoId: z.string(),
      name: z.string(),
      latest: nullable(
        z.object({ runId: z.string(), commit: z.string(), status: z.string(), finishedAt: nullable(iso) }),
      ),
    }),
  ),
  environments: z.array(z.object({ env: z.string(), ciStatus: nullable(z.string()) })),
});
same<Same<z.output<typeof PublicCiStatusSchema>, PublicCiStatus>>();

export const PublicEnvironmentSchema = z.object({
  env: z.string(),
  production: z.boolean(),
  live: nullable(z.object({ commit: nullable(z.string()), at: iso })),
  health: z.string(),
  releasedBy: z.string(),
});
same<Same<z.output<typeof PublicEnvironmentSchema>, PublicEnvironment>>();

export const PublicDeployRunSchema = z.object({
  id: z.string(),
  env: z.string(),
  production: z.boolean(),
  commit: nullable(z.string()),
  status: z.string(),
  waitingFor: nullable(z.string()),
  requestedBy: nullable(z.string()),
  createdAt: iso,
  finishedAt: nullable(iso),
});
same<Same<z.output<typeof PublicDeployRunSchema>, PublicDeployRun>>();

export const PublicDecisionSchema = z.object({
  id: z.string(),
  what: nullable(z.string()),
  why: nullable(z.string()),
  how: nullable(z.string()),
  undoable: z.boolean(),
  correctable: z.boolean(),
  cantBeUndone: z.boolean(),
  showChangeUrl: nullable(z.string()),
  at: iso,
});
same<Same<z.output<typeof PublicDecisionSchema>, PublicDecision>>();

export const PublicAdaReportSchema = z.object({
  id: z.string(),
  date: nullable(z.string()),
  postedAt: iso,
  fallback: z.boolean(),
  needsYou: z.array(z.object({ actionId: z.string(), class: z.string(), subject: nullable(z.string()) })),
  decidedForYou: z.array(PublicDecisionSchema),
  handledByTheTeam: z.array(z.object({ id: z.string(), title: z.string(), outcome: z.string() })),
  body: z.string(),
  bodyTruncated: z.boolean(),
});
same<Same<z.output<typeof PublicAdaReportSchema>, PublicAdaReport>>();

export const PublicTestDeployRunSchema = PublicDeployRunSchema.extend({
  target: z.string(),
  refusal: z.string().optional(),
  detail: z.string().optional(),
  missing: z.array(z.string()).optional(),
});
same<Same<z.output<typeof PublicTestDeployRunSchema>, PublicTestDeployRun>>();

export const PublicTestDeployResponseSchema = z.object({
  run: PublicTestDeployRunSchema,
  runs: z.array(PublicTestDeployRunSchema),
  message: z.string(),
});
same<Same<z.output<typeof PublicTestDeployResponseSchema>, PublicTestDeployResponse>>();

export const PublicRegressionRunResponseSchema = z.object({
  cards: z.array(PublicCardSummarySchema.extend({ platform: z.string() })),
});
same<Same<z.output<typeof PublicRegressionRunResponseSchema>, PublicRegressionRunResponse>>();

export const PostAdaMessageResponseSchema = z.object({
  messageId: z.string(),
  threadId: z.string(),
  wakeQueued: z.boolean(),
  adaPaused: z.literal(true).optional(),
});
same<Same<z.output<typeof PostAdaMessageResponseSchema>, PostAdaMessageResponse>>();

export const PublicThreadMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  createdAt: iso,
  author: z.object({ kind: z.enum(['key', 'ada']), name: z.string() }),
  text: z.string(),
  intent: z.string().optional(),
  replyTo: z.array(z.string()).optional(),
  outside: z.boolean(),
  status: z.enum(ADA_MESSAGE_STATUSES).optional(),
});
// `intent` is a closed set of strings in the interface; the document shows it as a string.
same<Same<Omit<z.output<typeof PublicThreadMessageSchema>, 'intent'>, Omit<PublicThreadMessage, 'intent'>>>();

export const WebhookSubscriptionSchema = z.object({
  id: z.string(),
  keyId: z.string(),
  keyName: nullable(z.string()),
  url: z.string(),
  description: z.string(),
  types: z.array(z.string()),
  projectIds: z.array(z.string()),
  status: z.enum(['active', 'disabled']),
  disabledReason: nullable(z.enum(['paused', 'failing', 'gone', 'key_revoked'])),
  secretSet: z.literal(true),
  previousSecretValidUntil: nullable(iso),
  lastSuccessAt: nullable(iso),
  consecutiveFailures: z.number(),
  createdAt: iso,
});
same<Same<z.output<typeof WebhookSubscriptionSchema>, WebhookSubscriptionDto>>();

export const WebhookDeliverySchema = z.object({
  id: z.string(),
  eventId: z.string(),
  type: z.string(),
  status: z.enum(['pending', 'delivered', 'failed']),
  attempts: z.number(),
  nextAttemptAt: nullable(iso),
  lastHttpStatus: nullable(z.number()),
  lastError: nullable(z.string()),
  createdAt: iso,
  deliveredAt: nullable(iso),
  attemptLog: z.array(
    z.object({
      attempt: z.number(),
      at: iso,
      httpStatus: nullable(z.number()),
      error: nullable(z.string()),
      durationMs: z.number(),
      nextAttemptAt: nullable(iso),
      redelivery: z.boolean(),
    }),
  ),
});
same<Same<z.output<typeof WebhookDeliverySchema>, WebhookDeliveryDto>>();

/** The `GET /me` body (the server builds it inline in `routes/public-api.ts`). */
export const PublicMeResponseSchema = z.object({
  key: z.object({
    id: z.string(),
    name: z.string(),
    prefix: z.string(),
    scopes: z.array(z.enum(API_SCOPES)),
    effectiveScopes: z.array(z.enum(API_SCOPES)),
    projectIds: z.array(z.string()),
    cardAccess: z.enum(['own', 'all']),
    expiresAt: iso,
  }),
  operator: z.object({ id: z.string(), name: z.string().meta({ example: 'api-key:devbox' }) }),
  limits: z.object({
    read: z.object({ perMinute: z.number() }),
    write: z.object({ perMinute: z.number(), perHour: z.number() }),
    run: z.object({ perHour: z.number() }),
  }),
});

export const PublicCreateCardResponseSchema = z.object({
  card: PublicCardSchema,
  specified: z.boolean(),
  missing: z.array(z.string()).optional(),
});

export const PublicAnswerDeskItemResponseSchema = z.object({
  item: PublicDeskItemSchema,
  ledgerEntryId: z.string(),
  unblockedCardIds: z.array(z.string()),
});

export const CreateWebhookResponseSchema = WebhookSubscriptionSchema.extend({
  secret: z.string().meta({ description: 'Shown once, here only.', example: 'whsec_example_do_not_use' }),
});

/** The pages: `{ data, nextCursor }`. */
export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable() });

/** One schema per public DTO, registered as a named component (the ids are the schema names in the document). */
export const NAMED_RESPONSE_SCHEMAS: Readonly<Record<string, z.ZodType>> = Object.freeze({
  PublicProjectSummary: PublicProjectSummarySchema,
  PublicProject: PublicProjectSchema,
  PublicCardSummary: PublicCardSummarySchema,
  PublicBoard: PublicBoardSchema,
  PublicCard: PublicCardSchema,
  PublicCardThreadMessage: PublicCardThreadMessageSchema,
  PublicHandoff: PublicHandoffSchema,
  PublicDiff: PublicDiffSchema,
  PublicDeskItem: PublicDeskItemSchema,
  PublicDeskHistoryEntry: PublicDeskHistoryEntrySchema,
  PublicBacklogItem: PublicBacklogItemSchema,
  PublicCiRun: PublicCiRunSchema,
  PublicCiStatus: PublicCiStatusSchema,
  PublicEnvironment: PublicEnvironmentSchema,
  PublicDeployRun: PublicDeployRunSchema,
  PublicDecision: PublicDecisionSchema,
  PublicAdaReport: PublicAdaReportSchema,
  PublicTestDeployRun: PublicTestDeployRunSchema,
  PublicThreadMessage: PublicThreadMessageSchema,
  WebhookSubscription: WebhookSubscriptionSchema,
  WebhookDelivery: WebhookDeliverySchema,
});

export interface OperationDoc {
  summary: string;
  description?: string;
  /** Success status; default 200. */
  status?: 200 | 201 | 202 | 204;
  /** The response body; omitted for 204. */
  response?: z.ZodType;
  /** Success response headers beyond the rate limit and idempotency headers (e.g. Location). */
  location?: boolean;
  /** Extra error responses: status -> what it means. */
  errors?: Readonly<Record<number, string>>;
  /** Tag; default the first path segment. */
  tag?: string;
}

/**
 * The five key routes that `routes/public-api-events.ts` registers without a row in `PUBLIC_API_OPERATIONS`
 * (they authenticate with a literal operation id). They belong in the table and stay here only until they move; the
 * OpenAPI test fails if one of them is also in the table.
 */
export const DOC_ONLY_OPERATIONS: Readonly<Record<string, PublicApiOperation>> = Object.freeze({
  'events.list': {
    id: 'events.list',
    method: 'GET',
    path: '/api/v1/events',
    scope: 'events:subscribe',
    rateClass: 'read',
  },
  'events.stream': {
    id: 'events.stream',
    method: 'GET',
    path: '/api/v1/events/stream',
    scope: 'events:subscribe',
    rateClass: 'read',
  },
  'webhooks.list': {
    id: 'webhooks.list',
    method: 'GET',
    path: '/api/v1/webhooks',
    scope: 'events:subscribe',
    rateClass: 'read',
  },
  'webhooks.get': {
    id: 'webhooks.get',
    method: 'GET',
    path: '/api/v1/webhooks/{id}',
    scope: 'events:subscribe',
    rateClass: 'read',
  },
  'webhooks.deliveries.list': {
    id: 'webhooks.deliveries.list',
    method: 'GET',
    path: '/api/v1/webhooks/{id}/deliveries',
    scope: 'events:subscribe',
    rateClass: 'read',
  },
});

export const EVENT_PAGE_SCHEMA = z.object({
  data: z.array(z.unknown()).meta({ description: 'Events (see the Event schema), oldest first.' }),
  nextCursor: z.string().nullable(),
});

export const PUBLIC_API_DOCS: Readonly<Record<string, OperationDoc>> = Object.freeze({
  me: {
    summary: 'The key itself: scopes, projects, operator and rate limits',
    response: PublicMeResponseSchema,
  },
  'projects.list': {
    summary: 'List the projects the key may see',
    response: pageOf(PublicProjectSummarySchema),
  },
  'projects.get': { summary: 'One project with its phases and board stages', response: PublicProjectSchema },
  'board.get': { summary: 'The board of a project, one column per stage', response: PublicBoardSchema },
  'cards.list': { summary: 'List the cards of a project', response: pageOf(PublicCardSummarySchema) },
  'cards.get': { summary: 'One card, by id or ref', response: PublicCardSchema },
  'cards.thread': { summary: 'The thread of a card', response: pageOf(PublicCardThreadMessageSchema) },
  'cards.handoffs': { summary: 'The handoffs of a card', response: pageOf(PublicHandoffSchema) },
  'cards.diff': { summary: 'The stored diff of a card', response: PublicDiffSchema },
  'cards.create': {
    summary: 'File a card (with a repository)',
    description:
      'Takes `repoId` to name the repository and `specify` to leave the draft column when nothing required is missing. Governance fields (completion action and the like) are refused with 403 `never_by_key`.',
    status: 201,
    response: PublicCreateCardResponseSchema,
    location: true,
    errors: { 400: 'validation_error, idempotency_key_required, repo_not_found' },
  },
  'cards.update': {
    summary: 'Change a card',
    description:
      'A field on the never-list (for example `completionAction`) is refused with 403 `never_by_key`.',
    response: PublicCardSchema,
  },
  'cards.comment': { summary: 'Comment on a card', status: 201, response: PublicCardThreadMessageSchema },
  'desk.list': {
    summary: 'List Desk items (open by default)',
    description: 'Each item carries `keyMayAct`: false means the key may never act on it.',
    response: pageOf(PublicDeskItemSchema),
  },
  'desk.history': { summary: 'Decided Desk items', response: pageOf(PublicDeskHistoryEntrySchema) },
  'desk.get': { summary: 'One Desk item', response: PublicDeskItemSchema },
  'desk.answer': {
    summary: 'Answer a Desk item',
    description:
      'Scope `desk:answer:environment` answers environment items only; `desk:answer:all` answers any item that is not on the never-list. Another item with an environment-only key is 403 `insufficient_scope`; a never-list item is 403 `never_by_key`.',
    response: PublicAnswerDeskItemResponseSchema,
  },
  'desk.resolve': { summary: 'Resolve a Desk item', response: PublicDeskItemSchema },
  'desk.dismiss': { summary: 'Dismiss a Desk item', response: PublicDeskItemSchema },
  'backlog.list': { summary: 'List the backlog of a project', response: pageOf(PublicBacklogItemSchema) },
  'backlog.get': { summary: 'One backlog item', response: PublicBacklogItemSchema },
  'backlog.add': {
    summary: 'Add a backlog item',
    status: 201,
    response: PublicBacklogItemSchema,
    location: true,
  },
  'backlog.edit': { summary: 'Edit a backlog item', response: PublicBacklogItemSchema },
  'backlog.drop': { summary: 'Drop a backlog item', response: PublicBacklogItemSchema },
  'ci.status': { summary: 'The latest CI run of each repository', response: PublicCiStatusSchema },
  'ci.runs': { summary: 'CI runs of a project', response: pageOf(PublicCiRunSchema) },
  'deploy.environments': {
    summary: 'The environments of a project and what is live',
    response: z.object({ data: z.array(PublicEnvironmentSchema) }),
  },
  'deploy.runs': { summary: 'Deploy runs of a project', response: pageOf(PublicDeployRunSchema) },
  'ada.report': { summary: "Ada's latest report", response: PublicAdaReportSchema },
  'ada.decided': { summary: 'What Ada decided for the owner', response: pageOf(PublicDecisionSchema) },
  'ada.message.post': {
    summary: 'Send Ada a message',
    description:
      'Ada-authority actions have no route; authority fields in the body are refused with 403 `never_by_key`.',
    status: 202,
    response: PostAdaMessageResponseSchema,
  },
  'ada.messages.list': { summary: "The key's thread with Ada", response: pageOf(PublicThreadMessageSchema) },
  'regression.start': {
    summary: 'Start a regression run',
    status: 201,
    response: PublicRegressionRunResponseSchema,
  },
  'deploys.test': {
    summary: 'Start a test deploy',
    description: 'A production target is refused with 403 `never_by_key` (`production`).',
    status: 202,
    response: PublicTestDeployResponseSchema,
  },
  'events.list': {
    summary: 'Replay events after a sequence number',
    description:
      'Events newer than `after`, oldest first, from the last 7 days; older gives 410 `replay_window_passed`. `nextCursor` is the sequence number to pass as `after` next.',
    response: EVENT_PAGE_SCHEMA,
    errors: { 410: 'replay_window_passed' },
  },
  'events.stream': {
    summary: 'Stream events (server-sent events)',
    description:
      'Frames are `id: <seq>`, `event: <type>`, `data: <event envelope as JSON>`. A `: hb` comment is sent every 25 seconds; the stream closes when the key is revoked or expires, and after one hour. Resume with `after` or the `Last-Event-ID` header. At most 2 open streams per key.',
    errors: { 429: 'rate_limited, too_many_streams' },
  },
  'webhooks.list': {
    summary: "List the key's webhook subscriptions",
    response: pageOf(WebhookSubscriptionSchema),
  },
  'webhooks.get': { summary: 'One webhook subscription', response: WebhookSubscriptionSchema },
  'webhooks.deliveries.list': { summary: 'Deliveries of a webhook', response: pageOf(WebhookDeliverySchema) },
  'webhooks.create': {
    summary: 'Create a webhook subscription',
    description: 'The signing secret is in the response and never shown again.',
    status: 201,
    response: CreateWebhookResponseSchema,
  },
  'webhooks.update': { summary: 'Change a webhook subscription', response: WebhookSubscriptionSchema },
  'webhooks.delete': { summary: 'Delete a webhook subscription', status: 204 },
  'webhooks.rotate': {
    summary: 'Rotate the signing secret',
    description: 'The previous secret stays valid for 24 hours.',
    response: z.object({ secret: z.string(), previousSecretValidUntil: nullable(iso) }),
  },
  'webhooks.ping': {
    summary: 'Send a test event (ping)',
    response: z.object({ delivery: WebhookDeliverySchema }),
  },
  'webhooks.deliveries.redeliver': {
    summary: 'Deliver an event again',
    response: z.object({ delivery: WebhookDeliverySchema }),
  },
});
