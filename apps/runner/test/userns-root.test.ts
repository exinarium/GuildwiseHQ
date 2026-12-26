import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { overflowOwnerAsRoot, rootShownAsOverflow } from './userns-root.ts';

describe('test helper: a user namespace that leaves root unmapped', () => {
  it('is recognised from the owner the kernel shows for /', () => {
    // root mapped (a normal host, or a namespace that maps root): / shows uid 0
    expect(rootShownAsOverflow(0, 65534, 1000)).toBe(false);
    // root unmapped, also in a nested namespace whose uid_map reads "994 0 1": / shows the overflow uid
    expect(rootShownAsOverflow(65534, 65534, 994)).toBe(true);
    expect(rootShownAsOverflow(65534, 65534, undefined)).toBe(true);
    // a process running as the overflow uid itself: its own files carry that owner too, so nothing is read as root
    expect(rootShownAsOverflow(65534, 65534, 65534)).toBe(false);
    // a custom overflow uid
    expect(rootShownAsOverflow(4242, 4242, 994)).toBe(true);
    expect(rootShownAsOverflow(65534, Number.NaN, 994)).toBe(false);
  });

  it('returns fs itself when / is root-owned as seen from here', () => {
    const fakeFs = {
      readFileSync: () => '65534\n',
      statSync: () => ({ uid: 0 }),
      lstatSync: () => ({ uid: 0 }),
    } as unknown as typeof fs;
    expect(overflowOwnerAsRoot(fakeFs)).toBe(fakeFs);
  });

  it('reads the overflow owner as root when / shows the overflow uid, and leaves other owners alone', () => {
    const owners: Record<string, number> = { '/': 65534, '/home/me': 994 };
    const fakeFs = {
      readFileSync: () => '65534\n',
      statSync: (p: string) => ({ uid: owners[p] }),
      lstatSync: (p: string) => ({ uid: owners[p] }),
    } as unknown as typeof fs;
    const f = overflowOwnerAsRoot(fakeFs);
    expect(f).not.toBe(fakeFs);
    expect(f.statSync('/').uid).toBe(0);
    expect(f.lstatSync('/').uid).toBe(0);
    expect(f.statSync('/home/me').uid).toBe(994);
    expect((f as unknown as { default: typeof fs }).default.lstatSync('/').uid).toBe(0);
  });

  it('reports / as root-owned wherever it really is, and leaves files of this user alone', () => {
    const f = overflowOwnerAsRoot(fs);
    if (process.platform === 'linux') expect(f.statSync('/').uid).toBe(0);
    const uid = process.geteuid?.();
    if (uid !== undefined) expect(f.lstatSync(process.cwd()).uid).toBe(fs.lstatSync(process.cwd()).uid);
  });
});
