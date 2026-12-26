import { createHash, randomUUID } from 'node:crypto';
import {
  VaultReadFileCommandSchema,
  VaultWriteCommandSchema,
  VaultWriteFileCommandSchema,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GUILDWISEHQ_REMOTE } from '../src/data-migrations/guildwisehq-runner-rule.ts';
import {
  GW2_ADOPT_MAX_ATTEMPTS,
  GW2_DOCS_ADOPT_MIGRATION,
  migrateGw2DocsAdopt,
} from '../src/data-migrations/gw2-docs-adopt.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** `gw2-docs-adopt-2026-12`: the three hand-placed GW2 vault files become Documents entries at the paths they have. */
let w: World;
let r: FakeRunner;
// biome-ignore lint/suspicious/noExplicitAny: a data migration env
let env: any;

/** The vault fixture: the bytes of the three files as the owner placed them. */
const FILES: Record<string, Buffer> = {
  'projects/gwp/docs/GW2-06-ADA-POLICY-SCREENS.md': Buffer.from(
    '---\ntitle: old\n---\n# Ada policy screens\n\nScreens.\n',
  ),
  'projects/gwp/docs/GW2-06-ada-policy-boards.html': Buffer.from(
    '<!doctype html>\n<html><body><h1>Boards</h1>\r\n<p>é ✓</p></body></html>\n',
    'utf8',
  ),
  'projects/gwp/docs/smarter-ada-ceo-abilities-gap-list.md': Buffer.from('# Gap list\n\n- one\n'),
};

