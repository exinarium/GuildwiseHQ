import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig, parseShellLine } from '../src/devops/guard.ts';

// Review note: this file holds no list of protected names. Which names are protected is asked of the guard itself
// (`exec {N}>/dev/null`, the GWP-749 check every writer now shares); the names below are examples of each group.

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

/** The positions the GWP-723 tests use, and a nested `bash -c`. */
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
];

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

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

describe('GWP-750: the nine lines of the card, in every position', () => {
  refusedEverywhere([
    'read GIT_EXEC_PATH <<< /tmp/x; export GIT_EXEC_PATH; git status',
    'declare -x GIT_EXEC_PATH; read GIT_EXEC_PATH <<< /tmp/x; git status',
    'set -a; read GIT_EXEC_PATH <<< /tmp/x; git status',
    'declare -n r=GIT_EXEC_PATH; r=/tmp/x; git status',
    'printf -v GIT_TEMPLATE_DIR %s /tmp/t; export GIT_TEMPLATE_DIR; git init',
    `printf -v GIT_CONFIG_PARAMETERS %s "'core.pager=ssh host'"; git status`,
    `printf -v GIT_CONFIG_PARAMETERS %s "'core.pager=ssh host'"; export GIT_CONFIG_PARAMETERS; git status`,
    "printf -v PAGER %s 'ssh host'; export PAGER; git log",
    "read -r GIT_SSH_COMMAND <<< 'ssh -o ProxyCommand=x host'; export GIT_SSH_COMMAND; git fetch",
    'mapfile GIT_EXEC_PATH < f; git status',
    'for GIT_EXEC_PATH in /tmp/x; do git status; done',
    ': ${GIT_EXEC_PATH:=/tmp/x}; git status',
    ': ${GIT_EXEC_PATH=/tmp/x}; git status',
  ]);
});

const NAMES = ['GIT_CONFIG_COUNT', 'GIT_EXEC_PATH', 'PAGER', 'GIT_SSH_COMMAND', 'BASH_ENV'];

/** One form per writer; N stands for the name. */
const WRITERS = [
  'read N',
  'read -r -a N',
  'read -aN',
  "read -rd '' N",
  'read -p p N',
  'read -r -- N',
  'read -r a N',
  "read 'N[0]'",
  'command read N',
  'mapfile -t N',
  'readarray N',
  'mapfile -tO0 N',
  'getopts ab N -a',
  'printf -v N %s "$V"',
  'printf -vN "$V"',
  'printf -v "N" "$V"',
  'printf -v \'N[0]\' "$V"',
  'builtin printf -v N "$V"',
  "printf -v N %s 'ssh -o ProxyCommand=x host'",
  'sleep 0 & wait -n -p N',
  'coproc N { cat; }',
  'for N in "$V"; do :; done',
  "for N in 'ssh -o ProxyCommand=x host'; do :; done",
  'for N do :; done',
  'select N in "$V"; do break; done',
  'declare -n r=N',
  'typeset -n r=N',
  'f(){ local -n r=N; }',
  "declare -n r='N[0]'",
  ': ${N=$V}',
  ': ${N:=$V}',
  ': "${N:=$V}"',
  ': ${N[0]:=$V}',
  'echo "${X:-${N:=$V}}"',
  `echo "'\${N:=$V}'"`,
  'y=${N:=$V}',
  '[[ ${N:=$V} ]]',
  'case ${N:=$V} in *) ;; esac',
  ': > ${N:=$V}',
  ': <<< ${N:=$V}',
  ': <<E\n${N:=$V}\nE',
  'x=$(( ${N:=$V} ))',
  'X=N; : ${!X:=$V}',
];

describe('GWP-750: every writer is refused for each group of protected names', () => {
  for (const n of NAMES)
    describe(n, () => refused(WRITERS.map((w) => `${w.replaceAll('N', n)}\ngit status`)));
});

describe('GWP-750: a writer alone on the line is judged like the plain assignment alone', () => {
  it('read GIT_EXEC_PATH alone stays as GIT_EXEC_PATH=/tmp/x alone', () => {
    expect(judge('GIT_EXEC_PATH=/tmp/x').decision).toBe('allowed');
    expect(judge('read GIT_EXEC_PATH').decision).toBe('allowed');
    expect(judge('read GIT_EXEC_PATH; git status').decision).toBe('refused');
    expect(judge('read GIT_EXEC_PATH; export GIT_EXEC_PATH').decision).toBe('refused');
  });
  refused(['read PAGER', 'read GIT_CONFIG_COUNT', 'read BASH_ENV', 'printf -v GIT_SSH_COMMAND "$V"']);
});

