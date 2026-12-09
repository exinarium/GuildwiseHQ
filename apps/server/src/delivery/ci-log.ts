import {
  CI_LOG_FETCH_CAPABILITY,
  CI_LOG_FETCH_TIMEOUT_MS,
  type CiJobResult,
  type CiRunLogDto,
  type RunnerToServerOf,
  uuidv7,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { conflict, notFound } from '../errors.ts';
import type { RunnerConn } from '../runner-gateway/registry.ts';

/**
 * The full log of one job of a CI run, read live from the workstation that ran it with a `ci.log.fetch` frame. The runner
 * finds the file from the run id and the job index itself, masks it and sends at most its last 1 MiB. Nothing is stored
 * here and the text is never logged. Modelled on CiSourceReadHub.
 */

export type CiLogAnswer =
  | { kind: 'log'; text: string; totalBytes: number; truncated: boolean }
  | { kind: 'failed'; error: 'not_found' | 'unreadable'; message: string }
  | { kind: 'offline' }
  | { kind: 'outdated' }
  | { kind: 'timeout' };

interface Pending {
  conn: RunnerConn;
  timer: NodeJS.Timeout;
  waiters: Array<(a: CiLogAnswer) => void>;
  key: string;
}

/** One live fetch per workstation, run and job in flight; equal requests share it. */
export class CiLogHub {
  private pending = new Map<string, Pending>();
  private byKey = new Map<string, string>();

  constructor(private readonly ctx: Ctx) {}

  /** Never throws. A workstation that does not announce `ci-log-fetch:1` (or announces nothing) is outdated: no frame. */
  async fetch(
    workstationId: string,
    runId: string,
    job: number,
    timeoutMs: number = CI_LOG_FETCH_TIMEOUT_MS,
  ): Promise<CiLogAnswer> {
    const { ctx } = this;
    const caps = await one<{ capabilities: string[] }>(
      ctx.pool,
      'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
      [workstationId],
    );
    if (!caps?.capabilities.includes(CI_LOG_FETCH_CAPABILITY)) return { kind: 'outdated' };
    const conn = ctx.services.runners.get(workstationId);
    if (!conn) return { kind: 'offline' };
    const key = [workstationId, runId, String(job)].join('\u0000');
    const sharedId = this.byKey.get(key);
    const shared = sharedId ? this.pending.get(sharedId) : undefined;
    if (shared)
      return new Promise<CiLogAnswer>((resolve) => {
        shared.waiters.push(resolve);
      });
    return new Promise<CiLogAnswer>((resolve) => {
      const requestId = uuidv7();
      const settle = (a: CiLogAnswer) => {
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
        'ci.log.fetch',
        { requestId, runId, job, deadlineMs: Math.max(1, timeoutMs - 1000) },
        ctx.clock.now(),
      );
      if (!sent) settle({ kind: 'offline' });
    });
  }

  /** The runner's answer. Late, unknown or from another runner than the one asked: ignored. Never logs the text. */
  onResult(conn: RunnerConn, msg: RunnerToServerOf<'ci.log.fetch.result'>): void {
    const p = this.pending.get(msg.requestId);
    if (!p || p.conn !== conn) {
      this.ctx.log.debug({ requestId: msg.requestId }, 'CI log answer ignored');
      return;
    }
    clearTimeout(p.timer);
    this.pending.delete(msg.requestId);
    if (this.byKey.get(p.key) === msg.requestId) this.byKey.delete(p.key);
    const answer: CiLogAnswer =
      msg.ok && typeof msg.text === 'string'
        ? {
            kind: 'log',
            text: msg.text,
            totalBytes: msg.totalBytes ?? Buffer.byteLength(msg.text),
            truncated: msg.truncated ?? false,
          }
        : {
            kind: 'failed',
            error: msg.error ?? 'unreadable',
            message: msg.message ?? 'the workstation could not read the log',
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

/** `GET /api/projects/:id/ci-runs/:runId/jobs/:job/log`: guarded like the CI run list (a member of the project). */
export async function ciRunLog(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  runId: string,
  job: number,
): Promise<CiRunLogDto> {
  await loadVisibleProject(ctx.pool, user.id, projectId);
  const run = await one<{ jobs: unknown; workstation_id: string | null; workstation_name: string | null }>(
    ctx.pool,
    `SELECT r.jobs, r.workstation_id, w.name AS workstation_name
       FROM ci_runs r LEFT JOIN workstations w ON w.id = r.workstation_id
      WHERE r.id=$1 AND r.project_id=$2`,
    [runId, projectId],
  );
  if (!run) throw notFound('CI run not found', 'ci_run_not_found');
  const jobs = (Array.isArray(run.jobs) ? run.jobs : []) as CiJobResult[];
  const j = jobs[job];
  if (!j) throw notFound('job not found', 'ci_job_not_found');
  // logPath is only a display string: it is checked for null and never sent to the workstation
  if (j.logPath === null) throw conflict('ci_log_none', 'this job has no log: it did not run');
  if (!run.workstation_id)
    throw conflict('workstation_offline', 'the computer that ran this CI run is no longer connected');
  const computer = run.workstation_name ?? null;
  const name = computer ?? 'the computer';
  const a = await ctx.services.ciLog.fetch(run.workstation_id, runId, job);
  switch (a.kind) {
    case 'outdated':
      throw conflict('runner_outdated', `${name} needs an update to show full CI logs`);
    case 'offline':
      throw conflict('workstation_offline', `${name} is offline: the full log is on it`);
    case 'timeout':
      throw conflict('timeout', `${name} did not answer in time`);
    case 'failed':
      throw a.error === 'not_found'
        ? conflict('ci_log_missing', a.message)
        : conflict('ci_log_unreadable', a.message);
    case 'log':
      return {
        runId,
        job,
        jobName: j.name,
        text: a.text,
        totalBytes: a.totalBytes,
        shownBytes: Buffer.byteLength(a.text),
        truncated: a.truncated,
        computer,
      };
  }
}
