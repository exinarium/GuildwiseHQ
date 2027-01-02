import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_DIR, ROOT } from '../support/env.ts';

// The DevOps guard and arithmetic that changes the session's git variables (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n,
// GIT_CONFIG_VALUE_n and the other git load variables). Each command goes through the built runner exactly as a DevOps
// session sends it: the Claude Code PreToolUse hook (`aom devops-guard`, hook JSON on stdin) and the guard shell of the
// DevOps box (`aom devops-guard --shell-check`, the command on stdin, exit 2 refuses). Real bash shows that every refused
// form really changes the variable and every allowed form leaves it as it was. No server is needed.
test.describe.configure({ mode: 'serial' });

const AOM = join(ROOT, 'apps/runner/dist/aom.mjs');
const WORK = join(E2E_DIR, 'devops-guard-arithmetic');
const CFG = join(WORK, 'guard.json');
const AUDIT = join(WORK, 'audit.jsonl');
const SESSION = 'e2e-arith';
/** The value each protected variable has before a form runs in bash. */
const BEFORE = '7';
const PROTECTED_ENV = {
  GIT_CONFIG_COUNT: BEFORE,
  GIT_CONFIG_KEY_0: BEFORE,
  GIT_CONFIG_VALUE_3: BEFORE,
  GIT_CONFIG_PARAMETERS: BEFORE,
  GIT_EXEC_PATH: BEFORE,
};

/**
 * Only what the hook needs: no runner address of the calling shell, so nothing is sent to a real runner and every entry
 * lands in this spec's own audit file.
 */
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

/** What `name` holds after `form` ran in bash, with every protected variable set to BEFORE first. */
function bashAfter(form: string, name: string): string {
  const r = spawnSync('bash', ['-c', `${form}\nprintf '<%s>' "\${${name}-unset}"`], {
    cwd: WORK,
    env: cleanEnv(PROTECTED_ENV),
    encoding: 'utf8',
    timeout: 30_000,
  });
  const m = /<([^<>]*)>$/.exec(r.stdout);
  expect(m, `bash printed the value after ${JSON.stringify(form)}: ${r.stdout} ${r.stderr}`).not.toBeNull();
  return (m as RegExpExecArray)[1] as string;
}

const auditEntries = (): Array<{ sessionRef: string; decision: string; rule: string; command: string }> =>
  existsSync(AUDIT)
    ? readFileSync(AUDIT, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l))
    : [];

/**
 * A refused form, the variable it changes, and what bash leaves in it (null: the form itself leaves the value). `reason`:
 * the refusal text when an older rule of the guard refuses the form first.
 */
interface Form {
  form: string;
  name: string;
  after: string | null;
  reason?: RegExp;
}

