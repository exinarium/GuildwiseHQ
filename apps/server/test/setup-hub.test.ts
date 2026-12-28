import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupHubSchema } from '@aom/shared';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { gitBrief } from '../src/commands/forges.ts';
import { installerSessionState } from '../src/commands/installer.ts';
import { clearDesktopReleaseCache } from '../src/installer/desktop-release.ts';
import { desktopSystemsOnOffer, doctorOk, splitRemote } from '../src/queries/setup-checklist.ts';
import { buildSetupHub, type HubComputer, type SetupHubFacts } from '../src/queries/setup-hub.ts';

const OWNER = 'u-owner';
const OTHER = 'u-other';
const viewer = { userId: OWNER, manager: true, business: false };

const facts = (over: Partial<SetupHubFacts> = {}): SetupHubFacts => ({
  computers: [],
  checksPassed: null,
  installer: null,
  project: null,
  agentsHired: 0,
  repository: null,
  devices: [],
  pushEnabled: true,
  ...over,
});

const computer = (over: Partial<HubComputer> = {}): HubComputer => ({
  id: 'w1',
  name: 'Sam’s PC',
  userId: OWNER,
  connected: true,
  runtimes: [],
  gitConnections: [],
  ...over,
});

const claude = {
  id: 'claude-code',
  version: '1',
  available: true,
  capabilities: [],
  accounts: [
    {
      key: 'main',
      main: true,
      source: 'config_dir',
      configDir: '~/.claude-secret-dir',
      email: 'sam@pawsome.studio',
    },
  ],
};
const github = {
  provider: 'github',
  host: 'github.com',
  state: 'connected',
  account: 'sam-okafor',
  method: 'cli',
  checkedAt: '2026-12-16T10:00:00.000Z',
};

