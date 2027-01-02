import { createHash, randomUUID } from 'node:crypto';
import {
  attachmentExtension,
  checkAttachment,
  DOCUMENT_TEXT_UPLOAD_EXTENSIONS,
  type DocFiledDto,
  DocFileParamsSchema,
  documentSecretLabels,
  documentSlug,
  MAX_ATTACHMENT_BYTES,
  normalizeDocumentTags,
  safeAttachmentName,
  scanReportForSecrets,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, one, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict, notFound, unprocessable } from '../errors.ts';
import { cardMessage } from './common.ts';
import { publishDocument, storeDocumentIn } from './documents.ts';
import type { RpcReply } from './intake.ts';
import { completeMaintenanceFile } from './maintenance-documents.ts';

/** How long a filing ticket waits for the bytes. */
const TICKET_MS = 10 * 60_000;
/** How long Ada's staged file waits for her file-doc action (a recommendation the owner accepts later). */
export const STAGED_MS = 7 * 24 * 60 * 60_000;
/** A staged file already filed is kept this long at most (its bytes now live in the document). */
const USED_KEEP_MS = 24 * 60 * 60_000;

/**
 * Housekeeping for Ada's uploads (scheduler tick): her tickets that never got their bytes or whose staged file expired
 * are deleted (with the bytes), and so are staged bytes that expired or were filed more than a day ago.
 */
export async function sweepStagedDocumentFiles(ctx: Ctx): Promise<{ tickets: number; files: number }> {
  const now = ctx.clock.now();
  const tickets = await exec(
    ctx.pool,
    `DELETE FROM document_uploads u
      WHERE u.purpose = 'ceo_file'
        AND ((u.status = 'open' AND u.expires_at < $1)
          OR (u.status = 'staged' AND NOT EXISTS (
                SELECT 1 FROM document_staged_files s WHERE s.upload_id = u.id AND s.expires_at >= $1)))`,
    [now],
  );
  const files = await exec(
    ctx.pool,
    `DELETE FROM document_staged_files WHERE expires_at < $1 OR used_at < $2`,
    [now, new Date(now.getTime() - USED_KEEP_MS)],
  );
  return { tickets, files };
}

/** The card a shift works: a card shift's own card, or the card a DevOps request was filed for. */
async function shiftCard(ctx: Ctx, shift: Row): Promise<Row | undefined> {
  if (shift.kind === 'card' && shift.card_id)
    return one(ctx.pool, 'SELECT * FROM cards WHERE id=$1', [shift.card_id]);
  if (shift.kind === 'devops') {
    const req = await one(ctx.pool, 'SELECT card_id FROM devops_requests WHERE shift_id=$1', [shift.id]);
    return req?.card_id ? one(ctx.pool, 'SELECT * FROM cards WHERE id=$1', [req.card_id]) : undefined;
  }
  return undefined;
}

/**
 * `doc.file.begin` (`aom doc file`): a shift that works a card, in any stage, asks for an upload ticket. The document
 * links to the shift's own card, or to another card of the same project (`--card`).
 */
