import { chmodSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type GrantContext, grantPrecheck } from '../src/box/folder-check.ts';
import { classifyCommand, type GuardConfig, gitCloneShape, writeTargetsOf } from '../src/devops/guard.ts';
import { makeRepo, sh, tmp } from './helpers.ts';

/**
 * card 22 (T22c, 22-2, 22-2a): a DevOps clone asks for the exact new folder per repository. Only
 * `git clone [-q] [--depth N] [-b name] [--single-branch] [--filter=blob:none] [--] <url> <dir>` gets a target (and so
 * a grant); any other clone into, or as, a grant folder (or to an unknown place) is `path_denied`.
 */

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
const URL = 'https://github.com/acme/guildwise-cloud.git';
const NEW = '/home/u/work/guildwise-cloud';

describe('the exact clone shape gets its new folder as the target', () => {
  it.each([
    `git clone ${URL} ${NEW}`,
    `git clone -q --depth 1 -b main --single-branch --filter=blob:none -- ${URL} ${NEW}`,
    `git clone --quiet --branch release/1.10 git@github.com:acme/guildwise-cloud.git ${NEW}`,
    `git clone --depth=5 ssh://git@github.com/acme/guildwise-cloud.git ${NEW}`,
  ])('%s', (cmd) => {
    const v = classifyCommand(cmd, cfg(), CWD);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('paths');
    expect(v.target).toBe(NEW);
    expect(v.targetIsDir).toBe(true);
    expect(v.reason).toContain('aom devops-approval --switch paths');
  });

  it('the folder already opened for the shift: the clone runs', () => {
    expect(classifyCommand(`git clone ${URL} ${F}`, cfg(), CWD).decision).toBe('allowed');
  });

  it('writeTargetsOf: the exact shape names its folder; any other clone is opaque', () => {
    expect(writeTargetsOf(`git clone --depth 1 ${URL} ${NEW}`, cfg(), CWD)).toEqual({
      targets: [NEW],
      opaque: false,
    });
    expect(writeTargetsOf(`git clone --bare ${URL} ${NEW}`, cfg(), CWD).opaque).toBe(true);
    expect(writeTargetsOf(`git -C /tmp clone ${URL} x`, cfg(), CWD).opaque).toBe(true);
  });
});

describe('every other clone into or as a grant folder is path_denied (no grant)', () => {
  it.each([
    ['-c', `git clone -c core.hooksPath=/tmp/h ${URL} ${F}/x`],
    ['--config', `git clone --config core.fsmonitor=/tmp/m ${URL} ${F}/x`],
    ['--template', `git clone --template=/tmp/t ${URL} ${F}/x`],
    ['--separate-git-dir', `git clone --separate-git-dir=/tmp/g ${URL} ${F}/x`],
    ['--reference', `git clone --reference /tmp/r ${URL} ${F}/x`],
    ['--shared', `git clone --shared /tmp/r ${F}/x`],
    ['-u', `git clone -u /tmp/up ${URL} ${F}/x`],
    ['--bare', `git clone --bare ${URL} ${F}/x`],
    ['--mirror', `git clone --mirror ${URL} ${F}/x`],
    ['--recurse-submodules', `git clone --recurse-submodules ${URL} ${F}/x`],
    ['-C before clone', `git -C ${F} clone ${URL} x`],
    ['-c before clone', `git -c protocol.ext.allow=always clone ${URL} ${F}/x`],
    [
      'a GIT_CONFIG_COUNT= prefix',
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath git clone ${URL} ${F}/x`,
    ],
    ['a wrapper', `env git clone ${URL} ${F}/x`],
    ['no <dir>', `cd ${F} && git clone ${URL}`],
    ['an ext:: url', `git clone 'ext::sh -c touch% /tmp/p' ${F}/x`],
    ['a file url', `git clone file:///tmp/r ${F}/x`],
    ['-b with a leading dash', `git clone -b -x ${URL} ${F}/x`],
    ['-b that is not a safe ref', `git clone -b 'a..b' ${URL} ${F}/x`],
    ['--depth that is not digits', `git clone --depth 1x ${URL} ${F}/x`],
    ['as the grant folder itself', `git clone --bare ${URL} ${F}`],
    ['a new folder outside any grant', `git clone --mirror ${URL} ${NEW}`],
    // pre-review 1: options after the folder, --template in every position, `=`-joined and split forms
    ['--template= with --depth 1 after the folder', `git clone --template=/tmp/t ${URL} ${F}/x --depth 1`],
    ['--template= with -b main after the folder', `git clone --template=/tmp/t ${URL} ${F}/x -b main`],
    ['-c before the url with --depth 1 last', `git clone -c core.hooksPath=/tmp/h ${URL} ${F}/x --depth 1`],
    ['--template split, before the url', `git clone --template /tmp/t ${URL} ${F}/x`],
    ['--template between url and folder', `git clone ${URL} --template=/tmp/t ${F}/x`],
    ['--template split after the folder', `git clone ${URL} ${F}/x --template /tmp/t`],
    ['--template after --depth', `git clone --depth 1 --template=/tmp/t ${URL} ${F}/x`],
    ['an allowed option after the folder', `git clone ${URL} ${F}/x --depth 1`],
    ['-b after the folder', `git clone ${URL} ${F}/x -b main`],
    ['--depth= after the folder', `git clone ${URL} ${F}/x --depth=1`],
    ['--config= joined', `git clone --config=core.fsmonitor=/tmp/m ${URL} ${F}/x`],
    ['a third positional', `git clone ${URL} ${F}/x extra`],
    ['an option after --', `git clone -- ${URL} ${F}/x --depth 1`],
    ['another shape into the box scratch space', `git clone --bare ${URL} /tmp/mirror.git`],
  ])('%s', (_what, cmd) => {
    const v = classifyCommand(cmd, cfg(), CWD);
    expect(v.decision, cmd).toBe('refused');
    expect(v.rule, cmd).toBe('path_denied');
    expect(v.target, cmd).toBeUndefined();
    expect(v.reason).toContain(
      'only `git clone [--depth N] [-b name] <url> /full/path/<new folder>` can get a folder',
    );
  });

  it('gitCloneShape: null for anything that is not a clone', () => {
    expect(gitCloneShape(['git', 'status'])).toBeNull();
    expect(gitCloneShape(['git', 'commit', '-m', 'clone'])).toBeNull();
    expect(gitCloneShape(['ls', 'clone'])).toBeNull();
    expect(gitCloneShape(['git', 'clone', URL, NEW])).toEqual({ exact: true, dir: NEW });
  });
});

describe('pin: grantPrecheck and a per-repo folder beside a clone', () => {
  it('passes <p>/guildwise-cloud beside an existing clone and refuses <p>', () => {
    const home = realpathSync(tmp('aom-c22-g-'));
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
      avoid: [join(home, '.aom-runner', 'agents')],
    };
    const p = join(root, 'guildwise');
    mkdirSync(p, { mode: 0o755 });
    chmodSync(p, 0o755);
    const core = makeRepo();
    sh(p, 'git', ['clone', '-q', core.origin, join(p, 'GuildwiseHQ')]);
    expect(grantPrecheck(join(p, 'guildwise-cloud'), ctx)).toBeNull();
    expect(grantPrecheck(p, ctx)).toMatch(/holds a git clone/);
  });
});
