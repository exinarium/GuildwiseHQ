import { request } from 'node:http';
import type { MergeCheckJobInput, MergeCheckJobView } from '@aom/shared';
import type { MergeCheckHealth } from './service.ts';

/** The runner's client of the merge-check service, over its Unix socket. */
export class MergeCheckClient {
  constructor(
    private readonly socket: string,
    private readonly timeoutMs = 40_000,
  ) {}

  private call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    return new Promise((resolveP, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request(
        {
          socketPath: this.socket,
          method,
          path,
          headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const ct = String(res.headers['content-type'] ?? '');
            try {
              resolveP({
                status: res.statusCode ?? 0,
                body: (ct.includes('json') ? JSON.parse(text) : text) as T,
              });
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('the merge-check service did not answer in time')));
      req.on('error', reject);
      req.end(data);
    });
  }

  async submit(job: MergeCheckJobInput): Promise<MergeCheckJobView> {
    const r = await this.call<MergeCheckJobView & { error?: string }>('POST', '/v1/jobs', job);
    if (r.status !== 202) throw new Error(r.body?.error ?? `the merge-check service answered ${r.status}`);
    return r.body;
  }

  async get(jobId: string, waitMs = 0): Promise<MergeCheckJobView | null> {
    const r = await this.call<MergeCheckJobView>(
      'GET',
      `/v1/jobs/${encodeURIComponent(jobId)}${waitMs ? `?waitMs=${waitMs}` : ''}`,
    );
    return r.status === 200 ? r.body : null;
  }

  async list(): Promise<MergeCheckJobView[]> {
    return (await this.call<MergeCheckJobView[]>('GET', '/v1/jobs')).body;
  }

  async cancel(jobId: string): Promise<boolean> {
    return (await this.call('DELETE', `/v1/jobs/${encodeURIComponent(jobId)}`)).status === 202;
  }

  /** The full redacted log of one suite of a job; null when there is none. */
  async logs(jobId: string, name: string): Promise<string | null> {
    const r = await this.call<string>(
      'GET',
      `/v1/jobs/${encodeURIComponent(jobId)}/logs/${encodeURIComponent(name)}`,
    );
    return r.status === 200 && typeof r.body === 'string' ? r.body : null;
  }

  async health(): Promise<MergeCheckHealth> {
    return (await this.call<MergeCheckHealth>('GET', '/v1/health')).body;
  }

  /** Submits and waits until the job is done. */
  async run(job: MergeCheckJobInput, signal?: AbortSignal): Promise<MergeCheckJobView> {
    let v = await this.submit(job);
    while (v.state !== 'done' && !signal?.aborted) v = (await this.get(v.jobId, 25_000)) ?? v;
    return v;
  }
}
