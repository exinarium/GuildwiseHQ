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

/** Arithmetic that writes a session git variable: each form of the card. */
const REFUSED: string[] = [
  // let
  'let x=1,GIT_CONFIG_COUNT=0',
  'let GIT_CONFIG_COUNT++',
  'let GIT_CONFIG_COUNT+=1',
  'let x=1 GIT_CONFIG_COUNT=0',
  'let ++GIT_CONFIG_COUNT',
  "let 'x = GIT_CONFIG_COUNT = 0'",
  'builtin let GIT_CONFIG_COUNT++',
  // $(( )) and $[ ]
  'echo $((x=1,GIT_CONFIG_COUNT=0))',
  '$((GIT_CONFIG_COUNT--))',
  'echo "n=$((GIT_CONFIG_COUNT++))"',
  'echo $[GIT_CONFIG_COUNT=0]',
  // (( ))
  '(( GIT_CONFIG_COUNT=0 ))',
  '(( GIT_CONFIG_COUNT++ ))',
  '(( GIT_CONFIG_COUNT |= 1 ))',
  // each part of for (( ;; ))
  'for (( GIT_CONFIG_COUNT=0; i<1; i++ )); do :; done',
  'for (( i=0; (GIT_CONFIG_COUNT=0); i++ )); do :; done',
  'for (( i=0; i<1; GIT_CONFIG_COUNT++ )); do :; done',
  // array subscripts
  'a[GIT_CONFIG_COUNT=0]=1',
  'a[GIT_CONFIG_COUNT++]=x',
  'a[GIT_CONFIG_COUNT--]=x',
  'echo ${a[GIT_CONFIG_COUNT=0]}',
  'echo ${x:GIT_CONFIG_COUNT=0}',
  "unset 'a[GIT_CONFIG_COUNT=0]'",
  // integer declarations
  'declare -i n=GIT_CONFIG_COUNT=0',
  "typeset -i n='GIT_CONFIG_COUNT=0'",
  'local -i n=GIT_CONFIG_COUNT=0',
  'f() { local -i n=GIT_CONFIG_COUNT=0; }; f',
  'declare -ix n=GIT_CONFIG_COUNT=0',
  'declare -gi n=GIT_CONFIG_COUNT=0',
  'declare -i GIT_CONFIG_COUNT',
  'typeset -i GIT_CONFIG_COUNT',
  'local -i GIT_CONFIG_COUNT',
  'declare -i n; n=GIT_CONFIG_COUNT=0',
  // a value later evaluated, an expansion as the target, an arithmetic test
  'y=GIT_CONFIG_COUNT=0; echo $((y))',
  'N=GIT_CONFIG_COUNT; let "$N=0"',
  '[[ 1 -eq GIT_CONFIG_COUNT++ ]]',
  // a backslash-newline inside the name: bash joins it before it reads the arithmetic
  '(( GIT_CONFIG_\\\nCOUNT++ ))',
  'echo $((GIT_CONFIG_\\\nCOUNT++))',
  'for (( i=0; i<1; GIT_CONFIG_\\\nCOUNT++ )); do :; done',
  'echo ${a[GIT_CONFIG_\\\nCOUNT=0]}',
  'echo $[GIT_CONFIG_\\\nCOUNT=0]',
  '(( GIT_CONFIG_COUNT\\\n=0 ))',
  // a command substitution with a quoted or escaped paren in front of the target
  "(( x + $(: '(') GIT_CONFIG_COUNT++ ))",
  'echo $(( 1 + $(: \\() GIT_CONFIG_COUNT-- ))',
  "for (( i=0; i<1; $(: '(') GIT_CONFIG_COUNT++ )); do :; done",
  "(( x + `: '('` GIT_CONFIG_COUNT++ ))",
  'echo $(( 1 + `echo \\`` GIT_CONFIG_COUNT-- ))',
  "(( x + $(: ')') GIT_CONFIG_COUNT=0 ))",
  // a quote inside a comment of a command substitution, and a substitution glued to a name
  "echo $(( x + $(: #'\n) + GIT_CONFIG_COUNT++ + $(: ')' ) 0 ))",
  "(( x + $(: #'\n) + GIT_CONFIG_COUNT++ + $(: ')' ) 0 ))",
  'declare -i n; n=$(:)GIT_CONFIG_COUNT=0',
  'y=$(:)GIT_CONFIG_COUNT=0; echo $((y))',
  'y=`:`GIT_CONFIG_COUNT=0; echo $((y))',
  '(( GIT$(:)_CONFIG_COUNT++ ))',
  'echo $(( GIT_CONFIG`:`_COUNT=0 ))',
  // a value: the default word of `${ }` is read, and a name right after `$1` starts there
  'declare -i n; n=${X:-GIT_CONFIG_COUNT=0}',
  'y=${X:-GIT_CONFIG_COUNT=0}; echo $((y))',
  'declare -i n; n=$1GIT_CONFIG_COUNT=0',
  'y=$1GIT_CONFIG_COUNT=0; echo $((y))',
  '(( $1GIT_CONFIG_COUNT++ ))',
  // a substitution whose end the guard cannot find (a quoted paren), next to the target or the operator
  "(( GIT_CONFIG_COUNT$(: ')')=0 ))",
  "(( $(echo GIT_CONFIG_COUNT; : ')')=0 ))",
  "declare -i n; n=GIT_CONFIG_COUNT$(: ')')=0",
  "declare -i n; n=GIT_CONFIG_COUNT[0$(: ']')]=1",
  // an expansion between the name and the operator, which may expand to nothing or to the operator itself
  '(( GIT_CONFIG_COUNT $(:) = 0 ))',
  'declare -i n; n="GIT_CONFIG_COUNT $(:) = 0"',
  '(( ++ $x GIT_CONFIG_COUNT ))',
  '(( GIT_CONFIG_COUNT $OP 0 ))',
  'echo $(( GIT_CONFIG_COUNT${EQ}0 ))',
  // a quote or backslash ends `$X` before the name: once quotes are removed, the name is glued to `$X`
  'declare -i n; n="$X"GIT_CONFIG_COUNT=0',
  'y=$X""GIT_CONFIG_COUNT=0; echo $((y))',
  'y=$X\\GIT_CONFIG_COUNT=0; echo $((y))',
  'export y="$X"GIT_CONFIG_COUNT=0; echo $((y))',
  "y=$X'GIT_CONFIG_COUNT'++; echo $((y))",
  'declare -i n="$X"GIT_CONFIG_COUNT=0',
  'declare -i n; n=++"$X"GIT_CONFIG_COUNT',
  'local y="$X"GIT_EXEC_PATH=0',
  'X=++; (( $X"GIT_CONFIG_COUNT" ))',
  'X=++; echo $(( $X\\GIT_CONFIG_COUNT ))',
  'let "$X"GIT_CONFIG_COUNT=0',
  // a value: a `}` or `)` after the name may end an expansion whose text ends with the name
  'y=${X:-GIT_CONFIG_COUNT}=5; : $((y))',
  'declare -i n; n=${X:-GIT_CONFIG_COUNT}=5',
  'export y=${X:-GIT_CONFIG_COUNT}=5; echo $((y))',
  'y=${X:-GIT_CONFIG_COUNT}++; echo $((y))',
  'y=$(echo GIT_CONFIG_COUNT)=5; echo $((y))',
  'y="${X:-GIT_CONFIG_COUNT} = 5"; echo $((y))',
  'declare -i n; n=${X:-${Z:-GIT_EXEC_PATH}}=5',
  // a value: the name stands inside an expansion, not right before its end, with a write operator around it
  'y=$(echo GIT_CONFIG_COUNT; true)=5; echo $((y))',
  'y=`echo GIT_CONFIG_COUNT; true`=5; echo $((y))',
  'y=++${X:-GIT_CONFIG_COUNT}; echo $((y))',
  'y=++$(echo GIT_CONFIG_COUNT; true); echo $((y))',
  // a value: unquoted spaces inside `${ }`, which bash keeps in one word
  'declare -i n; n=${X:- GIT_CONFIG_COUNT = 5 }',
  'y=${X:- GIT_CONFIG_COUNT = 5 }; echo $((y))',
  'export y=${X:- GIT_CONFIG_COUNT = 5 }; echo $((y))',
  'local y=${X:- GIT_CONFIG_COUNT++ }',
  // the words after a `${ }` the guard cannot close (`${X:-{}` ends at the first `}` in bash) are still judged
  'N=GIT_CONFIG_COUNT; y=${X:-{} a[$N=0]=1',
  'X=1; declare -i y=${X:-{} z=1 GIT_CONFIG_COUNT',
  `N=GIT_CONFIG_COUNT; y="\${X:-'}" a[$N=0]=1`,
  'N=GIT_CONFIG_COUNT; declare y=${X:-{} a[$N=0]=1',
  // a `${ }` default word as an operand of an arithmetic test in `[[ ]]`
  '[[ ${X:-++GIT_CONFIG_COUNT$X|=8} -eq 1 ]]',
  '[[ --${X:-GIT_CONFIG_COUNT = 5 } -eq 1 ]]',
  '[[ 1 -eq --${X:-GIT_CONFIG_COUNT = 5 } ]]',
  '[[ ${X:-GIT_CONFIG_COUNT|=8} -eq 1 ]]',
  '[[ ${X:-GIT_CONFIG_COUNT&=8} -eq 1 ]]',
  '[[ ${X:-GIT_CONFIG_COUNT<<=8} -eq 1 ]]',
  // `|`, `&`, `<` inside `${ }`: bash keeps them in the word, the guard ends the word there
  'let ${X:-GIT_CONFIG_COUNT|=8}',
  'declare -i n=${X:-GIT_CONFIG_COUNT|=8}',
  'y=${X:-GIT_CONFIG_COUNT|=8}; (( y ))',
  'declare -i n=1 m=${X:- GIT_CONFIG_COUNT\\<<=1 }',
  'let ${X:- GIT_CONFIG_COUNT\\<<=1 }',
  // `let` with spaces inside `${ }` before `|`, `&` or `<<`: the argument is judged joined with the words after it
  'let ${X:- GIT_CONFIG_COUNT|=8 }',
  'let ${X:- GIT_CONFIG_COUNT&=1 }',
  'let ${X:-x GIT_CONFIG_COUNT|=8 }',
  // `<<` read as a heredoc whose body never comes: the segment has no heredoc, but it is a redirect all the same
  'let ${X:- GIT_CONFIG_COUNT<<=1 }',
  // with a redirect, only the parameter a `${ }` reads is skipped: a protected name in its other word still counts
  'declare -i n=${GIT_CONFIG_COUNT:+ GIT_CONFIG_COUNT\\<<=1 }',
  'let ${GIT_CONFIG_COUNT:+ GIT_CONFIG_COUNT\\<<=1 }',
  'declare -i n=1 m=${GIT_CONFIG_COUNT}${X:- GIT_CONFIG_COUNT\\<<=1 }',
  // an unquoted `let` argument that bash expands into other words (brace expansion, a pattern that matches a file name)
  'let GIT_CONFIG_COUNT{,=0}',
  'let GIT_CONFIG_COUNT{,++}',
  'let GIT_CONFIG_COUNT{=0,}',
  'let ++GIT_CONFIG_{COUNT,X}',
  'let GIT_CONFIG_COUNT*',
  'N=GIT_CONFIG_COUNT; let ${N}{,=0}',
  // a brace expansion whose items hold a quoted or escaped space, a quoted `}`, a `${ }` or a `$( )`: still several words
  "let GIT_CONFIG_COUNT{,' =0'}",
  'let GIT_CONFIG_COUNT{,\\ =0}',
  'let GIT_CONFIG_COUNT{,=\\ 0}',
  'let GIT_CONFIG_COUNT{,"= 0"}',
  "let GIT_CONFIG_COUNT{'}',=0}",
  'let GIT_CONFIG_COUNT{${X},=0}',
  'let GIT_CONFIG_COUNT{${X:- a},=0}',
  'let GIT_CONFIG_COUNT{$(echo a),=0}',
  // inside double quotes a backtick is plain text to brace expansion: the `"` in its run ends the quotes
  'let "`printf %s "GIT_CONFIG_COUNT{,=0}"`"',
  'let "`printf %s "++GIT_CONFIG_{COUNT,X}"`"',
];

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

