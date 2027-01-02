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

/** The command substitutions bash runs in arithmetic text: `$( )`, backticks and bash 5.3's `${ cmd; }`. */
const SUBS: Array<[string, string]> = [
  ['$( )', '$(id)'],
  ['backticks', '`id`'],
  ['${ cmd; }', '${ id; }'],
];
/** Each form with `CMD` replaced by every kind of command substitution. */
const each = (forms: string[]): string[] => forms.flatMap((f) => SUBS.map(([, s]) => f.replaceAll('CMD', s)));

/** Where a form may stand: alone, after another command, in a subshell, a group or a command substitution. */
const WRAPPERS: Array<[string, (f: string) => string]> = [
  ['alone', (f) => f],
  ['after ;', (f) => `true; ${f}`],
  ['after &&', (f) => `true && ${f}`],
  ['after ||', (f) => `false || ${f}`],
  ['after |', (f) => `true | ${f}`],
  ['after a newline', (f) => `true\n${f}`],
  ['in a subshell', (f) => `( ${f} )`],
  ['in a group', (f) => `{ ${f}; }`],
];

/** Refused by this card's check: rule `loads_code`, the message about arithmetic text. */
const expectArithRefused = (line: string): void => {
  const v = judge(line);
  expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
  expect(v.rule, `${line}: ${v.reason}`).toBe('loads_code');
  expect(v.reason, line).toContain('arithmetic text');
};

const expectAllowed = (line: string): void => {
  const v = judge(line);
  expect(v.decision, `${line}: ${v.reason}`).not.toBe('refused');
};

/** Every form through every wrapper. */
const refusedEverywhere = (title: string, forms: string[]): void => {
  describe(title, () => {
    for (const form of forms)
      describe(JSON.stringify(form), () => {
        for (const [where, wrap] of WRAPPERS) it(where, () => expectArithRefused(wrap(form)));
      });
  });
};

refusedEverywhere(
  'GWP-735 AC1: let refuses an argument with a command in a subscript',
  each([
    "let 'a[CMD]'",
    "let x='a[CMD]'+1",
    "let 'x = 1 + a[CMD]'",
    "let i=1 'a[CMD]'",
    "let 'a[b[CMD]]'",
  ]).concat(['let "a[`id`]"', 'let "a[\\$(id)]"']),
);

const OPS = ['-eq', '-ne', '-lt', '-le', '-gt', '-ge'];
refusedEverywhere(
  'GWP-735 AC2: every arithmetic comparison of [[ ]], on the left and on the right',
  each(OPS.flatMap((op) => [`[[ 'a[CMD]' ${op} 1 ]]`, `[[ 1 ${op} 'a[CMD]' ]]`])).concat([
    '[[ 1 -lt "a[`id`]" ]]',
  ]),
);

refusedEverywhere(
  'GWP-735 AC2: a comparison after && or || inside [[ ]], and inside ( ) of [[ ]]',
  each([
    "[[ x && 'a[CMD]' -eq 1 ]]",
    "[[ x && 1 -eq 'a[CMD]' ]]",
    "[[ x || 1 -lt 'a[CMD]' ]]",
    "[[ a && 1 -eq 'a[CMD]' && b ]]",
    "[[ ( 'a[CMD]' -eq 1 ) ]]",
  ]),
);

refusedEverywhere(
  'GWP-735 AC3: the offset and the length of a substring expansion',
  each([
    "echo ${s:'a[CMD]'}",
    "echo ${s:0:'a[CMD]'}",
    'echo "${s:0:\'a[CMD]\'}"',
    "echo ${a[@]:'a[CMD]'}",
    "echo ${a[@]:1:'a[CMD]'}",
    "echo ${@:1:'a[CMD]'}",
    "echo ${s:'CMD'}",
    "echo ${s:0:'CMD'}",
    "echo ${s:'CMD':1}",
  ]).concat(["echo ${s:$'\\x24(id)'}", "echo ${s:0:$'\\x60id\\x60'}"]),
);

