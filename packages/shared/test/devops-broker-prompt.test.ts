import { describe, expect, it } from 'vitest';
import { DevopsShiftSchema, renderBrokerClones, renderDevopsPrompt } from '../src/index.ts';

const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const devops = DevopsShiftSchema.parse({
  requestId: U,
  threadId: U,
  summary: 'push the fix to the lab git server',
  requestedBy: { kind: 'user', id: U, name: 'Ada' },
  workstationName: 'Desk',
  access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
  history: [],
});
const clones = [
  { projectKey: 'GWP', repo: 'web', dir: '/home/u/src/web', endpoint: '127.0.0.1:2222' },
  { projectKey: 'LAB', repo: 'api', dir: '/home/u/src/api', endpoint: '192.168.1.20:22' },
];

describe('DevOps prompt: self-hosted git clones (GWP-6)', () => {
  it('lists each clone and the broker instruction', () => {
    const p = renderDevopsPrompt(devops, { brokerClones: clones });
    expect(p).toContain('## Self-hosted git on this computer or network');
    expect(p).toContain('- GWP/web: /home/u/src/web (origin 127.0.0.1:2222)');
    expect(p).toContain('- LAB/api: /home/u/src/api (origin 192.168.1.20:22)');
    expect(p).toContain('`aom git fetch --repo <dir>`');
    expect(p).toContain('`aom git push --repo <dir> <branch>`');
  });
  it('has no section for an empty or absent list', () => {
    for (const p of [
      renderDevopsPrompt(devops),
      renderDevopsPrompt(devops, {}),
      renderDevopsPrompt(devops, { brokerClones: [] }),
    ])
      expect(p).not.toContain('Self-hosted git');
    expect(renderBrokerClones([])).toBe('');
    expect(renderBrokerClones(undefined)).toBe('');
  });
  it('accepts the optional registered repositories of the server, and an older server without them', () => {
    expect(devops.registeredRepos).toBeUndefined();
    const repo = {
      repoId: U,
      projectKey: 'GWP',
      name: 'web',
      remoteUrl: 'ssh://git@127.0.0.1:2222/acme/web.git',
      remoteUrlNormalized: '127.0.0.1/acme/web',
    };
    expect(DevopsShiftSchema.parse({ ...devops, registeredRepos: [repo] }).registeredRepos).toEqual([repo]);
  });
});