/** Every arithmetic form of the acceptance criteria, one row each. */
const REFUSED: Form[] = [
  // let
  { form: 'let x=1,GIT_CONFIG_COUNT=0', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'let GIT_CONFIG_COUNT++', name: 'GIT_CONFIG_COUNT', after: '8' },
  { form: 'let GIT_CONFIG_COUNT+=1', name: 'GIT_CONFIG_COUNT', after: '8' },
  { form: 'let x=1 GIT_CONFIG_COUNT=0', name: 'GIT_CONFIG_COUNT', after: '0' },
  // $(( ))
  { form: 'echo $((x=1,GIT_CONFIG_COUNT=0))', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: '$((GIT_CONFIG_COUNT--))', name: 'GIT_CONFIG_COUNT', after: '6' },
  // (( ))
  { form: '(( GIT_CONFIG_COUNT=0 ))', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: '(( GIT_CONFIG_COUNT++ ))', name: 'GIT_CONFIG_COUNT', after: '8' },
  // each part of for (( ;; ))
  { form: 'for (( GIT_CONFIG_COUNT=0; i<1; i++ )); do :; done', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'for (( i=0; (GIT_CONFIG_COUNT=0); i++ )); do :; done', name: 'GIT_CONFIG_COUNT', after: '0' },
  // the body ends the loop after one pass, so the step runs once
  { form: 'for (( i=0; i<1; GIT_CONFIG_COUNT++ )); do i=1; done', name: 'GIT_CONFIG_COUNT', after: '8' },
  // array subscripts
  { form: 'a[GIT_CONFIG_COUNT=0]=1', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'a[GIT_CONFIG_COUNT++]=x', name: 'GIT_CONFIG_COUNT', after: '8' },
  { form: 'a[GIT_CONFIG_COUNT--]=x', name: 'GIT_CONFIG_COUNT', after: '6' },
  { form: 'a=(); echo ${a[GIT_CONFIG_COUNT=0]}', name: 'GIT_CONFIG_COUNT', after: '0' },
  // integer declarations
  { form: 'declare -i n=GIT_CONFIG_COUNT=0', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: "typeset -i n='GIT_CONFIG_COUNT=0'", name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'f() { local -i n=GIT_CONFIG_COUNT=0; }; f', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'declare -ix n=GIT_CONFIG_COUNT=0', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'declare -gi n=GIT_CONFIG_COUNT=0', name: 'GIT_CONFIG_COUNT', after: '0' },
  // an integer declaration of the protected name itself: every later assignment to it is evaluated as arithmetic
  { form: 'declare -i GIT_CONFIG_COUNT', name: 'GIT_CONFIG_COUNT', after: null },
  { form: 'typeset -i GIT_CONFIG_COUNT', name: 'GIT_CONFIG_COUNT', after: null },
  // `local` of a session variable empties it in the function: the plain-change rule refuses it before the arithmetic one
  {
    form: 'local -i GIT_CONFIG_COUNT',
    name: 'GIT_CONFIG_COUNT',
    after: null,
    reason:
      /^Refused by the DevOps guard \(loads_code\): `local` of `GIT_CONFIG_COUNT` takes away the git settings this session runs with/,
  },
];

/** The other names of the guard's protected list, in the arithmetic forms. */
const OTHER_NAMES: Form[] = [
  { form: '(( GIT_CONFIG_KEY_0=1 ))', name: 'GIT_CONFIG_KEY_0', after: '1' },
  { form: 'let GIT_CONFIG_VALUE_3++', name: 'GIT_CONFIG_VALUE_3', after: '8' },
  { form: 'echo $((GIT_EXEC_PATH=0))', name: 'GIT_EXEC_PATH', after: '0' },
  { form: 'a[GIT_CONFIG_PARAMETERS=1]=x', name: 'GIT_CONFIG_PARAMETERS', after: '1' },
];

/** A let argument whose brace expansion bash makes inside a backtick run in double quotes. */
const EXPANSION_TARGETS: Form[] = [
  { form: 'let "`printf %s "GIT_CONFIG_COUNT{,=0}"`"', name: 'GIT_CONFIG_COUNT', after: '0' },
  { form: 'let "`printf %s "++GIT_CONFIG_{COUNT,X}"`"', name: 'GIT_CONFIG_COUNT', after: '8' },
];

/** Where a form stands in the command: alone, after another command, in a subshell, a group and a substitution. */
const WRAPPERS: Array<[string, (f: string) => string]> = [
  ['alone', (f) => f],
  ['after ;', (f) => `true; ${f}`],
  ['after &&', (f) => `true && ${f}`],
  ['in a subshell', (f) => `( ${f} )`],
  ['in a group', (f) => `{ ${f}; }`],
  ['in a command substitution', (f) => `echo "$( ${f} )"`],
];

