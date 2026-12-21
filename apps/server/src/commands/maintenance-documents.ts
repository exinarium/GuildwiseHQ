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
import { exec, one, type Row } from '../db/sql.ts';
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
  const existing = await one(
    ctx.pool,
    'SELECT id FROM documents WHERE project_id=$1 AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2)',
    [project.id, path],
  );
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
 * The bytes of a maintenance upload: a new document is stored approved at its fixed path. The same bytes already at
 * that path change nothing. An approved text document there gets a new approved version (history kept); a stored file,
 * or a document waiting for approval, rejected, handed off or archived, is left to the owner.
 */
export async function completeMaintenanceFile(
  ctx: Ctx,
  tx: Tx,
  up: Row,
  bytes: Buffer,
  checkBytes: (up: Row, bytes: Buffer) => string,
): Promise<{ id: string; title: string; cardRef: string; result: 'created' | 'updated' | 'unchanged' }> {
  const sha = checkBytes(up, bytes);
  const card = up.card_id ? await one(tx, 'SELECT id, ref FROM cards WHERE id=$1', [up.card_id]) : null;
  if (!(await workstationMaintenanceOn(tx, up.workstation_id, up.org_id)))
    throw conflict('maintenance_off', MAINTENANCE_NOT_ON);
  const existing = await one(
    tx,
    `SELECT * FROM documents WHERE project_id=$1 AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2)`,
    [up.project_id, up.vault_path],
  );
  const text = DOCUMENT_TEXT_UPLOAD_EXTENSIONS.includes(attachmentExtension(up.name));
  const agent = await one(tx, 'SELECT name FROM agents WHERE id=$1', [up.agent_id]);
  const note = `written by ${String(agent?.name ?? 'DevOps').slice(0, 200)} under the maintenance permission`;
  const done = () => exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [up.id]);
  if (existing) {
    const answer = (result: 'updated' | 'unchanged') => ({
      id: existing.id as string,
      title: existing.title as string,
      cardRef: card?.ref ?? '',
      result,
    });
    if (existing.filed_sha256 === sha || existing.file_sha256 === sha) {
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
    if (existing.file_name || !text)
      throw conflict(
        'maintenance_update',
        `${up.vault_path} is a stored file: changing it needs the owner (nothing was stored)`,
      );
    const content = maintenanceText(up.name, bytes);
    const cur = await one(tx, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
      existing.id,
      existing.current_version,
    ]);
    if (cur?.content === content) {
      await done();
      return answer('unchanged');
    }
    // A new approved version, history kept: approved -> draft, the version, draft -> in_review -> approved.
    const scope = projectScope(existing.org_id, existing.project_id);
    const actor = { kind: 'agent' as const, id: up.agent_id as string };
    const version = (existing.current_version as number) + 1;
    const status = (from: DocumentStatus, to: DocumentStatus, v: number): AppendInput => ({
      streamId: streamId.document(existing.id),
      event: {
        type: 'DocumentStatusChanged',
        payload: { docId: existing.id, from, to, version: v, by: null, note },
      },
      actor,
      scope,
    });
    await ctx.store.append(
      [
        status('approved', 'draft', existing.current_version),
        versionEvent(existing.id, version, content, { kind: 'agent', id: up.agent_id }, scope, actor, {
          note,
        }),
        status('draft', 'in_review', version),
        status('in_review', 'approved', version),
      ],
      { tx },
    );
    await done();
    return answer('updated');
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
  return { id, title: up.title, cardRef: card?.ref ?? '', result: 'created' };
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
