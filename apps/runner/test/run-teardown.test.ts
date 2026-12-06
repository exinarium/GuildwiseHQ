import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { RunManager, type RunManagerDeps } from '../src/runs/manager.ts';
import { checkPortsFree, heldPortsText, isPortFree, type PortHeld } from '../src/runs/ports.ts';
import {
  type GroupProbe,
  groupMembers,
  ownGroup,
  pidAlive,
  signalGroup,
  stopGroup,
} from '../src/runs/proc.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { cleanupTmp, makeRepo, sh, tmp, waitUntil } from './helpers.ts';

cleanupTmp();

const linux = process.platform === 'linux';

/** Gone, or a zombie waiting to be reaped (it holds nothing any more). */
function gone(pid: number): boolean {
  if (!pidAlive(pid)) return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}
const spawned: ChildProcess[] = [];

afterEach(() => {
  for (const c of spawned.splice(0)) if (c.pid) signalGroup(c.pid, 'SIGKILL');
});

/** A shell that starts a child, which starts a long-running listener grandchild; all in one new process group. */
function spawnTree(root: string, opts: { leaderExitsOnTerm?: boolean; childIgnoresTerm?: boolean } = {}) {
  const pidFile = join(root, `grandchild-${randomUUID()}.pid`);
  const grand = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${
    opts.childIgnoresTerm ? "process.on('SIGTERM', () => {});" : ''
  } require('net').createServer().listen(0, '127.0.0.1'); setInterval(() => {}, 1000);`;
  const mid = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); ${
    opts.leaderExitsOnTerm ? "process.on('SIGTERM', () => process.exit(0));" : ''
  } setInterval(() => {}, 1000);`;
  const c = spawn(process.execPath, ['-e', mid], { detached: true, stdio: 'ignore' });
  spawned.push(c);
  return { leader: c.pid as number, pidFile };
}

describe('process group stop', () => {
  it.runIf(linux)(
    'kills the whole group, grandchildren included, and leaves an outside process alone',
    async () => {
      const root = tmp();
      const { leader, pidFile } = spawnTree(root);
      // an unrelated process in its own session: never signalled
      const outsider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
      });
      spawned.push(outsider);
      await waitUntil(() => existsSync(pidFile), 5000, 'the grandchild');
      const grand = Number(readFileSync(pidFile, 'utf8'));
      expect(groupMembers(leader)).toEqual(expect.arrayContaining([leader, grand]));

      const r = await stopGroup(leader, null, 2000);

      expect(r.survivors).toEqual([]);
      expect(groupMembers(leader)).toEqual([]);
      expect(gone(grand)).toBe(true);
      expect(pidAlive(outsider.pid as number)).toBe(true);
    },
  );

  it.runIf(linux)(
    'waits until the group is empty when the leader exits first and a child ignores SIGTERM',
    async () => {
      const root = tmp();
      const { leader, pidFile } = spawnTree(root, { leaderExitsOnTerm: true, childIgnoresTerm: true });
      await waitUntil(() => existsSync(pidFile), 5000, 'the grandchild');
      const grand = Number(readFileSync(pidFile, 'utf8'));

      const started = Date.now();
      const r = await stopGroup(leader, null, 500);

      expect(r.survivors).toEqual([]);
      expect(gone(grand)).toBe(true); // the SIGKILL to the group reached it
      expect(Date.now() - started).toBeGreaterThanOrEqual(400); // it waited for the group, not for the leader
    },
  );

  it('never signals a recycled leader pid (another start time)', async () => {
    const signals: Array<[number, string]> = [];
    const probe: GroupProbe = {
      members: () => [4242],
      alive: () => true,
      startTime: async () => 'someone-else',
    };
    expect(await ownGroup(4242, 'ours', probe)).toBe(false);
    const r = await stopGroup(4242, 'ours', 100, {
      probe,
      signal: (pgid, sig) => {
        signals.push([pgid, sig]);
        return true;
      },
    });
    expect(r.survivors).toEqual([]);
    expect(signals).toEqual([]);
  });

  it('still stops the members of a group whose leader is gone (the pgid cannot have been reused)', async () => {
    let members = [5001, 5002];
    const signals: string[] = [];
    const probe: GroupProbe = { members: () => members, alive: () => false, startTime: async () => null };
    expect(await ownGroup(5000, 'x', probe)).toBe(true);
    const r = await stopGroup(5000, 'x', 50, {
      probe,
      pollMs: 10,
      signal: (_pgid, sig) => {
        signals.push(sig);
        if (sig === 'SIGKILL') members = [];
        return true;
      },
    });
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(r.survivors).toEqual([]);
  });

  it('a leaderless empty group is not ours and is not signalled', async () => {
    const probe: GroupProbe = { members: () => [], alive: () => false, startTime: async () => null };
    expect(await ownGroup(6000, null, probe)).toBe(false);
  });

  it('signalGroup signals the group only (no fallback to a bare pid)', () => {
    expect(signalGroup(0, 'SIGTERM')).toBe(false);
    expect(signalGroup(1, 'SIGTERM')).toBe(false);
    // a pid that leads no group (this test process is not a group leader of a fresh pgid): false, nothing signalled
    expect(signalGroup(2 ** 22 + 12345, 'SIGTERM')).toBe(false);
  });
});

