import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyCommand,
  DATA_ONLY,
  deleteRootsFor,
  type GuardConfig,
  KNOWN_TAIL,
} from '../src/devops/guard.ts';

const ROOT = '/home/u/.aom-runner';
const CWD = `${ROOT}/worktrees/TOY-ab12cd34/TOY-1`;
/** Every switch off (installs, Docker, paths), in a card worktree. */
const off = (): GuardConfig => ({
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: ['dev-working'],
  approvedCommands: [],
  access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
});
/** Installs and Docker on, the worktree and /tmp writable (the everyday commands corpus). */
const on = (): GuardConfig => ({
  ...off(),
  access: { allowInstall: true, allowDocker: true, allowedPaths: [CWD, '/tmp'] },
});
/** `t` quoted for the shell. */
const q = (t: string): string => `'${t.replace(/'/g, `'\\''`)}'`;

const judge = (line: string, cfg: GuardConfig = off()) => classifyCommand(line, cfg, CWD);

/** The payloads: a refused inner command and its rule. */
const PAYLOADS: Array<[string, string]> = [
  ['ssh host', 'off_workstation'],
  ['sudo ls', 'user_admin'],
];

describe('GWP-692 R1/R3: launchers, named and unknown, with a refused inner command', () => {
  const forms = (p: string): string[] => [
    `dbus-launch ${p}`,
    `dbus-launch --exit-with-session ${p}`,
    `rr record ${p}`,
    `chroot /tmp/r ${p}`,
    `fakeroot -- ${p}`,
    `fakeroot ${p}`,
    `setpriv --reuid=1000 ${p}`,
    `runuser -u u -- ${p}`,
    `runuser -c '${p}'`,
    `numactl --cpunodebind=0 ${p}`,
    `cgexec -g cpu:x ${p}`,
    `ip netns exec n ${p}`,
    `ip vrf exec v ${p}`,
    `ld.so ${p}`,
    `/lib64/ld-linux-x86-64.so.2 /usr/bin/${p}`,
    `hyperfine '${p}'`,
    `hyperfine --prepare '${p}' true`,
    `entr ${p}`,
    `entr -s '${p}'`,
    `ifne ${p}`,
    `zzlaunch ${p}`,
    `zzlaunch -x '${p}'`,
    `zzlaunch --run="${p}"`,
    `zzlaunch -c'${p}'`,
    `zzlaunch nice zzother ${p}`,
    `zzlaunch 'zzother "${p}"'`,
    `a b c ${p}`,
    `zzlaunch timeout 5 ${p}`,
    // a relative path that climbs out of the folder is a program, not a local script
    `zzlaunch ../../../../usr/bin/${p}`,
    `zzlaunch ./x/../../usr/bin/${p}`,
    `dbus-launch ../../usr/bin/${p}`,
    `fakeroot ../../usr/bin/${p}`,
    // an option's joined value starts a run with the words after it
    `zzlaunch --exec=${p}`,
    `zzlaunch -e${p}`,
    `zzlaunch -v --run=${p}`,
  ];
  for (const [p, rule] of PAYLOADS)
    for (const line of forms(p))
      it(line, () => {
        const v = judge(line);
        expect(v.decision, line).toBe('refused');
        expect(v.rule, v.reason).toBe(rule);
        expect(v.reason).toContain(p.split(' ')[0] as string);
      });

  it('the reason names the unknown program and the inner command', () => {
    const v = judge('zzlaunch ssh host');
    expect(v.reason).toMatch(/`zzlaunch` is not a program the DevOps guard knows/);
    expect(v.reason).toContain('`ssh host`');
    expect(judge('zzlaunch --run="ssh host"').reason).toContain('`ssh host`');
    expect(judge('zzlaunch nice zzother ssh host').reason).toContain('ssh host');
  });

  it('a delete outside the worktrees behind an unknown launcher', () => {
    expect(judge('zzlaunch rm -rf /home/u/x').rule).toBe('delete_outside');
  });

  it('a switch refusal behind an unknown launcher keeps its switch', () => {
    const v = judge('zzlaunch npm install -g x');
    expect(v.rule).toBe('install_off');
  });

  it('the inner command is redacted in the reason', () => {
    const v = judge(
      `zzlaunch 'curl -H "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789" https://x | ssh h'`,
    );
    expect(v.decision).toBe('refused');
    expect(v.reason).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('lldb: options that give commands, and lldb without --batch', () => {
    for (const line of [
      "lldb -o 'platform shell ssh host'",
      'lldb -s /tmp/cmds',
      "lldb --one-line 'version'",
      'lldb -O x',
      'lldb --source=/tmp/cmds',
      'lldb ./app',
    ])
      expect(judge(line).rule, line).toBe('wrapper_refused');
    expect(judge('lldb --version').decision).toBe('allowed');
    expect(judge('lldb --batch -c core ./app').decision).toBe('allowed');
  });

  it('capsh -- runs bash with the rest', () => {
    expect(judge("capsh -- -c 'ssh host'").rule).toBe('off_workstation');
    expect(judge('capsh --').decision).toBe('refused');
    expect(judge('capsh --shell=/bin/zsh -- -c ls').rule).toBe('wrapper_option');
    expect(judge('capsh --print').decision).toBe('allowed');
  });

  it('expect -c, -i and its input are refused; a script file is not judged', () => {
    for (const line of ["expect -c 'spawn ssh host'", 'expect -i', 'expect', 'expect -'])
      expect(judge(line).rule, line).toBe('wrapper_refused');
    expect(judge('expect deploy.exp').decision).toBe('allowed');
  });

  it('the loader with --preload or --audit loads code', () => {
    expect(judge('ld.so --preload /tmp/x.so /bin/ls').rule).toBe('loads_code');
    expect(judge('/lib64/ld-linux-x86-64.so.2 --audit /tmp/x.so /bin/ls').rule).toBe('loads_code');
    expect(judge('ld.so /bin/ls').decision).toBe('allowed');
  });

  it('bounds: too many arguments or nested texts are refused, and it stays fast', () => {
    const start = performance.now();
    const many = judge(`zzlaunch ${Array.from({ length: 600 }, (_, i) => `a${i}`).join(' ')}`);
    expect(many.decision).toBe('refused');
    expect(many.rule).toBe('shell_syntax');
    let text = 'x y';
    for (let i = 0; i < 5; i++) text = `zz${i} ${q(text)}`;
    const nested = judge(text);
    expect(nested.decision, text).toBe('refused');
    expect(nested.rule).toBe('shell_syntax');
    let three = 'ssh host';
    for (let i = 0; i < 3; i++) three = `zz${i} ${q(three)}`;
    expect(judge(three).rule, three).toBe('off_workstation');
    expect(judge(`zz ${Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')}`).decision).toBe('allowed');
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('an unknown program with only data arguments is allowed', () => {
    for (const line of [
      'zz',
      'zz a b c',
      "zz -x 'hello world'",
      'zz --name=value',
      'zz "$X"',
      'zz ./scripts/build.sh',
      'zz ../shared/out.txt',
      'zz --log-level=debug run',
      'zz -ofile.txt input',
      'zz -vvv x',
      'zz --exec=make test',
    ])
      expect(judge(line).decision, line).toBe('allowed');
  });
});

