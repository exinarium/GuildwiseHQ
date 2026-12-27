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