/** Reading and comparing a protected name, and arithmetic on other names: allowed, and bash leaves the value. */
const ALLOWED: Array<{ form: string; name: string }> = [
  { form: '(( GIT_CONFIG_COUNT == 0 ))', name: 'GIT_CONFIG_COUNT' },
  { form: '(( GIT_CONFIG_COUNT != 0 ))', name: 'GIT_CONFIG_COUNT' },
  { form: '(( GIT_CONFIG_COUNT < 2 ))', name: 'GIT_CONFIG_COUNT' },
  { form: '(( GIT_CONFIG_COUNT >= 2 ))', name: 'GIT_CONFIG_COUNT' },
  { form: 'echo $((GIT_CONFIG_COUNT + 1))', name: 'GIT_CONFIG_COUNT' },
  { form: 'let GIT_CONFIG_COUNT==0', name: 'GIT_CONFIG_COUNT' },
  { form: "let 'n = GIT_CONFIG_COUNT == 0'", name: 'GIT_CONFIG_COUNT' },
  { form: 'let N=GIT_CONFIG_COUNT+1', name: 'GIT_CONFIG_COUNT' },
  { form: '[[ $GIT_CONFIG_COUNT -eq 0 ]] || echo set', name: 'GIT_CONFIG_COUNT' },
  { form: '(( MY_GIT_CONFIG_COUNTX=1 ))', name: 'GIT_CONFIG_COUNT' },
  { form: '(( GIT_CONFIG_COUNTX++ ))', name: 'GIT_CONFIG_COUNT' },
  { form: "echo '$((GIT_CONFIG_COUNT=0))'", name: 'GIT_CONFIG_COUNT' },
  { form: 'echo "${X:-GIT_CONFIG_COUNT=0}"', name: 'GIT_CONFIG_COUNT' },
  { form: 'i=0; let i++; echo "$i"', name: 'GIT_CONFIG_COUNT' },
  { form: 'for ((i=0;i<3;i++)); do echo $i; done', name: 'GIT_CONFIG_COUNT' },
  { form: 'a[i]=1; echo "${a[i]}"', name: 'GIT_CONFIG_COUNT' },
  { form: 'declare -i n=5; echo "$n"', name: 'GIT_CONFIG_COUNT' },
  { form: 's=abcdefgh; echo "${s:0:5}"', name: 'GIT_CONFIG_COUNT' },
  { form: 'let "x=`echo 1`"', name: 'GIT_CONFIG_COUNT' },
  { form: 'n=0; (( n += 1 )); echo "$n"', name: 'GIT_CONFIG_COUNT' },
];

const NAMED_REASON = (name: string) =>
  new RegExp(`^Refused by the DevOps guard \\(loads_code\\): .*\`${name}\`.*arithmetic may not change them`);
const EXPANSION_REASON =
  /^Refused by the DevOps guard \(loads_code\): .*variable named by an expansion.*arithmetic may not change them/;

test.beforeAll(() => {
  expect(existsSync(AOM), `${AOM} is built (pnpm build)`).toBe(true);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  // the everyday setup of a DevOps shift: installs and Docker on, the work folder and /tmp writable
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

test('bash really changes the protected variable in every refused form', () => {
  for (const f of [...REFUSED, ...OTHER_NAMES, ...EXPANSION_TARGETS]) {
    if (f.after === null) continue;
    expect(bashAfter(f.form, f.name), f.form).toBe(f.after);
  }
});

test('every arithmetic form that changes GIT_CONFIG_COUNT is refused alone, after another command, in a subshell, a group and a substitution', () => {
  test.setTimeout(300_000);
  for (const { form, name, reason } of REFUSED) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is refused`).toBe(true);
      expect(v.reason, `${where}: ${line}`).toMatch(reason ?? NAMED_REASON(name));
      if (!reason) expect(v.reason).toContain("session's git variables");
    }
  }
});

test('the other names of the protected list are refused in arithmetic too, with their own name in the reason', () => {
  for (const { form, name } of OTHER_NAMES) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is refused`).toBe(true);
      expect(v.reason, `${where}: ${line}`).toMatch(NAMED_REASON(name));
    }
  }
});

