import type { InstallerOs } from '@aom/shared';

/**
 * The words of the desktop app download on the Add workstation page. Drawn words (fr-03, fr-04, fr-08) are as written;
 * the ones marked `undrawn` are proposed and wait for confirmation.
 */
export const OS_NAME: Record<InstallerOs, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

export const DESKTOP_WORDS = {
  section: '2. Install the Guildwise app', // undrawn
  title: (os: InstallerOs) => `Guildwise for ${OS_NAME[os]}`,
  sub: (os: InstallerOs, sizeMb: number) =>
    `We think this computer runs ${OS_NAME[os]}. ${sizeMb} MB, signed by Guildwise.`,
  subTest: (os: InstallerOs, sizeMb: number) =>
    `We think this computer runs ${OS_NAME[os]}. ${sizeMb} MB, a test build that is not signed.`, // undrawn
  subUnsigned: (os: InstallerOs, sizeMb: number) =>
    `We think this computer runs ${OS_NAME[os]}. ${sizeMb} MB, checked by Guildwise but not signed by a publisher.`, // undrawn
  /** Shown before the download when the Windows file is not signed by a publisher (undrawn). */
  windowsUnsigned: {
    title: 'Before you open it',
    warn: 'This file is not signed by a publisher, so Windows warns you with “Windows protected your PC” and an unknown publisher.',
    steps: [
      '1. Click More info.',
      '2. Check that the app name starts with Guildwise-Setup, then click Run anyway.',
    ],
    check:
      'To check the file first, open PowerShell and paste this line. It answers True when your file matches the SHA-256 shown on this page:',
    command: (fileName: string, sha256: string) =>
      `(Get-FileHash "$HOME\\Downloads\\${fileName}").Hash -eq '${sha256}'`,
    elsewhere:
      'Saved it in another folder? Change Downloads to that folder. If it answers False, delete the file and download it again.',
  },
  linuxPackage: { deb: '.deb (Ubuntu, Debian)', rpm: '.rpm (Fedora)' }, // undrawn
  linuxArch: { x64: 'x64', arm64: 'Arm' }, // undrawn
  checksum: (sha256: string) => `SHA-256: ${sha256.slice(0, 16)}…`, // undrawn
  copy: 'Copy', // undrawn
  download: 'Download and open',
  otherSystem: 'Not this computer’s system?',
  tiles: (os: InstallerOs) => [
    { title: 'It already knows you', body: 'The download is tied to this sign-in. No code to copy.' },
    { title: 'It fixes what is missing', body: 'Each check has a Fix button. You never open a terminal.' },
    {
      title: 'It picks up where it stopped',
      body:
        os === 'windows'
          ? 'If Windows needs a restart, setup carries on by itself afterwards.'
          : 'Close the lid; it carries on when you are back.',
    },
  ],
  waitingTitle: 'Waiting for the Guildwise app', // undrawn
  waitingSteps: [
    '1. Open the file you downloaded.', // undrawn
    '2. When the app is open, press Open the Guildwise app.', // undrawn
  ],
  open: 'Open the Guildwise app', // undrawn
  follows: 'This page follows along; you can close it.',
  downloaded: 'Downloaded', // undrawn
  fallback: (code: string) => ({
    before: 'No link? Type this code in the app:',
    code,
    after: 'It works for 30 minutes.',
  }), // undrawn
  connecting: (name: string) => `Connecting ${name}…`, // undrawn
  connected: (name: string) => `${name} is connected`,
  online: 'Online',
  expired: 'This download link is older than 30 minutes.', // undrawn
  again: 'Download again', // undrawn
  scriptSection: 'Or install it from a terminal', // undrawn
};
