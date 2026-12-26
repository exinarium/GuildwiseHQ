import { z } from 'zod';
import { ATTACHMENT_KINDS, attachmentExtension } from '../attachments/index.ts';
import { scanReportForSecrets } from '../investigation/index.ts';

/**
 * Documents (docs/design/discovery-boardroom-registry.md): briefs, PRDs, minutes and session logs held on the server
 * while they are drafted, published to the organization or project vault as markdown once approved.
 */
export const DOCUMENT_KINDS = [
  'brief',
  'prd',
  'minutes',
  'session_log',
  'file',
  'template',
  'sample',
] as const;
export const DocumentKindSchema = z.enum(DOCUMENT_KINDS);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const DOCUMENT_STATUSES = ['draft', 'in_review', 'approved', 'handed_off', 'archived'] as const;
export const DocumentStatusSchema = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof DocumentStatusSchema>;

/** Allowed status changes. Approved documents are read-only until reopened (`approved -> draft`). */
export const DOCUMENT_TRANSITIONS: Readonly<Record<DocumentStatus, readonly DocumentStatus[]>> = {
  draft: ['in_review', 'archived'],
  in_review: ['draft', 'approved', 'archived'],
  approved: ['draft', 'handed_off', 'archived'],
  handed_off: ['archived'],
  archived: ['draft'],
};

export const canTransitionDocument = (from: DocumentStatus, to: DocumentStatus): boolean =>
  DOCUMENT_TRANSITIONS[from].includes(to);

/** Versions can be saved only while the document is being drafted or reviewed. */
export const documentIsEditable = (s: DocumentStatus): boolean => s === 'draft' || s === 'in_review';

/** Where the vault copy is: not yet asked (`none`), waiting for a vault or a workstation (`pending`), command queued (`queued`). */
export const DOCUMENT_PUBLISH_STATES = ['none', 'pending', 'queued'] as const;
export const DocumentPublishStateSchema = z.enum(DOCUMENT_PUBLISH_STATES);
export type DocumentPublishState = z.infer<typeof DocumentPublishStateSchema>;

export const DOCUMENT_MAX_CHARS = 400_000;

export const DOCUMENT_MAX_TAGS = 20;
export const DOCUMENT_TAG_MAX = 40;

/**
 * A tag as stored and compared: Unicode-normalized, trimmed, lowercase, inner whitespace as `-`, only letters, digits
 * and `-_.` kept, at most 40 characters. Empty when nothing is left.
 */
export function normalizeDocumentTag(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}\-_.]/gu, '')
    .slice(0, DOCUMENT_TAG_MAX);
}

