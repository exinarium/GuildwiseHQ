import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexAdapter, type CodexHost } from '../src/adapters/codex.ts';
import type { RuntimeSession, ShiftStartInput } from '../src/adapters/types.ts';
import { branchRefFence, refFence, stableRefFence } from '../src/git/harden.ts';
import { runnerPaths } from '../src/paths.ts';
import { resetShieldWarning } from '../src/sandbox/main-clone-shield.ts';
import { binHome } from './bin-home.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-480 rework: Codex's own profile on Linux builds a new bubblewrap per command from a table fixed at session start, so
 * the other branches are fenced by the main-clone shield (one --ro-bind-try at its start), not by the table. GWP-538:
 * without the shield the table still keeps the stable fence only (a branch path would be planted as an empty file); the
 * session reports `otherBranchesFenced: false` and the runner puts other cards' branch changes back at the shift end.
 */

/** A fake bwrap that records its argv and exits 0 (the session never reaches a real codex). */
function fakeBwrap(): { bin: string; argv: () => string[] } {
  const dir = binHome();
  const bin = join(dir, 'bwrap');
  const out = join(dir, 'argv.json');
  writeFileSync(
    bin,
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, argv: () => JSON.parse(readFileSync(out, 'utf8')) as string[] };
}

/** A fake codex that records its argv and exits 0. */
function fakeCodex(): { bin: string; argv: () => string[] } {
  const dir = binHome();
  const bin = join(dir, 'codex');
  const out = join(dir, 'argv.json');
  writeFileSync(
    bin,
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, argv: () => JSON.parse(readFileSync(out, 'utf8')) as string[] };
}