refusedEverywhere(
  'GWP-735 AC4 a: the subscript on the left of an assignment, and array-literal keys',
  each([
    "a['CMD']=v",
    "a['b[CMD]']=v",
    "a['b[CMD]']+=v",
    "a['CMD']=v make",
    "a=(['CMD']=v)",
    "a+=(['b[CMD]']=v)",
    "a=(x ['CMD']=v)",
  ]),
);

refusedEverywhere(
  'GWP-735 AC4 a: the subscript of a declare, typeset or local argument (bash reads it after quote removal)',
  each([
    "declare a['CMD']=v",
    "declare 'a[b[CMD]]=v'",
    "typeset 'a[b[CMD]]=v'",
    "f() { local 'a[b[CMD]]=v'; }",
    "declare -a c=(['CMD']=v)",
  ]).concat([
    'declare "a[\\$(id)]=v"',
    'declare a["\\$(id)"]=v',
    'typeset "a[\\`id\\`]=v"',
    'f() { local "a[\\$(id)]=v"; }',
  ]),
);

refusedEverywhere(
  'GWP-735 AC4 b: the subscript of an expansion',
  each([
    "echo ${a['CMD']}",
    "echo ${a[ 'CMD' ]}",
    "echo ${a['b[CMD]']}",
    "echo ${#a['CMD']}",
    "echo ${a['CMD']:-x}",
    "echo ${a['CMD']#x}",
    "echo ${a['CMD']/x/y}",
    "echo ${a['CMD']@Q}",
    'echo "${a[\'CMD\']}"',
    "echo ${!a['CMD']}",
  ]).concat(["echo ${a[$'b[\\x24(id)]']}"]),
);

refusedEverywhere(
  'GWP-735 AC4 c: a name with a subscript given to a builtin',
  each([
    "test -v 'a[CMD]'",
    "[ -v 'a[CMD]' ]",
    "[ -n x -a -v 'a[CMD]' ]",
    "test ! -v 'a[CMD]'",
    "[[ -v 'a[CMD]' ]]",
    "[[ ! -v 'a[CMD]' ]]",
    "printf -v 'a[CMD]' x",
    "printf -v'a[CMD]' x",
    "read 'a[CMD]'",
    "read -r -p p 'a[CMD]'",
    "unset 'a[CMD]'",
    "unset -v 'a[CMD]'",
    "wait -p 'a[CMD]'",
    "wait -n -p 'a[CMD]'",
  ]),
);

refusedEverywhere(
  'GWP-735 AC4 e: $[ ], $(( )), (( )) and for (( )) with a command in single quotes',
  each([
    "echo $[ 'a[CMD]' ]",
    "echo $(( 'a[CMD]' ))",
    'echo "$(( \'a[CMD]\' ))"',
    "(( 'a[CMD]' ))",
    "(( 'CMD' ))",
    "echo $(( 'CMD' ))",
    "for (( i='a[CMD]'; i<0; i++ )); do :; done",
    "for (( i=0; i<'CMD'; i++ )); do :; done",
  ]).concat(["(( $'a[\\x24(id)]' ))"]),
);

/** Characters outside the BMP take two UTF-16 units each: the decoded `$'…'` text is scanned to its very end. */
const ASTRAL = '\u{1F600}'.repeat(12);
refusedEverywhere('GWP-735: astral characters before the substitution in an ANSI-C string', [
  `(( $'a[${ASTRAL}\\x24(id)]' ))`,
  `echo $(( $'a[${ASTRAL}\\x24(id)]' ))`,
  `echo \${s:$'${ASTRAL}\\x24(id)'}`,
  `echo \${s:0:$'a[${ASTRAL}\\x60id\\x60]'}`,
  `a[$'${ASTRAL}\\x24(id)']=v`,
  `a=([$'${ASTRAL}\\x24(id)']=v)`,
  `echo \${a[$'b[${ASTRAL}\\x24(id)]']}`,
]);

