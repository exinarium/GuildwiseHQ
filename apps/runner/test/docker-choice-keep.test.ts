import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  dockerChoiceNotice,
  missingDockerSocket,
  readDockerChoice,
  writeDockerChoice,
} from '../src/policy/docker-env.ts';
import { DEFAULT_POLICY, type Policy } from '../src/policy/schema.ts';
import { decideStartup } from '../src/policy/startup.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { parseSetupOptions, type RawSetupFlags, SetupError } from '../src/setup/options.ts';
import { policyPath, readPolicy, writePolicy } from '../src/setup/policy-file.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { runSetup, type SetupDeps } from '../src/setup/setup.ts';
import type { Executor } from '../src/toolchain/exec.ts';
import { applyChange } from '../src/window/api.ts';
import { cleanupTmp } from './helpers.ts';

afterAll(cleanupTmp);

const SHARED_SOCK = '/run/docker-svc/docker.sock';
const SHARED: Partial<Policy> = {
  docker: 'shared',
  dockerHost: `unix://${SHARED_SOCK}`,
  sharedDocker: { socket: SHARED_SOCK, group: 'dsvc', acceptedAt: '2026-11-30T08:00:00.000Z' },
};
const ROOTLESS: Partial<Policy> = { docker: 'rootless' };

const exec: Executor = { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) };
const opts = (raw: RawSetupFlags = {}) => parseSetupOptions({ yes: true, ...raw }, {});

function world(p: Partial<Policy>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gw-dchoice-')));
  const dataRoot = join(home, '.aom-runner');
  mkdirSync(dataRoot, { recursive: true });
  const file = policyPath(home);
  writePolicy(file, { ...DEFAULT_POLICY, setupDone: true, ...p });
  const out: string[] = [];
  const deps = (over: Partial<SetupDeps> = {}): SetupDeps => ({
    home,
    uid: 990,
    username: 'guildwise-runner',
    platform: 'linux',
    dataRoot,
    prompter: null,
    out: (l) => out.push(l),
    exec,
    skipT12Check: true,
    ...over,
  });
  const dockerOf = () => {
    const q = readPolicy(file);
    return JSON.stringify([q.docker, q.dockerHost ?? null, q.sharedDocker ?? null]);
  };
  return { home, file, out, deps, dockerOf, bytes: () => readFileSync(file, 'utf8') };
}

const typing = (answer: string): Prompter => ({
  confirm: async (_q, d) => d,
  choose: async (_q, _c, d) => d,
  text: async () => answer,
  secret: async () => '',
});

describe('setup keeps the Docker choice on a re-run', () => {
  for (const [name, p] of [
    ['shared', SHARED],
    ['rootless', ROOTLESS],
  ] as const) {
    it(`without Docker flags a ${name} policy keeps docker, dockerHost and sharedDocker`, async () => {
      const w = world(p);
      const before = w.dockerOf();
      const r = await runSetup(w.deps(), opts());
      expect(r.wrote).toBe(true);
      expect(w.dockerOf()).toBe(before);
      expect(w.out.join('\n')).toContain('unchanged');
    });
  }

  it('the installer hints (--docker-found, --docker-socket) alone are no change', async () => {
    const w = world(SHARED);
    const before = w.dockerOf();
    await runSetup(w.deps(), opts({ dockerFound: 'own', dockerSocket: SHARED_SOCK }));
    expect(w.dockerOf()).toBe(before);
  });

  it('a rootless policy gains no sharedDocker', async () => {
    const w = world(ROOTLESS);
    await runSetup(w.deps(), opts({ dockerFound: 'shared', dockerSocket: SHARED_SOCK }));
    expect(readPolicy(w.file).sharedDocker).toBeUndefined();
    expect(readPolicy(w.file).docker).toBe('rootless');
  });
});

