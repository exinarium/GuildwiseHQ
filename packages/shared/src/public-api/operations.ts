import { ADA_AUTHORITY_FIELDS } from './ada.ts';
import { CARD_GOVERNANCE_FIELDS, type NeverByKeyCode } from './never-list.ts';
import type { ApiScope } from './scopes.ts';

/**
 * The operations of the public API (`/api/v1`, API-1 D8): the single source for route registration, scope, rate class
 * and the never-list declaration. A write route exists only through a row here (the server's `registerWrite` refuses
 * anything else).
 */

export type PublicApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export const PUBLIC_API_WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** The first path segments new `/api/v1` routes may use (API-1 section 2). */
export const PUBLIC_API_SEGMENTS = Object.freeze([
  'me',
  'projects',
  'cards',
  'desk',
  'backlog',
  'ada',
  'events',
  'webhooks',
] as const);

/** What a write declares about the never-list. */
export interface NeverCheckDecl {
  /** Body fields never accepted from a key, and the never-list code each one hits. */
  forbiddenFields?: Readonly<Record<string, NeverByKeyCode>>;
  /** The target-dependent codes the route can hit; the route must pass a classifier for them. */
  targetCodes?: readonly NeverByKeyCode[];
  /** Where the owner does it instead, appended to the refusal message ("..., on the Desk"). */
  where?: string;
}

export interface PublicApiOperation {
  id: string;
  method: PublicApiMethod;
  /** Path template in the API-1 form, `/api/v1/cards/{card}`. */
  path: string;
  /** null: any valid key. Writes always name one. */
  scope: ApiScope | null;
  rateClass: 'read' | 'write';
  /** The action name the never-list is checked against. Required for every write. */
  action?: string;
  never?: NeverCheckDecl;
}

const read = (id: string, path: string, scope: ApiScope | null): PublicApiOperation => ({
  id,
  method: 'GET',
  path,
  scope,
  rateClass: 'read',
});

/** The never-list codes a Desk item itself can carry; the Desk write routes classify every item against them. */
export const DESK_TARGET_CODES: readonly NeverByKeyCode[] = Object.freeze([
  'owner_reserved',
  'involvement_owner',
  'recipe_approval',
  'security_approval',
  'passkey_level',
  'plan_approval',
  'budget_extension',
]);

const deskWrite = (id: string, verb: string): PublicApiOperation => ({
  id,
  method: 'POST',
  path: `/api/v1/desk/{itemId}/${verb}`,
  // At least the environment scope; the per-item gate asks for `desk:answer:all` on any other item.
  scope: 'desk:answer:environment',
  rateClass: 'write',
  action: id,
  never: { targetCodes: DESK_TARGET_CODES, where: 'on the Desk' },
});

const backlogWrite = (id: string, method: PublicApiMethod, path: string): PublicApiOperation => ({
  id,
  method,
  path,
  scope: 'backlog:write',
  rateClass: 'write',
  action: id,
});

