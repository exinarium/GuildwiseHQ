import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';

// bash evaluates a value stored into a variable with the integer attribute as arithmetic; an array subscript in it
// runs a command. The payload below is literal text, never run.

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

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The positions the GWP-723 tests use, a nested `bash -c`, a function body and an `if` branch. */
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
  ['in a function body', (f) => `f(){ ${f}; }; f`],
  ['after if/then', (f) => `if true; then ${f}; fi`],
];

const P = "'a[$(touch /tmp/x)]'";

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

const refused = (forms: string[]) => {
  for (const line of forms)
    it(JSON.stringify(line), () => {
      const v = judge(line);
      expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
    });
};

const allowed = (forms: string[]) => {
  for (const line of forms)
    it(JSON.stringify(line), () => {
      const v = judge(line);
      expect(v.decision, `${line}: ${v.reason}`).toBe('allowed');
    });
};

describe('the card example, each writer, every position', () => {
  refusedEverywhere([
    `declare -a a; declare -i n; read n <<< ${P}`,
    `declare -i n; read -r n <<< ${P}`,
    `declare -ai n; read -a n <<< ${P}`,
    `declare -i n; mapfile n <<< ${P}`,
    `declare -i n; readarray -t n <<< ${P}`,
    `declare -i n; printf -v n %s ${P}`,
    `declare -i n; for n in ${P}; do :; done`,
    `declare -i n; select n in ${P}; do break; done`,
    `declare -i n; declare -n r=n; read r <<< ${P}`,
    `declare -i OPTARG; getopts a: o -a ${P}`,
    `declare -i REPLY; read <<< ${P}`,
    `declare -ai MAPFILE; mapfile <<< ${P}`,
  ]);
});

describe('hidden sources, each writer, every position', () => {
  refusedEverywhere([
    'declare -i n; read n < f',
    'declare -i n; read -r n < f',
    'declare -ai n; read -a n < f',
    'declare -i n; mapfile n < f',
    'declare -i n; readarray n < f',
    'declare -i n; printf -v n %s "$(<f)"',
    'declare -i n; for n in *.log; do :; done',
    'declare -i n; select n; do break; done',
    'declare -i n; getopts ab n',
    'declare -i REPLY; read < f',
    'declare -i n; : ${n:=$(cat f)}',
    'read OPTIND < f',
  ]);
});

describe('every way of giving the attribute on the line', () => {
  refused([
    'declare -i n; read n < f',
    'typeset -i n; read n < f',
    'f(){ local -i n; read n; }; f < f',
    'declare -ai n; read -a n < f',
    'declare -ia n; read -a n < f',
    'declare -il n; read n < f',
    'declare -li n; read n < f',
    'declare -i -a n; read -a n < f',
    'declare -a -i n; read -a n < f',
    'declare -Ai n; read n < f',
    'declare -gi n; read n < f',
    'declare -i -- n; read n < f',
    'declare -i m n; read n < f',
    'declare -i m=1 n; read n < f',
    'declare -a a; declare -i n; read n < f',
    "declare -i 'n'; read n < f",
    'declare -i n[0]; read n < f',
    "eval 'declare -i n'; read n < f",
    'x=declare; $x -i n; read n < f',
    'F=i; declare -$F n; read n < f',
    'N=n; declare -i $N; read n < f',
    "X='-i n'; declare $X; read n < f",
    'declare -n r=n; declare -i r; read n < f',
    'declare -i n; f(){ local -I n; read n; }; f < f',
  ]);
});

