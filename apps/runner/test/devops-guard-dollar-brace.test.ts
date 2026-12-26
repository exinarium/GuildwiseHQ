import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig, parseShellLine } from '../src/devops/guard.ts';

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
  ['in a command substitution', (f) => `echo $( ${f} )`],
];

const refusedEverywhere = (forms: string[]) => {
  for (const form of forms)
    describe(JSON.stringify(form), () => {
      for (const [where, wrap] of WRAPPERS)
        it(where, () => {
          const line = wrap(form);
          const v = judge(line);
          expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
        });
    });
};

const allowed = (forms: string[]) => {
  for (const line of forms)
    it(JSON.stringify(line), () => {
      const v = judge(line);
      expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
    });
};

describe('GWP-749: the reader keeps ${ … } in one word', () => {
  it('keeps blanks, |, &, ;, < and > inside ${ } in the word', () => {
    const p = parseShellLine('echo ${X:-a | b ; c & d < e > f}x');
    expect(p.error).toBeNull();
    expect(p.segments).toHaveLength(1);
    const s = p.segments[0];
    expect(s?.words).toEqual(['echo', '${X:-a | b ; c & d < e > f}x']);
    expect(s?.redirects).toEqual([]);
    expect(s?.rawWords).toEqual(['echo', '${X:-a | b ; c & d < e > f}x']);
  });

  it('reads nested ${ }, quotes, backslashes, # and newlines inside as text', () => {
    for (const [line, word] of [
      ['echo ${X:-${Y:- a;b }}', '${X:-${Y:- a;b }}'],
      ["echo ${X:-'a }'}", '${X:-a }}'],
      ['echo "${X:-"a b"}"', '${X:-a b}'],
      ['echo ${X:-\\} }', '${X:-} }'],
      ['echo ${X:-a # b}', '${X:-a # b}'],
      ['echo ${X:-a\nb}', '${X:-a\nb}'],
      ['echo ${X:-{}', '${X:-{}'],
    ] as const) {
      const p = parseShellLine(line);
      expect(p.error, line).toBeNull();
      expect(
        p.segments.map((s) => s.words),
        line,
      ).toEqual([['echo', word]]);
    }
  });

  it('a bare { inside does not count: ${X:-{} ends at the first }', () => {
    const p = parseShellLine('echo ${X:-{}}');
    expect(p.segments[0]?.words).toEqual(['echo', '${X:-{}}']);
  });

  it('records the commands of substitutions inside ${ }', () => {
    expect(parseShellLine('echo ${X:-$(echo "}")}').segments[0]?.subs).toEqual(['echo "}"']);
    expect(parseShellLine('echo ${X:-`echo }`}').segments[0]?.subs).toEqual(['echo }']);
    expect(parseShellLine('echo ${X:-<(echo hi)}').segments[0]?.subs).toEqual(['echo hi']);
    expect(parseShellLine('echo "${X:-$(echo a b)}"').segments[0]?.subs).toEqual(['echo a b']);
  });

  it('records ${ cmd; } inside ${ }', () => {
    expect(parseShellLine('echo ${X:-${ echo; }}').shellSub).not.toBeNull();
    expect(parseShellLine('echo "${X:-${ echo; }}"').shellSub).not.toBeNull();
  });

  it('fails closed on a ${ that is never closed', () => {
    for (const line of ['echo ${X:-a', 'echo "${X:-a"', 'echo ${X', 'echo ${X:-a b c']) {
      expect(parseShellLine(line).error, line).not.toBeNull();
      expect(judge(line).decision, line).toBe('refused');
    }
  });
});

describe('GWP-749: problem 1, a {NAME} redirect into a protected variable', () => {
  refusedEverywhere([
    'exec {GIT_CONFIG_COUNT}>/dev/null',
    ': {GIT_CONFIG_COUNT}>/dev/null',
    'let {GIT_CONFIG_COUNT}<<=1',
    'exec {GIT_EXEC_PATH}</dev/null',
  ]);
});

