import type { PreflightStepId } from '@aom/shared';
import type { OsKind } from './elevate.ts';

/**
 * Every string the desktop app shows. Drawn words are as written on the boards; the ones marked `undrawn` are proposed
 * and wait for confirmation.
 */
export const WORDS = {
  windowTitle: 'Guildwise setup',
  notChecked: 'Not checked yet.', // undrawn
  setUp: 'Set up this computer', // undrawn
  fix: 'Fix',
  fixAll: 'Fix all', // undrawn
  tryAgain: 'Try again',
  tryAgainAdmin: 'Try again as administrator',
  refusedTitle: 'Administrator rights were not given.', // undrawn
  refusedBody: 'Nothing that needed them was changed.', // undrawn
  moreChecks: 'More checks', // undrawn
  serverAddress: 'Server address', // undrawn
  pairingCode: 'Pairing code',
  connect: 'Connect', // undrawn
  running: 'Guildwise is running', // undrawn
  stopped: 'Guildwise is stopped', // undrawn
  failed: 'Guildwise could not start.', // undrawn
  notInstalled: 'Guildwise is not set up yet.', // undrawn
  failedStartup: 'It stopped itself at start-up because a check failed. Open the list below.', // undrawn
  failedOther: 'It stopped with an error.', // undrawn
  installFailed: 'Setting up this computer did not finish.', // undrawn
  installNoServer: 'The server did not answer. Check the server address and try again.', // undrawn
  badCode: 'Check the server address and the pairing code.', // undrawn
  runnerNoAnswer: 'Guildwise did not answer.', // undrawn
  trayNoteLinux: 'Closing this window keeps Guildwise running in the system tray.', // undrawn
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
  open: 'Open',
  quit: 'Quit',
  online: 'Online',
  fixPromptMac: 'Enter your password once, to fix what this computer needs.', // undrawn
  installPromptMac: "Enter your password once, to create your team's separate account.",
  installNoteWindows: 'Asked once. Used to turn on one Windows feature and nothing else.',
  linkPairing: 'Connecting…', // undrawn
  linkFallback: 'Type the code from the Computers page instead.', // undrawn
  linkConfirmBody: 'Only connect to a server you use.', // undrawn
  cancel: 'Cancel', // undrawn
  // updates (design 6.5)
  updateReadyTitle: 'An update is ready.', // undrawn
  restartNow: 'Restart now', // undrawn
  installNow: 'Install now', // undrawn
  restartToUpdate: 'Restart to update', // undrawn
  updateRefusedTitle: 'An update was refused.', // undrawn
  updateFailedTitle: 'The update did not install.', // undrawn
  checkAgain: 'Check again', // undrawn
  updatesPaused: 'Updates are paused by the platform administrator.', // undrawn: the same wording as the Guildwise app's own
} as const;

/** The approval passkey row (fr-07 draws "Create with Windows Hello"; the rest is undrawn). */
export const passkeyWords = {
  create: (os: OsKind): string =>
    os === 'win32'
      ? 'Create with Windows Hello'
      : os === 'darwin'
        ? 'Create with Touch ID'
        : 'Create passkey', // undrawn off Windows
  waiting: 'Finish in your browser. Your computer asks for your passkey.', // undrawn
  opened: 'Waiting for you to confirm the passkey…', // undrawn
  done: (name: string): string => `Passkey created on ${name}.`, // undrawn
  doneNoName: 'Passkey created on this computer.', // undrawn
  retry: 'Try again',
  failed(reason: string): string {
    switch (reason) {
      case 'cancelled':
        return 'The passkey was cancelled. Nothing was saved.'; // undrawn
      case 'expired':
      case 'timed_out':
        return 'The passkey took too long. Nothing was saved.'; // undrawn
      case 'no_authenticator':
      case 'unsupported':
        return 'This computer has no passkey to use. Nothing was saved.'; // undrawn
      case 'unavailable':
        return 'Guildwise did not answer. Nothing was saved.'; // undrawn
      default:
        return 'The passkey was refused. Nothing was saved.'; // undrawn
    }
  },
};

/** Pairing by the download link (all undrawn, built from drawn words). */
export const linkWords = {
  waiting: (host: string) => `Connecting to ${host} with your download link.`, // undrawn
  confirm: (host: string) => `Connect this computer to ${host}?`, // undrawn
  already: (computer: string) => `${computer} is already connected.`, // undrawn
  failed(reason: 'used' | 'expired' | 'unknown' | 'relink' | 'signed' | 'other'): string {
    switch (reason) {
      case 'used':
        return 'This download link was already used.'; // undrawn
      case 'expired':
        return 'This download link is older than 30 minutes.'; // undrawn
      case 'relink':
        return 'Nothing was changed. Use a download link or pairing code made while signed in to the same account.'; // undrawn
      case 'signed':
        return 'This server accepts only signed versions of the Guildwise app. Set up this computer again from the Computers page.'; // undrawn
      default:
        return 'This download link did not work.'; // undrawn
    }
  },
};

