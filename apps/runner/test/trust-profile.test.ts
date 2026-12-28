import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toolchainWriteDir } from '../src/box/tool-box.ts';
import {
  gateCommand,
  gateDeploy,
  gateDevopsShift,
  gateEnvEnsure,
  gateHygiene,
  heldEnvEnsure,
  narrowAccess,
} from '../src/policy/gate.ts';
import { trustProfile } from '../src/policy/grants.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { DEFAULT_POLICY, type Policy, PolicySchema } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';
import {
  inCodeFolder,
  isStandardAcceptance,
  profileAllows,
  profileOf,
  STANDARD_ACCEPT_PHRASE,
  STANDARD_ACCEPT_PHRASE_OLD,
  STANDARD_ALLOWS,
  standardContents,
  toolDownloadsAllowed,
} from '../src/policy/trust-profile.ts';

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
const STRICT = set({});
const STRICT_EXPLICIT = set({ trustProfile: 'strict' });
const STANDARD = set({ trustProfile: 'standard' });
const ctx = {
  codeRoots: [CODE],
  folderOk: (p: string, roots: readonly string[]) => roots.some((r) => p.startsWith(`${r}/`)),
};

const env = (a: object = {}) => ({
  requestId: '0190a000-0000-7000-8000-000000000010',
  projectId: '0190a000-0000-7000-8000-000000000011',
  repos: [{ repoId: '0190a000-0000-7000-8000-000000000012', name: 'r', remoteUrlNormalized: 'x/r' }],
  access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false, ...a },
});
const hold = (d: ReturnType<typeof gateEnvEnsure>) => {
  if (d.action !== 'hold') throw new Error(`expected a hold, got ${d.action}`);
  return d;
};

