import { randomUUID } from 'node:crypto';
import {
  attachmentExtension,
  DOCUMENT_MAX_CHARS,
  DOCUMENT_TEXT_UPLOAD_EXTENSIONS,
  type DocumentStatus,
  documentSlug,
  MAX_ATTACHMENT_BYTES,
  maintenanceDocTargetProblem,
  normalizeDocumentTags,
  projectVaultFolder,
  safeAttachmentName,
  scanReportForSecrets,
  streamId,
  stripFrontMatter,
} from '@aom/shared';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { NO_PROJECT_VAULT } from '../delivery/recipes.ts';
import { conflict, unprocessable } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { projectScope } from './common.ts';
import { storeDocumentIn, versionEvent } from './documents.ts';
import type { RpcReply } from './intake.ts';
import { workstationMaintenanceOn } from './runner-telemetry.ts';

/**
 * `aom maintenance vault-file` (GW2-07, the maintenance permission): DevOps puts a document at a fixed path under
 * `<project folder>/docs/` of this organization's project vault, stored approved, with no owner session. The runner
 * checks the permission first; the server checks again what this computer last reported.
 */

const TICKET_MS = 10 * 60_000;

const BeginSchema = z.object({
  project: z.string().min(2).max(10),
  to: z.string().min(1).max(400),
  name: z.string().min(1).max(200),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  title: z.string().trim().min(1).max(200),
  tags: z.array(z.string().max(60)).max(20).default([]),
  card: z.string().max(40).optional(),
});

export const MAINTENANCE_NOT_ON =
  'the maintenance permission is not on for this organization on this computer';

/** The full vault path of `--to` (relative to the project folder, or already starting with `projects/`). */
export const maintenanceTargetPath = (folder: string, to: string): string =>
  to.startsWith('projects/') ? to : `${folder}/${to.replace(/^\/+/, '')}`;

