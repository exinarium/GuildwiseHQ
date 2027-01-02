import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CARD_LABEL,
  KEEP_REASON_LABEL,
  KEEP_UNTIL_LABEL,
  LABEL,
  REQUEST_LABEL,
} from '../src/box/docker-proxy.ts';
import { type DockerCall, type RunEnvStates, scanContainers } from '../src/devops/containers.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunManager, type RunManagerDeps } from '../src/runs/manager.ts';
import {
  dockerNames,
  ownerOf,
  RUN_CARD_LABEL,
  RUN_ENV_LABEL,
  RUN_RUNNER_LABEL,
  type RunOwner,
  removeRunContainers,
  withRunLabels,
} from '../src/runs/run-containers.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { cleanupTmp, makeRepo, tmp } from './helpers.ts';

cleanupTmp();

const INST = 'inst-1';
const NOW = Date.now();

interface Fake {
  Id: string;
  name: string;
  created: number;
  Labels: Record<string, string>;
  ports?: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
  deleteStatus?: number;
}

/** A tiny Docker daemon: lists everything, stops, deletes (404 when already gone). */
function daemon(initial: Fake[]) {
  const all = [...initial];
  const calls: string[] = [];
  let listStatus = 200;
  const api: DockerCall = async (method, path) => {
    calls.push(`${method} ${path}`);
    const [route = ''] = path.split('?');
    if (method === 'GET' && route === '/containers/json') {
      if (listStatus !== 200) return { status: listStatus, json: null };
      return {
        status: 200,
        json: all.map((c) => ({
          Id: c.Id,
          Names: [`/${c.name}`],
          Image: 'img',
          Created: Math.floor(c.created / 1000),
          State: 'running',
          Labels: c.Labels,
          Ports: c.ports ?? [],
        })),
      };
    }
    if (method === 'POST' && route.endsWith('/stop')) return { status: 204, json: null };
    if (method === 'DELETE') {
      const id = route.split('/')[2];
      const i = all.findIndex((c) => c.Id === id);
      if (i < 0) return { status: 404, json: null };
      const c = all[i] as Fake;
      if (c.deleteStatus) return { status: c.deleteStatus, json: null };
      all.splice(i, 1);
      return { status: 204, json: null };
    }
    return { status: 500, json: null };
  };
  return {
    api,
    calls,
    left: () => all.map((c) => c.name),
    deleted: () => calls.filter((c) => c.startsWith('DELETE')),
    failList: (s: number) => {
      listStatus = s;
    },
    find: (name: string) => all.find((c) => c.name === name),
  };
}

const mk = (name: string, labels: Record<string, string> = {}, extra: Partial<Fake> = {}): Fake => ({
  Id: `${name}-id`.padEnd(20, '0'),
  name,
  created: NOW - 60_000,
  Labels: labels,
  ...extra,
});
const runLabels = (envId: string, card?: string): Record<string, string> => ({
  [RUN_ENV_LABEL]: envId,
  [RUN_RUNNER_LABEL]: INST,
  ...(card ? { [RUN_CARD_LABEL]: card } : {}),
});
const log = { info() {}, warn() {} };
/** ownerOf on a fake container as the daemon lists it. */
const ownerOfF = (f: Fake, owners: RunOwner[], instance: string) =>
  ownerOf(
    {
      id: f.Id,
      name: f.name,
      image: 'img',
      createdAt: f.created,
      state: 'running',
      labels: f.Labels,
      ports: [],
    },
    owners,
    instance,
  );

