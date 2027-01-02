import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { type IpcRpcResponse, type MaintenanceAction, maintenanceDocTargetProblem } from '@aom/shared';
import type { ServerHttp } from '../attachments/index.ts';
import { readFiledFile } from '../documents/file.ts';
import { MAINTENANCE_WORDS } from '../policy/maintenance.ts';
import { checkVaultTarget } from '../vaults/write.ts';
import type { MaintenanceScope } from './deps.ts';

/**
 * `aom maintenance vault-file --file <path> --project KEY --to docs/<name>` (GW2-07, the maintenance permission): DevOps
 * puts a document at a fixed path under the project's `docs/` folder of this organization's vault. The grant is checked
 * before anything is read or sent and again before the bytes go; the target is checked here (path rule, symlinks in
 * this computer's clone) whatever the server answered. Every outcome is logged in the DevOps log.
 */

export interface VaultFileRequest {
  file: string;
  project: string;
  to: string;
  title?: string;
  card?: string;
  tags: string[];
}

export function vaultFileRequest(params: Record<string, unknown>): VaultFileRequest {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const tags = Array.isArray(params.tags) ? params.tags.map(String).slice(0, 20) : [];
  return {
    file: str(params.file),
    project: str(params.project).toUpperCase(),
    to: str(params.to),
    ...(str(params.title) ? { title: str(params.title) } : {}),
    ...(str(params.card) ? { card: str(params.card).toUpperCase() } : {}),
    tags,
  };
}

export interface VaultFileDeps {
  scope: MaintenanceScope;
  /** The shift's working folders (worktree first, then scratch). */
  roots: string[];
  rpc: (method: string, params: Record<string, unknown>) => Promise<IpcRpcResponse>;
  http: Pick<ServerHttp, 'uploadDocument'>;
  /** The vault clone on this computer (null: not configured here), under the vault's lock. */
  withVault: <T>(vaultId: string, fn: (dir: string) => Promise<T>) => Promise<T> | null;
  /** Reads the commit and branch of a git worktree (absent: not looked up). */
  gitFacts?: (dir: string) => { branch?: string; commit?: string };
}

const fmtSize = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);

