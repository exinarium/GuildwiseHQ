import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DeployTargetSigningSchema,
  parseMinisignPublicKey,
  RunnerReleaseManifestSchema,
  SignedReleaseProofSchema,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ensurePolicyKey, seal } from '../src/policy/integrity.ts';
import {
  DEFAULT_POLICY,
  migrateLegacyPolicy,
  PolicySchema,
  parsePolicy,
  pinsCommitFor,
} from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { RELEASE_KEY_ID, releaseKeyIsPlaceholder } from '../src/update/release-key.ts';
import { cleanupTmp, tmp } from './helpers.ts';

const FIX = join(import.meta.dirname, 'fixtures/minisign');
const read = (f: string) => readFileSync(join(FIX, f), 'utf8');
const keyLine = (f: string) => read(f).split('\n')[1] as string;

describe('policy.json schema', () => {
  it('defaults to the safe policy: nothing granted, deploys ask, nothing trusted', () => {
    expect(DEFAULT_POLICY).toEqual({
      version: 1,
      devops: { agents: {} },
      deploy: 'ask',
      deployPins: [],
      deployPinCommitTargets: [],
      devopsRequests: 'ask',
      allowUnsignedUpdatesFrom: [],
      docker: 'none',
      setupDone: false,
      installScripts: {},
      installRegistries: [],
      installNetworkConfig: false,
      vaultRemotes: [],
      formatterPins: [],
      devopsAgentRequests: 'ask',
      ceo: { fullPower: false },
      acceptRootEquivalent: false,
      passkeys: [],
      signingKeys: [],
      toolchainPins: [],
      // quiet-approvals phase B: the local ceiling's D10 defaults
      ceiling: { docker: true, mountRoots: [], containerEgress: false },
    });
    expect(DEFAULT_POLICY.startupRefusal).toBeUndefined();
  });

  it('reads a full policy and drops unknown fields', () => {
    const p = parsePolicy(
      JSON.stringify({
        devops: {
          agents: { '00000000-0000-4000-8000-000000000001': '00000000-0000-4000-8000-000000000002' },
          sudo: true,
        },
        deployPins: ['a'.repeat(64)],
        deployPinCommit: true,
        allowUnsignedUpdatesFrom: ['https://uat.example.test:4443'],
        docker: 'narrow',
        runnerUser: { mode: 'dedicated', name: 'guildwise-runner' },
        setupDone: true,
        installScripts: { 'https://github.com/acme/app.git': true },
        startupRefusal: true,
        passkeys: [
          {
            credentialId: 'abc_-1',
            publicKey: 'MFkw',
            alg: -7,
            rpId: 'guildwise.example.test',
            origin: 'https://guildwise.example.test',
          },
        ],
        legacyUpdateOrigin: 'https://guildwise.example.test',
        signingKeys: [
          { keyId: '515674AC008F1CF3', keyFile: '/home/u/.config/guildwise/signing/uat/uat.key' },
        ],
        grantedByServer: true,
      }),
    );
    // 1.10.0: an old file keeps parsing; sudo is dropped and narrow mode maps to no Docker
    expect(p.devops).toEqual({
      agents: { '00000000-0000-4000-8000-000000000001': '00000000-0000-4000-8000-000000000002' },
    });
    expect(p.docker).toBe('none');
    expect(p.passkeys[0]?.signCount).toBe(0);
    expect(p.signingKeys[0]?.autoSign).toBe(false);
    expect(p).not.toHaveProperty('grantedByServer');
    // per-target pinning: the old boolean on binds every deploy target
    expect(p.deployPinCommitTargets).toEqual(['*']);
    expect(p).not.toHaveProperty('deployPinCommit');
  });

  it('refuses what local policy never allows', () => {
    const bad = (x: unknown) => PolicySchema.safeParse(x).success;
    expect(bad({ docker: 'host' })).toBe(false);
    expect(bad({ docker: 'group' })).toBe(false);
    expect(bad({ docker: 'host', acceptRootEquivalent: true })).toBe(true);
    expect(bad({ docker: 'swarm' })).toBe(false);
    expect(bad({ allowUnsignedUpdatesFrom: ['https://x.test/path'] })).toBe(false);
    expect(bad({ allowUnsignedUpdatesFrom: ['*'] })).toBe(false);
    expect(bad({ signingKeys: [{ keyId: '515674AC008F1CF3', keyFile: 'relative.key' }] })).toBe(false);
    expect(
      bad({
        signingKeys: [
          { keyId: '515674AC008F1CF3', keyFile: '/a.key' },
          { keyId: '515674AC008F1CF3', keyFile: '/b.key' },
        ],
      }),
    ).toBe(false);
    expect(bad({ deploy: 'auto' })).toBe(false);
    expect(() => parsePolicy('{not json')).toThrow();
  });
});

