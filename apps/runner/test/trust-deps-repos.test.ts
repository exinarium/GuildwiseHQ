import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateEnvEnsure, heldEnvEnsure } from '../src/policy/gate.ts';
import { dependencyInstallRepos, trustProfile } from '../src/policy/grants.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { DEFAULT_POLICY, type Policy, PolicySchema } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { depsAllowedFor, depsBeyond } from '../src/policy/trust-profile.ts';

const ORG = '0190a000-0000-7000-8000-000000000001';
const AGENT = '0190a000-0000-7000-8000-000000000002';
const CODE = '/home/u/code';
const set = (p: Partial<Policy>): Policy =>
  PolicySchema.parse({
    ...DEFAULT_POLICY,
    setupDone: true,
    devops: { agents: { [ORG]: AGENT } },
    ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: [CODE] },
    ...p,
  });
const ctx = {
  codeRoots: [CODE],
  folderOk: (p: string, roots: readonly string[]) => roots.some((r) => p.startsWith(`${r}/`)),
};
const repo = (n: string) => ({
  repoId: `0190a000-0000-7000-8000-00000000001${n}`,
  name: n,
  remoteUrlNormalized: `x/${n}`,
});
const env = (a: object = {}) => ({
  requestId: '0190a000-0000-7000-8000-000000000010',
  projectId: '0190a000-0000-7000-8000-000000000011',
  repos: [repo('a'), repo('b')],
  access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false, ...a },
});
const BOTH = { 'x/a': true, 'x/b': true } as const;

describe('dependencyInstallRepos in the sealed policy', () => {
  it('is absent by default and capped at 500 repositories', () => {
    expect('dependencyInstallRepos' in DEFAULT_POLICY).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`x/${i}`, true]));
    expect(() => PolicySchema.parse({ ...DEFAULT_POLICY, dependencyInstallRepos: many })).toThrow(
      /at most 500/,
    );
    expect(() =>
      PolicySchema.parse({ ...DEFAULT_POLICY, dependencyInstallRepos: { 'x/a': false } }),
    ).toThrow();
  });

  it('grants: set sorted and unique, empty or null deletes, narrowing to strict drops it', () => {
    const p = dependencyInstallRepos(set({ trustProfile: 'standard' }), ['x/b', 'x/a', 'x/b']);
    expect(p.dependencyInstallRepos).toEqual({ 'x/a': true, 'x/b': true });
    expect('dependencyInstallRepos' in dependencyInstallRepos(p, [])).toBe(false);
    expect('dependencyInstallRepos' in dependencyInstallRepos(p, null)).toBe(false);
    const strict = trustProfile(p, 'strict');
    expect(strict.trustProfile).toBe('strict');
    expect('dependencyInstallRepos' in strict).toBe(false);
    expect(trustProfile(p, 'standard').dependencyInstallRepos).toEqual(p.dependencyInstallRepos);
  });

  it('is sealed: written through the store it reads back with a good seal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdr-'));
    ensurePolicyKey(dir);
    const store = new PolicyStore(dir);
    store.update((p) => dependencyInstallRepos(trustProfile(p, 'standard'), ['x/a']));
    const r = store.read();
    expect(r.error).toBeNull();
    expect(r.policy.dependencyInstallRepos).toEqual({ 'x/a': true });
  });
});

describe('depsAllowedFor', () => {
  it('Standard and setup done: only the listed repositories', () => {
    const p = set({ trustProfile: 'standard', dependencyInstallRepos: { 'x/a': true } });
    expect(
      depsAllowedFor(
        p,
        [repo('a'), repo('b')].map((r) => r),
      ),
    ).toEqual(['x/a']);
  });
  it('Strict, setup pending or no list: none', () => {
    expect(depsAllowedFor(set({ dependencyInstallRepos: BOTH }), [repo('a')])).toEqual([]);
    expect(
      depsAllowedFor(set({ trustProfile: 'standard', dependencyInstallRepos: BOTH, setupDone: false }), [
        repo('a'),
      ]),
    ).toEqual([]);
    expect(depsAllowedFor(set({ trustProfile: 'standard' }), [repo('a')])).toEqual([]);
  });
});

