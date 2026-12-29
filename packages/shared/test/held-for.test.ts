import { describe, expect, it } from 'vitest';
import { heldForText } from '../src/api/board.ts';

/** The board's wording of a card a reservation keeps for one agent who cannot start it now. */
describe('heldForText', () => {
  const base = { name: 'Jean', workingOn: null } as const;

  it('names the card a busy holder works on', () => {
    expect(
      heldForText(
        { ...base, state: 'busy', workingOn: { id: '0192f3a0-0000-7000-8000-000000000102', ref: 'GWP-832' } },
        '14:30',
      ),
    ).toBe('Waits for Jean, who works on GWP-832, until 14:30 at the latest.');
  });

  it('says "another card" when the card is not named (another project)', () => {
    expect(heldForText({ ...base, state: 'busy' }, '14:30')).toBe(
      'Waits for Jean, who works on another card, until 14:30 at the latest.',
    );
  });

  it('says an offline holder is offline', () => {
    expect(heldForText({ ...base, state: 'offline' }, '30 Dec 14:30 UTC')).toBe(
      'Waits for Jean, who is offline, until 30 Dec 14:30 UTC at the latest.',
    );
  });

  it('says why a holder cannot start it now', () => {
    expect(
      heldForText(
        { ...base, state: 'unavailable', detail: 'no computer with an eligible builder holds repo X.' },
        '14:30',
      ),
    ).toBe(
      'Waits for Jean until 14:30 at the latest. Jean cannot start it now: no computer with an eligible builder holds repo X.',
    );
  });
});
