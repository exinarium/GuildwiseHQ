import type { EventEmitter } from 'node:events';
import { makeEnvelope } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A minimal stand-in for `ws`: the client only uses events, send, ping, terminate, close and readyState. */
const fake = vi.hoisted(() => ({ instances: [] as unknown[] }));

vi.mock('ws', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeWs extends Emitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    sent: string[] = [];
    pings = 0;
    terminated = 0;
    constructor() {
      super();
      fake.instances.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    ping(): void {
      this.pings++;
    }
    terminate(): void {
      this.terminated++;
      this.shut(1006);
    }
    close(code = 1000): void {
      this.shut(code);
    }
    private shut(code: number): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', code, Buffer.from(''));
    }
  }
  return { default: FakeWs, WebSocket: FakeWs };
});

const { backoffDelay, RunnerClient } = await import('../src/connection/client.ts');

interface FakeSocket extends EventEmitter {
  readyState: number;
  sent: string[];
  pings: number;
  terminated: number;
}

const BACKOFF = { baseMs: 1000, capMs: 30_000, resetAfterMs: 60_000 };
const PERIOD = 15_000;
const flushImmediates = () => new Promise<void>((r) => setImmediate(r));
const frame = (type: string, payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(makeEnvelope(type as never, payload as never)));

function setup() {
  const lines: string[] = [];
  const rec = (l: string) => lines.push(l);
  const outbox = { add: () => true, ack: () => {}, list: () => [], count: () => 0 };
  const client = new RunnerClient({
    url: 'ws://127.0.0.1:1/api/runner/ws',
    token: 't',
    outbox: outbox as never,
    buildHello: async () => ({}),
    buildHeartbeat: () => ({}),
    log: { info: rec, warn: rec, error: rec },
    backoff: BACKOFF,
    random: () => 0.5,
  });
  const messages: { type: string }[] = [];
  client.on('message', (m) => messages.push(m));
  const disconnected: number[] = [];
  client.on('disconnected', (c) => disconnected.push(c));
  const socket = (i: number) => fake.instances[i] as FakeSocket;
  const ready = async () => {
    client.start();
    const ws = socket(fake.instances.length - 1);
    ws.readyState = 1;
    ws.emit('open');
    await vi.advanceTimersByTimeAsync(0);
    ws.emit(
      'message',
      frame('welcome', {
        workstationId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
        serverTime: new Date().toISOString(),
        heartbeatSec: 15,
        limits: { maxConcurrentShifts: 4 },
      }),
    );
    expect(client.isReady).toBe(true);
    return ws;
  };
  /** The runner's event loop is blocked for `ms`: the clock jumps, then the overdue liveness tick runs. */
  const block = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    vi.advanceTimersByTime(PERIOD);
  };
  return { client, lines, messages, disconnected, socket, ready, block };
}

