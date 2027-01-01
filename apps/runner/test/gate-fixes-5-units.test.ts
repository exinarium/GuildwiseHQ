import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeDevopsBox, probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import {
  GRANT_MAX_MISSING,
  type GrantContext,
  grantPrecheck,
  openGrantFolder,
} from '../src/box/folder-check.ts';
import {
  APPROVAL_LIFTS,
  classifyCommand,
  type GuardConfig,
  grantFolder,
  PATH_GRANT_DENY_REL,
  pathGrantRefusal,
} from '../src/devops/guard.ts';
import { harnessBwrapArgs } from '../src/sandbox/harness-sandbox.ts';
import { tmp } from './helpers.ts';

/** gate-fixes-5 (F1): the pure parts: the read-only root, the probes, the guard's grant rules and the grant folder check. */

// ---------------------------------------------------------------- box root and probes

const argvInput = (devopsBox: boolean) => {
  const d = tmp('aom-gf5-argv-');
  for (const x of ['home', 'tmp']) mkdirSync(join(d, x));
  return {
    cwd: d,
    readOnlyCwd: false,
    home: join(d, 'home'),
    scratch: d,
    tmp: join(d, 'tmp'),
    writable: [],
    readonly: [],
    readDirs: [],
    gitDirs: [],
    mayCommit: false,
    proxySocket: join(d, 'p.sock'),
    bridgePort: 3128,
    hiddenFromShell: [],
    ...(devopsBox ? { devopsBox: true, fdBinds: [{ fdIndex: 3, real: join(d, 'g'), writable: true }] } : {}),
  };
};

describe('gate-fixes-5: the read-only box root', () => {
  it('every box ends its argv with --remount-ro / (after the fd binds), DevOps or not', () => {
    const a = harnessBwrapArgs(argvInput(true));
    expect(a.slice(-2)).toEqual(['--remount-ro', '/']);
    expect(a.indexOf('--bind-fd')).toBeLessThan(a.indexOf('--remount-ro'));
    const b = harnessBwrapArgs(argvInput(false));
    expect(b.slice(-2)).toEqual(['--remount-ro', '/']);
    expect(b.filter((x) => x === '--remount-ro')).toHaveLength(1);
  });

  it('S5: probeBwrap needs --remount-ro in --help', () => {
    const run = (help: string) => (args: string[]) =>
      args[0] === '--version' ? { status: 0, stdout: 'bubblewrap 0.11.1' } : { status: 0, stdout: help };
    expect(probeBwrap('bwrap', run('--bind-fd --disable-userns --remount-ro')).ok).toBe(true);
    const old = probeBwrap('bwrap', run('--bind-fd --disable-userns'));
    expect(old.ok).toBe(false);
    expect(old.reason).toContain('--remount-ro');
  });

  it('S5: probeDevopsBox runs the DevOps argv with the remount and no nested bubblewrap; a writable / fails it', () => {
    let seen: string[] = [];
    const ok = probeDevopsBox('linux', Date.now, (args) => {
      seen = args;
      return { status: 0, stderr: '' };
    });
    expect(ok.ok).toBe(true);
    const dash = seen.indexOf('--');
    expect(seen.slice(dash - 2, dash)).toEqual(['--remount-ro', '/']);
    expect(seen.slice(dash + 1).join(' ')).toContain('! touch /x');
    expect(seen.slice(dash + 1).join(' ')).not.toContain('bwrap');
    const bad = probeDevopsBox('linux', Date.now, () => ({ status: 1, stderr: 'x' }));
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain('read-only root');
    expect(probeDevopsBox('darwin').ok).toBe(false);
  });

  it.skipIf(process.platform !== 'linux' || !probeBwrap().ok)(
    'S5: probeDevopsBox passes with the real bubblewrap, and probeHarnessSandbox is unchanged',
    () => {
      expect(probeDevopsBox('linux').ok).toBe(true);
      expect(probeHarnessSandbox('linux').ok).toBe(true);
    },
  );
});

