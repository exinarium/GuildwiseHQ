import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { E2E_GIT_IDENTITY, useRunGitConfig } from './git-identity.ts';

test('useRunGitConfig gives the run an identity, keeps the caller global config visible and never writes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aom-e2e-git-'));
  const user = join(dir, 'user-gitconfig');
  writeFileSync(user, '[alias]\n\tco = checkout\n');
  const before = readFileSync(user, 'utf8');
  const saved = process.env.GIT_CONFIG_GLOBAL;
  try {
    process.env.GIT_CONFIG_GLOBAL = user;
    const file = useRunGitConfig(dir);
    assert.equal(process.env.GIT_CONFIG_GLOBAL, file);
    const get = (key: string) => execFileSync('git', ['config', '--get', key], { encoding: 'utf8' }).trim();
    assert.equal(get('user.name'), E2E_GIT_IDENTITY.name);
    assert.equal(get('user.email'), E2E_GIT_IDENTITY.email);
    assert.equal(get('alias.co'), 'checkout');
    assert.equal(readFileSync(user, 'utf8'), before);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('useRunGitConfig works with no global git config at all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aom-e2e-git-'));
  const saved = process.env.GIT_CONFIG_GLOBAL;
  try {
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    useRunGitConfig(dir);
    const name = execFileSync('git', ['config', '--get', 'user.name'], { encoding: 'utf8' });
    assert.equal(name.trim(), E2E_GIT_IDENTITY.name);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
