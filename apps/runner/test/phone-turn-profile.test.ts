import { describe, expect, it } from 'vitest';
import { selectChatProfile } from '../src/ceo/profile.ts';

/**
 * A message typed on the owner's phone reaches the runner as a CEO turn without `ceoMode`: it runs restricted, is not
 * reported as degraded, and leaves the turn the owner opened on the computer for the next message from the browser.
 */
describe('a CEO turn without ceoMode (a message from the phone)', () => {
  it('runs restricted and never takes the turn opened on the computer', () => {
    const agent = { roleKey: 'ceo', runtime: 'claude-code', model: 'opus' };
    let open = 1;
    const local = { fullPower: true, takeLocalTurn: () => open-- > 0 };
    expect(selectChatProfile({ agent }, local)).toEqual({ kind: 'restricted' });
    expect(open).toBe(1);
    // The next browser message (ceoMode owner) still finds the opened turn.
    expect(selectChatProfile({ ceoMode: 'owner', agent }, local)).toEqual({ kind: 'full', mode: 'owner' });
    expect(open).toBe(0);
  });
});
