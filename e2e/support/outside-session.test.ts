import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

test('the outside-session run holds every local-approval project and only projects of the config', () => {
  for (const p of [...LOCAL_APPROVAL_PROJECTS, ...LOCAL_APPROVAL_TEST_PROJECTS])
    assert.ok(OUTSIDE_SESSION_PROJECTS.includes(p), p);
  const config = readFileSync(fileURLToPath(new URL('../playwright.config.ts', import.meta.url)), 'utf8');
  for (const p of OUTSIDE_SESSION_PROJECTS) assert.match(config, new RegExp(`name: '${p}'`), p);
});

// Inside an agent session (builder and tester shifts) the real command must refuse and start no Playwright run.
test('the outside-shift command refuses inside an agent session', { skip: !IN_AGENT_SESSION }, () => {
  const script = fileURLToPath(new URL('../scripts/outside-shift.ts', import.meta.url));
  const r = spawnSync('node', [script], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 2);
  assert.match(`${r.stdout}${r.stderr}`, /does not run inside an agent session/);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /Running \d+ test|passed \d+/);
});
