import { randomUUID } from 'node:crypto';
import { documentSlug, isSafeVaultPath, MAX_ATTACHMENT_BYTES, projectVaultFolder } from '@aom/shared';
import { vaultWriteTarget } from '../commands/vaults.ts';
import { exec, one } from '../db/sql.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { GUILDWISEHQ_REMOTE } from './guildwisehq-runner-rule.ts';
import type { DataMigrationEnv } from './orgs.ts';

/**
 * `gw2-docs-adopt-2026-12`: three files the owner placed by hand in the GuildwiseHQ project vault become Documents
 * entries with the path they already have (no rename, no `-2` slug, the HTML bytes untouched plus its Markdown stub).
 * The workstation reads each file (`vault.read_file`) and sends it to an upload ticket; the server then stores the
 * document and publishes it through the normal path. Idempotent: a document holding the path, or an open ticket for it,
 * is left alone. Recorded only once every file is adopted or queued (no vault or workstation yet: tried at next start).
 */
export const GW2_DOCS_ADOPT_MIGRATION = 'gw2-docs-adopt-2026-12';

/** Paths relative to the project's vault folder; tag `gw2`. */
export const GW2_ADOPT_FILES = [
  { path: 'docs/GW2-06-ADA-POLICY-SCREENS.md', title: 'GW2-06-ADA-POLICY-SCREENS', card: 'GWP-312' },
  { path: 'docs/GW2-06-ada-policy-boards.html', title: 'GW2-06-ada-policy-boards', card: 'GWP-312' },
  {
    path: 'docs/smarter-ada-ceo-abilities-gap-list.md',
    title: 'Smarter Ada: CEO abilities gap list',
    card: 'GWP-311',
  },
] as const;

export interface Gw2AdoptReport {
  queued: string[];
  present: string[];
  skipped: string[];
}

export async function migrateGw2DocsAdopt(env: DataMigrationEnv): Promise<Gw2AdoptReport | null> {
  const { pool, clock, log } = env;
  if (await one(pool, 'SELECT 1 FROM data_migrations WHERE name=$1', [GW2_DOCS_ADOPT_MIGRATION])) return null;
  const report: Gw2AdoptReport = { queued: [], present: [], skipped: [] };
  const project = await one(
    pool,
    `SELECT p.id, p.org_id, p.key, p.vault_folder, p.vault_dir FROM projects p
      WHERE upper(p.key) = 'GWP' AND EXISTS (SELECT 1 FROM project_repos pr WHERE pr.project_id = p.id
            AND pr.remote_url_normalized = $1 AND pr.removed_at IS NULL)
      ORDER BY p.created_at LIMIT 1`,
    [GUILDWISEHQ_REMOTE],
  );
  let complete = true;
  if (project) {
    const folder = projectVaultFolder({
      key: project.key,
      vaultFolder: project.vault_folder,
      vaultDir: project.vault_dir,
    });
    const vault = await one(pool, 'SELECT id FROM vaults WHERE project_id=$1', [project.id]);
    const target = vault ? await vaultWriteTarget(pool, vault.id) : null;
    const owner = await one(
      pool,
      `SELECT user_id FROM org_members WHERE org_id=$1 AND status='active' ORDER BY (role='owner') DESC, user_id LIMIT 1`,
      [project.org_id],
    );
    for (const f of GW2_ADOPT_FILES) {
      const path = `${folder.replace(/\/+$/, '')}/${f.path}`;
      if (!isSafeVaultPath(path)) {
        report.skipped.push(path);
        continue;
      }
      const held = await one(
        pool,
        `SELECT 1 AS x FROM documents WHERE project_id=$1 AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2)
         UNION ALL SELECT 1 FROM document_uploads WHERE project_id=$1 AND vault_path=$2 AND status IN ('open','done')`,
        [project.id, path],
      );
      if (held) {
        report.present.push(path);
        continue;
      }
      const slugTaken = await one(
        pool,
        'SELECT 1 AS x FROM documents WHERE org_id=$1 AND project_id=$2 AND slug=$3',
        [project.org_id, project.id, documentSlug(f.title)],
      );
      if (slugTaken) {
        log(`${GW2_DOCS_ADOPT_MIGRATION}: ${path} not adopted, a document already uses its name`);
        report.skipped.push(path);
        continue;
      }
      if (!vault || !target || 'reason' in target) {
        complete = false;
        continue;
      }
      const card = await one(pool, 'SELECT id FROM cards WHERE org_id=$1 AND upper(ref)=$2', [
        project.org_id,
        f.card,
      ]);
      const uploadId = randomUUID();
      await exec(
        pool,
        `INSERT INTO document_uploads (id, purpose, workstation_id, org_id, project_id, card_id, name, title, tags, vault_id,
                                       vault_path, provided_by, created_at)
         VALUES ($1,'vault_adopt',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          uploadId,
          target.workstationId,
          project.org_id,
          project.id,
          card?.id ?? null,
          f.path.split('/').pop(),
          f.title,
          ['gw2'],
          vault.id,
          path,
          owner?.user_id ?? null,
          clock.now(),
        ],
      );
      await enqueueRunnerCommand(pool, target.workstationId, 'vault.read_file', {
        vaultId: vault.id,
        path,
        uploadId,
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      report.queued.push(path);
      log(`${GW2_DOCS_ADOPT_MIGRATION}: asked the workstation for ${path}`);
    }
  }
  if (!complete) return report;
  await exec(
    pool,
    `INSERT INTO data_migrations (name, completed_at, summary) VALUES ($1,$2,$3) ON CONFLICT (name) DO NOTHING`,
    [GW2_DOCS_ADOPT_MIGRATION, clock.now(), JSON.stringify(report)],
  );
  return report;
}