const step = (hub: ReturnType<typeof buildSetupHub>, id: string) => {
  const s = hub.steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step ${id}`);
  return s;
};

describe('buildSetupHub', () => {
  it('a brand-new organization: every step to do, resume at the computer, land on /start', () => {
    const hub = buildSetupHub(facts(), viewer);
    expect(hub.steps.map((s) => s.id)).toEqual(['computer', 'ai', 'code', 'project', 'devices']);
    expect(hub.steps.every((s) => s.state === 'todo')).toBe(true);
    expect(hub).toMatchObject({
      doneCount: 0,
      requiredCount: 4,
      allRequiredDone: false,
      resumeAt: 'computer',
      landOnStart: true,
    });
    expect(step(hub, 'computer').link).toBe('/settings/computers?add=1');
    expect(step(hub, 'ai').link).toBe('/integrations?focus=claude-code');
    expect(step(hub, 'code').link).toBe('/integrations?focus=github');
    expect(step(hub, 'project').link).toBe('/new');
    expect(step(hub, 'devices')).toMatchObject({ optional: true, link: '/settings/devices' });
    expect(SetupHubSchema.parse(hub)).toEqual(hub);
  });

  it('lands on /start only for a person who was never shown the setup', () => {
    expect(buildSetupHub(facts(), { ...viewer, startSeen: false }).landOnStart).toBe(true);
    expect(buildSetupHub(facts(), { ...viewer, startSeen: true }).landOnStart).toBe(false);
    const project = { project: { name: 'Pawsome Booking', key: 'PAW' }, agentsHired: 0 };
    expect(buildSetupHub(facts(project), viewer).landOnStart).toBe(false);
    expect(buildSetupHub(facts(project), { ...viewer, startSeen: true }).landOnStart).toBe(false);
    const allDone = facts({
      computers: [computer({ runtimes: [claude], gitConnections: [github] })],
      ...project,
    });
    expect(buildSetupHub(allDone, { ...viewer, startSeen: false }).landOnStart).toBe(false);
    expect(buildSetupHub(allDone, { ...viewer, startSeen: true }).landOnStart).toBe(false);
  });

  it('each required step done in turn moves the resume step on and fills the done values', () => {
    let hub = buildSetupHub(facts({ computers: [computer()], checksPassed: 6 }), viewer);
    expect(step(hub, 'computer')).toMatchObject({
      state: 'done',
      values: { computerName: 'Sam’s PC', computerOnline: true, checksPassed: 6 },
    });
    expect(hub.resumeAt).toBe('ai');

    hub = buildSetupHub(facts({ computers: [computer({ runtimes: [claude] })] }), viewer);
    expect(step(hub, 'ai')).toMatchObject({
      state: 'done',
      values: { provider: 'Claude', account: 'sam@pawsome.studio', computerName: 'Sam’s PC' },
    });
    expect(hub.resumeAt).toBe('code');

    hub = buildSetupHub(
      facts({ computers: [computer({ runtimes: [claude], gitConnections: [github] })] }),
      viewer,
    );
    expect(step(hub, 'code')).toMatchObject({
      state: 'done',
      values: { provider: 'GitHub', account: 'sam-okafor' },
    });
    expect(hub.resumeAt).toBe('project');
    expect(hub.landOnStart).toBe(true);

    hub = buildSetupHub(
      facts({
        computers: [computer({ runtimes: [claude], gitConnections: [github] })],
        project: { name: 'Pawsome Booking', key: 'PAW' },
        agentsHired: 5,
      }),
      viewer,
    );
    expect(step(hub, 'project')).toMatchObject({
      state: 'done',
      values: { projectName: 'Pawsome Booking', projectKey: 'PAW', agentsHired: 5 },
    });
    expect(hub).toMatchObject({
      doneCount: 4,
      allRequiredDone: true,
      resumeAt: 'devices',
      landOnStart: false,
    });
  });

  it('all four done with the phone added: nothing left to resume', () => {
    const hub = buildSetupHub(
      facts({
        computers: [computer({ runtimes: [claude], gitConnections: [github] })],
        project: { name: 'P', key: 'P1' },
        devices: ['Sam’s phone and watch'],
      }),
      viewer,
    );
    expect(step(hub, 'devices')).toMatchObject({
      state: 'done',
      values: { devices: ['Sam’s phone and watch'] },
    });
    expect(hub).toMatchObject({ doneCount: 4, allRequiredDone: true, resumeAt: null });
  });

  it('the optional step never counts: three required done and the phone added is not done', () => {
    const hub = buildSetupHub(
      facts({ computers: [computer({ runtimes: [claude] })], devices: ['Phone'] }),
      viewer,
    );
    expect(hub.doneCount).toBe(2);
    expect(hub.allRequiredDone).toBe(false);
  });

  it('a running install waits; a failed one fails with the step detail', () => {
    let hub = buildSetupHub(
      facts({ installer: { state: 'checking', failed: false, detail: null, computerName: 'Sam’s PC' } }),
      viewer,
    );
    expect(step(hub, 'computer')).toMatchObject({
      state: 'waiting',
      reason: 'installer_running',
      values: { computerName: 'Sam’s PC' },
    });
    expect(hub.resumeAt).toBe('computer');

    hub = buildSetupHub(
      facts({
        installer: { state: 'done', failed: true, detail: 'WSL is not turned on', computerName: null },
      }),
      viewer,
    );
    expect(step(hub, 'computer')).toMatchObject({
      state: 'failed',
      reason: 'installer_failed',
      values: { detail: 'WSL is not turned on' },
    });

    // An expired session that never started leaves the step to do.
    hub = buildSetupHub(
      facts({ installer: { state: 'expired', failed: false, detail: null, computerName: null } }),
      viewer,
    );
    expect(step(hub, 'computer').state).toBe('todo');
  });

  it('an expired AI sign-in fails the AI step', () => {
    const hub = buildSetupHub(
      facts({
        computers: [computer({ runtimes: [{ id: 'claude-code', available: false, auth: 'expired' }] })],
      }),
      viewer,
    );
    expect(step(hub, 'ai')).toMatchObject({
      state: 'failed',
      reason: 'signin_expired',
      values: { provider: 'Claude', computerName: 'Sam’s PC' },
    });
  });

  it('a limited but signed-in AI counts as done; ChatGPT and Gemini get their labels', () => {
    expect(
      step(
        buildSetupHub(
          facts({
            computers: [computer({ runtimes: [{ id: 'codex', available: false, usage: 'limited' }] })],
          }),
          viewer,
        ),
        'ai',
      ).values.provider,
    ).toBe('ChatGPT');
    expect(
      step(
        buildSetupHub(
          facts({ computers: [computer({ runtimes: [{ id: 'gemini-cli', available: true }] })] }),
          viewer,
        ),
        'ai',
      ).values.provider,
    ).toBe('Gemini');
  });

  it('a refused or unreachable code host fails the code step with the runner sentence', () => {
    const refused = {
      ...github,
      state: 'not_connected',
      problem: 'token_refused',
      detail: 'GitHub refused the sign-in.',
    };
    let hub = buildSetupHub(facts({ computers: [computer({ gitConnections: [refused] })] }), viewer);
    expect(step(hub, 'code')).toMatchObject({
      state: 'failed',
      reason: 'git_refused',
      values: { provider: 'GitHub', detail: 'GitHub refused the sign-in.' },
    });
    hub = buildSetupHub(
      facts({
        computers: [
          computer({ gitConnections: [{ ...github, state: 'unavailable', problem: 'unreachable' }] }),
        ],
      }),
      viewer,
    );
    expect(step(hub, 'code').reason).toBe('git_unreachable');
  });

  it('the old way counts: an existing project repository marks the code step done', () => {
    const hub = buildSetupHub(
      facts({ repository: { host: 'gitlab.example.com', fullName: 'acme/web' } }),
      viewer,
    );
    expect(step(hub, 'code')).toMatchObject({
      state: 'done',
      values: { provider: 'GitLab', repository: 'acme/web' },
    });
  });

  it('code kept on a computer marks the code step done on that computer', () => {
    const hub = buildSetupHub(facts({ localCodeOn: 'Office laptop' }), viewer);
    expect(step(hub, 'code')).toMatchObject({ state: 'done', values: { computerName: 'Office laptop' } });
  });

  it('the AI e-mail and git account go only to the owner of the computer', () => {
    const hub = buildSetupHub(
      facts({ computers: [computer({ runtimes: [claude], gitConnections: [github] })] }),
      { ...viewer, userId: OTHER },
    );
    expect(step(hub, 'ai').values.account).toBeUndefined();
    expect(step(hub, 'code').values.account).toBeUndefined();
    expect(step(hub, 'ai').values.computerName).toBe('Sam’s PC');
  });

  it('a member cannot start the project: no link, not actionable', () => {
    const hub = buildSetupHub(facts(), { ...viewer, manager: false });
    expect(step(hub, 'project')).toMatchObject({ actionable: false, link: null });
    expect(step(hub, 'computer')).toMatchObject({ actionable: true, link: '/settings/computers?add=1' });
  });

  it('the Business view makes the code step optional: three required steps', () => {
    const hub = buildSetupHub(
      facts({ computers: [computer({ runtimes: [claude] })], project: { name: 'P', key: 'P1' } }),
      { ...viewer, business: true },
    );
    expect(step(hub, 'code').optional).toBe(true);
    expect(hub).toMatchObject({ requiredCount: 3, doneCount: 3, allRequiredDone: true, landOnStart: false });
  });

  it('push off on the server: no phone and watch step', () => {
    const hub = buildSetupHub(facts({ pushEnabled: false }), viewer);
    expect(hub.steps.map((s) => s.id)).not.toContain('devices');
  });

  it('carries no credential: config dirs, tokens and clone URLs never reach the response', () => {
    const hub = buildSetupHub(
      facts({
        computers: [
          computer({
            runtimes: [
              { ...claude, keys: [{ provider: 'anthropic', token: 'sk-ant-SECRET' }], apiKey: 'sk-SECRET2' },
            ],
            gitConnections: [
              {
                ...github,
                token: 'ghp_SECRET3',
                cloneUrl: 'https://x:ghp_SECRET4@github.com/a/b.git',
                ssh: { key: 'KEYDATA' },
              },
            ],
          }),
        ],
        checksPassed: 6,
        project: { name: 'P', key: 'P1' },
      }),
      viewer,
    );
    const json = JSON.stringify(SetupHubSchema.parse(hub));
    for (const secret of ['SECRET', 'claude-secret-dir', 'cloneUrl', 'KEYDATA', 'token', 'configDir']) {
      expect(json).not.toContain(secret);
    }
  });
});

describe('setup hub helpers', () => {
  it('splitRemote gives owner/name and drops any user part', () => {
    expect(splitRemote('github.com/acme/web')).toEqual({ host: 'github.com', fullName: 'acme/web' });
    expect(splitRemote('git@host.example/acme/web')).toEqual({ host: 'host.example', fullName: 'acme/web' });
  });

  it('doctorOk counts the ok doctor lines only', () => {
    expect(
      doctorOk([
        { step: 'doctor:git', status: 'ok' },
        { step: 'doctor:disk', status: 'warn' },
        { step: 'Pairing', status: 'ok' },
        { step: 'doctor:node', status: 'ok' },
      ]),
    ).toBe(2);
    expect(doctorOk(null)).toBe(0);
  });

  it('installerSessionState follows the session', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const later = '2026-12-16T11:00:00Z';
    expect(installerSessionState({ expires_at: later }, 0, now)).toBe('waiting');
    expect(installerSessionState({ expires_at: '2026-12-16T09:00:00Z' }, 0, now)).toBe('expired');
    expect(installerSessionState({ expires_at: later, started_at: now }, 0, now)).toBe('running');
    expect(installerSessionState({ expires_at: later, used_at: now }, 0, now)).toBe('paired');
    expect(installerSessionState({ expires_at: later, paired_at: now }, 3, now)).toBe('checking');
    expect(installerSessionState({ expires_at: later, finished_at: now }, 3, now)).toBe('done');
  });

  it('gitBrief keeps provider, host, state and account only', () => {
    expect(gitBrief([{ ...github, detail: 'x', token: 't' }])).toEqual([
      { provider: 'github', host: 'github.com', state: 'connected', account: 'sam-okafor' },
    ]);
    expect(gitBrief(null)).toEqual([]);
  });
});

describe('the involvement step', () => {
  const ids = (h: ReturnType<typeof buildSetupHub>) => h.steps.map((x) => x.id);
  it('is left out when the facts carry no involvement (non-owners)', () => {
    expect(ids(buildSetupHub(facts(), viewer))).not.toContain('involvement');
  });
  it('is an optional todo while nobody has chosen, placed after project and before devices', () => {
    const hub = buildSetupHub(facts({ involvement: { level: 'check_ins', chosen: false } }), viewer);
    expect(ids(hub)).toEqual(['computer', 'ai', 'code', 'project', 'involvement', 'devices']);
    expect(step(hub, 'involvement')).toMatchObject({
      optional: true,
      state: 'todo',
      link: '/start/involvement',
    });
    expect(hub.requiredCount).toBe(4);
    expect(SetupHubSchema.parse(hub)).toEqual(hub);
  });
  it('is done with the level once chosen, and resumeAt moves on to devices', () => {
    const done = {
      computers: [computer()],
      project: { name: 'P', key: 'P' },
      involvement: { level: 'hands_off' as const, chosen: true },
    };
    const hub = buildSetupHub(facts(done), viewer);
    expect(step(hub, 'involvement')).toMatchObject({
      state: 'done',
      values: { involvementLevel: 'hands_off' },
    });
    expect(hub.steps.find((x) => x.optional && x.state !== 'done')?.id).toBe('devices');
  });
});

describe('the desktop app on offer', () => {
  const dirs: string[] = [];
  afterEach(() => clearDesktopReleaseCache());
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const config = (desktopReleaseDir: string | undefined) => ({
    runnerReleaseDir: undefined,
    desktopReleaseDir,
    runnerReleasePubkey: undefined,
  });

  it('buildSetupHub passes the systems through, and none when the facts carry none', () => {
    const offered = buildSetupHub(facts({ desktopSystems: ['windows'] }), viewer);
    expect(offered.desktopSystems).toEqual(['windows']);
    expect(SetupHubSchema.parse(offered)).toEqual(offered);
    const none = buildSetupHub(facts(), viewer);
    expect(none.desktopSystems).toEqual([]);
    expect(SetupHubSchema.parse(none)).toEqual(none);
  });

  it('an older hub without the field still parses', () => {
    const { desktopSystems: _, ...older } = buildSetupHub(facts(), viewer);
    expect(SetupHubSchema.parse(older).desktopSystems).toBeUndefined();
  });

  it('lists only the systems the release folder offers a file for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-desktop-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'g.deb'), 'deb');
    writeFileSync(
      join(dir, 'latest.json'),
      JSON.stringify({
        version: '0.2.0',
        files: { linux: { name: 'g.deb', size: 3, sha256: 'a'.repeat(64) } },
      }),
    );
    expect(await desktopSystemsOnOffer(config(dir))).toEqual(['linux']);
  });

  it('offers none without a release folder, or with an empty one', async () => {
    expect(await desktopSystemsOnOffer(config(undefined))).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), 'hub-desktop-empty-'));
    dirs.push(dir);
    expect(await desktopSystemsOnOffer(config(dir))).toEqual([]);
  });
});
