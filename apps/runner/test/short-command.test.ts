import { describe, expect, it } from 'vitest';
import {
  SHORT_COMMAND_DIR,
  SHORT_COMMAND_MARKER_RE,
  type ShortCommandDeps,
  shortCommandInPlace,
  shortCommandName,
  shortCommandPath,
} from '../src/setup/short-command.ts';
import { admin } from './admin/fake-system.ts';

/*
 * The runner's own check of its short command (/usr/local/bin/<runner user>, placed by `guildwise-admin command install`):
 * read-only, no new rights. The texts that show the short form rely on it.
 */

const UAT = 'guildwise-runner-uat';
const ours = (user: string) =>
  admin.shortCommandText(user, `/home/${user}/.local/bin/guildwise-runner`) as string;

function deps(
  file: { text?: string; uid?: number; mode?: number; isFile?: boolean } | null,
  over: Partial<ShortCommandDeps> = {},
): Partial<ShortCommandDeps> {
  return {
    platform: 'linux',
    wsl: false,
    lstat: () => {
      if (!file) return undefined;
      return { isFile: () => file.isFile ?? true, uid: file.uid ?? 0, mode: 0o100000 | (file.mode ?? 0o755) };
    },
    readFile: () => file?.text ?? '',
    ...over,
  };
}

describe('shortCommandName / shortCommandPath', () => {
  it('is the runner user name in /usr/local/bin, for the dedicated users only', () => {
    expect(shortCommandName('guildwise-runner')).toBe('guildwise-runner');
    expect(shortCommandName(UAT)).toBe(UAT);
    expect(shortCommandPath(UAT)).toBe(`${SHORT_COMMAND_DIR}/${UAT}`);
    expect(shortCommandPath('guildwise-runner')).toBe('/usr/local/bin/guildwise-runner');
    for (const person of ['alice', 'root', 'guildwise-runner-', 'guildwise-runner-Bad'])
      expect(shortCommandName(person), person).toBeNull();
  });
});

describe('shortCommandInPlace', () => {
  it("is true for guildwise-admin's command: root-owned, 0755, marker naming this user", () => {
    expect(shortCommandInPlace(UAT, deps({ text: ours(UAT) }))).toBe(true);
    expect(shortCommandInPlace('guildwise-runner', deps({ text: ours('guildwise-runner') }))).toBe(true);
    expect(shortCommandInPlace(UAT, deps({ text: ours(UAT) }, { platform: 'darwin' }))).toBe(true);
  });

  it('looks only at its own path', () => {
    const seen: string[] = [];
    const d = deps({ text: ours(UAT) });
    const lstat = d.lstat as NonNullable<ShortCommandDeps['lstat']>;
    shortCommandInPlace(UAT, { ...d, lstat: (p) => (seen.push(p), lstat(p)) });
    expect(seen).toEqual(['/usr/local/bin/guildwise-runner-uat']);
  });

  it.each([
    ['missing', null],
    ["another runner's marker", { text: ours('guildwise-runner') }],
    ['no marker', { text: '#!/bin/sh\necho hi\n' }],
    ['a link or a folder', { text: ours(UAT), isFile: false }],
    ['a non-root owner', { text: ours(UAT), uid: 990 }],
    ['group write', { text: ours(UAT), mode: 0o775 }],
    ['other write', { text: ours(UAT), mode: 0o757 }],
  ])('is false for %s', (_what, file) => {
    expect(shortCommandInPlace(UAT, deps(file))).toBe(false);
  });

  it('is false on Windows, inside WSL and for a person', () => {
    expect(shortCommandInPlace(UAT, deps({ text: ours(UAT) }, { platform: 'win32' }))).toBe(false);
    expect(shortCommandInPlace(UAT, deps({ text: ours(UAT) }, { wsl: true }))).toBe(false);
    expect(shortCommandInPlace('alice', deps({ text: ours('alice') }))).toBe(false);
  });

  it('is false when the file cannot be read', () => {
    const d = deps(
      { text: ours(UAT) },
      {
        readFile: () => {
          throw new Error('EACCES');
        },
      },
    );
    expect(shortCommandInPlace(UAT, d)).toBe(false);
  });
});

describe('one marker for the admin tool and the runner', () => {
  it('uses the same rule in guildwise-admin and the runner', () => {
    expect(SHORT_COMMAND_MARKER_RE.source).toBe(admin.SHORT_COMMAND_MARKER_RE.source);
    expect(SHORT_COMMAND_MARKER_RE.flags).toBe(admin.SHORT_COMMAND_MARKER_RE.flags);
    expect(SHORT_COMMAND_DIR).toBe(admin.SHORT_COMMAND_DIR);
  });
});