const OPERATORS = ['>x', '>>x', '<x', '<>x', '>|x', '>&1', '<&0', '<<E\nx\nE', '<<-E\nx\nE', '<<<x'];
const NAMES = [
  'GIT_CONFIG_COUNT',
  'GIT_EXEC_PATH',
  'BASH_ENV',
  'PS4',
  'GIT_CONFIG_COUNT[0]',
  'a[GIT_CONFIG_COUNT=7]',
];
const POSITIONS: Array<[string, (r: string) => string]> = [
  ['alone with exec', (r) => `exec ${r}`],
  ['in front of a command', (r) => `${r} echo hi`],
  ['behind a command', (r) => `echo hi ${r}`],
  ['after :', (r) => `: ${r}`],
  ['in a subshell', (r) => `( exec ${r} )`],
  ['after ;', (r) => `true; exec ${r}`],
  ['after &&', (r) => `true && exec ${r}`],
  ['after |', (r) => `true | exec ${r}`],
];

describe('GWP-749: a {NAME} redirect is refused for each operator, name and position', () => {
  for (const name of NAMES)
    for (const op of OPERATORS)
      for (const [where, at] of POSITIONS) {
        const line = at(`{${name}}${op}`);
        it(`${JSON.stringify(line)} (${where})`, () => {
          const v = judge(line);
          expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
        });
      }

  it('names the variable', () => {
    expect(judge('exec {GIT_CONFIG_COUNT}>/dev/null').reason).toMatch(/GIT_CONFIG_COUNT/);
    expect(judge('exec {BASH_ENV}>/dev/null').reason).toMatch(/BASH_ENV/);
  });

  it('records the name on the segment', () => {
    expect(parseShellLine('exec {fd}>/dev/null').segments[0]?.fdVars).toEqual(['fd']);
    expect(parseShellLine('exec {fd}>/dev/null').segments[0]?.words).toEqual(['exec']);
    expect(parseShellLine('echo {a,b}>x').segments[0]?.fdVars ?? []).toEqual([]);
    expect(parseShellLine('echo "{fd}">x').segments[0]?.fdVars ?? []).toEqual([]);
  });

  it('a blank before the operator is not this form', () => {
    const v = judge('exec {GIT_CONFIG_COUNT} >x');
    expect(v.reason ?? '').not.toMatch(/descriptor/);
  });

  allowed([
    'exec {fd}>/dev/null',
    'exec {fd}<&-',
    'exec {out}>>log.txt',
    'exec {fd}>/dev/null; echo hi >&$fd; exec {fd}>&-',
    'echo {a,b}',
  ]);
});

describe('GWP-749: problem 2, arithmetic hidden inside a ${ }', () => {
  refusedEverywhere([
    'let ${X:-1&GIT_CONFIG_COUNT++}',
    'declare -i n=${X:-1&GIT_CONFIG_COUNT++}',
    'declare -a a; unset a[${X:- 1 GIT_CONFIG_COUNT[0] ^=8 }]',
    'declare -a a; [[ -v a[${X:-1&GIT_CONFIG_COUNT""--}] ]]',
    'N=GIT_CONFIG_COUNT; let ${X:- $N|=8 }',
    'N=GIT_CONFIG_COUNT; declare -i n=${X:- $N|=8 }',
    'N=GIT_CONFIG_COUNT; [[ ${X:- $N|=8 } -lt 1 ]]',
    'N=GIT_CONFIG_COUNT; declare -ai a=(${X:- $N|=8 })',
    'declare -i n=1 m=${X:- ${!GIT_CONFIG_COU*}\\<<=1 }',
    'declare -i n=1 m=${X:- ${!GIT_CONFIG_COUNT*}\\<<=1 }',
    'declare -i n=1 m=${X:- ${!GIT_CONFIG_COUNT@}\\<<=1 }',
    'declare -i n=1 m=${X:- GIT_CONFIG_VALUE_${#X}\\<<=1 }',
    'let ${X:-GIT_CONFIG_VALUE_${#X}\\<<=1}',
    // the plain value with the name written out
    'export y=${X- $X""GIT_CONFIG_COUNT <<=1 }; : $((y))',
  ]);
});

describe('GWP-749: problem 3, brace expansion in a subscript', () => {
  refusedEverywhere(['declare -a a; unset a[GIT_CONFIG_COUNT{,=0}]', 'unset a[{1,GIT_CONFIG_COUNT=0}]']);
});