export async function docFileBeginRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcReply> {
  const p = DocFileParamsSchema.safeParse(params);
  if (!p.success)
    return [
      false,
      undefined,
      'usage: aom doc file --file <path> --title "<title>" [--tags a,b] [--card <REF>]',
    ];
  if (shift.status !== 'running') return [false, undefined, 'this shift is not running'];
  const own = await shiftCard(ctx, shift);
  if (!own)
    return [
      false,
      undefined,
      shift.kind === 'ceo'
        ? 'use `aom ceo act file-doc` (your policy decides filing)'
        : '`aom doc file` is for shifts that work a card',
    ];
  let card = own;
  if (p.data.card && p.data.card.toUpperCase() !== String(own.ref).toUpperCase()) {
    const other = await one(ctx.pool, 'SELECT * FROM cards WHERE org_id=$1 AND upper(ref)=upper($2)', [
      own.org_id,
      p.data.card,
    ]);
    if (!other) return [false, undefined, `card ${p.data.card} not found`];
    if (other.project_id !== own.project_id) {
      const key = (await one(ctx.pool, 'SELECT key FROM projects WHERE id=$1', [own.project_id]))?.key ?? '';
      return [
        false,
        undefined,
        `${other.ref} is in another project: a document can only be linked to a card of ${key}`,
      ];
    }
    card = other;
  }
  const name = safeAttachmentName(p.data.name);
  const refused = ticketRefusal(name, p.data.size, p.data.title, p.data.tags);
  if (refused) return [false, undefined, refused];
  const tags = normalizeDocumentTags(p.data.tags);
  const uploadId = randomUUID();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `DELETE FROM document_uploads WHERE purpose='agent_file' AND status='open' AND expires_at < $1`,
    [now],
  );
  await exec(
    ctx.pool,
    `INSERT INTO document_uploads (id, purpose, workstation_id, org_id, project_id, card_id, shift_id, agent_id, name, size,
                                   sha256, title, tags, expires_at, created_at)
     VALUES ($1,'agent_file',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      uploadId,
      shift.workstation_id,
      card.org_id,
      card.project_id,
      card.id,
      shift.id,
      shift.agent_id,
      name,
      p.data.size,
      p.data.sha256,
      p.data.title,
      tags,
      new Date(now.getTime() + TICKET_MS),
      now,
    ],
  );
  return [true, { uploadId, ref: card.ref, name }];
}

/** The ticket checks shared by a shift's and Ada's filing: the size limit and no secret in the title or tags. */
function ticketRefusal(name: string, size: number, title: string, tags: string[]): string | null {
  if (size > MAX_ATTACHMENT_BYTES)
    return `${name}: the file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`;
  const labels = scanReportForSecrets([title, ...tags].join('\n'));
  if (labels.length)
    return `the title or tags seem to contain ${labels.join(', ')}: remove it (nothing was stored)`;
  return null;
}

/**
 * `aom ceo act file-doc`, step 1 (op `file_doc_begin`): an upload ticket for Ada's file, in the project of the card she
 * names (any project of the organization), or of the project she names. The PUT stages the bytes for her action.
 */
export async function ceoFileDocBegin(
  ctx: Ctx,
  shift: Row,
  orgId: string,
  p: {
    name: string;
    size: number;
    sha256: string;
    title: string;
    tags: string[];
    card?: string | undefined;
    project?: string | undefined;
  },
): Promise<{ uploadId: string; ref: string | null; projectKey: string; name: string }> {
  let card: Row | undefined;
  let project: Row | undefined;
  if (p.card) {
    card = await one(ctx.pool, 'SELECT * FROM cards WHERE org_id=$1 AND upper(ref)=upper($2)', [
      orgId,
      p.card,
    ]);
    if (!card) throw notFound(`card ${p.card} not found`);
    project = await one(ctx.pool, 'SELECT id, key FROM projects WHERE id=$1', [card.project_id]);
  } else if (p.project) {
    project = await one(ctx.pool, 'SELECT id, key FROM projects WHERE org_id=$1 AND upper(key)=upper($2)', [
      orgId,
      p.project,
    ]);
    if (!project) throw notFound(`project ${p.project} not found`);
  }
  if (!project)
    throw unprocessable('document_target', 'name the card or the project the document belongs to');
  const name = safeAttachmentName(p.name);
  const refused = ticketRefusal(name, p.size, p.title, p.tags);
  if (refused) throw unprocessable('document_rejected', refused);
  const uploadId = randomUUID();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `INSERT INTO document_uploads (id, purpose, workstation_id, org_id, project_id, card_id, shift_id, agent_id, name, size,
                                   sha256, title, tags, expires_at, created_at)
     VALUES ($1,'ceo_file',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      uploadId,
      shift.workstation_id,
      orgId,
      project.id,
      card?.id ?? null,
      shift.id,
      shift.agent_id,
      name,
      p.size,
      p.sha256,
      p.title,
      normalizeDocumentTags(p.tags),
      new Date(now.getTime() + TICKET_MS),
      now,
    ],
  );
  return {
    uploadId,
    ref: (card?.ref as string | undefined) ?? null,
    projectKey: project.key as string,
    name,
  };
}

export const documentUrl = (ctx: Ctx, id: string) =>
  `${ctx.config.publicOrigin.replace(/\/+$/, '')}/documents/${id}`;

/**
 * `PUT /api/runner/document-uploads/:id`: the bytes of a ticket. A filed document is stored in review and waiting for
 * approval (nothing goes to the vault); an adopted vault file is stored approved and published at its own path.
 */
