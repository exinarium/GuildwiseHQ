import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RunDockerOff, runDockerAccess, runDockerLine, runDockerOffText } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { ensurePolicyKey, readPolicyKey, seal } from '../src/policy/integrity.ts';
import { cliHint, resetCliHint } from '../src/policy/local-command.ts';
import { DEFAULT_POLICY, PolicySchema } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { localRunDockerOff } from '../src/runs/docker-local.ts';
import { RunManager, type RunManagerDeps } from '../src/runs/manager.ts';
import { ServiceLauncher } from '../src/runs/sandbox.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const policyOf = (over: Record<string, unknown> = {}) =>
  PolicySchema.parse({ ...DEFAULT_POLICY, setupDone: true, docker: 'rootless', ...over });
const ceilingOf = (docker: boolean) => ({ docker, mountRoots: [], containerEgress: false });

describe('the local side of run-environment Docker', () => {
  it('is open at the defaults: ceiling yes, a Docker mode, setup done', () => {
    expect(localRunDockerOff(policyOf())).toEqual([]);
  });
  it('is closed by the ceiling, by Docker mode none and by setup not done', () => {
    expect(localRunDockerOff(policyOf({ ceiling: ceilingOf(false) }))).toEqual(['ceiling']);
    expect(localRunDockerOff(policyOf({ docker: 'none' }))).toEqual(['docker_none']);
    expect(localRunDockerOff(policyOf({ setupDone: false }))).toEqual(['setup']);
  });
});

describe('project switch x local ceiling', () => {
  const cases: Array<[boolean, boolean, string[]]> = [
    [true, true, []],
    [false, true, ['project']],
    [true, false, ['ceiling']],
    [false, false, ['project', 'ceiling']],
  ];
  for (const [project, ceiling, off] of cases)
    it(`project=${project} ceiling=${ceiling}: ${off.length ? `off: ${off.join(', ')}` : 'allowed'}`, () => {
      const a = runDockerAccess(project, localRunDockerOff(policyOf({ ceiling: ceilingOf(ceiling) })));
      expect(a).toEqual({ allowed: off.length === 0, off });
    });
  it('Docker mode none and setup pending refuse even with both switches on', () => {
    const none = runDockerAccess(true, localRunDockerOff(policyOf({ docker: 'none' })));
    expect(none).toEqual({ allowed: false, off: ['docker_none'] });
    const pending = runDockerAccess(true, localRunDockerOff(policyOf({ setupDone: false })));
    expect(pending).toEqual({ allowed: false, off: ['setup'] });
  });
  it('the project switch points at the Environments page, not the old "Run & test" place', () => {
    const text = runDockerOffText(['project']);
    expect(text).toContain(
      'Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"',
    );
    expect(text).not.toMatch(/Run & test/);
    expect(text).not.toMatch(/Project settings/);
    const both = runDockerOffText(['project', 'ceiling']);
    expect(both).toContain('Environments > Your app > Notes for DevOps (technical details)');
    expect(both).toContain('Approvals on this computer');
  });
  it('the line and the words name each switch and where to change it', () => {
    expect(runDockerLine({ allowed: true, off: [] })).toBe(
      'Docker: allowed (docker/compose steps run outside the private space)',
    );
    expect(runDockerLine(null)).toBeNull();
    expect(runDockerLine({ allowed: false, off: ['project'] })).toContain('Branch code may use Docker');
    const ceiling = runDockerOffText(['ceiling']);
    expect(ceiling).toContain('--ceiling-docker');
    expect(ceiling).not.toContain('Branch code may use Docker');
    expect(runDockerLine({ allowed: false, off: ['project', 'ceiling'] })).toMatch(
      /Branch code may use Docker[\s\S]*--ceiling-docker/,
    );
  });
});

interface Sent {
  type: string;
  payload: Record<string, any>;
}

function setup(over: Partial<RunManagerDeps> = {}) {
  const repo = makeRepo();
  writeFileSync(join(repo.clone, 'BUILD.md'), '# build\n');
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'build']);
  const paths = runnerPaths(tmp());
  mkdirSync(paths.worktrees, { recursive: true });
  const sent: Sent[] = [];
  const base = 43000 + Math.floor(Math.random() * 1000);
  const mgr = new RunManager({
    paths,
    findRepo: async () => ({ localPath: repo.clone }),
    send: (type, payload) => sent.push({ type, payload }),
    log: { info() {}, warn() {}, error() {} },
    maxEnvironments: () => 2,
    launcher: new ServiceLauncher({ noScope: true }),
    portRange: () => ({ from: base, to: base + 300 }),
    ...over,
  });
  const envId = randomUUID();
  const requestId = randomUUID();
  const start = (allowDocker: boolean) => ({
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
    portRange: { from: base, to: base + 300 },
    ttlAt: new Date(Date.now() + 3600_000).toISOString(),
    allowDocker,
  });
  return { mgr, sent, envId, requestId, start };
}

