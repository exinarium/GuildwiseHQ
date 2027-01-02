import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DevopsShift, renderDevopsPrompt, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockScanEnv } from '../src/adapters/mock.ts';
import { MOCK_SCAN_PROMPT_ENV, scanTaskFromPrompt } from '../src/adapters/mock-scan.ts';
import { SCAN_RPC_ALLOWED } from '../src/devops/requests.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * The mock DevOps engineer in a "Scan with DevOps" request: a read-only scan may not call `aom card` (`card.get` is not
 * in SCAN_RPC_ALLOWED), so the mock reads its task from the scan prompt, like a real tool, and ends with the verbs a scan
 * may use (`aom setup propose`, then the `aom devops-done` report).
 */

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.stop();
  h = undefined;
});

const REPO_ID = '01890000-0000-7000-8000-000000000001';

function devopsShift(over: Partial<DevopsShift> = {}): DevopsShift {
  return {
    requestId: uuidv7(),
    threadId: uuidv7(),
    summary: 'Scan the project [no_proposal]',
    requestedBy: { kind: 'user', id: uuidv7(), name: 'Pieter' },
    fromWorkstationOwner: true,
    workstationName: 'Desk',
    access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
    ...over,
  } as DevopsShift;
}

function runScan(): NonNullable<DevopsShift['scan']> {
  return {
    area: 'run',
    projectKey: 'TOY',
    projectName: 'Toy',
    repos: [
      {
        repoId: REPO_ID,
        name: 'toy-app',
        remoteUrlNormalized: 'example.com/toy-app',
        clonePath: '/home/u/src/toy-app',
        workingBranch: 'main',
      },
    ],
    runInstructions: 'Start it with docker compose up.',
    repoInstructions: [],
    currentPlan: null,
    note: 'it is a node app',
  };
}

function deployScan(): NonNullable<DevopsShift['scan']> {
  return {
    ...runScan(),
    area: 'deploy',
    deploy: {
      targets: [
        {
          name: 'this-pc',
          kind: 'local_docker',
          host: null,
          appUrl: null,
          production: false,
          workstationName: 'Desk',
        },
        {
          name: 'live',
          kind: 'remote_ssh',
          host: 'prod-box',
          appUrl: 'https://example.com',
          production: true,
          workstationName: null,
        },
      ],
      currentSetup: null,
      currentRecipe: null,
      probes: [{ label: 'docker on this computer', json: '{"composeFiles":[]}' }],
    },
  };
}

describe('scanTaskFromPrompt reads the task from the real scan prompt', () => {
  it('a run scan: area, repository and the request text only', () => {
    const task = scanTaskFromPrompt(renderDevopsPrompt(devopsShift({ scan: runScan() })));
    expect(task).toEqual({
      summary: 'Scan the project [no_proposal]',
      scan: { area: 'run', repos: [{ repoId: REPO_ID, name: 'toy-app' }] },
    });
    // the scan section names docker; the summary must not, or the mock marks environment problems as fixed
    expect(task?.summary).not.toMatch(/docker/i);
  });

  it('a deploy scan: the local and the ssh target with their kinds and host', () => {
    const task = scanTaskFromPrompt(
      renderDevopsPrompt(devopsShift({ summary: 'Scan the deploy of toy', scan: deployScan() })),
    );
    expect(task?.scan.area).toBe('deploy');
    expect(task?.scan.repos).toEqual([{ repoId: REPO_ID, name: 'toy-app' }]);
    expect(task?.scan.deploy?.targets).toEqual([
      { name: 'this-pc', kind: 'local_docker', host: null },
      { name: 'live', kind: 'remote_ssh', host: 'prod-box' },
    ]);
    expect(task?.summary).toBe('Scan the deploy of toy');
  });

  it('a request not from the workstation owner: the fenced request text is still the summary', () => {
    const task = scanTaskFromPrompt(
      renderDevopsPrompt(
        devopsShift({ fromWorkstationOwner: false, summary: 'Scan it [no_proposal]', scan: runScan() }),
      ),
    );
    expect(task?.summary).toContain('Scan it [no_proposal]');
    expect(task?.summary).not.toContain('## Scan request');
    expect(task?.scan.repos).toHaveLength(1);
  });

  it('a prompt without a scan request is not a scan task', () => {
    expect(scanTaskFromPrompt(renderDevopsPrompt(devopsShift({ summary: 'start the app' })))).toBeNull();
    expect(scanTaskFromPrompt('# DevOps request\n\n## Request\n\ninstall node\n')).toBeNull();
  });
});

