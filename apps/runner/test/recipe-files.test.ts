import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RECIPE_FILE_MAX_TEXT } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { makeBundle, readBundleFromDir } from '../src/delivery/bundle.ts';
import { DeliveryService, recipeFileTexts } from '../src/delivery/service.ts';
import { deliveryWorld, FOLDER, P5_FIXTURE } from './delivery-fixture.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();

const PASSWORD = 'hunter2-very-secret';
const projectId = '00000000-0000-4000-8000-000000000001';
const service = (w: Awaited<ReturnType<typeof deliveryWorld>>) =>
  new DeliveryService({ vaults: w.vaults as never, rpc: async () => ({ ok: false }) as never });

/** A UAT script written by hand: shows the dry-run flag and the secret it gets (the runner must redact it). */
const UAT = `#!/usr/bin/env bash
set -euo pipefail
echo "dry-run flag: \${AOM_DEPLOY_DRY_RUN:-unset}"
echo "admin: \${P5_ADMIN_PASSWORD:-none}"
if [ "\${AOM_DEPLOY_DRY_RUN:-0}" = 1 ]; then echo "dry run: would deploy uat"; exit 0; fi
echo "P5 DEPLOY READY"
`;

const handWritten = (d: string) => {
  writeFileSync(join(d, 'scripts', 'local.sh'), UAT, { mode: 0o755 });
  writeFileSync(join(d, 'notes.txt'), 'token = abcdefghijklmnopqrstu\n');
  writeFileSync(join(d, 'logo.bin'), Buffer.from([0x89, 0x50, 0, 1, 2]));
  mkdirSync(join(d, 'ci'), { recursive: true });
  writeFileSync(join(d, 'ci', 'checks.yml'), 'repo: x\n');
};

describe('recipe.files (read-only text of delivery/)', () => {
  it('a git vault at a commit: hash equals the bundle hash, recipe.yaml first, secrets and binaries not sent, ci/ left out', async () => {
    const w = await deliveryWorld();
    const commit = w.commitRecipe(handWritten);
    await w.vaults.syncNow('v1');
    const expected = readBundleFromDir(join(w.vaults.dir('v1'), FOLDER, 'delivery')).hash;
    const r = await service(w).files({
      projectId,
      vault: { vaultId: 'v1', storage: 'git', folder: FOLDER },
      commit,
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.hash).toBe(expected);
    expect(r.vaultCommit).toBe(commit);
    expect(r.files[0]?.path).toBe('recipe.yaml');
    expect(r.files[0]?.content).toBe(readFileSync(join(P5_FIXTURE, 'recipe.yaml'), 'utf8'));
    expect(r.files.find((f) => f.path === 'scripts/local.sh')).toMatchObject({ mode: '755', content: UAT });
    expect(r.files.find((f) => f.path === 'notes.txt')).toMatchObject({ omitted: 'secret' });
    expect(r.files.find((f) => f.path === 'notes.txt')?.content).toBeUndefined();
    expect(r.files.find((f) => f.path === 'logo.bin')).toMatchObject({ omitted: 'binary', size: 5 });
    expect(r.files.some((f) => f.path.startsWith('ci/'))).toBe(false);
  });

  it('a commit this clone does not have yet is pulled once, then read', async () => {
    const w = await deliveryWorld();
    const commit = w.commitRecipe();
    const r = await service(w).files({
      projectId,
      vault: { vaultId: 'v1', storage: 'git', folder: FOLDER },
      commit,
    });
    expect(r).toMatchObject({ ok: true, vaultCommit: commit, hash: readBundleFromDir(P5_FIXTURE).hash });
  });

  it('an unknown commit is an answer, not a throw', async () => {
    const w = await deliveryWorld();
    const r = await service(w).files({
      projectId,
      vault: { vaultId: 'v1', storage: 'git', folder: FOLDER },
      commit: 'f'.repeat(40),
    });
    expect(r.ok).toBe(false);
  });

  it('a local vault: the folder as it is', async () => {
    const w = await deliveryWorld({ storage: 'local' });
    const dest = join(w.vaults.localDir('v1'), FOLDER, 'delivery');
    mkdirSync(dest, { recursive: true });
    cpSync(P5_FIXTURE, dest, { recursive: true });
    const r = await service(w).files({
      projectId,
      vault: { vaultId: 'v1', storage: 'local', folder: FOLDER },
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.vaultCommit).toBeNull();
    expect(r.hash).toBe(readBundleFromDir(P5_FIXTURE).hash);
    expect(r.files.map((f) => f.path)).toEqual([
      'recipe.yaml',
      'scripts/local.sh',
      'scripts/production.sh',
      'scripts/smoke-local.sh',
    ]);
  });

  it('a file over the per-file limit, and files past the total limit, are listed without content', () => {
    const file = (path: string, n: number) => {
      const content = Buffer.from('x'.repeat(n));
      return { path, mode: '644' as const, sha256: 'a'.repeat(64), content };
    };
    const big = RECIPE_FILE_MAX_TEXT - 10;
    const out = recipeFileTexts(
      makeBundle([
        file('a.sh', RECIPE_FILE_MAX_TEXT + 1),
        ...Array.from({ length: 7 }, (_, i) => file(`b${i}.sh`, big)),
      ]),
    );
    expect(out[0]).toMatchObject({ path: 'a.sh', omitted: 'too_big', size: RECIPE_FILE_MAX_TEXT + 1 });
    expect(out.filter((f) => f.content !== undefined)).toHaveLength(6);
    expect(out.at(-1)).toMatchObject({ omitted: 'total_limit' });
  });
});

describe('a dry run of a script written by hand', () => {
  it('runs the script with AOM_DEPLOY_DRY_RUN=1, redacts the secret and reports no deployment', async () => {
    const w = await deliveryWorld();
    const commit = w.commitRecipe((d) => writeFileSync(join(d, 'scripts', 'local.sh'), UAT, { mode: 0o755 }));
    await w.vaults.syncNow('v1');
    w.secrets.P5_ADMIN_PASSWORD = PASSWORD;
    const hash = readBundleFromDir(join(w.vaults.dir('v1'), FOLDER, 'delivery')).hash;
    const r = await w.exec.run(
      w.payload({
        vaultCommit: commit,
        hash,
        trial: true,
        dryRun: true,
        runId: '019da000-0000-7000-8000-000000000222',
      }),
    );
    expect(r).toMatchObject({ outcome: 'succeeded', health: null, smoke: null });
    expect(r.logTail).toContain('dry-run flag: 1');
    expect(r.logTail).toContain('dry run: would deploy uat');
    expect(r.logTail).not.toContain(PASSWORD);
    expect(r.summary).toContain('dry run');
    expect((r as { deployed?: unknown }).deployed).toBeUndefined();
  });
});