describe('port check after stop', () => {
  it('reports a held port with its holder and retries before it does', async () => {
    let calls = 0;
    const held = await checkPortsFree([5173, 4600], {
      attempts: 3,
      delayMs: 1,
      isFree: async (p) => {
        calls++;
        return p === 4600;
      },
      holder: async () => ({ pid: 1234, command: 'node' }),
    });
    expect(held).toEqual([{ port: 5173, pid: 1234, command: 'node' }]);
    expect(calls).toBe(4); // two ports once, then 5173 twice more
    expect(heldPortsText(held)).toBe('port 5173 is still held by node (pid 1234)');
  });

  it('a port that frees during the retries counts as free', async () => {
    let n = 0;
    const held = await checkPortsFree([5173], { attempts: 5, delayMs: 1, isFree: async () => ++n >= 3 });
    expect(held).toEqual([]);
  });

  it('an unknown holder still names the port', async () => {
    const held = await checkPortsFree([9], {
      attempts: 1,
      isFree: async () => false,
      holder: async () => null,
    });
    expect(held).toEqual([{ port: 9 }]);
    expect(heldPortsText(held)).toBe('port 9 is still held');
  });

  it('isPortFree sees a listener on ::1 (vite binds localhost)', async () => {
    const s: Server = createServer();
    const bound = await new Promise<number | null>((resolve) => {
      s.once('error', () => resolve(null)); // no IPv6 on this machine
      s.listen(0, '::1', () => resolve((s.address() as { port: number }).port));
    });
    if (bound === null) return;
    try {
      expect(await isPortFree(bound)).toBe(false);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
    expect(await isPortFree(bound)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------ the manager

const SERVER_JS = `
const http = require('node:http');
const port = Number(process.env.PORT || 0);
http.createServer((req, res) => { res.end('ok'); }).listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`;

interface Sent {
  type: string;
  payload: Record<string, any>;
}

const rangeBase = 43000 + Math.floor(Math.random() * 1500);

function setup(over: Partial<RunManagerDeps> = {}) {
  const repo = makeRepo();
  writeFileSync(join(repo.clone, 'server.js'), SERVER_JS);
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'server']);
  const root = tmp();
  const paths = runnerPaths(root);
  mkdirSync(paths.worktrees, { recursive: true });
  const sent: Sent[] = [];
  const mgr = new RunManager({
    paths,
    findRepo: async () => ({ localPath: repo.clone }),
    send: (type, payload) => sent.push({ type, payload }),
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 2,
    launcher: new ServiceLauncher({ noScope: true }),
    portRange: () => ({ from: rangeBase, to: rangeBase + 400 }),
    timing: {
      waitMs: 8000,
      healthPollMs: 40,
      superviseMs: 60,
      logFlushMs: 60,
      stopGraceMs: 300,
      recheckMs: 100,
      backoffMs: [30, 30, 30],
    },
    ...over,
  });
  const envId = randomUUID();
  const requestId = randomUUID();
  const p = {
    envId,
    projectId: randomUUID(),
    projectKey: 'TOY',
    projectName: 'Toy',
    purpose: 'manual' as const,
    requestId,
    sources: [
      { repoId: randomUUID(), name: 'toy', remoteUrlNormalized: repo.remoteNormalized, branch: 'main' },
    ],
    services: [],
    portRange: { from: rangeBase, to: rangeBase + 400 },
    ttlAt: new Date(Date.now() + 3600_000).toISOString(),
    allowDocker: false,
  };
  return { sent, mgr, p, envId, requestId };
}

const mgrs: RunManager[] = [];
afterEach(async () => {
  for (const m of mgrs.splice(0)) {
    for (const id of m.liveEnvIds()) await m.stop({ envId: id, reason: 'stopped' });
    m.shutdown();
  }
});

const lastStatus = (sent: Sent[], envId: string) =>
  [...sent].reverse().find((s) => s.type === 'run.status' && s.payload.envId === envId)?.payload;

async function startWeb(t: ReturnType<typeof setup>) {
  await t.mgr.startEnv(t.p);
  await t.mgr.rpc(
    t.envId,
    'run.service',
    {
      name: 'web',
      cwd: '.',
      cmd: ['node', 'server.js'],
      ports: [{ name: 'http', default: rangeBase + 401, envVar: 'PORT' }],
      health: { kind: 'http', url: 'http://127.0.0.1:${port}/health', expect: '2xx' },
    },
    { requestId: t.requestId, declared: [] as never[] },
  );
  await waitUntil(
    () => lastStatus(t.sent, t.envId)?.services[0]?.state === 'healthy',
    8000,
    'the service to be healthy',
  );
  return lastStatus(t.sent, t.envId)?.services[0]?.ports[0]?.port as number;
}

describe('teardown with the port check', () => {
  it('a held port keeps the environment out of stopped; Stop again and the tick re-check it', async () => {
    let held: PortHeld[] | null = null;
    const checked: number[][] = [];
    const t = setup({
      checkPorts: async (ports) => {
        checked.push(ports);
        return held ?? [];
      },
    });
    mgrs.push(t.mgr);
    const port = await startWeb(t);
    held = [{ port, pid: 1234, command: 'node' }];

    await t.mgr.stop({ envId: t.envId, reason: 'verdict' });

    let st = lastStatus(t.sent, t.envId)!;
    expect(st.state).toBe('failed');
    expect(st.endReason).toBe('verdict');
    expect(st.stopProblem.ports).toEqual([{ port, pid: 1234, command: 'node' }]);
    expect(st.error).toContain(`port ${port} is still held by node (pid 1234)`);
    expect(checked[0]).toEqual([port]); // only this environment's own ports

    // Stop again: still held
    await t.mgr.stop({ envId: t.envId, reason: 'stopped' });
    st = lastStatus(t.sent, t.envId)!;
    expect(st.state).toBe('failed');
    expect(checked.length).toBe(2);

    // the port frees: Stop again turns it into stopped
    held = [];
    await t.mgr.stop({ envId: t.envId, reason: 'stopped' });
    st = lastStatus(t.sent, t.envId)!;
    expect(st.state).toBe('stopped');
    expect(st.stopProblem).toBeUndefined();
  });

  it('the tick flips a could-not-stop environment to stopped once its ports are free', async () => {
    let held: PortHeld[] | null = null;
    const t = setup({ checkPorts: async () => held ?? [] });
    mgrs.push(t.mgr);
    const port = await startWeb(t);
    held = [{ port }];
    await t.mgr.stop({ envId: t.envId, reason: 'stopped' });
    expect(lastStatus(t.sent, t.envId)!.state).toBe('failed');
    held = [];
    // make the re-check due without waiting 30 s
    const env = (t.mgr as unknown as { envs: Map<string, { stopProblem?: { checkedAt: number } }> }).envs.get(
      t.envId,
    );
    if (env?.stopProblem) env.stopProblem.checkedAt = 0;
    await (t.mgr as unknown as { tick(): Promise<void> }).tick();
    expect(lastStatus(t.sent, t.envId)!.state).toBe('stopped');
  });

  it('a normal stop frees the real port and reports stopped', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    const port = await startWeb(t);
    const pid = lastStatus(t.sent, t.envId)!.services[0].pid as number;
    await t.mgr.stop({ envId: t.envId, reason: 'verdict' });
    const st = lastStatus(t.sent, t.envId)!;
    expect(st.state).toBe('stopped');
    expect(st.stopProblem).toBeUndefined();
    expect(gone(pid)).toBe(true);
    expect(await isPortFree(port)).toBe(true);
  });

  it('a failed environment leaves no process of its group behind', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    await startWeb(t);
    const pid = lastStatus(t.sent, t.envId)!.services[0].pid as number;
    await t.mgr.stop({ envId: t.envId, reason: 'failed' });
    expect(lastStatus(t.sent, t.envId)!.state).toBe('failed');
    expect(groupMembers(pid)).toEqual([]);
  });
});
