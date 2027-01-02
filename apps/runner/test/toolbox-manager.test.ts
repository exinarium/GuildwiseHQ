import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InstalledStore } from '../src/toolbox/installed.ts';
import {
  type ComputerLevel,
  decide,
  type EnsureCtx,
  relayAllowed,
  ToolManager,
  type ToolPolicy,
} from '../src/toolbox/manager.ts';
import type { TrustedTool } from '../src/toolbox/trusted-list.ts';
import { createUserInstaller, toolchainsRoot } from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const BYTES = Buffer.from('#!/bin/sh\necho demo 1.2.3\n');
const GOOD = createHash('sha256').update(BYTES).digest('hex');

function listWith(sha256: string): TrustedTool[] {
  return [
    {
      id: 'demo',
      label: 'Demo 1',
      version: '1.2.3',
      files: {
        'linux-x64': {
          url: 'https://example.test/demo',
          sha256,
          sizeBytes: BYTES.length,
          format: 'file',
          bins: { demo: 'demo' },
        },
      },
      unsupported: {
        'linux-arm64': 'No build for this platform.',
        'darwin-x64': 'No build for this platform.',
        'darwin-arm64': 'No build for this platform.',
      },
    },
  ];
}

const ctx = (policy: ToolPolicy, projectId = 'p1'): EnsureCtx => ({ projectId, orgId: 'o1', policy });

function setup(sha256: string, level: ComputerLevel = 'balanced', arch = 'x64') {
  const home = tmp('toolbox-home-');
  const state = tmp('toolbox-state-');
  const root = toolchainsRoot(home);
  const downloads: string[] = [];
  const raised: string[] = [];
  const labels: string[] = [];
  const passkey: boolean[] = [];
  const installer = createUserInstaller({
    uid: () => 1000,
    home: () => home,
    accountHome: () => home,
    platform: 'linux',
    arch,
    download: async (url, dest) => {
      downloads.push(url);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, BYTES);
    },
  });
  const store = new InstalledStore(join(state, 'tools.json'));
  const mgr = new ToolManager({
    store,
    installer,
    root,
    platform: 'linux',
    arch,
    level: () => level,
    list: listWith(sha256),
    raise: async (r) => {
      raised.push(r.requestId);
      labels.push(r.label);
      passkey.push(r.needsPasskey);
    },
    now: () => '2026-12-16T10:00:00.000Z',
  });
  return { mgr, store, root, downloads, raised, labels, passkey, state };
}

describe('decide', () => {
  const levels: ComputerLevel[] = ['balanced', 'strict', 'setup'];
  const policies: ToolPolicy[] = ['trusted', 'ask', 'never'];
  it.each(levels.flatMap((l) => policies.flatMap((p) => [true, false].map((o) => [l, p, o] as const))))(
    '%s computer, %s policy, on list %s',
    (level, policy, onList) => {
      const got = decide(level, policy, onList);
      if (policy === 'never') expect(got).toBe('refuse');
      else if (policy === 'trusted' && level === 'balanced' && onList) expect(got).toBe('install');
      else expect(got).toBe('ask');
    },
  );

  it('accepts a relayed answer only where it is safe', () => {
    expect(relayAllowed('strict', true, true)).toBe(true);
    expect(relayAllowed('setup', true, true)).toBe(true);
    expect(relayAllowed('balanced', false, false)).toBe(true);
    expect(relayAllowed('balanced', true, false)).toBe(true);
    // a trusted entry with no pinned file for this platform is not enough on Strict
    expect(relayAllowed('strict', true, false)).toBe(false);
    expect(relayAllowed('setup', true, false)).toBe(false);
    expect(relayAllowed('strict', false, false)).toBe(false);
    expect(relayAllowed('setup', false, false)).toBe(false);
  });
});

