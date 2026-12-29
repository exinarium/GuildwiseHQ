import { describe, expect, it } from 'vitest';
import { unlinkReasonText } from '../lib/unlinkReason.ts';

describe('unlinkReasonText', () => {
  it.each([
    ['uninstall', 'Left Guildwise when the Guildwise app was uninstalled'],
    ['owner', 'Unpaired by its owner'],
    ['admin', 'Unpaired by an administrator'],
    ['signed_required', 'Unpaired: it ran an unsigned or outdated Guildwise app'],
  ] as const)('%s', (by, text) => {
    expect(unlinkReasonText(by)).toBe(text);
  });
  it('says nothing for an active workstation or an unknown reason', () => {
    expect(unlinkReasonText(null)).toBeNull();
    expect(unlinkReasonText(undefined)).toBeNull();
  });
});