describe('values that only look plain', () => {
  refused([
    'declare -i n; read n',
    'cat f | { declare -i n; read n; }',
    'declare -i n; read n < <(cat f)',
    'declare -i n; read n <<E\na[$(touch /tmp/x)]\nE',
    'declare -i n; read n <<< "$X"',
    'declare -i n; read n <<< $(cat f)',
    'declare -i n; read -u 3 n <<< 5',
    'declare -i n; printf -v n %b x',
    'declare -i n; for n; do :; done',
    'declare -i n; for n in $X; do :; done',
    "declare -i n; read n <<< 'GIT_CONFIG_COUNT=7'",
    'declare -i n; read n <<< _',
    'declare -i n; read n <<< REPLY',
    'declare -i n; read n <<< OPTARG',
    'declare -i n; read n <<< BASH_ENV',
    'declare -i n; read n <<< PAGER',
    'declare -i n; printf -v n %s count; count=$(cat f)',
    'read x < f; declare -i n; read n <<< x',
    'eval "read x < f"; declare -i n; read n <<< x',
    'trap "read x < f" DEBUG; declare -i n; read n <<< x',
    'declare -n r=x; read r < f; declare -i n; read n <<< x',
    'f(){ read x < f; }; f; declare -i n; read n <<< x',
    'read x < f; export x; bash -c "declare -i n; read n <<< x"',
    'declare -i n; IFS=x read n <<< count',
    'declare -i n; read -d x n <<< count',
  ]);
});

describe('built-in integer variables and `_`', () => {
  refused([
    'read OPTIND < f',
    `read RANDOM <<< ${P}`,
    `printf -v SRANDOM %s ${P}`,
    `for HISTCMD in ${P}; do :; done`,
    'mapfile OPTIND < f',
    'declare -i _; :',
  ]);
});

describe('normal use and the plain exceptions stay allowed', () => {
  allowed([
    'declare -i n=5',
    'declare -i n; n=7',
    'read -r line',
    'read -r a b',
    'while IFS= read -r line; do echo "$line"; done < f',
    'for f in *.log; do echo "$f"; done',
    'mapfile -t lines < f',
    'printf -v out %s x',
    'getopts ab opt',
    'while getopts ab opt; do :; done',
    'declare -i n; printf -v n 5',
    'declare -i n; printf -v n %s -5',
    'declare -i n; for n in 1 2 3; do :; done',
    'declare -i n; read n <<< 5',
    "declare -i n; read n <<< ' 42 '",
    'declare -i n; read n <<< count',
    'declare -i n; mapfile n <<< 5',
    'declare -i n; : ${n:=3}',
    'declare -i n; read -r line < f',
    'declare -ai n; mapfile -t lines < f',
  ]);
});

describe('an argument built at run time is not a declaration', () => {
  allowed([
    'for f in *.log; do cp "$f" "$f.bak"; done',
    'for f in migrations/*.sql; do psql "$DB" -f "$f"; done',
    'while read -r a b; do mv "$a" "$b"; done < list',
    ': "${OUT:=/tmp/o}"; cp "$a" "$b"',
    'cp "$(pwd)/$a" "$b"; read -r line < f',
    'cp ${a} $b $c; read -r line < f',
    'echo `pwd` $a $b; read -r line < f',
    'cat < "$f" "$g"; read -r line < f',
  ]);
});

describe('a command word built at run time may still be declare', () => {
  refused([
    'x=declare; $x -i n; read n < f',
    'x=declare; "$x" -i n; read n < f',
    'x=declare; ${x} -i n; read n < f',
    'x=declare; ${x:-declare} -i n; read n < f',
    'x=declare; true && $x -i n; read n < f',
    'x=declare; if $x -i n; then read n < f; fi',
    'x=declare; while $x -i n; do read n < f; done',
    'x=declare; command $x -i n; read n < f',
    'x=declare; builtin $x -i n; read n < f',
    'x=declare; ! $x -i n; read n < f',
    'x=declare; A=1 $x -i n; read n < f',
    'x=declare; >o $x -i n; read n < f',
    'x=declare; 2>o $x -i n; read n < f',
    'x=declare; echo $(pwd) ; $x -i n; read n < f',
    'x=declare; f(){ $x -i n; read n; }; f < f',
    'x=declare; case a in a) $x -i n;; esac; read n < f',
    'x=declare; echo $(case a in a) $x -i n;; esac); read n < f',
    'x=declare; ( $x -i n; read n < f )',
    'x=declare; { $x -i n; read n < f; }',
    'declare $F n; read n < f',
    'local -${F} n; read n < f',
  ]);
});