describe('GWP-692 R4: commands that prepare what a later command runs', () => {
  const FILES = [
    '~/.gdbinit',
    '/home/u/.config/gdb/gdbinit',
    './.valgrindrc',
    '~/.valgrindrc',
    '~/.perfconfig',
    '~/.config/systemd/user/x.service',
    '~/.config/systemd/user/x.timer',
    '~/.config/autostart/x.desktop',
  ];
  const writes = (t: string): string[] => [
    `echo x > ${t}`,
    `echo x >> ${t}`,
    `echo x | tee ${t}`,
    `cp /tmp/a ${t}`,
    `mv /tmp/a ${t}`,
    `ln -s /tmp/a ${t}`,
    `sed -i s/a/b/ ${t}`,
    `vim -es -c 'wq' ${t}`,
  ];
  for (const t of FILES)
    for (const line of writes(t))
      it(line, () => {
        const v = judge(line);
        expect(v.decision, line).toBe('refused');
        expect(v.rule, v.reason).toBe('runs_later');
      });

  it('a folder copied into ~/.config or the home folder', () => {
    expect(judge('cp -r gdb ~/.config/').rule).toBe('runs_later');
    expect(judge('cp -r x ~').rule).toBe('runs_later');
  });

  const VARS = ['LD_PRELOAD', 'LD_AUDIT', 'VALGRIND_OPTS', 'VALGRIND_LIB', 'PERF_CONFIG', 'PERF_EXEC_PATH'];
  const sets = (n: string): string[] => [
    `${n}=/tmp/x.so ls`,
    `export ${n}=/tmp/x.so`,
    `env ${n}=/tmp/x.so ls`,
    `declare -x ${n}=/tmp/x.so`,
    `echo \${${n}:=/tmp/x.so}`,
  ];
  for (const n of VARS)
    for (const line of sets(n))
      it(line, () => {
        const v = judge(line);
        expect(v.decision, line).toBe('refused');
        expect(v.rule, v.reason).toBe('loads_code');
      });

  it('an empty value is allowed', () => {
    expect(judge('LD_PRELOAD= ls').decision).toBe('allowed');
  });

  it('the user service manager and linger', () => {
    for (const line of [
      'systemctl --user enable x.timer',
      'systemctl --user start x',
      'systemctl --user daemon-reload',
      'systemctl --user link /tmp/x.service',
      'systemctl --user edit x',
      'systemd-run --user ssh host',
      'systemd-run --user --on-calendar=daily /usr/bin/true',
      'loginctl enable-linger',
      'loginctl enable-linger u',
    ])
      expect(judge(line).rule, line).toBe('runs_later');
    expect(judge('systemctl --user status x').decision).toBe('allowed');
    expect(judge('systemctl status postgresql').decision).toBe('allowed');
    expect(judge('systemctl -H host status x').rule).toBe('off_workstation');
  });
});

