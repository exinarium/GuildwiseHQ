import { describe, expect, it, vi } from 'vitest';
import { RestartAfterReply, type RestartDeps } from '../src/restart-after-reply.ts';

function setup(over: { maxWaitMs?: number } = {}) {
  let t = 0;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const state = { acked: false, idle: true, restarts: 0 };
  const r = new RestartAfterReply({
    replyAcked: () => state.acked,
    isIdle: () => state.idle,
    restart: () => {
      state.restarts++;
    },
    now: () => t,
    later: (fn, ms) => timers.push({ at: t + ms, fn }),
    pollMs: 1000,
    ...over,
  });
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.splice(timers.indexOf(next), 1);
      t = next.at;
      next.fn();
    }
    t = end;
  };
  return { r, state, advance };
}

describe('restart after the reply', () => {
  it('does nothing before the turn finished, and waits for the server to acknowledge the reply', () => {
    const { r, state, advance } = setup();
    r.request('chat-1', 'new tools');
    advance(5000);
    expect(state.restarts).toBe(0);
    r.turnFinished('chat-1', 'frame-1');
    advance(3000);
    expect(state.restarts).toBe(0); // not acked yet
    state.acked = true;
    advance(1500);
    expect(state.restarts).toBe(1);
    advance(10_000);
    expect(state.restarts).toBe(1); // once
  });

  it('waits for an idle runner too', () => {
    const { r, state, advance } = setup();
    state.acked = true;
    state.idle = false;
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    advance(30_000);
    expect(state.restarts).toBe(0);
    state.idle = true;
    advance(2000);
    expect(state.restarts).toBe(1);
  });

  it('restarts anyway after the longest wait', () => {
    const { r, state, advance } = setup({ maxWaitMs: 10 * 60_000 });
    state.idle = false;
    r.request('chat-1');
    r.turnFinished('chat-1');
    advance(9 * 60_000);
    expect(state.restarts).toBe(0);
    advance(2 * 60_000);
    expect(state.restarts).toBe(1);
  });

  it('only the turn that asked arms it', () => {
    const { r, state, advance } = setup();
    state.acked = true;
    r.request('chat-1');
    r.turnFinished('chat-2');
    advance(5000);
    expect(state.restarts).toBe(0);
    r.turnFinished('chat-1');
    advance(1000);
    expect(state.restarts).toBe(1);
  });
});