describe('policy.json docker values (deps-without-sudo)', () => {
  const ok = (x: unknown) => PolicySchema.safeParse(x).success;
  it('maps the values of before: narrow -> none, group -> host; devops.sudo dropped while the file stays valid', () => {
    expect(PolicySchema.parse({ docker: 'narrow' }).docker).toBe('none');
    const g = PolicySchema.parse({ docker: 'group', acceptRootEquivalent: true });
    expect(g.docker).toBe('host');
    const old = PolicySchema.parse({ devops: { agents: {}, sudo: true }, devopsRequests: 'auto' });
    expect(old.devops).toEqual({ agents: {} });
    expect(old.devopsRequests).toBe('auto');
    expect(ok({ docker: 'rootless' })).toBe(true);
  });

  it('dockerHost: a Mac Docker Desktop socket with host, a /run daemon socket with shared, nothing else', () => {
    const mac = 'unix:///Users/alice/.docker/run/docker.sock';
    const svc = 'unix:///run/docker-svc/docker.sock';
    expect(ok({ docker: 'host', acceptRootEquivalent: true, dockerHost: mac })).toBe(true);
    expect(ok({ docker: 'host', acceptRootEquivalent: true, dockerHost: svc })).toBe(false);
    expect(ok({ docker: 'shared', dockerHost: svc })).toBe(true);
    expect(ok({ docker: 'shared', dockerHost: mac })).toBe(false);
    expect(ok({ docker: 'shared' })).toBe(false);
    expect(ok({ docker: 'rootless', dockerHost: svc })).toBe(false);
    expect(ok({ docker: 'host', acceptRootEquivalent: true, dockerHost: 'tcp://10.0.0.1:2375' })).toBe(false);
    expect(
      ok({
        docker: 'host',
        acceptRootEquivalent: true,
        dockerHost: 'unix:///Users/a/../b/.docker/run/docker.sock',
      }),
    ).toBe(false);
  });

  it('sharedDocker: the recorded acceptance of a shared rootless daemon (root checks, the runner records it sealed)', () => {
    const p = PolicySchema.parse({
      docker: 'shared',
      dockerHost: 'unix:///run/docker-svc/docker.sock',
      sharedDocker: {
        socket: '/run/docker-svc/docker.sock',
        group: 'docker-svc',
        acceptedAt: '2026-11-21T10:00:00.000Z',
      },
    });
    expect(p.sharedDocker?.group).toBe('docker-svc');
  });
});

describe('release key and test fixtures', () => {
  it("the official key is the owner's committed key (0403EF6CE164E7D8), not the placeholder", () => {
    expect(releaseKeyIsPlaceholder()).toBe(false);
    expect(RELEASE_KEY_ID).toBe('0403EF6CE164E7D8');
    expect(read('../../../release-key/guildwise-runner-release.pub')).toContain('0403EF6CE164E7D8');
  });

  it('test keys parse as minisign public keys with the ids minisign printed', () => {
    expect(parseMinisignPublicKey(keyLine('test.pub'))?.keyId).toBe('8399E5B65A3876B0');
    expect(parseMinisignPublicKey(keyLine('other.pub'))?.keyId).toBe('F0D6288B1CBE00A7');
    expect(parseMinisignPublicKey(keyLine('test.pub'))?.publicKey).toHaveLength(32);
    expect(parseMinisignPublicKey('PLACEHOLDER')).toBeNull();
    // a secret key line is never a public key
    expect(parseMinisignPublicKey(keyLine('test.key'))).toBeNull();
    expect(
      DeployTargetSigningSchema.safeParse({
        required: true,
        keyId: '8399E5B65A3876B0',
        publicKey: keyLine('test.pub'),
      }).success,
    ).toBe(true);
  });

  it('the fixture manifest and signature have the proof shape', () => {
    const manifest = read('manifest.json');
    const m = RunnerReleaseManifestSchema.parse(JSON.parse(manifest));
    expect(m).toMatchObject({ version: '1.10.0', floor: '1.10.0', allowDowngrade: false });
    expect(
      createHash('sha256')
        .update(readFileSync(join(FIX, m.file)))
        .digest('hex'),
    ).toBe(m.sha256);
    const proof = SignedReleaseProofSchema.parse({ manifest, minisig: read('manifest.json.minisig') });
    // the signature names the test key: the key id sits in bytes 2..10 of the second line
    const sig = Buffer.from(proof.minisig.split('\n')[1] as string, 'base64');
    expect(sig.subarray(0, 2).toString()).toBe('ED');
    expect(Buffer.from(sig.subarray(2, 10)).reverse().toString('hex').toUpperCase()).toBe('8399E5B65A3876B0');
    expect(proof.minisig).toContain('trusted comment: guildwise-runner 1.10.0');
  });
});

