import { describe, expect, it } from 'vitest';
import {
  ceoReadBoxFallback,
  harnessReadBoxMissing,
  isCeoReadBoxShift,
} from '../src/adapters/ceo-read-box.ts';
import { ceoReadBoxFallback as viaClaude } from '../src/adapters/claude-code.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { harnessAllowedHosts, SHELL_DOMAINS } from '../src/adapters/harness-session.ts';
import { opencodePermission } from '../src/adapters/opencode.ts';

const PERMS = { allowedTools: ['read', 'shell'], deniedShellPatterns: [] } as never;

describe('GWP-625: the harness read box helpers', () => {
  it('keeps the fallback where the Claude path exports it', () => {
    expect(viaClaude).toBe(ceoReadBoxFallback);
    const out = ceoReadBoxFallback({ readDirs: ['/c', '/v'], ceoReadClones: ['/c'] });
    expect(out).toEqual({ ceoReadBox: false, readDirs: ['/v'] });
    expect(ceoReadBoxFallback({ readDirs: ['/c', '/v'] }).readDirs).toEqual([]);
  });

  it('recognises only a woken CEO shift offered the read box', () => {
    const ok = { ceoReadBox: true, kind: 'ceo', agent: { roleKey: 'ceo' } } as never;
    expect(isCeoReadBoxShift(ok)).toBe(true);
    expect(isCeoReadBoxShift({ ...(ok as object), ceoReadBox: false } as never)).toBe(false);
    expect(isCeoReadBoxShift({ ...(ok as object), kind: 'card' } as never)).toBe(false);
    expect(isCeoReadBoxShift({ ...(ok as object), agent: { roleKey: 'builder' } } as never)).toBe(false);
  });

  it('gives a reason off Linux and on a failed probe, and null otherwise', () => {
    const probe = (ok: boolean) => () => ({ ok, reason: 'no user namespaces' });
    expect(harnessReadBoxMissing({ runtime: 'opencode', platform: 'darwin', probe: probe(true) })).toMatch(
      /opencode: the read box needs .*Linux/,
    );
    expect(harnessReadBoxMissing({ runtime: 'opencode', platform: 'linux', probe: probe(false) })).toMatch(
      /cannot start here \(no user namespaces\)/,
    );
    expect(harnessReadBoxMissing({ runtime: 'opencode', platform: 'linux', probe: probe(true) })).toBeNull();
  });

  it('opens no shell host in a read box and leaves every other launch as it was', () => {
    const l = { cliHosts: ['api.x'], extraHosts: ['e.x'] };
    expect(harnessAllowedHosts(l)).toEqual(['api.x', ...SHELL_DOMAINS, 'e.x']);
    expect(harnessAllowedHosts({ ...l, noShellHosts: true })).toEqual(['api.x', 'e.x']);
    expect(harnessAllowedHosts({ cliHosts: ['api.x'] })).toEqual(['api.x', ...SHELL_DOMAINS]);
  });

  it('opencode reads outside its folder only in the read folders, and is unchanged without them', () => {
    const base = { perms: PERMS, roleKey: 'ceo', chat: false };
    expect(opencodePermission(base).external_directory).toBe('deny');
    expect(opencodePermission({ ...base, readDirs: [] }).external_directory).toBe('deny');
    const p = opencodePermission({ ...base, readDirs: ['/c1', '/c2'] });
    expect(Object.entries(p.external_directory as object)).toEqual([
      ['*', 'deny'],
      ['/c1', 'allow'],
      ['/c1/*', 'allow'],
      ['/c2', 'allow'],
      ['/c2/*', 'allow'],
    ]);
    // the shell stays aom-only for a role without a shell tool
    expect(
      opencodePermission({ ...base, perms: { allowedTools: ['read'], deniedShellPatterns: [] } as never })
        .bash,
    ).toMatchObject({ '*': 'deny', aom: 'allow' });
  });

  it('GWP-652: Codex has the read box on Linux in the harness box, and says why not elsewhere', () => {
    const missing = (platform: NodeJS.Platform, ok: boolean, sandbox: 'native' | 'harness' = 'harness') =>
      new CodexAdapter(
        { enabled: true, bin: '/x/codex', authMode: 'login', toolchainPaths: [], sandbox },
        undefined,
        {
          platform,
          harnessProbe: () => ({ ok, reason: 'no bwrap' }),
        },
      ).ceoReadBoxMissing();
    expect(missing('linux', true)).toBeNull();
    expect(missing('linux', false)).toMatch(/Codex: the runner's harness box cannot start here \(no bwrap\)/);
    expect(missing('darwin', true)).toMatch(
      /Codex: the read box needs the runner's bubblewrap box \(Linux\)/,
    );
    expect(missing('linux', true, 'native')).toMatch(/its own sandbox/);
  });
});
