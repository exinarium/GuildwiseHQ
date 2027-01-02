import { describe, expect, it } from 'vitest';
import { spawnSession } from '../src/adapters/process-session.ts';
import { noteCommittingShift, otherWriterLiveSince } from '../src/shifts/supervisor.ts';

const spec = (extra: object) => ({
  bin: process.execPath,
  args: ['-e', ''],
  cwd: process.cwd(),
  env: {},
  parseLine: () => [],
  usage: () => ({ inputTokens: 0, outputTokens: 0 }) as never,
  ...extra,
});

describe('otherWriterLiveSince', () => {
  it('is true when the start lies before this runner process', () => {
    expect(otherWriterLiveSince(1000, 'me', '/clone-a', 5000)).toBe(true);
  });
  it('is false without another window on the clone', () => {
    expect(otherWriterLiveSince(10_000, 'me', '/clone-none', 5000)).toBe(false);
  });
  it('is true for another shift window on the same clone, false for its own and for another clone', () => {
    noteCommittingShift('other-shift', 'b/other', false, 10_000, '/clone-x');
    expect(otherWriterLiveSince(10_000, 'me', '/clone-x', 5000)).toBe(true);
    expect(otherWriterLiveSince(10_000, 'other-shift', '/clone-x', 5000)).toBe(false);
    expect(otherWriterLiveSince(10_000, 'me', '/clone-y', 5000)).toBe(false);
  });
});

describe('RuntimeSession.otherBranchesFenced', () => {
  it('is carried by a session launched in the harness box and absent otherwise', async () => {
    const boxed = spawnSession(spec({ otherBranchesFenced: true }));
    const plain = spawnSession(spec({}));
    expect(boxed.otherBranchesFenced).toBe(true);
    expect(plain.otherBranchesFenced).toBeUndefined();
    await Promise.all([boxed.stop('test'), plain.stop('test')]);
  });
});