describe('GWP-750: names the guard cannot read are refused', () => {
  refused([
    'read $Y',
    'printf -v "$Y" %s x',
    'declare -n r',
    'declare -n r=$Y',
    ': ${!Y:=x}',
    'declare -a a; declare -n r=a[GIT_CONFIG_COUNT=7]',
  ]);
});

describe('GWP-750: a bare export of a protected variable the line wrote', () => {
  refused([
    'GIT_EXEC_PATH=/tmp/x; export GIT_EXEC_PATH; git status',
    'GIT_EXEC_PATH=/tmp/x; declare -x GIT_EXEC_PATH',
    'GIT_EXEC_PATH=/tmp/x; typeset -x GIT_EXEC_PATH',
    'GIT_EXEC_PATH=/tmp/x; export -- GIT_EXEC_PATH',
    'export GIT_EXEC_PATH; GIT_EXEC_PATH=/tmp/x; git status',
    'set -a; GIT_EXEC_PATH=/tmp/x; git status',
    'set -o allexport; GIT_TEMPLATE_DIR=/tmp/t; git init',
    'set -a; declare GIT_TEMPLATE_DIR=/tmp/t; git init',
    "PAGER='ssh host'; export PAGER",
  ]);

  it('keeps the verdict of a bare export the line did not write', () => {
    for (const line of ['export GIT_EXEC_PATH', 'export PAGER', 'declare -x GIT_EXEC_PATH'])
      expect(judge(line).decision, line).toBe('allowed');
  });

  it('judges PAGER=cat; export PAGER like export PAGER=cat', () => {
    expect(judge('PAGER=cat; export PAGER').decision).toBe(judge('export PAGER=cat').decision);
  });
});

describe('GWP-750: normal use stays allowed', () => {
  allowed([
    'read -r line',
    'read -r a b',
    'while IFS= read -r line; do echo "$line"; done < f',
    'mapfile -t lines < f',
    'getopts ab opt',
    'read -r -t "$T" line',
    "printf -v out '%s' x",
    'printf -- -v x',
    'for f in *.log; do echo "$f"; done',
    'for f in *.txt; do echo "$f"; done',
    'export FOO=bar',
    'FOO=bar; export FOO',
    ': ${FOO:=bar}',
    'declare -n ref=arr',
    'declare -n',
    'echo "$GIT_EXEC_PATH"',
    'echo "$PAGER"',
    'echo $PAGER',
    'echo ${PAGER:-less}',
    "echo '${GIT_EXEC_PATH:=x}'",
    "echo $'${PAGER:=x}'",
    'echo \\${PAGER:=x}',
    'coproc cat',
    'coproc WORKER { cat; }',
    'X=out; printf -v $X %s 1',
    '(( i++ ))',
    'let n=1',
  ]);
});

describe('GWP-750: mapfile -C runs its callback as a command', () => {
  refused(["mapfile -C 'ssh host' -c 1 a < f", "readarray -C 'sudo id' a < f"]);
  allowed(["mapfile -C 'echo' -c 1 a < f"]);
});

describe('GWP-750: arithmetic into a git load variable stays refused', () => {
  refused(['(( GIT_TEMPLATE_DIR = 5 )); export GIT_TEMPLATE_DIR; git init']);
});

describe('GWP-750: one protected check for every writer', () => {
  const candidates = [...NAMES, 'GIT_TEMPLATE_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_KEY_0', 'ZZ_PROBE'];
  it('a writer with an unknown value gets the decision of a {NAME} redirect', () => {
    for (const n of candidates) {
      const fd = judge(`exec {${n}}>/dev/null`).decision;
      expect(judge(`read ${n}; git status`).decision, `read ${n}`).toBe(fd);
      expect(judge(`printf -v ${n} "$(cat f)"; git status`).decision, `printf -v ${n}`).toBe(fd);
      expect(judge(`mapfile ${n} < f; git status`).decision, `mapfile ${n}`).toBe(fd);
    }
    expect(judge('exec {ZZ_PROBE}>/dev/null').decision).toBe('allowed');
  });
});

describe('GWP-750: coproc NAME is kept by the reader', () => {
  it('records the name on the first command of the coprocess', () => {
    const p = parseShellLine('coproc WORKER { cat; }');
    expect(p.error).toBeNull();
    expect(p.segments.find((s) => s.words[0] === 'cat')?.coprocName).toBe('WORKER');
  });
});

