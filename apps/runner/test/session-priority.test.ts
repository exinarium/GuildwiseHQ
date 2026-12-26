import { spawn } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getPriority } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSession } from '../src/adapters/process-session.ts';
import {
  configureSessionPriority,
  DEFAULT_SESSION_PRIORITY,
  hardNiceLimit,
  resetSessionPriority,
  type SessionPriority,
  wrapArgv,
} from '../src/adapters/session-priority.ts';
import type { RuntimeEvent, RuntimeSession } from '../src/adapters/types.ts';
import { capture } from '../src/checks/run.ts';
import { RunnerConfigSchema } from '../src/config.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-743: agent sessions and every process they start run at a lower CPU priority than the runner and its handoff
 * checks; what a session leaves in its group goes when the agent exits.
 */

cleanupTmp();
const POSIX = process.platform !== 'win32';
const LINUX = process.platform === 'linux';
const own = () => getPriority();
const target = () => Math.min(19, own() + DEFAULT_SESSION_PRIORITY.nice);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const zero = () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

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
    return !LINUX;
  }
};

const started: number[] = [];
afterEach(() => {
  for (const p of started.splice(0))
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      // gone
    }
  resetSessionPriority();
});

/** A session running `sh -c script`; its stdout lines are collected. */
function shSession(script: string, extra: { leftoverGraceMs?: number } = {}) {
  const lines: string[] = [];
  const session = spawnSession({
    bin: 'sh',
    args: ['-c', script],
    cwd: tmp(),
    env: {},
    parseLine: (l) => {
      lines.push(l.trim());
      return [];
    },
    usage: zero,
    ...extra,
  });
  return { session, lines };
}

const drain = async (s: RuntimeSession): Promise<RuntimeEvent[]> => {
  const out: RuntimeEvent[] = [];
  for await (const e of s.events()) out.push(e);
  return out;
};

async function waitFor<T>(f: () => T | undefined, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error('timed out');
    await sleep(25);
  }
}

describe('wrapArgv', () => {
  const pr: SessionPriority = { prefix: ['/usr/bin/nice', '-n', '10'], target: 10, autogroup: false };

  it('wraps a bin found on the child PATH with its absolute path', () => {
    const dir = tmp();
    const bin = join(dir, 'agent');
    writeFileSync(bin, '#!/bin/sh\n');
    chmodSync(bin, 0o755);
    const r = wrapArgv('agent', ['-p', 'x'], {
      env: { PATH: dir },
      inheritEnv: false,
      cwd: dir,
      priority: pr,
    });
    expect(r).toEqual({ bin: '/usr/bin/nice', args: ['-n', '10', bin, '-p', 'x'], wrapped: true });
  });

  it('does not wrap a bin that does not resolve (a missing program stays a start failure)', () => {
    const r = wrapArgv('no-such-agent-743', ['a'], {
      env: { PATH: tmp() },
      inheritEnv: false,
      cwd: tmp(),
      priority: pr,
    });
    expect(r).toEqual({ bin: 'no-such-agent-743', args: ['a'], wrapped: false });
    expect(wrapArgv('/nope/agent', [], { env: {}, inheritEnv: true, cwd: '/', priority: pr }).wrapped).toBe(
      false,
    );
  });

  it('does not wrap when the priority is off', () => {
    const r = wrapArgv('/bin/sh', ['-c', 'true'], {
      env: {},
      inheritEnv: true,
      cwd: '/',
      priority: { prefix: [], autogroup: false },
    });
    expect(r).toEqual({ bin: '/bin/sh', args: ['-c', 'true'], wrapped: false });
  });
});

