import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'aom-e2e-stop-'));
process.env.AOM_E2E_DIR = dir;
const { paths } = await import('./env.ts');
const { killRunner, stopOtherSpecsRunners, stopRunnerSync } = await import('./runner.ts');

/** Running, not a zombie (a stopped child of this process stays one until it is reaped). */
const alive = (pid: number): boolean => {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()?.[0] !== 'Z';
  } catch {
    return false;
  }
};
const readPids = () => JSON.parse(readFileSync(paths.pids, 'utf8'));
/** A detached stand-in runner: a node process with a child of its own, optionally deaf to SIGTERM. */
const standIn = (ignoreTerm = false): { pid: number } => {
  const code = `${ignoreTerm ? "process.on('SIGTERM',()=>{});" : ''}require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});setInterval(()=>{},1e3)`;
  const c = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore' });
  c.unref();
  return { pid: c.pid as number };
};
const record = (runners: Record<string, number>, owners: Record<string, string>, runner?: number) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(paths.pids, JSON.stringify({ server: 1, ...(runner ? { runner } : {}), runners, owners }));
};

test('stopRunnerSync ends the whole group and forgets the pid, other keys keep their shape', () => {
  const a = standIn();
  record({ [`${dir}/r-a`]: a.pid }, { [`${dir}/r-a`]: 'a.spec.ts' });
  stopRunnerSync(`${dir}/r-a`);
  assert.equal(alive(a.pid), false);
  const all = readPids();
  assert.equal(all.server, 1);
  assert.deepEqual(all.runners, {});
  assert.deepEqual(all.owners, { [`${dir}/r-a`]: 'a.spec.ts' });
});

test('stopRunnerSync falls back to SIGKILL for a runner that ignores SIGTERM', () => {
  const a = standIn(true);
  record({ [`${dir}/r-b`]: a.pid }, { [`${dir}/r-b`]: 'b.spec.ts' });
  stopRunnerSync(`${dir}/r-b`, 300);
  assert.equal(alive(a.pid), false);
});

test('stopOtherSpecsRunners stops runners of other spec files, not the default home', () => {
  const other = standIn();
  const chain = standIn();
  record(
    { [`${dir}/r-c`]: other.pid },
    { [`${dir}/r-c`]: 'c.spec.ts', [paths.runnerData]: 'pairing.spec.ts' },
    chain.pid,
  );
  try {
    stopOtherSpecsRunners();
    assert.equal(alive(other.pid), false);
    assert.equal(alive(chain.pid), true);
  } finally {
    process.kill(-chain.pid, 'SIGKILL');
  }
});

test('a pause and a continue keep the runner known, so the stop at the end still finds it', () => {
  const a = standIn();
  record({ [`${dir}/r-d`]: a.pid }, { [`${dir}/r-d`]: 'd.spec.ts' });
  killRunner('SIGSTOP', `${dir}/r-d`);
  assert.equal(readPids().runners[`${dir}/r-d`], a.pid);
  killRunner('SIGCONT', `${dir}/r-d`);
  assert.equal(readPids().runners[`${dir}/r-d`], a.pid);
  stopRunnerSync(`${dir}/r-d`);
  assert.equal(alive(a.pid), false);
  assert.deepEqual(readPids().runners, {});
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
