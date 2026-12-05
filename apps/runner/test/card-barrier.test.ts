import { describe, expect, it } from 'vitest';
import { CardBarrier } from '../src/shifts/card-barrier.ts';

describe('CardBarrier', () => {
  it('a new shift waits until the holder of its card releases', async () => {
    const b = new CardBarrier();
    const release = b.hold('p:GWP-1', 'build');
    let done: string | undefined;
    const wait = b.waitOthers('p:GWP-1', 'review', 5_000).then((r) => {
      done = r;
      return r;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBeUndefined();
    release();
    expect(await wait).toBe('clear');
    expect(b.holders('p:GWP-1')).toEqual([]);
  });

  it('ignores the caller own hold and other cards', async () => {
    const b = new CardBarrier();
    b.hold('p:GWP-1', 'build');
    b.hold('p:GWP-2', 'other');
    expect(await b.waitOthers('p:GWP-1', 'build', 1_000)).toBe('clear');
    expect(await b.waitOthers('p:GWP-3', 'x', 1_000)).toBe('clear');
  });

  it('times out when the holder never releases', async () => {
    const b = new CardBarrier();
    b.hold('p:GWP-1', 'build');
    expect(await b.waitOthers('p:GWP-1', 'review', 40)).toBe('timeout');
  });

  it('waits for every holder; a release is idempotent', async () => {
    const b = new CardBarrier();
    const r1 = b.hold('k', 'a');
    const r2 = b.hold('k', 'b');
    r1();
    r1();
    expect(b.holders('k', 'c')).toEqual(['b']);
    expect(await b.waitOthers('k', 'c', 30)).toBe('timeout');
    r2();
    expect(await b.waitOthers('k', 'c', 1_000)).toBe('clear');
  });
});
