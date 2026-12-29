import { describe, expect, it } from 'vitest';
import { UNINSTALL_WORDS as U } from '../components/workstations/uninstall-words.ts';

/** Since the uninstall tells Guildwise the computer leaves, retiring by hand is only for an offline computer or an older server. */
describe('the retire words of the uninstall panel', () => {
  it('say the computer leaves Guildwise by itself', () => {
    expect(U.retireBefore).toContain('leaves Guildwise by itself');
  });

  it('say retiring by hand is only needed when the computer was offline or the server is older', () => {
    expect(U.retireBefore).toMatch(
      /Retire it by hand only if the computer was offline or the server is older/,
    );
    expect(`${U.retireBefore} {name} ${U.retireAfter}`).toContain('on the Computers page');
  });

  it('never say the uninstall cannot tell Guildwise', () => {
    expect(`${U.retireBefore} ${U.retireAfter}`).not.toContain('cannot tell Guildwise');
  });
});