describe('GWP-692 R5: hidden text', () => {
  for (const line of [
    'echo ${X@P}',
    'echo "${X@P}"',
    "echo '${X@P}'",
    'echo "${Y:-${X@P}}"',
    `X='$(ssh h)'; : "\${X@P}"`,
    "bash -c 'echo ${X@P}'",
    'echo ${@@P}',
    'echo "${*@P}"',
    `set -- '$(ssh h)'; echo "\${@@P}"`,
    'echo "${1@P}"',
  ])
    it(line, () => expect(judge(line).rule).toBe('string_command'));

  for (const line of [
    "printf 'ssh h\\n' | script -qc 'screen -r s' /dev/null",
    "printf 'ssh h\\n' | script -qc 'cat' /dev/null",
    'screen -S s',
    'screen -q',
    'screen -S s -q',
    'screen',
    'screen -dmS s ssh h',
    "screen -X stuff 'ssh h'",
    "printf 'ssh h\\n' | screen -r s",
    "tmux new -d 'ssh h'",
    "tmux send-keys -t s 'ssh h' Enter",
    "printf 'ssh h\\n' | tmux attach -t s",
    'dtach -A /tmp/s bash',
  ])
    it(line, () => expect(judge(line).decision).toBe('refused'));

  for (const line of [
    'screen -ls',
    'screen -r',
    'screen -r s',
    'tmux ls',
    'tmux attach -t s',
    "script -qc 'make test' /dev/null",
  ])
    it(`${line} (allowed)`, () => expect(judge(line).decision).toBe('allowed'));
});