describe("GWP-750: Ada's notes: a command in an array subscript", () => {
  const forms: string[] = [];
  for (const f of ['$(id)', '`id`', '${ id; }'])
    forms.push(
      `x='a[${f}]'`,
      `declare x='a[${f}]'`,
      `export x='a[${f}]'`,
      `readonly x='a[${f}]'`,
      `read x <<< 'a[${f}]'`,
      `printf -v x %s 'a[${f}]'`,
      `for x in 'a[${f}]'; do :; done`,
      `x='a[${f}]' bash -c :`,
      `[[ 'a[${f}]' -eq 1 ]]`,
      `: \${x:='a[${f}]'}`,
      `: \${x='a[${f}]'}`,
      `printf -v 'a[${f}]' %s 1`,
      `read 'a[${f}]'`,
      `let 'a[${f}]=1'`,
    );
  refused(forms);
  allowed(['x=a[$i]', 'x=a[0]', 'x=a[i]', "printf -v 'a[0]' %s 1", "read 'a[i]'", ': ${x:=a[0]}']);
});

describe("GWP-750: Ada's review notes", () => {
  // 1. a here-string or quoted heredoc bash does not expand: read or mapfile can cut the `${` off `${a[$(cmd)]}`
  describe('a literal here-string or quoted heredoc that starts with ${a[ and a command', () => {
    const text = "'${a[$(ssh h)]}'";
    refusedEverywhere([
      `{ read -n 2 z; read q; } <<< ${text}; (( q ))`,
      `{ IFS='{' read z q; } <<< ${text}; (( q ))`,
      `{ read -d '{' z; read q; } <<< ${text}; (( q ))`,
      `{ mapfile -d '{' m; q=\${m[1]}; } <<< ${text}; (( q ))`,
    ]);
    refused([
      `read -n 2 z <<< ${text}`,
      `while read -n 2 z; do :; done <<< ${text}`,
      "{ read -n 2 z; read q; } <<'EOF'\n${a[$(id)]}\nEOF",
    ]);
    allowed(["read x <<< '${a[1]}'", "read x <<'EOF'\nhello ${HOME}\nEOF", 'read q <<< "${a[$i]}"']);
  });

  // 2. bash 5.3's `${ cmd; }` and `${| cmd; }` in an argument a function reads as a number
  describe('a current-shell command substitution in a subscript of a function argument', () => {
    refused([
      "f() { [[ $1 -eq 0 ]]; }; f 'a[${ ssh h; }]'",
      "f() { [[ $1 -eq 0 ]]; }; f 'a[${| ssh h; }]'",
      "f() { [[ $1 -eq 0 ]]; }; f 'a[$(ssh h)]'",
      "f() { [[ $1 -eq 0 ]]; }; f 'a[`ssh h`]'",
      "f 'a[${ id; }]'",
    ]);
    allowed(["f() { [[ $1 -eq 0 ]]; }; f 'a[1]'", 'f() { echo "$1"; }; f \'${HOME}\'']);
  });

  // 3. a name operand bash brace-expands into several names
  describe('a brace expansion among the name operands', () => {
    refusedEverywhere([
      "read {a,GIT_EXEC_PATH} <<< 'x /tmp/x'; export GIT_EXEC_PATH; git status",
      'printf -v {a,GIT_EXEC_PATH} %s /tmp/x; export GIT_EXEC_PATH; git status',
      'unset {a,GIT_CONFIG_COUNT}; git status',
    ]);
    refused([
      "read -r {a,PAGER} <<< 'x ssh'; export PAGER; git log",
      'read GIT_{EXEC_PATH,x} <<< /tmp/x; git status',
      'mapfile {a,GIT_EXEC_PATH} < f; git status',
      'unset GIT_CONFIG_KEY_{0..2}; git status',
      'unset GIT_CONFIG_{COUNT,x}; git status',
      'local {a,GIT_CONFIG_COUNT}',
    ]);
    allowed([
      "read {a,b} <<< 'x y'",
      "read a b <<< 'x y'",
      'unset {a,b}',
      "unset 'x{' y",
      'printf -v {a,b} %s 1',
    ]);
  });
});

