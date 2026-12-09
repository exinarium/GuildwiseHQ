import { constants, type Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CI_LOG_FETCH_MAX_BYTES } from '@aom/shared';
import { redactSecrets } from '../secrets/redact.ts';
import { maskCiLog } from './run-jobs.ts';

/**
 * `ci.log.fetch`: the full masked log of one job of a CI run this workstation ran, for the browser. The file is found
 * only from the run id and the job index (`<logs>/ci/<runId>/<ix>-<slug>.log`, by listing the run's folder): a path from
 * the message is never read. Only the end of a large log is read and sent (at most `CI_LOG_FETCH_MAX_BYTES`).
 */

export interface CiLogFetchDeps {
  /** `<data>/logs`. */
  logsDir: string;
}

export interface CiLogFetchResult {
  requestId: string;
  ok: boolean;
  text?: string;
  totalBytes?: number;
  truncated?: boolean;
  error?: 'not_found' | 'unreadable';
  message?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Read this much more than the cap: masking can shorten the text, and the first (partial) line is dropped. */
const MARGIN = 64 * 1024;
const MAX_JOB = 19;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Drops everything up to and including the first newline: a partial line, a broken UTF-8 character, or the fragment of
 * a secret cut at the read boundary (which redaction cannot recognise). Without a newline in the first 4 KiB, only
 * leading replacement characters go.
 */
export function dropFirstLine(text: string): string {
  const nl = text.indexOf('\n');
  if (nl >= 0 && nl < 4096) return text.slice(nl + 1);
  return text.replace(/^�+/, '');
}

/** The last `max` UTF-8 bytes of `text` (a broken leading character becomes U+FFFD, which `dropFirstLine` removes). */
function lastBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  return buf.length <= max ? text : buf.subarray(buf.length - max).toString('utf8');
}

export async function fetchCiLog(
  deps: CiLogFetchDeps,
  msg: { requestId: string; runId: string; job: number },
): Promise<CiLogFetchResult> {
  const fail = (error: 'not_found' | 'unreadable', message: string): CiLogFetchResult => ({
    requestId: msg.requestId,
    ok: false,
    error,
    message: redactSecrets(message).slice(0, 500),
  });
  const { runId, job } = msg;
  if (typeof runId !== 'string' || !UUID.test(runId))
    return fail('not_found', 'this computer has no CI run with that id');
  if (!Number.isInteger(job) || job < 0 || job > MAX_JOB)
    return fail('not_found', 'this CI run has no job with that number');
  const dir = join(deps.logsDir, 'ci', runId.toLowerCase());
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return fail(
        'not_found',
        'this computer has no log of that CI run any more (it keeps the logs of the last 50 CI runs)',
      );
    return fail('unreadable', `the CI run's log folder could not be read: ${errText(err)}`);
  }
  const name = new RegExp(`^${job}-[a-z0-9-]{1,40}\\.log$`);
  const entry = entries.find((e) => e.isFile() && name.test(e.name));
  if (!entry) return fail('not_found', 'the log of this job is no longer on this computer');

  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(join(dir, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) return fail('not_found', 'the log of this job is no longer on this computer');
    const window = Math.min(st.size, CI_LOG_FETCH_MAX_BYTES + MARGIN);
    const buf = Buffer.alloc(window);
    let read = 0;
    while (read < window) {
      const r = await fh.read(buf, read, window - read, st.size - window + read);
      if (r.bytesRead === 0) break;
      read += r.bytesRead;
    }
    let text = maskCiLog(buf.subarray(0, read).toString('utf8'));
    let truncated = st.size > window;
    if (truncated) text = dropFirstLine(text);
    if (Buffer.byteLength(text) > CI_LOG_FETCH_MAX_BYTES) {
      text = dropFirstLine(lastBytes(text, CI_LOG_FETCH_MAX_BYTES));
      truncated = true;
    }
    return { requestId: msg.requestId, ok: true, text, totalBytes: st.size, truncated };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP')
      return fail('not_found', 'the log of this job is no longer on this computer');
    return fail('unreadable', `the log could not be read: ${errText(err)}`);
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