describe('mockScanEnv: the scan prompt reaches the mock only in a read-only scan', () => {
  const sandbox = () => {
    const dir = join(tmp('aom-mock-scan-'), 'config');
    return { home: dir, configDir: dir, scratch: dir, tmp: dir };
  };

  it('a read-only scan: the prompt is written to the config folder and named in the environment', () => {
    const sb = sandbox();
    const env = mockScanEnv({
      kind: 'devops',
      devopsGuard: { sessionRef: 's', readOnlyScan: true },
      prompt: 'the scan prompt',
      sandbox: sb,
    });
    const file = env[MOCK_SCAN_PROMPT_ENV] as string;
    expect(file).toBe(join(sb.configDir, 'scan-prompt.md'));
    expect(readFileSync(file, 'utf8')).toBe('the scan prompt');
  });

  it('a plain DevOps request and a card shift get nothing (they start with aom card)', () => {
    const sb = sandbox();
    expect(
      mockScanEnv({ kind: 'devops', devopsGuard: { sessionRef: 's' }, prompt: 'p', sandbox: sb }),
    ).toEqual({});
    expect(mockScanEnv({ kind: 'card', prompt: 'p', sandbox: sb })).toEqual({});
    expect(existsSync(join(sb.configDir, 'scan-prompt.md'))).toBe(false);
  });
});

describe('the mock DevOps engineer in a scan shift (real mock runtime, real aom CLI)', () => {
  async function runScanShift(scanKind: 'run_scan' | 'deploy_scan', scan: NonNullable<DevopsShift['scan']>) {
    const methods: string[] = [];
    h = await startHarness({
      rpc: (m) => {
        methods.push(m.method);
        return m.method === 'setup.propose' ? { ok: true, result: { proposalId: uuidv7() } } : { ok: false };
      },
    });
    // every runner verb of a scan shift passes the allow-list check: record what the shift asked for
    const asked = vi.spyOn(SCAN_RPC_ALLOWED as Set<string>, 'has');
    const base = makeDevopsStart({ summary: `Scan ${scanKind}` }) as Record<string, any>;
    const msg: Record<string, any> = { ...base, devops: { ...base.devops, scanKind, scan } };
    h.server.send('shift.start', msg);
    const ended = await h.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    await h.runner.supervisor.whenSettled(msg.shiftId);
    const reports = h.server.of('shift.report').filter((r) => r.shiftId === msg.shiftId);
    return { ended, reports, methods, asked: asked.mock.calls.map((c) => c[0]) };
  }

  it('a run scan reads its task without aom card, proposes and ends with devops-done', async () => {
    const r = await runScanShift('run_scan', runScan());
    expect(r.ended.outcome).toBe('reported');
    expect(r.reports[0]?.report).toMatchObject({ kind: 'outcome', outcomeId: 'devops_done' });
    expect(JSON.stringify(r.reports[0]?.report)).toContain('mock scan: proposal submitted');
    expect(r.asked).not.toContain('card.get');
    expect(r.asked).toContain('setup.propose');
    for (const m of r.asked) expect(SCAN_RPC_ALLOWED.has(m), m).toBe(true);
    expect(r.methods).toEqual(['setup.propose']);
  });

  it('a deploy scan reads its targets without aom card and ends with devops-done', async () => {
    const r = await runScanShift('deploy_scan', deployScan());
    expect(r.ended.outcome).toBe('reported');
    expect(r.reports[0]?.report).toMatchObject({ kind: 'outcome', outcomeId: 'devops_done' });
    expect(JSON.stringify(r.reports[0]?.report)).toContain('mock deploy scan');
    expect(r.asked).not.toContain('card.get');
    // the local target is probed (the only Docker the test computer may have is none: no stack, no proposal)
    expect(r.asked).toContain('deploy.probe');
    for (const m of r.asked) expect(SCAN_RPC_ALLOWED.has(m), m).toBe(true);
    // besides the scan's own verbs, the server sees only the runner's record of the probe, never a card request
    for (const m of r.methods) expect(SCAN_RPC_ALLOWED.has(m) || m === 'deploy.probe.record', m).toBe(true);
  });

  it('a plain DevOps request still starts with aom card and is done', async () => {
    h = await startHarness();
    const start = makeDevopsStart({ summary: 'start the app' });
    h.server.send('shift.start', start);
    const ended = await h.server.waitFor('shift.ended', (m) => m.shiftId === start.shiftId, 60_000);
    await h.runner.supervisor.whenSettled(start.shiftId as string);
    expect(ended.outcome).toBe('reported');
    const [rep] = h.server.of('shift.report').filter((r) => r.shiftId === start.shiftId);
    expect(rep?.report).toMatchObject({ outcomeId: 'devops_done', data: { summary: 'mock: start the app' } });
  });
});
