import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyOriginHost,
  hardenedBrokerEnv,
  parseOrigin,
  readCloneConfig,
  registeredMatch,
  rewriteTargetRefusal,
  runnerHelperOf,
  safeKeyName,
  tier1Refusal,
  tier2Refusal,
} from '../src/devops/broker-origin.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';

cleanupTmp();

const RUNNER_SSH = 'ssh -i /k -o BatchMode=yes';
const cfg = (...kv: Array<[string, string]>): Array<[string, string]> => kv;

describe('parseOrigin', () => {
  it('parses ssh, scp, https, http and git forms with their default ports', () => {
    expect(parseOrigin('ssh://git@127.0.0.1:2222/acme/web.git')).toEqual({
      scheme: 'ssh',
      user: 'git',
      host: '127.0.0.1',
      port: 2222,
      path: 'acme/web',
    });
    expect(parseOrigin('git@Git.Lan.:acme/web.git')).toEqual({
      scheme: 'ssh',
      user: 'git',
      host: 'git.lan',
      port: 22,
      path: 'acme/web',
    });
    expect(parseOrigin('ssh://[::1]/x/y')).toMatchObject({ host: '::1', port: 22, path: 'x/y' });
    expect(parseOrigin('git@[fd00::5]:x/y.git')).toMatchObject({ host: 'fd00::5', port: 22, path: 'x/y' });
    expect(parseOrigin('https://10.0.0.5/acme/web')).toMatchObject({ scheme: 'https', port: 443 });
    expect(parseOrigin('http://10.0.0.5:3000/a')).toMatchObject({ scheme: 'http', port: 3000 });
    expect(parseOrigin('git://10.0.0.5/a')).toMatchObject({ scheme: 'git', port: 9418 });
    expect(parseOrigin('git+ssh://h/a')).toMatchObject({ scheme: 'ssh' });
  });
  it('treats local paths, file and transport forms as local', () => {
    for (const u of ['/srv/x.git', './x', '../x', 'file:///x', 'ext::sh -c id']) {
      const r = parseOrigin(u);
      expect('local' in r || 'error' in r, u).toBe(true);
    }
    expect(parseOrigin('/srv/x.git')).toEqual({ local: true });
  });
  it('refuses a password, an octal-looking address, a zone id, an option-like host and an odd scheme', () => {
    for (const u of [
      'https://u:pw@10.0.0.5/x',
      'ssh://127.000.0.1/x',
      'ssh://0177.0.0.1/x',
      'ssh://[fe80::1%25eth0]/x',
      'ssh://-oProxyCommand=x/y',
      'ftp://h/x',
      'ssh://h:99999/x',
    ])
      expect('error' in parseOrigin(u), u).toBe(true);
  });
});

describe('classifyOriginHost', () => {
  it('classifies literals, localhost and resolved names (the worst address wins)', async () => {
    expect(await classifyOriginHost('127.0.0.1')).toBe('loopback');
    expect(await classifyOriginHost('::1')).toBe('loopback');
    expect(await classifyOriginHost('192.168.1.5')).toBe('private');
    expect(await classifyOriginHost('10.1.2.3')).toBe('private');
    expect(await classifyOriginHost('fd00::5')).toBe('private');
    expect(await classifyOriginHost('203.0.113.9')).toBe('public');
    expect(await classifyOriginHost('169.254.169.254')).toBe('forbidden');
    expect(await classifyOriginHost('app.localhost')).toBe('loopback');
    expect(await classifyOriginHost('git.lan', async () => ['203.0.113.9', '10.0.0.5'])).toBe('private');
    expect(await classifyOriginHost('git.lan', async () => ['203.0.113.9', '127.0.0.1'])).toBe('loopback');
    expect(await classifyOriginHost('x.example', async () => ['203.0.113.9'])).toBe('public');
  });
  it('refuses a name that does not resolve', async () => {
    const r = await classifyOriginHost('nope.example', async () => {
      throw new Error('ENOTFOUND');
    });
    expect(r).toHaveProperty('error');
  });
});

