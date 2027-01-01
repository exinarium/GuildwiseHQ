import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BoxWriteCheck, WRITE_CHECK_RETRY_MS, WriteCheckQueue } from '../src/sandbox/box-write-check.ts';
import {
  devopsLeakMessage,
  probeKey,
  WriteProbeCache,
  type WriteProbeResult,
} from '../src/sandbox/write-probe.ts';
import { RUNNER_VERSION } from '../src/version.ts';

const AT = '2027-01-02T00:00:00.000Z';
const contained: WriteProbeResult = { state: 'contained', checkedAt: AT };
const leaked = (version: string): WriteProbeResult => ({
  state: 'leaked',
  wrote: ['/var/tmp'],
  runtime: 'Codex',
  version,
  mode: 'writable',
  checkedAt: AT,
});
const failed: WriteProbeResult = { state: 'failed', reason: 'the box could not start', checkedAt: AT };

function setup(results: Record<string, WriteProbeResult | Error> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bwc-'));
  const queue = new WriteCheckQueue();
  const calls: string[] = [];
  const logs: string[] = [];
  const timers: Array<{ ms: number; fn: () => void }> = [];
  let now = 1_000;
  const check = new BoxWriteCheck({
    runtime: 'codex',
    label: 'Codex',
    root,
    queue,
    probe: async (v) => {
      calls.push(v);
      const r = results[v] ?? contained;
      if (r instanceof Error) throw r;
      return r;
    },
    now: () => now,
    log: (l) => logs.push(l),
    setTimer: (ms, fn) => {
      timers.push({ ms, fn });
      return () => {};
    },
  });
  return {
    root,
    queue,
    check,
    calls,
    logs,
    timers,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const key = (v: string, runtime = 'codex', mode = 'agent-box') =>
  probeKey({ runtime, cliVersion: v, runnerVersion: RUNNER_VERSION, mode });

describe('BoxWriteCheck', () => {
  it('queues nothing before the queue opens; then runs and stores the result per runtime, CLI and app version', async () => {
    const w = setup();
    w.check.note('1.0.0');
    await new Promise((r) => setTimeout(r, 10));
    expect(w.calls).toEqual([]);
    w.queue.open();
    await w.check.idle(1000);
    expect(w.calls).toEqual(['1.0.0']);
    expect(new WriteProbeCache(w.root).get(key('1.0.0'))?.state).toBe('contained');
    expect(w.check.problem()).toBeNull();
  });

  it('a stored result applies at once with no check; the same version never runs again, a new one does', async () => {
    const w = setup({ '2.0.0': leaked('2.0.0') });
    new WriteProbeCache(w.root).set(key('1.0.0'), contained);
    w.queue.open();
    w.check.note('1.0.0');
    w.check.note('1.0.0');
    await w.check.idle(1000);
    expect(w.calls).toEqual([]);
    w.check.note('2.0.0');
    await w.check.idle(1000);
    w.check.note('2.0.0');
    await w.check.idle(1000);
    expect(w.calls).toEqual(['2.0.0']);
    expect(w.check.problem()).toMatch(/Codex 2\.0\.0.*\/var\/tmp/);
  });

  it('a finding is kept across a restart: a new check object reads it before any box starts', () => {
    const w = setup();
    new WriteProbeCache(w.root).set(key('3.0.0'), leaked('3.0.0'));
    const changes: number[] = [];
    w.queue.onChange(() => changes.push(1));
    w.check.note('3.0.0');
    expect(w.check.problem()).toMatch(/Shell commands of Codex 3\.0\.0 could write/);
    expect(w.calls).toEqual([]);
    expect(changes).toHaveLength(1);
    expect(w.logs.join('\n')).toMatch(/WARN private space: Shell commands of Codex 3\.0\.0/);
  });

  it('a check that cannot run is logged, changes no status, is not stored and is tried again later', async () => {
    const w = setup({ '1.0.0': failed });
    const changes: number[] = [];
    w.queue.onChange(() => changes.push(1));
    w.queue.open();
    w.check.note('1.0.0');
    await w.check.idle(1000);
    expect(w.check.problem()).toBeNull();
    expect(changes).toEqual([]);
    expect(w.logs.join('\n')).toMatch(/the write check of Codex could not run: the box could not start/);
    expect(new WriteProbeCache(w.root).get(key('1.0.0'))).toBeUndefined();
    // before the retry time: nothing
    w.check.note('1.0.0');
    await w.check.idle(1000);
    expect(w.calls).toEqual(['1.0.0']);
    // the retry timer runs it again
    expect(w.timers.at(-1)?.ms).toBe(WRITE_CHECK_RETRY_MS);
    w.advance(WRITE_CHECK_RETRY_MS);
    w.timers.at(-1)?.fn();
    await w.check.idle(1000);
    expect(w.calls).toEqual(['1.0.0', '1.0.0']);
  });

  it('a probe that throws is a check that could not run', async () => {
    const w = setup({ '1.0.0': new Error('no bwrap') });
    w.queue.open();
    w.check.note('1.0.0');
    await w.check.idle(1000);
    expect(w.check.problem()).toBeNull();
    expect(w.logs.join('\n')).toMatch(/could not run: no bwrap/);
  });

  it('a contained new version clears the finding of the old one', async () => {
    const w = setup({ '1.0.0': leaked('1.0.0'), '1.1.0': contained });
    w.queue.open();
    w.check.note('1.0.0');
    await w.check.idle(1000);
    expect(w.check.problem()).not.toBeNull();
    w.check.note('1.1.0');
    await w.check.idle(1000);
    expect(w.check.problem()).toBeNull();
  });

  it('without a runner root nothing is checked', async () => {
    const queue = new WriteCheckQueue();
    queue.open();
    const calls: string[] = [];
    const c = new BoxWriteCheck({
      runtime: 'codex',
      label: 'Codex',
      root: undefined,
      queue,
      probe: async (v) => {
        calls.push(v);
        return contained;
      },
    });
    c.note('1.0.0');
    await c.idle(100);
    expect(calls).toEqual([]);
  });

  it('a custom message and key mode (the DevOps box)', async () => {
    const w = setup();
    const c = new BoxWriteCheck({
      runtime: 'devops-box',
      label: 'DevOps jobs',
      root: w.root,
      queue: w.queue,
      mode: 'devops-box',
      message: devopsLeakMessage,
      probe: async (v) => ({ ...(leaked(v) as object), runtime: 'DevOps jobs' }) as WriteProbeResult,
      log: () => {},
    });
    w.queue.open();
    c.note('0.9.0');
    await c.idle(1000);
    expect(c.problem()).toMatch(/DevOps jobs \(bubblewrap 0\.9\.0\).*DevOps jobs do not start/);
    expect(new WriteProbeCache(w.root).get(key('0.9.0', 'devops-box', 'devops-box'))?.state).toBe('leaked');
  });
});

describe('WriteCheckQueue', () => {
  it('runs one check at a time, in order, and a failing one does not stop the next', async () => {
    const q = new WriteCheckQueue();
    const events: string[] = [];
    const job =
      (n: string, fail = false) =>
      async () => {
        events.push(`start ${n}`);
        await new Promise((r) => setTimeout(r, 5));
        events.push(`end ${n}`);
        if (fail) throw new Error('x');
        return n;
      };
    const a = q.run(job('a', true));
    const b = q.run(job('b'));
    const c = q.run(job('c'));
    q.open();
    await expect(a).rejects.toThrow('x');
    await expect(b).resolves.toBe('b');
    await expect(c).resolves.toBe('c');
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('a finding of one box leaves another box of the same queue unaffected', async () => {
    const q = new WriteCheckQueue();
    const root = mkdtempSync(join(tmpdir(), 'bwc-iso-'));
    const mk = (runtime: string, label: string, r: WriteProbeResult) =>
      new BoxWriteCheck({ runtime, label, root, queue: q, probe: async () => r, log: () => {} });
    const codex = mk('codex', 'Codex', leaked('1.0.0'));
    const gemini = mk('gemini', 'Gemini CLI', contained);
    q.open();
    codex.note('1.0.0');
    gemini.note('1.0.0');
    await codex.idle(1000);
    await gemini.idle(1000);
    expect(codex.problem()).not.toBeNull();
    expect(gemini.problem()).toBeNull();
  });
});