/** Normalizes a list of tags: empty ones dropped, duplicates removed (first order kept). */
export function normalizeDocumentTags(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const t = normalizeDocumentTag(raw);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** A comma-separated list (a query string value) as normalized tags. */
export const parseDocumentTagList = (csv: string | undefined): string[] =>
  csv ? normalizeDocumentTags(csv.split(',')) : [];

/** Uploads of these types become authored (text) documents; every other allowed type is kept as a file. */
export const DOCUMENT_TEXT_UPLOAD_EXTENSIONS: readonly string[] = ['md', 'markdown', 'txt'];

/** A file-name slug: lowercase ASCII words joined by hyphens, at most 60 characters; `document` when nothing is left. */
export function documentSlug(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || 'document';
}

/**
 * The vault path of a document: `<project folder>/docs/<slug>.md` (the folder is `projectVaultFolder`, `projects/<name>`),
 * or `org/docs/<slug>.md` for an organization document.
 */
export function documentVaultPath(slug: string, projectFolder?: string | null): string {
  return projectFolder ? `${projectFolder.replace(/\/+$/, '')}/docs/${slug}.md` : `org/docs/${slug}.md`;
}

/** The vault path of the original file of an uploaded document: `<folder>/docs/files/<slug>.<ext>`. */
export function documentFileVaultPath(slug: string, ext: string, projectFolder?: string | null): string {
  return projectFolder
    ? `${projectFolder.replace(/\/+$/, '')}/docs/files/${slug}.${ext}`
    : `org/docs/files/${slug}.${ext}`;
}

/** A document filed by a shift waits for a person's approval (`awaiting`) before it is written to the vault. */
export const DOCUMENT_APPROVAL_STATES = ['awaiting', 'approved', 'rejected'] as const;
export const DocumentApprovalSchema = z.enum(DOCUMENT_APPROVAL_STATES);
export type DocumentApproval = z.infer<typeof DocumentApprovalSchema>;

/** Whether the vault may get a copy: no approval step, or approved. */
export const documentMayPublish = (approval: DocumentApproval | null | undefined): boolean =>
  approval == null || approval === 'approved';

/**
 * The vault paths of a document: the Markdown (or the sidecar stub of a file), the original file, and the file's path
 * relative to the Markdown (the sidecar's `file:` line). A document adopted from the vault keeps the paths it was found at.
 */
export function documentPaths(
  d: {
    slug: string;
    ext?: string | null | undefined;
    vaultPathFixed?: string | null | undefined;
    fileVaultPathFixed?: string | null | undefined;
  },
  projectFolder?: string | null,
): { path: string; filePath: string | null; fileRel: string | null } {
  const path = d.vaultPathFixed ?? documentVaultPath(d.slug, projectFolder);
  if (!d.ext) return { path, filePath: null, fileRel: null };
  const filePath = d.fileVaultPathFixed ?? documentFileVaultPath(d.slug, d.ext, projectFolder);
  return { path, filePath, fileRel: relativeVaultPath(path, filePath) };
}

/** `to` relative to the folder of `from` (both vault paths with `/`). */
export function relativeVaultPath(from: string, to: string): string {
  const a = from.split('/').slice(0, -1);
  const b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
}

/** The text without a leading front matter block (`---` ... `---`); the text as it is when it has none. */
export function stripFrontMatter(text: string): string {
  const m = /^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  return m ? text.slice(m[0].length).replace(/^(\r?\n)+/, '') : text;
}

/** The markdown file written to the vault: a short frontmatter block (for traceability) and the content. */
export function renderDocumentFile(d: {
  id: string;
  title: string;
  kind: DocumentKind;
  version: number;
  status: DocumentStatus;
  content: string;
  approvedAt?: string;
  sourceThreadIds?: readonly string[];
  /** Written only when there are any. */
  tags?: readonly string[] | undefined;
  /** An uploaded file document: where its original sits (relative to the sidecar) and its name. */
  file?: { path: string; name: string } | undefined;
  /** Provenance lines, written only when set (a filed or adopted document). */
  filedBy?: string | undefined;
  card?: string | undefined;
  approvedBy?: string | undefined;
}): string {
  const head = [
    '---',
    `title: ${JSON.stringify(d.title)}`,
    `kind: ${d.kind}`,
    `status: ${d.status}`,
    `version: ${d.version}`,
    `document_id: ${d.id}`,
    ...(d.approvedAt ? [`approved_at: ${d.approvedAt}`] : []),
    ...(d.sourceThreadIds?.length ? [`sessions: [${d.sourceThreadIds.join(', ')}]`] : []),
    ...(d.tags?.length ? [`tags: [${d.tags.map((t) => JSON.stringify(t)).join(', ')}]`] : []),
    ...(d.file ? [`file: ${JSON.stringify(d.file.path)}`, `file_name: ${JSON.stringify(d.file.name)}`] : []),
    ...(d.filedBy ? [`filed_by: ${JSON.stringify(d.filedBy)}`] : []),
    ...(d.card ? [`card: ${JSON.stringify(d.card)}`] : []),
    ...(d.approvedBy ? [`approved_by: ${JSON.stringify(d.approvedBy)}`] : []),
    '---',
    '',
  ].join('\n');
  return `${head}${d.content.replace(/\s+$/, '')}\n`;
}

// ------------------------------------------------------------------------------------------------- API

export const CreateDocumentRequestSchema = z.object({
  kind: DocumentKindSchema,
  title: z.string().min(1).max(200),
  /** Absent: an organization document. */
  projectId: z.uuid().optional(),
  content: z.string().max(DOCUMENT_MAX_CHARS).default(''),
  sourceThreadIds: z.array(z.uuid()).max(20).default([]),
  tags: z.array(z.string().max(80)).max(DOCUMENT_MAX_TAGS).optional(),
});
export type CreateDocumentRequest = z.infer<typeof CreateDocumentRequestSchema>;

export const SaveDocumentVersionRequestSchema = z.object({
  content: z.string().max(DOCUMENT_MAX_CHARS),
  title: z.string().min(1).max(200).optional(),
  note: z.string().max(500).optional(),
  /** The version the editor started from. A different current version is a 409 `version_conflict`. */
  baseVersion: z.number().int().min(1).optional(),
  sourceThreadIds: z.array(z.uuid()).max(20).optional(),
});
export type SaveDocumentVersionRequest = z.infer<typeof SaveDocumentVersionRequestSchema>;

export const ChangeDocumentStatusRequestSchema = z.object({
  status: DocumentStatusSchema,
  note: z.string().max(500).optional(),
});
export type ChangeDocumentStatusRequest = z.infer<typeof ChangeDocumentStatusRequestSchema>;

export const SetDocumentTagsRequestSchema = z.object({
  tags: z.array(z.string().max(80)).max(DOCUMENT_MAX_TAGS),
});
export type SetDocumentTagsRequest = z.infer<typeof SetDocumentTagsRequestSchema>;

/** `POST /api/documents/upload`: the file is the raw request body, the rest is in the query string. */
export const UploadDocumentQuerySchema = z.object({
  name: z.string().min(1).max(500),
  /** Absent: an organization document. */
  projectId: z.uuid().optional(),
  kind: DocumentKindSchema.default('file'),
  title: z.string().trim().min(1).max(200).optional(),
  /** Comma-separated. */
  tags: z.string().max(1000).optional(),
});
export type UploadDocumentQuery = z.infer<typeof UploadDocumentQuerySchema>;

export const ListDocumentsQuerySchema = z.object({
  projectId: z.uuid().optional(),
  kind: DocumentKindSchema.optional(),
  status: DocumentStatusSchema.optional(),
  /** `true`: only organization documents (no project). */
  orgOnly: z.enum(['true', 'false']).optional(),
  threadId: z.uuid().optional(),
  /** Text search: every word must be in the title, the file name or the current text. */
  q: z.string().trim().max(200).optional(),
  /** Comma-separated tags: the document must carry all of them. */
  tags: z.string().max(1000).optional(),
  /** Only documents in this approval state (filed by a shift). */
  approval: DocumentApprovalSchema.optional(),
});
export type ListDocumentsQuery = z.infer<typeof ListDocumentsQuerySchema>;

/** The original file of an uploaded document (the `file` kind, or any non-text upload). */
export const DocumentFileDtoSchema = z.object({
  name: z.string(),
  contentType: z.string(),
  size: z.number().int(),
  sha256: z.string(),
  image: z.boolean(),
});
export type DocumentFileDto = z.infer<typeof DocumentFileDtoSchema>;

export const DocumentTagCountDtoSchema = z.object({ tag: z.string(), count: z.number().int() });
export type DocumentTagCountDto = z.infer<typeof DocumentTagCountDtoSchema>;

export const DocumentDtoSchema = z.object({
  id: z.uuid(),
  orgId: z.uuid(),
  projectId: z.uuid().nullable(),
  kind: DocumentKindSchema,
  title: z.string(),
  slug: z.string(),
  status: DocumentStatusSchema,
  currentVersion: z.number().int(),
  approvedVersion: z.number().int().nullable(),
  sourceThreadIds: z.array(z.uuid()),
  publishState: DocumentPublishStateSchema,
  publishedVersion: z.number().int().nullable(),
  vaultPath: z.string().nullable(),
  createdBy: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** Present only when the document has tags (an untagged document's response is what it always was). */
  tags: z.array(z.string()).optional(),
  /** Present only for an uploaded file. */
  file: DocumentFileDtoSchema.optional(),
  /** The fields below are present only when set: an authored or uploaded document's response is what it always was. */
  origin: z.enum(['agent', 'adopted', 'maintenance']).optional(),
  filedBy: z
    .object({
      kind: z.literal('agent'),
      agentId: z.uuid(),
      name: z.string(),
      shiftId: z.uuid().nullable(),
      /** Filed by Ada: from her chat or a background shift. */
      via: z.enum(['ceo_chat', 'ceo_shift']).optional(),
    })
    .optional(),
  card: z.object({ id: z.uuid(), ref: z.string() }).optional(),
  approval: z
    .object({
      state: DocumentApprovalSchema,
      by: z.object({ kind: z.enum(['user', 'agent']), id: z.uuid(), name: z.string().nullable() }).optional(),
      at: z.iso.datetime().optional(),
      reason: z.string().optional(),
      /** Ada decided it under policy decide: the action the owner's Undo takes back. */
      ceoActionId: z.uuid().optional(),
    })
    .optional(),
  /** Ada's recommendation on a document waiting for approval (policy recommend). */
  ceoRecommendation: z
    .object({
      verdict: z.enum(['approve', 'reject']),
      why: z.string(),
      confidence: z.number(),
      agentName: z.string().nullable(),
      at: z.iso.datetime(),
    })
    .optional(),
  /** The owner took Ada's decision back: only the owner decides this document now. */
  ownerDecides: z.literal(true).optional(),
});
export type DocumentDto = z.infer<typeof DocumentDtoSchema>;

export const ApproveDocumentRequestSchema = z.object({ note: z.string().max(500).optional() });
export type ApproveDocumentRequest = z.infer<typeof ApproveDocumentRequestSchema>;

export const RejectDocumentRequestSchema = z.object({ reason: z.string().trim().min(1).max(500) });
export type RejectDocumentRequest = z.infer<typeof RejectDocumentRequestSchema>;

/** `doc.file.begin` (the runner asks for an upload ticket for `aom doc file`). */
export const DocFileParamsSchema = z.object({
  name: z.string().min(1).max(500),
  size: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  title: z.string().trim().min(1).max(200),
  tags: z.array(z.string().max(80)).max(DOCUMENT_MAX_TAGS).default([]),
  card: z.string().trim().min(1).max(40).optional(),
});
export type DocFileParams = z.infer<typeof DocFileParamsSchema>;

/** The answer to `PUT /api/runner/document-uploads/:id` for a filed document. */
export const DocFiledDtoSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  state: DocumentApprovalSchema,
  url: z.string(),
  cardRef: z.string(),
  existing: z.boolean().optional(),
  /** A document written under the maintenance permission: created, updated (new version), or the same file already there. */
  result: z.enum(['created', 'updated', 'unchanged']).optional(),
  /** A maintenance write: the version before an update, and the version the document holds now. */
  previousVersion: z.number().int().min(1).optional(),
  version: z.number().int().min(1).optional(),
});
export type DocFiledDto = z.infer<typeof DocFiledDtoSchema>;

