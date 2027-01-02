import { RunnerConfigSchema } from '../src/config.ts';
import type { DoctorProbes } from '../src/doctor/run.ts';
import type { PairingEntry } from '../src/pairings.ts';
import type { Policy } from '../src/policy/schema.ts';

export const GiB = 1024 ** 3;

export const stubConfig = (over: Record<string, unknown> = {}) =>
  RunnerConfigSchema.parse({
    serverUrl: 'https://gw.example.com',
    workstationId: 'ws-1',
    runnerToken: 't',
    repoRoots: ['/repos'],
    ...over,
  });

/** A fixed, all-ok Linux computer. Every probe is a stub; tests override what they need. */
export function stubProbes(over: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    platform: 'linux',
    nodeVersion: 'v22.11.0',
    paths: {
      config: '/data/config.json',
      root: '/data',
      status: '/data/status.json',
      secrets: '/data/secrets',
    },
    others: [],
    gitVersion: async () => ({ raw: 'git version 2.43.0', major: 2, minor: 43 }),
    loadConfig: () => stubConfig(),
    clamdPing: async () => true,
    pdfStatus: async () => ({
      ready: true,
      executablePath: '/b/chrome',
      browsersPath: '/b',
      browserVersion: '131.0',
    }),
    exists: () => false,
    connectionLine: () => ({ ok: true, detail: 'connected' }),
    exec: async (bin) =>
      bin === 'docker'
        ? { exitCode: 0, stdout: 'Docker version 27.0.1\n' }
        : bin === 'socat'
          ? { exitCode: 0, stdout: 'socat 1.8' }
          : { exitCode: 0, stdout: '2.1.0 (Claude Code)\n' },
    sandboxState: () => ({ state: 'enforced', reason: 'bubblewrap and socat found' }),
    recordedTestServices: () => undefined,
    probeLocalPort: async () => true,
    shmContainers: async () => null,
    pgpFound: () => true,
    ytDlpLines: async () => [{ ok: true, name: 'yt-dlp', detail: '2025.01.01 (/t/yt-dlp)' }],
    pnpmLines: () => [],
    policy: () => ({ docker: 'rootless', passkeys: [] }) as unknown as Policy,
    uid: 1000,
    rootlessDaemon: async () => true,
    probeBwrap: () => ({ ok: true, reason: 'bubblewrap 0.9.0' }),
    t12Warning: () => null,
    sealingKeyId: () => 'K1234',
    scanAllRepos: async () => [
      {
        localPath: '/repos/app',
        localKey: 'app',
        remoteUrl: 'git@github.com:acme/app.git',
        headBranch: 'main',
        identity: null,
        broken: null,
      },
    ],
    loadInstanceCa: () => ({ kind: 'missing', path: '/etc/gw/ca.pem' }) as never,
    healthFetch: async () => ({ ok: true, status: 200 }),
    otherConfig: () => undefined,
    otherDir: (o: PairingEntry) => `/data/pairings/${o.id}`,

    freeBytes: () => 50 * GiB,
    gitConnections: async () => [
      {
        provider: 'github',
        host: 'github.com',
        state: 'connected',
        account: 'octo',
        method: 'cli',
        checkedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    liveSsh: async () => 'ok',
    ai: { runtimes: ['claude-code'], status: async () => ({ state: 'connected' }) },
    passkey: {
      policy: () =>
        ({
          passkeys: [
            {
              credentialId: 'abc',
              publicKey: 'pk',
              alg: -7,
              rpId: 'gw.example.com',
              origin: 'https://gw.example.com',
              workstationId: 'ws-1',
            },
          ],
        }) as unknown as Policy,
      offers: () => [],
      workstationId: 'ws-1',
    },
    virtualization: {
      platform: 'linux',
      osRelease: () => '6.8.0-48-generic',
      env: {},
      windows: async () => null,
    },
    ...over,
  };
}
