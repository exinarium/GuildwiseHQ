import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { IN_AGENT_SESSION } from './env.ts';
import {
  approveHeld,
  assertRunnerBuilt,
  denyHeld,
  grantDevops,
  killFakeServers,
  ownerSetupBeforeStart,
  runnerEnv,
  runnerPolicyDir,
  runnerToolchainsDir,
  writeOwnerPolicy,
} from './runner.ts';

const exited = (c: ChildProcess, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) return resolve(true);
    const t = setTimeout(() => resolve(false), ms);
    c.once('exit', () => {
      clearTimeout(t);
      resolve(true);
    });
  });

test('killFakeServers stops the web servers that serve a folder in the dir, nothing else', {
  skip: process.platform !== 'linux',
}, async () => {
  const base = mkdtempSync(join(tmpdir(), 'aom-e2e-unit-'));
  const dir = join(base, 'e2e');
  const other = join(base, 'other');
  for (const d of [join(dir, 'www'), join(other, 'www')]) mkdirSync(d, { recursive: true });
  const serve = (root: string) =>
    spawn('python3', ['-m', 'http.server', '0', '--bind', '127.0.0.1', '--directory', root], {
      stdio: 'ignore',
    });
  const inDir = serve(join(dir, 'www'));
  const elsewhere = serve(join(other, 'www'));
  // not a web server, though its command line names the dir (a `tail -f` of a log, say)
  const reader = spawn('sh', ['-c', 'sleep 30; true', join(dir, 'server.log')], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(killFakeServers(dir), 1);
    assert.equal(await exited(inDir, 5000), true);
    assert.equal(await exited(elsewhere, 300), false);
    assert.equal(await exited(reader, 300), false);
  } finally {
    for (const c of [inDir, elsewhere, reader]) c.kill('SIGKILL');
    rmSync(base, { recursive: true, force: true });
  }
});

test('ownerSetupBeforeStart merges into the pre-start policy, twice the same, and refuses after the start', {
  skip: IN_AGENT_SESSION,
}, () => {
  const home = join(mkdtempSync(join(tmpdir(), 'aom-e2e-unit-')), 'runner-x');
  const dir = runnerPolicyDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, vaultRemotes: ['a'] }));
  ownerSetupBeforeStart(home, { setupDone: true, hygiene: 'run' });
  const first = readFileSync(join(dir, 'policy.json'), 'utf8');
  assert.deepEqual(JSON.parse(first), { version: 1, vaultRemotes: ['a'], setupDone: true, hygiene: 'run' });
  ownerSetupBeforeStart(home, { setupDone: true, hygiene: 'run' });
  assert.equal(readFileSync(join(dir, 'policy.json'), 'utf8'), first);
  writeFileSync(join(dir, 'policy.key'), 'k');
  assert.throws(() => ownerSetupBeforeStart(home, { setupDone: true }), /started already/);
  assert.equal(existsSync(join(dir, 'policy.json')), true);
});

// Runs only inside an agent session (builder and tester shifts): the variables are never set, cleared or faked here.
test('the owner helpers refuse inside an agent session', { skip: !IN_AGENT_SESSION }, () => {
  assert.throws(() => ownerSetupBeforeStart('/nonexistent/h', { setupDone: true }), /agent session/);
  assert.throws(() => grantDevops('/nonexistent/h', { orgId: 'o', agentId: 'a' }), /agent session/);
  assert.throws(() => approveHeld('/nonexistent/h', 'x'), /agent session/);
  assert.throws(() => denyHeld('/nonexistent/h', 'x'), /agent session/);
  assert.throws(() => writeOwnerPolicy('/nonexistent/h', {}), /agent session/);
});

test('assertRunnerBuilt names the missing runner build', () => {
  assert.throws(
    () => assertRunnerBuilt('/nonexistent/dist/aom-runner.mjs'),
    /built runner is missing.*aom-runner\.mjs/,
  );
  const dir = mkdtempSync(join(tmpdir(), 'aom-e2e-unit-'));
  try {
    const bin = join(dir, 'aom-runner.mjs');
    writeFileSync(bin, '');
    assert.doesNotThrow(() => assertRunnerBuilt(bin));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runnerEnv gives each runner a tool folder of its own, never the host one', () => {
  const prev = process.env.AOM_RUNNER_TOOLCHAINS_ROOT;
  process.env.AOM_RUNNER_TOOLCHAINS_ROOT = '/caller/value';
  try {
    const a = runnerEnv('/tmp/e2e/runner-a').AOM_RUNNER_TOOLCHAINS_ROOT;
    const b = runnerEnv('/tmp/e2e/runner-b').AOM_RUNNER_TOOLCHAINS_ROOT;
    assert.equal(a, runnerToolchainsDir('/tmp/e2e/runner-a'));
    assert.equal(a, '/tmp/e2e/runner-a-toolchains');
    assert.notEqual(a, b);
    assert.notEqual(a, join(userInfo().homedir, '.local', 'share', 'guildwise', 'toolchains'));
    assert.equal(runnerEnv('/tmp/e2e/runner-a').AOM_RUNNER_MOCK, '1');
    const extra = runnerEnv('/tmp/e2e/runner-a', { AOM_RUNNER_TOOLCHAINS_ROOT: '/x' });
    assert.equal(extra.AOM_RUNNER_TOOLCHAINS_ROOT, '/x');
  } finally {
    if (prev === undefined) delete process.env.AOM_RUNNER_TOOLCHAINS_ROOT;
    else process.env.AOM_RUNNER_TOOLCHAINS_ROOT = prev;
  }
});
