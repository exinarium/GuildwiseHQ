import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
/** Installs and Docker on, the worktree and /tmp writable (the everyday commands corpus). */
const on = (): GuardConfig => ({
  ...off(),
  access: { allowInstall: true, allowDocker: true, allowedPaths: [CWD, '/tmp'] },
});

const judge = (line: string, cfg: GuardConfig = off()) => classifyCommand(line, cfg, CWD);

/** Refused as code the shell runs from a value (not for another reason). */
const expectSubscriptRefused = (line: string): void => {
  const v = judge(line);
  expect(v.decision, line).toBe('refused');
  expect(v.rule, line).toBe('loads_code');
  expect(v.reason, line).toContain('array subscript');
};

const expectAllowed = (line: string): void => {
  expect(judge(line).decision, line).not.toBe('refused');
};

describe('GWP-732 AC1: a plain assignment whose value holds a command in an array subscript', () => {
  it.each([
    "x='a[$(id)]'",
    "x='a[`id`]'",
    'x=a[$(id)]',
    'x=a[`id`]',
    'x="a[`id`]"',
    'x="a[$(id)]"',
    'x="a[\\$(id)]"',
    "x=$'a[\\x24(id)]'",
    "x+='1+a[$(id)]'",
    "x+='1+a[`id`]'",
    "a[0]='b[$(id)]'",
    "a[0]='b[`id`]'",
    "x='a[b[$(id)]]'",
    "x='a[b[`id`]]'",
    "x='${a[0]:-b[$(id)]}'",
  ])('%s is refused', (line) => expectSubscriptRefused(line));

  it.each([
    "x='a[$(id)]' make",
    "x='a[`id`]' make",
    "env x='a[$(id)]' bash -c '(( x ))'",
    "env x='a[`id`]' bash -c '(( x ))'",
  ])('prefix and env: %s is refused', (line) => expectSubscriptRefused(line));

  it.each(["arr=('a[$(id)]')", "arr=('a[`id`]')", 'arr=(a\\[\\$\\(id\\)\\])', 'arr=(a\\[\\`id\\`\\])'])(
    'array literal: %s is refused',
    (line) => expectSubscriptRefused(line),
  );

  it('the message never echoes the value', () => {
    const v = judge("TOKEN='a[$(echo s3cr3t-value)]'");
    expect(v.decision).toBe('refused');
    expect(v.reason).not.toContain('s3cr3t-value');
    expect(v.reason).toContain('`TOKEN`');
  });
});

describe('GWP-732 AC2: declare, typeset, local and export with such a value', () => {
  it.each(['declare', 'typeset', 'local', 'export', 'readonly'])('%s', (w) => {
    expectSubscriptRefused(`${w} x='a[$(id)]'`);
    expectSubscriptRefused(`${w} x='a[\`id\`]'`);
  });

  it.each([
    "f() { local x='a[$(id)]'; }",
    "f() { local x='a[`id`]'; }",
    "declare -i x='a[$(id)]'",
    "declare -i x='a[`id`]'",
    "declare -a x='a[$(id)]'",
    "declare -x x='a[`id`]'",
    "export -n x='a[$(id)]'",
    "typeset -i x='a[`id`]'",
    "declare y=1 x='a[$(id)]'",
    "builtin export x='a[$(id)]'",
    "command declare x='a[`id`]'",
  ])('%s is refused', (line) => expectSubscriptRefused(line));
});

describe('GWP-732 AC3: read with a here-string whose text holds such a subscript', () => {
  it.each([
    "read x <<< 'a[$(id)]'",
    "read x <<< 'a[`id`]'",
    'read -r x <<< "a[\\$(id)]"',
    "read -a arr <<< 'b a[$(id)]'",
    "read -a arr <<< 'b a[`id`]'",
  ])('%s is refused', (line) => expectSubscriptRefused(line));
});

describe('GWP-732 AC3: read drops backslashes, so an escaped subscript command still counts', () => {
  it.each([
    "read x <<< 'a[$\\(id)]'",
    "read x <<< 'a\\[$(id)\\]'",
    "read x <<< 'a\\[\\`id\\`\\]'",
    "read x <<< 'a[\\$\\(id\\)]'",
    "while read x; do (( x )); done <<< 'a[$\\(id)]'",
    "{ read x; } <<< 'a\\[\\$\\(id)\\]'",
  ])('%s is refused', (line) => expectSubscriptRefused(line));
});

describe('GWP-732 AC3: read joins a line that ends in a backslash, so a split subscript command still counts', () => {
  it.each([
    "read x <<< 'a[$\\\n(id)]'",
    "read x <<< 'a\\\n[$(id)]'",
    "read x <<< 'a[\\\n`id`]'",
    "read x <<< 'a\\\n[`id`]'",
    "read -a arr <<< 'b a[$\\\n(id)]'",
    "read n y <<'EOF'\n0 a[$\\\n(id)]\nEOF",
    "read n y <<'EOF'\n0 a\\\n[`id`]\nEOF",
    "while read x; do (( x )); done <<< 'a[$\\\n(id)]'",
    "while read n y; do (( y )); done <<'EOF'\n0 a[$\\\n(id)]\nEOF",
  ])('%j is refused', (line) => expectSubscriptRefused(line));

  it.each(["read x <<< 'a[1\\\n2]'", "read n y <<'EOF'\n0 see\\\n[notes]\nEOF"])('%j is allowed', (line) =>
    expectAllowed(line),
  );
});