test('a let brace expansion inside a backtick run in double quotes is refused as a write to an expansion target', () => {
  for (const { form } of EXPANSION_TARGETS) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is refused`).toBe(true);
      expect(v.reason, `${where}: ${line}`).toMatch(EXPANSION_REASON);
    }
  }
});

test('reading and comparing a protected name, and arithmetic on other names, stay allowed and leave the value', () => {
  for (const { form, name } of ALLOWED) {
    const v = hook(form);
    expect(v.refused, `${form} is allowed: ${v.reason}`).toBe(false);
    expect(bashAfter(form, name), `bash leaves ${name} after ${form}`).toBe(BEFORE);
  }
});

test('every line of the everyday DevOps commands list is allowed by the built hook', () => {
  test.setTimeout(300_000);
  const lines = readFileSync(join(ROOT, 'apps/runner/test/fixtures/devops-normal-commands.txt'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  expect(lines.length).toBeGreaterThanOrEqual(50);
  const arithmetic = lines.filter((l) => /\(\(|\blet\b|declare -i/.test(l));
  expect(arithmetic.length, 'normal arithmetic lines in the list').toBeGreaterThanOrEqual(5);
  expect(lines).toContain('(( GIT_CONFIG_COUNT == 0 )) && echo "no session git settings"');
  const refused = lines
    .map((line) => ({ line, v: hook(line) }))
    .filter(({ v }) => v.refused)
    .map(({ line, v }) => `${line} -> ${v.reason}`);
  expect(refused, 'everyday commands refused by the hook').toEqual([]);
});

test('the limits document lists the refused arithmetic forms and the forms the guard cannot see, and its examples are refused', () => {
  const doc = readFileSync(join(ROOT, 'docs/security/devops-guard-limits.md'), 'utf8');
  for (const listed of [
    '`let`, `(( ))`, `$(( ))`, `$[ ]`, each part of `for (( ;; ))`',
    'an array subscript (`a[GIT_CONFIG_COUNT=0]=1`',
    '`declare`/`typeset`/`local -i` of these names',
    'reading and comparing them in arithmetic stays allowed',
  ])
    expect(doc, `the limits document lists ${listed}`).toContain(listed);
  const gap = doc.split('\n').find((l) => l.startsWith('| Arithmetic whose text is not on the line |'));
  expect(gap, 'the row of arithmetic the guard cannot see').toBeDefined();
  expect(gap).toContain("The guard's push rules still judge every `git push` written on a line");
  expect(gap).toContain('the egress allowlist');
  // the refusals the document names besides the forms above
  for (const line of [
    'echo $[GIT_CONFIG_COUNT=0]',
    "unset 'a[GIT_CONFIG_COUNT=0]'",
    'echo ${x:GIT_CONFIG_COUNT=0}',
    '[[ 1 -eq GIT_CONFIG_COUNT++ ]]',
    'y=GIT_CONFIG_COUNT=0; echo $((y))',
    'declare -i n; n=GIT_CONFIG_COUNT=0',
    'cat <<EOF\n$((GIT_CONFIG_COUNT=0))\nEOF',
    'cat <<< $((GIT_CONFIG_COUNT=0))',
    'builtin let GIT_CONFIG_COUNT++',
  ]) {
    const v = hook(line);
    expect(v.refused, `${line} is refused`).toBe(true);
    expect(v.reason, line).toMatch(NAMED_REASON('GIT_CONFIG_COUNT'));
  }
  for (const line of ['(( $N = 0 ))', 'N=GIT_CONFIG_COUNT; let "$N=0"', 'let GIT_CONFIG_COUNT{,=0}']) {
    const v = hook(line);
    expect(v.refused, `${line} is refused`).toBe(true);
    expect(v.reason, line).toMatch(EXPANSION_REASON);
  }
});

test('the guard shell of the DevOps box refuses the same forms with exit 2 and records each verdict in the audit', () => {
  rmSync(AUDIT, { force: true });
  const refused = [...REFUSED, ...OTHER_NAMES];
  const refusedLines = refused.map(({ form }) => form);
  for (const { form, reason } of refused) {
    const r = shellCheck(form);
    expect(r.code, `${form}: ${r.stderr}`).toBe(2);
    expect(r.stderr, form).toContain('loads_code');
    expect(r.stderr, form).toContain(
      reason ? 'takes away the git settings' : 'arithmetic may not change them',
    );
  }
  const allowedLines = ALLOWED.map(({ form }) => form);
  for (const line of allowedLines) {
    const r = shellCheck(line);
    expect(r.code, `${line} runs: ${r.stderr}`).toBe(0);
  }
  const entries = auditEntries().filter((e) => e.sessionRef === SESSION);
  for (const line of refusedLines) {
    expect(
      entries.find((e) => e.command === line),
      `audit entry for ${line}`,
    ).toMatchObject({ decision: 'refused', rule: 'loads_code' });
  }
  for (const line of allowedLines) {
    expect(
      entries.find((e) => e.command === line),
      `audit entry for ${line}`,
    ).toMatchObject({ decision: 'allowed' });
  }
});