describe('deployPinCommitTargets: per-target pinning to the commit, migrated from the boolean', () => {
  cleanupTmp();
  const T1 = '0190a000-0000-7000-8000-0000000000d1';
  const T2 = '0190a000-0000-7000-8000-0000000000d2';

  it('deployPinCommit true binds every target (also unknown ones and ones without an id)', () => {
    const p = parsePolicy('{"deployPinCommit":true}');
    expect(p.deployPinCommitTargets).toEqual(['*']);
    expect(p).not.toHaveProperty('deployPinCommit');
    expect(pinsCommitFor(p, T1)).toBe(true);
    expect(pinsCommitFor(p, T2)).toBe(true);
    expect(pinsCommitFor(p, null)).toBe(true);
  });

  it('deployPinCommit false gives an empty list; any other leftover value fails closed (every target)', () => {
    const off = parsePolicy('{"deployPinCommit":false}');
    expect(off.deployPinCommitTargets).toEqual([]);
    expect(off).not.toHaveProperty('deployPinCommit');
    expect(pinsCommitFor(off, T1)).toBe(false);
    expect(parsePolicy('{"deployPinCommit":"yes"}').deployPinCommitTargets).toEqual(['*']);
    // false next to a list keeps the list
    expect(
      PolicySchema.parse({ deployPinCommit: false, deployPinCommitTargets: [T1] }).deployPinCommitTargets,
    ).toEqual([T1]);
  });

  it('an already migrated policy is left as it is when parsed again', () => {
    for (const raw of [
      { deployPinCommit: true },
      { deployPinCommit: false },
      { deployPinCommitTargets: [T1] },
    ]) {
      const once = PolicySchema.parse(raw);
      expect(PolicySchema.parse(once)).toEqual(once);
      expect(PolicySchema.parse(JSON.parse(JSON.stringify(once)))).toEqual(once);
    }
    const listed = PolicySchema.parse({ deployPinCommitTargets: [T1] });
    expect(pinsCommitFor(listed, T1)).toBe(true);
    expect(pinsCommitFor(listed, T2)).toBe(false);
    expect(pinsCommitFor(listed, null)).toBe(false);
    expect(migrateLegacyPolicy(listed)).toBe(listed);
  });

  it('pinsCommitFor compares target ids case-insensitively; an unusable id fails closed', () => {
    const mixed = `${T1.slice(0, 18).toUpperCase()}${T1.slice(18)}`;
    const listed = PolicySchema.parse({ deployPinCommitTargets: [T1] });
    for (const id of [T1, T1.toUpperCase(), mixed, ` ${T1.toUpperCase()} `])
      expect(pinsCommitFor(listed, id), id).toBe(true);
    // a hand-edited uppercase entry still matches
    const storedUpper = PolicySchema.parse({ deployPinCommitTargets: [T1.toUpperCase()] });
    expect(pinsCommitFor(storedUpper, T1)).toBe(true);
    expect(pinsCommitFor(storedUpper, mixed)).toBe(true);
    // unlisted in any case
    for (const id of [T2, T2.toUpperCase()]) {
      expect(pinsCommitFor(listed, id)).toBe(false);
      expect(pinsCommitFor(storedUpper, id)).toBe(false);
    }
    // no id: only "*" binds it (unchanged); present but unusable: binds the commit
    expect(pinsCommitFor(listed, null)).toBe(false);
    expect(pinsCommitFor(listed, undefined)).toBe(false);
    for (const bad of ['', '   ', 42 as unknown as string]) expect(pinsCommitFor(listed, bad)).toBe(true);
    expect(pinsCommitFor(PolicySchema.parse({}), '')).toBe(true);
  });

  it('refuses entries that are neither a target id nor "*"', () => {
    expect(PolicySchema.safeParse({ deployPinCommitTargets: ['prod'] }).success).toBe(false);
    expect(
      PolicySchema.safeParse({ deployPinCommitTargets: Array.from({ length: 201 }, () => T1) }).success,
    ).toBe(false);
  });

  it('a policy sealed with the old boolean still verifies; the next write stores the list and seals it again', () => {
    const dir = tmp();
    const key = ensurePolicyKey(dir);
    writeFileSync(
      join(dir, 'policy.json'),
      JSON.stringify(seal(key, { setupDone: true, deployPinCommit: true, deployPins: ['a'.repeat(64)] })),
    );
    const s = new PolicyStore(dir);
    const r = s.read();
    expect(r.error).toBeNull();
    expect(r.policy.deployPinCommitTargets).toEqual(['*']);
    expect(r.policy.deployPins).toEqual(['a'.repeat(64)]);
    s.update((p) => p);
    const raw = JSON.parse(readFileSync(s.file, 'utf8'));
    expect(raw).not.toHaveProperty('deployPinCommit');
    expect(raw.deployPinCommitTargets).toEqual(['*']);
    const again = new PolicyStore(dir).read();
    expect(again.error).toBeNull();
    expect(again.policy.deployPinCommitTargets).toEqual(['*']);
  });
});