describe('restart after the reply: stop and failures', () => {
  function setupWith(over: Partial<RestartDeps> = {}) {
    let t = 0;
    const timers: Array<{ at: number; fn: () => void }> = [];
    const state = { acked: false as boolean | 'unknown', idle: true, restarts: 0, checks: 0 };
    const warnings: string[] = [];
    const infos: string[] = [];
    const r = new RestartAfterReply({
      replyAcked: () => {
        state.checks++;
        return state.acked;
      },
      isIdle: () => state.idle,
      restart: () => {
        state.restarts++;
      },
      now: () => t,
      later: (fn, ms) => timers.push({ at: t + ms, fn }),
      pollMs: 1000,
      maxWaitMs: 10 * 60_000,
      log: { info: (m) => infos.push(m), warn: (m) => warnings.push(m) },
      ...over,
    });
    const advance = (ms: number) => {
      const end = t + ms;
      for (;;) {
        const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.splice(timers.indexOf(next), 1);
        t = next.at;
        next.fn();
      }
      t = end;
    };
    return { r, state, advance, timers, warnings, infos };
  }

  it('stop() ends a wait that is already polling: no further check and no restart, past the longest wait', () => {
    const { r, state, advance } = setupWith();
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    advance(3000);
    const checks = state.checks;
    expect(checks).toBeGreaterThan(0);
    r.stop();
    state.acked = true;
    advance(15 * 60_000);
    expect(state.restarts).toBe(0);
    expect(state.checks).toBe(checks);
  });

  it('stop() before the first poll ran: the queued tick does nothing', () => {
    const { r, state, advance } = setupWith();
    state.acked = true;
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    r.stop();
    advance(15 * 60_000);
    expect(state.restarts).toBe(0);
    expect(state.checks).toBe(0);
  });

  it('request() and turnFinished() after stop() schedule nothing', () => {
    const { r, state, advance, timers } = setupWith();
    state.acked = true;
    r.stop();
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    expect(r.requested).toBeNull();
    expect(timers).toHaveLength(0);
    advance(15 * 60_000);
    expect(state.restarts).toBe(0);
  });

  it('stop() is idempotent', () => {
    const { r } = setupWith();
    r.stop();
    expect(() => r.stop()).not.toThrow();
  });

  it('with the real timer, stop() clears the pending poll', () => {
    vi.useFakeTimers();
    try {
      let restarts = 0;
      const r = new RestartAfterReply({
        replyAcked: () => false,
        isIdle: () => true,
        restart: () => {
          restarts++;
        },
        pollMs: 1000,
      });
      r.request('chat-1');
      r.turnFinished('chat-1', 'f');
      vi.advanceTimersByTime(2500);
      expect(vi.getTimerCount()).toBe(1);
      r.stop();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(15 * 60_000);
      expect(restarts).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unreadable outbox is not an acknowledgement: waits to the limit, one warning however many polls', () => {
    const { r, state, advance, warnings } = setupWith();
    state.acked = 'unknown';
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    advance(9 * 60_000);
    expect(state.restarts).toBe(0);
    expect(state.checks).toBeGreaterThan(500);
    expect(warnings.filter((w) => w.includes('cannot read the outbox folder'))).toHaveLength(1);
    advance(2 * 60_000);
    expect(state.restarts).toBe(1);
    expect(warnings.filter((w) => w.includes('cannot read the outbox folder'))).toHaveLength(1);
  });

  it('an unreadable outbox that becomes readable again: restarts once the reply is acknowledged', () => {
    const { r, state, advance } = setupWith();
    state.acked = 'unknown';
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    advance(5000);
    expect(state.restarts).toBe(0);
    state.acked = true;
    advance(1500);
    expect(state.restarts).toBe(1);
  });

  it('a check that throws never escapes the poll: one warning, and the forced restart still comes once at the limit', () => {
    const { r, state, advance, warnings } = setupWith({
      replyAcked: () => {
        state.checks++;
        throw new Error('ENOENT: no such file or directory, scandir outbox');
      },
    });
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    expect(() => advance(9 * 60_000)).not.toThrow();
    expect(state.restarts).toBe(0);
    expect(warnings.filter((w) => w.includes('restart-after-reply check failed'))).toHaveLength(1);
    expect(() => advance(2 * 60_000)).not.toThrow();
    expect(state.restarts).toBe(1);
    advance(10 * 60_000);
    expect(state.restarts).toBe(1);
  });

  it('an isIdle that throws never escapes the poll', () => {
    const { r, state, advance, warnings } = setupWith({
      isIdle: () => {
        throw new Error('boom');
      },
    });
    state.acked = true;
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    expect(() => advance(11 * 60_000)).not.toThrow();
    expect(state.restarts).toBe(1);
    expect(warnings.filter((w) => w.includes('check failed: boom'))).toHaveLength(1);
  });

  it('a restart that throws is caught, logged and not tried again', () => {
    let calls = 0;
    const { r, state, advance, warnings } = setupWith({
      restart: () => {
        calls++;
        throw new Error('cannot restart');
      },
    });
    state.acked = true;
    r.request('chat-1');
    r.turnFinished('chat-1', 'f');
    expect(() => advance(15 * 60_000)).not.toThrow();
    expect(calls).toBe(1);
    expect(warnings.some((w) => w.includes('cannot restart'))).toBe(true);
  });

  it('with the real timer, a throwing check does not surface as an uncaught exception', () => {
    vi.useFakeTimers();
    try {
      let restarts = 0;
      const r = new RestartAfterReply({
        replyAcked: () => {
          throw new Error('boom');
        },
        isIdle: () => true,
        restart: () => {
          restarts++;
        },
        pollMs: 1000,
        maxWaitMs: 10_000,
      });
      r.request('chat-1');
      r.turnFinished('chat-1', 'f');
      expect(() => vi.advanceTimersByTime(20_000)).not.toThrow();
      expect(restarts).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