describe('ToolManager', () => {
  it('installs a trusted tool at the pinned version with no question, and records the project', async () => {
    const s = setup(GOOD);
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    expect(r).toEqual({ id: 'demo', status: 'installed', version: '1.2.3' });
    expect(s.raised).toEqual([]);
    expect(existsSync(join(s.root, 'demo', '1.2.3', 'demo'))).toBe(true);
    const rec = s.mgr.list();
    expect(rec).toHaveLength(1);
    expect(rec[0]).toMatchObject({ id: 'demo', version: '1.2.3', source: 'trusted', projects: ['p1'] });
    expect(rec[0]?.path.startsWith(s.root)).toBe(true);
    const saved = JSON.parse(readFileSync(join(s.state, 'tools.json'), 'utf8'));
    expect(saved.tools[0].id).toBe('demo');
  });

  it('reuses an existing install for a second project without downloading again', async () => {
    const s = setup(GOOD);
    await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted', 'p1'));
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted', 'p2'));
    expect(r).toEqual({ id: 'demo', status: 'reused', version: '1.2.3' });
    expect(s.downloads).toHaveLength(1);
    expect(s.mgr.list()[0]?.projects).toEqual(['p2', 'p1']);
  });

  it('matches the trusted entry on id and version: leading segments match, another version is off the list', async () => {
    const s = setup(GOOD);
    const [byMajor] = await s.mgr.ensure([{ id: 'demo', version: '1' }], ctx('trusted'));
    expect(byMajor).toEqual({ id: 'demo', status: 'installed', version: '1.2.3' });
    expect(s.raised).toEqual([]);
    // version 2 of the same tool is not the trusted entry: it is asked for on the Desk and not installed
    const [other] = await s.mgr.ensure([{ id: 'demo', version: '2' }], ctx('trusted'));
    expect(other?.status).toBe('held');
    expect(s.raised).toHaveLength(1);
    expect(s.downloads).toHaveLength(1);
    expect(s.store.request(s.raised[0] ?? '')).toMatchObject({ id: 'demo', version: '2', onList: false });
    // nor is a stored record of version 1.2.3 reused for it
    expect(s.mgr.list()).toMatchObject([{ id: 'demo', version: '1.2.3', projects: ['p1'] }]);
  });

  it('an answer for one version does not count for another', async () => {
    const s = setup(GOOD);
    const [held] = await s.mgr.ensure([{ id: 'demo', version: '2' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    s.mgr.accept(held.requestId, 'relay');
    expect((await s.mgr.ensure([{ id: 'demo', version: '2' }], ctx('trusted')))[0]).toMatchObject({
      status: 'approved',
      requestId: held.requestId,
    });
    const [three] = await s.mgr.ensure([{ id: 'demo', version: '3' }], ctx('trusted'));
    expect(three?.status).toBe('held');
    expect(s.raised).toHaveLength(2);
  });

  it('a tool the caller found missing is not reused from its record: it goes through the decision again', async () => {
    const s = setup(GOOD);
    await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    const [again] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3', missing: true }], ctx('trusted'));
    // not 'reused': the installer ran again (it keeps its own checksum-verified folder)
    expect(again).toEqual({ id: 'demo', status: 'installed', version: '1.2.3' });
    const downloads = s.downloads.length;
    // under never nothing is installed again, even though a record exists
    const [never] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3', missing: true }], ctx('never'));
    expect(never).toEqual({ id: 'demo', status: 'refused', reason: 'policy_never' });
    expect(s.downloads).toHaveLength(downloads);
  });

  it('rejects a checksum mismatch and leaves nothing behind', async () => {
    const s = setup('0'.repeat(63) + '1');
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    expect(r).toMatchObject({ id: 'demo', status: 'failed', code: 'checksum_failed' });
    expect(existsSync(join(s.root, 'demo'))).toBe(false);
    expect(existsSync(join(s.root, 'bin', 'demo'))).toBe(false);
    expect(s.mgr.list()).toEqual([]);
  });

  it('refuses under the never policy and installs nothing', async () => {
    const s = setup(GOOD);
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('never'));
    expect(r).toEqual({ id: 'demo', status: 'refused', reason: 'policy_never' });
    expect(s.downloads).toEqual([]);
    expect(s.raised).toEqual([]);
  });

  it('asks on a Strict computer: one request per tool and project, installed only after approval', async () => {
    const s = setup(GOOD, 'strict');
    const [a] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    const [b] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    expect(a?.status).toBe('held');
    expect(b).toEqual(a);
    expect(s.raised).toHaveLength(1);
    expect(s.downloads).toEqual([]);
    if (a?.status !== 'held') throw new Error('expected held');
    const done = await s.mgr.approve(a.requestId, 'relay');
    expect(done).toEqual({ id: 'demo', status: 'installed', version: '1.2.3' });
    expect(s.mgr.list()[0]).toMatchObject({ source: 'approved', projects: ['p1'] });
  });

  it('asks for a tool that is not on the list and never installs it by itself', async () => {
    const s = setup(GOOD);
    const [r] = await s.mgr.ensure([{ id: 'other', version: '9.9.9' }], ctx('trusted'));
    expect(r?.status).toBe('held');
    expect(s.downloads).toEqual([]);
    if (r?.status !== 'held') throw new Error('expected held');
    const done = await s.mgr.approve(r.requestId, 'relay');
    // an off-list tool is only marked approved: the tool's own checksum-verified resolver installs it later
    expect(done).toMatchObject({ status: 'approved' });
    expect(s.mgr.list()).toEqual([]);
    expect(s.downloads).toEqual([]);
  });

  it("an off-list question names the tool's display name, not its id", async () => {
    const s = setup(GOOD);
    await s.mgr.ensure([{ id: 'other', label: 'Other Tool', version: '9.9.9' }], ctx('trusted'));
    await s.mgr.ensure([{ id: 'plain', version: '1.0.0' }], ctx('trusted'));
    expect(s.labels).toEqual(['Other Tool', 'plain']);
  });

  it('declines a request and ignores unknown or repeated answers', async () => {
    const s = setup(GOOD, 'strict');
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('ask'));
    if (r?.status !== 'held') throw new Error('expected held');
    expect(s.mgr.decline(r.requestId)).toEqual({ id: 'demo', status: 'declined', requestId: r.requestId });
    expect(s.mgr.decline(r.requestId)).toBeNull();
    expect(await s.mgr.approve(r.requestId, 'relay')).toMatchObject({
      status: 'failed',
      code: 'not_allowed',
    });
    expect(await s.mgr.approve('unknown', 'relay')).toMatchObject({ status: 'failed', code: 'not_allowed' });
    expect(s.downloads).toEqual([]);
  });

  it('says unsupported when the list has no file for this platform', async () => {
    const s = setup(GOOD, 'balanced', 'arm64');
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    // nothing is pinned here: the manager downloads nothing itself and hands the tool to its own resolver
    expect(r).toMatchObject({ status: 'approved', requestId: '' });
    expect(s.downloads).toEqual([]);
  });

  it('does not install an unpinned shipped entry', async () => {
    const s = setup(GOOD);
    const real = new ToolManager({
      store: s.store,
      installer: createUserInstaller({ uid: () => 1000 }),
      root: s.root,
      platform: 'linux',
      arch: 'x64',
      level: () => 'balanced',
      raise: async () => {},
    });
    const [r] = await real.ensure([{ id: 'node', version: '22.23.5' }], ctx('trusted'));
    expect(r?.status).toBe('approved');
    expect(r?.status).not.toBe('installed');
  });

  it('accept marks a Strict request approved; the next check installs at the pinned version', async () => {
    const s = setup(GOOD, 'strict');
    const [held] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    expect(s.raised).toHaveLength(1);
    expect(s.downloads).toEqual([]);
    expect(s.mgr.accept(held.requestId, 'relay')).toMatchObject({ status: 'approved' });
    expect(s.downloads).toEqual([]);
    const [done] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    expect(done).toEqual({ id: 'demo', status: 'installed', version: '1.2.3' });
    expect(s.raised).toHaveLength(1);
  });

  it('accept refuses an unknown request, a repeated answer and a relay that needs the passkey', async () => {
    const s = setup(GOOD, 'strict');
    expect(s.mgr.accept('nope', 'relay')).toMatchObject({ status: 'failed', code: 'not_allowed' });
    const [held] = await s.mgr.ensure([{ id: 'other', version: '9.9.9' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    expect(s.mgr.accept(held.requestId, 'relay')).toMatchObject({ status: 'failed', code: 'not_allowed' });
    expect(s.mgr.accept(held.requestId, 'passkey')).toMatchObject({ status: 'approved' });
    expect(s.mgr.accept(held.requestId, 'passkey')).toMatchObject({ status: 'failed' });
  });

  it('a declined request is not asked again and says so', async () => {
    const s = setup(GOOD, 'strict');
    const [held] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    s.mgr.decline(held.requestId);
    const [again] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    expect(again).toMatchObject({ status: 'declined' });
    expect(s.raised).toHaveLength(1);
  });

  it('a retry forgets the decline, so the next check asks again with a fresh request', async () => {
    const s = setup(GOOD, 'strict');
    const [held] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    s.mgr.decline(held.requestId);
    expect(s.mgr.retry('demo', 'p1')).toBe(true);
    expect(s.mgr.retry('demo', 'p1')).toBe(false);
    const [again] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    expect(again?.status).toBe('held');
    expect(s.raised).toHaveLength(2);
  });

  it('Strict and a trusted entry with no pinned file here: the passkey is needed, a relayed yes is refused', async () => {
    const s = setup(GOOD, 'strict', 'arm64');
    const [held] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    expect(s.passkey).toEqual([true]);
    expect(s.mgr.accept(held.requestId, 'relay')).toMatchObject({ status: 'failed', code: 'not_allowed' });
    expect(await s.mgr.approve(held.requestId, 'relay')).toMatchObject({
      status: 'failed',
      code: 'not_allowed',
    });
    expect(s.store.request(held.requestId)?.state).toBe('waiting');
    // a passkey (or local) yes still works
    expect(s.mgr.accept(held.requestId, 'passkey')).toMatchObject({ status: 'approved' });
    expect(s.downloads).toEqual([]);
  });

  it('Strict and a trusted entry pinned for this platform: a relayed yes is enough', async () => {
    const s = setup(GOOD, 'strict');
    const [held] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    expect(s.passkey).toEqual([false]);
    expect(s.mgr.accept(held.requestId, 'relay')).toMatchObject({ status: 'approved' });
  });

  it('the relay check reads the local list, not the stored request', async () => {
    const s = setup(GOOD, 'strict');
    const [held] = await s.mgr.ensure([{ id: 'other', version: '9.9.9' }], ctx('trusted'));
    if (held?.status !== 'held') throw new Error('expected held');
    // a stored flag claiming the tool is on the list does not let a relay through
    const req = s.store.request(held.requestId);
    if (req) req.onList = true;
    expect(s.mgr.accept(held.requestId, 'relay')).toMatchObject({ status: 'failed', code: 'not_allowed' });
  });

  it('a failed trusted install with no question is recorded and reported as failed', async () => {
    const s = setup('0'.repeat(63) + '1');
    const P = '11111111-1111-4111-8111-111111111111';
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted', P));
    expect(r).toMatchObject({ status: 'failed', code: 'checksum_failed' });
    expect(s.store.report()).toEqual([
      {
        toolId: 'demo',
        label: 'Demo 1',
        version: '1.2.3',
        source: 'trusted',
        projectIds: [P],
        state: 'failed',
        failure: { code: 'checksum_failed' },
      },
    ]);
    // a second failure replaces the record, it does not add one
    await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted', P));
    expect(s.store.requests().filter((q) => q.state === 'failed')).toHaveLength(1);
    // the failure does not turn into a Desk request
    expect(s.raised).toEqual([]);
  });

  it('noteFailed records a resolver failure; a later install clears it', () => {
    const s = setup(GOOD);
    const P = '22222222-2222-4222-8222-222222222222';
    s.mgr.noteFailed('demo', 'download failed: 503', ctx('trusted', P));
    expect(s.store.report()).toMatchObject([
      { toolId: 'demo', version: '1.2.3', state: 'failed', failure: { code: 'download_failed' } },
    ]);
    s.mgr.noteInstalled('demo', 'Demo 1', '1.2.3', s.root, P);
    expect(s.store.report()).toMatchObject([{ toolId: 'demo', state: 'installed', projectIds: [P] }]);
    expect(s.store.requests()).toEqual([]);
  });

  it('noteUsed adds a second project to the existing record and writes nothing when nothing changes', async () => {
    const s = setup(GOOD);
    await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('trusted', 'p1'));
    expect(s.mgr.noteUsed('demo', '1.2.3', 'p2')).toBe(true);
    expect(s.mgr.noteUsed('demo', 'v1.2.3', 'p2')).toBe(false);
    expect(s.mgr.list()[0]?.projects).toEqual(['p2', 'p1']);
    // a tool the manager never recorded stays unrecorded
    expect(s.mgr.noteUsed('git', '2.45.0', 'p2')).toBe(false);
    expect(s.mgr.list()).toHaveLength(1);
  });

  it('never refuses and raises nothing', async () => {
    const s = setup(GOOD);
    const [r] = await s.mgr.ensure([{ id: 'demo', version: '1.2.3' }], ctx('never'));
    expect(r).toEqual({ id: 'demo', status: 'refused', reason: 'policy_never' });
    expect(s.raised).toEqual([]);
    expect(s.downloads).toEqual([]);
  });
});
