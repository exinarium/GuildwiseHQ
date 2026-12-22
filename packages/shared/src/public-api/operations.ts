import { ADA_AUTHORITY_FIELDS } from './ada.ts';
import type { NeverByKeyCode } from './never-list.ts';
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

export const PUBLIC_API_OPERATIONS: Readonly<Record<string, PublicApiOperation>> = Object.freeze({
  me: { id: 'me', method: 'GET', path: '/api/v1/me', scope: null, rateClass: 'read' },
  'ada.message.post': {
    id: 'ada.message.post',
    method: 'POST',
    path: '/api/v1/ada/messages',
    scope: 'ada:chat',
    rateClass: 'write',
    action: 'ada.message.post',
    never: { forbiddenFields: ADA_AUTHORITY_FIELDS, where: 'in Guildwise' },
  },
  'ada.messages.list': {
    id: 'ada.messages.list',
    method: 'GET',
    path: '/api/v1/ada/messages',
    scope: 'ada:chat',
    rateClass: 'read',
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
});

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