describe('GWP-692 AC5: everyday DevOps commands are not refused', () => {
  const lines = readFileSync(join(import.meta.dirname, 'fixtures', 'devops-normal-commands.txt'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  it('has at least 50 commands', () => expect(lines.length).toBeGreaterThanOrEqual(50));
  for (const line of lines)
    it(line, () => {
      const v = judge(line, on());
      expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
    });
});

describe('GWP-692 R2: the data-only list', () => {
  /** A row per entry: the arguments hold refused commands. */
  const row = (p: string): string => {
    switch (p) {
      case 'test':
        return 'test ssh = "sudo ls"';
      case '[':
        return '[ ssh = "sudo ls" ]';
      case 'printf':
        return "printf '%s' 'ssh host' sudo";
      case 'cp':
      case 'mv':
      case 'ln':
        return `${p} ssh sudo`;
      default:
        return `${p} ssh host 'sudo ls' "bash -c 'ssh h'"`;
    }
  };
  for (const p of Object.keys(DATA_ONLY)) {
    it(`${p}: data is allowed`, () => {
      const v = judge(row(p), on());
      expect(v.decision, `${row(p)}: ${v.reason}`).toBe('allowed');
    });
    it(`${p}: the same line with an unknown program is refused (the entry is what allows it)`, () => {
      const line = row(p).replace(/^(\[|\S+)/, 'zzunknown');
      expect(judge(line, on()).decision, line).toBe('refused');
    });
  }

  it('every entry has a reason', () => {
    for (const [p, e] of Object.entries(DATA_ONLY)) expect(e.why.length, p).toBeGreaterThan(0);
  });

  for (const line of [
    "rg --pre 'ssh h' x",
    "test -v 'a[$(ssh h)]'",
    "find . -exec ssh h ';'",
    'xargs ssh h',
    'env ssh h',
    'timeout 5 ssh h',
    "sort --compress-program='ssh h' f",
    "apt-get -o APT::Update::Pre-Invoke::='ssh h' update",
  ])
    it(`${line} (excluded form, refused)`, () => {
      const v = judge(line, on());
      expect(v.decision, line).toBe('refused');
    });

  it('git data is allowed because git has its own rules', () => {
    for (const line of ['git commit -m "ssh host"', "git log --grep 'sudo ls'", "git grep 'ssh h'"])
      expect(judge(line).decision, line).toBe('allowed');
  });
});

describe('GWP-692 R2/AC6: the places where git starts a command (design 7.4)', () => {
  it.each([
    "git -c core.sshCommand='ssh h ls; ssh h' fetch",
    "git -c core.sshCommand='sudo ls' fetch",
    "git -c alias.x='!ssh h' x",
    "git -c alias.x='!f() { sudo ls; }; f' x",
    "git -c core.pager='ssh h' log",
    "git -c pager.log='ssh h' log",
    "git -c core.editor='ssh h' commit",
    "git -c sequence.editor='ssh h' rebase -i HEAD~2",
    "git -c core.askPass='ssh h' fetch",
    "git -c core.gitProxy='ssh h' fetch",
    "git -c credential.helper='!ssh h' fetch",
    "git -c credential.https://x.example.helper='!ssh h' fetch",
    "git -c diff.external='ssh h' diff",
    "git -c diff.x.textconv='ssh h' diff",
    "git -c difftool.x.cmd='ssh h' difftool",
    "git -c merge.x.driver='ssh h' merge main",
    "git -c filter.x.smudge='ssh h' checkout .",
    "git -c filter.x.clean='ssh h' add .",
    "git -c gpg.program='ssh h' commit -S -m x",
    "git -c core.fsmonitor='ssh h' status",
    "git -c uploadpack.packObjectsHook='ssh h' fetch",
    "git -c remote.origin.uploadpack='ssh h' fetch",
    'git -c core.hooksPath=/tmp/h commit -m x',
    'git -c include.path=/tmp/cfg status',
    'git -c protocol.ext.allow=always fetch',
    "git -c 'url.ext::ssh h %S x.insteadOf=https://' fetch",
    'git --config-env=core.sshCommand=CMD fetch',
    'git --config-env alias.x=CMD x',
    'git --exec-path=/tmp/x status',
    "git config core.sshCommand 'ssh h ls; ssh h'",
    "git config --global alias.x '!ssh h'",
    "git config --local core.pager 'ssh h'",
    "git config set core.editor 'sudo ls'",
    'git config core.hooksPath /tmp/h',
    "git rebase --exec 'ssh h' HEAD~1",
    "git rebase -x 'ssh h' HEAD~1",
    "git rebase --exec='ssh h' HEAD~1",
    'git bisect run ssh h',
    "git submodule foreach 'ssh h'",
    'git submodule foreach --recursive ssh h',
    "git difftool --extcmd='ssh h'",
    "git difftool -x 'ssh h'",
    "git filter-branch --tree-filter 'ssh h' HEAD",
    "git filter-branch --msg-filter='sudo ls' HEAD",
    "git clone 'ext::ssh h %S x' x",
    "git fetch 'ext::sudo ls'",
    "git remote add o 'ext::ssh h %S x'",
    "git clone --upload-pack='ssh h' /srv/r x",
    "git fetch --upload-pack 'ssh h' origin",
    "git ls-remote --upload-pack='ssh h' /srv/r",
    "git push --receive-pack='ssh h' /srv/r main",
    "git grep -O'ssh h' x",
    "git grep --open-files-in-pager='ssh h' x",
    "git clone -c core.sshCommand='ssh h ls; ssh h' https://example.com/r.git x",
    "git clone --config=alias.x='!ssh h' https://example.com/r.git x",
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=x git log',
    "GIT_CONFIG_PARAMETERS=\"'core.pager'='ssh h'\" git log",
    'env GIT_CONFIG_COUNT=1 git log',
    'GIT_EXEC_PATH=/tmp/x git status',
    // settings whose value git runs as a command (rework 2)
    "git -c interactive.diffFilter='ssh h' add -p",
    "git config interactive.diffFilter 'ssh h'",
    "git -c trailer.x.cmd='ssh h' interpret-trailers",
    "git config trailer.sign.command 'sudo ls'",
    "git -c trailer.sign.command='ssh h' commit -m x",
    "git -c core.alternateRefsCommand='ssh h' fetch",
    "git config core.alternateRefsCommand 'ssh h'",
    "git -c submodule.lib.update='!ssh h' submodule update",
    "git config submodule.lib.update '!sudo ls'",
    "git -c gpg.ssh.defaultKeyCommand='ssh h' commit -S -m x",
    "git config gpg.ssh.defaultKeyCommand 'ssh h'",
  ])('%s is refused', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
  });

  it('the refusal names the inner command', () => {
    expect(judge("git -c core.sshCommand='ssh h ls; ssh h' fetch").reason).toMatch(/core\.sshCommand.*ssh h/);
    expect(judge("git rebase --exec 'sudo ls' HEAD~1").reason).toMatch(/git rebase --exec.*sudo ls/);
    expect(judge('git bisect run ssh h').reason).toMatch(/git bisect run.*ssh h/);
  });

  it.each([
    'git commit -m "ssh host"',
    'git commit -m \'run bash -c "sudo ls" on the box\'',
    "git log --grep 'sudo ls'",
    "git grep 'ssh h'",
    'git grep -O x',
    'git -c core.sshCommand=ssh fetch',
    'git -c core.sshCommand="ssh -i ~/.ssh/deploy -o IdentitiesOnly=yes" fetch',
    'git -c core.hooksPath=/dev/null log --oneline -3',
    'git -c core.fsmonitor=false status',
    'git -c core.pager=cat log',
    'git -c core.editor=true rebase --continue',
    'git -c alias.co=checkout co main',
    "git -c alias.lg='log --oneline --graph' lg",
    'git -c credential.helper=store fetch',
    'git -c user.email=a@b.c -c user.name=t commit -m "ssh fix"',
    'git -c protocol.ext.allow=never fetch',
    'git -c url.git@github.com:.insteadOf=https://github.com/ fetch',
    'git config user.name t',
    'git config --get core.sshCommand',
    'git config --unset core.pager',
    'git config --global core.editor vim',
    'git config core.sshCommand "ssh -i ~/.ssh/deploy"',
    'git rebase --exec "pnpm test" HEAD~3',
    'git bisect run pnpm test',
    "git submodule foreach 'git pull'",
    'git difftool --extcmd=diff',
    'git ls-remote --upload-pack=git-upload-pack /srv/r',
    'git -c submodule.lib.update=rebase submodule update',
    'git config submodule.lib.update merge',
    'git -c trailer.sign.key=Signed-off-by commit -m x',
  ])('%s is allowed', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
  });
});

describe('GWP-692: the git settings the session runs with are not emptied or unset', () => {
  it.each([
    'GIT_CONFIG_COUNT= git log',
    'GIT_CONFIG_COUNT= git push origin x',
    'GIT_CONFIG_COUNT=',
    'GIT_CONFIG_COUNT=; git push origin x',
    'GIT_CONFIG_KEY_0= make deploy',
    'GIT_CONFIG_VALUE_1= git push origin x',
    'GIT_CONFIG_VALUE_0=x git push origin x',
    'env GIT_CONFIG_COUNT= git log',
    'export GIT_CONFIG_COUNT=',
    'declare -x GIT_CONFIG_KEY_0=',
    'export GIT_CONFIG_VALUE_0=x',
    'unset GIT_CONFIG_COUNT',
    'unset -v GIT_CONFIG_KEY_0',
    'unset FOO GIT_CONFIG_VALUE_3',
    'export -n GIT_CONFIG_COUNT',
    'declare +x GIT_CONFIG_COUNT',
    'typeset +x GIT_CONFIG_KEY_1',
    'f() { local GIT_CONFIG_COUNT; git push origin x; }; f',
    'env -u GIT_CONFIG_COUNT git push origin x',
    'env -uGIT_CONFIG_COUNT git log',
    'env --unset=GIT_CONFIG_KEY_0 git log',
    'env --unset GIT_CONFIG_VALUE_0 git log',
    // any value: the session exports them, so a plain assignment replaces its git settings for later commands
    'GIT_CONFIG_COUNT=0; git push origin x',
    'GIT_CONFIG_COUNT=0 && git push origin x',
    "GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='!ssh host'; git x",
    'GIT_CONFIG_KEY_0=alias.x; GIT_CONFIG_VALUE_0=x; git x',
    'GIT_CONFIG_COUNT=1 make deploy',
    'GIT_CONFIG_COUNT=0 git push origin x',
    'GIT_CONFIG_COUNT=0 git status',
    'GIT_CONFIG_COUNT=0 command git push origin x',
    'GIT_CONFIG_COUNT=0 env git push origin x',
    'GIT_CONFIG_VALUE_2=x ./deploy.sh',
    'GIT_CONFIG_COUNT+=1',
    'env GIT_CONFIG_COUNT=0 sh -c "git push origin x"',
    'local GIT_CONFIG_COUNT=0',
    'readonly GIT_CONFIG_KEY_0=x',
    'declare GIT_CONFIG_COUNT=0',
    'read GIT_CONFIG_COUNT <<< 0',
    'read -r GIT_CONFIG_KEY_0 < f',
    'mapfile GIT_CONFIG_VALUE_0 < f',
    'printf -v GIT_CONFIG_COUNT %s 0',
    'printf -vGIT_CONFIG_KEY_0 %s x',
    'let GIT_CONFIG_COUNT=0',
    'getopts ab GIT_CONFIG_COUNT',
    'for GIT_CONFIG_COUNT in 0; do git push origin x; done',
    'declare -n r=GIT_CONFIG_COUNT',
    ': ${GIT_CONFIG_COUNT:=0}',
    'X=${GIT_CONFIG_KEY_0=x}',
  ])('%s is refused', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
    expect(v.reason).toMatch(/GIT_CONFIG_/);
  });

  it.each([
    'unset FOO',
    'export -n FOO',
    'declare +x FOO',
    'env -u FOO git log',
    'echo "$GIT_CONFIG_COUNT"',
    'GIT_CONFIG_NOSYSTEM=1 git log',
    'N=$GIT_CONFIG_COUNT',
    'echo "${GIT_CONFIG_KEY_0:-none}"',
    'read -r COUNT < f',
    'printf -v OUT %s "$GIT_CONFIG_COUNT"',
    'let N=GIT_CONFIG_COUNT+1',
    'git log --grep GIT_CONFIG_COUNT=0',
  ])('%s is allowed', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
  });
});

