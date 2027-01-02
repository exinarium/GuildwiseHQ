import { createHash, randomUUID } from 'node:crypto';
import {
  attachmentExtension,
  type ChangeDocumentStatusRequest,
  type CreateDocumentRequest,
  canTransitionDocument,
  checkAttachment,
  DOCUMENT_MAX_CHARS,
  DOCUMENT_MAX_TAGS,
  DOCUMENT_TEXT_UPLOAD_EXTENSIONS,
  type DocumentDto,
  type DocumentKind,
  type DocumentStatus,
  type DocumentTagCountDto,
  type DocumentVersionDto,
  type DocumentWithContentDto,
  documentIsEditable,
  documentMayPublish,
  documentPaths,
  documentSlug,
  isOrgManager,
  type ListDocumentsQuery,
  normalizeDocumentTags,
  parseDocumentTagList,
  projectVaultFolder,
  renderDocumentFile,
  type SaveDocumentVersionRequest,
  type SetDocumentTagsRequest,
  safeAttachmentName,
  streamId,
  stripFrontMatter,
  VAULT_REMOVE_CAPABILITY,
} from '@aom/shared';
import type { Who } from '../auth/org-context.ts';
import { loadVisibleProject, visibleProjectIds } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { escapeLike, exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, HttpError, notFound, unprocessable } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { orgScope, projectScope, userActor } from './common.ts';
import { enqueueVaultFileWrite, enqueueVaultRemove, enqueueVaultWrite, vaultWriteTarget } from './vaults.ts';

export function documentDto(r: Row): DocumentDto {
  return {
    id: r.id,
    orgId: r.org_id,
    projectId: r.project_id ?? null,
    kind: r.kind,
    title: r.title,
    slug: r.slug,
    status: r.status,
    currentVersion: r.current_version,
    approvedVersion: r.approved_version ?? null,
    sourceThreadIds: r.source_thread_ids ?? [],
    publishState: r.publish_state,
    publishedVersion: r.published_version ?? null,
    vaultPath: r.vault_path ?? null,
    createdBy: r.created_by ?? null,
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at) as string,
    // Left out when empty: the response of an untagged, authored document is what it always was.
    ...(r.tags?.length ? { tags: r.tags as string[] } : {}),
    ...(r.file_name
      ? {
          file: {
            name: r.file_name,
            contentType: r.file_content_type,
            size: Number(r.file_size),
            sha256: r.file_sha256,
            image: /^image\//.test(r.file_content_type),
          },
        }
      : {}),
    ...provenanceDto(r),
  };
}

/** The filing and approval fields, only those that are set (an owner upload gets none). */
function provenanceDto(r: Row): Partial<DocumentDto> {
  return {
    ...(r.origin ? { origin: r.origin } : {}),
    ...(r.filed_by_agent_id
      ? {
          filedBy: {
            kind: 'agent' as const,
            agentId: r.filed_by_agent_id,
            name: r.filed_by_agent_name ?? '',
            shiftId: r.filed_shift_id ?? null,
            ...(r.filed_via ? { via: r.filed_via } : {}),
          },
        }
      : {}),
    ...(r.card_id && r.card_ref ? { card: { id: r.card_id, ref: r.card_ref } } : {}),
    ...(r.approval
      ? {
          approval: {
            state: r.approval,
            ...(r.approval_by_id
              ? {
                  by: {
                    kind: r.approval_by_kind,
                    id: r.approval_by_id,
                    name: r.approval_by_name ?? null,
                  },
                }
              : {}),
            ...(r.approval_at ? { at: iso(r.approval_at) as string } : {}),
            ...(r.approval_reason ? { reason: r.approval_reason } : {}),
            ...(r.approval_ceo_action_id ? { ceoActionId: r.approval_ceo_action_id } : {}),
          },
        }
      : {}),
    ...(r.ceo_recommendation
      ? {
          ceoRecommendation: {
            verdict: r.ceo_recommendation.verdict,
            why: r.ceo_recommendation.why,
            confidence: Number(r.ceo_recommendation.confidence),
            agentName: r.ceo_recommendation.agentName ?? null,
            at: iso(r.ceo_recommendation.at) as string,
          },
        }
      : {}),
    ...(r.owner_decides ? { ownerDecides: true as const } : {}),
  };
}

/** The approver's display name for the DTO (a user, or an agent once agents may approve). */
const APPROVER_NAME_SQL = `(SELECT COALESCE((SELECT u.display_name FROM users u WHERE u.id = d.approval_by_id),
                                    (SELECT a.name FROM agents a WHERE a.id = d.approval_by_id))) AS approval_by_name`;

const scopeOf = (d: { org_id: string; project_id: string | null }) =>
  d.project_id ? projectScope(d.org_id, d.project_id) : orgScope(d.org_id);
export const scopeOfDoc = scopeOf;

/** Reading: the project's members (project document), or an organization member (organization document). Others get 404. */
async function loadDocument(db: Queryable, who: Who, docId: string, lock = false): Promise<Row> {
  const d = await one(db, `SELECT * FROM documents WHERE id=$1 AND org_id=$2 ${lock ? 'FOR UPDATE' : ''}`, [
    docId,
    who.orgId,
  ]);
  if (!d) throw notFound('document not found');
  if (d.project_id) {
    try {
      await loadVisibleProject(db, who.userId, d.project_id);
    } catch (e) {
      if (e instanceof HttpError && (e.status === 404 || e.status === 409))
        throw notFound('document not found');
      throw e;
    }
  }
  return d;
}

