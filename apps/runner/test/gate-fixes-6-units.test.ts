import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCommand, type GuardConfig, grantedNote, writeTargetsOf } from '../src/devops/guard.ts';
import { tmp } from './helpers.ts';

/** gate-fixes-6 (F1b): the guard with opened grant folders (U3) and the adapter's write roots (U2). */

const F = '/home/u/work/qa-extra';
const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  sessionRef: 's',
  kind: 'shift',
  deleteRoots: [],
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  policyRoot: '/home/u/.config/aom-runner',
  cardWorktreesRoot: '/home/u/.aom-runner/worktrees',
  access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
  writeRoots: ['/tmp', F],
  pathGrant: { roots: ['/home/u/work'], boxHome: '/box/home', granted: [F] },
  ...over,
});
const CWD = '/home/u/.aom-runner/agents/a/scratch';

describe('U3: every write refusal names the folder writable for this shift', () => {
  it('paths, path_beyond_limit, path_denied and path_unavailable all name F', () => {
    const cases: Array<[string, GuardConfig, string]> = [
      ['printf x > /home/u/work/other/y', cfg(), 'paths'],
      ['printf x > /home/u/elsewhere/y', cfg(), 'path_beyond_limit'],
      [
        'printf x > /home/u/.config/systemd/y',
        cfg({ pathGrant: { roots: ['/home/u/.config/systemd'], granted: [F] } }),
        'path_denied',
      ],
      [
        'printf x > /home/u/work/other/y',
        cfg({ pathGrant: { roots: [], unavailable: 'not on macOS', granted: [F] } }),
        'path_unavailable',
      ],
    ];
    for (const [cmd, c, rule] of cases) {
      const v = classifyCommand(cmd, c, CWD);
      expect(v.rule, cmd).toBe(rule);
      expect(v.reason, cmd).toContain(
        `Writable for this shift: ${F}. Write inside it by its full path. This path is outside it.`,
      );
    }
    // without opened folders the messages are as before
    expect(
      classifyCommand('printf x > /home/u/elsewhere/y', cfg({ pathGrant: { roots: ['/home/u/work'] } }), CWD)
        .reason,
    ).not.toContain('Writable for this shift');
    expect(grantedNote({ roots: [] }, true)).toBe('');
  });

  it('inside F any spelling passes; .git inside F is path_denied; ~ is path_spelling', () => {
    expect(
      classifyCommand(`mkdir -p ${F}/x && printf qa > ${F}/x/n; echo exit=$?; cat ${F}/x/n`, cfg(), CWD)
        .decision,
    ).toBe('allowed');
    expect(classifyCommand(`tee ${F}/a ${F}/b < /dev/null`, cfg(), CWD).decision).toBe('allowed');
    expect(classifyCommand(`tee ${F}/a /home/u/work/b < /dev/null`, cfg(), CWD).decision).toBe('refused');
    const git = classifyCommand(`printf x > ${F}/r/.git/config`, cfg(), CWD);
    expect(git.rule).toBe('path_denied');
    expect(git.reason).toContain(`Writable for this shift: ${F}`);
    expect(classifyCommand('printf x > ~/work/qa-extra/z', cfg(), CWD).rule).toBe('path_spelling');
  });

  it('writeTargetsOf: parsed targets for redirections and mkdir; opaque for curl -o, wget, tar -C/-x, unzip, cp -t, python -c, sh -c', () => {
    const w = writeTargetsOf(
      `mkdir -p ${F}/x && printf qa > ${F}/x/n; echo exit=$?; cat ${F}/x/n 2>/dev/null`,
      cfg(),
      CWD,
    );
    expect(w).toEqual({ targets: [`${F}/x`, `${F}/x/n`], opaque: false });
    expect(writeTargetsOf(`cd ${F} && printf a > rel.txt`, cfg(), CWD)).toEqual({
      targets: [`${F}/rel.txt`],
      opaque: false,
    });
    for (const cmd of [
      'curl -L -o /elsewhere/x https://example.com/x',
      'curl -sLo /elsewhere/x https://example.com/x',
      'wget https://example.com/x',
      `tar -C ${F} -xzf t.tgz`,
      'tar xzf t.tgz',
      `unzip -d ${F} a.zip`,
      `cp -t ${F} a b`,
      'python3 -c \'open("/x","w")\'',
      "sh -c 'printf x > /x'",
      'printf x > "$OUT"',
      'eval "$X"',
    ])
      expect(writeTargetsOf(cmd, cfg(), CWD).opaque, cmd).toBe(true);
    expect(writeTargetsOf('curl -s https://example.com/x | head', cfg(), CWD).opaque).toBe(false);
  });
});

describe('U2: the outer box guard and Claude tools get every opened folder (once and Always)', () => {
  it('writeRoots and pathGrant.granted hold the once folder in its spellings; no grants leaves writeRoots as before', async () => {
    const { ClaudeCodeAdapter } = await import('../src/adapters/claude-code.ts');
    const { ClaudeRuntimeConfigSchema } = await import('../src/config.ts');
    const { runnerPaths } = await import('../src/paths.ts');
    const home = realpathSync(tmp('aom-gf6-u2-'));
    const g = join(home, 'work', 'qa-extra');
    mkdirSync(g, { recursive: true });
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ bin: '/bin/true', authMode: 'api_key', apiKey: 'k' }),
      runnerPaths(join(home, '.aom-runner')),
      { home } as never,
    ) as unknown as {
      guardConfigFor: (...a: unknown[]) => GuardConfig;
      spellings: (p: string) => string[];
    };
    const guard = {
      sessionRef: 's',
      protectedBranches: [],
      approvedCommands: [],
      access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
    };
    const sb = { home: join(home, 'h'), scratch: join(home, 's'), tmp: join(home, 't') };
    const pathGrant = { roots: [join(home, 'work')] };
    const none = adapter.guardConfigFor(guard, 'shift', sb, { kind: 'outer', docker: false }, null, {
      dirs: [],
      pathGrant,
    });
    const withG = adapter.guardConfigFor(guard, 'shift', sb, { kind: 'outer', docker: false }, null, {
      dirs: [g],
      pathGrant,
    });
    expect(withG.writeRoots).toEqual([...(none.writeRoots ?? []), ...adapter.spellings(g)]);
    expect(withG.pathGrant?.granted).toEqual(adapter.spellings(g));
    expect(none.pathGrant?.granted).toBeUndefined();
    const plain = adapter.guardConfigFor(guard, 'shift', sb, { kind: 'outer', docker: false }, null);
    expect(plain.writeRoots).toEqual(none.writeRoots);
  });
});