describe('liveness check when the runner itself was busy', () => {
  beforeEach(() => {
    fake.instances.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a block longer than the window while the server keeps sending: no drop, the queued frames are processed', async () => {
    const t = setup();
    const ws = await t.ready();
    const pingsBefore = ws.pings;
    t.block(60_000);
    // what the server sent during the block is read after the overdue timers ran
    ws.emit('ping');
    ws.emit('message', frame('chat.cancel', { chatId: 'c1' }));
    await flushImmediates();
    expect(ws.pings).toBeGreaterThan(pingsBefore);
    vi.advanceTimersByTime(PERIOD);
    await flushImmediates();
    ws.emit('ping');
    vi.advanceTimersByTime(30_000);
    await flushImmediates();
    expect(ws.terminated).toBe(0);
    expect(t.client.isReady).toBe(true);
    expect(t.disconnected).toEqual([]);
    expect(t.messages.map((m) => m.type)).toEqual(['chat.cancel']);
    await t.client.stop();
  });

  it('logs that the runner was busy for N ms, and does not say it drops the connection', async () => {
    const t = setup();
    const ws = await t.ready();
    t.block(60_000);
    ws.emit('pong');
    await flushImmediates();
    vi.advanceTimersByTime(PERIOD);
    await flushImmediates();
    const busy = t.lines.filter((l) => /the runner was busy for \d+ ms/.test(l));
    expect(busy).toHaveLength(1);
    expect(busy[0]).toMatch(/the runner was busy for 6\d{4} ms/);
    expect(t.lines.some((l) => l.includes('dropping the connection'))).toBe(false);
    await t.client.stop();
  });

  it('busy, then the server does not answer the probe: dropped one check period after the block', async () => {
    const t = setup();
    const ws = await t.ready();
    t.block(60_000);
    await flushImmediates();
    expect(ws.terminated).toBe(0);
    vi.advanceTimersByTime(PERIOD);
    await flushImmediates();
    expect(ws.terminated).toBe(1);
    expect(t.disconnected).toHaveLength(1);
    expect(t.lines).toContainEqual(
      expect.stringMatching(
        /nothing received from the server for 15\d{3} ms after the runner was busy; dropping/,
      ),
    );
    await t.client.stop();
  });

  it('a silent server with a free event loop is dropped after 45 s and reconnects with the existing backoff', async () => {
    const t = setup();
    const ws = await t.ready();
    vi.advanceTimersByTime(30_000);
    await flushImmediates();
    expect(ws.terminated).toBe(0);
    vi.advanceTimersByTime(PERIOD);
    await flushImmediates();
    expect(ws.terminated).toBe(1);
    expect(t.lines).toContain('nothing received from the server for 45000 ms; dropping the connection');
    expect(t.lines.some((l) => l.includes('busy'))).toBe(false);
    const delay = backoffDelay(0, BACKOFF, () => 0.5);
    expect(t.lines).toContain(`disconnected (code 1006); reconnecting in ${delay} ms`);
    expect(fake.instances).toHaveLength(1);
    vi.advanceTimersByTime(delay);
    expect(fake.instances).toHaveLength(2);
    await t.client.stop();
  });

  it('a frame read before the decision (already waiting in the socket at the deadline) keeps the connection', async () => {
    const t = setup();
    const ws = await t.ready();
    vi.advanceTimersByTime(45_000);
    // the tick ran first; the poll phase reads the pong before the deferred decision
    ws.emit('pong');
    await flushImmediates();
    expect(ws.terminated).toBe(0);
    expect(t.client.isReady).toBe(true);
    expect(t.lines.some((l) => l.includes('dropping the connection'))).toBe(false);
    await t.client.stop();
  });

  it('a pending decision does nothing once the client was stopped', async () => {
    const t = setup();
    const ws = await t.ready();
    vi.advanceTimersByTime(45_000);
    await t.client.stop();
    const terminatedByStop = ws.terminated;
    await flushImmediates();
    expect(ws.terminated).toBe(terminatedByStop);
    expect(t.lines.some((l) => l.includes('dropping the connection'))).toBe(false);
  });
});

