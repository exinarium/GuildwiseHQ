import { describe, expect, it } from 'vitest';
import { renderLines } from '../src/doctor/run.ts';

const report = {
  version: 1 as const,
  checks: [
    { id: 'free-disk', title: 'Free disk', detail: '212 GB free.', state: 'ok' as const },
    {
      id: 'sandbox',
      title: 'Sandbox',
      detail: 'bubblewrap cannot start.\tThe kernel\nrefuses it.',
      state: 'failed' as const,
      fixId: 'userns-bwrap',
    },
    { id: 'repo-broken:web', title: 'Repository web', detail: 'Broken.', state: 'needs_you' as const },
    { id: 'repo-broken:api', title: 'Repository api', detail: 'Broken.', state: 'needs_you' as const },
  ],
};

describe('doctor --lines', () => {
  it('prints one tab-separated record per check in report order, with - for no fix', () => {
    const lines = renderLines(report).split('\n').filter(Boolean);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('ok\tfree-disk\t-\tFree disk\t212 GB free.');
    expect(lines[1]).toBe(
      'failed\tsandbox\tuserns-bwrap\tSandbox\tbubblewrap cannot start. The kernel refuses it.',
    );
    for (const l of lines) expect(l.split('\t')).toHaveLength(5);
  });

  it('--only keeps one check id and its instances', () => {
    expect(renderLines(report, 'sandbox').trim().split('\n')).toHaveLength(1);
    expect(renderLines(report, 'repo-broken').trim().split('\n')).toHaveLength(2);
    expect(renderLines(report, 'repo')).toBe('');
  });
});