// ---------------------------------------------------------------- guard

describe('gate-fixes-5: grantFolder and pathGrantRefusal', () => {
  it('grantFolder: the target for mkdir, else its folder (the F1b dirname bug)', () => {
    expect(grantFolder('/home/u/qa-extra', true)).toBe('/home/u/qa-extra');
    expect(grantFolder('/home/u/qa-extra/note.txt', false)).toBe('/home/u/qa-extra');
  });

  const o = {
    home: '/home/u',
    policyRoot: '/home/u/.config/aom-runner',
    worktrees: '/home/u/.aom-runner/worktrees',
    runnerRoot: '/home/u/.aom-runner',
    extraDeny: ['/opt/node', '/opt/runner'],
  };
  it.each([
    ['/home/u', true],
    ['/', true],
    ['/home/u/.ssh/x', true],
    ['/home/u/.config', true],
    ['/home/u/.config/systemd/user', true],
    ['/home/u/.gitconfig', true],
    ['/home/u/.local', true],
    ['/home/u/.local/share/guildwise/toolchains/devops/jq/1.7', true],
    ['/home/u/.local/bin', true],
    ['/home/u/bin', true],
    ['/home/u/.cargo/bin', true],
    ['/home/u/go/bin', true],
    ['/home/u/.nvm/x', true],
    ['/home/u/.aom-runner/keys', true],
    ['/home/u/.bash_aliases', true],
    ['/home/u/.bash_logout', true],
    ['/opt/node/lib', true],
    ['/opt', true],
    ['/opt/runner', true],
    ['/home/u/qa-extra', false],
    ['/home/u/work/p1w', false],
    ['/home/u/.cargo', true],
    ['/home/u/go', true],
    ['/srv/app', false],
  ])('%s refused: %s', (dir, refused) => {
    expect(pathGrantRefusal(dir, o) !== null).toBe(refused);
  });

  it('the list covers the decision (req 3, S7)', () => {
    for (const e of ['.config', '.gitconfig', '.local/share', '.local/bin', 'bin', '.cargo/bin'])
      expect(PATH_GRANT_DENY_REL).toContain(e);
  });
});

const guardCfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  sessionRef: 's',
  kind: 'shift',
  deleteRoots: [],
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  policyRoot: '/home/u/.config/aom-runner',
  cardWorktreesRoot: '/home/u/.aom-runner/worktrees',
  access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
  writeRoots: ['/home/u/.aom-runner/agents/a/scratch', '/tmp'],
  pathGrant: { roots: ['/home/u/work', '/home/u/qa-extra'], boxHome: '/box/home', deny: [] },
  ...over,
});
const CWD = '/home/u/.aom-runner/agents/a/scratch';

