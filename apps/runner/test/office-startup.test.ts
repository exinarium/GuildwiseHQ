import { OFFICE_ONLY_CAPABILITY } from '@aom/shared';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { OFFICE_REFUSED_COMMANDS, officeCommandRefusal } from '../src/runner.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo } from './helpers.ts';

afterAll(() => cleanupTmp());

describe('office work only: commands', () => {
  it('refuses everything that needs git, files or a shell', () => {
    for (const c of [
      'repo.clone',
      'repo.create',
      'repos.rescan',
      'vault.configure',
      'vault.write',
      'run.start',
    ])
      expect(officeCommandRefusal('office', c), c).toMatch(/^office_only_workstation: .*Linux feature/);
    for (const c of [
      'env.ensure',
      'toolchain.remove',
      'ci.run',
      'deploy.exec',
      'worktree.remove',
      'org.folder',
    ])
      expect(officeCommandRefusal('office', c), c).not.toBeNull();
    expect(OFFICE_REFUSED_COMMANDS.length).toBeGreaterThan(0);
  });

  it('still runs provider keys, limits, packs and runner updates', () => {
    for (const c of ['provider.key.set', 'shifts.limit', 'packs.sync', 'runner.pin', 'integration.test'])
      expect(officeCommandRefusal('office', c), c).toBeNull();
  });

  it('refuses nothing in full mode', () => {
    expect(officeCommandRefusal('full', 'repo.clone')).toBeNull();
    expect(officeCommandRefusal('full', 'run.start')).toBeNull();
  });
});

describe('office work only: start-up', () => {
  let h: Harness | undefined;
  afterAll(async () => {
    await h?.stop();
  });

  it('starts none of the code work and reports no repositories, git or toolchains', async () => {
    h = await startHarness({}, {}, makeRepo(), { mode: 'office', officeReason: 'no_admin' });
    const { runner, server } = h;
    expect(runner.codeWorkStarted).toEqual({
      runs: false,
      vaults: false,
      ci: false,
      rescan: false,
      gitWatch: false,
    });
    const hello = server.of('hello')[0];
    expect(hello?.repos).toEqual([]);
    expect(hello?.capabilities).toContain(OFFICE_ONLY_CAPABILITY);
    expect(hello?.runtimes.map((r) => r.id)).not.toContain('claude-code');
    expect(hello?.runtimes.map((r) => r.id)).not.toContain('mock');
    // no git, toolchain or run environment reports follow the welcome
    await new Promise((r) => setTimeout(r, 300));
    expect(server.of('git.report' as never)).toHaveLength(0);
    expect(server.of('toolchains.report' as never)).toHaveLength(0);

    server.send('command', {
      commandId: 'clone-1',
      command: 'repo.clone',
      payload: { requestId: 'r', repoId: 'x', projectId: 'p', workstationId: 'w' },
    });
    const res = await server.waitFor('command.result', (m) => m.commandId === 'clone-1');
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^office_only_workstation/);
    server.send('command', { commandId: 'run-1', command: 'run.start', payload: {} });
    const run = await server.waitFor('command.result', (m) => m.commandId === 'run-1');
    expect(run.error).toMatch(/^office_only_workstation/);
  });

  it('reports the model-only runtime available as soon as a key is entered on the PC, and never sends the key', async () => {
    const office = await startHarness({}, {}, makeRepo(), { mode: 'office', officeReason: 'no_admin' });
    const KEY = 'sk-ant-office-test-0123456789abcdef';
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    try {
      const before = office.server.of('runtimes.report').length;
      const window = office.runner.officeWindow();
      expect(window).not.toBeNull();
      const answer = await window?.enterKey({ provider: 'anthropic', key: KEY });
      expect(answer?.state).toBe('ok');
      const report = await office.server.waitFor(
        'runtimes.report',
        () => office.server.of('runtimes.report').length > before,
      );
      const direct = report.runtimes.find((r) => r.id === 'direct-model');
      expect(direct?.available).not.toBe(false);
      expect(direct?.providers?.map((p) => p.id)).toContain('anthropic');
      expect(JSON.stringify(office.server.received)).not.toContain(KEY);
    } finally {
      vi.unstubAllGlobals();
      await office.stop();
    }
  });

  it('starts the code work in full mode (the contrast)', async () => {
    const full = await startHarness();
    try {
      expect(full.runner.codeWorkStarted).toEqual({
        runs: true,
        vaults: true,
        ci: true,
        rescan: true,
        gitWatch: true,
      });
      expect(full.server.of('hello')[0]?.repos.length).toBeGreaterThan(0);
    } finally {
      await full.stop();
    }
  });
});
