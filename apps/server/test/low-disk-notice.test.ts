import { DISK_GUARD_FEATURE, PROTOCOL_VERSION, RunnerToServerSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { lowDiskText } from '../src/commands/workstation-notices.ts';
import { diskLimitsWire } from '../src/runner-gateway/disk-limits.ts';

const GB = 1024 ** 3;
const status = {
  freeBytes: 12.4 * GB,
  path: '/home/r/.aom-runner',
  warnBytes: 15 * GB,
  stopBytes: 5 * GB,
  resumeBytes: 6 * GB,
  warnClearBytes: 17 * GB,
};

describe('low disk notice text', () => {
  it('names the workstation, the free space, the limit and the biggest users largest first', () => {
    const t = lowDiskText('devbox', {
      ...status,
      breakdown: {
        state: 'complete',
        items: [
          { category: 'caches', bytes: 6 * GB },
          { category: 'card_folders', bytes: 18 * GB },
          { category: 'docker', bytes: 12 * GB, elsewhere: true },
        ],
      },
    });
    expect(t.title).toBe('Low disk space on devbox: 12.4 GB free');
    expect(t.body).toContain('devbox has 12.4 GB free');
    expect(t.body).toContain('the warning limit is 15 GB');
    expect(t.body).toContain(
      'What uses the most: card folders 18 GB, Docker 12 GB (on another drive), caches 6 GB.',
    );
    expect(t.body).toContain('closes by itself once 17 GB is free');
  });

  it('says when the breakdown is incomplete or could not be measured', () => {
    expect(
      lowDiskText('devbox', {
        ...status,
        breakdown: {
          state: 'partial',
          items: [{ category: 'card_folders', bytes: GB }],
          note: 'Docker is not installed',
        },
      }).body,
    ).toContain('The breakdown is incomplete. Not measured: Docker is not installed.');
    expect(
      lowDiskText('devbox', { ...status, breakdown: { state: 'failed', items: [], note: 'du timed out' } })
        .body,
    ).toContain('What uses the space could not be measured (du timed out).');
  });
});

describe('disk limits on the wire', () => {
  it('converts the owner setting to bytes, null stays null', () => {
    expect(diskLimitsWire({ disk_warn_gb: 20, disk_stop_gb: null })).toEqual({
      warnBytes: 20 * GB,
      stopBytes: null,
    });
    expect(diskLimitsWire({})).toEqual({ warnBytes: null, stopBytes: null });
  });

  it('parses a disk.status message', () => {
    const s = RunnerToServerSchema.parse({
      v: PROTOCOL_VERSION,
      type: 'disk.status',
      id: 'x',
      ts: new Date().toISOString(),
      level: 'stop',
      hold: true,
      path: '/data',
      freeBytes: 3 * GB,
      totalBytes: 100 * GB,
      measuredAt: new Date().toISOString(),
      warnBytes: 15 * GB,
      stopBytes: 5 * GB,
      warnClearBytes: 17 * GB,
      resumeBytes: 6 * GB,
      limitSource: 'default',
    });
    expect(s.type).toBe('disk.status');
    expect(DISK_GUARD_FEATURE).toBe('disk-guard:1');
  });
});
