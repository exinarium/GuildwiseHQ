import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  checkAttachment,
  documentSecretLabels,
  type IpcRpcResponse,
  MAX_ATTACHMENT_BYTES,
  safeAttachmentName,
} from '@aom/shared';
import type { ServerHttp } from '../attachments/index.ts';
import { confine } from '../fs-safe.ts';

/** What `aom doc file` sends: the file, the title, the tags and an optional card. */
export interface DocFileRequest {
  path: string;
  title: string;
  tags: string[];
  card?: string | undefined;
}

/** Reads `aom doc file` arguments from an rpc's params; a usage error is a thrown message. */
export function docFileRequest(params: Record<string, unknown>): DocFileRequest {
  const path = typeof params.path === 'string' ? params.path.trim() : '';
  const title = typeof params.title === 'string' ? params.title.trim() : '';
  if (!path || !title)
    throw new Error('usage: aom doc file --file <path> --title "<title>" [--tags a,b] [--card <REF>]');
  const tags = Array.isArray(params.tags)
    ? params.tags.filter((t): t is string => typeof t === 'string')
    : [];
  const card = typeof params.card === 'string' && params.card.trim() ? params.card.trim() : undefined;
  return { path, title, tags, card };
}

/**
 * Reads a file to be filed from one of `roots` and checks it like an owner upload (type, size, content) and for secrets
 * (refused, never redacted: the bytes stay as they are). Every refusal is a thrown message; nothing is sent.
 */
export function readFiledFile(
  path: string,
  roots: string[],
  title: string,
  tags: string[],
): { name: string; bytes: Buffer } {
  let abs: string | undefined;
  for (const root of roots) {
    try {
      abs = confine(root, resolve(root, path));
      break;
    } catch {
      // not under this root
    }
  }
  if (!abs)
    throw new Error(
      roots.length === 1
        ? `${path} is outside your working directory (${roots[0]}): only files there can be filed`
        : `${path} is outside your working folders (${roots.join(', ')}): only files there can be filed`,
    );
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`${path} is not a file`);
  const size = statSync(abs).size;
  const name = safeAttachmentName(basename(abs));
  if (size > MAX_ATTACHMENT_BYTES)
    throw new Error(`${name} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB: nothing was stored`);
  const bytes = readFileSync(abs);
  const check = checkAttachment(name, bytes);
  if (!check.ok) throw new Error(`${name}: ${check.reason} (nothing was stored)`);
  const labels = documentSecretLabels(name, bytes, [title, ...tags]);
  if (labels.length)
    throw new Error(
      `${name} seems to contain ${labels.join(', ')}: remove it and file again (nothing was stored)`,
    );
  return { name, bytes };
}

/**
 * `aom doc file`: the runner reads a file from the shift's working directory, checks it like an owner upload (type, size,
 * content) and for secrets like an architect's report (refused, never redacted: the bytes stay as they are), asks the
 * server for an upload ticket and sends the bytes. The document then waits for the owner's approval.
 */
export async function fileDocumentFromAgent(opts: {
  req: DocFileRequest;
  /** The shift's working directory (its worktree, else its scratch directory). */
  workDir: string;
  rpc: (method: string, params: Record<string, unknown>) => Promise<IpcRpcResponse>;
  http: Pick<ServerHttp, 'uploadDocument'>;
}): Promise<string> {
  const { req, workDir } = opts;
  const { name, bytes } = readFiledFile(req.path, [workDir], req.title, req.tags);
  const begin = await opts.rpc('doc.file.begin', {
    name,
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    title: req.title,
    tags: req.tags,
    ...(req.card ? { card: req.card } : {}),
  });
  if (!begin.ok) throw new Error(begin.error ?? 'the server refused the document');
  const t = begin.result as { uploadId: string };
  const r = (await opts.http.uploadDocument(t.uploadId, bytes)) as {
    id: string;
    title: string;
    state: string;
    url: string;
    cardRef: string;
    existing?: boolean;
  };
  const state = r.state === 'awaiting' ? 'awaiting approval' : r.state;
  return r.existing
    ? `Already filed as document ${r.id} (${state}), linked to ${r.cardRef}: ${r.url}`
    : `Filed "${r.title}" as document ${r.id} (${state}), linked to ${r.cardRef}: ${r.url}`;
}

/** `aom ceo act file-doc`: what the CLI sends (`ceo.file_doc`). */
export interface CeoFileDocRequest extends DocFileRequest {
  project?: string | undefined;
  reason: string;
  confidence: number;
  key?: string | undefined;
  dryRun?: boolean | undefined;
}

export function ceoFileDocRequest(params: Record<string, unknown>): CeoFileDocRequest {
  const base = docFileRequest(params);
  const project =
    typeof params.project === 'string' && params.project.trim() ? params.project.trim() : undefined;
  if (!base.card && !project)
    throw new Error('name the card (--card REF) or the project (--project KEY) the document belongs to');
  return {
    ...base,
    project,
    reason: typeof params.reason === 'string' ? params.reason : '',
    confidence: typeof params.confidence === 'number' ? params.confidence : Number(params.confidence ?? 0),
    key: typeof params.key === 'string' ? params.key : undefined,
    dryRun: params.dryRun === true,
  };
}

/**
 * Ada files a document (`aom ceo act file-doc`): the file is read and checked here like a shift's, the server stages its
 * bytes on an upload ticket, then the normal `act file-doc` runs (her policy decides whether it is filed or recommended).
 * Returns the act result, as `aom ceo act` prints it.
 */
export async function ceoFileDocument(opts: {
  req: CeoFileDocRequest;
  /** Her chat's or shift's own folders (scratch, attachments). */
  roots: string[];
  /** The `ceo` rpc of this session. */
  ceo: (params: Record<string, unknown>) => Promise<IpcRpcResponse>;
  http: Pick<ServerHttp, 'uploadDocument'>;
}): Promise<unknown> {
  const { req } = opts;
  const { name, bytes } = readFiledFile(req.path, opts.roots, req.title, req.tags);
  const target = {
    ...(req.card ? { card: req.card } : {}),
    ...(req.project ? { project: req.project } : {}),
  };
  const begin = await opts.ceo({
    op: 'file_doc_begin',
    name,
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    title: req.title,
    tags: req.tags,
    ...target,
  });
  if (!begin.ok) throw new Error(begin.error ?? 'the server refused the document');
  const { uploadId } = begin.result as { uploadId: string };
  const staged = (await opts.http.uploadDocument(uploadId, bytes)) as { staged?: string };
  if (!staged.staged) throw new Error('the server did not stage the file');
  const act = await opts.ceo({
    op: 'act',
    action: 'file-doc',
    params: { staged: staged.staged, title: req.title, tags: req.tags, ...target },
    reason: req.reason,
    confidence: req.confidence,
    ...(req.key ? { key: req.key } : {}),
    dryRun: req.dryRun === true,
  });
  if (!act.ok) throw new Error(act.error ?? 'the server refused the action');
  return act.result;
}
