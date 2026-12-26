import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { passkeyMayApprove } from '../src/policy/passkey-kinds.ts';
import { InstalledStore } from '../src/toolbox/installed.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const P1 = '0192f3a0-0000-7000-8000-000000000001';
const P2 = '0192f3a0-0000-7000-8000-000000000002';
const O = '0192f3a0-0000-7000-8000-0000000000aa';

const req = (id: string, projectId: string, state: 'installing' | 'failed' | 'waiting', extra = {}) => ({
  requestId: `r-${id}-${projectId}`,
  id,
  version: '1.0.0',
  platform: 'linux-x64',
  projectId,
  orgId: O,
  onList: true,
  state,
  raisedAt: '2026-12-16T10:00:00.000Z',
  ...extra,
});

describe('the tools report', () => {
  it('lists installed tools with their projects, plus running and failed installs, and never a path', () => {
    const store = new InstalledStore(join(tmp('tools-report-'), 'tools.json'));
    store.record(
      { id: 'node', label: 'Node.js 22', version: '22.1.0', path: '/home/x/tc/node', source: 'trusted' },
      P1,
      'now',
    );
    store.record(
      { id: 'node', label: 'Node.js 22', version: '22.1.0', path: '/home/x/tc/node', source: 'trusted' },
      P2,
      'now',
    );
    store.addRequest(req('go', P1, 'installing'));
    store.addRequest(req('ruby', P1, 'failed', { failure: { code: 'checksum_failed' } }));
    store.addRequest(req('php', P1, 'failed', { failure: { code: 'not_allowed' } }));
    store.addRequest(req('python', P1, 'waiting'));
    const report = store.report();
    expect(report.map((t) => [t.toolId, t.state])).toEqual([
      ['node', 'installed'],
      ['go', 'installing'],
      ['ruby', 'failed'],
    ]);
    expect(report[0]?.projectIds).toEqual([P2, P1]);
    expect(report[2]?.failure).toEqual({ code: 'checksum_failed' });
    expect(JSON.stringify(report)).not.toContain('/home/x');
  });

  it('tells the runner after every written change', () => {
    const store = new InstalledStore(join(tmp('tools-report-'), 'tools.json'));
    let n = 0;
    store.onChange = () => {
      n++;
    };
    store.record({ id: 'node', label: 'Node.js', version: '22', path: '/p', source: 'trusted' }, P1, 'now');
    store.addRequest(req('go', P1, 'installing'));
    store.setRequest('r-go-' + P1, { state: 'installed' });
    expect(n).toBe(3);
    store.onChange = () => {
      throw new Error('offline');
    };
    expect(() => store.setRequest('r-go-' + P1, { state: 'failed' })).not.toThrow();
  });

  it('a passkey may answer a held tool request', () => {
    expect(passkeyMayApprove('tool.approve')).toBe(true);
  });
});