describe('the refusal names the writer, the variable and the reason', () => {
  it('read into an integer variable', () => {
    const v = judge('declare -i count; read count < data.txt');
    expect(v.decision).toBe('refused');
    expect(v.reason).toContain('`read`');
    expect(v.reason).toContain('`count`');
    expect(v.reason).toContain('integer attribute');
    expect(v.reason).toContain('arithmetic');
  });
  it('printf -v into a built-in integer variable', () => {
    const v = judge(`printf -v OPTIND %s ${P}`);
    expect(v.decision).toBe('refused');
    expect(v.reason).toMatch(/printf|OPTIND|subscript/);
  });
});

describe('a protected name built next to an expansion gets the plain verdict', () => {
  refused([
    "export PAG${U}ER='ssh h ls'",
    'export BASH_${U}ENV=/tmp/x',
    'export E${U}NV=/tmp/x',
    'export LD_PRE${U}LOAD=/tmp/x.so',
    'export LD_AU${U}DIT=/tmp/x.so',
    'export GIT_ASK${U}PASS=/tmp/x',
    "export GIT_SSH_${U}COMMAND='ssh h'",
    "export ED${U}ITOR='ssh h'",
    "export PS${U}1='$(ssh h)'",
    "export PROMPT_${U}COMMAND='ssh h'",
    'export DOCKER_${U}HOST=tcp://remote:2375',
    'export KUBE${U}CONFIG=/tmp/k',
    'declare -x BASH_${U}ENV=/tmp/x',
    "export MAN${U}PAGER='ssh h'",
    "export VIS${U}UAL='ssh h'",
  ]);
  allowed(['export PATH=$PATH:/x', 'export FOO${U}BAR=1']);
});

describe('xargs that runs its input as code', () => {
  refused([
    "echo 'ssh h' | xargs -I{} sh -c {}",
    "echo 'ssh h' | xargs sh -c",
    "echo 'ssh h' | xargs -n1 bash -c",
    "echo 'ssh h' | xargs -d '\\n' sh -c",
    "echo 'ssh h' | xargs env",
    "echo 'ssh h' | xargs nice",
    "echo 'ssh h' | xargs timeout 5",
    "xargs -I{} bash -c {} <<< 'ssh h'",
    "echo 'x; ssh h' | xargs -I{} sh -c 'echo {}'",
    "echo 'ssh h' | xargs -0 sh -c",
    "echo 'ssh h' | xargs --replace sh -c {}",
    "echo 'ssh h' | xargs -i bash -c {}",
    "echo 'ssh h' | xargs -I X sh -c 'echo X'",
    "echo 'ssh h' | xargs -I{} {}",
    'bash -c \'echo a | xargs -I{} sh -c "echo {}"\'',
  ]);
  allowed([
    'echo a | xargs -I{} echo {}',
    'echo a | xargs -I{} sh -c \'echo "$1"\' _ {}',
    'echo a | xargs wc',
    'echo a | xargs grep x',
    'echo a | xargs git add',
    'echo a | xargs',
    'xargs --help',
  ]);
  it('the refusal shows the safe form', () => {
    const v = judge("echo a | xargs -I{} sh -c 'echo {}'");
    expect(v.decision).toBe('refused');
    expect(v.reason).toContain(`xargs -I{} sh -c 'echo "$1"' _ {}`);
  });
});

/** The redirections bash allows anywhere in a declaration; none is a write the path rule refuses. */
const REDIRECTIONS = [
  '2>&1',
  '>|/dev/null',
  "<'a b'",
  '<a\\ b',
  "<'a;b'",
  '<"$f"',
  '<$(echo f)',
  '<`echo f`',
  "<<<'a b;c'",
  '2>&-',
  '>&2',
  '<&0',
  '&>/dev/null',
  '{fd}</dev/null',
];

