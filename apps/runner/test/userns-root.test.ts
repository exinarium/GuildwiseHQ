import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { overflowOwnerAsRoot, rootUnmapped } from './userns-root.ts';

describe('test helper: a user namespace that leaves root unmapped', () => {
  it('is recognised from /proc/self/uid_map', () => {
    expect(rootUnmapped('         0          0 4294967295\n')).toBe(false);
    expect(rootUnmapped('         0       1000          1\n')).toBe(true);
    expect(rootUnmapped('       994        994          1\n')).toBe(true);
    expect(rootUnmapped('         0     100000      65536\n')).toBe(true);
    const rootAndUser = '         0          0          1\n      1000       1000          1\n';
    expect(rootUnmapped(rootAndUser)).toBe(false);
    expect(rootUnmapped('')).toBe(false);
  });

  it('reports / as root-owned wherever it really is, and leaves files of this user alone', () => {
    const f = overflowOwnerAsRoot(fs);
    if (process.platform === 'linux') expect(f.statSync('/').uid).toBe(0);
    const uid = process.geteuid?.();
    if (uid !== undefined) expect(f.lstatSync(process.cwd()).uid).toBe(fs.lstatSync(process.cwd()).uid);
  });
});