export const PUBLIC_API_OPERATIONS: Readonly<Record<string, PublicApiOperation>> = Object.freeze({
  'desk.answer': deskWrite('desk.answer', 'answer'),
  'desk.resolve': deskWrite('desk.resolve', 'resolve'),
  'desk.dismiss': deskWrite('desk.dismiss', 'dismiss'),
  'backlog.add': backlogWrite('backlog.add', 'POST', '/api/v1/projects/{projectId}/backlog'),
  'backlog.edit': backlogWrite('backlog.edit', 'PATCH', '/api/v1/backlog/{itemId}'),
  'backlog.drop': backlogWrite('backlog.drop', 'POST', '/api/v1/backlog/{itemId}/drop'),
  me: read('me', '/api/v1/me', null),
  'projects.list': read('projects.list', '/api/v1/projects', 'projects:read'),
  'projects.get': read('projects.get', '/api/v1/projects/{projectId}', 'projects:read'),
  'board.get': read('board.get', '/api/v1/projects/{projectId}/board', 'board:read'),
  'cards.list': read('cards.list', '/api/v1/projects/{projectId}/cards', 'board:read'),
  'cards.get': read('cards.get', '/api/v1/cards/{card}', 'board:read'),
  'cards.thread': read('cards.thread', '/api/v1/cards/{card}/thread', 'board:read'),
  'cards.create': {
    id: 'cards.create',
    method: 'POST',
    path: '/api/v1/cards',
    scope: 'cards:write',
    rateClass: 'write',
    action: 'cards.create',
    never: {
      forbiddenFields: CARD_GOVERNANCE_FIELDS,
      targetCodes: ['card_governance'],
      where: 'in Guildwise',
    },
  },
  'cards.update': {
    id: 'cards.update',
    method: 'PATCH',
    path: '/api/v1/cards/{card}',
    scope: 'cards:write',
    rateClass: 'write',
    action: 'cards.update',
    never: {
      forbiddenFields: CARD_GOVERNANCE_FIELDS,
      targetCodes: ['card_governance'],
      where: 'in Guildwise',
    },
  },
  'cards.comment': {
    id: 'cards.comment',
    method: 'POST',
    path: '/api/v1/cards/{card}/comments',
    scope: 'cards:comment',
    rateClass: 'write',
    action: 'cards.comment',
  },
  'cards.handoffs': read('cards.handoffs', '/api/v1/cards/{card}/handoffs', 'board:read'),
  'cards.diff': read('cards.diff', '/api/v1/cards/{card}/diff', 'board:read'),
  'desk.list': read('desk.list', '/api/v1/desk', 'desk:read'),
  'desk.history': read('desk.history', '/api/v1/desk/history', 'desk:read'),
  'desk.get': read('desk.get', '/api/v1/desk/{itemId}', 'desk:read'),
  'backlog.list': read('backlog.list', '/api/v1/projects/{projectId}/backlog', 'backlog:read'),
  'backlog.get': read('backlog.get', '/api/v1/backlog/{itemId}', 'backlog:read'),
  'ci.status': read('ci.status', '/api/v1/projects/{projectId}/ci', 'ci:read'),
  'ci.runs': read('ci.runs', '/api/v1/projects/{projectId}/ci/runs', 'ci:read'),
  'deploy.environments': read(
    'deploy.environments',
    '/api/v1/projects/{projectId}/environments',
    'deploy:read',
  ),
  'deploy.runs': read('deploy.runs', '/api/v1/projects/{projectId}/deploys', 'deploy:read'),
  'ada.report': read('ada.report', '/api/v1/ada/report', 'ada:read'),
  'ada.decided': read('ada.decided', '/api/v1/ada/decided-for-you', 'ada:read'),
  'ada.message.post': {
    id: 'ada.message.post',
    method: 'POST',
    path: '/api/v1/ada/messages',
    scope: 'ada:chat',
    rateClass: 'write',
    action: 'ada.message.post',
    never: { forbiddenFields: ADA_AUTHORITY_FIELDS, where: 'in Guildwise' },
  },
  'ada.messages.list': read('ada.messages.list', '/api/v1/ada/messages', 'ada:chat'),
  'regression.start': {
    id: 'regression.start',
    method: 'POST',
    path: '/api/v1/projects/{projectId}/regression-runs',
    scope: 'regression:run',
    rateClass: 'write',
    action: 'regression.start',
  },
  'deploys.test': {
    id: 'deploys.test',
    method: 'POST',
    path: '/api/v1/projects/{projectId}/test-deploys',
    scope: 'deploy:test',
    rateClass: 'write',
    action: 'deploy.test',
    never: { targetCodes: ['production'] },
  },
  'webhooks.create': {
    id: 'webhooks.create',
    method: 'POST',
    path: '/api/v1/webhooks',
    scope: 'events:subscribe',
    rateClass: 'write',
    action: 'webhooks.create',
  },
  'webhooks.update': {
    id: 'webhooks.update',
    method: 'PATCH',
    path: '/api/v1/webhooks/{id}',
    scope: 'events:subscribe',
    rateClass: 'write',
    action: 'webhooks.update',
  },
  'webhooks.delete': {
    id: 'webhooks.delete',
    method: 'DELETE',
    path: '/api/v1/webhooks/{id}',
    scope: 'events:subscribe',
    rateClass: 'write',
    action: 'webhooks.delete',
  },
  'webhooks.rotate': {
    id: 'webhooks.rotate',
    method: 'POST',
    path: '/api/v1/webhooks/{id}/rotate-secret',
    scope: 'events:subscribe',
    rateClass: 'write',
    action: 'webhooks.rotate',
  },
  'webhooks.ping': {
    id: 'webhooks.ping',
    method: 'POST',
    path: '/api/v1/webhooks/{id}/ping',
    scope: 'events:subscribe',
    rateClass: 'write',
    action: 'webhooks.ping',
  },
  'webhooks.deliveries.redeliver': {
    id: 'webhooks.deliveries.redeliver',
    method: 'POST',
    path: '/api/v1/webhooks/{id}/deliveries/{deliveryId}/redeliver',
    scope: 'events:subscribe',
    rateClass: 'write',
    action: 'webhooks.deliveries.redeliver',
  },
  // The event feed pages by the public sequence number `after`, not by a keyset cursor (see docs/api/events.md).
  'events.list': read('events.list', '/api/v1/events', 'events:subscribe'),
  'events.stream': read('events.stream', '/api/v1/events/stream', 'events:subscribe'),
  'webhooks.list': read('webhooks.list', '/api/v1/webhooks', 'events:subscribe'),
  'webhooks.get': read('webhooks.get', '/api/v1/webhooks/{id}', 'events:subscribe'),
  'webhooks.deliveries.list': read(
    'webhooks.deliveries.list',
    '/api/v1/webhooks/{id}/deliveries',
    'events:subscribe',
  ),
});

