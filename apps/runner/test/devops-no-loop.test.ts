import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { FileAuthority } from '../src/policy/authority.ts';
import { HeldStore } from '../src/policy/held.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { profileOf } from '../src/policy/trust-profile.ts';
import { type Harness, noBox, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

cleanupTmp();

/**
 * UAT 1.10.0 finding 3 on the runner: a DevOps request looped (a NEW held devops.task about every minute). The held shift
 * was never accepted, so the server released it after 30 s, re-queued the request and sent a new shift, held again. A
 * held DevOps shift is now accepted, a request is held once (a new shift of it updates that item), a request blocked by
 * Install off shows as one item on Approvals on this computer, and the local install choice reaches the server.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
function granted(extra: Record<string, unknown> = {}) {
  const dir = tmp('aom-policy-');
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: true, ...extra });
  return { dir, store, authority: new FileAuthority(store) };
}
function devopsStart(agentId: string, requestId?: string) {
  const m = makeDevopsStart({ agentId, summary: 'install Node 22' }) as Record<string, any>;
  m.orgId = ORG;
  if (requestId) m.devops = { ...m.devops, requestId, threadId: requestId };
  return m;
}

describe('a DevOps request held for a local yes', () => {
  it('is accepted, and a new shift of the same request does not make a second held task', async () => {
    const agentId = uuidv7();
    const a = granted({ devops: { agents: { [ORG]: agentId } }, devopsRequests: 'ask' });
    h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 });
    noBox(h);
    const first = devopsStart(agentId);
    h.server.send('shift.start', first);
    const held = await h.server.waitFor('approvals.held', (m) =>
      m.items.some((i) => i.kind === 'devops.task'),
    );
    const item = held.items.find((i) => i.kind === 'devops.task');
    // accepted: the server does not release it after 30 s
    await h.server.waitFor('shift.accepted', (m) => m.shiftId === first.shiftId);
    // the server re-sends the request as a new shift (a reconnect, an older server's release): still ONE held task
    for (let i = 0; i < 3; i++) {
      const again = { ...devopsStart(agentId, first.devops.requestId), shiftId: uuidv7() };
      h.server.send('shift.start', again);
      await h.server.waitFor('shift.accepted', (m) => m.shiftId === again.shiftId);
    }
    await new Promise((r) => setTimeout(r, 300));
    const items = new HeldStore(a.dir).list().filter((r) => r.kind === 'devops.task');
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe(item?.id);
    expect(
      (h.server.of('approvals.held').at(-1)?.items ?? []).filter((i) => i.kind === 'devops.task'),
    ).toHaveLength(1);
    // the one item runs the newest shift
    expect((items[0]?.replay.body as { shiftId?: string } | undefined)?.shiftId).not.toBe(first.shiftId);
  });
});

describe('a local no (REVIEW S1)', () => {
  it('a held DevOps task denied on the workstation is refused as such, so the server ends the request', async () => {
    const agentId = uuidv7();
    const a = granted({ devops: { agents: { [ORG]: agentId } }, devopsRequests: 'ask' });
    h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 });
    noBox(h);
    const start = devopsStart(agentId);
    h.server.send('shift.start', start);
    const held = await h.server.waitFor('approvals.held', (m) =>
      m.items.some((i) => i.kind === 'devops.task'),
    );
    const item = held.items.find((i) => i.kind === 'devops.task');
    new HeldStore(a.dir).decide(item?.id as string, 'denied', 'local');
    const rejected = await h.server.waitFor('shift.rejected', (m) => m.shiftId === start.shiftId);
    expect(rejected).toMatchObject({ refusedLocally: true, detail: 'denied on the workstation' });
  });

  it('Rework 2: a new shift of a request refused here (the reconnect race) is refused at once, with no new held item', async () => {
    const agentId = uuidv7();
    const a = granted({ devops: { agents: { [ORG]: agentId } }, devopsRequests: 'ask' });
    h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 });
    noBox(h);
    const start = devopsStart(agentId);
    h.server.send('shift.start', start);
    const held = await h.server.waitFor('approvals.held', (m) =>
      m.items.some((i) => i.kind === 'devops.task'),
    );
    new HeldStore(a.dir).decide(
      held.items.find((i) => i.kind === 'devops.task')?.id as string,
      'denied',
      'local',
    );
    await h.server.waitFor('shift.rejected', (m) => m.shiftId === start.shiftId);
    // the server had already ended that shift as lost and sends the request again
    const again = { ...devopsStart(agentId, start.devops.requestId), shiftId: uuidv7() };
    h.server.send('shift.start', again);
    const refused = await h.server.waitFor('shift.rejected', (m) => m.shiftId === again.shiftId);
    expect(refused).toMatchObject({ refusedLocally: true, detail: 'refused on this workstation earlier' });
    expect(h.server.of('shift.accepted').some((m) => m.shiftId === again.shiftId)).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(new HeldStore(a.dir).list().filter((r) => r.kind === 'devops.task')).toEqual([]);
  });
});

describe('a DevOps request blocked by Install off', () => {
  it('shows as one item on Approvals on this computer, with the switch and the local command', async () => {
    // runner-authority-fixes Rework 1 (S2): a switch wait needs the guard's own refusal of the command (the agent's
    // words alone no longer pick a switch), so the agent here is scripted: the guard refused `npm i -g node@22`
    const adapter = new ScriptedAdapter(async (input, ctl) => {
      await ctl.post('/v1/rpc', {
        method: 'devops.audit',
        params: {
          entries: [
            {
              at: new Date().toISOString(),
              sessionRef: input.shiftId,
              kind: 'shift',
              decision: 'refused',
              rule: 'install_off',
              command: 'npm i -g node@22',
            },
          ],
        },
      });
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'devops_approval',
          note: 'Needs approval',
          data: {
            action: 'install Node 22',
            reason: 'needed',
            commands: ['npm i -g node@22'],
            blockedBy: 'allowInstall',
          },
        },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
    const start = makeDevopsStart({ summary: 'install Node 22' }) as Record<string, any>;
    h.server.send('shift.start', start);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === start.shiftId, 60_000);
    const report = h.server.of('shift.report').find((r) => r.shiftId === start.shiftId);
    expect(report?.report).toMatchObject({ kind: 'outcome', outcomeId: 'devops_approval' });
    const blocked = h.runner.blockedDevops();
    expect(blocked).toEqual([
      expect.objectContaining({
        requestId: start.devops.requestId,
        switch: 'allowInstall',
        switchLabel: 'Install packages and tools',
        agentName: 'Atlas',
      }),
    ]);
  });

  it('the local install choice is sent on welcome and whenever it changes', async () => {
    const a = granted({ devopsInstall: true });
    h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 });
    await h.server.waitFor('devops.install.local', (m) => m.on === true);
    a.store.update((p) => ({ ...p, devopsInstall: false }));
    await h.server.waitFor('devops.install.local', (m) => m.on === false);
    await new Promise((r) => setTimeout(r, 300));
    expect(h.server.of('devops.install.local').map((m) => m.on)).toEqual([true, false]);
  });

  it('nothing is sent while the choice was never made here', async () => {
    const a = granted();
    h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 });
    await new Promise((r) => setTimeout(r, 400));
    expect(h.server.of('devops.install.local')).toEqual([]);
  });
});

describe('REVIEW S2 and S3', () => {
  it('the de-duplicated item reads as the shift it will run, and server text loses control and bidi characters', async () => {
    const agentId = uuidv7();
    const a = granted({ devops: { agents: { [ORG]: agentId } }, devopsRequests: 'ask' });
    h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50 });
    noBox(h);
    const first = devopsStart(agentId);
    h.server.send('shift.start', first);
    await h.server.waitFor('approvals.held', (m) => m.items.some((i) => i.kind === 'devops.task'));
    const again: Record<string, any> = { ...devopsStart(agentId, first.devops.requestId), shiftId: uuidv7() };
    again.devops = { ...again.devops, summary: 'restart the app \u202Eexe.txt\u001b[31m' };
    again.agent = { ...again.agent, name: 'Forge\u2066' };
    h.server.send('shift.start', again);
    await h.server.waitFor('shift.accepted', (m) => m.shiftId === again.shiftId);
    await new Promise((r) => setTimeout(r, 300));
    const items = new HeldStore(a.dir).list().filter((r) => r.kind === 'devops.task');
    expect(items).toHaveLength(1);
    expect(items[0]?.summary).toContain('restart the app exe.txt[31m');
    for (const bad of ['\u202E', '\u2066', '\u001b']) expect(items[0]?.summary).not.toContain(bad);
    expect(items[0]?.detail).toContain('restart the app');
    // Rework 2: the multi-line approval text loses them too (line breaks stay)
    for (const bad of ['\u202E', '\u2066', '\u001b']) expect(items[0]?.detail).not.toContain(bad);
    expect(items[0]?.detail).toContain('\n');
  });
});

describe('an environment check under the Strict profile with the organization tool policy', () => {
  // the node tool probe must not reach the network for release metadata in a test
  const offline = {
    fetchText: async (): Promise<string> => {
      throw new Error('no network in tests');
    },
    download: async (): Promise<void> => {
      throw new Error('no network in tests');
    },
  };
  function ensureCheck(harness: Harness, commandId: string) {
    harness.server.send('command', {
      commandId,
      command: 'env.ensure',
      payload: {
        requestId: uuidv7(),
        projectId: uuidv7(),
        repos: [{ repoId: uuidv7(), name: 'toy', remoteUrlNormalized: harness.repo.remoteNormalized }],
        access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false },
        toolPolicy: 'trusted',
        orgId: ORG,
      },
    });
  }

  it('is held for a local yes when the repository has dependencies to install, and installs nothing before it', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo.clone, 'package.json'), '{"name":"toy","version":"1.0.0","private":true}\n');
    writeFileSync(
      join(repo.clone, 'package-lock.json'),
      '{"name":"toy","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"toy","version":"1.0.0"}}}\n',
    );
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'npm manifest']);
    sh(repo.clone, 'git', ['push']);
    const a = granted();
    expect(profileOf(a.store.get())).toBe('strict');
    h = await startHarness(
      {},
      { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50, userInstallDeps: offline },
      repo,
    );
    const commandId = uuidv7();
    ensureCheck(h, commandId);
    const held = await h.server.waitFor('approvals.held', (m) =>
      m.items.some((i) => i.kind === 'env.ensure'),
    );
    expect(held.items.filter((i) => i.kind === 'env.ensure')).toHaveLength(1);
    const records = new HeldStore(a.dir).list().filter((r) => r.kind === 'env.ensure');
    expect(records).toHaveLength(1);
    // exactly the dependency install waits for the yes (tool installs go to the tool manager)
    expect(records[0]?.actions?.map((x) => x.kind)).toEqual(['deps.install']);
    expect(records[0]?.actions?.[0]?.fields).toMatchObject({
      repo: repo.remoteNormalized,
      command: expect.stringMatching(/^npm install/),
    });
    // nothing runs and nothing is installed before the yes
    await new Promise((r) => setTimeout(r, 300));
    expect(h.server.of('command.result').filter((m) => m.commandId === commandId)).toEqual([]);
    expect(existsSync(join(repo.clone, 'node_modules'))).toBe(false);
  });

  it('runs without a hold when the repository has no stack (nothing to install, no folder)', async () => {
    const a = granted();
    expect(profileOf(a.store.get())).toBe('strict');
    h = await startHarness(
      {},
      { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50, userInstallDeps: offline },
    );
    const commandId = uuidv7();
    ensureCheck(h, commandId);
    const res = await h.server.waitFor('command.result', (m) => m.commandId === commandId);
    expect(res).toMatchObject({ ok: true, result: { state: 'ready' } });
    expect(new HeldStore(a.dir).list().filter((r) => r.kind === 'env.ensure')).toEqual([]);
    expect(h.server.of('approvals.held').some((m) => m.items.some((i) => i.kind === 'env.ensure'))).toBe(
      false,
    );
  });
});
