/** The minisign check lives in `@aom/shared/minisign` (the desktop app verifies its updates with it too). */
export {
  type MinisignResult,
  minisigKeyId,
  publicKeyLine,
  verifyMinisign,
  verifyMinisignFile,
} from '@aom/shared/minisign';
