import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { buildShiftSettings, REGISTRY_DOMAINS } from '../src/adapters/claude-policy.ts';
import { harnessAllowedHosts, SHELL_DOMAINS } from '../src/adapters/harness-session.ts';
import { POLICY_PATHS, policyCtx } from './policy-fixtures.ts';

/** Google's Maven (Android libraries). */
const ADDED = ['dl.google.com', 'maven.google.com'];

const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(key);
  return r;
};

describe("Android builds reach Google's Maven, for shell roles only", () => {
  it('the library-server list names the exact hosts, no wildcard and no other Google host', () => {
    for (const h of ADDED) expect(REGISTRY_DOMAINS).toContain(h);
    expect(REGISTRY_DOMAINS.filter((h) => /google/.test(h)).sort()).toEqual([
      'dl.google.com',
      'maven.google.com',
    ]);
    expect(REGISTRY_DOMAINS.some((h) => h.includes('*') && /google|githubusercontent/.test(h))).toBe(false);
    // GitHub's release-asset host stays in the outer box only (download-tools tick), not on the inner shell list
    expect(REGISTRY_DOMAINS).not.toContain('release-assets.githubusercontent.com');
    expect(SHELL_DOMAINS).not.toContain('release-assets.githubusercontent.com');
  });

  it('Claude Code: a builder and a tester have them; a role without a shell and an offline reviewer do not', () => {
    const ctx = policyCtx();
    for (const key of ['builder', 'tester']) {
      const domains = buildShiftSettings(role(key).permissions, ctx, POLICY_PATHS, key).sandbox?.network
        .allowedDomains;
      for (const h of ADDED) expect(domains, `${key} ${h}`).toContain(h);
    }
    const noShell = buildShiftSettings(
      { ...role('reviewer').permissions, allowedTools: ['read', 'edit'] },
      ctx,
      POLICY_PATHS,
      'reviewer',
    ).sandbox?.network.allowedDomains;
    const offline = buildShiftSettings(role('reviewer').permissions, ctx, POLICY_PATHS, 'reviewer', false, {
      offline: true,
    }).sandbox?.network.allowedDomains;
    for (const h of ADDED) {
      expect(noShell, h).not.toContain(h);
      expect(offline, h).not.toContain(h);
    }
  });

  it('the harness box (OpenCode, Codex and Gemini CLI launch through it): the shell list has them, a read box none', () => {
    // one list for every runtime: the harness box uses Claude Code's list as it is
    expect(SHELL_DOMAINS).toBe(REGISTRY_DOMAINS);
    const shell = harnessAllowedHosts({ cliHosts: ['api.example'] });
    for (const h of ADDED) expect(shell, h).toContain(h);
    const readBox = harnessAllowedHosts({ cliHosts: ['api.example'], noShellHosts: true });
    for (const h of ADDED) expect(readBox, h).not.toContain(h);
    expect(readBox).toEqual(['api.example']);
  });
});

describe('Gradle wrapper distributions are fetched by the runner, not through a host list', () => {
  it('the library-server list is exactly as before and the shell list is the same list', () => {
    expect([...REGISTRY_DOMAINS]).toEqual([
      'registry.npmjs.org',
      '*.npmjs.org',
      'registry.yarnpkg.com',
      'pypi.org',
      'files.pythonhosted.org',
      'crates.io',
      'static.crates.io',
      'index.crates.io',
      'proxy.golang.org',
      'sum.golang.org',
      'rubygems.org',
      'index.rubygems.org',
      'repo.maven.apache.org',
      'repo1.maven.org',
      'api.nuget.org',
      '*.nuget.org',
      'plugins.gradle.org',
      'services.gradle.org',
      'dl.google.com',
      'maven.google.com',
      'github.com',
      'codeload.github.com',
      'objects.githubusercontent.com',
    ]);
    expect(SHELL_DOMAINS).toBe(REGISTRY_DOMAINS);
  });
});