describe('GWP-277: labels and names of run commands', () => {
  const L = { [RUN_ENV_LABEL]: 'e1' };
  it.each([
    [
      ['docker', 'run', '-d', 'postgres'],
      ['docker', 'run', '--label', 'guildwise.run.env=e1', '-d', 'postgres'],
    ],
    [
      ['docker', 'container', 'run', 'pg'],
      ['docker', 'container', 'run', '--label', 'guildwise.run.env=e1', 'pg'],
    ],
    [
      ['docker', 'create', 'pg'],
      ['docker', 'create', '--label', 'guildwise.run.env=e1', 'pg'],
    ],
    [
      ['docker', '--context', 'x', 'run', 'pg'],
      ['docker', '--context', 'x', 'run', '--label', 'guildwise.run.env=e1', 'pg'],
    ],
    [
      ['/usr/bin/podman', 'run', 'pg'],
      ['/usr/bin/podman', 'run', '--label', 'guildwise.run.env=e1', 'pg'],
    ],
  ])('labels %j', (argv, want) => {
    expect(withRunLabels(argv, L)).toEqual(want);
  });

  it.each([
    [['docker', 'compose', 'up', '-d']],
    [['docker', 'exec', 'pg', 'psql']],
    [['bash', '-c', 'docker run pg']],
    [['docker', 'build', '.']],
    [['docker']],
  ])('leaves %j unchanged', (argv) => {
    expect(withRunLabels(argv, L)).toEqual(argv);
  });

  it('reads exact --name values of run/create only', () => {
    expect(dockerNames(['docker', 'run', '-d', '--name', 'gwp9-pg', 'postgres'])).toEqual(['gwp9-pg']);
    expect(dockerNames(['docker', 'run', '--name=gwp9-mail', 'mailpit'])).toEqual(['gwp9-mail']);
    expect(dockerNames(['docker', 'exec', '--name', 'x'])).toEqual([]);
  });
});

describe('GWP-277: which containers belong to an environment', () => {
  const owner: RunOwner = {
    envId: 'env-a',
    createdAt: NOW - 3600_000,
    endedAt: NOW - 600_000,
    worktrees: ['/w/run-aaaa/toy'],
    names: ['gwp9-pg'],
    requestId: 'req-a',
    cardRef: 'GWP-9',
  };
  it('by label, compose folder, request and exact name within its lifetime', () => {
    expect(ownerOfF(mk('x', runLabels('env-a')), [owner], INST)?.by).toBe('label');
    expect(
      ownerOfF(mk('x', { 'com.docker.compose.project.working_dir': '/w/run-aaaa/toy/infra' }), [owner], INST)
        ?.by,
    ).toBe('compose');
    expect(ownerOfF(mk('x', { [LABEL]: INST, [REQUEST_LABEL]: 'req-a' }), [owner], INST)?.by).toBe('request');
    expect(ownerOfF(mk('gwp9-pg', {}, { created: NOW - 1800_000 }), [owner], INST)?.by).toBe('name');
  });
  it('never another runner, a recipe/CI service, a prefix or a same name outside the lifetime', () => {
    expect(
      ownerOfF(mk('x', { ...runLabels('env-a'), [RUN_RUNNER_LABEL]: 'other' }), [owner], INST),
    ).toBeNull();
    expect(
      ownerOfF(mk('gwp9-pg', { [LABEL]: 'other' }, { created: NOW - 1800_000 }), [owner], INST),
    ).toBeNull();
    expect(
      ownerOfF(
        mk('gwp9-pg', { [LABEL]: INST, 'guildwise.project': 'p' }, { created: NOW - 1800_000 }),
        [owner],
        INST,
      ),
    ).toBeNull();
    expect(ownerOfF(mk('gwp9-pg2', {}, { created: NOW - 1800_000 }), [owner], INST)).toBeNull();
    expect(ownerOfF(mk('gwp9-pg', {}, { created: NOW - 5 * 3600_000 }), [owner], INST)).toBeNull();
    expect(ownerOfF(mk('gwp9-pg', {}, { created: NOW }), [owner], INST)).toBeNull();
  });
  it('removes its containers once, idempotently, and reports a failure without throwing', async () => {
    const d = daemon([
      mk('gwp9-pg', {}, { created: NOW - 1800_000 }),
      mk('pg-labelled', runLabels('env-a')),
      mk('other', runLabels('env-b')),
      mk('ci', { [LABEL]: INST, 'guildwise.role': 'ci' }),
    ]);
    const r = await removeRunContainers(d.api, owner, { instance: INST, log });
    expect(r.removed.map((x) => x.name).sort()).toEqual(['gwp9-pg', 'pg-labelled']);
    expect(d.left()).toEqual(['other', 'ci']);
    expect(d.deleted().every((c) => c.includes('force=true&v=true'))).toBe(true);
    const again = await removeRunContainers(d.api, owner, { instance: INST, log });
    expect(again).toEqual({ removed: [], failed: [] });
    d.failList(500);
    const broken = await removeRunContainers(d.api, owner, { instance: INST, log });
    expect(broken.listError).toContain('HTTP 500');
  });
  it("leaves a still active request's containers to that request", async () => {
    const d = daemon([mk('kept', { [LABEL]: INST, [REQUEST_LABEL]: 'req-a' })]);
    const r = await removeRunContainers(d.api, owner, { instance: INST, log, activeRequest: () => true });
    expect(r.removed).toEqual([]);
    expect(d.left()).toEqual(['kept']);
  });
});

