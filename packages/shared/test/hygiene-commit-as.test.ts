import { describe, expect, it } from 'vitest';
import { HygieneRepoSpecSchema, HygieneSpecSchema } from '../src/hygiene/index.ts';

const U = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const repo = {
  repoId: U,
  projectId: U,
  projectKey: 'TOY',
  projectName: 'Toy',
  name: 'toy',
  localPath: '/work/toy',
  remoteUrl: 'git@example.test:acme/toy.git',
  workingBranch: 'main',
  branchSource: 'repo',
};
const who = { name: 'Pieter Jordaan', email: 'pieter@example.test' };

describe('the hygiene spec carries the project "Commit as" (optional on the wire)', () => {
  it('keeps the setting, null and an absent field apart', () => {
    expect(HygieneRepoSpecSchema.parse({ ...repo, commitAs: who }).commitAs).toEqual(who);
    expect(HygieneRepoSpecSchema.parse({ ...repo, commitAs: null }).commitAs).toBeNull();
    // an older server sends no field: the runner must tell it from "the project has none"
    expect(HygieneRepoSpecSchema.parse(repo).commitAs).toBeUndefined();
  });

  it('refuses an invalid identity', () => {
    expect(HygieneRepoSpecSchema.safeParse({ ...repo, commitAs: { name: '', email: 'x' } }).success).toBe(
      false,
    );
  });

  it('an older runner (a schema without the field) still accepts a new server spec and drops the field', () => {
    const older = HygieneRepoSpecSchema.omit({ commitAs: true });
    const parsed = older.parse({ ...repo, commitAs: who });
    expect('commitAs' in parsed).toBe(false);
    expect(
      HygieneSpecSchema.parse({ trigger: 'schedule', repos: [{ ...repo, commitAs: who }] }).repos,
    ).toHaveLength(1);
  });
});