/** A server with its own certificate authority (all undrawn). */
export const caWords = {
  untrusted: (host: string): string => `${host} uses a certificate this computer does not trust.`, // undrawn
  untrustedBody:
    "If your team runs this server with its own certificate authority, choose that authority's certificate file.", // undrawn
  choose: 'Choose certificate file…', // undrawn
  expired: (host: string, date: string): string =>
    `The certificate authority saved for ${host} expired on ${date}. Choose its new certificate file.`, // undrawn
  changed: (host: string): string =>
    `${host} no longer has a certificate from the authority saved for it. Choose the certificate file of its current authority, or ask whoever runs the server.`, // undrawn
  confirm: (host: string): string => `Trust this certificate authority for ${host} only?`, // undrawn
  belongsTo: 'Belongs to', // undrawn
  validUntil: 'Valid until', // undrawn
  fingerprint: 'Fingerprint (SHA-256)', // undrawn
  compare: 'Compare the fingerprint with the one whoever runs the server gave you.', // undrawn
  trust: (host: string): string => `Trust for ${host}`, // undrawn
  cancel: 'Cancel', // undrawn
  checking: (host: string): string => `Checking ${host} with this certificate…`, // undrawn
  refused(
    reason:
      | 'too-large'
      | 'private-key'
      | 'not-certificate'
      | 'several'
      | 'not-ca'
      | 'expired'
      | 'no-match'
      | 'hostname'
      | 'unreachable',
    host: string,
    date = '',
  ): string {
    switch (reason) {
      case 'too-large':
        return 'The file is larger than 64 KB, too large to be a certificate. Nothing was saved.'; // undrawn
      case 'private-key':
        return 'The file holds a private key. Choose the certificate only and keep the key secret. Nothing was saved.'; // undrawn
      case 'not-certificate':
        return 'The file is not a certificate. Nothing was saved.'; // undrawn
      case 'several':
        return "The file holds more than one certificate. Choose the file with your authority's own certificate. Nothing was saved."; // undrawn
      case 'not-ca':
        return "This is a server's certificate, not the certificate of an authority. Nothing was saved."; // undrawn
      case 'expired':
        return `This certificate expired on ${date}. Nothing was saved.`; // undrawn
      case 'no-match':
        return `${host}'s certificate was not issued by this authority. Nothing was saved.`; // undrawn
      case 'hostname':
        return `${host}'s certificate does not name ${host}. Nothing was saved.`; // undrawn
      case 'unreachable':
        return `${host} did not answer. Nothing was saved.`; // undrawn
    }
  },
  savedTitle: 'Certificate authorities you trust', // undrawn
  expiredMark: 'expired', // undrawn
  remove: 'Remove', // undrawn
};

/** The six drawn step titles per system (fr-04, fr-11, prototype). */
export function stepTitle(step: PreflightStepId, os: OsKind, organization?: string): string {
  switch (step) {
    case 'computer':
      return os === 'win32' ? 'Check this PC' : 'Check this computer';
    case 'separation':
      return os === 'win32'
        ? 'Turn on the Windows feature that keeps your team separate'
        : os === 'darwin'
          ? 'Create a separate account for your team'
          : 'Install the tools and the separate account that keep your team apart';
    case 'private-space':
      return "Build your team's private space";
    case 'safety':
      return 'Choose how careful to be';
    case 'passkey':
      return 'Create your approval passkey';
    case 'connected':
      return `Connect to ${organization ?? 'your organization'}`;
  }
}

/**
 * The drawn sentence under each step title (fr-04, fr-11, prototype), shown while the step waits, runs or passes. The
 * first step has none: the boards draw the computer's own figures there, which come from the free-space check.
 */
export function stepSentence(step: PreflightStepId, os: OsKind): string | undefined {
  switch (step) {
    case 'computer':
      return undefined;
    case 'separation':
      return os === 'win32'
        ? 'Your team works in its own private space, in Linux. It cannot see your documents or your Windows files.'
        : 'Your team cannot see your documents or your own account.';
    case 'private-space':
      return 'A locked room on this computer for code and tools.';
    case 'safety':
      return 'One choice now. You can change the details later.';
    case 'passkey':
      return os === 'win32'
        ? 'Windows Hello signs your approvals. Replaces pairing codes and fingerprints.'
        : os === 'darwin'
          ? 'Touch ID signs your approvals.'
          : 'Your passkey signs your approvals.'; // undrawn: Linux has no Touch ID
    case 'connected':
      return 'Signed, outgoing connection. No ports opened on this computer.';
  }
}

/** fr-08: the connected screen. */
export function connectedWords(os: OsKind, computer: string): { title: string; body: string } {
  const where = os === 'darwin' ? 'menu bar' : 'system tray';
  return {
    title: `${computer} is connected`,
    body: `Six checks passed. The app sits in your ${where} and keeps itself up to date.`,
  };
}

/** The update banner and the About line (design 6.5; all undrawn except the About line, s-03). */
export const updateWords = {
  about: (version: string): string => `Guildwise app ${version}, updates itself`,
  ready: (os: OsKind, version: string): string =>
    os === 'linux'
      ? 'Installing it asks for your password once.' // undrawn
      : `Version ${version} installs the next time the app restarts.`, // undrawn
  applied: (version: string, date: string): string => `Updated to ${version} on ${date}.`, // undrawn
  refused: (current: string): string =>
    `Its signature did not match, so the app keeps running version ${current}.`, // undrawn
  failed: (reason: string, current: string): string => `${reason} The app keeps running version ${current}.`, // undrawn
};
