import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compileSetup, localAdoptEnv, type RecipeWritePayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { readBundleFromDir } from '../src/delivery/bundle.ts';
import { listVaultScripts, OwnScriptError, readOwnScript } from '../src/delivery/own-script.ts';
import { DeliveryService } from '../src/delivery/service.ts';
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

describe('the local approval snapshot of an own-script environment', () => {
  it('adds the vault file as it is now, with the pinned and the current hash', async () => {
    const { w, payload } = await world();
    const snap = await w.exec.snapshot(payload());
    expect(snap.ownScript).toEqual({ path: OWN_PATH, pinned: sha(OWN_TEXT), current: sha(OWN_TEXT) });
    expect(snap.files).toContainEqual({ path: `vault:${OWN_PATH}`, content: OWN_TEXT });
  });

  it('a pin the vault file no longer matches shows the current hash', async () => {
    const { w, payload } = await world({ pinned: 'b'.repeat(64) });
    const snap = await w.exec.snapshot(payload());
    expect(snap.ownScript).toEqual({ path: OWN_PATH, pinned: 'b'.repeat(64), current: sha(OWN_TEXT) });
  });
});

describe('recipe.write with an own script', () => {
  const writePayload = (own: Record<string, unknown>): RecipeWritePayload => {
    const env = localAdoptEnv({
      name: 'uat',
      label: 'Test copy',
      target: 'aom-uat',
      composeFile: '~/uat/docker-compose.yml',
      service: 'app',
      imageName: 'uat-app',
      appUrl: 'http://localhost:4700',
    }) as unknown as Record<string, unknown> & { steps: Array<{ kind: string }> };
    env.steps = env.steps.filter((s) => s.kind === 'db_backup');
    env.ownScript = own;
    const c = compileSetup({ environments: [env] });
    if (!c.ok) throw new Error(c.issues.join('; '));
    return {
      projectId: '00000000-0000-4000-8000-000000000001',
      vault: { vaultId: 'v1', storage: 'git', folder: FOLDER },
      files: c.files,
      keep: c.keep,
      commitMessage: 'delivery setup (guided, own script)',
      expectedHash: c.hash,
      setupHash: c.hash,
    };
  };
  const service = (w: Awaited<ReturnType<typeof world>>['w']) =>
    new DeliveryService({ vaults: w.vaults as never, rpc: async () => ({ ok: true, result: {} }) as never });

  it('writes when the vault file still has the picked hash', async () => {
    const { w } = await world();
    const r = await service(w).write(writePayload({ path: OWN_PATH, sha256: sha(OWN_TEXT) }));
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
  });

  it('refuses, and writes nothing, when the vault file changed since it was picked or is gone', async () => {
    const { w } = await world();
    const before = readFileSync(join(w.vaults.dir('v1'), FOLDER, 'delivery', 'recipe.yaml'), 'utf8');
    const changed = await service(w).write(writePayload({ path: OWN_PATH, sha256: 'c'.repeat(64) }));
    expect(changed).toEqual({ ok: false, error: `${OWN_PATH} changed since you picked it: pick it again` });
    const gone = await service(w).write(writePayload({ path: 'deploy/p5/none.sh', sha256: sha(OWN_TEXT) }));
    expect(gone).toEqual({
      ok: false,
      error: 'the deploy script deploy/p5/none.sh is not in the project vault: pick it again',
    });
    expect(readFileSync(join(w.vaults.dir('v1'), FOLDER, 'delivery', 'recipe.yaml'), 'utf8')).toBe(before);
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

describe('deploy.scripts and the own-script lint', () => {
  const service = (w: Awaited<ReturnType<typeof world>>['w']) =>
    new DeliveryService({ vaults: w.vaults as never, rpc: async () => ({ ok: false }) as never });
  const vaultRef = { vaultId: 'v1', storage: 'git' as const, folder: FOLDER };
  const projectId = '00000000-0000-4000-8000-000000000001';

  it('lists the vault scripts outside delivery/ with their hash, and reads one with its content', async () => {
    const { w } = await world();
    const r = await service(w).scripts({ projectId, vault: vaultRef, path: OWN_PATH });
    if (!r.ok) throw new Error(r.error);
    const row = r.files.find((f) => f.path === OWN_PATH);
    expect(row).toMatchObject({ sha256: sha(OWN_TEXT), shebang: true, executable: true, secret: null });
    expect(r.files.some((f) => f.path.startsWith(`${FOLDER}/delivery/`))).toBe(false);
    expect(r.file).toEqual({ path: OWN_PATH, sha256: sha(OWN_TEXT), content: OWN_TEXT });
    const missing = await service(w).scripts({ projectId, vault: vaultRef, path: 'deploy/none.sh' });
    expect(missing).toMatchObject({ ok: true, fileError: expect.stringContaining('not in the vault') });
  });

  it('inspect: a pinned script that matches gives no own-script finding; a changed pin gives own_script_changed', async () => {
    const ok = await world();
    const a = await service(ok.w).inspect({ projectId, vault: vaultRef });
    if (!a.ok) throw new Error(a.error);
    expect((a.lint as Array<{ code: string }>).filter((l) => l.code.startsWith('own_script'))).toEqual([]);
    const changed = await world({ pinned: 'c'.repeat(64) });
    const b = await service(changed.w).inspect({ projectId, vault: vaultRef });
    if (!b.ok) throw new Error(b.error);
    expect(b.lint).toContainEqual(expect.objectContaining({ code: 'own_script_changed', path: OWN_PATH }));
  });

  it('a local vault lists plain files and skips symlinks', async () => {
    const dir = tmp('aom-own-list-');
    mkdirSync(join(dir, 'deploy'), { recursive: true });
    writeFileSync(join(dir, 'deploy', 'a.sh'), OWN_TEXT);
    writeFileSync(join(dir, 'deploy', 'notes.md'), 'x');
    symlinkSync(join(dir, 'deploy', 'a.sh'), join(dir, 'deploy', 'link.sh'));
    const files = await listVaultScripts(dir, { storage: 'local', folder: FOLDER });
    expect(files.map((f) => f.path)).toEqual(['deploy/a.sh']);
  });
});
