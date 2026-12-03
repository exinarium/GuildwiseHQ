import { approvalChallengePreimage, approvalRequestCode, type HeldItem } from '@aom/shared';

function base64url(bytes: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** `base64url(sha256(utf8(text)))` with the browser's own crypto. */
export async function sha256Base64url(text: string): Promise<string> {
  return base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * Whether the runner's challenge on this item is the v2 one for THIS workstation, this item, its kind and its request
 * hash. The browser never signs a challenge that does not match what it shows. False on any doubt.
 */
export async function approvalChallengeMatches(
  workstationId: string,
  item: Pick<HeldItem, 'id' | 'kind' | 'requestHash' | 'passkey'>,
): Promise<boolean> {
  try {
    if (item.passkey?.v !== 2 || !item.requestHash) return false;
    const want = await sha256Base64url(
      approvalChallengePreimage({
        workstationId,
        itemId: item.id,
        kind: item.kind,
        requestHash: item.requestHash,
        nonce: item.passkey.nonce,
        expiresAt: item.passkey.expiresAt,
      }),
    );
    return want === item.passkey.challenge;
  } catch {
    return false;
  }
}

/** The short request code both the Desk and the workstation's own Approvals page show, to compare them. */
export const requestCode = (requestHash: string | undefined): string | null =>
  approvalRequestCode(requestHash);
