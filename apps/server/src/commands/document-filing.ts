import { createHash, randomUUID } from 'node:crypto';
import {
  attachmentExtension,
  checkAttachment,
  DOCUMENT_TEXT_UPLOAD_EXTENSIONS,
  type DocFiledDto,
  DocFileParamsSchema,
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

/** How long a filing ticket waits for the bytes. */
const TICKET_MS = 10 * 60_000;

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

/** The labels of what looks like a secret in a filed file: its text, or the printable bytes of a binary file. */
export function documentSecretLabels(name: string, bytes: Buffer, extra: readonly string[] = []): string[] {
  const ext = attachmentExtension(name);
  const text =
    DOCUMENT_TEXT_UPLOAD_EXTENSIONS.includes(ext) || ext === 'html' || ext === 'htm' || ext === 'csv'
      ? bytes.toString('utf8')
      : bytes.toString('latin1');
  return [...new Set(scanReportForSecrets([text, ...extra].join('\n')))];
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
  if (!own) return [false, undefined, '`aom doc file` is for shifts that work a card'];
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
  if (p.data.size > MAX_ATTACHMENT_BYTES)
    return [false, undefined, `${name}: the file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`];
  const labels = scanReportForSecrets([p.data.title, ...p.data.tags].join('\n'));
  if (labels.length)
    return [
      false,
      undefined,
      `the title or tags seem to contain ${labels.join(', ')}: remove it (nothing was stored)`,
    ];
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

const documentUrl = (ctx: Ctx, id: string) =>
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
): Promise<DocFiledDto> {
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const up = await one(tx, 'SELECT * FROM document_uploads WHERE id=$1 FOR UPDATE', [uploadId]);
    if (!up || up.workstation_id !== workstationId || up.status !== 'open')
      throw notFound('upload not found');
    if (up.purpose === 'vault_adopt') return completeAdoption(ctx, tx, up, bytes);
    if (up.expires_at && new Date(up.expires_at) < ctx.clock.now()) {
      await exec(tx, 'DELETE FROM document_uploads WHERE id=$1', [uploadId]);
      throw conflict('upload_expired', 'the upload ticket expired: run the command again');
    }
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
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [up.card_id]);
    if (!card) throw notFound('card not found');
    const same = await one(
      tx,
      `SELECT id, title FROM documents WHERE card_id=$1 AND title=$2 AND filed_sha256=$3 AND approval='awaiting'`,
      [card.id, up.title, sha],
    );
    if (same) {
      await exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [uploadId]);
      return {
        id: same.id as string,
        title: same.title as string,
        cardRef: card.ref as string,
        existing: true,
      };
    }
    const agent = await one(tx, 'SELECT name FROM agents WHERE id=$1', [up.agent_id]);
    const agentName = String(agent?.name ?? 'an agent').slice(0, 200);
    const actor = { kind: 'agent' as const, id: up.agent_id as string };
    let title = up.title as string;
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
        note: `filed by ${agentName} from ${card.ref}`.slice(0, 500),
        origin: 'agent',
        filedBy: { kind: 'agent', agentId: up.agent_id, agentName, shiftId: up.shift_id ?? null },
        card: { id: card.id, ref: card.ref },
        approval: 'awaiting',
        extra: (docId) => [
          cardMessage(
            card,
            { kind: 'agent', agentId: up.agent_id },
            'comment',
            `Filed a document for approval: [${title.replace(/[[\]]/g, '')}](/documents/${docId})`,
            { documentId: docId },
          ),
        ],
      },
    );
    title = ((await one(tx, 'SELECT title FROM documents WHERE id=$1', [id]))?.title as string) ?? title;
    await exec(tx, `UPDATE document_uploads SET status='done' WHERE id=$1`, [uploadId]);
    return { id, title, cardRef: card.ref as string, existing: false };
  });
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

/** A vault file found by hand-placement: stored approved with the path it has, linked to its card, tagged. */
async function completeAdoption(
  ctx: Ctx,
  tx: Parameters<typeof storeDocumentIn>[1],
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