/**
 * The text a secret check reads in a filed file: the UTF-8 text of an attachment type that is text, the printable
 * (latin1) bytes of any other. The bytes themselves are never changed. One rule for the runner and the server.
 */
export function documentSecretText(name: string, bytes: Uint8Array): string {
  if (ATTACHMENT_KINDS[attachmentExtension(name)]?.text) return new TextDecoder('utf-8').decode(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192)
    out += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
  return out;
}

/** The labels of what looks like a secret in a filed file (its text, see `documentSecretText`) and its title or tags. */
export function documentSecretLabels(
  name: string,
  bytes: Uint8Array,
  extra: readonly string[] = [],
): string[] {
  return [...new Set(scanReportForSecrets([documentSecretText(name, bytes), ...extra].join('\n')))];
}

export const DocumentVersionDtoSchema = z.object({
  id: z.uuid(),
  documentId: z.uuid(),
  version: z.number().int(),
  content: z.string(),
  note: z.string().nullable(),
  savedBy: z.object({ kind: z.enum(['user', 'agent', 'persona', 'system']), id: z.string().nullable() }),
  createdAt: z.iso.datetime(),
});
export type DocumentVersionDto = z.infer<typeof DocumentVersionDtoSchema>;

export const DocumentWithContentDtoSchema = DocumentDtoSchema.extend({
  /** The current version's content. */
  content: z.string(),
  versions: z.array(DocumentVersionDtoSchema.omit({ content: true })),
});
export type DocumentWithContentDto = z.infer<typeof DocumentWithContentDtoSchema>;
