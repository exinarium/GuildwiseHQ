/**
 * Which stored files may be shown inside the page (docs/investigations/APP-5, T3). Only these five types, and only when
 * the first bytes match the type; everything else is served as a download (octet-stream, attachment).
 */

/** The scan status of a submitted file as a reader sees it. */
export type SubmissionScanStatus = 'clean' | 'not_scanned' | 'infected' | 'scan_failed';

/** The only content types ever served inline. */
export const INLINE_TYPES: readonly string[] = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];

export function isInlineType(contentType: string): boolean {
  return INLINE_TYPES.includes(contentType);
}

function startsWith(bytes: Uint8Array, sig: readonly number[], at = 0): boolean {
  if (bytes.length < at + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (bytes[at + i] !== sig[i]) return false;
  return true;
}

const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

/**
 * Whether the first bytes of a file are what its recorded inline type says. A file named `.png` that holds HTML or SVG
 * gives false, so it is never shown inline. Any type outside INLINE_TYPES gives false.
 */
export function inlineMagicMatches(contentType: string, firstBytes: Uint8Array): boolean {
  switch (contentType) {
    case 'application/pdf':
      return startsWith(firstBytes, ascii('%PDF-'));
    case 'image/png':
      return startsWith(firstBytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return startsWith(firstBytes, [0xff, 0xd8, 0xff]);
    case 'image/gif':
      return startsWith(firstBytes, ascii('GIF87a')) || startsWith(firstBytes, ascii('GIF89a'));
    case 'image/webp':
      return startsWith(firstBytes, ascii('RIFF')) && startsWith(firstBytes, ascii('WEBP'), 8);
    default:
      return false;
  }
}

/**
 * The derived, unguessable id of a submitted file: it needs the content hash, which only the server has
 * (`sha256(submissionId:index:fileSha256)`, first 32 hex characters). `sha256Hex` is passed in so this stays usable in
 * the browser and in Node.
 */
export function submissionFileIdInput(submissionId: string, index: number, fileSha256: string): string {
  return `${submissionId}:${index}:${fileSha256}`;
}

export const SUBMISSION_FILE_ID_RE = /^[0-9a-f]{32}$/;
