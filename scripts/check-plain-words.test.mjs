import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = 'scripts/plain-words/fixtures';

function check(...args) {
  return spawnSync(process.execPath, ['scripts/check-plain-words.mjs', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

test('the fail fixtures fail with file, line, old word and the word to use', () => {
  const r = check(`${FIXTURES}/fail`);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /fixtures\/fail\/Labels\.tsx:2:\d+ {2}"runner" -> use "the Guildwise app"/);
  assert.match(r.stderr, /fixtures\/fail\/Labels\.tsx:5:\d+ {2}"workstation" -> use "computer"/);
  assert.match(r.stderr, /fixtures\/fail\/article\.md:2:\d+ {2}"sandbox" -> use "private space"/);
  assert.match(r.stderr, /fixtures\/fail\/article\.md:5:\d+ {2}"installer"/);
  assert.match(r.stderr, /fixtures\/fail\/install\.sh:2:\d+ {2}"dedicated user" -> use "private space"/);
  assert.match(r.stderr, /fixtures\/fail\/install\.ps1:1:\d+ {2}"distro" -> use "Linux version"/);
  assert.match(r.stderr, /fixtures\/fail\/page\.html:4:\d+ {2}"runner"/);
  assert.match(r.stderr, /7 old words in 5 files/);
});

test('the pass fixtures pass: identifiers, imports, URLs, command boxes and file names', () => {
  const r = check(`${FIXTURES}/pass`);
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^ok: no old words in texts for people \(5 files\)/);
});

test('an unused allow-list entry fails', () => {
  const r = check('--config', `${FIXTURES}/unused-allow.mjs`, `${FIXTURES}/pass`);
  assert.equal(r.status, 1);
  assert.match(
    r.stderr,
    /ALLOW entry not used: scripts\/plain-words\/fixtures\/pass\/Labels\.tsx "Add a workstation"/,
  );
});

test('flags meant for other tools are ignored', () => {
  const r = check('--max-diagnostics=none', `${FIXTURES}/pass`);
  assert.equal(r.status, 0, r.stderr);
});