describe('gateEnvEnsure with dependency repositories', () => {
  it('Standard: every repository allowed gives depsRepos for all; some gives the subset', () => {
    expect(
      gateEnvEnsure(set({ trustProfile: 'standard', dependencyInstallRepos: BOTH }), env(), ctx),
    ).toEqual({
      action: 'run',
      toolsOnly: true,
      depsRepos: ['x/a', 'x/b'],
    });
    expect(
      gateEnvEnsure(set({ trustProfile: 'standard', dependencyInstallRepos: { 'x/b': true } }), env(), ctx),
    ).toEqual({ action: 'run', toolsOnly: true, depsRepos: ['x/b'] });
  });

  it('Standard without a list: no depsRepos key (as before)', () => {
    expect(gateEnvEnsure(set({ trustProfile: 'standard' }), env(), ctx)).toEqual({
      action: 'run',
      toolsOnly: true,
    });
  });

  it('Standard with the toolInstall tick still takes the Standard branch (depsRepos kept)', () => {
    expect(
      gateEnvEnsure(
        set({ trustProfile: 'standard', toolInstall: true, dependencyInstallRepos: BOTH }),
        env(),
        ctx,
      ),
    ).toEqual({ action: 'run', toolsOnly: true, depsRepos: ['x/a', 'x/b'] });
  });

  it('Strict with a hand-made list behaves exactly as without it', () => {
    const withList = set({ dependencyInstallRepos: BOTH });
    expect(gateEnvEnsure(set({ toolInstall: true, dependencyInstallRepos: BOTH }), env(), ctx)).toEqual({
      action: 'run',
      toolsOnly: true,
    });
    expect(gateEnvEnsure(withList, env(), ctx)).toEqual(gateEnvEnsure(set({}), env(), ctx));
  });
});

describe('heldEnvEnsure per-repository line', () => {
  const left = ['pnpm install (b)', 'node 9'];
  const repoOf = (item: string) => (item === 'pnpm install (b)' ? 'b' : undefined);

  it('Standard with the list: a deferred dependency names its repository', () => {
    const d = heldEnvEnsure(
      set({ trustProfile: 'standard', dependencyInstallRepos: { 'x/a': true } }),
      env(),
      left,
      repoOf,
    );
    if (d.action !== 'hold') throw new Error('expected a hold');
    expect(d.summary).toContain(`beyond Standard: ${depsBeyond('b')}`.slice(0, 100));
    expect(d.detail).toContain(`  - ${depsBeyond('b')}`);
    expect(d.detail).toContain(
      '  - node 9 is a dependency install or a tool without a checksum: not part of the Standard profile',
    );
  });

  it('Standard without the list keeps the generic line', () => {
    const d = heldEnvEnsure(set({ trustProfile: 'standard' }), env(), left, repoOf);
    if (d.action !== 'hold') throw new Error('expected a hold');
    expect(d.detail).toContain(
      '  - pnpm install (b) is a dependency install or a tool without a checksum: not part of the Standard profile',
    );
    expect(d.detail).not.toContain(depsBeyond('b'));
  });

  it('Standard: an accepted repository held by a deferred tool names the tool, not "added after"', () => {
    const waitsOn = (item: string) => (item === 'pnpm install (a)' ? ['pnpm'] : undefined);
    const d = heldEnvEnsure(
      set({ trustProfile: 'standard', dependencyInstallRepos: { 'x/a': true } }),
      env(),
      ['pnpm install (a)', 'pnpm'],
      repoOf,
      waitsOn,
    );
    if (d.action !== 'hold') throw new Error('expected a hold');
    expect(d.detail).toContain('waiting on the deferred tool pnpm');
    expect(d.detail).not.toContain('added after the Standard profile was accepted');
  });

  it('Strict: summary, detail and commandHash are unchanged by the lookup', () => {
    const p = set({ dependencyInstallRepos: { 'x/a': true } });
    const waitsOn = () => ['pnpm'];
    expect(heldEnvEnsure(p, env(), left, repoOf, waitsOn)).toEqual(heldEnvEnsure(set({}), env(), left));
  });
});