describe('welcome timer when the runner itself was busy', () => {
  const WELCOME_MS = 30_000;
  const delay0 = backoffDelay(0, BACKOFF, () => 0.5);

  beforeEach(() => {
    fake.instances.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const open = async (t: ReturnType<typeof setup>, started = false) => {
    if (!started) t.client.start();
    const ws = t.socket(fake.instances.length - 1);
    ws.readyState = 1;
    ws.emit('open');
    await vi.advanceTimersByTimeAsync(0);
    return ws;
  };
  const welcome = (ws: FakeSocket) =>
    ws.emit(
      'message',
      frame('welcome', {
        workstationId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
        serverTime: new Date().toISOString(),
        heartbeatSec: 15,
        limits: { maxConcurrentShifts: 4 },
      }),
    );
  const blockPastWelcome = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    vi.advanceTimersByTime(WELCOME_MS);
  };
  const dropLine = (t: ReturnType<typeof setup>) =>
    t.lines.some((l) => l.includes('no welcome from the server'));
  const busyLines = (t: ReturnType<typeof setup>) =>
    t.lines.filter((l) => /the runner was busy for \d+ ms/.test(l));

  it('W1: blocked past the limit while the welcome waits: the connection stays open and ready', async () => {
    const t = setup();
    const ws = await open(t);
    blockPastWelcome(60_000);
    welcome(ws);
    await flushImmediates();
    expect(ws.terminated).toBe(0);
    expect(t.client.isReady).toBe(true);
    expect(dropLine(t)).toBe(false);
    expect(busyLines(t)).toHaveLength(1);
    expect(busyLines(t)[0]).toMatch(/busy for 6\d{4} ms/);
    await t.client.stop();
  });

  it('W2: a server that never welcomes is dropped one turn after 30 s and the client reconnects with backoff', async () => {
    const t = setup();
    const ws = await open(t);
    vi.advanceTimersByTime(WELCOME_MS - 1);
    await flushImmediates();
    expect(ws.terminated).toBe(0);
    vi.advanceTimersByTime(1);
    await flushImmediates();
    expect(ws.terminated).toBe(1);
    expect(dropLine(t)).toBe(true);
    expect(busyLines(t)).toHaveLength(0);
    expect(t.lines.some((l) => l.includes(`retrying in ${delay0} ms`))).toBe(true);
    vi.advanceTimersByTime(delay0);
    expect(fake.instances).toHaveLength(2);
    await t.client.stop();
  });

  it('W3: a silent server is still dropped after a block, one turn later', async () => {
    const t = setup();
    const ws = await open(t);
    blockPastWelcome(60_000);
    await flushImmediates();
    expect(ws.terminated).toBe(1);
    expect(dropLine(t)).toBe(true);
    vi.advanceTimersByTime(delay0);
    expect(fake.instances).toHaveLength(2);
    await t.client.stop();
  });

  it('W4: a deferred decision of an earlier attempt does not close the next connection', async () => {
    const t = setup();
    const a = await open(t);
    blockPastWelcome(60_000); // A's decision is now deferred
    a.emit('close', 1006, Buffer.from(''));
    vi.advanceTimersByTime(delay0);
    expect(fake.instances).toHaveLength(2);
    const b = await open(t, true);
    await flushImmediates();
    expect(a.terminated).toBe(0);
    expect(b.terminated).toBe(0);
    welcome(b);
    expect(t.client.isReady).toBe(true);
    await t.client.stop();
  });

  it("W4b: the old attempt's deadline passing late leaves the welcomed connection open", async () => {
    const t = setup();
    const a = await open(t);
    vi.advanceTimersByTime(10_000);
    a.emit('close', 1006, Buffer.from(''));
    vi.advanceTimersByTime(delay0);
    const b = await open(t, true);
    welcome(b);
    vi.advanceTimersByTime(WELCOME_MS);
    await flushImmediates();
    expect(b.terminated).toBe(0);
    expect(t.client.isReady).toBe(true);
    await t.client.stop();
  });

  it('W5: stop() cancels a pending decision', async () => {
    const t = setup();
    const ws = await open(t);
    blockPastWelcome(60_000);
    await t.client.stop();
    const terminated = ws.terminated;
    await flushImmediates();
    expect(ws.terminated).toBe(terminated);
    expect(dropLine(t)).toBe(false);
  });

  it('W6: a welcome in time is ready and the timer stays quiet', async () => {
    const t = setup();
    const ws = await open(t);
    welcome(ws);
    vi.advanceTimersByTime(WELCOME_MS + 1);
    await flushImmediates();
    expect(t.client.isReady).toBe(true);
    expect(ws.terminated).toBe(0);
    expect(dropLine(t)).toBe(false);
    expect(busyLines(t)).toHaveLength(0);
    await t.client.stop();
  });
});