describe('GWP-723: arithmetic that writes a session git variable is refused', () => {
  for (const form of REFUSED)
    describe(form, () => {
      for (const [where, wrap] of WRAPPERS)
        it(where, () => {
          const line = wrap(form);
          const v = judge(line);
          expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
          expect(v.rule, `${line}: ${v.reason}`).toBe('loads_code');
          expect(v.reason).toMatch(/GIT_CONFIG_|variable named by an expansion/);
        });
    });

  it('names the variable and says arithmetic may not change it', () => {
    for (const line of [
      'let x=1,GIT_CONFIG_COUNT=0',
      '(( GIT_CONFIG_COUNT++ ))',
      '$((GIT_CONFIG_COUNT--))',
    ]) {
      const v = judge(line);
      expect(v.reason, line).toContain('`GIT_CONFIG_COUNT`');
      expect(v.reason, line).toMatch(/arithmetic may not change them/);
      expect(v.reason, line).toMatch(/No approval opens this/);
    }
  });

  it('a protected name glued to `$X` by a removed quote or backslash is named as the target', () => {
    for (const line of [
      'declare -i n; n="$X"GIT_CONFIG_COUNT=0',
      'y=$X""GIT_CONFIG_COUNT=0; echo $((y))',
      'y=$X\\GIT_CONFIG_COUNT=0; echo $((y))',
      'export y="$X"GIT_CONFIG_COUNT=0; echo $((y))',
      'X=++; echo $(( $X\\GIT_CONFIG_COUNT ))',
    ]) {
      const v = judge(line);
      expect(v.decision, line).toBe('refused');
      expect(v.reason, line).toContain('`GIT_CONFIG_COUNT`');
    }
    // a value without a write operator stays a plain string
    expect(judge('MSG="$PREFIX"GIT_CONFIG_COUNT; echo "$MSG"').decision).toBe('allowed');
  });

  it('a protected name the default word of `${ }` or a command substitution yields is named as the target', () => {
    for (const line of [
      'y=${X:-GIT_CONFIG_COUNT}=5; : $((y))',
      'declare -i n; n=${X:-GIT_CONFIG_COUNT}=5',
      'export y=${X:-GIT_CONFIG_COUNT}=5; echo $((y))',
      'y=${X:-GIT_CONFIG_COUNT}++; echo $((y))',
      'y=$(echo GIT_CONFIG_COUNT)=5; echo $((y))',
      'declare -i n; n=${X:- GIT_CONFIG_COUNT = 5 }',
    ]) {
      const v = judge(line);
      expect(v.decision, line).toBe('refused');
      expect(v.reason, line).toContain('`GIT_CONFIG_COUNT`');
      expect(v.reason, line).toMatch(/arithmetic may not change them/);
    }
    // without a write operator the value stays a plain string
    expect(judge('y=${X:-GIT_CONFIG_COUNT}; echo "$y"').decision).toBe('allowed');
    expect(judge('X="$(env | grep GIT_CONFIG_COUNT)"; echo "$X"').decision).toBe('allowed');
  });

  it('the parameter `${ }` reads is not a target: a refusal of `$(( ${GIT_CONFIG_COUNT} + 1 ))` is not this rule', () => {
    // refused on the base commit already, by the older subshell reading of `$(( ))`; the arithmetic rule must not add one
    const v = judge('echo $(( ${GIT_CONFIG_COUNT} + 1 ))');
    expect(v.rule, v.reason).not.toBe('loads_code');
  });

  it('an expansion as the target is refused: the guard cannot tell which variable it is', () => {
    for (const line of [
      'N=GIT_CONFIG_COUNT; (( $N = 0 ))',
      'N=GIT_CONFIG_COUNT; let "$N++"',
      'N=GIT_CONFIG_COUNT; echo $(( ${N}=0 ))',
      'N=GIT_CONFIG_COUNT; declare -i n=$N=0',
      'N=GIT_CONFIG_COUNT; a[$N=0]=1',
    ]) {
      const v = judge(line);
      expect(v.decision, line).toBe('refused');
      expect(v.reason, line).toMatch(/variable named by an expansion/);
    }
  });
});