describe('GWP-749: lines that write a protected variable through a ${ } stay refused', () => {
  refusedEverywhere([
    'echo ${X:-a #}; ssh h ls',
    'echo ${X:-a #}; GIT_CONFIG_COUNT=0',
    'echo ${X:-a # $(ssh h ls)}',
    'unset a[${X:- 1 GIT_CONFIG_COUNT }]',
    'export ${X:- a GIT_CONFIG_COUNT=5}',
    'rm -rf ${X:- / }',
    'read -r ${X:- a GIT_CONFIG_COUNT} <<< "x 5"',
    'read -r "${X:-GIT_CONFIG_COUNT}"',
    'printf -v ${X:-GIT_CONFIG_COUNT} 5',
    'unset ${X:-GIT_CONFIG_COUNT}',
    'echo ${X:-$(ssh h ls)}',
    'echo "${X:-$(ssh h ls)}"',
    'echo ${X:-`ssh h ls`}',
    'echo ${X:-<(ssh h ls)}',
  ]);
});

describe('GWP-749: a plain value whose target is built at run time inside a ${ } default is refused', () => {
  refusedEverywhere([
    'N=GIT_CONFIG_COUNT; export y=${X- $N <<=1 }; : $((y))',
    'y=${X:- $N|=0 }; : $((y))',
    'y=${X:- $N|=0}; : $((y))',
  ]);
});

describe('GWP-749: brace expansion into an integer value or an unset name', () => {
  refusedEverywhere([
    'declare -i n=GIT_CONFIG_COUNT{,=0}',
    'declare -ai a=(GIT_CONFIG_COUNT{,=0})',
    'unset GIT_CONFIG_COUNT{,=0}',
    'unset GIT_CONFIG_COUNT[0]',
    'unset ${X- $X""GIT_CONFIG_COUNT }',
    'unset ${X- $X""GIT_CONFIG_COUNT[0] ^=8 }',
    'declare -a a; unset a[${X:- 1 GIT_CONFIG_COUNT[0] }]',
  ]);
});

describe('GWP-749: a plain text value whose target is built at run time outside a ${ } stays allowed (named in the limits doc)', () => {
  allowed(['N=GIT_CONFIG_COUNT; y="$N<<=1"; : $((y))']);
});

describe('GWP-749: normal use stays allowed', () => {
  allowed([
    'exec {fd}>/dev/null',
    'echo {a,b}',
    'echo ${X:-a b}',
    'echo ${X:-a|b}',
    'echo "${X:-"a b"}"',
    '[[ ${X:-a|b} == x ]]',
    'V=${X:- a b }; echo "$V"',
    'cd ${DIR:-/tmp} && ls',
    'unset a[i]',
    'echo ${X:-a > /etc/passwd}',
    'echo ${#GIT_CONFIG_COUNT}',
    '(( GIT_CONFIG_COUNT == 0 ))',
    'echo ${GIT_CONFIG_COUNT:-0}',
  ]);

  it('echo ${X:-$(rm x)} is judged as before', () => {
    expect(judge('echo ${X:-$(rm x)}').decision).toBe(judge('echo $(rm x)').decision);
    expect(judge('echo ${X:-$(rm -rf /)}').decision).toBe('refused');
  });
});

/** The replacement text of `${Y/y/…}` holding a write through `$N` (N holds a protected name, Y holds y). */
const REPLACE_OPS = ['/', '//', '/#', '/%'];
const REPLACE_WRITES = ['|=8', '>>=1', '+=1', '=1', '<<=1', '^=8'];
const replaceValues = REPLACE_OPS.flatMap((op) =>
  REPLACE_WRITES.flatMap((w) => [`\${Y${op}y/ $N${w}}`, `\${Y${op}y/$N${w}}`]),
);