describe('the profile and its one list', () => {
  it('a policy without the field is strict; the field is optional and never written by the defaults', () => {
    expect(profileOf(DEFAULT_POLICY)).toBe('strict');
    expect(profileOf(STRICT)).toBe('strict');
    expect(profileOf(STANDARD)).toBe('standard');
    expect('trustProfile' in DEFAULT_POLICY).toBe(false);
    expect(() => PolicySchema.parse({ ...DEFAULT_POLICY, trustProfile: 'open' })).toThrow();
  });

  it('Standard allows tools, code folder writes and Docker; dependency installs still ask (owner decision)', () => {
    expect(STANDARD_ALLOWS).toEqual({
      toolInstall: true,
      codeFolderWrites: true,
      dependencyInstalls: false,
      dockerViaGatekeeper: true,
    });
    expect(standardContents()).toHaveLength(3);
    expect(profileAllows(STRICT, 'toolInstall')).toBe(false);
    expect(profileAllows(STANDARD, 'toolInstall')).toBe(true);
    expect(profileAllows(STANDARD, 'dependencyInstalls')).toBe(false);
  });

  it('inCodeFolder: strictly inside, never the folder itself, never outside or relative', () => {
    expect(inCodeFolder(`${CODE}/new-repo`, [CODE])).toBe(true);
    expect(inCodeFolder(CODE, [CODE])).toBe(false);
    expect(inCodeFolder('/opt/foo', [CODE])).toBe(false);
    expect(inCodeFolder(`${CODE}/../etc`, [CODE])).toBe(false);
    expect(inCodeFolder('code/x', [CODE])).toBe(false);
    expect(inCodeFolder(`${CODE}/x`, [])).toBe(false);
  });

  it('the sealed policy covers the field; a hand edit after sealing is a bad seal that reads as Strict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-'));
    ensurePolicyKey(dir);
    const store = new PolicyStore(dir);
    store.update((p) => trustProfile(p, 'standard'));
    expect(store.read().error).toBeNull();
    expect(profileOf(store.get())).toBe('standard');
    const file = join(dir, 'policy.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('"standard"', '"strict"'));
    const edited = new PolicyStore(dir).read();
    expect(edited.error).toMatch(/seal/);
    expect(profileOf(edited.policy)).toBe('strict');
    // a file written before the field existed (no trustProfile) stays valid and reads as Strict
    const old = mkdtempSync(join(tmpdir(), 'tp-'));
    ensurePolicyKey(old);
    const s2 = new PolicyStore(old);
    s2.update((p) => ({ ...p, toolInstall: true }));
    expect(s2.read().error).toBeNull();
    expect(profileOf(s2.get())).toBe('strict');
  });

  it('the same request has the same commandHash under both profiles', () => {
    const a = hold(gateEnvEnsure(STRICT, env({ allowedPaths: ['/opt/foo'] }), ctx));
    const b = hold(gateEnvEnsure(STANDARD, env({ allowedPaths: ['/opt/foo'] }), ctx));
    expect(b.commandHash).toBe(a.commandHash);
  });

  it('Standard: installs only run as a tools-only run without a hold', () => {
    expect(gateEnvEnsure(STANDARD, env(), ctx)).toEqual({ action: 'run', toolsOnly: true });
  });

  it('Standard: a new folder inside the code folder (and under the ceiling) runs; Strict holds it', () => {
    const d = env({ allowedPaths: [`${CODE}/new-repo`] });
    expect(gateEnvEnsure(STANDARD, d, ctx)).toEqual({ action: 'run', toolsOnly: true });
    hold(gateEnvEnsure(STRICT, d, ctx));
  });

  it('Standard: a path outside the code folder is held and the text says exactly what is beyond', () => {
    const h = hold(gateEnvEnsure(STANDARD, env({ allowedPaths: [`${CODE}/ok`, '/opt/foo'] }), ctx));
    expect(h.beyond).toEqual([`write to /opt/foo is outside the Guildwise app's code folder (${CODE})`]);
    const via = gateCommand(STANDARD, 'env.ensure', env({ allowedPaths: ['/opt/foo'] }), ctx);
    expect(via.action === 'hold' && via.detail).toContain(
      "write to /opt/foo is outside the Guildwise app's code folder",
    );
    expect(via.action === 'hold' && via.summary).toContain('beyond Balanced: write to /opt/foo');
  });

  it('Standard: the code folder itself, and no code folder at all, are held', () => {
    hold(gateEnvEnsure(STANDARD, env({ allowedPaths: [CODE] }), ctx));
    const none = hold(
      gateEnvEnsure(STANDARD, env({ allowedPaths: [`${CODE}/x`] }), { ...ctx, codeRoots: [] }),
    );
    expect(none.beyond?.[0]).toContain('no code folder for the Guildwise app');
    hold(gateEnvEnsure(STANDARD, env({ allowedPaths: [`${CODE}/x`] })));
  });

  it('Standard: the ceiling wins; a path inside the code folder but beyond the ceiling is refused', () => {
    const noCeiling = set({
      trustProfile: 'standard',
      ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: [] },
    });
    const d = gateEnvEnsure(noCeiling, env({ allowedPaths: [`${CODE}/x`] }), ctx);
    expect(d.action).toBe('refuse');
    const other = set({
      trustProfile: 'standard',
      ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: ['/srv'] },
    });
    expect(
      gateEnvEnsure(other, env({ allowedPaths: [`${CODE}/x`] }), { ...ctx, folderOk: () => false }).action,
    ).toBe('refuse');
    // Strict still holds, as today
    hold(
      gateEnvEnsure(
        set({ ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: [] } }),
        env({ allowedPaths: [`${CODE}/x`] }),
        ctx,
      ),
    );
  });

  it('setup pending holds under both profiles; Standard adds the setup line', () => {
    const p = set({ trustProfile: 'standard', setupDone: false });
    const h = hold(gateEnvEnsure(p, env(), ctx));
    expect(h.note).toMatch(/setup pending/);
    const via = gateCommand(p, 'env.ensure', env(), ctx);
    expect(via.action === 'hold' && via.detail).toContain('setup is not finished');
    hold(gateEnvEnsure(set({ setupDone: false }), env(), ctx));
  });

  it('setup pending alone does not call env.ensure "not part of the Standard profile"', () => {
    const p = set({ trustProfile: 'standard', setupDone: false });
    const via = gateCommand(p, 'env.ensure', env(), ctx);
    expect(via.action).toBe('hold');
    if (via.action !== 'hold') return;
    expect(via.detail).toContain('setup is not finished');
    expect(via.detail).not.toContain('env.ensure is not covered by Balanced');
    expect(via.summary).toContain('beyond Balanced: setup is not finished');
  });

  it('the local toolInstall tick still works first under Strict', () => {
    expect(gateEnvEnsure(set({ toolInstall: true }), env(), ctx)).toEqual({ action: 'run', toolsOnly: true });
  });

  it('the re-hold after a tools-only run: Strict equals the 1.10.x text, Standard names what is left', () => {
    const left = ['pnpm install'];
    const today = gateCommand({ ...set({ toolInstall: true }), toolInstall: false }, 'env.ensure', env());
    const strict = heldEnvEnsure(set({ toolInstall: true }), env(), left);
    expect(strict).toEqual(today);
    const std = heldEnvEnsure(STANDARD, env(), left);
    expect(std.action === 'hold' && std.detail).toContain('pnpm install is a dependency install');
    expect(std.action === 'hold' && std.commandHash).toBe(hold(today).commandHash);
  });
});

