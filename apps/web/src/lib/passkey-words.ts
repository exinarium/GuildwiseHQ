/**
 * Every word of the passkey approval of a Desk item, in one place. The drawn words follow GW2-01-SPEC section 4 and the
 * boards (w-07, p-04) as written. The states that are not drawn (no passkey yet, cancelled, failed, stale) are built only
 * from the drawn vocabulary, so the owner can change them with a one-file edit.
 */
export const PASSKEY_WORDS = {
  // the buttons of the Desk item
  approveMerge: 'Approve with passkey',
  approveStep: 'Approve with passkey',
  approveRelease: 'Release with passkey',
  exactVersion: (version: string) => `You approve exactly version ${version}`,

  // the sheet
  useButton: 'Use passkey',
  cancel: 'Cancel',
  withVersion: (title: string, version: string) =>
    `${title}, version ${version}. Your passkey signs this exact version.`,
  withoutVersion: (title: string) => `${title}. Your passkey signs this exact request.`,

  // no passkey yet
  emptyTitle: 'Needs your passkey',
  emptyText: 'You have no approval passkey yet. Add one to approve this.',
  addPasskey: 'Add a passkey',

  // cancelled, failed, stale
  cancelled: 'The passkey prompt was cancelled or timed out.',
  failed: 'Your passkey could not approve this. Nothing was approved.',
  tryAgain: 'Try again',
  stale: (version: string | null) =>
    `This changed after you opened it, so nothing was approved. Look at version ${version ?? 'now'} and approve again.`,
  lookAgain: 'Look again',

  // success
  approved: (name: string | null) => (name ? `Approved. ${name} carries on.` : 'Approved.'),
} as const;

/** What the device calls its passkey, from the browser's description of itself. */
export function passkeyMethodLabel(
  nav: { userAgent?: string; platform?: string; maxTouchPoints?: number } = typeof navigator === 'undefined'
    ? {}
    : navigator,
): string {
  const ua = nav.userAgent ?? '';
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1);
  if (/iPhone|iPod/.test(ua) || ipad) return 'Face ID';
  if (/Android/.test(ua) && /Mobile/.test(ua)) return 'Fingerprint';
  if (/Windows/.test(ua)) return 'Windows Hello';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Touch ID';
  return 'Passkey';
}

/** The title of the sheet. */
export const passkeySheetTitle = (method: string): string => `${method} to approve`;

/** The short version a person reads (7 characters of a commit). */
export const shortVersion = (v: string | null | undefined): string | null => (v ? v.slice(0, 7) : null);