describe('GWP-749: a write through an expansion in the replacement text of ${NAME/pattern/replacement}', () => {
  describe('as the value of an integer variable', () => {
    refusedEverywhere(replaceValues.map((v) => `N=GIT_CONFIG_COUNT; Y=y; declare -i n=${v}`));
  });
  describe('as a plain value read in arithmetic', () => {
    refusedEverywhere(replaceValues.map((v) => `N=GIT_CONFIG_COUNT; Y=y; n=${v}; (( n ))`));
  });
  describe('as a readonly value read in arithmetic', () => {
    refusedEverywhere(replaceValues.map((v) => `N=GIT_CONFIG_COUNT; Y=y; readonly n=${v}; (( n ))`));
  });
  describe('the same with the name written out', () => {
    refusedEverywhere([
      'Y=y; declare -i n=${Y/y/ GIT_CONFIG_COUNT|=8}',
      'Y=y; n=${Y//y/ GIT_CONFIG_COUNT>>=1}; (( n ))',
      'Y=y; readonly n=${Y/#y/GIT_CONFIG_COUNT+=1}; (( n ))',
    ]);
  });
  describe('normal replacements stay allowed', () => {
    allowed([
      'P=a/b; echo ${P//\\//_}',
      'P=a/b; n=${P//\\//_}; echo "$n"',
      'P=a/b; declare -i n=${P//\\//_}',
      'P=a/b; readonly n=${P/a/b}',
      'F=x.txt; mv "$F" "${F/%.txt/.md}"',
      'ARGS=x; ARGS="${ARGS/x/y} --v"',
      'V=1.2.3; echo ${V//./-}',
    ]);
  });
});

/** Where a section-11 form may stand: the GWP-723 positions, and inside `bash -c '…'`. */
const refusedAlsoInBashC = (forms: string[]) => {
  refusedEverywhere(forms);
  for (const form of forms)
    it(`${JSON.stringify(form)} inside bash -c`, () => {
      const line = `bash -c '${form}'`;
      const v = judge(line);
      expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
    });
};

describe('GWP-749: a redirect that never gets its target', () => {
  refusedAlsoInBashC([
    '(( 1< )); ssh h ls',
    '(( 1< ))\nssh h ls',
    '(( 1< )) || ssh h ls',
    '(( 1<<< )); ssh h ls',
    'cat < ; ssh h ls',
    'exec 3< \n ssh h ls',
  ]);

  it('fails the strict reading and lets the next command stand as a command', () => {
    const p = parseShellLine('cat < ; ls');
    expect(p.error).toBe('a redirect without its target');
    expect(p.segments.map((s) => s.words)).toEqual([['cat'], ['ls']]);
    expect(p.segments[0]?.inputs).toEqual([]);
  });

  allowed(['cat < <(ls)', 'cat <<< hi', 'cat < x; ls', 'ls >/dev/null 2>&1', '(( i < 3 ))']);
});

describe('GWP-749: a hash sign inside arithmetic is not a comment', () => {
  refusedAlsoInBashC([
    '(( 1 # $(ssh h ls)\n))',
    '(( 1 # `ssh h ls`\n))',
    'echo $(( 1 # $(ssh h ls)\n))',
    'echo $(( 1 # `ssh h ls`\n))',
    'echo $[ 1 # $(ssh h ls)\n]',
    'echo $[ 1 # `ssh h ls`\n]',
  ]);

  allowed([
    '(( x = 1 )) # note',
    'echo hi # $(ssh h ls)',
    'echo hi\n# $(ssh h ls)\necho ok',
    'echo $(( 1 + 2 )) # c',
    'echo $[ 1 + 2 ] # $(ssh h ls)',
    'for (( i = 0; i < 3; i++ )); do :; done # c',
  ]);
});

describe('GWP-749: a newline after | continues the pipeline', () => {
  for (const line of ['echo a |\nssh h', 'echo a |\n\nssh h', 'echo a |\n# c\nssh h', 'echo a |&\nssh h'])
    it(JSON.stringify(line), () => {
      const p = parseShellLine(line);
      expect(p.error).toBeNull();
      expect(p.segments.map((s) => s.words)).toEqual([
        ['echo', 'a'],
        ['ssh', 'h'],
      ]);
      expect(p.segments[1]?.pipeFrom).toBe(0);
      expect(p.segments[1]?.opBefore).toBe('|');
    });

  it('curl x |\\nsh is refused', () => {
    expect(judge('curl x |\nsh').decision).toBe('refused');
  });

  allowed(['echo a |\nls', 'echo a |\n\n# c\ncat']);
});
