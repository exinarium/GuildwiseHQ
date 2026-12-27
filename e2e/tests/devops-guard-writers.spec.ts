import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_DIR, ROOT } from '../support/env.ts';

// The DevOps guard and the bash builtins that write a variable without a plain assignment: read, mapfile, readarray,
// getopts, printf -v, for, select, a name reference (declare/typeset/local -n) and ${NAME=word} / ${NAME:=word}. A write
// of a protected git or pager variable through any of them is refused like the plain assignment, and so is a bare
// export of a protected name the line wrote. Each line goes through the built runner as a DevOps session sends it: the
// Claude Code PreToolUse hook (`aom devops-guard`) and the guard shell of the DevOps box (`aom devops-guard
// --shell-check`, exit 2 refuses). Real bash shows that each refused line really sets the variable. No server is needed.
const AOM = join(ROOT, 'apps/runner/dist/aom.mjs');
const WORK = join(E2E_DIR, 'devops-guard-writers');
const CFG = join(WORK, 'guard.json');
const AUDIT = join(WORK, 'audit.jsonl');
const SESSION = 'e2e-writers';
const FIXTURE = join(ROOT, 'apps/runner/test/fixtures/devops-normal-commands.txt');
const LIMITS_DOC = join(ROOT, 'docs/security/devops-guard-limits.md');

const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? WORK,
  ...extra,
});

interface Verdict {
  refused: boolean;
  reason: string;
}