// ------------------------------------------------------------------------------------------ the stop paths

const mgrs: RunManager[] = [];
afterEach(() => {
  for (const m of mgrs.splice(0)) m.shutdown();
});

function setup(d: ReturnType<typeof daemon> | null, over: Partial<RunManagerDeps> = {}) {
  const repo = makeRepo();
  const root = tmp();
  const paths = runnerPaths(root);
  mkdirSync(paths.worktrees, { recursive: true });
  const sent: Array<{ type: string; payload: Record<string, any> }> = [];
  const mgr = new RunManager({
    paths,
    findRepo: async () => ({ localPath: repo.clone }),
    send: (type, payload) => sent.push({ type, payload }),
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 4,
    launcher: new ServiceLauncher({ noScope: true }),
    portRange: () => ({ from: 47000, to: 47400 }),
    localDockerOff: () => [],
    checkPorts: async () => [],
    docker: () => (d ? { api: d.api, instance: INST } : null),
    timing: { stopGraceMs: 200 },
    ...over,
  });
  mgrs.push(mgr);
  return { mgr, sent, repo };
}

async function startDockerEnv(t: ReturnType<typeof setup>, cardRef = 'GWP-9') {
  const envId = randomUUID();
  await t.mgr.startEnv({
    envId,
    projectId: randomUUID(),
    projectKey: 'GWP',
    projectName: 'Toy',
    purpose: 'test',
    cardRef,
    requestId: randomUUID(),
    sources: [
      { repoId: randomUUID(), name: 'toy', remoteUrlNormalized: t.repo.remoteNormalized, branch: 'main' },
    ],
    services: [],
    portRange: { from: 47000, to: 47400 },
    ttlAt: new Date(Date.now() + 3600_000).toISOString(),
    allowDocker: true,
  } as never);
  const env = (t.mgr as unknown as { envs: Map<string, any> }).envs.get(envId);
  // what a setup step recorded: a detached Postgres with a fixed name (it returned at once)
  env.steps.push({
    name: 'pg',
    repoId: env.sources[0]?.repoId ?? 'r',
    cwd: '.',
    cmd: [
      'docker',
      'run',
      '-d',
      '--name',
      `gwp-${envId.slice(0, 4)}-pg`,
      '-p',
      '127.0.0.1:55432:5432',
      'postgres',
    ],
    timeoutSec: 60,
    when: 'always',
    status: 'ok',
    startedAt: Date.now(),
    logFile: '/dev/null',
  });
  return { envId, env };
}

const lastStatus = (t: ReturnType<typeof setup>, envId: string) =>
  [...t.sent].reverse().find((s) => s.type === 'run.status' && s.payload.envId === envId)?.payload;