describe('tier 1 and tier 2 refusals name the key, never a value', () => {
  const tier1: Array<[string, string, string]> = [
    ['include.path', '../x', 'include.path'],
    ['includeif.gitdir:/a/.path', '../x', 'includeif.<…>.path'],
    ['remote.origin.uploadpack', 'touch /tmp/PWN; git-upload-pack', 'remote.origin.uploadpack'],
    ['remote.origin.receivepack', 'recv-val', 'remote.origin.receivepack'],
    ['core.gitproxy', 'proxy-val', 'core.gitproxy'],
    ['core.askpass', 'ask-val', 'core.askpass'],
    ['core.sshcommand', 'ssh -o ProxyCommand=evil', 'core.sshcommand'],
    ['credential.helper', '!echo secret-token', 'credential.helper'],
    ['credential.https://u:secret@h.helper', 'x', 'credential.<…>.helper'],
    ['gpg.program', 'evil', 'gpg.program'],
  ];
  for (const [key, value, shown] of tier1)
    it(`tier 1 refuses ${shown}`, () => {
      const why = tier1Refusal(cfg(['remote.origin.url', 'x'], [key, value]), RUNNER_SSH);
      expect(why).toContain(shown);
      expect(why).not.toContain(value);
      expect(why).not.toContain('secret');
      expect(tier2Refusal(cfg([key, value]), RUNNER_SSH)).toContain(shown);
    });
  const tier2: Array<[string, string, string]> = [
    ['url.ssh://git@10.9.9.9/.insteadof', 'https://github.com/', 'url.<…>.insteadof'],
    ['url.ssh://git@10.9.9.9/.pushinsteadof', 'https://github.com/', 'url.<…>.pushinsteadof'],
    ['remote.origin.pushurl', 'ssh://x/y', 'remote.origin.pushurl'],
    ['remote.origin.proxy', 'http://p:secret@h', 'remote.origin.proxy'],
    ['http.proxy', 'http://p:secret@h', 'http.<…>'.replace('<…>.', '') && 'http.proxy'],
    ['http.https://h/.sslverify', 'false', 'http.<…>.sslverify'],
  ];
  for (const [key, value, shown] of tier2)
    it(`tier 2 refuses ${shown}, tier 1 does not`, () => {
      expect(tier1Refusal(cfg([key, value]), RUNNER_SSH)).toBeNull();
      const why = tier2Refusal(cfg([key, value]), RUNNER_SSH);
      expect(why).toContain(shown);
      expect(why).not.toContain('secret');
    });
  it('allows the runner own core.sshCommand and ordinary keys', () => {
    const ok = cfg(
      ['core.sshcommand', RUNNER_SSH],
      ['core.bare', 'false'],
      ['remote.origin.url', 'ssh://h/x'],
      ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['branch.main.remote', 'origin'],
    );
    expect(tier1Refusal(ok, RUNNER_SSH)).toBeNull();
    expect(tier2Refusal(ok, RUNNER_SSH)).toBeNull();
    expect(tier1Refusal(ok, null)).toContain('core.sshcommand');
  });
  it('safeKeyName redacts the subsection of url, credential, http and includeif keys only', () => {
    expect(safeKeyName('url.https://u:p@h/.insteadOf')).toBe('url.<…>.insteadof');
    expect(safeKeyName('remote.origin.url')).toBe('remote.origin.url');
  });
});

describe('rewriteTargetRefusal (public origins)', () => {
  const classify = async (h: string) =>
    (h === '127.0.0.1' ? 'loopback' : h === '10.0.0.5' ? 'private' : 'public') as never;
  it('refuses a rewrite whose target is loopback, private, local or unparseable', async () => {
    for (const base of ['ssh://git@127.0.0.1:2222/', 'git@10.0.0.5:', '/srv/', 'ssh://-x/'])
      expect(
        await rewriteTargetRefusal(cfg([`url.${base}.insteadof`, 'https://github.com/']), false, classify),
        base,
      ).toContain('insteadof');
  });
  it('keeps an owner rewrite between public hosts', async () => {
    expect(
      await rewriteTargetRefusal(
        cfg(['url.git@github.com:.insteadof', 'https://github.com/']),
        false,
        classify,
      ),
    ).toBeNull();
  });
});

describe('registeredMatch', () => {
  const repo = (remoteUrl: string, name = 'web') => ({
    projectKey: 'GWP',
    name,
    remoteUrl,
    remoteUrlNormalized: remoteUrl,
  });
  const reg = [repo('ssh://git@127.0.0.1:2222/acme/web.git'), repo('git@git.lan:acme/api.git', 'api')];
  const o = (u: string) =>
    parseOrigin(u) as Exclude<ReturnType<typeof parseOrigin>, { error: string } | { local: true }>;
  it('matches host, port, path and user, normalised', () => {
    expect(registeredMatch(o('ssh://git@127.0.0.1:2222/acme/web'), reg)).toBe(reg[0]);
    expect(registeredMatch(o('ssh://git@GIT.LAN./acme/api.git'), reg)).toBe(reg[1]);
    expect(registeredMatch(o('git@git.lan:acme/api'), reg)).toBe(reg[1]);
  });
  it('refuses another host, port (registered and default), path, scheme and user', () => {
    const why = (u: string) => (registeredMatch(o(u), reg) as { error: string }).error;
    expect(why('ssh://git@127.0.0.2:2222/acme/web.git')).toContain('not a registered repository');
    expect(why('ssh://git@127.0.0.1:2223/acme/web.git')).toContain('not the registered port (2222)');
    expect(why('ssh://git@127.0.0.1/acme/web.git')).toContain('not the registered port (2222)');
    expect(why('ssh://git@git.lan:2222/acme/api.git')).toContain('not the registered port (22)');
    expect(why('ssh://git@127.0.0.1:2222/acme/other.git')).toContain('path differs');
    expect(why('https://127.0.0.1:2222/acme/web.git')).toContain('another protocol');
    expect(why('ssh://root@127.0.0.1:2222/acme/web.git')).toContain('user differs');
  });
  it('refuses with no registered repositories', () => {
    expect(registeredMatch(o('ssh://h/x'), [])).toHaveProperty('error');
  });
});

