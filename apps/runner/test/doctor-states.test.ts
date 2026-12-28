import {
  fixHintOf,
  PREFLIGHT_FIXES,
  PREFLIGHT_STATES_FEATURE,
  PREFLIGHT_STATES_V1,
  RUNNER_COMMAND_HELP,
} from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { gpgInstallHint } from '../src/doctor/legacy.ts';
import { reportForServer } from '../src/doctor/reporter.ts';
import {
  buildReport,
  type DoctorProbes,
  evaluateDoctor,
  renderLines,
  renderText,
  statesOf,
} from '../src/doctor/run.ts';
import { legacyOkOf, prefixOf, stateOfLegacy } from '../src/doctor/types.ts';
import { cliHint, resetCliHint } from '../src/policy/local-command.ts';
import type { Policy } from '../src/policy/schema.ts';
import { stubConfig, stubProbes } from './doctor-stub.ts';

const noDocker = (bin: string) =>
  bin === 'docker'
    ? undefined
    : { exitCode: 0, stdout: bin === 'socat' ? 'socat 1.8' : '2.1.0 (Claude Code)\n' };
const offPolicy = () => ({ docker: 'none', passkeys: [] }) as unknown as Policy;

const records = async (over: Partial<DoctorProbes>) =>
  buildReport(await evaluateDoctor(stubProbes(over))).checks;

// the fix lines read the memoised runner command: forget what a test set
afterEach(() => resetCliHint());

describe('legacy states', () => {
  it('maps a warning to needs_you only with a fix, off to optional', () => {
    expect(stateOfLegacy(true)).toBe('ok');
    expect(stateOfLegacy(false)).toBe('failed');
    expect(stateOfLegacy('off')).toBe('optional');
    expect(stateOfLegacy('off', 'install-yt-dlp')).toBe('optional');
    expect(stateOfLegacy('warn', 'set-up-docker')).toBe('needs_you');
    expect(stateOfLegacy('warn')).toBe('warning');
  });

  it('prints optional as off and only failed as FAIL', () => {
    expect(legacyOkOf('optional')).toBe('off');
    expect(legacyOkOf('warning')).toBe('warn');
    expect(legacyOkOf('needs_you')).toBe('warn');
    expect(legacyOkOf('waiting')).toBe('warn');
    expect(legacyOkOf('failed')).toBe(false);
    expect(prefixOf('off')).toBe('off ');
  });
});

describe('Docker: one line', () => {
  for (const [name, exec] of [
    ['not installed', noDocker],
    ['installed', undefined],
  ] as const) {
    it(`Docker off (${name}) gives exactly one optional "Docker" line`, async () => {
      const checks = await records({ policy: offPolicy, ...(exec ? { exec: async (b) => exec(b) } : {}) });
      const docker = checks.filter((c) => c.title === 'Docker');
      expect(docker).toHaveLength(1);
      expect(docker[0]).toMatchObject({ id: 'docker-daemon', state: 'optional' });
      expect(docker[0]?.detail).toMatch(/^Off: /);
      expect(checks.some((c) => c.id === 'docker-cli')).toBe(false);
    });
  }

  it('macOS without Docker: one Docker line, Off', async () => {
    const checks = await records({ platform: 'darwin', policy: offPolicy, exec: async (b) => noDocker(b) });
    expect(checks.filter((c) => c.title === 'Docker').map((c) => c.state)).toEqual(['optional']);
  });

  it('Docker on and working gives one ok line', async () => {
    const checks = await records({});
    const docker = checks.filter((c) => c.title === 'Docker');
    expect(docker).toHaveLength(1);
    expect(docker[0]).toMatchObject({ id: 'docker-daemon', state: 'ok' });
  });

  it('a rootless daemon that is not running still needs you, with its fix', async () => {
    const checks = await records({ rootlessDaemon: async () => false });
    expect(checks.filter((c) => c.title === 'Docker')).toEqual([
      expect.objectContaining({ state: 'needs_you', fixId: 'set-up-docker' }),
    ]);
  });

  it('Windows: the one Docker line is the CLI; not installed is Off', async () => {
    const checks = await records({ platform: 'win32', exec: async (b) => noDocker(b) });
    expect(checks.filter((c) => c.title === 'Docker')).toEqual([
      expect.objectContaining({ id: 'docker-cli', state: 'optional' }),
    ]);
  });

  it('a server stack on the daemon is its own line, not a second Docker line', async () => {
    const checks = await records({ t12Warning: () => 'a Guildwise server stack runs on this daemon' });
    expect(checks.filter((c) => c.title === 'Docker')).toHaveLength(1);
    expect(checks.find((c) => c.id === 'docker-server-stack')).toMatchObject({
      title: 'Guildwise server on Docker',
      state: 'warning',
    });
  });
});

