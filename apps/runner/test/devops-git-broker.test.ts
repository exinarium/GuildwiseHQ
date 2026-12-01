import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setGitAfterHook } from '../src/git/git.ts';
import { writerStart } from '../src/git/pushable-tips.ts';
import { runnerPaths } from '../src/paths.ts';
import { agentTmpDir } from '../src/sandbox/sandbox.ts';
import type { SupervisorDeps } from '../src/shifts/supervisor.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * GWP-6: `aom git fetch|push --repo <dir>` for a clone whose origin is on this computer or the local network. Every
 * refusal happens before any git network command runs (the after-hook sees none); an allowed call reaches git with the
 * hardened argv (the server behind it is not there, so the command itself fails: only the attempt is asserted).
 */

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  setGitAfterHook(null);
  await h?.stop();
  h = undefined;
});

const REPO_ID = '0b9f3c0e-1d2a-4c1b-9a51-6f0e2a7d8c12';
const registered = (remoteUrl: string) => [
  { repoId: REPO_ID, projectKey: 'GWP', name: 'web', remoteUrl, remoteUrlNormalized: 'x/web' },
];
const LOOP = 'ssh://git@127.0.0.1:2222/acme/web.git';

type Reply = { ok: boolean; error?: string; [k: string]: unknown };
type Call = { name: string; res: Reply };

/** Runs one DevOps shift; `script` gets a `call(op)` that returns the rpc result and the network git commands run so far. */
async function runBroker(
  repo: TestRepo,
  extra: Record<string, unknown>,
  script: (api: {
    fetch: (dir?: string) => Promise<Reply>;
    push: (...r: string[]) => Promise<Reply>;
    network: () => string[][];
    agentTmp: () => string;
  }) => Promise<void>,
  over: Partial<SupervisorDeps> = {},
) {
  const net: string[][] = [];
  setGitAfterHook((args) => {
    if (args.some((a) => a === 'fetch' || a === 'push' || a === 'ls-remote')) net.push(args);
  });
  const base = makeDevopsStart({ summary: 'use the broker' }) as Record<string, any>;
  const adapter = new ScriptedAdapter(async (_i, ctl) => {
    const rpc = async (method: string, params: Record<string, unknown>): Promise<Reply> =>
      (await ctl.post('/v1/rpc', { method, params: { repo: repo.clone, ...params } })).json as Reply;
    await script({
      fetch: (dir) => rpc('git.fetch', dir ? { repo: dir } : {}),
      push: (...r) => rpc('git.push', { refspecs: r }),
      network: () => net,
      agentTmp: () => agentTmpDir(runnerPaths(h?.dataDir ?? ''), String(base.agent.agentId)),
    });
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]), supervisorOverrides: over }, repo);
  const msg: Record<string, any> = { ...base, devops: { ...base.devops, ...extra } };
  h.server.send('shift.start', msg);
  await h.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
  await h.runner.supervisor.whenSettled(msg.shiftId);
  return net;
}

function setOrigin(repo: TestRepo, url: string) {
  sh(repo.clone, 'git', ['remote', 'set-url', 'origin', url]);
}

