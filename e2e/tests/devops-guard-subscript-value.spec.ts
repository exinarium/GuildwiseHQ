import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_DIR, ROOT } from '../support/env.ts';

// The DevOps guard and a value that puts a command into arithmetic through an array subscript (`x='a[$(cmd)]'`): bash
// evaluates the value as a number wherever the variable is used as one and runs the command in the subscript. Each line
// goes through the built runner exactly as a DevOps session sends it: the Claude Code PreToolUse hook (`aom devops-guard`)
// and the guard shell of the DevOps box (`aom devops-guard --shell-check`, exit 2 refuses). Real bash shows that every
// refused form really runs its command. No server is needed.
test.describe.configure({ mode: 'serial' });

const AOM = join(ROOT, 'apps/runner/dist/aom.mjs');
const WORK = join(E2E_DIR, 'devops-guard-subscript-value');
const CFG = join(WORK, 'guard.json');
const AUDIT = join(WORK, 'audit.jsonl');
const SESSION = 'e2e-subscript';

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

/** Whether bash runs the command in the subscript: the form with `CMD` as `touch <marker>`, then the sink. */
function bashRuns(form: string, sink: string, n: number): boolean {
  const marker = join(WORK, `ran-${n}`);
  rmSync(marker, { force: true });
  spawnSync('bash', ['-c', `${form.replaceAll('CMD', `touch ${marker}`)}\n${sink}`], {
    cwd: WORK,
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: 30_000,
  });
  return existsSync(marker);
}

const auditEntries = (): Array<{ sessionRef: string; decision: string; rule: string; command: string }> =>
  existsSync(AUDIT)
    ? readFileSync(AUDIT, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l))
    : [];

/** A refused form (`CMD` is the command in the subscript) and the later use that makes bash read it as a number. */
interface Form {
  ac: string;
  form: string;
  sink: string;
  /** an older rule refuses it first: a heredoc body is judged as command lines (`a[$(id)]` is no command word) */
  anyRule?: true;
}

/** Every form of the card, for `$( )` and for backticks. The guard sees each with `id` as the command. */
const REFUSED: Form[] = [
  { ac: 'AC1 plain', form: "x='a[$(CMD)]'", sink: '(( x ))' },
  { ac: 'AC1 plain', form: "x='a[`CMD`]'", sink: '(( x ))' },
  { ac: 'AC1 live', form: 'x=a[$(CMD)]', sink: ':' },
  { ac: 'AC1 live', form: 'x="a[`CMD`]"', sink: ':' },
  { ac: 'AC1 env', form: "env x='a[$(CMD)]' bash -c '(( x ))'", sink: ':' },
  { ac: 'AC2 declare', form: "declare x='a[$(CMD)]'", sink: '(( x ))' },
  { ac: 'AC2 declare', form: "declare x='a[`CMD`]'", sink: '(( x ))' },
  { ac: 'AC2 declare -i', form: "declare -i x='a[$(CMD)]'", sink: ':' },
  { ac: 'AC2 typeset', form: "typeset x='a[$(CMD)]'", sink: '(( x ))' },
  { ac: 'AC2 typeset', form: "typeset x='a[`CMD`]'", sink: '(( x ))' },
  { ac: 'AC2 local', form: "f() { local x='a[$(CMD)]'; (( x )); }; f", sink: ':' },
  { ac: 'AC2 local', form: "f() { local x='a[`CMD`]'; (( x )); }; f", sink: ':' },
  { ac: 'AC2 export', form: "export x='a[$(CMD)]'", sink: '(( x ))' },
  { ac: 'AC2 export', form: "export x='a[`CMD`]'", sink: '(( x ))' },
  { ac: 'AC3 read', form: "read x <<< 'a[$(CMD)]'", sink: '(( x ))' },
  { ac: 'AC3 read', form: "read x <<< 'a[`CMD`]'", sink: '(( x ))' },
  // read without -r joins a line that ends in a backslash with the next one
  { ac: 'AC3 read continuation', form: "read x <<< 'a[$\\\n(CMD)]'", sink: '(( x ))' },
  { ac: 'AC3 read heredoc', form: "read x <<'EOF'\na[$(CMD)]\nEOF", sink: '(( x ))', anyRule: true },
  { ac: 'AC3 read heredoc field', form: "read n x <<'EOF'\n1 a[`CMD`]\nEOF", sink: '(( x ))' },
  { ac: 'AC3 read loop', form: "while read x; do (( x )); done <<< 'a[`CMD`]'", sink: ':' },
  { ac: 'AC3 mapfile', form: "mapfile -t arr <<< 'a[$(CMD)]'", sink: '(( arr[0] ))' },
];

/** Where a form stands: alone, after another command, after a pipe and in a subshell. */
const WRAPPERS: Array<[string, (f: string) => string]> = [
  ['alone', (f) => f],
  ['after ;', (f) => `true; ${f}`],
  ['after &&', (f) => `true && ${f}`],
  ['after ||', (f) => `false || ${f}`],
  ['after a pipe', (f) => `echo hi | ${f}`],
  ['in a subshell', (f) => `( ${f}\n)`],
];