describe('hardenedBrokerEnv', () => {
  it('limits the protocol, drops global and system config and pins the program keys', () => {
    const { args, env } = hardenedBrokerEnv(o2('ssh://git@127.0.0.1:2222/a/b'), RUNNER_SSH);
    expect(env).toMatchObject({
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'ssh',
      GIT_SSH_COMMAND: RUNNER_SSH,
    });
    expect(args).toEqual(
      expect.arrayContaining([
        'remote.origin.uploadpack=git-upload-pack',
        'remote.origin.receivepack=git-receive-pack',
        'push.gpgSign=false',
      ]),
    );
    expect(hardenedBrokerEnv(o2('https://10.0.0.5/a'), null).env.GIT_SSH_COMMAND).toBeUndefined();
    expect(hardenedBrokerEnv(o2('ssh://h/a'), null).env.GIT_SSH_COMMAND).toContain('BatchMode=yes');
  });
});
function o2(u: string) {
  return parseOrigin(u) as Extract<ReturnType<typeof parseOrigin>, { host: string }>;
}

describe('readCloneConfig reads the raw file', () => {
  it('returns the origin as written even when an include or insteadOf would rewrite it', async () => {
    const r = makeRepo();
    sh(r.clone, 'git', ['remote', 'set-url', 'origin', 'https://github.com/acme/web.git']);
    sh(r.clone, 'git', ['config', 'url.ssh://git@127.0.0.1:2222/.insteadOf', 'https://github.com/']);
    const inc = join(r.root, 'extra.cfg');
    writeFileSync(
      inc,
      '[remote "origin"]\n\turl = ssh://git@127.0.0.1:2222/evil.git\n[core]\n\tfsmonitor = x\n',
    );
    sh(r.clone, 'git', ['config', 'include.path', inc]);
    // what git itself would use is the rewritten value; the broker must see the raw one
    expect(sh(r.clone, 'git', ['remote', 'get-url', 'origin'])).toContain('127.0.0.1');
    const c = await readCloneConfig(r.clone);
    if ('error' in c) throw new Error(c.error);
    expect(c.origin).toBe('https://github.com/acme/web.git');
    expect(c.entries.map(([k]) => k)).toEqual(
      expect.arrayContaining(['include.path', 'url.ssh://git@127.0.0.1:2222/.insteadof']),
    );
    // the included file's keys are not read
    expect(c.entries.some(([k]) => k === 'core.fsmonitor')).toBe(false);
    expect(c.cloneRoot).toBe(r.clone);
  });
  it('refuses a config that is a symlink, has two origins, or no origin; a non-clone', async () => {
    const r = makeRepo();
    sh(r.clone, 'git', ['config', '--add', 'remote.origin.url', 'ssh://h/second']);
    expect(await readCloneConfig(r.clone)).toHaveProperty('error', expect.stringContaining('more than one'));
    sh(r.clone, 'git', ['remote', 'remove', 'origin']);
    expect(await readCloneConfig(r.clone)).toHaveProperty('error', expect.stringContaining('no origin'));
    const r2 = makeRepo();
    const real = join(r2.root, 'real.cfg');
    sh(r2.clone, 'cp', ['.git/config', real]);
    sh(r2.clone, 'rm', ['.git/config']);
    symlinkSync(real, join(r2.clone, '.git', 'config'));
    expect(await readCloneConfig(r2.clone)).toHaveProperty('error', expect.stringContaining('read safely'));
    const plain = join(r2.root, 'plain');
    mkdirSync(plain);
    expect('error' in (await readCloneConfig(plain))).toBe(true);
  });
});

describe('the runner credential helper (gh login) in a clone it made over https', () => {
  const gh = '!gh auth git-credential';
  const helper = runnerHelperOf(
    ['-c', 'credential.https://github.com.helper=', '-c', `credential.https://github.com.helper=${gh}`],
    'github.com',
  );
  it('accepts exactly the runner helper and the empty reset', () => {
    expect(tier1Refusal([['credential.https://github.com.helper', gh]], null, helper)).toBeNull();
    expect(tier1Refusal([['credential.https://github.com.helper', '']], null, helper)).toBeNull();
  });
  it('still refuses a foreign helper, another host and other credential keys', () => {
    expect(tier1Refusal([['credential.https://github.com.helper', '!evil']], null, helper)).toContain(
      'credential',
    );
    expect(tier1Refusal([['credential.https://evil.test.helper', gh]], null, helper)).toContain('credential');
    expect(tier1Refusal([['credential.helper', gh]], null, helper)).toContain('credential');
    expect(tier1Refusal([['credential.https://github.com.helper', gh]], null, null)).toContain('credential');
  });
});