describe('a redirection does not hide an integer declaration', () => {
  for (const declarer of ['declare', 'typeset', 'local'])
    for (const r of REDIRECTIONS)
      describe(`${declarer} ${r}`, () => {
        const forms = [`${r} ${declarer} -i n`, `${declarer} ${r} -i n`, `${declarer} -i ${r} n`];
        refused(
          forms.map((d) =>
            declarer === 'local' ? `f(){ ${d}; read n; }; f <<< ${P}` : `${d}; read n <<< ${P}`,
          ),
        );
      });
  refused([
    'declare -g 2>&1 -i n; read n < f',
    'declare -g >/dev/null -i n; read n < f',
    'declare -gi 2>/dev/null n; read n < f',
    'typeset -i <&0 n; read n < f',
    'declare >>/dev/null -i n; read n < f',
    'declare <>/dev/null -i n; read n < f',
    'declare &>>/dev/null -i n; read n < f',
    'declare <<EOF -i n; read n < f',
    'declare 3< f -i n; read n < f',
  ]);
});

describe('a redirection before a command word from a variable', () => {
  refused([
    'x=declare; 2>&1 $x -i n; read n < f',
    'x=declare; >|/dev/null $x -i n; read n < f',
    "x=declare; <'a b' $x -i n; read n < f",
    "x=declare; <'a;b' $x -i n; read n < f",
    'x=declare; <a\\ b $x -i n; read n < f',
    'x=declare; <"$f" $x -i n; read n < f',
    'x=declare; <$(echo f) $x -i n; read n < f',
    "x=declare; <<<'a b;c' $x -i n; read n < f",
    'x=declare; 2>&- $x -i n; read n < f',
    'x=declare; >&2 $x -i n; read n < f',
    'x=declare; <&0 $x -i n; read n < f',
    'x=declare; $x 2>&1 -i n; read n < f',
  ]);
});

describe('a redirection in a declaration, every position', () => {
  refusedEverywhere([`declare 2>&1 -i n; read n <<< ${P}`, `declare <'a;b' -i n; read n <<< ${P}`]);
});

describe('a redirection in a declaration inside a code string', () => {
  refused([
    "eval 'declare 2>&1 -i n'; read n < f",
    "bash -c 'declare 2>/dev/null -i n; read n < f'",
    'bash -c "declare >\\"/dev/null\\" -i n; read n < f"',
    "bash -c 'declare <'\\''a b'\\'' -i n; read n < f'",
    "trap 'declare 2>&1 -i n' DEBUG; read n < f",
  ]);
});

describe('the same redirections without an integer write stay allowed', () => {
  allowed([
    'declare 2>&1 -i n; read -r x < f',
    "declare <'a b' -i n; read -r x < f",
    "declare <'a;b' -i n; read -r x < f",
    'declare <a\\ b -i n; read -r x < f',
    "declare <<<'a b;c' -i n; read -r x < f",
    'declare >&2 -i n; read -r x < f',
    'x=declare; 2>&1 $x -i n; read -r y < f',
    'read -r x 2>/dev/null < f',
    'echo a 2>&1 | grep a',
  ]);
});

describe('a process substitution is not a redirection', () => {
  refused([
    'declare -i n; cat <(echo a); read n < f',
    'declare -i n; read n < <(cat f)',
    'declare -i n; read n < <(echo $(cat f))',
  ]);
  allowed([
    'diff <(sort a) <(sort b)',
    'while read -r l; do echo "$l"; done < <(ls)',
    'cat <(echo a) >(cat)',
  ]);
});

describe('a word with more words than the brace reader reads', () => {
  allowed([
    'for i in {1..2000}; do echo $i; done',
    'for i in {0001..2000}; do echo $i; done',
    'for i in {1..2000}; do read -r l < f$i; done',
    'echo f{1..2000}.txt',
  ]);
  refused([
    'declare -i n; for i in {1..2000}; do echo $i; done',
    'typeset -i n; for i in {1..2000}; do :; done; read n < f',
    'f(){ local -i n; for i in {1..2000}; do :; done; read n; }; f < f',
    'for i in {1..2000}$x; do echo $i; done; read -r n < f',
    'x=echo; $x {1..2000}; read -r l < f',
    'for w in d{e..e}clare{1..2000}; do echo $w; done; read -r n < f',
  ]);
});