describe('a Docker mode change is explicit and accepted', () => {
  it('shared -> rootless without the acceptance: refused, file unchanged', async () => {
    const w = world(SHARED);
    const before = w.bytes();
    await expect(runSetup(w.deps(), opts({ docker: 'rootless' }))).rejects.toThrow(SetupError);
    expect(w.bytes()).toBe(before);
    expect(w.out.join('\n')).toContain(
      `Docker will change from shared (${SHARED_SOCK}) to rootless (/run/user/990/docker.sock)`,
    );
  });

  it('shared -> rootless with --accept-docker-change: applied, sharedDocker removed', async () => {
    const w = world(SHARED);
    await runSetup(w.deps(), opts({ docker: 'rootless', acceptDockerChange: true }));
    const q = readPolicy(w.file);
    expect(q.docker).toBe('rootless');
    expect(q.dockerHost).toBeUndefined();
    expect(q.sharedDocker).toBeUndefined();
    expect(w.out.join('\n')).toContain(
      `Docker will change from shared (${SHARED_SOCK}) to rootless (/run/user/990/docker.sock)`,
    );
  });

  it('the typed change-docker accepts; anything else declines', async () => {
    const yes = world(SHARED);
    await runSetup(yes.deps({ prompter: typing('change-docker') }), {
      ...opts({ docker: 'rootless' }),
      yes: false,
    });
    expect(readPolicy(yes.file).docker).toBe('rootless');
    const no = world(SHARED);
    const before = no.bytes();
    await expect(
      runSetup(no.deps({ prompter: typing('yes') }), { ...opts({ docker: 'rootless' }), yes: false }),
    ).rejects.toThrow(/Docker stays shared/);
    expect(no.bytes()).toBe(before);
  });

  it('rootless -> shared needs the shared-daemon acceptance; sharedDocker is not written by setup', async () => {
    const w = world(ROOTLESS);
    const before = w.bytes();
    await expect(
      runSetup(w.deps(), {
        ...opts({ docker: 'shared', dockerSocket: SHARED_SOCK, acceptSharedDaemon: true }),
        acceptSharedDaemon: false,
      }),
    ).rejects.toThrow(/Docker stays rootless/);
    expect(w.bytes()).toBe(before);
    await runSetup(w.deps(), opts({ docker: 'shared', dockerSocket: SHARED_SOCK, acceptSharedDaemon: true }));
    const q = readPolicy(w.file);
    expect(q.docker).toBe('shared');
    expect(q.dockerHost).toBe(`unix://${SHARED_SOCK}`);
    expect(q.sharedDocker).toBeUndefined(); // only `policy record-shared-docker` records it
    expect(w.out.join('\n')).toContain(
      'Docker will change from rootless (/run/user/990/docker.sock) to shared',
    );
  });

  it("a first setup keeps today's defaults", async () => {
    const w = world({ setupDone: false });
    await runSetup(w.deps(), opts());
    expect(readPolicy(w.file).docker).toBe('rootless');
  });
});

describe('the policy store never changes Docker by accident', () => {
  it('refuses a change of docker, dockerHost or sharedDocker unless it is the accepted one', () => {
    const w = world(SHARED);
    const store = new PolicyStore(dirname(w.file));
    expect(() =>
      store.update((p) => ({ ...p, docker: 'rootless', dockerHost: undefined, sharedDocker: undefined })),
    ).toThrow(/Docker choice/);
    expect(() => store.update((p) => ({ ...p, sharedDocker: undefined }))).toThrow(/Docker choice/);
    expect(w.dockerOf()).toBe(JSON.stringify(['shared', `unix://${SHARED_SOCK}`, SHARED.sharedDocker]));
    store.update((p) => ({ ...p, docker: 'none', dockerHost: undefined, sharedDocker: undefined }), {
      dockerChange: true,
    });
    expect(store.get().docker).toBe('none');
  });
});

