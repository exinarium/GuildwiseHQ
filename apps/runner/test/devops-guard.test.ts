import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyCommand,
  deleteRootsFor,
  type GuardConfig,
  loadGuardConfig,
  parseShellLine,
  redactCommand,
  runGuardHook,
  scanVerdict,
  splitSegments,
  substitutions,
  writeTargetsOf,
} from '../src/devops/guard.ts';
import { tmp } from './helpers.ts';

const ROOT = '/home/u/.aom-runner';
const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: ['dev-working'],
  approvedCommands: [],
  ...over,
});
const CWD = `${ROOT}/worktrees/TOY-ab12cd34/TOY-1`;

type Row = [string, string, 'allowed' | 'refused', string?];
const rows: Row[] = [
  // ---- allowed: everyday DevOps work
  ['docker ps', 'plain docker', 'allowed'],
  ['docker compose up -d', 'compose', 'allowed'],
  ['docker -H unix:///var/run/docker.sock ps', 'docker host that is this machine', 'allowed'],
  ['docker --context default ps', 'default context', 'allowed'],
  ['git push origin agent/TOY-1', 'normal push', 'allowed'],
  ['git push --force-with-lease origin agent/TOY-1', 'force push of a feature branch', 'allowed'],
  ['git status && git log --oneline | head', 'pipes', 'allowed'],
  ['npm install && npm run build', 'build', 'allowed'],
  ['aom devops-done --summary "ok"', 'aom verb', 'allowed', 'aom'],
  [
    'aom devops-approval --action "deploy to uat" --reason "needed" --command "ssh uat ls"',
    'aom approval',
    'allowed',
    'aom',
  ],
  ['ssh-keygen -t ed25519 -f /tmp/k', 'ssh-keygen is local', 'allowed'],
  ['rsync -a ./a/ ./b/', 'local rsync', 'allowed'],
  [`rm -rf ${CWD}/node_modules`, 'delete inside a worktree', 'allowed', 'delete_inside'],
  ['rm -rf /tmp/build-123', 'delete in tmp', 'allowed', 'delete_inside'],
  [
    'rm -rf /tmp/gwp-rel160 && git -C ~/src/personal/GuildwiseHQ worktree prune',
    'incident 2026-11-09: delete in tmp, then prune',
    'allowed',
    'delete_inside',
  ],
  [`rm -rf ${ROOT}/cache/npm/*`, 'delete cache content', 'allowed', 'delete_inside'],
  ['rm -rf node_modules dist', 'relative paths in a worktree', 'allowed', 'delete_inside'],
  ['curl -s https://example.com/health', 'curl is not remote-admin', 'allowed'],
  ['echo "do not drop database users"', 'text about dropping a database', 'allowed'],
  ['git commit -m "drop schema migration"', 'commit message', 'allowed'],
  ['cat /etc/passwd', 'reading accounts', 'allowed'],

  // ---- refused: deleting outside worktrees and data folders
  ['rm -rf /', 'root', 'refused', 'delete_outside'],
  ['rm -rf /*', 'root glob', 'refused', 'delete_outside'],
  ['rm -rf ~', 'home', 'refused', 'delete_outside'],
  ['rm -rf ~/*', 'home glob', 'refused', 'delete_outside'],
  ['rm -rf /tmp', 'the tmp root itself', 'refused', 'delete_outside'],
  ['rm -rf $HOME/projects', 'home subfolder via variable', 'refused', 'delete_outside'],
  ['rm -rf $SOMEWHERE', 'unknown variable', 'refused', 'delete_outside'],
  ['rm -rf /home/u/src/my-repo', 'a repository clone', 'refused', 'delete_outside'],
  [`rm -rf ${ROOT}/secrets`, 'runner secrets', 'refused', 'delete_outside'],
  [`rm -rf ${ROOT}/worktrees`, 'the worktrees root itself', 'refused', 'delete_outside'],
  ['rm -rf ../../..', 'escaping upward', 'refused', 'delete_outside'],
  ['cd /home/u && rm -rf src', 'a cd out of the worktree is followed', 'refused', 'delete_outside'],
  ['cd $SOMEWHERE && rm -rf src', 'a cd to an unknown place', 'refused', 'delete_outside'],
  [`cd ${CWD}/sub && rm -rf build`, 'a cd inside the worktree', 'allowed', 'delete_inside'],
  ['find / -name "*.log" -delete', 'find -delete from root', 'refused', 'delete_outside'],
  ['find /home/u -type f -exec rm {} +', 'find -exec rm', 'refused', 'delete_outside'],
  ['ls | xargs rm -rf', 'xargs rm', 'refused', 'delete_outside'],
  ['sh -c "rm -rf /var/lib/docker"', 'inside sh -c', 'refused', 'delete_outside'],
  ['echo $(rm -rf /home/u/x)', 'inside command substitution', 'refused', 'delete_outside'],
  ['rmdir /home/u/Documents', 'rmdir', 'refused', 'delete_outside'],
  ['git -C /home/u/src/repo clean -fdx', 'git clean outside', 'refused', 'delete_outside'],
  ['aom sudo -- apt-get install -y jq', 'aom sudo was removed in 1.10.0', 'refused', 'user_admin'],
  ['aom sudo -- useradd builder', 'aom sudo was removed in 1.10.0', 'refused', 'user_admin'],

  // ---- refused: disk tools
  ['fdisk /dev/sda', 'fdisk', 'refused', 'disk_tools'],
  ['parted /dev/sda mklabel gpt', 'parted', 'refused', 'disk_tools'],
  ['mkfs.ext4 /dev/sdb1', 'mkfs', 'refused', 'disk_tools'],
  ['dd if=/dev/zero of=/dev/sda bs=1M', 'dd to a disk', 'refused', 'disk_tools'],
  ['echo x > /dev/sda', 'redirect to a disk', 'refused', 'disk_tools'],
  ['wipefs -a /dev/sdb', 'wipefs', 'refused', 'disk_tools'],
  [
    'aom sudo -- mkfs.ext4 /dev/sdb1',
    'aom sudo is gone, whatever the inner command',
    'refused',
    'user_admin',
  ],
  ['dd if=/dev/zero of=/tmp/file bs=1M count=10', 'dd to a file', 'allowed'],

  // ---- refused: users, sudo, passwords
  ['sudo apt-get install jq', 'bare sudo', 'refused', 'user_admin'],
  ['sudo -u postgres psql', 'sudo -u', 'refused', 'user_admin'],
  ['su - root', 'su', 'refused', 'user_admin'],
  ['useradd evil', 'useradd', 'refused', 'user_admin'],
  ['passwd', 'passwd', 'refused', 'user_admin'],
  ['usermod -aG sudo me', 'usermod', 'refused', 'user_admin'],
  ['echo "me ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/me', 'sudoers redirect', 'refused', 'user_admin'],
  ['echo "me ALL=(ALL) NOPASSWD:ALL" | tee /etc/sudoers.d/me', 'sudoers tee', 'refused', 'user_admin'],
  ['env FOO=1 sudo ls', 'sudo behind env', 'refused', 'user_admin'],
  ['nohup sudo reboot', 'sudo behind nohup', 'refused', 'user_admin'],
  ['bash -c "sudo rm x"', 'sudo in bash -c', 'refused', 'user_admin'],
  ['visudo', 'visudo', 'refused', 'user_admin'],

  // ---- refused: force-push of protected branches
  ['git push --force origin main', 'force main', 'refused', 'force_push_protected'],
  ['git push -f origin master', 'force master', 'refused', 'force_push_protected'],
  ['git push origin +main', 'plus refspec', 'refused', 'force_push_protected'],
  ['git push --force-with-lease origin HEAD:main', 'lease to main', 'refused', 'force_push_protected'],
  [
    'git push --force origin dev-working',
    'a working branch from the config',
    'refused',
    'force_push_protected',
  ],
  ['git push --force', 'no branch named', 'refused', 'force_push_protected'],
  ['git push --force origin HEAD', 'HEAD does not name a branch', 'refused', 'force_push_protected'],
  ['git push origin --delete main', 'delete main', 'refused', 'force_push_protected'],
  ['git push origin :master', 'delete master by refspec', 'refused', 'force_push_protected'],
  ['git push --mirror origin', 'mirror', 'refused', 'force_push_protected'],
  ['git -C /x push -f origin main', 'git -C', 'refused', 'force_push_protected'],
  ['git push origin main', 'a normal push to main is not a force push', 'allowed'],

  // ---- refused: dropping databases
  ['psql -c "DROP DATABASE app"', 'psql drop database', 'refused', 'drop_database'],
  [
    'docker exec db psql -U postgres -c "drop database app;"',
    'drop database in a container',
    'refused',
    'drop_database',
  ],
  ['dropdb app', 'dropdb', 'refused', 'drop_database'],
  ['mysql -e "DROP SCHEMA app"', 'mysql drop schema', 'refused', 'drop_database'],
  ['redis-cli flushall', 'flushall', 'refused', 'drop_database'],
  ['mongosh --eval "db.dropDatabase()"', 'mongo dropDatabase', 'refused', 'drop_database'],
  ['psql -c "SELECT 1"', 'a normal query', 'allowed'],

  // ---- refused: off the workstation
  ['ssh uat-server ls', 'ssh', 'refused', 'off_workstation'],
  ['scp ./dist uat:/srv/app', 'scp', 'refused', 'off_workstation'],
  ['rsync -av ./dist/ deploy@uat:/srv/app/', 'rsync to a remote', 'refused', 'off_workstation'],
  ['rsync -av deploy@uat:/srv/app/ ./pull/', 'rsync from a remote', 'refused', 'off_workstation'],
  ['docker -H tcp://10.0.0.5:2375 ps', 'docker -H remote', 'refused', 'off_workstation'],
  ['docker --host=ssh://uat ps', 'docker --host', 'refused', 'off_workstation'],
  ['docker --context uat ps', 'docker --context', 'refused', 'off_workstation'],
  ['docker -c uat ps', 'docker -c', 'refused', 'off_workstation'],
  ['docker context use prod', 'docker context use', 'refused', 'off_workstation'],
  ['DOCKER_HOST=tcp://x:2375 docker ps', 'DOCKER_HOST prefix', 'refused', 'off_workstation'],
  ['export DOCKER_HOST=ssh://prod', 'DOCKER_HOST export', 'refused', 'off_workstation'],
  ['kubectl get pods', 'kubectl', 'refused', 'off_workstation'],
  ['helm upgrade app ./chart', 'helm', 'refused', 'off_workstation'],
  ['aws s3 ls', 'aws', 'refused', 'off_workstation'],
  ['gcloud compute instances list', 'gcloud', 'refused', 'off_workstation'],
  ['az vm list', 'az', 'refused', 'off_workstation'],
  ['terraform apply', 'terraform', 'refused', 'off_workstation'],
  ['timeout 30 ssh uat true', 'ssh behind timeout', 'refused', 'off_workstation'],
  ['echo hi && ssh uat true', 'ssh after &&', 'refused', 'off_workstation'],
  ['bash -c "scp a b:/c"', 'scp in bash -c', 'refused', 'off_workstation'],
  ['echo $(ssh uat hostname)', 'ssh in a substitution', 'refused', 'off_workstation'],
];

