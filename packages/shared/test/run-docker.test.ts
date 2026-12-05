import { describe, expect, it } from 'vitest';
import { RunDockerAccessSchema, runDockerLine, runDockerOffText } from '../src/index.ts';

describe('docker switch-off reasons', () => {
  it('keeps the words of the known reasons', () => {
    expect(runDockerOffText(['project'])).toBe(
      'the project switch "Branch code may use Docker" is off (change it in: Environments > Your app > Notes for DevOps (technical details) > "Branch code may use Docker")',
    );
  });

  it('accepts a reason this version does not know and keeps it as sent', () => {
    const r = RunDockerAccessSchema.safeParse({ allowed: false, off: ['project', 'rootless_only'] });
    expect(r.success).toBe(true);
    expect(r.data?.off).toEqual(['project', 'rootless_only']);
  });

  it('still limits the report to a sane size', () => {
    expect(RunDockerAccessSchema.safeParse({ allowed: false, off: Array(17).fill('x') }).success).toBe(false);
    expect(RunDockerAccessSchema.safeParse({ allowed: false, off: ['x'.repeat(101)] }).success).toBe(false);
    expect(RunDockerAccessSchema.safeParse({ allowed: false, off: [1] }).success).toBe(false);
  });

  it('says a plain line for an unknown or blank reason', () => {
    const text = runDockerOffText(['zz']);
    expect(text).toContain('"zz"');
    expect(text).not.toContain('undefined');
    expect(runDockerOffText([''])).toContain('unnamed');
    expect(runDockerLine({ allowed: false, off: ['zz'] })).toMatch(/^Docker: not allowed: .*zz/);
  });
});
