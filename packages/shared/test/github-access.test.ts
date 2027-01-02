import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CommandPayloadSchemas,
  GH_CLI_PIN,
  GH_PLATFORMS,
  GitConnectionSchema,
  type GitHubAccessFacts,
  GitHubAccessFactsSchema,
  GitHubAccessPayloadSchema,
  ghAsset,
  IntegrationSessionMsgSchema,
  isPinnedDigest,
} from '../src/index.ts';

/** Every object key a schema can carry, at any depth. */
function keysOf(s: z.ZodType, out = new Set<string>()): Set<string> {
  const def = (s as unknown as { def?: Record<string, unknown> }).def ?? {};
  if (s instanceof z.ZodObject) {
    for (const [k, v] of Object.entries(s.shape)) {
      out.add(k);
      keysOf(v as z.ZodType, out);
    }
  }
  for (const k of ['innerType', 'element', 'valueType', 'in', 'out']) {
    const v = def[k];
    if (v instanceof z.ZodType) keysOf(v, out);
  }
  const options = def.options;
  if (Array.isArray(options)) for (const o of options) if (o instanceof z.ZodType) keysOf(o, out);
  return out;
}

describe('GitHub sign-in payloads hold no credential', () => {
  it.each([
    ['GitConnection', GitConnectionSchema],
    ['GitHubAccessFacts', GitHubAccessFactsSchema],
    ['github.access payload', GitHubAccessPayloadSchema],
    ['integration session', IntegrationSessionMsgSchema],
  ])('%s has no token, secret or password key', (_n, schema) => {
    const keys = [...keysOf(schema as z.ZodType)];
    expect(keys.length).toBeGreaterThan(2);
    expect(keys.filter((k) => /token|secret|password|credential/i.test(k))).toEqual([]);
  });

  it('the access facts strip an unknown token field', () => {
    const parsed = GitHubAccessFactsSchema.parse({
      limit: { mode: 'created', repos: [] },
      createdCount: 0,
      owners: ['sam'],
      connectedVia: 'private',
      token: 'gho_secret',
    });
    expect(JSON.stringify(parsed)).not.toContain('gho_secret');
  });

  it('github.access is a runner command and checks owner and repository names', () => {
    expect(CommandPayloadSchemas['github.access']).toBe(GitHubAccessPayloadSchema);
    expect(
      GitHubAccessPayloadSchema.safeParse({ limit: { mode: 'chosen', repos: ['sam/app'] } }).success,
    ).toBe(true);
    expect(GitHubAccessPayloadSchema.safeParse({ limit: { mode: 'chosen', repos: ['../x'] } }).success).toBe(
      false,
    );
    expect(GitHubAccessPayloadSchema.safeParse({ defaultOwner: 'a b' }).success).toBe(false);
    expect(GitHubAccessPayloadSchema.safeParse({ limit: { mode: 'everything', repos: [] } }).success).toBe(
      false,
    );
  });
});

describe('gh pin', () => {
  it('every pinned platform has a real 64-hex sha256, so each one has a download', () => {
    for (const p of GH_PLATFORMS) {
      const f = GH_CLI_PIN.files[p];
      expect(f.file).toContain(GH_CLI_PIN.version);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(isPinnedDigest(f.sha256)).toBe(true);
    }
    expect(ghAsset('linux', 'x64')?.file).toBe('gh_2.107.0_linux_amd64.tar.gz');
    expect(ghAsset('linux', 'arm64')?.file).toBe('gh_2.107.0_linux_arm64.tar.gz');
    expect(ghAsset('darwin', 'x64')?.file).toBe('gh_2.107.0_macOS_amd64.zip');
    expect(ghAsset('darwin', 'arm64')?.file).toBe('gh_2.107.0_macOS_arm64.zip');
  });

  it('the four digests are distinct', () => {
    const digests = GH_PLATFORMS.map((p) => GH_CLI_PIN.files[p].sha256);
    expect(new Set(digests).size).toBe(GH_PLATFORMS.length);
  });

  it('an empty or malformed digest gives no asset', () => {
    const pin = {
      ...GH_CLI_PIN,
      files: { ...GH_CLI_PIN.files, 'linux-x64': { file: 'gh.tar.gz', sha256: 'abc' } },
    };
    expect(ghAsset('linux', 'x64', pin)).toBeNull();
    expect(
      ghAsset('linux', 'x64', {
        ...pin,
        files: { ...pin.files, 'linux-x64': { file: 'g', sha256: 'f'.repeat(64) } },
      }),
    ).toEqual({
      file: 'g',
      sha256: 'f'.repeat(64),
    });
    expect(ghAsset('win32', 'x64', pin)).toBeNull();
  });
});

describe('the confirmed state of the GitHub access facts', () => {
  const facts: GitHubAccessFacts = {
    limit: { mode: 'created', repos: [] },
    createdCount: 0,
    owners: ['sam'],
    connectedVia: 'private',
  };

  it('parses with confirmed true or false, and without it (a report from an older computer)', () => {
    expect(GitHubAccessFactsSchema.parse({ ...facts, confirmed: true }).confirmed).toBe(true);
    expect(GitHubAccessFactsSchema.parse({ ...facts, confirmed: false }).confirmed).toBe(false);
    expect(GitHubAccessFactsSchema.parse(facts).confirmed).toBeUndefined();
  });

  it('rejects a confirmed value that is not a boolean, so the report is not stored with a wrong value', () => {
    expect(GitHubAccessFactsSchema.safeParse({ ...facts, confirmed: 'yes' }).success).toBe(false);
  });
});