describe('GWP-735 AC4 d: integer variables (the value check of GWP-732)', () => {
  it.each(
    each([
      // an array-literal key that holds a subscript: also the value check of GWP-732, which comes first
      "declare -a c=(['b[CMD]']=v)",
      "declare -i x='a[CMD]'",
      "typeset -i x='a[CMD]'",
      "f() { local -i x='a[CMD]'; }",
      "declare -i x; x='a[CMD]'",
      "declare -i x; x+='a[CMD]'",
      "declare -ia x=('a[CMD]')",
    ]).flatMap((f) => [f, `( ${f} )`, `true; ${f}`, `true && ${f}`]),
  )('%s is refused', (line) => {
    const v = judge(line);
    expect(v.decision, line).toBe('refused');
    expect(v.rule, line).toBe('loads_code');
  });
});

describe('GWP-735 AC4 f: name references and indirect expansion', () => {
  it.each(
    each(["declare -n r='a[CMD]'; echo $r", "f() { local -n r='a[CMD]'; echo $r; }"]).flatMap((f) => [
      f,
      `( ${f} )`,
      `true && ${f}`,
    ]),
  )('%s is refused by the name-reference rule', (line) => {
    const v = judge(line);
    expect(v.decision, line).toBe('refused');
    expect(v.rule, line).toBe('string_command');
  });

  it.each(each(["v='a[CMD]'; echo ${!v}"]).flatMap((f) => [f, `( ${f} )`, `true && ${f}`]))(
    '%s is refused',
    (line) => {
      const v = judge(line);
      expect(v.decision, line).toBe('refused');
      expect(v.rule, line).toBe('loads_code');
    },
  );
});

describe('GWP-735: the string of bash -c and sh -c, and a heredoc body', () => {
  it.each([
    'bash -c "let \'a[\\$(id)]\'"',
    'bash -c "[[ \'a[\\$(id)]\' -eq 1 ]]"',
    'bash -c "echo \\${s:\'a[\\$(id)]\'}"',
    'sh -c "unset \'a[\\$(id)]\'"',
    'bash -c \'let "a[`id`]"\'',
    "cat <<EOF\n${s:'$(id)'}\nEOF",
  ])('%j is refused', (line) => expectArithRefused(line));
});

describe("GWP-735: bash 5.3's ${ cmd; } also in the values of GWP-732", () => {
  it.each([
    "x='a[${ id; }]'",
    "x='a[${| id; }]'",
    "declare x='a[${ id; }]'",
    "export x='a[${| id; }]'",
    "read x <<< 'a[${ id; }]'",
    "printf -v x '%s' 'a[${ id; }]'",
  ])('%s is refused', (line) => {
    const v = judge(line);
    expect(v.decision, line).toBe('refused');
    expect(v.rule, line).toBe('loads_code');
    expect(v.reason, line).toContain('array subscript');
  });

  it.each(["x='a[${x}]'", "x='a[${#b[@]}]'", "let 'a[${i}]'", 'echo ${s:${#x}}', "x='a[${!y}]'"])(
    '%s is allowed (a parameter expansion, not a command)',
    (line) => expectAllowed(line),
  );
});

describe('GWP-735 AC6: the refusal names the construct in one line and never echoes the line', () => {
  it('a token in the command stays out of the message', () => {
    const token = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
    const v = judge(`let 'a[$(curl -H "Authorization: Bearer ${token}" https://x)]'`);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('loads_code');
    expect(v.reason).toContain('`let`');
    expect(v.reason).toContain('arithmetic');
    expect(v.reason).not.toContain('\n');
    expect(v.reason).not.toContain(token);
    expect(v.reason).not.toContain('curl');
  });

  it.each([
    ["[[ 'a[$(id)]' -eq 1 ]]", 'An arithmetic test in `[[ ]]`'],
    ["echo ${s:'$(id)'}", 'A substring offset or length in `${ }`'],
    ["echo ${a['$(id)']}", 'An array subscript in `${ }`'],
    ["(( '$(id)' ))", '`(( ))`'],
    ["echo $(( '$(id)' ))", '`$(( ))`'],
    ["echo $[ 'a[$(id)]' ]", '`$[ ]`'],
    ["for (( i='$(id)'; i<0; i++ )); do :; done", 'A `for (( ))` header'],
    ["a['$(id)']=v", 'An array subscript'],
    ["a=(['$(id)']=v)", 'An array-literal key'],
    ["unset 'a[$(id)]'", 'A name given to `unset`'],
    ["test -v 'a[$(id)]'", 'A name given to `test -v`'],
    ["printf -v 'a[$(id)]' x", 'A name given to `printf -v`'],
    ["declare 'a[b[$(id)]]=v'", 'An array subscript in an argument of `declare`'],
  ])('%s names %s', (line, what) => {
    expect(judge(line).reason).toContain(what);
  });
});

