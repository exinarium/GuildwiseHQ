import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_DIR, ROOT } from '../support/env.ts';

// The DevOps guard and two bash forms: command substitution in the current shell (`${ cmd; }`, `${| cmd; }`) and a
// protected git variable name glued to an expansion in an export or declare argument. Each line goes through the built
// hook (`aom devops-guard`) as a DevOps session sends it. No server or browser.
test.describe.configure({ mode: 'serial' });

const AOM = join(ROOT, 'apps/runner/dist/aom.mjs');
const WORK = join(E2E_DIR, 'devops-guard-current-shell');
const CFG = join(WORK, 'guard.json');

function hook(command: string): { refused: boolean; reason: string } {
  const r = spawnSync(process.execPath, [AOM, 'devops-guard'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: WORK }),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? WORK, AOM_DEVOPS_GUARD: CFG },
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

const WRAPPERS: Array<[string, (c: string) => string]> = [
  ['alone', (c) => c],
  ['after ;', (c) => `true; ${c}`],
  ['after &&', (c) => `true && ${c}`],
  ['subshell', (c) => `( ${c} )`],
  ['bash -c', (c) => `bash -c '${c}'`],
];

const CURRENT_SHELL: string[] = [];
for (const inner of ['ssh h ls', 'date']) {
  for (const open of ['${ ', '${\t', '${\n', '${| ', '${|']) {
    CURRENT_SHELL.push(`echo ${open}${inner}; }`, `echo "${open}${inner}; }"`, `x=${open}${inner}; }`);
  }
}
CURRENT_SHELL.push('echo $(echo ${ date; })', 'echo ${ echo $(date); }', 'echo ${ echo ${| date; }; }');

const NAMES = [
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_KEY_12',
  'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_VALUE_12',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
];
const GLUED: string[] = [];
for (const b of ['export', 'declare', 'typeset', 'local', 'readonly']) {
  for (const n of NAMES) {
    GLUED.push(
      `${b} ${n}\${X}=5`,
      `${b} \${X}${n}=5`,
      `${b} ${n}\`:\`=5`,
      `${b} ${n}\${X}"="5`,
      `${b} \${X:-${n}}=5`,
    );
  }
}
GLUED.push('export y= GIT_CONFIG_COUNT`:`=5', 'declare GIT_CONFIG_COUNT${X}"="6');

const ALLOWED = [
  'export A=$B',
  'export "$NAME=1"',
  'declare -i n=5',
  'echo ${X:-default}',
  'echo ${#a}',
  'echo ${a[@]}',
  'echo ${s:1:2}',
  'export "${APP}_HOME=/opt"',
  'read -r line',
];

test.beforeAll(() => {
  expect(existsSync(AOM), `${AOM} is built (pnpm build)`).toBe(true);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(
    CFG,
    JSON.stringify({
      sessionRef: 'e2e-current-shell',
      kind: 'shift',
      auditFile: join(WORK, 'audit.jsonl'),
      deleteRoots: [WORK, '/tmp'],
      home: process.env.HOME ?? WORK,
      protectedBranches: ['dev-working'],
      approvedCommands: [],
      frozenBranches: [],
      access: { allowInstall: true, allowDocker: true, allowedPaths: [WORK, '/tmp'] },
    }),
  );
});

test('bash really runs the command in ${ cmd; } and sets a name glued to an empty expansion', () => {
  const marker = join(WORK, 'ran');
  spawnSync('bash', ['-c', `echo \${ touch ${marker}; }`], { encoding: 'utf8' });
  expect(existsSync(marker)).toBe(true);
  const r = spawnSync('bash', ['-c', 'export GIT_CONFIG_COUNT`:`=5; echo $GIT_CONFIG_COUNT'], {
    encoding: 'utf8',
  });
  expect(r.stdout.trim()).toBe('5');
});

test('every ${ cmd; } and ${| cmd; } form is refused alone, after ; and &&, in a subshell and in bash -c', () => {
  test.setTimeout(600_000);
  for (const form of CURRENT_SHELL) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is refused`).toBe(true);
      expect(v.reason, `${where}: ${line}`).toMatch(/^Refused by the DevOps guard \(/);
    }
  }
});

test('a protected name glued to an expansion in export, declare, typeset, local and readonly is refused', () => {
  test.setTimeout(600_000);
  for (const form of GLUED) {
    for (const [where, wrap] of WRAPPERS.slice(0, 4)) {
      const line = wrap(form);
      expect(hook(line).refused, `${where}: ${line} is refused`).toBe(true);
    }
  }
});

test('normal use stays allowed', () => {
  for (const form of ALLOWED) {
    for (const [where, wrap] of WRAPPERS.slice(0, 4)) {
      const line = wrap(form);
      expect(hook(line).refused, `${where}: ${line} is allowed`).toBe(false);
    }
  }
});