beforeAll(async () => {
  w = await createWorld({
    env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_PROJECT_GRAPHS: 'false' },
    project: { key: 'GWP', name: 'GuildwiseHQ' },
  });
  r = await w.connectRunner();
  await q(`UPDATE project_repos SET remote_url_normalized=$2 WHERE id=$1`, [w.repoId, GUILDWISEHQ_REMOTE]);
  await q('DELETE FROM vaults');
  await ok(
    w.t.req('POST', '/api/vaults', {
      cookie: w.owner.cookie,
      body: { kind: 'project', projectId: w.projectId, remoteUrl: 'git@example.test:srv/gwp-docs.git' },
    }),
    201,
  );
  const a = await w.card();
  const b = await w.card();
  await q(`UPDATE cards SET ref='GWP-312' WHERE id=$1`, [a.id]);
  await q(`UPDATE cards SET ref='GWP-311' WHERE id=$1`, [b.id]);
  env = { pool: w.t.app.ctx.pool, store: w.t.app.ctx.store, clock: w.t.app.ctx.clock, log: () => {} };
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

/** One server start's run of the migration; the queued commands then reach the connected workstation. */
const adopt = async () => {
  const report = await migrateGw2DocsAdopt(env);
  await w.t.app.ctx.services.gateway.deliverPending(w.workstationId);
  return report;
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const commands = (type: string) => r.of('command').filter((c) => c.command === type);
const reads = () => commands('vault.read_file').map((c) => VaultReadFileCommandSchema.parse(c.payload));
const put = (uploadId: string, body: Buffer) =>
  w.t.app.inject({
    method: 'PUT',
    url: `/api/runner/document-uploads/${uploadId}`,
    headers: { authorization: `Bearer ${w.runnerToken}`, 'content-type': 'application/octet-stream' },
    payload: body,
  });
const recorded = async () =>
  (await q('SELECT 1 FROM data_migrations WHERE name=$1', [GW2_DOCS_ADOPT_MIGRATION])).length > 0;
const docs = () =>
  q(
    `SELECT id, slug, title, tags, card_ref, origin, approval, status, vault_path_fixed, file_vault_path_fixed
       FROM documents WHERE project_id=$1 ORDER BY title`,
    [w.projectId],
  );

describe('adopting the hand-placed GW2 files', () => {
  it('asks the workstation for each file once and waits for the answers', async () => {
    const report = await adopt();
    expect(report?.queued.sort()).toEqual(Object.keys(FILES).sort());
    await until(async () => reads().length === 3);
    expect(await recorded()).toBe(false);
    // a second start while the answers are awaited asks nothing again
    const again = await adopt();
    expect(again?.queued).toEqual([]);
    expect(again?.pending).toHaveLength(3);
    expect(reads()).toHaveLength(3);
  });

  it('a failed read fails its ticket; the next start asks for that file again', async () => {
    const md = reads().find((c) => c.path.endsWith('smarter-ada-ceo-abilities-gap-list.md'))!;
    const cmd = commands('vault.read_file').find((c) => c.payload.uploadId === md.uploadId)!;
    r.send('command.result', { commandId: cmd.commandId, ok: false, error: 'not a file' });
    await until(
      async () =>
        (await q('SELECT status FROM document_uploads WHERE id=$1', [md.uploadId]))[0]?.status === 'failed',
      3000,
      'ticket failed',
    );
    const report = await adopt();
    expect(report?.queued).toEqual([md.path]);
    expect(report?.pending).toHaveLength(2);
    expect(await recorded()).toBe(false);
  });

  it('a ticket never answered in time is asked again', async () => {
    const html = reads().find((c) => c.path.endsWith('.html'))!;
    await q(`UPDATE document_uploads SET expires_at=$2 WHERE id=$1`, [
      html.uploadId,
      new Date(Date.now() - 1000),
    ]);
    const report = await adopt();
    expect(report?.queued).toEqual([html.path]);
    expect((await q('SELECT status FROM document_uploads WHERE id=$1', [html.uploadId]))[0]?.status).toBe(
      'failed',
    );
  });

  it('the answers create approved documents at the hand-placed paths, tagged gw2, linked to their cards', async () => {
    const latest = new Map<string, string>();
    for (const c of reads()) latest.set(c.path, c.uploadId);
    const writes = commands('vault.write').length;
    const fileWrites = commands('vault.write_file').length;
    for (const [path, uploadId] of latest) {
      const res = await put(uploadId, FILES[path]!);
      expect(res.statusCode).toBe(200);
      expect(res.json().state).toBe('approved');
    }
    const rows = await docs();
    expect(rows).toHaveLength(3);
    for (const d of rows) {
      expect(d.tags).toEqual(['gw2']);
      expect(d.origin).toBe('adopted');
      expect(d.status).toBe('approved');
      expect(String(d.slug)).not.toMatch(/-2$/);
    }
    const byTitle = Object.fromEntries(rows.map((d) => [d.title, d]));
    expect(byTitle['GW2-06-ADA-POLICY-SCREENS']).toMatchObject({
      card_ref: 'GWP-312',
      vault_path_fixed: 'projects/gwp/docs/GW2-06-ADA-POLICY-SCREENS.md',
    });
    expect(byTitle['GW2-06-ada-policy-boards']).toMatchObject({
      card_ref: 'GWP-312',
      file_vault_path_fixed: 'projects/gwp/docs/GW2-06-ada-policy-boards.html',
    });
    expect(byTitle['Smarter Ada: CEO abilities gap list']).toMatchObject({
      card_ref: 'GWP-311',
      vault_path_fixed: 'projects/gwp/docs/smarter-ada-ceo-abilities-gap-list.md',
    });

    // published through the normal path, at the same paths: two Markdown files, the HTML stub, the untouched HTML bytes
    await until(async () => commands('vault.write').length >= writes + 3);
    await until(async () => commands('vault.write_file').length >= fileWrites + 1);
    const mdPaths = commands('vault.write')
      .slice(writes)
      .map((c) => VaultWriteCommandSchema.parse(c.payload).path)
      .sort();
    expect(mdPaths).toEqual([
      'projects/gwp/docs/GW2-06-ADA-POLICY-SCREENS.md',
      'projects/gwp/docs/gw2-06-ada-policy-boards.md',
      'projects/gwp/docs/smarter-ada-ceo-abilities-gap-list.md',
    ]);
    const screens = commands('vault.write')
      .slice(writes)
      .map((c) => VaultWriteCommandSchema.parse(c.payload))
      .find((c) => c.path.endsWith('SCREENS.md'))!;
    expect(screens.content).toContain('# Ada policy screens');
    expect(screens.content).not.toContain('title: old');
    const file = VaultWriteFileCommandSchema.parse(commands('vault.write_file').at(-1)?.payload);
    expect(file.path).toBe('projects/gwp/docs/GW2-06-ada-policy-boards.html');
    const html = FILES['projects/gwp/docs/GW2-06-ada-policy-boards.html']!;
    expect(file.sha256).toBe(sha(html));
    const id = byTitle['GW2-06-ada-policy-boards']!.id as string;
    const bytes = (
      await w.t.app.inject({
        method: 'GET',
        url: `/api/runner/document-files/${id}`,
        headers: { authorization: `Bearer ${w.runnerToken}` },
      })
    ).rawPayload;
    expect(Buffer.compare(bytes, html)).toBe(0);
  });

  it('a late answer to a failed ticket stores nothing', async () => {
    const failed = (await q(`SELECT id, vault_path FROM document_uploads WHERE status='failed' LIMIT 1`))[0]!;
    const res = await put(failed.id as string, FILES[failed.vault_path as string]!);
    expect(res.statusCode).toBe(404);
    expect(await docs()).toHaveLength(3);
  });

  it('the next start records the migration; later starts change nothing', async () => {
    const before = commands('vault.read_file').length;
    const report = await adopt();
    expect(report?.present).toHaveLength(3);
    expect(report?.queued).toEqual([]);
    expect(await recorded()).toBe(true);
    expect(await adopt()).toBeNull();
    // even if the record were lost, a rerun finds every file held and creates nothing
    await q('DELETE FROM data_migrations WHERE name=$1', [GW2_DOCS_ADOPT_MIGRATION]);
    expect((await adopt())?.present).toHaveLength(3);
    expect(commands('vault.read_file').length).toBe(before);
    expect(await docs()).toHaveLength(3);
  });

  it('gives a file up after repeated failed reads', async () => {
    await q('DELETE FROM data_migrations WHERE name=$1', [GW2_DOCS_ADOPT_MIGRATION]);
    const path = 'projects/gwp/docs/GW2-06-ADA-POLICY-SCREENS.md';
    const doc = (await q('SELECT id FROM documents WHERE vault_path_fixed=$1', [path]))[0]!;
    await q('UPDATE documents SET vault_path_fixed=NULL, slug=$2 WHERE id=$1', [
      doc.id,
      `moved-${randomUUID()}`,
    ]);
    await q(`DELETE FROM document_uploads WHERE vault_path=$1`, [path]);
    for (let i = 0; i < GW2_ADOPT_MAX_ATTEMPTS; i++) {
      expect((await adopt())?.queued).toEqual([path]);
      await q(`UPDATE document_uploads SET status='failed' WHERE vault_path=$1 AND status='open'`, [path]);
    }
    const report = await adopt();
    expect(report?.queued).toEqual([]);
    expect(report?.skipped).toEqual([path]);
    expect(await recorded()).toBe(true);
  });
});