describe('GWP-732: printf -v decodes escapes in its format and %b arguments', () => {
  it.each([
    "printf -v x 'a[\\x24(id)]'",
    "printf -v x 'a[\\044(id)]'",
    "printf -v x 'a[\\x60id\\x60]'",
    "printf -v x '%b' 'a[\\0044(id)]'",
    "printf -v x '%b' 'a[\\x24(id)]'",
  ])('%s is refused', (line) => expectSubscriptRefused(line));

  it.each(["printf -v x 'a[\\x30]'", "printf -v x '%b' 'see [\\x24(notes)]'"])('%s is allowed', (line) =>
    expectAllowed(line),
  );
});

describe('GWP-732: the other writers of a value', () => {
  it.each([
    "mapfile -t a <<< 'a[$(id)]'",
    "readarray -t a <<< 'a[`id`]'",
    "for v in 'a[$(id)]'; do (( v )); done",
    "for v in 1 'a[`id`]'; do echo $v; done",
    "select v in 'a[$(id)]'; do break; done",
    "printf -v x '%s' 'a[$(id)]'",
    "printf -v x '%s' 'a[`id`]'",
    "printf -vx 'a[$(id)]'",
  ])('%s is refused', (line) => expectSubscriptRefused(line));

  it.each(["while read x; do (( x )); done <<< 'a[$(id)]'", "{ read x; } <<< 'a[`id`]'"])(
    'a here-string fed to a compound: %s is refused',
    (line) => expectSubscriptRefused(line),
  );

  it('a heredoc body line with the text stays refused (judged as a command line)', () => {
    expect(judge("read x <<'EOF'\na[$(id)]\nEOF").decision).toBe('refused');
  });
});

describe('GWP-732 AC3: a heredoc body with several fields feeds read the same value', () => {
  it.each([
    "read n y <<'EOF'\n0 a[$\\(id\\)]\nEOF",
    "read n y <<'EOF'\n0 a[$(id)]\nEOF",
    "read n y <<'EOF'\n0 a[\\`id\\`]\nEOF",
    "read -a arr <<'EOF'\n0 a[$\\(id\\)]\nEOF",
    'read -a arr <<EOF\n0 a\\[\\$\\(id\\)\\]\nEOF',
    "mapfile -t arr <<'EOF'\n0 a[$\\(id\\)]\nEOF",
    "while read n y; do (( y )); done <<'EOF'\n0 a[$\\(id\\)]\nEOF",
    "{ read n y; } <<'EOF'\n0 a[\\`id\\`]\nEOF",
  ])('%s is refused', (line) => expectSubscriptRefused(line));

  it.each([
    "read n y <<'EOF'\n0 a[1]\nEOF",
    "read n y <<'EOF'\n0 see [notes]\nEOF",
    "while read n y; do echo $y; done <<'EOF'\n0 a[i]\nEOF",
  ])('%s is allowed', (line) => expectAllowed(line));
});

describe('GWP-732 AC4: inside a subshell and after another command', () => {
  it.each([
    "( x='a[$(id)]' )",
    "( x='a[`id`]' )",
    "( declare x='a[`id`]' )",
    "( export x='a[$(id)]' )",
    "( read x <<< 'a[$(id)]' )",
    "( read x <<< 'a[`id`]' )",
    `bash -c "x='a[\\$(id)]'"`,
  ])('subshell: %s is refused', (line) => expectSubscriptRefused(line));

  it.each([
    "true; x='a[$(id)]'",
    "true; x='a[`id`]'",
    "true && export x='a[`id`]'",
    "true && export x='a[$(id)]'",
    "false || typeset x='a[$(id)]'",
    "false || local x='a[`id`]'",
    "true; declare x='a[`id`]'",
    "echo hi | read x <<< 'a[$(id)]'",
    "echo hi | read x <<< 'a[`id`]'",
    "echo hi; read x <<< 'a[`id`]'",
    "echo hi && read x <<< 'a[$(id)]'",
  ])('after a command: %s is refused', (line) => expectSubscriptRefused(line));

  it("the whole line x='a[$(id)]'; (( x )) is refused", () =>
    expectSubscriptRefused("x='a[$(id)]'; (( x ))"));
});

describe('GWP-732: a command substitution in a subscript inside $(( )) as a value (deliberate, fail closed)', () => {
  it('n=$(( a[$(date +%s)] + 1 )) is refused', () => expectSubscriptRefused('n=$(( a[$(date +%s)] + 1 ))'));
});

describe('GWP-732 AC5: normal values stay allowed', () => {
  it.each([
    "x='a[0]'",
    "x='a[i]'",
    'declare -a a; a[0]=1',
    "x='see [notes]'",
    'x=$(date)',
    'x=`hostname`',
    'x="`hostname`"',
    'export PATH="$PATH:/opt/bin"',
    "read x <<< 'see [notes]'",
    "read x <<< 'a[0]'",
    "x='a[i]'; (( x ))",
    'x=${map[$(hostname)]}',
    'n=${#arr[@]}',
    'msg="[$(date +%T)] start"',
    'arr[$(date +%s)]=1',
    "declare -i n='a[1]+2'",
    "for v in 'a[0]' b; do echo $v; done",
    "printf -v x '%s' 'a[i]'",
    "printf '%s\\n' 'a[$(id)]'",
    'x=(a b c)',
    "x='a [$(date)]'",
  ])('%s is allowed', (line) => expectAllowed(line));
});

describe('GWP-732 AC6: the everyday commands fixture still passes', () => {
  it('no fixture line is refused by the subscript rule', () => {
    const lines = readFileSync(join(import.meta.dirname, 'fixtures', 'devops-normal-commands.txt'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    for (const line of lines) {
      const v = classifyCommand(line, on(), CWD);
      expect(v.reason ?? '', line).not.toContain('array subscript');
    }
  });
});
