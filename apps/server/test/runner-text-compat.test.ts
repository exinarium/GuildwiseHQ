import { TURN_DROPPED, TURN_DROPPED_BEFORE } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { waitsQuietly } from '../src/commands/test-environments.ts';
import { isTransientTurnError } from '../src/sessions/turns.ts';

// Texts the server compares: the new words, and the old words an older Guildwise app still sends.
describe('texts the server compares accept the old and the new words', () => {
  it('a dropped chat turn is retried, from a new and from an older Guildwise app', () => {
    for (const error of [
      `${TURN_DROPPED.offline}: the connection to the server dropped`,
      TURN_DROPPED.offline,
      TURN_DROPPED.stopped,
      'workstation offline: the connection to the server dropped',
      'workstation offline',
      'runner stopped',
    ])
      expect(isTransientTurnError(error), error).toBe(true);
    expect(TURN_DROPPED_BEFORE).toEqual({ offline: 'workstation offline', stopped: 'runner stopped' });
  });

  it('any other turn error is not retried', () => {
    for (const error of [
      'agent failed',
      'the claude process exited with code 1',
      'the Guildwise app stopped early',
    ])
      expect(isTransientTurnError(error), error).toBe(false);
  });

  it('a test start without a computer yet waits quietly (also in the older words)', () => {
    for (const skip of [
      'the card has no computer yet',
      'the card has no workstation yet',
      'its computer is offline',
      'the card has no worktree yet',
    ])
      expect(waitsQuietly(skip), skip).toBe(true);
    expect(waitsQuietly('the project has no test recipe')).toBe(false);
  });
});
