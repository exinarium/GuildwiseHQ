import { z } from 'zod';

/** The scope catalogue of the public API (/api/v1). A key carries an explicit list; there is no `*` and no admin scope. */
export const API_SCOPES = [
  'projects:read',
  'board:read',
  'desk:read',
  'backlog:read',
  'ci:read',
  'deploy:read',
  'ada:read',
  'cards:write',
  'cards:comment',
  'desk:answer:environment',
  'desk:answer:all',
  'backlog:write',
  'ada:chat',
  'regression:run',
  'deploy:test',
  'events:subscribe',
] as const;

export const ApiScopeSchema = z.enum(API_SCOPES);
export type ApiScope = z.infer<typeof ApiScopeSchema>;

/** What a scope implies besides itself. Only these; nothing else implies anything. */
export const API_SCOPE_IMPLIES: Readonly<Record<ApiScope, readonly ApiScope[]>> = {
  'projects:read': [],
  'board:read': [],
  'desk:read': [],
  'backlog:read': [],
  'ci:read': [],
  'deploy:read': [],
  'ada:read': [],
  'cards:write': ['board:read'],
  'cards:comment': ['board:read'],
  'desk:answer:environment': ['desk:read'],
  'desk:answer:all': ['desk:answer:environment', 'desk:read'],
  'backlog:write': ['backlog:read'],
  'ada:chat': ['ada:read'],
  'regression:run': ['ci:read'],
  'deploy:test': ['deploy:read'],
  'events:subscribe': [],
};

/** The scopes a key effectively has: its own plus what they imply. Computed in this one place. */
export function effectiveScopes(scopes: readonly ApiScope[]): Set<ApiScope> {
  const out = new Set<ApiScope>();
  for (const s of scopes) {
    out.add(s);
    for (const i of API_SCOPE_IMPLIES[s]) out.add(i);
  }
  return out;
}

export const API_SCOPE_LABEL: Readonly<Record<ApiScope, string>> = {
  'projects:read': 'List and read the key’s projects',
  'board:read': 'Read the board, cards, threads, handoffs and diffs',
  'desk:read': 'Read Desk items and history',
  'backlog:read': 'Read backlog items and their links',
  'ci:read': 'Read CI status and runs',
  'deploy:read': 'Read environments and deploy runs',
  'ada:read': 'Read Ada’s report and “Decided for you”',
  'cards:write': 'Create, update, move, start and cancel cards',
  'cards:comment': 'Comment on cards',
  'desk:answer:environment': 'Answer environment Desk items',
  'desk:answer:all': 'Answer any Desk item that is not on the never-list (includes environment answers)',
  'backlog:write': 'Add, edit, drop, park and link backlog items',
  'ada:chat': 'Chat with Ada and ask her to act',
  'regression:run': 'Start a regression run',
  'deploy:test': 'Ask for a deploy to a non-production environment',
  'events:subscribe': 'Subscribe to events (replay, stream, webhooks)',
};

/** Create request for an organization API key. Unknown scopes and an empty list fail validation. */
export const CreateOrgApiKeyRequestSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/),
  scopes: z.array(ApiScopeSchema).min(1).max(API_SCOPES.length),
  projectIds: z.array(z.string().uuid()).min(1).max(100),
  cardAccess: z.enum(['own', 'all']).default('own'),
  /** Optional; the server defaults to 90 days and refuses more than 365. */
  expiresAt: z.string().datetime().nullable().optional(),
  ipAllowList: z.array(z.string().min(1).max(64)).max(20).default([]),
});
export type CreateOrgApiKeyRequest = z.infer<typeof CreateOrgApiKeyRequestSchema>;

export const API_KEY_DEFAULT_EXPIRY_DAYS = 90;
export const API_KEY_MAX_EXPIRY_DAYS = 365;
/** last-used is written at most once per this window. */
export const API_KEY_LAST_USED_THROTTLE_MS = 60_000;

/**
 * The one public name of a key's operator (`api-key:<key name>`): every Public API field that names the operator
 * (`/me operator.name`, the key list `operator`, event `actor.name`, backlog `source.operatorName`, thread `authorName`,
 * deploy `requestedBy`, the key audit `actor`) carries this value.
 */
export const operatorName = (keyName: string): string => `api-key:${keyName}`;

/** The display name the web shows for a key's operator user (stored on the user row). */
export const OPERATOR_DISPLAY_SUFFIX = ' (API key)';

/**
 * The public name of an operator from its stored display name (`<key name> (API key)` -> `api-key:<key name>`). Call
 * it only for a name known to be an operator's: a name already public stays as it is, any other is taken as the key
 * name.
 */
export const publicOperatorName = (displayName: string): string =>
  displayName.endsWith(OPERATOR_DISPLAY_SUFFIX)
    ? operatorName(displayName.slice(0, -OPERATOR_DISPLAY_SUFFIX.length))
    : displayName.startsWith('api-key:')
      ? displayName
      : operatorName(displayName);

export type ApiKeyStatus = 'active' | 'expired' | 'revoked';

export interface OrgApiKeyDto {
  id: string;
  name: string;
  operator: string;
  prefix: string;
  scopes: ApiScope[];
  projectIds: string[];
  cardAccess: 'own' | 'all';
  ipAllowList: string[];
  status: ApiKeyStatus;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  lastUsedAt: string | null;
}

/**
 * Whether a key may change a card (docs/api/README.md, "What `cardAccess` allows"). `cardAccess` decides only which
 * cards of the key's projects a key may change: `all` every card, `own` only the cards its operator created. Reading
 * and commenting do not depend on it, and it never widens the projects or lifts a scope or the never-list. Every
 * card-changing route checks it.
 */
export const keyMayChangeCard = (
  k: { cardAccess: 'own' | 'all'; operatorUserId: string },
  cardOwnerUserId: string | null,
): boolean => k.cardAccess === 'all' || cardOwnerUserId === k.operatorUserId;
