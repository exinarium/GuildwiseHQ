import { describe, expect, it } from 'vitest';
import { PatchRepoRequestSchema } from '../src/api/projects.ts';
import { effectiveSignOff, PostAsPlanSchema, signOffFor } from '../src/repo/index.ts';

describe('effectiveSignOff: the repository override wins over the project value', () => {
  it.each([
    [false, null, false],
    [false, true, true],
    [false, false, false],
    [true, null, true],
    [true, true, true],
    [true, false, false],
    [true, undefined, true],
  ] as const)('project %s, override %s -> %s', (project, override, expected) => {
    expect(effectiveSignOff(project, override)).toBe(expected);
  });
});

describe('signOffFor', () => {
  it('is false without a plan or a list, and matches a URL case-insensitively', () => {
    expect(signOffFor(null, 'github.com/o/a')).toBe(false);
    expect(signOffFor({ repos: [] }, 'github.com/o/a')).toBe(false);
    expect(signOffFor({ repos: [], signOff: ['github.com/o/a'] }, 'GitHub.com/O/A')).toBe(true);
    expect(signOffFor({ repos: [], signOff: ['github.com/o/a'] }, 'github.com/o/b')).toBe(false);
  });
  it('an old plan (no signOff key) still parses', () => {
    expect(PostAsPlanSchema.parse({ repos: [] })).toEqual({ repos: [] });
  });
});

describe('PatchRepoRequestSchema', () => {
  it('accepts a body of only signOff (true, false or null)', () => {
    for (const signOff of [true, false, null])
      expect(PatchRepoRequestSchema.parse({ signOff })).toEqual({ signOff });
  });
  it('refuses an empty body', () => {
    expect(PatchRepoRequestSchema.safeParse({}).success).toBe(false);
  });
});