/** Normal values with brackets or substitutions, and everyday lines with a script body: allowed. */
const ALLOWED = [
  "x='a[0]'",
  "x='a[i]'",
  "x='a[i]'; (( x ))",
  'declare -a a; a[0]=1',
  "x='see [notes]'",
  "read x <<< 'see [notes]'",
  'x=$(date)',
  'x=`hostname`',
  'export PATH="$PATH:/opt/bin"',
  'x=${arr[$(hostname)]}',
  'msg="[$(date +%T)] start"',
  'arr[$(date +%s)]=1',
  'last=$(( ${#arr[@]} - 1 ))',
  'read -r -d \'\' S <<\'EOF\'\n#!/bin/sh\nset -e\n[ -f /etc/os-release ] && . /etc/os-release\necho "[$(date +%T)] start on ${HOSTNAME}"\nfor i in "${!arr[@]}"; do echo "${arr[$i]}"; done\nEOF',
];

const REASON =
  /^Refused by the DevOps guard \(loads_code\): .*a value with a command in an array subscript \(`a\[\$\(…\)\]`\) runs that command whenever the shell reads the value as a number/;

const asGuardSees = (form: string): string => form.replaceAll('CMD', 'id');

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

test('bash really runs the command in the subscript in every refused form', () => {
  REFUSED.forEach(({ form, sink }, n) => {
    expect(bashRuns(form, sink, n), `bash runs the command of ${JSON.stringify(form)}`).toBe(true);
  });
});

test('GWP-732 AC1-AC4: every form is refused alone, after ; && || and a pipe, and in a subshell, without its value in the reason', () => {
  test.setTimeout(300_000);
  for (const { ac, form, anyRule } of REFUSED) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(asGuardSees(form));
      const v = hook(line);
      expect(v.refused, `${ac} ${where}: ${line} is refused`).toBe(true);
      expect(v.reason, `${ac} ${where}: ${line}`).toMatch(
        anyRule ? /^Refused by the DevOps guard \(/ : REASON,
      );
      if (anyRule) continue;
      expect(v.reason, `${ac} ${where}: the reason does not echo the value`).not.toContain('(id)');
      expect(v.reason).not.toContain('`id`');
    }
  }
});

test('GWP-732: the refusal names the variable, never a secret-looking value', () => {
  const v = hook("export API_TOKEN='s3cr3tvalue+a[$(id)]'");
  expect(v.refused).toBe(true);
  expect(v.reason).toMatch(REASON);
  expect(v.reason).toContain('`API_TOKEN`');
  expect(v.reason).not.toContain('s3cr3tvalue');
});

test('GWP-732 AC5: normal values with brackets and ordinary substitutions stay allowed', () => {
  for (const line of ALLOWED) {
    const v = hook(line);
    expect(v.refused, `${line} is allowed: ${v.reason}`).toBe(false);
  }
});

test('GWP-732 AC6: every line of the everyday DevOps commands list is allowed by the built hook', () => {
  test.setTimeout(300_000);
  const lines = readFileSync(join(ROOT, 'apps/runner/test/fixtures/devops-normal-commands.txt'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  expect(lines.length).toBeGreaterThanOrEqual(50);
  const refused = lines
    .map((line) => ({ line, v: hook(line) }))
    .filter(({ v }) => v.refused)
    .map(({ line, v }) => `${line} -> ${v.reason}`);
  expect(refused, 'everyday commands refused by the hook').toEqual([]);
});

test('GWP-732 AC8: the limits document keeps only the forms the guard cannot see, and its example is refused', () => {
  const doc = readFileSync(join(ROOT, 'docs/security/devops-guard-limits.md'), 'utf8');
  expect(doc, 'the old gap row with the visible forms is gone').not.toContain(
    '| A variable whose value is evaluated as arithmetic |',
  );
  const gap = doc
    .split('\n')
    .find((l) => l.startsWith('| A value the guard cannot see that is later read as a number |'));
  expect(gap, 'the row of values the guard cannot see').toBeDefined();
  for (const part of [
    'The guard refuses such a value when it is written on the line',
    'built at run time',
    'read from a file',
    'inherited from the environment',
    'passed as a script argument',
    'The box and the egress allowlist',
  ])
    expect(gap, `the row names ${part}`).toContain(part);
  expect(doc).toContain(
    "A value written on the line that holds a command in an array subscript (`x='a[$(cmd)]'`)\n  is refused (`loads_code`)",
  );
  expect(hook("x='a[$(cmd)]'").reason).toMatch(REASON);
});

test('the guard shell of the DevOps box refuses the same forms with exit 2 and records each verdict in the audit', () => {
  rmSync(AUDIT, { force: true });
  const refusedLines = REFUSED.filter((f) => !f.anyRule).map(({ form }) => asGuardSees(form));
  for (const line of refusedLines) {
    const r = shellCheck(line);
    expect(r.code, `${line}: ${r.stderr}`).toBe(2);
    expect(r.stderr, line).toMatch(REASON);
  }
  for (const line of ALLOWED) {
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
  for (const line of ALLOWED) {
    expect(
      entries.find((e) => e.command === line),
      `audit entry for ${line}`,
    ).toMatchObject({ decision: 'allowed' });
  }
});