describe('configureSessionPriority', () => {
  const logged = () => {
    const warns: string[] = [];
    return { warns, log: { warn: (m: string) => warns.push(m) } };
  };

  it('uses nice when the probe child runs at the expected value', () => {
    const { warns, log } = logged();
    const pr = configureSessionPriority(
      { nice: 10, autogroup: false },
      { log, niceBin: '/usr/bin/nice', probe: () => 10, ownNice: () => 0, platform: 'darwin' },
    );
    expect(pr).toEqual({ prefix: ['/usr/bin/nice', '-n', '10'], target: 10, autogroup: false });
    expect(warns).toEqual([]);
  });

  it('a refusing platform: one warning and no wrapper', () => {
    const { warns, log } = logged();
    const pr = configureSessionPriority(
      { nice: 10, autogroup: true },
      { log, niceBin: '/usr/bin/nice', probe: () => 0, ownNice: () => 0, platform: 'linux' },
    );
    expect(pr.prefix).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/session priority could not be lowered/);
  });

  it('no nice program: one warning and no wrapper', () => {
    const { warns, log } = logged();
    const pr = configureSessionPriority(
      { nice: 10, autogroup: true },
      { log, niceBin: null, ownNice: () => 0, platform: 'linux' },
    );
    expect(pr.prefix).toEqual([]);
    expect(warns).toHaveLength(1);
  });

  it('nice 0 turns it off without a warning; a runner at nice 19 cannot go lower', () => {
    const { warns, log } = logged();
    expect(configureSessionPriority({ nice: 0, autogroup: true }, { log }).prefix).toEqual([]);
    expect(
      configureSessionPriority({ nice: 10, autogroup: true }, { log, ownNice: () => 19, niceBin: '/x' })
        .prefix,
    ).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('caps the target at 19 and warns when the nice limit lets a session go back to the runner', () => {
    const { warns, log } = logged();
    const pr = configureSessionPriority(
      { nice: 10, autogroup: true },
      {
        log,
        niceBin: '/usr/bin/nice',
        probe: () => 19,
        ownNice: () => 15,
        platform: 'linux',
        readLimits: () => 'Max nice priority         25                   25                   \n',
        autogroupEnabled: () => true,
      },
    );
    expect(pr).toMatchObject({ target: 19, autogroup: true });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/LimitNICE=0/);
  });

  it('reads the hard nice limit', () => {
    expect(hardNiceLimit('Max nice priority         0                    0                    \n')).toBe(0);
    expect(hardNiceLimit('Max nice priority         0                    unlimited            \n')).toBe(40);
    expect(hardNiceLimit('Max open files 1 2\n')).toBeUndefined();
    expect(hardNiceLimit(undefined)).toBeUndefined();
  });

  it('the config default is nice 10 with the autogroup on; 20 is refused, 0 is allowed', () => {
    const base = { serverUrl: 'http://x', workstationId: 'w', runnerToken: 't' };
    expect(RunnerConfigSchema.parse(base).sessionPriority).toEqual({ nice: 10, autogroup: true });
    expect(RunnerConfigSchema.parse({ ...base, sessionPriority: { nice: 0 } }).sessionPriority.nice).toBe(0);
    expect(RunnerConfigSchema.safeParse({ ...base, sessionPriority: { nice: 20 } }).success).toBe(false);
  });
});