export async function completeDocumentUpload(
  ctx: Ctx,
  workstationId: string,
  uploadId: string,
  bytes: Buffer,
): Promise<DocFiledDto | { staged: string }> {
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const up = await one(tx, 'SELECT * FROM document_uploads WHERE id=$1 FOR UPDATE', [uploadId]);
    if (!up || up.workstation_id !== workstationId || up.status !== 'open')
      throw notFound('upload not found');
    if (up.purpose === 'vault_adopt') return completeAdoption(ctx, tx, up, bytes);
    if (up.expires_at && new Date(up.expires_at) < ctx.clock.now()) {
      await exec(tx, 'DELETE FROM document_uploads WHERE id=$1', [uploadId]);
      throw conflict('upload_expired', 'the upload ticket expired: run the command again');
    }
    if (up.purpose === 'maintenance_file')
      return completeMaintenanceFile(ctx, tx, up, bytes, checkFiledBytes);
    if (up.purpose === 'ceo_file') {
      // Ada's file: checked now, stored only when her file-doc action runs (now, or when the owner accepts it).
      checkFiledBytes(up, bytes);
      await exec(
        tx,
        `INSERT INTO document_staged_files (upload_id, data, expires_at) VALUES ($1,$2,$3)
         ON CONFLICT (upload_id) DO NOTHING`,
        [up.id, bytes, new Date(ctx.clock.now().getTime() + STAGED_MS)],
      );
      await exec(tx, `UPDATE document_uploads SET status='staged' WHERE id=$1`, [up.id]);
      return { staged: up.id as string };
    }
    return fileAgentDocumentIn(ctx, tx, up, bytes);
  });
  if ('staged' in out) return out;
  if ('result' in out) {
    // the maintenance permission: written to the vault through the usual publish, preferably by this computer
    if (out.result !== 'unchanged')
      await publishDocument(ctx, out.id, { preferWorkstationId: workstationId }).catch((err) =>
        ctx.log.warn({ err, docId: out.id }, 'document publish failed'),
      );
    return {
      id: out.id,
      title: out.title,
      state: 'approved',
      url: documentUrl(ctx, out.id),
      cardRef: out.cardRef,
      result: out.result,
      ...(out.previousVersion ? { previousVersion: out.previousVersion } : {}),
      ...(out.version ? { version: out.version } : {}),
    };
  }
  if ('adopted' in out) {
    await publishDocument(ctx, out.id).catch((err) =>
      ctx.log.warn({ err, docId: out.id }, 'document publish failed'),
    );
    return {
      id: out.id,
      title: out.title,
      state: 'approved',
      url: documentUrl(ctx, out.id),
      cardRef: out.cardRef,
    };
  }
  return {
    id: out.id,
    title: out.title,
    state: 'awaiting',
    url: documentUrl(ctx, out.id),
    cardRef: out.cardRef,
    ...(out.existing ? { existing: true } : {}),
  };
}

/** The checks every filed file passes (a shift's or Ada's): what was announced, the upload types and limits, no secret. */
export function checkFiledBytes(up: Row, bytes: Buffer): string {
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (bytes.byteLength !== Number(up.size) || sha !== up.sha256)
    throw unprocessable('upload_mismatch', 'the file does not match what was announced');
  const check = checkAttachment(up.name, bytes);
  if (!check.ok) throw unprocessable('document_rejected', `${up.name}: ${check.reason}`);
  const labels = documentSecretLabels(up.name, bytes, [up.title, ...(up.tags ?? [])]);
  if (labels.length)
    throw unprocessable(
      'document_secret',
      `${up.name} seems to contain ${labels.join(', ')}: remove it and file again (nothing was stored)`,
    );
  return sha;
}

type Tx = Parameters<typeof storeDocumentIn>[1];

/**
 * An agent's filed document (a shift's `aom doc file`, or Ada's file-doc): stored in review and waiting for approval,
 * linked to its card (with a card thread message) when it has one. The same file filed again returns the first one.
 */
