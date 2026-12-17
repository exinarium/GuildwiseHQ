import { describe, expect, it } from 'vitest';
import { fixRunnerOf, renderLines } from '../src/doctor/run.ts';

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
    const lines = renderLines(report, 'linux').split('\n').filter(Boolean);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('ok\tfree-disk\t-\t-\tFree disk\t212 GB free.');
    expect(lines[1]).toBe(
      'failed\tsandbox\tuserns-bwrap\tadmin\tSandbox\tbubblewrap cannot start. The kernel refuses it.',
    );
    for (const l of lines) expect(l.split('\t')).toHaveLength(6);
  });

  it('--only keeps one check id and its instances', () => {
    expect(renderLines(report, 'linux', 'sandbox').trim().split('\n')).toHaveLength(1);
    expect(renderLines(report, 'linux', 'repo-broken').trim().split('\n')).toHaveLength(2);
    expect(renderLines(report, 'linux', 'repo')).toBe('');
  });

  it('marks a fix that does not apply to this platform as one for the person', () => {
    expect(renderLines(report, 'darwin', 'sandbox').split('\t')[3]).toBe('manual');
  });

  it('says who runs each fix on this platform, from the shared fix registry', () => {
    expect(fixRunnerOf(undefined, 'linux')).toBe('-');
    expect(fixRunnerOf('install-pdf-renderer', 'linux')).toBe('runner');
    expect(fixRunnerOf('userns-bwrap', 'linux')).toBe('admin');
    // a manual fix and an unknown id: only the person can
    expect(fixRunnerOf('create-approval-passkey', 'linux')).toBe('manual');
    expect(fixRunnerOf('no-such-fix', 'linux')).toBe('manual');
  });
});