describe('GWP-750: a nameref made with an option word built at run time', () => {
  // in real bash each of these sets (and the export lines export) the protected variable through r
  refusedEverywhere([
    'F=n; declare -$F r=GIT_EXEC_PATH; r=/tmp/x; export GIT_EXEC_PATH; git status',
    'F=n; typeset -$F r=GIT_EXEC_PATH; r=/tmp/x; export GIT_EXEC_PATH; git status',
    'O=-n; declare $O r=GIT_EXEC_PATH; r=/tmp/x; export GIT_EXEC_PATH; git status',
    'f() { F=n; local -$F r=GIT_EXEC_PATH; r=/tmp/x; export GIT_EXEC_PATH; git status; }; f',
    'F=n; declare -$F r=GIT_EXEC_PATH; r=/tmp/x; git status',
    'F=n; declare -$F r=PAGER; r="ssh host"; export PAGER; git log',
  ]);
  refused([
    'F=n; declare -$F r=GIT_CONFIG_COUNT; r=1; git status',
    'F=n; declare -$F r=BASH_ENV',
    'F=n; builtin declare -$F r=GIT_EXEC_PATH; r=/tmp/x; git status',
    'F=n; command typeset -$F r=GIT_SSH_COMMAND; r=x; export GIT_SSH_COMMAND; git fetch',
    'F=n; eval "declare -$F r=GIT_EXEC_PATH"; r=/tmp/x; git status',
    'O="-n r=GIT_EXEC_PATH"; declare $O; r=/tmp/x; git status',
    'F=n; declare -$F r; r=GIT_EXEC_PATH; r=/tmp/x; git status',
    // the guard cannot know the option: it may be -n, and unquoted it may hold a whole `-n r=TARGET`
    'declare -$F r=GIT_EXEC_PATH; r=/tmp/x; git status',
    'declare "${O[@]}" r=GIT_EXEC_PATH; r=/tmp/x; git status',
    'declare -$F r=$T; r=/tmp/x; git status',
    'declare $O; r=/tmp/x; git status',
    'local "$x" y',
    // after a written-out -n a run-time word stays refused, as before
    'X=-a; declare -n $X r=foo',
    'O=r=GIT_EXEC_PATH; declare -n $O; r=/tmp/x; git status',
  ]);

  // the values of a run-time word are alternatives: one of them making a nameref is enough
  describe('an option word with several known values', () => {
    refusedEverywhere([
      'O=-n; [ -z x ] && O=+n; declare $O r=GIT_EXEC_PATH; r=/tmp/x; export GIT_EXEC_PATH; git status',
      "F=n; [ -z x ] && F='n +n'; declare -$F r=PAGER; r='ssh host'; export PAGER; git log",
    ]);
    refused([
      'O=-n; if [ -z x ]; then O=+n; fi; declare $O r=GIT_EXEC_PATH; r=/tmp/x; export GIT_EXEC_PATH; git status',
      'O=+n; [ -n x ] && O=-n; typeset $O r=GIT_EXEC_PATH; r=/tmp/x; git status',
      'F=n; [ -z x ] && F=a; local -$F r=GIT_SSH_COMMAND',
      'O=-n; [ -z x ] && O=+n; declare $O r; r=GIT_EXEC_PATH; r=/tmp/x; git status',
    ]);
    allowed([
      'O=-a; [ -z x ] && O=-i; declare $O r=GIT_EXEC_PATH',
      'O=-n; [ -z x ] && O=+n; declare $O r=foo; r=1',
      'O=-n; declare $O +n r=GIT_EXEC_PATH',
    ]);
  });
  describe('a run-time option word with a run-time target', () => {
    refusedEverywhere([
      'F=n; T=GIT_EXEC_PATH; declare -$F r=$T; r=/tmp/x; export GIT_EXEC_PATH; git status',
    ]);
    refused([
      'O=-n; T=GIT_EXEC_PATH; declare $O r="$T"; r=/tmp/x; export GIT_EXEC_PATH; git status',
      'F=n; declare -$F r=$T; r=/tmp/x; export GIT_EXEC_PATH; git status',
      'F=n; T=PAGER; typeset -$F r=${T}; r=\'ssh host\'; export PAGER; git log',
      'F=n; T=GIT_SSH_COMMAND; local -$F r="$T"',
      'O=-n; [ -z x ] && O=+n; T=GIT_EXEC_PATH; declare $O r=$T; r=/tmp/x; git status',
      'O=-n; T=GIT_EXEC_PATH; declare -n +n $O r=$T; r=/tmp/x; git status',
    ]);
    allowed(['F=a; declare -$F x=$y', 'F=i; declare -$F n=$y', 'O=-a; declare $O x="$y"']);
  });
  allowed([
    'F=a; declare -$F r=GIT_EXEC_PATH',
    'F=x; declare -$F r=GIT_EXEC_PATH',
    'F=n; declare -$F r=foo; r=1',
    'F=a; declare -$F arr=foo',
    'local "$x"',
    'declare -a "$x"',
    'declare -i n=$(wc -l < f)',
    'f() { local out=$(echo a); echo "$out"; }; f',
  ]);
});