function setup(host: CodexHost) {
  const root = realpathSync(tmp('codex-shield-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  sh(repo, 'git', ['init', '-q', '-b', 'main']);
  sh(repo, 'git', ['commit', '-q', '--allow-empty', '-m', 'a']);
  sh(repo, 'git', ['branch', 'guildwise/x-2a']);
  const cwd = join(root, 'card');
  sh(repo, 'git', ['worktree', 'add', '-q', '-b', 'guildwise/x-1', cwd]);
  const common = join(repo, '.git');
  const home = join(root, 'owner');
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(
    join(home, '.codex', 'auth.json'),
    JSON.stringify({ tokens: { access_token: 't' }, last_refresh: '2026-01-01T00:00:00Z' }),
  );
  const agentDir = join(root, 'agents', 'ag1');
  const sandbox = {
    home: join(agentDir, 'home'),
    configDir: join(agentDir, 'claude'),
    scratch: join(agentDir, 'scratch'),
    tmp: join(agentDir, 'tmp'),
  };
  for (const d of Object.values(sandbox)) mkdirSync(d, { recursive: true });
  const codex = fakeCodex();
  const adapter = new CodexAdapter(
    { enabled: true, bin: codex.bin, authMode: 'login', toolchainPaths: [], sandbox: 'native' },
    runnerPaths(root),
    { home, parent: { PATH: '/usr/bin:/bin' }, platform: 'linux', ...host },
  );
  const input = {
    shiftId: 'sh1',
    prompt: 'Work card ABC-1 now',
    instructionsMarkdown: '# role',
    cwd,
    sandbox,
    agent: {
      agentId: 'ag1',
      name: 'Ada',
      roleKey: 'builder',
      seniority: 'senior',
      runtime: 'codex',
      model: 'gpt-6-sol',
      effort: 'high',
      skills: [],
      permissions: {
        allowedTools: ['read', 'edit', 'shell'],
        deniedShellPatterns: ['git push*'],
        writableGlobs: null,
        mayCommit: true,
        browser: false,
        riskTiers: ['small', 'large'],
        readOrgRepos: false,
        repoIds: null,
      },
    },
    env: { HOME: sandbox.home, TMPDIR: sandbox.tmp, PATH: '/usr/bin:/bin', AOM_SHIFT_ID: 'sh1' },
    addDirs: [],
    maxShiftMinutes: 5,
  } as unknown as ShiftStartInput;
  return { adapter, input, cwd, common, codex };
}

async function drain(s: RuntimeSession): Promise<void> {
  for await (const _ of s.events()) {
    /* until the end */
  }
}

/** The `permissions.aom` filesystem table Codex was given (`-c permissions.aom={...}`), as raw TOML text. */
const profileOf = (argv: string[]): string => argv.find((a) => a.startsWith('permissions.aom=')) ?? '';

describe('Codex own profile on Linux runs inside the main-clone shield (GWP-480)', () => {
  it('the command is shielded: --ro-bind-try for every other branch, and the profile has the stable fence only', async () => {
    resetShieldWarning();
    const bwrap = fakeBwrap();
    const t = setup({
      shieldBwrap: () => ({ ok: true, path: bwrap.bin, real: bwrap.bin }),
      shieldProbe: async () => ({ ok: true }),
    });
    const session = await t.adapter.start(t.input);
    expect(session.otherBranchesFenced).toBe(true);
    await drain(session);
    const args = bwrap.argv();
    const fence = branchRefFence(t.cwd);
    expect(fence).toContain(join(t.common, 'refs', 'heads', 'guildwise', 'x-2a'));
    for (const p of fence) {
      const at = args.findIndex((a, i) => a === '--ro-bind-try' && args[i + 1] === p && args[i + 2] === p);
      expect(at, p).toBeGreaterThan(-1);
    }
    const sep = args.indexOf('--');
    expect(args[sep + 1]).toBe(t.codex.bin);
    const profile = profileOf(args.slice(sep + 2));
    for (const p of stableRefFence(t.cwd)) expect(profile, p).toContain(JSON.stringify(p));
    for (const p of fence) expect(profile, p).not.toContain(JSON.stringify(p));
  });

  it('without the shield (bwrap cannot nest) the profile keeps the stable fence only, unfenced, and a warning is given', async () => {
    resetShieldWarning();
    const warnings: string[] = [];
    const t = setup({
      shieldBwrap: () => ({ ok: true, path: '/usr/bin/bwrap', real: '/usr/bin/bwrap' }),
      shieldProbe: async () => ({ ok: false, reason: 'no user namespaces' }),
      warn: (m) => warnings.push(m),
    });
    const session = await t.adapter.start(t.input);
    expect(session.otherBranchesFenced).toBe(false);
    await drain(session);
    const profile = profileOf(t.codex.argv());
    // GWP-538: no branch path in the per-command table (it would plant empty files under refs/heads)
    for (const p of stableRefFence(t.cwd)) expect(profile, p).toContain(JSON.stringify(p));
    for (const p of branchRefFence(t.cwd)) expect(profile, p).not.toContain(JSON.stringify(p));
    expect(warnings.join('\n')).toContain('main-clone shield unavailable');
    expect(warnings.join('\n')).toContain('put back at the end of each shift');
  });

  it('mainCloneShield off: not shielded, the stable fence only, unfenced', async () => {
    resetShieldWarning();
    const bwrap = fakeBwrap();
    const t = setup({
      mainCloneShield: 'off',
      shieldBwrap: () => ({ ok: true, path: bwrap.bin, real: bwrap.bin }),
      shieldProbe: async () => ({ ok: true }),
    });
    const session = await t.adapter.start(t.input);
    expect(session.otherBranchesFenced).toBe(false);
    await drain(session);
    const profile = profileOf(t.codex.argv());
    for (const p of stableRefFence(t.cwd)) expect(profile, p).toContain(JSON.stringify(p));
    for (const p of branchRefFence(t.cwd)) expect(profile, p).not.toContain(JSON.stringify(p));
  });

  it('bwrap older than 0.9 (Debian 12): the stable fence only, unfenced', async () => {
    resetShieldWarning();
    const bwrap = fakeBwrap();
    const t = setup({
      shieldBwrap: () => ({ ok: true, path: bwrap.bin, real: bwrap.bin }),
      shieldProbe: async () => ({ ok: false, reason: 'bwrap too old for --tmp-overlay (0.8.0)' }),
    });
    const session = await t.adapter.start(t.input);
    expect(session.otherBranchesFenced).toBe(false);
    await drain(session);
    const profile = profileOf(t.codex.argv());
    for (const p of branchRefFence(t.cwd)) expect(profile, p).not.toContain(JSON.stringify(p));
  });

  it('macOS: never shielded, the whole fence in the profile', async () => {
    const bwrap = fakeBwrap();
    const t = setup({
      platform: 'darwin',
      shieldBwrap: () => ({ ok: true, path: bwrap.bin, real: bwrap.bin }),
      shieldProbe: async () => ({ ok: true }),
    });
    await drain(await t.adapter.start(t.input));
    const profile = profileOf(t.codex.argv());
    for (const p of refFence(t.cwd)) expect(profile, p).toContain(JSON.stringify(p));
  });
});
