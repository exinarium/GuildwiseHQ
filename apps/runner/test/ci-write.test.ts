import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CiDefinition,
  type CiWritePayload,
  ciFileHash,
  ciFilePath,
  compileSetup,
  localAdoptEnv,
  serializeCiDefinition,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { readBundleAtCommit, readBundleFromDir } from '../src/delivery/bundle.ts';
import { DeliveryService } from '../src/delivery/service.ts';
import { deliveryWorld, FOLDER } from './delivery-fixture.ts';
import { cleanupTmp, sh } from './helpers.ts';

cleanupTmp();

const PROJECT = '019da000-0000-7000-8000-000000000003';
const REPO = 'acme/web';
const PATH = ciFilePath(REPO);

const definition = (run = 'pnpm test'): CiDefinition => ({
  version: 1,
  repo: REPO,
  jobs: [
    {
      name: 'test',
      services: [{ kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' }],
      secrets: [],
      steps: [
        { name: 'Install', run: 'pnpm install --frozen-lockfile' },
        { name: 'Test', run },
      ],
    },
  ],
});

function payload(storage: 'git' | 'local', over: Partial<CiWritePayload> = {}): CiWritePayload {
  const content = serializeCiDefinition(definition());
  return {
    projectId: PROJECT,
    vault: { vaultId: 'v1', storage, folder: FOLDER },
    path: PATH,
    repo: REPO,
    content,
    expectedSha256: ciFileHash(content),
    commitMessage: 'CI checks for acme/web',
    ...over,
  };
}

const service = (w: Awaited<ReturnType<typeof deliveryWorld>>) =>
  new DeliveryService({ vaults: w.vaults, rpc: async () => ({ ok: true, result: {} }) });

describe('ci.write and ci.inspect', () => {
  it('writes exactly one file under delivery/ci/, commits only it, and leaves the recipe hash alone', async () => {
    const w = await deliveryWorld();
    const recipeCommit = w.commitRecipe();
    const svc = service(w);
    const before = await svc.inspect({ projectId: PROJECT, vault: payload('git').vault });
    const p = payload('git');
    const r = await svc.ciWrite(p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r).toMatchObject({ committed: true, pushed: true });
    sh(w.vault.other, 'git', ['pull', '--rebase', 'origin', 'main']);
    const changed = sh(w.vault.other, 'git', ['diff', '--name-only', recipeCommit, 'HEAD']).trim();
    expect(changed).toBe(`${FOLDER}/delivery/${PATH}`);
    expect(r.inspected.ok && r.inspected.files.map((f) => [f.path, f.sha256])).toEqual([
      [PATH, p.expectedSha256],
    ]);
    expect(r.inspected.ok && r.inspected.files[0]?.definition).toEqual(definition());
    // the recipe hash does not change because of a CI file
    const after = await svc.inspect({ projectId: PROJECT, vault: p.vault });
    expect(after.ok && before.ok && after.hash).toBe(before.ok && before.hash);
    expect(after.ok && after.files.some((f) => f.path.startsWith('ci/'))).toBe(false);
    // the same content again: no new commit
    const again = await svc.ciWrite(p);
    expect(again.ok && again.committed).toBe(false);
  });

  it('removes the file with content null', async () => {
    const w = await deliveryWorld();
    const svc = service(w);
    expect((await svc.ciWrite(payload('git'))).ok).toBe(true);
    const r = await svc.ciWrite(payload('git', { content: null, expectedSha256: null }));
    expect(r.ok && r.committed).toBe(true);
    expect(r.ok && r.inspected.ok && r.inspected.files).toEqual([]);
  });

  it('refuses another path, a secret, an invalid definition, a repo mismatch and a hash mismatch', async () => {
    const w = await deliveryWorld();
    const svc = service(w);
    for (const path of ['ci/../recipe.yaml', '../x.yml', 'ci/x/y.yml', 'ci/acme__web.sh', 'recipe.yaml']) {
      const r = await svc.ciWrite(payload('git', { path }));
      expect(r.ok, path).toBe(false);
    }
    const withSecret = serializeCiDefinition(
      definition('API_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 pnpm test'),
    );
    const s = await svc.ciWrite(
      payload('git', { content: withSecret, expectedSha256: ciFileHash(withSecret) }),
    );
    expect(s).toEqual({
      ok: false,
      error: 'ci/acme__web.yml contains a GitHub token: CI checks name their secrets and never hold them',
    });
    const invalid =
      'version: 1\nrepo: acme/web\njobs:\n  - name: test\n    steps:\n      - name: x\n        run: ""\n';
    const i = await svc.ciWrite(payload('git', { content: invalid, expectedSha256: ciFileHash(invalid) }));
    expect(i.ok).toBe(false);
    expect(!i.ok && i.error).toContain('the command is empty');
    const other = serializeCiDefinition({ ...definition(), repo: 'acme/core' });
    const m = await svc.ciWrite(payload('git', { content: other, expectedSha256: ciFileHash(other) }));
    expect(!m.ok && m.error).toContain('says it is for acme/core');
    expect((await svc.ciWrite(payload('git', { repo: 'acme/core' }))).ok).toBe(false);
    const h = await svc.ciWrite(payload('git', { expectedSha256: 'f'.repeat(64) }));
    expect(h).toEqual({ ok: false, error: 'the CI checks do not match what was saved: save again' });
    expect(existsSync(join(w.vaults.dir('v1'), FOLDER, 'delivery', 'ci'))).toBe(false);
  });

  it('writes into a local vault folder and reports parse errors on inspect', async () => {
    const w = await deliveryWorld({ storage: 'local' });
    const svc = service(w);
    const r = await svc.ciWrite(payload('local'));
    expect(r.ok && r.committed).toBe(false);
    const ciDir = join(w.vaults.localDir('v1'), FOLDER, 'delivery', 'ci');
    expect(readFileSync(join(ciDir, 'acme__web.yml'), 'utf8')).toBe(payload('local').content);
    writeFileSync(join(ciDir, 'acme__core.yml'), 'jobs: nope\n');
    const i = await svc.ciInspect({ projectId: PROJECT, vault: payload('local').vault });
    expect(i.ok && i.files.map((f) => [f.path, !!f.parseError])).toEqual([
      ['ci/acme__core.yml', true],
      ['ci/acme__web.yml', false],
    ]);
  });
});

describe('the recipe bundle and the reserved ci/ folder', () => {
  it('neither bundle reader includes ci/ files', async () => {
    const w = await deliveryWorld();
    const plain = w.commitRecipe();
    const withCi = w.commitRecipe((dir) => {
      mkdirSync(join(dir, 'ci'), { recursive: true });
      writeFileSync(join(dir, 'ci', 'acme__web.yml'), 'version: 1\n');
    });
    const dir = w.vault.other;
    const a = await readBundleAtCommit(dir, FOLDER, plain);
    const b = await readBundleAtCommit(dir, FOLDER, withCi);
    expect(b.hash).toBe(a.hash);
    const fromDir = readBundleFromDir(join(dir, FOLDER, 'delivery'));
    expect(fromDir.hash).toBe(a.hash);
    expect(fromDir.files.some((f) => f.path.startsWith('ci/'))).toBe(false);
  });

  it('a guided recipe write keeps ci/ and refuses ci/ paths', async () => {
    const w = await deliveryWorld();
    const svc = service(w);
    expect((await svc.ciWrite(payload('git'))).ok).toBe(true);
    const c = compileSetup({
      environments: [
        localAdoptEnv({
          name: 'uat',
          label: 'Test copy',
          target: 'aom-uat',
          composeFile: '~/uat/docker-compose.yml',
          service: 'app',
          imageName: 'uat-app',
          appUrl: 'http://localhost:4700',
        }),
      ],
    });
    if (!c.ok) throw new Error(c.issues.join('; '));
    const base = {
      projectId: PROJECT,
      vault: { vaultId: 'v1', storage: 'git' as const, folder: FOLDER },
      files: c.files,
      keep: c.keep,
      commitMessage: 'delivery setup (guided)',
      expectedHash: c.hash,
      setupHash: c.hash,
    };
    const r = await svc.write(base);
    expect(r.ok).toBe(true);
    const ci = await svc.ciInspect({ projectId: PROJECT, vault: base.vault });
    expect(ci.ok && ci.files.map((f) => f.path)).toEqual([PATH]);
    const refused = await svc.write({ ...base, keep: ['ci/acme__web.yml'] });
    expect(refused.ok).toBe(false);
  });

  it('aom recipe save refuses a scratch folder with ci/', async () => {
    const w = await deliveryWorld();
    const svc = new DeliveryService({
      vaults: w.vaults,
      rpc: async () => ({
        ok: true,
        result: { projectId: PROJECT, vault: { vaultId: 'v1', storage: 'git', folder: FOLDER } },
      }),
    });
    const scratch = join(w.root, 'scratch');
    mkdirSync(join(scratch, 'ci'), { recursive: true });
    writeFileSync(join(scratch, 'recipe.yaml'), 'version: 1\n');
    writeFileSync(join(scratch, 'ci', 'x.yml'), 'version: 1\n');
    const r = await svc.save('shift-1', { project: 'P5', dir: scratch });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('CI checks are edited on the Environments page');
  });
});