describe('GWP-277: every stop removes the environment containers', () => {
  it('a normal stop removes exactly its own containers, and a second stop succeeds', async () => {
    const t = setup(daemon([]));
    const { envId, env } = await startDockerEnv(t);
    const other = randomUUID();
    const list = [
      mk(`gwp-${envId.slice(0, 4)}-pg`, {}, { created: Date.now() }),
      mk('mail', runLabels(envId, 'GWP-9')),
      mk('other-env', runLabels(other)),
      mk('unrelated', {}),
    ];
    const d2 = daemon(list);
    (t.mgr as unknown as { deps: RunManagerDeps }).deps.docker = () => ({ api: d2.api, instance: INST });
    expect(env.allowDocker).toBe(true);

    await t.mgr.stop({ envId, reason: 'verdict' });

    expect(lastStatus(t, envId)?.state).toBe('stopped');
    expect(d2.left()).toEqual(['other-env', 'unrelated']);
    expect(d2.deleted()).toHaveLength(2);

    await t.mgr.stop({ envId, reason: 'stopped' });
    expect(lastStatus(t, envId)?.state).toBe('stopped');
  });

  it.each([
    ['failed', 'not_ready', 'it did not become ready'],
    ['stopped', 'runner_restarted', 'The runner restarted and the services were not running any more.'],
  ] as const)('the %s / %s path removes them too', async (state, reason, error) => {
    const t = setup(null);
    const { envId } = await startDockerEnv(t);
    const d = daemon([mk('mail', runLabels(envId)), mk('keep-me', runLabels(randomUUID()))]);
    (t.mgr as unknown as { deps: RunManagerDeps }).deps.docker = () => ({ api: d.api, instance: INST });
    const env = (t.mgr as unknown as { envs: Map<string, any> }).envs.get(envId);
    await (t.mgr as unknown as { finish(...a: unknown[]): Promise<void> }).finish(env, state, reason, error);
    expect(d.left()).toEqual(['keep-me']);
    expect(lastStatus(t, envId)?.state).toBe(state);
    expect(lastStatus(t, envId)?.stopProblem).toBeUndefined();
  });

  it('a container that cannot be removed is failed-to-stop with the reason; Stop again clears it', async () => {
    const t = setup(null);
    const { envId } = await startDockerEnv(t);
    const stuck = mk('mail', runLabels(envId), { deleteStatus: 500 });
    const d = daemon([stuck]);
    (t.mgr as unknown as { deps: RunManagerDeps }).deps.docker = () => ({ api: d.api, instance: INST });

    await t.mgr.stop({ envId, reason: 'verdict' });

    let st = lastStatus(t, envId)!;
    expect(st.state).toBe('failed');
    expect(st.stopProblem.containers).toEqual([{ name: 'mail', error: 'HTTP 500' }]);
    expect(st.error).toContain('container mail could not be removed: HTTP 500');

    stuck.deleteStatus = undefined;
    await t.mgr.stop({ envId, reason: 'stopped' });
    st = lastStatus(t, envId)!;
    expect(st.state).toBe('stopped');
    expect(st.stopProblem).toBeUndefined();
    expect(d.left()).toEqual([]);
  });

  it('Docker out of reach is a stop problem, never stopped', async () => {
    const t = setup(null);
    const { envId } = await startDockerEnv(t);
    await t.mgr.stop({ envId, reason: 'verdict' });
    const st = lastStatus(t, envId)!;
    expect(st.state).toBe('failed');
    expect(st.error).toContain('Docker is not available');
  });

  it('adds the run labels to the launched docker command only', async () => {
    const t = setup(daemon([]));
    const { envId } = await startDockerEnv(t, 'GWP-9');
    const env = (t.mgr as unknown as { envs: Map<string, any> }).envs.get(envId);
    const launch = (t.mgr as unknown as { launch(...a: unknown[]): Promise<{ cmd: string; args: string[] }> })
      .launch;
    const argv = ['docker', 'run', '--name', 'x', 'postgres'];
    const r = await launch.call(t.mgr, env, argv, {}, { docker: true });
    expect([r.cmd, ...r.args]).toEqual([
      'docker',
      'run',
      '--label',
      `guildwise.run.env=${envId}`,
      '--label',
      `guildwise.run.runner=${INST}`,
      '--label',
      'guildwise.run.card=GWP-9',
      '--name',
      'x',
      'postgres',
    ]);
    expect(argv).toEqual(['docker', 'run', '--name', 'x', 'postgres']);
  });
});

// ------------------------------------------------------------------------------------------ hygiene