describe('gate-fixes-5 (B1): the guard rules of the outer box', () => {
  it('a write spelled with ~ or $HOME is path_spelling FIRST, even where it is writable, in an Always folder or the tool folder', () => {
    const tc = '/home/u/.local/share/guildwise/toolchains';
    const cfg = guardCfg({
      writeRoots: ['/tmp', '/home/u/work/always'],
      toolchainWrite: { roots: [tc], dirs: [`${tc}/devops`], pinned: [] },
    });
    for (const cmd of [
      'mkdir -p ~/qa-extra && printf qa > ~/qa-extra/note.txt',
      'printf two > ~/work/always/two.txt',
      'mkdir -p ~/.local/share/guildwise/toolchains/devops/jq/1.7',
      'echo x > $HOME/work/always/x',
      'echo x > ${HOME}/work/always/x',
      'cd ~/work/always && printf x > note.txt',
    ]) {
      const v = classifyCommand(cmd, cfg, CWD);
      expect(v.rule, cmd).toBe('path_spelling');
      expect(v.decision).toBe('refused');
      expect(v.reason).toContain('/box/home');
      expect(v.target).toBeUndefined();
    }
    expect(classifyCommand('printf x > ~/qa-extra/n', cfg, CWD).reason).toContain('/home/u/qa-extra/n');
    // approved does not lift it (not a switch rule)
    const approved = 'mkdir -p ~/qa-extra && printf qa > ~/qa-extra/note.txt';
    expect(classifyCommand(approved, guardCfg({ approvedCommands: [approved] }), CWD).rule).toBe(
      'path_spelling',
    );
    // without pathGrant (no outer box) `~` is the real home, as before
    expect(classifyCommand('printf x > ~/qa-extra/n', guardCfg({ pathGrant: undefined }), CWD).rule).toBe(
      'paths',
    );
    // the full path in the box home is fine (its own folder)
    expect(classifyCommand('printf x > /tmp/x', cfg, CWD).decision).toBe('allowed');
  });

  it('Rework 1: after a bare cd, cd -, cd ~, popd or a cd the guard cannot resolve, a relative write is path_spelling with the full-path message', () => {
    const cfg = guardCfg({ writeRoots: ['/tmp', '/home/u/work/always'] });
    for (const cmd of [
      'cd && printf x > note.txt',
      'cd; printf x > note.txt',
      'cd - && printf x > note.txt',
      'cd ~ && printf x > note.txt',
      'cd -- ~ && printf x > note.txt',
      'pushd ~ && mkdir sub',
      'cd /home/u/work/always && popd && printf x > n.txt',
      'cd ~/work && cd always && printf x > n.txt',
    ]) {
      const v = classifyCommand(cmd, cfg, CWD);
      expect(v.rule, cmd).toBe('path_spelling');
      expect(v.reason, cmd).toContain('Write the full path from /');
      expect(v.reason, cmd).toContain('/box/home');
    }
    // a full path after it is judged as usual; a cd to a full path makes relative writes known again
    expect(classifyCommand('cd && printf x > /home/u/work/always/n', cfg, CWD).decision).toBe('allowed');
    expect(classifyCommand('cd ~ && cd /home/u/work/always && printf x > n.txt', cfg, CWD).decision).toBe(
      'allowed',
    );
    expect(classifyCommand('cd && cat x > /dev/null', cfg, CWD).decision).toBe('allowed');
    // Rework 2: a variable that holds ~ or $HOME is the same, as is a cd into one
    for (const cmd of [
      'D=~/x; mkdir -p "$D"',
      'D=$HOME/x && printf x > $D/f',
      'export D=${HOME}/x; touch ${D}/f',
      'D=~/x; cd "$D" && printf x > f',
      'D=~/x; E=$D/y; mkdir -p $E',
    ]) {
      const v = classifyCommand(cmd, cfg, CWD);
      expect(v.rule, cmd).toBe('path_spelling');
      expect(v.reason, cmd).toContain('Write the full path from /');
    }
    // Rework 2: a cd the guard cannot resolve that cannot be the box home keeps working (5R's download in a temp folder)
    for (const cmd of [
      'cd "$(mktemp -d)" && curl -L -o tool.tgz https://example.com/t && tar -xzf tool.tgz && touch a',
      'T=$(mktemp -d); cd "$T" && printf x > f',
      'cd "$SOMEWHERE" && printf x > note.txt',
      'D=/home/u/work/always; mkdir -p "$D"',
    ])
      expect(classifyCommand(cmd, cfg, CWD).rule, cmd).not.toBe('path_spelling');
    // a variable re-set to a full path is no longer home-ish
    expect(classifyCommand('D=~/x; D=/home/u/work/always; mkdir -p "$D"', cfg, CWD).rule).not.toBe(
      'path_spelling',
    );
    // outside the outer box (no pathGrant) nothing changes
    expect(
      classifyCommand('cd && printf x > note.txt', guardCfg({ pathGrant: undefined }), CWD).rule,
    ).not.toBe('path_spelling');
  });

  it('a grant folder under a ceiling root is askable `paths` (mkdir: the folder itself, targetIsDir)', () => {
    const v = classifyCommand('mkdir -p /home/u/work/qa-extra', guardCfg(), CWD);
    expect(v).toMatchObject({ rule: 'paths', target: '/home/u/work/qa-extra', targetIsDir: true });
    const w = classifyCommand('printf x > /home/u/work/qa-extra/n.txt', guardCfg(), CWD);
    expect(w).toMatchObject({ rule: 'paths', target: '/home/u/work/qa-extra/n.txt' });
    expect(w.targetIsDir).toBeUndefined();
    // approved: passes
    const cmd = 'mkdir -p /home/u/work/qa-extra && printf qa > /home/u/work/qa-extra/note.txt';
    expect(classifyCommand(cmd, guardCfg({ approvedCommands: [cmd] }), CWD).decision).toBe('allowed');
  });

  it('a denied, unavailable or beyond-ceiling grant folder is refused by a rule no approval lifts', () => {
    const denied = 'mkdir -p /home/u/.config/systemd/user';
    const d = classifyCommand(
      denied,
      guardCfg({ approvedCommands: [denied], pathGrant: { roots: ['/home/u/.config/systemd'] } }),
      CWD,
    );
    expect(d.rule).toBe('path_denied');
    expect(d.reason).toContain('Do not ask');
    const u = classifyCommand(
      'printf x > /home/u/work/x',
      guardCfg({
        pathGrant: { roots: [], unavailable: 'writing outside the box is not available on macOS yet' },
      }),
      CWD,
    );
    expect(u.rule).toBe('path_unavailable');
    expect(u.reason).toContain('macOS');
    const b = classifyCommand('printf x > /home/u/elsewhere/x', guardCfg(), CWD);
    expect(b).toMatchObject({ rule: 'path_beyond_limit', target: '/home/u/elsewhere/x' });
    expect(b.reason).toContain('The most DevOps may get');
    for (const r of ['path_spelling', 'path_denied', 'path_unavailable', 'path_beyond_limit'])
      expect(APPROVAL_LIFTS.has(r)).toBe(false);
  });

  it('in the outer box an Always folder counts only once opened (in writeRoots), not from allowedPaths alone', () => {
    const cfg = guardCfg({
      access: { allowInstall: false, allowDocker: false, allowedPaths: ['/home/u/work/a'] },
    });
    expect(classifyCommand('printf x > /home/u/work/a/x', cfg, CWD).rule).toBe('paths');
    const opened = guardCfg({ writeRoots: ['/tmp', '/home/u/work/a'] });
    expect(classifyCommand('printf x > /home/u/work/a/x', opened, CWD).decision).toBe('allowed');
  });
});

