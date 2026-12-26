import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import type { RunnerOptions } from '../src/runner.ts';
import { killShiftProcesses, psEnvProcs, shiftSweepPids, sweepTargets } from '../src/shifts/shift-procs.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

/**
 * GWP-743: whatever a shift leaves running (a server, a watcher, a load generator, a child that left the session's
 * group) is stopped when the shift ends, however it ends; the processes of another shift keep running.
 */

cleanupTmp();
const LINUX = process.platform === 'linux';
const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const st = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return st[st.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    return false;
  }
};

describe('shiftSweepPids', () => {
  const S = 'shift-a';
  const DIR = '/data/session-env/shift-a.1';
  const procs = [
    { pid: 1, ppid: 0 },
    { pid: 50, ppid: 1 }, // the runner's parent
    { pid: 100, ppid: 50 }, // the runner (carries the id: started inside the shift)
    { pid: 10, ppid: 1 }, // the session (id and env file)
    { pid: 11, ppid: 10 }, // its tool (no marker: a descendant)
    { pid: 12, ppid: 1 }, // a setsid'd child that kept the id only
    { pid: 13, ppid: 1 }, // kept the env file only
    { pid: 20, ppid: 1 }, // another shift
    { pid: 21, ppid: 20 },
    { pid: 30, ppid: 1 }, // another runner's session that reused the id
    { pid: 40, ppid: 100 }, // a handoff check of the runner (no marker)
  ];
  const envs: Record<number, string[]> = {
    100: [`AOM_SHIFT_ID=${S}`],
    10: [`AOM_SHIFT_ID=${S}`, `AOM_SHIFT_ENV_FILE=${DIR}/env.json`],
    12: [`AOM_SHIFT_ID=${S}`],
    13: [`AOM_SHIFT_ENV_FILE=${DIR}/env.json`],
    20: ['AOM_SHIFT_ID=shift-b', 'AOM_SHIFT_ENV_FILE=/data/session-env/shift-b.2/env.json'],
    30: [`AOM_SHIFT_ID=${S}`, 'AOM_SHIFT_ENV_FILE=/other/session-env/shift-a.9/env.json'],
  };
  const env = (pid: number) => envs[pid] ?? [];

  it('finds the shift by its id and env folder with descendants; never the runner, another shift or another runner', () => {
    expect(shiftSweepPids(S, DIR, procs, env, 100)).toEqual([10, 11, 12, 13]);
  });

  it('without the env folder, the id alone selects', () => {
    expect(shiftSweepPids(S, undefined, procs, env, 100)).toEqual([10, 11, 12, 30]);
  });

  it('macOS: reads the ps -E listing', () => {
    const text = [
      `  10     1 /usr/bin/agent -p x AOM_SHIFT_ID=${S} HOME=/u`,
      '  11    10 /bin/sh -c sleep 30 PATH=/bin',
      '  20     1 /usr/bin/agent AOM_SHIFT_ID=shift-b',
      `  12     1 node server.js AOM_SHIFT_ID=${S}x`,
      'garbage',
    ].join('\n');
    expect(psEnvProcs(text).map((p) => p.pid)).toEqual([10, 11, 20, 12]);
    expect(sweepTargets(S, undefined, { platform: 'darwin', psList: () => text, self: 999 })).toEqual([
      10, 11,
    ]);
    expect(sweepTargets(S, undefined, { platform: 'darwin', psList: () => undefined })).toBeNull();
    expect(sweepTargets(S, undefined, { platform: 'win32' })).toBeNull();
  });
});

