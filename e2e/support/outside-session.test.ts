import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IN_AGENT_SESSION } from './env.ts';
import {
  LOCAL_APPROVAL_PROJECTS,
  LOCAL_APPROVAL_TEST_PROJECTS,
  OUTSIDE_SESSION_PROJECTS,
  outsideSessionRefusal,
  outsideSessionResult,
} from './outside-session.ts';

const t = (projectName: string, ...statuses: string[]) => ({
  projectName,
  results: statuses.map((status) => ({ status })),
});
const specOf = (...tests: ReturnType<typeof t>[]) => ({ suites: [{ specs: [{ tests }] }] });

test('the refusal names the rule inside an agent session and is null outside one', () => {
  assert.match(outsideSessionRefusal(true) ?? '', /does not run inside an agent session/);
  assert.match(outsideSessionRefusal(true) ?? '', /never writes from an agent session/);
  assert.equal(outsideSessionRefusal(false), null);
});

test('the result lists ran, all skipped and did not run, and is not ok when storage-vault was only skipped', () => {
  const report = specOf(
    t('storage-vault', 'skipped'),
    t('approval-passkey', 'passed'),
    t('approval-passkey', 'failed'),
    t('devops', 'passed', 'skipped'),
  );
  const r = outsideSessionResult(report, ['storage-vault', 'approval-passkey', 'devops', 'hygiene']);
  assert.deepEqual(r.lines, [
    'storage-vault: NOT RUN (all skipped)',
    'approval-passkey: ran (passed 1, failed 1, skipped 0)',
    'devops: NOT RUN (all skipped)',
    'hygiene: NOT RUN (did not run)',
  ]);
  assert.equal(r.ok, false);
  const good = outsideSessionResult(
    specOf(
      t('storage-vault', 'passed'),
      t('approval-passkey', 'passed'),
      t('maintenance-vault-file', 'passed'),
    ),
    [...LOCAL_APPROVAL_PROJECTS],
  );
  assert.equal(good.ok, true);
});

test('the project bootstrap (a tool approved on the computer) is a local-approval test project', () => {
  assert.ok(LOCAL_APPROVAL_TEST_PROJECTS.includes('bootstrap'));
  assert.ok(OUTSIDE_SESSION_PROJECTS.includes('bootstrap'));
});

test('the outside-session run holds every local-approval project and only projects of the config', () => {
  for (const p of [...LOCAL_APPROVAL_PROJECTS, ...LOCAL_APPROVAL_TEST_PROJECTS])
    assert.ok(OUTSIDE_SESSION_PROJECTS.includes(p), p);
  const config = readFileSync(fileURLToPath(new URL('../playwright.config.ts', import.meta.url)), 'utf8');
  for (const p of OUTSIDE_SESSION_PROJECTS) assert.match(config, new RegExp(`name: '${p}'`), p);
});

test('every spec that skips with the local-approval reason has its project in the outside-shift run, and every grantDevops spec skips', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const config = readFileSync(`${root}playwright.config.ts`, 'utf8');
  const projectOf = new Map<string, string>();
  for (const m of config.matchAll(/name: '([^']+)',\s*testMatch: '([^']+\.spec\.ts)'/g))
    projectOf.set(m[2] as string, m[1] as string);
  for (const file of readdirSync(`${root}tests`).filter((f) => f.endsWith('.spec.ts'))) {
    const source = readFileSync(`${root}tests/${file}`, 'utf8');
    const skips = source.includes('LOCAL_APPROVAL_REASON');
    if (source.includes('grantDevops('))
      assert.ok(skips, `${file} writes a DevOps grant but never skips in a session`);
    if (!skips) continue;
    const project = projectOf.get(file);
    assert.ok(project, `${file} has no project in playwright.config.ts`);
    assert.ok(
      OUTSIDE_SESSION_PROJECTS.includes(project),
      `${file}: project ${project} is not in outside-shift`,
    );
  }
});

// Inside an agent session (builder and tester shifts) the real command must refuse and start no Playwright run.
test('the outside-shift command refuses inside an agent session', { skip: !IN_AGENT_SESSION }, () => {
  const script = fileURLToPath(new URL('../scripts/outside-shift.ts', import.meta.url));
  const r = spawnSync('node', [script], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 2);
  assert.match(`${r.stdout}${r.stderr}`, /does not run inside an agent session/);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /Running \d+ test|passed \d+/);
});