export async function fileAgentDocumentIn(
  ctx: Ctx,
  tx: Tx,
  up: Row,
  bytes: Buffer,
  o: { via?: 'ceo_chat' | 'ceo_shift' } = {},
): Promise<{ id: string; title: string; cardRef: string; existing: boolean }> {
  const sha = checkFiledBytes(up, bytes);
  const card = up.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [up.card_id]) : null;
  if (up.card_id && !card) throw notFound('card not found');
  const same = card
    ? await one(
        tx,
        `SELECT id, title FROM documents WHERE card_id=$1 AND title=$2 AND filed_sha256=$3 AND approval='awaiting'`,
        [card.id, up.title, sha],
      )
    : await one(
        tx,
        `SELECT id, title FROM documents WHERE project_id=$1 AND card_id IS NULL AND title=$2 AND filed_sha256=$3
            AND approval='awaiting'`,
        [up.project_id, up.title, sha],
      );
  if (same) {
    await exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [up.id]);
    return { id: same.id as string, title: same.title as string, cardRef: card?.ref ?? '', existing: true };
  }
  const agent = await one(tx, 'SELECT name FROM agents WHERE id=$1', [up.agent_id]);
  const agentName = String(agent?.name ?? 'an agent').slice(0, 200);
  const actor = { kind: 'agent' as const, id: up.agent_id as string };
  let title = up.title as string;
  const from = o.via === 'ceo_chat' ? 'her chat' : o.via === 'ceo_shift' ? 'a background shift' : card?.ref;
  const id = await storeDocumentIn(
    ctx,
    tx,
    { name: up.name, bytes, projectId: up.project_id, kind: 'file', title, tags: up.tags ?? [] },
    {
      orgId: up.org_id,
      createdBy: null,
      actor,
      savedBy: { kind: 'agent', id: up.agent_id },
      target: 'in_review',
      note: `filed by ${agentName}${from ? ` from ${from}` : ''}`.slice(0, 500),
      origin: 'agent',
      filedBy: {
        kind: 'agent',
        agentId: up.agent_id,
        agentName,
        shiftId: up.shift_id ?? null,
        ...(o.via ? { via: o.via } : {}),
      },
      ...(card ? { card: { id: card.id, ref: card.ref } } : {}),
      approval: 'awaiting',
      extra: (docId) =>
        card
          ? [
              cardMessage(
                card,
                { kind: 'agent', agentId: up.agent_id },
                'comment',
                `Filed a document for approval: [${title.replace(/[[\]]/g, '')}](/documents/${docId})`,
                { documentId: docId },
              ),
            ]
          : [],
    },
  );
  title = ((await one(tx, 'SELECT title FROM documents WHERE id=$1', [id]))?.title as string) ?? title;
  await exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [up.id]);
  return { id, title, cardRef: card?.ref ?? '', existing: false };
}

/** A vault file found by hand-placement: stored approved with the path it has, linked to its card, tagged. */
async function completeAdoption(
  ctx: Ctx,
  tx: Tx,
  up: Row,
  bytes: Buffer,
): Promise<{ id: string; title: string; cardRef: string; adopted: true }> {
  const card = up.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [up.card_id]) : null;
  const existing = await one(
    tx,
    `SELECT id, title FROM documents WHERE project_id=$1 AND (vault_path_fixed=$2 OR file_vault_path_fixed=$2)`,
    [up.project_id, up.vault_path],
  );
  if (existing) {
    await exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [up.id]);
    return { id: existing.id, title: existing.title, cardRef: card?.ref ?? '', adopted: true };
  }
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES)
    throw unprocessable('document_rejected', `${up.name}: the file is too large`);
  const ext = attachmentExtension(up.name);
  const text = DOCUMENT_TEXT_UPLOAD_EXTENSIONS.includes(ext);
  // Adoption keeps the exact slug (never `-2`): a document already holding it stops this file.
  const taken = await one(tx, 'SELECT 1 AS x FROM documents WHERE org_id=$1 AND project_id=$2 AND slug=$3', [
    up.org_id,
    up.project_id,
    documentSlug(up.title),
  ]);
  if (taken) throw conflict('slug_taken', `a document already uses the name of ${up.vault_path}`);
  const id = await storeDocumentIn(
    ctx,
    tx,
    { name: up.name, bytes, projectId: up.project_id, kind: 'file', title: up.title, tags: up.tags ?? [] },
    {
      orgId: up.org_id,
      createdBy: up.provided_by ?? null,
      actor: up.provided_by ? { kind: 'user', id: up.provided_by } : { kind: 'system', id: null },
      savedBy: up.provided_by ? { kind: 'user', id: up.provided_by } : { kind: 'system', id: null },
      target: 'approved',
      note: 'placed in the vault by the owner, adopted',
      origin: 'adopted',
      ...(card ? { card: { id: card.id, ref: card.ref } } : {}),
      stripFrontMatter: text,
      fixedPaths: text ? { path: up.vault_path } : { filePath: up.vault_path },
    },
  );
  await exec(tx, `UPDATE document_uploads SET status='done', size=$2, sha256=$3 WHERE id=$1`, [
    up.id,
    bytes.byteLength,
    createHash('sha256').update(bytes).digest('hex'),
  ]);
  return { id, title: up.title, cardRef: card?.ref ?? '', adopted: true };
}

/** A workstation could not read a vault file it was asked to adopt: the ticket fails (the migration may ask again). */
export async function failDocumentUpload(ctx: Ctx, workstationId: string, uploadId: string, error: string) {
  await exec(
    ctx.pool,
    `UPDATE document_uploads SET status='failed', error=$3 WHERE id=$1 AND workstation_id=$2 AND status='open'`,
    [uploadId, workstationId, error.slice(0, 500)],
  );
}
