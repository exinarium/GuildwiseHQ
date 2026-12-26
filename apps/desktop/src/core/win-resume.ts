import type { Command } from './elevate.ts';

/**
 * The resume entry after the one restart: HKCU RunOnce, value GuildwiseSetup, for this user only. Explorer starts HKCU
 * RunOnce with the user's normal (filtered) token, so it never runs elevated; Windows deletes the value before it runs.
 * The app removes it itself on finish, cancel, failure and every other way out. Written with reg.exe, no shell.
 */
export const RESUME_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
export const RESUME_VALUE = 'GuildwiseSetup';
export const RESUME_FLAG = '--resume-setup';

/** The data of the entry: the app itself with --resume-setup, nothing else (no token, no PowerShell, no elevation). */
export function resumeData(exePath: string): string {
  if (/["\r\n]/.test(exePath)) throw new Error('The app path cannot be used for the resume entry.');
  return `"${exePath}" ${RESUME_FLAG}`;
}

export function armResumeCommand(exePath: string): Command {
  return {
    file: 'reg.exe',
    args: ['add', RESUME_KEY, '/v', RESUME_VALUE, '/t', 'REG_SZ', '/d', resumeData(exePath), '/f'],
  };
}

export function disarmResumeCommand(): Command {
  return { file: 'reg.exe', args: ['delete', RESUME_KEY, '/v', RESUME_VALUE, '/f'] };
}

export function isResumeStart(argv: readonly string[]): boolean {
  return argv.includes(RESUME_FLAG);
}