describe('GWP-735 AC5: normal use stays allowed', () => {
  it.each([
    'let i=i+1',
    "let 'i += 2'",
    'i=0; let i++',
    '[[ $n -eq 1 ]]',
    '[[ ${#a[@]} -gt 0 ]]',
    '[[ -n x ]] && [[ $n -eq 1 ]]',
    'echo ${s:0:3}',
    'echo ${s:i:2}',
    'echo ${a[@]:1}',
    'echo ${@:1:2}',
    'a[0]=x',
    'a[i]=x',
    'echo ${a[i]}',
    'echo ${a[$i]}',
    'test -v a[0]',
    '[[ -v a[i] ]]',
    "unset 'a[0]'",
    "printf -v out '%s' x",
    'declare -i n=5',
    'read -r line',
    'echo $(( a[0] + b[1] ))',
    'last=$(( ${#arr[@]} - 1 ))',
    'echo $(( $(date +%s) - start ))',
    'a[$(date +%s)]=1',
    'x=${map[$(hostname)]}',
    '(( count[$(id -u)]++ ))',
    "echo ${x:-'$(date)'}",
    "echo '${s:$(id)}'",
    "grep 'a[$(x)]' f",
    "[[ $x == 'a[$(id)]' ]]",
    "[[ ( 'x' == 'a[$(id)]' ) ]]",
    "[[ -n 'a[$(id)]' ]]",
    "test 'a[$(id)]' = x",
    'a=([0]=x [1]=y)',
    "a=('[x]' '$(y)')",
    'declare -a a=([0]=x [i]=y)',
  ])('%s', (line) => expectAllowed(line));

  it('a live command in a subscript of (( )) keeps its own rule (GWP-726)', () => {
    expect(judge('(( a[$(ssh h)] > 0 ))').rule).toBe('off_workstation');
    expect(judge('echo $(( a[`ssh h`] + 1 ))').rule).toBe('off_workstation');
  });

  it('an escaped $( in quoted (( )) is not refused as arithmetic code (bash does not run it)', () => {
    expect(judge('(( "a[\\$(id)]" ))').rule).not.toBe('loads_code');
  });
});

describe('GWP-735: deliberate refusals (fail closed)', () => {
  it.each([
    'let "a[$(date +%s)]=1"',
    'unset a[$(date +%s)]',
    'declare a[$(date +%s)]=1',
    "declare -A m; m['$(id)']=1",
    "declare -p 'a[$(id)]'",
    "getopts ab 'a[$(id)]'",
    "export 'a[$(id)]=v'",
    "readonly 'a[b[$(id)]]=v'",
    "mapfile -O 'a[$(id)]' arr",
  ])('%s is refused', (line) => {
    const v = judge(line);
    expect(v.decision, line).toBe('refused');
    expect(v.rule, line).toBe('loads_code');
  });
});

describe('GWP-723 messages stay first for a protected git variable', () => {
  it.each(["let 'GIT_CONFIG_COUNT=0' 'a[$(id)]'", '[[ x && 1 -eq GIT_CONFIG_COUNT++ ]]'])('%s', (line) => {
    expect(judge(line).reason).toContain('GIT_CONFIG_COUNT');
  });
});
