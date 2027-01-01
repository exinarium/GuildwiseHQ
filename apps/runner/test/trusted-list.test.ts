import { STARTERS } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  TRUSTED_LIST_MAX,
  TRUSTED_PLATFORMS,
  TRUSTED_TOOLS,
  trustedEntry,
  trustedEntryFor,
  trustedFileFor,
  trustedPlatform,
  trustedUnsupported,
} from '../src/toolbox/trusted-list.ts';
import { TOOLS } from '../src/toolchain/stacks.ts';

describe('trusted list', () => {
  it('has unique ids that are runner tool ids, with a label and an exact version', () => {
    const ids = TRUSTED_TOOLS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of TRUSTED_TOOLS) {
      expect(Object.keys(TOOLS), t.id).toContain(t.id);
      expect(t.label.trim()).not.toBe('');
      expect(t.version, t.id).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(TRUSTED_TOOLS.length).toBeLessThanOrEqual(TRUSTED_LIST_MAX);
  });

  it('gives every platform either a pinned file or a reason, never a placeholder hash', () => {
    for (const t of TRUSTED_TOOLS) {
      for (const p of TRUSTED_PLATFORMS) {
        const f = t.files[p];
        if (f) {
          expect(f.url, `${t.id} ${p}`).toMatch(/^https:\/\//);
          expect(f.sha256, `${t.id} ${p}`).toMatch(/^[0-9a-f]{64}$/);
          expect(f.sha256, `${t.id} ${p}`).not.toMatch(/^(.)\1{63}$/);
          expect(f.sizeBytes).toBeGreaterThan(0);
        } else {
          expect(t.unsupported[p]?.trim(), `${t.id} ${p}`).toBeTruthy();
        }
      }
    }
  });

  it('holds exactly what the starters declare (apart from the ones approved on the Desk), by id and exact version', () => {
    const declared = new Map<string, string>();
    // The web-game starter needs Node.js 24 for the Capacitor CLI and pins pnpm: both are installed through the
    // owner's approval on the Desk (the project's own pin), not from this list.
    const approvedOnDesk = new Set(['capacitor-web-game']);
    for (const s of STARTERS) {
      if (approvedOnDesk.has(s.id)) continue;
      for (const t of s.tools) {
        expect(declared.get(`${t.tool}`) ?? t.version, `${s.id}: ${t.tool} has two versions`).toBe(t.version);
        declared.set(t.tool, t.version);
        expect(
          trustedEntry(t.tool, t.version),
          `${s.id}: ${t.tool}@${t.version} is not on the list`,
        ).not.toBeNull();
      }
    }
    for (const t of TRUSTED_TOOLS) {
      expect(declared.get(t.id), `${t.id}@${t.version} is declared by no starter`).toBe(t.version);
    }
  });

  it('looks a file up by platform and says why there is none', () => {
    expect(trustedPlatform('linux', 'x64')).toBe('linux-x64');
    expect(trustedPlatform('darwin', 'arm64')).toBe('darwin-arm64');
    expect(trustedPlatform('win32', 'x64')).toBeNull();
    expect(trustedPlatform('linux', 'ia32')).toBeNull();
    const node = trustedEntry('node');
    expect(node).not.toBeNull();
    if (!node) return;
    expect(trustedEntry('node', '1.0.0')).toBeNull();
    if (!trustedFileFor(node, 'linux', 'x64'))
      expect(trustedUnsupported(node, 'linux', 'x64')).toMatch(/pinned/);
    expect(trustedUnsupported(node, 'win32', 'x64')).toMatch(/not installed on win32/);
  });

  it('serves a needed version only when the entry is that version or starts with it', () => {
    const node = trustedEntry('node');
    if (!node) throw new Error('node is on the list');
    const [major, minor] = node.version.split('.');
    expect(trustedEntryFor('node', undefined)).toBe(node);
    expect(trustedEntryFor('node', node.version)).toBe(node);
    expect(trustedEntryFor('node', `v${node.version}`)).toBe(node);
    expect(trustedEntryFor('node', major)).toBe(node);
    expect(trustedEntryFor('node', `${major}.${minor}`)).toBe(node);
    expect(trustedEntryFor('node', String(Number(major) + 2))).toBeNull();
    // segment by segment: 2 is not 22
    expect(trustedEntryFor('node', major?.slice(0, 1))).toBeNull();
    expect(trustedEntryFor('nope', undefined)).toBeNull();
  });
});
