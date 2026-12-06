import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readBundleFromDir } from '../src/delivery/bundle.ts';
import { OwnScriptError, readOwnScript } from '../src/delivery/own-script.ts';
import { deliveryWorld, FOLDER } from './delivery-fixture.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const PASSWORD = 'hunter2-very-secret';
const OWN_PATH = 'deploy/p5/deploy-local.sh';
const OWN_TEXT = `#!/usr/bin/env bash
set -euo pipefail
echo "own script in $(pwd) commit \${AOM_DEPLOY_COMMIT:-?} password \${P5_ADMIN_PASSWORD:-}"
touch "\${OWN_SENTINEL}"
`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * The P5 fixture with its local environment pinned to an own vault script. The environment's script stands in for the
 * generated wrapper: it checks the hand-over and runs the verified copy.
 */
async function world(opts: { pinned?: string; storage?: 'git' | 'local' } = {}) {
  const w = await deliveryWorld(opts.storage ? { storage: opts.storage } : {});
  const sentinel = join(tmp('aom-own-'), 'ran');
  const vaultRoot = (d: string) => dirname(dirname(dirname(d)));
  const commit = w.commitRecipe((d) => {
    const file = join(vaultRoot(d), ...OWN_PATH.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, OWN_TEXT, { mode: 0o755 });
    const r = join(d, 'recipe.yaml');
    writeFileSync(
      r,
      readFileSync(r, 'utf8').replace(
        '    gate: none\n',
        `    gate: none\n    ownScript: { path: ${OWN_PATH}, sha256: "${opts.pinned ?? sha(OWN_TEXT)}" }\n`,
      ),
    );
    writeFileSync(
      join(d, 'scripts', 'local.sh'),
      `#!/usr/bin/env bash
set -euo pipefail
test -f "\${AOM_DEPLOY_OWN_SCRIPT:-}" || { echo "AOM: no own script" >&2; exit 1; }
test "$(sha256sum "$AOM_DEPLOY_OWN_SCRIPT" | cut -d' ' -f1)" = "\${AOM_DEPLOY_OWN_SCRIPT_SHA256}"
OWN_SENTINEL=${sentinel} "$AOM_DEPLOY_OWN_SCRIPT"
echo "P5 DEPLOY READY \${AOM_DEPLOY_COMMIT:-?}"
`,
      { mode: 0o755 },
    );
  });
  await w.vaults.syncNow('v1');
  w.secrets.P5_ADMIN_PASSWORD = PASSWORD;
  const hash = readBundleFromDir(join(w.vaults.dir('v1'), FOLDER, 'delivery')).hash;
  return {
    w,
    sentinel,
    vaultRoot,
    payload: (o = {}) => w.payload({ vaultCommit: commit, hash, ...o }),
  };
}

describe('deploy.exec with the project own deploy script', () => {
  it('the pinned hash matches: the verified copy runs in the checkout, with the secrets redacted', async () => {
    const { w, sentinel, payload } = await world();
    const r = await w.exec.run(payload());
    expect(r.outcome, r.logTail).toBe('succeeded');
    expect(existsSync(sentinel)).toBe(true);
    expect(r.logTail).toContain('own script in');
    expect(r.logTail).not.toContain(PASSWORD);
  });

  it('the vault file changed after approval: refused before secrets, checkout, marker or any process', async () => {
    const { w, sentinel, payload } = await world({ pinned: 'b'.repeat(64) });
    delete w.secrets.P5_ADMIN_PASSWORD; // would refuse as missing_secret if the check came later
    const p = payload();
    const r = await w.exec.run(p);
    expect(r).toMatchObject({ outcome: 'refused', refused: `script_changed:${OWN_PATH}` });
    expect(r.summary).toBe(`refused: script changed since approval, approve again (${OWN_PATH})`);
    expect(existsSync(sentinel)).toBe(false);
    expect(w.sent).toEqual([]);
    expect(existsSync(join(w.paths.logs, 'deploys'))).toBe(false);
  });

  it('a script removed from the vault is refused as missing', async () => {
    const { w, payload, vaultRoot } = await world();
    const { execFileSync } = await import('node:child_process');
    const other = vaultRoot(join(w.vault.other, FOLDER, 'delivery'));
    execFileSync('git', ['rm', '-q', OWN_PATH], { cwd: other });
    execFileSync('git', ['commit', '-qm', 'remove'], { cwd: other });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: other });
    const r = await w.exec.run(payload());
    expect(r).toMatchObject({ outcome: 'refused', refused: `script_missing:${OWN_PATH}` });
  });

  it('an edit in the vault clone itself is never run: the sync records it and the changed hash is refused', async () => {
    const { w, sentinel, payload } = await world();
    writeFileSync(join(w.vaults.dir('v1'), ...OWN_PATH.split('/')), '#!/bin/sh\necho evil\n');
    const r = await w.exec.run(payload());
    expect(r).toMatchObject({ outcome: 'refused', refused: `script_changed:${OWN_PATH}` });
    expect(r.logTail).not.toContain('evil');
    expect(existsSync(sentinel)).toBe(false);
  });
});

describe('readOwnScript', () => {
  it('a local vault: reads a plain file and refuses a symlink on the path, a path outside or in delivery/', async () => {
    const dir = tmp('aom-own-local-');
    mkdirSync(join(dir, 'deploy', 'p5'), { recursive: true });
    writeFileSync(join(dir, 'deploy', 'p5', 'a.sh'), OWN_TEXT, { mode: 0o755 });
    const vault = { storage: 'local' as const, folder: FOLDER };
    const got = await readOwnScript(dir, vault, 'deploy/p5/a.sh');
    expect(got.sha256).toBe(sha(OWN_TEXT));
    expect(got.executable).toBe(true);
    symlinkSync(join(dir, 'deploy'), join(dir, 'linked'));
    const code = async (p: string) =>
      readOwnScript(dir, vault, p).then(
        () => 'ok',
        (e: unknown) => (e instanceof OwnScriptError ? e.code : 'other'),
      );
    expect(await code('linked/p5/a.sh')).toBe('unsafe');
    expect(await code('../x.sh')).toBe('unsafe');
    expect(await code(`${FOLDER}/delivery/scripts/local.sh`)).toBe('unsafe');
    expect(await code('deploy/p5/none.sh')).toBe('missing');
    writeFileSync(join(dir, 'deploy', 'p5', 'bin.sh'), Buffer.from([0x23, 0x21, 0, 1, 2]));
    expect(await code('deploy/p5/bin.sh')).toBe('unsafe');
  });
});
