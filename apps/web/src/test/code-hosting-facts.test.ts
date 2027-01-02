import type { GitConnection, IntegrationStatus } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { codeHostFacts, sshHostsInUse } from '../lib/code-hosting.ts';

const T1 = '2026-12-20T10:00:00.000Z';
const T2 = '2026-12-20T10:05:00.000Z';

const status = (over: Partial<IntegrationStatus> & Pick<IntegrationStatus, 'kind'>): IntegrationStatus => ({
  instance: '',
  state: 'connected',
  checkedAt: T1,
  scope: 'workstation',
  ...over,
});
const conn = (over: Partial<GitConnection> & Pick<GitConnection, 'provider'>): GitConnection => ({
  host: 'github.com',
  state: 'connected',
  checkedAt: T1,
  ...over,
});

describe('codeHostFacts: forges', () => {
  it('connected in the integrations read model only', () => {
    const f = codeHostFacts([status({ kind: 'github', instance: 'github.com', account: 'octo' })], undefined);
    expect(f.github).toMatchObject({ state: 'connected', account: 'octo', checkedAt: T1 });
  });

  it('connected in the git report only', () => {
    const f = codeHostFacts(undefined, [conn({ provider: 'gitlab', host: 'gitlab.com', account: 'glab' })]);
    expect(f.gitlab).toMatchObject({ state: 'connected', account: 'glab' });
  });

  it('the later check wins when the two sources disagree', () => {
    const b = [status({ kind: 'github', instance: 'github.com', account: 'octo', checkedAt: T1 })];
    const a = [conn({ provider: 'github', state: 'not_connected', checkedAt: T2 })];
    expect(codeHostFacts(b, a).github.state).toBe('not_connected');
    const newerB = [status({ kind: 'github', instance: 'github.com', account: 'octo', checkedAt: T2 })];
    const olderA = [conn({ provider: 'github', state: 'not_connected', checkedAt: T1 })];
    expect(codeHostFacts(newerB, olderA).github.state).toBe('connected');
  });

  it.each(['refused', 'expired', 'needs_sign_in', 'unreachable', 'unavailable'] as const)(
    'a %s status needs attention',
    (state) => {
      const f = codeHostFacts([status({ kind: 'gitlab', state, detail: 'Look at it.' })], undefined);
      expect(f.gitlab).toMatchObject({ state: 'attention', detail: 'Look at it.' });
    },
  );

  it('a refused token in the git report needs attention', () => {
    const f = codeHostFacts(undefined, [
      conn({ provider: 'azure-devops', state: 'not_connected', problem: 'token_refused' }),
    ]);
    expect(f['azure-devops'].state).toBe('attention');
  });

  it('marks a refused sign-in from either source, and only that', () => {
    expect(codeHostFacts([status({ kind: 'gitlab', state: 'refused' })], undefined).gitlab).toMatchObject({
      state: 'attention',
      refused: true,
    });
    const git = codeHostFacts(undefined, [
      conn({ provider: 'gitlab', host: 'gitlab.com', state: 'not_connected', problem: 'token_refused' }),
    ]);
    expect(git.gitlab).toMatchObject({ state: 'attention', refused: true });
    for (const state of ['not_connected', 'unreachable', 'unavailable'] as const)
      expect(codeHostFacts([status({ kind: 'gitlab', state })], undefined).gitlab.refused).toBeUndefined();
    const unreachable = codeHostFacts(undefined, [
      conn({ provider: 'gitlab', host: 'gitlab.com', state: 'unavailable', problem: 'unreachable' }),
    ]);
    expect(unreachable.gitlab).toMatchObject({ state: 'attention' });
    expect(unreachable.gitlab.refused).toBeUndefined();
    const plain = codeHostFacts(undefined, [
      conn({ provider: 'gitlab', host: 'gitlab.com', state: 'not_connected' }),
    ]);
    expect(plain.gitlab.refused).toBeUndefined();
  });

  it('nothing reported for a service: not connected once the runner reported, unknown before', () => {
    const loaded = codeHostFacts([], []);
    expect(loaded['bitbucket-cloud'].state).toBe('not_connected');
    const waiting = codeHostFacts(undefined, undefined);
    expect(waiting['bitbucket-cloud'].state).toBe('unknown');
  });

  it('names a host that is not the default one', () => {
    const f = codeHostFacts(
      [status({ kind: 'gitlab', instance: 'git.acme.test', account: 'me' })],
      undefined,
    );
    expect(f.gitlab.where).toEqual(['git.acme.test']);
  });
});

describe('codeHostFacts: SSH', () => {
  const ssh = (over: Record<string, unknown>) => ({
    defaultMethod: 'ssh' as const,
    key: 'generated' as const,
    ...over,
  });

  it('default ssh and a good check is connected', () => {
    const f = codeHostFacts(
      [],
      [conn({ provider: 'github', ssh: ssh({ check: { state: 'ok', checkedAt: T2 } }) })],
    );
    expect(f.ssh).toMatchObject({
      state: 'connected',
      account: 'Key made by Guildwise',
      checkedAt: T2,
      where: ['github.com'],
    });
  });

  it('default ssh and a refused key needs attention, with the check detail', () => {
    const f = codeHostFacts(
      [],
      [
        conn({
          provider: 'github',
          ssh: ssh({ check: { state: 'not_authorized', detail: 'Add the key.', checkedAt: T2 } }),
        }),
      ],
    );
    expect(f.ssh).toMatchObject({ state: 'attention', detail: 'Add the key.' });
  });

  it('default ssh and no check yet needs attention', () => {
    const f = codeHostFacts([], [conn({ provider: 'github', ssh: ssh({}) })]);
    expect(f.ssh.state).toBe('attention');
  });

  it('a key that is ready but not the default is not connected, and says so', () => {
    const f = codeHostFacts(
      [],
      [conn({ provider: 'github', ssh: ssh({ defaultMethod: 'https', publicKey: 'ssh-ed25519 AAA' }) })],
    );
    expect(f.ssh).toMatchObject({
      state: 'not_connected',
      detail: 'A key is ready but new clones use the token or sign-in.',
    });
  });

  it('describes a key file and the agent in words', () => {
    const path = codeHostFacts(
      [],
      [conn({ provider: 'github', ssh: ssh({ key: 'path', keyPath: '/home/me/.ssh/id' }) })],
    );
    expect(path.ssh.account).toBe('Key file /home/me/.ssh/id');
    const agent = codeHostFacts([], [conn({ provider: 'github', ssh: ssh({ key: 'agent' }) })]);
    expect(agent.ssh.account).toBe('ssh-agent');
  });

  it('falls back to the integrations statuses without a git report', () => {
    expect(codeHostFacts([status({ kind: 'ssh' })], undefined).ssh.state).toBe('connected');
    expect(codeHostFacts([status({ kind: 'ssh', state: 'not_connected' })], undefined).ssh.state).toBe(
      'not_connected',
    );
    expect(codeHostFacts(undefined, undefined).ssh.state).toBe('unknown');
  });

  it('lists the hosts that new clones reach over ssh', () => {
    const list = [
      conn({ provider: 'github', ssh: ssh({}) }),
      conn({ provider: 'gitlab', host: 'gitlab.com', ssh: ssh({ defaultMethod: 'https' }) }),
    ];
    expect(sshHostsInUse(list).map((c) => c.provider)).toEqual(['github']);
    expect(sshHostsInUse(undefined)).toEqual([]);
  });
});
