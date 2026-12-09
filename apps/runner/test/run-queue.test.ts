import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { RunManager } from '../src/runs/manager.ts';
import { PortAllocator } from '../src/runs/ports.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { rewriteLoopbackPorts, substitute } from '../src/runs/text.ts';
import {
  cleanupTmp,
  closeServer,
  freePorts,
  listenLoopback,
  makeRepo,
  sh,
  tmp,
  waitUntil,
} from './helpers.ts';

cleanupTmp();

// answers with the variables it was given, so a test can see what the app received
const SERVER_JS = `
const http = require('node:http');
const port = Number(process.env.PORT || 0);
http.createServer((req, res) => {
  res.end(JSON.stringify({ PORT: process.env.PORT, WEB_PORT: process.env.WEB_PORT, BASE_URL: process.env.BASE_URL, API_URL: process.env.API_URL }));
}).listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`;

interface Sent {
  type: string;
  payload: Record<string, any>;
}

async function setup(timing: Record<string, number> = {}) {
  // two different ports taken just now: a one-port range to move to, and the plan default of the test
  const [rangePort, port] = (await freePorts(2)) as [number, number];
  const range = { from: rangePort, to: rangePort };
  const repo = makeRepo();
  writeFileSync(join(repo.clone, 'server.js'), SERVER_JS);
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'server']);
  const paths = runnerPaths(tmp());
  mkdirSync(paths.worktrees, { recursive: true });
  const sent: Sent[] = [];
  const mgr = new RunManager({
    paths,
    findRepo: async () => ({ localPath: repo.clone }),
    send: (type, payload) => sent.push({ type, payload }),
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 3,
    launcher: new ServiceLauncher({ noScope: true }),
    portRange: () => range,
    timing: {
      waitMs: 8000,
      healthPollMs: 40,
      superviseMs: 60,
      logFlushMs: 60,
      stopGraceMs: 300,
      recheckMs: 100,
      backoffMs: [30, 30, 30],
      ...timing,
    },
  });
  mgrs.push(mgr);
  const repoId = randomUUID();
  const start = (plan: unknown, over: { cardRef?: string; purpose?: 'manual' | 'test' } = {}): string => {
    const envId = randomUUID();
    void mgr.startEnv({
      envId,
      projectId: randomUUID(),
      projectKey: 'TOY',
      projectName: 'Toy',
      purpose: over.purpose ?? 'manual',
      ...(over.cardRef ? { cardRef: over.cardRef } : {}),
      requestId: null,
      sources: [{ repoId, name: 'toy', remoteUrlNormalized: repo.remoteNormalized, branch: 'main' }],
      services: [],
      portRange: range,
      ttlAt: new Date(Date.now() + 3600_000).toISOString(),
      allowDocker: false,
      replay: { planId: randomUUID(), version: 1, plan: plan as never, buildHash: null },
    });
    return envId;
  };
  const planWith = (port: Record<string, unknown>, health?: Record<string, unknown>) => ({
    version: 1,
    repos: [],
    setup: [],
    notes: '',
    services: [
      {
        name: 'web',
        repoId,
        cwd: '.',
        cmd: ['node', 'server.js'],
        env: {},
        ports: [{ name: 'http', ...port }],
        health: health ?? { kind: 'http', url: 'http://127.0.0.1:${port}/', expect: '2xx' },
        startTimeoutSec: 20,
        after: [],
        docker: false,
      },
    ],
  });
  return { mgr, sent, start, planWith, port };
}

const mgrs: RunManager[] = [];
const holders: Server[] = [];
afterEach(async () => {
  await Promise.all(holders.splice(0).map(closeServer));
  for (const m of mgrs.splice(0)) {
    for (const id of m.liveEnvIds()) await m.stop({ envId: id, reason: 'stopped' });
    m.shutdown();
  }
});

const last = (sent: Sent[], envId: string) =>
  [...sent].reverse().find((s) => s.type === 'run.status' && s.payload.envId === envId)?.payload;
const healthy = (sent: Sent[], envId: string) => last(sent, envId)?.state === 'healthy';
const portOf = (sent: Sent[], envId: string) => last(sent, envId)?.services[0]?.ports[0]?.port as number;

