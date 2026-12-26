import { z } from 'zod';
import { ShipReleaseApprovalSchema } from '../release/dto.ts';

/**
 * Passkey approval of a Desk item (a merge, a card approval step, a release): the WebAuthn challenge the server makes and
 * the browser signs. It names the user, the item, its kind, the exact version being approved and a nonce, so a signature
 * made for one version, item or person is useless for any other. Pure (no crypto import): each side hashes the preimage
 * with its own SHA-256, and the challenge is `base64url(sha256(utf8(preimage)))`.
 */
export const DESK_APPROVAL_CHALLENGE_PREFIX = 'guildwise.desk-approval.v1';

/** A challenge lives three minutes and is spent once. */
export const DESK_PASSKEY_CHALLENGE_TTL_MS = 180_000;
/** How long the browser prompt stays open. */
export const DESK_PASSKEY_PROMPT_TIMEOUT_MS = 120_000;

/** The Desk items that are approved with a passkey bound to their version (when they are passkey-level). */
export const PASSKEY_BOUND_SUBKINDS: ReadonlySet<string> = new Set([
  'large_merge',
  'approval_step',
  'ship_release',
]);

export interface DeskApprovalBinding {
  userId: string;
  itemId: string;
  kind: string;
  /** sha256 hex of the version being approved. */
  versionHash: string;
  /** base64url, made by the server. */
  nonce: string;
  /** ISO time (UTC, `Z`). */
  expiresAt: string;
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const FIELD: Record<keyof DeskApprovalBinding, RegExp> = {
  userId: UUID,
  itemId: UUID,
  kind: /^[a-z_]{1,60}$/,
  versionHash: /^[0-9a-f]{64}$/,
  nonce: /^[A-Za-z0-9_-]{8,64}$/,
  expiresAt: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/,
};

/** The exact text that is hashed. Throws on any field outside its pattern (so no field can carry a newline). */
export function deskApprovalPreimage(b: DeskApprovalBinding): string {
  for (const k of Object.keys(FIELD) as (keyof DeskApprovalBinding)[]) {
    const v = b[k];
    if (typeof v !== 'string' || !FIELD[k].test(v)) throw new Error(`bad desk approval binding field ${k}`);
  }
  return [
    DESK_APPROVAL_CHALLENGE_PREFIX,
    `user=${b.userId}`,
    `item=${b.itemId}`,
    `kind=${b.kind}`,
    `version=${b.versionHash}`,
    `nonce=${b.nonce}`,
    `expires=${b.expiresAt}`,
  ].join('\n');
}

/** Fixed vectors: the server and web tests check that each side hashes the same bytes. */
export const DESK_APPROVAL_CHALLENGE_VECTORS: readonly { binding: DeskApprovalBinding; challenge: string }[] =
  [
    {
      binding: {
        userId: '0190a000-0000-7000-8000-0000000000aa',
        itemId: '0190a000-0000-7000-8000-0000000000bb',
        kind: 'large_merge',
        versionHash: 'a'.repeat(64),
        nonce: 'bm9uY2Utbm9uY2Utbm9uY2Ut',
        expiresAt: '2026-12-16T10:05:00.000Z',
      },
      challenge: 'ZIEoZuhp1KL9NrFb8nonXv3PafUL65y-9b2TyzR5GJo',
    },
  ];

const B64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** `POST /api/desk/:id/passkey/challenge`: for a release, the version, components and notes the owner chose. */
export const DeskPasskeyChallengeRequestSchema = z.object({ release: ShipReleaseApprovalSchema.optional() });
export type DeskPasskeyChallengeRequest = z.infer<typeof DeskPasskeyChallengeRequestSchema>;

export const DeskPasskeyChallengeResponseSchema = z.object({
  challengeId: z.uuid(),
  challenge: B64Url,
  rpId: z.string(),
  allowCredentials: z.array(B64Url),
  timeoutMs: z.number().int(),
  expiresAt: z.string(),
  versionHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The short commit shown to the approver; null when there is no version to show. */
  versionLabel: z.string().nullable(),
});
export type DeskPasskeyChallengeResponse = z.infer<typeof DeskPasskeyChallengeResponseSchema>;

/** The signed assertion that approves a passkey-level item. */
export const DeskPasskeyAssertionSchema = z.object({
  challengeId: z.uuid(),
  credentialId: B64Url.max(1024),
  authenticatorData: B64Url.max(4096),
  clientDataJSON: B64Url.max(8192),
  signature: B64Url.max(2048),
  userHandle: B64Url.max(512).optional(),
});
export type DeskPasskeyAssertion = z.infer<typeof DeskPasskeyAssertionSchema>;

/** `GET /api/me/approval-passkeys`: the person's own passkeys that can approve a Desk item. */
export const MyApprovalPasskeysResponseSchema = z.object({
  passkeys: z.array(
    z.object({
      id: z.uuid(),
      name: z.string().nullable(),
      workstationId: z.uuid(),
      workstationName: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
});
export type MyApprovalPasskeysResponse = z.infer<typeof MyApprovalPasskeysResponseSchema>;

/** Set on an item exactly when approving it needs the passkey. */
export const DeskPasskeyApprovalSchema = z.object({ versionLabel: z.string().nullable() });
export type DeskPasskeyApproval = z.infer<typeof DeskPasskeyApprovalSchema>;