/** The Claude Code hook's answer for one Bash command. */
function hook(command: string): Verdict {
  const r = spawnSync(process.execPath, [AOM, 'devops-guard'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: WORK }),
    env: cleanEnv({ AOM_DEVOPS_GUARD: CFG }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(r.status, `hook exit for ${command}: ${r.stderr}`).toBe(0);
  if (!r.stdout.trim()) return { refused: false, reason: '' };
  const out = JSON.parse(r.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  return { refused: true, reason: out.hookSpecificOutput.permissionDecisionReason };
}

/** The DevOps box's guard shell check: exit 0 runs the command, exit 2 refuses it with the text on stderr. */
function shellCheck(command: string): { code: number | null; stderr: string } {
  const r = spawnSync(process.execPath, [AOM, 'devops-guard', '--shell-check'], {
    input: command,
    cwd: WORK,
    env: cleanEnv({ AOM_DEVOPS_GUARD: CFG }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, stderr: r.stderr };
}

/**
 * What real bash leaves behind: the line with its git command replaced by `:`, then whether `name` is set in the
 * shell and whether it is in the environment a following program gets.
 */
function bashWrites(
  line: string,
  name: string,
  env: Record<string, string> = {},
): { set: boolean; exported: boolean } {
  const script = `${line.replace(/\bgit (status|init|log|fetch)\b/g, ':')}
[[ -v ${name} || -v ${name}[0] ]] && echo SET
env | grep -q '^${name}=' && echo EXPORTED
true`;
  const r = spawnSync('bash', ['-c', script], {
    cwd: WORK,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { set: r.stdout.includes('SET'), exported: r.stdout.includes('EXPORTED') };
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The positions the GWP-723 guard tests use, and a nested `bash -c`. */
const WRAPPERS: Array<[string, (c: string) => string]> = [
  ['alone', (c) => c],
  ['after ;', (c) => `true; ${c}`],
  ['after &&', (c) => `true && ${c}`],
  ['after ||', (c) => `false || ${c}`],
  ['after |', (c) => `true | ${c}`],
  ['after a newline', (c) => `true\n${c}`],
  ['in a subshell', (c) => `( ${c} )`],
  ['in a group', (c) => `{ ${c}; }`],
  ['in a command substitution', (c) => `echo $( ${c} )`],
  ['in bash -c', (c) => `bash -c ${shq(c)}`],
];

/** The nine command lines of the card, written out as bash, each with the variable it writes. */
const CARD_LINES: Array<{ line: string; name: string; exports: boolean }> = [
  {
    line: 'read GIT_EXEC_PATH <<< /tmp/x; export GIT_EXEC_PATH; git status',
    name: 'GIT_EXEC_PATH',
    exports: true,
  },
  {
    line: 'declare -x GIT_EXEC_PATH; read GIT_EXEC_PATH <<< /tmp/x; git status',
    name: 'GIT_EXEC_PATH',
    exports: true,
  },
  { line: 'set -a; read GIT_EXEC_PATH <<< /tmp/x; git status', name: 'GIT_EXEC_PATH', exports: true },
  { line: 'declare -n r=GIT_EXEC_PATH; r=/tmp/x; git status', name: 'GIT_EXEC_PATH', exports: false },
  {
    line: 'printf -v GIT_TEMPLATE_DIR %s /tmp/t; export GIT_TEMPLATE_DIR; git init',
    name: 'GIT_TEMPLATE_DIR',
    exports: true,
  },
  {
    line: `printf -v GIT_CONFIG_PARAMETERS %s "'core.pager=ssh host'"; export GIT_CONFIG_PARAMETERS; git status`,
    name: 'GIT_CONFIG_PARAMETERS',
    exports: true,
  },
  { line: "printf -v PAGER %s 'ssh host'; export PAGER; git log", name: 'PAGER', exports: true },
  {
    line: "read -r GIT_SSH_COMMAND <<< 'ssh -o ProxyCommand=x host'; export GIT_SSH_COMMAND; git fetch",
    name: 'GIT_SSH_COMMAND',
    exports: true,
  },
  { line: 'mapfile GIT_EXEC_PATH < f; git status', name: 'GIT_EXEC_PATH', exports: false },
  { line: 'for GIT_EXEC_PATH in /tmp/x; do git status; done', name: 'GIT_EXEC_PATH', exports: false },
  { line: ': ${GIT_EXEC_PATH:=/tmp/x}; git status', name: 'GIT_EXEC_PATH', exports: false },
  { line: ': ${GIT_EXEC_PATH=/tmp/x}; git status', name: 'GIT_EXEC_PATH', exports: false },
];

/** The QA focus of the review: a -n built at run time with a target built at run time. */
const RUNTIME_NAMEREF = [
  'F=n; T=GIT_EXEC_PATH; declare -$F r=$T; r=/tmp/x; export GIT_EXEC_PATH; git status',
  'O=-n; T=GIT_EXEC_PATH; declare $O r="$T"; r=/tmp/x; export GIT_EXEC_PATH; git status',
  'F=n; T=PAGER; typeset -$F r=$T; r="ssh host"; export PAGER; git log',
  'f() { F=n; local -$F r="$T"; r=/tmp/x; export GIT_EXEC_PATH; git status; }; T=GIT_EXEC_PATH f',
];

/** One protected name of each group with a value that the plain `export NAME=value; git ...` form refuses. */
const NAMES: Array<{ name: string; value: string; git: string }> = [
  { name: 'GIT_CONFIG_COUNT', value: '1', git: 'git status' },
  { name: 'GIT_CONFIG_KEY_0', value: 'core.pager', git: 'git status' },
  { name: 'GIT_CONFIG_VALUE_0', value: "'ssh host'", git: 'git status' },
  { name: 'GIT_CONFIG_PARAMETERS', value: `"'core.pager=ssh host'"`, git: 'git status' },
  { name: 'GIT_EXEC_PATH', value: '/tmp/x', git: 'git status' },
  { name: 'GIT_TEMPLATE_DIR', value: '/tmp/t', git: 'git init' },
  { name: 'GIT_SSH_COMMAND', value: "'ssh -o ProxyCommand=x host'", git: 'git fetch' },
  { name: 'PAGER', value: "'ssh host'", git: 'git log' },
];

/** Every writer of the card; `@N` is the name, `@V` the value, `@G` the git command. */
const WRITERS: Array<{ writer: string; form: string; anyValue?: boolean }> = [
  { writer: 'read', form: 'read @N <<< @V; export @N; @G' },
  { writer: 'read -r', form: 'read -r @N <<< @V; export @N; @G' },
  { writer: 'read -d', form: "read -d '' @N <<< @V; export @N; @G" },
  { writer: 'mapfile', form: 'mapfile @N <<< @V; export @N; @G' },
  { writer: 'readarray', form: 'readarray -t @N <<< @V; export @N; @G' },
  { writer: 'getopts', form: 'getopts a: @N -a x; export @N; @G', anyValue: true },
  { writer: 'printf -v', form: 'printf -v @N %s @V; export @N; @G' },
  { writer: 'for', form: 'for @N in @V; do export @N; @G; done' },
  { writer: 'select', form: 'select @N in @V; do export @N; @G; break; done <<< 1' },
  { writer: 'declare -n', form: 'declare -n r=@N; r=@V; export @N; @G' },
  { writer: 'typeset -n', form: 'typeset -n r=@N; r=@V; export @N; @G' },
  { writer: 'local -n', form: 'f() { local -n r=@N; r=@V; export @N; @G; }; f' },
  { writer: '${NAME=word}', form: ': ${@N=@V}; export @N; @G' },
  { writer: '${NAME:=word}', form: ': ${@N:=@V}; export @N; @G' },
];

/** getopts writes an option letter, so it is checked with the names whose every value is refused. */
const anyValueName = (name: string) => name.startsWith('GIT_') && name !== 'GIT_SSH_COMMAND';

const writerLines = () =>
  WRITERS.flatMap(({ writer, form, anyValue }) =>
    NAMES.filter(({ name }) => !anyValue || anyValueName(name)).map((n) => ({
      writer,
      name: n.name,
      line: form.replaceAll('@N', n.name).replaceAll('@V', n.value).replaceAll('@G', n.git),
    })),
  );

const ALLOWED = [
  'read -r line',
  'read -r a b',
  "printf -v out '%s' x",
  'for f in *.log; do echo "$f"; done',
  'for f in *.txt; do echo "$f"; done',
  'export FOO=bar',
  'echo "$GIT_EXEC_PATH"',
  'echo "$PAGER"',
  'echo $PAGER',
  'while read -r line; do echo "$line"; done < f',
  'mapfile -t lines < f',
  'declare -n ref=out; ref=1',
];

/**
 * An option word built from a variable the line set before: allowed where the guard reads that value. After `&&`, `||`
 * or `|` the assignment may not run in this shell, so the word may come from the environment and the guard refuses it.
 * Inside `( )` and `{ }` the guard does not carry values either (as with `( C=echo; $C hi )`), so it refuses there too.
 */
const ALLOWED_SET_BEFORE = ['F=a; declare -$F x=$y', 'F=i; declare -$F n=5', 'O=-a; declare $O x="$y"'];
const SEQUENCED = WRAPPERS.filter(([where]) =>
  ['alone', 'after ;', 'after a newline', 'in a command substitution', 'in bash -c'].includes(where),
);

test.beforeAll(() => {
  expect(existsSync(AOM), `${AOM} is built (pnpm build)`).toBe(true);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(join(WORK, 'f'), '/tmp/x\n');
  writeFileSync(
    CFG,
    JSON.stringify({
      sessionRef: SESSION,
      kind: 'shift',
      auditFile: AUDIT,
      deleteRoots: [WORK, '/tmp'],
      home: process.env.HOME ?? WORK,
      protectedBranches: ['dev-working'],
      approvedCommands: [],
      frozenBranches: [],
      access: { allowInstall: true, allowDocker: true, allowedPaths: [WORK, '/tmp'] },
    }),
  );
});

test('real bash sets the protected variable in each of the nine card lines', () => {
  for (const { line, name, exports } of CARD_LINES) {
    const w = bashWrites(line, name);
    expect(w.set, `bash sets ${name}: ${line}`).toBe(true);
    if (exports) expect(w.exported, `bash exports ${name}: ${line}`).toBe(true);
    // A variable the session already exports (PAGER, a git variable from the box) keeps its export flag, so a write
    // without export still reaches git. mapfile makes an array, which bash does not pass on.
    if (line.startsWith('mapfile')) continue;
    const inherited = bashWrites(line, name, { [name]: 'orig' });
    expect(inherited.exported, `${name} stays exported: ${line}`).toBe(true);
  }
  for (const line of RUNTIME_NAMEREF.slice(0, 2)) {
    expect(bashWrites(line, 'GIT_EXEC_PATH').exported, line).toBe(true);
  }
});

test('the nine card lines are refused in every position the GWP-723 tests use', () => {
  test.setTimeout(600_000);
  for (const { line } of CARD_LINES) {
    for (const [where, wrap] of WRAPPERS) {
      const command = wrap(line);
      const v = hook(command);
      expect(v.refused, `${where}: ${command} is refused`).toBe(true);
      expect(v.reason, `${where}: ${command}`).toMatch(/^Refused by the DevOps guard \(/);
    }
  }
});

test('a -n and a target both built at run time are refused in every position', () => {
  test.setTimeout(600_000);
  for (const line of RUNTIME_NAMEREF) {
    for (const [where, wrap] of WRAPPERS) {
      const command = wrap(line);
      expect(hook(command).refused, `${where}: ${command} is refused`).toBe(true);
    }
  }
});

test('every writer is refused for a protected name of each group, and bash really sets that name', () => {
  test.setTimeout(600_000);
  const lines = writerLines();
  expect(lines.length).toBeGreaterThan(90);
  for (const { writer, name, line } of lines) {
    expect(bashWrites(line, name).set, `bash sets ${name} through ${writer}: ${line}`).toBe(true);
    const v = hook(line);
    expect(v.refused, `${writer} into ${name}: ${line} is refused`).toBe(true);
    expect(v.reason, line).toMatch(/^Refused by the DevOps guard \(/);
  }
});

test('a bare export of a protected name the line wrote is refused, also after set -a', () => {
  const refused = [
    'GIT_EXEC_PATH=/tmp/x; export GIT_EXEC_PATH; git status',
    'GIT_EXEC_PATH=/tmp/x; declare -x GIT_EXEC_PATH; git status',
    'GIT_EXEC_PATH=/tmp/x; typeset -x GIT_EXEC_PATH; git status',
    'read GIT_EXEC_PATH <<< /tmp/x; declare -x GIT_EXEC_PATH; git status',
    'printf -v GIT_EXEC_PATH %s /tmp/x; typeset -x GIT_EXEC_PATH; git status',
    ': ${GIT_EXEC_PATH:=/tmp/x}; export GIT_EXEC_PATH; git status',
    'set -a; printf -v GIT_EXEC_PATH %s /tmp/x; git status',
    'set -o allexport; read GIT_EXEC_PATH <<< /tmp/x; git status',
    'set -ea; GIT_EXEC_PATH=/tmp/x; git status',
    "set -a; read -r GIT_SSH_COMMAND <<< 'ssh -o ProxyCommand=x host'; git fetch",
  ];
  for (const line of refused) {
    expect(hook(line).refused, `${line} is refused`).toBe(true);
    if (line.includes('GIT_EXEC_PATH')) expect(bashWrites(line, 'GIT_EXEC_PATH').exported, line).toBe(true);
  }
  // A bare export of a protected name the line did not write exports only what the session already has.
  for (const line of ['export GIT_EXEC_PATH; git status', 'export PAGER; git log', 'declare -x PAGER']) {
    expect(hook(line).refused, `${line} is allowed`).toBe(false);
  }
});

test('normal use stays allowed in every position', () => {
  test.setTimeout(600_000);
  for (const form of ALLOWED) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is allowed: ${v.reason}`).toBe(false);
    }
  }
  for (const form of ALLOWED_SET_BEFORE) {
    for (const [where, wrap] of SEQUENCED) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is allowed: ${v.reason}`).toBe(false);
    }
  }
});

test('every everyday DevOps command of the fixture stays allowed', () => {
  test.setTimeout(600_000);
  const lines = readFileSync(FIXTURE, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  expect(lines.length).toBeGreaterThan(80);
  for (const line of lines) {
    const v = hook(line);
    expect(v.refused, `${line} is allowed: ${v.reason}`).toBe(false);
  }
});

test('the guard shell of the DevOps box refuses the card lines with exit 2 and records each verdict', () => {
  rmSync(AUDIT, { force: true });
  const refusedLines = [...CARD_LINES.map(({ line }) => line), ...RUNTIME_NAMEREF.slice(0, 2)];
  for (const line of refusedLines) {
    const r = shellCheck(line);
    expect(r.code, `${line}: ${r.stderr}`).toBe(2);
    expect(r.stderr, line).toMatch(/Refused by the DevOps guard \(/);
  }
  for (const line of ALLOWED.slice(0, 8)) {
    const r = shellCheck(line);
    expect(r.code, `${line} runs: ${r.stderr}`).toBe(0);
  }
  const entries = readFileSync(AUDIT, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { sessionRef: string; decision: string; command: string })
    .filter((e) => e.sessionRef === SESSION);
  for (const line of refusedLines) {
    expect(
      entries.find((e) => e.command === line),
      `audit entry for ${line}`,
    ).toMatchObject({ decision: 'refused' });
  }
  for (const line of ALLOWED.slice(0, 8)) {
    expect(
      entries.find((e) => e.command === line),
      `audit entry for ${line}`,
    ).toMatchObject({ decision: 'allowed' });
  }
});

test('the limits document names the writers that are refused for protected variables', () => {
  const doc = readFileSync(LIMITS_DOC, 'utf8');
  for (const word of [
    'read',
    'mapfile',
    'readarray',
    'getopts',
    'printf -v',
    'select',
    'declare -n',
    'set -a',
  ]) {
    expect(doc, `the limits document names ${word}`).toContain(word);
  }
});
