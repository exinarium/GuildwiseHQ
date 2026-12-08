import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { RunManager, type RunManagerDeps } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { type EnvState, RunStore } from '../src/runs/state.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function envRecord(over: Partial<EnvState> = {}): EnvState {
  return {
    envId: randomUUID(),
    projectId: randomUUID(),
    projectKey: 'TOY',
    projectName: 'Toy',
    purpose: 'test',
    requestId: null,
    sources: [],
    wanted: [],
    portRange: { from: 45000, to: 45100 },
    ttlAt: new Date(Date.now() + 3600_000).toISOString(),
    allowDocker: false,
    state: 'healthy',
    reportedFinal: false,
    services: [
      {
        def: { name: 'web', cmd: ['node', 'x.js'] } as never,
        state: 'healthy',
        ports: [],
        pid: 2_000_000_000, // no such process
        restarts: 0,
        health: 'passing',
        everHealthy: true,
        sandbox: 'off',
      },
    ],
    steps: [],
    createdAt: Date.now(),
    ...over,
  } as EnvState;
}

function harness(root: string, online: { v: boolean }) {
  const paths = runnerPaths(root);
  mkdirSync(paths.worktrees, { recursive: true });
  const finals: Record<string, any>[] = [];
  const live: Record<string, any>[] = [];
  const dropped: string[] = [];
  const deps: RunManagerDeps = {
    paths,
    findRepo: async () => undefined,
    send: (_t, payload) => void live.push(payload),
    sendFinal: (payload) => {
      finals.push(payload);
      return online.v;
    },
    dropFinal: (id) => void dropped.push(id),
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 2,
    launcher: new ServiceLauncher({ noScope: true }),
    portRange: () => ({ from: 45000, to: 45100 }),
    checkPorts: async () => [],
    timing: { stopGraceMs: 100, recheckMs: 50 },
  } as RunManagerDeps;
  return { paths, deps, finals, live, dropped, mgr: new RunManager(deps) };
}

describe('final run status delivery', () => {
  it('stays pending across two offline restarts and is sent once after the next welcome', async () => {
    const root = tmp();
    const online = { v: false };
    const env = envRecord();
    const first = harness(root, online);
    new RunStore(join(first.paths.root, 'runs')).save(env);
    await first.mgr.adopt();
    expect(first.finals).toHaveLength(1);
    expect(first.finals[0]?.state).toBe('stopped');
    const onDisk = () =>
      new RunStore(join(first.paths.root, 'runs')).loadAll().find((e) => e.envId === env.envId);
    expect(onDisk()?.state).toBe('stopped');
    expect(onDisk()?.reportedFinal).toBe(false);

    const second = harness(root, online);
    await second.mgr.adopt();
    expect(second.finals).toHaveLength(0);
    expect(onDisk()?.reportedFinal).toBe(false);

    online.v = true;
    second.mgr.reportAll();
    expect(second.finals).toHaveLength(1);
    expect(second.finals[0]?.state).toBe('stopped');
    expect(onDisk()?.reportedFinal).toBe(true);
    second.mgr.reportAll();
    expect(second.finals).toHaveLength(1);
  });

  it.each(['stopped', 'failed'] as const)('run.stop on a %s run re-sends its final status', async (state) => {
    const online = { v: true };
    const h = harness(tmp(), online);
    const env = envRecord({ state, reportedFinal: true, endedAt: Date.now(), services: [] });
    new RunStore(join(h.paths.root, 'runs')).save(env);
    await h.mgr.adopt();
    expect(h.finals).toHaveLength(0);
    await h.mgr.stop({ envId: env.envId, reason: 'stopped' } as never);
    expect(h.finals).toHaveLength(1);
    expect(h.finals[0]?.state).toBe(state);
    expect(h.finals[0]?.envId).toBe(env.envId);
  });

  it('answers run.stop for an unknown run with a stopped status through sendFinal', async () => {
    const h = harness(tmp(), { v: true });
    await h.mgr.stop({ envId: randomUUID(), reason: 'stopped' } as never);
    expect(h.finals).toHaveLength(1);
    expect(h.finals[0]?.state).toBe('stopped');
  });

  it('a connected adopt reports the dead run once and marks it reported', async () => {
    const h = harness(tmp(), { v: true });
    const env = envRecord();
    new RunStore(join(h.paths.root, 'runs')).save(env);
    await h.mgr.adopt();
    expect(h.finals).toHaveLength(1);
    expect(new RunStore(join(h.paths.root, 'runs')).loadAll()[0]?.reportedFinal).toBe(true);
    h.mgr.reportAll();
    expect(h.finals).toHaveLength(1);
  });

  it('keeps an old ended run that was never delivered', async () => {
    const h = harness(tmp(), { v: false });
    const env = envRecord({
      state: 'stopped',
      reportedFinal: false,
      endedAt: Date.now() - 4 * 24 * 3600_000,
      services: [],
    });
    new RunStore(join(h.paths.root, 'runs')).save(env);
    await h.mgr.adopt();
    expect(new RunStore(join(h.paths.root, 'runs')).loadAll()).toHaveLength(1);
  });
});