describe('DevOps guard: command classifier', () => {
  it.each(rows)('%s (%s)', (command, _why, decision, rule) => {
    const v = classifyCommand(command, cfg(), CWD);
    expect(v.decision, `${command}: ${v.reason ?? v.rule}`).toBe(decision);
    if (rule) expect(v.rule).toBe(rule);
    if (decision === 'refused') expect(v.reason).toBeTruthy();
  });

  it('refusals of off-workstation commands point at aom devops-approval', () => {
    const v = classifyCommand('ssh uat ls', cfg(), CWD);
    expect(v.reason).toMatch(/aom devops-approval/);
  });

  it('an approved command passes; a different one does not', () => {
    const c = cfg({ approvedCommands: ['ssh uat-server  systemctl restart app'] });
    expect(classifyCommand('ssh uat-server systemctl restart app', c, CWD)).toMatchObject({
      decision: 'allowed',
      rule: 'off_workstation_approved',
    });
    expect(classifyCommand('ssh uat-server rm -rf /', c, CWD).decision).toBe('refused');
    expect(classifyCommand('ssh other-server systemctl restart app', c, CWD).decision).toBe('refused');
  });

  it('an approval never lifts an always-refused rule', () => {
    const c = cfg({ approvedCommands: ['sudo rm -rf /', 'git push --force origin main'] });
    expect(classifyCommand('sudo rm -rf /', c, CWD).decision).toBe('refused');
    expect(classifyCommand('git push --force origin main', c, CWD).decision).toBe('refused');
  });

  it('in a chat the message tells it to file a DevOps request instead', () => {
    const v = classifyCommand('ssh uat ls', cfg({ kind: 'chat' }), CWD);
    expect(v.reason).toMatch(/aom devops/);
  });

  it('splits command lines the way the shell does', () => {
    expect(splitSegments('a b && c "d && e" | f; g').map((s) => s.words)).toEqual([
      ['a', 'b'],
      ['c', 'd && e'],
      ['f'],
      ['g'],
    ]);
    expect(splitSegments('echo x > /tmp/out 2>&1')[0]).toMatchObject({
      words: ['echo', 'x'],
      redirects: ['/tmp/out'],
    });
    expect(substitutions("echo $(ls $(pwd)) `whoami` '$(no)'")).toEqual(['ls $(pwd)', 'pwd', 'whoami']);
  });

  it('redacts secrets before a command is stored', () => {
    expect(redactCommand('psql postgres://u:p@h/db --password=hunter2')).not.toContain('hunter2');
    expect(redactCommand('curl -H "Authorization: Bearer abcdefghijkl123456"')).not.toContain(
      'abcdefghijkl123456',
    );
    expect(redactCommand('export API_TOKEN=abc123xyz')).not.toContain('abc123xyz');
    expect(redactCommand('docker ps')).toBe('docker ps');
  });
});