export async function maintenanceVaultFileBegin(ctx: Ctx, shift: Row, params: unknown): Promise<RpcReply> {
  if (shift.kind !== 'devops' || shift.status !== 'running' || !shift.org_id)
    return [false, undefined, 'only the DevOps engineer uses the maintenance permission'];
  const agent = await one(ctx.pool, 'SELECT is_devops FROM agents WHERE id=$1', [shift.agent_id]);
  if (agent?.is_devops !== true)
    return [false, undefined, 'only the DevOps engineer uses the maintenance permission'];
  const p = BeginSchema.safeParse(params);
  if (!p.success) return [false, undefined, 'invalid maintenance.vault_file.begin params'];
  const orgId = shift.org_id as string;
  if (!(await workstationMaintenanceOn(ctx.pool, shift.workstation_id as string, orgId)))
    return [false, undefined, MAINTENANCE_NOT_ON];
  const project = await one(
    ctx.pool,
    'SELECT id, key, vault_folder, vault_dir FROM projects WHERE org_id=$1 AND upper(key)=upper($2)',
    [orgId, p.data.project],
  );
  if (!project) return [false, undefined, `project ${p.data.project} not found`];
  const vault = await one(ctx.pool, 'SELECT id, name FROM vaults WHERE project_id=$1 AND org_id=$2', [
    project.id,
    orgId,
  ]);
  if (!vault) return [false, undefined, NO_PROJECT_VAULT];
  let card: Row | undefined;
  if (p.data.card) {
    card = await one(
      ctx.pool,
      'SELECT id, ref, project_id FROM cards WHERE org_id=$1 AND upper(ref)=upper($2)',
      [orgId, p.data.card],
    );
    if (!card) return [false, undefined, `card ${p.data.card} not found`];
    if (card.project_id !== project.id)
      return [
        false,
        undefined,
        `${card.ref} is in another project: a document can only be linked to a card of ${project.key}`,
      ];
  }
  const folder = projectVaultFolder({
    key: project.key,
    vaultFolder: project.vault_folder,
    vaultDir: project.vault_dir,
  });
  const path = maintenanceTargetPath(folder, p.data.to);
  const problem = maintenanceDocTargetProblem(path, folder);
  if (problem) return [false, undefined, problem];
  const name = safeAttachmentName(p.data.name);
  if (attachmentExtension(name) !== attachmentExtension(path))
    return [false, undefined, `refusing the path ${path}: it must have the same type as ${name}`];
  if (p.data.size > MAX_ATTACHMENT_BYTES)
    return [false, undefined, `${name}: the file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`];
  const labels = scanReportForSecrets([p.data.title, ...p.data.tags].join('\n'));
  if (labels.length)
    return [
      false,
      undefined,
      `the title or tags seem to contain ${labels.join(', ')}: remove it (nothing was stored)`,
    ];
  let existing: Row | undefined;
  try {
    existing = await maintenanceExisting(ctx.pool, project.id, folder, path);
  } catch (err) {
    return [false, undefined, err instanceof Error ? err.message : String(err)];
  }
  if (!existing) {
    const taken = await one(
      ctx.pool,
      'SELECT 1 AS x FROM documents WHERE org_id=$1 AND project_id=$2 AND slug=$3',
      [orgId, project.id, documentSlug(p.data.title)],
    );
    if (taken)
      return [false, undefined, `a document already uses the name "${p.data.title}": give another --title`];
  }
  const uploadId = randomUUID();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `DELETE FROM document_uploads WHERE purpose='maintenance_file' AND status='open' AND expires_at < $1`,
    [now],
  );
  await exec(
    ctx.pool,
    `INSERT INTO document_uploads (id, purpose, workstation_id, org_id, project_id, card_id, shift_id, agent_id, name, size,
                                   sha256, title, tags, vault_id, vault_path, expires_at, created_at)
     VALUES ($1,'maintenance_file',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      uploadId,
      shift.workstation_id,
      orgId,
      project.id,
      card?.id ?? null,
      shift.id,
      shift.agent_id,
      name,
      p.data.size,
      p.data.sha256,
      p.data.title,
      normalizeDocumentTags(p.data.tags),
      vault.id,
      path,
      new Date(now.getTime() + TICKET_MS),
      now,
    ],
  );
  return [
    true,
    {
      uploadId,
      vaultId: vault.id,
      vaultName: vault.name,
      projectKey: project.key,
      folder,
      path,
      ...(existing ? { documentId: existing.id } : {}),
    },
  ];
}

type Tx = Parameters<typeof storeDocumentIn>[1];

/**
 * The document a maintenance write at `path` changes: one with that fixed path, or the file document whose derived
 * file path (`<folder>/docs/files/<slug>.<ext>`) it is (a file filed on a card or uploaded has no fixed path).
 * `lock` takes the row lock, so two replaces of one document run one after the other.
 */
async function maintenanceExisting(
  db: Queryable,
  projectId: string,
  folder: string,
  path: string,
  lock = false,
): Promise<Row | undefined> {
  const forUpdate = lock ? ' FOR UPDATE' : '';
  const fixed = await one(
    db,
    `SELECT * FROM documents WHERE project_id=$1 AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2)${forUpdate}`,
    [projectId, path],
  );
  if (fixed) return fixed;
  const prefix = `${folder}/docs/files/`;
  if (!path.startsWith(prefix)) return undefined;
  const name = path.slice(prefix.length);
  const dot = name.lastIndexOf('.');
  if (name.includes('/') || dot <= 0) return undefined;
  const found = await rows(
    db,
    `SELECT * FROM documents WHERE project_id=$1 AND slug=$2 AND file_name IS NOT NULL
        AND file_vault_path_fixed IS NULL${forUpdate}`,
    [projectId, name.slice(0, dot)],
  );
  const same = found.filter((d) => attachmentExtension(d.file_name) === attachmentExtension(name));
  if (same.length > 1)
    throw conflict(
      'maintenance_update',
      `${path} matches more than one document: the owner decides it (nothing was stored)`,
    );
  return same[0];
}

type MaintenanceResult = {
  id: string;
  title: string;
  cardRef: string;
  result: 'created' | 'updated' | 'unchanged';
  previousVersion?: number;
  version?: number;
};

/**
 * The bytes of a maintenance upload: a new document is stored approved at its fixed path. The same bytes already at
 * that path change nothing. An approved text document there gets a new approved version (history kept); an approved
 * file document addressed by its file path gets the new bytes as a new version (the earlier bytes stay). A document
 * waiting for approval, rejected, handed off or archived, or a file addressed by its text sidecar, is left to the owner.
 */
export async function completeMaintenanceFile(
  ctx: Ctx,
  tx: Tx,
  up: Row,
  bytes: Buffer,
  checkBytes: (up: Row, bytes: Buffer) => string,
): Promise<MaintenanceResult> {
  const sha = checkBytes(up, bytes);
  const card = up.card_id ? await one(tx, 'SELECT id, ref FROM cards WHERE id=$1', [up.card_id]) : null;
  if (!(await workstationMaintenanceOn(tx, up.workstation_id, up.org_id)))
    throw conflict('maintenance_off', MAINTENANCE_NOT_ON);
  const project = await one(tx, 'SELECT key, vault_folder, vault_dir FROM projects WHERE id=$1', [
    up.project_id,
  ]);
  const folder = projectVaultFolder({
    key: project?.key,
    vaultFolder: project?.vault_folder,
    vaultDir: project?.vault_dir,
  });
  const existing = await maintenanceExisting(tx, up.project_id, folder, up.vault_path, true);
  const text = DOCUMENT_TEXT_UPLOAD_EXTENSIONS.includes(attachmentExtension(up.name));
  const agent = await one(tx, 'SELECT name FROM agents WHERE id=$1', [up.agent_id]);
  const note = `written by ${String(agent?.name ?? 'DevOps').slice(0, 200)} under the maintenance permission`;
  const done = () => exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [up.id]);
  if (existing) {
    const isFile = Boolean(existing.file_name);
    const onFilePath = isFile && existing.vault_path_fixed !== up.vault_path;
    const answer = (result: 'updated' | 'unchanged', version = existing.current_version as number) => ({
      id: existing.id as string,
      title: existing.title as string,
      cardRef: card?.ref ?? '',
      result,
      ...(result === 'updated' ? { previousVersion: existing.current_version as number } : {}),
      version,
    });
    // "unchanged" means equal to the CURRENT version: a file document holds its current bytes in file_sha256 (never
    // compare with filed_sha256, the first bytes ever filed: sending those back after an update is a revert); a text
    // document is compared with its current text. This runs before the held check, so a held document that already
    // has this text stays a no-op; text that does not read is left to the checks below (their error, as before).
    const cur = await one(tx, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
      existing.id,
      existing.current_version,
    ]);
    const sameText = (): boolean => {
      if (isFile || !text) return false;
      try {
        return cur?.content === maintenanceText(up.name, bytes);
      } catch {
        return false;
      }
    };
    if (existing.file_sha256 === sha || sameText()) {
      await done();
      return answer('unchanged');
    }
    const held =
      existing.approval === 'awaiting' || existing.approval === 'rejected'
        ? `${existing.approval === 'awaiting' ? 'waiting for approval' : 'rejected'}`
        : existing.status !== 'approved'
          ? String(existing.status).replace('_', ' ')
          : null;
    if (held)
      throw conflict(
        'maintenance_update',
        `${up.vault_path} is a document that is ${held}: the owner decides it (nothing was stored)`,
      );
    if (onFilePath) {
      if (attachmentExtension(up.name) !== attachmentExtension(existing.file_name))
        throw conflict(
          'maintenance_update',
          `${up.vault_path}: the new file must have the same type as ${existing.file_name} (nothing was stored)`,
        );
      const from = existing.current_version as number;
      const version = from + 1;
      await exec(
        tx,
        'INSERT INTO document_file_data (document_id, version, sha256, data) VALUES ($1,$2,$3,$4)',
        [existing.id, version, sha, bytes],
      );
      // approved -> draft, the version (same sidecar text, the new file), draft -> in_review -> approved
      await ctx.store.append(
        replaceEvents(existing, from, version, cur?.content ?? '', up, note, {
          note: `${note}: file replaced by ${up.name}`.slice(0, 500),
          file: { size: bytes.byteLength, sha256: sha },
        }),
        { tx },
      );
      await done();
      return answer('updated', version);
    }
    if (isFile || !text)
      throw conflict(
        'maintenance_update',
        `${up.vault_path} is a stored file: changing it needs the owner (nothing was stored)`,
      );
    const content = maintenanceText(up.name, bytes);
    if (cur?.content === content) {
      await done();
      return answer('unchanged');
    }
    // A new approved version, history kept: approved -> draft, the version, draft -> in_review -> approved.
    const version = (existing.current_version as number) + 1;
    await ctx.store.append(
      replaceEvents(existing, existing.current_version, version, content, up, note, { note }),
      { tx },
    );
    await done();
    return answer('updated', version);
  }
  const id = await storeDocumentIn(
    ctx,
    tx,
    { name: up.name, bytes, projectId: up.project_id, kind: 'file', title: up.title, tags: up.tags ?? [] },
    {
      orgId: up.org_id,
      createdBy: null,
      actor: { kind: 'agent', id: up.agent_id },
      savedBy: { kind: 'agent', id: up.agent_id },
      target: 'approved',
      note,
      origin: 'maintenance',
      ...(card ? { card: { id: card.id, ref: card.ref } } : {}),
      stripFrontMatter: text,
      fixedPaths: text ? { path: up.vault_path } : { filePath: up.vault_path },
    },
  );
  await done();
  return { id, title: up.title, cardRef: card?.ref ?? '', result: 'created', version: 1 };
}

/** The events of a new approved version of a document: approved -> draft, the version, draft -> in_review -> approved. */
function replaceEvents(
  existing: Row,
  from: number,
  version: number,
  content: string,
  up: Row,
  note: string,
  extra: { note: string; file?: { size: number; sha256: string } },
): AppendInput[] {
  const scope = projectScope(existing.org_id, existing.project_id);
  const actor = { kind: 'agent' as const, id: up.agent_id as string };
  const status = (a: DocumentStatus, b: DocumentStatus, v: number): AppendInput => ({
    streamId: streamId.document(existing.id),
    event: {
      type: 'DocumentStatusChanged',
      payload: { docId: existing.id, from: a, to: b, version: v, by: null, note },
    },
    actor,
    scope,
  });
  return [
    status('approved', 'draft', from),
    versionEvent(existing.id, version, content, { kind: 'agent', id: up.agent_id }, scope, actor, extra),
    status('draft', 'in_review', version),
    status('in_review', 'approved', version),
  ];
}

/** The text of an uploaded text file as a version holds it (UTF-8, no byte-order mark, no front matter). */
function maintenanceText(name: string, bytes: Buffer): string {
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    throw unprocessable('document_rejected', `${name}: the text is not valid UTF-8`);
  }
  content = stripFrontMatter(content);
  if (content.length > DOCUMENT_MAX_CHARS)
    throw unprocessable(
      'document_too_long',
      `${name}: a text document holds at most ${DOCUMENT_MAX_CHARS} characters`,
    );
  if (!content.trim()) throw conflict('document_empty', 'an empty document cannot be approved');
  return content;
}