describe('killShiftProcesses', () => {
  const procs = () => [
    { pid: 10, ppid: 1 },
    { pid: 11, ppid: 10 },
  ];
  const env = (pid: number) => (pid === 10 ? ['AOM_SHIFT_ID=s'] : []);

  it('SIGTERM, then SIGKILL for what is still alive after the grace', async () => {
    const sent: string[] = [];
    const live = new Set([10, 11]);
    const r = await killShiftProcesses('s', undefined, {
      platform: 'linux',
      procs,
      env,
      self: 999,
      graceMs: 50,
      pollMs: 10,
      kill: (pid, sig) => {
        sent.push(`${pid}:${sig}`);
        if (sig === 'SIGKILL' || pid === 11) live.delete(pid);
        return true;
      },
      alive: (pid) => live.has(pid),
    });
    expect(r).toEqual({ found: 2, survivors: [] });
    expect(sent).toEqual(['10:SIGTERM', '11:SIGTERM', '10:SIGKILL']);
  });

  it('nothing found: nothing signalled; an unknown platform: null', async () => {
    const kill = () => {
      throw new Error('no');
    };
    expect(await killShiftProcesses('other', undefined, { platform: 'linux', procs, env, kill })).toEqual({
      found: 0,
      survivors: [],
    });
    expect(await killShiftProcesses('s', undefined, { platform: 'win32', kill })).toBeNull();
  });
});

describe.skipIf(!LINUX)('every way a shift ends stops what it left running', () => {
  let h: Harness | undefined;
  const pids: number[] = [];
  afterEach(async () => {
    await h?.stop();
    h = undefined;
    for (const p of pids.splice(0))
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // gone
      }
  });

  /** A busy process in a session of its own (setsid), with the session's environment, as a tool would leave it. */
  const busy = (env: Record<string, string>): number => {
    const c = spawn('sh', ['-c', 'while :; do :; done'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ...env },
    });
    c.unref();
    pids.push(c.pid as number);
    return c.pid as number;
  };

  async function run(
    end: (input: ShiftStartInput, ctl: Ctl) => Promise<unknown>,
    opts: { runner?: Partial<RunnerOptions>; stop?: boolean } = {},
  ) {
    let leftover = 0;
    const adapter = new ScriptedAdapter(async (input, ctl) => {
      leftover = busy(input.env);
      return end(input, ctl);
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]), ...opts.runner });
    // a process of another shift on the same machine
    const other = busy({ AOM_SHIFT_ID: uuidv7() });
    const msg = makeShiftStart({ agentId: AGENT, stage: 'build', remoteNormalized: h.repo.remoteNormalized });
    h.server.send('shift.start', msg);
    if (opts.stop) {
      for (let i = 0; i < 400 && !leftover; i++) await sleep(25);
      await sleep(200);
      h.server.send('shift.stop', { shiftId: msg.shiftId, reason: 'manager' });
    }
    await h.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    await h.runner.supervisor.whenSettled(msg.shiftId as string);
    expect(leftover).toBeGreaterThan(0);
    return { leftover, other };
  }

  const untilAborted = (ctl: Ctl) =>
    new Promise<void>((r) => {
      if (ctl.signal.aborted) r();
      else ctl.signal.addEventListener('abort', () => r(), { once: true });
    });

  it('done: the agent exits by itself', async () => {
    const { leftover, other } = await run(async () => ({ exitCode: 0 }));
    expect(alive(leftover)).toBe(false);
    expect(alive(other)).toBe(true);
  }, 90_000);

  it('failed: the agent crashes', async () => {
    const { leftover, other } = await run(async () => {
      throw new Error('crash');
    });
    expect(alive(leftover)).toBe(false);
    expect(alive(other)).toBe(true);
  }, 90_000);

  it('stopped by the manager', async () => {
    const { leftover, other } = await run((_i, ctl) => untilAborted(ctl), { stop: true });
    expect(alive(leftover)).toBe(false);
    expect(alive(other)).toBe(true);
  }, 90_000);

  it('timed out', async () => {
    const { leftover, other } = await run((_i, ctl) => untilAborted(ctl), {
      runner: { maxShiftMsOverride: 2500 },
    });
    expect(alive(leftover)).toBe(false);
    expect(alive(other)).toBe(true);
  }, 90_000);
});