/** Writing: the organization Owner and Admins (the people who run discovery sessions and start intakes). */
function assertManager(who: Who): void {
  if (!isOrgManager({ orgRole: who.role })) throw forbidden('only an Owner or an Admin can change documents');
}

async function assertThreads(db: Queryable, who: Who, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const found = await rows(
    db,
    `SELECT t.id FROM threads t
      WHERE t.id = ANY($1::uuid[]) AND t.org_id=$2 AND t.kind IN ('discovery','boardroom') AND t.deleted_at IS NULL
        AND (t.created_by=$3 OR EXISTS (SELECT 1 FROM thread_participants p WHERE p.thread_id=t.id AND p.kind='user'
             AND p.ref_id=$3::text AND p.removed_at IS NULL))`,
    [[...ids], who.orgId, who.userId],
  );
  if (found.length !== new Set(ids).size)
    throw badRequest('unknown_session', 'a source session was not found');
}

async function uniqueSlug(
  db: Queryable,
  orgId: string,
  projectId: string | null,
  title: string,
): Promise<string> {
  const base = documentSlug(title);
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base.slice(0, 56)}-${n}`;
    const taken = await one(
      db,
      'SELECT 1 FROM documents WHERE org_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND slug=$3',
      [orgId, projectId, slug],
    );
    if (!taken) return slug;
  }
}

async function dtoWithContent(db: Queryable, d: Row): Promise<DocumentWithContentDto> {
  if (d.approval_by_id && d.approval_by_name === undefined)
    d = {
      ...d,
      approval_by_name:
        (await one(db, `SELECT ${APPROVER_NAME_SQL} FROM documents d WHERE d.id=$1`, [d.id]))
          ?.approval_by_name ?? null,
    };
  const versions = await rows(
    db,
    `SELECT id, document_id, version, note, saved_by_kind, saved_by_id, created_at FROM document_versions
      WHERE document_id=$1 ORDER BY version DESC`,
    [d.id],
  );
  const cur = await one(db, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
    d.id,
    d.current_version,
  ]);
  return {
    ...documentDto(d),
    content: cur?.content ?? '',
    versions: versions.map((v) => ({
      id: v.id,
      documentId: v.document_id,
      version: v.version,
      note: v.note ?? null,
      savedBy: { kind: v.saved_by_kind, id: v.saved_by_id ?? null },
      createdAt: iso(v.created_at) as string,
    })),
  };
}

/** Normalized tags; more than the limit is refused (after merging duplicates). */
function tagsOf(raw: readonly string[] | undefined): string[] {
  const tags = normalizeDocumentTags(raw ?? []);
  if (tags.length > DOCUMENT_MAX_TAGS)
    throw badRequest('too_many_tags', `a document holds at most ${DOCUMENT_MAX_TAGS} tags`);
  return tags;
}

export async function createDocument(
  ctx: Ctx,
  who: Who,
  req: CreateDocumentRequest,
): Promise<DocumentWithContentDto> {
  assertManager(who);
  return withAppendTx(ctx.pool, (tx) => createDocumentIn(ctx, tx, who, req));
}

/** The create body, for a caller that already runs in an append transaction and has checked the role. */
export async function createDocumentIn(
  ctx: Ctx,
  tx: Tx,
  who: Who,
  req: CreateDocumentRequest,
): Promise<DocumentWithContentDto> {
  if (req.projectId) {
    const p = await loadVisibleProject(tx, who.userId, req.projectId);
    if (p.org_id !== who.orgId) throw notFound('project not found');
  }
  await assertThreads(tx, who, req.sourceThreadIds);
  const docId = randomUUID();
  const tags = tagsOf(req.tags);
  const slug = await uniqueSlug(tx, who.orgId, req.projectId ?? null, req.title);
  const scope = req.projectId ? projectScope(who.orgId, req.projectId) : orgScope(who.orgId);
  await ctx.store.append(
    [
      {
        streamId: streamId.document(docId),
        event: {
          type: 'DocumentCreated',
          payload: {
            docId,
            orgId: who.orgId,
            ...(req.projectId ? { projectId: req.projectId } : {}),
            kind: req.kind,
            title: req.title,
            slug,
            createdBy: who.userId,
            sourceThreadIds: req.sourceThreadIds,
            ...(tags.length ? { tags } : {}),
          },
        },
        actor: userActor(who.userId),
        scope,
      },
      versionEvent(docId, 1, req.content, { kind: 'user', id: who.userId }, scope, userActor(who.userId)),
    ],
    { tx },
  );
  return dtoWithContent(tx, (await one(tx, 'SELECT * FROM documents WHERE id=$1', [docId])) as Row);
}

/** Archives a draft document, inside the caller's append transaction. Any other status is refused. */
export async function archiveDocumentIn(
  ctx: Ctx,
  tx: Tx,
  who: Who,
  docId: string,
  note: string,
): Promise<void> {
  const d = await loadDocument(tx, who, docId, true);
  if (d.status !== 'draft')
    throw conflict(
      'invalid_transition',
      `a ${String(d.status).replace('_', ' ')} document cannot be archived here`,
    );
  await ctx.store.append(
    [
      {
        streamId: streamId.document(docId),
        event: {
          type: 'DocumentStatusChanged',
          payload: {
            docId,
            from: 'draft',
            to: 'archived',
            version: d.current_version,
            by: who.userId,
            note: note.slice(0, 500),
          },
        },
        actor: userActor(who.userId),
        scope: scopeOf(d as never),
      },
    ],
    { tx },
  );
}

export function versionEvent(
  docId: string,
  version: number,
  content: string,
  savedBy: { kind: 'user' | 'agent' | 'persona' | 'system'; id: string | null },
  scope: AppendInput['scope'],
  actor: AppendInput['actor'],
  extra: {
    title?: string | undefined;
    note?: string | undefined;
    sourceThreadIds?: string[] | undefined;
    file?: { size: number; sha256: string } | undefined;
  } = {},
): AppendInput {
  return {
    streamId: streamId.document(docId),
    event: {
      type: 'DocumentVersionSaved',
      payload: {
        docId,
        versionId: randomUUID(),
        version,
        content,
        savedBy,
        ...(extra.title ? { title: extra.title } : {}),
        ...(extra.note ? { note: extra.note } : {}),
        ...(extra.sourceThreadIds ? { sourceThreadIds: extra.sourceThreadIds } : {}),
        ...(extra.file ? { file: extra.file } : {}),
      },
    },
    actor,
    scope,
  };
}

/** The words of a search as `ILIKE` patterns (at most 8, each must match). */
const searchPatterns = (q: string | undefined): string[] | null => {
  const words = (q ?? '').split(/\s+/).filter(Boolean).slice(0, 8);
  return words.length ? words.map((w) => `%${escapeLike(w)}%`) : null;
};

export async function listDocuments(ctx: Ctx, who: Who, q: ListDocumentsQuery): Promise<DocumentDto[]> {
  const visible = await visibleProjectIds(ctx.pool, who.userId);
  const tags = parseDocumentTagList(q.tags);
  const list = await rows(
    ctx.pool,
    `SELECT d.*, ${APPROVER_NAME_SQL} FROM documents d
      WHERE d.org_id=$1 AND (d.project_id IS NULL OR d.project_id = ANY($2::uuid[]))
        AND ($3::uuid IS NULL OR d.project_id=$3) AND ($4::text IS NULL OR d.kind=$4) AND ($5::text IS NULL OR d.status=$5)
        AND ($6::boolean IS NOT TRUE OR d.project_id IS NULL)
        AND ($7::uuid IS NULL OR $7 = ANY(d.source_thread_ids))
        AND ($8::text[] IS NULL OR d.tags @> $8::text[])
        AND ($9::text[] IS NULL OR NOT EXISTS (
              SELECT 1 FROM unnest($9::text[]) AS t(p)
               WHERE NOT (d.title ILIKE t.p OR COALESCE(d.file_name,'') ILIKE t.p
                          OR EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = d.id
                                      AND v.version = d.current_version AND v.content ILIKE t.p))))
        AND ($10::text IS NULL OR d.approval=$10)
      ORDER BY d.updated_at DESC, d.id`,
    [
      who.orgId,
      visible,
      q.projectId ?? null,
      q.kind ?? null,
      q.status ?? null,
      q.orgOnly === 'true' ? true : null,
      q.threadId ?? null,
      tags.length ? tags : null,
      searchPatterns(q.q),
      q.approval ?? null,
    ],
  );
  return list.map(documentDto);
}

/** The tags in use in the documents this user may see, most used first. */
export async function listDocumentTags(ctx: Ctx, who: Who): Promise<DocumentTagCountDto[]> {
  const visible = await visibleProjectIds(ctx.pool, who.userId);
  const r = await rows(
    ctx.pool,
    `SELECT t.tag, count(*)::int AS n FROM documents d, unnest(d.tags) AS t(tag)
      WHERE d.org_id=$1 AND (d.project_id IS NULL OR d.project_id = ANY($2::uuid[]))
      GROUP BY t.tag ORDER BY n DESC, t.tag LIMIT 200`,
    [who.orgId, visible],
  );
  return r.map((x) => ({ tag: x.tag, count: x.n }));
}

/** Replaces the document's tags (any status: tags are metadata, not content). An unchanged set appends nothing. */
export async function setDocumentTags(
  ctx: Ctx,
  who: Who,
  docId: string,
  req: SetDocumentTagsRequest,
): Promise<DocumentWithContentDto> {
  assertManager(who);
  const tags = tagsOf(req.tags);
  const changed = await withAppendTx(ctx.pool, async (tx) => {
    const d = await loadDocument(tx, who, docId, true);
    const cur = (d.tags ?? []) as string[];
    if (cur.length === tags.length && cur.every((t, i) => t === tags[i])) return false;
    await ctx.store.append(
      [
        {
          streamId: streamId.document(docId),
          event: { type: 'DocumentTagsChanged', payload: { docId, tags, by: who.userId } },
          actor: userActor(who.userId),
          scope: scopeOf(d as never),
        },
      ],
      { tx },
    );
    return true;
  });
  if (changed)
    await publishDocument(ctx, docId).catch((err) => ctx.log.warn({ err, docId }, 'document publish failed'));
  return getDocument(ctx, who, docId);
}

export interface UploadDocumentInput {
  name: string;
  bytes: Buffer;
  projectId?: string | undefined;
  kind: DocumentKind;
  title?: string | undefined;
  tags?: readonly string[] | undefined;
}

/** What a stored document is besides its file: who filed it, its card, its approval and any pinned vault paths. */
export interface StoreOptions {
  orgId: string;
  /** NULL: filed by an agent (no user created it). */
  createdBy: string | null;
  actor: AppendInput['actor'];
  savedBy: { kind: 'user' | 'agent' | 'system'; id: string | null };
  /** `approved`: published at once (owner upload, adoption); `in_review`: waits for a person's approval. */
  target: 'approved' | 'in_review';
  note: string;
  origin?: 'agent' | 'adopted' | 'maintenance';
  filedBy?: { kind: 'agent'; agentId: string; agentName: string; shiftId: string | null };
  card?: { id: string; ref: string };
  approval?: 'awaiting';
  /** Adoption: the Markdown is the found file without its front matter; the paths are kept as found. */
  stripFrontMatter?: boolean;
  fixedPaths?: { path?: string; filePath?: string };
  /** Appended in the same transaction (the card thread message of a filed document). */
  extra?: (docId: string) => AppendInput[];
}

/**
 * Stores a file as a document inside the caller's append transaction: the shared type/size check, text types (md,
 * markdown, txt) as the text of version 1, every other allowed type as bytes in `document_file_data` (never decoded),
 * a unique slug, and the create/version/status events. Publishing is the caller's (after commit).
 */
export async function storeDocumentIn(
  ctx: Ctx,
  tx: Tx,
  input: UploadDocumentInput,
  o: StoreOptions,
): Promise<string> {
  const name = safeAttachmentName(input.name);
  const check = checkAttachment(name, input.bytes);
  if (!check.ok) throw unprocessable('document_rejected', `${name}: ${check.reason}`);
  const tags = tagsOf(input.tags);
  let content = '';
  let file: { name: string; contentType: string; size: number; sha256: string } | undefined;
  if (DOCUMENT_TEXT_UPLOAD_EXTENSIONS.includes(check.ext)) {
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(input.bytes).replace(/^﻿/, '');
    } catch {
      throw unprocessable('document_rejected', `${name}: the text is not valid UTF-8`);
    }
    if (o.stripFrontMatter) content = stripFrontMatter(content);
    if (content.length > DOCUMENT_MAX_CHARS)
      throw unprocessable(
        'document_too_long',
        `${name}: a text document holds at most ${DOCUMENT_MAX_CHARS} characters`,
      );
  } else {
    file = {
      name,
      contentType: check.kind.contentType,
      size: input.bytes.byteLength,
      sha256: createHash('sha256').update(input.bytes).digest('hex'),
    };
  }
  const dot = name.lastIndexOf('.');
  const title = (input.title ?? (dot > 0 ? name.slice(0, dot) : name)).trim().slice(0, 200) || 'Document';
  const id = randomUUID();
  const slug = o.fixedPaths
    ? documentSlug(title)
    : await uniqueSlug(tx, o.orgId, input.projectId ?? null, title);
  const scope = input.projectId ? projectScope(o.orgId, input.projectId) : orgScope(o.orgId);
  const actor = o.actor;
  if (file)
    await exec(
      tx,
      'INSERT INTO document_file_data (document_id, version, sha256, data) VALUES ($1,1,$2,$3)',
      [id, file.sha256, input.bytes],
    );
  const status = (from: DocumentStatus, to: DocumentStatus): AppendInput => ({
    streamId: streamId.document(id),
    event: {
      type: 'DocumentStatusChanged',
      payload: { docId: id, from, to, version: 1, by: o.createdBy, note: o.note },
    },
    actor,
    scope,
  });
  await ctx.store.append(
    [
      {
        streamId: streamId.document(id),
        event: {
          type: 'DocumentCreated',
          payload: {
            docId: id,
            orgId: o.orgId,
            ...(input.projectId ? { projectId: input.projectId } : {}),
            kind: input.kind,
            title,
            slug,
            createdBy: o.createdBy,
            sourceThreadIds: [],
            ...(tags.length ? { tags } : {}),
            ...(file ? { file } : {}),
            ...(o.origin ? { origin: o.origin } : {}),
            ...(o.filedBy ? { filedBy: o.filedBy } : {}),
            ...(o.card ? { card: o.card } : {}),
            ...(o.approval ? { approval: o.approval } : {}),
            ...(o.origin ? { filedSha256: createHash('sha256').update(input.bytes).digest('hex') } : {}),
            ...(o.fixedPaths ? { fixedPaths: o.fixedPaths } : {}),
          },
        },
        actor,
        scope,
      },
      versionEvent(id, 1, content, o.savedBy, scope, actor),
      status('draft', 'in_review'),
      ...(o.target === 'approved' ? [status('in_review', 'approved')] : []),
      ...(o.extra?.(id) ?? []),
    ],
    { tx },
  );
  return id;
}

/**
 * An uploaded file becomes a finished document: created, reviewed and approved in one step by the Owner or Admin who
 * uploads it, then published to the vault. Text files (md, markdown, txt) become the text of version 1; every other
 * allowed type is kept as a file (bytes in `document_file_data`). Every refusal happens before anything is stored, and
 * the vault commands are queued only after the transaction commits.
 */
export async function uploadDocument(
  ctx: Ctx,
  who: Who,
  input: UploadDocumentInput,
): Promise<DocumentWithContentDto> {
  assertManager(who);
  const docId = await withAppendTx(ctx.pool, async (tx) => {
    if (input.projectId) {
      const p = await loadVisibleProject(tx, who.userId, input.projectId);
      if (p.org_id !== who.orgId) throw notFound('project not found');
    }
    return storeDocumentIn(ctx, tx, input, {
      orgId: who.orgId,
      createdBy: who.userId,
      actor: userActor(who.userId),
      savedBy: { kind: 'user', id: who.userId },
      target: 'approved',
      note: 'uploaded',
    });
  });
  await publishDocument(ctx, docId).catch((err) => ctx.log.warn({ err, docId }, 'document publish failed'));
  return getDocument(ctx, who, docId);
}

/** The original file of an uploaded document, for a member who can see the document. */
export async function readDocumentFile(
  ctx: Ctx,
  who: Who,
  docId: string,
): Promise<{ name: string; contentType: string; data: Buffer }> {
  const d = await loadDocument(ctx.pool, who, docId);
  return fileOf(ctx.pool, d);
}

/** The file a document holds at `version` (default: now): the newest bytes saved at or before that version. */
async function fileOf(
  db: Queryable,
  d: Row,
  version?: number,
  sha256?: string,
): Promise<{ name: string; contentType: string; data: Buffer }> {
  const f = d.file_name
    ? await one(
        db,
        `SELECT data FROM document_file_data WHERE document_id=$1 AND version <= $2 AND ($3::text IS NULL OR sha256=$3)
          ORDER BY version DESC LIMIT 1`,
        [d.id, version ?? d.current_version, sha256 ?? null],
      )
    : null;
  if (!f) throw notFound('this document has no file');
  return { name: d.file_name, contentType: d.file_content_type, data: f.data };
}

/** The file of one version of a document, for a member who can see the document. */
export async function readDocumentVersionFile(
  ctx: Ctx,
  who: Who,
  docId: string,
  version: number,
): Promise<{ name: string; contentType: string; data: Buffer }> {
  const d = await loadDocument(ctx.pool, who, docId);
  if (!d.file_name) throw notFound('this document has no file');
  const v = await one(ctx.pool, 'SELECT 1 AS x FROM document_versions WHERE document_id=$1 AND version=$2', [
    docId,
    version,
  ]);
  if (!v) throw notFound('version not found');
  return fileOf(ctx.pool, d, version);
}

/**
 * The bytes for a runner that was told to write them to a vault: only while a `vault.write_file` command for this
 * document is waiting on this workstation.
 */
export async function readDocumentFileForRunner(
  ctx: Ctx,
  workstationId: string,
  docId: string,
): Promise<Buffer> {
  const queued = await one(
    ctx.pool,
    `SELECT payload->>'sha256' AS sha256 FROM runner_commands
      WHERE workstation_id=$1 AND type='vault.write_file' AND payload->>'documentId'=$2
        AND status IN ('pending','sent') ORDER BY created_at ASC LIMIT 1`,
    [workstationId, docId],
  );
  if (!queued) throw notFound('file not found');
  const d = await one(ctx.pool, 'SELECT * FROM documents WHERE id=$1', [docId]);
  if (!d) throw notFound('file not found');
  // the bytes the queued command names (a replace may have followed it), else the current ones
  const named = queued.sha256 ? await fileBySha(ctx.pool, d, String(queued.sha256)) : null;
  return (named ?? (await fileOf(ctx.pool, d))).data;
}

async function fileBySha(db: Queryable, d: Row, sha256: string) {
  return fileOf(db, d, 2_147_483_647, sha256).catch(() => null);
}

export async function getDocument(ctx: Ctx, who: Who, docId: string): Promise<DocumentWithContentDto> {
  return dtoWithContent(ctx.pool, await loadDocument(ctx.pool, who, docId));
}

export async function getDocumentVersion(
  ctx: Ctx,
  who: Who,
  docId: string,
  version: number,
): Promise<DocumentVersionDto> {
  await loadDocument(ctx.pool, who, docId);
  const v = await one(ctx.pool, 'SELECT * FROM document_versions WHERE document_id=$1 AND version=$2', [
    docId,
    version,
  ]);
  if (!v) throw notFound('version not found');
  return {
    id: v.id,
    documentId: v.document_id,
    version: v.version,
    content: v.content,
    note: v.note ?? null,
    savedBy: { kind: v.saved_by_kind, id: v.saved_by_id ?? null },
    createdAt: iso(v.created_at) as string,
  };
}

export async function saveDocumentVersion(
  ctx: Ctx,
  who: Who,
  docId: string,
  req: SaveDocumentVersionRequest,
): Promise<DocumentWithContentDto> {
  assertManager(who);
  return withAppendTx(ctx.pool, async (tx) => {
    const d = await loadDocument(tx, who, docId, true);
    assertNotHeld(d);
    if (!documentIsEditable(d.status))
      throw conflict(
        'document_locked',
        `a ${String(d.status).replace('_', ' ')} document cannot be edited: reopen it first`,
      );
    if (req.baseVersion !== undefined && req.baseVersion !== d.current_version)
      throw conflict(
        'version_conflict',
        `the document is at version ${d.current_version}, not ${req.baseVersion}`,
        {
          currentVersion: d.current_version,
        },
      );
    if (req.sourceThreadIds) await assertThreads(tx, who, req.sourceThreadIds);
    const cur = await one(tx, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
      docId,
      d.current_version,
    ]);
    const sameTitle = !req.title || req.title === d.title;
    if (cur && cur.content === req.content && sameTitle && !req.sourceThreadIds) return dtoWithContent(tx, d);
    await ctx.store.append(
      [
        versionEvent(
          docId,
          d.current_version + 1,
          req.content,
          { kind: 'user', id: who.userId },
          scopeOf(d as never),
          userActor(who.userId),
          {
            title: sameTitle ? undefined : req.title,
            note: req.note,
            sourceThreadIds: req.sourceThreadIds,
          },
        ),
      ],
      { tx },
    );
    return dtoWithContent(tx, (await one(tx, 'SELECT * FROM documents WHERE id=$1', [docId])) as Row);
  });
}

export async function changeDocumentStatus(
  ctx: Ctx,
  who: Who,
  docId: string,
  req: ChangeDocumentStatusRequest,
): Promise<DocumentWithContentDto> {
  assertManager(who);
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const d = await loadDocument(tx, who, docId, true);
    const from = d.status as DocumentStatus;
    if (from === req.status) return dtoWithContent(tx, d);
    assertNotHeld(d);
    if (!canTransitionDocument(from, req.status))
      throw conflict(
        'invalid_transition',
        `a ${from.replace('_', ' ')} document cannot become ${req.status.replace('_', ' ')}`,
      );
    if (req.status === 'approved') {
      const cur = await one(tx, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
        docId,
        d.current_version,
      ]);
      if (!d.file_name && !cur?.content?.trim())
        throw conflict('document_empty', 'an empty document cannot be approved');
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.document(docId),
          event: {
            type: 'DocumentStatusChanged',
            payload: {
              docId,
              from,
              to: req.status,
              version: d.current_version,
              by: who.userId,
              ...(req.note ? { note: req.note } : {}),
            },
          },
          actor: userActor(who.userId),
          scope: scopeOf(d as never),
        },
      ],
      { tx },
    );
    return dtoWithContent(tx, (await one(tx, 'SELECT * FROM documents WHERE id=$1', [docId])) as Row);
  });
  if (req.status === 'approved') {
    // The approval stands whether or not the vault copy could be queued: it is retried (`publishPendingDocuments`).
    await publishDocument(ctx, docId).catch((err) => ctx.log.warn({ err, docId }, 'document publish failed'));
    return getDocument(ctx, who, docId);
  }
  return out;
}

/** A filed document is decided by approve or reject only; a rejected one stays rejected. */
function assertNotHeld(d: Row): void {
  if (d.approval === 'awaiting')
    throw conflict('awaiting_approval', 'this document is waiting for approval: approve or reject it');
  if (d.approval === 'rejected')
    throw conflict('document_rejected', 'this document was rejected: it can no longer be changed');
}

/**
 * Approves (then publishes through `publishDocument`) or rejects (archives, writes nothing) a document that waits for
 * approval. Only an Owner or Admin: no agent reaches these routes, so an agent never approves its own document.
 */
export async function decideDocumentApproval(
  ctx: Ctx,
  who: Who,
  docId: string,
  decision: 'approved' | 'rejected',
  text?: string,
  /** Ada under policy decide (`who` is then the owner she acts for): the agent decides, the CEO action names it. */
  as?: { by: { kind: 'agent'; id: string }; ceoActionId: string; extra?: AppendInput[] },
): Promise<DocumentWithContentDto> {
  assertManager(who);
  await withAppendTx(ctx.pool, async (tx) => {
    const d = await loadDocument(tx, who, docId, true);
    if (d.approval !== 'awaiting')
      throw conflict('not_awaiting', 'this document is not waiting for approval');
    if (d.status !== 'in_review') throw conflict('invalid_transition', 'this document is not in review');
    if (as && (d.origin !== 'agent' || d.owner_decides))
      throw conflict('owner_decides', 'only the owner decides this document');
    const scope = scopeOf(d as never);
    const actor = as ? { kind: 'agent' as const, id: as.by.id } : userActor(who.userId);
    const note = text?.trim().slice(0, 500) || undefined;
    await ctx.store.append(
      [
        {
          streamId: streamId.document(docId),
          event: {
            type: 'DocumentApprovalDecided',
            payload: {
              docId,
              decision,
              by: as ? as.by : { kind: 'user', id: who.userId },
              ...(decision === 'rejected' && note ? { reason: note } : {}),
              ...(as ? { ceoActionId: as.ceoActionId } : {}),
            },
          },
          actor,
          scope,
        },
        {
          streamId: streamId.document(docId),
          event: {
            type: 'DocumentStatusChanged',
            payload: {
              docId,
              from: 'in_review',
              to: decision === 'approved' ? 'approved' : 'archived',
              version: d.current_version,
              by: as ? null : who.userId,
              ...(note ? { note } : {}),
            },
          },
          actor,
          scope,
        },
        ...(as?.extra ?? []),
      ],
      { tx },
    );
  });
  if (decision === 'approved')
    await publishDocument(ctx, docId).catch((err) => ctx.log.warn({ err, docId }, 'document publish failed'));
  return getDocument(ctx, who, docId);
}

export type PublishResult =
  | { queued: true; path: string; workstationId: string }
  | { queued: false; reason: 'not_pending' | 'no_vault' | 'no_workstation' };

/**
 * Hands the approved version to a workstation as a durable `vault.write` command (the pattern of the decision files):
 * `<project folder>/docs/<slug>.md` in the project's vault (else the organization vault), or `org/docs/<slug>.md` for an
 * organization document. With no vault or no workstation the document stays `pending` and is retried.
 */
export async function publishDocument(
  ctx: Ctx,
  docId: string,
  o: {
    /** The workstation that should write it (the maintenance permission writes on the computer that asked). */
    preferWorkstationId?: string;
  } = {},
): Promise<PublishResult> {
  const d = await one(ctx.pool, 'SELECT * FROM documents WHERE id=$1', [docId]);
  if (
    !d ||
    // A document filed by a shift reaches the vault only once a person approved it.
    !documentMayPublish(d.approval) ||
    d.publish_state !== 'pending' ||
    !['approved', 'handed_off'].includes(d.status) ||
    !d.publish_version
  )
    return { queued: false, reason: 'not_pending' };
  let folder: string | null = null;
  let vaultId: string | undefined;
  if (d.project_id) {
    const p = await one(ctx.pool, 'SELECT key, vault_folder, vault_dir FROM projects WHERE id=$1', [
      d.project_id,
    ]);
    if (p) folder = projectVaultFolder({ key: p.key, vaultFolder: p.vault_folder, vaultDir: p.vault_dir });
    vaultId = (await one(ctx.pool, 'SELECT id FROM vaults WHERE project_id=$1', [d.project_id]))?.id;
  }
  vaultId ??= (
    await one(ctx.pool, `SELECT id FROM vaults WHERE org_id=$1 AND kind='org' AND project_id IS NULL`, [
      d.org_id,
    ])
  )?.id;
  if (!vaultId) return { queued: false, reason: 'no_vault' };
  const v = await one(ctx.pool, 'SELECT content FROM document_versions WHERE document_id=$1 AND version=$2', [
    docId,
    d.publish_version,
  ]);
  if (!v) return { queued: false, reason: 'not_pending' };
  const ext = d.file_name ? attachmentExtension(d.file_name) : null;
  const paths = documentPaths(
    { slug: d.slug, ext, vaultPathFixed: d.vault_path_fixed, fileVaultPathFixed: d.file_vault_path_fixed },
    folder,
  );
  const path = paths.path;
  // An uploaded file goes first (same workstation, FIFO), then the sidecar that points at it.
  const target = await vaultWriteTarget(ctx.pool, vaultId, o.preferWorkstationId);
  if ('reason' in target) return { queued: false, reason: 'no_workstation' };
  let file: { path: string; name: string } | undefined;
  if (d.file_name && paths.filePath && paths.fileRel) {
    file = { path: paths.fileRel, name: d.file_name };
    await enqueueVaultFileWrite(
      ctx.pool,
      vaultId,
      {
        path: paths.filePath,
        documentId: d.id,
        sha256: d.file_sha256,
        size: Number(d.file_size),
        commitMessage: `docs: file ${d.title.replace(/\s+/g, ' ').slice(0, 60)}`,
      },
      target,
    );
  }
  const r = await enqueueVaultWrite(
    ctx,
    ctx.pool,
    vaultId,
    {
      path,
      mode: 'replace',
      content: renderDocumentFile({
        id: d.id,
        title: d.title,
        kind: d.kind,
        version: d.publish_version,
        status: 'approved',
        content: v.content,
        approvedAt: iso(d.updated_at) as string,
        sourceThreadIds: d.source_thread_ids ?? [],
        tags: d.tags ?? [],
        file,
        filedBy: d.filed_by_agent_name
          ? `${d.filed_by_agent_name}${d.card_ref ? ` (${d.card_ref})` : ''}`
          : undefined,
        card: d.card_ref ?? undefined,
        approvedBy:
          d.approval === 'approved' && d.approval_by_id
            ? ((await one(ctx.pool, `SELECT ${APPROVER_NAME_SQL} FROM documents d WHERE d.id=$1`, [d.id]))
                ?.approval_by_name ?? undefined)
            : undefined,
      }),
      commitMessage: `docs: ${d.kind} ${d.title.replace(/\s+/g, ' ').slice(0, 60)} v${d.publish_version}`,
    },
    target,
  );
  if (!r.queued || !r.workstationId || !r.commandId) return { queued: false, reason: 'no_workstation' };
  await ctx.store.append([
    {
      streamId: streamId.document(docId),
      event: {
        type: 'DocumentPublishQueued',
        payload: {
          docId,
          version: d.publish_version,
          vaultId,
          vaultPath: path,
          workstationId: r.workstationId,
          commandId: r.commandId,
        },
      },
      actor: { kind: 'system', id: null },
      scope: scopeOf(d as never),
    },
  ]);
  await ctx.services.gateway.deliverPending(r.workstationId);
  return { queued: true, path, workstationId: r.workstationId };
}

/** Whether the workstation that would remove a document's vault copy can (`vault.remove`), or none is chosen yet. */
export async function vaultRemovalPossible(db: Queryable, d: Row): Promise<boolean> {
  const vaultId = await documentVaultId(db, d);
  if (!vaultId) return true;
  const target = await vaultWriteTarget(db, vaultId);
  if ('reason' in target) return true;
  const caps = await one(db, 'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1', [
    target.workstationId,
  ]);
  return ((caps?.capabilities as string[] | undefined) ?? []).includes(VAULT_REMOVE_CAPABILITY);
}

async function documentVaultId(db: Queryable, d: Row): Promise<string | undefined> {
  if (d.vault_id) return d.vault_id as string;
  if (d.project_id) {
    const v = await one(db, 'SELECT id FROM vaults WHERE project_id=$1', [d.project_id]);
    if (v) return v.id as string;
  }
  return (
    await one(db, `SELECT id FROM vaults WHERE org_id=$1 AND kind='org' AND project_id IS NULL`, [d.org_id])
  )?.id;
}

/**
 * Takes a withdrawn document (the owner undid Ada's approval) out of the vault: a `vault.remove` of the same paths
 * `publishDocument` wrote. With no workstation it stays `pending` and `publishPendingDocuments` retries it.
 */
export async function unpublishDocument(ctx: Ctx, docId: string): Promise<boolean> {
  const d = await one(ctx.pool, 'SELECT * FROM documents WHERE id=$1', [docId]);
  if (!d || d.vault_remove_state !== 'pending') return false;
  // Approved again since the undo: its publish rewrites the same paths, a late removal would delete the new copy.
  if (d.status === 'approved' || d.status === 'handed_off' || d.approval === 'approved') return false;
  const vaultId = await documentVaultId(ctx.pool, d);
  if (!vaultId) return false;
  let folder: string | null = null;
  if (d.project_id) {
    const p = await one(ctx.pool, 'SELECT key, vault_folder, vault_dir FROM projects WHERE id=$1', [
      d.project_id,
    ]);
    if (p) folder = projectVaultFolder({ key: p.key, vaultFolder: p.vault_folder, vaultDir: p.vault_dir });
  }
  const ext = d.file_name ? attachmentExtension(d.file_name) : null;
  const paths = documentPaths(
    { slug: d.slug, ext, vaultPathFixed: d.vault_path_fixed, fileVaultPathFixed: d.file_vault_path_fixed },
    folder,
  );
  const remove = [paths.path, ...(d.file_name && paths.filePath ? [paths.filePath] : [])];
  const target = await vaultWriteTarget(ctx.pool, vaultId);
  if ('reason' in target) return false;
  const commandId = await enqueueVaultRemove(
    ctx.pool,
    vaultId,
    { paths: remove, commitMessage: `docs: withdraw ${d.title.replace(/\s+/g, ' ').slice(0, 60)}` },
    target,
  );
  await ctx.store.append([
    {
      streamId: streamId.document(docId),
      event: {
        type: 'DocumentVaultRemovalQueued',
        payload: { docId, paths: remove, vaultId, workstationId: target.workstationId, commandId },
      },
      actor: { kind: 'system', id: null },
      scope: scopeOf(d as never),
    },
  ]);
  await ctx.services.gateway.deliverPending(target.workstationId);
  return true;
}

/** Retries the vault copy of every approved document that is still waiting for a vault or a workstation. */
export async function publishPendingDocuments(ctx: Ctx): Promise<number> {
  const withdrawn = await rows(
    ctx.pool,
    `SELECT id FROM documents WHERE vault_remove_state='pending' ORDER BY updated_at LIMIT 50`,
  );
  for (const d of withdrawn)
    await unpublishDocument(ctx, d.id).catch((err) =>
      ctx.log.warn({ err, docId: d.id }, 'document vault removal retry failed'),
    );
  const pending = await rows(
    ctx.pool,
    `SELECT id FROM documents WHERE publish_state='pending' AND status IN ('approved','handed_off')
        AND (approval IS NULL OR approval = 'approved') ORDER BY updated_at LIMIT 50`,
  );
  let n = 0;
  for (const d of pending) {
    const r = await publishDocument(ctx, d.id).catch((err) => {
      ctx.log.warn({ err, docId: d.id }, 'document publish retry failed');
      return undefined;
    });
    if (r?.queued) n++;
  }
  return n;
}
