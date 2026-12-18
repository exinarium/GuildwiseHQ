import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  ATTACHMENT_KINDS,
  checkAttachment,
  type IpcRpcResponse,
  MAX_ATTACHMENT_BYTES,
  safeAttachmentName,
  scanReportForSecrets,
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

/** The text a secret check reads: the text of a text file, the printable bytes of any other (never changed). */
export function secretScanText(name: string, bytes: Buffer): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return ATTACHMENT_KINDS[ext]?.text ? bytes.toString('utf8') : bytes.toString('latin1');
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
  let abs: string;
  try {
    abs = confine(workDir, resolve(workDir, req.path));
  } catch {
    throw new Error(
      `${req.path} is outside your working directory (${workDir}): only files there can be filed`,
    );
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`${req.path} is not a file`);
  const size = statSync(abs).size;
  const name = safeAttachmentName(basename(abs));
  if (size > MAX_ATTACHMENT_BYTES)
    throw new Error(`${name} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB: nothing was stored`);
  const bytes = readFileSync(abs);
  const check = checkAttachment(name, bytes);
  if (!check.ok) throw new Error(`${name}: ${check.reason} (nothing was stored)`);
  const labels = [
    ...new Set(scanReportForSecrets([secretScanText(name, bytes), req.title, ...req.tags].join('\n'))),
  ];
  if (labels.length)
    throw new Error(
      `${name} seems to contain ${labels.join(', ')}: remove it and file again (nothing was stored)`,
    );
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