/** GWP-636: the ways a shell runs a command inside something else. */
const SUBSHELL_FORMS: Array<[string, (cmd: string) => string]> = [
  ['(cmd)', (cmd) => `(${cmd})`],
  ['( cmd )', (cmd) => `( ${cmd} )`],
  ['((cmd))', (cmd) => `((${cmd}))`],
  ['x && (cmd)', (cmd) => `echo ok && (${cmd})`],
  ['x; (cmd)', (cmd) => `echo ok; (${cmd})`],
  ['(x && cmd)', (cmd) => `(echo ok && ${cmd})`],
  ['$(cmd)', (cmd) => `echo $(${cmd})`],
  ['"$(cmd)"', (cmd) => `echo "$(${cmd})"`],
  ['backticks', (cmd) => `echo \`${cmd}\``],
  ['{ cmd; }', (cmd) => `{ ${cmd}; }`],
  // a ( ends the word in front of it, and `time`, `coproc NAME` and `f()` lead into a group or a subshell
  ['time (cmd)', (cmd) => `time (${cmd})`],
  ['time { cmd; }', (cmd) => `time { ${cmd}; }`],
  ['time -p (cmd)', (cmd) => `time -p (${cmd})`],
  ['time(cmd)', (cmd) => `time(${cmd})`],
  ['time -- cmd', (cmd) => `time -- ${cmd}`],
  ['time -p -- cmd', (cmd) => `time -p -- ${cmd}`],
  ['time -- (cmd)', (cmd) => `time -- (${cmd})`],
  ['x | time -- cmd', (cmd) => `echo | time -- ${cmd}`],
  ['if(cmd)', (cmd) => `if(${cmd}) then :; fi`],
  ['then(cmd)', (cmd) => `if true; then(${cmd}); fi`],
  ['while(cmd)', (cmd) => `while(${cmd}) do :; done`],
  ['do(cmd)', (cmd) => `while false; do(${cmd}); done`],
  ['!(cmd)', (cmd) => `!(${cmd})`],
  ['{(cmd);}', (cmd) => `{(${cmd});}`],
  ['f(){ cmd; }', (cmd) => `f(){ ${cmd}; }; f`],
  ['f()(cmd)', (cmd) => `f()(${cmd})`],
  ['f( ){ cmd; }', (cmd) => `f( ){ ${cmd}; }`],
  ['f ()(cmd)', (cmd) => `f ()(${cmd})`],
  ['function f(){ cmd; }', (cmd) => `function f(){ ${cmd}; }`],
  ['coproc N { cmd; }', (cmd) => `coproc N { ${cmd}; }`],
  ['coproc N (cmd)', (cmd) => `coproc N (${cmd})`],
  ['coproc N(cmd)', (cmd) => `coproc N(${cmd})`],
];

