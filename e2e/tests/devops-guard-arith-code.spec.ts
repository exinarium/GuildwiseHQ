import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_DIR, ROOT } from '../support/env.ts';

// The DevOps guard and arithmetic text that holds an array subscript with a command (`let 'a[$(cmd)]'`,
// `[[ 'a[$(cmd)]' -eq 1 ]]`, `${s:'a[$(cmd)]'}`): bash runs the command at once. Each line goes through the built
// hook (`aom devops-guard`) as a DevOps session sends it. No server or browser.
test.describe.configure({ mode: 'serial' });

const AOM = join(ROOT, 'apps/runner/dist/aom.mjs');
const WORK = join(E2E_DIR, 'devops-guard-arith-code');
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

const SUB = 'a[$(id)]';
const TICK = 'a[`id`]';
const OPS = ['-eq', '-ne', '-lt', '-le', '-gt', '-ge'];

const REFUSED: string[] = [];
for (const s of [SUB, TICK]) {
  REFUSED.push(`let '${s}'`, `let x='${s}'+1`, `let "${s}"`);
  for (const op of OPS) REFUSED.push(`[[ '${s}' ${op} 1 ]]`, `[[ 1 ${op} '${s}' ]]`);
  REFUSED.push(`echo \${v:'${s}'}`, `echo \${v:0:'${s}'}`, `echo \${arr[@]:'${s}'}`, `echo \${@:'${s}':1}`);
  REFUSED.push(`test -v '${s}'`, `[[ -v ${s} ]]`, `printf -v '${s}' x`, `read '${s}'`, `unset '${s}'`);
  REFUSED.push(`declare -i x='${s}'`, `declare '${s}'=v`, `echo \${astr:$'\\x24(id)'}`);
}
REFUSED.push("echo ${s:$'\\x24(id)'}", `echo \${s:$'${'😀'.repeat(12)}\\x24(id)'}`, "let 'a[$(id)]'");

const WRAPPERS: Array<[string, (c: string) => string]> = [
  ['alone', (c) => c],
  ['after ;', (c) => `true; ${c}`],
  ['after &&', (c) => `true && ${c}`],
  ['subshell', (c) => `( ${c} )`],
  // Single quotes give the inner shell the form as it is. In double quotes the outer shell would expand the `${ }` itself
  // and read `$'…'` as plain text, so the inner shell would never see the substring offset.
  ['bash -c', (c) => `bash -c '${c.replace(/'/g, `'\\''`)}'`],
];

const ALLOWED = [
  'let i=i+1',
  "let 'i += 2'",
  '[[ $n -eq 1 ]]',
  '[[ ${#a[@]} -gt 0 ]]',
  'echo ${s:0:3}',
  'echo ${s:i:2}',
  'echo ${a[@]:1}',
  'a[0]=x',
  'a[i]=x',
  'echo ${a[i]}',
  'echo ${a[$i]}',
  'test -v a[0]',
  "unset 'a[0]'",
  "printf -v out '%s' x",
  'declare -i n=5',
  'read -r line',
];

test.beforeAll(() => {
  expect(existsSync(AOM), `${AOM} is built (pnpm build)`).toBe(true);
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeFileSync(
    CFG,
    JSON.stringify({
      sessionRef: 'e2e-arith-code',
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

test('bash really runs the command in a let subscript', () => {
  const marker = join(WORK, 'ran');
  const r = spawnSync('bash', ['-c', `let 'a[$(touch ${marker})]'`], { encoding: 'utf8' });
  expect(r.status === 0 || r.status === 1).toBe(true);
  expect(existsSync(marker)).toBe(true);
});

test('every refused form is refused alone, after ; and &&, in a subshell and in bash -c, in one line without the command', () => {
  test.setTimeout(600_000);
  for (const form of REFUSED) {
    for (const [where, wrap] of WRAPPERS) {
      const line = wrap(form);
      const v = hook(line);
      expect(v.refused, `${where}: ${line} is refused`).toBe(true);
      expect(v.reason, `${where}: ${line}`).toMatch(/^Refused by the DevOps guard \(/);
      expect(v.reason.trim().split('\n').length, 'one line').toBe(1);
    }
  }
});

test('the refusal redacts a secret placed in the command', () => {
  const v = hook("export API_TOKEN='s3cr3tvalue123'; let 'a[$(id)]'");
  expect(v.refused).toBe(true);
  expect(v.reason).not.toContain('s3cr3tvalue123');
});

test('normal use stays allowed', () => {
  for (const form of ALLOWED) {
    for (const [where, wrap] of WRAPPERS.slice(0, 4)) {
      const line = wrap(form);
      expect(hook(line).refused, `${where}: ${line} is allowed`).toBe(false);
    }
  }
});
