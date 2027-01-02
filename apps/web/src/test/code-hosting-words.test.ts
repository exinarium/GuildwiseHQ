import { describe, expect, it } from 'vitest';
import {
  CODE_WORDS,
  codeOverviewLine,
  otherComputerLine,
  ownerCanSignIn,
} from '../components/settings/code-hosting-words.ts';

const COMMAND = /`|gh |git-connect|guildwise-runner/;

describe('code hosting words', () => {
  it('names the owner who can sign in, or the owner of this computer', () => {
    expect(ownerCanSignIn('Ben')).toBe('Ben can sign in on this computer.');
    expect(ownerCanSignIn('  ')).toBe('The owner of this computer can sign in.');
    expect(ownerCanSignIn('')).toBe('The owner of this computer can sign in.');
    expect(ownerCanSignIn(undefined)).toBe('The owner of this computer can sign in.');
    expect(ownerCanSignIn(null)).toBe('The owner of this computer can sign in.');
  });

  it('gives the overview line a plain sentence per state', () => {
    expect(codeOverviewLine('needs_you')).toBe('Not connected');
    expect(codeOverviewLine('failed')).toBe(CODE_WORDS.hostAttention);
    expect(codeOverviewLine('warning')).toBe(CODE_WORDS.hostAttention);
    expect(codeOverviewLine('waiting')).toBe(CODE_WORDS.hostUnreachable);
  });

  it("says on another member's computer who can sign in, never how", () => {
    expect(otherComputerLine('needs_you', 'Ben')).toBe('Not signed in. Ben can sign in on this computer.');
    expect(otherComputerLine('failed', 'Ben')).toBe('Needs attention. Ben can sign in on this computer.');
    expect(otherComputerLine('warning')).toBe('Needs attention. The owner of this computer can sign in.');
    expect(otherComputerLine('waiting', 'Ben')).toBe(CODE_WORDS.hostUnreachable);
    for (const state of ['needs_you', 'failed', 'warning', 'waiting'] as const)
      expect(otherComputerLine(state, 'Ben')).not.toMatch(/Connect/);
  });

  it('keeps every new sentence free of commands, and the own-row sentence unchanged', () => {
    const all = [
      CODE_WORDS.refused,
      CODE_WORDS.hostAttention,
      CODE_WORDS.hostUnreachable,
      ...(['needs_you', 'failed', 'warning', 'waiting'] as const).flatMap((s) => [
        codeOverviewLine(s),
        otherComputerLine(s, 'Ben'),
        otherComputerLine(s),
      ]),
    ];
    for (const s of all) expect(s).not.toMatch(COMMAND);
    expect(CODE_WORDS.notSignedIn).toBe('Not signed in. Click Connect to sign in here.');
    expect(CODE_WORDS.notSignedIn.startsWith(CODE_WORDS.notSignedInShort)).toBe(true);
  });
});
