import { describe, expect, it } from 'vitest';
import { PAIR_CODE_RE, pairCodeFrom } from '../src/security/local-steps.ts';

/** The same table as the installer's `pair_code_from` (apps/server/test/installer-pair-browser.test.ts). */
const PAIR_CODE_CASES: ReadonlyArray<[string, string | null]> = [
  ['K7M2-Q9', 'K7M2-Q9'],
  ['k7m2-q9', 'K7M2-Q9'],
  ['   K7M2-Q9  ', 'K7M2-Q9'],
  ['"K7M2-Q9"', 'K7M2-Q9'],
  ["'k7m2-q9'", 'K7M2-Q9'],
  ['guildwise-runner approvals pair K7M2-Q9', 'K7M2-Q9'],
  [
    'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner approvals pair K7M2-Q9',
    'K7M2-Q9',
  ],
  ['wsl -d Guildwise -u guildwise-runner -- guildwise-runner approvals pair K7M2-Q9', 'K7M2-Q9'],
  ['; rm -rf ~', null],
  ['*', null],
  ['', null],
  ['K7M2-Q0', null],
  ['K7M2Q9', null],
];

describe('pairCodeFrom: the code in a typed code or a pasted command', () => {
  it.each(PAIR_CODE_CASES)('%j -> %j', (input, want) => {
    expect(pairCodeFrom(input)).toBe(want);
  });

  it('what it returns is always a whole code', () => {
    for (const [input] of PAIR_CODE_CASES) {
      const c = pairCodeFrom(input);
      if (c !== null) expect(PAIR_CODE_RE.test(c)).toBe(true);
    }
  });
});