describe('GWP-277: hygiene sweeps containers of ended test environments', () => {
  const stoppedEnv = randomUUID();
  const goneEnv = randomUUID();
  const runningEnv = randomUUID();
  const startingEnv = randomUUID();
  const reqOfStopped = randomUUID();
  const fixtures = (): Fake[] => [
    mk('gwp236-pg', runLabels(stoppedEnv, 'GWP-236'), {
      ports: [{ IP: '127.0.0.1', PrivatePort: 5432, PublicPort: 55432, Type: 'tcp' }],
    }),
    mk('gwp236-mail', runLabels(stoppedEnv, 'GWP-236')),
    mk('gwp240-pg', runLabels(goneEnv, 'GWP-240')),
    mk('gwp247-pg', {
      [LABEL]: INST,
      [REQUEST_LABEL]: reqOfStopped,
      [CARD_LABEL]: 'GWP-247',
      [KEEP_UNTIL_LABEL]: new Date(NOW + 86_400_000).toISOString(),
      [KEEP_REASON_LABEL]: 'test site',
    }),
    mk('gwp259-pg', runLabels(runningEnv, 'GWP-259')),
    mk('gwp266-pg', runLabels(startingEnv, 'GWP-266')),
    mk('unrelated', {}),
    mk('ci-pg', { [LABEL]: INST, 'guildwise.role': 'ci' }),
    mk('recipe-pg', { [LABEL]: INST, 'guildwise.project': 'p' }),
    mk('other-runner', { ...runLabels(stoppedEnv), [RUN_RUNNER_LABEL]: 'other' }),
  ];
  const states = (): RunEnvStates => ({
    envs: {
      [stoppedEnv]: { state: 'stopped', cardRef: 'GWP-236' },
      [goneEnv]: null,
      [runningEnv]: { state: 'healthy', cardRef: 'GWP-259' },
      [startingEnv]: { state: 'starting', cardRef: 'GWP-266' },
    },
    requests: { [reqOfStopped]: { envId: randomUUID(), state: 'failed', cardRef: 'GWP-247' } },
  });
  const envOf = (c: { labels: Record<string, string> }) => {
    const id = c.labels[RUN_ENV_LABEL];
    return id && c.labels[RUN_RUNNER_LABEL] === INST && !c.labels['guildwise.project']
      ? { envId: id, ...(c.labels[RUN_CARD_LABEL] ? { cardRef: c.labels[RUN_CARD_LABEL] } : {}) }
      : null;
  };
  const scan = (d: ReturnType<typeof daemon>, s: () => Promise<RunEnvStates>, live: string[] = []) =>
    scanContainers(d.api, {
      instance: INST,
      now: () => NOW,
      log,
      activeRequestIds: new Set(),
      runOwnedPorts: new Set(),
      requestStates: async () => ({}),
      runEnvs: { envOf, liveEnvIds: () => new Set(live), states: s },
    });

  it('removes stopped, failed and gone environments’ containers and reports each with its card', async () => {
    const d = daemon(fixtures());
    const r = await scan(d, async () => states());
    expect(r.removed.map((x) => [x.name, x.cardRef]).sort()).toEqual([
      ['gwp236-mail', 'GWP-236'],
      ['gwp236-pg', 'GWP-236'],
      ['gwp240-pg', 'GWP-240'],
      ['gwp247-pg', 'GWP-247'],
    ]);
    expect(r.removed.find((x) => x.name === 'gwp236-pg')?.ports).toEqual(['127.0.0.1:55432->5432/tcp']);
    expect(r.removed.find((x) => x.name === 'gwp236-pg')?.envId).toBe(stoppedEnv);
    expect(d.left()).toEqual(['gwp259-pg', 'gwp266-pg', 'unrelated', 'ci-pg', 'recipe-pg', 'other-runner']);
    // a second pass finds nothing more and does not throw
    const again = await scan(d, async () => states());
    expect(again.removed).toEqual([]);
    expect(d.left()).toHaveLength(6);
  });

  it('never removes when the server cannot be asked, or when the environment is live here', async () => {
    const d = daemon(fixtures());
    const r = await scan(d, async () => {
      throw new Error('offline');
    });
    expect(r.removed).toEqual([]);
    expect(d.left()).toHaveLength(10);
    const r2 = await scan(d, async () => states(), [stoppedEnv, goneEnv]);
    expect(r2.removed.map((x) => x.name)).toEqual(['gwp247-pg']);
    expect(d.left()).toContain('gwp236-pg');
  });

  it('a removal that fails is listed as run_env_ended', async () => {
    const d = daemon([mk('gwp236-pg', runLabels(stoppedEnv, 'GWP-236'), { deleteStatus: 500 })]);
    const r = await scan(d, async () => states());
    expect(r.removed).toEqual([]);
    expect(r.findings.map((f) => [f.name, f.why])).toEqual([['gwp236-pg', 'run_env_ended']]);
  });
});