describe.skipIf(!POSIX)('a session and everything it starts run niced', () => {
  it('the session, its child and its grandchild run at a higher nice value than the runner', async () => {
    const pr = configureSessionPriority(DEFAULT_SESSION_PRIORITY, { log: { warn: () => {} } });
    expect(pr.prefix.length).toBeGreaterThan(0);
    const { session, lines } = shSession(
      `sh -c 'sleep 30 & echo "g $!"; wait' & echo "c $!"; echo "s $$"; wait`,
    );
    const pidOf = (k: string) => {
      const l = lines.find((x) => x.startsWith(`${k} `));
      return l ? Number(l.slice(2)) : undefined;
    };
    const [s, c, g] = [
      await waitFor(() => pidOf('s')),
      await waitFor(() => pidOf('c')),
      await waitFor(() => pidOf('g')),
    ];
    started.push(s, c, g);
    for (const p of [s, c, g]) {
      expect(getPriority(p)).toBe(target());
      expect(getPriority(p)).toBeGreaterThan(own());
    }
    await session.stop('test');
  });

  it.skipIf(!LINUX)('every thread of a Node agent runs niced', async () => {
    configureSessionPriority(DEFAULT_SESSION_PRIORITY, { log: { warn: () => {} } });
    const lines: string[] = [];
    const session = spawnSession({
      bin: process.execPath,
      args: ['-e', 'console.log(process.pid); setTimeout(() => {}, 30000)'],
      cwd: tmp(),
      env: {},
      parseLine: (l) => {
        lines.push(l);
        return [];
      },
      usage: zero,
    });
    const pid = await waitFor(() => (lines[0] ? Number(lines[0]) : undefined));
    started.push(pid);
    const tasks = readdirSync(`/proc/${pid}/task`);
    expect(tasks.length).toBeGreaterThan(1);
    for (const t of tasks) {
      const st = readFileSync(`/proc/${pid}/task/${t}/stat`, 'utf8');
      const nice = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[16]);
      expect(nice).toBe(target());
    }
    await session.stop('test');
  });

  const limits = LINUX ? hardNiceLimit(readFileSync('/proc/self/limits', 'utf8')) : undefined;
  it.skipIf(!LINUX || limits === undefined || 20 - (limits ?? 0) <= own())(
    "a process inside the session cannot raise its priority back to the runner's",
    async () => {
      configureSessionPriority(DEFAULT_SESSION_PRIORITY, { log: { warn: () => {} } });
      const lines: string[] = [];
      const session = spawnSession({
        bin: process.execPath,
        args: [
          '-e',
          `try { require('os').setPriority(0, ${own()}); console.log('raised') } catch (e) { console.log(e.code) }`,
        ],
        cwd: tmp(),
        env: {},
        parseLine: (l) => {
          lines.push(l.trim());
          return [];
        },
        usage: zero,
      });
      await drain(session);
      expect(lines).toHaveLength(1);
      expect(['EACCES', 'EPERM', 'ERR_SYSTEM_ERROR']).toContain(lines[0]);
    },
  );

  it('a refusing platform: the session still starts, runs at the runner priority, and one warning is logged', async () => {
    const warns: string[] = [];
    configureSessionPriority(DEFAULT_SESSION_PRIORITY, {
      log: { warn: (m) => warns.push(m) },
      probe: () => undefined,
    });
    for (let i = 0; i < 2; i++) {
      const { session, lines } = shSession('echo $$');
      const ev = await drain(session);
      expect(ev.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
      expect(lines).toHaveLength(1);
    }
    expect(warns).toHaveLength(1);
  });

  it('nice 0: the session runs at the runner priority', async () => {
    configureSessionPriority({ nice: 0, autogroup: false });
    const { session, lines } = shSession('echo $$; sleep 30');
    const pid = await waitFor(() => (lines[0] ? Number(lines[0]) : undefined));
    started.push(pid);
    expect(getPriority(pid)).toBe(own());
    await session.stop('test');
  });

  it('a missing program is still a start failure', async () => {
    configureSessionPriority(DEFAULT_SESSION_PRIORITY, { log: { warn: () => {} } });
    const ev = await drain(
      spawnSession({
        bin: 'no-such-agent-743',
        args: [],
        cwd: tmp(),
        env: {},
        parseLine: () => [],
        usage: zero,
      }),
    );
    expect(ev.at(-1)).toMatchObject({ kind: 'exit', startFailed: true });
  });

  it('a busy process the agent left in its group is gone shortly after the agent exits', async () => {
    configureSessionPriority(DEFAULT_SESSION_PRIORITY, { log: { warn: () => {} } });
    // (its output goes elsewhere: a leftover holding the session's stdout keeps the session from ending at all)
    const { session, lines } = shSession(`sh -c 'while :; do :; done' >/dev/null 2>&1 & echo $!`, {
      leftoverGraceMs: 1000,
    });
    const ev = await drain(session);
    expect(ev.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    const busy = Number(lines[0]);
    started.push(busy);
    expect(busy).toBeGreaterThan(0);
    await waitFor(() => (alive(busy) ? undefined : true), 5000);
  });
});

describe.skipIf(!POSIX)('handoff checks keep the runner priority', () => {
  const launch = {
    cmd: process.execPath,
    args: ['-e', 'setTimeout(() => process.stdout.write(String(require("os").getPriority())), 300)'],
    env: { ...process.env } as Record<string, string>,
  };

  it('a check command runs at the runner priority even with sessions lowered', async () => {
    configureSessionPriority(DEFAULT_SESSION_PRIORITY, { log: { warn: () => {} } });
    const r = await capture(launch as never, tmp(), 10_000, undefined, spawn);
    expect(r.output.trim()).toBe(String(own()));
  });

  it('the post-merge run is still lowered (regression)', async () => {
    const r = await capture(launch as never, tmp(), 10_000, undefined, spawn, { lowPriority: true });
    expect(Number(r.output.trim())).toBe(Math.max(own(), 10));
  });
});