describe('the other gated actions under both profiles', () => {
  const recipe = { projectId: 'p1', commitMessage: 'm', files: [], expectedHash: 'h', keep: [] };

  it('recipe.write is held under both; only Standard names it as beyond the profile; hash identical', () => {
    const s = gateCommand(STRICT, 'recipe.write', recipe);
    const t = gateCommand(STANDARD, 'recipe.write', recipe);
    expect(s.action).toBe('hold');
    expect(t.action).toBe('hold');
    if (s.action !== 'hold' || t.action !== 'hold') return;
    expect(s.detail).not.toMatch(/Standard/);
    expect(t.detail).toContain('writing a deploy recipe is not covered by Balanced');
    expect(t.commandHash).toBe(s.commandHash);
  });

  it('devops.task is held (default ask) under both; Standard names it as beyond; auto still runs', () => {
    const input = { orgId: ORG, agentId: AGENT, shiftId: 's1' };
    const s = gateDevopsShift(STRICT, input);
    const t = gateDevopsShift(STANDARD, input);
    expect(s.action === 'hold' && s.detail).not.toMatch(/Standard/);
    expect(t.action === 'hold' && t.detail).toContain(
      'outside the safety box is not covered by Balanced',
    );
    expect(t.action === 'hold' && s.action === 'hold' && t.commandHash === s.commandHash).toBe(true);
    expect(gateDevopsShift(set({ trustProfile: 'standard', devopsRequests: 'auto' }), input)).toEqual({
      action: 'run',
    });
  });

  it('a missing grant is refused under both profiles', () => {
    const input = { orgId: ORG, agentId: AGENT, shiftId: 's1' };
    expect(gateDevopsShift(STANDARD, input, false).action).toBe('refuse');
    expect(gateDevopsShift(STRICT, input, false).action).toBe('refuse');
  });

  it('the hygiene tidy-up is held under both profiles', () => {
    const i = { orgId: ORG, agentId: AGENT, shiftId: 's1', repos: [] };
    expect(gateHygiene(STRICT, i).action).toBe('hold');
    expect(gateHygiene(STANDARD, i).action).toBe('hold');
  });

  it('deploy.exec is held under both (not pinned); Standard names it as beyond', () => {
    const payload = {
      runId: '0190a000-0000-7000-8000-0000000000aa',
      orgId: ORG,
      projectId: '0190a000-0000-7000-8000-000000000003',
      projectKey: 'GWP',
      vault: { vaultId: 'v1', storage: 'local', folder: 'gwp' },
      vaultCommit: null,
      hash: 'a'.repeat(64),
      env: 'uat',
      target: {
        id: '0190a000-0000-7000-8000-000000000004',
        name: 'uat',
        kind: 'docker',
        host: 'devbox',
        appUrl: 'https://uat',
      },
      commit: 'c'.repeat(40),
      repo: {
        repoId: '0190a000-0000-7000-8000-000000000005',
        name: 'core',
        remoteUrlNormalized: 'github.com/x/core',
        workingBranch: 'development',
      },
      trial: false,
      dryRun: false,
      expiresAt: '2030-01-01T00:00:00.000Z',
    };
    const s = gateCommand(STRICT, 'deploy.exec', payload);
    const t = gateCommand(STANDARD, 'deploy.exec', payload);
    expect(s.action).toBe('hold');
    expect(t.action).toBe('hold');
    if (t.action === 'hold' && s.action === 'hold') {
      expect(t.detail).toContain('a deploy is not covered by Balanced');
      expect(t.commandHash).toBe(s.commandHash);
    }
    expect(gateDeploy(STRICT, payload)).toEqual(gateCommand(STRICT, 'deploy.exec', payload));
  });

  it('a clone by the runner runs under both profiles', () => {
    expect(gateCommand(STRICT, 'repo.clone', { repoId: 'r' })).toEqual({ action: 'run' });
    expect(gateCommand(STANDARD, 'repo.clone', { repoId: 'r' })).toEqual({ action: 'run' });
  });
});