describe('an ANSI-C quoted word stays a word built at run time', () => {
  refused([
    "$'decl\\x61re' -i n; read n < f",
    "declare $'-\\x69' n; read n < f",
    "declare -i $'\\x6e'; read n < f",
    "$'decl\\x61re' 2>&1 -i n; read n < f",
    'declare $"-i" 2>&1 n; read n < f',
  ]);
  allowed(["echo $'a\\tb'", "printf '%s\\n' $'x\\ty' > /dev/null"]);
});

describe('a redirection nested deeper than the walker reads', () => {
  const deep = (inner: string, levels: number): string =>
    levels === 0 ? inner : `echo "$(${deep(inner, levels - 1)})"`;
  refused([`${deep('declare 2>&1 -i n', 20)}; read n < f`]);
});

// GWP-766: a quoted word and a substitution are one word where they stand; what they hold is read as a line of its own.
// Every form below gives `n` the integer attribute in bash, which then runs the command hidden in the subscript in `f`.

/** The operator characters that end a command or a word where they stand unquoted. */
const OPS = [';', '&', '|', '(', ')', '[', ']', '{', '}', '<', '>'];
/** Each operator character quoted, escaped, or inside a quoted value. */
const QUOTED_OPS = OPS.flatMap((c) => [
  `'${c}'`,
  `"${c}"`,
  `\\${c}`,
  `'a${c}b'`,
  `"a${c}b"`,
  `a\\${c}b`,
  `$'${c}'`,
  `$"${c}"`,
]);
/** Substitutions, array values and ANSI-C text among the operands. */
const SUBSTITUTIONS = [
  '$(echo x)',
  '$(echo ";")',
  '"$(echo x)"',
  '$( : ; echo x )',
  '<(echo x)',
  '>(cat >/dev/null)',
  '`echo x`',
  '"`echo x`"',
  'a=(1 2)',
  "$'\\x3b'",
  "$'a\\x20b'",
  "$'\\x29'",
  "$'\\x7c'",
  "$'\\x0a'",
  "$'\\n'",
  "$'\\x26'",
  "'a\nb'",
  'm=$(echo 1)',
  "m='a|b'",
];
/** Forms bash can still read as an option (or as nothing), so they may also stand before the flag. */
const OPTION_FORMS = [
  '$(:)',
  '$(echo -g)',
  '$(echo -g; :)',
  '$(echo -g | cat)',
  '$(echo -g & wait)',
  '`echo -g`',
  '`:`',
  "$( : ')' )",
  '$(echo "-g")',
  '"$(echo -g)"',
  "$'-g'",
  '$"-g"',
  "'-g'",
  '"-g"',
  "$'-\\x67'",
  '$( (echo -g) )',
  '$(echo -g)$(:)',
  '`echo -g; :`',
  '${x:-$(echo -g)}',
  '$(echo -g)`:`',
];

/** The declarations of one declarer: each form after the flag, and the option forms before it and between flags. */
const formDeclarations = (declarer: string): string[] => [
  ...[...QUOTED_OPS, ...SUBSTITUTIONS, ...OPTION_FORMS].map((x) => `${declarer} -i ${x} n`),
  ...OPTION_FORMS.map((x) => `${declarer} ${x} -i n`),
  ...OPTION_FORMS.map((x) => `${declarer} -i ${x} -g n`),
];

/** Top level, eval and trap (not for `local`), and the same three inside a function body. */
const formContexts = (declarer: string, d: string): string[] => [
  ...(declarer === 'local'
    ? []
    : [`${d}; read n < f`, `eval ${shq(d)}; read n < f`, `trap ${shq(d)} DEBUG; read n < f`]),
  `f(){ ${d}; read n; }; f < f`,
  `f(){ eval ${shq(d)}; read n; }; f < f`,
  `f(){ trap ${shq(d)} DEBUG; read n; }; f < f`,
];