describe('repositories', () => {
  it('no repositories on a new computer is optional and says there are no projects yet', async () => {
    const checks = await records({ scanAllRepos: async () => [] });
    const repos = checks.find((c) => c.id === 'repos');
    expect(repos?.state).toBe('optional');
    expect(repos?.detail).toMatch(/^No projects yet/);
  });

  it('repositories found is ok', async () => {
    expect((await records({})).find((c) => c.id === 'repos')?.state).toBe('ok');
  });
});

describe('pinned downloads without gpg', () => {
  const cases = [
    { platform: 'darwin', osRelease: null, own: 'brew install gnupg' },
    { platform: 'linux', osRelease: 'ID=ubuntu\nID_LIKE=debian\n', own: 'sudo apt install gnupg gpgv' },
    { platform: 'linux', osRelease: 'ID="fedora"\n', own: 'sudo dnf install gnupg2' },
    { platform: 'linux', osRelease: 'ID=arch\n', own: 'install gnupg with your package manager' },
    { platform: 'win32', osRelease: null, own: 'winget install GnuPG.GnuPG' },
  ] as const;
  const all = ['brew install', 'apt install', 'dnf install', 'winget install'];
  for (const c of cases) {
    it(`${c.platform}${c.osRelease ? ` (${c.osRelease.split('\n')[0]})` : ''}: only its own instruction`, async () => {
      const checks = await records({
        platform: c.platform,
        pgpFound: () => false,
        osRelease: () => c.osRelease,
      });
      const pinned = checks.find((x) => x.id === 'pinned-fetch');
      expect(pinned?.state).toBe('optional');
      expect(pinned?.detail).toContain(c.own);
      expect(pinned?.detail).toContain('aom fetch-pinned');
      expect(pinned?.detail).toMatch(/are refused/);
      for (const other of all.filter((o) => !c.own.includes(o))) expect(pinned?.detail).not.toContain(other);
    });
  }

  it('the hint reads ID_LIKE for a Debian derivative', () => {
    expect(gpgInstallHint('linux', 'ID=linuxmint\nID_LIKE="ubuntu debian"')).toBe(
      'sudo apt install gnupg gpgv',
    );
    expect(gpgInstallHint('linux', null)).toBe('install gnupg with your package manager');
  });
});

describe('organization lines', () => {
  const titles = ['Connected to the organization', 'Server reachable'];
  const scenarios: Array<[string, Partial<DoctorProbes>, string, string]> = [
    ['connected', {}, 'ok', 'ok'],
    [
      'connecting (first minutes)',
      { connectionLine: () => ({ ok: 'warn', detail: 'connecting' }) },
      'waiting',
      'ok',
    ],
    [
      'unreachable',
      {
        connectionLine: () => ({ ok: false, detail: 'not connected for 10 min' }),
        healthFetch: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      },
      'failed',
      'failed',
    ],
    ['runner not running', { connectionLine: () => null }, 'waiting', 'ok'],
    [
      'not paired',
      {
        connectionLine: () => null,
        loadConfig: () => {
          throw new Error('no config');
        },
      },
      'waiting',
      'waiting',
    ],
  ];
  for (const [name, over, conn, health] of scenarios) {
    it(`${name}: each line exactly once, with its own title`, async () => {
      const checks = await records(over);
      for (const t of titles) expect(checks.filter((c) => c.title === t)).toHaveLength(1);
      expect(checks.find((c) => c.id === 'server-connection')).toMatchObject({
        title: titles[0],
        state: conn,
      });
      expect(checks.find((c) => c.id === 'server-health')).toMatchObject({ title: titles[1], state: health });
    });
  }
});