const mgrs: RunManager[] = [];
afterEach(async () => {
  for (const m of mgrs.splice(0)) {
    for (const id of m.liveEnvIds()) await m.stop({ envId: id, reason: 'stopped' });
    m.shutdown();
  }
});

describe('a `docker compose up` step through the run manager', () => {
  // the places to change a switch name this runner's own command (a named runner with its short command here)
  beforeEach(() => resetCliHint('guildwise-runner-uat'));
  afterEach(() => resetCliHint());
  const combos: Array<{ name: string; project: boolean; local: RunDockerOff[]; want: string[] }> = [
    { name: 'both on', project: true, local: [], want: [] },
    { name: 'project off', project: false, local: [], want: ['project'] },
    { name: 'local ceiling off', project: true, local: ['ceiling'], want: ['ceiling'] },
    { name: 'both off', project: false, local: ['ceiling'], want: ['project', 'ceiling'] },
    { name: 'Docker mode none', project: true, local: ['docker_none'], want: ['docker_none'] },
    { name: 'setup pending', project: true, local: ['setup'], want: ['setup'] },
  ];
  for (const c of combos)
    it(c.name, async () => {
      const t = setup({ localDockerOff: () => c.local });
      mgrs.push(t.mgr);
      await t.mgr.startEnv(t.start(c.project));
      const caller = { requestId: t.requestId, declared: [] as never[] };
      const r = (await t.mgr.rpc(
        t.envId,
        'run.step',
        { name: 'up', cmd: ['docker', 'compose', 'up'] },
        caller,
      )) as any;
      const info = ((await t.mgr.rpc(t.envId, 'run.info', {}, caller)) as any).result.message as string;
      const last = [...t.sent].reverse().find((s) => s.type === 'run.status')?.payload;
      if (c.want.length === 0) {
        // it was not refused (docker may be missing here: the step then fails, which is fine)
        expect(r.ok).toBe(true);
        expect(JSON.stringify(r)).not.toContain('not allowed');
        expect(info).toContain('Docker: allowed');
        expect(last?.docker).toEqual({ allowed: true, off: [] });
        return;
      }
      expect(r.ok).toBe(false);
      expect(r.error).toContain('this command uses Docker');
      expect(r.error).toContain(runDockerOffText(c.want as RunDockerOff[], cliHint));
      expect(r.error).not.toMatch(/Run & test/);
      if (c.want.includes('project'))
        expect(r.error).toContain(
          'Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker"',
        );
      expect(info).toContain('Docker: not allowed');
      expect(info).toContain(runDockerOffText(c.want as RunDockerOff[], cliHint));
      expect(last?.docker).toEqual({ allowed: false, off: c.want });
      // only the switches that are off are named
      if (!c.want.includes('project')) expect(r.error).not.toContain('Branch code may use Docker');
      if (!c.want.includes('ceiling')) expect(r.error).not.toContain('--ceiling-docker');
      else expect(r.error).toContain('`guildwise-runner-uat setup --ceiling-docker on`');
      expect(r.error).not.toMatch(/`guildwise-runner setup/);
    });

  it('without a local check wired in, Docker is closed', async () => {
    const t = setup();
    mgrs.push(t.mgr);
    await t.mgr.startEnv(t.start(true));
    const r = (await t.mgr.rpc(
      t.envId,
      'run.step',
      { name: 'up', cmd: ['docker', 'compose', 'up'] },
      { requestId: t.requestId, declared: [] as never[] },
    )) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('--ceiling-docker');
  });
});

describe('a sealed policy that still holds the removed `allowDocker` key', () => {
  it('loads, the key is not read, and the next write drops it', () => {
    const dir = tmp();
    const store = new PolicyStore(dir);
    ensurePolicyKey(dir);
    store.update((p) => ({ ...p, setupDone: true, docker: 'rootless' }), { dockerChange: true });
    // what an older runner wrote: the key in the body, sealed over the raw body
    const { integrity: _i, ...body } = JSON.parse(readFileSync(store.file, 'utf8'));
    const key = readPolicyKey(dir) as Buffer;
    writeFileSync(store.file, `${JSON.stringify(seal(key, { ...body, allowDocker: true }), null, 2)}\n`);

    const r = new PolicyStore(dir).read();
    expect(r.error).toBeNull();
    expect('allowDocker' in r.policy).toBe(false);
    expect(localRunDockerOff(r.policy)).toEqual([]);

    new PolicyStore(dir).update((p) => p);
    expect(readFileSync(store.file, 'utf8')).not.toContain('allowDocker');
    expect(new PolicyStore(dir).read().error).toBeNull();
  });
});
