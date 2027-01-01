import { describe, expect, it } from 'vitest';
import { ChatRelay } from '../src/chat/relay.ts';

/** One drain per CEO conversation at a time; a drain asked for while one runs is not lost, it looks once more. */
describe('ChatRelay.drainThread', () => {
  const relayWith = (once: (threadId: string) => Promise<void>) => {
    const relay = new ChatRelay({} as any);
    (relay as any).drainThreadOnce = once;
    return relay;
  };

  it('a drain asked for during a running one makes it look once more', async () => {
    let calls = 0;
    let release!: () => void;
    const relay = relayWith(async () => {
      calls++;
      if (calls === 1) await new Promise<void>((r) => (release = r));
    });
    const first = relay.drainThread('t1');
    await Promise.resolve();
    // the home changed while the first drain was reading the old one
    await relay.drainThread('t1');
    await relay.drainThread('t1');
    expect(calls).toBe(1);
    release();
    await first;
    expect(calls).toBe(2);
  });

  it('a drain with nothing asked meanwhile runs once', async () => {
    let calls = 0;
    const relay = relayWith(async () => {
      calls++;
    });
    await relay.drainThread('t1');
    expect(calls).toBe(1);
    await relay.drainThread('t1');
    expect(calls).toBe(2);
  });

  it('other conversations drain on their own', async () => {
    const seen: string[] = [];
    let release!: () => void;
    const relay = relayWith(async (id) => {
      seen.push(id);
      if (id === 'a') await new Promise<void>((r) => (release = r));
    });
    const a = relay.drainThread('a');
    await Promise.resolve();
    await relay.drainThread('b');
    expect(seen).toEqual(['a', 'b']);
    release();
    await a;
    expect(seen).toEqual(['a', 'b']);
  });
});