describe('tool downloads and Docker', () => {
  it('toolDownloadsAllowed: Strict needs the tick; Standard does not; setup pending blocks both', () => {
    expect(toolDownloadsAllowed(STRICT)).toBe(false);
    expect(toolDownloadsAllowed(set({ toolInstall: true }))).toBe(true);
    expect(toolDownloadsAllowed(STANDARD)).toBe(true);
    expect(toolDownloadsAllowed(set({ trustProfile: 'standard', setupDone: false }))).toBe(false);
    expect(toolDownloadsAllowed(set({ toolInstall: true, setupDone: false }))).toBe(false);
  });

  it('the box tool folder follows the same rule', () => {
    expect(toolchainWriteDir(STRICT, '/tc')).toBeNull();
    expect(toolchainWriteDir(set({ toolInstall: true }), '/tc')).toBe('/tc/devops');
    expect(toolchainWriteDir(STANDARD, '/tc')).toBe('/tc/devops');
    expect(toolchainWriteDir(set({ trustProfile: 'standard', setupDone: false }), '/tc')).toBeNull();
  });

  it('Docker is decided by the ceiling and the gatekeeper only, the same under both profiles', () => {
    const access = { allowInstall: false, allowDocker: true, allowedPaths: [], sudo: false };
    for (const docker of [true, false] as const)
      for (const mode of ['proxy', 'direct'] as const) {
        const ceiling = { ...DEFAULT_POLICY.ceiling, docker };
        const a = narrowAccess(set({ ceiling }), access, undefined, mode).allowDocker;
        const b = narrowAccess(
          set({ ceiling, trustProfile: 'standard' }),
          access,
          undefined,
          mode,
        ).allowDocker;
        expect(b).toBe(a);
        expect(a).toBe(docker && mode === 'proxy');
      }
  });
});

describe('the sentence to widen', () => {
  it('is fixed text', () => {
    expect(STANDARD_ACCEPT_PHRASE).toBe('I accept Balanced');
    expect(STANDARD_ACCEPT_PHRASE_OLD).toBe('I accept the Standard profile');
  });

  it('accepts the shown sentence and the older one, both exact and case-sensitive; nothing else', () => {
    expect(isStandardAcceptance('I accept Balanced')).toBe(true);
    expect(isStandardAcceptance('I accept the Standard profile')).toBe(true);
    expect(isStandardAcceptance('i accept balanced')).toBe(false);
    expect(isStandardAcceptance('I accept the standard profile')).toBe(false);
    expect(isStandardAcceptance('I accept Balanced.')).toBe(false);
    expect(isStandardAcceptance('I accept Strict')).toBe(false);
    expect(isStandardAcceptance('')).toBe(false);
  });
});