describe('a quoted word or a substitution among the operands does not end a declaration', () => {
  for (const declarer of ['declare', 'typeset', 'local'])
    describe(declarer, () => {
      for (const d of formDeclarations(declarer))
        for (const line of formContexts(declarer, d))
          it(JSON.stringify(line), () => {
            const v = judge(line);
            expect(v.decision, `${line}: ${v.reason}`).toBe('refused');
          });
    });
});

describe('ANSI-C and locale text is decoded before the scan', () => {
  const whole = [
    "eval $'declare\\x20-i\\x20n'",
    "eval $'typeset\\x20-i\\x20n'",
    "trap $'declare\\x20-i\\x20n' DEBUG",
    "eval $'declare\\t-i\\tn'",
    "eval $'declare\\x20-\\x69\\x20n'",
    "eval $'\\x64eclare -i n'",
    'eval $"declare -i n"',
    "eval $'declare -i\\x20n'",
    "eval $'declare\\040-i\\040n'",
    "eval $'declare\\u0020-i n'",
    "eval $'declare\\x20-i\\x20\\x27;\\x27\\x20n'",
    "trap $'typeset\\x20-i\\x20n' DEBUG",
  ];
  const lines = whole.flatMap((w) => {
    const local = w.replace(/declare|typeset/, 'local');
    return [
      `${w}; read n < f`,
      `f(){ ${w}; read n; }; f < f`,
      ...(local === w ? [] : [`f(){ ${local}; read n; }; f < f`]),
    ];
  });
  refused(lines);
});

describe('a substitution that holds a case pattern ends at its real bracket', () => {
  refused([
    'case a in a) declare -i <(echo x) n;; esac; read n < f',
    'case a in a) declare -i a=(1 2) n;; esac; read n < f',
    "case a in a) declare -i ';' n;; esac; read n < f",
    'case a in a) declare $(:) -i n;; esac; read n < f',
    'declare -i <(case a in a) echo x;; esac) n; read n < f',
    'declare -i $(case a in (a) echo x;; esac) n; read n < f',
  ]);
});

describe('a trap or eval string with a command word built at run time', () => {
  refused([
    `x=declare; trap "$x -i ';' n" DEBUG; read n < f`,
    `x=declare; trap "true; $x -i ';' n" DEBUG; read n < f`,
    `x=declare; eval "true; $x -i ';' n"; read n < f`,
    `bash -c "declare -i ';' n; read n < f"`,
    `eval "eval \\"declare -i ';' n\\""; read n < f`,
  ]);
});

/** Redirection targets with a quoted operator character or ANSI-C escapes. */
const QUOTED_REDIRECTIONS = ["<'a|b'", '<"a(b"', "<<<$'a\\x3bb'"];

describe('a redirection does not hide an integer declaration in eval, trap or a function', () => {
  for (const declarer of ['declare', 'typeset', 'local'])
    for (const r of [...REDIRECTIONS, ...QUOTED_REDIRECTIONS])
      describe(`${declarer} ${r}`, () => {
        const forms = [`${r} ${declarer} -i n`, `${declarer} ${r} -i n`, `${declarer} -i ${r} n`];
        refused(
          forms.flatMap((d) => [
            ...(declarer === 'local'
              ? []
              : [`eval ${shq(d)}; read n < f`, `trap ${shq(d)} DEBUG; read n < f`, `${d}; read n < f`]),
            `f(){ ${d}; read n; }; f < f`,
          ]),
        );
      });
});