// ---------------------------------------------------------------- grant folder check

function grantHome() {
  const home = realpathSync(tmp('aom-gf5-g-'));
  chmodSync(home, 0o755);
  const root = join(home, 'work');
  mkdirSync(root, { mode: 0o755 });
  chmodSync(root, 0o755);
  const ctx: GrantContext = {
    roots: [root],
    nl: {
      home,
      policyRoot: join(home, '.config', 'aom-runner'),
      worktrees: join(home, '.aom-runner', 'worktrees'),
      runnerRoot: join(home, '.aom-runner'),
    },
    avoid: [join(home, '.aom-runner', 'agents'), join(home, 'work', 'clone-ro')],
  };
  return { home, root, ctx };
}

describe('gate-fixes-5 (S1, S3, S4): grantPrecheck and openGrantFolder', () => {
  it('a folder under the root passes; missing folders are made one by one, 0700, and the fd is the real folder', () => {
    const { root, ctx } = grantHome();
    const g = join(root, 'a', 'b');
    expect(grantPrecheck(g, ctx)).toBeNull();
    expect(existsSync(g)).toBe(false); // pure
    const r = openGrantFolder(g, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.folder.real).toBe(g);
      expect(r.created).toEqual([join(root, 'a'), g]);
      r.folder.close();
    }
  });

  it.each([
    ['outside every root', (h: string) => join(h, 'elsewhere')],
    [
      'more than 8 new folders',
      (h: string) => join(h, 'work', ...Array.from({ length: GRANT_MAX_MISSING + 1 }, (_, i) => `d${i}`)),
    ],
    ['a .git component', (h: string) => join(h, 'work', 'r', '.git', 'hooks')],
    ['overlaps a folder the box shows', (h: string) => join(h, 'work', 'clone-ro', 'x')],
    ['contains a folder the box shows', (h: string) => join(h, 'work')],
  ])('refused: %s', (_name, gOf) => {
    const { home, ctx } = grantHome();
    expect(grantPrecheck(gOf(home), ctx)).not.toBeNull();
    expect(openGrantFolder(gOf(home), ctx).ok).toBe(false);
  });

  it('refused: a link component, a group-writable component, inside a work tree, holding a clone', () => {
    const { home, root, ctx } = grantHome();
    mkdirSync(join(home, 'private'), { mode: 0o700 });
    symlinkSync(join(home, 'private'), join(root, 'link'));
    expect(grantPrecheck(join(root, 'link', 'x'), ctx)).toMatch(/leads out of|not a real folder/);
    mkdirSync(join(root, 'gw'));
    chmodSync(join(root, 'gw'), 0o775);
    expect(grantPrecheck(join(root, 'gw', 'x'), ctx)).toContain('writable by others');
    mkdirSync(join(root, 'repo', 'sub'), { recursive: true, mode: 0o755 });
    chmodSync(join(root, 'repo'), 0o755);
    chmodSync(join(root, 'repo', 'sub'), 0o755);
    mkdirSync(join(root, 'repo', '.git'));
    expect(grantPrecheck(join(root, 'repo', 'sub'), ctx)).toContain('git work tree');
    mkdirSync(join(root, 'holder', 'inner', '.git'), { recursive: true });
    chmodSync(join(root, 'holder'), 0o755);
    chmodSync(join(root, 'holder', 'inner'), 0o755);
    expect(grantPrecheck(join(root, 'holder'), ctx)).toContain('git clone');
  });

  it('S3: an fd that is not an own, private folder is closed and refused (fstat hook)', () => {
    const { root, ctx } = grantHome();
    const r = openGrantFolder(join(root, 'f'), ctx, {
      fstat: () => ({ isDirectory: () => true, uid: 1, mode: 0o40700 }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('another account');
    const w = openGrantFolder(join(root, 'f2'), ctx, {
      fstat: () => ({ isDirectory: () => true, uid: process.geteuid?.() ?? 0, mode: 0o40777 }),
    });
    expect(w.ok).toBe(false);
  });

  it('S3: a folder made meanwhile (EEXIST) is checked again: a private one passes, a link is refused', () => {
    const { home, root, ctx } = grantHome();
    const ok = openGrantFolder(join(root, 'race'), ctx, {
      beforeMkdir: (p) => mkdirSync(p, { mode: 0o700 }),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) ok.folder.close();
    mkdirSync(join(home, 'private2'), { mode: 0o700 });
    const bad = openGrantFolder(join(root, 'race2'), ctx, {
      beforeMkdir: (p) => symlinkSync(join(home, 'private2'), p),
    });
    expect(bad.ok).toBe(false);
  });

  it('B2: with the home behind a link, a ceiling root in ~/.config and a toolchain folder by its real path are refused in both spellings', () => {
    const base = realpathSync(tmp('aom-gf5-b2-'));
    const realHome = join(base, 'var', 'home', 'u');
    mkdirSync(join(realHome, '.config', 'systemd'), { recursive: true });
    mkdirSync(join(base, 'home'));
    const linkHome = join(base, 'home', 'u');
    symlinkSync(realHome, linkHome);
    const nl = {
      home: linkHome,
      policyRoot: join(linkHome, '.config', 'aom-runner'),
      worktrees: join(linkHome, '.aom-runner', 'worktrees'),
      runnerRoot: join(linkHome, '.aom-runner'),
    };
    for (const root of [join(linkHome, '.config', 'systemd'), join(realHome, '.config', 'systemd')])
      for (const g of [
        join(linkHome, '.config', 'systemd', 'user'),
        join(realHome, '.config', 'systemd', 'user'),
      ])
        expect(grantPrecheck(g, { roots: [root], nl, avoid: [] }), `${root} ${g}`).toContain('never opened');
    // a toolchain read folder reached through a link: a grant at its real path overlaps it
    const other = join(base, 'other');
    const tcReal = join(other, 'tools-real');
    mkdirSync(join(realHome, 'work'), { recursive: true });
    mkdirSync(tcReal, { recursive: true });
    const tcLink = join(realHome, 'work', 'tc');
    symlinkSync(tcReal, tcLink);
    for (const d of [
      join(base, 'var'),
      join(base, 'var', 'home'),
      realHome,
      join(realHome, 'work'),
      other,
      tcReal,
    ])
      chmodSync(d, 0o755);
    // without the avoid entry it would pass: the overlap is what refuses it
    expect(grantPrecheck(join(tcReal, 'x'), { roots: [other], nl, avoid: [] })).toBeNull();
    expect(grantPrecheck(join(tcReal, 'x'), { roots: [other], nl, avoid: [tcLink] })).toMatch(/overlaps/);
  });
});

describe('gate-fixes-5 PREREVIEW 4: a grant folder spelled by its real path under a root given through a link', () => {
  it('opens when the real spelling has no link; refused when a component of that spelling is a link', () => {
    const base = realpathSync(tmp('aom-gf5-p4-'));
    const real = join(base, 'real');
    mkdirSync(real, { mode: 0o755 });
    chmodSync(real, 0o755);
    const link = join(base, 'link');
    symlinkSync(real, link);
    const ctx: GrantContext = {
      roots: [link],
      nl: {
        home: join(base, 'h'),
        policyRoot: join(base, 'p'),
        worktrees: join(base, 'w'),
        runnerRoot: join(base, 'r'),
      },
      avoid: [],
    };
    const ok = openGrantFolder(join(real, 'g'), ctx);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.folder.real).toBe(join(real, 'g'));
      ok.folder.close();
    }
    // the same folder named through the root's link spelling also opens, at its real location
    const viaLink = openGrantFolder(join(link, 'g2'), ctx);
    expect(viaLink.ok).toBe(true);
    if (viaLink.ok) {
      expect(viaLink.folder.real).toBe(join(real, 'g2'));
      viaLink.folder.close();
    }
    // a link inside the real spelling (to a folder outside the root) is refused, not followed
    mkdirSync(join(base, 'outside'), { mode: 0o700 });
    symlinkSync(join(base, 'outside'), join(real, 'hop'));
    expect(openGrantFolder(join(real, 'hop', 'g3'), ctx).ok).toBe(false);
    expect(openGrantFolder(join(real, 'hop'), ctx).ok).toBe(false);
  });
});

describe('gate-fixes-5: checkFolder with allowMissing (the ceiling check of an Always folder not made yet)', () => {
  it('a missing folder under a root passes only with allowMissing; the never-list applies to the full path', async () => {
    const { checkFolder } = await import('../src/box/folder-check.ts');
    const { home, root, ctx } = grantHome();
    expect(checkFolder(join(root, 'new', 'x'), [root], ctx.nl).ok).toBe(false);
    expect(checkFolder(join(root, 'new', 'x'), [root], ctx.nl, { allowMissing: true }).ok).toBe(true);
    expect(checkFolder(join(home, 'elsewhere', 'x'), [root], ctx.nl, { allowMissing: true }).ok).toBe(false);
    // a root that holds a credential store: the full joined path is on the never-list
    expect(checkFolder(join(home, '.ssh', 'new'), [home], ctx.nl, { allowMissing: true }).ok).toBe(false);
  });
});