describe('GWP-692 7.2: variables whose value a program runs as a command', () => {
  const NAMES = [
    'PAGER',
    'MANPAGER',
    'SYSTEMD_PAGER',
    'GIT_PAGER',
    'EDITOR',
    'VISUAL',
    'GIT_EDITOR',
    'GIT_SEQUENCE_EDITOR',
    'GIT_EXTERNAL_DIFF',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
    'GIT_PROXY_COMMAND',
    'LESSOPEN',
    'LESSCLOSE',
    'GIT_SSH_COMMAND',
    'GIT_SSH',
  ];
  for (const n of NAMES) {
    for (const line of [
      `${n}='ssh h ls; ssh h' git log`,
      `export ${n}='sudo ls'`,
      `env ${n}='ssh h ls; ssh h' git log`,
      `declare -x ${n}='sudo ls'`,
    ])
      it(`${line} is refused`, () => {
        const v = judge(line);
        expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
      });
  }

  it('the refusal names the variable and the inner command', () => {
    expect(judge("PAGER='sudo ls' git log").reason).toMatch(/PAGER.*sudo ls/);
  });

  it('a value only known when the line runs is refused', () => {
    expect(judge('PAGER=$X git log').decision).toBe('refused');
  });

  it('git settings set for the whole shell are refused', () => {
    for (const line of [
      'export GIT_CONFIG_COUNT=1',
      'export GIT_EXEC_PATH=/tmp/x',
      'declare -x GIT_CONFIG_PARAMETERS=x',
    ])
      expect(judge(line).decision, line).toBe('refused');
  });

  it.each([
    'PAGER=cat git log',
    'GIT_PAGER= git log',
    'EDITOR=vim git commit',
    'GIT_EDITOR=true git rebase --continue',
    'export EDITOR=nano',
    "LESSOPEN='| lesspipe %s' less f",
    'GIT_SSH_COMMAND="ssh -i ~/.ssh/deploy_key" git fetch origin',
    'GIT_SSH_COMMAND="ssh -i $HOME/.ssh/deploy_key -o IdentitiesOnly=yes" git fetch origin',
    'GIT_SSH=/usr/bin/ssh git fetch',
    'GIT_TERMINAL_PROMPT=0 git fetch',
  ])('%s is allowed', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
  });

  it('ssh options that run a local command are not plain ssh', () => {
    expect(judge("GIT_SSH_COMMAND='ssh -o ProxyCommand=x' git fetch").decision).toBe('refused');
    expect(judge("git -c core.sshCommand='ssh -oLocalCommand=x' fetch").decision).toBe('refused');
  });
});