describe('ports of an environment', () => {
  it('gives two environments of the same plan different ports, each with its own variables and URLs', async () => {
    const t = await setup();
    const wanted = t.port;
    const plan = t.planWith(
      { default: wanted, envVar: 'AOM_PORT' },
      // a literal port in the health check: it must follow the allocated port
      { kind: 'http', url: `http://127.0.0.1:${wanted}/`, expect: '2xx' },
    );
    const a = t.start(plan);
    await waitUntil(() => healthy(t.sent, a), 12000, 'the first environment');
    const b = t.start(plan);
    await waitUntil(() => healthy(t.sent, b), 12000, 'the second environment');

    const pa = portOf(t.sent, a);
    const pb = portOf(t.sent, b);
    expect(pa).toBe(wanted);
    expect(pb).not.toBe(pa);
    for (const [id, port] of [
      [a, pa],
      [b, pb],
    ] as const) {
      const body = (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as Record<string, string>;
      expect(body.PORT).toBe(String(port));
      expect(body.WEB_PORT).toBe(String(port));
      expect(body.BASE_URL).toBe(`http://localhost:${port}`);
      expect(t.mgr.testEnvironment(id)?.urls).toEqual({
        baseUrl: `http://localhost:${port}`,
        apiUrl: `http://localhost:${port}`,
      });
    }
  }, 40000);

  it('queues a second environment for a fixed port, starts it after the first stopped, and never stops the first', async () => {
    const t = await setup();
    const plan = t.planWith({ default: t.port }); // no variable: the port cannot move
    const a = t.start(plan, { cardRef: 'GWP-77', purpose: 'test' });
    await waitUntil(() => healthy(t.sent, a), 12000, 'the first environment');
    const b = t.start(plan, { cardRef: 'GWP-80', purpose: 'test' });

    await waitUntil(() => last(t.sent, b)?.state === 'queued', 12000, 'the queue');
    const q = last(t.sent, b)!;
    expect(q.activity).toBe('waiting for the environment of GWP-77 to stop');
    expect(q.waitingFor).toMatchObject({ envId: a, label: 'GWP-77', ports: [t.port] });
    expect(t.mgr.testEnvironment(b)?.queue?.label).toBe('GWP-77');
    await new Promise((r) => setTimeout(r, 400));
    expect(healthy(t.sent, a)).toBe(true); // the holder is left alone
    expect(last(t.sent, b)?.state).toBe('queued');

    await t.mgr.stop({ envId: a, reason: 'verdict' });
    await waitUntil(() => healthy(t.sent, b), 12000, 'the queued environment to start by itself');
    expect(portOf(t.sent, b)).toBe(t.port);
    expect(last(t.sent, b)?.waitingFor).toBeUndefined();
  }, 60000);

  it('names a process outside the environments and gives up after the limit', async () => {
    const t = await setup({ queueExternalMs: 500 });
    // the busy port: this test holds it itself and afterEach releases it
    const { server: holder, port } = await listenLoopback();
    holders.push(holder);
    const id = t.start(t.planWith({ default: port }));
    await waitUntil(() => last(t.sent, id)?.state === 'queued', 12000, 'the queue');
    expect(last(t.sent, id)?.waitingFor).toMatchObject({ external: true, ports: [port] });
    await waitUntil(() => t.sent.some((s) => s.type === 'run.replay.failed'), 12000, 'the give-up');
    expect(t.sent.find((s) => s.type === 'run.replay.failed')?.payload.reason).toContain(
      `port ${port} is held by a process outside the environments`,
    );
  }, 40000);
});

describe('port allocator and text helpers', () => {
  it('skips held and excluded ports', async () => {
    const alloc = new PortAllocator({ from: 47000, to: 47010 }, async () => true);
    const a = await alloc.pick(5173, new Set([5173]), true);
    const b = await alloc.pick(5173, new Set([5173, a?.port as number]), true, new Set([47001]));
    expect(a?.moved).toBe(true);
    expect(b?.port).not.toBe(a?.port);
    expect(b?.port).not.toBe(47001);
    expect(await alloc.pick(5173, new Set([5173]), false)).toBeNull();
  });

  it('rewrites only loopback URLs of ports that moved', () => {
    const moved = [{ wanted: 4600, port: 24000 }];
    expect(rewriteLoopbackPorts('http://127.0.0.1:4600/api', moved)).toBe('http://127.0.0.1:24000/api');
    expect(rewriteLoopbackPorts('http://localhost:4600', moved)).toBe('http://localhost:24000');
    expect(rewriteLoopbackPorts('http://example.com:4600', moved)).toBe('http://example.com:4600');
    expect(rewriteLoopbackPorts('http://localhost:46000', moved)).toBe('http://localhost:46000');
    expect(rewriteLoopbackPorts('http://localhost:4600', [])).toBe('http://localhost:4600');
  });

  it('falls back to the standard variables in templates', () => {
    const own = { ports: [{ name: 'http', port: 1 }] };
    expect(substitute('${WEB_PORT}/${http}/${PORT}', own, new Map(), { WEB_PORT: '2', PORT: '1' })).toBe(
      '2/1/1',
    );
    expect(substitute('${NOPE}', own, new Map())).toBe('${NOPE}');
  });
});
