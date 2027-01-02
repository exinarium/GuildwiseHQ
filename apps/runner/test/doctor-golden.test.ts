import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateDoctor, exitCodeOf, renderText } from '../src/doctor/run.ts';
import type { PairingEntry } from '../src/pairings.ts';
import { resetCliHint } from '../src/policy/local-command.ts';
import type { Policy } from '../src/policy/schema.ts';
import { GiB, stubConfig, stubProbes } from './doctor-stub.ts';

// the commands in the lines name the short command of the computer, whoever runs the tests
beforeEach(() => resetCliHint('guildwise-runner'));
afterEach(() => resetCliHint());

/**
 * The doctor's text before preflight records, for fixed stubbed computers. The legacy lines are written out from the strings
 * doctor printed before the change: they must stay byte-identical; the new checks follow them.
 */
describe('doctor text output (golden)', () => {
  it('an all-ok Linux computer', async () => {
    const evals = await evaluateDoctor(stubProbes());
    const legacy = [
      'ok    node: v22.11.0',
      'ok    git: git version 2.43.0 (need >= 2.40)',
      'ok    config: /data/config.json',
      'ok    PDF renderer: ready (Chrome Headless Shell 131.0, shared verified copy in /b)',
      'ok    server connection: connected',
      'ok    claude: 2.1.0 (Claude Code)',
      'ok    sandbox: enforced (bubblewrap and socat found)',
      'ok    pinned fetch: gpg and gpgv found (OpenPGP checks of aom fetch-pinned work)',
      'ok    yt-dlp: 2025.01.01 (/t/yt-dlp)',
      "ok    docker: the Guildwise app's own rootless daemon (/run/user/1000/docker.sock) (Docker version 27.0.1 is installed on this computer.)",
      'ok    devops box: bubblewrap 0.9.0 (the DevOps safety box can start)',
      'ok    sealing key: K1234 (the Computers page shows the same id)',
      'ok    repos: 1 found under 1 root(s)',
      'ok    server reachable: https://gw.example.com /api/health -> HTTP 200',
    ];
    const fresh = [
      "ok    disk space: 50.0 GB free on the drive that holds the Guildwise app's data.",
      'ok    code hosting: GitHub connected as octo.',
      'ok    AI account: Claude signed in.',
      'ok    approval passkey: Created on this computer.',
    ];
    expect(renderText(evals)).toEqual([...legacy, ...fresh]);
    expect(exitCodeOf(evals)).toBe(0);
  });

  it('a clean Mac without Docker and with no repositories: nothing needs you, nothing failed', async () => {
    const evals = await evaluateDoctor(
      stubProbes({
        platform: 'darwin',
        exec: async (bin) =>
          bin === 'docker'
            ? undefined
            : bin === 'socat'
              ? { exitCode: 0, stdout: 'socat 1.8' }
              : { exitCode: 0, stdout: '2.1.0 (Claude Code)\n' },
        sandboxState: () => ({ state: 'enforced', reason: 'sandbox-exec found' }),
        pgpFound: () => false,
        policy: () => ({ docker: 'none', passkeys: [] }) as unknown as Policy,
        scanAllRepos: async () => [],
        virtualization: { platform: 'darwin', osRelease: () => null, env: {}, windows: async () => null },
      }),
    );
    expect(renderText(evals, 'darwin').slice(0, 15)).toEqual([
      'ok    node: v22.11.0',
      'ok    git: git version 2.43.0 (need >= 2.40)',
      'ok    config: /data/config.json',
      'ok    PDF renderer: ready (Chrome Headless Shell 131.0, shared verified copy in /b)',
      'ok    server connection: connected',
      'ok    claude: 2.1.0 (Claude Code)',
      'ok    sandbox: enforced (sandbox-exec found)',
      'off   pinned fetch: gpg is not installed: pinned downloads signed with OpenPGP (aom fetch-pinned) are refused; minisign-signed downloads still work. To turn it on: brew install gnupg',
      'ok    yt-dlp: 2025.01.01 (/t/yt-dlp)',
      'off   docker: Off: the Guildwise app on this computer does not use Docker.',
      'ok    sealing key: K1234 (the Computers page shows the same id)',
      'off   repos: No projects yet: repositories are cloned here when this computer works on a project.',
      'ok    server reachable: https://gw.example.com /api/health -> HTTP 200',
      "ok    disk space: 50.0 GB free on the drive that holds the Guildwise app's data.",
      expect.stringMatching(/^ok {4}code hosting: /),
    ]);
    const states = evals.map((e) => e.record.state);
    expect(states).not.toContain('needs_you');
    expect(states).not.toContain('failed');
    expect(states).not.toContain('warning');
    expect(evals.filter((e) => e.record.title === 'Docker')).toHaveLength(1);
    expect(exitCodeOf(evals)).toBe(0);
  });

  it('a Linux computer with warnings and failures (WSL 2)', async () => {
    const at = '2026-12-01T00:00:00Z';
    const evals = await evaluateDoctor(
      stubProbes({
        nodeVersion: 'v20.5.0',
        gitVersion: async () => null,
        loadConfig: () => stubConfig({ uploadScan: { enabled: true, clamd: '127.0.0.1:3310' } }),
        clamdPing: async () => false,
        pdfStatus: async () => ({
          ready: true,
          executablePath: '/b/chrome',
          browsersPath: '/b',
        }),
        exists: (p) => p === '/data/browsers',
        connectionLine: () => null,
        exec: async (bin) => (bin === 'socat' ? { exitCode: 1, stdout: '' } : undefined),
        sandboxState: () => ({ state: 'unsandboxed', reason: 'allowUnsandboxed is on' }),
        recordedTestServices: () => ({
          web: {
            at,
            decisions: [
              { name: 'postgres', host: '127.0.0.1', port: 5433, state: 'allowed' },
              { name: 'redis', host: '127.0.0.1', port: 6379, state: 'allowed' },
            ],
          } as never,
        }),
        probeLocalPort: async (_h, port) => port === 5433,
        pgpFound: () => false,
        ytDlpLines: async () => [
          { ok: 'warn', name: 'yt-dlp', detail: 'not installed: guildwise-runner extras install yt-dlp' },
          { ok: true, name: 'yt-dlp (not used)', detail: '/usr/bin/yt-dlp' },
        ],
        policy: () =>
          ({
            docker: 'shared',
            sharedDocker: { socket: '/run/docker-shared.sock' },
            passkeys: [],
          }) as unknown as Policy,
        probeBwrap: () => ({ ok: false, reason: 'bwrap missing' }),
        t12Warning: () => 'a Guildwise server stack runs on this daemon',
        sealingKeyId: () => {
          throw new Error('no key file');
        },
        scanAllRepos: async () => [
          {
            localPath: '/repos/bad',
            localKey: 'bad',
            remoteUrl: null,
            headBranch: null,
            identity: null,
            broken: 'bad object HEAD',
          },
        ],
        loadInstanceCa: () =>
          ({ kind: 'refused', path: '/etc/ca.pem', reason: 'not a certificate' }) as never,
        healthFetch: async (url) => {
          if (url.host === 'gw.example.com') throw new Error('connect ECONNREFUSED');
          return { ok: true, status: 200 };
        },
        others: [{ id: 'p2', label: 'Second' } as PairingEntry, { id: 'p3', label: 'Beta' } as PairingEntry],
        otherConfig: (o) =>
          o.id === 'p3' ? stubConfig({ serverUrl: 'https://beta.example.com' }) : undefined,
        freeBytes: () => 5 * GiB,
        gitConnections: async () => [],
        ai: { runtimes: ['claude-code'], status: async () => ({ state: 'not_connected' }) },
        passkey: { policy: () => ({ passkeys: [] }), offers: () => [], workstationId: 'ws-1' },
        virtualization: {
          platform: 'linux',
          osRelease: () => '5.15.153.1-microsoft-standard-WSL2',
          env: { WSL_DISTRO_NAME: 'Ubuntu' },
          windows: async () => null,
        },
      }),
    );
    const legacy = [
      'FAIL  node: v20.5.0',
      'FAIL  git: not found',
      'ok    config: /data/config.json',
      'FAIL  clamd: clamd not reachable at 127.0.0.1:3310',
      'ok    PDF renderer: ready (Chrome Headless Shell, shared verified copy in /b)',
      'ok    PDF renderer: /data/browsers is no longer used and can be removed',
      'warn  server connection: The Guildwise app is not running, so it is not connected now.',
      'off   claude: `claude` not found (only needed for the claude-code runtime)',
      'warn  sandbox: unsandboxed (allowUnsandboxed is on)',
      `ok    test service: web postgres 127.0.0.1:5433 (build, review and test shifts; as of ${at})`,
      `warn  test service: web redis 127.0.0.1:6379 opened but not answering on this computer (as of ${at})`,
      'ok    handoff checks: web postgres 127.0.0.1:5433 reachable now (bridged into builder unit test runs)',
      'warn  handoff checks: web redis 127.0.0.1:6379 not answering now: handoff unit runs that need it will report an environment problem',
      'warn  handoff checks: socat not installed: handoff unit runs cannot reach the test services',
      "ok    test service shm: web postgres 127.0.0.1:5433 shared memory not checked: no running container publishing this port on a Docker daemon this user can read (check with docker inspect -f '{{.HostConfig.ShmSize}}' <container>)",
      'off   pinned fetch: gpg is not installed: pinned downloads signed with OpenPGP (aom fetch-pinned) are refused; minisign-signed downloads still work. To turn it on: install gnupg with your package manager',
      'off   yt-dlp: not installed: guildwise-runner extras install yt-dlp',
      'ok    yt-dlp (not used): /usr/bin/yt-dlp',
      "warn  docker: the shared rootless daemon /run/docker-shared.sock (accepted at install: Guildwise apps that share it can each control the other's containers)",
      'warn  devops box: DevOps cannot work on this computer yet: bwrap missing',
      'warn  docker: a Guildwise server stack runs on this daemon',
      'warn  sealing key: no key file',
      'off   repos: No projects yet: repositories are cloned here when this computer works on a project.',
      'FAIL  repo: /repos/bad is broken: bad object HEAD (remove the empty placeholder files in its .git, or re-clone it)',
      'FAIL  server CA: /etc/ca.pem not used: not a certificate',
      'FAIL  server reachable: https://gw.example.com unreachable: connect ECONNREFUSED',
      'FAIL  pairing p2: no readable config in /data/pairings/p2',
      'ok    server (Beta): https://beta.example.com /api/health -> HTTP 200',
    ];
    const fresh = [
      "warn  disk space: 5.0 GB free on the drive that holds the Guildwise app's data. Free some space; projects need about 10 GB.",
      'warn  code hosting: No code hosting is connected yet.',
      'warn  AI account: Claude is not signed in.',
      'warn  approval passkey: No approval passkey yet. Create one to approve held items on this computer.',
      'ok    virtualization: On: agents work in their own Linux space (WSL 2).',
    ];
    expect(renderText(evals)).toEqual([...legacy, ...fresh]);
    expect(exitCodeOf(evals)).toBe(1);
  });

  it('native Windows without the sandbox and without a config', async () => {
    const evals = await evaluateDoctor(
      stubProbes({
        platform: 'win32',
        loadConfig: () => {
          throw new Error('no config at /data/config.json');
        },
        sandboxState: () => ({ state: 'unsandboxed', reason: 'native Windows' }),
        virtualization: {
          platform: 'win32',
          osRelease: () => null,
          env: {},
          windows: async () => ({ hypervisor: false, firmware: false, wsl: false }),
        },
      }),
    );
    const legacy = [
      'ok    node: v22.11.0',
      'ok    git: git version 2.43.0 (need >= 2.40)',
      'FAIL  config: no config at /data/config.json',
      'ok    PDF renderer: ready (Chrome Headless Shell 131.0, shared verified copy in /b)',
      'ok    server connection: connected',
      'ok    claude: 2.1.0 (Claude Code)',
      'warn  sandbox: unsandboxed (native Windows)',
      'warn  windows: Recommended: run the Guildwise app inside WSL2, where the Claude Code sandbox works.',
      'warn         : In an admin PowerShell: wsl --install -d Ubuntu   (then reboot and create the Linux user)',
      'warn         : In Ubuntu: sudo apt update && sudo apt install -y git gh bubblewrap socat curl',
      'warn         : Install Node 22 (nvm install 22) and Claude Code (npm i -g @anthropic-ai/claude-code), then clone repos under ~/ (not /mnt/c)',
      'warn         : Install and pair the Guildwise app inside Ubuntu (guildwise-runner pair ...), then run it as a systemd user service',
      'warn         : Full steps: docs/RUNNER.md, section `Windows: run the runner inside WSL2`',
      'warn         : Opt-in without the private space (not recommended): `runtimes["claude-code"] { "sandbox": "best_effort", "allowUnsandboxed": true }` in config.json',
      'ok    docker: Docker version 27.0.1',
      'ok    pinned fetch: gpg and gpgv found (OpenPGP checks of aom fetch-pinned work)',
      'ok    yt-dlp: 2025.01.01 (/t/yt-dlp)',
      'ok    sealing key: K1234 (the Computers page shows the same id)',
      'warn  server reachable: Not paired with an organization yet.',
    ];
    const fresh = [
      "ok    disk space: 50.0 GB free on the drive that holds the Guildwise app's data.",
      'ok    code hosting: GitHub connected as octo.',
      'ok    AI account: Claude signed in.',
      'ok    approval passkey: Created on this computer.',
      'warn  virtualization: A setting inside this PC is switched off. It is called virtualization and only you can switch it on, in the screen that appears before Windows starts.',
    ];
    expect(renderText(evals)).toEqual([...legacy, ...fresh]);
    const steps = evals.find((e) => e.record.id === 'sandbox-windows-steps');
    expect(steps?.lines).toHaveLength(7);
    expect(steps?.record).toMatchObject({ state: 'needs_you', fixId: 'install-wsl2' });
  });
});