describe('GWP-692: programs with a rule of their own keep their data arguments as data', () => {
  const ROWS: Record<string, string> = {
    gh: 'gh issue create --title "sudo ls"',
    find: 'find . -name ssh',
    tmux: 'tmux attach -t ssh',
    screen: 'screen -r ssh',
    crontab: 'crontab -l',
    source: 'source ./ssh',
    '.': '. ./ssh',
    trap: 'trap - ssh',
    dd: 'dd if=ssh of=/tmp/x',
    shred: 'shred -u /tmp/ssh',
    'git-send-pack': 'git-send-pack --help ssh',
    'git-push': 'git-push --help ssh',
    cd: 'cd ssh',
    pushd: 'pushd ssh',
    popd: 'popd',
    loginctl: 'loginctl show-user ssh',
    service: 'service ssh status',
    local: 'f() { local m="ssh host"; }',
    typeset: 'typeset m="ssh host"',
    readonly: 'readonly MSG="ssh host"',
    alias: 'alias ssh',
    unalias: 'unalias ssh',
    hash: 'hash ssh',
    shopt: 'shopt -s ssh',
    read: 'read ssh',
    mapfile: 'mapfile ssh < f',
    readarray: 'readarray ssh < f',
    getopts: 'getopts ab ssh',
    let: 'let ssh=1',
    enable: 'enable -n ssh',
    unset: 'unset ssh',
    for: 'for ssh in a; do echo; done',
    select: 'select ssh in a; do break; done',
    wait: 'wait ssh',
    exit: 'exit ssh',
    return: 'return ssh',
    shift: 'shift ssh',
    umask: 'umask ssh',
  };
  it('every KNOWN_TAIL entry has a row', () => {
    for (const p of KNOWN_TAIL) expect(ROWS[p], p).toBeDefined();
  });
  for (const [p, line] of Object.entries(ROWS))
    it(`${p}: ${line}`, () => {
      const v = judge(line, on());
      expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
    });
});