describe('production replay 2026-12-02: a limit above the box, then the setup the step names', () => {
  for (const [name, p] of [
    ['shared', SHARED],
    ['rootless', ROOTLESS],
  ] as const) {
    it(`${name} stays ${name}`, async () => {
      const w = world(p);
      const before = w.dockerOf();
      const folder = realpathSync(mkdtempSync(join(tmpdir(), 'gw-playwright-')));
      const store = new PolicyStore(dirname(w.file));
      const ctx = {
        deps: { policy: store, log: { info() {}, warn() {}, error() {} } },
        dir: dirname(w.file),
        cli: 'guildwise-runner',
        port: 1,
        instanceName: 'prod',
        now: Date.now,
      } as never;
      // the ceiling is one of the twelve safety settings: it changes only after a touch of this computer's passkey
      const body = { action: 'ceiling.set', docker: false, containerEgress: false, mountRoots: [folder] };
      expect((await applyChange(ctx, 'dev', body)).status).toBe(403);
      expect(store.get().ceiling.mountRoots).not.toEqual([folder]);
      const res = await applyChange(ctx, 'dev', body, 'passkey');
      expect(res.status).toBe(200);
      expect(store.get().ceiling.mountRoots).toEqual([folder]);
      expect(w.dockerOf()).toBe(before);
      await runSetup(w.deps(), opts());
      expect(w.dockerOf()).toBe(before);
    });
  }
});

describe('a missing socket names the fix', () => {
  const none = () => false;
  it('rootless: the socket under /run/user/<uid> and the admin command', () => {
    expect(missingDockerSocket({ docker: 'rootless' }, { uid: 994, instance: null, exists: none })).toBe(
      'policy says rootless but there is no socket at /run/user/994/docker.sock; run sudo /usr/local/lib/guildwise/guildwise-admin docker rootless',
    );
  });
  it('shared, for an instance', () => {
    expect(
      missingDockerSocket(
        { docker: 'shared', dockerHost: `unix://${SHARED_SOCK}` },
        { uid: 994, instance: 'prod', exists: none },
      ),
    ).toBe(
      `policy says shared but there is no socket at ${SHARED_SOCK}; run sudo /usr/local/lib/guildwise/prod/guildwise-admin --instance prod docker shared --docker-socket ${SHARED_SOCK} --accept-shared-daemon`,
    );
  });
  it('the current user mode names --user; no message when the socket exists or Docker is none', () => {
    const runnerUser = { mode: 'current' as const, name: 'pat' };
    expect(
      missingDockerSocket({ docker: 'rootless', runnerUser }, { uid: 1000, instance: null, exists: none }),
    ).toContain('docker rootless --user pat');
    expect(
      missingDockerSocket({ docker: 'rootless' }, { uid: 1000, instance: null, exists: () => true }),
    ).toBeNull();
    expect(missingDockerSocket({ docker: 'none' }, { uid: 1000, instance: null, exists: none })).toBeNull();
  });
  it('the start-up check warns with the message and never refuses for it', () => {
    const msg = 'policy says rootless but there is no socket at /run/user/1/docker.sock; run X';
    const d = decideStartup({
      facts: {
        user: 'u',
        uid: 1,
        sudoNoPassword: false,
        groups: [],
        dockerSockets: [],
        writableByOthers: [],
      } as never,
      policy: { startupRefusal: true, acceptRootEquivalent: false },
      serverRequiresSigned: false,
      dockerNotices: [msg],
    });
    expect(d).toEqual({ action: 'warn', reasons: [msg] });
  });
});

describe('a mode that changed without an accepted change is warned about', () => {
  it('the record is written by setup and compared with the sealed mode', async () => {
    const w = world(SHARED);
    await runSetup(w.deps(), opts());
    const dir = dirname(w.file);
    const rec = readDockerChoice(dir);
    expect(rec?.docker).toBe('shared');
    expect(rec?.by).toBe('setup');
    expect(dockerChoiceNotice(rec, { docker: 'shared' })).toBeNull();
    expect(dockerChoiceNotice(rec, { docker: 'rootless' })).toContain(
      'the Docker choice changed from shared to rootless',
    );
  });
  it('no record: no notice', () => {
    expect(dockerChoiceNotice(null, { docker: 'rootless' })).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'gw-dchoice-rec-'));
    expect(readDockerChoice(dir)).toBeNull();
    writeDockerChoice(dir, { docker: 'none' }, 'start');
    expect(readDockerChoice(dir)?.docker).toBe('none');
  });
});