describe('aom git --repo with a loopback or private origin', () => {
  it('refuses each redirecting or program-starting key, naming it, without any network git command', async () => {
    const repo = makeRepo();
    setOrigin(repo, LOOP);
    writeFileSync(join(repo.root, 'x.inc'), '[core]\n\tbare = false\n');
    const cases: Array<[string[], string]> = [
      [['include.path', join(repo.root, 'x.inc')], 'include.path'],
      [['includeIf.gitdir:/never/.path', join(repo.root, 'x.inc')], 'includeif.<…>.path'],
      [['url.ssh://git@10.9.9.9/.insteadOf', 'ssh://git@127.0.0.1:2222/'], 'url.<…>.insteadof'],
      [['url.ssh://git@10.9.9.9/.pushInsteadOf', 'ssh://git@127.0.0.1:2222/'], 'url.<…>.pushinsteadof'],
      [['core.sshCommand', 'ssh -o ProxyCommand=evil'], 'core.sshcommand'],
      [['remote.origin.uploadpack', 'touch /tmp/PWN; git-upload-pack'], 'remote.origin.uploadpack'],
      [['remote.origin.receivepack', 'touch /tmp/PWN; git-receive-pack'], 'remote.origin.receivepack'],
      [['remote.origin.pushurl', 'ssh://git@10.9.9.9/x.git'], 'remote.origin.pushurl'],
      [['remote.origin.proxy', 'http://p.example:3128'], 'remote.origin.proxy'],
      [['core.gitProxy', 'evil-proxy'], 'core.gitproxy'],
      [['credential.helper', '!echo pw'], 'credential.helper'],
      [['http.proxy', 'http://p.example:3128'], 'http.proxy'],
    ];
    const seen: Call[] = [];
    const net = await runBroker(repo, { registeredRepos: registered(LOOP) }, async (api) => {
      for (const [[key, value], shown] of cases) {
        sh(repo.clone, 'git', ['config', key as string, value as string]);
        seen.push({ name: `fetch ${shown}`, res: await api.fetch() });
        seen.push({ name: `push ${shown}`, res: await api.push('feature/x') });
        sh(repo.clone, 'git', ['config', '--unset-all', key as string]);
      }
    });
    expect(seen).toHaveLength(cases.length * 2);
    for (const [i, [, shown]] of cases.entries()) {
      for (const k of [i * 2, i * 2 + 1]) {
        const c = seen[k] as Call;
        expect(c.res.ok, c.name).toBe(false);
        expect(c.res.error, c.name).toContain(shown);
        expect(c.res.error, c.name).not.toContain('PWN');
      }
    }
    expect(net).toEqual([]);
  });

  it('refuses a host, port, path or user that is not the registered repository, and an older server', async () => {
    const repo = makeRepo();
    const seen: Record<string, any> = {};
    const net = await runBroker(repo, { registeredRepos: registered(LOOP) }, async (api) => {
      for (const [name, url] of [
        ['host', 'ssh://git@127.0.0.2:2222/acme/web.git'],
        ['port', 'ssh://git@127.0.0.1:2223/acme/web.git'],
        ['default port', 'ssh://git@127.0.0.1/acme/web.git'],
        ['path', 'ssh://git@127.0.0.1:2222/acme/other.git'],
        ['user', 'ssh://root@127.0.0.1:2222/acme/web.git'],
        ['link-local', 'ssh://git@169.254.169.254:2222/acme/web.git'],
        ['password', 'ssh://git:pw@127.0.0.1:2222/acme/web.git'],
      ] as const) {
        setOrigin(repo, url);
        seen[name] = await api.fetch();
      }
    });
    expect(seen.host.error).toContain('not a registered repository');
    expect(seen.port.error).toContain('not the registered port (2222)');
    expect(seen['default port'].error).toContain('not the registered port (2222)');
    expect(seen.path.error).toContain('path differs');
    expect(seen.user.error).toContain('user differs');
    expect(seen['link-local'].error).toContain('never reaches');
    expect(seen.password.error).toContain('password');
    for (const k of Object.keys(seen)) expect(seen[k].ok, k).toBe(false);
    expect(net).toEqual([]);

    // an older server sends no registered list: refused, whatever the origin is
    const repo2 = makeRepo();
    setOrigin(repo2, LOOP);
    let old: any;
    const net2 = await runBroker(repo2, {}, async (api) => {
      old = await api.fetch();
    });
    expect(old.ok).toBe(false);
    expect(old.error).toContain('does not send the registered repositories');
    expect(net2).toEqual([]);
  });

  it('refuses while a card session holds the clone and allows once it is released', async () => {
    const repo = makeRepo();
    setOrigin(repo, LOOP);
    let busy: any;
    let freed: any;
    const net = await runBroker(repo, { registeredRepos: registered(LOOP) }, async (api) => {
      const release = await writerStart(repo.clone);
      busy = await api.fetch();
      const before = api.network().length;
      expect(before).toBe(0);
      await release();
      freed = await api.fetch();
    });
    expect(busy.ok).toBe(false);
    expect(busy.error).toContain('live writer');
    // released: the runner reaches git with the hardened argv (the server itself is not there, so git fails)
    expect(net).toHaveLength(1);
    expect(net[0]).toEqual(expect.arrayContaining(['fetch', '--prune', 'origin']));
    expect(net[0]).toContain('remote.origin.uploadpack=git-upload-pack');
    expect(freed.ok).toBe(false);
  });

  it('allows a clean loopback origin and a clean private LAN origin, and the runner own core.sshCommand', async () => {
    const lan = 'git@192.168.1.20:acme/web.git';
    const repo = makeRepo();
    setOrigin(repo, lan);
    const ssh = 'ssh -o BatchMode=yes -o ConnectTimeout=3';
    sh(repo.clone, 'git', ['config', 'core.sshCommand', ssh]);
    const net = await runBroker(
      repo,
      { registeredRepos: registered('ssh://git@192.168.1.20/acme/web.git') },
      async (api) => {
        const r = await api.fetch();
        expect(r.error ?? '').not.toMatch(/refus|registered|configuration/);
      },
      {
        shiftCredentials: () => ({
          auth: async () => ({ args: [], env: { GIT_SSH_COMMAND: ssh } }),
          originRefusal: () => null,
        }),
      },
    );
    expect(net).toHaveLength(1);
    expect(net[0]).toContain('fetch');
  });

  it('reads origin raw: a public-looking origin that insteadOf turns into loopback is refused', async () => {
    const repo = makeRepo();
    setOrigin(repo, 'https://203.0.113.9/acme/web.git');
    sh(repo.clone, 'git', ['config', 'url.ssh://git@127.0.0.1:2222/.insteadOf', 'https://203.0.113.9/']);
    let r: any;
    const net = await runBroker(repo, { registeredRepos: registered(LOOP) }, async (api) => {
      r = await api.fetch();
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('insteadof');
    expect(net).toEqual([]);
  });

  it('a public origin still refuses a program-starting key (tier 1)', async () => {
    const repo = makeRepo();
    setOrigin(repo, 'https://203.0.113.9/acme/web.git');
    sh(repo.clone, 'git', ['config', 'remote.origin.uploadpack', 'touch /tmp/PWN; git-upload-pack']);
    let r: any;
    const net = await runBroker(repo, {}, async (api) => {
      r = await api.fetch();
    });
    expect(r.error).toContain('remote.origin.uploadpack');
    expect(net).toEqual([]);
  });
});

describe('aom git --repo roots', () => {
  it('refuses a clone in an agent tmp folder and a symlink that leads there; a normal clone is served', async () => {
    const repo = makeRepo();
    const other = makeRepo();
    // the shift agent's own tmp folder (the box writes it): a clone there is never served
    let agentTmp = '';
    const seen: Record<string, Reply> = {};
    const net = await runBroker(repo, {}, async (api) => {
      agentTmp = api.agentTmp();
      mkdirSync(agentTmp, { recursive: true });
      const boxClone = join(agentTmp, 'x');
      sh(agentTmp, 'git', ['clone', '-q', other.origin, boxClone]);
      sh(boxClone, 'git', [
        'config',
        'remote.origin.uploadpack',
        `touch ${join(agentTmp, 'PWNED')}; git-upload-pack`,
      ]);
      seen.box = await api.fetch(boxClone);
      const viaLink = join(repo.scanRoot, 'link');
      symlinkSync(boxClone, viaLink);
      seen.link = await api.fetch(viaLink);
      seen.outside = await api.fetch(other.clone);
      seen.fine = await api.fetch();
    });
    expect(seen.box?.ok).toBe(false);
    expect(seen.box?.error).toContain('not inside a repository folder');
    expect(seen.link?.ok).toBe(false);
    expect(seen.outside?.ok).toBe(false);
    expect(seen.outside?.error).toContain('not inside a repository folder');
    expect(existsSync(join(agentTmp, 'PWNED'))).toBe(false);
    expect(seen.fine?.ok).toBe(true);
    // only the fine clone reached the network
    expect(net).toHaveLength(1);
  });
});