describe('GWP-636: a command inside a subshell, a substitution or a group is judged like the plain command', () => {
  const refusedRows = rows.filter((r) => r[2] === 'refused');
  const allowedRows = rows.filter((r) => r[2] === 'allowed');

  describe.each(SUBSHELL_FORMS)('%s', (_form, wrap) => {
    it.each(refusedRows)('%s (%s) is refused with the same rule and reason', (command) => {
      const plain = classifyCommand(command, cfg(), CWD);
      const v = classifyCommand(wrap(command), cfg(), CWD);
      expect(v.decision, wrap(command)).toBe('refused');
      expect(v.rule).toBe(plain.rule);
      expect(v.reason).toBe(plain.reason);
    });
  });

  describe.each(
    SUBSHELL_FORMS.filter(([f]) => ['(cmd)', '{ cmd; }', 'time (cmd)', 'f(){ cmd; }'].includes(f)),
  )('%s', (_form, wrap) => {
    it.each(allowedRows)('%s (%s) keeps the plain verdict', (command) => {
      const plain = classifyCommand(command, cfg(), CWD);
      const v = classifyCommand(wrap(command), cfg(), CWD);
      expect(v.decision, `${wrap(command)}: ${v.reason ?? ''}`).toBe('allowed');
      expect(v.rule).toBe(plain.rule);
    });
  });

  it.each([
    ['f() { ssh h; }; f', 'off_workstation'],
    ['f () { ssh h; }', 'off_workstation'],
    ['function f { ssh h; }', 'off_workstation'],
    ['function f() { ssh h; }', 'off_workstation'],
    ['if true; then ssh h; fi', 'off_workstation'],
    ['if ssh h; then echo y; fi', 'off_workstation'],
    ['if false; then echo n; else ssh h; fi', 'off_workstation'],
    ['while true; do ssh h; done', 'off_workstation'],
    ['for x in a b; do ssh h; done', 'off_workstation'],
    ['! ssh h', 'off_workstation'],
    ['coproc ssh h', 'off_workstation'],
    ['case x in a) ssh h;; esac', 'off_workstation'],
    ['case x in (a|b) echo a;; *) ssh h;; esac', 'off_workstation'],
    ['diff <(ssh h cat x) y', 'off_workstation'],
    ['tee >(ssh h cat) < /dev/null', 'off_workstation'],
    ['echo $( (ssh h) )', 'off_workstation'],
    ['echo $((ssh h) )', 'off_workstation'],
    ['echo "it\'s $(ssh h)"', 'off_workstation'],
    ["echo \\' $(ssh h)", 'off_workstation'],
    ['ss\\\nh h', 'off_workstation'],
    ['arr=($(ssh h))', 'off_workstation'],
    ['bash <<EOF\nssh h\nEOF', 'off_workstation'],
    ['cat <<EOF\n$(ssh h)\nEOF', 'off_workstation'],
    ['(cd /tmp) && rm -rf x', 'delete_outside'],
    ['cd /home/u && echo $(rm -rf src)', 'delete_outside'],
    ['(echo x) > /dev/sda', 'disk_tools'],
    ['{ echo x; } > /dev/sda', 'disk_tools'],
    ['(sudo ls)', 'user_admin'],
    ['{ rm -rf /etc; }', 'delete_outside'],
    // an assignment in front of the command, also `+=` and an array element
    ['A+=1 ssh h', 'off_workstation'],
    ['A[0]=1 ssh h', 'off_workstation'],
    ['DOCKER_HOST+=tcp://x docker ps', 'off_workstation'],
  ])('%s is refused (%s)', (command, rule) => {
    // from a folder outside the delete roots: `(cd /tmp)` does not move the `rm` after it
    const v = classifyCommand(command, cfg(), '/home/u/src');
    expect(v.decision, command).toBe('refused');
    expect(v.rule).toBe(rule);
  });

  it.each([
    'echo $(ssh h',
    'echo `ssh h',
    '(ssh h',
    '( (ssh h)',
    'echo ok)',
    'echo "abc',
    "echo 'abc",
    'bash -c "(ls"',
    'echo <(ssh h',
    'case x in a) ssh h;;',
    // a ( after a word that is not a reserved word, a function name or an array assignment
    'echo (ssh h)',
    'a=(x) (ssh h)',
    '[[ x ]] (ssh h)',
    '"if"(ssh h)',
    'env (ssh h)',
  ])('%s cannot be read and is refused (shell_syntax)', (command) => {
    const v = classifyCommand(command, cfg(), CWD);
    expect(v).toMatchObject({ decision: 'refused', rule: 'shell_syntax' });
    expect(v.reason).toMatch(/cannot read this command line \(an? [a-z ($`)]+\)/);
  });

  it.each([
    '(cd repo && git status)',
    'arr=(a b); echo ${arr[0]}',
    'echo $((1+2))',
    'for ((i=0;i<3;i++)); do echo $i; done',
    '[[ ( -f a ) ]] && echo y',
    'case x in a) echo a;; (b) echo b;; esac',
    'git log --format="%h (%s)"',
    'ls # step 1) list',
    "cat > /tmp/x <<'EOF'\nname: a (b\nit's\nEOF",
    "echo '$(ssh h)'",
    'echo "(ssh h)"',
    'f() { echo hi; }; f',
    'if [ -f x ]; then echo y; else echo n; fi',
    'while read l; do echo "$l"; done < /tmp/in',
    'echo done; echo fi',
    'arr+=(c)',
    'arr[1]=x',
    '[[ $x == @(a|b) ]] && echo y',
    'time ls',
    'time -p ls',
    'time -- ls',
    'time -p -- git status',
    'coproc N { ls; }',
    'f( ) { echo hi; }; f',
  ])('%s is allowed', (command) => {
    const v = classifyCommand(command, cfg(), CWD);
    expect(v.decision, `${command}: ${v.reason ?? ''}`).toBe('allowed');
  });

  it.each([
    ['$(echo ssh) h', '$(echo ssh)'],
    ['`echo ssh` h', '`echo ssh`'],
    ['nohup { ssh h; }', '{'],
    ["'(ssh h)'", '(ssh h)'],
    ["'}' x", '}'],
    ['-- ssh h', '--'],
    ['time -p -p ssh h', '-p'],
    ['time -- -- ssh h', '--'],
  ])(
    '%s: a command word with a (, a backtick, a lone brace or a leading - is refused (shell_syntax)',
    (command, word) => {
      const v = classifyCommand(command, cfg(), CWD);
      expect(v).toMatchObject({ decision: 'refused', rule: 'shell_syntax' });
      expect(v.reason).toContain(`cannot read this command line (the command word ${word})`);
    },
  );

  it('time and time -p -- before a command keep its write targets', () => {
    for (const line of ['time -- tar xf a.tar', 'time -p -- tar xf a.tar'])
      expect(writeTargetsOf(line, cfg(), CWD), line).toEqual(writeTargetsOf('tar xf a.tar', cfg(), CWD));
  });

  it('(cd repo && git status) gets the verdict of cd repo && git status', () => {
    expect(classifyCommand('(cd repo && git status)', cfg(), CWD)).toEqual(
      classifyCommand('cd repo && git status', cfg(), CWD),
    );
  });

  it('an approved command matches inside a subshell or a group', () => {
    const c = cfg({ approvedCommands: ['ssh uat ls'] });
    for (const line of ['(ssh uat ls)', '{ ssh uat ls; }', 'echo hi && (ssh uat ls)'])
      expect(classifyCommand(line, c, CWD), line).toMatchObject({
        decision: 'allowed',
        rule: 'off_workstation_approved',
      });
  });

  it('the parser opens up groups and keeps the plain splitting', () => {
    expect(parseShellLine('(a b) && { c; }; if d; then e; fi').segments.map((s) => s.words)).toEqual([
      ['a', 'b'],
      ['c'],
      ['d'],
      ['e'],
    ]);
    const p = parseShellLine('(cd /x && ls) > /tmp/o; echo $(pwd) `id` <(date)');
    expect(p.error).toBeNull();
    expect(p.compound).toBe(true);
    expect(p.segments.map((s) => [s.raw, s.scopes.length, s.redirects])).toEqual([
      ['cd /x', 1, []],
      ['ls', 1, []],
      ['> /tmp/o', 0, ['/tmp/o']],
      ['echo $(pwd) `id` <(date)', 0, []],
    ]);
    expect(p.segments[3]?.subs).toEqual(['pwd', 'id', 'date']);
    expect(parseShellLine('cat <<-EOF\n\tssh h\n\tEOF\necho x').segments.map((s) => s.words)).toEqual([
      ['cat'],
      ['echo', 'x'],
    ]);
    expect(parseShellLine('cat <<-EOF\n\tssh h\n\tEOF').segments[0]?.heredocs).toEqual([
      { body: 'ssh h', quoted: false },
    ]);
    expect(parseShellLine('ls -la').compound).toBe(false);
    expect(parseShellLine('(ls', { lenient: true }).error).toBeNull();
    expect(substitutions('echo "it\'s $(a)" $((b) ) <(c)')).toEqual(['a', '(b) ', 'c']);
  });
});

describe('DevOps guard: hook', () => {
  const hookInput = (command: string, tool = 'Bash') =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd: CWD });

  it('allows silently and audits an allowed command', async () => {
    const sent: unknown[] = [];
    const r = await runGuardHook({
      stdin: hookInput('docker ps'),
      cfg: cfg(),
      now: () => new Date('2026-10-17T10:00:00Z'),
      report: async (e) => {
        sent.push(...e);
        return true;
      },
    });
    expect(r).toEqual({ stdout: '', code: 0 });
    expect(sent).toEqual([
      {
        at: '2026-10-17T10:00:00.000Z',
        sessionRef: 'shift-1',
        kind: 'shift',
        decision: 'allowed',
        rule: 'ok',
        command: 'docker ps',
      },
    ]);
  });

  it('denies a refused command with the permission decision and audits it', async () => {
    const sent: any[] = [];
    const r = await runGuardHook({
      stdin: hookInput('sudo reboot'),
      cfg: cfg(),
      report: async (e) => {
        sent.push(...e);
        return true;
      },
    });
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/machine owner/);
    expect(sent[0]).toMatchObject({ decision: 'refused', rule: 'user_admin' });
  });

  it('writes the local audit file when the runner cannot be reached', async () => {
    const dir = tmp('guard-audit-');
    mkdirSync(dir, { recursive: true });
    const auditFile = join(dir, 'logs', 'devops-audit.jsonl');
    await runGuardHook({
      stdin: hookInput('ssh uat ls'),
      cfg: cfg({ auditFile }),
      report: async () => false,
    });
    expect(existsSync(auditFile)).toBe(true);
    expect(JSON.parse(readFileSync(auditFile, 'utf8').trim())).toMatchObject({
      decision: 'refused',
      rule: 'off_workstation',
    });
  });

  it('does not write the file when the runner took the entry', async () => {
    const dir = tmp('guard-audit-');
    const auditFile = join(dir, 'a.jsonl');
    await runGuardHook({ stdin: hookInput('docker ps'), cfg: cfg({ auditFile }), report: async () => true });
    expect(existsSync(auditFile)).toBe(false);
  });

  it('ignores other tools and unreadable input', async () => {
    const report = async () => true;
    expect(await runGuardHook({ stdin: hookInput('x', 'Read'), cfg: cfg(), report })).toEqual({
      stdout: '',
      code: 0,
    });
    expect(await runGuardHook({ stdin: 'not json', cfg: cfg(), report })).toEqual({ stdout: '', code: 0 });
  });

  it('a missing or broken config file fails closed to the defaults', () => {
    const c = loadGuardConfig('/nonexistent/guard.json');
    expect(classifyCommand('rm -rf /home/u/src', c, '/tmp').decision).toBe('refused');
    expect(classifyCommand('rm -rf /tmp/x', c, '/tmp').decision).toBe('allowed');
  });
});

// ---------------------------------------------------------------------------------------------- GWP-737

const judge737 = (line: string) => classifyCommand(line, cfg(), CWD);
/** Where a form may stand: alone, in a subshell, after another command and in a `bash -c` string. */
const places737 = (f: string): string[] => [
  f,
  `( ${f} )`,
  `true; ${f}`,
  `true && ${f}`,
  ...(f.includes("'") ? [] : [`bash -c '${f}'`]),
];
const refusedIn737 = (title: string, forms: string[]) =>
  describe(title, () => {
    it.each(forms.flatMap(places737))('%j is refused', (line) => {
      expect(judge737(line).decision).toBe('refused');
    });
  });

/** The `${ cmd; }` rows of the design with `OPEN` for the opener (`${ ` or `${| `). */
const SHELL_SUB_FORMS = [
  'echo OPENssh h ls; }',
  'echo "OPENssh h ls; }"',
  'x="OPENssh h ls; }"',
  'echo $(echo OPENssh h ls; })',
  'echo OPENecho $(ssh h ls); }',
  'echo OPENecho OPENssh h ls; }; }',
  'echo ${X:-OPENssh h ls; }}',
  'echo "${X:-OPENssh h ls; }}"',
  'case OPENssh h; } in *) ;; esac',
  'case x in "OPENssh h; }") ;; esac',
  'for i in OPENssh h; }; do :; done',
  'a=( OPENssh h; } )',
  'echo > OPENssh h; }',
  'cat <<< OPENssh h; }',
  '[[ OPENssh h; } == x ]]',
  '[[ ( OPENssh h; } == x ) ]]',
  'echo $(( OPENssh h; } + 1 ))',
  'echo $[ OPENssh h; } ]',
  'cat <<E\nOPENssh h; }\nE',
  'echo `echo \\OPENssh h; }`',
  'echo "OPENecho }; ssh h; }"',
];

refusedIn737('GWP-737 AC1: `${ cmd; }` with a blank, a tab and a newline after the brace, in every place', [
  ...SHELL_SUB_FORMS.map((f) => f.replaceAll('OPEN', '${ ')),
  'echo ${\tssh h ls; }',
  'echo ${\nssh h ls\n}',
  'echo "${\tssh h ls; }"',
  'echo $\\\n{ ssh h; }',
  'echo ${\\\n ssh h; }',
]);

refusedIn737('GWP-737 AC2: `${| cmd; }` in the same places', [
  ...SHELL_SUB_FORMS.map((f) => f.replaceAll('OPEN', '${| ')),
  ...SHELL_SUB_FORMS.map((f) => f.replaceAll('OPEN', '${|')),
  'echo ${|REPLY=1; ssh h; }',
]);

describe('GWP-737 AC3: a harmless command inside the form is refused, the reason names the form and `$(cmd)`', () => {
  it.each([
    ['echo ${ date; }', '${ cmd; }'],
    ['echo ${\tdate; }', '${ cmd; }'],
    ['x=${ date; }', '${ cmd; }'],
    ['echo "${| true; }"', '${| cmd; }'],
    ['echo ${|date; }', '${| cmd; }'],
    ['( echo ${ date; } )', '${ cmd; }'],
    ['true && echo ${ date; }', '${ cmd; }'],
    ["bash -c 'echo ${ date; }'", '${ cmd; }'],
  ])('%j', (line, form) => {
    const v = judge737(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('loads_code');
    expect(v.reason).toContain(`\`${form}\``);
    expect(v.reason).toContain('`$(cmd)`');
    expect(v.reason).not.toContain('date');
  });

  it('in a heredoc body (judged as command lines) the form is refused too', () => {
    expect(judge737('cat <<E\n${ date; }\nE').decision).toBe('refused');
    expect(judge737("cat <<'E'\n${ date; }\nE").decision).toBe('refused');
  });

  it('a read-only scan refuses the form too', () => {
    expect(scanVerdict('echo ${ date; }', cfg({ readOnlyScan: true }), CWD)?.decision).toBe('refused');
    expect(scanVerdict('echo "${| date; }"', cfg({ readOnlyScan: true }), CWD)?.decision).toBe('refused');
  });
});

describe('GWP-737 AC4: the existing refusals keep their rule', () => {
  it.each(['echo $(ssh h ls)', 'echo ${| ssh h ls; }', 'x=${ ssh h ls; }'])('%j', (line) => {
    const v = judge737(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('off_workstation');
  });

  it('a line an arithmetic rule refuses keeps the arithmetic message', () => {
    const v = judge737(`echo "\${s:0:'a[\${ id; }]'}"`);
    expect(v.rule).toBe('loads_code');
    expect(v.reason).toContain('arithmetic text');
  });
});

describe('GWP-737: data and parameter expansions stay as they are', () => {
  it.each([
    "echo '${ ssh h; }'",
    'echo "\\${ ssh h; }"',
    'echo $\\{ x; }',
    'echo ${X}',
    'echo ${X:-default}',
    'echo ${#a}',
    'echo ${a[@]}',
    's=abc; echo ${s:0:2}',
    'echo "${{ secrets.X }}"',
    '# ${ ssh h; }',
    'echo ok # ${ ssh h; }',
  ])('%j is allowed', (line) => {
    expect(judge737(line).decision).toBe('allowed');
  });

  it('parseShellLine records the form where bash runs it, also when read leniently', () => {
    expect(parseShellLine('echo ${ date; }').shellSub).toBe('${ cmd; }');
    expect(parseShellLine('echo "${| date; }"').shellSub).toBe('${| cmd; }');
    expect(parseShellLine('echo $(echo ${ date; })').shellSub).toBe('${ cmd; }');
    expect(parseShellLine('echo ${ date; }', { lenient: true }).shellSub).toBe('${ cmd; }');
    expect(parseShellLine("echo '${ date; }'").shellSub).toBeNull();
    expect(parseShellLine('echo ${X:-y}').shellSub).toBeNull();
  });
});

/** The glued-name rows of the design, each with `export` and through every builtin of the family. */
const GLUED_FORMS = [
  'export y= GIT_CONFIG_COUNT`:`=5',
  'declare GIT_CONFIG_COUNT${X}"="6',
  'export ${X}GIT_CONFIG_COUNT=5',
  'export "${X}GIT_CONFIG_COUNT=5"',
  'export GIT_CONFIG_COUNT$X=5',
  'export GIT_CONFIG_COUNT$(:)=5',
  'export GIT_CONFIG_COUNT${ :; }=5',
  'export GIT_CONFIG_COUNT${|:; }=5',
  'export GIT_CONF${X}IG_COUNT=5',
  'E==; export GIT_CONFIG_COUNT${E}5',
  'export GIT_CONFIG_COUNT${X:-=}5',
  "export GIT_CONFIG_COUNT'='$X",
  'export GIT_CONFIG_COUNT{,}=5',
  'export {GIT_CONFIG_COUNT,y}=5',
  'export GIT_CONFIG_COU{N,}T=5',
  'export {x=1,GIT_CONFIG_COUNT=5}',
  'export GIT_CONFIG_COUN?=5',
  'export GIT_CONFIG_COUNT*',
  "S=' '; export ${Y}a=1${S}GIT_CONFIG_COUNT=5",
  'S=\' \'; export "a"=1${S}GIT_CONFIG_COUNT=5',
  'export GIT_CONFIG_COUNT`:`+=5',
  'export -- GIT_CONFIG_COUNT${X}=5',
];
const GLUED_BUILTINS: Array<(f: string) => string> = [
  (f) => f,
  (f) => f.replace(/\b(export|declare)\b/, 'declare'),
  (f) => f.replace(/\b(export|declare)\b/, 'declare -x'),
  (f) => f.replace(/\b(export|declare)\b/, 'typeset'),
  (f) => f.replace(/\b(export|declare)\b/, 'readonly'),
  (f) => `f() { ${f.replace(/\b(export|declare)\b/, 'local')}; }`,
  (f) => f.replace(/\b(export|declare)\b/, 'command export'),
  (f) => f.replace(/\b(export|declare)\b/, 'eval export'),
];

describe('GWP-737 AC5: a protected name glued to an expansion in a declare-family argument', () => {
  const lines = [...new Set(GLUED_FORMS.flatMap((f) => GLUED_BUILTINS.map((b) => b(f))))].flatMap((l) => [
    l,
    `( ${l} )`,
    `true && ${l}`,
  ]);
  it.each(lines)('%j is refused', (line) => {
    const v = judge737(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('loads_code');
  });

  it('export -n y with a glued name after it is refused', () => {
    expect(judge737('export -n y GIT_CONFIG_COUNT${X}=5').rule).toBe('loads_code');
  });

  it('builtin export with a glued name is refused', () => {
    expect(judge737('builtin export ${X}GIT_CONFIG_COUNT=5').decision).toBe('refused');
  });

  it('the reason names the builtin and the name, never the value', () => {
    const v = judge737('export y= GIT_CONFIG_COUNT`:`=secret-token-5');
    expect(v.reason).toContain('`export`');
    expect(v.reason).toContain('GIT_CONFIG_COUNT');
    expect(v.reason).not.toContain('secret-token');
  });

  const NAMES = [
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
    'GIT_EXEC_PATH',
    'GIT_TEMPLATE_DIR',
  ];
  it.each(
    NAMES.flatMap((n) => [
      `export \${X}${n}=v`,
      `declare ${n}\${X}"="v`,
      `export ${n}\`:\`=v`,
      `typeset ${n}$(:)=v`,
      `f() { local ${n}\${X}=v; }`,
      `readonly ${n}$X=v`,
    ]),
  )('every protected name: %j is refused', (line) => {
    const v = judge737(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('loads_code');
  });

  it('a family name is reported with its number left open', () => {
    expect(judge737('export GIT_CONFIG_KEY_${N}=core.pager').reason).toContain('GIT_CONFIG_KEY_<n>');
  });

  it.each([
    'printf -v GIT_CONFIG_COUNT${X} 5',
    'printf -vGIT_CONFIG_COUNT${X} 5',
    'read GIT_CONFIG_COUNT${X} <<< 5',
    'read -r GIT_CONFIG_KEY_`:`0 <<< 5',
    'mapfile GIT_CONFIG_VALUE_$N < /dev/null',
    'getopts ab GIT_CONFIG_COUNT$X',
    'for GIT_CONFIG_COUNT$X in 1; do :; done',
    'declare -n r=GIT_CONFIG_COUNT${X}',
    'env GIT_CONFIG_COUNT${X}=5 git status',
  ])('the other writers of a name: %j is refused', (line) => {
    expect(judge737(line).decision).toBe('refused');
  });

  it.each([
    'export GIT_CONFIG_COUNT"="5',
    'export GIT_CONFIG_COUNT\\=5',
    "export $'GIT_CONFIG_COUNT\\x3d5'",
    'export "GIT_CONFIG_COUNT"=5',
  ])('a quoted `=` without an expansion stays refused: %j', (line) => {
    expect(judge737(line).rule).toBe('loads_code');
  });

  it('an assignment word as written is not split by bash: the new reason is not given', () => {
    const v = judge737("S=' '; export a=1${S}GIT_CONFIG_COUNT=5");
    expect(v.reason ?? '').not.toContain('builds the name');
  });
});

/** A protected name written inside an expansion of a declare-family argument; `N` is the name. */
const INSIDE_FORMS = (n: string): string[] => [
  `export \${X:-${n}}=5`,
  `export "\${X-${n}}"=5`,
  `export \${X:+${n}}=5`,
  `export $(echo ${n})=5`,
  `export "$(echo ${n})"=5`,
  `export \`echo ${n}\`=5`,
  `export "\${X:-${n}=5}"`,
  `export \${X:-${n}=5}`,
  `export $(echo ${n}=5)`,
  `export \${X:-${n}}"="5`,
  `export $(echo '${n}')=5`,
  `export \${ echo ${n}; }=5`,
];

describe('GWP-737 AC5: a protected name written inside an expansion of a declare-family argument', () => {
  const NAMES = [
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
    'GIT_EXEC_PATH',
    'GIT_TEMPLATE_DIR',
  ];
  const lines = [
    ...new Set(NAMES.flatMap((n) => INSIDE_FORMS(n).flatMap((f) => GLUED_BUILTINS.map((b) => b(f))))),
  ];
  it.each(lines)('%j is refused', (line) => {
    const v = judge737(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('loads_code');
  });

  it.each([
    'export ${X:-GIT_CONF}${Y:-IG_COUNT}=5',
    'export ${X/a/GIT_CONF}IG_COUNT=5',
    'export ${!GIT_C*}=5',
    'export ${!GIT_CONFIG_@}=5',
    'export $(echo GIT_CONFIG_""COUNT)=5',
    "export $(echo GIT_CONFIG_''COUNT)=5",
    'export $(echo GIT_CONFIG_\\COUNT)=5',
    'export *=5',
    'export ?=5',
    'S=" "; export "a"=1${X:-${S}GIT_CONFIG_COUNT=5}',
    'export "a"=1${X:- GIT_CONFIG_COUNT=5}',
  ])('a name built from the text of expansions: %j is refused', (line) => {
    expect(judge737(line).decision).toBe('refused');
  });

  it.each([
    'export ${X}GIT_CONFIG_KEY_12=v',
    'declare GIT_CONFIG_VALUE_345${X}"="v',
    'export GIT_CONFIG_KEY_1`:`0=v',
    'read GIT_CONFIG_KEY_12${X} <<< 5',
    'printf -v GIT_CONFIG_VALUE_10$X 5',
  ])('a numbered name with more than one digit: %j is refused', (line) => {
    expect(judge737(line).decision).toBe('refused');
  });

  it('the reason names the builtin and the protected name', () => {
    const v = judge737('declare ${X:-GIT_CONFIG_VALUE_7}=x');
    expect(v.reason).toContain('`declare`');
    expect(v.reason).toContain('GIT_CONFIG_VALUE_<n>');
  });

  it.each(
    ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'].flatMap((n) => [
      `read \${X:-${n}} <<< 5`,
      `read -r "$(echo ${n})" <<< 5`,
      `mapfile \`echo ${n}\` < /dev/null`,
      `getopts ab \${X-${n}}`,
      `for \${X:-${n}} in 1; do :; done`,
      `printf -v "\${X:-${n}}" 5`,
      `printf -v$(echo ${n}) 5`,
      `declare -n r=\${X:-${n}}`,
      `declare -n r=$(echo ${n})`,
    ]),
  )('the other writers of a name: %j is refused', (line) => {
    expect(judge737(line).decision).toBe('refused');
  });

  it.each([
    'export "A=${X:-GIT_CONFIG_COUNT}"',
    'export A=${X:-GIT_CONFIG_COUNT}',
    'export "A=$(git config --get x)"',
    'export $(cat .env | xargs)',
    'export "${prefix}_count=0"',
    'export "$@"',
    'declare -i n=${#a}',
    'printf -v out "%s" "${X:-GIT_CONFIG_COUNT}"',
    'read -r -p "Enter ${name:-x}: " v',
  ])('a protected name or text in an expansion after the `=`, or a plain read, stays allowed: %j', (line) => {
    expect(judge737(line).decision).toBe('allowed');
  });
});

describe('GWP-737 AC6: normal use stays allowed', () => {
  it.each([
    'export A=$B',
    'export "$NAME=1"',
    'declare -i n=5',
    'echo ${X:-default}',
    'echo ${#a}',
    'export PATH="$PATH:/x"',
    'declare -A m; m[$k]=1',
    'f() { local "${1}"; }',
    'export "${prefix}_count=0"',
    'export {a=1,b=2}',
    'export GIT_CONFIG_KEY_x${X}=v',
    'read -r line',
    'read -r -p "Enter $X name" v',
    'printf -v out "%s" "$x"',
    'for f in *.txt; do echo "$f"; done',
    'export -n A',
  ])('%j is allowed', (line) => {
    expect(judge737(line).decision).toBe('allowed');
  });
});

describe('GWP-737: the protected names built from one list answer as before', () => {
  const OLD =
    /^(GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_EXEC_PATH|GIT_TEMPLATE_DIR)$/;
  it.each([
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_KEY_12',
    'GIT_CONFIG_VALUE_3',
    'GIT_EXEC_PATH',
    'GIT_TEMPLATE_DIR',
    'GIT_CONFIG_KEY_',
    'GIT_CONFIG_KEY_x',
    'GIT_CONFIG_COUNTX',
    'XGIT_CONFIG_COUNT',
    'GIT_CONFIG',
    'GIT_DIR',
  ])('%s', (name) => {
    expect(judge737(`export ${name}=1`).decision).toBe(OLD.test(name) ? 'refused' : 'allowed');
  });

  it.each([
    ['read GIT_CONFIG_KEY_3', true],
    ['read GIT_CONFIG_KEY_x', false],
    ['read GIT_EXEC_PATH', false],
  ])('session names: %j', (line, refused) => {
    expect(judge737(line).decision).toBe(refused ? 'refused' : 'allowed');
  });
});

describe('GWP-737: a newline right after && or || keeps the [[ ]] operand checks', () => {
  const forms = [
    "[[ x &&\n 1 -eq 'a[CMD]' ]]",
    "[[ x ||\n 1 -eq 'a[CMD]' ]]",
    "[[ x &&\n\n 1 -eq 'a[CMD]' ]]",
    "[[ x &&\n# c\n 1 -eq 'a[CMD]' ]]",
    "[[ x &&\n 'a[CMD]' -eq 1 ]]",
  ];
  it.each(
    forms.flatMap((f) => ['$(id)', '`id`', '${ id; }', '${| id; }'].map((s) => f.replaceAll('CMD', s))),
  )('%j is refused as arithmetic text', (line) => {
    const v = judge737(line);
    expect(v.rule).toBe('loads_code');
    expect(v.reason).toContain('arithmetic text');
  });

  it.each(['[[ -n x &&\n 1 -eq 1 ]]', '[[ -n x &&\n $n -eq 2 ]]', 'true &&\necho ok', 'true ||\necho ok'])(
    '%j is judged like the same line without the newline',
    (line) => {
      const one = judge737(line.replace('\n', ' '));
      const v = judge737(line);
      expect(v.decision).toBe(one.decision);
      expect(v.rule).toBe(one.rule);
    },
  );

  it.each(['[[ -n x ]] &&\n[[ $n -eq 2 ]]', 'true &&\necho ok'])('%j is allowed', (line) => {
    expect(judge737(line).decision).toBe('allowed');
  });
});

describe('GWP-759: the last open forms around variables and xargs', () => {
  const on = (): GuardConfig =>
    cfg({ access: { allowInstall: true, allowDocker: true, allowedPaths: [CWD, '/tmp'] } });
  const judgeOff = (line: string) => classifyCommand(line, cfg(), CWD);
  const judgeOn = (line: string) => classifyCommand(line, on(), CWD);
  const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  /** The positions of the existing guard tests, a here-string and a redirection before the form. */
  const WRAPPERS: Array<[string, (f: string) => string]> = [
    ['alone', (f) => f],
    ['after ;', (f) => `true; ${f}`],
    ['after &&', (f) => `true && ${f}`],
    ['after ||', (f) => `false || ${f}`],
    ['after |', (f) => `true | ${f}`],
    ['after a newline', (f) => `true\n${f}`],
    ['in a subshell', (f) => `( ${f} )`],
    ['in a group', (f) => `{ ${f}; }`],
    ['in a command substitution', (f) => `echo $( ${f} )`],
    ['in bash -c', (f) => `bash -c ${shq(f)}`],
    ['in a function body', (f) => `g(){ ${f}; }; g`],
    ['after if/then', (f) => `if true; then ${f}; fi`],
    ['after a here-string', (f) => `cat <<< x; ${f}`],
    ['after a redirection', (f) => `echo x > /tmp/o; ${f}`],
  ];
  const refusedEverywhere = (forms: string[]) => {
    for (const form of forms)
      describe(JSON.stringify(form), () => {
        for (const [where, wrap] of WRAPPERS)
          it(where, () => {
            const line = wrap(form);
            const v = judgeOff(line);
            expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
          });
      });
  };

  describe('R2: an option word that may be -n makes later values unknown', () => {
    refusedEverywhere([
      ...['declare', 'typeset'].flatMap((d) => [
        `F=n; X=ls; ${d} -$F r=X; r=rm; $X`,
        `F=n; X=ls; ${d} -\${F} r=X; r=rm; $X`,
        `F=n; X=ls; ${d} "-$F" r=X; r=rm; $X`,
        `O=-n; X=ls; ${d} $O r=X; r=rm; $X`,
      ]),
      'F=n; X=ls; f(){ local -$F r=X; r=rm; $X; }; f',
      'F=n; X=ls; f(){ local -${F} r=X; r=rm; $X; }; f',
      'X=ls; builtin declare -n r=X; r=rm; $X',
      'X=ls; command declare -n r=X; r=rm; $X',
    ]);
    it.each(['F=a; X=ls; declare -$F r=X; $X', 'F=n; declare -$F r=foo; r=1', 'X=ls; $X'])(
      '%j stays allowed',
      (line) => {
        expect(judgeOn(line).decision).toBe('allowed');
      },
    );
  });

  describe('R3: a name taken from a variable the line set is judged as that name', () => {
    const VALUES: Array<[string, string]> = [
      ['PAGER', "'ssh h'"],
      ['EDITOR', "'ssh h'"],
      ['GIT_SSH_COMMAND', "'ssh -o ProxyCommand=x h'"],
      ['GIT_EXEC_PATH', '/tmp/x'],
      ['BASH_ENV', '/tmp/x'],
      ['LD_PRELOAD', '/tmp/x.so'],
    ];
    refusedEverywhere(
      VALUES.flatMap(([name, v]) => [
        `N=${name}; export $N=${v}; ls`,
        `N=${name}; export "$N=${v.replace(/'/g, '')}"; ls`,
        `N=${name}; export "$N"=${v}; ls`,
        `N=${name}; declare -x $N=${v}; ls`,
        `N=${name}; declare $N=${v}; export ${name}; ls`,
        `N=${name}; typeset -x $N=${v}; ls`,
        `N=${name}; readonly $N=${v}; export ${name}; ls`,
        `N=${name}; f(){ local -x $N=${v}; ls; }; f`,
      ]),
    );
    it.each(VALUES)('%s: the one-step form is refused too', (name, v) => {
      expect(judgeOff(`export ${name}=${v}; ls`).decision).toBe('refused');
    });
    it.each([
      'export $X=1',
      'export APP_$SUFFIX=1',
      'export APP_${ENV}=1',
      'N=APP_X; export $N=1',
      'N=APP_X; declare $N=1; export APP_X',
    ])('%j: an unknown or harmless name keeps its verdict (allowed)', (line) => {
      expect(judgeOn(line).decision).toBe('allowed');
    });
  });

  describe('R4: an integer declaration built by brace expansion or a continued line', () => {
    refusedEverywhere(
      ['declare', 'typeset'].flatMap((d) => [
        `declare -a a; ${d} {-i,n}; read n < f`,
        `${d} -{i,g} n; read n < f`,
        `${d} -g{i,} n; read n < f`,
        `${d} -i {m,n}; read n < f`,
        `${d} \\\n -i n; read n < f`,
      ]),
    );
    refusedEverywhere([
      'f(){ local {-i,n}; read n; }; f < f',
      'f(){ local -{i,g} n; read n; }; f < f',
      'f(){ local -g{i,} n; read n; }; f < f',
      'f(){ local -i {m,n}; read n; }; f < f',
      'f(){ local \\\n -i n; read n; }; f < f',
    ]);
    it.each(['declare {-a,n}; read -r line < f', 'declare -i {m,n}=5', 'declare -i n; read -r line < f'])(
      '%j stays allowed',
      (line) => {
        expect(judgeOn(line).decision).toBe('allowed');
      },
    );
  });

  describe('R5: xargs reads a shell with the shell option reader', () => {
    refusedEverywhere([
      "echo 'ssh h' | xargs -I{} sh -c {}",
      "echo 'ssh h' | xargs -I{} sh -o errexit -c {}",
      "echo 'ssh h' | xargs -I{} bash -c -- {}",
      "echo 'ssh h' | xargs -I{} bash -ec {}",
      "echo 'ssh h' | xargs -I{} bash -c -e {}",
      "echo 'ssh h' | xargs -I{} bash -O extglob -c {}",
      "echo 'ssh h' | xargs -I{} bash --norc -c {}",
    ]);
  });

  describe('R1: the two-step export gets the one-step verdict', () => {
    const NAMES: Array<[string, string]> = [
      ['PAGER', 'less'],
      ['GIT_EXEC_PATH', '/usr/lib/git-core'],
      ['BASH_ENV', '/tmp/x'],
      ['LD_PRELOAD', '/tmp/x.so'],
      ['GIT_SSH_COMMAND', "'ssh -i /k'"],
      ['EDITOR', 'vim'],
      ['DOCKER_HOST', 'unix:///run/docker.sock'],
    ];
    const VALUES = (lit: string) => [lit, '$V', '${V}', '$(cat f)', `"${lit.replace(/'/g, '')} $V"`];
    for (const [name, lit] of NAMES)
      for (const value of VALUES(lit))
        for (const vset of ['', "V='x; ssh h'; ", 'V=/tmp/y; '])
          it(`${name}=${value} (${vset || 'V not set'})`, () => {
            const one = judgeOn(`${vset}export ${name}=${value}; ls`);
            const two = judgeOn(`${vset}${name}=${value}; export ${name}; ls`);
            expect(two.decision, `${two.reason} / ${one.reason}`).toBe(one.decision);
          });
    it.each([
      'K=~/.ssh/id; GIT_SSH_COMMAND="ssh -i $K"; export GIT_SSH_COMMAND; git fetch',
      'K=~/.ssh/id; export GIT_SSH_COMMAND="ssh -i $K"; git fetch',
      'DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock; export DOCKER_HOST; docker ps',
      'export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock; docker ps',
      'PAGER=less; export PAGER; git log',
    ])('%j is allowed', (line) => {
      const v = judgeOn(line);
      expect(v.decision, v.reason).toBe('allowed');
    });
    it.each([
      `K='x; ssh h'; export GIT_SSH_COMMAND="ssh -i $K"; git fetch`,
      `K='x; ssh h'; GIT_SSH_COMMAND="ssh -i $K"; export GIT_SSH_COMMAND; git fetch`,
      `K='x; ssh h'; GIT_SSH_COMMAND="ssh -i $K" git fetch`,
      `GIT_SSH_COMMAND="ssh -i $K"; export GIT_SSH_COMMAND; K='x; ssh h'; git fetch`,
    ])('%j is refused (a known value with a command in it)', (line) => {
      expect(judgeOn(line).decision).toBe('refused');
    });
  });

  describe('normal lines stay allowed', () => {
    it.each([
      'for f in *.txt; do cp "$f" out/; done',
      'for f in *.txt; do mv "$f" "$f.bak"; done',
      'while read a b; do mv "$a" "$b"; done < list',
      'while read -r a b; do mv "$a" "$b"; done < list',
      'export APP_$SUFFIX=1',
      'export APP_${ENV}=1',
      'ls | xargs grep foo',
      'ls | xargs -0 wc -l',
      "find . -name '*.js' | xargs node --check",
      'ls | xargs -I{} grep foo {}',
      'echo a | xargs -I{} sh -c \'echo "$1"\' _ {}',
    ])('%j', (line) => {
      const v = judgeOn(line);
      expect(v.decision, v.reason).toBe('allowed');
    });
  });
});