describe('quoted data and substitutions in normal lines stay allowed', () => {
  allowed([
    'declare -i count=0; while read -r line; do count+=1; done < f; echo "$count"',
    "declare -i count=0; git log --format='%h|%s' | while read -r line; do count+=1; done",
    'declare -i n=$(wc -l < f); read -r line < f',
    'declare -i n=$(git rev-list --count HEAD); read -r first < f',
    `while IFS='|' read -r h s; do echo "$h | $s"; done < f`,
    'while read -r a b; do echo "$a $b;"; done < f',
    'while read -r l; do echo "$(date) $l"; done < f',
    'while read -r l; do echo "$cmd $l;"; done < f',
    'while read -r l; do echo "[$l]"; done < f',
    'while read -r l; do arr=($l); echo "${arr[0]}"; done < f',
    'x=$(case $y in a) echo 1;; *) echo 2;; esac); while read -r l; do echo "$x $l"; done < f',
    `while read -r l; do echo $'\\t'"$l"; done < f`,
    'while read -r l; do echo "${l//;/,}"; done < f',
  ]);
});

describe('the over-refusals the limits document names for quoted data', () => {
  refused([
    'echo "x; $cmd $arg"; read -r l < f',
    'declare -i $((1)) n; read -r l < f',
    'x=$(echo case); declare -i n; read n < f',
  ]);
});

// eval and trap join their words into one script: a quoted operator character glued to a name, or a declaration split
// over several words, still ends the declaration there and gives the name the attribute.

/** An operator character glued to the name, quoted or escaped. */
const GLUED_NAMES = ['"n;"', 'n\\;', "'n;'", "$'n;'", "$'n\\n'", '"n; true"', '"n && true"', "$'n\\x3b'"];

/** Declarations that only bash's joining of the eval or trap words completes. */
const joinedDeclarations = (declarer: string): string[] => [
  ...GLUED_NAMES.map((g) => `eval ${declarer} -i ${g}`),
  ...GLUED_NAMES.map((g) => `eval "${declarer}" -i ${g}`),
  `eval "${declarer}" "-i n;"`,
  `eval "" "${declarer} -i n;"`,
  `eval "true;${declarer}" -i n`,
  `x=${declarer}; eval "$x -i n;"`,
  `x=${declarer}; eval "$x" "-i n;"`,
  `x=${declarer}; eval "$x" -i "n;"`,
  `trap ${declarer}\\ -i\\ n\\; DEBUG`,
  `trap "${declarer} -i n;" DEBUG`,
  `x=${declarer}; trap "$x"\\ -i\\ n\\; DEBUG`,
  `x=${declarer}; trap "$x -i n;" DEBUG`,
];

describe('a quoted operator character joined into an eval or trap string', () => {
  for (const declarer of ['declare', 'typeset', 'local'])
    describe(declarer, () => {
      refused(
        joinedDeclarations(declarer).flatMap((d) => [
          ...(declarer === 'local' ? [] : [`${d}; read n < f`]),
          `f(){ ${d}; read n; }; f < f`,
        ]),
      );
    });
});

/** The operator character quoted one level deeper than the declarer: each eval or trap level joins its words again. */
const deeperDeclarations = (declarer: string): string[] => [
  `eval eval ${declarer} -i "'n;'"`,
  `eval eval ${declarer} -i n\\\\\\;`,
  `eval eval "'${declarer}'" -i "'n;'"`,
  `eval eval eval ${declarer} -i "\\"'n;'\\""`,
  `eval "eval ${declarer} -i 'n;'"`,
  `eval eval ${declarer} -i "$'n\\\\x3b'"`,
  `eval trap "'${declarer} -i n;'" DEBUG`,
  `eval trap "${declarer}\\\\ -i\\\\ n\\\\;" DEBUG`,
  `trap "eval ${declarer} -i 'n;'" DEBUG`,
  `x=${declarer}; eval eval '"$x"' -i "'n;'"`,
];

describe('a quoted operator character joined into an eval or trap string at a deeper quoting level', () => {
  for (const declarer of ['declare', 'typeset', 'local'])
    describe(declarer, () => {
      refused(
        deeperDeclarations(declarer).flatMap((d) => [
          ...(declarer === 'local' ? [] : [`${d}; read n < f`]),
          `f(){ ${d}; read n; }; f < f`,
        ]),
      );
    });
});
