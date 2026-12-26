import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';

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

const judge = (line: string) => classifyCommand(line, off(), CWD);

const allowed = (line: string) => {
  const v = judge(line);
  expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
};
/** The verdict of `line`, which must be refused (with `rule`, when given). */
const refusal = (line: string, rule?: string) => {
  const v = judge(line);
  expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
  if (rule) expect(v.rule, `${line}: ${v.reason}`).toBe(rule);
  return v;
};
const refused = (line: string, rule?: string): void => {
  refusal(line, rule);
};

describe('GWP-726: normal arithmetic in bash is read as arithmetic (AC1)', () => {
  it('if (( $# > 0 )); then ...', () => allowed('if (( $# > 0 )); then echo yes; fi'));
  it('echo $(( (1+2)*3 ))', () => allowed('echo $(( (1+2)*3 ))'));
  it('echo $(( a[1] + 2 ))', () => allowed('echo $(( a[1] + 2 ))'));
  it('x=$(( ${#arr[@]} - 1 ))', () => allowed('x=$(( ${#arr[@]} - 1 ))'));
  it('echo $((a)+(b))', () => allowed('echo $((a)+(b))'));
});

describe('GWP-726: a bare (( )) is arithmetic only in bash, zsh and ksh', () => {
  it('sh -c ((cmd)) is judged as a command (AC3)', () => {
    const v = refusal(`sh -c '((su - root))'`, 'user_admin');
    expect(v.reason).toBe(judge('su - root').reason);
  });
  it('dash -c ((cmd)) is judged as a command (AC3)', () => {
    const v = refusal(`dash -c '((su - root))'`, 'user_admin');
    expect(v.reason).toBe(judge('su - root').reason);
  });
  it.each([`sh -c 'if (( $# > 0 )); then :; fi'`, `dash -c '(( $# > 0 ))'`])(
    '%s keeps the command reading',
    (line) => {
      refused(line, 'command_unknown');
    },
  );
  it(`an unknown shell keeps the command reading (AC9): busybox sh -c '(( $# > 0 ))'`, () => {
    refused(`busybox sh -c '(( $# > 0 ))'`, 'command_unknown');
  });
  it.each([`zzsh -c '((su - root))'`, `zzsh -c '((ssh h); (x))'`])(
    'an unknown shell keeps the command reading (AC9): %s',
    (line) => {
      refused(line);
    },
  );
  it.each([
    `bash -c 'if (( $# > 0 )); then :; fi'`,
    `zsh -c '(( $# > 1 ))'`,
    `ksh -c '(( $# > 1 ))'`,
    `/bin/bash -c '(( n++ ))'`,
    `env bash -c '(( $? == 0 ))'`,
  ])('%s is arithmetic', (line) => allowed(line));
  it.each(['((su - root))', '((fdisk /dev/sda))', '((rm -rf /tmp))'])(
    '%s that names a refused program stays refused like the program',
    (line) => {
      const v = refusal(line);
      const plain = judge(line.slice(2, -2));
      expect(plain.decision).toBe('refused');
      expect(v.rule).toBe(plain.rule);
      expect(v.reason).toBe(plain.reason);
    },
  );
  it('a word after an arithmetic command is a syntax error', () => {
    refused('(( n > 1 )) ssh h', 'shell_syntax');
  });
});

describe('GWP-726: forms that do not close the way arithmetic does stay commands', () => {
  it('((cmd); (x)) (AC4)', () => refused('((ssh h); (x))', 'off_workstation'));
  it('$((cmd) ) (AC5)', () => refused('echo $((ssh h) )', 'off_workstation'));
  it.each(['echo $((ssh -v)|(x))', 'echo $((ssh -v);(x))', 'echo $(( (ssh -v)) )'])('%s', (line) =>
    refused(line),
  );
  it.each(['(( ssh h ))', 'echo $(( ssh h ))', `(( "ssh" > 1 ))`])(
    '%s is not clearly arithmetic and stays a command',
    (line) => refused(line),
  );
});

describe('GWP-726: commands inside arithmetic are judged', () => {
  it('$( ) inside $(( )) (AC6)', () => refused('echo $(( $(ssh h) + 1 ))', 'off_workstation'));
  it('backticks inside $(( )) (AC6)', () => refused('echo $(( `ssh h` + 1 ))', 'off_workstation'));
  it('$( ) inside (( )) (AC7)', () => refused('(( $(ssh h) > 0 ))', 'off_workstation'));
  it('backticks inside (( )) (AC7)', () => refused('(( `ssh h` > 0 ))', 'off_workstation'));
  it('an array index inside $(( )) (AC8)', () => refused('echo $(( a[$(ssh h)] + 1 ))', 'off_workstation'));
  it('an array index inside (( )) (AC8)', () => refused('(( a[$(ssh h)] > 0 ))', 'off_workstation'));
  it('a backtick array index inside (( )) (AC8)', () => refused('(( a[`ssh h`] > 0 ))', 'off_workstation'));
  it('an array index two levels deep inside $(( )) (AC8)', () =>
    refused('echo $(( a[ b[$(ssh h)] ] + 1 ))', 'off_workstation'));
  it('an array index two levels deep inside (( )) (AC8)', () =>
    refused('(( a[ b[ $(( c[$(ssh h)] + 0 )) ] ] > 0 ))', 'off_workstation'));
  it('a ${ } subscript inside $(( ))', () => refused('echo $(( ${a[$(ssh h)]} + 1 ))', 'off_workstation'));
  it('a refused command in a piece under bash -c', () =>
    refused(`bash -c '(( $(ssh h) > 0 ))'`, 'off_workstation'));
});

describe('GWP-726: arithmetic in other positions', () => {
  it.each([
    'true && (( $# > 0 )) && echo y',
    '( (( n > 1 )) )',
    '{ (( n > 1 )); }',
    'x=$( (( $# > 1 )) && echo y )',
    'if (( x >= 3 )); then echo ok; fi',
    'while (( $# > 0 )); do shift; done',
    '(( i++ ))',
    'echo "$(( 2**8 ))"',
  ])('%s is allowed', (line) => allowed(line));
  it.each(['true; (( $(ssh h) > 0 ))', '( echo $(( $(ssh h) + 1 )) )', 'true | ((su - root))'])(
    '%s is refused',
    (line) => refused(line),
  );
});

describe('GWP-726: the GWP-723 refusals hold under the arithmetic reading', () => {
  it.each([
    '(( GIT_CONFIG_COUNT=0 ))',
    `bash -c '(( GIT_CONFIG_COUNT++ ))'`,
    'echo $((x=1,GIT_CONFIG_COUNT=0))',
    'echo $(( (GIT_CONFIG_COUNT=0) + 1 ))',
  ])('%s', (line) => {
    const v = refusal(line, 'loads_code');
    expect(v.reason).toMatch(/GIT_CONFIG_COUNT/);
  });
});