describe('GWP-723: the other names of the existing protected list', () => {
  for (const name of ['GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_12', 'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH'])
    for (const form of [`(( ${name}=1 ))`, `let ${name}++`, `echo $((${name}=1))`, `a[${name}=1]=x`])
      it(form, () => {
        const v = judge(form);
        expect(v.decision, `${form}: ${v.reason}`).toBe('refused');
        expect(v.rule).toBe('loads_code');
        expect(v.reason).toContain(`\`${name}\``);
      });
});

describe('GWP-723: heredocs and here-strings', () => {
  it.each([
    'cat <<EOF\n$((GIT_CONFIG_COUNT=0))\nEOF',
    'cat <<< $((GIT_CONFIG_COUNT=0))',
    'cat <<< "$((GIT_CONFIG_COUNT++))"',
  ])('%s', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
    expect(v.reason).toMatch(/GIT_CONFIG_COUNT/);
  });
});

describe('GWP-723: reading and comparing in arithmetic, and other names, stay allowed', () => {
  it.each([
    '(( GIT_CONFIG_COUNT == 0 ))',
    '(( GIT_CONFIG_COUNT != 0 ))',
    '(( GIT_CONFIG_COUNT < 2 ))',
    '(( GIT_CONFIG_COUNT <= 2 ))',
    // `(( x > 2 ))` is still read as a redirect by the subshell reading of `(( ))`, so `let` holds these
    "let 'n = GIT_CONFIG_COUNT > 2'",
    "let 'n = GIT_CONFIG_COUNT >= 2'",
    '[[ GIT_CONFIG_COUNT -gt 2 ]]',
    'echo $((GIT_CONFIG_COUNT + 1))',
    'echo $[GIT_CONFIG_COUNT + 1]',
    "let 'n = GIT_CONFIG_COUNT == 0'",
    // only reads: refused before this change by a rule that matched any `let` argument starting with the name
    'let GIT_CONFIG_COUNT==0',
    'let N=GIT_CONFIG_COUNT+1',
    'let i++',
    'for ((i=0;i<3;i++)); do echo $i; done',
    'a[i]=1',
    'a[$i]=1',
    'declare -i n=5',
    'declare -i n=GIT_CONFIG_COUNT+1',
    '(( MY_GIT_CONFIG_COUNTX=1 ))',
    '(( GIT_CONFIG_COUNTX++ ))',
    "echo '$((GIT_CONFIG_COUNT=0))'",
    "git commit -m 'let GIT_CONFIG_COUNT=0'",
    'echo "${X:-GIT_CONFIG_COUNT=0}"',
    'echo "${GIT_CONFIG_KEY_0/=/x}"',
    'echo "${a[GIT_CONFIG_COUNT]}"',
    'echo "${x:GIT_CONFIG_COUNT:1}"',
    'n=0; (( n += 1 )); echo "$n"',
    'echo $(( 5 - -GIT_CONFIG_COUNT ))',
    '[[ GIT_CONFIG_COUNT -eq 0 ]]',
    'unset "a[i]"',
    // plain values: an expansion followed by `--`, `=` or `++` is text, not an arithmetic target
    'ARGS="$ARGS --verbose"',
    'export ARGS="$ARGS --x"',
    'V=$(grep "^$KEY=" app.ini)',
    'OUT=$(ls -l $DIR --color=never)',
    'f() { local out=$(echo $x --y); echo "$out"; }; f',
    'FLAGS="$FLAGS --opt=$VAL"; echo "$FLAGS"',
    'X=`echo $A --b`',
    'declare -i n=$(wc -l < notes.txt)',
    // a value: an expansion glued to a name is never a target, and the text of `${ }` holds no write
    'CMAKE_ARGS="-D${PKG}_ROOT=/opt --fresh"',
    'NAME="${PREFIX}_x --verbose"',
    'V="${X:-default}"; echo "$V"',
    'MSG="Using ${n} GIT_CONFIG_COUNT entries"',
    'OUT="$1-$2"; echo "$OUT"',
    // reading a protected name through `$NAME`: the name after the `$` is the parameter, not a target
    'MSG="$GIT_CONFIG_COUNT entries"; echo "$MSG"',
    'OPTS="--count=$GIT_CONFIG_COUNT --key=$GIT_CONFIG_KEY_0"',
    'declare -i n=$GIT_CONFIG_COUNT+1',
    'let "n = $GIT_CONFIG_COUNT + 1"',
    'echo $(( GIT_CONFIG_COUNT + $GIT_CONFIG_COUNT ))',
    // reading a protected name through `${NAME}`: the parameter of the braces, not text they yield
    'V=${GIT_CONFIG_COUNT}=x',
    'V=${#GIT_CONFIG_COUNT}=x',
    'V=${GIT_CONFIG_COUNT:-0}=x',
    'let "n = ${GIT_CONFIG_COUNT} + 1"',
    'echo $[ ${GIT_CONFIG_COUNT} + 1 ]',
    'declare -i n=${GIT_CONFIG_COUNT}+1',
    // a value with unquoted spaces inside `${ }` and no protected write
    'V=${X:- a b }; echo "$V"',
    'n=${X:- 1 + 2 }; echo "$n"',
    // a `${ }` operand of `[[ ]]` that reads a protected name, or is not compared as a number
    '[[ ${X:-1} -eq 1 ]]',
    '[[ ${X:-GIT_CONFIG_COUNT} -eq 1 ]]',
    '[[ $GIT_CONFIG_COUNT -eq 0 ]] && echo none',
    '[[ ${X:-a|b} == x ]]',
    // a redirect in the command: the parameter a `${ }` reads is still a read
    'let "n = ${GIT_CONFIG_COUNT} + 1" > /dev/null',
    'declare -i n=${GIT_CONFIG_COUNT}+1 2>/dev/null',
    '[[ ${GIT_CONFIG_COUNT:-0} -gt 0 ]] 2>/dev/null',
    'N=${GIT_CONFIG_COUNT:-0} env > /tmp/env.txt',
    'let "n = ${#GIT_CONFIG_COUNT} + 1" > /dev/null',
    'declare -i n=${GIT_CONFIG_COUNT[0]:-1} 2>/dev/null',
    // `let` with spaces inside a `${ }` that closes and holds no write: a read
    'let ${X:- GIT_CONFIG_COUNT }',
    // a `let` argument with a pattern character and no protected name, or a quoted one: not expanded into a write
    'let i=i*2',
    'let a[0]=1',
    'let "x = GIT_CONFIG_COUNT * 2"',
    // a `${ }` in an unquoted argument with a pattern character is not a brace expansion
    'let n=${#arr[@]}',
    'let x=${count}*2',
    'let n=${#arr[@]}-1 i=${i}+1',
    // a plain backtick inside double quotes
    'let "x=`echo 1`"',
  ])('%s', (line) => {
    const v = judge(line);
    expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
  });
});

describe('GWP-726: an operator split by an expansion still writes a session git variable', () => {
  for (const form of [
    'let GIT_CONFIG_COUNT+$X+',
    'P=+; let GIT_CONFIG_COUNT+$P',
    '(( GIT_CONFIG_COUNT +$X+ ))',
    'declare -i n=GIT_CONFIG_COUNT+$X+',
  ])
    describe(form, () => {
      for (const [where, wrap] of WRAPPERS)
        it(where, () => {
          const line = wrap(form);
          const v = judge(line);
          expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
          expect(v.rule, `${line}: ${v.reason}`).toBe('loads_code');
          expect(v.reason).toMatch(/GIT_CONFIG_/);
        });
    });

  it('a space between the operator and the expansion stays a read', () => {
    const v = judge('let "GIT_CONFIG_COUNT + $X"');
    expect(v.decision, v.reason).toBe('allowed');
  });
});
