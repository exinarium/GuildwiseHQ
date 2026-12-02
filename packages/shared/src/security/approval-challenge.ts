/**
 * The v2 passkey approval challenge of a held item: what the runner signs into the WebAuthn challenge, and what the
 * server and the browser recompute before they relay or sign. Pure (no crypto import): each side hashes the preimage
 * with its own SHA-256, and the challenge is `base64url(sha256(utf8(preimage)))`.
 *
 * The preimage names the workstation, the item (or the group id), its kind (`group` for a group), the request hash
 * (the item's version, or the group hash), the runner's nonce and the expiry, so an approval made for one workstation
 * or one exact request is useless for any other.
 */
export const APPROVAL_CHALLENGE_V = 2 as const;
export const APPROVAL_CHALLENGE_PREFIX = 'guildwise.held-approval.v2';

export interface ApprovalChallengeBinding {
  /** The server's workstation id of this pairing. */
  workstationId: string;
  /** The held item id, or the group id for a group. */
  itemId: string;
  /** The held kind, or `group`. */
  kind: string;
  /** sha256 hex: the item's version, or the group hash. */
  requestHash: string;
  /** base64url, made by the runner. */
  nonce: string;
  /** ISO time (UTC, `Z`). */
  expiresAt: string;
}

const FIELD: Record<keyof ApprovalChallengeBinding, RegExp> = {
  workstationId: /^[A-Za-z0-9-]{1,100}$/,
  itemId: /^[A-Za-z0-9_-]{1,64}$/,
  kind: /^[A-Za-z0-9._-]{1,60}$/,
  requestHash: /^[0-9a-f]{64}$/,
  nonce: /^[A-Za-z0-9_-]{8,64}$/,
  expiresAt: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/,
};

/** The exact text that is hashed. Throws on any field outside its pattern (so no field can carry a newline). */
export function approvalChallengePreimage(b: ApprovalChallengeBinding): string {
  for (const k of Object.keys(FIELD) as (keyof ApprovalChallengeBinding)[]) {
    const v = b[k];
    if (typeof v !== 'string' || !FIELD[k].test(v)) throw new Error(`bad approval binding field ${k}`);
  }
  return [
    APPROVAL_CHALLENGE_PREFIX,
    `workstation=${b.workstationId}`,
    `item=${b.itemId}`,
    `kind=${b.kind}`,
    `request=${b.requestHash}`,
    `nonce=${b.nonce}`,
    `expires=${b.expiresAt}`,
  ].join('\n');
}

/** Length of the request code: the start of the request hash both the Desk and the workstation show, to compare them. */
export const APPROVAL_REQUEST_CODE_LENGTH = 12;

/** The short request code of a request hash (the item's version, or the group hash); null without a hash. */
export function approvalRequestCode(requestHash: string | undefined | null): string | null {
  return typeof requestHash === 'string' && requestHash.length > 0
    ? requestHash.slice(0, APPROVAL_REQUEST_CODE_LENGTH)
    : null;
}

/** Fixed vectors: the runner, server and web tests check that each side hashes the same bytes. */
export const APPROVAL_CHALLENGE_VECTORS: readonly { binding: ApprovalChallengeBinding; challenge: string }[] =
  [
    {
      binding: {
        workstationId: '0190a000-0000-7000-8000-0000000000aa',
        itemId: 'h1a2b3c4d5',
        kind: 'recipe.write',
        requestHash: 'a'.repeat(64),
        nonce: 'bm9uY2Utbm9uY2Utbm9uY2Ut',
        expiresAt: '2026-12-02T10:05:00.000Z',
      },
      challenge: '7uHvOxbyWhzqsTWD5tB-iI8MbJdhQLA1QJ84I-_BplM',
    },
    {
      binding: {
        workstationId: '0190a000-0000-7000-8000-0000000000bb',
        itemId: 'g012345678',
        kind: 'group',
        requestHash: '0123456789abcdef'.repeat(4),
        nonce: 'Z3JvdXAtbm9uY2UtMTIz',
        expiresAt: '2026-12-02T10:05:00Z',
      },
      challenge: 'Wd76OcDpTP8Q_ZGeDbLofE9sD9Sc6MfwpC-QkCjmPOw',
    },
  ];
