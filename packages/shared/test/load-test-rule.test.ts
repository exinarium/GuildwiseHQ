import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../src/index.ts';

describe('builder and tester instructions limit load tests', () => {
  it.each([
    ['builder', 15],
    ['tester', 19],
  ])('%s v%i', (key, version) => {
    const role = BUILTIN_ROLES.find((r) => r.key === key)!;
    expect(role.version).toBe(version);
    expect(role.instructions).toContain('run one load test at a time');
    expect(role.instructions).toContain("use at most half of the machine's cores");
    expect(role.instructions).toContain('half of `nproc`, or `sysctl -n hw.ncpu` on macOS');
    expect(role.instructions).toContain('stop it, with every process it started');
  });

  it('the rule is its own paragraph after the handoff checks (builder) and scratch space (tester)', () => {
    const builder = BUILTIN_ROLES.find((r) => r.key === 'builder')!.instructions;
    expect(builder).toMatch(
      /a Bash timeout of 15 minutes\.\n\nLoad tests and other processor-heavy work[^\n]*\n\nIf this card has a Card Brief/,
    );
    const tester = BUILTIN_ROLES.find((r) => r.key === 'tester')!.instructions;
    expect(tester).toMatch(
      /may go in scratch or `\$TMPDIR`\.\n\nLoad tests and other processor-heavy work[^\n]*\n\n/,
    );
  });

  it('no other role gets the rule', () => {
    for (const r of BUILTIN_ROLES.filter((x) => x.key !== 'builder' && x.key !== 'tester'))
      expect(r.instructions).not.toContain('one load test at a time');
  });
});
