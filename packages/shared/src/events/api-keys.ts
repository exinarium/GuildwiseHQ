import { z } from 'zod';
import { ApiScopeSchema } from '../public-api/scopes.ts';
import { defineEvent, Id, IsoDate } from './define.ts';

/**
 * Organization API key lifecycle (public API). No event carries the secret or its hash. `OrgApiKeyCreated` also creates
 * the key's operator user (`users.kind = 'operator'`, org Member), so a projection rebuild brings it back.
 */
export const apiKeyEvents = [
  defineEvent(
    'OrgApiKeyCreated',
    z.object({
      keyId: Id,
      orgId: Id,
      name: z.string().min(1).max(80),
      prefix: z.string().min(4).max(16),
      scopes: z.array(ApiScopeSchema).min(1),
      projectIds: z.array(Id).min(1),
      cardAccess: z.enum(['own', 'all']),
      expiresAt: IsoDate,
      operatorUserId: Id,
      by: Id,
    }),
  ),
  defineEvent(
    'OrgApiKeyChanged',
    z.object({
      keyId: Id,
      orgId: Id,
      name: z.string().min(1).max(80),
      prefix: z.string().min(4).max(16),
      change: z.record(z.string(), z.unknown()),
      by: Id,
    }),
  ),
  defineEvent(
    'OrgApiKeyRevoked',
    z.object({
      keyId: Id,
      orgId: Id,
      name: z.string().min(1).max(80),
      prefix: z.string().min(4).max(16),
      operatorUserId: Id,
      by: Id,
    }),
  ),
  /** Written once, when a key's expiry is first noticed (a refused use or the sweep). */
  defineEvent(
    'OrgApiKeyExpired',
    z.object({
      keyId: Id,
      orgId: Id,
      name: z.string().min(1).max(80),
      prefix: z.string().min(4).max(16),
      expiredAt: IsoDate,
    }),
  ),
  /** A refused use of a key: at most one per key and reason per minute (`count` says how many were folded in). */
  defineEvent(
    'OrgApiKeyRefused',
    z.object({
      keyId: Id,
      orgId: Id,
      name: z.string().min(1).max(80),
      prefix: z.string().min(4).max(16),
      reason: z.string().min(1).max(40),
      route: z.string().max(200),
      count: z.number().int().positive(),
    }),
  ),
] as const;
