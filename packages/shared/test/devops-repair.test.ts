import { describe, expect, it } from 'vitest';
import {
  isConfinedRelativePath,
  REPAIR_ACTION_NAMES,
  RepairAuditSchema,
  RepairRequestSchema,
} from '../src/devops/repair.ts';

describe('RepairRequestSchema', () => {
  it('accepts every action by name with its own params', () => {
    const ok = [
      { action: 'branch-restore', params: { to: 'abc1234' } },
      { action: 'branch-restore', params: {} },
      { action: 'worktree-reattach', params: {} },
      { action: 'clean-stray-files', params: { paths: ['src/a.ts'] } },
      { action: 'remove-stale-lock', params: { lock: 'index' } },
      { action: 'remove-empty-ref', params: { ref: 'refs/heads/guildwise/x' } },
      { action: 'undo', params: { id: 'rp-20261224-7f3a9c1e' } },
      { action: 'list', params: {} },
    ];
    for (const r of ok) expect(RepairRequestSchema.safeParse(r).success, JSON.stringify(r)).toBe(true);
    expect(new Set(ok.map((r) => r.action))).toEqual(new Set(REPAIR_ACTION_NAMES));
  });

  it('refuses an unknown action, an unknown key, a non-hex sha, an unsafe ref, a path outside the worktree and a command', () => {
    const bad = [
      { action: 'frobnicate', params: {} },
      { action: 'worktree-reattach', params: { cmd: 'rm -rf /' } },
      { action: 'branch-restore', params: { to: '../x' } },
      { action: 'branch-restore', params: { to: 'HEAD~1' } },
      { action: 'remove-empty-ref', params: { ref: 'refs/heads/a..b' } },
      { action: 'remove-empty-ref', params: { ref: 'heads/x' } },
      { action: 'clean-stray-files', params: { paths: ['../outside'] } },
      { action: 'clean-stray-files', params: { paths: ['/etc/passwd'] } },
      { action: 'clean-stray-files', params: { paths: ['.git/config'] } },
      { action: 'remove-stale-lock', params: { lock: 'objects' } },
      { action: 'undo', params: { id: 'rp-1' } },
    ];
    for (const r of bad) expect(RepairRequestSchema.safeParse(r).success, JSON.stringify(r)).toBe(false);
  });

  it('confines relative paths', () => {
    expect(isConfinedRelativePath('a/b.txt')).toBe(true);
    expect(isConfinedRelativePath('a/../b')).toBe(false);
    expect(isConfinedRelativePath('a//b')).toBe(false);
  });
});

describe('RepairAuditSchema', () => {
  it('accepts a done record with before and after', () => {
    const v = RepairAuditSchema.safeParse({
      id: 'rp-20261224-7f3a9c1e',
      action: 'worktree-reattach',
      params: {},
      decision: 'done',
      card: { ref: 'GWP-560', projectKey: 'GWP' },
      before: { head: 'detached@abc', refs: { 'refs/heads/x': 'abc' }, dirty: 0 },
      after: { head: 'refs/heads/x@def', refs: { 'refs/heads/x': 'def' }, dirty: 0 },
      backupId: 'rp-20261224-7f3a9c1e',
    });
    expect(v.success).toBe(true);
  });
});