/** The row of an operation id, in the shape `authenticateOrgKey` takes (`operation` is the id); throws on an unknown id. */
export function opOf(id: string): PublicApiOperation & { operation: string } {
  const op = PUBLIC_API_OPERATIONS[id];
  if (!op) throw new Error(`unknown public API operation: ${id}`);
  return { ...op, operation: op.id };
}

/**
 * Actions no key may ever perform, and the never-list code each one belongs to. An operation declaring one of these
 * cannot be registered, and the pipeline refuses it again at request time.
 */
export const DENIED_ACTIONS: Readonly<Record<string, NeverByKeyCode>> = Object.freeze({
  'delivery.recipe.approve': 'recipe_approval',
  'delivery.recipe.reject': 'recipe_approval',
  'ci.check.approve': 'recipe_approval',
  'ci.check.grant': 'recipe_approval',
  'test_service.egress.approve': 'recipe_approval',
  'ceo.corrections': 'ada_authority',
  'ceo.undo': 'ada_authority',
  'ceo.memories': 'ada_authority',
  'ceo.standing_orders': 'ada_authority',
  'ceo.policy': 'ada_authority',
  'ceo.involvement': 'ada_authority',
  'ceo.handover': 'ada_authority',
  'ceo.pause': 'ada_authority',
  'ceo.tasks': 'ada_authority',
  'ceo.turn.confirm': 'ada_authority',
  'ceo.owner_turn': 'ada_authority',
  'ceo.queue.decide': 'ada_authority',
  'ceo.permissions': 'security_approval',
  'deploy.release_from_queue': 'production',
  'deploy.rollback': 'production',
  'deploy.release': 'production',
  'release.publish': 'production',
  'keys.create': 'security_approval',
  'keys.revoke': 'security_approval',
  'members.manage': 'security_approval',
  'passkeys.manage': 'security_approval',
  'two_factor.manage': 'security_approval',
  'secrets.manage': 'security_approval',
  'provider_keys.manage': 'security_approval',
});

/** Converts `/api/v1/cards/{card}` to the router form `/api/v1/cards/:card`. */
export const toRouterPath = (path: string): string => path.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1');