/** The branch and commit of the worktree a file lies in (read-only git; a failure leaves them out). */
export function worktreeFacts(dir: string): { branch?: string; commit?: string } {
  const git = (args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const out: { branch?: string; commit?: string } = {};
  try {
    out.commit = git(['rev-parse', 'HEAD']).slice(0, 40);
  } catch {
    // not a git folder
  }
  try {
    const b = git(['branch', '--show-current']);
    if (b) out.branch = b.slice(0, 200);
  } catch {
    // detached or not a git folder
  }
  return out;
}

export async function maintenanceVaultFile(
  req: VaultFileRequest,
  deps: VaultFileDeps,
): Promise<IpcRpcResponse> {
  const { scope } = deps;
  if (!req.file || !req.project || !req.to)
    return {
      ok: false,
      error:
        'usage: aom maintenance vault-file --file <path> --project KEY --to docs/<name> [--title "<t>"] [--card REF]',
    };
  const source: NonNullable<MaintenanceAction['source']> = { ...(req.card ? { card: req.card } : {}) };
  let target = `vault of ${req.project}`;
  let path = req.to;
  let size: number | undefined;
  const log = (
    result: MaintenanceAction['result'],
    detail?: string,
    extra: Partial<MaintenanceAction> = {},
  ) =>
    scope.log(
      `Maintenance permission: ${
        result === 'refused' ? 'refused to write' : result === 'failed' ? 'could not store' : 'stored'
      } ${path}${
        size !== undefined ? ` (${fmtSize(size)})` : ''
      } into the ${target}${source.card ? ` from ${source.card}` : ''}${
        source.branch || source.commit
          ? ` (${[source.branch, source.commit?.slice(0, 7)].filter(Boolean).join(', ')})`
          : ''
      }: ${result}${detail ? ` (${detail})` : ''}`,
      {
        action: 'vault.document.write',
        target: target.slice(0, 200),
        path: path.slice(0, 400),
        ...(size !== undefined ? { size } : {}),
        ...(Object.keys(source).length ? { source } : {}),
        result,
        ...extra,
      },
    );
  const refuse = (error: string): IpcRpcResponse => {
    log('refused', error.slice(0, 300));
    return { ok: false, error };
  };

  // 1. the grant, before anything is read or sent
  const off = scope.refusal();
  if (off) return refuse(MAINTENANCE_WORDS.refusedVault);

  // 2. the source file (confined to the shift's folders, type, size, secrets: refused, never redacted)
  let file: { name: string; bytes: Buffer };
  const title =
    req.title ??
    req.to
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, '');
  try {
    file = readFiledFile(req.file, deps.roots, title, req.tags);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  size = file.bytes.byteLength;
  const root = deps.roots.find((r) => {
    const rel = relative(r, resolve(r, req.file));
    return !rel.startsWith('..') && !isAbsolute(rel);
  });
  if (root) {
    source.file = relative(root, resolve(root, req.file)).slice(0, 400);
    Object.assign(source, (deps.gitFacts ?? worktreeFacts)(dirname(resolve(root, req.file))));
  }

  // 3. the server's ticket (it checks the project, the organization and what this computer reported)
  const begin = await deps.rpc('maintenance.vault_file.begin', {
    project: req.project,
    to: req.to,
    name: file.name,
    size,
    sha256: createHash('sha256').update(file.bytes).digest('hex'),
    title,
    tags: req.tags,
    ...(req.card ? { card: req.card } : {}),
  });
  if (!begin.ok) return refuse(begin.error ?? 'the server refused the document');
  const t = begin.result as {
    uploadId: string;
    vaultId: string;
    vaultName?: string;
    folder: string;
    path: string;
  };
  path = String(t.path ?? '');
  target = `vault ${t.vaultName ?? t.vaultId} (${req.project})`;

  // 4. the target, checked here whatever the server said
  const problem = maintenanceDocTargetProblem(path, String(t.folder ?? ''));
  if (problem) return refuse(problem);
  let local: string | null;
  try {
    const checked = deps.withVault(t.vaultId, async (dir) => {
      checkVaultTarget(dir, path);
      return 'ok';
    });
    local = checked ? await checked : null;
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  if (!local)
    return refuse(
      `the vault of ${req.project} is not on this computer: the maintenance permission only writes here`,
    );

  // 5. the grant again (switching off stops it here), then the bytes
  const offNow = scope.refusal();
  if (offNow) return refuse(MAINTENANCE_WORDS.refusedVault);
  let r: {
    id: string;
    url: string;
    result?: 'created' | 'updated' | 'unchanged';
    previousVersion?: number;
    version?: number;
  };
  try {
    r = (await deps.http.uploadDocument(t.uploadId, file.bytes)) as typeof r;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('failed', msg.slice(0, 300));
    return { ok: false, error: msg };
  }
  const documentId = String(r.id).slice(0, 64);
  const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined);
  const from = num(r.previousVersion);
  const to = num(r.version);
  if (r.result === 'unchanged') {
    log('unchanged', 'the document already holds this file', {
      documentId,
      ...(to ? { toVersion: to } : {}),
    });
    return { ok: true, result: `${path} already holds this file: nothing changed. ${r.url}` };
  }
  // The document is stored; the vault copy is written afterwards by the usual publish (to this computer), so the
  // log says it is queued, not written.
  const versions = from && to ? ` (version ${from} -> ${to})` : '';
  const what = r.result === 'updated' ? `document updated${versions}` : 'document created';
  log('queued', `${what}; the vault write is queued for this computer`, {
    documentId,
    ...(from ? { fromVersion: from } : {}),
    ...(to ? { toVersion: to } : {}),
  });
  return {
    ok: true,
    result: `${r.result === 'updated' ? 'Updated' : 'Saved'} ${path} as an approved document${versions}; the vault write is queued for this computer. ${r.url}`,
  };
}
