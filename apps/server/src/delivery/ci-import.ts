import {
  CI_IMPORT_CAPABILITY,
  CI_IMPORTERS,
  type CiDefinition,
  type CiImportProposalDto,
  type CiImportSource,
  type CiSourceSpec,
  type CiStatus,
  ciDiff,
  ciFilePath,
  importCi,
  type RunnerToServerOf,
  uuidv7,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { conflict } from '../errors.ts';
import type { RunnerConn } from '../runner-gateway/registry.ts';
import { editorOrThrow, repoOrThrow } from './ci-checks.ts';

/**
 * Importing CI checks from a repository's own CI configuration (GitHub Actions now). A workstation that holds a clone reads
 * the files at the tip of the working branch with a live `repo.ci.read` frame (read-only, in memory); the server parses
 * them into a proposal and returns it. Nothing is written here: no event, no command, no row, and the file text is never
 * logged or sent to the browser. Saving the reviewed proposal goes through the normal save (awaiting the Owner's approval).
 */

export const CI_READ_TIMEOUT_MS = 30_000;

export type CiReadAnswer =
  | {
      kind: 'files';
      sha: string;
      files: Array<{ path: string; text: string }>;
      skipped: Array<{ path: string; reason: string }>;
    }
  | { kind: 'failed'; error: string; message: string }
  | { kind: 'offline' }
  | { kind: 'timeout' };

export interface CiReadRequest {
  remoteUrlNormalized: string;
  branch: string;
  spec: CiSourceSpec;
}

interface Pending {
  conn: RunnerConn;
  timer: NodeJS.Timeout;
  waiters: Array<(a: CiReadAnswer) => void>;
  key: string;
}

/** One live read per workstation, remote, branch and spec in flight; equal requests share it. Modelled on CommitProbeHub. */
export class CiSourceReadHub {
  private pending = new Map<string, Pending>();
  private byKey = new Map<string, string>();

  constructor(private readonly ctx: Ctx) {}

  /** Never throws. */
  async read(
    workstationId: string,
    req: CiReadRequest,
    timeoutMs: number = CI_READ_TIMEOUT_MS,
  ): Promise<CiReadAnswer> {
    const { ctx } = this;
    const conn = ctx.services.runners.get(workstationId);
    if (!conn) return { kind: 'offline' };
    const key = [workstationId, req.remoteUrlNormalized, req.branch, JSON.stringify(req.spec)].join('\u0000');
    const sharedId = this.byKey.get(key);
    const shared = sharedId ? this.pending.get(sharedId) : undefined;
    if (shared)
      return new Promise<CiReadAnswer>((resolve) => {
        shared.waiters.push(resolve);
      });
    return new Promise<CiReadAnswer>((resolve) => {
      const requestId = uuidv7();
      const settle = (a: CiReadAnswer) => {
        const p = this.pending.get(requestId);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(requestId);
        if (this.byKey.get(p.key) === requestId) this.byKey.delete(p.key);
        for (const w of p.waiters) w(a);
      };
      const timer = setTimeout(() => settle({ kind: 'timeout' }), timeoutMs);
      this.pending.set(requestId, { conn, timer, waiters: [resolve], key });
      this.byKey.set(key, requestId);
      const sent = ctx.services.runners.send(
        workstationId,
        'repo.ci.read',
        {
          requestId,
          remoteUrlNormalized: req.remoteUrlNormalized,
          branch: req.branch,
          dirs: req.spec.dirs,
          files: req.spec.files,
          deadlineMs: Math.max(1, timeoutMs - 1000),
        },
        ctx.clock.now(),
      );
      if (!sent) settle({ kind: 'offline' });
    });
  }

  /** The runner's answer. Late, unknown or from another runner than the one asked: ignored. Never logs the file text. */
  onResult(conn: RunnerConn, msg: RunnerToServerOf<'repo.ci.read.result'>): void {
    const p = this.pending.get(msg.requestId);
    if (!p || p.conn !== conn) {
      this.ctx.log.debug({ requestId: msg.requestId }, 'CI source read answer ignored');
      return;
    }
    clearTimeout(p.timer);
    this.pending.delete(msg.requestId);
    if (this.byKey.get(p.key) === msg.requestId) this.byKey.delete(p.key);
    const answer: CiReadAnswer =
      msg.ok && msg.sha
        ? { kind: 'files', sha: msg.sha, files: msg.files ?? [], skipped: msg.skipped ?? [] }
        : {
            kind: 'failed',
            error: msg.error ?? 'fetch_failed',
            message: msg.message ?? 'the workstation could not read the repository',
          };
    for (const w of p.waiters) w(answer);
  }

  /** A runner went away: what waited on it is offline now, not after the timeout. */
  onDisconnect(workstationId: string): void {
    for (const [id, p] of [...this.pending]) {
      if (p.conn.workstationId !== workstationId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      if (this.byKey.get(p.key) === id) this.byKey.delete(p.key);
      for (const w of p.waiters) w({ kind: 'offline' });
    }
  }
}

const SKIP_REASON: Record<string, string> = {
  symlink: 'a symbolic link, not read',
  too_large: 'larger than 256 KiB, not read',
  binary: 'not a text file, not read',
  limit: 'over the limit of files read at once',
};

/** Read the repository's CI files on a workstation and propose CI checks from them. Writes nothing. */
export async function importCiProposal(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  source: CiImportSource,
): Promise<CiImportProposalDto> {
  const p = await editorOrThrow(ctx, user, projectId);
  const repo = await repoOrThrow(ctx.pool, projectId, repoId);
  const importer = CI_IMPORTERS[source];
  const meta = await one<{ remote_url_normalized: string | null; working_branch: string | null }>(
    ctx.pool,
    'SELECT remote_url_normalized, working_branch FROM project_repos WHERE id=$1',
    [repo.id],
  );
  const branch = meta?.working_branch ?? (p.working_branch as string | null) ?? null;
  if (!branch) throw conflict('no_branch', `${repo.name} has no working branch to read`);
  if (!meta?.remote_url_normalized) throw conflict('no_clone', `${repo.name} has no remote to read from`);

  const holders = await rows<{ id: string; name: string; connected: boolean; capabilities: string[] | null }>(
    ctx.pool,
    `SELECT w.id, w.name, w.connected, c.capabilities
       FROM workstation_repos wr JOIN workstations w ON w.id = wr.workstation_id
       LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id
      WHERE wr.project_repo_id=$1 AND w.status='active'
      ORDER BY w.connected DESC, w.last_seen_at DESC NULLS LAST`,
    [repo.id],
  );
  if (!holders.length) throw conflict('no_clone', `no computer of the project has a copy of ${repo.name}`);
  const capable = holders.filter((h) => (h.capabilities ?? []).includes(CI_IMPORT_CAPABILITY));
  if (!capable.length)
    throw conflict(
      'runner_outdated',
      `Guildwise on ${holders[0]?.name ?? 'the computer'} needs an update to import CI`,
    );
  const ws = capable.find((h) => h.connected) ?? capable[0];
  if (!ws?.connected)
    throw conflict(
      'workstation_offline',
      `${ws?.name ?? 'the computer'} with a copy of ${repo.name} is offline`,
    );

  const answer = await ctx.services.ciSourceRead.read(ws.id, {
    remoteUrlNormalized: meta.remote_url_normalized,
    branch,
    spec: importer.sourceSpec,
  });
  if (answer.kind === 'offline')
    throw conflict('workstation_offline', `${ws.name} with a copy of ${repo.name} is offline`);
  if (answer.kind === 'timeout') throw conflict('timeout', `${ws.name} did not answer in time: try again`);
  if (answer.kind === 'failed')
    throw conflict(answer.error === 'no_branch' ? 'no_branch' : 'read_failed', answer.message);

  const shortSha = answer.sha.slice(0, 7);
  const row = await one(
    ctx.pool,
    'SELECT present, observed_sha256, parsed, status FROM ci_definitions WHERE project_id=$1 AND path=$2',
    [projectId, ciFilePath(repo.name)],
  );
  const existing =
    row?.present && row.observed_sha256
      ? {
          sha256: row.observed_sha256 as string,
          definition: (row.parsed ?? null) as CiDefinition | null,
          status: (row.status ?? 'awaiting_approval') as CiStatus,
        }
      : null;
  const skippedFiles = answer.skipped.map((s) => ({
    path: s.path,
    reason: SKIP_REASON[s.reason] ?? s.reason,
  }));
  const base = {
    source,
    sourceLabel: importer.label,
    repoId: repo.id,
    repoName: repo.name,
    branch,
    commit: { sha: answer.sha, shortSha },
    skippedFiles,
    existing,
  };
  const where = importer.sourceSpec.dirs.map((d) => d.path).join(', ');
  if (!answer.files.length)
    return {
      ...base,
      status: 'no_workflows',
      message: skippedFiles.length
        ? `No readable ${importer.label} workflows found in ${where} of ${repo.name} on ${branch} (${shortSha}): ${skippedFiles.length} ${skippedFiles.length === 1 ? 'file was' : 'files were'} not read (listed below).`
        : `No ${importer.label} workflows found in ${where} of ${repo.name} on ${branch} (${shortSha}).`,
      definition: null,
      items: [],
      files: [],
      totals: { workflowSteps: 0, importedSteps: 0, listedSteps: 0 },
      changes: [],
    };
  const result = importCi(source, answer.files, { repo: repo.name });
  const unreadable = result.files.every((f) => f.error);
  return {
    ...base,
    status: unreadable ? 'unreadable' : 'proposal',
    message: unreadable
      ? `None of the ${importer.label} workflow files of ${repo.name} could be read.`
      : null,
    definition: result.definition,
    items: result.items,
    files: result.files,
    totals: result.totals,
    changes: existing && result.definition ? ciDiff(existing.definition, result.definition) : [],
  };
}
