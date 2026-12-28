import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { type SkipKeyInput, terminalSkipWatch } from '../src/setup/skip-key.ts';

/** A fake TTY: records raw mode and whether it reads. */
function fakeTty(isTTY = true) {
  const em = new EventEmitter();
  const raw: boolean[] = [];
  let reading = false;
  const input: SkipKeyInput & { type(s: string): void } = {
    isTTY,
    setRawMode: (on: boolean) => raw.push(on),
    on: (e, l) => em.on(e, l),
    off: (e, l) => em.off(e, l),
    resume: () => {
      reading = true;
    },
    pause: () => {
      reading = false;
    },
    type: (s: string) => em.emit('data', Buffer.from(s)),
  };
  return { input, raw, reading: () => reading, listeners: () => em.listenerCount('data') };
}

const settled = async (p: Promise<void>) => {
  let done = false;
  void p.then(() => {
    done = true;
  });
  await new Promise((r) => setTimeout(r, 0));
  return done;
};

describe('the skip key (S) while a sign-in waits', () => {
  it('S (either case) resolves pressed, turns raw mode off and stops reading', async () => {
    for (const key of ['s', 'S']) {
      const t = fakeTty();
      const w = terminalSkipWatch(t.input, () => {});
      expect(t.raw).toEqual([true]);
      expect(t.reading()).toBe(true);
      t.input.type(key);
      expect(await settled(w.pressed)).toBe(true);
      expect(t.raw).toEqual([true, false]);
      expect(t.reading()).toBe(false);
      expect(t.listeners()).toBe(0);
    }
  });

  it('other keys are ignored', async () => {
    const t = fakeTty();
    const w = terminalSkipWatch(t.input, () => {});
    t.input.type('x\r');
    expect(await settled(w.pressed)).toBe(false);
    w.stop();
  });

  it('Ctrl+C turns raw mode off and exits with 130 (it still stops the install)', async () => {
    const t = fakeTty();
    const exits: number[] = [];
    const w = terminalSkipWatch(t.input, (c) => exits.push(c));
    t.input.type('\x03');
    expect(exits).toEqual([130]);
    expect(t.raw).toEqual([true, false]);
    expect(await settled(w.pressed)).toBe(false);
  });

  it('stop() gives the terminal back (raw mode off, no listener); a second stop does nothing', () => {
    const t = fakeTty();
    const w = terminalSkipWatch(t.input, () => {});
    w.stop();
    w.stop();
    expect(t.raw).toEqual([true, false]);
    expect(t.listeners()).toBe(0);
    expect(t.reading()).toBe(false);
  });

  it('no terminal: never pressed and nothing touched', async () => {
    const t = fakeTty(false);
    const w = terminalSkipWatch(t.input, () => {});
    expect(t.raw).toEqual([]);
    expect(await settled(w.pressed)).toBe(false);
    w.stop();
  });
});
