import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLES,
  needsWriteLimit,
  RuntimeInfoSchema,
  writeLimitPlacement,
  writeLimitRefusal,
} from '../src/index.ts';

const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(key);
  return { roleKey: r.key, isDevops: r.isDevops, permissions: r.permissions };
};

describe('write-limit placement rule', () => {
  it('applies to the architect and the writer only', () => {
    expect(needsWriteLimit(role('architect'))).toBe(true);
    expect(needsWriteLimit(role('writer'))).toBe(true);
    for (const k of ['builder', 'reviewer', 'tester', 'devops', 'ceo'])
      expect(needsWriteLimit(role(k))).toBe(false);
  });

  it('refuses a runtime that reported not working, with the runner reason', () => {
    const p = writeLimitPlacement(role('architect'), 'claude-code', {
      writeLimit: 'not_working',
      writeLimitReason: 'path-limited edit cannot be enforced on this workstation: seatbelt',
    });
    expect(p).toEqual({ kind: 'refused', reason: expect.stringContaining('seatbelt') });
  });

  it('gives a default reason when none was reported', () => {
    const p = writeLimitPlacement(role('writer'), 'codex', { writeLimit: 'not_working' });
    expect(p).toMatchObject({ kind: 'refused', reason: expect.stringContaining('path-limited edit') });
  });

  it('unknown (absent or reported) never blocks; proven and other roles are silent', () => {
    expect(writeLimitPlacement(role('architect'), 'claude-code', undefined)).toEqual({ kind: 'unknown' });
    expect(writeLimitPlacement(role('architect'), 'claude-code', { writeLimit: 'unknown' })).toEqual({
      kind: 'unknown',
    });
    expect(writeLimitPlacement(role('architect'), 'claude-code', { writeLimit: 'proven' })).toBeNull();
    expect(writeLimitPlacement(role('builder'), 'claude-code', { writeLimit: 'not_working' })).toBeNull();
  });

  it('runtimes without the check (direct-model, mock) are not judged', () => {
    expect(writeLimitPlacement(role('architect'), 'mock', { writeLimit: 'not_working' })).toBeNull();
    expect(writeLimitPlacement(role('architect'), 'direct-model', undefined)).toBeNull();
  });

  it('names the computer, the runtime and the reason', () => {
    expect(writeLimitRefusal('Mac mini', 'Claude Code', 'no box')).toBe(
      'Mac mini: Claude Code cannot run this agent: no box',
    );
  });
});

describe('RuntimeInfoSchema write limit', () => {
  const base = { id: 'codex', version: '1', available: true, capabilities: [] };
  it('accepts a report without the fields (older runner) and with them', () => {
    expect(RuntimeInfoSchema.parse(base).writeLimit).toBeUndefined();
    expect(
      RuntimeInfoSchema.parse({ ...base, writeLimit: 'not_working', writeLimitReason: 'x' }),
    ).toMatchObject({
      writeLimit: 'not_working',
      writeLimitReason: 'x',
    });
  });
  it('rejects an unknown state and an over-long reason', () => {
    expect(RuntimeInfoSchema.safeParse({ ...base, writeLimit: 'maybe' }).success).toBe(false);
    expect(RuntimeInfoSchema.safeParse({ ...base, writeLimitReason: 'x'.repeat(501) }).success).toBe(false);
  });
});