describe('needs you is a real action', () => {
  const computers: Array<Partial<DoctorProbes>> = [
    {},
    {
      platform: 'darwin',
      policy: offPolicy,
      exec: async (b) => noDocker(b),
      pgpFound: () => false,
      scanAllRepos: async () => [],
      ai: { runtimes: ['claude-code'], status: async () => ({ state: 'not_connected' }) },
      passkey: {
        policy: () => ({ passkeys: [] }) as unknown as Policy,
        offers: () => [],
        workstationId: 'ws-1',
      },
    },
    {
      sandboxState: () => ({ state: 'unsandboxed', reason: 'allowUnsandboxed is on' }),
      sealingKeyId: () => {
        throw new Error('no key file');
      },
      rootlessDaemon: async () => false,
      ytDlpLines: async () => [{ ok: 'warn', name: 'yt-dlp', detail: 'not installed in /t (optional)' }],
      probeBwrap: () => ({ ok: false, reason: 'bwrap missing' }),
      loadConfig: () => stubConfig({ uploadScan: { enabled: false, clamd: '' } }),
    },
  ];
  it('every needs_you record carries a known fix with a command', async () => {
    for (const over of computers) {
      for (const c of await records(over)) {
        if (c.state !== 'needs_you') continue;
        expect(c.fixId, c.id).toBeDefined();
        expect(PREFLIGHT_FIXES[c.fixId as string], c.id).toBeDefined();
        expect(fixHintOf(c.fixId as string, cliHint), c.id).toBeTruthy();
      }
    }
  });

  it('warnings without a fix are warnings, not needs you', async () => {
    const checks = await records(computers[2] as Partial<DoctorProbes>);
    expect(checks.find((c) => c.id === 'sandbox')?.state).toBe('warning');
    expect(checks.find((c) => c.id === 'sealing-key')?.state).toBe('warning');
    expect(checks.find((c) => c.id === 'yt-dlp')).toMatchObject({
      state: 'optional',
      fixId: 'install-yt-dlp',
    });
  });

  it('the text doctor prints the fix command under a Needs you line', async () => {
    const evals = await evaluateDoctor(
      stubProbes({ ai: { runtimes: ['claude-code'], status: async () => ({ state: 'not_connected' }) } }),
    );
    const full = 'sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner';
    resetCliHint(full);
    const text = renderText(evals, 'darwin');
    const i = text.findIndex((l) => l.includes('AI account'));
    expect(text[i + 1]).toBe(`      to fix: run ${full} connect ai --terminal`);
    expect(renderText(evals)).not.toContain(`      to fix: run ${full} connect ai --terminal`);
  });

  it("the fix line names this runner's short command when it is in place", async () => {
    const evals = await evaluateDoctor(
      stubProbes({ ai: { runtimes: ['claude-code'], status: async () => ({ state: 'not_connected' }) } }),
    );
    resetCliHint('guildwise-runner-uat');
    const text = renderText(evals, 'darwin');
    const i = text.findIndex((l) => l.includes('AI account'));
    expect(text[i + 1]).toBe('      to fix: run guildwise-runner-uat connect ai --terminal');
  });

  it('the fix line shows the placeholder and the help line when the command is not known', async () => {
    const evals = await evaluateDoctor(
      stubProbes({ ai: { runtimes: ['claude-code'], status: async () => ({ state: 'not_connected' }) } }),
    );
    resetCliHint(null);
    const text = renderText(evals, 'darwin');
    const i = text.findIndex((l) => l.includes('AI account'));
    expect(text[i + 1]).toBe(
      `      to fix: run <runner command> connect ai --terminal (${RUNNER_COMMAND_HELP})`,
    );
  });
});

describe('states for older readers', () => {
  it('--states 1 prints the v1 states, --states 2 all of them', async () => {
    const evals = await evaluateDoctor(stubProbes({ policy: offPolicy, scanAllRepos: async () => [] }));
    const v1 = renderLines(buildReport(evals, 1), 'linux');
    const v2 = renderLines(buildReport(evals, 2), 'linux');
    const statesIn = (s: string) =>
      new Set(
        s
          .trim()
          .split('\n')
          .map((l) => l.split('\t')[0]),
      );
    for (const s of statesIn(v1)) expect(PREFLIGHT_STATES_V1).toContain(s);
    expect(statesIn(v2).has('optional')).toBe(true);
    expect(v1).toMatch(/^ok\trepos\t/m);
    expect(statesOf('2')).toBe(2);
    expect(statesOf(undefined)).toBe(1);
    expect(statesOf('3')).toBe(1);
  });

  it('sends the full report only to a server that announced the feature', async () => {
    const report = buildReport(await evaluateDoctor(stubProbes({ policy: offPolicy })));
    const states = (r: typeof report) => r.checks.map((c) => c.state);
    expect(states(reportForServer(report, new Set()))).not.toContain('optional');
    expect(states(reportForServer(report, new Set([PREFLIGHT_STATES_FEATURE])))).toContain('optional');
  });
});
